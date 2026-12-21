'use strict';
// Exporterar SSH-maskiner till en fil för OpenSSH. Lösenord följer aldrig med.
const { withLogin } = require('./groups');
const { parseJump } = require('./parse');

const HEADER = '# Skapad av KogerConnect';
const FILE = 'kogerconnect.conf';

// Värdena hamnar på egna rader i filen, så radbrytningar och tecken med särskild betydelse släpps inte igenom.
const oneLine = (s) => String(s ?? '').replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim();
const plainHost = (s) => /^[\p{L}\p{N}_:][\p{L}\p{N}_.:%-]*$/u.test(s);
const plainUser = (s) => /^[^\p{Cc}\u2028\u2029"'%$#=-][^\p{Cc}\u2028\u2029"'%$]*$/u.test(s) && !s.endsWith('\\');
const quote = (s) => (/[\s#]/.test(s) ? `"${s}"` : s);
const aliasOf = (name) => oneLine(name).replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[-.]+|-+$/g, '') || 'maskin';

/** Nyckelns plats i Linux. Nycklar i Windows antas bli kopierade till ~/.ssh. */
function keyPath(key) {
  if (!key?.path) return null;
  const p = key.path.replace(/\\/g, '/');
  if (/["$\p{Cc}]/u.test(p)) return null;
  const m = /(?:^|\/)\.ssh\/(.+)$/.exec(p);
  const windows = /^([a-z]:)?\/\/?/i.test(p) && (key.path.includes('\\') || /^[a-z]:/i.test(p));
  const out = m ? `~/.ssh/${m[1]}` : windows ? `~/.ssh/${p.split('/').pop()}` : p;
  return out.replace(/%/g, '%%');
}

/**
 * hosts är hela listan och ids de som ska med (null = alla). Hoppvärdar som behövs följer alltid med.
 * Ger { text, count, extra, rdp, skipped: [{ name, why }], keys, ppk }.
 */
function makeSshConfig(hosts, logins, ids = null) {
  const wanted = ids ? hosts.filter((h) => ids.includes(h.id)) : hosts;
  const ssh = wanted.filter((h) => h.protocol !== 'rdp');
  const taken = new Set();
  const aliases = new Map();
  const claim = (name) => {
    const base = aliasOf(name);
    let a = base;
    for (let i = 2; taken.has(a.toLowerCase()); i++) a = `${base}-${i}`;
    taken.add(a.toLowerCase());
    return a;
  };
  // De valda maskinerna får sina namn först, så att en hoppvärd inte tar dem
  for (const h of [...ssh, ...hosts.filter((x) => x.protocol !== 'rdp' && !ssh.includes(x))]) aliases.set(h, claim(h.name));

  const blocks = new Map(); // maskin eller nyckel för en hoppvärd => { group, lines }
  const keys = new Set();
  const ppk = new Set();

  const block = (h, alias, path) => {
    if (h.unsupported?.length) throw new Error(`använder ${h.unsupported.join(', ')}`);
    if (!plainHost(h.host)) throw new Error('adressen går inte att skriva i filen');
    if (h.user && !plainUser(h.user)) throw new Error('användarnamnet går inte att skriva i filen');
    const jump = jumps(h, path);
    const lines = [];
    if (alias !== h.name) lines.push(`# ${oneLine(h.name)}`);
    lines.push(`Host ${alias}`, `    HostName ${h.host.replace(/%/g, '%%')}`, `    Port ${h.port}`);
    if (h.user) lines.push(`    User ${quote(h.user)}`);
    if (/\.ppk$/i.test(h.key?.path || '')) {
      ppk.add(h.key.path);
      lines.push('    # Nyckeln är i PuTTY-format (.ppk) och måste göras om till OpenSSH-format');
    } else {
      const key = keyPath(h.key);
      if (key) { keys.add(key.replace(/%%/g, '%')); lines.push(`    IdentityFile ${quote(key)}`); }
    }
    if (jump) lines.push(`    ProxyJump ${jump}`);
    for (const f of h.forwards || []) if (plainHost(f.host)) lines.push(`    LocalForward ${f.port} ${f.host.includes(':') ? `[${f.host}]` : f.host}:${f.target}`);
    return lines;
  };

  /** Lägger till en maskin ur listan och ger namnet i filen. */
  const add = (h, path = []) => {
    if (path.includes(h) || path.length > 5) throw new Error('hoppvärdarna går i en ring');
    if (!blocks.has(h)) {
      const lines = block(withUser(h), aliases.get(h), [...path, h]);
      blocks.set(h, { group: oneLine(h.group), lines });
    }
    return aliases.get(h);
  };

  /** Den som ärver utan att någon grupp har inloggning får ingen User-rad, och ssh använder då det egna namnet. */
  const withUser = (h) => { try { return withLogin(h, logins); } catch { return h; } };

  // Samma regler som när appen själv ansluter genom hoppvärdar
  const jumps = (h, path) => {
    if (!h.jump) return '';
    return h.jump.split(',').map((part, i) => {
      const text = part.trim();
      const named = (n) => hosts.find((x) => x.name.toLowerCase() === n.toLowerCase() && x.id !== h.id && x.protocol !== 'rdp');
      const j = parseJump(text);
      const found = named(text) || (j && named(j.host));
      if (!found && !j) throw new Error(`hoppvärden "${oneLine(text)}" går inte att tolka`);
      const base = found && withUser(found);
      const port = found && !/:\d+$/.test(text) ? found.port : j?.port;
      const user = j?.user || (found ? base.user : h.user);
      if (found && user === base.user && port === found.port) return add(found, path);
      // En hoppvärd utanför listan, eller med annan användare eller port, får en egen post
      const hop = { name: `hopp-${found ? found.name : j.host}`, host: found ? found.host : j.host, port, user, key: found ? found.key : h.key, jump: found && i === 0 ? found.jump : '' };
      const id = JSON.stringify([hop.host, hop.port, hop.user, hop.key?.path, hop.jump]);
      if (path.length > 5) throw new Error('hoppvärdarna går i en ring');
      if (!blocks.has(id)) {
        const lines = block({ ...hop, id: found?.id }, aliasOf(hop.name), [...path, id]);
        const alias = claim(hop.name);
        lines[lines.findIndex((l) => l.startsWith('Host '))] = `Host ${alias}`;
        blocks.set(id, { group: 'Hoppvärdar', lines, alias });
      }
      return blocks.get(id).alias;
    }).join(',');
  };

  const skipped = [];
  for (const h of ssh) {
    try { add(h); } catch (e) { skipped.push({ name: h.name, why: e.message }); }
  }

  const groups = new Map();
  for (const { group, lines } of blocks.values()) groups.set(group, [...(groups.get(group) || []), lines]);
  const names = [...groups.keys()].sort((a, b) => (a === '') - (b === '') || a.localeCompare(b, 'sv', { numeric: true }));
  const count = ssh.length - skipped.length;
  const text = [
    HEADER,
    `# Lägg filen i ~/.ssh och skriv den här raden överst i ~/.ssh/config:  Include ${FILE}`,
    '# Ändra i appen och exportera igen. Ändringar här försvinner då.',
    ...names.flatMap((g) => ['', `# ---------- ${g || 'Utan grupp'} ----------`, ...groups.get(g).flatMap((lines) => ['', ...lines])]),
    '',
  ].join('\n');
  return { text, count, extra: blocks.size - count, rdp: wanted.length - ssh.length, skipped, keys: [...keys].sort(), ppk: ppk.size };
}

/** Kommandot som lägger filen på plats i WSL. null när filen redan ligger i Linux. */
function wslCopy(file) {
  const m = /^([a-z]):[\\/](.*)$/i.exec(file);
  if (!m) return null;
  const from = `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`.replace(/'/g, "'\\''");
  return `mkdir -p -m 700 ~/.ssh && install -m 600 '${from}' ~/.ssh/${FILE}`;
}

module.exports = { makeSshConfig, wslCopy, HEADER, FILE };
