'use strict';
const { app, BrowserWindow, dialog, ipcMain, safeStorage, clipboard, Menu, nativeTheme, session: webSession, net: webNet, shell } = require('electron');
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { scanAll, readKeyFile, parseImport, MREMOTE_MAX } = require('./importers');
const { makeBackup, readBackup, cleanCommand } = require('./backup');
const { makeSshConfig, wslCopy, HEADER, FILE } = require('./sshconfig');
const { RemoteFiles, safeName } = require('./files');
const { inside, findLogin, withLogin, cleanLogin, moved } = require('./groups');
const { cleanHost, str, ENVS } = require('./host');
const { isWin, isMac } = require('./platform');
const { checkLocal, places, listLocal } = require('./local');
const { mergeCandidates, parseJump } = require('./parse');
const { createCertificate, parseNames } = require('./cert');
const { createKey, savePair } = require('./keygen');
const { migrate } = require('./migrate');
const { createPfx } = require('./pfx');
const { openRdp } = require('./rdp');
const { openSession } = require('./ssh');
const terms = require('./terms');
const { tidy } = require('./tidy');
const { checkUpdate, downloadUpdate } = require('./update');
const winSession = require('./winsession');
const updateConfig = require('./update-config.json');
const { version } = require('../package.json');

// Bara i Windows: där ligger krypteringsnyckeln i datamappen. Måste ske innan Electron har läst mappen.
if (isWin) {
  try { migrate(app.getPath('userData')); } catch (e) {
    dialog.showErrorBox('KogerConnect kan inte starta', `Uppgifterna från SSH-hanteraren kunde inte hämtas (${e.code || e.message}). Stäng SSH-hanteraren och försök igen.`);
    process.exit(1);
  }
}

// ---------- Lagring ----------
class JsonFile {
  constructor(name, empty) {
    this.file = path.join(app.getPath('userData'), name);
    this.data = empty;
    let text;
    try { text = fs.readFileSync(this.file, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') return;
      // Fortsätt aldrig med tom data här: då skulle nästa sparning skriva över den riktiga filen.
      throw new Error(`${this.file} kunde inte läsas (${e.code}). Stäng program som kan låsa filen och försök igen.`);
    }
    try {
      const data = JSON.parse(text);
      if (!data || typeof data !== 'object' || Array.isArray(data) !== Array.isArray(empty)) throw new Error('fel typ');
      this.data = data;
    } catch {
      this.damaged = true;
      const copy = `${this.file}.skadad-${Date.now()}`;
      fs.copyFileSync(this.file, copy);
      dialog.showErrorBox('En datafil var skadad', `${name} gick inte att tolka och börjar om från tom. Den gamla filen finns kvar som ${copy}.${name === 'known-hosts.json' ? ' Alla servrar visas som nya, så jämför fingeravtrycken.' : ''}`);
    }
  }
  save() {
    const tmp = `${this.file}.tmp`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { flush: true, mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

let win;
let hosts;
let known;
let secretFile;
let settings;
let commands;
let logins; // grupper med egen inloggning: { id, path, user, domain }, lösenordet ligger under grp:id
let lastScan = [];
let lastReader = null; // läser lösenord ur mRemoteNG-filen, bara om användaren väljer det
let importFiles = null;
let pendingUpdate = null;
let installing = false;
// Filen läggs bara med i zip-versionen, som inte ska ersättas av installationsprogrammet.
// Inbyggd uppdatering finns bara för installationen i Windows. Övriga hämtar den nya versionen själva.
const portable = isWin && app.isPackaged && fs.existsSync(path.join(path.dirname(process.execPath), 'portabel.txt'));
const sessions = new Map();
const prompts = new Map();

/** På Linux utan nyckelring skulle Electron "kryptera" med en känd nyckel. Då sparas hellre ingenting. */
const canEncrypt = () => safeStorage.isEncryptionAvailable() && (isWin || isMac || safeStorage.getSelectedStorageBackend() !== 'basic_text');
const manual = !isWin || portable;

const secrets = {
  get(id) {
    const v = secretFile.data[id];
    if (!v || !canEncrypt()) return null;
    try { return safeStorage.decryptString(Buffer.from(v, 'base64')); } catch { return null; }
  },
  set(id, value) {
    if (!canEncrypt()) throw new Error('Datorns nyckelring är inte tillgänglig, så inget sparades.');
    secretFile.data[id] = safeStorage.encryptString(value).toString('base64');
    secretFile.save();
  },
  remove(id) { if (id in secretFile.data) { delete secretFile.data[id]; secretFile.save(); } },
};

const send = (channel, ...args) => { if (win && !win.isDestroyed()) win.webContents.send(channel, ...args); };

const deps = {
  known: { get: (id) => known.data[id], set: (id, v) => { known.data[id] = v; known.save(); } },
  secrets,
  readKey: async (host) => {
    if (!host.key) return null;
    if (host.key.kind === 'stored') {
      const k = secrets.get(host.key.id);
      if (!k) throw new Error('nyckeln saknas');
      return Buffer.from(k, 'base64');
    }
    return readKeyFile(host.key);
  },
};

const promptFor = (session) => (q) => new Promise((resolve) => {
  const id = randomUUID();
  prompts.set(id, { session, resolve });
  send('prompt', { ...q, canSave: q.canSave && canEncrypt(), id, session });
});

/** En fråga får inte överleva sin session. */
function cancelPrompts(session) {
  for (const [id, p] of prompts) {
    if (p.session !== session) continue;
    prompts.delete(id);
    p.resolve(null);
    send('prompt:cancel', id);
  }
}

/** Tar bort nyckelkopior som ingen maskin använder längre. */
function pruneKeys() {
  if (hosts.damaged) return; // listan kan återställas från kopian, och då behövs nycklarna
  const used = new Set(hosts.data.map((h) => h.key?.id).filter(Boolean));
  for (const id of Object.keys(secretFile.data)) if (id.startsWith('key:') && !used.has(id)) secrets.remove(id);
}

const sameLogin = (a, b) => ['host', 'port', 'user', 'jump', 'protocol', 'domain', 'inherit'].every((k) => (a[k] || '') === (b[k] || ''));

function resolveHops(host, depth = 0) {
  if (!host.jump) return [];
  if (depth > 5) throw new Error('För många hoppvärdar i rad.');
  return host.jump.split(',').flatMap((part, i) => {
    // Den som ärver får gruppens inloggning även som hoppvärd
    const named = (n) => hosts.data.find((h) => h.name.toLowerCase() === n.toLowerCase() && h.id !== host.id && h.protocol !== 'rdp');
    const j = parseJump(part);
    let alias = named(part.trim()) || (j && named(j.host));
    if (!alias && !j) throw new Error(`Hoppvärden "${part}" går inte att tolka.`);
    if (alias) {
      checkSupported(alias);
      alias = withLogin(alias, logins.data);
      const before = i === 0 ? resolveHops(alias, depth + 1) : [];
      const port = /:\d+$/.test(part.trim()) && j ? j.port : alias.port;
      const user = j?.user || alias.user;
      // Annan användare eller port än i listan: använd inte maskinens sparade lösenord
      if (user !== alias.user || port !== alias.port) alias = { ...alias, id: undefined, pwId: null, loginFrom: undefined, user, port };
      return [...before, alias];
    }
    return [{ ...j, user: j.user || host.user, name: j.host, key: host.key }];
  });
}

/** Maskiner som går genom en hoppvärd pekar ut den med namnet, så de ska följa med när den byter namn. */
function renameJump(jumpHost, name) {
  const was = jumpHost.name.toLowerCase();
  if (was === name.toLowerCase() || jumpHost.protocol === 'rdp' || name.includes(',')) return;
  if (hosts.data.some((h) => h !== jumpHost && h.protocol !== 'rdp' && h.name.toLowerCase() === was)) return; // namnet finns kvar
  for (const h of hosts.data) {
    if (!h.jump || h === jumpHost) continue;
    h.jump = h.jump.split(',').map((part) => {
      const text = part.trim();
      if (text.toLowerCase() === was) return name;
      const m = /^(.+@)?(.+?)(:\d+)?$/.exec(text);
      return m && m[2].toLowerCase() === was && /^[^\s@:]+$/.test(name) ? `${m[1] || ''}${name}${m[3] || ''}` : text;
    }).join(',');
  }
}

function checkSupported(h) {
  if (h.unsupported?.length) throw new Error(`${h.name} använder ${h.unsupported.join(', ')}, som inte stöds. Redigera och spara maskinen för att ansluta direkt i stället.`);
}

// ---------- IPC ----------
async function installUpdate() {
  const file = await downloadUpdate(updateConfig, pendingUpdate, fs.mkdtempSync(path.join(app.getPath('temp'), 'kogerconnect-')), webNet.fetch);
  await new Promise((resolve, reject) => {
    const child = spawn(file, ['/S', '/UPDATE'], { detached: true, stdio: 'ignore' });
    child.once('error', () => reject(new Error('Installationen kunde inte startas.')));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
  app.quit();
}

let pfxFiles = { key: null, certs: [] };
let copiedSecret = null;
let secretTimer;
/** Tömmer urklippet om det skapade lösenordet ligger kvar där. Urklippet läses asynkront. */
async function clearSecret() {
  const secret = copiedSecret;
  copiedSecret = null;
  if (secret !== null && await clipboard.readText() === secret) clipboard.clear();
}

// ---------- Utloggning i Windows ----------
let listed = null;
const helperPath = () => path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', '.tools'), 'KogerConnect-sessioner.exe');

/** Servern, kontot som ska loggas ut, och inloggningen mot servern. En öppen session använder samma konto som den loggade in med. */
async function signOutTarget(id, hostId) {
  if (!isWin) throw new Error('Det går bara från Windows.');
  const saved = hosts.data.find((h) => h.id === hostId);
  if (!saved || saved.protocol !== 'rdp') throw new Error('Maskinen finns inte längre.');
  checkSupported(saved);
  const host = withLogin(saved, logins.data);
  const open = id ? await sessions.get(id)?.login : null;
  if (open) return { host, account: { user: open.username, domain: open.domain }, login: { user: open.username, domain: open.domain, password: open.password } };
  // Lösenordet skickas bara till en server som användaren redan har godkänt
  if (!known.data[`rdp:${host.host.toLowerCase()}:${host.port}`]) throw new Error('Anslut till maskinen en gång först, så att servern är godkänd.');
  if (!host.user) return { host, account: { user: os.userInfo().username, domain: process.env.USERDOMAIN || '' }, login: null };
  const password = secrets.get(host.pwId !== undefined ? host.pwId : `pw:${host.id}`);
  return { host, account: { user: host.user, domain: host.domain }, login: password ? { user: host.user, domain: host.domain || '', password } : null };
}

// ---------- Filer ----------
function filesOf(id) {
  const s = sessions.get(id);
  if (!s?.openSftp) throw new Error('Rutan är inte ansluten.');
  s.files ??= new RemoteFiles(() => s.openSftp());
  return s.files;
}

function progressTo(id) {
  let next = 0;
  return (name, done, total) => {
    if (Date.now() < next) return;
    next = Date.now() + 100;
    send('files:progress', id, { name: path.posix.basename(name), done, total });
  };
}

async function askReplace(names) {
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning', buttons: ['Ersätt', 'Avbryt'], defaultId: 1, cancelId: 1, noLink: true, title: 'Finns redan på servern',
    message: names.length === 1 ? `${names[0]} finns redan på servern.` : `${names.length} av filerna finns redan på servern.`,
    detail: `${names.length > 1 ? `${names.slice(0, 10).join('\n')}${names.length > 10 ? '\n…' : ''}\n\n` : ''}Filer med samma namn ersätts. Det går inte att ångra.`,
  });
  return response === 0;
}

let dragDir = null;
const paths = (list) => {
  if (!Array.isArray(list) || !list.length || list.length > 5000) throw new Error('Inga filer att överföra.');
  return list.map(String);
};

function showScan(sources, candidates, reader) {
  lastScan = mergeCandidates(candidates, hosts.data);
  lastReader = reader;
  return { sources, groups: lastScan, canEncrypt: canEncrypt(), passwords: candidates.some((c) => c.secret !== undefined) ? (reader.canReadPasswords ? 'ok' : 'locked') : null };
}

/** Kontrollerar gruppens inloggning innan något ändras. Ger null när gruppen inte ska ha någon egen. */
function checkLogin(form) {
  const clean = cleanLogin(form);
  const password = String(form.password ?? '').slice(0, 1000);
  if (!clean.user) {
    if (password) throw new Error('Fyll i användaren också.');
    return null;
  }
  if (password && !canEncrypt()) throw new Error('Datorns nyckelring är inte tillgänglig, så lösenordet kan inte sparas.');
  return { ...clean, password };
}

function saveLogin(groupPath, login, forget) {
  const old = logins.data.find((g) => g.path === groupPath);
  if (!login) {
    if (!old) return;
    logins.data = logins.data.filter((g) => g !== old);
    logins.save();
    secrets.remove(`grp:${old.id}`);
    return;
  }
  const g = old || { id: randomUUID(), path: groupPath };
  // Ett lösenord hör ihop med sin användare
  if (old && (forget || old.user !== login.user || old.domain !== login.domain)) secrets.remove(`grp:${g.id}`);
  Object.assign(g, { user: login.user, domain: login.domain });
  if (!old) logins.data.push(g);
  logins.save();
  if (login.password) secrets.set(`grp:${g.id}`, login.password);
}

/** Låter maskinerna i en grupp, och i grupperna under, ärva. Deras egen användare och eget lösenord tas bort. */
function startInherit(groupPath, kind) {
  let count = 0;
  for (const h of hosts.data) {
    const type = h.protocol === 'rdp' ? 'rdp' : 'ssh';
    if (h.inherit || !inside(h.group || '', groupPath) || (kind !== 'all' && kind !== type)) continue;
    Object.assign(h, { inherit: true, user: '' }, type === 'rdp' ? { domain: '' } : {});
    secrets.remove(`pw:${h.id}`);
    count++;
  }
  return count;
}

// Grupper som är produktion, och undergrupper som uttryckligen inte är det
const markedGroups = (key = 'marked') => (Array.isArray(settings.data[key]) ? settings.data[key] : []);

const handlers = {
  'files:list': (id, dir) => filesOf(id).list(dir === null ? null : String(dir)),
  'files:mkdir': (id, dir, name) => filesOf(id).mkdir(String(dir), name),
  'files:rename': (id, from, name) => filesOf(id).rename(String(from), name),
  'files:delete': (id, p) => filesOf(id).remove(String(p)),
  'files:cancel': (id) => filesOf(id).cancel(),
  'files:download': async (id, items, dest) => {
    const { count, skipped } = await filesOf(id).download(paths(items), checkLocal(dest), progressTo(id));
    return { count, skipped };
  },
  'files:send': (id, dir, items) => filesOf(id).upload(paths(items).map(checkLocal), String(dir), progressTo(id), askReplace),
  // Hämtar till en tillfällig mapp och lämnar sedan över dragningen till Windows
  'files:dragout': async (id, items) => {
    dragDir ??= fs.mkdtempSync(path.join(app.getPath('temp'), 'kogerconnect-dra-'));
    const { roots } = await filesOf(id).download(paths(items), fs.mkdtempSync(path.join(dragDir, 'd')), progressTo(id));
    if (!roots.length) throw new Error('Det fanns inget att hämta.');
    const icon = await app.getFileIcon(roots[0]).catch(() => null);
    win.webContents.startDrag({ file: roots[0], files: roots, icon: icon && !icon.isEmpty() ? icon : path.join(__dirname, '..', 'assets', isWin ? 'icon.ico' : 'icon.png') });
  },
  'local:list': async (dir) => {
    if (dir === '') return places([['Skrivbord', 'desktop'], ['Hämtade filer', 'downloads'], ['Dokument', 'documents']].map(([name, p]) => ({ name, path: app.getPath(p) })).filter((p) => !isWin || /^[a-z]:/i.test(p.path)));
    const known = dir === null && typeof settings.data.localDir === 'string' ? settings.data.localDir : null;
    const list = await (known ? listLocal(known).catch(() => listLocal(app.getPath('downloads'))) : listLocal(dir ?? app.getPath('downloads')));
    if (settings.data.localDir !== list.path) { settings.data = { ...settings.data, localDir: list.path }; settings.save(); }
    return list;
  },
  'files:pick': async (id, dir, folder) => {
    const files = filesOf(id);
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: folder ? 'Välj mapp att skicka' : 'Välj filer att skicka', buttonLabel: 'Skicka', properties: [folder ? 'openDirectory' : 'openFile', 'multiSelections'],
    });
    return canceled ? null : files.upload(filePaths, String(dir), progressTo(id), askReplace);
  },
  // Anropas bara av preload, som tar sökvägarna från filer som användaren själv har släppt i fönstret.
  'files:drop': (id, dir, paths) => filesOf(id).upload(paths, String(dir), progressTo(id), askReplace),

  'commands:list': () => commands.data,
  'commands:save': (c) => {
    const clean = cleanCommand(c);
    const old = commands.data.find((x) => x.id === c.id);
    if (old) Object.assign(old, clean); else commands.data.push({ id: randomUUID(), ...clean });
    commands.save();
  },
  'commands:delete': (id) => { commands.data = commands.data.filter((c) => c.id !== id); commands.save(); },

  'backup:save': async () => {
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Säkerhetskopiera maskinlistan', defaultPath: path.join(app.getPath('documents'), 'KogerConnect-kopia.json'), filters: [{ name: 'Säkerhetskopia', extensions: ['json'] }],
    });
    if (canceled || !filePath) return null;
    fs.writeFileSync(filePath, makeBackup(hosts.data, commands.data, markedGroups(), logins.data, markedGroups('unmarked')));
    return { count: hosts.data.length, lostKeys: hosts.data.filter((h) => h.key?.kind === 'stored').length };
  },
  // ids är maskinerna som ska med, eller null för alla
  'export:ssh': async (ids) => {
    const { text, ...r } = makeSshConfig(hosts.data, logins.data, Array.isArray(ids) ? ids : null);
    if (!r.count) return { ...r, file: null };
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Exportera till SSH-config', defaultPath: path.join(app.getPath('documents'), FILE), filters: [{ name: 'SSH-config', extensions: ['conf'] }, { name: 'Alla filer', extensions: ['*'] }],
    });
    if (canceled || !filePath) return null;
    // Den vanliga config-filen får aldrig skrivas över av misstag
    const old = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
    if (old.trim() && !old.startsWith(HEADER)) throw new Error('Filen innehåller något annat än en tidigare export och ändrades inte. Välj ett annat namn.');
    fs.writeFileSync(filePath, text, { mode: 0o600 });
    return { ...r, file: filePath, copy: isWin ? wslCopy(filePath) : null };
  },
  'backup:load': async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, { title: 'Läs in säkerhetskopia', filters: [{ name: 'Säkerhetskopia', extensions: ['json'] }], properties: ['openFile'] });
    if (canceled) return null;
    if (fs.statSync(filePaths[0]).size > 10e6) throw new Error('Filen är för stor.');
    const b = readBackup(fs.readFileSync(filePaths[0], 'utf8'), hosts.data, commands.data);
    if (!b.hosts.length && !b.commands.length) return { hosts: 0, commands: 0, known: b.known, bad: b.bad };
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', buttons: ['Läs in', 'Avbryt'], defaultId: 0, cancelId: 1, noLink: true, title: 'Läs in säkerhetskopia',
      message: `Lägga till ${b.hosts.length} maskiner och ${b.commands.length} sparade kommandon?`,
      detail: 'Det du redan har ändras inte. Läs bara in kopior som du litar på.',
    });
    if (response !== 0) return null;
    hosts.data.push(...b.hosts.map((h) => ({ id: randomUUID(), ...h })));
    commands.data.push(...b.commands.map((c) => ({ id: randomUUID(), ...c })));
    settings.data = { ...settings.data, marked: [...new Set([...markedGroups(), ...b.marked.filter((g) => !markedGroups('unmarked').includes(g))])], unmarked: [...new Set([...markedGroups('unmarked'), ...b.unmarked.filter((g) => !markedGroups().includes(g) && !b.marked.includes(g))])] };
    logins.data.push(...b.logins.filter((l) => !logins.data.some((g) => g.path === l.path)).map((l) => ({ id: randomUUID(), ...l })));
    hosts.save();
    logins.save();
    commands.save();
    settings.save();
    return { hosts: b.hosts.length, commands: b.commands.length, known: b.known, bad: b.bad };
  },

  // login är det som maskinen ansluter med när den ärver
  'hosts:list': () => hosts.data.map((h) => {
    const g = h.inherit ? findLogin(logins.data, h.group) : null;
    return { ...h, hasPassword: `pw:${h.id}` in secretFile.data, login: h.inherit ? { user: g?.user || '', domain: g?.domain || '' } : undefined };
  }),
  'hosts:save': (h) => {
    const clean = cleanHost(h);
    const old = hosts.data.find((x) => x.id === h.id);
    const keyPath = str(h.keyPath, 1000);
    // En kopia av en maskin behåller nyckeln, även en som ligger i WSL eller i appen
    const keyFrom = old || hosts.data.find((x) => x.id === h.copyOf);
    const oldPath = keyFrom?.key?.path || '';
    const key = keyPath === oldPath ? keyFrom?.key || null : keyPath ? { kind: 'file', path: keyPath } : null;
    if (old && !sameLogin(old, clean)) secrets.remove(`pw:${old.id}`);
    if (old) renameJump(old, clean.name);
    // Fält som bara den andra typen har nollställs, annars går det inte att byta från RDP till SSH
    if (old) Object.assign(old, { inherit: undefined, env: undefined, protocol: undefined, domain: undefined, screen: undefined, clipboard: undefined }, clean, { key, unsupported: [] });
    else hosts.data.push({ id: randomUUID(), fav: false, source: 'Egen', ...clean, key });
    if (h.forgetPassword && old) secrets.remove(`pw:${old.id}`);
    hosts.save();
    pruneKeys();
  },
  // Märker flera maskiner: { id: 'prod', 'test' eller '' för gruppens }
  'hosts:env': (changes) => {
    for (const h of hosts.data) if (Object.hasOwn(changes, h.id)) h.env = ENVS.includes(changes[h.id]) ? changes[h.id] : undefined;
    hosts.save();
  },
  'hosts:fav': (id) => {
    const h = hosts.data.find((x) => x.id === id);
    if (h) { h.fav = !h.fav; hosts.save(); }
  },
  'hosts:delete': (id) => {
    hosts.data = hosts.data.filter((h) => h.id !== id);
    secrets.remove(`pw:${id}`);
    hosts.save();
    pruneKeys();
  },
  // changes flyttar enskilda maskiner. edit gäller en grupp: { from, to, env, login: { user, password, forget }, inherit }
  // from saknas för en ny grupp, to saknas när gruppen tas bort, och båda är '' för översta nivån.
  'hosts:groups': (changes, edit) => {
    let count = 0;
    if (edit) {
      const from = edit.from === null || edit.from === undefined ? null : String(edit.from);
      const to = edit.to === null || edit.to === undefined ? null : String(edit.to).trim();
      const paths = [...hosts.data.map((h) => h.group || ''), ...logins.data.map((g) => g.path), ...markedGroups(), ...markedGroups('unmarked')];
      if (to !== null && to.length > 100) throw new Error('Namnet är för långt.');
      if (from && to && paths.some((p) => moved(p, from, to).length > 100)) throw new Error('Namnet är för långt för grupperna under.');
      if (from && to && from !== to && logins.data.some((g) => inside(g.path, to) && !inside(g.path, from))) throw new Error(`Gruppen ${to} finns redan.`);
      const login = edit.login ? checkLogin(edit.login) : undefined;
      const kind = ['ssh', 'rdp', 'all'].includes(edit.inherit) ? edit.inherit : null;
      if (kind && !login && !findLogin(logins.data.filter((g) => login === undefined || g.path !== from), to || '')) throw new Error('Fyll i en inloggning att ärva.');

      if (to !== '') {
        const next = (key, env) => {
          const left = [...new Set(markedGroups(key).filter((g) => g !== from && g !== to).map((g) => moved(g, from, to)))];
          return to && edit.env === env ? [...left, to] : left;
        };
        settings.data = { ...settings.data, marked: next('marked', 'prod'), unmarked: next('unmarked', 'test') };
        settings.save();
      }
      if (from && to && from !== to) {
        for (const h of hosts.data) h.group = moved(h.group || '', from, to);
        for (const g of logins.data) g.path = moved(g.path, from, to);
        logins.save();
      }
      for (const h of hosts.data) if (Object.hasOwn(changes, h.id)) h.group = str(changes[h.id], 100);
      if (to === null) saveLogin(from, null);
      else if (login !== undefined) saveLogin(to, login, edit.login.forget === true);
      if (kind) count = startInherit(to, kind);
    } else for (const h of hosts.data) if (Object.hasOwn(changes, h.id)) h.group = str(changes[h.id], 100);
    hosts.save();
    return count;
  },
  'import:scan': async () => {
    const { sources, candidates, reader } = await scanAll();
    return showScan(sources, candidates, reader);
  },
  // Utan argument väljer användaren filer. Med huvudlösenord läses samma filer igen.
  'import:file': async (master) => {
    if (master === undefined) {
      const { canceled, filePaths } = await dialog.showOpenDialog(win, {
        title: 'Välj fil att importera', properties: ['openFile', 'multiSelections', 'dontAddToRecent'],
        filters: [{ name: 'mRemoteNG och RDP-filer', extensions: ['xml', 'rdp'] }, { name: 'Alla filer', extensions: ['*'] }],
      });
      if (canceled) return null;
      importFiles = filePaths.slice(0, 500);
    }
    if (!importFiles) return null;
    const sources = [];
    const candidates = [];
    let reader = null;
    for (const f of importFiles) {
      const name = path.basename(f);
      if (fs.statSync(f).size > MREMOTE_MAX) throw new Error(`${name} är för stor.`);
      let r;
      try { r = parseImport(name, fs.readFileSync(f), master || undefined); } catch (e) {
        if (e.code !== 'MASTER') throw e;
        return { needMaster: true, wrong: !!master, optional: false };
      }
      if (r.reader && reader) throw new Error('Välj en mRemoteNG-fil i taget.');
      if (r.reader && master === undefined && !r.reader.canReadPasswords && r.hosts.some((h) => h.hasPassword)) return { needMaster: true, optional: true };
      reader ??= r.reader;
      sources.push({ name, count: r.hosts.length, error: null });
      candidates.push(...r.hosts);
    }
    return showScan(sources, candidates, reader);
  },
  'import:apply': async (picks, copyKeys, copyPasswords) => {
    let badPasswords = 0;
    const inheritedBefore = hosts.data.filter((h) => h.inherit).map((h) => h.group || '');
    const failed = new Set();
    const stored = new Map();
    let count = 0;
    for (const p of picks) {
      const g = lastScan[p.group];
      const v = g?.variants[p.variant];
      if (!v) continue;
      let key = v.key;
      if (key && copyKeys) {
        const ref = JSON.stringify(key);
        if (!stored.has(ref)) {
          try {
            const id = `key:${createHash('sha256').update(ref).digest('hex').slice(0, 24)}`;
            secrets.set(id, (await readKeyFile(key)).toString('base64'));
            stored.set(ref, { kind: 'stored', id, path: key.path });
          } catch { failed.add(key.path); stored.set(ref, key); }
        }
        key = stored.get(ref);
      }
      const fields = { name: v.name, host: v.host, port: v.port, user: v.user, jump: v.jump, key, source: v.source, unsupported: v.unsupported, inherit: undefined,
        protocol: v.protocol === 'rdp' ? 'rdp' : undefined, domain: v.domain || undefined, ...(v.clipboard === false ? { clipboard: false } : {}) };
      const old = hosts.data.find((h) => h.id === g.existingId);
      if (v.inherit && lastReader) {
        // Gruppens inloggning följer med första gången. En som redan finns i appen ändras inte.
        const group = old ? old.group || '' : v.group;
        const source = findLogin(lastReader.logins, v.group);
        let mine = findLogin(logins.data, group);
        const missing = inside(group, source.path) && (!mine || (mine.path !== source.path && inside(source.path, mine.path)));
        // Maskiner som redan ärver något annat ska inte byta inloggning av en import
        if (missing && !inheritedBefore.some((p) => inside(p, source.path))) {
          mine = { id: randomUUID(), path: source.path, user: source.user, domain: source.domain };
          logins.data.push(mine);
        }
        if (mine && mine.user === source.user && mine.domain === source.domain) {
          Object.assign(fields, { inherit: true, user: '', domain: undefined });
          const id = `grp:${mine.id}`;
          if (copyPasswords === true && source.secret !== undefined && !(id in secretFile.data)) {
            try { secrets.set(id, lastReader.readPassword(source.secret)); } catch { badPasswords++; }
          }
        }
      }
      if (old && !sameLogin(old, fields)) secrets.remove(`pw:${old.id}`);
      const target = old || { id: randomUUID(), fav: false, group: v.group || '' };
      Object.assign(target, fields);
      if (!old) hosts.data.push(target);
      if (copyPasswords === true && v.secret !== undefined && v.user && !fields.inherit) {
        try { secrets.set(`pw:${target.id}`, lastReader.readPassword(v.secret)); } catch { badPasswords++; }
      }
      count++;
    }
    logins.save();
    hosts.save();
    pruneKeys();
    lastReader = null;
    return { count, failedKeys: [...failed], badPasswords };
  },
  'status:check': async () => {
    const list = hosts.data.filter((h) => !h.jump);
    const check = (h) => new Promise((resolve) => {
      const s = net.connect({ host: h.host, port: h.port });
      const done = (up) => { s.destroy(); send('status', h.id, up); resolve(); };
      s.setTimeout(4000, () => done(false));
      s.once('connect', () => done(true));
      s.once('error', () => done(false));
    });
    const worker = async () => { while (list.length) await check(list.shift()); };
    await Promise.all(Array.from({ length: 6 }, worker));
  },
  'session:open': (id, hostId, cols, rows) => {
    if (!/^[0-9a-f-]{36}$/.test(id) || sessions.has(id)) throw new Error('Ogiltig session.');
    const host = hosts.data.find((h) => h.id === hostId);
    if (!host) throw new Error('Maskinen finns inte längre.');
    if (host.protocol === 'rdp') throw new Error('Maskinen använder RDP. Stäng rutan och öppna den igen.');
    checkSupported(host);
    const full = withLogin(host, logins.data);
    sessions.set(id, openSession(full, resolveHops(full), { cols, rows }, { ...deps, prompt: promptFor(id) }, {
      status: (t) => send('session:status', id, t),
      data: (d) => send('session:data', id, d),
      open: () => send('session:open', id),
      end: (m, loggedOut) => { sessions.get(id)?.files?.cancel(); sessions.delete(id); cancelPrompts(id); send('session:end', id, m, loggedOut); },
    }));
  },
  // Ger inloggningen till fönstret när servern är godkänd. Vid fel kommer i stället session:end.
  // Bara det som nyss listades går att logga ut, och aldrig någon annans session
  'rdp:sessions': async (id, hostId) => {
    const target = await signOutTarget(id, hostId);
    const found = winSession.mine(await winSession.list(helperPath(), target.host, target.login), target.account);
    listed = { hostId, target, found };
    return found.map((s) => ({ name: s.domain ? `${s.domain}\\${s.user}` : s.user, active: s.active, since: winSession.logonMs(s) }));
  },
  'rdp:logoff': async (hostId, n) => {
    const now = listed;
    listed = null;
    if (!now || now.hostId !== hostId || !Number.isInteger(n) || !now.found[n]) throw new Error('Listan över sessioner är gammal. Försök igen.');
    return winSession.logoff(helperPath(), now.target.host, now.target.login, now.found[n]);
  },
  'rdp:open': (id, hostId, retry) => {
    if (!/^[0-9a-f-]{36}$/.test(id) || sessions.has(id)) throw new Error('Ogiltig session.');
    const host = hosts.data.find((h) => h.id === hostId);
    if (!host) throw new Error('Maskinen finns inte längre.');
    if (host.protocol !== 'rdp') throw new Error('Maskinen använder inte längre RDP. Stäng rutan och öppna den igen.');
    checkSupported(host);
    const full = withLogin(host, logins.data);
    const s = openRdp(full, resolveHops(full), { ...deps, prompt: promptFor(id) }, {
      status: (t) => send('session:status', id, t),
      data: (d) => send('rdp:data', id, d),
      end: (m) => { sessions.delete(id); cancelPrompts(id); send('session:end', id, m, false); },
    }, retry === true);
    sessions.set(id, s);
    return s.login;
  },
  'settings:view': (v) => {
    settings.data = { ...settings.data, view: ['ssh', 'rdp'].includes(v) ? v : 'all' };
    settings.save();
  },
  'settings:folded': (list) => {
    settings.data = { ...settings.data, folded: (Array.isArray(list) ? list : []).slice(0, 1000).map((g) => str(g, 100)) };
    settings.save();
  },
  'settings:sizes': (s) => {
    const n = (v, min, max) => (Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : undefined);
    settings.data = { ...settings.data, sizes: { side: n(s.side, 200, 4000), files: n(s.files, 260, 4000), font: n(s.font, 8, 32), local: n(s.local, 12, 85) } };
    settings.save();
  },
  'settings:theme': (id, light) => {
    settings.data = { ...settings.data, theme: str(id, 30), light: light === true };
    settings.save();
    useTheme();
  },
  'app:info': () => ({ version, terms: terms.text(), theme: settings.data.theme, marked: markedGroups(), unmarked: markedGroups('unmarked'), folded: Array.isArray(settings.data.folded) ? settings.data.folded : [], canEncrypt: canEncrypt(),
    logins: logins.data.map((g) => ({ path: g.path, user: g.user, domain: g.domain, hasPassword: `grp:${g.id}` in secretFile.data })), view: settings.data.view || 'all', sizes: settings.data.sizes, portable, electron: process.versions.electron }),
  'update:check': async () => {
    const { manifest, ...info } = await checkUpdate(updateConfig, version, webNet.fetch);
    pendingUpdate = info.newer && !manual ? manifest : null;
    return { ...info, manual };
  },
  'update:page': () => shell.openExternal(updateConfig.page),
  'update:install': async () => {
    if (!pendingUpdate) throw new Error('Ingen uppdatering är vald.');
    if (installing) throw new Error('Uppdateringen hämtas redan.');
    installing = true;
    try {
      await installUpdate();
    } finally { installing = false; }
  },
  'clipboard:read': () => clipboard.readText(),
  'clipboard:write': (t) => clipboard.writeText(String(t)),
  // Ett skapat lösenord ligger inte kvar i urklipp längre än nödvändigt.
  'clipboard:secret': async (t) => {
    clearTimeout(secretTimer);
    copiedSecret = String(t);
    await clipboard.writeText(copiedSecret);
    secretTimer = setTimeout(() => clearSecret().catch(() => {}), 60000);
  },
  // Sökvägarna stannar här, så att sidan bara kan använda filer som användaren själv har valt.
  'pfx:files': async (what) => {
    if (what === 'key' || what === 'certs') {
      const { canceled, filePaths } = await dialog.showOpenDialog(win, {
        title: what === 'key' ? 'Välj privat nyckel' : 'Välj certifikat och eventuella mellanliggande certifikat',
        filters: [what === 'key' ? { name: 'Privat nyckel', extensions: ['key', 'pem', 'der'] } : { name: 'Certifikat', extensions: ['crt', 'cer', 'pem', 'der', 'p7b', 'p7c'] }, { name: 'Alla filer', extensions: ['*'] }],
        properties: what === 'key' ? ['openFile', 'dontAddToRecent'] : ['openFile', 'multiSelections', 'dontAddToRecent'],
      });
      if (!canceled) pfxFiles = { ...pfxFiles, [what]: what === 'key' ? filePaths[0] : filePaths };
    }
    return { key: pfxFiles.key && path.basename(pfxFiles.key), certs: pfxFiles.certs.map((f) => path.basename(f)) };
  },
  'pfx:create': async (o) => {
    if (!pfxFiles.key) throw new Error('Välj den privata nyckeln.');
    if (!pfxFiles.certs.length) throw new Error('Välj certifikatet.');
    const read = (f) => {
      try {
        if (fs.statSync(f).size < 1e6) return fs.readFileSync(f);
      } catch { throw new Error(`${path.basename(f)} kunde inte läsas.`); }
      throw new Error(`${path.basename(f)} är för stor för att vara en nyckel eller ett certifikat.`);
    };
    const { data, ...info } = await createPfx({ key: read(pfxFiles.key), certs: pfxFiles.certs.map(read), passphrase: String(o.passphrase || ''), password: o.password, legacy: o.legacy === true });
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Spara PFX-fil', defaultPath: pfxFiles.certs[0].replace(/\.[^.\\]*$/, '') + '.pfx', filters: [{ name: 'PFX', extensions: ['pfx', 'p12'] }], properties: ['dontAddToRecent'],
    });
    if (canceled || !filePath) return null;
    await savePair(filePath, data);
    pfxFiles = { key: null, certs: [] };
    return { file: filePath, ...info };
  },
  'cert:create': async (o) => {
    const first = safeName(parseNames(o.names)[0]).replace(/^_\./, 'wildcard.');
    const made = await createCertificate(o);
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Spara privat nyckel och certifikat', defaultPath: path.join(app.getPath('documents'), `${first}.key`),
      filters: [{ name: 'Privat nyckel', extensions: ['key'] }], properties: ['dontAddToRecent'],
    });
    if (canceled || !filePath) return null;
    const base = filePath.replace(/\.key$/i, '');
    const other = `${base}.${o.kind === 'csr' ? 'csr' : 'crt'}`;
    await savePair(`${base}.key`, made.key, other, made.text);
    pfxFiles = { key: `${base}.key`, certs: o.kind === 'self' ? [other] : [] };
    return { keyFile: `${base}.key`, file: other, text: made.text, names: made.names, until: made.until, fingerprint: made.fingerprint };
  },
  'key:create': async (o) => {
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Spara privat nyckel',
      defaultPath: path.join(app.getPath('home'), '.ssh', o.type === 'rsa' ? 'id_rsa' : 'id_ed25519'),
      properties: ['showHiddenFiles', 'dontAddToRecent'],
    });
    if (canceled || !filePath) return null;
    return { file: filePath, public: await createKey(filePath, o) };
  },
};

function registerIpc() {
  const trusted = (e) => win && e.sender === win.webContents;
  for (const [name, fn] of Object.entries(handlers)) {
    ipcMain.handle(name, async (e, ...args) => {
      if (!trusted(e)) return { error: 'Nekad.' };
      try { return { value: await fn(...args) }; } catch (err) { return { error: err.message }; }
    });
  }
  const on = (name, fn) => ipcMain.on(name, (e, ...args) => { if (trusted(e)) fn(...args); });
  on('session:write', (id, d) => sessions.get(id)?.write(d));
  on('session:resize', (id, cols, rows) => sessions.get(id)?.resize(cols, rows));
  on('session:ack', (id, n) => sessions.get(id)?.ack(n));
  on('rdp:data', (id, d) => sessions.get(id)?.login && sessions.get(id).write(d));
  on('rdp:ack', (id, n) => sessions.get(id)?.login && sessions.get(id).ack(n));
  on('rdp:ready', (id) => sessions.get(id)?.ready?.());
  on('window:full', (full) => { win.setFullScreen(full === true); });
  on('session:close', (id) => sessions.get(id)?.close());
  on('prompt:reply', (id, answer) => { prompts.get(id)?.resolve(answer); prompts.delete(id); });
}

// Titelrad och meny följer temat, och fönstret blinkar inte mörkt vid start med ett ljust.
const background = () => (settings.data.light ? '#f3f5f7' : '#1b2027');
function useTheme() {
  nativeTheme.themeSource = settings.data.light ? 'light' : 'dark';
  win?.setBackgroundColor(background());
}

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 760,
    minWidth: 720,
    minHeight: 420,
    backgroundColor: background(),
    title: 'KogerConnect',
    ...(isMac ? {} : { icon: path.join(__dirname, '..', 'assets', isWin ? 'icon.ico' : 'icon.png') }),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  // RDP behöver urklipp. Allt annat en sida kan be om nekas.
  const allowed = ['clipboard-read', 'clipboard-sanitized-write'];
  webSession.defaultSession.setPermissionRequestHandler((wc, p, done) => done(wc === win?.webContents && allowed.includes(p)));
  webSession.defaultSession.setPermissionCheckHandler((wc, p) => allowed.includes(p));
  const full = (on) => { if (!isMac) win.setMenuBarVisibility(!on); send('window:full', on); };
  win.on('enter-full-screen', () => full(true));
  win.on('leave-full-screen', () => full(false));
  win.on('closed', () => {
    for (const s of [...sessions.values()]) s.close();
    win = null;
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

// Sista skyddsnät: ett oväntat fel i en session ska inte stoppa de andra.
process.on('uncaughtException', (e) => console.error(e));

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => {
    const item = (label, action, accelerator) => ({ label, accelerator, registerAccelerator: false, click: () => send('menu', action) });
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      // Mac behöver de här menyerna för att Cmd+C, Cmd+V och Cmd+Q ska fungera
      ...(isMac ? [{ role: 'appMenu' }, { role: 'editMenu', label: 'Redigera' }] : []),
      { label: 'Arkiv', submenu: [item('Ny maskin …', 'add'), item('Importera maskiner …', 'import'), item('Exportera till SSH-config …', 'export'), { type: 'separator' }, item('Säkerhetskopiera maskinlistan …', 'backup'), item('Läs in säkerhetskopia …', 'restore'), { type: 'separator' }, { label: 'Avsluta', click: () => app.quit() }] },
      { label: 'Visa', submenu: [item('Nästa flik', 'next', 'Ctrl+Tab'), item('Förra fliken', 'previous', 'Ctrl+Shift+Tab'), { type: 'separator' }, item('Filer på servern', 'files'), item('Sök i terminalen', 'find'), { type: 'separator' }, item('Större text', 'bigger', 'CmdOrCtrl+Plus'), item('Mindre text', 'smaller', 'CmdOrCtrl+-'), item('Normal text', 'normal', 'CmdOrCtrl+0'), { type: 'separator' }, item('Tema …', 'theme')] },
      { label: 'Verktyg', submenu: [item('Sparade kommandon …', 'commands'), { type: 'separator' }, item('Skapa lösenord …', 'password'), item('Skapa SSH-nyckel …', 'key'), item('Skapa TLS-certifikat …', 'cert'), item('Skapa PFX-fil …', 'pfx')] },
      { label: 'Hjälp', submenu: [item('Sök efter uppdateringar …', 'update'), { type: 'separator' }, item('Användarvillkor', 'terms'), item('Om KogerConnect', 'about')] },
    ]));
    try {
      hosts = new JsonFile('hosts.json', []);
      known = new JsonFile('known-hosts.json', {});
      secretFile = new JsonFile('secrets.json', {});
      settings = new JsonFile('settings.json', {});
      commands = new JsonFile('commands.json', []);
      logins = new JsonFile('groups.json', []);
    } catch (e) {
      dialog.showErrorBox('KogerConnect kan inte starta', e.message);
      app.exit(1);
      return;
    }
    useTheme();
    try {
      if (!terms.accepted(settings, dialog)) { app.exit(0); return; }
    } catch (e) {
      dialog.showErrorBox('KogerConnect kan inte starta', e.message);
      app.exit(1);
      return;
    }
    registerIpc();
    createWindow();
    setTimeout(() => tidy(app.getPath('temp')).catch(() => {}), 30000).unref();
  });
  app.on('will-quit', (e) => {
    if (copiedSecret !== null) { // vänta tills lösenordet är borta, men aldrig länge
      e.preventDefault();
      Promise.race([clearSecret().catch(() => {}), new Promise((r) => { setTimeout(r, 1000); })]).then(() => app.quit());
      return;
    }
    if (dragDir) try { fs.rmSync(dragDir, { recursive: true, force: true }); } catch { /* en fil används än, datorn städar temp senare */ }
  });
  app.on('window-all-closed', () => app.quit());
}
