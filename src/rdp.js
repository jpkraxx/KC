'use strict';
// RDP-delen i huvudprocessen. Känner inte till Electron.
// Här görs TCP, TLS och certifikatkontroll. Själva RDP-protokollet med NLA körs av IronRDP i fönstret.
// IronRDP tror att den talar med en RDCleanPath-proxy: den skickar en X.224-förfrågan i DER och får
// serverns svar och certifikat tillbaka. Därefter går bytes rakt igenom.
const { createHash } = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');
const { openTunnel, explain, plain } = require('./ssh');

const VERSION = 3390;
const MAX_REQUEST = 64 * 1024;
const HIGH_WATER = 4 << 20;
const CONNECT_MS = 20000;
const LOGIN_MS = 60000;
const FRESH_MS = 8000; // äldre än så har Windows kanske redan tröttnat på att vänta
const RSA_CIPHERS = 'AES256-GCM-SHA384:AES128-GCM-SHA256:AES256-SHA:AES128-SHA';
const PROTOCOLS = 0x0b; // TLS, NLA och NLA med tidigt besked, samma som IronRDP begär
// Egen förfrågan utan användarnamn. Många klienter skickar det okrypterat här.
const REQUEST = Buffer.from([3, 0, 0, 19, 14, 0xe0, 0, 0, 0, 0, 0, 1, 0, 8, 0, PROTOCOLS, 0, 0, 0]);

function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  let len = [body.length];
  if (body.length >= 128) {
    const n = [];
    for (let v = body.length; v; v = Math.floor(v / 256)) n.unshift(v % 256);
    len = [0x80 | n.length, ...n];
  }
  return Buffer.concat([Buffer.from([tag, ...len]), body]);
}

/** Läser ett DER-element. null betyder att fler bytes behövs. */
function readDer(b, at = 0) {
  if (b.length < at + 2) return null;
  let len = b[at + 1];
  let head = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 3) throw new Error('Ogiltig längd i RDCleanPath.');
    if (b.length < at + 2 + n) return null;
    len = b.readUIntBE(at + 2, n);
    head += n;
  }
  const end = at + head + len;
  return b.length < end ? null : { tag: b[at], body: b.subarray(at + head, end), end };
}

/** { x224, rest } ur RDCleanPath-förfrågan, eller null om den inte är hel än. */
function parseRequest(b) {
  const seq = readDer(b);
  if (!seq) return null;
  if (seq.tag !== 0x30) throw new Error('Oväntat meddelande från RDP-klienten.');
  let x224 = null;
  for (let at = 0; at < seq.body.length;) {
    const field = readDer(seq.body, at);
    if (!field) throw new Error('Avhugget meddelande från RDP-klienten.');
    if (field.tag === 0xa6) x224 = readDer(field.body)?.body;
    at = field.end;
  }
  if (!x224 || x224.length < 19) throw new Error('X.224-förfrågan saknas.');
  return { x224, rest: b.subarray(seq.end) };
}

const buildResponse = (x224, certs, address) => der(0x30,
  der(0xa0, der(0x02, Buffer.from([VERSION >> 8, VERSION & 0xff]))),
  der(0xa6, der(0x04, x224)),
  der(0xa7, der(0x30, ...certs.map((c) => der(0x04, c)))),
  der(0xa9, der(0x0c, Buffer.from(address))));

const REFUSED = { 1: 'Servern kräver TLS.', 2: 'Servern tillåter inte TLS.', 3: 'Servern saknar certifikat för TLS.', 5: 'Servern kräver NLA.', 6: 'Servern kräver TLS med klientcertifikat.' };
const OLD = 'Servern har bara den gamla RDP-säkerheten, som inte är säker och därför inte stöds.';

/** Serverns X.224-svar. Ger true om servern valde NLA, false för enbart TLS. */
function checkConfirm(b) {
  if (b.length < 11 || (b[5] & 0xf0) !== 0xd0) throw new Error('Servern svarade inte med RDP.');
  if (b.length < 19) throw new Error(OLD);
  const value = b.readUInt32LE(15);
  if (b[11] === 3) throw new Error(REFUSED[value] || `Servern nekade anslutningen (${value}).`);
  if (b[11] !== 2 || ![1, 2, 8].includes(value)) throw new Error(OLD);
  return value !== 1;
}

function readConfirm(socket) {
  return new Promise((resolve, reject) => {
    let got = Buffer.alloc(0);
    const stop = (fn, v) => { socket.off('data', read); socket.pause(); fn(v); };
    const read = (d) => {
      got = Buffer.concat([got, d]);
      if (got[0] !== 3) { stop(reject, new Error('Servern svarade inte med RDP.')); return; }
      if (got.length < 4) return;
      const len = got.readUInt16BE(2);
      if (len < 11 || got.length > len) stop(reject, new Error('Servern svarade inte med RDP.'));
      else if (got.length === len) stop(resolve, got);
    };
    socket.on('data', read);
  });
}

function certChain(socket) {
  const out = [];
  const seen = new Set();
  for (let c = socket.getPeerCertificate(true); c?.raw && !seen.has(c.fingerprint256) && out.length < 10; c = c.issuerCertificate) {
    seen.add(c.fingerprint256);
    out.push(c);
  }
  return out;
}

/** "DOMÄN\namn" → delar. Andra former, som namn@domän, skickas som de är. */
function splitUser(text) {
  const m = /^([^\\]*)\\(.+)$/.exec(text.trim());
  return m ? { user: m[2], domain: m[1] === '.' ? '' : m[1] } : { user: text.trim(), domain: '' };
}

/**
 * Öppnar en RDP-förbindelse, vid behov genom hoppvärdar.
 * deps som i ssh.js. events: status(text), data(buffer), end(felmeddelande | null)
 * retry: förra lösenordet var fel, så fråga på nytt.
 * login ger { username, password, domain } när servern är godkänd, eller null om det inte gick.
 */
function openRdp(host, hops, deps, events, retry = false) {
  const via = hops.map((h) => `${h.host.toLowerCase()}:${h.port}>`).join('');
  const knownId = `rdp:${via}${host.host.toLowerCase()}:${host.port}`;
  const pwId = host.pwId !== undefined ? host.pwId : host.id ? `pw:${host.id}` : null;
  const status = (t) => events.status(plain(t));
  const tunnel = hops.length ? openTunnel(hops, host, { ...deps, notice: status }, status, () => end('Anslutningen till hoppvärden bröts.')) : null;
  let closed = false;
  let timer;
  let live = null; // { raw, secure, confirm, certs, nla, at }
  let passwordToSave = null;
  let request = Buffer.alloc(0); // null när förfrågan är besvarad
  let allowed = false;
  let unacked = 0;

  function end(message) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    live?.secure?.destroy();
    live?.raw?.destroy();
    tunnel?.close();
    events.end(message);
  }
  const arm = (ms, message) => { clearTimeout(timer); if (!closed) timer = setTimeout(() => end(message), ms); };

  async function attempt(rsa) {
    const now = { raw: null, secure: null };
    live = now;
    return new Promise((resolve, reject) => {
      (async () => {
        const raw = now.raw = tunnel ? await tunnel.connect() : net.connect({ host: host.host, port: host.port });
        if (closed) { raw.destroy(); return; }
        arm(CONNECT_MS, `Inget svar från ${host.host}:${host.port}. Kontrollera nät eller VPN.`);
        raw.on('error', reject);
        raw.on('close', () => reject(new Error('Servern stängde anslutningen.')));
        if (!tunnel) {
          await new Promise((r) => { raw.once('connect', r); });
          raw.setNoDelay(true);
        }
        const answer = readConfirm(raw);
        raw.write(REQUEST);
        now.confirm = await answer;
        now.nla = checkConfirm(now.confirm);
        const secure = now.secure = tls.connect({
          socket: raw, servername: net.isIP(host.host) ? undefined : host.host,
          rejectUnauthorized: false, minVersion: 'TLSv1.2', // användaren avgör certifikatet innan något skickas
          ...(rsa ? { maxVersion: 'TLSv1.2', ciphers: RSA_CIPHERS } : {}),
        });
        secure.on('error', reject);
        secure.once('secureConnect', () => {
          secure.pause();
          now.certs = certChain(secure);
          now.at = Date.now();
          if (now.certs.length) resolve(now); else reject(new Error('Servern skickade inget certifikat.'));
        });
      })().catch(reject);
    });
  }

  let useRsa = false;
  async function connect() {
    try { return await attempt(useRsa); } catch (e) {
      // Windows självskapade certifikat är ofta bara märkta för nyckelkryptering. BoringSSL vägrar då
      // TLS 1.3 och ECDHE, men den RSA-nyckelväxling som märkningen tillåter går bra.
      if (closed || useRsa || !/KEY_USAGE_BIT_INCORRECT/.test(`${e.code} ${e.message}`)) throw e;
      useRsa = true;
      live.secure?.destroy();
      live.raw?.destroy();
      return attempt(true);
    }
  }

  const ask = async (q) => {
    clearTimeout(timer);
    const answer = await deps.prompt({ host: host.name || host.host, ...q });
    if (!answer) throw new Error('Avbrutet.');
    return answer;
  };
  const printOf = (cert) => createHash('sha256').update(cert.raw).digest('hex').toUpperCase().match(/../g).join(':');

  async function approve() {
    const cert = live.certs[0];
    const print = printOf(cert);
    const known = deps.known.get(knownId);
    if (known?.key === print) return 'known';
    await ask({
      type: known ? 'cert-changed' : 'cert-new', address: `${host.host}:${host.port}`, fingerprint: print, oldFingerprint: known?.key,
      subject: plain(cert.subject?.CN), issuer: plain(cert.issuer?.CN), until: plain(cert.valid_to), expired: Date.parse(cert.valid_to) < Date.now(),
    });
    try { deps.known.set(knownId, { type: 'x509', key: print }); } catch { status('Serverns certifikat kunde inte sparas.'); }
    return known ? 'changed' : 'new';
  }

  async function credentials(trust) {
    let { user, domain = '' } = host;
    // Med NLA bevisar servern att den kan lösenordet innan den får det. Utan NLA skickas ett sparat
    // lösenord bara till en server som redan var känd. Ett ändrat certifikat kräver alltid att man skriver det.
    const trusted = trust === 'known' || (trust === 'new' && live.nla);
    let password = !retry && trusted && pwId && user ? deps.secrets.get(pwId) : null;
    if (password === null || password === undefined) {
      const a = await ask({ type: 'secret', title: user ? `Lösenord för ${domain ? `${domain}\\` : ''}${user}` : 'Lösenord', needUser: !user, retry, canSave: !!pwId && !!user, saveFor: host.loginFrom });
      password = a.value;
      if (!user) ({ user, domain } = splitUser(String(a.user || '')));
      passwordToSave = a.save && pwId && host.user ? password : null;
    }
    if (!user) throw new Error('Användare saknas.');
    return { username: user, password, domain };
  }

  const login = (async () => {
    status(`Ansluter till ${host.host}:${host.port} …`);
    await connect();
    const print = printOf(live.certs[0]);
    const answer = await credentials(await approve());
    if (closed) return null;
    if (live.raw.destroyed || Date.now() - live.at > FRESH_MS) {
      live.secure.destroy();
      live.raw.destroy();
      await connect();
      if (printOf(live.certs[0]) !== print) throw new Error('Servern bytte certifikat under anslutningen. Försök igen.');
    }
    if (closed) return null;
    const lost = (e) => end(e ? explain(e, host) : 'Anslutningen bröts.');
    live.raw.on('error', lost);
    live.raw.on('close', () => lost());
    live.secure.on('error', lost);
    live.secure.on('close', () => lost());
    if (live.raw.destroyed) throw new Error('Servern stängde anslutningen.');
    status('Loggar in …');
    arm(LOGIN_MS, 'Inloggningen blev inte klar i tid.');
    allowed = true;
    return answer;
  })().catch((e) => { end(explain(e, host)); return null; });

  function answerRequest() {
    const r = parseRequest(request);
    if (!r) return;
    if (r.x224.readUInt32LE(r.x224.length - 4) !== PROTOCOLS) throw new Error('RDP-klienten begärde andra protokoll än väntat.');
    request = null;
    const { secure, confirm, certs } = live;
    events.data(buildResponse(confirm, certs.map((c) => c.raw), `${host.host}:${host.port}`));
    secure.on('data', (d) => {
      unacked += d.length;
      if (unacked > HIGH_WATER) secure.pause();
      events.data(d);
    });
    secure.resume(); // pausades uttryckligen efter TLS och startar inte själv
    if (r.rest.length) secure.write(r.rest);
  }

  return {
    login,
    write(data) {
      if (closed || !allowed || !(data instanceof Uint8Array)) return;
      const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      if (!request) { live.secure.write(b); return; }
      request = Buffer.concat([request, b]);
      try {
        if (request.length > MAX_REQUEST) throw new Error('För stort meddelande från RDP-klienten.');
        answerRequest();
      } catch (e) { end(plain(e.message)); }
    },
    ack(n) {
      if (!(n > 0)) return;
      unacked = Math.max(0, unacked - n);
      if (!closed && request === null && unacked < HIGH_WATER / 2) live.secure.resume();
    },
    /** Skrivbordet visas: inloggningen lyckades. */
    ready() {
      clearTimeout(timer);
      if (passwordToSave === null) return;
      try { deps.secrets.set(pwId, passwordToSave); } catch { status('Lösenordet kunde inte sparas.'); }
      passwordToSave = null;
    },
    close: () => end(null),
  };
}

module.exports = { openRdp, splitUser, der, readDer, parseRequest, buildResponse, checkConfirm, REQUEST };
