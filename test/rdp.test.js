'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { openRdp, splitUser, der, parseRequest, buildResponse, readDer, checkConfirm, REQUEST } = require('../src/rdp');
const { cleanHost } = require('../src/host');
const { parseRdpFile, mergeCandidates } = require('../src/parse');
const { startRdpServer } = require('./rdp-server');
const { startServer } = require('./server');

const pathRequest = (x224 = REQUEST) => der(0x30, der(0xa0, der(2, Buffer.from([0x0d, 0x3e]))), der(0xa2, der(0x0c, Buffer.from('x:1'))), der(0xa6, der(4, x224)));

function start(srv, { saved, answer = () => ({ ok: true, value: 'pw' }), known = {}, secrets = {}, hops = [], retry = false, host = {} } = {}) {
  const asked = [];
  const data = [];
  if (saved) secrets['pw:1'] = saved;
  let done;
  const ended = new Promise((r) => { done = r; });
  const deps = {
    known: { get: (k) => known[k], set: (k, v) => { known[k] = v; } },
    secrets: { get: (k) => secrets[k] ?? null, set: (k, v) => { secrets[k] = v; } },
    readKey: async () => null,
    prompt: async (q) => { asked.push(q.type); return answer(q); },
  };
  const s = openRdp({ id: '1', name: 'm', protocol: 'rdp', host: '127.0.0.1', port: srv.port, user: 'anna', domain: 'TEST', ...host }, hops, deps,
    { status: () => {}, data: (d) => data.push(d), end: done }, retry);
  return { s, asked, data, ended, known, secrets };
}
const until = async (fn) => { for (let i = 0; i < 200; i++) { if (fn()) return; await new Promise((r) => { setTimeout(r, 10); }); } throw new Error('tiden gick ut'); };

test('RDP: certifikat först, sedan lösenord, sedan fri väg åt båda håll', async () => {
  const srv = await startRdpServer();
  const a = start(srv, { answer: (q) => (q.type === 'secret' ? { value: 'pw', save: true } : { ok: true }) });
  a.s.write(Buffer.from('för tidigt')); // släpps inte igenom innan servern är godkänd
  assert.deepEqual(await a.s.login, { username: 'anna', password: 'pw', domain: 'TEST' });
  assert.deepEqual(a.asked, ['cert-new', 'secret']);
  assert.ok(!srv.log.join().includes('anna'), 'användarnamnet skickas inte okrypterat');
  const got = [];
  srv.onData = (b, t) => { got.push(b.toString()); t.write('svar'); };
  const req = pathRequest();
  a.s.write(req.subarray(0, 10));
  a.s.write(Buffer.concat([req.subarray(10), Buffer.from('hej')]));
  await until(() => Buffer.concat(a.data).toString('latin1').includes('svar'));
  assert.equal(got.join(''), 'hej');
  assert.equal(readDer(a.data[0]).tag, 0x30);
  assert.equal(a.secrets['pw:1'], undefined, 'sparas först när skrivbordet visas');
  a.s.ready();
  assert.equal(a.secrets['pw:1'], 'pw');
  a.s.close();
  assert.equal(await a.ended, null);

  // Känt certifikat och sparat lösenord: inga frågor. Efter fel lösenord frågas det på nytt.
  const b = start(srv, { known: a.known, secrets: a.secrets });
  assert.equal((await b.s.login).password, 'pw');
  assert.deepEqual(b.asked, []);
  b.s.close();
  const c = start(srv, { known: a.known, secrets: a.secrets, retry: true, answer: () => ({ value: 'nytt' }) });
  assert.equal((await c.s.login).password, 'nytt');
  c.s.close();

  // Ändrat certifikat: varning, och det sparade lösenordet används inte
  await srv.newCert();
  const d = start(srv, { known: a.known, secrets: a.secrets, answer: (q) => (q.type === 'secret' ? { value: 'skrivet' } : { ok: true }) });
  assert.equal((await d.s.login).password, 'skrivet');
  assert.deepEqual(d.asked, ['cert-changed', 'secret']);
  d.s.close();
  srv.close();
});

test('RDP: nekat certifikat, fel protokoll och gamla servrar avbryts', async () => {
  const srv = await startRdpServer();
  const a = start(srv, { saved: 'hemligt', answer: () => null });
  assert.equal(await a.s.login, null);
  assert.equal(await a.ended, 'Avbrutet.');
  assert.deepEqual(a.known, {});
  const b = start(srv, { saved: 'x' });
  await b.s.login;
  const other = Buffer.from(REQUEST);
  other[15] = 1;
  b.s.write(pathRequest(other));
  assert.match(await b.ended, /andra protokoll/);
  for (const [kind, re] of [['old', /gamla RDP-säkerheten/], ['junk', /inte med RDP/]]) {
    srv.kind = kind;
    const c = start(srv);
    assert.equal(await c.s.login, null);
    assert.match(await c.ended, re);
  }
  // Utan NLA används ett sparat lösenord bara mot en redan känd server
  srv.kind = 'tls';
  const d = start(srv, { saved: 'x' });
  await d.s.login;
  assert.deepEqual(d.asked, ['cert-new', 'secret']);
  d.s.close();
  srv.close();
  const e = start({ port: srv.port });
  await e.s.login;
  assert.match(await e.ended, /Fjärrskrivbord kanske inte/);
});

test('RDP: genom en hoppvärd, och bruten anslutning märks', async () => {
  const srv = await startRdpServer();
  const jump = await startServer({ password: 'a' });
  const a = start(srv, { answer: (q) => (q.type === 'secret' ? { value: /anna$/.test(q.title) && !/TEST/.test(q.title) ? 'a' : 'pw' } : { ok: true }), hops: [{ name: 'hopp', host: '127.0.0.1', port: jump.port, user: 'anna' }] });
  assert.equal((await a.s.login)?.password, 'pw');
  assert.ok(Object.keys(a.known).some((k) => k === `rdp:127.0.0.1:${jump.port}>127.0.0.1:${srv.port}`));
  a.s.write(pathRequest()); // härifrån läses förbindelsen
  await until(() => a.data.length);
  srv.drop();
  assert.ok(await a.ended);
  srv.close();
  jump.close();
});

test('RDP: användare frågas efter när den saknas', async () => {
  const srv = await startRdpServer();
  const a = start(srv, { host: { user: '', domain: '' }, answer: (q) => { if (q.type === 'secret') assert.equal(q.needUser, true); return { ok: true, value: 'p', user: 'CORP\\eva' }; } });
  assert.deepEqual(await a.s.login, { username: 'eva', password: 'p', domain: 'CORP' });
  a.s.close();
  srv.close();
  assert.deepEqual(splitUser('.\\admin'), { user: 'admin', domain: '' });
  assert.deepEqual(splitUser('a@b.se'), { user: 'a@b.se', domain: '' });
});

test('RDP: trasiga meddelanden', () => {
  const full = pathRequest();
  for (let i = 0; i < full.length; i++) assert.equal(parseRequest(full.subarray(0, i)), null);
  assert.throws(() => parseRequest(Buffer.from([0x31, 0])));
  assert.throws(() => parseRequest(Buffer.from([0x30, 0x85, 1, 1, 1, 1, 1])));
  assert.throws(() => parseRequest(der(0x30, Buffer.from([0xa6, 0x20]))));
  assert.throws(() => checkConfirm(Buffer.from('030000130ed000001234000300080005000000', 'hex')), /NLA/);
  const big = Buffer.alloc(70000, 1);
  assert.equal(readDer(buildResponse(REQUEST, [big], 'a')).end, buildResponse(REQUEST, [big], 'a').length);
});

test('RDP: maskinfält, .rdp-fil och dubbletter', () => {
  const h = cleanHost({ protocol: 'rdp', name: 'a', host: 'h', user: 'CORP\\eva', port: '3389', screen: '1x1', forwards: 'skräp' });
  assert.deepEqual([h.user, h.domain, h.screen, h.clipboard, h.port], ['eva', 'CORP', '', true, 3389]);
  assert.ok(cleanHost({ protocol: 'rdp', name: 'a', host: 'h', port: 1 }));
  assert.throws(() => cleanHost({ name: 'a', host: 'h', port: 1 }));
  const r = parseRdpFile('srv', 'full address:s:srv.se:3390\r\nusername:s:CORP\\eva\r\nredirectclipboard:i:0\r\npassword 51:b:AB');
  assert.deepEqual([r.host, r.port, r.user, r.domain, r.clipboard], ['srv.se', 3390, 'eva', 'CORP', false]);
  assert.equal(parseRdpFile('srv', 'full address:s:srv').port, 3389);
  assert.throws(() => parseRdpFile('srv', 'x'));
  const ssh = { name: 'a', host: 'x', port: 22, source: 'A' };
  const g = mergeCandidates([ssh, { ...ssh, protocol: 'rdp', source: 'B' }], [{ id: '9', name: 'a', host: 'x', port: 22, protocol: 'rdp' }]);
  assert.deepEqual(g.map((x) => x.existingId), [undefined, '9']);
});
