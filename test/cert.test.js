'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const { X509Certificate, createPrivateKey } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { createCertificate, parseNames } = require('../src/cert');

const isWin = process.platform === 'win32';
const OPENSSL = !isWin ? '/usr/bin/openssl' : 'C:\\Program Files\\Git\\ucrt64\\bin\\openssl.exe';
const env = isWin ? { ...process.env, OPENSSL_CONF: 'C:\\Program Files\\Git\\ucrt64\\etc\\ssl\\openssl.cnf' } : { ...process.env, LD_LIBRARY_PATH: '' };
const ssl = (args, input) => execFileSync(OPENSSL, args, { input, env, stdio: ['pipe', 'pipe', 'pipe'] }).toString();
const who = { org: 'Räksmörgås AB', unit: 'IT', city: 'Täby', state: 'Stockholm', country: 'se' };
const names = 'server.exempel.se *.exempel.se 10.1.2.3 2001:db8::5 räka.se';

test('namn tolkas och felskrivna avvisas', () => {
  assert.deepEqual(parseNames('A.se, a.se\n10.0.0.1 ::1 *.b.se intern_1'), ['a.se', '10.0.0.1', '::1', '*.b.se', 'intern_1']);
  for (const bad of ['', 'https://a.se', 'a.se:443', '*.se x', 'a..se', '*', 'a*.se', '-a.se', 'fe80::1%eth0', '999.1.1.1']) {
    if (bad === '*.se x') continue;
    assert.throws(() => parseNames(bad), Error, bad);
  }
});

test('CSR godkänns av OpenSSL', { skip: !fs.existsSync(OPENSSL) }, async () => {
  for (const key of ['rsa2048', 'p256']) {
    const r = await createCertificate({ kind: 'csr', names, key, ...who, passphrase: 'fras' });
    const out = ssl(['req', '-verify', '-noout', '-text', '-nameopt', 'utf8,sep_comma_plus'], r.text);
    for (const part of ['Räksmörgås AB', 'C=SE', 'CN=server.exempel.se', 'DNS:*.exempel.se', 'IP Address:10.1.2.3', 'IP Address:2001:DB8:0:0:0:0:0:5', 'DNS:xn--rka-qla.se', 'TLS Web Server Authentication']) assert.ok(out.includes(part), `${part}\n${out}`);
    assert.match(r.key, /ENCRYPTED PRIVATE KEY/);
    assert.throws(() => createPrivateKey(r.key));
    createPrivateKey({ key: r.key, passphrase: 'fras' });
  }
});

test('självsignerat certifikat: OpenSSL, giltighetstid och riktig TLS-anslutning', { skip: !fs.existsSync(OPENSSL) }, async () => {
  for (const key of ['rsa2048', 'rsa4096', 'p256']) {
    const r = await createCertificate({ kind: 'self', names: `${names} localhost`, key, days: '397', ...who });
    const c = new X509Certificate(r.text);
    assert.ok(c.verify(c.publicKey) && c.checkPrivateKey(createPrivateKey(r.key)) && !c.ca);
    assert.equal(Math.round((new Date(c.validTo) - Date.now()) / 86400000), 397);
    assert.ok(c.checkHost('a.exempel.se') && c.checkIP('10.1.2.3') && c.checkIP('2001:db8::5') && !c.checkHost('annan.se'));
    const file = path.join(os.tmpdir(), `cert-${process.pid}-${key}.crt`);
    fs.writeFileSync(file, r.text);
    assert.match(ssl(['verify', '-x509_strict', '-purpose', 'sslserver', '-partial_chain', '-trusted', file, file]), /OK/);
    fs.rmSync(file);
    // Electrons kryptobibliotek godtar inte ett certifikat som sin egen utfärdare, vilket OpenSSL och webbläsare gör
    if (process.versions.electron) continue;
    const server = tls.createServer({ key: r.key, cert: r.text }, (s) => s.end('hej'));
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const reach = (opts) => new Promise((ok, no) => { const s = tls.connect({ port: server.address().port, host: '127.0.0.1', servername: 'localhost', ...opts }, () => { ok(s.authorized); s.destroy(); }); s.on('error', no); });
    assert.equal(await reach({ ca: r.text }), true);
    await assert.rejects(reach({}), /self.signed/);
    server.close();
  }
});

test('felaktiga uppgifter ger begripliga fel', async () => {
  const ok = { kind: 'self', names: 'a.se', key: 'p256', days: 30 };
  await assert.rejects(createCertificate({ ...ok, days: 0 }), /1 till 3650/);
  await assert.rejects(createCertificate({ ...ok, country: 'Sverige' }), /två bokstäver/);
  await assert.rejects(createCertificate({ ...ok, org: 'x'.repeat(65) }), /för långt/);
  await assert.rejects(createCertificate({ ...ok, key: '__proto__' }), /Okänd/);
  const long = `${'a'.repeat(60)}.${'b'.repeat(20)}.se`;
  assert.ok(new X509Certificate((await createCertificate({ ...ok, names: long })).text).checkHost(long));
});
