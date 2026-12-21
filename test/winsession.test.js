'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const w = require('../src/winsession');

const b = (s) => Buffer.from(s).toString('base64');
const list = w.parseSessions([
  `s 2 0 134418203207477555 ${b('Eva')} ${b('CORP')} ${b('RDP-Tcp#1')}`, `s 3 4 134418203207477556 ${b('eva')} ${b('SRV1')} `, `s 4 4 134418203207477557 ${b('evald')} ${b('CORP')} `, 'ok']);

test('sessionerna tolkas utan att tiden avrundas', () => {
  assert.deepEqual(list[0], { id: 2, active: true, logon: '134418203207477555', user: 'Eva', domain: 'CORP' });
  assert.equal(list[1].active, false);
  assert.equal(new Date(w.logonMs(list[0])).toISOString(), '2026-12-15T14:58:40.747Z');
});

test('bara kontots egna sessioner visas', () => {
  const ids = (account) => w.mine(list, account).map((s) => s.id);
  assert.deepEqual(ids({ user: 'eva', domain: 'corp' }), [2]);
  assert.deepEqual(ids({ user: 'SRV1\\eva' }), [3]);
  assert.deepEqual(ids({ user: 'eva', domain: '' }), [2, 3]);
  assert.deepEqual(ids({ user: 'eva@corp.example' }), [2, 3]);
  assert.deepEqual(ids({ user: 'eva', domain: 'corp.example' }), [2, 3]);
  assert.deepEqual(ids({ user: 'eva', domain: 'ANNAN' }), []);
  assert.deepEqual(ids({ user: '', domain: '' }), []);
});

test('den egna datorn, tunnlar och hoppvärdar frågas aldrig', async () => {
  for (const a of ['127.0.0.1', '127.9.9.9', '::1', '0.0.0.0', '::ffff:127.0.0.1', '10.1.2.3', 'FE80::1%4']) assert.ok(w.isOwnAddress(a, ['10.1.2.3', 'fe80::1']), a);
  assert.ok(!w.isOwnAddress('10.1.2.30', ['10.1.2.3']));
  const no = (h, re) => assert.rejects(w.checkServer({ port: 3389, ...h }), re);
  await no({ host: 'localhost' }, /den här datorn/);
  await no({ host: '127.0.0.1' }, /den här datorn/);
  await no({ host: os.hostname() }, /den här datorn/);
  await no({ host: 'srv', port: 13389 }, /egen port/);
  await no({ host: 'srv', jump: 'hopp' }, /hoppvärd/);
  await no({ host: '\\\\srv' }, /Adressen/);
});

// Provas mot den egna datorn, men bara att lista, och att en session som inte finns lämnas i fred.
test('hjälpprogrammet i Windows', { skip: process.platform !== 'win32' }, async () => {
  const { buildHelper } = require('../scripts/session-helper');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-helper-'));
  try {
    const exe = buildHelper(dir);
    const lines = await w.run(exe, ['list', os.hostname(), '', '', ''], 20000);
    assert.equal(lines.at(-1), 'ok');
    assert.equal(w.parseSessions(lines).length, lines.length - 1);
    assert.deepEqual(await w.run(exe, ['logoff', os.hostname(), '', '', '', 99999, '0', 'finns-inte', 'X'], 20000), ['gone']);
    await assert.rejects(w.run(exe, ['list', '', '', '', ''], 20000), /fel -1/);
    await assert.rejects(w.run(exe, ['annat', 'x', '', '', ''], 20000), /fel -1/);
    await assert.rejects(w.run(path.join(dir, 'saknas.exe'), [], 1000), /kunde inte startas/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
