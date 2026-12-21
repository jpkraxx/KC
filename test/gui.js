'use strict';
// Kör den riktiga appen mot en lokal testserver, med en tillfällig profil. Start: electron test/gui.js <bildmapp>
const { app, BrowserWindow, Menu, dialog, clipboard, safeStorage } = require('electron');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer, remotePath, hasSftp } = require('./server');

const shots = process.argv[process.argv.length - 1];
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'sshgui-')));
// Ett täckt fönster skjuter annars upp dialogernas close-händelse tills det syns igen
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
process.env.APPDATA = app.getPath('userData'); // så att användarens egen mRemoteNG-fil inte läses
require('../src/update-config.json').source = ''; // testet ska inte gå ut på nätet
dialog.showMessageBoxSync = () => 0; // godkänner villkoren
require('../src/main');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
app.whenReady().then(async () => {
  const srv = await startServer({ password: 'hemligt' });
  await sleep(200);
  const wc = BrowserWindow.getAllWindows()[0].webContents;
  const errors = [];
  wc.on('console-message', (e) => { if (e.level === 'error' || e.level === 'warning') errors.push(e.message); });
  wc.reload();
  await sleep(1500);
  const js = (code) => wc.executeJavaScript(code);
  const until = async (code, what = code) => {
    const at = new Error().stack.split('\n').find((l) => /gui.js/.test(l) && !/until/.test(l)) || '';
    for (let i = 0; i < 150; i++) { if (await js(code)) return; await sleep(100); }
    throw new Error(`väntade förgäves: ${what} ${at.trim()}`);
  };
  const shot = async (n) => { await sleep(350); fs.writeFileSync(path.join(shots, `${n}.png`), (await wc.capturePage()).toPNG()); };
  const click = (text, root = 'document') => js(`[...${root}.querySelectorAll('button')].find(b => b.textContent.trim().startsWith(${JSON.stringify(text)})).click()`);
  const menu = (label) => Menu.getApplicationMenu().items.flatMap((i) => i.submenu.items).find((i) => i.label.startsWith(label)).click();
  const screen = `(() => { const b = active.term.buffer.active; let s=''; for (let i=0;i<b.length;i++) s+=b.getLine(i).translateToString(true)+'\\n'; return s; })()`;
  try {
    await shot('1-tom');
    await click('Sök efter maskiner');
    await until(`$('dialog').open`);
    await shot('2-import');
    if (await js(`!!$('dialog').querySelector('table')`)) {
      await click('Importera', `$('dialog')`);
      await until(`!$('dialog').open && hosts.length > 0`);
      console.log('importerade', await js('hosts.length'));
    } else await click('Stäng');
    for (const name of ['test-a', 'test-b']) {
      await js(`api.call('hosts:save', {name:'${name}', host:'127.0.0.1', port:${srv.port}, user:'anna', keyPath:'', group:'Test', jump:''}).then(loadHosts)`);
    }
    // Grupper: skapa, byt namn, dra en maskin och ta bort
    const inGroup = (g) => js(`hosts.filter(h => autoGroup(hosts)(h) === '${g}').map(h => h.name).sort().join()`);
    const tick = (names) => js(`$('dialog').querySelectorAll('.members label').forEach(l => { l.querySelector('input').checked = ${JSON.stringify(names)}.includes(l.querySelector('span').textContent); })`);
    const name = (v) => js(`$('dialog').querySelector('form input').value = '${v}'`);
    const editG = async (g) => { await js(`document.querySelector('[aria-label="Redigera gruppen ${g}"]').click()`); await until(`$('dialog').open`); };
    await js(`$('add-group').click()`);
    await until(`$('dialog').open`);
    await tick(['test-a']);
    await name('test');
    await click('Spara', `$('dialog')`);
    await until(`$('dialog').textContent.includes('finns redan')`);
    await name('Labb');
    await shot('3-grupp');
    await click('Spara', `$('dialog')`);
    await until(`!$('dialog').open`);
    await until(`hosts.filter(h => autoGroup(hosts)(h) === 'Labb').map(h => h.name).sort().join() === 'test-a'`);
    await editG('Labb');
    await name('Labbet');
    await tick(['test-a', 'test-b']);
    await click('Spara', `$('dialog')`);
    await until(`!$('dialog').open`);
    await until(`hosts.filter(h => autoGroup(hosts)(h) === 'Labbet').map(h => h.name).sort().join() === 'test-a,test-b'`);
    await js(`(() => { const dt = new DataTransfer(); const ev = (n, t) => n.dispatchEvent(new DragEvent(t, { bubbles: true, cancelable: true, dataTransfer: dt }));
      const row = [...document.querySelectorAll('.host')].find(r => r.textContent.includes('test-b')); ev(row, 'dragstart');
      const to = [...document.querySelectorAll('#hosts section:not(.top)')].find(s => s.querySelector('h2 span').textContent !== 'Labbet'); window.dropped = to?.querySelector('h2 span').textContent; if (to) { ev(to, 'dragover'); ev(to, 'drop'); } ev(row, 'dragend'); })()`);
    if (await js('window.dropped')) await until(`autoGroup(hosts)(hosts.find(h => h.name === 'test-b')) === window.dropped`);
    await editG('Labbet');
    await click('Ta bort gruppen', `$('dialog')`);
    await until(`!$('dialog').open`);
    await until(`hosts.filter(h => autoGroup(hosts)(h) === 'Labbet').map(h => h.name).sort().join() === ''`);
    assert.ok((await inGroup('Övriga')).includes('test-a'));
    await js(`$('search').value='test-a'; renderHosts(); $('search').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))`);
    await until(`$('dialog').open && $('dialog').textContent.includes('Ny server')`);
    await shot('3-vardnyckel');
    await click('Lita på servern');
    await until(`$('dialog').open && !!$('dialog').querySelector('input[type=password]')`);
    await js(`$('dialog').querySelector('input[type=password]').value='hemligt'`);
    // Utan nyckelring i Linux ska appen inte erbjuda sig att spara
    const keyring = safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text');
    if (process.platform === 'win32') assert.ok(keyring);
    console.log('nyckelring', keyring);
    assert.equal(await js(`!!$('dialog').querySelector('input[type=checkbox]')`), keyring);
    if (keyring) await js(`$('dialog').querySelector('input[type=checkbox]').checked=true`);
    const login = async () => { if (keyring) return; await until(`$('dialog').open && !!$('dialog').querySelector('input[type=password]')`); await js(`$('dialog').querySelector('input[type=password]').value='hemligt'`); await click('Logga in'); };
    await shot('4-losenord');
    await click('Logga in');
    await until(`${screen}.includes('Välkommen')`);
    await js(`active.term.input('ls -la åäö')`);
    await until(`${screen}.includes('ls -la åäö')`);
    await js(`openTab(hosts.find(h => h.name === 'test-b'))`);
    await until(`$('dialog').open`);
    await js(`$('dialog').querySelector('input[type=password]').value='hemligt'`);
    await click('Logga in');
    await until(`${screen}.includes('Välkommen')`);
    // Flytta in en öppen flik bredvid, och öppna samma maskin under
    const pick = async (button, text) => {
      await js(`$('${button}').click()`);
      await until(`$('dialog').open && !!$('dialog').querySelector('.picks')`);
      await js(`(() => { const i = $('dialog').querySelector('input'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input')); $('dialog').querySelector('form').requestSubmit(); })()`);
    };
    await js(`activate(sessions[0])`);
    await js(`$('split-row').click()`);
    await until(`$('dialog').open`);
    await shot('5-valj');
    await click('Avbryt', `$('dialog')`);
    await until(`!$('dialog').open`);
    await pick('split-row', 'flyttas');
    await until(`tabs.length === 1 && leaves(tabs[0].root).length === 2`);
    await js(`activate(sessions[0])`);
    await pick('split-col', 'samma maskin');
    await login();
    await until(`sessions.length === 3 && ${screen}.includes('Välkommen')`);
    await shot('5-delad');
    const rects = await js(`sessions.map(t => { const r = t.pane.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round); })`);
    const [first, right, under] = rects;
    assert.ok(right[0] >= first[0] + first[2] - 1 && right[3] > first[3] * 1.8, 'bredvid');
    assert.ok(under[0] === first[0] && under[1] >= first[1] + first[3] - 1, 'under');
    // Pilarna byter ruta och avdelaren går att dra
    await js(`focusToward('ArrowUp')`);
    assert.equal(await js(`active === sessions[0]`), true);
    await js(`focusToward('ArrowRight')`);
    assert.equal(await js(`active === sessions[1]`), true);
    const bar = await js(`(() => { const r = document.querySelector('.bar.row').getBoundingClientRect(); return { x: Math.round(r.x + 3), y: Math.round(r.y + 40) }; })()`);
    wc.sendInputEvent({ type: 'mouseMove', ...bar });
    wc.sendInputEvent({ type: 'mouseDown', ...bar, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseMove', x: bar.x + 150, y: bar.y, button: 'left', modifiers: ['leftButtonDown'] });
    wc.sendInputEvent({ type: 'mouseUp', x: bar.x + 150, y: bar.y, button: 'left', clickCount: 1 });
    await until(`tabs[0].root.ratio > 0.6`, 'avdelaren flyttas');
    // Utloggning tar bort rutan och grannen växer, men ett avbrott lämnar den kvar
    await js(`sessions[2].term.input('\\x04')`);
    await until(`sessions.length === 2`, 'rutan stängs vid utloggning');
    assert.ok(await js(`Math.abs(sessions[0].pane.clientHeight - sessions[1].pane.clientHeight) < 2 && document.querySelectorAll('.bar').length === 1`));
    // Skriv till alla: frågar först, når båda rutorna, terminalsvar sprids inte
    const texts = () => js(`sessions.map(t => { const b = t.term.buffer.active; let s=''; for (let i=0;i<b.length;i++) s+=b.getLine(i).translateToString(true); return s; })`);
    await js(`activate(sessions[0])`);
    await js(`$('broadcast').click()`);
    await until(`$('dialog').open`);
    await js(`[...$('dialog').querySelectorAll('button')].at(-1).click()`);
    await until(`!$('banner').hidden && !$('dialog').open`);
    await js(`active.term.input('TILLALLA')`);
    await sleep(300);
    assert.deepEqual((await texts()).map((x) => x.includes('TILLALLA')), [true, true]);
    await js(`typeInto(active, '\\x1b[?1;2c')`);
    await js(`void pasteText(active, 'INKLISTRAT')`);
    await sleep(300);
    const after = await texts();
    assert.deepEqual(after.map((x) => x.split('INKLISTRAT').length - 1), [1, 1]);
    await shot('13-alla');
    await js(`$('banner').querySelector('button').click()`);
    await js(`active.term.input('ENBARTEN')`);
    await sleep(300);
    assert.deepEqual((await texts()).map((x) => x.includes('ENBARTEN')), [true, false]);
    // Sök
    await js(`shortcuts.KeyF()`);
    await js(`(() => { const i = active.pane.querySelector('.find input'); i.value = 'välkommen'; i.dispatchEvent(new Event('input')); })()`);
    assert.equal(await js(`active.term.getSelection().toLowerCase()`), 'välkommen');
    await js(`(() => { const i = active.pane.querySelector('.find input'); i.value = 'saknas helt'; i.dispatchEvent(new Event('input')); })()`);
    assert.ok(await js(`active.pane.querySelector('.find').classList.contains('none')`));
    await shot('17-sok');
    await js(`active.pane.querySelector('.find input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    assert.ok(await js(`!active.pane.querySelector('.find')`));
    // Sparade kommandon
    await js(`$('show-commands').click()`);
    await until(`$('dialog').open`);
    await click('Nytt kommando', `$('dialog')`);
    await until(`!!$('dialog').querySelector('textarea')`);
    await js(`(() => { $('dialog').querySelector('input').value = 'Diskutrymme'; $('dialog').querySelector('textarea').value = 'df -h'; })()`);
    await click('Spara', `$('dialog')`);
    await until(`!!$('dialog').querySelector('.go')`);
    assert.ok(await js(`$('dialog').querySelector('.go span').offsetWidth > 50`), 'namnet syns');
    await shot('14-kommandon');
    await js(`$('dialog').querySelector('.go').click()`);
    await until(`${screen}.includes('df -h')`);
    // Produktion: röd ram, och fråga innan kommandot körs
    await js(`api.call('hosts:groups', Object.fromEntries(hosts.filter(h => h.name === 'test-a').map(h => [h.id, 'Skarpt'])), { from: null, to: 'Skarpt', env: 'prod' }).then(loadHosts)`);
    await until(`sessions[0].pane.classList.contains('prod') && !sessions[1].pane.classList.contains('prod')`);
    assert.equal(await js(`getComputedStyle(sessions[0].pane).borderTopColor + getComputedStyle(sessions[0].pane).borderTopWidth`), 'rgb(226, 109, 98)2px');
    await js(`$('show-commands').click()`);
    await until(`$('dialog').open && !!$('dialog').querySelector('.go')`);
    await js(`$('dialog').querySelector('.go').click()`);
    await until(`$('dialog').open && $('dialog').textContent.includes('Köra i produktion')`);
    await shot('15-produktion');
    await click('Avbryt', `$('dialog')`);
    await until(`!$('dialog').open`);
    assert.equal((await js(screen)).split('df -h').length, 2, 'avbrutet kommando körs inte');
    // Filer
    if (hasSftp) {
      const remote = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'sshremote-'));
      const local = path.join(remote, '..', `skicka-${Date.now()}.txt`);
      fs.writeFileSync(local, 'innehåll');
      fs.mkdirSync(path.join(remote, 'loggar'));
      fs.writeFileSync(path.join(remote, 'anteckning.txt'), 'x'.repeat(2500));
      await js(`$('show-files').click()`);
      await until(`!!active.files?.path`);
      await js(`void loadFiles(active, ${JSON.stringify(remotePath(remote))})`);
      await until(`$('files-remote').textContent.includes('anteckning.txt') && $('files').textContent.includes('loggar/')`);
      // En riktig fil från disken, släppt i panelen
      wc.debugger.attach();
      await js(`document.body.append(el('input', { type: 'file', id: 'f' }))`);
      const { root } = await wc.debugger.sendCommand('DOM.getDocument');
      const { nodeId } = await wc.debugger.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: '#f' });
      await wc.debugger.sendCommand('DOM.setFileInputFiles', { nodeId, files: [local] });
      wc.debugger.detach();
      await js(`(() => { const dt = new DataTransfer(); dt.items.add($('f').files[0]); $('f').remove(); const z = $('files-remote'); z.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt })); z.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })); })()`);
      await until(`!active.progress && $('files-remote').querySelector('.files-list').textContent.includes(${JSON.stringify(path.basename(local))})`);
      assert.equal(fs.readFileSync(path.join(remote, path.basename(local)), 'utf8'), 'innehåll');
      assert.ok(await js(`api.dropFiles(active.id, '/', new File(['x'], '/etc/passwd')).then(() => false, () => true)`), 'påhittade filer avvisas');
      await until(`!active.progress`);
      // Dra mellan servern och den här datorn, med riktiga musrörelser
      const laptop = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'sshlaptop-'));
      fs.mkdirSync(path.join(laptop, 'undermapp'));
      for (const n of ['ett.txt', 'två.txt', 'tre.txt']) fs.writeFileSync(path.join(laptop, n), n);
      await js(`void loadLocal(${JSON.stringify(laptop)})`);
      await until(`$('files-local').textContent.includes('undermapp/')`);
      const spot = (side, text) => js(`(() => { const r = [...$('files-${side}').querySelectorAll('.file')].find(x => x.textContent.includes('${text}')).getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
      const pull = async (from, to, release = true) => {
        wc.sendInputEvent({ type: 'mouseMove', ...from });
        wc.sendInputEvent({ type: 'mouseDown', ...from, button: 'left', clickCount: 1 });
        for (const k of [0.1, 0.5, 1]) wc.sendInputEvent({ type: 'mouseMove', x: Math.round(from.x + (to.x - from.x) * k), y: Math.round(from.y + (to.y - from.y) * k), button: 'left', modifiers: ['leftButtonDown'] });
        await sleep(150);
        if (release) wc.sendInputEvent({ type: 'mouseUp', ...to, button: 'left', clickCount: 1 });
      };
      const empty = (side) => js(`(() => { const r = $('files-${side}').querySelector('.files-list').getBoundingClientRect(); return { x: Math.round(r.x + 40), y: Math.round(r.bottom - 8) }; })()`);
      await pull(await spot('remote', 'anteckning'), await spot('local', 'undermapp'), false);
      await shot('23-drar');
      wc.sendInputEvent({ type: 'mouseUp', ...await spot('local', 'undermapp'), button: 'left', clickCount: 1 });
      for (let i = 0; i < 50 && !fs.existsSync(path.join(laptop, 'undermapp', 'anteckning.txt')); i++) await sleep(100);
      assert.equal(fs.statSync(path.join(laptop, 'undermapp', 'anteckning.txt')).size, 2500, 'server till dator, i en undermapp');
      await until(`!active.progress && !document.querySelector('.ghost')`);
      // Markera två med Ctrl och dra båda till servern
      await js(`(() => { for (const n of ['ett', 'tre']) [...$('files-local').querySelectorAll('.file')].find(x => x.textContent.includes(n)).dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true })); })()`);
      assert.equal(await js(`$('files-local').querySelectorAll('.picked').length`), 2);
      await pull(await spot('local', 'ett.txt'), await empty('remote'));
      await until(`!active.progress && $('files-remote').textContent.includes('ett.txt') && $('files-remote').textContent.includes('tre.txt')`);
      assert.ok(!fs.existsSync(path.join(remote, 'två.txt')), 'bara det markerade skickas');
      await until(`!active.progress`);
      // Ut ur fönstret: filen hämtas och lämnas till Windows. Själva släppet i Utforskaren görs av Windows.
      const handed = [];
      wc.startDrag = (o) => handed.push(o);
      await pull(await spot('remote', 'anteckning'), { x: -20, y: 300 }, false);
      for (let i = 0; i < 50 && !handed.length; i++) await sleep(100);
      assert.equal(handed.length, 1);
      assert.equal(path.basename(handed[0].files[0]), 'anteckning.txt');
      assert.equal(fs.statSync(handed[0].files[0]).size, 2500);
      wc.sendInputEvent({ type: 'mouseUp', x: 5, y: 300, button: 'left', clickCount: 1 });
      await until(`!active.progress && !drag`);
      // Släppt på terminalen: hamnar i mappen som visas på servern
      fs.writeFileSync(path.join(laptop, 'pa-terminalen.txt'), 'x');
      wc.debugger.attach();
      await js(`document.body.append(el('input', { type: 'file', id: 'f' }))`);
      const doc = await wc.debugger.sendCommand('DOM.getDocument');
      const node = await wc.debugger.sendCommand('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#f' });
      await wc.debugger.sendCommand('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [path.join(laptop, 'pa-terminalen.txt')] });
      wc.debugger.detach();
      await js(`(() => { const dt = new DataTransfer(); dt.items.add($('f').files[0]); $('f').remove(); active.pane.querySelector('.term').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })); })()`);
      await until(`!active.progress && $('files-remote').textContent.includes('pa-terminalen.txt')`);
      if (process.platform === 'win32') assert.ok(await js(`api.call('local:list', '\\\\\\\\server\\\\delad').then(() => false, (e) => e.message.includes('enhetsbokstav'))`), 'nätverksplatser avvisas');
      await js(`void loadLocal('')`);
      await until(`$('files-local').textContent.includes('Skrivbord') && $('files-local').textContent.includes('${process.platform === 'win32' ? 'C:' : 'Hela datorn'}')`);
      await js(`void loadLocal(${JSON.stringify(path.join(remote, 'loggar'))})`);
      await until(`local.path.endsWith('loggar')`);
      await until(`!active.progress`);
      await js(`$('toast').textContent = ''`);
      await js(`[...$('files-remote').querySelectorAll('.file')].find(r => r.textContent.includes('anteckning')).querySelector('[title=Hämta]').click()`);
      fs.rmSync(laptop, { recursive: true, force: true });
      await until(`!active.progress && $('toast').textContent.includes('1 fil är klar')`);
      assert.equal(fs.statSync(path.join(remote, 'loggar', 'anteckning.txt')).size, 2500);
      await shot('16-filer');
      await js(`[...$('files-remote').querySelectorAll('.file')].find(r => r.textContent.includes('anteckning')).querySelector('[title="Ta bort"]').click()`);
      await until(`$('dialog').open`);
      await click('Ta bort', `$('dialog')`);
      await until(`!$('files-remote').textContent.includes('anteckning.txt')`);
      await js(`$('show-files').click()`);
      fs.rmSync(remote, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      fs.rmSync(local);
    }
    // Storlekar: dra i handtagen, textstorlek, och allt finns kvar efter omstart
    const drag = async (sel, dx) => {
      const at = await js(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + 60) }; })()`);
      wc.sendInputEvent({ type: 'mouseMove', ...at });
      wc.sendInputEvent({ type: 'mouseDown', ...at, button: 'left', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseMove', x: at.x + dx, y: at.y, button: 'left', modifiers: ['leftButtonDown'] });
      wc.sendInputEvent({ type: 'mouseUp', x: at.x + dx, y: at.y, button: 'left', clickCount: 1 });
      await sleep(200);
    };
    const width = (sel) => js(`Math.round(document.querySelector('${sel}').getBoundingClientRect().width)`);
    await drag('#side-grip', 60);
    assert.equal(await width('aside'), 330);
    await js(`$('show-files').click()`);
    await drag('#files-grip', -50);
    assert.equal(await width('#files'), 430);
    await drag('#files-grip', -2000);
    assert.ok(await width('#panes') >= 200, 'terminalen får alltid plats');
    await drag('#files-grip', 2000);
    assert.equal(await width('#files'), 260);
    const cols = await js('active.term.cols');
    await js(`active.term.textarea.dispatchEvent(new KeyboardEvent('keydown', { key: '+', ctrlKey: true, bubbles: true, cancelable: true }))`);
    menu('Större text');
    assert.equal(await until(`active.term.options.fontSize === 16`), undefined);
    assert.ok(await js('active.term.cols') < cols);
    await shot('22-storlekar');
    await js(`$('show-files').click()`);
    await sleep(600);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'))).sizes, { side: 330, files: 260, font: 16, local: 50 });
    menu('Normal text');
    await until(`active.term.options.fontSize === 14`);
    // Säkerhetskopia: inga lösenord, och inga dubbletter vid inläsning
    const copy = path.join(app.getPath('userData'), 'kopia.json');
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: copy });
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [copy] });
    dialog.showMessageBox = async () => ({ response: 0 });
    const count = await js('hosts.length');
    menu('Säkerhetskopiera');
    await until(`$('toast').textContent.includes('maskiner sparades')`);
    assert.ok(!/hemligt|passw|BEGIN/i.test(fs.readFileSync(copy, 'utf8')));
    await js(`api.call('hosts:delete', hosts.find(h => h.name === 'test-b').id).then(loadHosts)`);
    menu('Läs in säker');
    await until(`hosts.length === ${count}`);
    // Tillbaka till två flikar för resten av testet
    await js(`(() => { const t = sessions[1]; detach(t); newTab(t); activate(t); })()`);
    assert.equal(await js(`tabs.length`), 2);
    // En fråga från en flik i bakgrunden får inte ta fokus
    await js(`void (window.bg = sessions[0], bg.prompts.push({ id: 'x', session: bg.id, type: 'secret', title: 'Kod', host: 'test-a', fromServer: true }), showPrompts())`);
    await sleep(200);
    assert.equal(await js(`$('dialog').open`), false);
    await js(`activate(bg)`);
    await until(`$('dialog').open && $('dialog').textContent.includes('Servern frågar')`);
    await click('Avbryt', `$('dialog')`);
    await until(`!$('dialog').open`);
    // Inklistring: styrtecken bort, flera rader kräver ja
    await js(`void pasteText(active, 'abc\\x1b[201~def')`);
    await until(`${screen}.includes('abc[201~def')`);
    await js(`void pasteText(active, 'rad1\\nrad2')`);
    await until(`$('dialog').open && $('dialog').textContent.includes('flera rader')`);
    await click('Avbryt', `$('dialog')`);
    await sleep(200);
    assert.ok(!(await js(screen)).includes('rad1'));
    await js(`activate(sessions[1])`);
    const dir = app.getPath('userData');
    const vault = () => (fs.existsSync(path.join(dir, 'secrets.json')) ? fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8') : '{}');
    assert.ok(!vault().includes('hemligt'));
    assert.equal(Object.keys(JSON.parse(vault())).length, keyring ? 1 : 0);
    await js(`closeSession(active)`);
    await js(`openTab(hosts.find(h => h.name === 'test-a'))`);
    await login();
    await until(`${screen}.includes('Välkommen')`, 'sparat lösenord utan fråga');
    await js(`active.term.write('\\x1b[?2004h\\x1b[?1049h')`);
    await until(`active.term.modes.bracketedPasteMode`);
    await js(`active.term.input('\\x05')`);
    await until(`!!active.pane.querySelector('.again')`);
    await until(`!active.term.modes.bracketedPasteMode && active.term.buffer.active.type === 'normal'`);
    await click('Anslut igen');
    await login();
    await until(`!!active.id && (${screen}.match(/Välkommen/g)||[]).length === 2`);
    // Avslutas sessionen innan man skrivit något ska meddelandet stå kvar
    await js(`api.send('session:write', active.id, '\\x04')`);
    await until(`!!active.pane.querySelector('.again')`);
    // Ändrad adress glömmer lösenordet
    await js(`api.call('hosts:save', {...hosts.find(h => h.name === 'test-a'), user: 'annan', keyPath: ''})`);
    assert.equal(Object.keys(JSON.parse(vault())).length, 0);
    // Teman: förhandsvisning, avbryt, spara
    const bg = () => js(`getComputedStyle(active.pane).backgroundColor + active.term.options.theme.background`);
    const pickTheme = async (n) => {
      menu('Tema');
      await until(`$('dialog').open`);
      await js(`[...$('dialog').querySelectorAll('.themes label')].find(l => l.textContent.endsWith('${n}')).querySelector('input').click()`);
    };
    await pickTheme('Dracula');
    assert.equal(await bg(), 'rgb(40, 42, 54)#282a36');
    await click('Avbryt', `$('dialog')`);
    await until(`!$('dialog').open`);
    await until(`theme === 'mork'`);
    assert.equal(await bg(), 'rgb(20, 24, 29)#14181d');
    await pickTheme('Ljus');
    await shot('8-tema');
    await click('Använd', `$('dialog')`);
    await until(`!$('dialog').open`);
    await sleep(200);
    const { sizes: _s, localDir: _l, terms, ...saved } = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json')));
    assert.equal(terms, 1);
    assert.deepEqual(saved, { marked: ['Skarpt'], unmarked: [], theme: 'ljus', light: true });
    const reloaded = new Promise((r) => wc.once('did-finish-load', r));
    await js(`activate(sessions[0])`);
    await shot('9-ljus');
    // Lösenord och nycklar
    const strong = await js(`Array.from({ length: 500 }, () => makePassword(8, Object.keys(CLASSES), true)).every(p => p.length === 8 && /[a-z]/.test(p) && /[A-Z]/.test(p) && /[2-9]/.test(p) && /[^a-zA-Z0-9]/.test(p) && !/[Il1O0o|]/.test(p))`);
    assert.ok(strong);
    menu('Skapa lösenord');
    await until(`$('dialog').open`);
    assert.equal(await js(`document.querySelector('.secret').textContent.length`), 20);
    await shot('10-losenord');
    // Användarens eget urklipp ska inte röras av testet
    const real = { write: clipboard.writeText, read: clipboard.readText, clear: clipboard.clear };
    let board = '';
    clipboard.writeText = async (t) => { board = t; };
    clipboard.readText = async () => board;
    clipboard.clear = () => { board = ''; };
    await click('Kopiera', `$('dialog')`);
    await until(`$('dialog').textContent.includes('Kopierat')`);
    assert.equal(board, await js(`document.querySelector('.secret').textContent`));
    await click('Stäng', `$('dialog')`);
    await until(`!$('dialog').open`);
    const keyFile = path.join(dir, 'nyckel');
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: keyFile });
    menu('Skapa SSH');
    await until(`$('dialog').open`);
    await shot('11-nyckel');
    await js(`$('dialog').querySelector('input[type=password]').value = 'a'`);
    await click('Välj plats', `$('dialog')`);
    await until(`$('dialog').textContent.includes('inte lika')`);
    await js(`$('dialog').querySelector('input[type=password]').value = ''`);
    await click('Välj plats', `$('dialog')`);
    await until(`$('dialog').textContent.includes('Nyckeln är skapad')`);
    await shot('12-klar');
    assert.ok(fs.readFileSync(`${keyFile}.pub`, 'utf8').startsWith('ssh-ed25519 '));
    await click('Klar', `$('dialog')`);
    await until(`!$('dialog').open`);
    // TLS-certifikat
    for (const kind of ['csr', 'self']) {
      const certFile = path.join(dir, `webb-${kind}.key`);
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: certFile });
      menu('Skapa TLS');
      await until(`$('dialog').open`);
      await click('Välj plats', `$('dialog')`);
      await until(`$('dialog').querySelector('.error').textContent.includes('minst ett namn')`);
      await js(`(() => { const s = $('dialog').querySelector('select'); s.value = '${kind}'; s.dispatchEvent(new Event('change')); $('dialog').querySelector('textarea').value = 'server.exempel.se\\n10.0.0.1'; })()`);
      await shot(`18-${kind}`);
      await click('Välj plats', `$('dialog')`);
      await until(`$('dialog').textContent.includes('Privat nyckel, dela')`);
      await shot(`19-${kind}`);
      assert.match(fs.readFileSync(certFile, 'utf8'), /BEGIN PRIVATE KEY/);
      assert.match(fs.readFileSync(certFile.replace('.key', kind === 'csr' ? '.csr' : '.crt'), 'utf8'), kind === 'csr' ? /CERTIFICATE REQUEST/ : /BEGIN CERTIFICATE-/);
      if (kind === 'csr') { await click('Klar', `$('dialog')`); await until(`!$('dialog').open`); }
    }
    // Vidare till PFX, med nyckeln och certifikatet redan valda. Appens krypto skiljer sig från Nodes, så alla varianter körs här.
    const pfxRun = async (name, pass, legacy) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: path.join(dir, name) });
      await until(`$('dialog').open && $('dialog').textContent.includes('IIS')`);
      await js(`(() => { const p = $('dialog').querySelectorAll('input[type=password]'); p[0].value = '${pass}'; p[1].value = p[2].value = 'pfxord1'; $('dialog').querySelector('input[type=checkbox]').checked = ${legacy}; })()`);
      await shot(`20-${name}`);
      await click('Välj plats', `$('dialog')`);
      await until(`$('dialog').textContent.includes('PFX-filen är skapad')`);
      await shot(`21-${name}`);
      await click('Klar', `$('dialog')`);
      await until(`!$('dialog').open`);
      if (process.platform !== 'win32') { assert.ok(fs.statSync(path.join(dir, name)).size > 500); return; }
      const ps = "(New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($env:PFXFILE, 'pfxord1', 'EphemeralKeySet')).HasPrivateKey";
      assert.match(require('node:child_process').execFileSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-Command', ps], { env: { ...process.env, PFXFILE: path.join(dir, name) } }).toString(), /True/);
    };
    await click('Skapa PFX', `$('dialog')`);
    await pfxRun('a.pfx', '', false);
    await js(`api.call('cert:create', { kind: 'self', names: 'b.se', key: 'p256', days: 5, passphrase: 'fras' }).catch(() => {})`);
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path.join(dir, 'last.key') });
    await js(`api.call('cert:create', { kind: 'self', names: 'b.se', key: 'p256', days: 5, passphrase: 'fras' })`);
    menu('Skapa PFX');
    await pfxRun('b.pfx', 'fras', true);
    Object.assign(clipboard, { writeText: real.write, readText: real.read, clear: real.clear });
    menu('Om KogerConnect');
    await until(`$('dialog').open`);
    await shot('6-om');
    await click('Användarvillkor', `$('dialog')`);
    await until(`$('dialog').open && $('dialog').textContent.includes('i befintligt skick')`);
    await shot('6-villkor');
    await click('Stäng', `$('dialog')`);
    await sleep(200);
    menu('Sök efter uppd');
    await until(`!$('toast').hidden && $('toast').textContent.includes('uppdateringsadress')`);
    await js(`void editHost(hosts.find(h => h.name === 'test-a'))`);
    await shot('7-redigera');
    wc.reload();
    await reloaded;
    await until(`theme === 'ljus' && hosts.length > 0 && document.querySelector('aside').offsetWidth === 330`, 'tema och storlek finns kvar');
    assert.deepStrictEqual(errors, []);
    console.log('GUI OK');
  } catch (e) { await shot('fel').catch(() => {}); console.log('GUI FEL', e.message, errors, 'toast:', await js(`$('toast').textContent`)); process.exitCode = 1; }
  srv.close();
  app.exit(process.exitCode || 0);
});
