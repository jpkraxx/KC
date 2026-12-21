'use strict';
// Hämtar Electron för Linux och Mac från projektets GitHub. @electron/get kontrollerar checksumman.
const fs = require('node:fs');
const path = require('node:path');
const { version } = require('electron/package.json');

(async () => {
  const { downloadArtifact } = await import('@electron/get');
  const dir = path.join(__dirname, '..', '.tools', 'electron');
  fs.mkdirSync(dir, { recursive: true });
  for (const [platform, arch] of [['linux', 'x64'], ['darwin', 'arm64'], ['darwin', 'x64']]) {
    const to = path.join(dir, `electron-v${version}-${platform}-${arch}.zip`);
    if (fs.existsSync(to)) continue;
    const from = await downloadArtifact({ version, platform, arch, artifactName: 'electron' });
    fs.copyFileSync(from, `${to}.del`);
    fs.renameSync(`${to}.del`, to);
    console.log(`${path.basename(to)} ${(fs.statSync(to).size / 1e6).toFixed(0)} MB`);
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
