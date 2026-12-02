'use strict';

/* ═══════════════════════════════════════════════════════════════
   RSMS PAYMENT GATEWAY CLOUD FUNCTIONS — PER-SCHOOL MODEL

   Each school is the direct merchant of record: its own gateway account,
   its own public key (browser checkout) and its own secret key (stored in
   Google Cloud Secret Manager as rsms-flw-<school> / rsms-ps-<school>).
   The platform never holds customer funds and never holds any school key.

   - verifyPayment (callable): browser sends {ref, provider, schoolId}; the
     function verifies against the provider API with THAT SCHOOL's secret
     key and transitions only that school's matching Pending rows. It cannot
     create payments or wallet credits.
   - paymentWebhook (HTTP): each school's gateway dashboard posts to
     <url>?school=<schoolId>. The signature is checked against the raw body
     (SHA-512 for Flutterwave, HMAC-SHA512 with the school's secret for
     Paystack), then the same server-side verification runs.
   - storeGatewaySecret (callable): the school's bursar stores/revokes the
     school's own gateway secret key. Gated by Firebase Auth claims
     (bursar/admin/superadmin, cross-checked against users/{uid}) or, until
     auth enforcement is enabled, the school's legacy bursar PIN. The key
     goes to Secret Manager only; RTDB receives metadata and an audit row.
═══════════════════════════════════════════════════════════════════ */

var admin = require('firebase-admin');
var crypto = require('crypto');
var https = require('firebase-functions/v2/https');
var gateway = require('./gateway');
var secretstore = require('./secretstore');
var offlineSync = require('./offlineSync');
var email = require('./email');
var dbV2 = require('firebase-functions/v2/database');

if(!admin.apps.length) admin.initializeApp();

function database(){ return admin.database(); }

function cleanText(value, maxLength){
  var text = String(value === undefined || value === null ? '' : value).replace(/^\s+|\s+$/g, '');
  return text.slice(0, maxLength || 400);
}

function normaliseProvider(value){
  var provider = cleanText(value, 32).toLowerCase();
  if(provider === 'flw') provider = 'flutterwave';
  if(provider === 'ps') provider = 'paystack';
  return provider;
}

function responseError(message, status){
  var error = new Error(message);
  error.status = status || 502;
  return error;
}

function timingSafeTextEqual(left, right){
  var a = Buffer.from(String(left || ''), 'utf8');
  var b = Buffer.from(String(right || ''), 'utf8');
  if(!a.length || a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); }
  catch(e){ return false; }
}

function sha256(value){
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function stringList(value, maxItems, maxItemLength){
  var seen = {};
  var rows = Array.isArray(value) ? value : [];
  return rows.reduce(function(out, entry){
    var item = cleanText(entry, maxItemLength || 80).toLowerCase();
    if(item && !seen[item] && out.length < (maxItems || 25)){
      seen[item] = true;
      out.push(item);
    }
    return out;
  }, []);
}

/* The school's own gateway secret key, from Secret Manager. */
function providerSecret(schoolId, provider){
  return secretstore.getSecret(provider, schoolId).then(function(value){
    var secret = cleanText(value, 1000);
    if(!secret){
      throw responseError('The payment gateway key for this school is not configured.', 503);
    }
    return secret;
  });
}

function mapFromResponse(provider, response){
  return provider === 'flutterwave' ? gateway.mapFlutterwaveResponse(response) : gateway.mapPaystackResponse(response);
}

function providerVerification(schoolId, provider, reference){
  var ref = cleanText(reference, 300);

  if(!ref) return Promise.reject(responseError('A payment reference is required.', 400));
  if(provider !== 'flutterwave' && provider !== 'paystack'){
    return Promise.reject(responseError('Unsupported payment provider.', 400));
  }

  return providerSecret(schoolId, provider).then(function(secret){
    var url;
    var headers = {accept:'application/json'};
    if(provider === 'flutterwave'){
      url = 'https://api.flutterwave.com/v3/transactions/'+encodeURIComponent(ref)+'/verify';
    }else{
      url = 'https://api.paystack.co/transaction/verify/'+encodeURIComponent(ref);
    }
    headers.Authorization = 'Bearer '+secret;

    return fetch(url, {method:'GET', headers:headers}).catch(function(){
      throw responseError('The payment provider could not be reached.', 503);
    }).then(function(response){
      return response.json().catch(function(){
        throw responseError('The payment provider returned an invalid response.', 502);
      }).then(function(body){
        if(!response.ok){
          throw responseError('The payment provider declined verification.', response.status >= 500 ? 503 : 502);
        }
        return mapFromResponse(provider, body);
      });
    });
  });
}

function resultSummary(verdict, transitions){
  var applied = [];
  var rejected = false;
  var pending = !!verdict.pending;
  transitions.forEach(function(transition){
    (transition.applied || []).forEach(function(item){
      applied.push(item);
      if(item.status === 'Rejected') rejected = true;
    });
  });
  return {
    verified:!!verdict.ok,
    pending:pending,
    rejected:rejected || (!verdict.ok && !pending),
    reason:verdict.reason || '',
    applied:applied
  };
}

function applyForSchool(schoolId, reference, provider, verdict){
  var rootRef = database().ref('schools/'+schoolId);
  var finalTransition = null;
  return rootRef.transaction(function(current){
    var transition;
    if(!current) return;
    transition = gateway.applyVerification(current, verdict, reference, provider);
    finalTransition = transition;
    if(!transition.applied.length) return;

    // The transaction atomically carries the changed ledger collections and
    // the appended server audit log together. Existing non-money branches are
    // left untouched; money rows are only status transitions.
    transition.applied.forEach(function(item){
      if(item.collection === 'wallet') current.wallet = transition.data.wallet;
      if(item.collection === 'fees') current.fees = transition.data.fees;
      if(item.collection === 'payments') current.payments = transition.data.payments;
    });
    current.audit_log = transition.data.audit_log;
    return current;
  }, undefined, false).then(function(transaction){
    if(!transaction.committed || !finalTransition){
      return {schoolId:schoolId, applied:[], records:[]};
    }
    return {
      schoolId:schoolId,
      applied:finalTransition.applied || [],
      records:finalTransition.records || []
    };
  });
}

/* Server-side verification, scoped to exactly one school. The school must
   exist and own a gateway secret; there is deliberately no cross-school
   scanning (payment refs are unique per school, not globally). */
function runVerification(input){
  input = input || {};
  var reference = cleanText(input.ref, 300);
  var provider = normaliseProvider(input.provider);
  var schoolId = cleanText(input.schoolId, 160);

  if(!reference) return Promise.reject(responseError('A payment reference is required.', 400));
  if(!schoolId) return Promise.reject(responseError('A school is required for verification.', 400));
  if(provider !== 'flutterwave' && provider !== 'paystack'){
    return Promise.reject(responseError('Choose Flutterwave or Paystack.', 400));
  }

  return database().ref('schools/'+schoolId).once('value').then(function(snapshot){
    if(!snapshot.val()) throw responseError('Unknown school.', 404);
    return providerVerification(schoolId, provider, reference).then(function(verdict){
      return applyForSchool(schoolId, reference, provider, verdict).then(function(transition){
        return resultSummary(verdict, [transition]);
      });
    });
  });
}

function callableData(request){
  return request && request.data && typeof request.data === 'object' ? request.data : {};
}

exports.verifyPayment = https.onCall({
  maxInstances:10
}, function(request){
  var data = callableData(request);
  // Intentionally no auth gate: the function only verifies an already
  // Pending record against the gateway and cannot introduce money records.
  // School scoping comes from the payload's schoolId.
  return runVerification(data).catch(function(error){
    if(error && error.status === 400) throw new https.HttpsError('invalid-argument', error.message);
    if(error && error.status === 404) throw new https.HttpsError('not-found', error.message);
    if(error && error.status === 503) throw new https.HttpsError('unavailable', error.message);
    throw new https.HttpsError('internal', 'Payment verification could not be completed.');
  });
});

exports.paymentWebhook = https.onRequest({
  cors:[]
}, function(request, response){
  if(request.method !== 'POST'){
    response.status(405).json({error:'method-not-allowed'});
    return;
  }

  var school = gateway.parseSchoolQuery(request.query ? request.query.school : '');
  if(!school){
    response.status(400).json({error:'missing-school'});
    return;
  }

  var provider;
  var signature;
  var reference;

  if(request.get('x-paystack-signature')){
    provider = 'paystack';
    signature = request.get('x-paystack-signature');
    reference = (request.body || {}).data && ((request.body || {}).data.reference || (request.body || {}).data.tx_ref);
  }else if(request.get('x-flw-signature')){
    provider = 'flutterwave';
    signature = request.get('x-flw-signature');
    reference = (request.body || {}).transaction && (request.body || {}).transaction.reference || (request.body || {}).tx_ref;
  }else{
    response.status(401).json({error:'missing-gateway-signature'});
    return;
  }

  if(!cleanText(reference, 300)){
    response.status(400).json({error:'missing-payment-reference'});
    return;
  }

  // The school's own secret must exist before signature or verification
  // work. A missing key is a configuration error (no retry), not a
  // transient failure.
  return secretstore.getSecret(provider, school).then(function(value){
    var secret = cleanText(value, 1000);
    if(!secret){
      response.status(400).json({error:'school-key-not-configured'});
      return;
    }
    var valid = provider === 'paystack' ?
      gateway.checkPaystackSignature(request.rawBody || '', signature, secret) :
      gateway.checkFlutterwaveSignature(request.rawBody || '', signature);
    if(!valid){
      response.status(401).json({error:'invalid-gateway-signature'});
      return;
    }
    return runVerification({ref:reference, provider:provider, schoolId:school}).then(function(result){
      response.status(200).json({status:'ok', data:result});
    });
  }).catch(function(){
    // A non-2xx response lets the gateway retry transient provider/database
    // failures. Validation errors were already excluded above.
    response.status(500).json({status:'retry', error:'verification-failed'});
  });
});

/* ── Gateway secret management (per school) ─────────────────────── */

/* Dual-mode school gate, mirroring the platform's current auth model:
   1. Firebase Auth claims (bursar/admin of the school, or superadmin),
      cross-checked against the users/{uid} registry — the same standard
      the strict database rules use.
   2. Legacy bursar PIN (schools/<id>/portal_pins.bursar), kept until
      auth enforcement is enabled. Uses the same data the login page
      already checks client-side — no trust regression.
   Returns the mode ('claims' | 'pin') for the audit row. */
function gateSchoolAccess(request, data, schoolId){
  var auth = request && request.auth;
  if(auth && auth.uid){
    var token = auth.token || {};
    var roleMap = token.roleMap || {};
    var schoolMap = token.schoolIds || {};
    var isSuperadmin = roleMap.superadmin === true;
    var isSchoolRole = (roleMap.bursar === true || roleMap.admin === true) &&
      schoolMap[schoolId] === true;
    if(!isSuperadmin && !isSchoolRole){
      throw new https.HttpsError('permission-denied', 'permission-denied');
    }
    return database().ref('users/'+auth.uid).once('value').then(function(snapshot){
      var reg = snapshot.val() || {};
      var regRoles = reg.roleMap || {};
      var regSchools = reg.schoolIds || {};
      var superadminOk = isSuperadmin && regRoles.superadmin === true;
      var schoolOk = isSchoolRole &&
        (regRoles.bursar === true || regRoles.admin === true) &&
        regSchools[schoolId] === true;
      if(!superadminOk && !schoolOk){
        throw new https.HttpsError('permission-denied', 'permission-denied');
      }
      return 'claims';
    });
  }

  var pin = cleanText(data && data.pin, 64);
  if(!pin){
    throw new https.HttpsError('permission-denied', 'permission-denied');
  }
  return database().ref('schools/'+schoolId+'/portal_pins').once('value').then(function(snapshot){
    var pins = snapshot.val() || {};
    var expected = String(pins.bursar || '');
    if(!expected || !timingSafeTextEqual(expected, pin)){
      throw new https.HttpsError('permission-denied', 'permission-denied');
    }
    return 'pin';
  });
}

exports.storeGatewaySecret = https.onCall({maxInstances:5}, function(request){
  var data = callableData(request);
  var schoolId = cleanText(data.schoolId, 160);
  var provider = normaliseProvider(data.provider);
  var action = cleanText(data.action, 16).toLowerCase();
  var key = data.secretKey === undefined || data.secretKey === null ? '' : String(data.secretKey);

  if(!schoolId || (provider !== 'flutterwave' && provider !== 'paystack')){
    throw new https.HttpsError('invalid-argument', 'schoolId and a provider (flutterwave or paystack) are required.');
  }
  if(action !== 'set' && action !== 'revoke'){
    throw new https.HttpsError('invalid-argument', 'action must be "set" or "revoke".');
  }
  if(action === 'set' && !gateway.isValidGatewayKey(provider, key)){
    throw new https.HttpsError('invalid-argument', 'The gateway secret key format is not recognised.');
  }

  return gateSchoolAccess(request, data, schoolId).then(function(mode){
    var storeOp = action === 'set' ?
      secretstore.setSecret(provider, schoolId, key) :
      secretstore.revokeSecret(provider, schoolId);
    var stamp = new Date().toISOString();
    return storeOp.then(function(){
      var update = { secretUpdatedAt: stamp };
      update[gateway.providerFlagKey(provider)] = action === 'set';
      return database().ref('schools/'+schoolId+'/flw_config').update(update);
    }).then(function(){
      return database().ref('schools/'+schoolId+'/audit_log').push({
        id:'gateway-secret-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,8),
        action:action === 'set' ? 'Gateway secret configured' : 'Gateway secret revoked',
        type:'gateway_settings',
        details:'Gateway secret for '+provider+(action === 'set' ? ' configured' : ' revoked')+' · key stored in secret manager',
        timestamp:stamp,
        date:stamp.slice(0,10),
        user:'Bursar ('+mode+')',
        provider:provider
      });
    }).then(function(){
      return {ok:true, provider:provider, action:action};
    });
  }).catch(function(error){
    if(error instanceof https.HttpsError) throw error;
    throw new https.HttpsError('internal', 'The gateway secret could not be saved.');
  });
});

exports.provisionUser = https.onCall({maxInstances:10}, function(request){
  var data = callableData(request);
  var password = cleanText(data.password, 1000);
  var uid = cleanText(data.uid, 128);
  var name = cleanText(data.name, 160);
  var roles = stringList(data.roles, 12, 40);
  var schools = stringList(data.schoolIds, 100, 160);
  var roleMap = {};
  var schoolMap = {};

  return database().ref('config/superadmin_hash').once('value').then(function(snapshot){
    var expectedHash = cleanText(snapshot.val(), 256).toLowerCase();
    if(!password || !expectedHash || !timingSafeTextEqual(sha256(password), expectedHash)){
      throw new https.HttpsError('permission-denied', 'permission-denied');
    }
    if(!uid || !roles.length || !schools.length){
      throw new https.HttpsError('invalid-argument', 'uid, at least one role, and at least one school are required.');
    }

    roles.forEach(function(role){ roleMap[role] = true; });
    schools.forEach(function(schoolId){ schoolMap[schoolId] = true; });

    return database().ref('users/'+uid).set({
      name:name || uid,
      roles:roles,
      roleMap:roleMap,
      schoolIds:schoolMap,
      provisionedAt:new Date().toISOString()
    }).then(function(){
      return admin.auth().setCustomUserClaims(uid, {
        roles:roles,
        roleMap:roleMap,
        schoolIds:schoolMap
      });
    }).then(function(){
      return {ok:true, uid:uid};
    });
  }).catch(function(error){
    if(error instanceof https.HttpsError) throw error;
    throw new https.HttpsError('internal', 'User provisioning could not be completed.');
  });
});

// ── Offline school server sync (Phase B) ───────────────────────
// The offline server authenticates with a per-school server token.
// Only the SHA-256 hash is stored (offline_servers/<schoolId>); the raw
// token exists once, at registration, and in the school's appliance.

function verifyServerAuth(data){
  var schoolId = cleanText(data && data.schoolId, 160);
  var token = data && data.serverToken === undefined ? '' : String(data.serverToken);
  if(!schoolId || !token){
    return Promise.reject(new https.HttpsError('invalid-argument', 'schoolId and serverToken are required.'));
  }
  return database().ref('offline_servers/'+schoolId).once('value').then(function(snap){
    var record = snap.val();
    if(!record || record.status !== 'active' || record.tokenHash !== offlineSync.hashToken(token)){
      throw new https.HttpsError('permission-denied', 'Unknown or revoked offline server installation.');
    }
    return record;
  });
}

exports.registerOfflineServer = https.onCall({maxInstances:5}, function(request){
  var data = callableData(request);
  var password = cleanText(data.password, 1000);
  var reg = offlineSync.isValidRegistration(data);
  if(!reg.ok) throw new https.HttpsError('invalid-argument', reg.error);

  return database().ref('config/superadmin_hash').once('value').then(function(snapshot){
    var expectedHash = cleanText(snapshot.val(), 256).toLowerCase();
    if(!password || !expectedHash || !timingSafeTextEqual(sha256(password), expectedHash)){
      throw new https.HttpsError('permission-denied', 'permission-denied');
    }
    var regRef = database().ref('offline_servers/'+reg.schoolId);
    return regRef.once('value').then(function(snap){
      var existing = snap.val();
      if(existing && existing.status === 'active' && reg.action === 'register'){
        throw new https.HttpsError('already-exists',
          'An active installation is already registered for this school. Use action "replace" to swap it.');
      }
      var now = new Date().toISOString();
      if(reg.action === 'revoke'){
        return regRef.set(null).then(function(){
          return {ok:true, action:'revoke', schoolId:reg.schoolId};
        });
      }
      var token = offlineSync.generateServerToken();
      var record = {
        schoolId:reg.schoolId,
        schoolCode:reg.schoolCode,
        schoolName:reg.schoolName || '',
        status:'active',
        installationId:offlineSync.cleanText(data.installationId, 64) ||
          ((existing && reg.action === 'replace' && existing.installationId) ||
           'inst-'+Date.now().toString(36)),
        tokenHash:offlineSync.hashToken(token),
        registeredAt:(existing && existing.registeredAt) || now,
        updatedAt:now
      };
      return regRef.set(record).then(function(){
        return {
          ok:true, action:reg.action, schoolId:reg.schoolId,
          installationId:record.installationId,
          serverToken:token,
          note:'Store the token only in the school appliance; it is shown once.'
        };
      });
    });
  }).catch(function(error){
    if(error instanceof https.HttpsError) throw error;
    throw new https.HttpsError('internal', 'Offline server registration could not be completed.');
  });
});

exports.offlineVerifyServer = https.onCall({maxInstances:5}, function(request){
  var data = callableData(request);
  return verifyServerAuth(data).then(function(record){
    return {
      ok:true,
      schoolId:record.schoolId,
      schoolCode:record.schoolCode || '',
      schoolName:record.schoolName || '',
      installationId:record.installationId || ''
    };
  });
});

var MAX_PUSH_BATCH = 50;
var PROCESSED_CAP = 2000;

exports.offlineSyncPush = https.onCall({maxInstances:5, timeoutSeconds:60}, function(request){
  var data = callableData(request);
  var entries = Array.isArray(data.entries) ? data.entries.slice(0, MAX_PUSH_BATCH) : [];
  if(!entries.length){
    throw new https.HttpsError('invalid-argument', 'entries is required.');
  }

  var groups = {};
  var order = [];
  entries.forEach(function(entry){
    var collection = cleanText(entry && entry.collection, 64);
    if(!collection) return;
    if(!groups[collection]){ groups[collection] = []; order.push(collection); }
    groups[collection].push(entry);
  });
  if(!order.length) throw new https.HttpsError('invalid-argument', 'no valid entries.');

  return verifyServerAuth(data).then(function(record){
    var serverRef = 'offline_servers/'+record.schoolId;

    function processGroup(collection){
      return database().ref(serverRef+'/processed').once('value').then(function(pSnap){
        var processedList = Object.keys(pSnap.val() || {});
        return database().ref('schools/'+record.schoolId+'/'+collection).once('value').then(function(cSnap){
          var result = offlineSync.applyPushBatch(collection, cSnap.val(), groups[collection], processedList);
          var writes = {};
          var prune = [];
          if(result.changed){
            writes['schools/'+record.schoolId+'/'+collection] = result.next;
          }
          Object.keys(result.markers).forEach(function(intentId){
            writes[serverRef+'/processed/'+intentId] = result.markers[intentId];
          });
          /* Cap the idempotency ledger: drop the oldest entries beyond the cap. */
          if(processedList.length + Object.keys(result.markers).length > PROCESSED_CAP){
            var dated = processedList.map(function(id){
              return {id:id, at:(pSnap.val() || {})[id] && (pSnap.val() || {})[id].at || ''};
            }).sort(function(a, b){ return a.at < b.at ? -1 : (a.at > b.at ? 1 : 0); });
            var excess = dated.length + Object.keys(result.markers).length - PROCESSED_CAP;
            prune = dated.slice(0, Math.max(0, excess)).map(function(row){ return row.id; });
          }
          prune.forEach(function(id){
            if(!result.markers[id]) writes[serverRef+'/processed/'+id] = null;
          });
          writes[serverRef+'/lastSyncAt'] = new Date().toISOString();
          return database().ref().update(writes).then(function(){
            return {
              collection:collection,
              applied:result.applied,
              skipped:result.skipped,
              rejected:result.rejected
            };
          });
        });
      });
    }

    function processNext(index, out){
      if(index >= order.length) return Promise.resolve(out);
      return processGroup(order[index]).then(function(result){
        out[order[index]] = result;
        return processNext(index + 1, out);
      });
    }

    return processNext(0, {}).then(function(perCollection){
      var applied = [], skipped = [], rejected = [];
      order.forEach(function(collection){
        (perCollection[collection].applied || []).forEach(function(r){ applied.push(r); });
        (perCollection[collection].skipped || []).forEach(function(r){ skipped.push(r); });
        (perCollection[collection].rejected || []).forEach(function(r){ rejected.push(r); });
      });
      return {ok:true, schoolId:record.schoolId, applied:applied, skipped:skipped, rejected:rejected};
    });
  }).catch(function(error){
    if(error instanceof https.HttpsError) throw error;
    throw new https.HttpsError('internal', 'Offline sync push could not be completed.');
  });
});

var MAX_PULL_COLLECTIONS = 40;

exports.offlineSyncPull = https.onCall({maxInstances:5, timeoutSeconds:60}, function(request){
  var data = callableData(request);
  var collections = stringList(data.collections, MAX_PULL_COLLECTIONS, 64);
  return verifyServerAuth(data).then(function(record){
    function readNext(index, out){
      if(index >= collections.length) return Promise.resolve(out);
      var key = collections[index];
      return database().ref('schools/'+record.schoolId+'/'+key).once('value').then(function(snap){
        var val = snap.val();
        out[key] = (val === null || val === undefined) ? [] : offlineSync.toArray(val);
        return readNext(index + 1, out);
      });
    }
    return readNext(0, {}).then(function(collectionsOut){
      database().ref('offline_servers/'+record.schoolId+'/lastPullAt')
        .set(new Date().toISOString());
      return {ok:true, schoolId:record.schoolId, collections: collectionsOut};
    });
  }).catch(function(error){
    if(error instanceof https.HttpsError) throw error;
    throw new https.HttpsError('internal', 'Offline sync pull could not be completed.');
  });
});


// ── RESULT EMAIL DELIVERY (mail_queue → provider) ─────────────────
// Client pushes schools/{schoolId}/mail_queue/{pushId} {to,subject,…}.
// The function sends one transactional email per entry, marks it sent,
// and appends an email_log row. Idempotent: a pushId already marked
// sent/failed is skipped. A missing/invalid email is marked failed
// (no retry). A transient provider error keeps the entry for retry
// (the next write to the same pushId will not re-trigger, so the client
// should not delete failed entries; an operator retries via resend).

function gateEmailAccess(request, data, schoolId){
  // Same dual-mode gate as gateway secrets: Firebase Auth claims or legacy PIN
  return gateSchoolAccess(request, data, schoolId);
}

exports.storeEmailSecret = https.onCall({maxInstances:5}, function(request){
  var data = callableData(request);
  var schoolId = cleanText(data.schoolId, 160);
  var apiKey = data.apiKey === undefined || data.apiKey === null ? '' : String(data.apiKey);
  var action = cleanText(data.action, 16).toLowerCase();
  if(!schoolId) throw new https.HttpsError('invalid-argument','schoolId is required.');
  if(action !== 'set' && action !== 'revoke') throw new https.HttpsError('invalid-argument','action must be set or revoke.');
  if(action === 'set' && (!apiKey || apiKey.length < 10 || apiKey.length > 2000)){
    throw new https.HttpsError('invalid-argument','A valid provider API key is required.');
  }
  return gateEmailAccess(request, data, schoolId).then(function(mode){
    var op = action === 'set' ? email.createEmailSecret(schoolId, apiKey) : email.revokeEmailSecret(schoolId);
    var stamp = new Date().toISOString();
    return op.then(function(){
      return database().ref('schools/'+schoolId+'/email_config').update({
        hasApiKey: action === 'set',
        provider: cleanText((data.provider||'resend'), 20).toLowerCase() || 'resend',
        updatedAt: stamp,
        updatedBy: mode
      });
    }).then(function(){
      return database().ref('schools/'+schoolId+'/audit_log').push({
        id:'email-secret-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,8),
        action: action === 'set' ? 'Email provider key configured' : 'Email provider key revoked',
        type:'email_settings',
        details:'Email provider key '+(action==='set'?'configured':'revoked')+' · stored in Secret Manager as '+email.emailSecretName(schoolId),
        timestamp: stamp, date: stamp.slice(0,10), user: 'Admin ('+mode+')'
      });
    }).then(function(){ return {ok:true, action:action}; });
  }).catch(function(e){
    if(e instanceof https.HttpsError) throw e;
    throw new https.HttpsError('internal','The email key could not be saved.');
  });
});

exports.updateEmailConfig = https.onCall({maxInstances:5}, function(request){
  var data = callableData(request);
  var schoolId = cleanText(data.schoolId, 160);
  if(!schoolId) throw new https.HttpsError('invalid-argument','schoolId is required.');
  return gateEmailAccess(request, data, schoolId).then(function(mode){
    var cfg = {};
    if(data.from !== undefined) {
      var from = String(data.from||'').trim().slice(0,200);
      if(from && !email.isValidFromAddress(from)) throw new https.HttpsError('invalid-argument','From address is not a valid email.');
      cfg.from = from;
    }
    if(data.provider !== undefined) {
      var p = String(data.provider||'').toLowerCase().trim();
      if(p && p!=='resend' && p!=='sendgrid') throw new https.HttpsError('invalid-argument','provider must be resend or sendgrid.');
      cfg.provider = p || 'resend';
    }
    if(data.replyTo !== undefined) {
      var rt = String(data.replyTo||'').trim().slice(0,320);
      if(rt && !email.isValidEmail(rt)) throw new https.HttpsError('invalid-argument','replyTo must be a valid email.');
      cfg.replyTo = rt;
    }
    cfg.updatedAt = new Date().toISOString();
    cfg.updatedBy = mode;
    return database().ref('schools/'+schoolId+'/email_config').update(cfg).then(function(){
      return {ok:true, config:cfg};
    });
  });
});

exports.sendResultEmail = dbV2.onValueCreated({
  ref: 'schools/{schoolId}/mail_queue/{pushId}',
  region: 'europe-west1',
  maxInstances: 10,
  memory: '256MiB'
}, async function(event){
  var schoolId = event.params.schoolId;
  var pushId = event.params.pushId;
  var snap = event.data;
  if(!snap) return null;
  var entry = snap.val() || {};
  // Idempotency: already processed
  if(entry.sentAt || entry.failedAt || entry.status === 'sent' || entry.status === 'failed') return null;

  var to = cleanText(entry.to, 320);
  var subject = cleanText(entry.subject, 500);
  var studentId = cleanText(entry.studentId, 64);
  var studentName = cleanText(entry.studentName || entry.student || '', 160);
  var portalLink = String(entry.portalLink || entry.resultsLink || '').trim().slice(0, 2000);
  var resultsLink = String(entry.resultsLink || portalLink).trim().slice(0, 2000);
  var cls = cleanText(entry.class || entry.className || '', 64);
  var reg = cleanText(entry.reg || '', 64);
  var term = cleanText(entry.term || '', 64);
  var sess = cleanText(entry.session || '', 64);

  if(!email.isValidEmail(to)){
    await database().ref('schools/'+schoolId+'/mail_queue/'+pushId).update({
      status:'failed', failedAt: new Date().toISOString(), error:'invalid-recipient-email'
    });
    return null;
  }
  if(!subject){
    await database().ref('schools/'+schoolId+'/mail_queue/'+pushId).update({
      status:'failed', failedAt: new Date().toISOString(), error:'missing-subject'
    });
    return null;
  }

  // Fetch school context for branded email
  var infoSnap = await database().ref('schools/'+schoolId+'/info').once('value');
  var info = infoSnap.val() || {};
  // Fallback: try public info shape or bare school node
  if(!info.name){
    var alt = await database().ref('schools/'+schoolId).once('value').then(function(s){ var v=s.val()||{}; return v.info || v; });
    if(alt && alt.name) info = alt;
  }
  var cfgSnap = await database().ref('schools/'+schoolId+'/email_config').once('value');
  var emailCfg = cfgSnap.val() || {};
  var provider = email.resolveProvider(emailCfg);
  var apiKey = '';
  try { apiKey = await email.resolveApiKey(schoolId, provider); } catch(e){
    await database().ref('schools/'+schoolId+'/mail_queue/'+pushId).update({
      status:'failed', failedAt: new Date().toISOString(), error:'secret-access-failed: '+(e.message||'unknown')
    });
    return null;
  }
  if(!apiKey){
    // No key configured — mark as queued (operator must configure)
    await database().ref('schools/'+schoolId+'/mail_queue/'+pushId).update({
      status:'queued', queuedAt: new Date().toISOString(), error:'email-provider-not-configured: set RESEND_API_KEY or per-school secret '+email.emailSecretName(schoolId)
    });
    return null;
  }

  var schoolName = info.name || info.schoolName || 'School';
  var schoolAddress = info.address || '';
  var schoolPhone = info.phone || '';
  var schoolEmail = info.email || emailCfg.replyTo || '';
  var logoUrl = info.logoUrl || info.logo || '';
  // Prefer entry's term/session, fall back to school info
  if(!term) term = cleanText(info.term || 'Term', 64);
  if(!sess) sess = cleanText(info.session || '', 64);

  var html = email.buildResultHtml({
    studentName: studentName || 'Student',
    className: cls, reg: reg, term: term, session: sess,
    schoolName: schoolName, schoolAddress: schoolAddress,
    schoolPhone: schoolPhone, schoolEmail: schoolEmail,
    portalLink: portalLink, resultsLink: resultsLink, logoUrl: logoUrl
  });
  var text = entry.body ? String(entry.body) : email.buildResultText({
    studentName: studentName || 'Student', className: cls, reg: reg,
    term: term, session: sess, schoolName: schoolName,
    schoolPhone: schoolPhone, schoolEmail: schoolEmail,
    portalLink: portalLink, resultsLink: resultsLink
  });
  var from = email.defaultFrom({name: schoolName, schoolId: schoolId, address: schoolAddress, phone: schoolPhone, email: schoolEmail, term: term, session: sess}, emailCfg);
  var replyTo = cleanText(emailCfg.replyTo || schoolEmail, 320);

  try {
    var result = await email.sendEmail({provider: provider, to: to, subject: subject, html: html, text: text, from: from, replyTo: replyTo, apiKey: apiKey});
    var now = new Date().toISOString();
    await database().ref('schools/'+schoolId+'/mail_queue/'+pushId).update({
      status:'sent', sentAt: now, provider: provider, providerId: result.id || '', from: from
    });
    // Append to email_log for the admin timeline
    await database().ref('schools/'+schoolId+'/email_log').push({
      at: now, pushId: pushId, to: to, subject: subject,
      studentId: studentId, studentName: studentName, class: cls, reg: reg,
      term: term, session: sess, portalLink: portalLink, resultsLink: resultsLink,
      provider: provider, providerId: result.id || '', from: from
    });
    return null;
  } catch(err){
    var msg = String(err && err.message || 'send-failed').slice(0, 500);
    var isTransient = /rate limit|timeout|503|502|429|fetch failed|ETIMEDOUT|ECONN/i.test(msg);
    await database().ref('schools/'+schoolId+'/mail_queue/'+pushId).update({
      status: isTransient ? 'retry' : 'failed',
      failedAt: new Date().toISOString(),
      error: msg,
      provider: provider
    });
    // Throw for transient so Functions retries (v2 database triggers retry on throw)
    if(isTransient) throw err;
    return null;
  }
});


// Exported only for focused emulator/integration tests; deployment exports
// are the functions above.
exports._private = {
  runVerification:runVerification,
  providerVerification:providerVerification,
  gateSchoolAccess:gateSchoolAccess,
  timingSafeTextEqual:timingSafeTextEqual,
  sha256:sha256,
  secretstore:secretstore,
  offlineSync:offlineSync,
  email:email
};

/* ── Staff email logins (optional layer) ─────────────────────────
   The primary sign-in for every school remains school ID + generated
   code. These callables back the OPTIONAL staff email/password layer
   a school may enable in settings. Roles are stamped into claims at
   creation from the staff record's title, mirroring the client-side
   staff-title mapping in rsms-firebase.js. */

var STAFF_TITLE_ROLES = [
  [/^admin(\s*staff)?$/i, ['admin']],
  [/^principal$/i, ['admin', 'principal']],
  [/^vice\s*principal/i, ['vp']],
  [/^head\s*of\s*department|^hod\b/i, ['hod']],
  [/^bursar/i, ['bursar']],
  [/^class\s*teacher/i, ['classteacher', 'teacher']],
  [/^(subject\s*)?teacher$/i, ['teacher']],
  [/^head\s*(mistress|master|teacher)/i, ['principal']],
  /* Titles that schools actually type and that used to map to NOTHING, so a
     staff member whose login was otherwise correct was told their title
     "does not carry a portal login". They are mappings, not access grants:
     the caller still has to match an active staff record of that school. */
  [/^(form|class)\s*(master|mistress)/i, ['teacher']],   // Form Master / Class Mistress
  [/^(subject\s*)?tutor$/i, ['teacher']],
  [/^(teaching\s*)?staff$/i, ['teacher']],
  [/^(asst\.?|assistant)\s*(head|teacher|master|mistress)/i, ['teacher']],
  [/^(acct|account|accounts|accountant)/i, ['bursar']],
  [/^secretary$/i, ['admin']]                            // school office secretary
];

function staffRolesForTitle(title){
  var t = cleanText(title, 80);
  var out = [];
  STAFF_TITLE_ROLES.forEach(function(rule){
    if(rule[0].test(t)) rule[1].forEach(function(r){ if(out.indexOf(r) < 0) out.push(r); });
  });
  return out;
}

var LOGIN_EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function validLoginPassword(pw){
  return typeof pw === 'string' && pw.length >= 10 && /[a-zA-Z]/.test(pw) && /[0-9]/.test(pw);
}

/* Dual gate for staff-login management: claims path accepts admin (or
   superadmin) cross-checked against the users registry; the legacy PIN
   path accepts the school's admin, principal or bursar PIN. */
function gateStaffAccess(request, data, schoolId){
  var auth = request && request.auth;
  if(auth && auth.uid){
    var token = auth.token || {};
    var roleMap = token.roleMap || {};
    var schoolMap = token.schoolIds || {};
    var ok = roleMap.superadmin === true ||
      (roleMap.admin === true && schoolMap[schoolId] === true);
    if(!ok){
      throw new https.HttpsError('permission-denied', 'permission-denied');
    }
    return database().ref('users/' + auth.uid).once('value').then(function(snapshot){
      var reg = snapshot.val() || {};
      var regRoles = reg.roleMap || {};
      var regSchools = reg.schoolIds || {};
      var regOk = regRoles.superadmin === true ||
        (regRoles.admin === true && regSchools[schoolId] === true);
      if(!regOk){
        throw new https.HttpsError('permission-denied', 'permission-denied');
      }
      return 'claims';
    });
  }
  var pin = cleanText(data && data.pin, 64);
  if(!pin){
    throw new https.HttpsError('permission-denied', 'permission-denied');
  }
  return database().ref('schools/' + schoolId + '/portal_pins').once('value').then(function(snapshot){
    var pins = snapshot.val() || {};
    var okPin = ['admin', 'principal', 'bursar'].some(function(k){
      var expected = String(pins[k] || '');
      return expected && timingSafeTextEqual(expected, pin);
    });
    if(!okPin){
      throw new https.HttpsError('permission-denied', 'permission-denied');
    }
    return 'pin';
  });
}

function staffLoginEnabled(schoolId){
  return database().ref('schools/' + schoolId + '/settings/staffEmailLogins').once('value')
    .then(function(snapshot){
      if(snapshot.val() !== true){
        throw new https.HttpsError('failed-precondition',
          'Staff email logins are not enabled for this school.');
      }
      return true;
    });
}

function findStaffByEmail(schoolId, email){
  return database().ref('schools/' + schoolId + '/staff').once('value').then(function(snapshot){
    var rows = snapshot.val() || [];
    var target = null, targetKey = null;
    Object.keys(rows).forEach(function(key){
      var row = rows[key];
      if(!row || typeof row !== 'object') return;
      var login = cleanText(row.loginEmail || row.email, 200).toLowerCase();
      var bare = cleanText(row.email, 200).toLowerCase();
      if(login === email || bare === email){
        if(target){
          throw new https.HttpsError('invalid-argument',
            'More than one staff record carries this address.');
        }
        target = row; targetKey = key;
      }
    });
    if(!target){
      throw new https.HttpsError('not-found', 'No staff record carries this address.');
    }
    return { staff: target, key: targetKey };
  });
}

function resolveStaffTarget(schoolId, email, name, staffKey){
  return database().ref('schools/' + schoolId + '/staff').once('value').then(function(snapshot){
    var rows = snapshot.val() || [];
    var wantedName = cleanText(name, 160).toLowerCase();
    if(staffKey !== undefined && staffKey !== null && String(staffKey).length){
      var keyed = rows[String(staffKey)];
      if(keyed && typeof keyed === 'object' && (!wantedName || cleanText(keyed.name, 160).toLowerCase() === wantedName)){
        return { staff: keyed, key: String(staffKey) };
      }
    }
    var target = null, targetKey = null;
    Object.keys(rows).forEach(function(key){
      var row = rows[key];
      if(!row || typeof row !== 'object') return;
      var login = cleanText(row.loginEmail || row.email, 200).toLowerCase();
      var bare = cleanText(row.email, 200).toLowerCase();
      if(login === email || bare === email){
        if(target){
          throw new https.HttpsError('invalid-argument',
            'More than one staff record carries this address.');
        }
        target = row; targetKey = key;
      }
    });
    if(!target){
      throw new https.HttpsError('not-found', 'No staff record carries this address.');
    }
    return { staff: target, key: targetKey };
  });
}

function stampStaffClaims(uid, roles, schoolId){
  var roleMap = {};
  roles.forEach(function(r){ roleMap[r] = true; });
  var schoolMap = {};
  schoolMap[schoolId] = true;
  // The strict database rules double-check the token claims against the
  // users/$uid record; staff email logins must mirror there too, or every
  // schools/<sid> read and write is denied for them (the gateway login
  // already mirrors, which is why PIN sessions worked and email ones did not).
  return database().ref('users/' + uid).update({
    roleMap: roleMap,
    schoolIds: schoolMap,
    updatedAt: new Date().toISOString()
  }).then(function(){
    return admin.auth().setCustomUserClaims(uid, {
      roles: roles, roleMap: roleMap, schoolIds: schoolMap
    });
  });
}

function auditStaffLogin(schoolId, action, mode, detail){
  try{
    database().ref('schools/' + schoolId + '/audit_log').push({
      action: action, by: mode, at: new Date().toISOString(), detail: detail || ''
    });
  }catch(e){}
}

// ── GATEWAY PIN VERIFICATION ────────────────────────────────
// The login gateway used to compare PINs inside the browser, which forced the
// database to serve portal_pins to unauthenticated clients. This moves the
// comparison behind a callable: the client sends school, role and PIN, the
// server checks it and hands back a one-hour custom token carrying the school
// and role claims the strict database rules expect.
exports.verifyGatewayPin = https.onCall({maxInstances: 10}, function(request){
  var data = callableData(request);
  var schoolId = cleanText(data.schoolId, 160);
  var role = cleanText(data.role, 40).toLowerCase();
  var pin = typeof data.pin === 'string' ? data.pin : '';
  var staffKey = cleanText(data.staffKey, 160);
  if(!schoolId || !role || !pin){
    throw new https.HttpsError('invalid-argument',
      'schoolId, role and pin are required.');
  }
  if(pin.length > 64){
    throw new https.HttpsError('invalid-argument', 'That PIN is too long.');
  }
  var attemptsRef = database().ref('schools/' + schoolId + '/gateway_attempts/' + role);
  return attemptsRef.once('value').then(function(aSnap){
    var att = aSnap.val() || {};
    var now = Date.now();
    var windowStart = Number(att.firstAt) || 0;
    var count = Number(att.count) || 0;
    if(windowStart && now - windowStart > 15 * 60 * 1000){ count = 0; windowStart = 0; }
    if(count >= 10){
      throw new https.HttpsError('resource-exhausted',
        'Too many failed attempts. Wait a few minutes and try again.');
    }
    return database().ref('schools/' + schoolId + '/portal_pins').once('value').then(function(pSnap){
      var pins = pSnap.val() || {};
      var expected = cleanText(pins[role], 64);
      // The HM is the head of the primary section; until a school sets a
      // dedicated HM pin, the head (principal) pin unlocks the HM portal.
      if(!expected && role === 'hm') expected = cleanText(pins.principal, 64);
      var staffPin = '';
      var staffRec = null;
      var staffLoad = staffKey
        ? database().ref('schools/' + schoolId + '/staff/' + staffKey).once('value').then(function(sSnap){
            staffRec = sSnap.val() || null;
            if(staffRec && typeof staffRec === 'object') staffPin = cleanText(staffRec.pin, 64);
            return true;
          }).catch(function(){ return true; })
        : Promise.resolve(true);
      return staffLoad.then(function(){
        var ok = false;
        try{
          if(expected && timingSafeTextEqual(expected, pin)) ok = true;
          else if(staffPin && timingSafeTextEqual(staffPin, pin)) ok = true;
        }catch(e){ ok = false; }
        if(!ok){
          attemptsRef.set({ count: count + 1, firstAt: windowStart || now, lastAt: now }).catch(function(){});
          try{
            database().ref('schools/' + schoolId + '/audit_log').push({
              action: 'gateway_login_failed', by: 'pin', at: new Date().toISOString(),
              detail: role + (staffKey ? '/' + staffKey : '')
            });
          }catch(e2){}
          throw new https.HttpsError('permission-denied', 'Incorrect PIN. Try again.');
        }
        attemptsRef.remove().catch(function(){});
        var roleMap = {}; roleMap[role] = true;
        var schoolMap = {}; schoolMap[schoolId] = true;
        var claims = {
          gateway: true, roles: [role], roleMap: roleMap, schoolIds: schoolMap,
          schoolId: schoolId, role: role
        };
        if(staffKey) claims.staffKey = staffKey;
        if(staffRec){
          if(staffRec.name) claims.staffName = cleanText(staffRec.name, 160);
          var mc = staffRec.myClass || staffRec.class;
          if(mc) claims.myClass = cleanText(mc, 80);
          var sj = staffRec.subjects || staffRec.subject;
          if(sj) claims.subjects = cleanText(sj, 400);
        }
        try{
          database().ref('schools/' + schoolId + '/audit_log').push({
            action: 'gateway_login', by: 'pin', at: new Date().toISOString(),
            detail: role + (staffKey ? '/' + staffKey : '')
          });
        }catch(e3){}
        var uid = ('gw-' + schoolId + '-' + role + (staffKey ? '-' + staffKey : ''))
          .toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 120);
        // The strict database rules double-check the token claims against the
        // users/$uid record; mirror the claims there before minting so gateway
        // sessions pass both halves of the check.
        return database().ref('users/' + uid).update({
          roleMap: roleMap,
          schoolIds: schoolMap,
          gateway: true,
          updatedAt: new Date().toISOString()
        }).then(function(){
          return admin.auth().createCustomToken(uid, claims);
        }).then(function(token){ return { ok: true, token: token, role: role }; });
      });
    });
  }).catch(function(error){
    if(error instanceof https.HttpsError) throw error;
    throw new https.HttpsError('internal', 'Sign-in could not be completed. Try again.');
  });
});

// ── SUPERADMIN PASSWORD VERIFICATION ────────────────────────
// ── GATEWAY IDENTITY LIST ───────────────────────────────────
// The login's identity step ("Which Class Teacher are you?") used to read
// schools/$schoolId/staff straight from the database while the visitor is
// still signed out. The strict rules deny that read (they must: a staff
// record carries contacts, pay and portal state), so a device without a
// cached list showed "No staff found", and teachers who continued without
// picking a name reached the portal with no class attached — their remarks
// saved locally but the forward to the HOD refused with "Class not set".
// This callable serves ONLY the fields the picker needs: id, name and the
// class assignment. No emails, phones, pay or portal state leave the box.
exports.gatewayIdentityList = https.onCall({maxInstances: 10}, function(request){
  var data = callableData(request);
  var schoolId = cleanText(data.schoolId, 160);
  var role = cleanText(data.role, 40).toLowerCase();
  if(!schoolId || !role){
    throw new https.HttpsError('invalid-argument', 'schoolId and role are required.');
  }
  if(['classteacher','teacher','student','parent'].indexOf(role) < 0){
    throw new https.HttpsError('invalid-argument', 'That role has no identity picker.');
  }
  var wantStaff = (role === 'classteacher' || role === 'teacher');
  var base = 'schools/' + schoolId + (wantStaff ? '/staff' : '/students');
  return database().ref(base).once('value').then(function(snap){
    var rows = snap.val() || {};
    var items = [];
    Object.keys(rows).forEach(function(key){
      var rec = rows[key];
      if(!rec || typeof rec !== 'object') return;
      var r = String(rec.role || '').toLowerCase();
      if(role === 'classteacher' && !(r.indexOf('class teacher') > -1 || r.indexOf('classteacher') > -1)) return;
      if(role === 'teacher' && !(r.indexOf('teacher') > -1 || r.indexOf('subject') > -1)) return;
      var name = cleanText(rec.name || ((rec.surname || '') + ' ' + (rec.firstname || '')), 120);
      if(!name) return;
      var item = { id: String(key).slice(0, 120), name: name };
      var mc = rec.myClass || rec.class;
      if(mc) item.myClass = cleanText(mc, 80);
      if(!wantStaff){
        if(rec.class) item.class = cleanText(rec.class, 80);
        if(rec.reg) item.reg = cleanText(rec.reg, 60);
      }
      if(items.length < 800) items.push(item);
    });
    return { ok: true, role: role, items: items };
  }).catch(function(){
    throw new https.HttpsError('internal', 'The identity list could not be read. Try again.');
  });
});

// The superadmin panel and the Control Centre used to read
// config/superadmin_hash straight from the database and compare it in the
// browser. The strict database rules now keep config/* superadmin-only,
// which is the right call for a hash that would otherwise be an offline
// brute-force target, but it also locked both login screens out. This
// callable does the compare server-side and only ever answers ok or not-ok,
// so the hash never leaves the box.

// ── STAFF EMAIL LOGIN MIRROR ────────────────────────────────
// A staff email login signs in through Firebase Auth, but the strict database
// rules accept a schools/<sid> read or write only when BOTH the token claims
// AND the users/$uid mirror say so. The gateway (PIN) login mirrors before it
// mints; an email login had no such step, so subject teachers signed in fine
// and then hit "permission denied" on every read and write. This callable is
// called right after the sign-in: it proves the caller is that school's own
// active staff (their verified auth email must match the staff record) and
// re-stamps the claims plus the mirror, self-repairing the account.
exports.ensureStaffMirror = https.onCall({maxInstances: 10}, function(request){
  var data = callableData(request);
  var schoolId = cleanText(data.schoolId, 160);
  if(!schoolId){
    throw new https.HttpsError('invalid-argument', 'schoolId is required.');
  }
  var auth = request.auth;
  var email = cleanText(auth && auth.token && auth.token.email, 320).toLowerCase();
  if(!email){
    throw new https.HttpsError('unauthenticated', 'Sign in first.');
  }
  return database().ref('schools/' + schoolId + '/staff').once('value').then(function(snap){
    var rows = snap.val() || {};
    var found = null;
    var foundKey = '';
    var inactiveMatch = false;
    var emailMatchNoActive = false;
    Object.keys(rows).forEach(function(key){
      var rec = rows[key];
      if(!rec || typeof rec !== 'object') return;
      var recEmail = (cleanText(rec.loginEmail, 320) || cleanText(rec.email, 320)).toLowerCase();
      if(recEmail !== email) return;
      // Remember a record that matched on email but was switched off, so the
      // teacher is told "your login is disabled" rather than a generic error.
      if(rec.loginActive === false){ inactiveMatch = true; return; }
      if(found) return;
      found = rec;
      foundKey = key;
    });

    if(!found){
      /* Every branch below used to collapse into one unhelpful message, which
         is why "teachers cannot log in" was undiagnosable: the client could not
         tell a disabled account from a missing one from a typo'd address. Each
         case now names exactly what an admin has to fix, and is written to the
         school's audit log so it can be read after the fact. */
      var reason, message;
      if(inactiveMatch){
        reason = 'login-disabled';
        message = 'This staff login has been switched off. Ask your school admin to re-enable it.';
      }else{
        reason = 'no-staff-record';
        message = 'No staff record of this school uses the email ' + email +
          '. Check the exact address with your school admin.';
      }
      auditStaffLogin(schoolId, 'staff_mirror_failed', 'email', reason + ' ' + email);
      throw new https.HttpsError('permission-denied', message);
    }

    var roles = staffRolesForTitle(found.role);
    if(!roles.length){
      auditStaffLogin(schoolId, 'staff_mirror_failed', 'email',
        'title-unmapped "' + cleanText(found.role, 80) + '" ' + email);
      throw new https.HttpsError('failed-precondition',
        'Your staff title "' + cleanText(found.role, 80) +
        '" is not mapped to a portal. Ask your school admin to set it to Teacher, Class Teacher, HOD, Bursar, VP, Principal or Admin.');
    }

    var uid = cleanText(found.authUid, 128) || (auth.uid || '');
    if(!uid){
      auditStaffLogin(schoolId, 'staff_mirror_failed', 'email', 'no-account ' + email);
      throw new https.HttpsError('failed-precondition',
        'This staff record is not linked to a sign-in account yet. Ask your school admin to issue the login from the staff list.');
    }

    return stampStaffClaims(uid, roles, schoolId).then(function(){
      auditStaffLogin(schoolId, 'staff_mirror_repaired', 'email',
        roles.join('+') + ' ' + email);
      return { ok: true, uid: uid, roles: roles };
    });
  }).catch(function(error){
    if(error instanceof https.HttpsError) throw error;
    throw new https.HttpsError('internal', 'Login could not be prepared. Try again.');
  });
});

exports.verifySuperadminPassword = https.onCall({maxInstances: 10}, function(request){
  var data = callableData(request);
  var pw = typeof data.password === 'string' ? data.password : '';
  if(!pw){
    throw new https.HttpsError('invalid-argument', 'password is required.');
  }
  if(pw.length > 128){
    throw new https.HttpsError('invalid-argument', 'That password is too long.');
  }
  var attemptsRef = database().ref('superadmin_attempts');
  return attemptsRef.once('value').then(function(aSnap){
    var att = aSnap.val() || {};
    var now = Date.now();
    var windowStart = Number(att.firstAt) || 0;
    var count = Number(att.count) || 0;
    if(windowStart && now - windowStart > 15 * 60 * 1000){ count = 0; windowStart = 0; }
    if(count >= 10){
      throw new https.HttpsError('resource-exhausted',
        'Too many failed attempts. Wait a few minutes and try again.');
    }
    return database().ref('config/superadmin_hash').once('value').then(function(hSnap){
      var stored = cleanText(hSnap.val(), 128);
      var ok = false;
      try{ if(stored && timingSafeTextEqual(stored, sha256(pw))) ok = true; }catch(e){ ok = false; }
      if(!ok){
        attemptsRef.set({ count: count + 1, firstAt: windowStart || now, lastAt: now }).catch(function(){});
        try{
          database().ref('audit_log').push({
            action: 'superadmin_login_failed', by: 'callable', at: new Date().toISOString()
          });
        }catch(e2){}
        throw new https.HttpsError('permission-denied', 'Incorrect password.');
      }
      attemptsRef.remove().catch(function(){});
      try{
        database().ref('audit_log').push({
          action: 'superadmin_login', by: 'callable', at: new Date().toISOString()
        });
      }catch(e3){}
      return { ok: true };
    });
  }).catch(function(error){
    if(error instanceof https.HttpsError) throw error;
    throw new https.HttpsError('internal', 'Sign-in could not be completed. Try again.');
  });
});

exports.createStaffAccount = https.onCall({maxInstances: 10}, function(request){
  var data = callableData(request);
  var schoolId = cleanText(data.schoolId, 160);
  var email = cleanText(data.email, 320).toLowerCase();
  var password = typeof data.password === 'string' ? data.password : '';
  var name = cleanText(data.name, 160);
  if(!schoolId || !email || !LOGIN_EMAIL_RE.test(email) || !name){
    throw new https.HttpsError('invalid-argument',
      'schoolId, a valid email and the staff name are required.');
  }
  if(!validLoginPassword(password)){
    throw new https.HttpsError('invalid-argument',
      'Password must be at least 10 characters with letters and numbers.');
  }
  return gateStaffAccess(request, data, schoolId).then(function(mode){
    return staffLoginEnabled(schoolId).then(function(){
      return resolveStaffTarget(schoolId, email, name, data.staffKey);
    }).then(function(found){
      var roles = staffRolesForTitle(found.staff.role);
      if(!roles.length){
        throw new https.HttpsError('failed-precondition',
          'This staff title does not carry a portal login.');
      }
      var finishLogin = function(uid, created){
        return stampStaffClaims(uid, roles, schoolId).then(function(){
          var at = new Date().toISOString();
          var updates = {};
          updates['schools/' + schoolId + '/staff/' + found.key + '/loginEmail'] = email;
          updates['schools/' + schoolId + '/staff/' + found.key + '/authUid'] = uid;
          updates['schools/' + schoolId + '/staff/' + found.key + '/loginActive'] = true;
          updates['schools/' + schoolId + '/staff/' + found.key + '/loginCreatedAt'] = at;
          return database().ref().update(updates).then(function(){
            auditStaffLogin(schoolId, created ? 'staff_login_created' : 'staff_login_reset', mode, email);
            return { ok: true, uid: uid };
          });
        });
      };
      return admin.auth().getUserByEmail(email).then(function(existing){
        var claims = existing.customClaims || {};
        if(claims.schoolId && claims.schoolId !== schoolId){
          throw new https.HttpsError('already-exists',
            'A login with this address already exists for another school.');
        }
        return admin.auth().updateUser(existing.uid, { password: password, displayName: name })
          .then(function(){ return finishLogin(existing.uid, false); });
      }).catch(function(err){
        if(err instanceof https.HttpsError) throw err;
        if(err && err.code === 'auth/user-not-found'){
          return admin.auth().createUser({
            email: email, password: password, displayName: name, emailVerified: false
          }).then(function(user){
            return finishLogin(user.uid, true);
          }).catch(function(err2){
            if(err2 instanceof https.HttpsError) throw err2;
            if(err2 && err2.code === 'auth/email-already-exists'){
              throw new https.HttpsError('already-exists',
                'A login with this address already exists.');
            }
            if(err2 && err2.code === 'auth/invalid-email'){
              throw new https.HttpsError('invalid-argument',
                'The login email was rejected as badly formatted: ' + email + '. Use a plain name form like j.doe@school.rsms.');
            }
            throw new https.HttpsError('internal', 'Account creation failed.');
          });
        }
        throw err;
      });
    });
  }).catch(function(error){
    if(error instanceof https.HttpsError) throw error;
    throw new https.HttpsError('internal', 'Staff login could not be created.');
  });
});

exports.resetStaffPassword = https.onCall({maxInstances: 10}, function(request){
  var data = callableData(request);
  var schoolId = cleanText(data.schoolId, 160);
  var email = cleanText(data.email, 320).toLowerCase();
  var password = typeof data.password === 'string' ? data.password : '';
  if(!schoolId || !email || !validLoginPassword(password)){
    throw new https.HttpsError('invalid-argument',
      'schoolId, email and a valid password are required.');
  }
  return gateStaffAccess(request, data, schoolId).then(function(mode){
    return staffLoginEnabled(schoolId).then(function(){
      return findStaffByEmail(schoolId, email);
    }).then(function(found){
      var uid = cleanText(found.staff.authUid, 128);
      if(uid){
        var resetRoles = staffRolesForTitle(found.staff.role);
        var reset = admin.auth().updateUser(uid, { password: password });
        if(resetRoles.length){
          reset = reset.then(function(){ return stampStaffClaims(uid, resetRoles, schoolId); });
        }
        return reset.then(function(){
          auditStaffLogin(schoolId, 'staff_login_reset', mode, email);
          return { ok: true };
        });
      }
      return admin.auth().getUserByEmail(email).then(function(existing){
        var claims = existing.customClaims || {};
        if(claims.schoolId && claims.schoolId !== schoolId){
          throw new https.HttpsError('failed-precondition',
            'This address belongs to a login of another school.');
        }
        return admin.auth().updateUser(existing.uid, { password: password })
          .then(function(){ return stampStaffClaims(existing.uid, staffRolesForTitle(found.staff.role), schoolId); })
          .then(function(){
            var updates = {};
            updates['schools/' + schoolId + '/staff/' + found.key + '/authUid'] = existing.uid;
            updates['schools/' + schoolId + '/staff/' + found.key + '/loginActive'] = true;
            return database().ref().update(updates);
          })
          .then(function(){
            auditStaffLogin(schoolId, 'staff_login_reset', mode, email);
            return { ok: true };
          });
      }).catch(function(err){
        if(err instanceof https.HttpsError) throw err;
        if(err && err.code === 'auth/user-not-found'){
          throw new https.HttpsError('not-found', 'This staff record has no portal login yet.');
        }
        throw err;
      });
    });
  }).catch(function(error){
    if(error instanceof https.HttpsError) throw error;
    throw new https.HttpsError('internal', 'Password reset could not be completed.');
  });
});

exports.deactivateStaffLogin = https.onCall({maxInstances: 10}, function(request){
  var data = callableData(request);
  var schoolId = cleanText(data.schoolId, 160);
  var email = cleanText(data.email, 320).toLowerCase();
  var disable = data.disable === undefined ? true : !!data.disable;
  if(!schoolId || !email){
    throw new https.HttpsError('invalid-argument', 'schoolId and email are required.');
  }
  return gateStaffAccess(request, data, schoolId).then(function(mode){
    return findStaffByEmail(schoolId, email).then(function(found){
      var uid = cleanText(found.staff.authUid, 128);
      if(!uid){
        throw new https.HttpsError('not-found', 'This staff record has no portal login yet.');
      }
      return admin.auth().updateUser(uid, { disabled: disable }).then(function(){
        return database().ref('schools/' + schoolId + '/staff/' + found.key + '/loginActive')
          .set(!disable).then(function(){
            auditStaffLogin(schoolId, disable ? 'staff_login_disabled' : 'staff_login_enabled', mode, email);
            return { ok: true };
          });
      });
    });
  }).catch(function(error){
    if(error instanceof https.HttpsError) throw error;
    throw new https.HttpsError('internal', 'Login change could not be completed.');
  });
});
