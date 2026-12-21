'use strict';
/* global mod, $, el, api, guard, toast, showDialog, field, active, sessions, byId, isMarked */
/* exported syncFiles, toggleFiles */
// Filpanelen: servern i den aktiva rutan överst och den här datorn underst. Det går att dra mellan dem,
// ut till Utforskaren och in därifrån.
let filesOpen = false;
let local = null; // { path, parent, entries } för den här datorn
const picked = { remote: new Set(), local: new Set() };
const last = { remote: null, local: null };

const sizeText = (n) => {
  if (!Number.isFinite(n)) return '';
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
  return `${i && n < 10 ? n.toFixed(1).replace('.', ',') : Math.round(n)} ${units[i]}`;
};
const dateText = (s) => new Date(s * 1000).toLocaleString('sv-SE', { dateStyle: 'short', timeStyle: 'short' });
// Riktningstecken kan få "exe.txt" att se ut som något annat
const showName = (n) => n.replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '\ufffd');
const sorted = (list) => list.sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name, 'sv', { numeric: true }));

async function loadFiles(t, dir) {
  const job = t.filesJob = {};
  try {
    const list = await api.call('files:list', t.id, dir);
    if (t.filesJob !== job) return;
    sorted(list.entries);
    t.files = list;
  } catch (e) {
    if (t.filesJob !== job) return;
    if (t.files?.path) toast(e.message); else t.files = { error: e.message };
  }
  renderRemote();
}

let localJob;
async function loadLocal(dir) {
  const job = localJob = {};
  try {
    const list = await api.call('local:list', dir);
    if (localJob !== job) return;
    if (list.path) sorted(list.entries);
    local = list;
  } catch (e) {
    if (localJob !== job) return;
    toast(e.message);
    if (!local) { local = { path: '', parent: null, entries: [], hidden: 0 }; loadLocal(''); }
  }
  renderLocal();
}

/** Anropas när aktiv ruta eller anslutning ändras. */
let drawn = null;
function syncFiles() {
  $('show-files').setAttribute('aria-pressed', String(filesOpen));
  $('files').hidden = $('files-grip').hidden = !filesOpen || !active || !!active.rdp;
  if ($('files').hidden) { drawn = null; return; }
  if (!local) { local = { path: '', parent: null, entries: [], hidden: 0 }; loadLocal(null); }
  const t = active;
  if (t.ready && !t.files) { t.files = { loading: true }; loadFiles(t, null); }
  const state = [t, t.files, t.ready];
  if (drawn?.every((v, i) => v === state[i])) return;
  renderRemote();
}

async function transfer(t, start) {
  if (t.progress) { toast('En överföring pågår redan. Vänta eller avbryt den.'); return; }
  t.progress = { name: 'Förbereder …', done: 0, total: 0 };
  renderRemote();
  try {
    const r = await start();
    if (r && !r.declined) toast(`${r.count} ${r.count === 1 ? 'fil är klar' : 'filer är klara'}.${r.skipped ? ` ${r.skipped} länkar eller specialfiler hoppades över.` : ''}`);
  } catch (e) { toast(e.message); }
  t.progress = null;
  if (sessions.includes(t) && t.ready && t.files?.path) await loadFiles(t, t.files.path); else renderRemote();
  if (local?.path) await loadLocal(local.path);
}

/** Hämtar till mappen som visas under Den här datorn, eller till en undermapp där. */
function download(t, paths, dest = local?.path) {
  if (!dest) { toast('Öppna först en mapp under Den här datorn.'); return; }
  transfer(t, () => api.call('files:download', t.id, paths, dest));
}
function send(t, paths, dir = t.files?.path) {
  if (!t.ready || !dir) { toast('Servern är inte ansluten.'); return; }
  transfer(t, () => api.call('files:send', t.id, dir, paths));
}

async function askName(title, value, action) {
  return showDialog((close) => {
    const input = el('input', { value, spellcheck: false, maxLength: 255 });
    const error = el('p', { class: 'error', role: 'alert' });
    return el('form', { onsubmit: async (e) => {
      e.preventDefault();
      try { await action(input.value); close(true); } catch (err) { error.textContent = err.message; }
    } }, el('h2', {}, title), field('Namn', input), error,
      el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => close(false) }, 'Avbryt'), el('button', { class: 'primary' }, 'Spara')));
  });
}

// ---------- Rader, markering och dragning ----------
const entriesOf = (side) => (side === 'remote' ? active?.files?.entries : local?.entries) || [];

function select(side, f, e) {
  const set = picked[side];
  const list = entriesOf(side);
  if (e.shiftKey && last[side]) {
    const [a, b] = [list.findIndex((x) => x.path === last[side]), list.indexOf(f)].sort((x, y) => x - y);
    if (a >= 0) { set.clear(); for (const x of list.slice(a, b + 1)) set.add(x.path); }
  } else {
    if (!mod(e)) { const only = set.size === 1 && set.has(f.path); set.clear(); if (only) set.add(f.path); }
    if (set.has(f.path)) set.delete(f.path); else set.add(f.path);
    last[side] = f.path;
  }
  for (const row of $('files').querySelectorAll(`.file[data-side=${side}]`)) row.classList.toggle('picked', set.has(row.dataset.path));
}

let drag = null;
function startDrag(e, side, f) {
  if (e.button !== 0 || f.place || e.target.closest('.icon')) return;
  drag = { side, x: e.clientX, y: e.clientY, id: e.pointerId, row: e.currentTarget, f, t: active, ghost: null, over: null };
}

/** Var pekaren är: motsatt lista, eventuellt en mapp i den. */
function dropTarget(e) {
  const at = document.elementFromPoint(e.clientX, e.clientY);
  const zone = at?.closest('.side');
  const to = drag.side === 'remote' ? 'local' : 'remote';
  if (zone?.dataset.side !== to) return null;
  const row = at.closest('.file[data-dir]');
  return { zone, row, dir: row ? row.dataset.path : to === 'local' ? local?.path : active?.files?.path };
}

function markOver(target) {
  for (const n of $('files').querySelectorAll('.over')) n.classList.remove('over');
  if (target?.dir) (target.row || target.zone).classList.add('over');
}

function endDrag() {
  const d = drag;
  drag = null;
  d?.ghost?.remove();
  markOver(null);
  return d;
}

window.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.id || drag.out) return;
  if (!(e.buttons & 1)) { endDrag(); return; }
  if (!drag.ghost) {
    if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6) return;
    const set = picked[drag.side];
    drag.paths = set.has(drag.f.path) ? entriesOf(drag.side).filter((x) => set.has(x.path)).map((x) => x.path) : [drag.f.path];
    drag.ghost = el('div', { class: 'ghost' }, drag.paths.length === 1 ? showName(drag.f.name) : `${drag.paths.length} filer och mappar`);
    document.body.append(drag.ghost);
    try { drag.row.setPointerCapture(drag.id); } catch { /* raden ritades om */ }
  }
  drag.ghost.style.transform = `translate(${e.clientX + 12}px, ${e.clientY + 12}px)`;
  markOver(dropTarget(e));
  const outside = e.clientX < 0 || e.clientY < 0 || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight;
  if (outside) dragOut();
});

window.addEventListener('pointerup', (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  if (drag.out) { // släpptes innan filen hann hämtas
    const d = endDrag();
    d.released = true;
    api.call('files:cancel', d.t.id).catch(() => {});
    return;
  }
  const target = drag.ghost && dropTarget(e);
  const d = endDrag();
  if (!d.ghost) return;
  window.addEventListener('click', (c) => { c.stopPropagation(); c.preventDefault(); }, { capture: true, once: true });
  setTimeout(() => window.dispatchEvent(new MouseEvent('click')), 0); // tar bort spärren om inget klick kom
  if (!target?.dir || !sessions.includes(d.t)) return;
  if (d.side === 'remote') download(d.t, d.paths, target.dir); else send(d.t, d.paths, target.dir);
});
window.addEventListener('pointercancel', () => { if (drag && !drag.out) endDrag(); });

/** Utanför fönstret tar Windows över. Det kräver en färdig fil, så den hämtas medan knappen hålls nere. */
function dragOut() {
  const d = drag;
  d.out = true;
  d.ghost.remove();
  if (d.side === 'local') { endDrag(); return; }
  if (d.t.progress) { endDrag(); toast('En överföring pågår redan. Vänta eller avbryt den.'); return; }
  toast('Hämtar. Håll kvar musknappen tills filen följer med pekaren.');
  d.t.progress = { name: 'Förbereder …', done: 0, total: 0 };
  api.call('files:dragout', d.t.id, d.paths)
    .then(() => { $('toast').hidden = true; }, (e) => toast(d.released ? 'Filen hann inte hämtas. Dra den till Den här datorn i stället.' : e.message))
    .finally(() => { d.t.progress = null; if (drag === d) endDrag(); renderRemote(); });
}

function fileRow(side, f, open, ...tools) {
  const name = showName(f.name);
  const row = el('div', { oncontextmenu: (e) => fileMenu(e, side, f, open, tools), class: `file${picked[side].has(f.path) ? ' picked' : ''}`, onpointerdown: (e) => startDrag(e, side, f),
    onclick: (e) => {
      if (f.place || e.target.closest('.icon')) return;
      if (!f.dir || mod(e) || e.shiftKey || !e.target.closest('button')) select(side, f, e);
    } },
    f.dir ? el('button', { class: 'fname', title: name, onclick: (e) => { if (!mod(e) && !e.shiftKey) open(f.path); } }, f.place ? name : `${name}/`) : el('span', { class: 'fname', title: name }, name),
    el('small', { title: f.mtime ? dateText(f.mtime) : '' }, f.link ? 'länk' : f.dir ? '' : sizeText(f.size)),
    ...tools.filter(Boolean).map(([text, label, fn]) => el('button', { class: 'icon', title: label, 'aria-label': `${label} ${name}`, onclick: guard(fn) }, text)));
  row.dataset.side = side;
  row.dataset.path = f.path;
  if (f.dir) row.dataset.dir = '1';
  return row;
}

/** Samma val som knapparna på raden, och några till. */
function fileMenu(e, side, f, open, tools) {
  if (!f.place && !picked[side].has(f.path)) select(side, f, {});
  const many = !f.place && picked[side].size > 1 ? ` (${picked[side].size})` : '';
  showMenu(e, [
    f.dir && { text: 'Öppna', run: () => open(f.path) },
    ...tools.filter(Boolean).map(([, label, fn], i) => ({ text: i === 0 ? label + many : `${label} …`, run: fn, danger: label === 'Ta bort' })),
    null,
    { text: 'Kopiera sökväg', run: () => api.call('clipboard:write', f.path) },
    null,
    ...folderRows(side),
  ]);
}

function folderRows(side) {
  if (side === 'local') return [{ text: 'Läs in igen', run: () => loadLocal(local.path) }];
  const t = active;
  if (!t?.ready || !t.files?.path) return [];
  return [{ text: 'Ny mapp …', run: () => newFolder(t) }, { text: 'Skicka filer …', run: () => transfer(t, () => api.call('files:pick', t.id, t.files.path, false)) }, { text: 'Läs in igen', run: () => loadFiles(t, t.files.path) }];
}

async function newFolder(t) {
  const dir = t.files.path;
  if (await askName('Ny mapp', '', (n) => api.call('files:mkdir', t.id, dir, n))) await loadFiles(t, dir);
}

/** En del av panelen. Rullningsläget behålls när samma mapp ritas om. */
function drawSide(id, d, top, rows, foot) {
  const box = $(id);
  const key = `${top.owner}|${d.path}`;
  if (box.dataset.key !== key) { picked[box.dataset.side].clear(); last[box.dataset.side] = null; }
  const scroll = box.dataset.key === key ? box.querySelector('.files-list')?.scrollTop || 0 : 0;
  box.dataset.key = key;
  const list = el('div', { class: 'files-list', oncontextmenu: (e) => showMenu(e, folderRows(box.dataset.side)) }, ...rows);
  if (!rows.length) list.append(el('p', { class: 'files-note' }, 'Mappen är tom.'));
  if (d.hidden) list.append(el('p', { class: 'files-note' }, `${d.hidden} till visas inte.`));
  const where = el('input', { value: d.path, 'aria-label': top.label, spellcheck: false, placeholder: 'Enheter och mappar' });
  box.replaceChildren(el('h3', {}, top.title),
    el('form', { class: 'files-top', onsubmit: (e) => { e.preventDefault(); top.open(where.value); } },
      el('button', { type: 'button', title: 'Mappen ovanför', 'aria-label': 'Mappen ovanför', disabled: d.parent === null, onclick: () => top.open(d.parent) }, '↑'), where,
      el('button', { type: 'button', title: 'Läs in igen', 'aria-label': 'Läs in igen', onclick: () => top.open(d.path) }, '↻')),
    list, ...(foot ? [foot] : []));
  list.scrollTop = scroll;
}

const chosen = (side, f) => (picked[side].has(f.path) ? [...picked[side]] : [f.path]);

function renderLocal() {
  if (!filesOpen || !local) return;
  drawSide('files-local', local, { owner: 'local', title: 'Den här datorn', label: 'Mapp i den här datorn', open: loadLocal },
    local.entries.map((f) => fileRow('local', f, loadLocal, !f.place && ['⤒', 'Skicka till servern', () => send(active, chosen('local', f))])));
}

function renderRemote() {
  if (!filesOpen || !active) return;
  const t = active;
  const d = t.files;
  drawn = [t, d, t.ready];
  const box = $('files-remote');
  const title = el('h3', {}, t.host.name);
  if (!t.ready) { box.dataset.key = ''; box.replaceChildren(title, el('p', { class: 'files-note' }, 'Filerna visas när maskinen är ansluten.')); return; }
  if (d?.error) { box.replaceChildren(title, el('p', { class: 'files-note' }, d.error), el('div', { class: 'files-top' }, el('button', { onclick: () => loadFiles(t, null) }, 'Försök igen'))); return; }
  if (!d?.path) { box.replaceChildren(title, el('p', { class: 'files-note' }, 'Läser in …')); return; }
  const open = (p) => loadFiles(t, p);
  const rows = d.entries.map((f) => fileRow('remote', f, open,
    ['⤓', 'Hämta', () => download(t, chosen('remote', f))],
    ['✎', 'Byt namn på', async () => { if (await askName(`Byt namn på ${showName(f.name)}`, f.name, (n) => api.call('files:rename', t.id, f.path, n))) await loadFiles(t, t.files.path); }],
    ['×', 'Ta bort', () => removeFile(t, f)]));
  const p = t.progress;
  const foot = p
    ? el('div', { class: 'files-foot' }, el('span', { class: 'what' }, `${showName(p.name)}${p.total ? ` · ${sizeText(p.done)} av ${sizeText(p.total)}` : ''}`),
      el('progress', { max: p.total || 1, value: p.done, 'aria-label': 'Överföring' }), el('button', { onclick: guard(() => api.call('files:cancel', t.id)) }, 'Avbryt'))
    : el('div', { class: 'files-foot' }, el('button', { onclick: guard(() => newFolder(t)) }, 'Ny mapp'),
      el('button', { onclick: () => transfer(t, () => api.call('files:pick', t.id, d.path, false)) }, 'Skicka filer …'));
  drawSide('files-remote', d, { owner: t.id, title: t.host.name, label: 'Mapp på servern', open }, rows, foot);
}

async function removeFile(t, f) {
  const prod = isMarked(t.host);
  const ok = await showDialog((close) => el('div', {}, el('h2', {}, `Ta bort ${showName(f.name)}?`),
    el('p', { class: prod ? 'warn' : '' }, `Tas bort från ${t.host.name}${prod ? ', som är produktion' : ''}. Det går inte att ångra.`),
    el('p', {}, el('code', {}, showName(f.path))),
    el('div', { class: 'buttons' }, el('button', { onclick: () => close(false) }, 'Avbryt'), el('button', { class: 'danger', onclick: () => close(true) }, 'Ta bort'))));
  if (!ok) return;
  await api.call('files:delete', t.id, f.path);
  await loadFiles(t, t.files.path);
}

api.on('files:progress', (id, p) => {
  const t = byId(id);
  if (!t?.progress) return;
  t.progress = p;
  if (t !== active || !filesOpen || drag) return;
  // Bara foten uppdateras, så att listan går att använda under tiden
  const foot = $('files-remote').querySelector('.files-foot');
  const bar = foot?.querySelector('progress');
  if (!bar) { renderRemote(); return; }
  foot.querySelector('.what').textContent = `${showName(p.name)} · ${sizeText(p.done)} av ${sizeText(p.total)}`;
  bar.max = p.total || 1;
  bar.value = p.done;
});

// ---------- Filer från Utforskaren ----------
const fromExplorer = (e) => e.dataTransfer?.types.includes('Files');

function explorerDrop(zone, find) {
  let over = null;
  const mark = (n) => { if (over !== n) { over?.classList.remove('over'); n?.classList.add('over'); over = n; } };
  zone.addEventListener('dragover', (e) => {
    const target = fromExplorer(e) && find(e);
    mark(target?.mark || null);
    if (target) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }
  });
  zone.addEventListener('dragleave', (e) => { if (!zone.contains(e.relatedTarget)) mark(null); });
  zone.addEventListener('drop', guard(async (e) => {
    const target = fromExplorer(e) && find(e);
    mark(null);
    e.preventDefault();
    if (!target) return;
    const list = [...e.dataTransfer.files]; // töms när händelsen är klar
    const { t } = target;
    const dir = target.dir || t.files?.path || (await api.call('files:list', t.id, null)).path;
    if (!filesOpen) toggleFiles();
    await transfer(t, () => api.dropFiles(t.id, dir, ...list));
  }));
}
explorerDrop($('files-remote'), (e) => {
  if (!active?.ready || !active.files?.path) return null;
  const row = e.target.closest?.('.file[data-dir]');
  return { t: active, dir: row ? row.dataset.path : active.files.path, mark: row || $('files-remote') };
});
explorerDrop($('panes'), (e) => {
  const t = sessions.find((s) => s.pane.contains(e.target));
  return t?.ready ? { t, mark: t.pane } : null;
});
// Utanför målen ska en släppt fil inte göra något alls
for (const type of ['dragover', 'drop']) window.addEventListener(type, (e) => { if (fromExplorer(e) && !e.defaultPrevented) { e.preventDefault(); e.dataTransfer.dropEffect = 'none'; } });

function toggleFiles() {
  if (!active || active.rdp) { toast(active ? 'Filpanelen finns bara för SSH-maskiner.' : 'Anslut till en maskin först.'); return; }
  filesOpen = !filesOpen;
  syncFiles();
  if (filesOpen && local?.path) loadLocal(local.path);
}
$('show-files').addEventListener('click', toggleFiles);
