'use strict';
// Testar den paketerade exe-filen utifrån. Start: node test/packaged.js <exe>
const { spawn } = require('node:child_process');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('./server');
const { startRdpServer } = require('./rdp-server');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const exe = path.resolve(process.argv[2]);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'sshpkg-'));
  fs.writeFileSync(path.join(data, 'settings.json'), '{"terms":1}');
  const srv = await startServer({ password: 'pw' });
  const win = await startRdpServer({ onlyEncipher: true });
  const env = { ...process.env, ...(process.platform === 'win32' ? { PATH: 'C:\\Windows\\System32' } : {}) };
  for (const k of Object.keys(env)) if (/^(node|npm|electron)/i.test(k)) delete env[k];
  const child = spawn(exe, ['--remote-debugging-port=9377', `--user-data-dir=${data}`], { env, cwd: os.tmpdir(), stdio: 'ignore' });
  let code = 1;
  try {
    let page;
    for (let i = 0; i < 60 && !page; i++) { await sleep(500); page = await fetch('http://127.0.0.1:9377/json').then((r) => r.json()).then((l) => l.find((x) => x.type === 'page')).catch(() => null); }
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r) => { ws.onopen = r; });
    let n = 0;
    const js = (expression) => new Promise((res, rej) => {
      const id = ++n;
      const h = (e) => { const m = JSON.parse(e.data); if (m.id !== id) return; ws.removeEventListener('message', h); m.result.exceptionDetails ? rej(new Error(JSON.stringify(m.result.exceptionDetails))) : res(m.result.result.value); };
      ws.addEventListener('message', h);
      ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    });
    const until = async (x) => { for (let i = 0; i < 80; i++) { if (await js(x)) return; await sleep(100); } throw new Error(x); };
    await until(`typeof openTab === 'function'`);
    console.log('version', await js(`api.call('app:info').then(i => i.version + (i.portable ? ' portabel' : ' installerad'))`));
    assert.equal(await js('hosts.length'), 0, 'en ny installation är tom');
    console.log('källor', await js(`api.call('import:scan').then(s => s.sources.map(x => x.name + '=' + x.count).join(', '))`));
    await js(`api.call('hosts:save', {name:'t', host:'127.0.0.1', port:${srv.port}, user:'a', keyPath:'', group:'', jump:''}).then(loadHosts).then(() => { openTab(hosts[0]); })`);
    await until(`$('dialog').textContent.includes('Ny server')`);
    await js(`[...$('dialog').querySelectorAll('button')].at(-1).click()`);
    await until(`!!$('dialog').querySelector('input[type=password]')`);
    await js(`$('dialog').querySelector('input[type=password]').value='pw'; [...$('dialog').querySelectorAll('button')].at(-1).click()`);
    await until(`active.term.buffer.active.getLine(1)?.translateToString().includes('Välkommen')`);
    // RDP: biblioteket laddas ur paketet och loggar in med NLA. Servern nekar, så frågan kommer på nytt.
    const last = `[...$('dialog').querySelectorAll('button')].at(-1).click()`;
    await js(`api.call('hosts:save', {protocol:'rdp', name:'w', host:'127.0.0.1', port:${win.port}, user:'a'}).then(loadHosts).then(() => { openTab(hosts.find(h => h.name === 'w')); })`);
    await until(`$('dialog').textContent.includes('Ny Windows-server')`);
    await js(last);
    await until(`!!$('dialog').querySelector('input[type=password]')`);
    await js(last);
    await until(`$('dialog').textContent.includes('stämde inte')`); // tomt lösenord
    await js(`$('dialog').querySelector('input[type=password]').value = 'pw'; $('dialog').querySelector('.error').remove()`);
    await js(last);
    await until(`$('dialog').textContent.includes('stämde inte')`);
    assert.equal(win.logins.length, 1);
    console.log('PAKETERAD APP OK');
    code = 0;
    ws.close();
  } catch (e) { console.log('FEL', e.message); }
  if (process.argv[3]) console.log('sandlåda', require('node:child_process').execFileSync('ps', ['-eo', 'args']).toString().split('\n').filter((l) => l.includes('--type=renderer')).map((l) => (l.includes('--no-sandbox') ? 'AV' : 'på')).join());
  child.kill();
  srv.close();
  win.close();
  process.exit(code);
})();
