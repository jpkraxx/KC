'use strict';
// Rena tolkningsfunktioner utan beroenden, så att de går att testa var som helst.

function splitLine(line) {
  const m = line.trim().match(/^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.*)$/);
  if (!m) return null;
  const args = [];
  const re = /"([^"]*)"|(\S+)/g;
  let a;
  while ((a = re.exec(m[2]))) {
    if (a[1] === undefined && a[2].startsWith('#')) break;
    args.push(a[1] !== undefined ? a[1] : a[2]);
  }
  return { key: m[1].toLowerCase(), args };
}

/** Jokerteckenmatchning utan reguljära uttryck, så att ett elakt mönster inte kan låsa appen. */
function globMatch(pattern, text) {
  const p = pattern.toLowerCase();
  const t = text.toLowerCase();
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (i < t.length) {
    if (p[j] === '*') { star = j++; mark = i; }
    else if (j < p.length && (p[j] === '?' || p[j] === t[i])) { i++; j++; }
    else if (star >= 0) { j = star + 1; i = ++mark; }
    else return false;
  }
  while (p[j] === '*') j++;
  return j === p.length;
}

function matches(patterns, alias) {
  let hit = false;
  for (const p of patterns) {
    if (p.startsWith('!')) {
      if (globMatch(p.slice(1), alias)) return false;
    } else if (globMatch(p, alias)) hit = true;
  }
  return hit;
}

/** Ersätter Include-rader. readPattern(mönster) ger en lista med filinnehåll. */
async function expandIncludes(text, readPattern, depth = 0, budget = { reads: 100, chars: 2e6 }) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const l = splitLine(line);
    if (l && l.key === 'include' && depth < 8) {
      for (const pattern of l.args) {
        if (budget.reads-- <= 0) break;
        for (const content of await readPattern(pattern)) {
          budget.chars -= content.length;
          if (budget.chars < 0) throw new Error('Konfigurationen är för stor.');
          out.push(await expandIncludes(content, readPattern, depth + 1, budget));
        }
      }
    } else out.push(line);
  }
  return out.join('\n');
}

/** Tolkar ssh_config. Som i OpenSSH gäller det första värdet som hittas. */
function parseSshConfig(text) {
  if (text.length > 4e6) throw new Error('Konfigurationen är för stor.');
  const blocks = [{ patterns: ['*'], opts: [] }];
  let current = blocks[0];
  for (const line of text.split(/\r?\n/)) {
    const l = splitLine(line);
    if (!l || !l.args.length) continue;
    if (l.key === 'host') {
      current = { patterns: l.args, opts: [] };
      blocks.push(current);
    } else if (l.key === 'match') {
      current = { patterns: [], opts: [] }; // Match-villkor kan inte avgöras vid import
    } else current.opts.push(l);
  }
  const aliases = [];
  const seen = new Set();
  for (const b of blocks.slice(1)) {
    for (const p of b.patterns) {
      if (!/[*?!]/.test(p) && !seen.has(p)) { seen.add(p); aliases.push(p); }
    }
  }
  if (aliases.length > 3000 || blocks.length > 3000) throw new Error('Konfigurationen har för många maskiner.');
  return aliases.map((alias) => {
    const v = {};
    for (const b of blocks) {
      if (!matches(b.patterns, alias)) continue;
      for (const o of b.opts) if (!(o.key in v)) v[o.key] = o.args;
    }
    const first = (k) => (v[k] ? v[k][0] : undefined);
    const none = (x) => (x && x.toLowerCase() !== 'none' ? x : undefined);
    const host = (first('hostname') || alias).replace(/%h/g, alias).replace(/%%/g, '%');
    return {
      name: alias,
      host,
      port: validPort(first('port')) || 22,
      user: first('user') || '',
      identityFile: none(first('identityfile')),
      jump: none(first('proxyjump')) || '',
      unsupported: none(first('proxycommand')) ? ['ProxyCommand'] : [],
    };
  });
}

function validPort(p) {
  const n = Number(p);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
}

function decodePuttyName(s) {
  return s.replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

/** Tolkar utskriften från "reg query ...\Sessions /s". */
function parsePuttyReg(text) {
  const sessions = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const k = line.match(/^HKEY_.*\\Sessions\\(.+?)\s*$/i);
    if (k) {
      cur = { name: decodePuttyName(k[1]), v: {} };
      sessions.push(cur);
      continue;
    }
    const m = line.match(/^\s+(\S+)\s+(REG_\w+)(?:\s+(.*?))?\s*$/);
    if (cur && m) cur.v[m[1]] = m[2] === 'REG_DWORD' ? Number(m[3]) : m[3] || '';
  }
  return puttyHosts(sessions);
}

/** En sessionsfil från PuTTY för Linux: rader med Namn=Värde. */
function parsePuttyFile(name, text) {
  const v = {};
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at > 0) v[line.slice(0, at)] = line.slice(at + 1);
  }
  return puttyHosts([{ name: decodePuttyName(name), v: { ...v, ProxyMethod: Number(v.ProxyMethod) || 0 } }])[0] || null;
}

function puttyHosts(sessions) {
  return sessions
    .filter((s) => s.v.HostName && (s.v.Protocol || 'ssh') === 'ssh')
    .map((s) => {
      const at = s.v.HostName.lastIndexOf('@');
      return {
        name: s.name,
        host: s.v.HostName.slice(at + 1),
        port: validPort(s.v.PortNumber) || 22,
        user: s.v.UserName || (at > 0 ? s.v.HostName.slice(0, at) : ''),
        identityFile: s.v.PublicKeyFile || undefined,
        jump: '',
        unsupported: s.v.ProxyMethod ? ['Proxy'] : [],
      };
    });
}

/** En .rdp-fil: rader som "full address:s:server:3389". Sparade lösenord läses inte. */
function parseRdpFile(name, text) {
  const v = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([^:]+):([a-z]):(.*)$/i.exec(line);
    if (m) v[m[1].trim().toLowerCase()] = m[3].trim();
  }
  const a = parseJump(v['full address'] || v['alternate full address'] || '');
  if (!a) throw new Error(`${name}.rdp innehåller ingen adress.`);
  const u = /^([^\\]*)\\(.+)$/.exec(v.username || '');
  return {
    name, host: a.host, protocol: 'rdp', port: /:\d+$/.test(v['full address'] || '') ? a.port : validPort(v['server port']) || 3389,
    user: u ? u[2] : v.username || '', domain: u ? (u[1] === '.' ? '' : u[1]) : v.domain || '', group: '', jump: '', key: null, source: 'RDP-fil',
    clipboard: v.redirectclipboard !== '0', unsupported: ['1', '2'].includes(v.gatewayusagemethod) && v.gatewayhostname ? ['RD Gateway'] : [],
  };
}

/** Slår ihop samma adress från olika källor. Alias inom en och samma källa behålls. */
function mergeCandidates(candidates, existing = []) {
  const groups = [];
  const addr = (h) => `${h.host.toLowerCase()}:${h.port}`;
  const rdp = (h) => h.protocol === 'rdp';
  for (const c of candidates) {
    const g = groups.find((x) => x.addr === addr(c) && rdp(x.variants[0]) === rdp(c) && !x.variants.some((v) => v.source === c.source));
    if (g) g.variants.push(c);
    else groups.push({ addr: addr(c), variants: [c] });
  }
  const used = new Set();
  const claim = (g, test) => {
    const e = existing.find((h) => !used.has(h.id) && addr(h) === g.addr && rdp(h) === rdp(g.variants[0]) && test(h));
    if (e) { used.add(e.id); g.existingId = e.id; }
  };
  for (const g of groups) claim(g, (h) => g.variants.some((v) => v.name === h.name));
  for (const g of groups) if (!g.existingId) claim(g, () => true);
  return groups;
}

/** "user@host:port" → delar. Klarar även [IPv6]:port. */
function parseJump(s) {
  const m = s.trim().replace(/^ssh:\/\//, '').match(/^(?:(.+)@)?(?:\[([^\]]+)\]|([^:]+))(?::(\d+))?$/);
  if (!m) return null;
  return { user: m[1] || '', host: m[2] || m[3], port: validPort(m[4]) || 22 };
}

/** "8080:localhost:80, 5432:db01:5432" blir [{ port, host, target }]. */
function parseForwards(text) {
  return String(text ?? '').split(/[,\n]/).map((s) => s.trim()).filter(Boolean).slice(0, 20).map((s) => {
    const m = /^(\d+):(?:\[([0-9a-f:.]+)\]|([^:\s[\]]+)):(\d+)$/i.exec(s);
    const [port, target] = [validPort(m?.[1]), validPort(m?.[4])];
    if (!port || !target) throw new Error(`Porten "${s.slice(0, 60)}" ska skrivas som 8080:localhost:80.`);
    return { port, host: m[2] || m[3], target };
  });
}

const formatForwards = (list) => list.map((f) => `${f?.port}:${String(f?.host).includes(':') ? `[${f.host}]` : f?.host}:${f?.target}`).join(', ');

module.exports = { parseRdpFile, parseForwards, formatForwards, parseSshConfig, expandIncludes, parsePuttyReg, parsePuttyFile, mergeCandidates, parseJump, validPort, globMatch };
