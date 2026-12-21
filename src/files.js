'use strict';
// Filöverföring över SFTP. Namnen kommer från servern och är inte att lita på: de får aldrig
// peka utanför vald mapp, och hämtade filer ersätter aldrig något som redan finns i datorn.
const fs = require('node:fs');
const path = require('node:path');
const { isWin } = require('./platform');

const MAX_LIST = 5000;
const MAX_FILES = 20000;
const MAX_DEPTH = 40;

const join = (dir, name) => (dir.endsWith('/') ? dir + name : `${dir}/${name}`);

/** Gör ett namn från servern till ett giltigt filnamn i den här datorn. */
function safeName(name, win = isWin) {
  if (!win) {
    const s = String(name).replace(/[/\x00-\x1f\x7f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '_');
    return s === '.' || s === '..' || !s ? '_' : s;
  }
  let n = String(name).replace(/[<>:"/\\|?*\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '_').slice(0, 200).replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(\..*)?$/i.test(n)) n = `_${n}`;
  return n || '_';
}

/** Ett ledigt namn i mappen: "fil.txt", "fil (2).txt" ... */
function freePath(dir, name) {
  const { name: base, ext } = path.parse(name);
  for (let i = 1; ; i++) {
    const p = path.join(dir, i === 1 ? name : `${base} (${i})${ext}`);
    if (!fs.existsSync(p) && !fs.existsSync(`${p}.part`)) return p;
  }
}

const ERRORS = { 2: 'Finns inte på servern.', 3: 'Du har inte behörighet till det på servern.', 4: 'Servern kunde inte utföra det.' };
const explain = (e) => {
  if (e.cancelled || e.ours) return e;
  if (e.code === 'ENOSPC') return new Error('Disken är full.');
  if (e.code === 'EACCES' || e.code === 'EPERM') return new Error('Datorn nekade åtkomst till filen eller mappen.');
  return new Error(ERRORS[e.code] || 'Filöverföringen avbröts.');
};
const problem = (text) => Object.assign(new Error(text), { ours: true });

/** Löftesvarianter av de sftp-anrop som används. Alla avbryts om signalen ges. */
function wrap(sftp, signal) {
  const call = (fn, ...args) => new Promise((resolve, reject) => {
    const stop = () => reject(Object.assign(new Error('Avbrutet.'), { cancelled: true }));
    if (signal?.aborted) { stop(); return; }
    signal?.addEventListener('abort', stop, { once: true });
    const done = (e, v) => { signal?.removeEventListener('abort', stop); if (e) reject(e); else resolve(v); };
    try { sftp[fn](...args, done); } catch (e) { done(e); }
  });
  return call;
}

class RemoteFiles {
  /** openSftp ger en ny SFTP-kanal i den öppna SSH-anslutningen. */
  constructor(openSftp) {
    this.openSftp = openSftp;
    this.sftp = null;
    this.transfer = null;
  }

  async call(fn, ...args) {
    this.sftp ??= this.openSftp().then((s) => {
      s.on('error', () => {});
      s.on('close', () => { this.sftp = null; });
      return s;
    }, (e) => { this.sftp = null; throw e; });
    let sftp;
    try { sftp = await this.sftp; } catch { throw new Error('Servern tillåter inte filöverföring (SFTP).'); }
    try { return await wrap(sftp)(fn, ...args); } catch (e) { throw explain(e); }
  }

  async list(dir) {
    const full = await this.call('realpath', dir || '.');
    const all = (await this.call('readdir', full)).filter((e) => e.filename !== '.' && e.filename !== '..' && !e.filename.includes('/'));
    const entries = await Promise.all(all.slice(0, MAX_LIST).map(async (e) => {
      const p = join(full, e.filename);
      const link = e.attrs.isSymbolicLink();
      let { attrs } = e;
      if (link) attrs = await this.call('stat', p).catch(() => attrs);
      return { name: e.filename, path: p, dir: attrs.isDirectory(), link, size: attrs.size, mtime: attrs.mtime };
    }));
    return { path: full, parent: full === '/' ? null : path.posix.dirname(full), entries, hidden: all.length - entries.length };
  }

  async mkdir(dir, name) { await this.call('mkdir', join(dir, this.checkName(name))); }

  async rename(from, name) {
    const to = join(path.posix.dirname(from), this.checkName(name));
    if (await this.call('lstat', to).then(() => true, () => false)) throw new Error(`${name} finns redan.`);
    await this.call('rename', from, to);
  }

  async remove(p) {
    const st = await this.call('lstat', p);
    if (!st.isDirectory()) { await this.call('unlink', p); return; }
    if ((await this.call('readdir', p)).some((e) => e.filename !== '.' && e.filename !== '..')) throw new Error('Mappen är inte tom. Ta bort innehållet först.');
    await this.call('rmdir', p);
  }

  checkName(name) {
    const n = String(name ?? '').trim();
    if (!n || n === '.' || n === '..' || /[/\x00-\x1f]/.test(n) || n.length > 255) throw new Error('Namnet går inte att använda.');
    return n;
  }

  cancel() { this.transfer?.abort(); }

  /** Kör en överföring i en egen kanal, så att den går att avbryta utan att störa sessionen. */
  async run(work) {
    if (this.transfer) throw new Error('En överföring pågår redan. Vänta eller avbryt den.');
    const ctl = this.transfer = new AbortController();
    let sftp;
    try {
      try { sftp = await this.openSftp(); } catch { throw problem('Servern tillåter inte filöverföring (SFTP).'); }
      sftp.on('error', () => ctl.abort());
      sftp.on('close', () => ctl.abort());
      return await work(wrap(sftp, ctl.signal), sftp);
    } catch (e) { throw explain(e); } finally {
      this.transfer = null;
      sftp?.end();
    }
  }

  /** Hämtar filer och mappar till en mapp i datorn. Länkar inuti mappar hoppas över. */
  download(items, dest, progress) {
    return this.run(async (call) => {
      const plan = [];
      const dirs = [];
      let total = 0;
      let skipped = 0;
      const walk = async (remote, local, depth) => {
        if (depth > MAX_DEPTH || dirs.length >= MAX_FILES) throw problem('Mappen har för många nivåer eller undermappar.');
        dirs.push(local);
        const taken = new Set();
        for (const e of await call('readdir', remote)) {
          if (e.filename === '.' || e.filename === '..') continue;
          if (e.filename.includes('/') || !(e.attrs.isDirectory() || e.attrs.isFile())) { skipped++; continue; }
          let name = safeName(e.filename);
          for (let i = 2; taken.has(name.toLowerCase()); i++) name = safeName(`${i}_${e.filename}`);
          taken.add(name.toLowerCase());
          if (e.attrs.isDirectory()) await walk(join(remote, e.filename), path.join(local, name), depth + 1);
          else add(join(remote, e.filename), path.join(local, name), e.attrs.size);
        }
      };
      const add = (remote, local, size) => {
        if (plan.length >= MAX_FILES) throw problem(`Mappen har fler än ${MAX_FILES} filer.`);
        plan.push({ remote, local, size });
        total += size;
      };
      const roots = new Set();
      const top = [];
      for (const remote of items) {
        const st = await call('stat', remote);
        const name = safeName(path.posix.basename(remote));
        let local = freePath(dest, name);
        for (let i = 2; roots.has(local.toLowerCase()); i++) local = freePath(dest, `${i}_${name}`);
        roots.add(local.toLowerCase());
        top.push(local);
        if (st.isDirectory()) await walk(remote, local, 0);
        else if (st.isFile()) add(remote, local, st.size);
        else skipped++;
      }
      for (const d of dirs) fs.mkdirSync(d, { recursive: true });
      let before = 0;
      for (const f of plan) {
        const part = `${f.local}.part`;
        progress(f.remote, before, total);
        try {
          fs.closeSync(fs.openSync(part, 'wx'));
          await call('fastGet', f.remote, part, { step: (n) => progress(f.remote, before + n, total) });
          if (fs.existsSync(f.local)) throw problem('En fil med samma namn skapades under tiden.');
          fs.renameSync(part, f.local);
        } catch (e) {
          fs.promises.rm(part, { force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
          throw e;
        }
        before += f.size;
      }
      return { count: plan.length, skipped, roots: [...top].filter((p) => fs.existsSync(p)) };
    });
  }

  /** Skickar filer och mappar till en mapp på servern. confirm(namn) frågas innan något ersätts. */
  upload(items, dir, progress, confirm) {
    return this.run(async (call) => {
      const plan = [];
      const dirs = [];
      let total = 0;
      let skipped = 0;
      const walk = (local, remote, depth) => {
        if (depth > MAX_DEPTH || dirs.length >= MAX_FILES) throw problem('Mappen har för många nivåer eller undermappar.');
        const st = fs.lstatSync(local);
        if (st.isDirectory()) {
          dirs.push(remote);
          for (const n of fs.readdirSync(local)) walk(path.join(local, n), join(remote, n), depth + 1);
        } else if (st.isFile()) {
          if (plan.length >= MAX_FILES) throw problem(`Mappen har fler än ${MAX_FILES} filer.`);
          plan.push({ local, remote, size: st.size });
          total += st.size;
        } else skipped++;
      };
      const exists = [];
      for (const local of items) {
        const name = path.basename(local);
        if (!name) throw problem('Välj filer eller mappar, inte en hel disk.');
        walk(local, join(dir, name), 0);
        if (await call('lstat', join(dir, name)).then(() => true, (e) => { if (e.cancelled) throw e; return false; })) exists.push(name);
      }
      if (exists.length && !await confirm(exists)) return { count: 0, skipped: 0, declined: true };
      for (const d of dirs) {
        const st = await call('stat', d).catch((e) => { if (e.cancelled) throw e; return null; });
        if (!st) await call('mkdir', d);
        else if (!st.isDirectory()) throw problem(`${path.posix.basename(d)} är en fil på servern, inte en mapp.`);
      }
      let before = 0;
      for (const f of plan) {
        progress(f.remote, before, total);
        await call('fastPut', f.local, f.remote, { step: (n) => progress(f.remote, before + n, total) });
        before += f.size;
      }
      return { count: plan.length, skipped };
    });
  }
}

module.exports = { RemoteFiles, safeName };
