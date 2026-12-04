/* ═══════════════════════════════════════════════════════════════
   RSMS FIREBASE DATA LAYER — v2.1
   Firebase is the SOURCE OF TRUTH.
   localStorage is CACHE ONLY.
   Every read = Firebase first, localStorage fallback.
   Every write = Firebase + school-scoped localStorage cache.
═══════════════════════════════════════════════════════════════ */

/* v3.3.64: the build this file was released with. Portals compare it
   against their own RSMS_APP_VERSION so a browser-cached stale copy of
   this file can never masquerade as the current release. */
window.RSMS_FB_BUILD='3.3.67';

var RSMS_FB = (function(){

  // ── CONFIG ──────────────────────────────────────────────────
  // Firebase config — loaded from rsms-config.js (NEVER hardcode credentials here)
  var CFG = (window.RSMS_CONFIG && window.RSMS_CONFIG.firebase);
  if (!CFG) {
    console.error('RSMS: Firebase config not found. Ensure rsms-config.js is loaded before this file.');
    return {};
  }

  var _db    = null;
  var _ready = false;
  var _sid   = '';       // school ID
  var _initError = '';   // recorded when init() fails, so re-sync can report it
  var _queue = [];       // pending writes while connecting
  var _listeningSid = ''; // school currently attached to RTDB live listeners
  var _listenersForcedFor = ''; // uid whose listeners were force re-attached after auth went live

  // ── KEY HELPERS ─────────────────────────────────────────────
  // School-scoped cache only. The unscoped rsms_<key> space is what let
  // one school's cached lists bleed into another school's portal, so it is
  // written only when no school context exists and purged whenever one does.
  function _lsSet(key, data){
    var json = JSON.stringify(data);
    if(_sid){
      try{ localStorage.setItem('rsms_'+_sid+'_'+key, json); }catch(e){}
      try{ localStorage.removeItem('rsms_'+key); }catch(e){}
    }else{
      try{ localStorage.setItem('rsms_'+key, json); }catch(e){}
    }
  }

  // Cloud nodes that are KEYED MAPS (child IDs as keys), not lists. The sync
  // listeners and warm cache must NOT run Object.values() on these: converting
  // a keyed map to an array breaks every read-back by child key (ct_remarks
  // showed "zero comment saved" / vanished after reload).
  var KEYED_MAPS={ ct_remarks:1, published_results:1, result_blocks:1 };

  // Score key helpers (were missing — caused saveScores crash)
  function _scoreKey(cls, term, sess){
    return 'rsms_scores_'+cls.replace(/\s+/g,'_')+'_'+term.replace(/\s+/g,'_')+'_'+sess.replace('/','_');
  }
  function _scoreScopedKey(cls, term, sess){
    if(!_sid) return _scoreKey(cls,term,sess);
    return 'rsms_'+_sid+'_scores_'+cls.replace(/\s+/g,'_')+'_'+term.replace(/\s+/g,'_')+'_'+sess.replace('/','_');
  }
  function _fbScoreKey(cls, term, sess){
    return cls.replace(/\s+/g,'_')+'_'+term.replace(/\s+/g,'_')+'_'+sess.replace('/','_');
  }

  // ── SESSION REMAP ──────────────────────────────────────────
  // Schools onboarded before the session field existed hold no
  // session value, so every portal silently keyed this term's
  // records to the old hardcoded fallback '2025/2026'. Once the
  // school admin saves the real session (School Settings writes
  // it into schools/<sid>/info), this ONE-TIME move re-keys the
  // device's current-term records to the real session, so Re-sync
  // pushes them where result checking actually looks.
  // Scope guards: only records whose saved session is the old
  // fallback '2025/2026', only First Term (other terms keep their
  // genuine 2025/2026 history), only once per device, originals
  // kept in a backup key, and a key the device already holds for
  // the real session is never overwritten.
  var REMAP_OLD_SESSION = '2025/2026';
  function remapBlobSessions(blob, sess){
    if(!blob || typeof blob!=='object') return blob;
    Object.keys(blob).forEach(function(k){
      var v=blob[k];
      if(v && typeof v==='object' && v.session===REMAP_OLD_SESSION) v.session=sess;
    });
    return blob;
  }
  function remapSessionRecords(){
    if(!_sid) return { moved:0, skipped:0, reason:'no school' };
    var school={}; try{ school=JSON.parse(localStorage.getItem('rsms_school')||'{}'); }catch(e){ school={}; }
    var sess=((school&&school.session)||'').trim();
    if(!sess || sess===REMAP_OLD_SESSION) return { moved:0, skipped:0, reason:'school session not set to a new value' };
    var FLAG='rsms_'+_sid+'_session_remap_done';
    try{ if(localStorage.getItem(FLAG)) return { moved:0, skipped:0, reason:'already done' }; }catch(e){}
    var moved=[], skipped=[];
    var keys=[];
    try{
      for(var i=0;i<localStorage.length;i++){
        var k=localStorage.key(i);
        if(!k) continue;
        if(k.indexOf('scores_')===-1) continue;
        if(k.indexOf('remap_backup')!==-1) continue;
        if(!/_First_Term_2025_2026$/.test(k)) continue;
        var isScoped=k.indexOf('rsms_'+_sid+'_scores_')===0;
        var isLegacy=k.indexOf('rsms_scores_')===0;
        if(!isScoped && !isLegacy) continue;
        keys.push(k);
      }
    }catch(e){ keys=[]; }
    keys.forEach(function(k){
      var raw=null; try{ raw=localStorage.getItem(k); }catch(e){}
      if(!raw) return;
      var blob; try{ blob=JSON.parse(raw); }catch(e){ return; }
      var nk=k.replace(/_2025_2026$/,'_'+sess.replace('/','_'));
      if(nk===k) return;
      var exists=false; try{ exists=localStorage.getItem(nk)!==null; }catch(e){}
      if(exists){ skipped.push(k); return; }
      try{
        var bk='rsms_'+_sid+'_session_remap_backup';
        var b=JSON.parse(localStorage.getItem(bk)||'{}');
        if(!b[k]) b[k]=raw;
        localStorage.setItem(bk, JSON.stringify(b));
      }catch(e){}
      var nb=remapBlobSessions(blob, sess);
      try{ localStorage.setItem(nk, JSON.stringify(nb)); localStorage.removeItem(k); }catch(e){ return; }
      moved.push(nk);
    });
    try{ if(window.RSMSAutoSync && typeof RSMSAutoSync.remapScoresSession==='function') RSMSAutoSync.remapScoresSession(REMAP_OLD_SESSION, sess); }catch(e){}
    try{
      var el=document.getElementById('sc-session');
      if(el && el.value===REMAP_OLD_SESSION){ el.value=sess; if(typeof onScoreClassChange==='function') onScoreClassChange(); }
      var termEl=document.getElementById('sc-term');
      if(termEl && !termEl.value && school.term) termEl.value=school.term;
    }catch(e){}
    try{ localStorage.setItem(FLAG, new Date().toISOString()); }catch(e){}
    if(moved.length && typeof toast==='function'){
      try{ toast('Records moved to the '+sess+' session ('+moved.length+'). Re-sync to push them to the school database.','info'); }catch(e){}
    }
    return { moved:moved.length, skipped:skipped.length, keys:moved };
  }

  // ── AUTOSYNC MODULE (self-contained; unit-testable) ─────────
  // A record that lands on a portal must reach the school database without
  // depending on the network being perfect in that moment. A write that
  // fails (offline, rules denial, auth hiccup) is kept on this device in a
  // durable outbox and retried automatically until the cloud accepts it.
  var RSMSAutoSync = (typeof window!=='undefined') ? (window.RSMSAutoSync = (function(){
    var OB_KEY = 'rsms_outbox';
    var deps = { dbRef:null, onWriteError:null };
    var errored = {};
    function _store(){ try{ return (typeof localStorage!=='undefined') ? localStorage : null; }catch(e){ return null; } }
    function _load(){ var s=_store(); if(!s) return []; try{ var v=JSON.parse(s.getItem(OB_KEY)||'[]'); return (Array.isArray(v)?v:[]); }catch(e){ return []; } }
    function _save(list){ var s=_store(); if(!s) return; try{ s.setItem(OB_KEY, JSON.stringify(list)); }catch(e){} }
    function _emit(name, detail){ try{ if(typeof window!=='undefined' && window.dispatchEvent && typeof CustomEvent!=='undefined') window.dispatchEvent(new CustomEvent(name, {detail:detail||{}})); }catch(e){} }
    function pending(){ return _load().length; }
    function _emitState(){ _emit('rsms:sync-state', {pending:pending()}); }
    function push(path, data){
      if(!path) return false;
      var list=_load(), isNew=true;
      for(var i=0;i<list.length;i++){
        if(list[i].path===path){ list[i].data=data; list[i].at=Date.now(); isNew=false; break; }
      }
      if(isNew) list.push({path:path, data:data, at:Date.now(), tries:0});
      if(list.length>200) list=list.slice(-200);
      _save(list); _emitState();
      return isNew;
    }
    function remove(path){
      var list=_load(), keep=[];
      for(var i=0;i<list.length;i++){ if(list[i].path!==path) keep.push(list[i]); }
      if(keep.length!==list.length){ _save(keep); delete errored[path]; _emitState(); }
    }
    var _flushing=false;
    function flush(){
      if(_flushing) return false;
      if(!deps.dbRef) return false;
      var item=_load()[0];
      if(!item) return false;
      var ref=null;
      try{ ref=deps.dbRef(item.path); }catch(e){ return false; }
      if(!ref || typeof ref.set!=='function') return false;
      _flushing=true;
      ref.set(item.data).then(function(){
        _flushing=false; remove(item.path); flush();
      }).catch(function(e){
        _flushing=false;
        var list=_load();
        for(var i=0;i<list.length;i++){ if(list[i].path===item.path) list[i].tries=(list[i].tries||0)+1; }
        _save(list);
        noteError(item.path, e);
      });
      return true;
    }
    // Surface a write failure once per path per page load: retries stay
    // quiet (the sync chip shows the pending count) so a teacher typing is
    // not bombarded, but the first refusal is always announced.
    function noteError(path, e){
      if(errored[path]){ try{ console.warn('RSMS outbox retry failed ('+path+'):', (e&&e.message)||String(e)); }catch(_e){} return; }
      errored[path]=1;
      if(deps.onWriteError) deps.onWriteError(path, e);
    }
    // LOCAL RECOVERY: push locally-held score records the cloud is missing.
    // Cloud wins on conflicts; nothing already in the database is touched.
    // Returns {writes:[{fbKey,data}],count} without writing anything.
    function recoverLocalScores(schoolId, cloudEntries, extraEntries){
      var s=_store();
      var diag={rsmsKeys:0,scoreKeys:[],otherSid:[]};
      if(!s || !schoolId) return {writes:[],count:0,found:0,diag:diag};
      var cloud=(cloudEntries && typeof cloudEntries==='object' && !Array.isArray(cloudEntries)) ? cloudEntries : {};
      // WIDENED SCAN: a score record may live under this school's id, under
      // no id at all (older builds), or under a different id segment (a
      // session that saved while another school id was on file). All three
      // shapes are found here. Only this school's and legacy shapes are
      // pushed; a different school's id is reported in the result, never
      // pushed, so another school's data can never land in this database.
      var re=new RegExp('^rsms_(.+_)?scores_(.+)$');
      var scoped={}, legacy={}, order=[];
      diag.rsmsKeys=s.length;
      try{
        for(var i=0;i<s.length;i++){
          var k=s.key(i), m=re.exec(k);
          if(!m) continue;
          var fbKey=m[2], mid=m[1]||'';
          if(!fbKey) continue;
          if(diag.scoreKeys.length<4) diag.scoreKeys.push(k.length>48?k.slice(0,48)+'\u2026':k);
          var local=null; try{ local=JSON.parse(s.getItem(k)||'null'); }catch(e){ local=null; }
          if(!local || typeof local!=='object' || Array.isArray(local)) continue;
          if(mid===''){ if(legacy[fbKey]===undefined && scoped[fbKey]===undefined) order.push(fbKey); legacy[fbKey]=local; }
          else if(mid===String(schoolId)+'_'){ if(!scoped[fbKey]) order.push(fbKey); scoped[fbKey]=local; }
          else { if(diag.otherSid.length<3) diag.otherSid.push(k.length>48?k.slice(0,48)+'\u2026':k); }
        }
      }catch(e){}
      // FORCE-CHECK: entries the portal itself is holding right now (the
      // loaded score grid) join the scan even when no matching storage key
      // exists, so data a device is showing can always be checked against
      // the school database. Cloud still wins: only entries the database is
      // missing are pushed, nothing already stored is touched.
      try{
        if(extraEntries && typeof extraEntries==='object' && !Array.isArray(extraEntries)){
          for(var xk in extraEntries){
            if(!Object.prototype.hasOwnProperty.call(extraEntries,xk)) continue;
            if(!xk) continue;
            var x=extraEntries[xk];
            if(!x || typeof x!=='object' || Array.isArray(x)) continue;
            if(scoped[xk]===undefined && legacy[xk]===undefined) order.push(xk);
            var base=Object.assign({}, legacy[xk]||{}, scoped[xk]||{});
            for(var ek in x){ if(Object.prototype.hasOwnProperty.call(x,ek)) base[ek]=x[ek]; }
            scoped[xk]=base; legacy[xk]=undefined;
          }
        }
      }catch(e){}
      var writes=[], count=0, found=0;
      order.forEach(function(fbKey){
        var local = scoped[fbKey] || legacy[fbKey];
        if(!local) return;
        for(var ek in local){ if(Object.prototype.hasOwnProperty.call(local,ek)) found++; }
        var c = (cloud[fbKey] && typeof cloud[fbKey]==='object') ? cloud[fbKey] : null;
        var merged=null, added=0;
        for(var ek2 in local){
          if(!Object.prototype.hasOwnProperty.call(local, ek2)) continue;
          if(!c || !Object.prototype.hasOwnProperty.call(c, ek2)){ if(!merged) merged=Object.assign({}, c||{}); merged[ek2]=local[ek2]; added++; }
        }
        if(added){ writes.push({fbKey:fbKey, data:merged}); count+=added; }
      });
      return {writes:writes, count:count, found:found, diag:diag};
    }
    function init(d){ deps.dbRef=(d && d.dbRef) || null; deps.onWriteError=(d && d.onWriteError) || null; errored={}; }
    // Re-key queued score pushes when the school's session changes:
    // the outbox path and the record payloads follow the real session.
    function remapScoresSession(fromSess, toSess){
      if(!fromSess || !toSess || fromSess===toSess) return 0;
      var fromSeg=fromSess.replace('/','_'), toSeg=toSess.replace('/','_');
      var list=_load(), changed=0;
      list.forEach(function(it){
        if(it && it.path && it.path.indexOf('/score_entries/')!==-1
           && it.path.slice(-fromSeg.length)===fromSeg && it.path.indexOf('_First_Term_')!==-1){
          it.path=it.path.slice(0, it.path.length-fromSeg.length)+toSeg;
          remapBlobSessions(it.data, toSess);
          it.at=Date.now();
          changed++;
        }
      });
      if(changed){
        var out=[], seenKeys={};
        for(var i=list.length-1;i>=0;i--){
          if(seenKeys[list[i].path]) continue; // a remap can collide with an already-queued entry: keep the last write
          seenKeys[list[i].path]=true; out.push(list[i]);
        }
        out.reverse(); _save(out); _emitState();
      }
      return changed;
    }
    return { init:init, push:push, remove:remove, pending:pending, flush:flush, noteError:noteError, recoverLocalScores:recoverLocalScores, remapScoresSession:remapScoresSession };
  })()) : null;
  // ── END AUTOSYNC MODULE ─────────────────────────────────────

  // ── INIT ────────────────────────────────────────────────────
  // -- REAL AUTH + PORTAL ACCESS ---------------------------------
  // These helpers intentionally retain the legacy PIN path for schools that
  // have not enabled Firebase Auth yet. Once a school opts in through
  // config/auth_enforced/{schoolId}, finance portals require verified claims.
  var _auth = null;
  var _authClaims = {};
  var _authInitialised = false;
  var _authPersistence = Promise.resolve();
  var _authEnforcedLoads = {};
  var FILE_ROLE = {
    'rsms-admin.html':'admin',
    'rsms-bursar.html':'bursar',
    'rsms-teacher.html':'teacher',
    'rsms-classteacher.html':'classteacher',
    'rsms-hod.html':'hod',
    'rsms-principal.html':'principal',
    'rsms-hm.html':'hm',
    'rsms-vp.html':'vp',
    'rsms-student.html':'student',
    'rsms-parent.html':'parent',
    'rsms-control.html':'control',
    'rsms-superadmin.html':'superadmin'
  };
  var FINANCE_ROLES = ['admin','bursar'];

  function _safeJson(raw, fallback){
    try { return raw ? JSON.parse(raw) : fallback; }
    catch(e){ return fallback; }
  }

  function _cleanText(value){
    return String(value === undefined || value === null ? '' : value).replace(/^\s+|\s+$/g, '');
  }

  function _claimList(value, lowercase){
    var out = [];
    var seen = {};
    var rows;
    if(Array.isArray(value)) rows = value;
    else if(value && typeof value === 'object'){
      rows = Object.keys(value).filter(function(key){ return value[key] === true || value[key] === 'true' || value[key] === 1; });
    }else if(value) rows = [value];
    else rows = [];
    rows.forEach(function(row){
      var item = _cleanText(row);
      if(lowercase) item = item.toLowerCase();
      if(item && !seen[item]){ seen[item] = true; out.push(item); }
    });
    return out;
  }

  var STAFF_ROLE_RULES = [
    {test:/^admin(\s*staff)?$/i,              roles:['admin']},
    {test:/^principal$/i,                      roles:['admin','principal']},
    {test:/^vice\s*principal/i,                roles:['vp']},
    {test:/^head\s*of\s*department|^hod\b/i, roles:['hod']},
    {test:/^bursar/i,                          roles:['bursar']},
    {test:/^class\s*teacher/i,                 roles:['classteacher','teacher']},
    {test:/^(subject\s*)?teacher$/i,           roles:['teacher']},
    {test:/^head\s*(mistress|master|teacher)/i, roles:['hm']}
  ];

  function _staffRolesForTitle(title){
    var text = _cleanText(title);
    var out = [];
    STAFF_ROLE_RULES.forEach(function(rule){
      if(rule.test.test(text)) rule.roles.forEach(function(role){
        if(out.indexOf(role) === -1) out.push(role);
      });
    });
    return out;
  }

  // A verified account whose Firebase claims carry no usable role falls back to
  // the staff records of the school it is working in: the same source the legacy
  // PIN flow trusts. Roles are derived from the matching staff record's title.
  function _deriveStaffRoles(schoolId, email){
    var wanted = _cleanText(email).toLowerCase();
    if(!schoolId || !wanted || !_db) return Promise.resolve({roles:[], myClass:'', subjects:''});
    return _db.ref('schools/'+schoolId+'/staff').once('value').then(function(snap){
      var rows = snap.val() || {};
      var roles = [];
      var derived = {roles:roles, myClass:'', subjects:''};
      Object.keys(rows).forEach(function(key){
        var rec = rows[key];
        if(!rec || typeof rec !== 'object') return;
        var recEmail = _cleanText(rec.email).toLowerCase();
        var recLogin = _cleanText(rec.loginEmail).toLowerCase();
        if(recEmail !== wanted && recLogin !== wanted) return;
        _staffRolesForTitle(rec.role).forEach(function(role){
          if(roles.indexOf(role) === -1) roles.push(role);
        });
        // Carry the class attachment and taught subjects into the session so
        // the class-teacher portal can scope students without a second lookup.
        if(!derived.myClass && (rec.myClass || rec.class)) derived.myClass = rec.myClass || rec.class;
        if(!derived.subjects && (rec.subjects || rec.subject)) derived.subjects = rec.subjects || rec.subject;
      });
      return derived;
    }).catch(function(){ return {roles:[], myClass:'', subjects:''}; });
  }

  function _applyStaffRoles(schoolId, email){
    return _deriveStaffRoles(schoolId, email).then(function(derived){
      if(derived && derived.roles && derived.roles.length){
        var session = _session();
        var merged = _claimList((session.roles||[]).concat(derived.roles), true);
        if(merged.length){
          session.roles = merged;
          session.roleMap = merged;
          session.role = merged[0] || session.role || '';
          if(derived.myClass && !session.myClass) session.myClass = derived.myClass;
          if(derived.subjects && !session.subjects) session.subjects = derived.subjects;
          try { sessionStorage.setItem('rsms_user', JSON.stringify(session)); }catch(e){}
          _fireAuthChanged(session);
          _scheduleAuthGuard();
        }
      }
      return derived;
    });
  }

  var _staffFallbackTried = false;

  function _session(){
    return _safeJson(sessionStorage.getItem('rsms_user'), {}) || {};
  }

  function _schoolIdFromContext(ids){
    var current = _safeJson(localStorage.getItem('rsms_school'), {}) || {};
    var selected = current.schoolId || '';
    if(selected && (!ids.length || ids.indexOf(selected) > -1)) return selected;
    return ids[0] || selected || '';
  }

  // Staff login emails are addressed to the school's own mail domain,
  // generated from the school name (<slug of name, 14 chars>.rsms). A
  // verified account that carries no role claim and no school context can
  // still be mapped to its school through that domain, so its staff record
  // (and portal role) can be resolved.
  function _schoolIdFromLoginEmail(email){
    var parts = String(email||'').toLowerCase().split('@');
    if(parts.length !== 2 || !_db) return Promise.resolve('');
    var domain = parts[1];
    if(!/\.rsms$/.test(domain)) return Promise.resolve('');
    var wanted = domain.replace(/\.rsms$/, '');
    if(!wanted) return Promise.resolve('');
    return _db.ref('public_schools').once('value').then(function(snap){
      var rows = snap.val() || {};
      var found = '';
      Object.keys(rows).forEach(function(id){
        var rec = rows[id];
        if(!rec || typeof rec !== 'object') return;
        var nameSlug = _cleanText(rec.name).toLowerCase().replace(/[^a-z0-9]/g,'').slice(0,14);
        var sub = _cleanText(rec.subdomain).toLowerCase();
        if(nameSlug === wanted || sub === wanted) found = rec.schoolId || id;
      });
      return found;
    }).catch(function(){ return ''; });
  }

  function _fireAuthChanged(session){
    try{
      if(typeof window.onRSMSAuthChanged === 'function') window.onRSMSAuthChanged(session);
    }catch(e){}
  }

  function _clearUnscopedSchoolCache(){
    var keys = ['students','staff','fees','ct_remarks','broadcasts','fee_schedule',
      'assignments','portal_pins','clock_logs','stream_config','results','scores',
      'fee_structures','student_fees','payments','recurring','recurring_schedule',
      'expenses','wallet','audit_log', 'published_results', 'result_blocks'];
    keys.forEach(function(key){
      try { localStorage.removeItem('rsms_'+key); }catch(e){}
    });
  }

  function _ensureAuthSchool(schoolId){
    var saved;
    if(!schoolId) return;
    saved = _safeJson(localStorage.getItem('rsms_school'), {}) || {};
    if(saved.schoolId && saved.schoolId !== schoolId){
      // A verified account may never inherit another school's unscoped cache,
      // branding, or active listeners. Scoped cache remains isolated by ID.
      _clearUnscopedSchoolCache();
      saved = {schoolId:schoolId};
      try { localStorage.removeItem('rsms_school_logo'); }catch(e2){}
    }else saved.schoolId = schoolId;
    try { localStorage.setItem('rsms_school', JSON.stringify(saved)); }catch(e3){}
    _sid = schoolId;
    if(_sid) _clearUnscopedSchoolCache();
    if(_ready) _setupListeners();
  }

  function _applyAuthSession(user, claims){
    var previous = _session();
    if(previous && previous.pinAuth === true && !(claims && claims.gateway === true)){
      // The user signed in deliberately with school ID + PIN. A still
      // signed-in verified account is stale: sign it out and keep the
      // PIN session instead of overwriting it. v3.3.63: the gateway
      // sign-in itself arrives as a custom token carrying gateway claims
      // — that token IS the PIN session's cloud identity, so it must be
      // adopted below, not signed out. Signing it out left the portal
      // open with a UI-only session and every cloud read/write denied
      // by the strict rules (empty student lists on clean devices).
      try{
        sessionStorage.removeItem('rsms_real_auth');
        if(_initAuth() && _auth && typeof _auth.signOut === 'function'){
          _auth.signOut().catch(function(){ });
        }
      }catch(ePin){ }
      _staffFallbackTried = false;
      _scheduleAuthGuard();
      return;
    }
    var roles = _claimList(claims && claims.roles, true);
    if(!roles.length) roles = _claimList(claims && (claims.roleMap || claims.role), true);
    var schoolIds = _claimList(claims && claims.schoolIds, false);
    var childIds = _claimList(claims && claims.childIds, false);
    var selectedSchool = _schoolIdFromContext(schoolIds);
    var session = {
      uid:user.uid || '',
      email:user.email || '',
      name:user.displayName || previous.name || user.email || 'Verified user',
      roles:roles,
      schoolIds:schoolIds,
      schoolId:selectedSchool,
      childIds:childIds,
      childId:childIds[0] || previous.childId || '',
      realAuth:true,
      role:roles[0] || ''
    };
    if(claims && claims.gateway){
      // Gateway sign-in: the signed token carries the school and staff
      // context the PIN flow used to hold only in the browser session.
      if(claims.schoolId) session.schoolId = claims.schoolId;
      if(claims.staffName) session.name = claims.staffName;
      if(claims.myClass) session.myClass = claims.myClass;
      if(claims.subjects) session.subjects = claims.subjects;
      if(claims.staffKey) session.staffKey = claims.staffKey;
      // v3.3.63: keep the portal fields the PIN flow built (staff key as
      // id, reg/student id, branding) when they belong to this school —
      // the claims do not carry them and the portals read them.
      if(claims.staffKey && !session.id) session.id = claims.staffKey;
      if(!previous.schoolId || previous.schoolId === claims.schoolId){
        if(previous.reg && !session.reg) session.reg = previous.reg;
        if(previous.stuId && !session.stuId) session.stuId = previous.stuId;
        if(previous.schoolName && !session.schoolName) session.schoolName = previous.schoolName;
        if(previous.brandColor && !session.brandColor) session.brandColor = previous.brandColor;
        if(previous.logoUrl && !session.logoUrl) session.logoUrl = previous.logoUrl;
      }
    }
    _authClaims = claims || {};
    try{
      sessionStorage.setItem('rsms_user', JSON.stringify(session));
      sessionStorage.setItem('rsms_role', session.role || '');
      sessionStorage.setItem('rsms_auth', 'true');
      sessionStorage.setItem('rsms_real_auth', 'true');
    }catch(e){}
    _ensureAuthSchool(selectedSchool);
    // v3.3.64: on a clean device the listeners above attach before the
    // auth session lands; if they were denied, the portal would sit empty
    // forever. Once a real session exists, force one full re-attach.
    if(user && _sid && _listenersForcedFor !== user.uid){
      _listenersForcedFor = user.uid;
      _setupListeners(true);
    }
    _staffFallbackTried = false;
    if(!roles.length && user.email){
      if(selectedSchool){
        _applyStaffRoles(selectedSchool, user.email);
      }else{
        _schoolIdFromLoginEmail(user.email).then(function(sid){
          if(!sid) return;
          _ensureAuthSchool(sid);
          _applyStaffRoles(sid, user.email);
        });
      }
    }
    _fireAuthChanged(session);
    _scheduleAuthGuard();
  }

  function _clearAuthSession(force){
    _staffFallbackTried = false;
    var wasReal = false;
    try { wasReal = force || sessionStorage.getItem('rsms_real_auth') === 'true'; }catch(e){}
    _authClaims = {};
    if(wasReal){
      try{
        sessionStorage.removeItem('rsms_user');
        sessionStorage.removeItem('rsms_role');
        sessionStorage.removeItem('rsms_auth');
        sessionStorage.removeItem('rsms_real_auth');
      }catch(e2){}
    }
    _fireAuthChanged(null);
    _scheduleAuthGuard();
  }

  function _initAuth(){
    if(_authInitialised) return true;
    if(typeof firebase === 'undefined' || typeof firebase.auth !== 'function') return false;
    try{
      _auth = firebase.auth();
      _authInitialised = true;
      // Firebase normally defaults to local persistence; set it explicitly
      // when this compat SDK exposes the enum so login survives a refresh.
      if(_auth && typeof _auth.setPersistence === 'function' && firebase.auth.Auth && firebase.auth.Auth.Persistence){
        var persistenceRequest = _auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL);
        if(persistenceRequest && typeof persistenceRequest.then === 'function') _authPersistence = persistenceRequest.catch(function(){});
      }
      _auth.onAuthStateChanged(function(user){
        if(!user){ _clearAuthSession(false); return; }
        user.getIdTokenResult(true).then(function(token){
          _applyAuthSession(user, token.claims || {});
        }).catch(function(){
          _clearAuthSession(false);
        });
      });
      /* Claims can be re-stamped by the server AFTER sign-in (the staff
         mirror callable runs once the email login resolves). Token-refresh
         events never fire onAuthStateChanged again, so a session built from
         empty claims stayed role-less forever and staff email sign-ins
         timed out with "portal role could not be confirmed". Rebuild the
         session on token changes too; no forced refresh here (that would
         loop), only read the token we already have. */
      if(typeof _auth.onIdTokenChanged==='function'){
        _auth.onIdTokenChanged(function(user){
          if(!user) return;
          user.getIdTokenResult().then(function(token){
            _applyAuthSession(user, token.claims || {});
          }).catch(function(){ });
        });
      }
      return true;
    }catch(e){
      _auth = null;
      _authInitialised = false;
      return false;
    }
  }

  function _normalisedAuthError(error){
    var message = _cleanText(error && error.message).replace(/^Firebase:\s*/i, '');
    var result = new Error(message || 'Sign-in could not be completed.');
    result.code = (error && error.code) || '';
    return result;
  }

  function login(email, password){
    if(!_initAuth() || !_auth) return Promise.reject(_normalisedAuthError({code:'auth/unavailable',message:'Firebase Auth is not available on this page.'}));
    return _authPersistence.then(function(){
      return _auth.signInWithEmailAndPassword(_cleanText(email), String(password || ''));
    }).then(function(credential){
      return credential.user;
    }).catch(function(error){
      return Promise.reject(_normalisedAuthError(error));
    });
  }

  /* Force one token refresh so a mirror/claims re-stamp that landed after
     sign-in reaches the session (the onIdTokenChanged listener rebuilds it).
     Used by the staff email login flow while it waits for the role. */
  function refreshAuthClaims(){
    if(!_auth) return Promise.resolve(false);
    var user=_auth.currentUser;
    if(!user||!user.getIdToken) return Promise.resolve(false);
    return user.getIdToken(true).then(function(){ return true; }).catch(function(){ return false; });
  }

  function logout(){
    function finish(){
      _clearAuthSession(true);
      try { window.location.href = 'rsms-login.html'; }catch(e){}
    }
    if(_initAuth() && _auth && typeof _auth.signOut === 'function'){
      return _auth.signOut().catch(function(){}).then(function(){ finish(); });
    }
    finish();
    return Promise.resolve();
  }

  // Sign out of Firebase WITHOUT navigating and WITHOUT wiping a freshly
  // written PIN session. Used by the sign-in pages right before they enter a
  // portal: logout() redirects to rsms-login.html a moment later, which used
  // to cancel the portal navigation and bounce the user back to the school
  // search screen (force=false keeps rsms_user/rsms_auth untouched unless a
  // real verified-account session is still flagged).
  function signOutSilent(){
    function finish(){ _clearAuthSession(false); }
    if(_initAuth() && _auth && typeof _auth.signOut === 'function'){
      return _auth.signOut().catch(function(){}).then(function(){ finish(); });
    }
    finish();
    return Promise.resolve();
  }

  function currentUser(){
    return _auth && _auth.currentUser ? _auth.currentUser : null;
  }

  function claims(){
    return _safeJson(JSON.stringify(_authClaims || {}), {});
  }

  function authEnforced(schoolId){
    var sid = schoolId || _sid || ((_safeJson(localStorage.getItem('rsms_school'), {}) || {}).schoolId) || '';
    var cacheKey;
    var cached;
    if(!sid) return false;
    cacheKey = 'rsms_auth_enforced_'+sid;
    try { cached = localStorage.getItem(cacheKey); }catch(e){ cached = null; }
    if(cached !== null) return cached === 'true';
    if(_db && !_authEnforcedLoads[sid]){
      _authEnforcedLoads[sid] = true;
      _db.ref('config/auth_enforced/'+sid).once('value').then(function(snap){
        var enabled = snap.val() === true;
        try { localStorage.setItem(cacheKey, enabled ? 'true' : 'false'); }catch(e){}
        delete _authEnforcedLoads[sid];
        runAuthGuard();
      }).catch(function(){ delete _authEnforcedLoads[sid]; });
    }
    return false;
  }

  function _currentFile(){
    var path = (window.location && window.location.pathname) || '';
    var file = path.split('/').pop() || '';
    return file || 'index.html';
  }

  function _titleCase(value){
    return _cleanText(value).replace(/(^|[_-])(\w)/g, function(match, before, letter){ return (before ? ' ' : '')+letter.toUpperCase(); });
  }

  function _removeAuthBlock(){
    var existing = document.getElementById('rsms-auth-guard');
    if(existing && existing.parentNode) existing.parentNode.removeChild(existing);
  }

  function _showAuthBlock(title, message){
    var existing;
    if(!document.body) return;
    existing = document.getElementById('rsms-auth-guard');
    if(!existing){
      existing = document.createElement('div');
      existing.id = 'rsms-auth-guard';
      existing.setAttribute('role','alertdialog');
      existing.setAttribute('aria-modal','true');
      existing.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;padding:22px;background:rgba(8,13,28,.64);backdrop-filter:blur(9px);-webkit-backdrop-filter:blur(9px);font-family:Arial,sans-serif;';
      document.body.appendChild(existing);
    }
    existing.innerHTML = '<div style="width:min(430px,100%);background:#fff;border-radius:18px;padding:30px 26px;text-align:center;box-shadow:0 24px 70px rgba(0,0,0,.28);color:#172033;"><div style="width:58px;height:58px;border-radius:18px;background:#fff5d8;color:#a76e00;display:flex;align-items:center;justify-content:center;margin:0 auto 16px;font-size:28px;">&#128274;</div><h1 style="font-size:22px;margin:0 0 9px;">'+_cleanText(title)+'</h1><p style="margin:0 0 22px;color:#566278;line-height:1.55;font-size:14px;">'+_cleanText(message)+'</p><button type="button" id="rsms-auth-guard-login" style="border:0;border-radius:10px;background:#d4a843;color:#111827;font-weight:800;padding:12px 18px;cursor:pointer;font-size:14px;">&#8592; Sign in</button></div>';
    var button = document.getElementById('rsms-auth-guard-login');
    if(button) button.onclick = function(){ window.location.href = 'rsms-login.html'; };
  }

  function runAuthGuard(){
    var requiredRole;
    var session;
    var roles;
    var isReal;
    if(typeof document === 'undefined' || !document.body) return true;
    requiredRole = FILE_ROLE[_currentFile()];
    if(!requiredRole){ _removeAuthBlock(); return true; }
    session = _session();
    roles = _claimList(session.roles, true);
    if(!roles.length) roles = _claimList(session.roleMap || session.role, true);
    isReal = session.realAuth === true || sessionStorage.getItem('rsms_real_auth') === 'true';
    if(isReal){
      if(roles.indexOf('superadmin') > -1 || roles.indexOf(requiredRole) > -1){
        _removeAuthBlock();
        return true;
      }
      var staffSchool = session.schoolId || _sid;
      if(!_staffFallbackTried && session.email && staffSchool){
        _staffFallbackTried = true;
        _applyStaffRoles(staffSchool, session.email).then(function(derived){
          if(derived.roles.indexOf(requiredRole) === -1 && derived.roles.indexOf('superadmin') === -1){
            _showAuthBlock('Access denied', 'This verified account does not have the '+_titleCase(requiredRole)+' role required for this portal.');
          }
        });
      }else{
        _showAuthBlock('Access denied', 'This verified account does not have the '+_titleCase(requiredRole)+' role required for this portal.');
      }
      return false;
    }
    // No session at all: this visit never signed in. Token links materialize
    // their session in the page's own DOMContentLoaded handler (checkToken),
    // which runs after this guard, so give that one synchronous chance before
    // sending the visitor to the sign-in page. Without this, landing directly
    // on a portal rendered the dashboard with the Admin fallback session
    // ("Admin - Subject Teacher", every count zero).
    if(sessionStorage.getItem('rsms_auth') !== 'true'){
      if(typeof window.checkToken === 'function'){ try{ window.checkToken(); }catch(e){} }
      if(sessionStorage.getItem('rsms_auth') !== 'true'){
        try { window.location.replace('rsms-login.html'); }catch(e){}
        return false;
      }
    }
    if(sessionStorage.getItem('rsms_auth') === 'true' && FINANCE_ROLES.indexOf(requiredRole) > -1 && authEnforced(session.schoolId || _sid)){
      _showAuthBlock('Email sign-in required', 'This school requires a verified staff email account before opening finance portals.');
      return false;
    }
    _removeAuthBlock();
    return true;
  }

  function _scheduleAuthGuard(){
    if(typeof document === 'undefined') return;
    if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', runAuthGuard);
    else setTimeout(runAuthGuard, 0);
  }


  // ── App Check (Fraud Defense / reCAPTCHA Enterprise) ─────────────
  // Activates once per page. Loads the app-check compat script on demand,
  // then attaches to the default app. Best-effort: never blocks portal load.
  var _appCheckActivated = false;
  function _activateAppCheck(){
    if(_appCheckActivated) return;
    var siteKey = (window.RSMS_CONFIG && window.RSMS_CONFIG.firebase &&
                   window.RSMS_CONFIG.firebase.appCheckSiteKey) || '';
    if(!siteKey || typeof firebase==='undefined' || !firebase.apps.length) return;
    if(typeof firebase.appCheck==='undefined'){
      if(document.querySelector('script[data-rsms-appcheck]')) return;
      var s=document.createElement('script');
      s.src='https://www.gstatic.com/firebasejs/10.12.0/firebase-app-check-compat.js';
      s.setAttribute('data-rsms-appcheck','1');
      s.onload=function(){ _activateAppCheck(); };
      s.onerror=function(){ console.warn('RSMS: App Check script failed to load'); };
      document.head.appendChild(s);
      return;
    }
    try{
      firebase.appCheck().activate(
        new firebase.appCheck.ReCaptchaEnterpriseProvider(siteKey), true
      );
      _appCheckActivated = true;
    }catch(e){ console.warn('RSMS: App Check activation failed', e && e.message); }
  }

  function init(){
    try{
      if(typeof firebase==='undefined') return;
      if(_ready){ _initAuth(); return; }
      if(!firebase.apps.length) firebase.initializeApp(CFG);
      _activateAppCheck();
      _db    = firebase.database();
      _ready = true;

      // Get school context before an auth callback can select a claim-scoped one.
      var sc = JSON.parse(localStorage.getItem('rsms_school')||'{}');
      _sid   = sc.schoolId||'';
      if(_sid) _clearUnscopedSchoolCache();
      _initAuth();

      // Wire the durable outbox: writes that could not reach the cloud are
      // kept on this device and retried automatically until accepted.
      if(RSMSAutoSync) RSMSAutoSync.init({ dbRef:function(p){ return _db.ref(p); }, onWriteError:_surfaceWriteError });
      if(RSMSAutoSync) RSMSAutoSync.flush();

      // Set up real-time listeners for live sync
      if(_sid) _setupListeners();

      _recoverLocalOnce();
      // Retry pending syncs whenever the connection or network returns.
      try{
        _db.ref('.info/connected').on('value', function(s){ if(s.val() && RSMSAutoSync) RSMSAutoSync.flush(); }, function(){});
      }catch(e){}
      if(typeof window!=='undefined' && window.addEventListener){
        window.addEventListener('online', function(){ if(RSMSAutoSync) RSMSAutoSync.flush(); });
        setInterval(function(){ if(RSMSAutoSync) RSMSAutoSync.flush(); }, 30000);
        if(typeof document!=='undefined' && document.readyState==='loading'){
          document.addEventListener('DOMContentLoaded', _wireSyncBanner);
        } else { _wireSyncBanner(); }
      }

    }catch(e){ _initError=(e&&e.message)||String(e||''); console.warn('RSMS Firebase init failed:', e.message); }
  }

  // ── REAL-TIME LISTENERS ─────────────────────────────────────
  function _setupListeners(force){
    var keys = ['students','staff','fees','scores','ct_remarks',
                'fee_schedule','stream_config','broadcasts',
                'fee_structures','student_fees','payments','recurring',
                'recurring_schedule','expenses','wallet','audit_log', 'published_results', 'result_blocks'];
    var previousSid = _listeningSid;
    var listenSid = _sid;
    if(!_db || !listenSid) return;
    // force=true: re-attach even for the same school (listeners attached
    // before the session went live may have been denied by the strict
    // rules, and a denied listen never revives on its own).
    if(previousSid === listenSid && !force) return;
    if(previousSid){
      keys.forEach(function(key){
        var oldRef = _db.ref('schools/'+previousSid+'/'+key);
        if(oldRef && typeof oldRef.off === 'function') oldRef.off('value');
      });
      var oldScores = _db.ref('schools/'+previousSid+'/score_entries');
      if(oldScores && typeof oldScores.off === 'function') oldScores.off('value');
      var oldAssessment = _db.ref('schools/'+previousSid+'/info/assessment');
      if(oldAssessment && typeof oldAssessment.off === 'function') oldAssessment.off('value');
    }
    _listeningSid = listenSid;
    // School settings are shared, but only the assessment leaf is cached here;
    // never replace unrelated local school/session fields from this listener.
    _db.ref('schools/'+listenSid+'/info/assessment').on('value', function(snap){
      if(_sid !== listenSid) return;
      var val=snap.val(); if(val===null) return;
      try{
        var scheme=RSMSAssessment.forSchool({assessment:val});
        _cacheAssessment(listenSid,scheme);
        var handler=window.onFirebaseUpdate_assessment;
        if(typeof handler==='function') handler(scheme);
      }catch(e){ console.warn('RSMS ignored invalid assessment settings:',e.message); }
    }, function(err){ });
    keys.forEach(function(key){
      _db.ref('schools/'+listenSid+'/'+key).on('value', function(snap){
        if(_sid !== listenSid) return;
        var val = snap.val();
        if(val !== null){
          if(Array.isArray(val) && KEYED_MAPS[key]) val={}; // legacy mangled cloud cache: rebuild from the next save
          var data = Array.isArray(val) ? val.filter(Boolean) : (typeof val==='object' ? (KEYED_MAPS[key] ? val : Object.values(val).filter(Boolean)) : val);
          // Write to BOTH scoped and unscoped keys
          _lsSet(key, data);
          // Trigger UI refresh if portal has the handler
          var handler = window['onFirebaseUpdate_'+key];
          if(typeof handler==='function') handler(data);
        }
      }, function(err){ });
    });

    // Scores are nested — listen to all score keys for this school
    _db.ref('schools/'+listenSid+'/score_entries').on('value', function(snap){
      if(_sid !== listenSid) return;
      var val = snap.val();
      if(!val) return;
      Object.keys(val).forEach(function(scoreKey){
        var json = JSON.stringify(val[scoreKey]);
        // Write to both scoped and unscoped score keys
        try{ localStorage.setItem('rsms_scores_'+scoreKey, json); }catch(e){}
        if(_sid){ try{ localStorage.setItem('rsms_'+_sid+'_scores_'+scoreKey, json); }catch(e){} }
      });
      var handler = window['onFirebaseUpdate_scores'];
      if(typeof handler==='function') handler(val);
    }, function(){ });
  }

  // ── WRITE ───────────────────────────────────────────────────
  // A cloud write that fails (rules, connection, auth) must never stay
  // silent: portals treat a save as done the moment it is accepted locally,
  // so surface the failure as a page event every portal can toast about.
  function _surfaceWriteError(path, e){
    var msg = (e && e.message) || String(e || 'Unknown error');
    try{ console.error('RSMS write failed ('+path+'):', msg); }catch(_e){}
    try{
      if(typeof window!=='undefined' && window.dispatchEvent && typeof CustomEvent!=='undefined')
        window.dispatchEvent(new CustomEvent('rsms:write-error', {detail:{path:path, message:msg}}));
    }catch(_e){}
  }

  // LOCAL RECOVERY: a device may hold score records that older builds never
  // managed to push to the cloud (writes failed silently before v3.3.25).
  // Once per page load, after the cloud snapshot is in, re-push any
  // locally-held entries the database is missing. Cloud wins on conflicts:
  // nothing already in the database is overwritten or deleted.
  var _recoveredDone = false;
  function _recoverLocalOnce(){
    if(_recoveredDone || !_sid || !_db || !window.RSMSAutoSync) return;
    if(window.RSMS_LOCAL && window.RSMS_LOCAL.mode==='lan') return;
    _recoveredDone = true;
    _db.ref('schools/'+_sid+'/score_entries').once('value').then(function(snap){
      var rec = RSMSAutoSync.recoverLocalScores(_sid, snap.val() || {});
      rec.writes.forEach(function(w){ _write('schools/'+_sid+'/score_entries/'+w.fbKey, w.data); });
      if(rec.count){
        try{ console.info('RSMS: pushed '+rec.count+' locally-held record(s) to the school database.'); }catch(e){}
        try{ window.dispatchEvent(new CustomEvent('rsms:recovered', {detail:{count:rec.count}})); }catch(e){}
      }
    }).catch(function(){});
    _recoverRemarksOnce();
  }
  // Same recovery for class-teacher remarks: older builds kept them only on
  // the device. Cloud wins: only keys the database is missing are pushed.
  function _recoverRemarksOnce(){
    var local=null;
    try{
      local=JSON.parse(localStorage.getItem('rsms_'+_sid+'_ct_remarks')||localStorage.getItem('rsms_ct_remarks')||'null');
    }catch(e){ local=null; }
    if(!local || typeof local!=='object' || Array.isArray(local)) return;
    _db.ref('schools/'+_sid+'/ct_remarks').once('value').then(function(snap){
      var cloud=snap.val();
      if(!cloud || typeof cloud!=='object' || Array.isArray(cloud)) cloud={};
      var merged=null, added=0;
      for(var k in local){
        if(!Object.prototype.hasOwnProperty.call(local,k)) continue;
        if(!Object.prototype.hasOwnProperty.call(cloud,k)){
          if(!merged) merged=Object.assign({},cloud);
          merged[k]=local[k]; added++;
        }
      }
      if(added){
        _write('schools/'+_sid+'/ct_remarks', merged);
        try{ console.info('RSMS: pushed '+added+' locally-held remark(s) to the school database.'); }catch(e){}
      }
    }).catch(function(){});
  }
  /* ── STRANDED-COLLECTION RECOVERY ───────────────────────────────
     Earlier builds saved attendance, assignments and workflow
     submissions to localStorage only, so devices still hold data the
     school database never received. Re-sync recovered scores but
     nothing else. These helpers push ONLY what the database is
     missing - nothing already stored is overwritten or deleted - which
     is why they can run without a confirmation prompt. */

  function _readLocalJson(keys){
    for(var i=0;i<keys.length;i++){
      var raw=null;
      try{ raw=localStorage.getItem(keys[i]); }catch(e){ raw=null; }
      if(raw===null || raw===undefined || raw==='') continue;
      var value=null;
      try{ value=JSON.parse(raw); }catch(e){ value=null; }
      if(typeof value==='string'){ try{ value=JSON.parse(value); }catch(e){} } // legacy double-encode
      if(value!==null && value!==undefined) return value;
    }
    return null;
  }
  function _rowId(row){
    if(!row || typeof row!=='object') return null;
    var id=row.id||row.localId||row.walId||row.txId||row.receiptNo;
    return (id!==undefined&&id!==null&&String(id)!=='')?String(id):null;
  }
  function _toList(value){
    if(Array.isArray(value)) return value.filter(Boolean);
    if(value && typeof value==='object') return Object.keys(value).map(function(k){return value[k];}).filter(Boolean);
    return [];
  }
  /* Union by row id: keep everything the cloud holds, add the local rows it
     is missing. Returns {merged, added}. */
  function _unionById(localRows, cloudRows){
    var cloud=_toList(cloudRows), local=_toList(localRows);
    var seen={}, out=[], added=0;
    cloud.forEach(function(r){ var id=_rowId(r); if(id) seen[id]=true; out.push(r); });
    local.forEach(function(r){
      var id=_rowId(r);
      if(id && seen[id]) return;            // already in the database: cloud wins
      if(id) seen[id]=true;
      out.push(r); added++;
    });
    return {merged:out, added:added};
  }
  /* Keyed maps (score windows, remarks) merge per key without dropping
     either side. */
  function _unionKeyed(localMap, cloudMap){
    var cloud=(cloudMap && typeof cloudMap==='object' && !Array.isArray(cloudMap))?cloudMap:{};
    var local=(localMap && typeof localMap==='object' && !Array.isArray(localMap))?localMap:{};
    var merged=Object.assign({}, cloud), added=0;
    Object.keys(local).forEach(function(k){
      if(!Object.prototype.hasOwnProperty.call(merged,k)){ merged[k]=local[k]; added++; }
    });
    return {merged:merged, added:added};
  }

  /* Attendance: local registers live under rsms_att_<cls>_<date> and
     rsms_<sid>_att_<cls>_<date>; the database keeps
     schools/<sid>/attendance/<CLASS>/<date>. */
  function recoverStrandedAttendance(){
    if(!_sid || !_db) return Promise.resolve({collection:'attendance', added:0, skipped:'no connection'});
    var prefix='rsms_'+_sid+'_att_', legacy='rsms_att_';
    var found=[];
    try{
      for(var i=0;i<localStorage.length;i++){
        var key=localStorage.key(i);
        if(!key) continue;
        var rest=null;
        if(key.indexOf(prefix)===0) rest=key.slice(prefix.length);
        else if(key.indexOf(legacy)===0) rest=key.slice(legacy.length);
        if(rest===null) continue;
        /* <class>_<date>; the class itself may contain spaces but not
           another underscore-us-date split, so the date is the last run. */
        var m=/^(.*)_(\d{4}-\d{2}-\d{2})$/.exec(rest);
        if(!m) continue;
        var cls=m[1], date=m[2];
        var val=null;
        try{ val=JSON.parse(localStorage.getItem(key)||'null'); }catch(e){ val=null; }
        if(!val || typeof val!=='object' || Array.isArray(val)) continue;
        if(!val || !Object.keys(val).length) continue;
        found.push({cls:cls, date:date, data:val});
      }
    }catch(e){ found=[]; }
    if(!found.length) return Promise.resolve({collection:'attendance', added:0, examined:0});
    return _db.ref('schools/'+_sid+'/attendance').once('value').then(function(snap){
      var cloud=snap.val() || {};
      var writes={}, added=0, examined=0;
      found.forEach(function(entry){
        examined++;
        var clsKey=entry.cls.replace(/\s+/g,'_');
        var existing=cloud[clsKey] && cloud[clsKey][entry.date];
        if(existing && Object.keys(existing).length) return;   // cloud already has this register
        if(!writes[clsKey]) writes[clsKey]=Object.assign({}, cloud[clsKey]||{});
        writes[clsKey][entry.date]=entry.data;
        added++;
      });
      if(!added) return {collection:'attendance', added:0, examined:examined};
      var updates={};
      Object.keys(writes).forEach(function(clsKey){ updates[clsKey]=writes[clsKey]; });
      return _db.ref('schools/'+_sid+'/attendance').update(updates).then(function(){
        return {collection:'attendance', added:added, examined:examined};
      });
    });
  }

  /* Assignments: a whole-collection list. */
  function recoverStrandedAssignments(){
    if(!_sid || !_db) return Promise.resolve({collection:'assignments', added:0, skipped:'no connection'});
    var local=_readLocalJson(['rsms_'+_sid+'_assignments','rsms_assignments']);
    var rows=_toList(local);
    if(!rows.length) return Promise.resolve({collection:'assignments', added:0, examined:0});
    return _db.ref('schools/'+_sid+'/assignments').once('value').then(function(snap){
      var result=_unionById(rows, snap.val());
      if(!result.added) return {collection:'assignments', added:0, examined:rows.length};
      return _db.ref('schools/'+_sid+'/assignments').set(result.merged).then(function(){
        return {collection:'assignments', added:result.added, examined:rows.length};
      });
    });
  }

  /* Workflow submissions (lesson plans / notes / exams). The database
     stores an ARRAY; anything else there is malformed and is rebuilt. */
  var WF_COLLECTIONS=['wf_plans','wf_notes','wf_exams'];
  function recoverStrandedWorkflow(){
    if(!_sid || !_db) return Promise.resolve({collection:'workflow', added:0, skipped:'no connection'});
    var locals={};
    WF_COLLECTIONS.forEach(function(name){
      var value=_readLocalJson(['rsms_'+_sid+'_'+name, 'rsms_'+name]);
      var rows=_toList(value);
      if(rows.length) locals[name]=rows;
    });
    var names=Object.keys(locals);
    if(!names.length) return Promise.resolve({collection:'workflow', added:0, examined:0});
    var totals={collection:'workflow', added:0, examined:0}, chain=Promise.resolve();
    names.forEach(function(name){
      chain=chain.then(function(){
        return _db.ref('schools/'+_sid+'/'+name).once('value').then(function(snap){
          var cloud=snap.val();
          var cloudRows=Array.isArray(cloud)?cloud:[];   // non-array cloud value is malformed
          var result=_unionById(locals[name], cloudRows);
          totals.examined+=locals[name].length;
          if(!result.added) return true;
          return _db.ref('schools/'+_sid+'/'+name).set(result.merged).then(function(){
            totals.added+=result.added; return true;
          });
        });
      });
    });
    return chain.then(function(){ return totals; });
  }

  /* Class-teacher remarks: keyed map under schools/<sid>/ct_remarks. */
  function recoverStrandedRemarks(){
    if(!_sid || !_db) return Promise.resolve({collection:'ct_remarks', added:0, skipped:'no connection'});
    var local=_readLocalJson(['rsms_'+_sid+'_ct_remarks','rsms_ct_remarks']);
    if(!local || typeof local!=='object' || Array.isArray(local) || !Object.keys(local).length){
      return Promise.resolve({collection:'ct_remarks', added:0, examined:0});
    }
    return _db.ref('schools/'+_sid+'/ct_remarks').once('value').then(function(snap){
      var result=_unionKeyed(local, snap.val());
      if(!result.added) return {collection:'ct_remarks', added:0, examined:Object.keys(local).length};
      return _db.ref('schools/'+_sid+'/ct_remarks').set(result.merged).then(function(){
        return {collection:'ct_remarks', added:result.added, examined:Object.keys(local).length};
      });
    });
  }

  function _isLanMode(){
    return !!(typeof window!=='undefined' && window.RSMS_LOCAL && window.RSMS_LOCAL.mode==='lan');
  }

  /* Run every stranded-collection recovery. Never rejects: one broken
     collection must not stop the others, and the caller reports per
     collection. */
  function recoverStrandedData(done){
    var results=[];
    /* On the LAN appliance Firebase writes are disabled on purpose; the
       recovery paths below would report "pushed" while sending nothing.
       The appliance persists every write itself, so there is nothing to
       recover here - say so instead of claiming success. */
    if(_isLanMode()){
      var note={total:0, collections:[], lan:true,
        message:'This device saves straight to the school appliance, so nothing needs recovering here.'};
      if(typeof done==='function') done(note);
      return Promise.resolve(note);
    }
    function finish(){
      var total=results.reduce(function(sum,r){ return sum+(r.added||0); },0);
      if(typeof window!=='undefined' && window.dispatchEvent && typeof CustomEvent!=='undefined'){
        try{ window.dispatchEvent(new CustomEvent('rsms:recovered', {detail:{count:total, collections:results}})); }catch(e){}
      }
      if(typeof done==='function') done({total:total, collections:results});
      return {total:total, collections:results};
    }
    if(!_sid || !_db){
      results.push({collection:'all', added:0, skipped:'no connection'});
      return Promise.resolve(finish());
    }
    var jobs=[recoverStrandedAttendance, recoverStrandedAssignments,
              recoverStrandedWorkflow, recoverStrandedRemarks];
    var chain=Promise.resolve();
    jobs.forEach(function(job){
      chain=chain.then(function(){
        return job().then(function(r){ if(r) results.push(r); },
          function(e){ results.push({collection:'error', added:0, error:String((e&&e.message)||e)}); });
      });
    });
    return chain.then(finish);
  }

  // Manual re-sync (portal Re-sync button): re-checks the database now.
  // done(count, error, found): error is a short human message when the
  // database could not be read at all (a failed check must never read as a
  // clean zero); found is how many score entries the device held, so a zero
  // result can say whether anything was actually checked.
  function recoverLocalScores(done, extraEntries){
    if(!_sid || !_db){
      var why=(typeof firebase==='undefined') ? 'the Firebase SDK did not load on this page'
              : (_initError ? ('page startup failed: '+_initError)
              : (_sid ? 'the database connection did not start' : 'this device has no school ID cached'));
      var stamp=(window.RSMS_APP_VERSION||'unknown');
      if(typeof done==='function') done(0,'Re-sync could not start on this device: '+why+' (app v'+stamp+'). Fully close the app and reopen it; if it repeats, clear the app storage and sign in again.',0,{startup:true});
      return; }
    _db.ref('schools/'+_sid+'/score_entries').once('value').then(function(snap){
      if(!window.RSMSAutoSync){ if(typeof done==='function') done(0,'The re-sync module did not load on this device. Fully close the app and reopen it, then try Re-sync again.',0,null); return; }
      var rec = RSMSAutoSync.recoverLocalScores(_sid, snap.val() || {}, extraEntries);
      rec.writes.forEach(function(w){ _write('schools/'+_sid+'/score_entries/'+w.fbKey, w.data); });
      if(rec.count){
        try{ window.dispatchEvent(new CustomEvent('rsms:recovered', {detail:{count:rec.count}})); }catch(e){}
      }
      if(typeof done==='function') done(rec.count, null, rec.found||0, rec.diag||null);
    }).catch(function(e){
      var msg=(e&&(e.message||e.code))||String(e||'');
      try{ console.error('RSMS re-sync could not read the school database:', msg); }catch(_e){}
      if(typeof done==='function') done(0, 'Could not reach the school database to check ('+(msg||'no connection')+')', 0, {unreachable:true});
    });
  }

  // ── SYNC BANNER ─────────────────────────────────────────
  // A save that only landed on this device must never look complete: every
  // portal shows this small banner while the outbox holds unsynced writes
  // (or while the session never became a signed-in one).
  function _ensureSyncBanner(){
    if(typeof document==='undefined') return;
    var b=document.getElementById('rsms-sync-banner');
    if(b) return;
    if(!document.body){
      if(document.addEventListener) document.addEventListener('DOMContentLoaded', _ensureSyncBanner);
      return;
    }
    b=document.createElement('div');
    b.id='rsms-sync-banner';
    b.style.cssText='position:fixed;left:50%;transform:translateX(-50%);bottom:14px;z-index:99999;'+
      'background:#241f33;color:#ffd76a;border:1px solid #6b5a1e;border-radius:22px;'+
      'padding:7px 16px;font:12px/1.4 system-ui,-apple-system,sans-serif;'+
      'box-shadow:0 3px 10px rgba(0,0,0,.4);display:none;pointer-events:none;max-width:92vw;text-align:center;';
    document.body.appendChild(b);
  }
  function _syncBannerUpdate(){
    if(typeof window==='undefined'||!window.RSMSAutoSync) return;
    if(window.RSMS_LOCAL && window.RSMS_LOCAL.mode==='lan') return;
    var b=document.getElementById('rsms-sync-banner');
    if(!b){ _ensureSyncBanner(); b=document.getElementById('rsms-sync-banner'); if(!b) return; }
    var n=window.RSMSAutoSync.pending();
    var insecure='';
    try{ insecure=sessionStorage.getItem('rsms_insecure_session')||''; }catch(e){}
    if(n>0){
      b.textContent='\u26A0 '+n+' change'+(n===1?'':'s')+' saved on this device, waiting to reach the school database';
      b.style.display='block';
    } else if(insecure==='1'){
      b.textContent='\u26A0 Secure session unavailable: saves stay on this device';
      b.style.display='block';
    } else { b.style.display='none'; }
  }
  function _wireSyncBanner(){
    if(typeof window==='undefined'||!window.addEventListener) return;
    if(_wireSyncBanner.done) return; _wireSyncBanner.done=true;
    window.addEventListener('rsms:sync-state', function(){ try{ _syncBannerUpdate(); }catch(e){} });
    window.addEventListener('rsms:write-error', function(){ try{ _syncBannerUpdate(); }catch(e){} });
    window.addEventListener('rsms:recovered',  function(){ try{ _syncBannerUpdate(); }catch(e){} });
    _syncBannerUpdate();
  }

  function _write(path, data){
    // LAN mode: the offline server is the writer; Firebase writes are
    // disabled so the same logical write cannot land in both stores.
    if(typeof window!=='undefined' && window.RSMS_LOCAL && window.RSMS_LOCAL.mode==='lan') return;
    if(!_ready||!_db){
      /* The Firebase SDK is not up yet (or never loaded). The write must
         still be recorded, otherwise a teacher sees "Scores saved" and the
         data exists nowhere: no cloud write, no outbox entry, no warning.
         Queue it and tell the page the save is pending. */
      var notReady = new Error('The database connection is not ready: this save is held on the device and will be sent when it connects.');
      if(RSMSAutoSync) RSMSAutoSync.push(path, data);
      /* Report directly rather than through the outbox's onWriteError hook:
         that hook is only wired inside init(), which has not run when the
         SDK is still loading — the exact case this branch exists for. */
      _surfaceWriteError(path, notReady);
      return;
    }
    try{
      _db.ref(path).set(data).then(function(){
        if(RSMSAutoSync) RSMSAutoSync.remove(path);
      }).catch(function(e){
        if(RSMSAutoSync) RSMSAutoSync.push(path, data);
        if(RSMSAutoSync) RSMSAutoSync.noteError(path, e); else _surfaceWriteError(path, e);
      });
    }catch(e){ if(RSMSAutoSync) RSMSAutoSync.push(path, data); _surfaceWriteError(path, e); }
  }

  // ── PUBLIC SAVE FUNCTIONS ───────────────────────────────────

  function saveStudents(data){
    _lsSet('students', data);
    if(_sid) _write('schools/'+_sid+'/students', data);
  }

  function saveStaff(data){
    _lsSet('staff', data);
    if(_sid) _write('schools/'+_sid+'/staff', data);
  }

  function saveFees(data){
    _lsSet('fees', data);
    if(_sid) _write('schools/'+_sid+'/fees', data);
  }

  // Generic collection save for portal modules such as the finance engine.
  // Mirrors the established scoped + fallback cache and Firebase write pattern.
  function saveCollection(key, data){
    _lsSet(key, data);
    if(_sid) _write('schools/'+_sid+'/'+key, data);
  }

  function _cacheAssessment(schoolId,scheme){
    try{
      var school=JSON.parse(localStorage.getItem('rsms_school')||'{}')||{};
      if(!school.schoolId || school.schoolId===schoolId){
        school.assessment=RSMSAssessment.copy(scheme);
        localStorage.setItem('rsms_school',JSON.stringify(school));
      }
      var scoped=JSON.parse(localStorage.getItem('rsms_'+schoolId+'_school')||'{}')||{};
      scoped.assessment=RSMSAssessment.copy(scheme);
      localStorage.setItem('rsms_'+schoolId+'_school',JSON.stringify(scoped));
    }catch(e){}
  }
  /* Change only future entry settings. This writes one leaf and returns the
     Firebase acknowledgement; it never rewrites score_entries or students. */
  function saveAssessment(config){
    var errors=RSMSAssessment.validate(config);
    if(errors.length) return Promise.reject(new Error(errors.join(' ')));
    if(!_sid) return Promise.reject(new Error('Select a school before saving its assessment scheme.'));
    if(typeof window!=='undefined' && window.RSMS_LOCAL && window.RSMS_LOCAL.mode==='lan')
      return Promise.reject(new Error('The offline appliance does not sync assessment schemes yet. Save this scheme from the cloud admin portal.'));
    if(!_ready||!_db) return Promise.reject(new Error('Assessment settings need a Firebase connection. Other settings were saved on this device; reconnect and save the scheme again.'));
    var schoolId=_sid, scheme=RSMSAssessment.copy(config);
    return _db.ref('schools/'+schoolId+'/info/assessment').set(scheme).then(function(){
      _cacheAssessment(schoolId,scheme);
      return scheme;
    });
  }

  // ── SCHOOL PROFILE ──────────────────────────────────────────
  // Admin Save Settings pushes the editable profile (name, address,
  // phone, email, principal, term, session, plan, regPrefix) into the
  // info node every portal's warmCache reads back. A merge (update)
  // keeps subtrees the form does not own -- assessment above all --
  // exactly as the database already holds them.
  function saveSchoolProfile(data){
    var sid=(data&&data.schoolId)||_sid;
    if(!sid) return Promise.reject(new Error('Open the admin portal for a school before saving its settings.'));
    if(typeof window!=='undefined' && window.RSMS_LOCAL && window.RSMS_LOCAL.mode==='lan')
      return Promise.reject(new Error('The offline appliance does not sync school settings yet. Save them from the cloud admin portal.'));
    if(!_ready||!_db) return Promise.reject(new Error('School information needs a Firebase connection. It is saved on this device; reconnect and save again.'));
    var payload=Object.assign({},data||{});
    delete payload.assessment; // has its own save path; never clobber info/assessment
    try{ payload.logoUrl=localStorage.getItem('rsms_school_logo')||payload.logoUrl||''; }catch(e){}
    payload.lastModified=Date.now();
    return _db.ref('schools/'+sid+'/info').update(payload);
  }

  function saveScores(cls, term, sess, data, touchedKeys){

    // RESULT SECURITY: no score edits once results for this class+term are published
    var _pubRaw = null;
    try{ _pubRaw = (_sid ? localStorage.getItem('rsms_'+_sid+'_published_results') : null) || localStorage.getItem('rsms_published_results'); }catch(e){}
    var _pub = {}; try{ _pub = JSON.parse(_pubRaw||'{}'); }catch(e){}
    if(_pub && _pub[cls] && _pub[cls][term]){
      try{ if(typeof toast==='function') toast('Results for '+cls+' ('+term+') are already published. Scores are locked.','error'); }catch(e){}
      return false;
    }
    // Write to both scoped and unscoped score localStorage keys
    var json = JSON.stringify(data);
    try{ localStorage.setItem(_scoreKey(cls,term,sess), json); }catch(e){}
    if(_sid){ try{ localStorage.setItem(_scoreScopedKey(cls,term,sess), json); }catch(e){} }
    // Write to Firebase under score_entries. Subject teachers share one class
    // node, so the cloud write touches only the rows this save actually edited
    // (or, when the caller does not say, every row it is handing over) and
    // never replaces the whole node: one teacher's save must not erase what
    // another subject teacher saved from a different device.
    var fbKey = _fbScoreKey(cls,term,sess);
    if(_sid){
      var keys = (touchedKeys && touchedKeys.length) ? touchedKeys : Object.keys(data||{});
      keys.forEach(function(entryKey){
        _write('schools/'+_sid+'/score_entries/'+fbKey+'/'+entryKey, (data||{})[entryKey] || null);
      });
    }
    return true; // accepted locally (and sent/queued); callers must not discard drafts on a lock refusal
  }

  function saveCTRemarks(data){
    if(!data||typeof data!=='object') data={}; else data=Object.assign({},data); // keyed map, never an array
    _lsSet('ct_remarks', data);
    if(_sid) _write('schools/'+_sid+'/ct_remarks', data);
  }

  // The result pipeline (CT -> HOD -> VP/Principal) must never die silently:
  // a forward the teacher saw as "sent" but that never reached the database
  // is worse than no forward. Same contract as saveCTRemarks: queue when the
  // connection is down, surface failures through the outbox. Returns
  // 'sent' (the write went out through the live connection) or 'queued'
  // (held on the device until it connects), so the caller can toast honestly.
  function saveResultPipeline(data){
    if(!data||typeof data!=='object') data={};
    _lsSet('result_pipeline', data);
    var state='sent';
    if(_sid){
      state = (_ready && _db) ? 'sent' : 'queued';
      _write('schools/'+_sid+'/result_pipeline', data);
    }else{
      state='queued';
    }
    return state;
  }

  function saveFeeSchedule(data){
    _lsSet('fee_schedule', data);
    if(_sid) _write('schools/'+_sid+'/fee_schedule', data);
  }

  function saveStreamConfig(data){
    _lsSet('stream_config', data);
    if(_sid) _write('schools/'+_sid+'/stream_config', data);
  }

  function saveClockLogs(data){
    _lsSet('clock_logs', data);
    if(_sid) _write('schools/'+_sid+'/clock_logs', data);
  }

  function saveBroadcasts(data){
    _lsSet('broadcasts', data);
    if(_sid) _write('schools/'+_sid+'/broadcasts', data);
  }

  function saveAssignments(data){
    _lsSet('assignments', data);
    if(_sid) _write('schools/'+_sid+'/assignments', data);
  }

  function saveFlwConfig(data){
    var json=JSON.stringify(data);
    try{ localStorage.setItem('rsms_flw_config', json); }catch(e){}
    if(_sid){
      try{ localStorage.setItem('rsms_'+_sid+'_flw_config', json); }catch(e){}
      _write('schools/'+_sid+'/flw_config', data);
    }
  }

  function pushPaymentAlert(rec){
    if(_sid&&_ready){
      // Push to notifications path so rsms-notifications.js picks it up
      _db.ref('schools/'+_sid+'/notifications').push({
        event:'parent_payment',
        data:{
          student:rec.student||'Unknown',
          class:rec.class||'--',
          amount:rec.amount||0,
          type:rec.type||'School Fee',
          method:rec.method||'Card',
          receiptNo:rec.receiptNo||''
        },
        from:rec.student||'Parent',
        fromRole:'parent',
        schoolId:_sid,
        createdAt:new Date().toISOString(),
        read:false
      });
    }
  }

  function listenPaymentAlerts(onAlert){
    if(!_ready||!_sid) return;
    _db.ref('schools/'+_sid+'/payment_alerts')
      .orderByChild('seen').equalTo(false)
      .on('child_added', function(snap){
        var val=snap.val();
        if(val && onAlert) onAlert(val, snap.key);
      });
  }

  function markAlertSeen(alertKey){
    if(_sid&&_ready){
      _db.ref('schools/'+_sid+'/payment_alerts/'+alertKey+'/seen').set(true);
    }
  }

  function saveAttendance(cls, date, data){
    var attKey = 'att_'+cls+'_'+date;
    _lsSet(attKey, data);
    if(_sid) _write('schools/'+_sid+'/attendance/'+cls.replace(/\s+/g,'_')+'/'+date, data);
  }

  function saveLogo(logoDataUrl){
    localStorage.setItem('rsms_school_logo', logoDataUrl);
    if(_sid) _write('schools/'+_sid+'/logo', logoDataUrl);
    var sc = JSON.parse(localStorage.getItem('rsms_school')||'{}');
    sc.logoUrl = logoDataUrl;
    _lsSet('school', sc);
    if(_sid) _write('schools/'+_sid+'/info', sc);
  }

  function saveSchool(data){
    _lsSet('school', data);
    _sid = data.schoolId||_sid;
    var dataWithLogo = Object.assign({}, data);
    dataWithLogo.logoUrl = localStorage.getItem('rsms_school_logo')||data.logoUrl||'';
    if(_sid) _write('schools/'+_sid+'/info', dataWithLogo);
    if(_sid && data.name){
      var pub = {
        schoolId:   data.schoolId,
        name:       data.name,
        plan:       data.plan||'Standard',
        state:      data.state||'',
        subdomain:  data.subdomain||'',
        brandColor: data.brandColor||'#d4a843',
        logoUrl:    localStorage.getItem('rsms_school_logo')||data.logoUrl||'',
        adminToken: data.adminToken||'',
        updatedAt:  new Date().toISOString()
      };
      _write('public_schools/'+_sid, pub);
      if(data.subdomain){
        _write('public_schools_by_subdomain/'+data.subdomain, pub);
      }
    }
  }

  // ── WARM CACHE ON PORTAL LOAD ───────────────────────────────
  // Fetches ALL school data from Firebase → writes to BOTH
  // scoped + unscoped localStorage keys so every portal works
  // Exposed for portals and tests: the one-time device-side session move.
  function remapSessionRecordsPublic(){ return remapSessionRecords(); }

  function warmCache(schoolId, onComplete){
    _sid = schoolId||_sid;
    if(!_sid){ if(onComplete) onComplete(false); return; }
    if(_ready) _setupListeners();
    if(!_ready||!_sid){ if(onComplete) onComplete(false); return; }

    var keys = ['students','staff','fees','ct_remarks',
                'fee_schedule','stream_config','broadcasts',
                'fee_structures','student_fees','payments','recurring',
                'recurring_schedule','expenses','wallet','audit_log',
                'info','clock_logs','clock_cfg','assignments', 'published_results', 'result_blocks'];
    var done  = 0;
    var total = keys.length + 3; // +1 score_entries, +1 attendance, +1 flw_config

    function tick(){
      done++;
      if(done>=total){
        try{ remapSessionRecords(); }catch(e){}
        if(onComplete) onComplete(true);
      }
    }

    keys.forEach(function(key){
      _db.ref('schools/'+_sid+'/'+key).once('value').then(function(snap){
        var val=snap.val();
        if(val!==null){
          if(key==='info'){
            // School info — write to rsms_school
            var json=JSON.stringify(val);
            try{ localStorage.setItem('rsms_school', json); }catch(e){}
            if(val.logoUrl) try{ localStorage.setItem('rsms_school_logo', val.logoUrl); }catch(e){}
          } else {
            if(Array.isArray(val) && KEYED_MAPS[key]) val={}; // legacy mangled cloud cache: rebuild from the next save
            var data = Array.isArray(val)?val.filter(Boolean):(typeof val==='object'?(KEYED_MAPS[key]?val:Object.values(val).filter(Boolean)):val);
            // Write to BOTH scoped and unscoped
            _lsSet(key, data);
          }
        }
        tick();
      }).catch(function(){ tick(); });
    });

    // Fetch all score entries
    _db.ref('schools/'+_sid+'/score_entries').once('value').then(function(snap){
      var val=snap.val();
      if(val){
        Object.keys(val).forEach(function(k){
          var json=JSON.stringify(val[k]);
          try{ localStorage.setItem('rsms_scores_'+k, json); }catch(e){}
          if(_sid){ try{ localStorage.setItem('rsms_'+_sid+'_scores_'+k, json); }catch(e){} }
        });
      }
      tick();
    }).catch(function(){ tick(); });

    // Fetch attendance records
    _db.ref('schools/'+_sid+'/attendance').once('value').then(function(snap){
      var val=snap.val();
      if(val){
        Object.keys(val).forEach(function(cls){
          Object.keys(val[cls]).forEach(function(date){
            var attKey='att_'+cls.replace(/_/g,' ')+'_'+date;
            var json=JSON.stringify(val[cls][date]);
            try{ localStorage.setItem('rsms_'+attKey, json); }catch(e){}
            if(_sid){ try{ localStorage.setItem('rsms_'+_sid+'_'+attKey, json); }catch(e){} }
          });
        });
      }
      tick();
    }).catch(function(){ tick(); });

    // Fetch Flutterwave config
    _db.ref('schools/'+_sid+'/flw_config').once('value').then(function(snap){
      var val=snap.val();
      if(val){
        var json=JSON.stringify(val);
        try{ localStorage.setItem('rsms_flw_config', json); }catch(e){}
        if(_sid){ try{ localStorage.setItem('rsms_'+_sid+'_flw_config', json); }catch(e){} }
      }
      tick();
    }).catch(function(){ tick(); });
  }

  // ── READ FUNCTIONS ───────────────────────────────────────────
  function _lsGet(key){
    // Scoped only while a school is active: the old unscoped fallback is
    // the cross-school bleed channel this change removes.
    if(_sid) return localStorage.getItem('rsms_'+_sid+'_'+key);
    return localStorage.getItem('rsms_'+key);
  }

  function dedupeById(arr){
    var seen={},out=[];
    arr.forEach(function(x){
      if(!x||typeof x!=='object') return;          // drop junk values (booleans, strings)
      if(!x.id) return;                            // every real record has an id
      var nm=String(x.surname||'')+String(x.firstname||'')+String(x.name||'');
      if(!nm.trim()) return;                       // drop nameless entries
      var k=String(x.id);
      if(seen[k]) return;
      seen[k]=1;
      out.push(x);
    });
    return out;
  }
  function getStudents(cb){
    var cached = JSON.parse(_lsGet('students')||'[]');
    if(cb) cb(cached);
    if(_ready&&_sid){
      _db.ref('schools/'+_sid+'/students').once('value').then(function(snap){
        var val=snap.val();
        if(val){
          var data=dedupeById(Array.isArray(val)?val.filter(Boolean):Object.values(val).filter(Boolean));
          _lsSet('students',data);
          if(cb) cb(data);
        }
      }).catch(function(){});
    }
    return cached;
  }

  function getStaff(cb){
    var cached = JSON.parse(_lsGet('staff')||'[]');
    if(cb) cb(cached);
    if(_ready&&_sid){
      _db.ref('schools/'+_sid+'/staff').once('value').then(function(snap){
        var val=snap.val();
        if(val){
          var data=dedupeById(Array.isArray(val)?val.filter(Boolean):Object.values(val).filter(Boolean));
          _lsSet('staff',data);
          if(cb) cb(data);
        }
      }).catch(function(){});
    }
    return cached;
  }

  function getFees(cb){
    var cached = JSON.parse(_lsGet('fees')||'[]');
    if(cb) cb(cached);
    if(_ready&&_sid){
      _db.ref('schools/'+_sid+'/fees').once('value').then(function(snap){
        var val=snap.val();
        if(val){
          var data=Array.isArray(val)?val.filter(Boolean):Object.values(val).filter(Boolean);
          _lsSet('fees',data);
          if(cb) cb(data);
        }
      }).catch(function(){});
    }
    return cached;
  }

  // ── HELPERS ──────────────────────────────────────────────────
  function setSchoolId(id){
    _sid = id;
    if(_ready) _setupListeners();
    _scheduleAuthGuard();
  }

  function isReady(){ return _ready; }  // _sid not required — warmCache can set it

  // ── PUBLIC API ───────────────────────────────────────────────
  return {
    init:             init,
    isReady:          isReady,
    setSchoolId:      setSchoolId,
    login:            login,
    refreshAuthClaims: refreshAuthClaims,
    logout:           logout,
    signOutSilent:    signOutSilent,
    currentUser:      currentUser,
    claims:           claims,
    authEnforced:     authEnforced,
    runAuthGuard:     runAuthGuard,
    FILE_ROLE:        FILE_ROLE,
    warmCache:        warmCache,
    // Saves
    saveStudents:     saveStudents,
    saveStaff:        saveStaff,
    saveFees:         saveFees,
    saveCollection:   saveCollection,
    saveScores:       saveScores,
    saveAssessment:   saveAssessment,
    saveSchoolProfile: saveSchoolProfile,
    saveCTRemarks:    saveCTRemarks,
    saveResultPipeline: saveResultPipeline,
    saveFeeSchedule:  saveFeeSchedule,
    saveStreamConfig: saveStreamConfig,
    saveBroadcasts:   saveBroadcasts,
    saveLogo:         saveLogo,
    saveClockLogs:    saveClockLogs,
    saveSchool:       saveSchool,
    saveAssignments:  saveAssignments,
    saveAttendance:   saveAttendance,
    saveFlwConfig:    saveFlwConfig,
    pushPaymentAlert: pushPaymentAlert,
    listenPaymentAlerts: listenPaymentAlerts,
    markAlertSeen:    markAlertSeen,
    // Reads
    getStudents:      getStudents,
    getStaff:         getStaff,
    getFees:          getFees,
    // Auto-save support
    recoverLocalScores: recoverLocalScores,
    recoverStrandedData: recoverStrandedData,
    recoverStrandedAttendance: recoverStrandedAttendance,
    recoverStrandedAssignments: recoverStrandedAssignments,
    recoverStrandedWorkflow: recoverStrandedWorkflow,
    recoverStrandedRemarks: recoverStrandedRemarks,
    remapSessionRecords: remapSessionRecordsPublic,
    syncPending:      function(){ return RSMSAutoSync ? RSMSAutoSync.pending() : 0; },
  };

})();

// Auto-init when script loads. Guard the public calls so an older page with
// rsms-config.js loaded late degrades without throwing during page startup.
if(typeof firebase!=='undefined'&&typeof RSMS_FB.init==='function'){
  RSMS_FB.init();
} else {
  window.addEventListener('load', function(){
    if(typeof firebase!=='undefined'&&typeof RSMS_FB.init==='function') RSMS_FB.init();
  });
}

// Run the guard as soon as the portal DOM exists, then retry after load for
// pages whose Firebase Auth asset arrives later.
if(typeof document!=='undefined'){
  if(document.readyState==='loading'){
    document.addEventListener('DOMContentLoaded', function(){
      if(typeof RSMS_FB.runAuthGuard==='function') RSMS_FB.runAuthGuard();
    });
  }else if(typeof RSMS_FB.runAuthGuard==='function'){
    setTimeout(function(){ RSMS_FB.runAuthGuard(); },0);
  }
}
window.addEventListener('load', function(){
  if(typeof RSMS_FB.init==='function') RSMS_FB.init();
  if(typeof RSMS_FB.runAuthGuard==='function') RSMS_FB.runAuthGuard();
});
