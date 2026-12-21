'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseSshConfig, expandIncludes, parsePuttyReg, mergeCandidates, parseJump } = require('../src/parse');

test('ssh_config: jokertecken, första värdet gäller, citat, likhetstecken', () => {
  const r = parseSshConfig(`
Host web1 web2
  HostName %h.example.com
  User anna
  IdentityFile "~/.ssh/my key"
Host db
  HostName=10.0.0.5
  Port = 2222
  ProxyJump web1
Host !web2 web*
  Port 2200
Match user x
  User fel
Host *
  User standard # kommentar
`);
  assert.deepStrictEqual(r.map((h) => h.name), ['web1', 'web2', 'db']);
  assert.deepStrictEqual([r[0].host, r[0].port, r[0].user, r[0].identityFile], ['web1.example.com', 2200, 'anna', '~/.ssh/my key']);
  assert.equal(r[1].port, 22);
  assert.deepStrictEqual([r[2].host, r[2].port, r[2].user, r[2].jump], ['10.0.0.5', 2222, 'standard', 'web1']);
});

test('Include expanderas, även i loop', async () => {
  const t = await expandIncludes('Include a\nHost x', async () => ['Include a\nHost inkluderad']);
  assert.ok(parseSshConfig(t).some((h) => h.name === 'inkluderad'));
});

test('PuTTY-sessioner', () => {
  const r = parsePuttyReg(`
HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\Min%20server
    HostName    REG_SZ    kalle@srv.example.com
    UserName    REG_SZ
    PortNumber    REG_DWORD    0x8ae
    Protocol    REG_SZ    ssh
    PublicKeyFile    REG_SZ    C:\\Mina nycklar\\a.ppk

HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\com
    HostName    REG_SZ    x
    Protocol    REG_SZ    serial
`.replace(/\n/g, '\r\n'));
  assert.equal(r.length, 1);
  assert.deepStrictEqual([r[0].name, r[0].host, r[0].user, r[0].port, r[0].identityFile],
    ['Min server', 'srv.example.com', 'kalle', 2222, 'C:\\Mina nycklar\\a.ppk']);
});

test('Dubbletter slås ihop mellan källor men inte inom en källa', () => {
  const c = (name, source, host = 'H') => ({ name, source, host, port: 22 });
  const g = mergeCandidates([c('a', 'wsl'), c('b', 'wsl'), c('a2', 'putty', 'h')], [{ id: '1', ...c('b', 'x') }]);
  assert.equal(g.length, 2);
  assert.equal(g[0].variants.length, 2);
  assert.equal(g[1].existingId, '1');
  assert.equal(g[0].existingId, undefined);
});

test('Hoppvärd', () => {
  assert.deepStrictEqual(parseJump('u@h:2'), { user: 'u', host: 'h', port: 2 });
  assert.deepStrictEqual(parseJump('[::1]:22'), { user: '', host: '::1', port: 22 });
});

test('elaka konfigurationer låser inte appen', async () => {
  const { globMatch } = require('../src/parse');
  const t0 = Date.now();
  assert.equal(globMatch('*a'.repeat(60) + 'b', 'a'.repeat(5000)), false);
  assert.ok(globMatch('web?.*', 'WEB1.example'));
  let reads = 0;
  await expandIncludes('Include a b c d e f', async () => { reads++; return ['Include a b c d e f']; });
  assert.ok(reads <= 100);
  assert.ok(Date.now() - t0 < 2000);
});

test('nätverksplatser känns igen', () => {
  const { isRemotePath } = require('../src/importers');
  const home = 'C:\\Users\\x';
  for (const p of ['\\\\evil\\s\\k', '//evil/s/k', '\\\\?\\UNC\\evil\\k', '\\\\wsl.localhost\\x\\k']) assert.ok(isRemotePath(p, home, true), p);
  assert.ok(!isRemotePath('C:\\a\\b', home, true));
  assert.ok(!isRemotePath('\\\\fil\\hem\\x\\.ssh\\id', '\\\\fil\\hem\\x', true));
});

test('mycket stor konfiguration avvisas snabbt', () => {
  const t0 = Date.now();
  assert.throws(() => parseSshConfig(Array.from({ length: 20000 }, (_, i) => `Host h${i}`).join('\n')), /för många/);
  assert.ok(Date.now() - t0 < 1500);
});

test('portar tolkas och felskrivna avvisas', () => {
  const { parseForwards } = require('../src/parse');
  assert.deepEqual(parseForwards(' 8080:localhost:80, 5432:[::1]:5433 '), [{ port: 8080, host: 'localhost', target: 80 }, { port: 5432, host: '::1', target: 5433 }]);
  assert.deepEqual(parseForwards(''), []);
  for (const bad of ['8080', '0:a:1', '1:a:70000', '1::2', 'a:b:c']) assert.throws(() => parseForwards(bad), /ska skrivas/);
});

test('PuTTY-sessioner från Linux och Mac', () => {
  const { parsePuttyFile } = require('../src/parse');
  const h = parsePuttyFile('min%20server', 'PresentInX=1\nHostName=anna@web01\nProtocol=ssh\nPortNumber=2222\nProxyMethod=0\nPublicKeyFile=/home/a/k\n');
  assert.deepEqual([h.name, h.host, h.user, h.port, h.identityFile, h.unsupported], ['min server', 'web01', 'anna', 2222, '/home/a/k', []]);
  assert.equal(parsePuttyFile('x', 'HostName=a\nProtocol=telnet\n'), null);
});
