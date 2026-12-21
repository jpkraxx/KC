'use strict';
// Läser maskiner från andra program. Ändrar aldrig något i källorna.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isWin, sys32 } = require('./platform');
const { parseMremote } = require('./mremote');
const { parseSshConfig, expandIncludes, parsePuttyReg, parsePuttyFile, parseRdpFile } = require('./parse');

const DEFAULT_KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa'];

function run(exe, args, encoding = 'utf8') {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { encoding: 'buffer', timeout: 30000, windowsHide: true, maxBuffer: 8 << 20 },
      (err, stdout) => (err ? reject(err) : resolve(encoding ? stdout.toString(encoding) : stdout)));
  });
}

/** Nätverksplatser öppnas inte, eftersom Windows då kan skicka inloggningsuppgifter till servern. */
function isRemotePath(p, home = os.homedir(), win = isWin) {
  if (!win) return false; // där är nätverksplatser monterade som vanliga mappar
  const n = path.win32.normalize(p).toLowerCase();
  if (!n.startsWith('\\\\')) return false;
  return !n.startsWith(`${path.win32.normalize(home).toLowerCase()}\\`);
}

async function wslDistros() {
  if (!isWin || !fs.existsSync(sys32('wsl.exe'))) return [];
  try {
    const out = await run(sys32('wsl.exe'), ['-l', '-q'], 'utf16le');
    return out.split(/\r?\n/).map((s) => s.replace(/[\0\uFEFF]/g, '').trim())
      .filter((d) => d && !/^docker-desktop/.test(d));
  } catch { return []; }
}

const wslRun = (distro, script, ...args) =>
  run(sys32('wsl.exe'), ['-d', distro, '-e', 'sh', '-c', script, 'sh', ...args]);

async function fromWsl(distro) {
  const source = `WSL: ${distro}`;
  const info = (await wslRun(distro, 'printf "%s\\n" "$HOME"; id -un; ls ~/.ssh 2>/dev/null')).split('\n');
  const [home, user, ...files] = info;
  if (!files.includes('config')) return [];
  const expand = (p) => p.replace(/^~(?=\/|$)/, home).replace(/%d/g, home);
  const readPattern = async (pattern) => {
    // $1 expanderas som filmönster men körs aldrig som kod.
    const out = await wslRun(distro,
      'cd ~/.ssh && for f in $1; do if [ -f "$f" ]; then cat "$f"; echo; fi; done', expand(pattern));
    return [out];
  };
  const text = await expandIncludes(await wslRun(distro, 'cat ~/.ssh/config'), readPattern);
  const fallback = DEFAULT_KEYS.find((k) => files.includes(k));
  return parseSshConfig(text).map(({ identityFile, ...h }) => {
    const p = identityFile ? expand(identityFile) : fallback && `${home}/.ssh/${fallback}`;
    return { ...h, user: h.user || user, source, key: p ? { kind: 'wsl', distro, path: p } : null };
  });
}

const OPENSSH = isWin ? 'Windows OpenSSH' : 'OpenSSH';
async function fromOpenSsh(home = os.homedir()) {
  const dir = path.join(home, '.ssh');
  const file = path.join(dir, 'config');
  if (!fs.existsSync(file)) return [];
  const expand = (p) => path.resolve(dir, p.replace(/^~(?=[\\/]|$)/, () => home).replace(/%d/g, () => home));
  const readPattern = async (pattern) => {
    const full = expand(pattern);
    if (pattern.includes('**') || isRemotePath(full, home)) return [];
    const found = [];
    for await (const f of fs.promises.glob(full)) if (found.push(f) >= 100) break;
    const texts = [];
    for (const f of found.sort()) {
      const st = await fs.promises.stat(f);
      if (st.isFile() && st.size < 1e6) texts.push(await fs.promises.readFile(f, 'utf8'));
    }
    return texts;
  };
  const text = await expandIncludes(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''), readPattern);
  const fallback = DEFAULT_KEYS.map((k) => path.join(dir, k)).find((f) => fs.existsSync(f));
  return parseSshConfig(text).map(({ identityFile, ...h }) => {
    const p = identityFile ? expand(identityFile) : fallback;
    return { ...h, user: h.user || os.userInfo().username, source: OPENSSH, key: p ? { kind: 'file', path: p } : null };
  });
}

async function fromPutty() {
  if (!isWin) return fromPuttyFiles();
  try {
    const out = await run(sys32('reg.exe'), ['query', 'HKCU\\Software\\SimonTatham\\PuTTY\\Sessions', '/s'], 'latin1');
    return parsePuttyReg(out).map(({ identityFile, ...h }) =>
      ({ ...h, source: 'PuTTY', key: identityFile ? { kind: 'file', path: identityFile } : null }));
  } catch { return []; } // Nyckeln finns inte när PuTTY saknas
}

/** PuTTY för Linux och Mac sparar varje session som en fil. */
async function fromPuttyFiles(home = os.homedir()) {
  const dir = path.join(home, '.putty', 'sessions');
  const names = await fs.promises.readdir(dir).catch(() => []);
  const found = [];
  for (const n of names.slice(0, 2000)) {
    const file = path.join(dir, n);
    const st = await fs.promises.stat(file);
    const h = st.isFile() && st.size < 1e6 && parsePuttyFile(n, await fs.promises.readFile(file, 'latin1'));
    if (h) { const { identityFile, ...rest } = h; found.push({ ...rest, source: 'PuTTY', key: identityFile ? { kind: 'file', path: identityFile } : null }); }
  }
  return found;
}

/** Läser en vald fil: .rdp eller mRemoteNG. Ger { hosts, reader } där reader läser lösenord på begäran. */
function parseImport(name, data, master) {
  const utf16 = data[0] === 0xff && data[1] === 0xfe;
  const text = data.toString(utf16 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
  if (/\.rdp$/i.test(name)) return { hosts: [parseRdpFile(name.replace(/\.rdp$/i, ''), text)], reader: null };
  const r = parseMremote(text, master);
  return { hosts: r.hosts, reader: r };
}

const MREMOTE_MAX = 30e6;
/** Anslutningsfilen som mRemoteNG själv använder. */
async function fromMremote() {
  const dir = process.env.APPDATA;
  if (!isWin || !dir) return null;
  const file = path.join(dir, 'mRemoteNG', 'confCons.xml');
  const st = await fs.promises.stat(file).catch(() => null);
  if (!st?.isFile()) return null;
  if (st.size > MREMOTE_MAX) throw new Error('för stor');
  return parseImport('confCons.xml', await fs.promises.readFile(file));
}

/** Söker igenom alla källor. Ett fel i en källa stoppar inte de andra. */
async function scanAll() {
  const jobs = [[OPENSSH, fromOpenSsh()], ['PuTTY', fromPutty()]];
  let reader = null;
  const mremote = fromMremote().then((r) => { reader = r?.reader || null; return r ? r.hosts : null; });
  jobs.push(['mRemoteNG', mremote]);
  for (const d of await wslDistros()) jobs.push([`WSL: ${d}`, fromWsl(d)]);
  const sources = [];
  const candidates = [];
  const results = await Promise.allSettled(jobs.map((j) => j[1]));
  results.forEach((r, i) => {
    if (r.value === null) return; // programmet finns inte i datorn
    const found = r.status === 'fulfilled' ? r.value : [];
    const error = r.status !== 'rejected' ? null : r.reason?.code === 'MASTER' ? 'skyddas av huvudlösenord, välj filen själv' : 'kunde inte läsas';
    sources.push({ name: jobs[i][0], count: found.length, error });
    candidates.push(...found);
  });
  return { sources, candidates, reader };
}

/** Läser en privat nyckel från Windows eller WSL. */
async function readKeyFile(key) {
  if (key.kind === 'wsl' && !isWin) throw Object.assign(new Error('wsl'), { code: 'nyckeln ligger i WSL på en Windows-dator' });
  if (key.kind === 'wsl') return run(sys32('wsl.exe'), ['-d', key.distro, '-e', 'cat', '--', key.path], null);
  if (isRemotePath(key.path)) throw Object.assign(new Error('nätverksplats'), { code: 'nätverksplatser tillåts inte' });
  return fs.promises.readFile(key.path);
}

module.exports = { scanAll, parseImport, MREMOTE_MAX, readKeyFile, fromOpenSsh, fromPuttyFiles, isRemotePath };
