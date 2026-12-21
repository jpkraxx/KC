'use strict';
// Skapar certifikatansökningar (CSR, PKCS#10) och självsignerade certifikat (X.509 v3) för TLS-servrar.
const crypto = require('node:crypto');
const net = require('node:net');
const { promisify } = require('node:util');
const { domainToASCII } = require('node:url');

// ---------- DER ----------
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  if (body.length < 128) return Buffer.concat([Buffer.from([tag, body.length]), body]);
  const len = [];
  for (let n = body.length; n; n = Math.floor(n / 256)) len.unshift(n % 256);
  return Buffer.concat([Buffer.from([tag, 0x80 | len.length, ...len]), body]);
};
const seq = (...p) => tlv(0x30, ...p);
const set = (...p) => tlv(0x31, ...p);
const octets = (b) => tlv(0x04, b);
const bits = (b, unused = 0) => tlv(0x03, Buffer.from([unused]), b);
const int = (b) => tlv(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
const TRUE = Buffer.from([0x01, 0x01, 0xff]);
const oid = (text) => {
  const [a, b, ...rest] = text.split('.').map(Number);
  const out = [a * 40 + b];
  for (let n of rest) {
    const part = [n % 128];
    while ((n = Math.floor(n / 128))) part.unshift(0x80 | (n % 128));
    out.push(...part);
  }
  return tlv(0x06, Buffer.from(out));
};
const time = (d) => tlv(0x17, Buffer.from(`${d.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`)); // UTCTime, gäller till 2049

// ---------- Innehåll ----------
function ipBytes(ip) {
  if (net.isIPv4(ip)) return Buffer.from(ip.split('.').map(Number));
  const [head, tail] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split('::');
  const words = (s) => (s ? s.split(':').map((w) => parseInt(w, 16)) : []);
  const [a, b] = [words(head), words(tail)];
  const all = [...a, ...Array(8 - a.length - b.length).fill(0), ...b];
  return Buffer.from(all.flatMap((w) => [w >> 8, w & 255]));
}

/** Tolkar namnen i certifikatet: DNS-namn, jokernamn (*.exempel.se) och IP-adresser. */
function parseNames(text) {
  const names = [...new Set(String(text ?? '').split(/[\s,;]+/).filter(Boolean).map((raw) => {
    if (net.isIP(raw) && !raw.includes('%')) return raw.toLowerCase();
    const star = raw.startsWith('*.');
    const host = domainToASCII(star ? raw.slice(2) : raw).toLowerCase();
    const ok = host && host.length <= 250 && !net.isIP(host) && host.split('.').every((l) => /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/.test(l));
    if (!ok || (star && !host.includes('.'))) throw new Error(`"${raw.slice(0, 80)}" är inget giltigt DNS-namn eller IP-adress. Skriv utan https:// och port.`);
    return (star ? '*.' : '') + host;
  }))];
  if (!names.length) throw new Error('Skriv minst ett namn, till exempel server.exempel.se.');
  if (names.length > 100) throw new Error('Högst 100 namn får plats.');
  return names;
}

function subject(names, o) {
  const country = String(o.country ?? '').trim().toUpperCase();
  if (country && !/^[A-Z]{2}$/.test(country)) throw new Error('Landet ska vara två bokstäver, till exempel SE.');
  const parts = [['2.5.4.6', country, 0x13, 2], ['2.5.4.8', o.state, 0x0c, 128], ['2.5.4.7', o.city, 0x0c, 128],
    ['2.5.4.10', o.org, 0x0c, 64], ['2.5.4.11', o.unit, 0x0c, 64], ['2.5.4.3', names.find((n) => n.length <= 64), 0x0c, 64]];
  return seq(...parts.map(([id, v, tag, max]) => {
    const s = String(v ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim();
    if ([...s].length > max) throw new Error(`"${s.slice(0, 30)}…" är för långt. Högst ${max} tecken.`);
    return s ? set(seq(oid(id), tlv(tag, Buffer.from(s)))) : Buffer.alloc(0);
  }));
}

function extensions(names, rsa, extra = []) {
  const san = seq(...names.map((n) => (net.isIP(n) ? tlv(0x87, ipBytes(n)) : tlv(0x82, Buffer.from(n)))));
  return seq(
    seq(oid('2.5.29.17'), octets(san)),
    // digitalSignature, och keyEncipherment för RSA
    seq(oid('2.5.29.15'), TRUE, octets(rsa ? bits(Buffer.from([0xa0]), 5) : bits(Buffer.from([0x80]), 7))),
    seq(oid('2.5.29.37'), octets(seq(oid('1.3.6.1.5.5.7.3.1')))), // serverAuth
    ...extra,
  );
}

const pem = (label, der) => `-----BEGIN ${label}-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;
const KEYS = { rsa2048: ['rsa', { modulusLength: 2048 }], rsa4096: ['rsa', { modulusLength: 4096 }], p256: ['ec', { namedCurve: 'P-256' }] };

/** o: { kind: 'csr' | 'self', names, key, days, passphrase, org, unit, city, state, country }. Ger PEM-texter. */
async function createCertificate(o) {
  const names = parseNames(o.names);
  const who = subject(names, o);
  if (!Object.hasOwn(KEYS, o.key)) throw new Error('Okänd nyckeltyp.');
  if (o.kind !== 'csr' && o.kind !== 'self') throw new Error('Okänd certifikattyp.');
  const days = Number(o.days);
  if (o.kind === 'self' && !(Number.isInteger(days) && days >= 1 && days <= 3650)) throw new Error('Giltighetstiden ska vara 1 till 3650 dagar.');
  const [type, opts] = KEYS[o.key];
  const { publicKey, privateKey } = await promisify(crypto.generateKeyPair)(type, opts);
  const rsa = type === 'rsa';
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const algorithm = rsa ? seq(oid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00])) : seq(oid('1.2.840.10045.4.3.2'));
  const signed = (body) => seq(body, algorithm, bits(crypto.sign('sha256', body, privateKey)));

  const out = {
    names,
    key: privateKey.export({ type: 'pkcs8', format: 'pem', ...(o.passphrase ? { cipher: 'aes-256-cbc', passphrase: String(o.passphrase) } : {}) }),
  };
  if (o.kind === 'csr') {
    const attributes = tlv(0xa0, seq(oid('1.2.840.113549.1.9.14'), set(extensions(names, rsa))));
    out.text = pem('CERTIFICATE REQUEST', signed(seq(int(Buffer.from([0])), who, spki, attributes)));
    return out;
  }
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40; // positivt och utan inledande nolla
  const from = new Date(Date.now() - 5 * 60000); // tål att serverns klocka går lite efter
  const until = new Date(Date.now() + days * 86400000);
  const keyId = crypto.createHash('sha1').update(publicKey.export({ type: 'spki', format: 'der' })).digest();
  const extra = [seq(oid('2.5.29.19'), TRUE, octets(seq())), seq(oid('2.5.29.14'), octets(octets(keyId)))]; // inte CA, nyckel-id
  const der = signed(seq(tlv(0xa0, int(Buffer.from([2]))), int(serial), algorithm, who, seq(time(from), time(until)), who, spki, tlv(0xa3, extensions(names, rsa, extra))));
  out.text = pem('CERTIFICATE', der);
  out.until = until.toISOString();
  out.fingerprint = new crypto.X509Certificate(der).fingerprint256;
  return out;
}

module.exports = { createCertificate, parseNames, tlv, seq, set, octets, int, oid };
