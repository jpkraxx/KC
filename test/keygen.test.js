'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { utils } = require('ssh2');
const { createKey } = require('../src/keygen');

const isWin = process.platform === 'win32';

test('nycklar: format, lösenfras, rättigheter och ingen överskrivning', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshkey-'));
  const keygen = isWin ? path.join(process.env.SystemRoot, 'System32', 'OpenSSH', 'ssh-keygen.exe') : '/usr/bin/ssh-keygen';
  for (const [type, passphrase] of [['ed25519', ''], ['ed25519', 'hemlig fras'], ['rsa', 'åäö']]) {
    const file = path.join(dir, `${type}${passphrase.length}`);
    const pub = await createKey(file, { type, comment: 'jag@här\nfarlig', passphrase });
    assert.ok(!pub.includes('\n'));
    const text = fs.readFileSync(file);
    const key = utils.parseKey(text, passphrase || undefined);
    assert.ok(key.getPublicSSH, String(key));
    assert.ok(key.getPublicSSH().equals(utils.parseKey(pub).getPublicSSH()));
    if (passphrase) assert.ok(utils.parseKey(text) instanceof Error);
    if (fs.existsSync(keygen) && passphrase !== 'åäö') {
      const out = execFileSync(keygen, ['-y', '-P', passphrase, '-f', file], { env: isWin ? process.env : { ...process.env, LD_LIBRARY_PATH: '' } }).toString();
      assert.equal(out.split(' ')[1].trim(), pub.split(' ')[1]);
      console.log('OpenSSH läser', type, passphrase ? 'med lösenfras' : 'utan lösenfras');
    }
    if (isWin) {
      const acl = execFileSync('C:\\Windows\\System32\\icacls.exe', [file]).toString();
      assert.equal(acl.match(/:\(/g).length, 2, acl);
    } else assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    await assert.rejects(createKey(file, { type, passphrase }), /finns redan/);
    assert.ok(fs.readFileSync(file).equals(text));
  }
  fs.rmSync(dir, { recursive: true });
});
