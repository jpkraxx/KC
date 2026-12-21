'use strict';
// SSH-delen. Känner inte till Electron, så den kan återanvändas i t.ex. en webbversion.
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const { Client, utils } = require('ssh2');
const { isWin } = require('./platform');

const AGENT_PIPE = 'openssh-ssh-agent';
const HIGH_WATER = 1 << 20;
const HANDSHAKE_MS = 15000;
const LOGIN_MS = 90000; // rymmer godkännande i telefonen
// SHA-1-signaturer (ssh-rsa) är avstängda, som i OpenSSH 8.8 och senare.
const HOST_KEY_ALGOS = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256'];

/** Text från servern får aldrig styra terminalen eller se ut som flera rader. */
const plain = (s) => String(s ?? '').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim().slice(0, 300);

class Cancelled extends Error {
  constructor() { super('Avbrutet.'); }
}

/** Adressen till en igång ssh-agent, annars null. */
function agentAddress() {
  if (!isWin) return process.env.SSH_AUTH_SOCK && fs.existsSync(process.env.SSH_AUTH_SOCK) ? process.env.SSH_AUTH_SOCK : null;
  try { return fs.readdirSync('\\\\.\\pipe\\').includes(AGENT_PIPE) ? `\\\\.\\pipe\\${AGENT_PIPE}` : null; } catch { return null; }
}

const fingerprint = (key) => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;

function keyType(blob) {
  return blob.subarray(4, 4 + blob.readUInt32BE(0)).toString('latin1');
}

function explain(err, host) {
  const where = `${host.host}:${host.port}`;
  const map = {
    ENOTFOUND: `Hittar inte ${host.host}. Kontrollera namnet och att du är på rätt nät eller VPN.`,
    ETIMEDOUT: `Inget svar från ${where}. Kontrollera nät eller VPN.`,
    EHOSTUNREACH: `${where} går inte att nå. Kontrollera nät eller VPN.`,
    ECONNREFUSED: `${where} nekade anslutningen. ${host.protocol === 'rdp' ? 'Fjärrskrivbord kanske inte är påslaget.' : 'SSH-tjänsten kanske inte är igång.'}`,
    ECONNRESET: `${where} bröt anslutningen.`,
  };
  if (map[err.code]) return map[err.code];
  if (/All configured authentication methods failed/.test(err.message)) return `Inloggningen som ${host.user} på ${host.host} misslyckades.`;
  return plain(err.message);
}

/**
 * deps: prompt(fråga), readKey(host), known.get/set(id), secrets.get/set(id), notice(text)
 */
function connectOne(host, sock, deps, onClient, via = '') {
  return new Promise((resolve, reject) => {
    const client = new Client();
    onClient(client);
    let settled = false;
    let cancelled = false;
    let hostKeyError = null;
    let passwordToSave = null;
    const fail = (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(cancelled ? new Cancelled() : hostKeyError || new Error(explain(err, host)));
      }
      client.destroy();
    };
    let timer;
    const arm = (ms) => {
      clearTimeout(timer);
      if (!settled) timer = setTimeout(() => fail(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), ms);
    };
    arm(HANDSHAKE_MS);

    const ask = async (q) => {
      clearTimeout(timer); // användaren får ta den tid som behövs
      const answer = await deps.prompt({ host: host.name || host.host, ...q });
      arm(LOGIN_MS);
      if (!answer) { cancelled = true; throw new Cancelled(); }
      return answer;
    };

    // --- Värdnyckel ---
    // Samma interna adress bakom olika hoppvärdar är olika servrar.
    const knownId = `${via}${host.host.toLowerCase()}:${host.port}`;
    const pinned = deps.known.get(knownId);
    let accepted = null;
    const verify = async (blob) => {
      // Körs även vid varje nyckelbyte under sessionen, så läs alltid det aktuella läget.
      const key = blob.toString('base64');
      if (key === accepted) return true;
      let known = deps.known.get(knownId);
      while (!known || known.key !== key) {
        const shown = known?.key;
        await askHostKey(blob, known);
        // Ett sparat lösenord skickas bara till en server vars nyckel redan är känd. Gruppens lösenord
        // är till för nya maskiner också, så där räcker det att användaren nyss godkände nyckeln.
        if (known || !host.loginFrom) saved = null;
        known = deps.known.get(knownId);
        if (known?.key === shown) {
          try { deps.known.set(knownId, { type: keyType(blob), key }); } catch { deps.notice('Serverns nyckel kunde inte sparas.'); }
          break;
        }
      }
      accepted = key;
      arm(LOGIN_MS);
      return true;
    };
    const askHostKey = (blob, known) => ask({
        type: known ? 'hostkey-changed' : 'hostkey-new',
        address: `${host.host}:${host.port}`,
        keyType: keyType(blob),
        fingerprint: fingerprint(blob),
        oldFingerprint: known ? fingerprint(Buffer.from(known.key, 'base64')) : undefined,
      });

    // --- Inloggning: nyckel, agent, lösenord, interaktivt ---
    const username = host.user;
    const tries = { password: 0, kbd: 0 };
    const pwId = host.pwId !== undefined ? host.pwId : host.id ? `pw:${host.id}` : null;
    let saved = pwId ? deps.secrets.get(pwId) : null;
    const queue = ['key', 'agent'];

    let keyAuth;
    let refilled = false;
    const loadKey = async () => {
      if (keyAuth) return keyAuth;
      let data;
      try { data = await deps.readKey(host); } catch (e) {
        deps.notice(`Nyckeln kunde inte läsas (${e.code || 'fel'}). Provar andra sätt att logga in.`);
        return null;
      }
      if (!data) return null;
      let passphrase;
      let parsed = utils.parseKey(data);
      for (let i = 0; parsed instanceof Error && /passphrase|encrypted/i.test(parsed.message) && i < 3; i++) {
        passphrase = (await ask({ type: 'secret', title: 'Lösenfras för nyckeln', retry: i > 0, canSave: false })).value;
        parsed = utils.parseKey(data, passphrase);
        if (parsed instanceof Error) parsed = new Error('passphrase');
      }
      if (parsed instanceof Error) {
        deps.notice(/^PuTTY-User-Key-File-3/.test(data.toString('latin1', 0, 40))
          ? 'Nyckeln är i PuTTY-format 3, som inte stöds. Exportera den som OpenSSH-nyckel i PuTTYgen.'
          : 'Nyckeln kunde inte användas. Provar andra sätt att logga in.');
        return null;
      }
      keyAuth = { type: 'publickey', username, key: data, passphrase };
      return keyAuth;
    };

    const nextAuth = async (left, partial) => {
      // Servern kan kräva lösenord först och nyckel sedan
      if (partial && !refilled && !queue.length && left?.includes('publickey')) { refilled = true; queue.push('key', 'agent'); }
      while (queue.length) {
        const step = queue.shift();
        if (left && !left.includes('publickey')) continue;
        if (step === 'key' && host.key) {
          const k = await loadKey();
          if (k) return k;
        }
        if (step === 'agent' && agentAddress()) return { type: 'agent', username, agent: agentAddress() };
      }
      if (!left) return { type: 'none', username }; // tar reda på vad servern tillåter
      if (left.includes('password') && tries.password < 3) {
        const retry = tries.password++ > 0;
        let password = saved;
        saved = null;
        if (password === null || password === undefined) {
          const a = await ask({ type: 'secret', title: `Lösenord för ${username}`, retry, canSave: !!pwId, saveFor: host.loginFrom });
          password = a.value;
          passwordToSave = a.save ? password : null;
        }
        return { type: 'password', username, password };
      }
      if (left.includes('keyboard-interactive') && tries.kbd < 3) {
        const retry = tries.kbd++ > 0;
        return {
          type: 'keyboard-interactive',
          username,
          prompt: async (_name, instructions, _lang, prompts, finish) => {
            try {
              const answers = [];
              for (const p of prompts) {
                if (saved && !p.echo && prompts.length === 1 && /passw|lösen/i.test(p.prompt)) {
                  answers.push(saved);
                  saved = null;
                } else {
                  answers.push((await ask({
                    type: p.echo ? 'text' : 'secret', fromServer: true, title: plain(p.prompt), detail: plain(instructions), retry, canSave: false,
                  })).value);
                }
              }
              finish(answers);
            } catch (e) { fail(e); }
          },
        };
      }
      return false;
    };

    client.on('ready', () => {
      clearTimeout(timer);
      settled = true;
      if (pwId && passwordToSave !== null) {
        try { deps.secrets.set(pwId, passwordToSave); } catch { deps.notice('Lösenordet kunde inte sparas.'); }
      }
      resolve(client);
    });
    client.on('error', (e) => { if (e.level !== 'agent') fail(e); });
    client.on('change password', () => fail(new Error('Lösenordet har gått ut och måste bytas på servern.')));
    client.on('close', () => fail(new Error('Anslutningen stängdes av servern.')));

    const opts = {
      username,
      readyTimeout: 0, // egen tidsgräns ovan, så att frågor inte avbryts
      keepaliveInterval: 30000,
      keepaliveCountMax: 4,
      authHandler: (left, partial, next) => { nextAuth(left, partial).then(next).catch(fail); },
      hostVerifier: (blob, done) => {
        verify(blob).then(done).catch((e) => {
          if (!(e instanceof Cancelled)) hostKeyError = e;
          fail(e);
        });
      },
    };
    // Be först om samma nyckeltyp som förra gången, annars ser en ny typ ut som en ändrad nyckel.
    const same = (a) => !!pinned && (a === pinned.type || (pinned.type === 'ssh-rsa' && a.startsWith('rsa-')));
    opts.algorithms = { serverHostKey: [...HOST_KEY_ALGOS.filter(same), ...HOST_KEY_ALGOS.filter((a) => !same(a))] };
    if (sock) opts.sock = sock;
    else { opts.host = host.host; opts.port = host.port; }
    try { client.connect(opts); } catch (e) { fail(e); }
  });
}

/** Lyssnar på en port i den här datorn och skickar trafiken genom servern. Bara program i datorn når porten. */
function startForward(client, f, status, sockets) {
  return new Promise((resolve) => {
    let warned = false;
    const server = net.createServer((s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
      s.on('error', () => {});
      const refuse = () => {
        s.destroy();
        if (!warned) { warned = true; status(`Servern kunde inte ansluta till ${f.host}:${f.target} för port ${f.port}.`); }
      };
      try {
        client.forwardOut('127.0.0.1', s.remotePort || 0, f.host, f.target, (e, ch) => {
          if (e) { refuse(); return; }
          ch.on('error', () => s.destroy());
          ch.on('close', () => s.destroy());
          s.on('close', () => ch.destroy());
          if (s.destroyed) { ch.destroy(); return; }
          s.pipe(ch).pipe(s);
        });
      } catch { refuse(); }
    });
    server.maxConnections = 200;
    server.on('error', (e) => {
      status(e.code === 'EADDRINUSE' ? `Port ${f.port} används redan i den här datorn, så den kopplades inte.` : `Port ${f.port} kunde inte öppnas.`);
      resolve(null);
    });
    server.listen(f.port, '127.0.0.1', () => {
      status(`localhost:${f.port} går till ${f.host}:${f.target}`);
      resolve(server);
    });
  });
}

const within = (promise) => {
  let timer;
  const late = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('Servern svarade inte på begäran.')), 60000); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};
const forwardTo = (client, from, next) => within(new Promise((res, rej) => client.forwardOut('127.0.0.1', 0, next.host, next.port,
  (e, s) => (e ? rej(new Error(`${from.host} kunde inte ansluta vidare till ${next.host}.`)) : res(s)))));

/** En ren TCP-förbindelse till target genom hoppvärdarna. connect() kan anropas flera gånger. */
function openTunnel(hops, target, deps, status, onLost) {
  const clients = [];
  let closed = false;
  const last = (async () => {
    let sock = null;
    let via = '';
    for (let i = 0; i < hops.length; i++) {
      const h = hops[i];
      status(`Ansluter till ${h.user}@${h.host}:${h.port} …`);
      const client = await connectOne(h, sock, deps, (c) => clients.push(c), via);
      if (closed) { client.destroy(); throw new Cancelled(); }
      via += `${h.host.toLowerCase()}:${h.port}>`;
      client.on('close', () => { if (!closed) onLost(); });
      if (!hops[i + 1]) return client;
      sock = await forwardTo(client, h, hops[i + 1]);
      sock.on('error', () => { if (!closed) onLost(); });
    }
    return null;
  })();
  last.catch(() => {});
  return {
    connect: async () => forwardTo(await last, hops.at(-1), target),
    close: () => { closed = true; for (const c of clients.reverse()) c.destroy(); },
  };
}

/**
 * Öppnar en terminalsession, vid behov genom hoppvärdar.
 * events: status(text), data(buffer), open(), end(felmeddelande | null, utloggad)
 */
function openSession(host, hops, size, deps, events) {
  const clients = [];
  const status = (t) => events.status(plain(t));
  let stream = null;
  let closed = false;
  let unacked = 0;
  let last = null;
  const servers = [];
  const sockets = new Set();
  const end = (message, loggedOut = false) => {
    if (closed) return;
    closed = true;
    for (const s of servers) s.close();
    for (const s of sockets) s.destroy();
    for (const c of clients.reverse()) c.destroy();
    events.end(message, loggedOut);
  };

  // En felaktig eller fientlig server får avsluta sin session, men inte störa appen.
  const guardStream = (s) => {
    const onError = () => end('Anslutningen avbröts på grund av ett protokollfel.');
    s.on('error', onError);
    s.stderr.on('error', onError);
  };

  (async () => {
    let sock = null;
    let via = '';
    const chain = [...hops, host];
    for (let i = 0; i < chain.length; i++) {
      const h = chain[i];
      status(`Ansluter till ${h.user}@${h.host}:${h.port} …`);
      const client = await connectOne(h, sock, { ...deps, notice: status }, (c) => clients.push(c), via);
      via += `${h.host.toLowerCase()}:${h.port}>`;
      if (closed) { client.destroy(); return undefined; }
      client.on('close', () => end('Anslutningen bröts.'));
      const next = chain[i + 1];
      if (next) {
        sock = await forwardTo(client, h, next);
        guardStream(sock);
      } else {
        for (const f of host.forwards || []) {
          const server = await startForward(client, f, status, sockets);
          if (server && closed) server.close();
          else if (server) servers.push(server);
        }
        if (closed) return undefined;
        last = client;
        stream = await within(new Promise((res, rej) => client.shell({ term: 'xterm-256color', ...size }, (e, s) => (e ? rej(e) : res(s)))));
      }
    }
    guardStream(stream);
    const onData = (d) => {
      unacked += d.length;
      if (unacked > HIGH_WATER) { stream.pause(); stream.stderr.pause(); }
      events.data(d);
    };
    stream.on('data', onData);
    stream.stderr.on('data', onData);
    // Servern skickar en slutkod när skalet avslutas, men inte när anslutningen bryts.
    let loggedOut = false;
    stream.on('exit', (code) => { loggedOut = typeof code === 'number'; });
    stream.on('close', () => end(null, loggedOut));
    events.open();
    return undefined;
  })().catch((e) => end(plain(e.message)));

  return {
    write: (d) => { if (stream && !closed) stream.write(d); },
    resize: (cols, rows) => {
      size = { cols, rows };
      if (stream && !closed) stream.setWindow(rows, cols, 0, 0);
    },
    ack: (n) => {
      unacked = Math.max(0, unacked - n);
      if (stream && unacked < HIGH_WATER / 2) { stream.resume(); stream.stderr.resume(); }
    },
    openSftp: () => within(new Promise((res, rej) => {
      if (!stream || closed) throw new Error('inte ansluten');
      last.sftp((e, s) => (e ? rej(e) : res(s)));
    })),
    close: () => end(null),
  };
}

module.exports = { openSession, openTunnel, fingerprint, explain, plain };
