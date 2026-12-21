'use strict';
/* global $, el, api, toast, showDialog, hosts, loadHosts, marked, unmarked, autoGroup, above, SEP */
/* exported envOf, isMarked, envSelect, markHosts */
// Produktion eller test. Maskinens egen märkning går först, sedan den närmaste gruppens.

const envOfGroup = (group) => {
  for (const g of above(group)) {
    if (marked.includes(g)) return 'prod';
    if (unmarked.includes(g)) return 'test';
  }
  return '';
};
const envOf = (host) => host.env || envOfGroup(autoGroup(hosts)(host));
const isMarked = (host) => envOf(host) === 'prod';

/** Val av märkning. from är det som ärvs när inget eget är valt. */
function envSelect(value, from, props = {}) {
  const s = el('select', props, el('option', { value: '' }), el('option', { value: 'prod' }, 'Produktion'), el('option', { value: 'test' }, 'Test'));
  s.inherits = (env) => { s.options[0].textContent = env ? `Som gruppen (${env === 'prod' ? 'produktion' : 'test'})` : 'Ingen märkning'; };
  s.inherits(from);
  s.value = value || '';
  return s;
}

/** Gissar efter namnet: se-p-web01, web-test, tweb01 när pweb01 finns. Ger '' när namnet inte säger något. */
function guessEnv(name, names) {
  const n = name.toLowerCase().split('.')[0];
  const parts = n.split(/[^a-zåäö]+/);
  if (n.includes('test') || parts.some((p) => ['t', 'tst', 'd', 'dev', 'u', 'uat', 'qa', 'stage', 'acc'].includes(p))) return 'test';
  if (parts.some((p) => ['p', 'prd', 'prod', 'produktion'].includes(p))) return 'prod';
  const twin = (a, b) => n[0] === a && names.some((x) => x !== name && x.toLowerCase().split('.')[0].replace(/\d+$/, '') === b + n.slice(1).replace(/\d+$/, ''));
  if (twin('t', 'p')) return 'test';
  return twin('p', 't') ? 'prod' : '';
}

/** Märker många maskiner på en gång. group är '' för alla. */
async function markHosts(group) {
  const groupOf = autoGroup(hosts);
  const list = hosts.filter((h) => !group || groupOf(h) === group || groupOf(h).startsWith(group + SEP))
    .sort((a, b) => a.name.localeCompare(b.name, 'sv', { numeric: true }));
  const saved = await showDialog((close) => {
    const error = el('p', { class: 'error', role: 'alert' });
    const note = el('p', { class: 'sources', role: 'status' });
    const rows = list.map((h) => ({ h, pick: envSelect(h.env, envOfGroup(groupOf(h)), { 'aria-label': `Märkning för ${h.name}` }) }));
    const guess = () => {
      const names = hosts.map((h) => h.name);
      let n = 0;
      for (const { h, pick } of rows) {
        const g = guessEnv(h.name, names);
        // Det gruppen redan säger behöver inte upprepas på maskinen
        if (!g || pick.value || g === envOfGroup(groupOf(h))) continue;
        pick.value = g;
        pick.closest('label').classList.add('guessed');
        n++;
      }
      note.textContent = n ? `${n} förslag ${n === 1 ? 'är ifyllt' : 'är ifyllda'}. Kontrollera innan du sparar.` : 'Inga nya förslag. Namnen säger inget mer än grupperna.';
    };
    return el('form', { onsubmit: async (e) => {
      e.preventDefault();
      const changes = Object.fromEntries(rows.filter((r) => r.pick.value !== (r.h.env || '')).map((r) => [r.h.id, r.pick.value]));
      try { await api.call('hosts:env', changes); close(Object.keys(changes).length + 1); } catch (err) { error.textContent = err.message; }
    } },
      el('h2', {}, group ? `Produktion och test i ${group}` : 'Produktion och test'),
      el('p', {}, 'Produktion ger röd ram, och appen frågar innan ett sparat kommando körs. Maskinens val går före gruppens.'),
      el('div', { class: 'scroll members marks' }, ...rows.map(({ h, pick }) => el('label', {}, el('span', {}, h.name), pick))),
      note, error,
      el('div', { class: 'buttons' }, el('button', { type: 'button', class: 'left', onclick: guess }, 'Föreslå efter namn'),
        el('button', { type: 'button', onclick: () => close(null) }, 'Avbryt'), el('button', { class: 'primary' }, 'Spara')));
  }, true);
  if (!saved) return;
  await loadHosts();
  if (saved > 1) toast(`${saved - 1} ${saved === 2 ? 'maskin' : 'maskiner'} ändrade.`);
}
