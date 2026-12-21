'use strict';
// Appen hette tidigare SSH-hanteraren. Vid första starten hämtas maskiner, lösenord och inställningar från den gamla mappen.
const fs = require('node:fs');
const path = require('node:path');

const NAME = 'KogerConnect';
const OLD = 'SSH-hanteraren';
const STATE = 'Local State'; // här ligger nyckeln (skyddad av Windows) som lösenorden är krypterade med

/**
 * Körs innan Electron läser datamappen. Local State kopieras sist, så ett avbrott görs om vid nästa start.
 * Den gamla mappen lämnas orörd. Kastar om något inte går att kopiera, för då får appen inte börja om från tomt.
 */
function migrate(dir) {
  const from = path.join(path.dirname(dir), OLD);
  if (path.basename(dir) !== NAME || fs.existsSync(path.join(dir, STATE)) || !fs.existsSync(path.join(from, STATE))) return 0;
  const files = [...fs.readdirSync(from).filter((f) => f.endsWith('.json')), STATE];
  fs.mkdirSync(dir, { recursive: true });
  for (const f of files) {
    const to = path.join(dir, f);
    fs.copyFileSync(path.join(from, f), `${to}.tmp`);
    fs.renameSync(`${to}.tmp`, to);
  }
  return files.length;
}

module.exports = { migrate };
