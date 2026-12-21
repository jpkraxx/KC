'use strict';
// Låtsas vara en RDP-server fram till och med NLA. Nekar alltid inloggningen till slut.
const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');
const path = require('node:path');
const { der } = require('../src/rdp');
const { createCertificate } = require('../src/cert');

const u = (s) => Buffer.from(s, 'utf16le');
const pair = (id, b) => { const h = Buffer.alloc(4); h.writeUInt16LE(id); h.writeUInt16LE(b.length, 2); return Buffer.concat([h, b]); };
const tsRequest = (...parts) => der(0x30, der(0xa0, der(2, Buffer.from([6]))), ...parts);

function challenge() {
  const now = Buffer.alloc(8);
  now.writeBigUInt64LE((BigInt(Date.now()) + 11644473600000n) * 10000n);
  const name = u('TEST');
  const info = Buffer.concat([pair(2, u('TEST')), pair(1, u('MOCK')), pair(4, u('test.local')), pair(3, u('mock.test.local')), pair(7, now), pair(0, Buffer.alloc(0))]);
  const h = Buffer.alloc(56);
  h.write('NTLMSSP\0', 'latin1');
  h.writeUInt32LE(2, 8);
  for (const at of [12, 14]) h.writeUInt16LE(name.length, at);
  h.writeUInt32LE(56, 16);
  h.writeUInt32LE((0xe20882b7 | 0x810000) >>> 0, 20);
  h.write('0123456789abcdef', 24, 'hex');
  for (const at of [40, 42]) h.writeUInt16LE(info.length, at);
  h.writeUInt32LE(56 + name.length, 44);
  h.write('0a0063450000000f', 48, 'hex');
  return tsRequest(der(0xa1, der(0x30, der(0x30, der(0xa0, der(4, Buffer.concat([h, name, info])))))));
}

/** kind: 'nla', 'old' (bara gammal säkerhet), 'junk', 'tls'. onlyEncipher ger Windows typ av certifikat. */
async function startRdpServer({ kind = 'nla', onlyEncipher = false, more = [] } = {}) {
  const make = async () => {
    if (onlyEncipher) { const pem = fs.readFileSync(path.join(__dirname, 'rdp-windows-cert.pem'), 'utf8'); return { key: pem, cert: pem }; }
    const c = await createCertificate({ kind: 'self', names: 'mock.test.local', key: 'rsa2048', days: 30 });
    return { key: c.key, cert: c.text };
  };
  const srv = { kind, log: [], logins: [], sockets: new Set(), cert: await make() };
  srv.newCert = async () => { srv.cert = await make(); };
  const onSocket = (s) => {
    srv.sockets.add(s);
    s.on('close', () => srv.sockets.delete(s));
    s.on('error', () => {});
    s.once('data', (first) => {
      srv.log.push(first.toString('latin1'));
      if (srv.kind === 'junk') { s.write('SSH-2.0-x\r\n'); return; }
      if (srv.kind === 'old') { s.write(Buffer.from('0300000b06d00000123400', 'hex')); return; }
      s.write(Buffer.from([3, 0, 0, 19, 14, 0xd0, 0, 0, 0x12, 0x34, 0, 2, 0, 8, 0, srv.kind === 'tls' ? 1 : 2, 0, 0, 0]));
      const t = new tls.TLSSocket(s, { isServer: true, ...srv.cert });
      t.on('error', () => {});
      t.on('data', (b) => {
        srv.onData?.(b, t);
        const i = b.indexOf('NTLMSSP');
        const type = i < 0 ? 0 : b.readUInt32LE(i + 8);
        if (type === 1) t.write(challenge());
        if (type !== 3) return;
        const f = (o) => b.subarray(i + b.readUInt32LE(i + o + 4), i + b.readUInt32LE(i + o + 4) + b.readUInt16LE(i + o)).toString('utf16le');
        srv.logins.push(`${f(28)}\\${f(36)} ${t.getProtocol()}`);
        t.write(tsRequest(der(0xa4, der(2, Buffer.from('c000006d', 'hex'))))); // STATUS_LOGON_FAILURE
      });
    });
  };
  const servers = [];
  for (const address of ['127.0.0.1', ...more]) {
    const server = net.createServer(onSocket);
    await new Promise((r) => { server.listen(srv.port || 0, address, r); });
    srv.port = server.address().port;
    servers.push(server);
  }
  srv.drop = () => { for (const s of srv.sockets) s.destroy(); };
  srv.close = () => { srv.drop(); for (const s of servers) s.close(); };
  return srv;
}

module.exports = { startRdpServer };
