'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { openSession } = require('../src/ssh');
const { RemoteFiles, safeName } = require('../src/files');
const { startServer, hasSftp, remotePath } = require('./server');

async function connect(srv, extra = {}) {
  const notes = [];
  let session;
  await new Promise((ok, no) => {
    session = openSession({ id: 'h', name: 't', host: '127.0.0.1', port: srv.port, user: 'a', ...extra }, [], { cols: 80, rows: 24 }, {
      known: { get: () => undefined, set: () => {} }, secrets: { get: () => 'p', set: () => {}, remove: () => {} },
      prompt: async (q) => (q.type === 'hostkey' ? { ok: true } : { value: 'p' }), readKey: async () => null,
    }, { status: (t) => notes.push(t), data: () => {}, open: ok, end: (m) => no(new Error(m)) });
  });
  return { session, notes };
}
const tmp = () => fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'sshfiles-'));

test('namn från servern kan inte peka utanför mappen', () => {
  assert.equal(safeName('..\\..\\a.exe', true), '.._.._a.exe');
  assert.equal(safeName('..', true), '_');
  assert.equal(safeName('CON.txt', true), '_CON.txt');
  assert.equal(safeName('a:b?. ', true), 'a_b_');
  assert.equal(safeName('gpj\u202eexe.', true), 'gpj_exe');
  assert.equal(safeName('a:b?.txt', false), 'a:b?.txt');
  assert.equal(safeName('../x', false), '.._x');
  assert.equal(safeName('..', false), '_');
});

test('filer: lista, skapa, byt namn, ta bort, skicka, hämta och avbryt', { skip: !hasSftp }, async () => {
  const srv = await startServer({ password: 'p' });
  const { session } = await connect(srv);
  const files = new RemoteFiles(() => session.openSftp());
  const remote = tmp();
  const local = tmp();
  const r = remotePath(remote);
  const big = randomBytes(3_000_000);
  fs.mkdirSync(path.join(local, 'mapp', 'under'), { recursive: true });
  fs.writeFileSync(path.join(local, 'mapp', 'åäö fil.bin'), big);
  fs.writeFileSync(path.join(local, 'mapp', 'under', 'tom.txt'), '');
  let last;
  const step = (name, done, total) => { last = [done, total]; };
  assert.equal((await files.upload([path.join(local, 'mapp')], r, step, () => assert.fail('ska inte fråga'))).count, 2);
  assert.deepEqual(last.slice(1), [3_000_000]);
  assert.ok(fs.readFileSync(path.join(remote, 'mapp', 'åäö fil.bin')).equals(big));
  // Finns redan: frågar, och rör inget vid nej
  assert.ok((await files.upload([path.join(local, 'mapp')], r, step, async (n) => { assert.deepEqual(n, ['mapp']); return false; })).declined);
  assert.equal((await files.upload([path.join(local, 'mapp')], r, step, async () => true)).count, 2);

  const list = await files.list(r);
  assert.equal(list.path, r);
  assert.deepEqual(list.entries.map((e) => [e.name, e.dir]), [['mapp', true]]);
  await assert.rejects(files.remove(`${r}/mapp`), /inte tom/);
  await files.mkdir(r, 'ny');
  await assert.rejects(files.mkdir(r, '../ut'), /går inte att använda/);
  await assert.rejects(files.rename(`${r}/ny`, 'mapp'), /finns redan/);
  await files.rename(`${r}/ny`, 'nyare');
  await files.remove(`${r}/nyare`);
  await assert.rejects(files.list(`${r}/saknas`), /Finns inte/);

  const dest = tmp();
  fs.writeFileSync(path.join(dest, 'mapp'), 'orörd');
  assert.equal((await files.download([`${r}/mapp`], dest, step)).count, 2);
  assert.equal(fs.readFileSync(path.join(dest, 'mapp'), 'utf8'), 'orörd');
  assert.ok(fs.readFileSync(path.join(dest, 'mapp (2)', 'åäö fil.bin')).equals(big));
  assert.deepEqual(fs.readdirSync(path.join(dest, 'mapp (2)')).filter((n) => n.endsWith('.part')), []);

  // Avbryt mitt i: ingen halv fil blir kvar och sessionen lever
  fs.writeFileSync(path.join(remote, 'stor'), Buffer.alloc(80_000_000));
  const before = fs.readdirSync(dest).length;
  await assert.rejects(files.download([`${r}/stor`], dest, (n, done) => { if (done > 1e6) files.cancel(); }), /Avbrutet/);
  for (let i = 0; i < 40 && fs.readdirSync(dest).length > before; i++) await new Promise((ok) => setTimeout(ok, 100));
  assert.equal(fs.readdirSync(dest).length, before);
  assert.equal((await files.list(r)).entries.length, 2);
  // Sessionen stängs mitt i
  await assert.rejects(files.download([`${r}/stor`], dest, (n, done) => { if (done > 1e6) session.close(); }));
  await assert.rejects(files.list(r));
  for (const d of [remote, local, dest]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  srv.close();
});

test('en server utan SFTP ger ett begripligt fel', async () => {
  const srv = await startServer({ password: 'p', noSftp: true });
  const { session } = await connect(srv);
  await assert.rejects(new RemoteFiles(() => session.openSftp()).list(''), /tillåter inte filöverföring/);
  session.close();
  srv.close();
});

test('portar: trafiken går genom servern, upptagen port stoppar inte sessionen, allt stängs', async () => {
  const web = net.createServer((s) => { s.on('error', () => {}); s.on('data', (d) => s.end(`svar:${d}`)); });
  await new Promise((ok) => web.listen(0, '127.0.0.1', ok));
  const busy = web.address().port;
  const probe = net.createServer();
  await new Promise((ok) => probe.listen(0, '127.0.0.1', ok));
  const port = probe.address().port;
  await new Promise((ok) => probe.close(ok));
  const srv = await startServer({ password: 'p' });
  const { session, notes } = await connect(srv, { forwards: [{ port, host: '127.0.0.1', target: busy }, { port: busy, host: '127.0.0.1', target: 1 }] });
  assert.ok(notes.some((n) => n.includes('används redan')), notes.join());
  const ask = () => new Promise((ok, no) => { let out = ''; const c = net.connect(port, '127.0.0.1', () => c.write('hej')); c.on('data', (d) => { out += d; }); c.on('close', () => ok(out)); c.on('error', no); });
  assert.equal(await ask(), 'svar:hej');
  session.close();
  await assert.rejects(ask(), /ECONNREFUSED/);
  web.close();
  srv.close();
});
