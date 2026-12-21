'use strict';
// Sessioner på en Windows-server: vilka som finns, och utloggning. Samma gränssnitt i Windows som mRemoteNG och logoff.exe använder.
// Själva anropen görs av ett litet hjälpprogram (scripts/session.cs), som får allt på stdin.
const { spawn } = require('node:child_process');
const dns = require('node:dns').promises;
const net = require('node:net');
const os = require('node:os');
const { splitUser } = require('./rdp');

const LIST_MS = 20000;
const LEAVE_MS = 40000;
const PORT = 445; // namngivna rör, som Windows fjärradministration går över

const b64 = (s) => Buffer.from(String(s ?? ''), 'utf8').toString('base64');
const text = (s) => Buffer.from(s, 'base64').toString('utf8').replace(/[\x00-\x1f\x7f-\x9f]/g, '');

const ERRORS = {
  5: 'Kontot får inte hantera sessioner på servern.',
  53: 'Servern svarar inte på Windows fjärradministration.',
  1326: 'Servern godtog inte användaren eller lösenordet.',
  1327: 'Kontot har begränsningar som hindrar fjärradministration.',
  1331: 'Kontot är inaktiverat.',
  1722: 'Servern svarar inte på Windows fjärradministration.',
  1907: 'Lösenordet måste bytas.',
  1909: 'Kontot är låst.',
};
const explain = (code) => ERRORS[code] || `Servern svarade med fel ${code}.`;

/** Kör hjälpprogrammet. Ger raderna det skrev, eller ett begripligt fel. */
function run(exe, fields, ms) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    let late = false;
    const timer = setTimeout(() => { late = true; child.kill(); }, ms);
    child.stdout.setEncoding('latin1');
    child.stdout.on('data', (d) => { if (out.length < 1 << 20) out += d; });
    child.stdin.on('error', () => {}); // hjälpprogrammet kan ha avslutats först
    child.once('error', () => { clearTimeout(timer); reject(new Error('Hjälpprogrammet för utloggning kunde inte startas.')); });
    child.once('close', () => {
      clearTimeout(timer);
      if (late) { reject(new Error('Servern svarade inte i tid.')); return; }
      const lines = out.split(/\r?\n/).filter(Boolean);
      const m = /^error (-?\d+)$/.exec(lines.at(-1) || 'error -1');
      if (m) reject(new Error(explain(Number(m[1])))); else resolve(lines);
    });
    child.stdin.end(`${fields.map(b64).join('\n')}\n`);
  });
}

/** Lokala adresser pekar ofta på en tunnel. Utloggningen skulle då gälla den egna datorn. */
function isOwnAddress(address, own = Object.values(os.networkInterfaces()).flat().map((i) => i.address)) {
  const a = address.toLowerCase().replace(/^::ffff:/, '').replace(/%.*$/, '');
  return /^(127\.|0\.)/.test(a) || a === '::1' || a === '::' || own.some((x) => x.toLowerCase().replace(/%.*$/, '') === a);
}

/** Kastar ett fel om det inte är säkert att adressen leder till servern. */
async function checkServer(host) {
  if (host.jump) throw new Error('Maskinen nås genom en hoppvärd, och då går det inte att fråga servern direkt.');
  if (host.port !== 3389) throw new Error('Maskinen använder en egen port, så det är inte säkert att adressen leder till samma server.');
  if (/[\\/\s]/.test(host.host)) throw new Error('Adressen går inte att använda för Windows fjärradministration.');
  const list = await dns.lookup(host.host, { all: true }).catch(() => { throw new Error('Serverns adress hittades inte.'); });
  if (list.some((x) => isOwnAddress(x.address))) throw new Error('Adressen leder till den här datorn.');
  await new Promise((resolve, reject) => {
    const s = net.connect({ host: host.host, port: PORT });
    const no = () => { s.destroy(); reject(new Error(`Servern svarar inte på Windows fjärradministration (port ${PORT}). En brandvägg kan vara i vägen.`)); };
    s.setTimeout(4000, no);
    s.once('error', no);
    s.once('connect', () => { s.destroy(); resolve(); });
  });
}

/** Tolkar raderna "s id tillstånd tid användare domän plats". Tiden är ett 64-bitars tal och hålls som text. */
function parseSessions(lines) {
  return lines.map((l) => /^s (\d+) (\d+) (\d+) (\S*) (\S*) (\S*)$/.exec(l)).filter(Boolean)
    .map((m) => ({ id: Number(m[1]), active: m[2] === '0', logon: m[3], user: text(m[4]), domain: text(m[5]) }));
}
/** Windows räknar tiden i 100 nanosekunder från år 1601. */
const logonMs = (s) => Number(BigInt(s.logon) / 10000n - 11644473600000n);

/** Bara kontots egna sessioner. En domän med punkt, eller ingen alls, går inte att jämföra med det korta namnet. */
function mine(list, account) {
  const { user, domain } = splitUser(account.user);
  const name = user.split('@')[0].toLowerCase();
  const where = (domain || account.domain || '').toLowerCase();
  return list.filter((s) => name && s.user.toLowerCase() === name && (!where || where.includes('.') || s.domain.toLowerCase() === where));
}

/** login: { user, domain, password }, eller null för kontot i Windows. */
const access = (login) => (login ? [login.user, login.domain, login.password] : ['', '', '']);
async function list(exe, host, login) {
  await checkServer(host);
  return parseSessions(await run(exe, ['list', host.host, ...access(login)], LIST_MS));
}
/** Ger 'done', 'gone' (fanns inte längre) eller 'waiting' (servern arbetar ännu). */
async function logoff(exe, host, login, s) {
  await checkServer(host);
  return (await run(exe, ['logoff', host.host, ...access(login), s.id, s.logon, s.user, s.domain], LEAVE_MS)).at(-1);
}

module.exports = { list, logoff, mine, logonMs, parseSessions, isOwnAddress, checkServer, run, explain };
