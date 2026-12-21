'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { utils } = require('ssh2');
const { openSession } = require('../src/ssh');
const { startServer } = require('./server');

function makeDeps({ key, answers = () => ({ ok: true }) } = {}) {
  const known = {};
  const secrets = {};
  const asked = [];
  return {
    known: { data: known, get: (i) => known[i], set: (i, v) => { known[i] = v; } },
    secrets: { data: secrets, get: (i) => secrets[i] ?? null, set: (i, v) => { secrets[i] = v; } },
    asked,
    prompt: async (q) => { asked.push(q.type); return answers(q); },
    readKey: async () => (key ? Buffer.from(key) : null),
  };
}

function open(host, deps, hops = []) {
  const s = { out: '', bytes: 0, notes: [] };
  const waiters = [];
  const poke = () => { for (const w of [...waiters]) if (w.test()) { waiters.splice(waiters.indexOf(w), 1); w.ok(); } };
  s.until = (fn) => new Promise((ok, no) => {
    const timer = setTimeout(() => no(new Error(`timeout: ${fn} | ${s.ended}`)), 8000);
    waiters.push({ test: fn, ok: () => { clearTimeout(timer); ok(); } });
    poke();
  });
  s.session = openSession(host, hops, { cols: 90, rows: 30 }, deps, {
    status: (t) => { s.notes.push(t); },
    data: (d) => { s.bytes += d.length; if (s.bytes < 1e5) s.out += d; poke(); },
    open: () => { s.opened = true; poke(); },
    end: (m) => { s.ended = m ?? 'ok'; poke(); },
  });
  return s;
}
const host = (srv, extra = {}) => ({ id: 'h1', name: 'test', host: '127.0.0.1', port: srv.port, user: 'anna', ...extra });

test('nyckelinloggning, värdnyckel sparas, eko, storlek, avslut', async () => {
  const kp = utils.generateKeyPairSync('ed25519');
  const srv = await startServer({ publicKey: kp.public });
  const deps = makeDeps({ key: kp.private });
  const s = open(host(srv, { key: {} }), deps);
  await s.until(() => s.out.includes('Välkommen'));
  s.session.write('hej åäö');
  await s.until(() => s.out.includes('hej åäö'));
  s.session.resize(120, 40);
  s.session.write('x');
  await s.until(() => s.out.includes('öx'));
  assert.ok(srv.log.includes('pty 90x30') && srv.log.includes('size 120x40'), srv.log.join());
  s.session.write('\x04');
  await s.until(() => s.ended);
  assert.equal(s.ended, 'ok');
  assert.deepStrictEqual(deps.asked, ['hostkey-new']);
  const again = open(host(srv, { key: {} }), deps);
  await again.until(() => again.opened);
  assert.equal(deps.asked.length, 1, 'frågar inte igen om känd server');
  again.session.close();
  srv.close();
});

test('RSA-nyckel och RSA-värdnyckel', async () => {
  const kp = utils.generateKeyPairSync('rsa', { bits: 2048 });
  const srv = await startServer({ publicKey: kp.public, hostKey: utils.generateKeyPairSync('rsa', { bits: 2048 }) });
  const deps = makeDeps({ key: kp.private });
  for (let i = 0; i < 2; i++) {
    const s = open(host(srv, { key: {} }), deps);
    await s.until(() => s.opened || s.ended);
    assert.ok(s.opened, s.ended);
    s.session.close();
  }
  assert.deepStrictEqual(deps.asked, ['hostkey-new']);
  srv.close();
});

test('nyckel med lösenfras', async () => {
  const kp = utils.generateKeyPairSync('ed25519', { passphrase: 'hemlig', cipher: 'aes256-ctr', rounds: 4 });
  const srv = await startServer({ publicKey: kp.public });
  let n = 0;
  const deps = makeDeps({ key: kp.private, answers: (q) => (q.type === 'secret' ? { value: n++ ? 'hemlig' : 'fel' } : { ok: true }) });
  const s = open(host(srv, { key: {} }), deps);
  await s.until(() => s.opened || s.ended);
  assert.ok(s.opened, s.ended);
  s.session.close();
  srv.close();
});

test('lösenord: nytt försök, sparas bara när det fungerar', async () => {
  const srv = await startServer({ password: 'rätt' });
  let n = 0;
  const deps = makeDeps({ answers: (q) => (q.type === 'secret' ? { value: n++ ? 'rätt' : 'fel', save: true } : { ok: true }) });
  const s = open(host(srv), deps);
  await s.until(() => s.opened || s.ended);
  assert.ok(s.opened, s.ended);
  assert.equal(deps.secrets.data['pw:h1'], 'rätt');
  s.session.close();
  const s2 = open(host(srv), deps);
  await s2.until(() => s2.opened || s2.ended);
  assert.ok(s2.opened, s2.ended);
  assert.equal(n, 2, 'sparat lösenord används utan fråga');
  s2.session.close();
  srv.close();
});

test('engångskod (keyboard-interactive) och avbruten inloggning', async () => {
  const srv = await startServer({ kbd: '123' });
  const s = open(host(srv), makeDeps({ answers: () => ({ value: '123' }) }));
  await s.until(() => s.opened || s.ended);
  assert.ok(s.opened, s.ended);
  s.session.close();
  const c = open(host(srv), makeDeps({ answers: (q) => (q.type === 'secret' ? null : { ok: true }) }));
  await c.until(() => c.ended);
  assert.equal(c.ended, 'Avbrutet.');
  srv.close();
});

test('ändrad värdnyckel stoppas före inloggning om användaren avbryter', async () => {
  const srv = await startServer({ password: 'x' });
  const deps = makeDeps({ answers: () => null });
  const id = `127.0.0.1:${srv.port}`;
  const old = utils.parseKey(utils.generateKeyPairSync('ed25519').public).getPublicSSH().toString('base64');
  deps.known.data[id] = { type: 'ssh-ed25519', key: old };
  const s = open(host(srv), deps);
  await s.until(() => s.ended);
  assert.deepStrictEqual(deps.asked, ['hostkey-changed']);
  assert.equal(deps.known.data[id].key, old);
  assert.deepStrictEqual(srv.log, [], 'inga inloggningsuppgifter skickades');
  srv.close();
});

test('hoppvärd', async () => {
  const jump = await startServer({ password: 'a' });
  const target = await startServer({ password: 'b' });
  const deps = makeDeps({ answers: (q) => ({ value: q.host === 'hopp' ? 'a' : 'b' }) });
  const s = open(host(target), deps, [{ id: 'j', name: 'hopp', host: '127.0.0.1', port: jump.port, user: 'anna' }]);
  await s.until(() => s.out.includes('Välkommen') || s.ended);
  assert.ok(s.opened, s.ended);
  assert.ok(!jump.log.some((l) => l.startsWith('pty')));
  s.session.close();
  jump.close();
  target.close();
});

test('flödeskontroll pausar tills fönstret hinner med', async () => {
  const srv = await startServer({ password: 'a' });
  const s = open(host(srv), makeDeps({ answers: () => ({ value: 'a' }) }));
  await s.until(() => s.opened);
  s.session.write('FLOOD');
  await s.until(() => s.bytes > 1 << 20);
  await new Promise((r) => setTimeout(r, 400));
  const paused = s.bytes;
  assert.ok(paused < 2 << 20, `${paused}`);
  const pump = setInterval(() => s.session.ack(1 << 20), 10);
  await s.until(() => s.bytes > 3 << 20);
  clearInterval(pump);
  s.session.close();
  srv.close();
});

test('begripligt fel när servern inte svarar', async () => {
  const srv = await startServer({});
  srv.close();
  const s = open(host(srv), makeDeps());
  await s.until(() => s.ended);
  assert.match(s.ended, /nekade anslutningen/);
});

test('accepterad ändrad värdnyckel: sparat lösenord skickas inte automatiskt', async () => {
  const srv = await startServer({ password: 'pw' });
  const deps = makeDeps({ answers: (q) => (q.type === 'secret' ? { value: 'pw' } : { ok: true }) });
  deps.secrets.data['pw:h1'] = 'pw';
  deps.known.data[`127.0.0.1:${srv.port}`] = { type: 'ssh-ed25519', key: utils.parseKey(utils.generateKeyPairSync('ed25519').public).getPublicSSH().toString('base64') };
  const s = open(host(srv), deps);
  await s.until(() => s.opened || s.ended);
  assert.deepStrictEqual(deps.asked, ['hostkey-changed', 'secret']);
  s.session.close();
  srv.close();
});

test('värdnyckel som sparas av en annan flik under tiden ger varning, inte "ny server"', async () => {
  const srv = await startServer({ password: 'pw' });
  const id = `127.0.0.1:${srv.port}`;
  const other = utils.parseKey(utils.generateKeyPairSync('ed25519').public).getPublicSSH().toString('base64');
  const deps = makeDeps({ answers: (q) => {
    if (q.type === 'hostkey-new') { deps.known.data[id] = { type: 'ssh-ed25519', key: other }; return { ok: true }; }
    return null;
  } });
  const s = open(host(srv), deps);
  await s.until(() => s.ended);
  assert.deepStrictEqual(deps.asked, ['hostkey-new', 'hostkey-changed']);
  assert.equal(deps.known.data[id].key, other);
  assert.deepStrictEqual(srv.log, []);
  srv.close();
});

test('inloggningen lyckas även om lösenordet inte kan sparas', async () => {
  const srv = await startServer({ password: 'pw' });
  const deps = makeDeps({ answers: () => ({ value: 'pw', save: true }) });
  deps.secrets.set = () => { throw new Error('disk'); };
  const s = open(host(srv), deps);
  await s.until(() => s.opened || s.ended);
  assert.ok(s.opened, s.ended);
  assert.ok(s.notes.some((n) => n.includes('kunde inte sparas')));
  s.session.close();
  srv.close();
});

test('data efter EOF från en fientlig server kraschar inte appen', async () => {
  const srv = await startServer({ password: 'pw' });
  const s = open(host(srv), makeDeps({ answers: () => ({ value: 'pw' }) }));
  await s.until(() => s.opened);
  s.session.write('EOFBUG');
  await s.until(() => s.ended);
  srv.close();
});

test('sparat lösenord skickas inte till en server som visas som ny', async () => {
  const srv = await startServer({ password: 'pw' });
  const deps = makeDeps({ answers: (q) => (q.type === 'secret' ? { value: 'pw' } : { ok: true }) });
  deps.secrets.data['pw:h1'] = 'pw';
  const s = open(host(srv), deps);
  await s.until(() => s.opened || s.ended);
  assert.deepStrictEqual(deps.asked, ['hostkey-new', 'secret']);
  s.session.close();
  srv.close();
});

test('server som kräver lösenord och sedan nyckel', async () => {
  const kp = utils.generateKeyPairSync('ed25519');
  const srv = await startServer({ password: 'pw', publicKey: kp.public, keyAfter: true });
  const s = open(host(srv, { key: {} }), makeDeps({ key: kp.private, answers: () => ({ value: 'pw' }) }));
  await s.until(() => s.opened || s.ended);
  assert.ok(s.opened, s.ended);
  s.session.close();
  srv.close();
});

test('styrtecken i användarnamn når inte terminalen', async () => {
  const srv = await startServer({ password: 'pw' });
  const s = open(host(srv, { user: 'x\x1b[?2004h' }), makeDeps({ answers: () => null }));
  await s.until(() => s.ended);
  assert.ok(s.notes.length && s.notes.every((n) => !n.includes('\x1b')));
  srv.close();
});
