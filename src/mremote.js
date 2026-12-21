'use strict';
// Läser anslutningsfilen från mRemoteNG (confCons.xml). Filen ändras aldrig.
// Lösenord avkodas bara när användaren har bett om det, se readPassword.
const { pbkdf2Sync, createDecipheriv } = require('node:crypto');
const { validPort } = require('./parse');

const STANDARD = 'mR3m'; // används av mRemoteNG när inget eget huvudlösenord är satt
const MAX_NODES = 20000;
const MAX_DEPTH = 50;
const { findLogin } = require('./groups');

const PROTOCOLS = { RDP: 'rdp', SSH2: 'ssh' };
const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

const unescape = (s) => s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex, dec, name) => {
  if (name) return ENTITIES[name] ?? all;
  const n = hex ? parseInt(hex, 16) : Number(dec);
  return n <= 0x10ffff ? String.fromCodePoint(n) : all;
});

/** Enkel läsare för just det här formatet: taggar, attribut och rottext. DTD och egna entiteter tillåts inte. */
function parseXml(text) {
  const root = { name: '', attrs: {}, children: [], text: '' };
  const stack = [root];
  let at = 0, count = 0;
  const bad = () => { throw new Error('Filen är inte en giltig anslutningsfil från mRemoteNG.'); };
  const attr = /\s+([\w:.-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
  while (at < text.length) {
    const open = text.indexOf('<', at);
    const top = stack[stack.length - 1];
    top.text += text.slice(at, open < 0 ? undefined : open);
    if (open < 0) break;
    const skip = text.startsWith('<?', open) ? '?>' : text.startsWith('<!--', open) ? '-->' : null;
    if (skip) {
      const end = text.indexOf(skip, open + 2);
      if (end < 0) bad();
      at = end + skip.length;
      continue;
    }
    const m = /^<(\/?)([A-Za-z_][\w:.-]*)/.exec(text.slice(open, open + 200));
    if (!m) bad();
    at = open + m[0].length;
    const attrs = Object.create(null);
    for (;;) {
      attr.lastIndex = at;
      const a = attr.exec(text);
      if (!a) break;
      attrs[a[1]] = unescape(a[2] ?? a[3]);
      at = attr.lastIndex;
    }
    while (/\s/.test(text[at] || '')) at++;
    const empty = text[at] === '/';
    if (empty) at++;
    if (text[at] !== '>') bad();
    at++;
    if (m[1]) {
      if (stack.length < 2 || stack.pop().name !== m[2]) bad();
      continue;
    }
    if (++count > MAX_NODES || stack.length > MAX_DEPTH) throw new Error('Filen från mRemoteNG är för stor.');
    const node = { name: m[2], attrs, children: [], text: '' };
    top.children.push(node);
    if (!empty) stack.push(node);
  }
  if (stack.length !== 1) bad();
  return root;
}

/** AES-256-GCM: salt (16), nonce (16), data och tagg (16). Saltet ingår i äkthetskontrollen. */
function decrypt(b64, password, iterations) {
  const b = Buffer.from(b64, 'base64');
  if (b.length < 48) throw new Error('För kort');
  const salt = b.subarray(0, 16);
  const key = pbkdf2Sync(Buffer.from(password, 'latin1'), salt, iterations, 32, 'sha1');
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(16, 32), { authTagLength: 16 });
  d.setAAD(salt);
  d.setAuthTag(b.subarray(-16));
  return Buffer.concat([d.update(b.subarray(32, -16)), d.final()]).toString('utf8');
}

const yes = (v) => /^true$/i.test(v || '');
const needPassword = () => Object.assign(new Error('Filen skyddas av ett huvudlösenord.'), { code: 'MASTER' });

/**
 * Ger { hosts, skipped, readPassword }. hosts innehåller aldrig lösenord, bara hasPassword.
 * skipped räknar anslutningar med protokoll som appen inte har.
 */
function parseMremote(text, master) {
  const doc = parseXml(text.replace(/^\uFEFF/, ''));
  const root = doc.children.find((n) => /^(?:\w+:)?Connections$/.test(n.name));
  if (!root) throw new Error('Filen är inte en anslutningsfil från mRemoteNG.');
  const a = root.attrs;
  const iterations = Math.trunc(Number(a.KdfIterations)) || 1000;
  const canDecrypt = (a.EncryptionEngine || '') === 'AES' && a.BlockCipherMode === 'GCM' && iterations > 0 && iterations <= 1e7;
  const password = master || STANDARD;

  let unlocked = false;
  if (canDecrypt && a.Protected) {
    try { unlocked = /^ThisIs(Not)?Protected$/.test(decrypt(a.Protected, password, iterations)); } catch { /* fel huvudlösenord */ }
  }
  if (master && !unlocked) throw Object.assign(new Error('Fel huvudlösenord.'), { code: 'MASTER' });

  let nodes = root.children;
  if (yes(a.FullFileEncryption)) {
    if (!canDecrypt) throw new Error('Filen är krypterad på ett sätt som inte stöds.');
    if (!unlocked) throw needPassword();
    nodes = parseXml(decrypt(root.text.trim(), password, iterations)).children;
  }

  const hosts = [];
  const logins = []; // mappar med egen inloggning
  const secret = [];
  const INHERITED = ['Username', 'Domain', 'Password'];
  const pathOf = (trail) => trail.filter(Boolean).join(' / ').slice(0, 100);
  // Domänen skrivs ibland i användarfältet
  const account = (own) => {
    const both = /^([^\\]*)\\(.+)$/.exec(own.Username.trim());
    return both ? { user: both[2], domain: both[1] === '.' ? '' : both[1] } : { user: own.Username.trim(), domain: own.Domain.trim() };
  };
  const skipped = {};
  const walk = (list, parent, trail) => {
    for (const n of list) {
      if (n.name !== 'Node') continue;
      const v = n.attrs;
      // Ett ärvt värde kommer från mappen ovanför, som i sin tur kan ha ärvt sitt.
      const take = (key) => (parent && yes(v[`Inherit${key}`]) ? parent[key] : v[key] || '');
      const own = {};
      for (const k of ['Username', 'Domain', 'Password', 'Port', 'Protocol', 'RDGatewayUsageMethod', 'RDGatewayHostname']) own[k] = take(k);
      const name = (v.Name || '').trim();
      if (v.Type === 'Container') {
        const path = pathOf([...trail, name]);
        const a = account(own);
        if (path && a.user && !(parent && INHERITED.every((k) => yes(v[`Inherit${k}`]))) && !logins.some((l) => l.path === path)) {
          logins.push({ path, ...a, secret: own.Password ? secret.push(own.Password) - 1 : undefined });
        }
        walk(n.children, own, [...trail, name]);
        continue;
      }
      const protocol = Object.hasOwn(PROTOCOLS, own.Protocol) ? PROTOCOLS[own.Protocol] : null;
      const host = (v.Hostname || '').trim();
      if (!protocol || !host) {
        const why = protocol ? 'utan adress' : own.Protocol || 'okänt';
        skipped[why] = (skipped[why] || 0) + 1;
        continue;
      }
      const { user, domain } = protocol === 'rdp' ? account(own) : { user: own.Username.trim(), domain: '' };
      const group = pathOf(trail);
      const wants = !!parent && INHERITED.every((k) => (k === 'Domain' && protocol === 'ssh') || yes(v[`Inherit${k}`]));
      const gateway = protocol === 'rdp' && own.RDGatewayUsageMethod && own.RDGatewayUsageMethod !== 'Never';
      hosts.push({
        name: name || host, host, protocol,
        port: validPort(own.Port) || (protocol === 'rdp' ? 3389 : 22),
        user, domain,
        group, inherit: wants || undefined,
        jump: '', key: null, source: 'mRemoteNG',
        unsupported: [...(gateway ? ['RD Gateway'] : []), ...(v.SSHTunnelConnectionName ? ['SSH-tunnel'] : [])],
        hasPassword: !!own.Password,
        secret: own.Password ? secret.push(own.Password) - 1 : undefined,
      });
    }
  };
  walk(nodes, null, []);
  // Arvet behålls bara när appens regler ger samma inloggning som mRemoteNG.
  for (const h of hosts) {
    const g = h.inherit && findLogin(logins, h.group);
    if (!g || g.user !== h.user || (h.protocol === 'rdp' && g.domain !== h.domain) || (secret[g.secret] || '') !== (secret[h.secret] || '')) h.inherit = undefined;
  }

  return {
    hosts, logins, skipped, canReadPasswords: unlocked,
    /** Lösenordet för ett secret från hosts eller logins, eller '' om det saknas. Kastar om det inte går att läsa. */
    readPassword(i) {
      if (!secret[i]) return '';
      if (!unlocked) throw needPassword();
      return decrypt(secret[i], password, iterations);
    },
  };
}

module.exports = { parseMremote };
