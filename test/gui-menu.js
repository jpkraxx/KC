'use strict';
// Snabbmenyerna i den riktiga appen, med riktiga mus- och tangenttryck. Start: electron test/gui-menu.js <bildmapp>
const { app, BrowserWindow, clipboard } = require('electron');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('./server');

const shots = process.argv[process.argv.length - 1];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sshgui-'));
app.setPath('userData', path.join(tmp, 'data'));
process.env.APPDATA = tmp;
// Ett skapat lösenord ska försvinna ur urklippet efter en minut. Här går minuten fort.
const later = global.setTimeout;
global.setTimeout = (fn, ms, ...a) => later(fn, ms === 60000 ? 700 : ms, ...a);
require('../src/main');
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

app.whenReady().then(async () => {
  const srv = await startServer({ password: 'pw' });
  await sleep(1200);
  const win = BrowserWindow.getAllWindows()[0];
  const wc = win.webContents;
  const errors = [];
  const clip = await clipboard.readText();
  wc.on('console-message', (e) => { if (e.level === 'error' || e.level === 'warning') errors.push(e.message); });
  const js = (code) => wc.executeJavaScript(code);
  const until = async (code) => {
    const at = new Error().stack.split('\n').find((l) => /gui-menu.js/.test(l) && !/until/.test(l)) || '';
    for (let i = 0; i < 80; i++) { if (await js(code)) return; await sleep(100); }
    throw new Error(`väntade förgäves: ${code} ${at.trim()}`);
  };
  const shot = async (n) => { await sleep(250); fs.writeFileSync(path.join(shots, `${n}.png`), (await wc.capturePage()).toPNG()); };
  const mouse = async (expr, button = 'right', modifiers = []) => {
    const p = await js(`(() => { const r = (${expr}).getBoundingClientRect(); return { x: Math.round(r.x + Math.min(r.width / 2, 60)), y: Math.round(r.y + r.height / 2) }; })()`);
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...p, button, clickCount: 1, modifiers });
    await sleep(120);
  };
  const key = async (keyCode, modifiers = []) => { for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode, modifiers }); await sleep(60); };
  const rows = () => js(`[...document.querySelectorAll('.menu button span')].map(s => s.textContent)`);
  const pick = async (text) => {
    const n = JSON.stringify(text);
    assert.ok(await js(`[...document.querySelectorAll('.menu button')].some(b => !b.disabled && b.firstChild.textContent.startsWith(${n}))`), `${text} finns inte bland ${await rows()}`);
    await mouse(`[...document.querySelectorAll('.menu button')].find(b => b.firstChild.textContent.startsWith(${n}))`, 'left');
    assert.equal(await js(`document.querySelectorAll('.menu').length`), 0);
  };
  const hostRow = (n) => `[...document.querySelectorAll('.host')].find(r => r.querySelector('.name').textContent === '${n}')`;
  const groupRow = (n) => `[...document.querySelectorAll('#hosts h2')].find(r => r.querySelector('span').textContent === '${n}')`;
  const tab = (i) => `tabs[${i}].el.firstChild`;
  const dialogHas = (t) => until(`$('dialog').open && $('dialog').textContent.includes(${JSON.stringify(t)})`);
  const click = (t) => js(`[...$('dialog').querySelectorAll('button')].find(b => b.textContent.trim().startsWith(${JSON.stringify(t)})).click()`);
  const closed = () => until(`!$('dialog').open`);
  try {
    win.focus();
    // Gruppens inloggning gör att sessionerna öppnas utan frågor efter första godkännandet
    await js(`(async () => { for (const [n, g] of [['a1', 'Prod / Web'], ['a2', 'Prod / Web'], ['b1', 'Test']]) await api.call('hosts:save', { name: n, host: '127.0.0.1', port: ${srv.port}, user: '', group: g, inherit: true });
      await api.call('hosts:groups', {}, { from: '', to: '', login: { user: 'u', password: 'pw' } }); await loadHosts(); })()`);
    // Maskinmeny: anslut
    await mouse(hostRow('a1'));
    assert.deepEqual((await rows()).slice(0, 2), ['Anslut', 'Anslut bredvid den aktiva rutan']);
    await shot('meny-1-maskin');
    await pick('Anslut');
    await dialogHas('Ny server');
    await click('Lita på servern');
    await until(`active?.ready`);
    // Bredvid
    await mouse(hostRow('a2'));
    await pick('Anslut bredvid');
    await until(`tabs.length === 1 && sessions.length === 2 && sessions.every(t => t.ready)`);
    // Rutans rubrik: flytta till egen flik
    await mouse(`sessions[1].pane.querySelector('.caption span')`);
    await pick('Flytta rutan till egen flik');
    await until(`tabs.length === 2 && active === sessions[1]`);
    // Flikmeny: byt namn, duplicera, koppla från, anslut igen
    await mouse(tab(0));
    await shot('meny-2-flik');
    await pick('Byt namn på fliken');
    await dialogHas('Byt namn på fliken');
    await js(`$('dialog').querySelector('input').value = 'Webben'; $('dialog').querySelector('form').requestSubmit()`);
    await until(`${tab(0)}.textContent === 'Webben'`);
    await mouse(tab(0));
    await pick('Öppna en till i ny flik');
    await until(`tabs.length === 3 && sessions[2].ready && sessions[2].host.name === 'a1'`);
    await mouse(tab(1));
    await pick('Koppla från');
    await until(`sessions[1].ended && !sessions[1].id && sessions[1].pane.querySelector('.again')`);
    await sleep(200);
    const text = await js(`(() => { const b = sessions[1].term.buffer.active; return Array.from({ length: b.length }, (_, i) => b.getLine(i).translateToString(true)).join('|'); })()`);
    assert.ok(text.includes('Välkommen till testservern') && text.includes('|Frånkopplad.'), text.slice(0, 200));
    assert.equal(srv.clients.size, 2);
    await mouse(tab(1));
    assert.equal(await js(`[...document.querySelectorAll('.menu button')].find(b => b.textContent.startsWith('Koppla från')).disabled`), true);
    await pick('Anslut igen');
    await until(`sessions[1].ready && !sessions[1].pane.querySelector('.again')`);
    // Anslut igen på en levande session ger en ny förbindelse och ingen dubblett
    await js(`window.oldId = sessions[0].id`);
    await mouse(tab(0));
    await pick('Anslut igen');
    await until(`sessions[0].ready && sessions[0].id !== oldId && !sessions[0].pane.querySelector('.again')`);
    await sleep(200);
    assert.equal(srv.clients.size, 3);
    // Tangentbord: pil, Escape, och att inget når terminalen
    await js(`activate(sessions[0])`);
    await js(`window.sentKeys = 0; sessions[0].term.onData(() => { sentKeys++; }); 0`);
    await mouse(`sessions[0].pane.querySelector('.xterm-screen')`, 'right', ['shift']);
    assert.deepEqual((await rows()).slice(0, 4), ['Kopiera', 'Klistra in', 'Markera allt', 'Rensa terminalen']);
    await shot('meny-3-terminal');
    await key('Down');
    assert.equal(await js(`document.activeElement.textContent.startsWith('Klistra in')`), true, 'avstängda rader hoppas över');
    await key('End');
    assert.equal(await js(`document.activeElement.textContent.startsWith('Stäng rutan')`), true);
    await key('A');
    await key('Escape');
    assert.deepEqual(await js(`[document.querySelectorAll('.menu').length, sentKeys, document.activeElement === sessions[0].term.textarea]`), [0, 0, true]);
    // Vanligt högerklick klistrar fortfarande in
    await clipboard.writeText('klistrat');
    await mouse(`sessions[0].pane.querySelector('.xterm-screen')`);
    await until(`sentKeys > 0`);
    assert.equal(await js(`document.querySelectorAll('.menu').length`), 0);
    // Klick utanför stänger utan att något körs
    await mouse(tab(0));
    await mouse(`$('search')`, 'left');
    assert.equal(await js(`document.querySelectorAll('.menu').length`), 0);
    // Stäng till höger, med en fråga
    await mouse(tab(0));
    await pick('Stäng flikar till höger');
    await dialogHas('Stäng 2 anslutningar?');
    await click('Avbryt');
    await closed();
    assert.equal(await js('tabs.length'), 3);
    await mouse(tab(0));
    await pick('Stäng andra');
    await dialogHas('Stäng 2 anslutningar?');
    await click('Stäng flikarna');
    await until(`tabs.length === 1 && sessions.length === 1`);
    // Grupper: fäll ihop, antal, sökning når in, anslut till alla, ny maskin
    await mouse(groupRow('Prod'));
    await shot('meny-4-grupp');
    await pick('Fäll ihop');
    await until(`document.querySelectorAll('.host').length === 1`);
    assert.equal(await js(`${groupRow('Prod')}.querySelector('.count').textContent`), '2');
    assert.equal(await js(`!!${groupRow('Web') }`), false);
    await js(`$('search').value = 'a2'; renderHosts()`);
    assert.equal(await js(`document.querySelectorAll('.host').length`), 1);
    await js(`$('search').value = ''; loadHosts()`);
    await until(`document.querySelectorAll('.host').length === 1 && isFolded('Prod')`);
    await shot('meny-5-ihopfalld');
    await js(`${groupRow('Prod')}.querySelector('.fold').click()`);
    await until(`document.querySelectorAll('.host').length === 3`);
    await mouse(groupRow('Prod'));
    await pick('Anslut till alla (2)');
    await dialogHas('Ansluta till 2 maskiner?');
    await click('Anslut');
    await until(`tabs.length === 3 && sessions.every(t => t.ready)`);
    await mouse(groupRow('Web'));
    await pick('Ny maskin i gruppen');
    await dialogHas('Ny maskin');
    assert.equal(await js(`$('dialog').querySelector('[list=groups]').value`), 'Prod / Web');
    // Textfält i en dialog
    await clipboard.writeText('nytt\nnamn');
    await mouse(`$('dialog').querySelector('input')`);
    assert.deepEqual(await rows(), ['Klipp ut', 'Kopiera', 'Klistra in', 'Markera allt']);
    await shot('meny-6-falt');
    await pick('Klistra in');
    await until(`$('dialog').querySelector('input').value === 'nytt namn'`);
    await mouse(`$('dialog').querySelector('input')`);
    await key('Escape');
    assert.equal(await js(`$('dialog').open`), true, 'Escape stänger bara menyn');
    await click('Avbryt');
    await closed();
    // Duplicera och ta bort
    await mouse(hostRow('b1'));
    await pick('Duplicera');
    await dialogHas('Kopia av b1');
    await js(`$('dialog').querySelector('form').requestSubmit()`);
    await closed();
    await until(`hosts.some(h => h.name === 'b1 kopia' && h.inherit && h.group === 'Test')`);
    await mouse(hostRow('b1 kopia'));
    await pick('Ta bort …');
    await dialogHas('Ta bort b1 kopia?');
    await click('Ta bort');
    await until(`!hosts.some(h => h.name === 'b1 kopia') && hosts.length === 3`);
    await mouse(hostRow('b1'));
    await pick('Kopiera adress');
    await sleep(100);
    assert.equal(await clipboard.readText(), '127.0.0.1');
    await js(`api.call('clipboard:secret', 'skapat-losen')`);
    assert.equal(await clipboard.readText(), 'skapat-losen');
    await sleep(1200);
    assert.equal(await clipboard.readText(), '', 'lösenordet rensas');
    await js(`api.call('clipboard:secret', 'skapat-losen')`);
    await clipboard.writeText('mitt eget');
    await sleep(1200);
    assert.equal(await clipboard.readText(), 'mitt eget', 'annat i urklippet lämnas i fred');
    // Översta raden, och en meny nära kanten hålls inom fönstret
    await mouse(groupRow('Alla maskiner'));
    await pick('Fäll ihop alla');
    await until(`document.querySelectorAll('.host').length === 0`);
    await js(`foldAll(false)`);
    await js(`showMenu(new MouseEvent('contextmenu', { clientX: innerWidth - 2, clientY: innerHeight - 2, cancelable: true }), [{ text: 'x', run() {} }])`);
    assert.ok(await js(`(() => { const r = document.querySelector('.menu').getBoundingClientRect(); return r.right <= innerWidth && r.bottom <= innerHeight; })()`));
    await key('Escape');
    // Filpanelen på den här datorn
    await js(`activate(sessions[0]); toggleFiles()`);
    await until(`!!document.querySelector('#files-local .file')`);
    await mouse(`document.querySelector('#files-local .file')`);
    assert.ok((await rows()).includes('Kopiera sökväg'));
    await shot('meny-7-fil');
    await key('Escape');
    assert.deepEqual(errors, []);
    console.log('MENY OK');
  } catch (e) { await shot('meny-fel').catch(() => {}); console.log('MENY FEL', e.message, errors, 'toast:', await js(`$('toast').textContent`)); process.exitCode = 1; }
  srv.close();
  // Även när appen avslutas
  await js(`api.call('clipboard:secret', 'vid-avslut')`);
  const exit = app.quit.bind(app);
  let calls = 0;
  app.quit = () => {
    calls++;
    clipboard.readText().then(async (t) => {
      if (t !== '') { console.log('MENY FEL: lösenordet låg kvar vid avslut'); process.exitCode = 1; }
      await clipboard.writeText(clip);
      app.exit(process.exitCode || 0);
    });
  };
  exit();
  later(() => { console.log('MENY FEL: avslutades inte', calls); app.exit(1); }, 5000);
});
