'use strict';
// Städar det som appen själv har lagt i datorns tempmapp: hämtade installationsfiler och filer som drogs ut ur fönstret.
const fs = require('node:fs');
const path = require('node:path');

const INSTALLER = /^KogerConnect-Setup-\d+\.\d+\.\d+\.exe$/;
const MINUTE = 60000;

/** Tar bara mappar med appens egna namn, och aldrig nya som kan användas just nu. Ger antalet borttagna. */
async function tidy(temp, now = Date.now()) {
  let count = 0;
  for (const e of await fs.promises.readdir(temp, { withFileTypes: true }).catch(() => [])) {
    const drag = /^kogerconnect-dra-[A-Za-z0-9]{6}$/.test(e.name);
    if (!e.isDirectory() || !(drag || /^kogerconnect-[A-Za-z0-9]{6}$/.test(e.name))) continue;
    const dir = path.join(temp, e.name);
    try {
      if (now - (await fs.promises.stat(dir)).mtimeMs < (drag ? 24 * 60 : 10) * MINUTE) continue;
      if (!drag && !(await fs.promises.readdir(dir)).every((f) => INSTALLER.test(f))) continue;
      await fs.promises.rm(dir, { recursive: true });
      count++;
    } catch { /* används än, tas nästa gång */ }
  }
  return count;
}

module.exports = { tidy };
