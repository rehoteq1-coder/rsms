'use strict';

/* The release stamp must not drift from version.json.

   Reported problem: "the portal pages themselves still stamp 3.3.40 (the
   last three releases never bumped the in-page version stamp), so any
   failure message will say app v3.3.40 even on the fresh build."

   Chasing that found something worse than a misleading label. The three
   portals that carry the stamp (admin, teacher, class-teacher) also carry
   rsmsEnsureCurrentApp, which Re-sync calls BEFORE doing any work. It
   compared the page stamp with version.json and, on any difference,
   cleared the caches and reloaded - without recording that it had already
   tried. With a stamp pinned at 3.3.40 and version.json at 3.3.43, every
   Re-sync tap reloaded the page and returned to the same stamp, so
   recovery never ran and nothing was ever pushed, forever.

   jsdom makes location.reload read-only, so these tests observe the
   reload branch through what it leaves behind: the per-release
   sessionStorage guard, and whether the queued work ran at all.
*/

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {loadPortal, flush} = require('./portal-harness');

const ROOT = path.join(__dirname, '..');
const PORTALS = ['rsms-admin.html', 'rsms-teacher.html', 'rsms-classteacher.html'];

function read(f) { return fs.readFileSync(path.join(ROOT, f), 'utf8'); }
function liveVersion() { return JSON.parse(read('version.json')).version; }
function stampOf(file) {
  const m = read(file).match(/window\.RSMS_APP_VERSION\s*=\s*'([^']+)'/);
  return m ? m[1] : null;
}

/* Load a portal, stub version.json, and record toasts. Caller closes. */
function loadWithVersion(file, live) {
  const p = loadPortal(file, {
    localStorage: {
      rsms_school: { schoolId: 'S1', name: 'Felohrem Model Schools' },
      rsms_S1_assignments: [{ id: 'a1', title: 'Maths HW', class: 'JSS1' }]
    }
  });
  p.window.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ version: live }) });
  p.toasts = [];
  p.window.toast = (msg, kind) => p.toasts.push((kind || '') + ': ' + msg);
  return p;
}

/* ── 1. The regression that shipped: an old stamp must not deadlock Re-sync ── */

test('an older page stamp still lets Re-sync push instead of looping', async () => {
  const live = liveVersion();
  const p = loadWithVersion('rsms-teacher.html', live);
  try {
    p.window.RSMS_APP_VERSION = '3.3.40';        // the stamp that shipped

    p.window.resyncLocalRecords();               // tap 1: update first
    await flush(80);
    assert.equal(p.firebase.writes.length, 0, 'tap 1 should reload, not push');
    assert.equal(p.window.sessionStorage.getItem('rsms_app_update_tried'), live,
      'tap 1 must record that the reload for this release was attempted');

    p.window.resyncLocalRecords();               // tap 2: same page came back
    await flush(120);
    assert.ok(p.firebase.writes.length >= 1,
      'tap 2 must run recovery instead of reloading again - that loop is the deadlock');
  } finally { p.close(); }
});

test('the reload is attempted once per release per session, then work runs', async () => {
  const p = loadWithVersion('rsms-teacher.html', '9.9.99');
  try {
    p.window.RSMS_APP_VERSION = 'synthetic-old';
    let ran = 0;
    p.window.rsmsEnsureCurrentApp(() => { ran++; });
    await flush(50);
    assert.equal(ran, 0, 'first call reloads for the new release');
    assert.equal(p.window.sessionStorage.getItem('rsms_app_update_tried'), '9.9.99');

    p.window.rsmsEnsureCurrentApp(() => { ran++; });
    await flush(50);
    assert.equal(ran, 1, 'second call must run the work, not reload again');
  } finally { p.close(); }
});

/* ── 2. The stamp drift itself ─────────────────────────────────────────── */

test('every portal stamp equals version.json', () => {
  const live = liveVersion();
  for (const file of PORTALS) {
    assert.equal(stampOf(file), live,
      file + ' stamps ' + stampOf(file) + ' but version.json is ' + live +
      ' - diagnostics would misreport the build and Re-sync would loop');
  }
});

test('the service worker cache name carries the release', () => {
  const live = liveVersion();
  const m = read('sw.js').match(/CACHE_NAME\s*=\s*'rsms-v([^']+)'/);
  assert.ok(m, 'sw.js must declare CACHE_NAME');
  assert.equal(m[1].indexOf(live), 0,
    'CACHE_NAME "' + m[1] + '" must start with the release ' + live +
    ' so a new release invalidates the previous cache');
});

/* ── 3. A matching release must go straight to work ────────────────────── */

test('an up-to-date page runs Re-sync immediately with no update attempt', async () => {
  const live = liveVersion();
  const p = loadWithVersion('rsms-teacher.html', live);
  try {
    assert.equal(p.window.RSMS_APP_VERSION, live, 'page must already be on the live release');

    p.window.resyncLocalRecords();
    await flush(120);
    assert.equal(p.window.sessionStorage.getItem('rsms_app_update_tried'), null,
      'a matching release must never take the reload branch');
    assert.ok(p.firebase.writes.length >= 1, 'recovery must push the stranded assignment');
    assert.ok(p.toasts.some(t => /Pushed 1 assignments/.test(t)),
      'the toast must name what moved; got: ' + JSON.stringify(p.toasts));
  } finally { p.close(); }
});

/* ── 4. Offline must degrade to running, never to a reload loop ────────── */

test('an unreadable version.json runs the work instead of blocking it', async () => {
  const p = loadPortal('rsms-teacher.html', {
    localStorage: { rsms_school: { schoolId: 'S1' } }
  });
  try {
    p.window.fetch = () => Promise.reject(new Error('offline'));
    let ran = 0;
    p.window.rsmsEnsureCurrentApp(() => { ran++; });
    await flush(60);
    assert.equal(ran, 1, 'offline must not stop recovery');
  } finally { p.close(); }
});

/* ── 5. When it cannot update itself, say so honestly ──────────────────── */

test('a page that cannot update itself reports its real version', async () => {
  const p = loadWithVersion('rsms-teacher.html', '3.3.43');
  try {
    p.window.RSMS_APP_VERSION = '3.3.44';      // page ahead of the server
    p.window.sessionStorage.setItem('rsms_app_update_tried', '3.3.43');

    p.window.resyncLocalRecords();
    await flush(140);
    const pushed = p.toasts.find(t => /Pushed|already in the school database|Nothing to push/.test(t));
    assert.ok(pushed, 'recovery must still run; got: ' + JSON.stringify(p.toasts));
    assert.ok(/reports app v3\.3\.44 but the server is on v3\.3\.43/.test(pushed),
      'the toast must name both versions instead of implying it is current; got: ' + pushed);
  } finally { p.close(); }
});

/* ── 6. The class-teacher page gets the same protection ────────────────── */

test('class-teacher Re-sync also survives a stale stamp', async () => {
  const p = loadWithVersion('rsms-classteacher.html', '3.3.43');
  try {
    p.window.RSMS_APP_VERSION = '3.3.40';
    p.window.resyncLocalRecords();
    await flush(80);
    assert.equal(p.window.sessionStorage.getItem('rsms_app_update_tried'), '3.3.43',
      'class-teacher must attempt the update once');

    p.window.resyncLocalRecords();
    await flush(140);
    const said = p.toasts.join(' ');
    assert.ok(/Pushed|already in the school database|Nothing to push/.test(said),
      'class-teacher must reach a result, not reload forever; got: ' + said);
    assert.ok(/reports app v3\.3\.40/.test(said),
      'class-teacher must report the version it actually ran; got: ' + said);
  } finally { p.close(); }
});

/* ── 7. The landing page always names its build ────────────────────────── */

test('the landing page stamps its release and shows a version badge', () => {
  const live = liveVersion();
  assert.equal(stampOf('rsms-login.html'), live,
    'rsms-login.html must stamp version.json release so the badge reports the true build');
  const html = read('rsms-login.html');
  assert.ok(html.includes('id="rsms-version-badge"'),
    'rsms-login.html must carry a visible version badge');
});
