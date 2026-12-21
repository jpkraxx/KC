'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { migrate } = require('../src/migrate');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flytt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const old = path.join(root, 'SSH-hanteraren');
  fs.mkdirSync(old);
  for (const [f, text] of [['hosts.json', '[1]'], ['secrets.json', '{"a":"b"}'], ['Local State', 'nyckel'], ['lockfile', '']]) fs.writeFileSync(path.join(old, f), text);
  return { root, old, dir: path.join(root, 'KogerConnect') };
}
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');

test('namnbytet: uppgifterna följer med en gång och den gamla mappen lämnas kvar', (t) => {
  const { old, dir } = setup(t);
  assert.equal(migrate(dir), 3);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['Local State', 'hosts.json', 'secrets.json']);
  assert.equal(read(dir, 'secrets.json'), '{"a":"b"}');
  fs.writeFileSync(path.join(dir, 'hosts.json'), '[2]');
  assert.equal(migrate(dir), 0);
  assert.equal(read(dir, 'hosts.json'), '[2]');
  assert.equal(read(old, 'hosts.json'), '[1]');
});

test('namnbytet: ett avbrott görs om, ett fel stoppar, och andra mappar rörs inte', (t) => {
  const { root, old, dir } = setup(t);
  fs.mkdirSync(path.join(old, 'x.json')); // går inte att kopiera
  assert.throws(() => migrate(dir));
  assert.ok(!fs.existsSync(path.join(dir, 'Local State')));
  fs.rmdirSync(path.join(old, 'x.json'));
  assert.equal(migrate(dir), 3);
  assert.equal(migrate(path.join(root, 'annan')), 0);
  fs.rmSync(old, { recursive: true });
  fs.rmSync(dir, { recursive: true });
  assert.equal(migrate(dir), 0);
  assert.ok(!fs.existsSync(dir));
});
