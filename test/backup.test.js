'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { makeBackup, readBackup } = require('../src/backup');

const h = { id: '1', name: 'a', host: 'a.se', port: 22, user: 'u', group: 'g', jump: '', fav: true, forwards: [{ port: 8080, host: '::1', target: 80 }], key: { kind: 'stored', id: 'key:1', path: 'x' } };

test('säkerhetskopia: fram och tillbaka, utan nyckelkopior, dubbletter hoppas över', () => {
  const text = makeBackup([h, { ...h, name: 'b', key: { kind: 'wsl', distro: 'Ubuntu-26.04', path: '/home/u/.ssh/id' } }], [{ id: '2', name: 'disk', text: 'df -h', run: true }], ['g']);
  assert.ok(!text.includes('key:1'));
  const r = readBackup(text, [{ ...h }], []);
  assert.equal(r.known, 1);
  assert.deepEqual(r.hosts.map((x) => [x.name, x.key, x.forwards]), [['b', { kind: 'wsl', distro: 'Ubuntu-26.04', path: '/home/u/.ssh/id' }, h.forwards]]);
  assert.deepEqual(r.commands, [{ name: 'disk', text: 'df -h', run: true }]);
  assert.deepEqual(r.marked, ['g']);
});

test('säkerhetskopia: felaktiga och elaka filer', () => {
  for (const bad of ['', '[]', '{"format":"annat"}', 'null']) assert.throws(() => readBackup(bad, [], []), /ingen säkerhetskopia/);
  const r = readBackup(JSON.stringify({ format: 'ssh-hanteraren', version: 1, hosts: [null, 5, { name: 'x' }, { ...h, id: 'egen', key: { kind: 'stored', id: 'key:offer' }, __proto__: null, port: '22', forwards: 'fel' }, { ...h, name: 'ok', id: 'egen', key: { kind: 'wsl', distro: '-e calc', path: '/x' }, forwards: [] }], commands: [{ name: '' }, 7], marked: 'x' }), [], []);
  assert.deepEqual(r.hosts.map((x) => [x.name, x.key, x.id]), [['ok', null, undefined]]);
  assert.equal(r.bad, 6);
  assert.deepEqual(r.commands, []);
});
