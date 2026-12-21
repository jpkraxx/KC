'use strict';
// Ritar appens ikon, ett koger med pilar vars spetsar är terminalprompter, och skriver assets/ och scripts/icons/.
// Start: node_modules/electron/dist/electron.exe scripts/icon.js
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const arrow = (x, top, color, w, head) => `<g stroke="${color}" stroke-width="${w}" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M${x} 50V${top}"/><path d="M${x - head} ${top + head}L${x} ${top}L${x + head} ${top + head}"/></g>`;
// Smalt och lutande med rem, annars liknar det en blomkruka
const quiver = (inside, w) => `<path d="M66 44C88 52 86 82 63 88" stroke="#98a3af" stroke-width="${w}" fill="none" stroke-linecap="round"/><path d="M34 38H66L64 88A9 9 0 0 1 55 97H45A9 9 0 0 1 36 88Z" fill="#e0a44a"/><rect x="31" y="34" width="38" height="9" rx="4.500" fill="#f3c67e"/>${inside}`;
const svg = (small) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="22" fill="#262d36"/><g transform="translate(50 50) rotate(28) scale(.9) translate(-52 -50)">${small
  ? `${arrow(50, 4, '#e4e8ec', 9, 12)}${quiver('', 6)}`
  : `${arrow(39, 15, '#98a3af', 4.5, 6)}${arrow(61, 15, '#98a3af', 4.5, 6)}${arrow(50, 3, '#e4e8ec', 4.5, 7)}${quiver('<path d="M35 82H65" stroke="#f3c67e" stroke-width="4"/><text x="50" y="69" text-anchor="middle" font-family="Segoe UI" font-weight="700" font-size="21" fill="#1c1406">KC</text>', 4)}`}</g></svg>`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false });
  await win.loadURL('data:text/html,<meta charset=utf-8>');
  const root = path.join(__dirname, '..');
  const made = [];
  for (const s of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) {
    const url = `data:image/svg+xml;base64,${Buffer.from(svg(s < 48)).toString('base64')}`;
    const png = await win.webContents.executeJavaScript(`new Promise((res, rej) => { const i = new Image(${s}, ${s}); i.onerror = rej; i.onload = () => { const c = document.createElement('canvas'); c.width = c.height = ${s}; c.getContext('2d').drawImage(i, 0, 0, ${s}, ${s}); res(c.toDataURL('image/png').split(',')[1]); }; i.src = '${url}'; })`);
    const data = Buffer.from(png, 'base64');
    fs.writeFileSync(path.join(__dirname, 'icons', `${s}.png`), data);
    if (s === 256) fs.writeFileSync(path.join(root, 'assets', 'icon.png'), data);
    if (s <= 256 && s !== 128) made.push({ s, data });
  }
  const head = Buffer.alloc(6 + 16 * made.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(made.length, 4);
  let offset = head.length;
  made.forEach(({ s, data }, i) => {
    const at = 6 + 16 * i;
    head.writeUInt8(s % 256, at);
    head.writeUInt8(s % 256, at + 1);
    head.writeUInt16LE(1, at + 4);
    head.writeUInt16LE(32, at + 6);
    head.writeUInt32LE(data.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  fs.writeFileSync(path.join(root, 'assets', 'icon.ico'), Buffer.concat([head, ...made.map((x) => x.data)]));
  app.quit();
}).catch((e) => { console.error(e); app.exit(1); });
