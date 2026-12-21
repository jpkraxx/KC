'use strict';
// Skapar SSH-nycklar i OpenSSH-format och sparar dem så att bara användaren kommer åt den privata delen.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { utils } = require('ssh2');
const { isWin, sys32 } = require('./platform');

const run = promisify(execFile);
const generate = promisify(utils.generateKeyPair);

async function onlyForMe(file) {
  if (!isWin) { fs.chmodSync(file, 0o600); return; }
  const { stdout } = await run(sys32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { windowsHide: true });
  const sid = /S-1-[\d-]+/.exec(stdout)?.[0];
  if (!sid) throw new Error('okänt konto');
  await run(sys32('icacls.exe'), [file, '/inheritance:r', '/grant:r', `*${sid}:F`, '*S-1-5-18:F'], { windowsHide: true });
}

/** Sparar en privat nyckel och, om den ges, dess publika fil. Befintliga filer skrivs aldrig över. */
async function savePair(file, secret, other, text) {
  checkFree(...[file, other].filter(Boolean));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let made = false;
  try {
    fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    made = true;
    await onlyForMe(file); // före innehållet, så att nyckeln aldrig ligger öppet
    fs.writeFileSync(file, secret);
    if (other) fs.writeFileSync(other, text, { flag: 'wx' });
  } catch {
    if (made) fs.rmSync(file, { force: true });
    throw new Error('Nyckeln kunde inte sparas skyddad i den mappen. Välj en annan mapp.');
  }
}

function checkFree(...files) {
  const taken = files.find((f) => fs.existsSync(f));
  if (taken) throw new Error(`${path.basename(taken)} finns redan. Välj ett annat namn, så skrivs ingen nyckel över.`);
}

/** Skriver file och file.pub. Ger den publika nyckeln. */
async function createKey(file, { type, comment, passphrase }) {
  const kinds = { ed25519: ['ed25519', {}], rsa: ['rsa', { bits: 4096 }] };
  if (!Object.hasOwn(kinds, type)) throw new Error('Okänd nyckeltyp.');
  const [kind, extra] = kinds[type];
  const opts = { ...extra, comment: String(comment || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 200) };
  if (passphrase) Object.assign(opts, { passphrase: String(passphrase), cipher: 'aes256-ctr', rounds: 24 });
  checkFree(file, `${file}.pub`);
  const pair = await generate(kind, opts);
  await savePair(file, `${pair.private.trimEnd()}\n`, `${file}.pub`, `${pair.public.trim()}\n`);
  return pair.public.trim();
}

module.exports = { createKey, savePair };
