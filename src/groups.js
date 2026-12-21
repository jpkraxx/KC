'use strict';
// Inloggning per grupp, som ärvs nedåt. Gruppen "Prod / Web" ligger under "Prod", och '' är översta nivån.
const { str } = require('./host');
const { splitUser } = require('./rdp');

const inside = (group, top) => top === '' || group === top || group.startsWith(`${top} / `);

/** Gruppen själv och allt ovanför, närmast först. */
function chain(group) {
  const parts = group ? group.split(' / ') : [];
  return [...parts.map((_, i) => parts.slice(0, parts.length - i).join(' / ')), ''];
}

/** Den närmaste inloggningen för en grupp, eller undefined. */
function findLogin(logins, group) {
  for (const p of chain(group || '')) {
    const g = logins.find((x) => x.path === p);
    if (g) return g;
  }
  return undefined;
}

const loginName = (path) => path || 'Alla maskiner';

/** Maskinen så som den ska ansluta. Lösenordet hör till gruppen när inloggningen ärvs. */
function withLogin(host, logins) {
  if (!host.inherit) return host;
  const g = findLogin(logins, host.group);
  if (!g && host.protocol !== 'rdp') throw new Error(`${host.name} ärver sin inloggning, men ingen grupp ovanför har någon. Redigera gruppen eller maskinen.`);
  return { ...host, user: g?.user || '', domain: g?.domain || '', pwId: g ? `grp:${g.id}` : null, loginFrom: g ? loginName(g.path) : undefined };
}

/** "DOMÄN\namn" från formuläret eller en kopia. Tom användare betyder att gruppen inte har någon egen inloggning. */
function cleanLogin(l) {
  const { user, domain } = splitUser(str(l?.user));
  return { user, domain: str(domain || l?.domain, 255) };
}

/** Byter början på en sökväg när en grupp byter namn. */
const moved = (group, from, to) => (from && to && inside(group, from) ? to + group.slice(from.length) : group);

module.exports = { inside, chain, findLogin, withLogin, cleanLogin, moved };
