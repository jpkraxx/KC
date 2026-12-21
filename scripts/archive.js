'use strict';
// Läser zip och skriver tar och deb med rätt rättigheter och länkar, vilket Windows egna verktyg inte klarar.
const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');
const zlib = require('node:zlib');

/** Alla poster i en zip: { name, mode, type: 'file'|'dir'|'link', data() }. Checksumman kontrolleras. */
function readZip(file) {
  const b = fs.readFileSync(file);
  const end = b.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0) throw new Error(`${file} är ingen zip-fil.`);
  const count = b.readUInt16LE(end + 10);
  let p = b.readUInt32LE(end + 16);
  if (p === 0xffffffff || count === 0xffff) throw new Error('zip64 stöds inte.');
  const out = [];
  for (let i = 0; i < count; i++) {
    if (b.readUInt32LE(p) !== 0x02014b50) throw new Error('Zip-filen är skadad.');
    const method = b.readUInt16LE(p + 10);
    const crc = b.readUInt32LE(p + 16);
    const packed = b.readUInt32LE(p + 20);
    const nameLength = b.readUInt16LE(p + 28);
    const mode = b.readUInt32LE(p + 38) >>> 16;
    const at = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + nameLength);
    p += 46 + nameLength + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
    if (name.startsWith('/') || name.split('/').includes('..')) throw new Error(`Otillåtet namn i zip-filen: ${name}`);
    const type = name.endsWith('/') ? 'dir' : (mode & 0o170000) === 0o120000 ? 'link' : 'file';
    out.push({ name: name.replace(/\/$/, ''), mode: mode & 0o777, type, data() {
      const start = at + 30 + b.readUInt16LE(at + 26) + b.readUInt16LE(at + 28);
      const raw = b.subarray(start, start + packed);
      const data = method === 8 ? zlib.inflateRawSync(raw) : method === 0 ? raw : null;
      if (!data || zlib.crc32(data) !== crc) throw new Error(`${name} är skadad i zip-filen.`);
      return data;
    } });
  }
  return out;
}

function* tarBlocks(entries, mtime) {
  const header = (name, type, size, mode, link = '') => {
    const h = Buffer.alloc(512);
    const oct = (v, at, len) => h.write(v.toString(8).padStart(len - 1, '0'), at, 'latin1');
    h.write(name, 0, 100, 'utf8');
    oct(mode, 100, 8); oct(0, 108, 8); oct(0, 116, 8); oct(size, 124, 12); oct(mtime, 136, 12);
    h.write('        ', 148, 'latin1');
    h.write(type, 156, 'latin1');
    h.write(link, 157, 100, 'utf8');
    h.write('ustar\x0000root', 257, 'latin1');
    h.write('root', 297, 'latin1');
    h.write(`${h.reduce((a, x) => a + x, 0).toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    return h;
  };
  const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);
  for (const e of entries) {
    const name = e.type === 'dir' ? `${e.name}/` : e.name;
    const data = e.type === 'file' ? e.data() : Buffer.alloc(0);
    const link = e.type === 'link' ? e.data().toString('utf8') : '';
    // Långa namn skrivs som GNU-tillägg
    for (const [text, type] of [[link, 'K'], [name, 'L']]) {
      const t = Buffer.from(`${text}\0`);
      if (t.length > 101) { yield header('././@LongLink', type, t.length, 0o644); yield t; yield pad(t.length); }
    }
    yield header(name, { file: '0', link: '2', dir: '5' }[e.type], data.length, e.mode || (e.type === 'file' ? 0o644 : 0o755), link);
    if (data.length) { yield data; yield pad(data.length); }
  }
  yield Buffer.alloc(1024);
}

const now = () => Math.floor(Date.now() / 1000);
const writeTarGz = (file, entries) => pipeline(Readable.from(tarBlocks(entries, now())), zlib.createGzip({ level: 9 }), fs.createWriteStream(file));

/** En .deb är ett ar-arkiv med tre delar. */
async function writeDeb(file, control, entries) {
  const part = `${file}.data`;
  await writeTarGz(part, entries);
  const data = fs.readFileSync(part);
  fs.rmSync(part);
  const meta = zlib.gzipSync(Buffer.concat([...tarBlocks(control, now())]));
  const ar = (name, body) => [Buffer.from(`${name.padEnd(16)}${String(now()).padEnd(12)}${'0'.padEnd(6)}${'0'.padEnd(6)}${'100644'.padEnd(8)}${String(body.length).padEnd(10)}\`\n`, 'latin1'), body, Buffer.alloc(body.length % 2, '\n')];
  fs.writeFileSync(file, Buffer.concat([Buffer.from('!<arch>\n'), ...ar('debian-binary', Buffer.from('2.0\n')), ...ar('control.tar.gz', meta), ...ar('data.tar.gz', data)]));
}

module.exports = { readZip, writeTarGz, writeDeb };
