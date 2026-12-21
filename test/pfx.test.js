'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const { createPublicKey, createPrivateKey, X509Certificate } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { createCertificate } = require('../src/cert');
const { createPfx, readCerts } = require('../src/pfx');

const isWin = process.platform === 'win32';
const OPENSSL = !isWin ? '/usr/bin/openssl' : 'C:\\Program Files\\Git\\ucrt64\\bin\\openssl.exe';
const env = isWin ? { ...process.env, OPENSSL_CONF: 'C:\\Program Files\\Git\\ucrt64\\etc\\ssl\\openssl.cnf' } : { ...process.env, LD_LIBRARY_PATH: '' };
const ssl = (...args) => execFileSync(OPENSSL, args, { env, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const PASS = 'Hemligt "1" & %x';

/** Läser filen med Windows egen kod, utan att lägga något i certifikatlagret. */
function windowsReads(file, password) {
  const script = "$c = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2Collection; $c.Import($env:PFXFILE, $env:PFXPASS, 'EphemeralKeySet'); foreach ($x in $c) { $x.Thumbprint + ' ' + $x.HasPrivateKey + ' ' + $x.FriendlyName }";
  return execFileSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { env: { ...process.env, PFXFILE: file, PFXPASS: password }, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim().split(/\r?\n/);
}

test('PFX läses av OpenSSL, Windows och Node', { skip: !fs.existsSync(OPENSSL) }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfx-'));
  const file = path.join(dir, 'a.pfx');
  for (const [key, legacy, passphrase] of [['rsa2048', false, ''], ['p256', false, 'nyckelfras'], ['rsa2048', true, '']]) {
    const c = await createCertificate({ kind: 'self', names: 'server.exempel.se localhost', key, days: 30, passphrase });
    const r = await createPfx({ key: Buffer.from(c.key), certs: [Buffer.from(c.text)], passphrase, password: PASS, legacy });
    assert.deepEqual([r.name, r.count, r.missingChain], ['server.exempel.se', 1, false]);
    fs.writeFileSync(file, r.data);
    const old = legacy ? ['-legacy'] : [];
    const info = execFileSync(OPENSSL, ['pkcs12', '-in', file, '-passin', `pass:${PASS}`, '-nodes', ...old], { env, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    assert.ok(createPublicKey(createPrivateKey(/-----BEGIN PRIVATE KEY[\s\S]+?END PRIVATE KEY-----/.exec(info)[0])).equals(new X509Certificate(c.text).publicKey));
    assert.throws(() => ssl('pkcs12', '-in', file, '-passin', 'pass:fel', '-nokeys', ...old));
    if (isWin) assert.deepEqual(windowsReads(file, PASS), [`${new X509Certificate(c.text).fingerprint.replaceAll(':', '')} True server.exempel.se`]);
    if (!legacy) tls.createSecureContext({ pfx: r.data, passphrase: PASS });
  }
  fs.rmSync(dir, { recursive: true });
});

test('PFX med kedja från en utfärdare, i rätt ordning och utan ovidkommande certifikat', { skip: !fs.existsSync(OPENSSL) }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfx-'));
  const f = (n) => path.join(dir, n);
  const csr = await createCertificate({ kind: 'csr', names: 'web.exempel.se', key: 'rsa2048' });
  fs.writeFileSync(f('web.csr'), csr.text);
  ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', f('root.key'), '-out', f('root.crt'), '-subj', '/CN=Testrot', '-days', '30');
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', f('mid.key'), '-out', f('mid.csr'), '-subj', '/CN=Testmellan');
  fs.writeFileSync(f('ca.ext'), 'basicConstraints=critical,CA:TRUE\nkeyUsage=keyCertSign');
  ssl('x509', '-req', '-in', f('mid.csr'), '-CA', f('root.crt'), '-CAkey', f('root.key'), '-CAcreateserial', '-out', f('mid.crt'), '-days', '30', '-extfile', f('ca.ext'));
  ssl('x509', '-req', '-in', f('web.csr'), '-CA', f('mid.crt'), '-CAkey', f('mid.key'), '-CAcreateserial', '-out', f('web.crt'), '-days', '30', '-copy_extensions', 'copy');
  ssl('x509', '-in', f('web.crt'), '-outform', 'DER', '-out', f('web.cer'));
  assert.ok(new X509Certificate(fs.readFileSync(f('web.crt'))).checkHost('web.exempel.se'), 'utfärdaren tar med namnen från ansökan');
  const other = await createCertificate({ kind: 'self', names: 'annan.se', key: 'p256', days: 3 });
  const key = Buffer.from(csr.key);
  const r = await createPfx({ key, certs: [fs.readFileSync(f('root.crt')), fs.readFileSync(f('mid.crt')), fs.readFileSync(f('web.cer')), Buffer.from(other.text)], password: PASS });
  assert.deepEqual([r.name, r.count, r.unused, r.missingChain], ['web.exempel.se', 3, 1, false]);
  fs.writeFileSync(f('web.pfx'), r.data);
  if (isWin) {
    const win = windowsReads(f('web.pfx'), PASS);
    assert.equal(win.length, 3);
    assert.equal(win.filter((l) => l.includes(' True ')).length, 1);
  }
  assert.equal((await createPfx({ key, certs: [fs.readFileSync(f('web.crt'))], password: PASS })).missingChain, true);

  // Samma kedja i .p7b: från OpenSSL i PEM och DER, och skriven av Windows
  ssl('crl2pkcs7', '-nocrl', '-certfile', f('root.crt'), '-certfile', f('web.crt'), '-certfile', f('mid.crt'), '-out', f('pem.p7b'));
  ssl('crl2pkcs7', '-nocrl', '-certfile', f('root.crt'), '-certfile', f('web.crt'), '-certfile', f('mid.crt'), '-outform', 'DER', '-out', f('der.p7b'));
  const script = "$c = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2Collection; foreach ($n in 'web','mid','root') { $c.Import((Join-Path $env:P7DIR ($n + '.crt'))) }; [IO.File]::WriteAllBytes((Join-Path $env:P7DIR 'win.p7b'), $c.Export('Pkcs7'))";
  if (isWin) execFileSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, P7DIR: dir } });
  for (const n of ['pem.p7b', 'der.p7b', ...(isWin ? ['win.p7b'] : [])]) {
    const p = await createPfx({ key, certs: [fs.readFileSync(f(n))], password: PASS });
    assert.deepEqual([n, p.name, p.count, p.unused, p.missingChain], [n, 'web.exempel.se', 3, 0, false]);
  }
  if (isWin) fs.writeFileSync(f('p7.pfx'), (await createPfx({ key, certs: [fs.readFileSync(f('win.p7b'))], password: PASS })).data);
  if (isWin) assert.equal(windowsReads(f('p7.pfx'), PASS).length, 3);
  // Avkortade och ändrade filer ger fel, aldrig krasch eller låsning
  const der = fs.readFileSync(f('der.p7b'));
  const t0 = Date.now();
  for (let n = 0; n < 3000; n++) {
    const broken = Buffer.from(n % 2 ? der.subarray(0, (n * 7) % der.length) : der);
    for (let k = 0; k < 3 && broken.length; k++) broken[(n * 31 + k * 997) % Math.min(broken.length, 200)] = (n * 13 + k) & 255;
    await createPfx({ key: Buffer.from('skräp'), certs: [broken], password: PASS }).catch((e) => assert.ok(!(e instanceof TypeError) && !(e instanceof RangeError), e.stack));
    try { readCerts([broken]); } catch (e) { assert.match(e.message, /går inte att läsa|inga certifikat/); }
  }
  assert.ok(Date.now() - t0 < 10000);

  const bad = (o, re) => assert.rejects(createPfx({ key, certs: [fs.readFileSync(f('web.crt'))], password: PASS, ...o }), re);
  await bad({ key: fs.readFileSync(f('mid.key')) }, /hör inte till/);
  await bad({ certs: [fs.readFileSync(f('web.csr'))] }, /ansökan/);
  await bad({ certs: [Buffer.from('skräp')] }, /går inte att läsa/);
  await bad({ key: Buffer.from('skräp') }, /går inte att läsa/);
  await bad({ password: '' }, /Skriv ett lösenord/);
  await bad({ password: 'lösen' }, /får bara innehålla/);
  const locked = await createCertificate({ kind: 'self', names: 'a.se', key: 'p256', days: 3, passphrase: 'rätt' });
  await bad({ key: Buffer.from(locked.key), certs: [Buffer.from(locked.text)] }, /har en lösenfras/);
  await bad({ key: Buffer.from(locked.key), certs: [Buffer.from(locked.text)], passphrase: 'fel' }, /stämmer inte/);
  fs.rmSync(dir, { recursive: true });
});
