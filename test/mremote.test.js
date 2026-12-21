'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { pbkdf2Sync, createCipheriv, randomBytes } = require('node:crypto');
const { parseMremote } = require('../src/mremote');

function enc(text, pw = 'mR3m', iter = 1000) {
  const salt = randomBytes(16), nonce = randomBytes(16);
  const c = createCipheriv('aes-256-gcm', pbkdf2Sync(Buffer.from(pw, 'latin1'), salt, iter, 32, 'sha1'), nonce);
  c.setAAD(salt);
  return Buffer.concat([salt, nonce, c.update(text, 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
}
const wrap = (body, { pw, full = false, mode = 'GCM' } = {}) => `\uFEFF<?xml version="1.0" encoding="utf-8"?>
<mrng:Connections xmlns:mrng="http://mremoteng.org" Name="Connections" EncryptionEngine="AES" BlockCipherMode="${mode}" KdfIterations="1000" FullFileEncryption="${full}" Protected="${enc(pw ? 'ThisIsProtected' : 'ThisIsNotProtected', pw)}" ConfVersion="2.6">${full ? enc(body, pw) : body}</mrng:Connections>`;
const inherit = 'InheritUsername="true" InheritDomain="true" InheritPassword="true"';

test('mRemoteNG: mappar, arv i flera led, protokoll och specialtecken', () => {
  const r = parseMremote(wrap(`
<Node Name="Prod" Type="Container" Username="anna" Domain="CORP" Password="${enc('hemligt åäö')}">
  <Node Name="Web &amp; &#xE5;" Type="Container" Username="fel" ${inherit}>
    <Node Name="web1" Type="Connection" Hostname="web1.local" Protocol="RDP" Port="3390" Username="fel" ${inherit} />
    <Node Name="lx" Type="Connection" Hostname="lx" Protocol="SSH2" Port="22" Username="root" Password="" InheritUsername="false" />
  </Node>
  <Node Name="gw" Type="Connection" Hostname="gw" Protocol="RDP" Port="x" RDGatewayUsageMethod="Always" ${inherit} />
  <Node Name="sida" Type="Connection" Hostname="s" Protocol="HTTPS" Port="443" />
</Node>
<Node Name="rot" Type="Connection" Hostname="rot" Protocol="RDP" Port="3389" Username="X\\eva" Domain="Y" ${inherit} />
<Node Name="tom" Type="Connection" Hostname="" Protocol="RDP" />`));
  const [web1, lx, gw, rot] = r.hosts;
  assert.equal(r.hosts.length, 4);
  assert.deepEqual([web1.user, web1.domain, web1.port, web1.group, web1.protocol], ['anna', 'CORP', 3390, 'Prod / Web & å', 'rdp']);
  assert.deepEqual([lx.user, lx.domain, lx.protocol, lx.hasPassword], ['root', '', 'ssh', false]);
  assert.deepEqual([gw.port, gw.unsupported], [3389, ['RD Gateway']]);
  assert.deepEqual([rot.user, rot.domain, rot.group], ['eva', 'X', '']);
  assert.deepEqual(r.skipped, { HTTPS: 1, 'utan adress': 1 });
  assert.equal(r.readPassword(web1.secret), 'hemligt åäö');
  assert.equal(r.readPassword(lx.secret), '');
  // Arvet från Prod följer med, men inte från roten eller till en maskin med egen användare
  assert.deepEqual(r.logins.map((l) => [l.path, l.user, l.domain, r.readPassword(l.secret)]), [['Prod', 'anna', 'CORP', 'hemligt åäö']]);
  assert.deepEqual(r.hosts.map((h) => !!h.inherit), [true, false, true, false]);
  assert.ok(!JSON.stringify([r.hosts, r.logins]).includes('hemligt'));
});

test('mRemoteNG: eget huvudlösenord och helt krypterad fil', () => {
  const node = `<Node Name="a" Type="Connection" Hostname="a" Protocol="RDP" Password="${enc('x', 'mitt')}" />`;
  const open = parseMremote(wrap(node, { pw: 'mitt' }));
  assert.equal(open.canReadPasswords, false);
  assert.throws(() => open.readPassword(0), { code: 'MASTER' });
  assert.equal(parseMremote(wrap(node, { pw: 'mitt' }), 'mitt').readPassword(0), 'x');
  assert.throws(() => parseMremote(wrap(node, { pw: 'mitt' }), 'fel'), { code: 'MASTER' });
  assert.throws(() => parseMremote(wrap(node, { pw: 'mitt', full: true })), { code: 'MASTER' });
  assert.equal(parseMremote(wrap(node, { pw: 'mitt', full: true }), 'mitt').hosts[0].name, 'a');
  assert.equal(parseMremote(wrap(node, { mode: 'CCM' })).canReadPasswords, false);
});

test('mRemoteNG: trasiga och fientliga filer nekas', () => {
  for (const s of ['', 'hej', '<html></html>', '<Connections><Node></Connections>', '<Connections', '<Connections><!-- x',
    '<!DOCTYPE x [<!ENTITY a "b">]><Connections></Connections>', `<Connections>${'<Node Type="Container">'.repeat(100)}`]) {
    assert.throws(() => parseMremote(s), /mRemoteNG/, s.slice(0, 40));
  }
  assert.equal(parseMremote('<Connections><Node Name="&x;&#x110000;" Hostname="h" Protocol="RDP" __proto__="y"/></Connections>').hosts[0].name, '&x;&#x110000;');
  const t = Date.now();
  assert.throws(() => parseMremote(`<Connections ${' '.repeat(200000)}<`));
  assert.ok(Date.now() - t < 2000);
});
