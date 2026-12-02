# Staff email sign-in: how it works and why it fails

Written after the report *"teachers can't log in with email"*. Firebase Auth
was never the problem — the sign-in itself resolved. What decides whether a
teacher reaches a portal is what happens **after** it.

## The gate

`database.rules.json` accepts a read or write under `schools/<sid>` only when
**both** of these agree:

```
auth.token.schoolIds[<sid>] === true
  AND
users/<uid>/schoolIds/<sid> === true
```

plus the same pairing for `roleMap`. The purpose is that a token cannot be
trusted on its own: a revoked teacher's stale token is useless because the
`users/<uid>` mirror no longer says so.

## Why email login needed a repair step

Two sign-in paths exist:

| Path | Writes the claims | Writes the `users/$uid` mirror |
| --- | --- | --- |
| PIN via the gateway callable | yes, before it mints | yes |
| **Email via Firebase Auth** | **no** | **no** |

So an email sign-in produced a valid session with no claims and no mirror, and
every subsequent read or write was denied. 3.3.48 added
`ensureStaffMirror`, which the login page calls straight after sign-in. It
proves the caller's verified auth email matches an active staff record of that
school, then re-stamps claims and mirror.

The correct email produces the correct result:

```
claims carry roleMap + schoolIds -> roles ["teacher"], portal opens
```

## What went wrong after that

The repair was **fire-and-forget**. Every failure mode was swallowed:

```js
ensureStaffMirrorHttp(_mSid).catch(function(){          // <- discarded
  firebase.functions().httpsCallable(...).catch(function(){});  // <- discarded
});
waitForStaffSession(0);                                  // <- waits regardless
```

When the repair failed, the page sat on *"Verifying your account..."* for
fifteen seconds and then said:

> Your account signed in, but its portal role could not be confirmed.
> Contact your administrator.

That is the message a teacher reports as *"I can't log in"*, and it is
identical for four completely different causes. Nothing was written to the
audit log either, so an admin looking afterwards saw nothing at all.

### The four causes, and what each needs

| Cause | What the server knew | What the teacher was told |
| --- | --- | --- |
| Login switched off (`loginActive: false`) | record matched, flag false | "Contact your administrator" |
| No staff record with that email | no match | "Contact your administrator" |
| Job title with no role mapping | match, `roles: []` | "Contact your administrator" |
| App Check / network / 5xx | — | "Contact your administrator" |

The third one matters more than it looks. `STAFF_TITLE_ROLES` mapped
`Teacher`, `Class Teacher`, `HOD`, `Bursar`, `Principal`, `Admin` — and
**nothing else**. A staff member recorded as *Form Master*, *Tutor*,
*Teaching Staff*, *Accountant* or *Secretary* — all ordinary titles in a
Nigerian secondary school — was rejected with "this staff title does not carry
a portal login", which reads like a bug rather than a fixable data problem.

## What 3.3.51 changes

**Each cause is named, and the fix is stated.**

> This staff login has been switched off. Ask your school admin to re-enable it.

> No staff record of this school uses the email j.okafor@felohremmodels.rsms.
> Check the exact address with your school admin.

> Your staff title "Form Master" is not mapped to a portal. Ask your school
> admin to set it to Teacher, Class Teacher, HOD, Bursar, VP, Principal or Admin.

**Failures are audited** as `staff_mirror_failed` with the reason, and
successful repairs as `staff_mirror_repaired`, so the admin can read what
happened in `schools/<sid>/audit_log` instead of guessing.

**Inconclusive failures do not lock anyone out.** App Check, offline and 5xx
prove nothing about the account, so those still fall through to the normal wait
with *"Signed in. Checking your portal access..."*.

**A successful repair re-reads the token.** The session in `sessionStorage` was
built from the pre-repair token, so even a *successful* repair could land on
"role could not be confirmed". The page now forces `getIdTokenResult(true)` and
rebuilds the session through `RSMS_FB.applyClaims`.

**The title map covers what schools type:** Form/Class Master or Mistress,
Tutor, Teaching Staff, Assistant Head, Accountant, Secretary. These are
mappings, not grants — the caller still has to match an active staff record,
and no teacher title can yield `admin`.

## If a teacher still cannot sign in

Ask for the exact toast text. Each branch is distinct now, and it maps
directly to one action on the admin side:

| Toast | Admin action |
| --- | --- |
| "login has been switched off" | re-enable it in the staff list |
| "No staff record of this school uses the email ..." | fix the address, or the email they are typing |
| "title ... is not mapped to a portal" | set the staff title to a mapped one |
| "not linked to a sign-in account yet" | issue the login from the staff list |
| "Could not reach ... database" / App Check | device/network, not the account |

The matching row is in `schools/<sid>/audit_log` with `action:
staff_mirror_failed` and the reason in `detail`.

## Note for whoever cuts the next release

`version.json`, the in-page `RSMS_APP_VERSION` in each stamped portal, and
`CACHE_NAME` in `sw.js` are a matched set. `tests/version-stamp.test.js` fails
if they drift — it caught this very branch drifting again (admin and teacher
were back at 3.3.46, class-teacher at 3.3.48, across the 3.3.45–3.3.49
releases). Bump all of them together.
