'use strict';
// Visar mappar i den här datorn för filpanelen. Ändrar aldrig något.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isRemotePath } = require('./importers');
const { isWin, isMac } = require('./platform');

const MAX_LIST = 5000;

/** Bara vanliga sökvägar med enhetsbokstav. En nätverksplats kan annars lura Windows att skicka inloggningsuppgifter. */
function checkLocal(p) {
  const full = String(p ?? '');
  if (!isWin) {
    if (!full.startsWith('/') || full.includes('\0')) throw new Error('Skriv en hel sökväg, till exempel /tmp.');
    const n = path.normalize(full);
    return n.length > 1 ? n.replace(/\/$/, '') : n;
  }
  if (!/^[a-z]:[\\/]/i.test(full) || isRemotePath(full)) throw new Error('Skriv en mapp med enhetsbokstav, till exempel C:\\Temp. Nätverksplatser behöver en egen enhetsbokstav.');
  return path.win32.normalize(full);
}

const soon = (promise, ms) => Promise.race([promise, new Promise((ok) => { setTimeout(ok, ms, null); })]);

/** Enheter och vanliga mappar. En frånkopplad nätverksenhet får inte låsa listan. */
async function places(shortcuts) {
  const drives = isWin ? await letters() : await mounts();
  return {
    path: '',
    parent: null,
    entries: [...shortcuts, ...drives].map((e) => ({ ...e, dir: true, place: true })),
    hidden: 0,
  };
}

async function mounts() {
  const out = [{ name: 'Hela datorn (/)', path: '/' }];
  const user = os.userInfo().username;
  for (const dir of isMac ? ['/Volumes'] : [`/media/${user}`, `/run/media/${user}`, '/mnt']) {
    const names = await soon(fs.promises.readdir(dir).catch(() => []), 1500);
    for (const n of names || []) out.push({ name: n, path: path.join(dir, n) });
  }
  return out;
}

async function letters() {
  const found = await Promise.all([...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((l) => soon(fs.promises.stat(`${l}:\\`).then(() => `${l}:\\`, () => null), 1500)));
  return found.filter(Boolean).map((d) => ({ name: d.slice(0, 2), path: d }));
}

async function listLocal(dir) {
  const full = checkLocal(dir);
  let all;
  try { all = await fs.promises.readdir(full, { withFileTypes: true }); } catch (e) {
    throw new Error(e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'Mappen finns inte i datorn.' : 'Datorn nekade åtkomst till mappen.');
  }
  if (isWin) all = all.filter((e) => !/^(desktop\.ini|thumbs\.db|ntuser\..*|\$recycle\.bin|system volume information)$/i.test(e.name));
  const entries = (await Promise.all(all.slice(0, MAX_LIST).map(async (e) => {
    const p = path.join(full, e.name);
    const st = await fs.promises.stat(p).catch(() => null);
    return st && { name: e.name, path: p, dir: st.isDirectory(), link: e.isSymbolicLink(), size: st.size, mtime: st.mtimeMs / 1000 };
  }))).filter(Boolean);
  const up = path.dirname(full);
  return { path: full, parent: up === full ? '' : up, entries, hidden: Math.max(0, all.length - MAX_LIST) };
}

module.exports = { checkLocal, places, listLocal };
