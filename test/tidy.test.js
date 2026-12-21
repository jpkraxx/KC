'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tidy } = require('../src/tidy');

test('städar bara appens egna och gamla mappar', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-tidy-'));
  const make = (dir, file, hours) => {
    fs.mkdirSync(path.join(temp, dir), { recursive: true });
    if (file) fs.writeFileSync(path.join(temp, dir, file), 'x');
    const t = new Date(Date.now() - hours * 3600000);
    fs.utimesSync(path.join(temp, dir), t, t);
  };
  try {
    make('kogerconnect-aaaaaa', 'KogerConnect-Setup-0.16.0.exe', 1);
    make('kogerconnect-bbbbbb', 'KogerConnect-Setup-0.16.0.exe', 0);
    make('kogerconnect-cccccc', 'mitt.txt', 50);
    make('kogerconnect-dra-dddddd', 'hämtad.txt', 50);
    make('kogerconnect-dra-eeeeee', 'hämtad.txt', 2);
    make('annat-ffffff', 'KogerConnect-Setup-0.16.0.exe', 50);
    assert.equal(await tidy(temp), 2);
    assert.deepEqual(fs.readdirSync(temp).sort(), ['annat-ffffff', 'kogerconnect-bbbbbb', 'kogerconnect-cccccc', 'kogerconnect-dra-eeeeee']);
    assert.equal(await tidy(path.join(temp, 'saknas')), 0);
  } finally { fs.rmSync(temp, { recursive: true }); }
});
