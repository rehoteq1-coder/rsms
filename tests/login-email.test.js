// Staff login email suggestion: full name words, never bare initials.
// "MRS AGBEDE T.B." used to become m.t.b@felohremmodels.rsms; it must now
// produce an address built from real name words, without touching existing
// logins.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'rsms-admin.html'), 'utf8');

const fnMatch = src.match(/function suggestStaffLoginEmail\(name\)\{[\s\S]*?\n\}/);
assert.ok(fnMatch, 'suggestStaffLoginEmail defined');

function makeFn(schoolName, usedEmails) {
  const pre = 'var getSchool=function(){return {name:' + JSON.stringify(schoolName) + '}};'
    + 'var getStaff=function(){return ' + JSON.stringify(usedEmails.map(e => ({ loginEmail: e }))) + '};';
  return new Function('name', pre + fnMatch[0] + '; return suggestStaffLoginEmail(name);');
}

test('titles and initials are dropped; the address uses name words', () => {
  const f = makeFn('Felohrem Model Schools', []);
  const e = f('MRS AGBEDE T.B.');
  assert.match(e, /agbede/, 'surname present: ' + e);
  assert.ok(!/^m\.t\.b@/.test(e), 'no bare initials chain: ' + e);
});

test('multi-word names join with dots', () => {
  const f = makeFn('Felohrem Model Schools', []);
  assert.strictEqual(f('Adetoye Austin Oluwase'), 'adetoye.austin.oluwase@felohremmodels.rsms');
});

test('single-word names keep working', () => {
  const f = makeFn('Felohrem Model Schools', []);
  assert.strictEqual(f('Faith'), 'faith@felohremmodels.rsms');
});

test('collisions still number the second suggestion', () => {
  const f = makeFn('Felohrem Model Schools', ['agbede@felohremmodels.rsms']);
  assert.strictEqual(f('MRS AGBEDE T.B.'), 'agbede2@felohremmodels.rsms');
});

test('a name with no usable words falls back to staff, never a bare letter', () => {
  const f = makeFn('Felohrem Model Schools', []);
  const e = f('A. B.');
  assert.ok(/[a-z]/.test(e.split('@')[0]) && e.split('@')[0].length >= 3, 'usable local part: ' + e);
});
