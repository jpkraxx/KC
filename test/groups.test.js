'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { chain, findLogin, withLogin, cleanLogin, moved, inside } = require('../src/groups');
const { cleanHost } = require('../src/host');
const { makeBackup, readBackup } = require('../src/backup');
const { openSession } = require('../src/ssh');
const { startServer } = require('./server');

const logins = [{ id: 't', path: '', user: 'topp', domain: 'D' }, { id: 'p', path: 'Prod', user: 'anna', domain: 'CORP' }];

test('grupper: närmaste inloggningen ärvs', () => {
  assert.deepEqual(chain('A / B / C'), ['A / B / C', 'A / B', 'A', '']);
  assert.equal(findLogin(logins, 'Prod / Web').id, 'p');
  assert.equal(findLogin(logins, 'Produkt').id, 't');
  assert.equal(findLogin([logins[1]], undefined), undefined);
  const own = { id: '1', name: 'a', user: 'u', group: 'Prod' };
  assert.equal(withLogin(own, logins), own);
  const h = withLogin({ ...own, user: '', inherit: true, protocol: 'rdp' }, logins);
  assert.deepEqual([h.user, h.domain, h.pwId, h.loginFrom], ['anna', 'CORP', 'grp:p', 'Prod']);
  assert.throws(() => withLogin({ ...own, inherit: true }, []), /ingen grupp ovanför/);
  assert.equal(withLogin({ ...own, inherit: true, protocol: 'rdp' }, []).pwId, null);
  assert.deepEqual(cleanLogin({ user: 'X\\eva' }), { user: 'eva', domain: 'X' });
  assert.equal(moved('A / B', 'A', 'Z / Y'), 'Z / Y / B');
  assert.equal(moved('AB', 'A', 'Z'), 'AB');
  assert.ok(!inside('Produkt', 'Prod'));
});

test('grupper: maskin som ärver har ingen egen användare, och kopian tar med arvet men inga lösenord', () => {
  const c = cleanHost({ name: 'a', host: 'h', port: 22, user: 'kvar', inherit: true, group: 'Prod' });
  assert.deepEqual([c.user, c.inherit], ['', true]);
  assert.throws(() => cleanHost({ name: 'a', host: 'h', port: 22, inherit: 'ja' }));
  assert.deepEqual([c.env, cleanHost({ ...c, env: 'test' }).env, cleanHost({ ...c, protocol: 'rdp', env: 'prod' }).env, cleanHost({ ...c, env: 'annat' }).env], [undefined, 'test', 'prod', undefined]);
  const text = makeBackup([{ ...c, id: '1' }], [], [], [{ ...logins[1], password: 'hemligt' }]);
  assert.ok(!text.includes('hemligt'));
  const r = readBackup(text, [], []);
  assert.deepEqual([r.hosts[0].inherit, r.logins], [true, [{ path: 'Prod', user: 'anna', domain: 'CORP' }]]);
  const m = readBackup(makeBackup([{ ...c, env: 'test' }], [], ['A'], [], ['A / B']), [], []);
  assert.deepEqual([m.hosts[0].env, m.marked, m.unmarked], ['test', ['A'], ['A / B']]);
});

test('grupper: lösenordet går till en ny server först när nyckeln är godkänd, aldrig efter ett nyckelbyte', async (t) => {
  const srv = await startServer({ password: 'hemligt' });
  t.after(() => srv.close());
  const run = (known, ok) => new Promise((resolve) => {
    const asked = [];
    const h = withLogin({ id: '1', name: 'a', host: '127.0.0.1', port: srv.port, group: 'Prod', inherit: true }, logins);
    const s = openSession(h, [], { cols: 80, rows: 24 }, {
      known: { get: () => known, set: () => {} }, secrets: { get: (id) => (id === 'grp:p' ? 'hemligt' : null), set: () => {} }, readKey: async () => null,
      prompt: async (q) => { asked.push(q); return ok && q.type.startsWith('hostkey') ? { ok: true } : null; },
    }, { status: () => {}, data: () => {}, open: () => { resolve({ open: true, asked }); s.close(); }, end: (why) => resolve({ open: false, asked, why }) });
  });
  const fresh = await run(undefined, true);
  assert.deepEqual([fresh.open, fresh.asked.map((q) => q.type)], [true, ['hostkey-new']]);
  assert.equal((await run(undefined, false)).open, false);
  const other = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32)]).toString('base64');
  const changed = await run({ type: 'ssh-ed25519', key: other }, true);
  assert.deepEqual([changed.open, changed.asked.map((q) => q.type)], [false, ['hostkey-changed', 'secret']]);
  assert.equal(changed.asked[1].saveFor, 'Prod');
});
