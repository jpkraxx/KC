'use strict';
// Testar namnbytet med den paketerade exe-filen i Windows: ett lösenord sparat under det gamla namnet ska fungera under det nya.
// Start: node test/packaged-move.js <exe>
const { spawn } = require('node:child_process');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('./server');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(exe, data, work) {
  const child = spawn(exe, ['--remote-debugging-port=9378', `--user-data-dir=${data}`], { cwd: os.tmpdir(), stdio: 'ignore' });
  const gone = new Promise((r) => { child.on('exit', r); });
  let page;
  for (let i = 0; i < 60 && !page; i++) { await sleep(500); page = await fetch('http://127.0.0.1:9378/json').then((r) => r.json()).then((l) => l.find((x) => x.type === 'page')).catch(() => null); }
  assert.ok(page, 'appen startade inte');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let n = 0;
  const js = (expression) => new Promise((res, rej) => {
    const id = ++n;
    const h = (e) => { const m = JSON.parse(e.data); if (m.id !== id) return; ws.removeEventListener('message', h); if (m.result.exceptionDetails) rej(new Error(JSON.stringify(m.result.exceptionDetails))); else res(m.result.result.value); };
    ws.addEventListener('message', h);
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  });
  const until = async (x) => { for (let i = 0; i < 80; i++) { if (await js(x)) return; await sleep(100); } throw new Error(x); };
  try {
    await until(`typeof openTab === 'function'`);
    await work(js, until);
  } finally {
    await js('window.close()').catch(() => {}); // vanlig stängning, så att Local State sparas
    await Promise.race([gone, sleep(5000)]);
    child.kill();
  }
}

(async () => {
  const exe = path.resolve(process.argv[2]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flytt-'));
  const srv = await startServer({ password: 'pw' });
  let code = 1;
  try {
    fs.mkdirSync(path.join(root, 'SSH-hanteraren'));
    fs.writeFileSync(path.join(root, 'SSH-hanteraren', 'settings.json'), '{"terms":1}');
    await run(exe, path.join(root, 'SSH-hanteraren'), async (js, until) => {
      await js(`(async () => { await api.call('hosts:save', { name: 't', host: '127.0.0.1', port: ${srv.port}, user: '', group: 'G', inherit: true }); await api.call('hosts:groups', {}, { from: '', to: '', login: { user: 'u', password: 'pw' } }); await loadHosts(); openTab(hosts[0]); })()`);
      await until(`$('dialog').textContent.includes('Ny server')`);
      await js(`[...$('dialog').querySelectorAll('button')].at(-1).click()`);
      await until(`active.term.buffer.active.getLine(1)?.translateToString().includes('Välkommen')`);
    });
    await run(exe, path.join(root, 'KogerConnect'), async (js, until) => {
      await until('hosts.length === 1');
      await js('openTab(hosts[0])');
      // Varken fråga om servern eller om lösenordet
      await until(`active.term.buffer.active.getLine(1)?.translateToString().includes('Välkommen')`);
      assert.equal(await js(`$('dialog').open`), false);
      assert.equal(await js('document.title'), 'KogerConnect');
    });
    console.log('FLYTT OK');
    code = 0;
  } catch (e) { console.log('FLYTT FEL', e.message); }
  srv.close();
  process.exit(code);
})();
