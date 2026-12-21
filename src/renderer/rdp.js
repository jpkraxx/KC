'use strict';
/* global $, el, api, toast, sessions, active, activate, ended, renderTab, makePane, closeSession */
/* exported openRdp, connectRdp, rdpEnded, signOut */
// RDP-rutor. IronRDP ritar i en egen komponent och talar med servern genom huvudprocessen.

// ---------- Förbindelsen ----------
// IronRDP vill ha en WebSocket. Den här går genom appens interna kanal, så ingen port öppnas i datorn.
const pipes = new Map();
class Pipe extends EventTarget {
  constructor(url) {
    super();
    Object.assign(this, { url, readyState: 0, binaryType: 'arraybuffer', bufferedAmount: 0, protocol: '', extensions: '', queue: Promise.resolve() });
    this.id = new URL(url).pathname.slice(1);
    pipes.set(this.id, this);
    queueMicrotask(() => { if (this.readyState === 0) { this.readyState = 1; this.emit(new Event('open')); } });
  }

  emit(e) { this[`on${e.type}`]?.(e); this.dispatchEvent(e); }

  /** Biblioteket skickar Blob. Kön håller ordningen medan innehållet läses. */
  send(d) {
    const bytes = d instanceof Blob ? d.arrayBuffer().then((b) => new Uint8Array(b))
      : d instanceof ArrayBuffer ? new Uint8Array(d.slice(0)) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength).slice();
    this.queue = this.queue.then(() => bytes).then((b) => { if (this.readyState !== 3) api.send('rdp:data', this.id, b); });
  }

  receive(d) { this.emit(new MessageEvent('message', { data: d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) })); }

  close() {
    if (this.readyState > 1) return;
    this.readyState = 2;
    this.queue.then(() => api.send('session:close', this.id));
  }

  end() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    pipes.delete(this.id);
    this.emit(new CloseEvent('close', { wasClean: true, code: 1000 }));
  }
}
Object.assign(Pipe, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
window.WebSocket = Pipe;
api.on('rdp:data', (id, d) => {
  try { pipes.get(id)?.receive(d); } finally { api.send('rdp:ack', id, d.length); }
});

// Laddas först när den behövs, eftersom den är på flera megabyte.
let library = null;
function loadLibrary() {
  library ??= (async () => {
    await import('../../node_modules/@devolutions/iron-remote-desktop/iron-remote-desktop.js');
    const lib = await import('../../node_modules/@devolutions/iron-remote-desktop-rdp/iron-remote-desktop-rdp.js');
    await lib.init('ERROR');
    return lib;
  })().catch((e) => { library = null; throw e; });
  return library;
}

// ---------- Urklipp ----------
// Biblioteket läser urklipp tio gånger i sekunden för varje session. Här får bara den ruta man arbetar i
// läsa och skriva, så att ett kopierat lösenord inte skickas till alla servrar som råkar vara öppna.
const hasFocus = (t) => document.hasFocus() && !!t.view && document.activeElement === t.view;
const readClipboard = navigator.clipboard.read.bind(navigator.clipboard);
navigator.clipboard.read = async () => (sessions.some((t) => t.rdp && t.host.clipboard !== false && hasFocus(t)) ? readClipboard() : []);

/** Samma bibliotek, men urklipp väntar tills rutan har fokus. */
function backendFor(t, lib) {
  class Builder extends lib.Backend.SessionBuilder {
    remoteClipboardChangedCallback(fn) {
      return super.remoteClipboardChangedCallback((d) => { if (hasFocus(t)) fn(d); else t.clipIn = () => fn(d); });
    }

    async connect() {
      const s = await super.connect();
      const paste = s.onClipboardPaste.bind(s);
      s.onClipboardPaste = async (d) => {
        if (t.host.clipboard === false) return;
        if (hasFocus(t)) await paste(d); else t.clipOut = () => paste(d).catch(() => {});
      };
      t.remote = s;
      return s;
    }
  }
  return { ...lib.Backend, SessionBuilder: Builder };
}

function gotFocus(t) {
  for (const k of ['clipOut', 'clipIn']) {
    const fn = t[k];
    t[k] = null;
    if (t.live) fn?.();
  }
}

// ---------- Storlek ----------
const even = (n) => Math.floor(n / 2) * 2;
function wanted(t) {
  const fixed = /^(\d+)x(\d+)$/.exec(t.host.screen || '');
  if (fixed) return { width: Number(fixed[1]), height: Number(fixed[2]), scale: 100 };
  let r = t.box.getBoundingClientRect();
  if (r.width < 50 || r.height < 50) r = $('panes').getBoundingClientRect();
  const k = window.devicePixelRatio;
  const fit = (v) => even(Math.min(8192, Math.max(200, v * k)));
  return { width: fit(r.width), height: fit(r.height), scale: Math.min(500, Math.max(100, Math.round(k * 100))) };
}

function resized(t) {
  if (!t.live) return;
  const shown = t.box.clientWidth > 0;
  if (shown !== t.shown) {
    t.shown = shown;
    try { t.ui.invokeExtension(t.lib.displayUpdates(shown)); } catch { /* äldre servrar */ } // dolda flikar behöver ingen bild
  }
  if (!shown) return;
  t.ui.setScale(1);
  clearTimeout(t.sizeTimer);
  t.sizeTimer = setTimeout(() => {
    if (!t.live || t.host.screen || !t.box.clientWidth) return;
    const s = wanted(t);
    if (t.size && s.width === t.size.width && s.height === t.size.height && s.scale === t.size.scale) return;
    t.size = s;
    try { t.ui.resize(s.width, s.height, s.scale); } catch { /* bilden skalas i stället */ }
  }, 400);
}

/** Servern ska veta vilket tangentbord som används. Gissas av vad tangenterna ger. */
async function keyboard() {
  const map = await navigator.keyboard?.getLayoutMap?.().catch(() => null);
  const key = (c) => map?.get(c) || '';
  if (key('BracketLeft') === 'å') return { ö: 0x41d, ø: 0x414, æ: 0x406 }[key('Semicolon')] || 0;
  if (key('BracketLeft') === 'ü') return 0x407;
  if (key('KeyQ') === 'a') return 0x40c;
  if (key('BracketLeft') === '[') return key('Backslash') === '#' ? 0x809 : 0x409;
  return 0;
}

// ---------- Anslutning ----------
const WRONG = 'Fel användare eller lösenord.';
const REASONS = [
  [/c0000234/i, 'Kontot är låst.'], [/c0000071|c0000224/i, 'Lösenordet har gått ut och måste bytas.'], [/c0000072/i, 'Kontot är inaktiverat.'],
  [/c0000193/i, 'Kontot har gått ut.'], [/c000015b|c0000413/i, 'Kontot får inte logga in med fjärrskrivbord på servern.'],
  [/c000006e|c000006f|c0000070/i, 'Kontot har begränsningar som hindrar inloggningen, till exempel tid eller dator.'],
  [/logon_failure|wrong_password|c000006[ad]|returned no password/i, WRONG],
  [/rebooting/i, 'Servern startar om.'], [/shut(ting)? ?down/i, 'Servern stängs av.'],
  [/another (user|connection)|other ?connection/i, 'Någon annan anslöt till samma session.'],
  [/log ?off|logged off/i, 'Du är utloggad.'], [/idle/i, 'Sessionen stängdes efter en tid utan aktivitet.'],
];
const explainEnd = (text) => REASONS.find(([re]) => re.test(text))?.[1] || '';
const FAILED = { 1: WRONG, 2: 'Inloggningen misslyckades.', 3: 'Kontot får inte logga in med fjärrskrivbord på servern.', 6: 'Servern och appen kunde inte enas om säkerheten.' };

function dropView(t) {
  t.live = false;
  clearTimeout(t.sizeTimer);
  pipes.get(t.id)?.end();
  t.view?.remove();
  t.view = t.ui = t.remote = t.size = t.clipIn = t.clipOut = null;
  t.box.classList.remove('live');
}

function finish(t, id, message) {
  if (t.id !== id) return;
  api.send('session:close', id);
  if (full === t) setFull(null);
  dropView(t);
  if (t.leaving) { closeSession(t); return; } // utloggad på egen begäran, då behövs inte rutan
  ended(t, message);
}

/** Huvudprocessen har stängt förbindelsen. Biblioteket får säga sitt först, det vet ofta varför. */
function rdpEnded(t, message) {
  const { id } = t;
  t.lost = message;
  const pipe = pipes.get(id);
  if (!pipe) { finish(t, id, message); return; }
  pipe.end();
  setTimeout(() => finish(t, id, message), 3000);
}

async function connectRdp(t, retry = false, tries = 0) {
  const id = crypto.randomUUID();
  const mine = () => t.id === id && sessions.includes(t);
  t.id = id;
  t.ended = false;
  t.lost = null;
  t.leaving = false;
  t.pane.querySelector('.again')?.remove();
  renderTab(t.tab);
  t.term.write('Ansluter …');
  try {
    const [lib, creds] = await Promise.all([loadLibrary(), api.call('rdp:open', id, t.host.id, retry)]);
    if (!creds || !mine()) return; // felet kommer som session:end
    t.lib = lib;
    const view = document.createElement('iron-remote-desktop');
    t.view = view;
    for (const [k, v] of [['scale', 'fit'], ['verbose', 'false'], ['flexcenter', 'true']]) view.setAttribute(k, v);
    view.module = backendFor(t, lib);
    const ready = new Promise((r) => { view.addEventListener('ready', (e) => r(e.detail.irgUserInteraction), { once: true }); });
    t.box.append(view);
    const ui = await ready;
    if (!mine()) return;
    t.ui = ui;
    if (t.host.clipboard === false) ui.setEnableClipboard(false);
    const size = wanted(t);
    t.size = size;
    const layoutId = await keyboard();
    const config = ui.configBuilder().withDestination(`${t.host.host}:${t.host.port}`).withProxyAddress(`ws://rdp.invalid/${id}`).withAuthToken('intern')
      .withDesktopSize({ width: size.width, height: size.height });
    for (const x of [lib.credentialsCallback(() => creds), lib.displayControl(true), lib.desktopScaleFactor(size.scale), lib.keyboardLayout(layoutId)]) config.withExtension(x);
    const session = await ui.connect(config.build());
    creds.password = '';
    if (!mine()) return;
    api.send('rdp:ready', id);
    t.live = t.shown = true;
    t.box.classList.add('live');
    ui.setVisibility(true);
    resized(t);
    if (active === t && !$('dialog').open) t.term.focus();
    const end = (await session.run()).reason();
    finish(t, id, explainEnd(end) || t.lost || 'Sessionen är avslutad.');
  } catch (e) {
    if (!mine()) return;
    const kind = typeof e?.kind === 'function' ? e.kind() : -1;
    const detail = typeof e?.backtrace === 'function' ? e.backtrace() : String(e?.message || e);
    const why = explainEnd(detail) || FAILED[kind] || '';
    if (!t.live && tries < 2 && why === WRONG) {
      api.send('session:close', id);
      dropView(t);
      connectRdp(t, true, tries + 1);
      return;
    }
    finish(t, id, why || t.lost || (t.live ? 'Anslutningen bröts.' : `Anslutningen misslyckades. ${detail.split('\n')[0].slice(0, 200)}`));
  }
}

// ---------- Logga ut ----------
const KEY = { win: 0xe05b, enter: 0x1c, r: 0x13, l: 0x26, o: 0x18, g: 0x22, f: 0x21 };
const LEAVE_MS = 20000;
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** RDP kan bara koppla från. Utloggningen görs därför på servern: Kör (Windows+R), logoff, Enter. */
async function signOut(t) {
  const { id } = t;
  const here = () => t.live && t.id === id;
  const press = (...names) => {
    const { DeviceEvent, InputTransaction } = t.lib.Backend;
    const all = new InputTransaction();
    for (const n of names) all.addEvent(DeviceEvent.keyPressed(KEY[n]));
    for (const n of [...names].reverse()) all.addEvent(DeviceEvent.keyReleased(KEY[n]));
    t.remote.applyInputs(all);
  };
  if (!here() || t.leaving) return;
  t.leaving = true;
  try {
    t.remote.releaseAllInputs();
    press('win', 'r');
    await pause(1200); // rutan Kör ska hinna öppnas
    for (const c of 'logoff') { if (!here()) return; press(c); await pause(40); }
    await pause(200);
    if (!here()) return;
    press('enter');
    await pause(LEAVE_MS);
  } finally { if (here()) t.leaving = false; }
  if (here()) toast(`${t.host.name} är inte utloggad än. Titta i rutan, ett program kan vänta på svar.`);
}

// ---------- Rutan ----------
let full = null;
/** Helskärm för en ruta. null lämnar helskärm. */
function setFull(t) {
  if (full) { full.pane.classList.remove('full'); full.fullButton.textContent = 'Helskärm'; }
  full = t;
  if (t) { t.pane.classList.add('full'); t.fullButton.textContent = 'Lämna helskärm'; }
  document.body.classList.toggle('has-full', !!t);
  api.send('window:full', !!t);
}
api.on('window:full', (on) => { if (!on && full) setFull(null); });

function openRdp(host, insert) {
  const note = el('p', { role: 'status' });
  const box = el('div', { class: 'rdp' }, note);
  // Samma yttre form som en terminalruta, så att flikar, delning och fokus fungerar likadant.
  const t = { host, rdp: true, box, id: null, prompts: [], ended: false, typed: false, live: false, fit: { fit() {} } };
  const tool = (label, title, run) => el('button', { class: 'tool', title, onclick: () => { activate(t); run(); t.term.focus(); } }, label);
  const watch = new ResizeObserver(() => resized(t));
  t.term = {
    options: {},
    focus: () => (t.live ? t.view.focus() : (t.pane.querySelector('.again') || t.pane.querySelector('.tool')).focus()),
    write: (s) => {
      const text = String(s).replace(/\x1b\[[?!>]?[\d;]*[a-z]/gi, '').trim();
      if (text) note.textContent = text;
    },
    dispose: () => {
      if (full === t) setFull(null);
      watch.disconnect();
      try { if (t.live) t.ui.shutdown(); } catch { /* stängs ändå */ }
      dropView(t);
    },
  };
  t.fullButton = tool('Helskärm', 'Visa bara den här maskinen', () => setFull(full === t ? null : t));
  makePane(t, box, tool('Ctrl+Alt+Del', 'Skicka Ctrl+Alt+Del till servern', () => { if (t.live) t.ui.ctrlAltDel(); }),
    tool('Windows', 'Tryck på Windows-tangenten på servern', () => { if (t.live) t.ui.metaKey(); }), t.fullButton);
  t.pane.classList.add('is-rdp');
  watch.observe(box);
  box.addEventListener('focusin', () => gotFocus(t));
  // Tangenter som är nere när man lämnar rutan får inte fastna på servern.
  box.addEventListener('focusout', () => { try { t.remote?.releaseAllInputs(); } catch { /* redan stängd */ } });
  // Ett genomskinligt lager tar första klicket. Annars skulle rutan ta fokus så fort musen far över den.
  box.addEventListener('mousedown', (e) => {
    if (e.target !== box || !t.live) return;
    e.preventDefault();
    if (active !== t) activate(t);
    t.view.focus();
  });
  insert(t);
  activate(t);
  connectRdp(t);
}
