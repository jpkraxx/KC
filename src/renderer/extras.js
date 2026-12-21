'use strict';
/* global $, el, api, guard, toast, showDialog, field, active, sessions, hosts, leaves, layout, focusActive, isMarked, receivers, pasteText, typeInto, loadHosts, applyTheme, toggleFiles, editHost, importHosts, chooseTheme, showPasswordTool, showKeyTool, showAbout, showTerms, showUpdate, switchTab, applySizes, changeFont */
/* exported renderBroadcast, shortcuts, saveBackup, loadBackup, exportSsh */

// ---------- Skriv till alla rutor i fliken ----------
const terminals = (tab) => leaves(tab.root).filter((t) => !t.rdp);
function renderBroadcast() {
  const list = active ? terminals(active.tab) : [];
  const on = !!active?.tab.broadcast;
  $('broadcast').hidden = list.length < 2;
  $('broadcast').setAttribute('aria-pressed', String(on));
  $('banner').hidden = !on;
  if (on) {
    $('banner').replaceChildren(el('span', {}, `Det du skriver går till alla ${list.length} rutor: ${list.map((t) => t.host.name).join(', ')}`),
      el('button', { onclick: toggleBroadcast }, 'Stäng av'));
  }
}

async function toggleBroadcast() {
  const tab = active?.tab;
  if (!tab) return;
  if (!tab.broadcast) {
    const list = terminals(tab);
    const prod = list.some((t) => isMarked(t.host));
    const ok = await showDialog((close) => el('div', {}, el('h2', {}, `Skriva till ${list.length} rutor samtidigt?`),
      el('p', {}, 'Allt du skriver och klistrar in körs på:'),
      el('ul', {}, ...list.map((t) => el('li', {}, t.host.name + (isMarked(t.host) ? ' (produktion)' : '')))),
      prod ? el('p', { class: 'warn' }, 'Minst en av maskinerna är produktion.') : null,
      el('div', { class: 'buttons' }, el('button', { onclick: () => close(false) }, 'Avbryt'), el('button', { class: 'primary', onclick: () => close(true) }, 'Skriv till alla'))));
    const now = terminals(tab);
    if (!ok || now.length !== list.length || now.some((t) => !list.includes(t)) || now.length < 2) return;
  }
  tab.broadcast = !tab.broadcast;
  layout();
  focusActive();
}

// ---------- Sök i terminalen ----------
function openFind() {
  const t = active;
  if (!t || t.rdp) { toast('Välj en terminal först.'); return; }
  const old = t.pane.querySelector('.find input');
  if (old) { old.focus(); old.select(); return; }
  const input = el('input', { type: 'search', placeholder: 'Sök i terminalen', 'aria-label': 'Sök i terminalen', spellcheck: false });
  const find = (older, incremental = false) => {
    const hit = !input.value || (older ? t.search.findPrevious(input.value, { incremental }) : t.search.findNext(input.value));
    box.classList.toggle('none', !hit);
    note.textContent = hit ? '' : 'Finns inte';
  };
  const close = () => { box.remove(); t.term.clearSelection(); t.fit.fit(); t.term.focus(); };
  const note = el('small', { role: 'status' });
  const box = el('div', { class: 'find' }, input,
    el('button', { title: 'Äldre träff (Enter)', 'aria-label': 'Äldre träff', onclick: () => find(true) }, '↑'),
    el('button', { title: 'Nyare träff (Shift+Enter)', 'aria-label': 'Nyare träff', onclick: () => find(false) }, '↓'),
    el('button', { title: 'Stäng (Esc)', 'aria-label': 'Stäng sökningen', onclick: close }, '×'), note);
  input.addEventListener('input', () => find(true, true));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); find(!e.shiftKey); } else if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  t.pane.querySelector('.term').before(box);
  t.fit.fit();
  input.focus();
}

// ---------- Sparade kommandon ----------
async function editCommand(c) {
  return showDialog((close) => {
    const name = el('input', { value: c?.name || '', maxLength: 100, spellcheck: false });
    const text = el('textarea', { value: c?.text || '', maxLength: 10000, spellcheck: false });
    const run = el('input', { type: 'checkbox', checked: c ? c.run : true });
    const error = el('p', { class: 'error', role: 'alert' });
    return el('form', { onsubmit: async (e) => {
      e.preventDefault();
      try { await api.call('commands:save', { id: c?.id, name: name.value, text: text.value, run: run.checked }); close(true); } catch (err) { error.textContent = err.message; }
    } }, el('h2', {}, c ? `Redigera ${c.name}` : 'Nytt kommando'), field('Namn', name), field('Kommando', text),
      el('label', { class: 'check' }, run, 'Kör direkt. Annars skrivs kommandot bara in, så att du kan ändra det först.'),
      el('p', { class: 'sources' }, 'Spara inte lösenord här. Texten lagras okrypterad.'), error,
      el('div', { class: 'buttons' },
        c ? el('button', { type: 'button', class: 'danger left', onclick: guard(async () => { await api.call('commands:delete', c.id); close(true); }) }, 'Ta bort') : null,
        el('button', { type: 'button', onclick: () => close(false) }, 'Avbryt'), el('button', { class: 'primary' }, 'Spara')));
  });
}

async function runCommand(t, c) {
  if (!sessions.includes(t) || !t.id) throw new Error('Rutan är inte ansluten.');
  const list = receivers(t);
  if (c.run && list.some((x) => isMarked(x.host))) {
    const ok = await showDialog((close) => {
      const cancel = el('button', { class: 'primary', onclick: () => close(false) }, 'Avbryt');
      setTimeout(() => cancel.focus());
      return el('div', {}, el('h2', {}, 'Köra i produktion?'), el('p', { class: 'warn' }, list.map((x) => x.host.name).join(', ')),
        el('div', { class: 'scroll' }, el('pre', {}, c.text)),
        el('div', { class: 'buttons' }, cancel, el('button', { class: 'danger', onclick: () => close(true) }, 'Kör')));
    });
    const now = sessions.includes(t) ? receivers(t) : [];
    if (!ok || now.some((x) => !list.includes(x))) return;
  }
  if (await pasteText(t, c.text.replace(/\n+$/, '')) && c.run) typeInto(t, '\r');
}

async function showCommands() {
  const t = active?.rdp ? null : active;
  for (;;) {
    const list = [...await api.call('commands:list')].sort((a, b) => a.name.localeCompare(b.name, 'sv', { numeric: true }));
    const pick = await showDialog((close) => {
      const search = el('input', { type: 'search', placeholder: 'Sök kommando', 'aria-label': 'Sök kommando', spellcheck: false });
      const rows = el('div', { class: 'scroll cmds' });
      const render = () => {
        const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
        const hits = list.filter((c) => words.every((w) => `${c.name} ${c.text}`.toLowerCase().includes(w)));
        rows.replaceChildren(...hits.map((c) => el('div', {},
          el('button', { type: 'button', class: 'go', title: c.text, onclick: () => close({ go: c }) }, el('span', {}, c.name), el('code', {}, c.text.split('\n')[0])),
          el('button', { type: 'button', class: 'icon', title: 'Redigera', 'aria-label': `Redigera ${c.name}`, onclick: () => close({ edit: c }) }, '✎'))));
        if (!hits.length) rows.append(el('p', { class: 'files-note' }, list.length ? 'Inget kommando matchar.' : 'Spara kommandon som du ofta använder, till exempel df -h.'));
      };
      search.addEventListener('input', render);
      render();
      return el('form', { onsubmit: (e) => { e.preventDefault(); rows.querySelector('.go')?.click(); } },
        el('h2', {}, t ? `Kör på ${receivers(t).map((x) => x.host.name).join(', ') || `${t.host.name} (inte ansluten)`}` : 'Sparade kommandon'), search, rows,
        el('div', { class: 'buttons' }, el('button', { type: 'button', class: 'left', onclick: () => close({ edit: null }) }, 'Nytt kommando'),
          el('button', { type: 'button', onclick: () => close(null) }, 'Stäng')));
    });
    if (!pick) return;
    if (pick.go) { if (!t) throw new Error('Välj en terminal först.'); await runCommand(t, pick.go); return; }
    await editCommand(pick.edit);
  }
}

// ---------- TLS-certifikat ----------
async function showCertTool() {
  const made = await showDialog((close) => {
    const input = (props = {}) => el('input', { spellcheck: false, maxLength: 128, ...props });
    const kind = el('select', { onchange: () => update() }, el('option', { value: 'csr' }, 'Ansökan (CSR) som en utfärdare signerar'), el('option', { value: 'self' }, 'Självsignerat certifikat'));
    const f = {
      names: el('textarea', { class: 'short', spellcheck: false, placeholder: 'server.exempel.se' }),
      key: el('select', {}, el('option', { value: 'rsa2048' }, 'RSA 2048 (fungerar överallt)'), el('option', { value: 'rsa4096' }, 'RSA 4096'), el('option', { value: 'p256' }, 'ECDSA P-256 (snabbare, modern)')),
      days: input({ type: 'number', min: 1, max: 3650, value: '397' }),
      org: input(), unit: input(), city: input(), state: input(), country: input({ maxLength: 2, placeholder: 'SE' }),
      passphrase: input({ type: 'password', autocomplete: 'off' }),
    };
    const again = input({ type: 'password', autocomplete: 'off' });
    const note = el('p', { class: 'sources' });
    const days = field('Giltigt i antal dagar', f.days);
    const error = el('p', { class: 'error', role: 'alert' });
    const go = el('button', { class: 'primary' }, 'Välj plats och skapa');
    function update() {
      const self = kind.value === 'self';
      days.hidden = !self;
      note.textContent = self ? 'Passar för test och interna tjänster. Webbläsare varnar tills certifikatet läggs in som betrott på datorerna.'
        : 'Skicka .csr-filen till er certifikatutfärdare. Den privata nyckeln behåller du.';
    }
    update();
    return el('form', { onsubmit: async (e) => {
      e.preventDefault();
      if (f.passphrase.value !== again.value) { error.textContent = 'Lösenfraserna är inte lika.'; return; }
      error.textContent = '';
      go.disabled = true;
      try {
        const r = await api.call('cert:create', { kind: kind.value, ...Object.fromEntries(Object.entries(f).map(([k, i]) => [k, i.value])) });
        if (r) close({ ...r, self: kind.value === 'self' });
      } catch (err) { error.textContent = err.message; error.scrollIntoView({ block: 'nearest' }); }
      go.disabled = false;
    } },
      el('h2', {}, 'Skapa TLS-certifikat'), field('Typ', kind), note,
      field('DNS-namn och IP-adresser, ett per rad', f.names), days, field('Nyckel', f.key),
      el('details', {}, el('summary', {}, 'Organisation och lösenfras (valfritt)'),
        field('Organisation', f.org), field('Avdelning', f.unit), field('Ort', f.city), field('Län eller region', f.state), field('Land, två bokstäver', f.country),
        field('Lösenfras för nyckeln (många webbservrar kan då inte starta själva)', f.passphrase), field('Upprepa lösenfrasen', again)),
      error,
      el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => close(null) }, 'Avbryt'), go));
  }, true);
  if (!made) return;
  const next = await showDialog((close) => el('div', {}, el('h2', {}, made.self ? 'Certifikatet är skapat' : 'Ansökan är skapad'),
    el('p', {}, 'Gäller: ', el('code', {}, made.names.join(', ')), made.until ? ` till ${made.until.slice(0, 10)}` : ''),
    el('p', {}, 'Privat nyckel, dela den aldrig: ', el('code', {}, made.keyFile)),
    el('p', {}, made.self ? 'Certifikat: ' : 'Ansökan till utfärdaren: ', el('code', {}, made.file)),
    made.fingerprint ? el('p', {}, 'Fingeravtryck (SHA-256): ', el('code', {}, made.fingerprint)) : null,
    el('div', { class: 'scroll' }, el('pre', { class: 'wrap' }, made.text)),
    el('div', { class: 'buttons' },
      el('button', { onclick: guard(async (e) => { await api.call('clipboard:write', made.text); e.target.textContent = 'Kopierat'; }) }, made.self ? 'Kopiera certifikat' : 'Kopiera ansökan'),
      made.self ? el('button', { onclick: () => close('pfx') }, 'Skapa PFX-fil') : null,
      el('button', { class: 'primary', onclick: () => close(null) }, 'Klar'))), true);
  if (next === 'pfx') await showPfxTool();
}

// ---------- PFX ----------
async function showPfxTool() {
  const start = await api.call('pfx:files');
  const made = await showDialog((close) => {
    const secret = () => el('input', { type: 'password', autocomplete: 'off', maxLength: 128 });
    const [passphrase, password, again] = [secret(), secret(), secret()];
    const legacy = el('input', { type: 'checkbox' });
    const error = el('p', { class: 'error', role: 'alert' });
    const names = { key: el('span'), certs: el('span') };
    const show = (f) => {
      names.key.textContent = f.key || 'Ingen fil vald';
      names.certs.textContent = f.certs.join(', ') || 'Ingen fil vald';
    };
    const row = (what, label, button) => el('div', { class: 'pick' }, el('div', {}, el('small', {}, label), names[what]),
      el('button', { type: 'button', onclick: async () => {
        try { show(await api.call('pfx:files', what)); error.textContent = ''; } catch (e) { error.textContent = e.message; }
      } }, button));
    const go = el('button', { class: 'primary' }, 'Välj plats och skapa');
    show(start);
    return el('form', { onsubmit: async (e) => {
      e.preventDefault();
      if (password.value !== again.value) { error.textContent = 'Lösenorden är inte lika.'; return; }
      error.textContent = '';
      go.disabled = true;
      try {
        const r = await api.call('pfx:create', { passphrase: passphrase.value, password: password.value, legacy: legacy.checked });
        if (r) close(r);
      } catch (err) { error.textContent = err.message; }
      go.disabled = false;
    } },
      el('h2', {}, 'Skapa PFX-fil'), el('p', { class: 'sources' }, 'En PFX-fil innehåller både nyckeln och certifikatet, till exempel för IIS.'),
      row('key', 'Privat nyckel (.key)', 'Välj nyckel'), row('certs', 'Certifikat, gärna med mellanliggande certifikat (.crt, .cer, .pem, .p7b)', 'Välj certifikat'),
      field('Nyckelns lösenfras, om den har en', passphrase), field('Lösenord för PFX-filen', password), field('Upprepa lösenordet', again),
      el('label', { class: 'check' }, legacy, el('span', {}, 'För Windows Server 2016 eller äldre. Ger svagare kryptering, så välj det bara om det behövs.')),
      error,
      el('div', { class: 'buttons' }, el('button', { type: 'button', onclick: () => close(null) }, 'Avbryt'), go));
  });
  if (!made) return;
  await showDialog((close) => el('div', {}, el('h2', {}, 'PFX-filen är skapad'),
    el('p', {}, 'Certifikat: ', el('code', {}, made.name), ` till ${made.until.slice(0, 10)}`),
    el('p', {}, 'Fil: ', el('code', {}, made.file)),
    el('p', {}, made.count === 1 ? 'Innehåller nyckeln och certifikatet.' : `Innehåller nyckeln, certifikatet och ${made.count - 1} överliggande certifikat.`),
    new Date(made.until) < new Date() ? el('p', { class: 'warn' }, 'Certifikatet har gått ut.') : null,
    made.missingChain ? el('p', { class: 'warn' }, 'Utfärdarens mellanliggande certifikat är inte med. Om servern saknar det kan klienter varna. Välj det tillsammans med certifikatet för att ta med det.') : null,
    made.unused ? el('p', {}, `${made.unused} av de valda certifikaten hör inte till kedjan och togs inte med.`) : null,
    el('p', {}, 'Filen innehåller den privata nyckeln. Skicka aldrig filen och lösenordet på samma sätt.'),
    el('div', { class: 'buttons' }, el('button', { class: 'primary', onclick: () => close(null) }, 'Klar'))));
}

// ---------- Säkerhetskopia ----------
async function saveBackup() {
  const r = await api.call('backup:save');
  if (r) toast(`${r.count} maskiner sparades. Lösenord följer inte med.${r.lostKeys ? ` ${r.lostKeys} maskiner använder en nyckelkopia i appen, som inte heller följer med.` : ''}`);
}

async function loadBackup() {
  const r = await api.call('backup:load');
  if (!r) return;
  await loadHosts();
  toast(`Tillagt: ${r.hosts} maskin${r.hosts === 1 ? '' : 'er'} och ${r.commands} kommando${r.commands === 1 ? '' : 'n'}.${r.known ? ` ${r.known} maskiner fanns redan.` : ''}${r.bad ? ` ${r.bad} poster var felaktiga och hoppades över.` : ''}`);
}

// ---------- Export till OpenSSH ----------
async function exportSsh(ids = null) {
  const r = await api.call('export:ssh', ids);
  if (!r) return;
  const many = (n, one, more) => `${n} ${n === 1 ? one : more}`;
  const code = (text) => el('div', { class: 'copyline' }, el('code', {}, text),
    el('button', { type: 'button', onclick: guard(async () => { await api.call('clipboard:write', text); toast('Kopierat.'); }) }, 'Kopiera'));
  await showDialog((close) => el('div', {},
    el('h2', {}, r.file ? `${many(r.count, 'maskin', 'maskiner')} exporterades` : 'Ingenting att exportera'),
    r.file ? el('p', {}, 'Fil: ', el('code', {}, r.file)) : null,
    r.extra ? el('p', {}, `${many(r.extra, 'hoppvärd', 'hoppvärdar')} som maskinerna behöver följde med.`) : null,
    r.rdp ? el('p', {}, `${many(r.rdp, 'RDP-maskin', 'RDP-maskiner')} hoppades över.`) : null,
    r.skipped.length ? el('div', { class: 'warn' }, el('p', {}, 'De här kunde inte tas med:'), el('ul', { class: 'scroll' }, ...r.skipped.map((s) => el('li', {}, `${s.name}: ${s.why}`)))) : null,
    r.file ? el('div', {},
      r.copy ? el('p', {}, '1. Kör det här i WSL för att lägga filen på plats:') : el('p', {}, '1. Lägg filen som ', el('code', {}, '~/.ssh/kogerconnect.conf'), ' i Linux.'),
      r.copy ? code(r.copy) : null,
      el('p', {}, '2. Skriv den här raden överst i ', el('code', {}, '~/.ssh/config'), ' (bara första gången):'), code('Include kogerconnect.conf'),
      el('p', {}, 'Sedan räcker det med ', el('code', {}, 'ssh namnet'), '. Lösenord följer inte med.'),
      r.keys.length ? el('p', {}, 'Nycklarna följer inte med. De ska finnas här, med ', el('code', {}, 'chmod 600'), ': ', el('code', {}, r.keys.slice(0, 8).join(', ')), r.keys.length > 8 ? ` och ${r.keys.length - 8} till.` : '') : null,
      r.ppk ? el('p', { class: 'warn' }, `${many(r.ppk, 'nyckel', 'nycklar')} i PuTTY-format (.ppk) måste göras om till OpenSSH-format, till exempel i PuTTYgen.`) : null) : null,
    el('div', { class: 'buttons' }, el('button', { class: 'primary', onclick: () => close(null) }, 'Klar'))), true);
}

const menuActions = { next: () => switchTab(1), previous: () => switchTab(-1), bigger: () => changeFont(1), smaller: () => changeFont(-1), normal: () => changeFont(0), add: () => editHost(null), import: importHosts, theme: chooseTheme, password: showPasswordTool, files: toggleFiles, find: openFind, commands: showCommands, backup: saveBackup, export: () => exportSsh(), restore: loadBackup, key: showKeyTool, cert: showCertTool, pfx: showPfxTool, about: showAbout, terms: showTerms, update: showUpdate };
api.on('menu', (a) => { if (!$('dialog').open) guard(menuActions[a])(); });

const shortcuts = { KeyF: openFind, KeyP: showCommands, KeyB: toggleFiles };
$('broadcast').addEventListener('click', guard(toggleBroadcast));
$('show-commands').addEventListener('click', guard(showCommands));

guard(async () => {
  const info = await api.call('app:info');
  applyTheme(info.theme);
  applySizes(info.sizes);
  await loadHosts();
})();
