'use strict';
/* global Terminal, FitAddon, SearchAddon, THEMES, api, renderBroadcast, syncFiles, shortcuts, fitted, changeFont, openRdp, connectRdp, rdpEnded, isMarked, envSelect, envOfGroup */
const $ = (id) => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'class') n.className = v;
    else if (k in n && k !== 'list') n[k] = v;
    else n.setAttribute(k, v);
  }
  n.append(...children.filter((c) => c !== null && c !== undefined));
  return n;
}

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 6000);
}
const isMac = api.platform === 'darwin';
/** Cmd på Mac, Ctrl på övriga */
const mod = (e) => (isMac ? e.metaKey : e.ctrlKey);
if (isMac) for (const n of document.querySelectorAll('[title*="Ctrl+"], [placeholder*="Ctrl+"]')) for (const k of ['title', 'placeholder']) if (n[k]) n[k] = n[k].replace('Ctrl+', 'Cmd+');
const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message); } };

// ---------- Dialoger, en i taget ----------
let dialogQueue = Promise.resolve();
function showDialog(build, wide = false) {
  const run = () => new Promise((resolve) => {
    const d = $('dialog');
    let result = null;
    let done = false; // rutan delas, så en gammal dialog får inte stänga nästa
    const close = (v) => { if (!done) { result = v; d.close(); } };
    d.className = wide ? 'wide' : '';
    d.replaceChildren(build(close));
    d.onclose = () => { done = true; delete d.dataset.busy; d.replaceChildren(); resolve(result); focusActive(); };
    d.showModal();
  });
  const p = dialogQueue.then(run);
  dialogQueue = p.catch(() => {});
  return p;
}
const field = (label, input) => el('label', { class: 'field' }, el('span', {}, label), input);

// ---------- Maskinlista ----------
let hosts = [];
let marked = []; // grupper som är produktion
let unmarked = []; // undergrupper som är test, även om gruppen ovanför är produktion
let view = 'all'; // all, ssh eller rdp
let logins = []; // grupper med egen inloggning: { path, user, domain, hasPassword }
let canEncrypt = true;
const status = new Map();

function autoGroup(list) {
  const base = (h) => h.name.split('.')[0].replace(/[\d]+$/, '').split(/[-_]/).filter((s) => s.length > 2).pop() || '';
  const count = {};
  for (const h of list) count[base(h)] = (count[base(h)] || 0) + 1;
  return (h) => h.group || (base(h) && count[base(h)] > 1 ? base(h) : 'Övriga');
}

// Gruppen "Prod / Web" ligger under "Prod". Överst finns '', som gäller alla maskiner.
const SEP = ' / ';
const above = (group) => group.split(SEP).map((_, i, all) => all.slice(0, all.length - i).join(SEP));
const account = (l) => (l?.user ? `${l.domain ? `${l.domain}\\` : ''}${l.user}` : '');
/** Inloggningen som gäller i en grupp, från gruppen själv eller närmast ovanför. */
function loginFor(group) {
  for (const p of [...(group ? above(group) : []), '']) { const l = logins.find((x) => x.path === p); if (l) return l; }
  return null;
}

// ---------- Hopfällda grupper ----------
let folded = new Set();
const isFolded = (name) => folded.has(name);
async function saveFolded() {
  renderHosts();
  await api.call('settings:folded', [...folded]);
}
function toggleFold(name) {
  if (!folded.delete(name)) folded.add(name);
  return saveFolded();
}
function foldAll(on) {
  folded = new Set(on ? [FAV, ...allGroups()] : []);
  return saveFolded();
}

const loginFrom = (l) => l.path || 'Alla maskiner';

function visibleHosts() {
  const words = $('search').value.toLowerCase().split(/\s+/).filter(Boolean);
  return hosts.filter((h) => view === 'all' || (h.protocol === 'rdp') === (view === 'rdp')).filter((h) => words.every((w) => `${h.name} ${h.host} ${account(h.login || h)} ${h.group}`.toLowerCase().includes(w)));
}

function address(h) {
  const rdp = h.protocol === 'rdp';
  const l = h.login || h;
  const user = rdp ? account(l) : l.user;
  return `${user ? `${user}@` : ''}${h.host}${h.port === (rdp ? 3389 : 22) ? '' : `:${h.port}`}`;
}

function orderedGroups() {
  const groupOf = autoGroup(hosts);
  const groups = new Map();
  for (const h of visibleHosts()) {
    const g = h.fav ? FAV : groupOf(h);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(h);
  }
  // Grupper ovanför visas också, så att de går att ge en inloggning
  for (const g of [...groups.keys()]) if (g !== FAV) for (const p of above(g)) if (!groups.has(p)) groups.set(p, []);
  if (view === 'all' && !$('search').value.trim()) for (const l of logins) if (l.path) for (const p of above(l.path)) if (!groups.has(p)) groups.set(p, []);
  const byPath = (a, b) => {
    const [x, y] = [a.split(SEP), b.split(SEP)];
    for (let i = 0; i < Math.min(x.length, y.length); i++) { const c = x[i].localeCompare(y[i], 'sv') || (x[i] < y[i] ? -1 : x[i] > y[i] ? 1 : 0); if (c) return c; }
    return x.length - y.length;
  };
  const rank = (g) => (g === FAV ? 0 : g === OTHER ? 2 : 1);
  const sorted = [...groups].sort((a, b) => rank(a[0]) - rank(b[0]) || byPath(a[0], b[0]));
  for (const [, l] of sorted) l.sort((a, b) => a.name.localeCompare(b.name, 'sv', { numeric: true }));
  return sorted;
}

function renderHosts() {
  const searching = !!$('search').value.trim();
  const groups = orderedGroups();
  const nodes = [];
  let first = true;
  const loginLabel = (name) => {
    const l = logins.find((x) => x.path === name);
    return l ? el('small', { class: 'login', title: `Inloggning som kan ärvas: ${account(l)}` }, account(l)) : null;
  };
  if (hosts.length && !searching) {
    nodes.push(el('section', { class: 'top' }, el('h2', {}, el('span', {}, 'Alla maskiner'), loginLabel(''),
      el('button', { class: 'icon on', title: 'Gemensam inloggning', 'aria-label': 'Gemensam inloggning för alla maskiner', onclick: guard(editTop) }, '✎'))));
  }
  for (const [name, list] of groups) {
    // En sökning letar även i hopfällda grupper
    if (!searching && name !== FAV && above(name).slice(1).some(isFolded)) continue;
    const closed = !searching && isFolded(name);
    const total = name === FAV ? list.length : groups.reduce((n, [g, l]) => n + (g === name || g.startsWith(name + SEP) ? l.length : 0), 0);
    const depth = name === FAV ? 0 : Math.min(name.split(SEP).length - 1, 5);
    const section = el('section', { class: depth ? 'sub' : '' }, el('h2', { oncontextmenu: (e) => groupMenu(e, name) },
      el('button', { class: 'fold', 'aria-expanded': String(!closed), disabled: searching, onclick: guard(() => toggleFold(name)) }, el('span', { title: name }, name === FAV ? name : name.split(SEP).pop())),
      closed ? el('small', { class: 'count', title: `${total} maskiner` }, String(total)) : null, loginLabel(name), marked.includes(name) ? el('b', { class: 'prod-label' }, 'Produktion') : unmarked.includes(name) ? el('small', { class: 'count' }, 'Test') : null,
      name === FAV || name === OTHER ? null : el('button', { class: 'icon', title: 'Redigera gruppen', 'aria-label': `Redigera gruppen ${name}`, onclick: guard(() => editGroup(name)) }, '✎')));
    section.style.setProperty('--depth', depth);
    dropZone(section, name);
    nodes.push(section);
    if (closed) continue;
    for (const h of list) {
      const st = status.get(h.id);
      const prod = isMarked(h);
      section.append(el('div', { class: `host${searching && first ? ' hit' : ''}${prod ? ' prod' : ''}`, draggable: true, oncontextmenu: (e) => hostMenu(e, h),
        ondragstart: (e) => { dragged = h; e.dataTransfer.setData('text/plain', h.name); e.dataTransfer.effectAllowed = 'move'; }, ondragend: () => { dragged = null; } },
        el('button', { class: 'open', title: `Anslut till ${h.host}`, onclick: () => goTo(h) },
          el('span', { class: `dot ${st === undefined ? '' : st ? 'up' : 'down'}`, title: st === undefined ? 'Status okänd' : st ? 'Svarar' : 'Svarar inte' }),
          el('span', { class: 'label' }, el('span', { class: 'name' }, h.name), el('span', { class: 'addr' }, address(h))),
          h.protocol === 'rdp' && view === 'all' ? el('small', { class: 'kind' }, 'RDP') : null),
        el('button', { class: 'icon', title: 'Redigera', 'aria-label': `Redigera ${h.name}`, onclick: () => editHost(h) }, '✎'),
        el('button', { class: `icon${h.fav ? ' on' : ''}`, title: 'Favorit', 'aria-label': `Favorit ${h.name}`,
          onclick: guard(async () => { await api.call('hosts:fav', h.id); await loadHosts(); }) }, h.fav ? '★' : '☆')));
      first = false;
    }
  }
  if (!groups.length && hosts.length) nodes.push(el('p', { class: 'files-note' }, searching ? 'Ingen maskin matchar sökningen.'
    : `Inga ${view === 'rdp' ? 'RDP' : 'SSH'}-maskiner än. Lägg till med Ny maskin eller Importera.`));
  for (const b of $('view').children) b.setAttribute('aria-pressed', String(b.dataset.view === view));
  $('hosts').replaceChildren(...nodes);
  $('empty-title').textContent = hosts.length ? 'Välj en maskin i listan' : 'Inga maskiner än';
  $('empty-text').textContent = hosts.length
    ? 'Klicka på en maskin för att ansluta, eller sök och tryck Enter.'
    : `Appen kan hämta maskiner från ${api.platform === 'win32' ? 'WSL, Windows OpenSSH, PuTTY och mRemoteNG' : 'OpenSSH och PuTTY'}. Inget ändras i de programmen.`;
  $('empty-import').hidden = hosts.length > 0;
  $('add-group').disabled = !hosts.length;
}

async function loadHosts() {
  hosts = await api.call('hosts:list');
  const info = await api.call('app:info');
  ({ marked, unmarked, view, logins, canEncrypt } = info);
  folded = new Set(info.folded);
  for (const t of sessions) t.host = hosts.find((h) => h.id === t.host.id) || t.host;
  for (const tab of tabs) renderTab(tab);
  renderHosts();
}

/** copy: börja med en kopia av maskinen. group: grupp för en ny maskin. */
async function editHost(h, { copy = false, group = '' } = {}) {
  const from = h;
  if (copy) h = null;
  const v = copy ? { ...from, id: undefined, name: `${from.name} kopia`, hasPassword: false } : h || { name: '', host: '', port: view === 'rdp' ? 3389 : 22, user: '', group, jump: '', protocol: view === 'rdp' ? 'rdp' : 'ssh' };
  const saved = await showDialog((close) => {
    const input = (value, props = {}) => el('input', { value, spellcheck: false, ...props });
    const f = {
      name: input(v.name, { autofocus: true }), host: input(v.host), user: input((v.login || v).user), port: input(String(v.port), { inputMode: 'numeric' }),
      group: input(v.group, { placeholder: 'Automatisk', list: 'groups' }), jump: input(v.jump, { placeholder: 'Ingen' }),
      forwards: input((v.forwards || []).map((p) => `${p.port}:${p.host.includes(':') ? `[${p.host}]` : p.host}:${p.target}`).join(', '), { placeholder: 'Till exempel 8080:localhost:80' }),
      keyPath: input(v.key?.path || '', { placeholder: 'Ingen' }),
    };
    const kind = el('select', { onchange: () => {
      const [from, to] = kind.value === 'rdp' ? ['22', '3389'] : ['3389', '22'];
      if (f.port.value === from) f.port.value = to;
      update();
    } }, el('option', { value: 'ssh' }, 'SSH (terminal)'), el('option', { value: 'rdp' }, 'RDP (Windows fjärrskrivbord)'));
    kind.value = v.protocol === 'rdp' ? 'rdp' : 'ssh';
    const domain = input((v.login || v).domain || '', { placeholder: 'Ingen, för lokala konton' });
    const screen = el('select', {}, el('option', { value: '' }, 'Följer rutan'), ...['1280x720', '1600x900', '1920x1080', '2560x1440'].map((s) => el('option', { value: s }, s.replace('x', ' × '))));
    screen.value = v.screen || '';
    const clipboard = el('input', { type: 'checkbox', checked: v.clipboard !== false });
    const forget = el('input', { type: 'checkbox' });
    const error = el('p', { class: 'error', role: 'alert' });
    const save = el('button', { class: 'primary' }, 'Spara');
    const keyLabel = v.key?.kind === 'wsl' ? `Nyckelfil (i WSL: ${v.key.distro})`
      : v.key?.kind === 'stored' ? 'Nyckelfil (krypterad kopia finns i appen)' : 'Nyckelfil';
    const only = {
      ssh: [field(keyLabel, f.keyPath), field('Portar (lokal port:adress från servern:port)', f.forwards)],
      rdp: [field('Domän', domain), field('Storlek på skrivbordet', screen), el('label', { class: 'check' }, clipboard, 'Dela urklipp med servern när rutan används')],
    };
    const userLabel = el('span');
    const userField = el('label', { class: 'field' }, userLabel, f.user);
    const inherit = el('input', { type: 'checkbox', checked: v.inherit === true, onchange: () => update() });
    const inheritText = el('span');
    const env = envSelect(v.env, '');
    // En maskin utan egen grupp visas i en automatisk, och den räknas också
    const shownGroup = () => {
      const typed = f.group.value.trim();
      if (typed || !f.name.value.trim()) return typed;
      const self = { id: v.id, name: f.name.value.trim(), group: '' };
      const g = autoGroup([...hosts.filter((x) => x.id !== v.id), self])(self);
      return g === OTHER ? '' : g;
    };
    for (const i of [f.group, f.name]) i.addEventListener('input', () => update());
    function update() {
      for (const [k, list] of Object.entries(only)) for (const n of list) n.hidden = k !== kind.value;
      const l = loginFor(shownGroup());
      env.inherits(shownGroup() ? envOfGroup(shownGroup()) : '');
      inheritText.textContent = `Ärv inloggningen från gruppen${l ? ` (${account(l)} från ${loginFrom(l)})` : inherit.checked ? '. Ingen grupp ovanför har någon än.' : ''}`;
      userField.hidden = inherit.checked;
      if (inherit.checked) only.rdp[0].hidden = true;
      userLabel.textContent = kind.value === 'rdp' ? 'Användare (lämna tomt för att frågas vid anslutning)' : 'Användare';
    }
    update();
    return el('form', { onsubmit: async (e) => {
      e.preventDefault();
      const data = Object.fromEntries(Object.entries(f).map(([k, i]) => [k, i.value]));
      data.inherit = inherit.checked;
      data.env = env.value;
      // Spara den automatiska gruppen, annars ändras arvet när gruppen räknas om
      if (inherit.checked && !data.group.trim() && loginFor(shownGroup())?.path) data.group = shownGroup();
      save.disabled = true;
      try { await api.call('hosts:save', { id: v.id, copyOf: copy ? from.id : undefined, forgetPassword: forget.checked, ...data, ...(kind.value === 'rdp' ? { protocol: 'rdp', domain: domain.value, screen: screen.value, clipboard: clipboard.checked, keyPath: '' } : {}) }); close(true); } catch (err) { error.textContent = err.message; save.disabled = false; }
    } },
      el('h2', {}, h ? `Redigera ${h.name}` : copy ? `Kopia av ${from.name}` : 'Ny maskin'),
      field('Typ', kind), field('Namn', f.name), field('Adress', f.host), field('Grupp', f.group), field('Produktion eller test', env),
      el('label', { class: 'check' }, inherit, inheritText), userField, only.rdp[0], field('Port', f.port), only.ssh[0],
      el('datalist', { id: 'groups' }, ...allGroups().map((g) => el('option', { value: g }))), field('Hoppvärd med SSH (namn eller användare@adress)', f.jump),
      only.ssh[1], only.rdp[1], only.rdp[2],
      v.hasPassword ? el('label', { class: 'check' }, forget, 'Glöm sparat lösenord') : null,
      error,
      el('div', { class: 'buttons' },
        h ? el('button', { type: 'button', class: 'danger left', onclick: async (e) => {
          if (e.target.dataset.sure) { try { await api.call('hosts:delete', h.id); close(true); } catch (err) { error.textContent = err.message; } } else { e.target.dataset.sure = '1'; e.target.textContent = 'Klicka igen för att ta bort'; }
        } }, 'Ta bort') : null,
        el('button', { type: 'button', onclick: () => close(false) }, 'Avbryt'),
        save));
  });
  if (saved) await loadHosts();
}

// ---------- Grupper ----------
const OTHER = 'Övriga';
const FAV = 'Favoriter';

/** Alla grupper, även de ovanför och de som bara har en inloggning. */
function allGroups() {
  const groupOf = autoGroup(hosts);
  return [...new Set([...hosts.map(groupOf), ...logins.map((l) => l.path).filter(Boolean)].flatMap(above))];
}

/** Fälten för en inloggning som maskinerna under kan ärva. path är null för en ny grupp. */
function loginFields(path, chosen) {
  const own = path === null ? null : logins.find((l) => l.path === path);
  const parent = path ? loginFor(above(path)[1] || '') : path === null ? loginFor('') : null;
  const user = el('input', { value: account(own), spellcheck: false, autocomplete: 'off', placeholder: parent ? `Som ovanför: ${account(parent)}` : 'Ingen' });
  const password = el('input', { type: 'password', autocomplete: 'new-password', disabled: !canEncrypt, placeholder: !canEncrypt ? 'Går inte att spara, datorn saknar nyckelring' : own?.hasPassword ? 'Sparat. Fyll bara i för att byta.' : 'Frågas efter vid anslutning' });
  const forget = el('input', { type: 'checkbox' });
  const who = el('select', {});
  const refresh = () => {
    const rest = chosen().filter((h) => !h.inherit);
    const n = (type) => rest.filter((h) => type === 'all' || (h.protocol === 'rdp') === (type === 'rdp')).length;
    const was = who.value;
    who.replaceChildren(el('option', { value: '' }, 'Ändra inte'), ...[['all', 'Alla'], ['rdp', 'Bara RDP'], ['ssh', 'Bara SSH']].filter(([t]) => n(t)).map(([t, text]) => el('option', { value: t }, `${text} (${n(t)})`)));
    who.value = [...who.options].some((o) => o.value === was) ? was : '';
    count.textContent = `${chosen().length - rest.length} av ${chosen().length} maskiner ärver redan.`;
    warn.hidden = !who.value;
  };
  const count = el('span');
  const warn = el('p', { class: 'warn' }, 'Maskinernas egna användare och sparade lösenord tas bort.');
  who.addEventListener('change', refresh);
  refresh();
  return {
    refresh,
    value: () => ({ login: { user: user.value, password: password.value, forget: forget.checked }, inherit: who.value }),
    nodes: [
      el('h3', {}, 'Inloggning som maskinerna under kan ärva'),
      field('Användare (DOMÄN\\namn eller bara namn)', user), field('Lösenord', password),
      own?.hasPassword ? el('label', { class: 'check' }, forget, 'Glöm sparat lösenord') : null,
      el('label', { class: 'field' }, el('span', {}, 'Låt maskiner börja ärva. ', count), who), warn],
  };
}

const inheritToast = (n) => { if (n) toast(`${n} ${n === 1 ? 'maskin ärver' : 'maskiner ärver'} nu inloggningen.`); };

/** Översta nivån: en inloggning för alla maskiner. */
async function editTop() {
  const saved = await showDialog((close) => {
    const error = el('p', { class: 'error', role: 'alert' });
    const login = loginFields('', () => hosts);
    return el('form', { onsubmit: async (e) => {
      e.preventDefault();
      try { close({ count: await api.call('hosts:groups', {}, { from: '', to: '', ...login.value() }) }); } catch (err) { error.textContent = err.message; }
    } }, el('h2', {}, 'Alla maskiner'), ...login.nodes.slice(1), error,
      el('p', { class: 'sources' }, 'En grupp med egen inloggning går före den här.'),
      el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => close(null) }, 'Avbryt'), el('button', { class: 'primary' }, 'Spara')));
  });
  if (saved) { await loadHosts(); inheritToast(saved.count); }
}

const setGroups = guard(async (changes) => {
  await api.call('hosts:groups', changes);
  await loadHosts();
});

/** Skapar en grupp (utan namn) eller ändrar namn och innehåll i en befintlig. */
async function editGroup(name, start = '') {
  const groupOf = autoGroup(hosts);
  const saved = await showDialog((close) => {
    const input = el('input', { value: name || start, maxLength: 100, spellcheck: false });
    const error = el('p', { class: 'error', role: 'alert' });
    const rows = [...hosts].sort((a, b) => (groupOf(b) === name) - (groupOf(a) === name) || a.name.localeCompare(b.name, 'sv', { numeric: true }))
      .map((h) => ({ h, box: el('input', { type: 'checkbox', checked: groupOf(h) === name, onchange: () => login.refresh() }) }));
    const under = name ? hosts.filter((h) => groupOf(h).startsWith(name + SEP)) : [];
    const deeper = name && allGroups().some((g) => g.startsWith(name + SEP));
    const login = loginFields(name, () => [...rows.filter((r) => r.box.checked).map((r) => r.h), ...under]);
    const env = envSelect(marked.includes(name) ? 'prod' : unmarked.includes(name) ? 'test' : '', envOfGroup(above(name || start.replace(/ \/ $/, ''))[name ? 1 : 0] || ''));
    const save = async (changes, edit) => {
      try { close({ count: await api.call('hosts:groups', changes, edit) }); } catch (e) { error.textContent = e.message; }
    };
    return el('form', { onsubmit: (e) => {
      e.preventDefault();
      const next = input.value.trim();
      const same = (a, b) => a.toLowerCase() === b.toLowerCase();
      if (!next || next === start.trim()) { error.textContent = 'Skriv ett namn på gruppen.'; return; }
      if ([OTHER, FAV].some((n) => same(n, next))) { error.textContent = `Namnet ${next} används av appen.`; return; }
      if (allGroups().some((g) => g !== name && same(g, next) && !(name && g.startsWith(name + SEP)))) { error.textContent = `Gruppen ${next} finns redan.`; return; }
      const chosen = login.value();
      if (!rows.some((r) => r.box.checked) && !deeper && !chosen.login.user.trim()) { error.textContent = 'Välj minst en maskin, eller fyll i en inloggning.'; return; }
      save(Object.fromEntries(rows.filter((r) => r.box.checked || groupOf(r.h) === name).map((r) => [r.h.id, r.box.checked ? next : OTHER])),
        { from: name, to: next, env: env.value, ...chosen });
    } },
      el('h2', {}, name ? `Redigera gruppen ${name}` : 'Ny grupp'),
      field('Namn', input),
      el('div', { class: 'scroll members' }, ...rows.map(({ h, box }) => el('label', {}, box, el('span', {}, h.name),
        groupOf(h) !== name && groupOf(h) !== OTHER ? el('small', {}, `Nu i ${groupOf(h)}`) : null))),
      ...login.nodes,
      field('Produktion eller test. Gäller även grupperna under, om de inte har en egen märkning.', env),
      el('p', { class: 'sources' }, 'Produktion ger röd ram, och appen frågar innan ett sparat kommando körs.'),
      error,
      el('div', { class: 'buttons' },
        name ? el('button', { type: 'button', class: 'danger left', disabled: !!deeper, title: deeper ? 'Ta bort eller flytta grupperna under först' : `Maskinerna finns kvar under ${OTHER}`,
          onclick: () => save(Object.fromEntries(rows.filter((r) => groupOf(r.h) === name).map((r) => [r.h.id, OTHER])), { from: name, to: null }) }, 'Ta bort gruppen') : null,
        el('button', { type: 'button', onclick: () => close(null) }, 'Avbryt'),
        el('button', { class: 'primary' }, 'Spara')));
  });
  if (saved) { await loadHosts(); inheritToast(saved.count); }
}

/** En maskin kan dras till en annan grupp i listan. */
let dragged = null;
function dropZone(section, name) {
  if (name === FAV) return;
  const accepts = () => dragged && autoGroup(hosts)(dragged) !== name;
  section.addEventListener('dragover', (e) => { if (accepts()) { e.preventDefault(); section.classList.add('drop'); } });
  section.addEventListener('dragleave', (e) => { if (!section.contains(e.relatedTarget)) section.classList.remove('drop'); });
  section.addEventListener('drop', (e) => {
    e.preventDefault();
    section.classList.remove('drop');
    if (accepts()) setGroups({ [dragged.id]: name });
  });
}

// ---------- Import ----------
/** Låter användaren välja fil, och frågar efter huvudlösenordet om filen har ett. */
async function scanFile() {
  let r = await api.call('import:file');
  const optional = r?.optional;
  while (r?.needMaster) {
    const { wrong } = r;
    const answer = await showDialog((close) => {
      const input = el('input', { type: 'password', autocomplete: 'off' });
      return el('form', { onsubmit: (e) => { e.preventDefault(); if (input.value) close({ value: input.value }); } },
        el('h2', {}, 'Filen har ett huvudlösenord'), wrong ? el('p', { class: 'error' }, 'Det stämde inte. Försök igen.') : null,
        field('Huvudlösenord i mRemoteNG', input),
        el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => close(null) }, 'Avbryt'),
          optional ? el('button', { type: 'button', onclick: () => close({ value: '' }) }, 'Läs in utan lösenord') : null, el('button', { class: 'primary' }, 'Öppna')));
    });
    if (!answer) return null;
    r = await api.call('import:file', answer.value);
  }
  return r;
}

async function importHosts() {
  $('import').disabled = $('empty-import').disabled = true;
  toast('Söker efter maskiner …');
  let scan;
  try { scan = await api.call('import:scan'); } finally { $('import').disabled = $('empty-import').disabled = false; }
  $('toast').hidden = true;
  while (scan && await chooseImports(scan) === 'file') scan = await scanFile();
}

/** Ger 'file' om användaren hellre vill välja en fil. */
async function chooseImports(scan) {
  const pickFile = (close) => el('button', { type: 'button', class: 'left', title: 'Anslutningsfil från mRemoteNG (.xml) eller .rdp-filer', onclick: () => close('file') }, 'Välj fil …');

  const result = await showDialog((close) => {
    const sources = scan.sources.map((s) => `${s.name}: ${s.error || s.count}`).join(' · ') || 'Inga källor hittades';
    if (!scan.groups.length) {
      return el('div', {}, el('h2', {}, 'Inga maskiner hittades'), el('p', { class: 'sources' }, sources),
        el('p', {}, 'Du kan lägga till maskiner själv med Ny maskin.'),
        el('div', { class: 'buttons' }, pickFile(close), el('button', { class: 'primary', onclick: () => close(null) }, 'Stäng')));
    }
    const rows = scan.groups.map((g, i) => {
      const box = el('input', { type: 'checkbox', checked: !g.existingId, 'aria-label': `Importera ${g.variants[0].name}`, onchange: () => update() });
      const label = (v) => `${v.domain ? `${v.domain}\\` : ''}${v.user || 'användare saknas'} (${v.source}${v.inherit ? ', ärvs från gruppen' : ''})`;
      const select = g.variants.length > 1
        ? el('select', { 'aria-label': 'Välj källa' }, ...g.variants.map((v, n) => el('option', { value: String(n) }, label(v)))) : null;
      const notes = [...new Set(g.variants.flatMap((v) => v.unsupported))];
      const tr = el('tr', {}, el('td', {}, box),
        el('td', {}, g.variants[0].name, g.variants[0].group ? el('small', {}, g.variants[0].group) : null, g.existingId ? el('small', {}, 'Finns redan, uppdateras om du väljer den') : null,
          notes.length ? el('small', {}, `${notes.join(', ')} stöds inte`) : null),
        el('td', {}, g.variants[0].protocol === 'rdp' ? `${g.addr.replace(/:3389$/, '')} (RDP)` : g.addr.replace(/:22$/, '')), el('td', {}, select || label(g.variants[0])));
      return { i, box, select, tr };
    });
    const go = el('button', { class: 'primary' });
    const all = el('input', { type: 'checkbox', 'aria-label': 'Markera alla', onchange: () => { for (const r of rows) r.box.checked = all.checked; update(); } });
    function update() {
      const n = rows.filter((r) => r.box.checked).length;
      go.textContent = `Importera ${n}`;
      go.disabled = !n;
      all.checked = n === rows.length;
      all.indeterminate = n > 0 && n < rows.length;
    }
    const copy = el('input', { type: 'checkbox', disabled: !scan.canEncrypt });
    const passwords = el('input', { type: 'checkbox', disabled: !scan.canEncrypt || scan.passwords !== 'ok' });
    const hasKeys = scan.groups.some((g) => g.variants.some((v) => v.key));
    const error = el('p', { class: 'error', role: 'alert' });
    go.addEventListener('click', async () => {
      go.disabled = true;
      try {
        const r = await api.call('import:apply', rows.filter((r) => r.box.checked)
          .map((x) => ({ group: x.i, variant: x.select ? Number(x.select.value) : 0 })), copy.checked, passwords.checked);
        await loadHosts();
        close(r);
      } catch (e) { error.textContent = e.message; update(); }
    });
    update();
    return el('div', {}, el('h2', {}, 'Välj maskiner att importera'), el('p', { class: 'sources' }, sources),
      el('div', { class: 'scroll' }, el('table', {},
        el('thead', {}, el('tr', {}, el('th', {}, all), el('th', {}, 'Namn'), el('th', {}, 'Adress'), el('th', {}, 'Användare'))),
        el('tbody', {}, ...rows.map((r) => r.tr)))),
      scan.passwords ? el('label', { class: 'check' }, passwords, el('span', {}, 'Ta med lösenorden från mRemoteNG. De krypteras för ditt konto i datorn.',
        scan.passwords === 'locked' ? ' Filen har ett huvudlösenord, så välj den med Välj fil i stället.' : !scan.canEncrypt ? ' Går inte just nu, eftersom datorn saknar nyckelring.' : '')) : null,
      !hasKeys ? null : el('label', { class: 'check' }, copy, el('span', {}, 'Kopiera SSH-nycklarna till appen. De krypteras för ditt konto i datorn. Utan kopia läses nycklarna från sin nuvarande plats.', scan.canEncrypt ? '' : ' Går inte just nu, eftersom datorn saknar nyckelring.')),
      error,
      el('div', { class: 'buttons' }, pickFile(close), el('button', { onclick: () => close(null) }, 'Avbryt'), go));
  }, true);

  if (!result || result === 'file') return result;
  await loadHosts();
  toast(`${result.count} maskiner importerades.${result.failedKeys.length ? ` Kunde inte kopiera: ${result.failedKeys.join(', ')}` : ''}${result.badPasswords ? ` ${result.badPasswords} lösenord kunde inte läsas.` : ''}`);
  return null;
}

// ---------- Frågor från SSH-delen ----------
// En fråga visas bara när dess ruta är aktiv. Annars kan en fientlig server få upp en
// lösenordsruta medan man skriver i en annan session.
let showing = null;
function showPrompts() {
  const q = !showing && active?.prompts.shift();
  if (!q) return;
  showing = q;
  renderTab(active.tab);
  askUser(q).then((answer) => {
    showing = null;
    if (!q.cancelled) api.send('prompt:reply', q.id, answer);
    showPrompts();
  });
}
api.on('prompt', (q) => {
  const t = byId(q.session);
  if (!t) { api.send('prompt:reply', q.id, null); return; }
  t.prompts.push(q);
  if (t === active) showPrompts();
  renderTab(t.tab);
});
api.on('prompt:cancel', (id) => {
  for (const t of sessions) t.prompts = t.prompts.filter((q) => q.id !== id);
  for (const tab of tabs) renderTab(tab);
  if (showing?.id === id) { showing.cancelled = true; showing.close?.(null); }
});

function askUser(q) {
  return showDialog((close) => {
    q.close = close;
    if (q.cancelled) queueMicrotask(() => close(null));
    const cancel = el('button', { type: 'button', onclick: () => close(null) }, 'Avbryt');
    if (q.type.startsWith('hostkey')) {
      const changed = q.type === 'hostkey-changed';
      if (changed) cancel.className = 'primary';
      const box = el('div', {}, el('h2', {}, changed ? 'Serverns nyckel har ändrats' : 'Ny server'),
        changed ? el('p', { class: 'warn' }, 'Servern kan ha installerats om, men någon kan också avlyssna anslutningen. Fortsätt bara om du vet varför nyckeln är ny.')
          : el('p', {}, 'Du har inte anslutit hit med appen tidigare. Jämför fingeravtrycket om du kan.'),
        el('p', {}, el('code', {}, q.address)),
        changed ? el('p', {}, 'Tidigare: ', el('code', {}, q.oldFingerprint)) : null,
        el('p', {}, changed ? 'Nu: ' : '', el('code', {}, `${q.keyType} ${q.fingerprint}`)),
        el('div', { class: 'buttons' }, cancel,
          el('button', { type: 'button', class: changed ? 'danger' : 'primary', onclick: () => close({ ok: true }) }, changed ? 'Lita på den nya nyckeln' : 'Lita på servern')));
      queueMicrotask(() => setTimeout(() => cancel.focus()));
      return box;
    }
    if (q.type.startsWith('cert')) {
      const changed = q.type === 'cert-changed';
      if (changed) cancel.className = 'primary';
      const row = (name, value) => (value ? el('p', {}, `${name}: `, el('code', {}, value)) : null);
      queueMicrotask(() => setTimeout(() => cancel.focus()));
      return el('div', {}, el('h2', {}, changed ? 'Serverns certifikat har ändrats' : 'Ny Windows-server'),
        changed ? el('p', { class: 'warn' }, 'Windows förnyar ibland certifikatet själv, men någon kan också avlyssna anslutningen. Fortsätt bara om det är väntat.')
          : el('p', {}, 'Du har inte anslutit hit med appen tidigare. Jämför fingeravtrycket om du kan.'),
        el('p', {}, el('code', {}, q.address)), row('Namn', q.subject), row('Utfärdare', q.issuer), row('Giltigt till', q.until),
        q.expired ? el('p', { class: 'warn' }, 'Certifikatet har gått ut.') : null,
        changed ? row('Tidigare', q.oldFingerprint) : null, row(changed ? 'Nu' : 'SHA-256', q.fingerprint),
        el('div', { class: 'buttons' }, cancel,
          el('button', { type: 'button', class: changed ? 'danger' : 'primary', onclick: () => close({ ok: true }) }, changed ? 'Lita på det nya certifikatet' : 'Lita på servern')));
    }
    const user = q.needUser ? el('input', { autocomplete: 'off', spellcheck: false, required: true }) : null;
    const input = el('input', { type: q.type === 'secret' ? 'password' : 'text', autocomplete: 'off' });
    const save = el('input', { type: 'checkbox' });
    return el('form', { onsubmit: (e) => { e.preventDefault(); close({ value: input.value, save: save.checked, user: user?.value }); } },
      el('h2', {}, q.host), q.retry ? el('p', { class: 'error' }, 'Det stämde inte. Försök igen.') : null,
      q.fromServer ? el('p', { class: 'sources' }, 'Servern frågar:') : null,
      q.detail ? el('p', {}, q.detail) : null,
      user ? field('Användare (DOMÄN\\namn eller bara namn)', user) : null,
      field(q.title, input),
      q.canSave ? el('label', { class: 'check' }, save, q.saveFor ? `Spara som lösenord för ${q.saveFor}. Det används av alla som ärver därifrån.` : 'Spara lösenordet, krypterat för ditt konto i datorn') : null,
      el('div', { class: 'buttons' }, cancel, el('button', { class: 'primary' }, 'Logga in')));
  });
}

// ---------- Flikar och rutor ----------
// En flik har ett träd av rutor. Ett löv är en session, en delning är { dir, a, b, ratio, bar }.
const sessions = [];
const tabs = [];
let active = null;

const leaves = (n) => (n.a ? [...leaves(n.a), ...leaves(n.b)] : [n]);
const splits = (n) => (n.a ? [n, ...splits(n.a), ...splits(n.b)] : []);
const isShown = (t) => t.tab === active?.tab;

function focusActive() { if (active && !$('dialog').open) active.term.focus(); }

function replaceNode(tab, old, next) {
  if (tab.root === old) { tab.root = next; return; }
  const parent = splits(tab.root).find((s) => s.a === old || s.b === old);
  parent[parent.a === old ? 'a' : 'b'] = next;
}

function place(node, x, y, w, h) {
  const set = (n, l, t, wd, ht) => Object.assign(n.style, { left: `${l * 100}%`, top: `${t * 100}%`, width: `${wd * 100}%`, height: `${ht * 100}%` });
  // 6 px: marginalen på 3 px runt varje ruta (.pane i style.css)
  if (!node.a) { set(node.pane, x, y, w, h); Object.assign(node.pane.style, { width: `calc(${w * 100}% - 6px)`, height: `calc(${h * 100}% - 6px)` }); return; }
  node.rect = { x, y, w, h };
  if (node.dir === 'row') {
    const aw = w * node.ratio;
    set(node.bar, x + aw, y, 0, h);
    node.bar.style.width = '';
    place(node.a, x, y, aw, h);
    place(node.b, x + aw, y, w - aw, h);
  } else {
    const ah = h * node.ratio;
    set(node.bar, x, y + ah, w, 0);
    node.bar.style.height = '';
    place(node.a, x, y, w, ah);
    place(node.b, x, y + ah, w, h - ah);
  }
}

function layout() {
  for (const tab of tabs) {
    const list = leaves(tab.root);
    const current = tab === active?.tab;
    for (const t of list) {
      t.pane.classList.toggle('shown', current);
      t.pane.classList.toggle('active', t === active);
      t.pane.classList.toggle('many', list.length > 1);
    }
    for (const s of splits(tab.root)) s.bar.hidden = !current;
    if (current) place(tab.root, 0, 0, 1, 1);
    tab.el.classList.toggle('active', current);
    tab.el.firstChild.setAttribute('aria-selected', String(current));
    renderTab(tab);
  }
  for (const id of ['split-row', 'split-col']) $(id).hidden = !active;
  for (const id of ['show-files', 'show-commands']) $(id).hidden = !active || !!active.rdp;
  renderBroadcast();
  syncFiles();
  $('empty').hidden = tabs.length > 0;
  fitShown();
}

function renderTab(tab) {
  const list = leaves(tab.root);
  tab.el.firstChild.textContent = (tab.title || tab.active.host.name) + (list.length > 1 ? ` +${list.length - 1}` : '');
  tab.el.classList.toggle('ended', list.every((t) => t.ended));
  tab.el.classList.toggle('asks', list.some((t) => t.prompts.length));
  tab.el.classList.toggle('prod', list.some((t) => isMarked(t.host)));
  for (const t of list) {
    t.pane.classList.toggle('asks', t.prompts.length > 0);
    t.pane.classList.toggle('prod', isMarked(t.host));
    t.pane.classList.toggle('all', !!tab.broadcast && !t.rdp);
    t.pane.querySelector('.caption span').textContent = t.host.name;
  }
}

function fitShown() { for (const t of sessions) if (isShown(t)) t.fit.fit(); }

function activate(t) {
  active = t;
  t.tab.active = t;
  layout();
  focusActive();
  showPrompts();
}

/** Nästa (1) eller förra (-1) fliken, runt i en ring. Helskärm följer med till en annan RDP-ruta. */
function switchTab(step) {
  if (tabs.length < 2) return;
  const next = tabs[(tabs.indexOf(active.tab) + step + tabs.length) % tabs.length].active;
  const wasFull = !!full;
  activate(next);
  if (wasFull) setFull(next.rdp ? next : null);
}

function newTab(t) {
  const tab = { root: t, active: t };
  const name = () => tab.active.host.name;
  tab.el = el('div', { class: 'tab', oncontextmenu: (e) => tabMenu(e, tab) },
    el('button', { role: 'tab', onclick: () => activate(tab.active), onauxclick: (e) => { if (e.button === 1) guard(closeTab)(tab); } }, name()),
    el('button', { class: 'close', 'aria-label': `Stäng fliken ${name()}`, onclick: () => guard(closeTab)(tab) }, '×'));
  t.tab = tab;
  tabs.push(tab);
  $('tabs').append(tab.el);
}

/** Tar bort rutan ur sin flik. Grannen växer ut, och en tom flik försvinner. */
function detach(t) {
  const { tab } = t;
  const parent = splits(tab.root).find((s) => s.a === t || s.b === t);
  if (parent) {
    const rest = parent.a === t ? parent.b : parent.a;
    parent.bar.remove();
    replaceNode(tab, parent, rest);
    if (tab.active === t) [tab.active] = leaves(rest);
    if (!rest.a) tab.broadcast = false;
    if (active === t) active = tab.active;
    return;
  }
  const i = tabs.indexOf(tab);
  tabs.splice(i, 1);
  tab.el.remove();
  if (active === t) active = tabs[Math.min(i, tabs.length - 1)]?.active || null;
}

/** Lägger sessionen t bredvid ('row') eller under ('col') rutan target. */
function attach(target, dir, t) {
  const { tab } = target;
  const node = { dir, a: target, b: t, ratio: 0.5 };
  node.bar = el('div', { class: `bar ${dir}`, title: 'Dra för att ändra storlek. Dubbelklicka för att dela lika.', onpointerdown: (e) => {
    e.preventDefault();
    node.bar.setPointerCapture(e.pointerId);
  }, onpointermove: (e) => {
    if (!node.bar.hasPointerCapture(e.pointerId)) return;
    const box = $('panes').getBoundingClientRect();
    const r = node.rect;
    const pos = dir === 'row' ? ((e.clientX - box.x) / box.width - r.x) / r.w : ((e.clientY - box.y) / box.height - r.y) / r.h;
    node.ratio = Math.min(0.9, Math.max(0.1, pos));
    layout();
  }, onpointerup: focusActive, ondblclick: () => { node.ratio = 0.5; layout(); } });
  replaceNode(tab, target, node);
  tab.broadcast = false; // en ny ruta ska aldrig börja ta emot text utan att man valt det
  $('panes').append(node.bar);
  t.tab = tab;
}

function closeSession(t) {
  if (t.id) api.send('session:close', t.id);
  const i = sessions.indexOf(t);
  if (i < 0) return;
  sessions.splice(i, 1);
  detach(t);
  t.term.dispose();
  t.pane.remove();
  layout();
  focusActive();
  showPrompts();
}

const closeTab = (tab) => closeTabs([tab]);

async function closeTabs(list) {
  const live = list.flatMap((tab) => leaves(tab.root)).filter((t) => t.id).length;
  if (live > 1) {
    const ok = await showDialog((close) => el('div', {}, el('h2', {}, `Stäng ${live} anslutningar?`),
      el('p', {}, list.length > 1 ? `${list.length} flikar stängs.` : 'Alla rutor i fliken stängs.'),
      el('div', { class: 'buttons' }, el('button', { onclick: () => close(false) }, 'Avbryt'),
        el('button', { class: 'primary', onclick: () => close(true) }, list.length > 1 ? 'Stäng flikarna' : 'Stäng fliken'))));
    if (!ok) return;
  }
  for (const tab of list) if (tabs.includes(tab)) for (const t of leaves(tab.root)) closeSession(t);
}

/** Frågar vad som ska visas i den nya rutan: samma maskin, en öppen flik eller en annan maskin. */
async function splitPane(dir) {
  const target = active;
  if (!target || $('dialog').open) return;
  if (dir === 'row' ? target.pane.clientWidth < 320 : target.pane.clientHeight < 160) throw new Error('Rutan är för liten för att delas.');
  const choices = [
    { name: target.host.name, sub: 'Samma maskin, ny anslutning', host: target.host },
    ...sessions.filter((t) => t.tab !== target.tab).map((t) => ({ name: t.host.name, sub: 'Öppen nu, flyttas hit', move: t })),
    ...hosts.filter((h) => h.id !== target.host.id).sort((a, b) => a.name.localeCompare(b.name, 'sv', { numeric: true }))
      .map((h) => ({ name: h.name, sub: `${address(h)}${h.protocol === 'rdp' ? ' (RDP)' : ''}`, host: h })),
  ];
  const choice = await showDialog((close) => {
    const search = el('input', { type: 'search', placeholder: 'Sök maskin', 'aria-label': 'Sök maskin', spellcheck: false });
    const list = el('div', { class: 'scroll picks' });
    const render = () => {
      const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
      list.replaceChildren(...choices.filter((c) => words.every((w) => `${c.name} ${c.sub}`.toLowerCase().includes(w)))
        .map((c) => el('button', { type: 'button', onclick: () => close(c) }, el('span', {}, c.name), el('small', {}, c.sub))));
    };
    search.addEventListener('input', render);
    render();
    return el('form', { onsubmit: (e) => { e.preventDefault(); list.firstChild?.click(); }, onkeydown: (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const all = [search, ...list.children];
      all[Math.min(all.length - 1, Math.max(0, all.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1)))].focus();
    } },
      el('h2', {}, dir === 'row' ? 'Öppna bredvid' : 'Öppna under'), search, list,
      el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => close(null) }, 'Avbryt'), el('button', { class: 'primary' }, 'Öppna')));
  });
  if (!choice || !sessions.includes(target)) return;
  if (!choice.move) { openSession(choice.host, (t) => attach(target, dir, t)); return; }
  const t = choice.move;
  if (!sessions.includes(t) || t.tab === target.tab) return;
  detach(t);
  attach(target, dir, t);
  activate(t);
}

/** Flyttar fokus till närmaste ruta i pilens riktning. */
function focusToward(key) {
  const me = active.pane.getBoundingClientRect();
  const axis = key === 'ArrowLeft' || key === 'ArrowRight' ? 'x' : 'y';
  const sign = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1;
  const mid = (r) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
  const from = mid(me);
  const other = axis === 'x' ? 'y' : 'x';
  const best = leaves(active.tab.root).filter((t) => t !== active).map((t) => {
    const r = t.pane.getBoundingClientRect();
    const beyond = sign > 0 ? r[axis] >= me[axis === 'x' ? 'right' : 'bottom'] - 2 : r[axis === 'x' ? 'right' : 'bottom'] <= me[axis] + 2;
    const c = mid(r);
    return { t, beyond, d: Math.abs(c[axis] - from[axis]) + 2 * Math.abs(c[other] - from[other]) };
  }).filter((c) => c.beyond).sort((a, b) => a.d - b.d)[0];
  if (best) activate(best.t);
}

// Svar som terminalen själv skickar (markörläge, versionsfrågor, mus) ska aldrig till andra rutor.
const REPLY = /^\x1b(\[[?>=]?[\d;]*(c|R|n|t|\$y)|\[[IO]$|\[[<M]|[P\]].)/;
let pasting = false;
const receivers = (t) => (t.tab.broadcast ? leaves(t.tab.root) : [t]).filter((x) => x.id && !x.rdp);

function typeInto(t, d) {
  for (const x of pasting || REPLY.test(d) ? [t] : receivers(t)) {
    if (!x.id) continue;
    if (d[0] !== '\x1b' || pasting) x.typed = true;
    api.send('session:write', x.id, d);
  }
}

async function paste(t) {
  await pasteText(t, await api.call('clipboard:read'));
}

async function pasteText(t, raw) {
  // Styrtecken tas bort, annars kan kopierad text avsluta inklistringsläget och köra kommandon.
  const text = raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
  if (!text) return false;
  const before = receivers(t);
  if (/[\r\n]/.test(text) && before.some((x) => !x.term.modes.bracketedPasteMode)) {
    const ok = await showDialog((close) => el('div', {}, el('h2', {}, 'Klistra in flera rader?'),
      el('p', {}, 'Varje rad körs direkt som ett kommando.'),
      el('div', { class: 'scroll' }, el('pre', {}, text.slice(0, 5000))),
      text.length > 5000 ? el('p', { class: 'warn' }, `Ytterligare ${text.length - 5000} tecken visas inte här.`) : null,
      el('div', { class: 'buttons' }, el('button', { onclick: () => close(false) }, 'Avbryt'),
        el('button', { class: 'primary', onclick: () => close(true) }, 'Klistra in'))));
    if (!ok) return false;
  }
  if (!sessions.includes(t)) return false;
  pasting = true; // varje ruta får texten i sitt eget inklistringsläge
  try { for (const x of receivers(t)) if (before.includes(x)) x.term.paste(text); } finally { pasting = false; }
  return true;
}

async function connect(t) {
  if (t.rdp) { await connectRdp(t); return; }
  t.ended = t.typed = false;
  t.files = null;
  renderTab(t.tab);
  t.pane.querySelector('.again')?.remove();
  t.fit.fit();
  // Id bestäms här, så att inga händelser hinner före svaret från huvudprocessen.
  t.id = crypto.randomUUID();
  try { await api.call('session:open', t.id, t.host.id, t.term.cols, t.term.rows); } catch (e) { ended(t, e.message); }
}

function ended(t, message) {
  if (!sessions.includes(t)) return;
  t.id = null;
  t.ended = true;
  t.ready = false;
  t.progress = null;
  renderTab(t.tab);
  // Lämna helskärmsläge, mus- och inklistringsläge, annars följer de med till nästa anslutning.
  // 1047 och inte 1049, som också flyttar markören och skulle skriva över det som redan står där.
  t.term.write('\x1b[?1047l\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[!p');
  t.term.write(`\r\n\x1b[0m\x1b[33m${(message || 'Sessionen är avslutad.').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')}\x1b[0m\r\n`);
  const again = el('button', { class: 'again', onclick: () => connect(t) }, 'Anslut igen');
  t.pane.append(again);
  if (isShown(t)) t.fit.fit();
  syncFiles();
}

const openTab = (host) => openSession(host, newTab);

/** Klick i maskinlistan. RDP går till den öppna sessionen, och ansluter igen om den är avslutad. SSH öppnar en till. */
function goTo(host) {
  const mine = host.protocol === 'rdp' ? sessions.filter((t) => t.rdp && t.host.id === host.id) : [];
  const t = mine.find((x) => x === active) || mine.find((x) => !x.ended) || mine[0];
  if (!t) { openTab(host); return; }
  activate(t);
  if (t.ended) guard(connect)(t); else t.term.focus();
}

function makePane(t, box, ...tools) {
  t.pane = el('div', { class: 'pane', onfocusin: () => { if (active !== t) activate(t); } },
    el('div', { class: 'caption', onmousedown: () => activate(t), oncontextmenu: (e) => paneMenu(e, t) }, el('span', {}, t.host.name), ...tools,
      el('button', { class: 'close', title: 'Stäng rutan', 'aria-label': `Stäng rutan ${t.host.name}`, onclick: () => closeSession(t) }, '×')), box);
  sessions.push(t);
  $('panes').append(t.pane);
}

function openSession(host, insert) {
  if (host.protocol === 'rdp') { openRdp(host, insert); return; }
  const term = new Terminal({
    fontFamily: '"Cascadia Mono", Consolas, Menlo, "Ubuntu Mono", "DejaVu Sans Mono", monospace', fontSize: fitted('font'), scrollback: 10000, cursorBlink: true,
    ...terminalColors(),
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  const search = new SearchAddon.SearchAddon();
  term.loadAddon(search);
  const t = { host, term, fit, search, id: null, prompts: [], ended: false, typed: false };
  const box = el('div', { class: 'term' });
  makePane(t, box);
  insert(t);
  active = t.tab.active = t;
  layout();
  term.open(box);
  term.onData((d) => typeInto(t, d));
  term.onResize(({ cols, rows }) => { if (t.id) api.send('session:resize', t.id, cols, rows); });
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true;
    if (mod(e) && e.shiftKey && e.code === 'KeyC') { e.preventDefault(); if (term.hasSelection()) api.call('clipboard:write', term.getSelection()); return false; }
    if (mod(e) && e.shiftKey && e.code === 'KeyV') { e.preventDefault(); guard(paste)(t); return false; }
    return !isShortcut(e);
  });
  box.addEventListener('paste', (e) => {
    e.preventDefault();
    e.stopPropagation();
    guard(pasteText)(t, e.clipboardData?.getData('text/plain') || '');
  }, true);
  // Högerklick: kopiera markering, annars klistra in (som i PuTTY och Windows Terminal). Med Skift visas menyn.
  box.addEventListener('contextmenu', guard(async (e) => {
    if (e.shiftKey) { terminalMenu(e, t); return; }
    e.preventDefault();
    if (term.hasSelection()) { await api.call('clipboard:write', term.getSelection()); term.clearSelection(); } else await paste(t);
  }));
  activate(t);
  connect(t);
}

const byId = (id) => sessions.find((t) => t.id === id);
api.on('session:status', (id, text) => byId(id)?.term.write(`\x1b[2m${text}\x1b[0m\r\n`));
api.on('session:data', (id, data) => {
  const t = byId(id);
  if (t) t.term.write(data, () => api.send('session:ack', id, data.length));
});
api.on('session:open', (id) => {
  const t = byId(id);
  if (!t) return;
  t.ready = true;
  api.send('session:resize', id, t.term.cols, t.term.rows);
  syncFiles();
});
// Den som loggar ut själv är klar med rutan. Vid avbrott, eller om servern stänger direkt,
// står den kvar så att meddelandet går att läsa.
api.on('session:end', (id, message, loggedOut) => {
  const t = byId(id);
  if (!t) return;
  if (t.rdp) { rdpEnded(t, message); return; }
  if (loggedOut && t.typed) { t.id = null; closeSession(t); } else ended(t, message);
});
api.on('status', (id, up) => { status.set(id, up); renderHosts(); });

// En pågående uppdatering får inte döljas med Esc
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('dialog').dataset.busy) e.preventDefault(); }, true);
$('dialog').addEventListener('cancel', (e) => { if ($('dialog').dataset.busy) e.preventDefault(); });

// ---------- Kortkommandon ----------
// Vanliga Ctrl+bokstav lämnas åt terminalen, utom Ctrl+K utanför den.
const fontKey = (e) => (mod(e) && !e.altKey ? { '+': 1, '=': 1, '-': -1, 0: 0 }[e.key] : undefined);
function isShortcut(e) {
  return fontKey(e) !== undefined || (e.ctrlKey && e.key === 'Tab') || (mod(e) && e.shiftKey && ['KeyK', 'KeyW', 'KeyD', 'KeyE', 'KeyF', 'KeyP', 'KeyB', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.code));
}
window.addEventListener('keydown', (e) => {
  if ($('dialog').open) return;
  // I en RDP-ruta går alla tangenter till servern, utom Ctrl+Shift+K som leder tillbaka till listan
  // och Ctrl+Tab när det finns en annan flik att byta till.
  if (e.target.closest?.('.rdp')) {
    if (!(mod(e) && e.shiftKey && e.code === 'KeyK') && !(e.ctrlKey && !e.altKey && e.key === 'Tab' && tabs.length > 1)) return;
    e.stopImmediatePropagation();
  }
  const inTerm = e.target.closest?.('.term');
  if (fontKey(e) !== undefined) { e.preventDefault(); changeFont(fontKey(e)); return; }
  if (mod(e) && e.code === 'KeyK' && (e.shiftKey || !inTerm)) { e.preventDefault(); $('search').focus(); $('search').select(); }
  else if (mod(e) && e.shiftKey && e.code === 'KeyW' && active) { e.preventDefault(); closeSession(active); }
  else if (mod(e) && e.shiftKey && (e.code === 'KeyD' || e.code === 'KeyE') && active) { e.preventDefault(); guard(splitPane)(e.code === 'KeyD' ? 'row' : 'col'); }
  else if (mod(e) && e.shiftKey && active && shortcuts[e.code]) { e.preventDefault(); guard(shortcuts[e.code])(); }
  else if (mod(e) && e.shiftKey && inTerm && e.code.startsWith('Arrow')) { e.preventDefault(); focusToward(e.code); }
  else if (e.ctrlKey && e.key === 'Tab' && tabs.length) {
    e.preventDefault();
    switchTab(e.shiftKey ? -1 : 1);
  }
});

// ---------- Tema ----------
let theme = 'mork';
const UI_VARS = ['bg', 'side', 'raise', 'line', 'text', 'dim', 'accent', 'on-accent', 'up', 'down'];
const ANSI = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];

function terminalColors() {
  const { ui, ansi, light } = THEMES[theme];
  const colors = { background: ui[0], foreground: ui[4], cursor: ui[6], cursorAccent: ui[0], selectionBackground: light ? '#b5d0ee' : `${ui[5]}66` };
  ANSI.forEach((c, i) => { colors[c] = ansi[i]; colors[`bright${c[0].toUpperCase()}${c.slice(1)}`] = ansi[i + 8]; });
  // På ljus botten mörkas färger som annars blir oläsliga, till exempel gult från program.
  return { theme: colors, minimumContrastRatio: light ? 4.5 : 1 };
}

function applyTheme(id) {
  theme = Object.hasOwn(THEMES, id) ? id : 'mork';
  const root = document.documentElement.style;
  UI_VARS.forEach((v, i) => root.setProperty(`--${v}`, THEMES[theme].ui[i]));
  root.colorScheme = THEMES[theme].light ? 'light' : 'dark';
  for (const t of sessions) Object.assign(t.term.options, terminalColors());
}

async function chooseTheme() {
  const before = theme;
  const ok = await showDialog((close) => el('form', { onsubmit: (e) => { e.preventDefault(); close(true); } },
    el('h2', {}, 'Välj tema'),
    el('div', { class: 'themes' }, ...Object.entries(THEMES).map(([id, t]) => el('label', {},
      el('input', { type: 'radio', name: 'theme', checked: id === before, onchange: () => applyTheme(id) }),
      (() => {
        const sample = el('span', { class: 'sample', 'aria-hidden': 'true' }, el('b', {}, '$'), ' ls ', el('i', {}, 'log'));
        Object.assign(sample.style, { background: t.ui[0], color: t.ui[4], borderColor: t.ui[3] });
        sample.children[0].style.color = t.ansi[2];
        sample.children[1].style.color = t.ansi[4];
        return sample;
      })(),
      el('span', {}, t.name)))),
    el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => close(false) }, 'Avbryt'), el('button', { class: 'primary' }, 'Använd'))));
  if (!ok) { applyTheme(before); return; }
  await api.call('settings:theme', theme, !!THEMES[theme].light);
}

// ---------- Verktyg ----------
const CLASSES = {
  lower: ['a–z', 'abcdefghijklmnopqrstuvwxyz'], upper: ['A–Z', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'],
  digit: ['0–9', '0123456789'], symbol: ['Specialtecken', '!#%&()*+,-./:;<=>?@[]^_{}~'],
};

/** Slumptal 0..n-1 utan skevhet. */
function randomInt(n) {
  const limit = 2 ** 32 - (2 ** 32 % n);
  const b = new Uint32Array(1);
  do crypto.getRandomValues(b); while (b[0] >= limit);
  return b[0] % n;
}

/** Varje vald teckentyp förekommer minst en gång. */
function makePassword(length, kinds, clear) {
  const sets = kinds.map((k) => [...CLASSES[k][1]].filter((c) => !clear || !'Il1O0o|'.includes(c)).join(''));
  const all = sets.join('');
  for (;;) {
    const p = Array.from({ length }, () => all[randomInt(all.length)]).join('');
    if (sets.every((s) => [...p].some((c) => s.includes(c)))) return p;
  }
}

function showPasswordTool() {
  return showDialog((close) => {
    const out = el('output', { class: 'secret' });
    const length = el('input', { type: 'number', min: 8, max: 128, value: '20' });
    const boxes = Object.keys(CLASSES).map((k) => [k, el('input', { type: 'checkbox', checked: true, onchange: () => make() })]);
    const clear = el('input', { type: 'checkbox', checked: true, onchange: () => make() });
    const copy = el('button', { class: 'primary', onclick: guard(async () => {
      await api.call('clipboard:secret', out.textContent);
      copy.textContent = 'Kopierat';
      toast('Lösenordet är kopierat och tas bort från urklipp om en minut.');
    }) }, 'Kopiera');
    const make = () => {
      const kinds = boxes.filter(([, b]) => b.checked).map(([k]) => k);
      const n = Math.min(128, Math.max(8, Math.round(Number(length.value)) || 20));
      copy.disabled = !kinds.length;
      copy.textContent = 'Kopiera';
      out.textContent = kinds.length ? makePassword(n, kinds, clear.checked) : 'Välj minst en teckentyp';
    };
    length.addEventListener('input', make);
    length.addEventListener('change', () => { length.value = String(Math.min(128, Math.max(8, Math.round(Number(length.value)) || 20))); });
    make();
    return el('div', {}, el('h2', {}, 'Skapa lösenord'), out, field('Längd (8–128)', length),
      el('div', { class: 'checks' }, ...boxes.map(([k, b]) => el('label', { class: 'check' }, b, CLASSES[k][0]))),
      el('label', { class: 'check' }, clear, 'Undvik tecken som liknar varandra (I, l, 1, O, 0)'),
      el('div', { class: 'buttons' }, el('button', { class: 'left', onclick: make }, 'Nytt lösenord'),
        el('button', { onclick: () => close(null) }, 'Stäng'), copy));
  });
}

async function showKeyTool() {
  const made = await showDialog((close) => {
    const type = el('select', {}, el('option', { value: 'ed25519' }, 'Ed25519 (rekommenderas)'), el('option', { value: 'rsa' }, 'RSA 4096 (för äldre servrar)'));
    const comment = el('input', { maxLength: 200, spellcheck: false, placeholder: 'Till exempel namn och dator' });
    const pass = el('input', { type: 'password', autocomplete: 'off' });
    const again = el('input', { type: 'password', autocomplete: 'off' });
    const error = el('p', { class: 'error', role: 'alert' });
    const go = el('button', { class: 'primary' }, 'Välj plats och skapa');
    return el('form', { onsubmit: async (e) => {
      e.preventDefault();
      if (pass.value !== again.value) { error.textContent = 'Lösenfraserna är inte lika.'; return; }
      error.textContent = '';
      go.disabled = true;
      try {
        const r = await api.call('key:create', { type: type.value, comment: comment.value, passphrase: pass.value });
        if (r) close(r);
      } catch (err) { error.textContent = err.message; }
      go.disabled = false;
    } },
      el('h2', {}, 'Skapa SSH-nyckel'), field('Typ', type), field('Kommentar', comment),
      field('Lösenfras (valfri, skyddar nyckeln om filen kommer på villovägar)', pass), field('Upprepa lösenfrasen', again), error,
      el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => close(null) }, 'Avbryt'), go));
  });
  if (!made) return;
  await showDialog((close) => {
    const quoted = `'${made.public.replaceAll("'", "'\\''")}'`;
    const command = `mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo ${quoted} >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`;
    const copy = (text, label) => el('button', { onclick: guard(async (e) => { await api.call('clipboard:write', text); e.target.textContent = 'Kopierat'; }) }, label);
    return el('div', {}, el('h2', {}, 'Nyckeln är skapad'),
      el('p', {}, 'Privat nyckel, dela den aldrig: ', el('code', {}, made.file)),
      el('p', {}, 'Publik nyckel, den ska ligga på servern:'),
      el('div', { class: 'scroll' }, el('pre', { class: 'wrap' }, made.public)),
      el('p', { class: 'after' }, 'Logga in på servern, klistra in kommandot och kör det. Skriv sedan sökvägen till den privata nyckeln i fältet Nyckelfil när du redigerar maskinen.'),
      el('div', { class: 'buttons' }, copy(made.file, 'Kopiera sökväg'), copy(made.public, 'Kopiera publik nyckel'), copy(command, 'Kopiera kommando'),
        el('button', { class: 'primary', onclick: () => close(null) }, 'Klar')));
  }, true);
}

// ---------- Om och uppdatering ----------
async function showAbout() {
  const info = await api.call('app:info');
  await showDialog((close) => el('div', { class: 'about' },
    el('img', { src: '../../assets/icon.ico', alt: '', width: 72, height: 72 }),
    el('h2', {}, 'KogerConnect'),
    el('p', {}, 'SSH och RDP på ett ställe'),
    el('p', {}, `Version ${info.version}${info.portable ? ' (portabel)' : ''}`),
    el('p', { class: 'maker' }, 'PP – Pilen Productions'),
    el('p', { class: 'maker' }, 'Används på egen risk och utan garantier.'),
    el('div', { class: 'buttons' },
      el('button', { onclick: () => { close(null); guard(showTerms)(); } }, 'Användarvillkor'),
      el('button', { onclick: () => { close(null); guard(showUpdate)(); } }, 'Sök efter uppdateringar'),
      el('button', { class: 'primary', onclick: () => close(null) }, 'Stäng'))));
}

async function showTerms() {
  const info = await api.call('app:info');
  await showDialog((close) => el('div', {},
    el('h2', {}, 'Användarvillkor och friskrivning'),
    el('div', { class: 'scroll terms', tabindex: 0 }, info.terms),
    el('div', { class: 'buttons' }, el('button', { class: 'primary', onclick: () => close(null) }, 'Stäng'))), true);
}

async function showUpdate() {
  toast('Söker efter uppdateringar …');
  const u = await api.call('update:check');
  $('toast').hidden = true;
  if (!u.configured) return toast('Den här versionen har ingen uppdateringsadress inställd.');
  if (!u.newer) return toast(`Du har den senaste versionen (${u.current}).`);
  await showDialog((close) => {
    const error = el('p', { class: 'error', role: 'alert' });
    const later = el('button', { onclick: () => close(null) }, u.manual ? 'Stäng' : 'Senare');
    const go = el('button', { class: 'primary', onclick: async () => {
      go.disabled = later.disabled = true;
      $('dialog').dataset.busy = '1';
      go.textContent = 'Hämtar …';
      try { await api.call('update:install'); } catch (e) { error.textContent = e.message; go.disabled = later.disabled = false; delete $('dialog').dataset.busy; go.textContent = 'Försök igen'; }
    } }, 'Uppdatera och starta om');
    return el('div', {}, el('h2', {}, `Version ${u.version} finns`), el('p', {}, `Du har ${u.current}.`),
      u.notes ? el('p', { class: 'notes' }, u.notes) : null,
      u.manual ? el('p', {}, 'Hämta den nya versionen från nedladdningssidan, stäng appen och ersätt den gamla. Dina maskiner finns kvar.') : null,
      !u.manual && sessions.some((t) => t.id) ? el('p', { class: 'warn' }, 'Öppna sessioner stängs när appen uppdateras.') : null,
      error, el('div', { class: 'buttons' }, later, u.manual ? el('button', { class: 'primary', onclick: () => api.call('update:page') }, 'Öppna nedladdningssidan') : go));
  });
  return undefined;
}

$('view').addEventListener('click', guard(async (e) => {
  if (!e.target.dataset.view) return;
  view = e.target.dataset.view;
  renderHosts();
  await api.call('settings:view', view);
}));
$('search').addEventListener('input', renderHosts);
$('search').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const first = orderedGroups().find((g) => g[1].length)?.[1][0];
    if (first) { $('search').value = ''; renderHosts(); goTo(first); }
  } else if (e.key === 'Escape') { $('search').value = ''; renderHosts(); focusActive(); }
});
$('add').addEventListener('click', guard(() => editHost(null)));
$('add-group').addEventListener('click', guard(() => editGroup(null)));
$('import').addEventListener('click', guard(importHosts));
$('empty-import').addEventListener('click', guard(importHosts));
$('split-row').addEventListener('click', () => guard(splitPane)('row'));
$('split-col').addEventListener('click', () => guard(splitPane)('col'));
$('status').addEventListener('click', guard(async () => {
  $('status').disabled = true;
  try { await api.call('status:check'); } finally { $('status').disabled = false; }
}));
new ResizeObserver(fitShown).observe($('panes'));

