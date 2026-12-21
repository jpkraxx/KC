'use strict';
// Belastning, avbrott och skadade datafiler i den riktiga appen. Start: electron test/stress.js [skadad|last]
const { app, BrowserWindow, dialog } = require('electron');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('./server');

const mode = process.argv[process.argv.length - 1];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshstress-'));
app.setPath('userData', dir);
// Ett täckt fönster skjuter annars upp dialogernas close-händelse tills det syns igen
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
const boxes = [];
dialog.showErrorBox = (t, m) => boxes.push(`${t}: ${m}`);
const realExit = app.exit.bind(app);
const finish = (e) => { console.log(e ? `STRESS FEL ${e.stack}` : 'STRESS OK'); realExit(e ? 1 : 0); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (mode === 'skadad') fs.writeFileSync(path.join(dir, 'hosts.json'), '[{"id":"1","na');
if (mode === 'last') {
  fs.mkdirSync(path.join(dir, 'hosts.json')); // ger läsfel, som en låst fil
  app.exit = (code) => { try { assert.equal(code, 1); assert.match(boxes[0], /kunde inte läsas/); finish(); } catch (e) { finish(e); } };
}
dialog.showMessageBoxSync = () => 0; // godkänner villkoren
require('../src/main');

app.whenReady().then(async () => {
  if (mode === 'last') return;
  await sleep(1500);
  const win = BrowserWindow.getAllWindows()[0];
  const js = (c) => win.webContents.executeJavaScript(c);
  const until = async (c, ms = 30000) => { for (const t = Date.now(); Date.now() - t < ms;) { if (await js(c)) return; await sleep(50); } throw new Error(`väntade förgäves: ${c}`); };
  if (mode === 'skadad') {
    assert.equal(boxes.length, 1);
    assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('hosts.json.skadad-')));
    assert.equal(await js('hosts.length'), 0);
    return;
  }
  const [a, b] = [await startServer({ password: 'p' }), await startServer({ password: 'p' })];
  for (const [n, s] of [['a', a], ['b', b]]) await js(`api.call('hosts:save', {name:'${n}', host:'127.0.0.1', port:${s.port}, user:'u', keyPath:'', group:'', jump:''}).then(loadHosts)`);
  const open = async (name) => {
    await js(`openTab(hosts.find(h => h.name === '${name}'))`);
    for (const t = Date.now(); Date.now() - t < 15000;) {
      const st = await js(`(() => { const d = $('dialog'); if (active.live) return 'klar'; if (!d.open) return active.term.buffer.active.getLine(1)?.translateToString().includes('Välkommen') || active.term.buffer.active.getLine(2)?.translateToString().includes('Välkommen') ? 'klar' : ''; const p = d.querySelector('input[type=password]'); if (p) { p.value = 'p'; d.querySelector('input[type=checkbox]').checked = true; } [...d.querySelectorAll('button')].at(-1).click(); return ''; })()`);
      if (st === 'klar') return;
      await sleep(40);
    }
    throw new Error('ingen anslutning: ' + await js(`JSON.stringify({ id: active.id, ended: active.ended, dialog: $('dialog').open && $('dialog').textContent, lines: [0,1,2,3].map(i => active.term.buffer.active.getLine(i)?.translateToString(true)), cols: active.term.cols, n: sessions.length })`));
  };
  const mem = async () => { await js('void 0'); await sleep(1500); return Math.round(app.getAppMetrics().reduce((s, p) => s + p.memory.workingSetSize, 0) / 1024); };

  // Många flikar med mycket utdata samtidigt
  for (let i = 0; i < 12; i++) await open(i % 2 ? 'b' : 'a');
  await js(`for (const t of sessions.slice(1)) { const big = leaves(tabs[0].root).sort((a, b) => b.pane.clientWidth * b.pane.clientHeight - a.pane.clientWidth * a.pane.clientHeight)[0]; detach(t); attach(big, big.pane.clientWidth > big.pane.clientHeight ? 'row' : 'col', t); activate(t); }`);
  assert.deepEqual(await js(`[tabs.length, leaves(tabs[0].root).length]`), [1, 12]);
  const t0 = Date.now();
  await js(`(window.got = 0, api.on('session:data', (_i, d) => { got += d.length; }))`);
  for (let r = 0; r < 3; r++) await js(`sessions.forEach(t => t.term.input('FLOOD'))`);
  await until(`got >= ${12 * 2 * (3 << 20)}`, 90000);
  console.log(`12 flikar, ${Math.round(await js('got') / 1e6)} MB på ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  // Server a försvinner: dess flikar avslutas, b påverkas inte
  a.drop();
  await until(`sessions.filter(t => t.host.name === 'a').every(t => !t.id && t.pane.querySelector('.again'))`);
  assert.ok(await js(`sessions.filter(t => t.host.name === 'b').every(t => t.id)`));
  await js(`sessions.find(t => t.host.name === 'a').pane.querySelector('.again').click()`);
  await until(`!!sessions.find(t => t.host.name === 'a').id`);
  await js(`[...sessions].forEach(closeSession)`);
  await sleep(1000);
  assert.equal(a.clients.size + b.clients.size, 0, 'inga anslutningar ligger kvar');

  // Upprepad öppning och stängning ska inte läcka
  const cycle = async (n) => { for (let i = 0; i < n; i++) { await open('b'); await js('closeSession(active)'); } };
  await cycle(40);
  const m1 = await mem();
  await cycle(80);
  const m2 = await mem();
  console.log(`minne efter 40 anslutningar ${m1} MB, efter 120: ${m2} MB`);
  assert.ok(m2 - m1 < 80, 'minnet växer');
  await sleep(500);
  assert.equal(b.clients.size, 0);
  assert.equal(boxes.length, 0);
}).then(() => { if (mode !== 'last') finish(); }, finish);
