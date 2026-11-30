const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
require('../rsms-assessment.js');
const A = globalThis.RSMSAssessment;
const html = fs.readFileSync('rsms-teacher.html', 'utf8');

// Same harness as teacher-scores.test.js, with fake timers so the auto-save
// debounce can be driven deterministically.
function setup() {
  const elements = {};
  const data = {};
  const toasts = [];
  const timers = [];
  const localStorage = { getItem: k => data[k] || null, setItem: (k, v) => { data[k] = v; } };
  const ctx = { document: { getElementById: id => elements[id] }, window: { addEventListener() {} }, localStorage,
    RSMSAssessment: A, RSMS: { user: () => ({ name: 'Teacher' }) },
    toast: (m, t) => toasts.push(m), _scoreKey: (c, t, s) => `scoped_${c}_${t}_${s}`,
    updateScoreSubjectProgress: () => {}, _get: () => ({}), JSON, Object, Number, Date,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: id => { if (timers[id - 1]) timers[id - 1].cleared = true; } };
  vm.createContext(ctx);
  const start = html.indexOf('var scoreDrafts = {}');
  const end = html.indexOf('\n</script>', start);
  vm.runInContext(html.slice(start, end), ctx);
  return { ctx, elements, data, toasts, timers };
}

test('recordScoreDraft schedules a debounced auto-save', () => {
  const { ctx, elements, timers } = setup();
  ctx.scoreActive = { cls: 'Primary 1', term: 'First Term', sess: '2025/2026', subj: 'Mathematics', scheme: A.legacy() };
  ctx.eyRatingsActive = false; ctx.scoreImportPending = null;
  elements.ca1_1 = { value: '10' }; elements.ca2_1 = { value: '15' }; elements.exam_1 = { value: '50' };
  ctx.recordScoreDraft({ id: '1', surname: 'Ada' });
  ctx.recordScoreDraft({ id: '1', surname: 'Ada' });
  assert.equal(timers.filter(t => t.ms === 1500).length, 2);
  assert.equal(timers[0].cleared, true); // the earlier timer was replaced
});

test('silent auto-save writes the draft, clears it and never toasts', () => {
  const { ctx, elements, data, toasts, timers } = setup();
  const key = ctx._scoreKey('Primary 1', 'First Term', '2025/2026');
  data[key] = JSON.stringify({});
  ctx.scoreActive = { cls: 'Primary 1', term: 'First Term', sess: '2025/2026', subj: 'Mathematics', scheme: A.legacy() };
  ctx.eyRatingsActive = false; ctx.scoreImportPending = null;
  elements.ca1_1 = { value: '10' }; elements.ca2_1 = { value: '15' }; elements.exam_1 = { value: '50' };
  ctx.recordScoreDraft({ id: '1', surname: 'Ada' });
  timers[timers.length - 1].fn(); // fire the debounced save
  const saved = JSON.parse(data[key]);
  assert.equal(saved['1_Mathematics'].total, 75);
  assert.equal(Object.keys(ctx.scoreDrafts).length, 0);
  assert.deepEqual(toasts, []);
});

test('the explicit Save button still toasts and saves (non-silent path unchanged)', () => {
  const { ctx, elements, data, toasts } = setup();
  const key = ctx._scoreKey('Primary 1', 'First Term', '2025/2026');
  data[key] = JSON.stringify({});
  ctx.scoreActive = { cls: 'Primary 1', term: 'First Term', sess: '2025/2026', subj: 'Mathematics', scheme: A.legacy() };
  ctx.eyRatingsActive = false; ctx.scoreImportPending = null;
  elements.ca1_1 = { value: '10' }; elements.ca2_1 = { value: '15' }; elements.exam_1 = { value: '50' };
  ctx.recordScoreDraft({ id: '1', surname: 'Ada' });
  ctx.saveTeacherScores();
  const saved = JSON.parse(data[key]);
  assert.equal(saved['1_Mathematics'].total, 75);
  assert.ok(toasts.some(m => m.indexOf('Scores saved') === 0));
});

test('an invalid draft is never auto-saved and the toast stays quiet', () => {
  const { ctx, elements, toasts, timers } = setup();
  ctx.scoreActive = { cls: 'Primary 1', term: 'First Term', sess: '2025/2026', subj: 'Mathematics', scheme: A.legacy() };
  ctx.eyRatingsActive = false; ctx.scoreImportPending = null;
  elements.ca1_1 = { value: '21' }; elements.ca2_1 = { value: '0' }; elements.exam_1 = { value: '0' };
  ctx.recordScoreDraft({ id: '1' });
  timers[timers.length - 1].fn();
  assert.deepEqual(toasts, []);
  assert.equal(Object.keys(ctx.scoreDrafts).length, 1); // draft kept for correction
});
