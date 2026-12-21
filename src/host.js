'use strict';
const { validPort, parseForwards, formatForwards } = require('./parse');

const SCREENS = ['1280x720', '1600x900', '1920x1080', '2560x1440'];
const ENVS = ['prod', 'test']; // utan märkning gäller gruppens
const str = (v, max = 500) => String(v ?? '').trim().slice(0, max);

/** Kontrollerar en maskin från formuläret eller en säkerhetskopia. */
function cleanHost(h) {
  if (h?.protocol === 'rdp') return cleanRdp(h);
  const out = {
    name: str(h?.name), host: str(h?.host), user: str(h?.user), group: str(h?.group, 100), jump: str(h?.jump), port: validPort(h?.port),
    forwards: parseForwards(Array.isArray(h?.forwards) ? formatForwards(h.forwards) : h?.forwards),
  };
  if (ENVS.includes(h?.env)) out.env = h.env;
  if (h?.inherit === true) Object.assign(out, { inherit: true, user: '' });
  if (!out.name || !out.host || (!out.user && !out.inherit)) throw new Error('Namn, adress och användare måste fyllas i.');
  if (!out.port) throw new Error('Porten måste vara ett tal mellan 1 och 65535.');
  return out;
}

/** RDP-maskin. Användaren får vara tom och frågas då efter vid anslutning. screen är "" (följer rutan) eller "1920x1080". */
function cleanRdp(h) {
  const out = {
    protocol: 'rdp', name: str(h.name), host: str(h.host), user: str(h.user), domain: str(h.domain, 255), group: str(h.group, 100), jump: str(h.jump), port: validPort(h.port),
    screen: SCREENS.includes(h.screen) ? h.screen : '', clipboard: h.clipboard !== false, forwards: [],
  };
  const m = /^([^\\]*)\\(.+)$/.exec(out.user);
  if (m) { out.user = m[2]; out.domain = m[1] === '.' ? '' : m[1]; }
  if (ENVS.includes(h.env)) out.env = h.env;
  if (h.inherit === true) Object.assign(out, { inherit: true, user: '', domain: '' });
  if (!out.name || !out.host) throw new Error('Namn och adress måste fyllas i.');
  if (!out.port) throw new Error('Porten måste vara ett tal mellan 1 och 65535.');
  return out;
}

module.exports = { cleanHost, str, ENVS };
