'use strict';
// Uppdateringskontroll. Källan är en https-adress eller en mapp (t.ex. \\server\delning).
// latest.json är signerad med Ed25519, så en ändrad fil på servern avvisas.
const { createHash, sign, verify } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const payload = (m) => Buffer.from(JSON.stringify([m.version, m.file, m.sha256, m.size, m.notes || '']));
const signManifest = (m, privateKey) => ({ ...m, signature: sign(null, payload(m), privateKey).toString('base64') });

function isNewer(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

async function readBody(response, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of response.body) {
    size += c.length;
    if (size > limit) throw new Error('filen är för stor');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function read(source, name, fetchFn, limit, timeout) {
  if (/^https:\/\//i.test(source)) {
    const r = await fetchFn(`${source.replace(/\/+$/, '')}/${name}`, { cache: 'no-store', signal: AbortSignal.timeout(timeout) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return readBody(r, limit);
  }
  if (/^[a-z]+:\/\//i.test(source)) throw new Error('Uppdateringsadressen måste börja med https://.');
  const file = path.join(source, name);
  if ((await fs.promises.stat(file)).size > limit) throw new Error('filen är för stor');
  return fs.promises.readFile(file);
}

async function checkUpdate({ source, publicKey }, current, fetchFn) {
  if (!source) return { current, configured: false };
  let m;
  try { m = JSON.parse((await read(source, 'latest.json', fetchFn, 65536, 20000)).toString('utf8')); } catch (e) {
    throw new Error(`Uppdateringsservern kunde inte läsas (${e.code || e.message}).`);
  }
  let ok = false;
  try { ok = verify(null, payload(m), publicKey, Buffer.from(m.signature, 'base64')); } catch { /* ogiltig */ }
  if (!ok || !Number.isInteger(m.size) || !/^\d+\.\d+\.\d+$/.test(m.version) || !/^[\w.-]+\.exe$/.test(m.file)) {
    throw new Error('Uppdateringen har ingen giltig signatur och ignorerades.');
  }
  return { current, configured: true, newer: isNewer(m.version, current), version: m.version, notes: m.notes || '', manifest: m };
}

async function downloadUpdate({ source }, manifest, dir, fetchFn) {
  const data = await read(source, manifest.file, fetchFn, manifest.size, 30 * 60000);
  if (createHash('sha256').update(data).digest('hex') !== manifest.sha256) throw new Error('Den nedladdade filen är skadad eller ändrad. Inget installerades.');
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, manifest.file);
  await fs.promises.writeFile(file, data);
  return file;
}

module.exports = { checkUpdate, downloadUpdate, signManifest, isNewer };
