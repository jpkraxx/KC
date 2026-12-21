'use strict';
// Liten SSH-server på 127.0.0.1 för testerna. Ekar det som skrivs.
const fs = require('node:fs');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { Server, utils } = require('ssh2');

// Riktiga OpenSSH:s sftp-server, som följer med Git för Windows
const isWin = process.platform === 'win32';
const SFTP_SERVER = !isWin ? process.env.SFTP_SERVER || '/usr/lib/openssh/sftp-server' : 'C:\\Program Files\\Git\\usr\\lib\\ssh\\sftp-server.exe';
const hasSftp = fs.existsSync(SFTP_SERVER);
const remotePath = (p) => !isWin ? p : p.replace(/\\/g, '/').replace(/^([a-z]):/i, (_m, d) => `/${d.toLowerCase()}`);

function startServer({ hostKey = utils.generateKeyPairSync('ed25519'), password, publicKey, kbd, keyAfter, noSftp } = {}) {
  const log = [];
  const clients = new Set();
  const server = new Server({ hostKeys: [hostKey.private] }, (c) => {
    let passed = false;
    clients.add(c);
    c.on('close', () => clients.delete(c));
    c.on('error', () => {});
    c.on('authentication', (ctx) => {
      log.push(ctx.method);
      const allowed = [publicKey && !keyAfter && 'publickey', password && 'password', kbd && 'keyboard-interactive'].filter(Boolean);
      if (ctx.method === 'password' && password && ctx.password === password) { if (keyAfter) { passed = true; return ctx.reject(['publickey'], true); } return ctx.accept(); }
      if (ctx.method === 'keyboard-interactive' && kbd) {
        return ctx.prompt([{ prompt: 'Engångskod:', echo: false }], (a) => (a[0] === kbd ? ctx.accept() : ctx.reject(allowed)));
      }
      if (ctx.method === 'publickey' && publicKey && (!keyAfter || passed)) {
        const k = utils.parseKey(publicKey);
        if (k.getPublicSSH().equals(ctx.key.data) && (!ctx.signature || k.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true)) return ctx.accept();
      }
      return ctx.reject(allowed);
    });
    c.on('tcpip', (accept, reject, info) => {
      const s = net.connect(info.destPort, info.destIP, () => { const ch = accept(); ch.pipe(s).pipe(ch); ch.on('error', () => {}); s.on('close', () => ch.destroy()); });
      s.on('error', () => {});
    });
    c.on('session', (accept) => {
      const s = accept();
      s.on('pty', (ok, _r, info) => { log.push(`pty ${info.cols}x${info.rows}`); ok(); });
      s.on('window-change', (ok, _r, info) => { log.push(`size ${info.cols}x${info.rows}`); if (ok) ok(); });
      s.on('subsystem', (ok, no, info) => {
        if (info.name !== 'sftp' || !hasSftp || noSftp) { no(); return; }
        const ch = ok();
        const p = spawn(SFTP_SERVER, [], { stdio: ['pipe', 'pipe', 'ignore'], env: isWin ? { ...process.env, PATH: `C:\\Program Files\\Git\\usr\\bin;${process.env.PATH}` } : { ...process.env, LD_LIBRARY_PATH: '' } });
        p.stdin.on('error', () => {});
        ch.pipe(p.stdin);
        p.stdout.pipe(ch);
        ch.on('close', () => p.kill());
        ch.on('error', () => {});
        p.on('exit', () => { try { ch.end(); } catch { /* redan stängd */ } });
      });
      s.on('shell', (ok) => {
        const ch = ok();
        ch.write('\x1b[32mVälkommen till testservern\x1b[0m\r\n$ ');
        ch.on('data', (d) => {
          if (d.toString().includes('FLOOD')) ch.write(Buffer.alloc(3 << 20, 'x'));
          else if (d.toString() === 'EOFBUG') { c._protocol.channelEOF(ch.outgoing.id); c._protocol.channelExtData(ch.outgoing.id, Buffer.from('sent'), 1); }
          else if (d.toString() === '\x04') { ch.exit(0); ch.end(); }
          else if (d.toString() === '\x05') { ch.exit('TERM'); ch.end(); } else ch.write(d);
        });
      });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () =>
    resolve({ port: server.address().port, log, hostKey, clients, drop: () => { for (const c of clients) c._sock.destroy(); }, close: () => server.close() })));
}

module.exports = { startServer, hasSftp, remotePath };
