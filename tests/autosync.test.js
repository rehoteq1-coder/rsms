const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Slice the self-contained AUTOSYNC module out of rsms-firebase.js and run it
// in a sandbox: the durable outbox and local recovery must behave without a
// live Firebase connection.
const src = fs.readFileSync('rsms-firebase.js', 'utf8');
const start = src.indexOf('// ── AUTOSYNC MODULE');
const end = src.indexOf('// ── END AUTOSYNC MODULE');
assert.ok(start > 0 && end > start, 'AUTOSYNC module markers not found');

function makeStorage(seed) {
  const data = Object.assign({}, seed || {});
  return {
    getItem: k => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v); },
    removeItem: k => { delete data[k]; },
    key: i => (Object.keys(data)[i] !== undefined ? Object.keys(data)[i] : null),
    get length() { return Object.keys(data).length; },
  };
}

function setup(storage) {
  const events = [];
  const CustomEvent = function(name, opts) { this.type = name; this.detail = opts && opts.detail; };
  const ctx = {
    window: { dispatchEvent: e => events.push(e) },
    CustomEvent,
    localStorage: storage,
    Date, Object, JSON, RegExp, String, Array, Math, console,
  };
  ctx.window.CustomEvent = CustomEvent;
  vm.createContext(ctx);
  vm.runInContext(src.slice(start, end), ctx);
  return { ctx, events, sync: ctx.window.RSMSAutoSync };
}

test('outbox keeps the latest write per path and reports the pending count', () => {
  const { ctx } = setup(makeStorage());
  const S = ctx.window.RSMSAutoSync;
  assert.ok(S, 'RSMSAutoSync module missing');
  S.push('schools/S1/score_entries/k1', { a: 1 });
  S.push('schools/S1/score_entries/k1', { a: 2 });
  S.push('schools/S1/score_entries/k2', { b: 1 });
  assert.equal(S.pending(), 2);
});

test('flush writes pending items in order and removes them when the cloud accepts them', async () => {
  const { ctx } = setup(makeStorage());
  const S = ctx.window.RSMSAutoSync;
  const written = [];
  S.init({ dbRef: path => ({ set: data => { written.push([path, data]); return Promise.resolve(); } }) });
  S.push('p/one', { n: 1 });
  S.push('p/two', { n: 2 });
  assert.equal(S.flush(), true);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(written, [['p/one', { n: 1 }], ['p/two', { n: 2 }]]);
  assert.equal(S.pending(), 0);
});

test('a write the database refuses stays queued and its failure is surfaced once', async () => {
  const { ctx, events } = setup(makeStorage());
  const S = ctx.window.RSMSAutoSync;
  const errors = [];
  S.init({
    dbRef: () => ({ set: () => Promise.reject(new Error('Permission denied')) }),
    onWriteError: (p, e) => errors.push(e.message),
  });
  S.push('p/one', { n: 1 });
  assert.equal(S.flush(), true);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(S.pending(), 1);
  assert.deepEqual(errors, ['Permission denied']);
  S.flush();
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(errors, ['Permission denied']); // retries stay quiet
  assert.ok(events.some(e => e.type === 'rsms:sync-state' && e.detail.pending === 1));
});

test('recovery pushes only locally-held entries the cloud is missing (cloud wins)', () => {
  const seed = {
    'rsms_REHTEST_scores_JSS2_First_Term_2025_2026': JSON.stringify({ s1_maths: { total: 30 }, s2_maths: { total: 40 } }),
    'rsms_scores_JSS1_Second_Term_2025_2026': JSON.stringify({ s9_english: { total: 55 } }),
    'rsms_REHTEST_broadcasts': JSON.stringify([{ id: 'bc1' }]), // non-score key must be ignored
  };
  const { ctx } = setup(makeStorage(seed));
  const S = ctx.window.RSMSAutoSync;
  const cloud = { JSS2_First_Term_2025_2026: { s1_maths: { total: 30 } } };
  const rec = S.recoverLocalScores('REHTEST', cloud);
  assert.equal(rec.count, 2);
  const byKey = {};
  rec.writes.forEach(w => { byKey[w.fbKey] = JSON.parse(JSON.stringify(w.data)); });
  assert.deepEqual(byKey['JSS2_First_Term_2025_2026'], { s1_maths: { total: 30 }, s2_maths: { total: 40 } });
  assert.deepEqual(byKey['JSS1_Second_Term_2025_2026'], { s9_english: { total: 55 } });
  const rec2 = S.recoverLocalScores('REHTEST', {
    JSS2_First_Term_2025_2026: { s1_maths: { total: 30 }, s2_maths: { total: 40 } },
    JSS1_Second_Term_2025_2026: { s9_english: { total: 55 } },
  });
  assert.equal(rec2.count, 0);
  const empty = S.recoverLocalScores('', cloud);
  assert.equal(empty.count, 0);
  assert.equal(empty.writes.length, 0);
});
