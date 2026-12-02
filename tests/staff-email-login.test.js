'use strict';

/* Staff email sign-in must tell a teacher WHY it failed.

   Reported problem: "teachers can't log in with email."

   Firebase Auth itself was fine - the sign-in resolved. What decides whether
   a teacher reaches a portal is the server-side mirror repair that follows
   it: the strict rules accept a schools/<sid> read or write only when BOTH
   the token claims AND the users/$uid mirror agree, and only
   ensureStaffMirror writes either. So a failed repair means no portal.

   The repair was fired and forgotten. When it failed - login switched off, no
   staff record for that address, a job title the rules do not map, a network
   or App Check problem - the page sat on "Verifying your account..." for
   fifteen seconds and then said "Contact your administrator" with no detail.
   That is indistinguishable from "the login is broken", and it is why this
   could not be diagnosed from the outside.

   These tests pin: the reason reaches the teacher, inconclusive failures do
   not lock anyone out, and the title map covers the titles schools type.
*/

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');

function read(f){ return fs.readFileSync(path.join(ROOT, f), 'utf8'); }

/* ── The title map is shared, so test the source of truth directly ─────── */

function titleRoles(){
  // STAFF_TITLE_ROLES is server-side; lift the table out and exercise it.
  const src = read('functions/src/index.js');
  const m = src.match(/var STAFF_TITLE_ROLES = \[[\s\S]*?\n\];/);
  assert.ok(m, 'STAFF_TITLE_ROLES must exist');
  const fnSrc = src.match(/function staffRolesForTitle\(title\)\{[\s\S]*?\n\}/)[0];
  const clean = 'function cleanText(v,n){return String(v==null?"":v).replace(/\\s+/g," ").trim().slice(0,n||999);}';
  return new Function(clean + m[0] + fnSrc + ';return staffRolesForTitle;')();
}

test('every title a school actually types maps to at least one role', () => {
  const rolesFor = titleRoles();
  const must = [
    ['Teacher', 'teacher'],
    ['Subject Teacher', 'teacher'],
    ['Class Teacher', 'classteacher'],
    ['Form Master', 'teacher'],          // used in Nigerian secondary schools
    ['Form Mistress', 'teacher'],
    ['Class Mistress', 'teacher'],
    ['Tutor', 'teacher'],
    ['Teaching Staff', 'teacher'],
    ['Assistant Head Teacher', 'teacher'],
    ['HOD Science', 'hod'],
    ['Head of Department', 'hod'],
    ['Bursar', 'bursar'],
    ['Accountant', 'bursar'],
    ['Vice Principal', 'vp'],
    ['Principal', 'admin'],
    ['Secretary', 'admin'],
    ['Admin', 'admin']
  ];
  for (const [title, expected] of must) {
    const got = rolesFor(title);
    assert.ok(got.length, '"' + title + '" maps to nothing - that teacher is told their title has no portal login');
    assert.ok(got.indexOf(expected) > -1, '"' + title + '" should grant ' + expected + ', got ' + JSON.stringify(got));
  }
});

test('a teacher title never silently grants admin', () => {
  const rolesFor = titleRoles();
  for (const t of ['Teacher','Form Master','Class Teacher','Tutor','Teaching Staff','Form Mistress']) {
    assert.ok(rolesFor(t).indexOf('admin') === -1, '"' + t + '" must not grant admin');
  }
});

/* ── The server explains each distinct failure ─────────────────────────── */

test('the mirror repair distinguishes disabled, missing and unmapped', () => {
  const src = read('functions/src/index.js');
  const block = src.slice(src.indexOf('exports.ensureStaffMirror'), src.indexOf('exports.verifySuperadminPassword'));
  assert.ok(/loginActive === false/.test(block), 'must detect a switched-off login');
  assert.ok(/login-disabled/.test(block), 'must name the disabled case');
  assert.ok(/no-staff-record/.test(block), 'must name the no-record case');
  assert.ok(/title-unmapped/.test(block), 'must name the unmapped-title case');
  assert.ok(/is not mapped to a portal/.test(block), 'the teacher must be told the title is the problem');
  assert.ok(/login has been switched off/.test(block), 'the teacher must be told the login is disabled');
  assert.ok(/staff_mirror_failed/.test(block), 'failures must be auditable');
  assert.ok(/staff_mirror_repaired/.test(block), 'successful repairs must be auditable');
});

/* ── The client surfaces the reason and never dead-ends ────────────────── */

test('emailLogin shows the repair reason instead of swallowing it', () => {
  const src = read('rsms-login.html');
  const fn = src.slice(src.indexOf('function emailLogin()'), src.indexOf('function mirrorFailureText'));
  assert.ok(/repairStaffMirror\(_mSid\)/.test(fn), 'the repair outcome must be handled');
  assert.ok(/mirrorFailureText/.test(fn), 'the failure must be interpreted');
  assert.ok(/toast\(why\.message/.test(fn), 'the teacher must see the reason');
  assert.ok(!/\.catch\(function\(\)\{\}\);\s*\}\);/.test(fn), 'the repair must not be fire-and-forget');
});

test('an inconclusive failure does not lock the teacher out', () => {
  const src = read('rsms-login.html');
  assert.ok(/blocking:false/.test(src), 'a non-proving failure must be marked non-blocking');
  const fn = src.slice(src.indexOf('function mirrorFailureText'), src.indexOf('function repairStaffMirror'));
  // Offline / App Check / 5xx must fall through to the inconclusive branch.
  assert.ok(/return \{blocking:false/.test(fn), 'inconclusive failures must not block');
});

test('a successful repair re-reads the token so the portal opens', () => {
  const src = read('rsms-login.html');
  const fn = src.slice(src.indexOf('function waitForStaffSession'), src.indexOf('function emailLogin'));
  assert.ok(/getIdTokenResult\(true\)/.test(fn), 'the fresh claims must be fetched');
  assert.ok(/applyClaims/.test(fn), 'the session must be rebuilt from those claims');
  assert.ok(read('rsms-firebase.js').indexOf('applyClaims:      applyClaims') > -1,
    'RSMS_FB.applyClaims must be exported, not referenced in the dark');
});
