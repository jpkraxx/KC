'use strict';
// Slår ihop privat nyckel och certifikat till en PFX-fil (PKCS#12), till exempel för IIS.
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { tlv, seq, set, octets, int, oid } = require('./cert');

const ROUNDS = 100000;
const NULL = Buffer.from([0x05, 0x00]);
const P12 = '1.2.840.113549.1.12';
const DATA = '1.2.840.113549.1.7.1';
const number = (n) => int(Buffer.from(n.toString(16).padStart(n.toString(16).length + (n.toString(16).length % 2), '0'), 'hex'));
const ctx0 = (...p) => tlv(0xa0, ...p);
const bmp = (s) => Buffer.from(s, 'utf16le').swap16();

/** Nyckelhärledning enligt RFC 7292, bilaga B. id: 1 nyckel, 2 IV, 3 MAC. */
function derive(password, salt, id, hash, size) {
  const block = 64;
  const fill = (b) => Buffer.alloc(block * Math.ceil(b.length / block), b);
  const input = Buffer.concat([fill(salt), fill(Buffer.concat([bmp(password), Buffer.from([0, 0])]))]);
  const out = [];
  for (let have = 0; have < size;) {
    let a = crypto.createHash(hash).update(Buffer.alloc(block, id)).update(input).digest();
    for (let i = 1; i < ROUNDS; i++) a = crypto.createHash(hash).update(a).digest();
    out.push(a);
    have += a.length;
    const b = Buffer.alloc(block, a);
    for (let start = 0; start < input.length; start += block) {
      let carry = 1;
      for (let i = block - 1; i >= 0; i--) {
        carry += input[start + i] + b[i];
        input[start + i] = carry & 255;
        carry >>= 8;
      }
    }
  }
  return Buffer.concat(out).subarray(0, size);
}

async function encrypt(plain, password, legacy) {
  const salt = crypto.randomBytes(legacy ? 8 : 16);
  if (legacy) {
    const c = crypto.createCipheriv('des-ede3-cbc', derive(password, salt, 1, 'sha1', 24), derive(password, salt, 2, 'sha1', 8));
    return { algorithm: seq(oid(`${P12}.1.3`), seq(octets(salt), number(ROUNDS))), data: Buffer.concat([c.update(plain), c.final()]) };
  }
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv('aes-256-cbc', await promisify(crypto.pbkdf2)(password, salt, ROUNDS, 32, 'sha256'), iv);
  const kdf = seq(oid('1.2.840.113549.1.5.12'), seq(octets(salt), number(ROUNDS), seq(oid('1.2.840.113549.2.9'), NULL)));
  return {
    algorithm: seq(oid('1.2.840.113549.1.5.13'), seq(kdf, seq(oid('2.16.840.1.101.3.4.1.42'), octets(iv)))),
    data: Buffer.concat([c.update(plain), c.final()]),
  };
}

function readKey(data, passphrase) {
  const text = data.toString('latin1');
  const locked = /ENCRYPTED/.test(text);
  if (locked && !passphrase) throw new Error('Nyckeln har en lösenfras. Skriv in den.');
  const pem = /-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----[\s\S]+?-----END \1PRIVATE KEY-----/.exec(text)?.[0];
  if (/BEGIN OPENSSH/.test(text)) throw new Error('Det där är en SSH-nyckel. Välj nyckeln som certifikatet skapades med.');
  for (const opts of pem ? [{ key: pem }] : ['pkcs8', 'pkcs1', 'sec1'].map((type) => ({ key: data, format: 'der', type }))) {
    try { return crypto.createPrivateKey({ ...opts, ...(passphrase ? { passphrase } : {}) }); } catch { /* provar nästa format */ }
  }
  throw new Error(locked ? 'Lösenfrasen för nyckeln stämmer inte.' : 'Nyckelfilen går inte att läsa. Den ska vara en privat nyckel i PEM- eller DER-format.');
}

/** Läser ett DER-element. Filen kan vara trasig eller elak, så längden kontrolleras alltid. */
function element(buf, at = 0) {
  let len = buf[at + 1];
  let start = at + 2;
  if (len > 0x80 && len <= 0x84) {
    const n = len & 0x7f;
    if (start + n > buf.length) throw new Error('trasig');
    len = buf.readUIntBE(start, n);
    start += n;
  } else if (!(len < 0x80)) throw new Error('trasig');
  if (start + len > buf.length) throw new Error('trasig');
  return { tag: buf[at], body: buf.subarray(start, start + len), raw: buf.subarray(at, start + len), end: start + len };
}

function elements(buf) {
  const out = [];
  for (let at = 0; at < buf.length;) {
    if (out.length >= 200) throw new Error('för många');
    out.push(element(buf, at));
    at = out.at(-1).end;
  }
  return out;
}

const SIGNED = oid('1.2.840.113549.1.7.2');

/** Certifikaten i en .p7b-fil (PKCS#7). Signaturer i filen används inte. */
function fromP7b(der) {
  const [type, content] = elements(element(der).body);
  if (!type.raw.equals(SIGNED) || content.tag !== 0xa0) throw new Error('inte PKCS#7');
  const certs = elements(element(content.body).body).find((e) => e.tag === 0xa0);
  return certs ? elements(certs.body).filter((e) => e.tag === 0x30).map((e) => new crypto.X509Certificate(e.raw)) : [];
}

function readCerts(files) {
  const found = new Map();
  for (const data of files) {
    const text = data.toString('latin1');
    const blocks = [...text.matchAll(/-----BEGIN ((?:TRUSTED |X509 )?CERTIFICATE|PKCS7|PKCS #7 SIGNED DATA|CMS)-----([\s\S]+?)-----END \1-----/g)].map((m) => m[0].includes('TRUSTED') ? m[0] : Buffer.from(m[2], 'base64'));
    if (/BEGIN (NEW )?CERTIFICATE REQUEST/.test(text) && !blocks.length) throw new Error('Det där är ansökan (CSR). Välj certifikatet som du fick tillbaka från utfärdaren.');
    for (const b of blocks.length ? blocks : [data]) {
      let list;
      try { list = [new crypto.X509Certificate(b)]; } catch {
        try { list = fromP7b(b); } catch { throw new Error('En certifikatfil går inte att läsa. Använd .crt, .cer, .pem eller .p7b.'); }
        if (!list.length) throw new Error('P7b-filen innehåller inga certifikat.');
      }
      for (const c of list) found.set(c.fingerprint256, c);
    }
  }
  if (found.size > 50) throw new Error('Filerna innehåller för många certifikat.');
  return [...found.values()];
}

/** o: { key, certs: [Buffer], passphrase, password, legacy }. Ger filens innehåll och uppgifter om certifikatet. */
async function createPfx(o) {
  const password = String(o.password ?? '');
  if (!password) throw new Error('Skriv ett lösenord för PFX-filen.');
  if (!/^[\x20-\x7e]{1,128}$/.test(password)) throw new Error('Lösenordet får bara innehålla a–z, A–Z, siffror och vanliga specialtecken. Annars kan olika program tolka det olika.');
  const key = readKey(o.key, o.passphrase);
  const all = readCerts(o.certs);
  const leaf = all.find((c) => c.checkPrivateKey(key));
  if (!leaf) throw new Error('Nyckeln hör inte till något av certifikaten.');
  const issued = (by, c) => c.checkIssued(by) && c.verify(by.publicKey);
  // Kedjan i ordning: utfärdaren av det förra certifikatet kommer härnäst
  const chain = [leaf];
  for (let next; (next = all.find((c) => !chain.includes(c) && issued(c, chain.at(-1))));) chain.push(next);
  const self = leaf.issuer === leaf.subject && leaf.verify(leaf.publicKey);

  const name = /(?:^|\n)CN=(.+)/.exec(leaf.subject)?.[1] || leaf.subjectAltName?.replace(/^.*?:/, '').split(',')[0] || 'certifikat';
  const id = crypto.createHash('sha1').update(leaf.raw).digest();
  const attribute = (o2, value) => seq(oid(o2), set(value));
  const mine = set(...[attribute('1.2.840.113549.1.9.20', tlv(0x1e, bmp(name))), attribute('1.2.840.113549.1.9.21', octets(id))].sort(Buffer.compare));
  const certBags = seq(...chain.map((c, i) => seq(oid(`${P12}.10.1.3`), ctx0(seq(oid('1.2.840.113549.1.9.22.1'), ctx0(octets(c.raw)))), ...(i ? [] : [mine]))));
  const locked = await encrypt(certBags, password, o.legacy);
  const lockedKey = await encrypt(key.export({ type: 'pkcs8', format: 'der' }), password, o.legacy);
  const keyBags = seq(seq(oid(`${P12}.10.1.2`), ctx0(seq(lockedKey.algorithm, octets(lockedKey.data))), mine));
  const safe = seq(
    seq(oid('1.2.840.113549.1.7.6'), ctx0(seq(number(0), seq(oid(DATA), locked.algorithm, tlv(0x80, locked.data))))),
    seq(oid(DATA), ctx0(octets(keyBags))),
  );
  const [hash, hashOid, size] = o.legacy ? ['sha1', '1.3.14.3.2.26', 20] : ['sha256', '2.16.840.1.101.3.4.2.1', 32];
  const salt = crypto.randomBytes(16);
  const mac = crypto.createHmac(hash, derive(password, salt, 3, hash, size)).update(safe).digest();
  return {
    data: seq(number(3), seq(oid(DATA), ctx0(octets(safe))), seq(seq(seq(oid(hashOid), NULL), octets(mac)), octets(salt), number(ROUNDS))),
    name,
    until: new Date(leaf.validTo).toISOString(),
    count: chain.length,
    unused: all.length - chain.length,
    missingChain: !self && chain.length === 1,
  };
}

module.exports = { createPfx, readCerts };
