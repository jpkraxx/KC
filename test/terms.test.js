'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { accepted, text, VERSION } = require('../src/terms');

const run = (data, answer) => {
  const seen = [];
  const settings = { data, saved: 0, save() { this.saved++; } };
  return { ok: accepted(settings, { showMessageBoxSync: (o) => { seen.push(o); return answer; } }), settings, seen };
};

test('friskrivningen frågas en gång och sparas utan att andra inställningar ändras', () => {
  const r = run({ theme: 'ljus' }, 0);
  assert.equal(r.ok, true);
  assert.deepEqual(r.settings.data, { theme: 'ljus', terms: VERSION });
  assert.equal(r.settings.saved, 1);
  assert.equal(r.seen[0].detail, text());
  const again = run(r.settings.data, 1);
  assert.equal(again.ok, true);
  assert.equal(again.seen.length, 0);
});

test('nej, Esc och stängd ruta godkänner inte', () => {
  const r = run({}, 1);
  assert.equal(r.ok, false);
  assert.equal(r.settings.saved, 0);
  assert.equal(r.seen[0].cancelId, 1);
  assert.equal(r.seen[0].defaultId, 1);
});

test('en äldre version av villkoren frågas igen', () => {
  assert.equal(run({ terms: VERSION - 1 }, 0).seen.length, 1);
  assert.equal(run({ terms: 'ja' }, 0).seen.length, 1);
});
