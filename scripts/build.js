'use strict';
// Bygger allt i dist/: Setup och portabel för Windows, paket för Linux och Mac, och en signerad latest.json.
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { signManifest } = require('../src/update');
const packageUnix = require('./package-unix');
const { buildHelper } = require('./session-helper');

const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');
const { version } = require('../package.json');
const keep = /^\/(src|assets|node_modules|package\.json)(\/|$)/;

(async () => {
  const { packager } = await import('@electron/packager');
  const icon = path.join(root, 'assets', 'icon.ico');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sshh-bygg-'));
  process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));
  fs.mkdirSync(dist, { recursive: true });
  const [out] = await packager({
    dir: root, out: work, overwrite: true, platform: 'win32', arch: 'x64', asar: true, prune: true, quiet: true, icon,
    ignore: (p) => p !== '' && (!keep.test(p) || /^\/node_modules\/ssh2\/(test|examples)(\/|$)/.test(p)),
    appCopyright: 'Pilen Productions',
    win32metadata: { CompanyName: 'Pilen Productions', FileDescription: 'KogerConnect', ProductName: 'KogerConnect' },
  });
  buildHelper(path.join(out, 'resources'));
  // Licenstexter för det som följer med (Electrons egna filer ligger redan i mappen)
  const licenses = [];
  const extra = (rel) => path.join(__dirname, 'licenses', `${rel.split(/[\\/]/)[1]}.txt`); // för paket som saknar egen licensfil
  for (const rel of fs.globSync('node_modules/{*,@*/*}/package.json', { cwd: root })) {
    const dir = path.dirname(path.join(root, rel));
    const lock = require('../package-lock.json').packages[path.dirname(rel).replace(/\\/g, '/')];
    const file = fs.readdirSync(dir).find((f) => /^licen[sc]e/i.test(f));
    if (lock && !lock.dev) licenses.push(`=== ${lock.version} ${path.dirname(rel)} ===\n${file ? fs.readFileSync(path.join(dir, file), 'utf8') : fs.existsSync(extra(rel)) ? fs.readFileSync(extra(rel), 'utf8') : lock.license || ''}`);
  }
  fs.writeFileSync(path.join(out, 'LICENSES.tredjepart.txt'), licenses.join('\n\n'));

  fs.copyFileSync(path.join(root, 'assets', 'VILLKOR.txt'), path.join(out, 'VILLKOR.txt'));

  const file = `KogerConnect-Setup-${version}.exe`;
  const setup = path.join(dist, file);
  execFileSync(path.join(root, '.tools', 'nsis', 'makensis.exe'),
    ['/V2', '/INPUTCHARSET', 'UTF8', `/DVERSION=${version}`, `/DSRC=${out}`, `/DOUT=${setup}`, `/DICON=${icon}`, path.join(__dirname, 'installer.nsi')], { stdio: 'inherit', env: { ...process.env, NSISDIR: path.join(root, '.tools', 'nsis') } });

  // Portabel zip: samma app plus en märkfil
  const zip = `KogerConnect-Portabel-${version}.zip`;
  const folder = path.join(work, 'KogerConnect');
  fs.rmSync(path.join(dist, zip), { force: true });
  fs.renameSync(out, folder);
  const marker = path.join(folder, 'portabel.txt');
  try {
    fs.writeFileSync(marker, 'Portabel version av KogerConnect. Starta KogerConnect.exe.\r\nMaskiner och inställningar sparas i din Windows-profil.\r\nTa inte bort den här filen.\r\n');
    execFileSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-a', '-c', '-f', path.join(dist, zip), '-C', work, 'KogerConnect'], { stdio: 'inherit' });
  } finally {
    fs.rmSync(marker, { force: true });
    fs.renameSync(folder, out);
  }

  const others = await packageUnix({ asar: fs.readFileSync(path.join(out, 'resources', 'app.asar')), licenses: licenses.join('\n\n'), version, dist });

  const notesFile = path.join(root, 'NYHETER.txt');
  const manifest = {
    version, file, size: fs.statSync(setup).size, sha256: createHash('sha256').update(fs.readFileSync(setup)).digest('hex'),
    notes: fs.existsSync(notesFile) ? fs.readFileSync(notesFile, 'utf8').trim() : '',
  };
  // Signeringsnyckeln ligger utanför projektet, så att den inte synkas eller delas av misstag.
  const key = fs.readFileSync(process.env.SSHH_SIGN_KEY || path.join(os.homedir(), '.ssh-hanteraren', 'update-private.pem'), 'utf8');
  fs.writeFileSync(path.join(dist, 'latest.json'), JSON.stringify(signManifest(manifest, key), null, 2));
  const sha = (f) => createHash('sha256').update(fs.readFileSync(path.join(dist, f))).digest('hex');
  fs.writeFileSync(path.join(dist, 'SHA256SUMS.txt'), [file, zip, ...others].map((f) => `${sha(f)}  ${f}\n`).join(''));
  for (const f of [file, zip, ...others]) console.log(`${f} ${(fs.statSync(path.join(dist, f)).size / 1e6).toFixed(0)} MB`);
})().catch((e) => { console.error(e); process.exit(1); });
