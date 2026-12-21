'use strict';
// Säkerhetskopia av maskinlistan. Lösenord och nyckelkopior följer aldrig med.
const { cleanLogin } = require('./groups');
const { cleanHost, str } = require('./host');

const FORMAT = 'kogerconnect';
const FORMATS = [FORMAT, 'ssh-hanteraren']; // appens tidigare namn

function cleanKey(k) {
  if (!k || typeof k.path !== 'string' || !k.path || k.path.length > 1000) return null;
  if (k.kind === 'file') return { kind: 'file', path: k.path };
  if (k.kind === 'wsl' && /^[\w.][\w .-]{0,99}$/.test(k.distro)) return { kind: 'wsl', distro: k.distro, path: k.path };
  return null;
}

function cleanCommand(c) {
  const out = { name: str(c?.name, 100), text: String(c?.text ?? '').replace(/\r\n?/g, '\n').slice(0, 10000), run: c?.run === true };
  if (!out.name || !out.text.trim()) throw new Error('Skriv både namn och kommando.');
  return out;
}

const makeBackup = (hosts, commands, marked, logins = [], unmarked = []) => JSON.stringify({
  format: FORMAT,
  version: 1,
  hosts: hosts.map((h) => ({ ...cleanHost(h), fav: !!h.fav, unsupported: h.unsupported || [], key: cleanKey(h.key) })),
  commands: commands.map(cleanCommand),
  marked,
  unmarked,
  logins: logins.map(({ path, user, domain }) => ({ path, user, domain })),
}, null, 1);

/** Läser en kopia. Ger bara det som inte redan finns, med nya id:n satta av anroparen. */
function readBackup(text, hosts, commands) {
  let data;
  try { data = JSON.parse(text); } catch { data = null; }
  if (!FORMATS.includes(data?.format) || !Array.isArray(data.hosts)) throw new Error('Filen är ingen säkerhetskopia från KogerConnect.');
  if (data.version !== 1) throw new Error('Kopian är gjord i en nyare version av appen. Uppdatera först.');
  if (data.hosts.length > 5000 || data.commands?.length > 1000) throw new Error('Filen är för stor.');
  const id = (h) => JSON.stringify([h.name, h.host, h.user, h.port, h.protocol || 'ssh', h.domain || '']).toLowerCase();
  const seen = new Set(hosts.map(id));
  const groups = (list) => (Array.isArray(list) ? list : []).slice(0, 500).map((m) => str(m, 100)).filter(Boolean);
  const out = { hosts: [], commands: [], logins: [], marked: groups(data.marked), unmarked: groups(data.unmarked), known: 0, bad: 0 };
  for (const h of data.hosts) {
    try {
      const clean = cleanHost(h);
      if (seen.has(id(clean))) { out.known++; continue; }
      seen.add(id(clean));
      const unsupported = (Array.isArray(h.unsupported) ? h.unsupported : []).slice(0, 10).map((u) => str(u, 50));
      out.hosts.push({ ...clean, fav: h.fav === true, unsupported, key: cleanKey(h.key), source: 'Säkerhetskopia' });
    } catch { out.bad++; }
  }
  for (const l of (Array.isArray(data.logins) ? data.logins : []).slice(0, 1000)) {
    const clean = { path: str(l?.path, 100), ...cleanLogin(l) };
    if (clean.user && !out.logins.some((x) => x.path === clean.path)) out.logins.push(clean);
  }
  const have = new Set(commands.map((c) => `${c.name}\n${c.text}`));
  for (const c of Array.isArray(data.commands) ? data.commands : []) {
    try { const k = cleanCommand(c); if (!have.has(`${k.name}\n${k.text}`)) out.commands.push(k); } catch { out.bad++; }
  }
  return out;
}

module.exports = { makeBackup, readBackup, cleanCommand };
