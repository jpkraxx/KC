'use strict';
// RDP i den riktiga appen. Start: electron test/gui-rdp.js <bildmapp>
// Anslutning, certifikat och NLA provas med IronRDP mot en låtsasserver. Det som händer efter inloggningen
// (flikar, fokus, tangenter, urklipp, storlek) provas med en låtsad session i den riktiga komponenten.
const { app, BrowserWindow, dialog } = require('electron');
const assert = require('node:assert');
const { randomBytes, pbkdf2Sync, createCipheriv } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startRdpServer } = require('./rdp-server');

const shots = process.argv[process.argv.length - 1];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sshrdp-'));
app.setPath('userData', path.join(tmp, 'data'));
// Ett täckt fönster skjuter annars upp dialogernas close-händelse tills det syns igen
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
process.env.APPDATA = tmp; // så att testet inte läser användarens egen mRemoteNG-fil
// Servern för utloggning är låtsad. Riktiga sessioner rörs aldrig av testet.
const winSession = require('../src/winsession');
const server = { list: async () => { throw new Error('Servern svarar inte (brandvägg).'); }, calls: [] };
winSession.list = (exe, host, login) => server.list(host, login);
winSession.logoff = async (exe, host, login, s) => { server.calls.push([host.name, login.user, s.id]); return server.answer; };
dialog.showMessageBoxSync = () => 0; // godkänner villkoren
require('../src/main');

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
function enc(text, pw) {
  const [salt, nonce] = [randomBytes(16), randomBytes(16)];
  const c = createCipheriv('aes-256-gcm', pbkdf2Sync(pw, salt, 1000, 32, 'sha1'), nonce);
  c.setAAD(salt);
  return Buffer.concat([salt, nonce, c.update(text, 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
}
const xml = (port, pw = 'mR3m') => `<?xml version="1.0"?><mrng:Connections xmlns:mrng="http://mremoteng.org" EncryptionEngine="AES" BlockCipherMode="GCM" KdfIterations="1000" FullFileEncryption="false" Protected="${enc('ThisIsProtected', pw)}">
<Node Name="Labb" Type="Container" Username="eva" Domain="TEST" Password="${enc('importerat', pw)}">${['win-a', 'win-b', 'win-c'].map((n, i) => `<Node Name="${n}" Type="Connection" Hostname="127.0.0.${i + 1}" Port="${port}" Protocol="RDP" InheritUsername="true" InheritDomain="true" InheritPassword="true"/>`).join('')}</Node></mrng:Connections>`;

app.whenReady().then(async () => {
  const srv = await startRdpServer({ onlyEncipher: true, more: ['127.0.0.2', '127.0.0.3'] });
  fs.mkdirSync(path.join(tmp, 'mRemoteNG'));
  fs.writeFileSync(path.join(tmp, 'mRemoteNG', 'confCons.xml'), xml(srv.port));
  fs.writeFileSync(path.join(tmp, 'egen.xml'), xml(srv.port, 'mitt'));
  await sleep(200);
  const win = BrowserWindow.getAllWindows()[0];
  const wc = win.webContents;
  const errors = [];
  wc.on('console-message', (e) => { if (e.level === 'error' || e.level === 'warning') errors.push(e.message); });
  wc.reload();
  await sleep(1500);
  const js = (code) => wc.executeJavaScript(code);
  const until = async (code, what = code) => {
    const at = new Error().stack.split('\n').find((l) => /gui-rdp.js/.test(l) && !/until/.test(l)) || '';
    for (let i = 0; i < 150; i++) { if (await js(code)) return; await sleep(100); }
    throw new Error(`väntade förgäves: ${what} ${at.trim()}`);
  };
  const shot = async (n) => { await sleep(350); fs.writeFileSync(path.join(shots, `${n}.png`), (await wc.capturePage()).toPNG()); };
  const click = (text) => js(`[...$('dialog').querySelectorAll('button')].find(b => b.textContent.trim().startsWith(${JSON.stringify(text)})).click()`);
  const dialogHas = (text) => until(`$('dialog').open && $('dialog').textContent.includes(${JSON.stringify(text)})`);
  const closed = () => until(`!$('dialog').open`);
  try {
    // Import: egen fil med huvudlösenord läses in med fel och rätt lösenord
    await js(`void importHosts()`);
    await dialogHas('Välj maskiner');
    assert.match(await js(`$('dialog').textContent`), /mRemoteNG: 3/);
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path.join(tmp, 'egen.xml')] });
    await click('Välj fil');
    await dialogHas('huvudlösenord');
    const master = (v) => js(`$('dialog').querySelector('input').value = '${v}'; $('dialog').querySelector('form').requestSubmit()`);
    await master('fel');
    await dialogHas('stämde inte');
    await master('mitt');
    await dialogHas('Välj maskiner');
    await js(`[...$('dialog').querySelectorAll('label.check')].find(l => l.textContent.includes('lösenorden')).querySelector('input').click()`);
    if (!(await js(`[...$('dialog').querySelectorAll('tbody tr')].every(r => r.querySelector('input').checked)`))) await js(`$('dialog').querySelector('thead input').click()`);
    await js(`[...$('dialog').querySelectorAll('tbody tr')].forEach(r => { if (!r.textContent.includes('mRemoteNG') && r.querySelector('input').checked) r.querySelector('input').click(); })`);
    await shot('rdp-1-import');
    await click('Importera');
    await closed();
    await until(`hosts.filter(h => h.protocol === 'rdp').length === 3`);
    assert.deepEqual(await js(`(() => { const h = hosts.find(x => x.name === 'win-a'); return [h.inherit, h.user, h.login.user, h.login.domain, h.group, h.hasPassword, 'secret' in h]; })()`), [true, '', 'eva', 'TEST', 'Labb', false, false]);
    assert.deepEqual(await js('logins'), [{ path: 'Labb', user: 'eva', domain: 'TEST', hasPassword: true }]);
    // Vyn
    await js(`api.call('hosts:save', { name: 'lx', host: '127.0.0.1', port: 1, user: 'u', group: 'Labb' }).then(loadHosts)`);
    await js(`document.querySelector('[data-view=rdp]').click()`);
    await until(`document.querySelectorAll('.host').length === 3`);
    await js(`document.querySelector('[data-view=ssh]').click()`);
    await until(`document.querySelectorAll('.host').length === 1`);
    await js(`document.querySelector('[data-view=all]').click()`);
    await until(`document.querySelectorAll('.host .kind').length === 3`);
    // Inloggning på översta nivån, som ärvs av en maskin i en undergrupp
    const submit = () => js(`$('dialog').querySelector('form').requestSubmit()`);
    const set = (label, v) => js(`(() => { const i = [...$('dialog').querySelectorAll('label')].find(l => l.textContent.startsWith('${label}')).querySelector('input,select'); if (i.type === 'checkbox') { if (i.checked !== ${JSON.stringify(v)}) i.click(); } else { i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input')); i.dispatchEvent(new Event('change')); } })()`);
    const button = (label) => js(`document.querySelector('#hosts [aria-label="${label}"]').click()`);
    const host = (n) => js(`(() => { const h = hosts.find(x => x.name === '${n}'); return [!!h.inherit, (h.login || h).user, h.group]; })()`);
    await js(`api.call('hosts:save', { name: 'djup', host: '127.0.0.1', port: 1, user: 'egen', group: 'Skog / Tall' }).then(loadHosts)`);
    assert.deepEqual(await js(`[...document.querySelectorAll('#hosts h2 span')].map(s => s.textContent)`), ['Alla maskiner', 'Labb', 'Skog', 'Tall']);
    await button('Gemensam inloggning för alla maskiner');
    await dialogHas('Alla maskiner');
    await set('Lösenord', 'topphemligt');
    await submit();
    await dialogHas('Fyll i användaren');
    await set('Användare', 'CORP\\topp');
    await set('Låt maskiner', 'ssh');
    await shot('arv-1-oversta');
    await submit();
    await closed();
    await until(`hosts.filter(h => h.inherit).length === 5`);
    assert.deepEqual([await host('djup'), await host('lx'), await host('win-a')], [[true, 'topp', 'Skog / Tall'], [true, 'eva', 'Labb'], [true, 'eva', 'Labb']]);
    const stored = () => JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'secrets.json'), 'utf8'));
    assert.equal(Object.keys(stored()).filter((k) => k.startsWith('grp:')).length, 2);
    assert.ok(!/topphemligt/.test(fs.readFileSync(path.join(tmp, 'data', 'groups.json'), 'utf8') + JSON.stringify(stored())));
    // Egen inloggning i mellangruppen går före, och följer med när gruppen byter namn
    await button('Redigera gruppen Skog');
    await dialogHas('Redigera gruppen Skog');
    await set('Användare', 'mitten');
    await set('Lösenord', 'mittpw');
    await set('Produktion eller test', 'prod');
    await shot('arv-2-grupp');
    await submit();
    await closed();
    await until(`hosts.find(h => h.name === 'djup').login.user === 'mitten'`);
    assert.equal(await js(`isMarked(hosts.find(h => h.name === 'djup'))`), true);
    const secretsBefore = JSON.stringify(stored());
    await button('Redigera gruppen Skog');
    await dialogHas('Redigera gruppen Skog');
    assert.equal(await js(`[...$('dialog').querySelectorAll('button')].find(b => b.textContent === 'Ta bort gruppen').disabled`), true);
    await set('Namn', 'Labb');
    await submit();
    await dialogHas('finns redan');
    await set('Namn', 'Park');
    await submit();
    await closed();
    await until(`hosts.find(h => h.name === 'djup').group === 'Park / Tall'`);
    assert.deepEqual(await host('djup'), [true, 'mitten', 'Park / Tall']);
    assert.deepEqual(await js('marked'), ['Park']);
    assert.equal(JSON.stringify(stored()), secretsBefore, 'lösenordet följer med namnbytet');
    await shot('arv-3-lista');
    // Maskinens formulär: sluta ärva kräver egen användare, som är ifylld från gruppen
    await button('Redigera djup');
    await dialogHas('Redigera djup');
    await dialogHas('mitten från Park');
    await shot('arv-4-maskin');
    await set('Ärv', false);
    await submit();
    await closed();
    await until(`!hosts.find(h => h.name === 'djup').inherit`);
    assert.deepEqual(await host('djup'), [false, 'mitten', 'Park / Tall']);
    // Byte av användare tar bort det gamla lösenordet. Utan användare försvinner inloggningen.
    await js(`api.call('hosts:groups', {}, { from: 'Park', to: 'Park', login: { user: 'ny', password: '' } }).then(loadHosts)`);
    await until(`logins.find(l => l.path === 'Park').user === 'ny' && !logins.find(l => l.path === 'Park').hasPassword`);
    await js(`api.call('hosts:groups', {}, { from: 'Park', to: 'Park', login: { user: '', password: '' } }).then(() => api.call('hosts:groups', {}, { from: '', to: '', login: { user: '' } })).then(() => api.call('hosts:delete', hosts.find(h => h.name === 'djup').id)).then(loadHosts)`);
    await until(`logins.length === 1`);
    assert.equal(Object.keys(stored()).filter((k) => k.startsWith('grp:')).length, 1);
    // Formuläret byter fält och port
    await js(`void editHost(null)`);
    await dialogHas('Ny maskin');
    await js(`(() => { const s = $('dialog').querySelector('select'); s.value = 'rdp'; s.dispatchEvent(new Event('change')); })()`);
    assert.equal(await js(`[...$('dialog').querySelectorAll('input')].some(i => i.value === '3389')`), true);
    await shot('rdp-2-formular');
    await click('Avbryt');
    await closed();

    // Riktig IronRDP mot låtsasservern: certifikat, importerat lösenord nekas, ny fråga, avbryt
    const open = (n) => js(`openTab(hosts.find(h => h.name === '${n}'))`);
    await open('win-a');
    await dialogHas('Ny Windows-server');
    await shot('rdp-3-certifikat');
    await click('Lita på servern');
    await dialogHas('stämde inte');
    await dialogHas('Spara som lösenord för Labb');
    assert.deepEqual(srv.logins, ['TEST\\eva TLSv1.2'], 'Windows certifikattyp fungerar');
    await click('Avbryt');
    await until(`active.ended && active.pane.querySelector('.again')`);
    assert.match(await js(`active.box.textContent`), /Avbrutet/);
    await shot('rdp-4-avbruten');
    await js(`closeSession(active)`);
    assert.equal(await js('sessions.length'), 0);

    // Låtsad session: huvudprocessen ansluter på riktigt, men skrivbordet ritas här
    await js(`loadLibrary().then((lib) => { window.sent = {}; const real = lib.Backend;
      library = Promise.resolve({ ...lib, Backend: { ...real, DeviceEvent: new Proxy(real.DeviceEvent, { get: (o, k) => (k === 'keyPressed' || k === 'keyReleased') ? (c) => { const e = o[k](c); e.shown = (k === 'keyPressed' ? '+' : '-') + c.toString(16); return e; } : o[k] }), InputTransaction: class extends real.InputTransaction { addEvent(e) { if (e.shown) (this.keys ??= []).push(e.shown); super.addEvent(e); } }, SessionBuilder: class {
        username() {} password() {} destination() {} serverDomain() {} proxyAddress(a) { this.id = a.split('/').pop(); } webSocketProtocols() {} authToken() {} setCursorStyleCallback() {} setCursorStyleCallbackContext() {} forceClipboardUpdateCallback() {} canvasResizedCallback() {} extension() {}
        desktopSize(d) { this.w = d.width; this.h = d.height; }
        renderCanvas(c) { this.c = c; } remoteClipboardChangedCallback(f) { this.clip = f; }
        async connect() {
          const b = this; const log = sent[this.id] = { inputs: 0, keys: [], released: 0, sizes: [], clip: 0, remoteClip: b.clip };
          const draw = () => { b.c.width = b.w; b.c.height = b.h; const g = b.c.getContext('2d'); g.fillStyle = '#0a5ca8'; g.fillRect(0, 0, b.w, b.h); g.fillStyle = '#fff'; g.font = '40px sans-serif'; g.fillText('Skrivbord ' + b.w + ' x ' + b.h, 40, 80); };
          setTimeout(draw, 50);
          return { desktopSize: () => ({ width: b.w, height: b.h }), run: () => new Promise((r) => { log.end = (t) => r({ reason: () => t }); }), shutdown() { log.down = true; }, applyInputs(x) { log.inputs++; if (x.keys) log.keys.push(...x.keys); }, releaseAllInputs() { log.released++; }, synchronizeLockKeys() {}, supportsUnicodeKeyboardShortcuts: () => true, invokeExtension() {}, onClipboardPaste: async () => { log.clip++; }, resize(w, h) { b.w = w; b.h = h; log.sizes.push([w, h]); draw(); } };
        } } } }); })`);
    await open('win-a');
    await until(`active.live`);
    for (const n of ['win-b', 'win-c']) {
      await open(n);
      await dialogHas('Ny Windows-server');
      await click('Lita på servern');
      await until(`active.live && active.host.name === '${n}'`);
    }
    assert.deepEqual(await js(`[tabs.length, sessions.filter(t => t.live).length]`), [3, 3], 'tre RDP-flikar samtidigt');
    await shot('rdp-5-flikar');
    // Tangenter går bara till den aktiva rutan, och Ctrl+Shift+K leder ut
    win.focus();
    await js(`activate(sessions[0])`);
    await sleep(300);
    const inputs = () => js(`sessions.map(t => sent[t.id].inputs)`);
    const before = await inputs();
    for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode: 'A' });
    await until(`sent[sessions[0].id].inputs >= ${before[0] + 2}`, 'tangent till aktiv ruta');
    assert.deepEqual((await inputs()).slice(1), before.slice(1));
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'K', modifiers: ['control', 'shift'] });
    await until(`document.activeElement === $('search')`);
    assert.ok(await js(`sent[sessions[0].id].released > 0`), 'nedtryckta tangenter släpps');
    // Ctrl+Tab byter flik även från en RDP-ruta, runt i en ring, och når inte servern
    await js(`activate(sessions[0])`);
    await sleep(200);
    const press = (...modifiers) => { for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode: 'Tab', modifiers }); return sleep(150); };
    const at = () => js(`tabs.indexOf(active.tab)`);
    const quiet = await js(`sent[sessions[0].id].keys.length`);
    await press('control');
    assert.equal(await at(), 1);
    assert.ok(await js(`document.activeElement === sessions[1].view`), 'nästa ruta får fokus');
    await press('control', 'shift');
    await press('control', 'shift');
    assert.equal(await at(), 2);
    await press('control');
    assert.equal(await at(), 0);
    assert.ok(!(await js(`sent[sessions[0].id].keys.slice(${quiet}).join()`)).includes('+f,'), 'Tab skickas inte');
    await js(`$('search').focus()`);
    // Musen över rutan stjäl inte fokus från sökfältet
    const mid = await js(`(() => { const r = sessions[0].box.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
    for (const d of [0, 5, 10]) wc.sendInputEvent({ type: 'mouseMove', x: mid.x + d, y: mid.y });
    await sleep(200);
    assert.ok(await js(`document.activeElement === $('search')`), 'sökfältet behåller fokus');
    for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...mid, button: 'left', clickCount: 1 });
    await until(`document.activeElement === sessions[0].view`, 'klick ger fokus');
    // Urklipp från en ruta utan fokus väntar
    await js(`sent[sessions[1].id].clip = 0; sessions[1].remote.onClipboardPaste({})`);
    assert.equal(await js(`sent[sessions[1].id].clip`), 0);
    await js(`activate(sessions[1])`);
    await until(`sent[sessions[1].id].clip === 1`);
    // Snabbmenyn på en RDP-flik: från- och återanslutning, och Windows-val i stället för terminalval
    const flik = (text) => js(`(() => { sessions[2].tab.el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 400, clientY: 20 })); const b = [...document.querySelectorAll('.menu button')].find(x => x.firstChild.textContent === ${JSON.stringify(text)}); window.names = [...document.querySelectorAll('.menu button span')].map(x => x.textContent); b.click(); })()`);
    await flik('Koppla från');
    await until(`sessions[2].ended && !sessions[2].live && !sessions[2].id`);
    assert.ok(await js(`names.includes('Skicka Ctrl+Alt+Del') && !names.includes('Sök i terminalen')`));
    await flik('Anslut igen');
    await until(`sessions[2].live`);
    await js(`window.oldId = sessions[2].id`);
    await flik('Anslut igen');
    await until(`sessions[2].live && sessions[2].id !== oldId && sent[oldId].down && sessions[2].box.querySelectorAll('iron-remote-desktop').length === 1`);
    await sleep(3500);
    assert.equal(await js(`sessions[2].live`), true, 'den gamla förbindelsen stänger inte den nya');
    // Logga ut: fråga först, Avbryt gör inget, sedan Windows+R, logoff, Enter. Rutan stängs när servern har loggat ut.
    await open('win-c');
    await until(`sessions.length === 4 && active.live`);
    await js(`window.bye = active; window.byeId = active.id; hostMenu(new MouseEvent('contextmenu', { clientX: 60, clientY: 200, cancelable: true }), active.host)`);
    assert.ok(await js(`[...document.querySelectorAll('.menu button')].some(b => b.textContent === 'Logga ut …')`), 'finns i maskinlistan');
    await js(`openMenu.close(); void logOut([bye])`);
    await dialogHas('Logga ut från win-c?');
    await dialogHas('brandvägg');
    await shot('rdp-10-loggaut');
    await click('Avbryt');
    await closed();
    await sleep(200);
    assert.deepEqual(await js(`sent[byeId].keys`), []);
    void js(`void logOut([bye])`);
    await dialogHas('Logga ut från win-c?');
    await click('Logga ut');
    await until(`sent[byeId].keys.at(-1) === '-1c'`);
    assert.equal(await js(`sent[byeId].keys.join(' ')`), '+e05b +13 -13 -e05b +26 -26 +18 -18 +22 -22 +18 -18 +21 -21 +21 -21 +1c -1c');
    await js(`sent[byeId].end('logged off by user')`);
    await until(`sessions.length === 3 && !sessions.includes(bye)`);
    // Svarar servern väljer man session, och inget skrivs i rutan. Andras sessioner visas inte.
    server.list = async () => [['eva', 'TEST', 2, true], ['eva', 'TEST', 5, false], ['bo', 'TEST', 6, true]].map(([user, domain, id, active]) => ({ user, domain, id, active, logon: '134418203207477555' }));
    server.answer = 'done';
    await open('win-c');
    await until(`sessions.length === 4 && active.live`);
    await js(`window.bye = active; window.byeId = active.id; void logOut([bye])`);
    await dialogHas('flera sessioner');
    assert.deepEqual(await js(`[...$('dialog').querySelectorAll('input[type=radio]')].map(r => r.checked)`), [true, false]);
    await shot('rdp-11-valj-session');
    await js(`$('dialog').querySelectorAll('input[type=radio]')[1].click()`);
    await click('Logga ut');
    await until(`$('toast').textContent === 'Du är utloggad från win-c.'`);
    assert.deepEqual(server.calls, [['win-c', 'eva', 5]]);
    assert.deepEqual(await js(`sent[byeId].keys`), []);
    await js(`sent[byeId].end('logged off by user')`);
    await until(`sessions.length === 3 && !sessions.includes(bye)`);
    // Utan anslutning går det också, från maskinlistan. Där finns inget reservsätt.
    server.list = async () => [{ user: 'eva', domain: 'TEST', id: 7, active: false, logon: '134418203207477555' }];
    await js(`void logOutWindows(hosts.find(h => h.name === 'win-c'), [])`);
    await dialogHas('TEST\\eva, frånkopplad');
    await shot('rdp-12-en-session');
    await click('Logga ut');
    await until(`!$('dialog').open`);
    for (let i = 0; i < 30 && server.calls.length < 2; i++) await sleep(50);
    assert.deepEqual(server.calls.at(-1), ['win-c', 'eva', 7]);
    await assert.rejects(js(`api.call('rdp:logoff', hosts.find(h => h.name === 'win-c').id, 0)`), 'listan gäller bara en gång');
    server.list = async () => [];
    await js(`void logOutWindows(hosts.find(h => h.name === 'win-c'), [])`);
    await dialogHas('ingen session för ditt konto');
    await click('Stäng');
    await closed();
    // Klick i listan går till den öppna sessionen, och ansluter igen om den är avslutad
    const row = (n) => js(`[...document.querySelectorAll('#hosts .host .open')].find(b => b.textContent.includes('${n}')).click()`);
    await js(`activate(sessions[0])`);
    await row('win-b');
    assert.deepEqual(await js(`[sessions.length, active.host.name]`), [3, 'win-b']);
    await flik('Koppla från');
    await until(`sessions[2].ended`);
    await row('win-c');
    await until(`sessions.length === 3 && active === sessions[2] && active.live`);
    // Dela: storleken följer rutan, och SSH-knapparna göms
    await js(`(() => { const [a, b] = sessions; detach(b); attach(a, 'row', b); activate(b); })()`);
    await until(`sent[sessions[1].id].sizes.length > 0`);
    const [w] = await js(`sent[sessions[1].id].sizes.at(-1)`);
    assert.ok(Math.abs(w - await js(`sessions[1].box.clientWidth * devicePixelRatio`)) <= 2);
    assert.deepEqual(await js(`[$('broadcast').hidden, $('show-files').hidden, $('split-row').hidden]`), [true, true, false]);
    await shot('rdp-6-delad');
    // Helskärm
    await js(`sessions[1].fullButton.click()`);
    await until(`sessions[1].pane.getBoundingClientRect().width === innerWidth`);
    await sleep(1000);
    assert.equal(win.isFullScreen(), true);
    await shot('rdp-7-helskarm');
    await js(`sessions[1].fullButton.click()`);
    await sleep(1000);
    assert.equal(win.isFullScreen(), false);
    assert.equal(await js(`document.body.classList.contains('has-full')`), false);
    // Slut från servern, avbrott och stängning
    await js(`sent[sessions[1].id].end('[x] The remote server is busy rebooting')`);
    await until(`sessions[1].ended && sessions[1].box.textContent.includes('startar om')`);
    await js(`sessions[1].pane.querySelector('.again').click()`);
    await until(`sessions[1].live`, 'anslut igen');
    srv.drop();
    await until(`sessions.every(t => t.ended)`, 'avbrott märks');
    await shot('rdp-8-avbrott');
    await js(`(async () => { for (const tab of [...tabs]) await closeTab(tab); })()`);
    if (await js(`$('dialog').open`)) await click('Stäng');
    await until(`sessions.length === 0 && pipes.size === 0`);
    // Ändrat certifikat varnar
    const other = await startRdpServer();
    srv.cert = other.cert;
    other.close();
    await open('win-a');
    await dialogHas('certifikat har ändrats');
    await shot('rdp-9-andrat');
    await click('Avbryt');
    await until(`active.ended`);
    assert.deepEqual(errors, []);
    console.log('RDP-GUI OK');
  } catch (e) { await shot('rdp-fel').catch(() => {}); console.log('RDP-GUI FEL', e.message, errors, 'toast:', await js(`$('toast').textContent`)); process.exitCode = 1; }
  srv.close();
  app.exit(process.exitCode || 0);
});
