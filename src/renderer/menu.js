'use strict';
/* global $, el, api, guard, toast, showDialog, field, isMac, active, sessions, tabs, hosts, view, OTHER, FAV, SEP, leaves, layout, goTo, activate, newTab, detach, attach, closeSession, closeTabs, splitPane, openTab, openSession, connect, ended, paste, editHost, editGroup, editTop, importHosts, loadHosts, orderedGroups, renderHosts, foldAll, toggleFold, isFolded, finish, dropView, setFull, full, toggleFiles, openFind, showCommands, markHosts, envOf, exportSsh, signOut */
/* exported showMenu, tabMenu, paneMenu, terminalMenu, hostMenu, groupMenu, topMenu */
// Snabbmenyer. En rad är { text, run, key, off, danger }, och null är en avdelare.

let openMenu = null;

/** Visar en meny vid pekaren, eller vid elementet när den öppnas med tangentbordet. */
function showMenu(e, rows) {
  e.preventDefault();
  e.stopPropagation();
  openMenu?.close();
  const before = document.activeElement;
  const list = rows.filter((r, i, all) => r !== undefined && r !== false && !(r === null && (i === 0 || !all.slice(i + 1).some(Boolean))))
    .filter((r, i, all) => r !== null || (i > 0 && all[i - 1] !== null));
  if (!list.some(Boolean)) return;
  const close = (back = true) => {
    if (openMenu !== me) return;
    openMenu = null;
    box.remove();
    for (const [type, fn] of outside) window.removeEventListener(type, fn, true);
    if (back && before?.isConnected) before.focus();
  };
  const buttons = [];
  const box = el('div', { class: 'menu', role: 'menu', tabIndex: -1, oncontextmenu: (x) => { x.preventDefault(); x.stopPropagation(); }, onkeydown: (x) => {
    x.stopPropagation(); // kortkommandon och sessioner ska inte se tangenter som hör till menyn
    const at = buttons.indexOf(document.activeElement);
    const go = { ArrowDown: at + 1, ArrowUp: at < 0 ? buttons.length - 1 : at - 1, Home: 0, End: buttons.length - 1 }[x.key];
    if (go !== undefined) { x.preventDefault(); buttons[(go + buttons.length) % buttons.length]?.focus(); } else if (x.key === 'Escape' || x.key === 'Tab') { x.preventDefault(); close(); }
  } }, ...list.map((r) => {
    if (!r) return el('hr');
    const b = el('button', { type: 'button', role: 'menuitem', class: r.danger ? 'danger' : '', disabled: !!r.off, tabIndex: -1,
      onpointermove: () => { if (document.activeElement !== b) b.focus({ preventScroll: true }); },
      onclick: () => { close(); guard(r.run)(); } },
      el('span', {}, r.text), r.key ? el('kbd', {}, isMac ? r.key.replace('Ctrl+', 'Cmd+') : r.key) : null);
    if (!r.off) buttons.push(b);
    return b;
  }));
  const away = (x) => { if (!box.contains(x.target)) close(false); };
  const outside = [['pointerdown', away], ['wheel', away], ['blur', (x) => { if (x.target === window) close(); }], ['resize', () => close()]];
  const me = openMenu = { close };
  for (const [type, fn] of outside) window.addEventListener(type, fn, true);
  // En öppen dialog ligger överst, så menyn måste ligga i den för att synas
  ($('dialog').open ? $('dialog') : document.body).append(box);
  let [x, y] = [e.clientX, e.clientY];
  if (!x && !y) { const r = e.target.getBoundingClientRect(); [x, y] = [r.x + 12, r.bottom]; }
  box.style.left = `${Math.max(4, Math.min(x, window.innerWidth - box.offsetWidth - 4))}px`;
  box.style.top = `${Math.max(4, Math.min(y, window.innerHeight - box.offsetHeight - 4))}px`;
  box.focus({ preventScroll: true });
}

const copyText = async (text, what) => { await api.call('clipboard:write', text); toast(`${what} är ${what.endsWith('t') ? 'kopierat' : 'kopierad'}.`); };

// ---------- Sessioner ----------
/** Kopplar från men låter rutan stå kvar, så att det går att ansluta igen. */
function disconnect(t) {
  const { id } = t;
  if (!id) return;
  if (t.rdp) {
    try { if (t.live) t.ui.shutdown(); } catch { /* stängs ändå */ }
    finish(t, id, 'Frånkopplad.');
  } else {
    api.send('session:close', id);
    ended(t, 'Frånkopplad.');
  }
}

const isWindows = api.platform === 'win32';

/** Avslutar sessionen på servern. I SSH avslutas skalet när anslutningen stängs. */
async function logOut(list) {
  for (const t of list) if (!t.rdp && sessions.includes(t)) closeSession(t);
  const windows = list.filter((t) => t.rdp);
  if (windows.length) await logOutWindows(windows[0].host, windows);
}

/** Frågar servern vilka sessioner kontot har, låter användaren välja och loggar ut. Går det inte så finns Kör i rutan kvar. */
async function logOutWindows(host, list) {
  const live = () => list.filter((t) => t.live && sessions.includes(t));
  let found = null;
  let why = '';
  if (isWindows) {
    toast(`Frågar ${host.name} efter dina sessioner …`);
    try { found = await api.call('rdp:sessions', live()[0]?.id || null, host.id); } catch (e) { why = e.message; }
    if (found && !found.length) why = 'Servern visar ingen session för ditt konto.';
  }
  if (!found?.length) { await logOutByKeys(host, live(), why); return; }
  const pick = await chooseSession(host, found);
  if (pick === null || pick === undefined) return;
  const leaving = live();
  for (const t of leaving) t.leaving = true; // rutan stängs när servern avslutar den
  let result;
  try { result = await api.call('rdp:logoff', host.id, pick); } finally {
    setTimeout(() => { for (const t of leaving) if (t.live) t.leaving = false; }, result === 'done' ? 5000 : 0);
  }
  toast({ done: `Du är utloggad från ${host.name}.`, gone: `Sessionen på ${host.name} fanns inte längre.` }[result] || `${host.name} loggar ut, men är inte klar än. Ett program kan vänta på svar.`);
}

const LOSS = 'Programmen på servern stängs, och det som inte är sparat kan gå förlorat.';
const chooseSession = (host, found) => showDialog((close) => {
  const cancel = el('button', { type: 'button', onclick: () => close(null) }, 'Avbryt');
  setTimeout(() => cancel.focus());
  const text = (s) => `${s.name}, ${s.active ? 'aktiv' : 'frånkopplad'}, inloggad ${new Date(s.since).toLocaleString('sv-SE', { dateStyle: 'short', timeStyle: 'short' })}`;
  const first = Math.max(0, found.findIndex((s) => s.active));
  const choices = found.map((s, i) => el('input', { type: 'radio', name: 'session', checked: i === first }));
  return el('form', { onsubmit: (e) => { e.preventDefault(); close(choices.findIndex((c) => c.checked)); } }, el('h2', {}, `Logga ut från ${host.name}?`),
    ...(found.length === 1 ? [el('p', {}, text(found[0]))] : [el('p', {}, 'Ditt konto har flera sessioner på servern. Välj vilken som ska loggas ut.'), ...found.map((s, i) => el('label', { class: 'check' }, choices[i], text(s)))]),
    el('p', {}, LOSS), el('div', { class: 'buttons' }, cancel, el('button', { class: 'danger' }, 'Logga ut')));
});

async function logOutByKeys(host, live, why) {
  if (!live.length) {
    await showDialog((close) => el('div', {}, el('h2', {}, `${host.name} kunde inte loggas ut`), el('p', {}, why), el('p', {}, 'Anslut till maskinen och välj Logga ut igen, så kan appen göra det i rutan.'),
      el('div', { class: 'buttons' }, el('button', { type: 'button', class: 'primary', onclick: () => close(null) }, 'Stäng'))));
    return;
  }
  if (!await confirmBox(`Logga ut från ${host.name}?`, `${why ? `${why} ` : ''}Appen kan i stället öppna Kör i rutan och skriva logoff. Skärmen på servern får inte vara låst. ${LOSS}`, 'Logga ut', true)) return;
  for (const t of live) if (t.live && sessions.includes(t)) guard(signOut)(t);
}
const canLogOut = (t) => (t.rdp ? isWindows || !!t.live : !!t.id);
const logOutText = (list) => (list.some((t) => t.rdp) ? 'Logga ut …' : 'Logga ut');

function reconnect(t) {
  disconnect(t);
  return connect(t);
}

function ownTab(t) {
  detach(t);
  newTab(t);
  activate(t);
}

async function renameTab(tab) {
  const name = await showDialog((close) => {
    const input = el('input', { value: tab.title || tab.active.host.name, maxLength: 60, spellcheck: false });
    queueMicrotask(() => input.select());
    return el('form', { onsubmit: (e) => { e.preventDefault(); close({ title: input.value.trim() }); } }, el('h2', {}, 'Byt namn på fliken'), field('Namn (lämna tomt för maskinens namn)', input),
      el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => close(null) }, 'Avbryt'), el('button', { class: 'primary' }, 'Spara')));
  });
  if (!name) return;
  tab.title = name.title;
  layout();
}

/** Det som går att göra med en session, oavsett var man högerklickar. */
function sessionRows(t) {
  const here = (fn) => () => { if (!sessions.includes(t)) return undefined; activate(t); return fn(); };
  const saved = hosts.find((h) => h.id === t.host.id);
  return [
    { text: 'Anslut igen', run: () => reconnect(t) },
    { text: 'Koppla från', off: !t.id, run: () => disconnect(t) },
    { text: logOutText([t]), off: !canLogOut(t), run: () => logOut([t]) },
    { text: 'Öppna en till i ny flik', run: () => openTab(t.host) },
    null,
    { text: 'Dela bredvid …', key: 'Ctrl+Shift+D', run: here(() => splitPane('row')) },
    { text: 'Dela under …', key: 'Ctrl+Shift+E', run: here(() => splitPane('col')) },
    leaves(t.tab.root).length > 1 && { text: 'Flytta rutan till egen flik', run: () => ownTab(t) },
    null,
    ...(t.rdp ? [
      { text: full === t ? 'Lämna helskärm' : 'Helskärm', run: here(() => setFull(full === t ? null : t)) },
      { text: 'Skicka Ctrl+Alt+Del', off: !t.live, run: here(() => t.ui.ctrlAltDel()) },
      { text: 'Skicka Windows-tangenten', off: !t.live, run: here(() => t.ui.metaKey()) },
    ] : [
      { text: 'Filer på servern', key: 'Ctrl+Shift+B', run: here(toggleFiles) },
      { text: 'Sparade kommandon …', key: 'Ctrl+Shift+P', run: here(showCommands) },
      { text: 'Sök i terminalen', key: 'Ctrl+Shift+F', run: here(openFind) },
    ]),
    null,
    { text: 'Kopiera adress', run: () => copyText(t.host.host, 'Adressen') },
    { text: 'Redigera maskinen …', off: !saved, run: () => editHost(saved) },
  ];
}

function tabMenu(e, tab) {
  const i = tabs.indexOf(tab);
  showMenu(e, [
    ...sessionRows(tab.active),
    { text: 'Byt namn på fliken …', run: () => renameTab(tab) },
    null,
    { text: 'Stäng fliken', run: () => closeTabs([tab]) },
    { text: 'Stäng andra flikar', off: tabs.length < 2, run: () => closeTabs(tabs.filter((x) => x !== tab)) },
    { text: 'Stäng flikar till höger', off: i === tabs.length - 1, run: () => closeTabs(tabs.slice(tabs.indexOf(tab) + 1)) },
    { text: 'Stäng alla flikar', off: tabs.length < 2, run: () => closeTabs([...tabs]) },
  ]);
}

const paneMenu = (e, t) => showMenu(e, [...sessionRows(t), null, { text: 'Stäng rutan', key: 'Ctrl+Shift+W', run: () => closeSession(t) }]);

function terminalMenu(e, t) {
  const text = t.term.getSelection();
  showMenu(e, [
    { text: 'Kopiera', key: 'Ctrl+Shift+C', off: !text, run: () => api.call('clipboard:write', text) },
    { text: 'Klistra in', key: 'Ctrl+Shift+V', off: !t.id, run: () => paste(t) },
    { text: 'Markera allt', run: () => t.term.selectAll() },
    { text: 'Rensa terminalen', run: () => t.term.clear() },
    null,
    ...sessionRows(t),
    null,
    { text: 'Stäng rutan', key: 'Ctrl+Shift+W', run: () => closeSession(t) },
  ]);
}

// ---------- Maskinlistan ----------
const confirmBox = (title, text, yes, danger = false) => showDialog((close) => {
  const cancel = el('button', { type: 'button', onclick: () => close(false) }, 'Avbryt');
  if (danger) setTimeout(() => cancel.focus());
  return el('div', {}, el('h2', {}, title), text ? el('p', {}, text) : null,
    el('div', { class: 'buttons' }, cancel, el('button', { type: 'button', class: danger ? 'danger' : 'primary', onclick: () => close(true) }, yes)));
});

async function deleteHost(h) {
  if (!await confirmBox(`Ta bort ${h.name}?`, 'Maskinen och dess sparade lösenord tas bort från appen. Inget ändras på servern.', 'Ta bort', true)) return;
  await api.call('hosts:delete', h.id);
  await loadHosts();
}

function hostMenu(e, h) {
  const open = sessions.filter((t) => t.host.id === h.id);
  const beside = (dir) => () => { const t = active; if (t) openSession(h, (n) => attach(t, dir, n)); };
  showMenu(e, [
    { text: h.protocol === 'rdp' && open.length ? 'Öppna en till i ny flik' : 'Anslut', run: () => openTab(h) },
    { text: 'Anslut bredvid den aktiva rutan', off: !active, run: beside('row') },
    { text: 'Anslut under den aktiva rutan', off: !active, run: beside('col') },
    open.length > 0 && { text: open.length > 1 ? `Visa den öppna sessionen (${open.length})` : 'Visa den öppna sessionen', run: () => { if (sessions.includes(open[0])) activate(open[0]); } },
    open.some((t) => t.id) && { text: 'Koppla från', run: () => { for (const t of open) if (sessions.includes(t)) disconnect(t); } },
    open.some(canLogOut) ? { text: logOutText(open), run: () => logOut(open.filter(canLogOut)) } : isWindows && h.protocol === 'rdp' && { text: 'Logga ut …', run: () => logOutWindows(h, []) },
    null,
    { text: 'Redigera …', run: () => editHost(h) },
    { text: 'Duplicera …', run: () => editHost(h, { copy: true }) },
    ...[['prod', 'Märk som produktion'], ['test', 'Märk som test'], ['', 'Märk som gruppen']].filter(([v]) => (v ? envOf(h) !== v : h.env)).map(([v, text]) => ({ text, run: async () => { await api.call('hosts:env', { [h.id]: v }); await loadHosts(); } })),
    { text: h.fav ? 'Ta bort från favoriter' : 'Lägg till i favoriter', run: async () => { await api.call('hosts:fav', h.id); await loadHosts(); } },
    null,
    { text: 'Kopiera namn', run: () => copyText(h.name, 'Namnet') },
    { text: 'Kopiera adress', run: () => copyText(h.host, 'Adressen') },
    null,
    { text: 'Ta bort …', danger: true, run: () => deleteHost(h) },
  ]);
}

async function openAll(list) {
  if (list.length > 1 && !await confirmBox(`Ansluta till ${list.length} maskiner?`, `Varje maskin öppnas i en egen flik: ${list.slice(0, 15).map((h) => h.name).join(', ')}${list.length > 15 ? ' med flera' : ''}.`, 'Anslut')) return;
  for (const h of list) goTo(h);
}

const foldRows = () => [{ text: 'Fäll ihop alla grupper', run: () => foldAll(true) }, { text: 'Fäll ut alla grupper', run: () => foldAll(false) }];

function groupMenu(e, name) {
  const own = name !== FAV && name !== OTHER;
  const under = orderedGroups().filter(([g]) => g === name || (own && g.startsWith(name + SEP))).flatMap(([, list]) => list);
  showMenu(e, [
    { text: under.length > 1 ? `Anslut till alla (${under.length})` : 'Anslut', off: !under.length, run: () => openAll(under) },
    null,
    name !== FAV && { text: 'Ny maskin i gruppen …', run: () => editHost(null, { group: own ? name : '' }) },
    own && { text: 'Ny undergrupp …', run: () => editGroup(null, name + SEP) },
    own && { text: 'Redigera grupp och inloggning …', run: () => editGroup(name) },
    own && { text: 'Märk produktion och test …', run: () => markHosts(name) },
    { text: 'Exportera till SSH-config …', off: !under.some((h) => h.protocol !== 'rdp'), run: () => exportSsh(under.map((h) => h.id)) },
    null,
    { text: isFolded(name) ? 'Fäll ut' : 'Fäll ihop', run: () => toggleFold(name) },
    ...foldRows(),
  ]);
}

const topMenu = (e) => showMenu(e, [
  { text: 'Ny maskin …', run: () => editHost(null) },
  { text: 'Ny grupp …', off: !hosts.length, run: () => editGroup(null) },
  { text: 'Importera …', run: importHosts },
  { text: 'Exportera till SSH-config …', off: !hosts.length, run: () => exportSsh() },
  null,
  { text: 'Gemensam inloggning …', off: !hosts.length, run: editTop },
  { text: 'Märk produktion och test …', off: !hosts.length, run: () => markHosts('') },
  null,
  ...foldRows().map((r) => ({ ...r, off: !hosts.length })),
]);
$('hosts').addEventListener('contextmenu', topMenu);

// ---------- Textfält och markerad text ----------
window.addEventListener('contextmenu', (e) => {
  if (e.defaultPrevented || e.target.closest?.('.rdp, .term')) return;
  const input = e.target.closest?.('input:not([type=checkbox]):not([type=radio]), textarea');
  const text = String(getSelection());
  if (!input) {
    if (text.trim()) showMenu(e, [{ text: 'Kopiera', run: () => api.call('clipboard:write', text) }]);
    return;
  }
  input.focus();
  const secret = input.type === 'password';
  const fixed = input.disabled || input.readOnly;
  showMenu(e, [
    { text: 'Klipp ut', off: !text || secret || fixed, run: async () => { await api.call('clipboard:write', text); document.execCommand('delete'); } },
    { text: 'Kopiera', off: !text || secret, run: () => api.call('clipboard:write', text) },
    { text: 'Klistra in', off: fixed, run: async () => {
      const t = await api.call('clipboard:read');
      if (t && document.activeElement === input) document.execCommand('insertText', false, input.tagName === 'INPUT' ? t.replace(/[\r\n]+/g, ' ').trimEnd() : t);
    } },
    { text: 'Markera allt', off: !input.value, run: () => input.select() },
  ]);
});
