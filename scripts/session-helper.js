'use strict';
// Kompilerar hjälpprogrammet för Windows-sessioner med kompilatorn som ingår i Windows.
// Start: node scripts/session-helper.js  (lägger det i .tools, för start från källkoden och tester)
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const NAME = 'KogerConnect-sessioner.exe';

function buildHelper(dir) {
  const out = path.join(dir, NAME);
  execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    ['/nologo', '/target:exe', '/platform:x64', '/optimize+', '/warnaserror+', '/codepage:65001', `/win32icon:${path.join(__dirname, '..', 'assets', 'icon.ico')}`, `/out:${out}`, path.join(__dirname, 'session.cs')], { stdio: 'inherit' });
  return out;
}

module.exports = { buildHelper, NAME };
if (require.main === module) console.log(buildHelper(path.join(__dirname, '..', '.tools')));
