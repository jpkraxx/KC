'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { makeSshConfig, wslCopy } = require('../src/sshconfig');
const { parseSshConfig } = require('../src/parse');

let n = 0;
const host = (name, more = {}) => ({ id: `id${n++}`, name, host: '10.0.0.1', port: 22, user: 'anna', group: '', jump: '', forwards: [], key: null, ...more });
const read = (r) => Object.fromEntries(parseSshConfig(r.text).map((h) => [h.name, h]));
const hasSsh = !spawnSync('ssh', ['-V']).error;
/** Vad riktiga ssh själv läser ut ur filen. */
function real(text, alias) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-conf-'));
  const file = path.join(dir, 'c');
  fs.writeFileSync(file, text);
  try {
    const out = {};
    for (const line of execFileSync('ssh', ['-G', '-F', file, alias], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).split(/\r?\n/)) {
      const at = line.indexOf(' ');
      if (at > 0) (out[line.slice(0, at)] ||= []).push(line.slice(at + 1));
    }
    return out;
  } finally { fs.rmSync(dir, { recursive: true }); }
}

test('maskiner, ärvd inloggning och nycklar kommer med, men inga lösenord eller RDP-maskiner', () => {
  const list = [
    host('web1', { group: 'Prod / Web', inherit: true, user: '', key: { kind: 'wsl', distro: 'U', path: '/home/a/.ssh/id_ed25519' } }),
    host('web 2', { port: 2222, key: { kind: 'file', path: 'C:\\Users\\a\\.ssh\\min nyckel' } }),
    host('WEB-2', { key: { kind: 'file', path: 'D:\\nycklar\\x.ppk' } }),
    host('ts', { protocol: 'rdp' }),
    host('ensam', { key: { kind: 'file', path: 'D:\\nycklar\\srv' } }),
  ];
  const r = makeSshConfig(list, [{ id: 'g', path: 'Prod', user: 'drift', domain: '', password: 'hemligt' }]);
  assert.deepEqual([r.count, r.rdp, r.extra, r.ppk, r.skipped], [4, 1, 0, 1, []]);
  assert.doesNotMatch(r.text, /hemligt|\r/);
  const h = read(r);
  assert.deepEqual([h.web1.user, h.web1.identityFile], ['drift', '~/.ssh/id_ed25519']);
  assert.deepEqual([h['web-2'].port, h['web-2'].identityFile, h['WEB-2-2'].identityFile], [2222, '~/.ssh/min nyckel', undefined]);
  assert.equal(h.ensam.identityFile, '~/.ssh/srv');
  assert.match(r.text, /# web 2\nHost web-2\n/);
  assert.deepEqual(r.keys, ['~/.ssh/id_ed25519', '~/.ssh/min nyckel', '~/.ssh/srv']);
});

test('hoppvärdar följer med och får samma användare som i appen', () => {
  const key = { kind: 'file', path: '/home/a/.ssh/k' };
  const list = [host('hopp', { host: 'h.x', user: 'h' }), host('mål', { jump: 'HOPP' }), host('annan', { jump: 'root@hopp:2200' }), host('utanför', { jump: 'gw.x', key }), host('utanför2', { jump: 'gw.x', key })];
  const one = makeSshConfig(list, [], [list[1].id]);
  assert.deepEqual([one.count, one.extra], [1, 1]);
  assert.equal(read(one)['mål'].jump, 'hopp');
  const h = read(makeSshConfig(list, []));
  assert.deepEqual([h['hopp-hopp'].host, h['hopp-hopp'].user, h['hopp-hopp'].port, h.annan.jump], ['h.x', 'root', 2200, 'hopp-hopp']);
  assert.deepEqual([h['hopp-gw.x'].user, h['hopp-gw.x'].identityFile, h['utanför'].jump, h['utanför2'].jump], ['anna', '~/.ssh/k', 'hopp-gw.x', 'hopp-gw.x']);
});

test('det som inte går att skriva säkert hoppas över', () => {
  const evil = 'x\n    ProxyCommand calc';
  const list = [host(evil, { group: evil }), host('a', { host: evil }), host('b', { user: evil }), host('c', { user: '-oX' }), host('d', { unsupported: ['ProxyCommand'] }), host('r1', { jump: 'r2' }), host('r2', { jump: 'r1' }), host('*'), host('e', { forwards: [{ port: 1, host: evil, target: 2 }] }), host('f', { key: { path: `/k"\n${evil}` } })];
  const r = makeSshConfig(list, []);
  assert.deepEqual(r.skipped.map((s) => s.name), ['a', 'b', 'c', 'd', 'r1', 'r2']);
  assert.ok(!r.text.split('\n').some((l) => /^\s*(ProxyCommand|LocalForward|IdentityFile|Host \*)/.test(l)), r.text);
});

test('riktiga ssh läser filen likadant', { skip: !hasSsh }, () => {
  const list = [host('gw', { user: 'h' }), host('db', { host: 'fe80::1', port: 2200, user: 'DOM\\anna b', jump: 'gw', key: { path: '/k/min nyckel%1' }, forwards: [{ port: 8080, host: 'localhost', target: 80 }, { port: 5432, host: '::1', target: 5433 }] })];
  const g = real(makeSshConfig(list, []).text, 'db');
  assert.deepEqual([g.hostname, g.port, g.user, g.proxyjump], [['fe80::1'], ['2200'], ['DOM\\anna b'], ['gw']]);
  assert.deepEqual(g.localforward, ['8080 [localhost]:80', '5432 [::1]:5433']);
  assert.match(g.identityfile[0], /min nyckel/);
});

test('kommandot för WSL', () => {
  assert.equal(wslCopy("C:\\Users\\a b\\it's.conf"), "mkdir -p -m 700 ~/.ssh && install -m 600 '/mnt/c/Users/a b/it'\\''s.conf' ~/.ssh/kogerconnect.conf");
  assert.equal(wslCopy('\\\\wsl.localhost\\U\\home\\a\\.ssh\\x.conf'), null);
});
