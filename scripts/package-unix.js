'use strict';
// Paket för Linux (.deb och .tar.gz) och Mac (.tar.gz). Samma app.asar som i Windows.
const fs = require('node:fs');
const path = require('node:path');
const { readZip, writeTarGz, writeDeb } = require('./archive');

const APP = 'KogerConnect';
const ID = 'kogerconnect';
const electron = require('electron/package.json').version;
const zipOf = (platform, arch) => {
  const f = path.join(__dirname, '..', '.tools', 'electron', `electron-v${electron}-${platform}-${arch}.zip`);
  if (!fs.existsSync(f)) throw new Error(`${path.basename(f)} saknas. Kör: node scripts/fetch-electron.js`);
  return readZip(f);
};
const png = (s) => fs.readFileSync(path.join(__dirname, 'icons', `${s}.png`));
const file = (name, data, mode = 0o644) => ({ name, mode, type: 'file', data: () => Buffer.from(data) });
const dir = (name) => ({ name, mode: 0o755, type: 'dir' });
const terms = (name) => file(name, fs.readFileSync(path.join(__dirname, '..', 'assets', 'VILLKOR.txt')));
const link = (name, to) => ({ name, mode: 0o777, type: 'link', data: () => Buffer.from(to) });

function icns() {
  const parts = [['ic11', 32], ['ic12', 64], ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024]].map(([type, s]) => {
    const d = png(s);
    const h = Buffer.alloc(8);
    h.write(type, 'latin1');
    h.writeUInt32BE(d.length + 8, 4);
    return Buffer.concat([h, d]);
  });
  const h = Buffer.alloc(8);
  h.write('icns', 'latin1');
  h.writeUInt32BE(8 + parts.reduce((a, x) => a + x.length, 0), 4);
  return Buffer.concat([h, ...parts]);
}

const desktop = (exec) => `[Desktop Entry]
Type=Application
Name=${APP}
Comment=SSH och RDP på ett ställe
Exec=${exec}
Icon=${ID}
Terminal=false
Categories=Network;RemoteAccess;
StartupWMClass=${ID}
`;

async function linux({ asar, licenses, version, dist }) {
  const app = (root, sandbox) => [dir(root), ...zipOf('linux', 'x64')
    .filter((e) => e.name !== 'resources/default_app.asar')
    .map((e) => ({ ...e, name: `${root}/${e.name === 'electron' ? ID : e.name}`, mode: e.name === 'chrome-sandbox' ? sandbox : e.mode })),
  file(`${root}/resources/app.asar`, asar), file(`${root}/LICENSES.tredjepart.txt`, licenses), terms(`${root}/VILLKOR.txt`)];

  const tar = `${APP}-Linux-${version}.tar.gz`;
  await writeTarGz(path.join(dist, tar), [...app(APP, 0o755), file(`${APP}/${ID}.png`, png(256)), file(`${APP}/LÄS-MIG.txt`, `Starta med ./${ID}

Använd hellre .deb-filen i Debian, Ubuntu och Mint. Då kommer appen i programmenyn.

Om appen säger att "SUID sandbox helper" saknas rätt inställning, kör en gång i den här mappen:
  sudo chown root:root chrome-sandbox
  sudo chmod 4755 chrome-sandbox
Starta inte med --no-sandbox, det stänger av ett viktigt skydd.

Appen behöver GTK 3, NSS, ALSA och GBM, som finns i de flesta skrivbordsmiljöer.
För att spara lösenord behövs en nyckelring (GNOME Keyring eller KWallet).
`)]);

  const deb = `${ID}_${version}_amd64.deb`;
  const body = [dir('./opt'), ...app(`./opt/${APP}`, 0o4755), dir('./usr'), dir('./usr/bin'), link(`./usr/bin/${ID}`, `/opt/${APP}/${ID}`),
    dir('./usr/share'), dir('./usr/share/applications'), file(`./usr/share/applications/${ID}.desktop`, desktop(`/usr/bin/${ID}`)), dir('./usr/share/icons'), dir('./usr/share/icons/hicolor'),
    ...[16, 32, 48, 64, 128, 256, 512].flatMap((s) => [dir(`./usr/share/icons/hicolor/${s}x${s}`), dir(`./usr/share/icons/hicolor/${s}x${s}/apps`), file(`./usr/share/icons/hicolor/${s}x${s}/apps/${ID}.png`, png(s))])];
  const control = `Package: ${ID}
Version: ${version}
Architecture: amd64
Maintainer: Pilen Productions <noreply@invalid>
Section: net
Priority: optional
Depends: libgtk-3-0t64 | libgtk-3-0, libnss3, libasound2t64 | libasound2, libgbm1, libsecret-1-0, libxss1, libxtst6, libatspi2.0-0t64 | libatspi2.0-0
Recommends: gnome-keyring | kwalletmanager
Conflicts: ssh-hanteraren
Replaces: ssh-hanteraren
Description: SSH och RDP på ett ställe
 Terminal, fjärrskrivbord, filöverföring och maskinlista i ett fönster.
`;
  await writeDeb(path.join(dist, deb), [dir('.'), file('./control', control)], [dir('.'), ...body]);
  return [deb, tar];
}

async function mac({ asar, licenses, version, dist }, arch) {
  const from = 'Electron.app/';
  const to = `${APP}.app/`;
  const plist = (text) => {
    const set = (key, value) => {
      const re = new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`);
      if (!re.test(text)) text = text.replace(/<dict>/, `<dict>\n\t<key>${key}</key>\n\t<string>-</string>`);
      text = text.replace(re, (_, a, b) => a + value + b);
    };
    set('CFBundleName', APP); set('CFBundleDisplayName', APP); set('CFBundleIdentifier', 'se.pilenproductions.kogerconnect');
    set('CFBundleShortVersionString', version); set('CFBundleVersion', version); set('CFBundleIconFile', 'app.icns');
    return text;
  };
  const entries = zipOf('darwin', arch)
    .filter((e) => e.name.startsWith('Electron.app') && !/^Electron\.app\/Contents\/(_CodeSignature(\/|$)|Resources\/(default_app\.asar|electron\.icns)$)/.test(e.name))
    .map((e) => ({ ...e, name: `${e.name}/`.replace(from, to).replace(/\/$/, ''), ...(e.name === 'Electron.app/Contents/Info.plist' ? { data: () => Buffer.from(plist(e.data().toString('utf8'))) } : {}) }));
  const name = `${APP}-Mac-${arch === 'arm64' ? 'Apple' : 'Intel'}-${version}.tar.gz`;
  await writeTarGz(path.join(dist, name), [...entries, file(`${to}Contents/Resources/app.asar`, asar), file(`${to}Contents/Resources/app.icns`, icns()),
    file('LICENSES.tredjepart.txt', licenses), terms('VILLKOR.txt'), file('LÄS-MIG.txt', `1. Dra ${APP}.app till mappen Program.
2. Appen är inte signerad av Apple, så Mac stoppar den första gången. Öppna Terminal och kör:
     codesign --force --deep --sign - /Applications/${APP}.app
     xattr -dr com.apple.quarantine /Applications/${APP}.app
   Gör det bara om du litar på var filen kommer ifrån.
3. Starta appen.
`)]);
  return name;
}

module.exports = async (o) => [...await linux(o), await mac(o, 'arm64'), await mac(o, 'x64')];
