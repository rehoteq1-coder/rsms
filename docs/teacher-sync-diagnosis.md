# Why teacher-device data did not reach the school database

Reported symptom: **"the data stored on teacher device will not synchronize to
the school database."**

Investigated by driving the real teacher and class-teacher portals in jsdom
against the in-memory Firebase double (`tests/teacher-sync.test.js`) and the
real offline appliance (`offline/test/server.test.js`). Five separate defects
were found; all are fixed, and each has a regression test that fails on the
previous code.

## What was actually broken

### 1. Mark Register never left the device (teacher + class teacher)

`ATT.save()` wrote the register to localStorage and to a local
`rsms_attendance` summary, then stopped. `RSMS_FB.saveAttendance()` — the only
function that writes `schools/<sid>/attendance/<class>/<date>` — was never
called by either portal.

Result: attendance looked saved, the "Attendance saved" toast appeared, and the
school database (plus every other portal that reads it) had nothing.

**Fix:** `ATT.save()` now also calls `RSMS_FB.saveAttendance(cls, date, data)`.
Both `rsms-teacher.html` and `rsms-classteacher.html`.

### 2. Lesson plans / notes / exams never reached HOD or VP

The workflow engine in the teacher and class-teacher portals saved only to
`localStorage`:

```js
var WF = {
  getAll: function(t){ return JSON.parse(localStorage.getItem('rsms_wf_'+t)||'[]'); },
  saveAll: function(t,d){ localStorage.setItem('rsms_wf_'+t, JSON.stringify(d)); }
};
```

The HOD portal reads `schools/<sid>/wf_plans|wf_notes|wf_exams`. Teachers were
told "Lesson plan submitted to HOD" while the HOD pending queue stayed empty —
in the same browser too, because the HOD page looks for a different key.

**Fix:** `WF.saveAll()` writes the scoped key and pushes the collection to the
school database. The teacher portal also reloads those collections on open, so
HOD/VP decisions come back to the teacher's device.

### 3. Database rules denied the workflow nodes

`database.rules.json` had no `wf_plans`, `wf_notes`, `wf_exams` or
`progress_ratings` node, so even a correct client write would have been
**rejected by the cloud**. Added those four nodes, granting the same academic
roles that `result_pipeline` already grants (admin, teacher, classteacher, hod,
vp, hm, principal, plus superadmin).

### 4. Assignments were stored double-encoded

`_set()` already JSON-stringifies, and callers passed `JSON.stringify(assigns)`
again, so the stored value was a **string**, not a list. On the next render the
`assigns.filter(...)` call threw `TypeError: assigns.filter is not a function`,
the list rendered empty, and nothing was ever pushed to the cloud.

**Fix:** `_assignmentsRead()` / `_assignmentsWrite()` helpers tolerate the
legacy double-encoded value (so existing assignments reappear instead of being
silently lost) and push through `RSMS_FB.saveAssignments`.

### 5. Roster/fee saves called a function that does not exist

The teacher page's bridge called `RSMS_FB.save`, which is not part of the data
layer's public API (`saveCollection` is). Staff and fee edits made from the
teacher portal therefore never left the device.

**Fix:** route through `RSMS_FB.saveCollection` with a visible warning on
failure.

## Also fixed

- **LAN appliance:** the adapter wrapped `saveAttendance` like a
  single-argument collection save, so Mark Register posted its three arguments
  as one `rows` value and the LAN server stored a broken string. The adapter
  now sends `{cls, date, data}`.
- **Progress ratings:** wrote through raw `firebase.database()` calls, bypassing
  the LAN guard and swallowing failures. Now routed through the data layer.

## Deliberately not changed

Scores, class-teacher remarks, the roster and fees were checked and **do**
reach the school database on the teacher device — those paths were verified
working, not assumed.

## Verification

```bash
npm test                      # root portals: 137 pass (5 pre-existing failures, identical on the base commit)
cd offline && npm test        # appliance: 41 pass (1 pre-existing failure, unrelated: version.json packaging)
npm run check:syntax
```

New tests: `tests/teacher-sync.test.js` (6 tests) and the LAN attendance case in
`offline/test/server.test.js`.

## Before this reaches teachers

1. Publish the updated rules: `./publish-rules.sh` (adds the four nodes).
2. Teacher/class-teacher devices need the new `rsms-teacher.html` /
   `rsms-classteacher.html` (service-worker cache version bump ships it).
3. Data already stranded on devices is not retroactively uploaded by this fix.
   On a device that holds unsynced attendance, re-saving the register, or
   re-submitting the workflow document, now pushes it. Assignments written by
   the broken build are readable again and are pushed on the next save.

---

# Second report: scores specifically

Reported: **"why is the data of scores never get to the database."**

Scores were checked in the first pass and the *cloud* path worked — which is
why they were left alone. That check was too narrow. There are three further
defects, all score-specific.

## 6. LAN mode reported "Scores saved" and posted nothing

The adapter wrapped `saveStudents`, `saveStaff`, `saveAttendance`,
`saveAssignments` … but never `saveScores`. In LAN mode `_write()` returns
early by design (the appliance is the writer), so the only path left was the
adapter's wrap — and there wasn't one.

Result on an offline appliance: `saveTeacherScores()` returned `true`, the
"✅ Scores saved" toast appeared, and the appliance database received **no
`score_entries` write at all**. Confirmed by asserting on the posts.

**Fix:** the adapter now wraps `saveScores(cls, term, sess, data)` and posts
the `score_entries` row the appliance stores, using the same
`<cls>_<term>_<session>` key the cloud node uses. `seedFromServer` rebuilds
those rows into the `rsms_scores_<key>` / `rsms_<sid>_scores_<key>` shape the
portals read, so the round-trip no longer writes an envelope over the scores.

## 7. A save made before the connection exists vanished completely

`_write()` had this:

```js
if(!_ready||!_db){ if(RSMSAutoSync) RSMSAutoSync.push(path, data); return; }
```

The queueing is right, but nothing told the page. Worse, this is the state
during page load and whenever the Firebase SDK is slow or blocked. The
teacher got "Scores saved" and the record existed in **no** durable place:
no cloud write, no visible queue, no warning, no banner.

**Fix:** the not-ready branch now queues the write *and* surfaces it through
`_surfaceWriteError` — deliberately not through the outbox's `onWriteError`
hook, because that hook is only wired inside `init()`, which by definition has
not run in this branch.

## 8. "Scores saved" was printed even when the save was only local

`saveTeacherScores()` always toasted "Scores saved for N subject selection(s)"
after the write loop, regardless of whether anything reached the database.

**Fix:** it now reads `RSMS_FB.syncPending()` and, when records are waiting,
says they are saved **on this device** and will be sent automatically.

## Why the first pass missed it

The first pass asserted on `fakeFirebase` with a *healthy* cloud double. Scores
do reach the database in that exact case, so the test passed and the code was
cleared. The failures live in the states around it — offline appliance, SDK
not yet loaded, denied write — which is where teachers actually work.

New tests assert on those states, not the happy path alone:
`tests/teacher-sync.test.js` tests 7–10.

## Still open (worth deciding, not silently changed)

The unauthenticated PIN fallback in `rsms-login.html` (`legacyCheckPIN` when
`verifyGatewayPin` is missing or unreachable) starts a session the database
rules reject: `schools/<sid>` requires `auth != null`. In that session a
teacher can enter and "save" scores all day and the cloud refuses every write.
Those writes now queue and the UI is honest about it, but the underlying
mismatch remains: **a session that cannot write should not be presented as a
successful sign-in.** Options are to make the fallback read-only, or to require
the secure session before score entry opens. That is a product decision.

---

# Getting data that is ALREADY on devices across

Fixing the code stops new data stranding. It does **not** move what is already
sitting in teachers' browsers.

## What was recoverable before this

Only **scores**, via the Re-sync button (`recoverLocalScores`). Verified:

```
Re-sync on a device holding attendance + plans + assignments + scores
  -> pushed: scores only
  -> attendance in cloud? false
  -> wf_plans in cloud?  false
  -> assignments in cloud? false
```

So attendance, lesson plans/notes/exams and assignments were unrecoverable
through the UI.

## What the Re-sync button does now

`RSMS_FB.recoverStrandedData()` runs four recoveries, all **add-only**:

| Collection | Source on the device | Destination |
| --- | --- | --- |
| attendance | `rsms_att_<cls>_<date>`, `rsms_<sid>_att_<cls>_<date>` | `schools/<sid>/attendance/<CLASS>/<date>` |
| assignments | `rsms_<sid>_assignments` (incl. legacy double-encoded) | `schools/<sid>/assignments` |
| workflow | `rsms_<sid>_wf_plans\|wf_notes\|wf_exams` | same node, as the array HOD/VP read |
| remarks | `rsms_<sid>_ct_remarks` | `schools/<sid>/ct_remarks` |

**Safety:** a row whose id the database already has is skipped; a register the
database already holds for that class+date is skipped; keyed maps (remarks,
score windows) merge per key. Nothing is overwritten or deleted, which is why
this needs no confirmation prompt. Verified by test: a device register saying
*present* does not overwrite a database register saying *absent*.

The teacher and class-teacher portals both wire this into the existing
**"Re-sync records"** button, and the toast names what moved:

> Pushed 1 attendance, 1 assignments, 1 workflow from this device to the
> school database.

On the LAN appliance it reports that the device saves straight to the
appliance instead of claiming a push (Firebase writes are disabled there by
design).

## The appliance was also stranding two collections

`offline/server/sync.js` `PULL_COLLECTIONS` omitted `wf_plans`, `wf_notes`,
`wf_exams` and `progress_ratings`. The portals wrote them into SQLite, but the
sync engine never pushed **or** pulled them, so HOD/VP reviews and early-years
ratings stayed on the school LAN forever. Now included.

## Procedure for the rollout

Per device that may hold stranded data (teacher + class-teacher machines):

1. Open the portal **connected to the internet** (cloud schools) and sign in
   normally with the secure session — a PIN-only fallback session cannot write.
2. Tap **Re-sync records** in the scores toolbar.
3. The toast names each collection pushed. "Everything is already in the
   school database" means that device is clean.

Notes:

- Scores are also re-checked by the automatic once-per-load recovery, but it
  needs a working database connection to do anything.
- A device that has been wiped (cache cleared, app reinstalled) cannot
  recover — **do not clear app storage on teacher devices before this step.**
- Register the fact in the school's audit trail if attendance history matters
  legally; the push preserves the original `time` stamps inside the record.

## Still not recoverable

`progress_ratings` written on a *cloud* device before this release stayed in
`localStorage` with a raw `firebase` write that failed silently; there is no
recovery path for it yet. It is now included in the appliance sync list, so
appliance-side ratings flow once the appliance is bound and online.
