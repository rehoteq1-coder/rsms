'use strict';

/* Teacher-device → school-database reachability.

   Reported problem: "the data stored on teacher device will not synchronize
   to the school database". Each test below drives the REAL teacher portal
   functions in jsdom against the in-memory Firebase double and asserts the
   write reaches schools/<sid>/... — the node every other portal reads.

   The four gaps this covers (all found by driving the real pages):
     1. Mark Register (ATT.save) wrote localStorage only — attendance never
        left the teacher's browser.
     2. Lesson plans/notes/exams submitted via WF saveAll stayed on the
        device — HOD and VP saw an empty pending queue.
     3. Assignments were stored double-encoded (JSON.stringify passed into
        _set, which stringifies again), so the list was a string and
        renderAssignments threw instead of showing anything.
     4. The teacher page's saveStudents/saveStaff wrappers called a
        non-existent RSMS_FB.save.
*/

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {loadPortal,fakeFirebase,flush,setInput}=require('./portal-harness');

const SID='REH-TEST';
const CLASS='JSS 1',TERM='First Term',SESS='2025/2026';

function fixture(){
  const school={schoolId:SID,name:'Sync School',term:TERM,session:SESS,plan:'Standard'};
  const students=[{id:'s1',surname:'Ada',firstname:'A',class:CLASS}];
  return {
    school,students,
    local:{rsms_school:school,['rsms_'+SID+'_students']:students},
    session:{rsms_user:{id:'t1',name:'Teacher',role:'teacher',schoolId:SID,myClass:CLASS},rsms_auth:'true'}
  };
}

function openTeacher(fb,local,session){
  return loadPortal('rsms-teacher.html',{firebase:fb,localStorage:local,sessionStorage:session});
}

test('teacher sync: Mark Register reaches schools/<sid>/attendance', async ()=>{
  const {school,students,local,session}=fixture();
  const fb=fakeFirebase({schools:{[SID]:{info:school,students}}});
  const p=openTeacher(fb,local,session);
  try{
    p.window.RSMS_FB.setSchoolId(SID);
    const today=p.window.ATT.todayKey();
    p.window.ATT.save(CLASS,{s1:{status:'present'}});
    await flush(60);
    const path='schools/'+SID+'/attendance/'+CLASS.replace(/\s+/g,'_')+'/'+today;
    assert.ok(fb.writes.some(w=>w.path===path),'attendance written to the school database, not just the device');
    const stored=fb.state.schools[SID].attendance[CLASS.replace(/\s+/g,'_')][today];
    assert.equal(stored.s1.status,'present','the register the school database now holds');
    assert.deepEqual(p.errors,[]);
  }finally{ p.close(); }
});

test('teacher sync: a submitted lesson plan appears in the HOD pending queue', async ()=>{
  const {school,students,local,session}=fixture();
  const fb=fakeFirebase({schools:{[SID]:{info:school,students}}});
  const p=openTeacher(fb,local,session);
  try{
    p.window.RSMS_FB.setSchoolId(SID);
    p.window.WF.submit('plans',{subject:'Mathematics',topic:'Fractions',content:'x',by:'Teacher'});
    await flush(60);
    assert.ok(fb.writes.some(w=>w.path==='schools/'+SID+'/wf_plans'),'workflow collection pushed to the school database');
    const plans=fb.state.schools[SID].wf_plans;
    assert.ok(Array.isArray(plans)&&plans.length===1,'one submitted plan stored');
    assert.equal(plans[0].status,'submitted','it is waiting for HOD review');
    /* The HOD portal reads the same node on open. */
    const hod=loadPortal('rsms-hod.html',{firebase:fb,localStorage:local,sessionStorage:{rsms_user:{id:'h1',name:'HOD',role:'hod',schoolId:SID},rsms_auth:'true'}});
    try{
      await flush(40);
      const seen=hod.window.WF.getAll('plans');
      assert.equal(seen.length,1,'HOD sees the teacher submission');
      assert.equal(seen[0].topic,'Fractions');
    }finally{ hod.close(); }
    assert.deepEqual(p.errors,[]);
  }finally{ p.close(); }
});

test('teacher sync: an assignment is stored as a list and pushed to the school database', async ()=>{
  const {school,local,session}=fixture();
  local['rsms_'+SID+'_assignments']=[];
  const fb=fakeFirebase({schools:{[SID]:{info:school}}});
  const p=openTeacher(fb,local,session);
  try{
    p.window.RSMS_FB.setSchoolId(SID);
    const set=(id,v)=>{const e=p.document.getElementById(id);if(e)e.value=v;};
    const sel=p.document.getElementById('asgn-subject');
    if(sel&&!Array.from(sel.options).some(o=>o.value==='Mathematics')){
      const o=p.document.createElement('option');o.value='Mathematics';o.textContent='Mathematics';sel.appendChild(o);
    }
    set('asgn-class',CLASS);set('asgn-subject','Mathematics');set('asgn-title','Fractions HW');set('asgn-due','2026-12-05');
    p.window.createAssignment();
    await flush(60);
    const raw=JSON.parse(p.window.localStorage.getItem('rsms_'+SID+'_assignments'));
    assert.ok(Array.isArray(raw),'stored value is a list, not a stringified string');
    assert.equal(raw[0].title,'Fractions HW');
    const cloud=fb.state.schools[SID].assignments;
    assert.ok(Array.isArray(cloud)&&cloud.length===1,'assignment reached the school database');
    assert.equal(cloud[0].title,'Fractions HW');
    assert.doesNotThrow(()=>p.window.renderAssignments(),'the list renders instead of throwing');
    assert.deepEqual(p.errors,[]);
  }finally{ p.close(); }
});

test('teacher sync: legacy double-encoded assignments still render', async ()=>{
  const {school,local,session}=fixture();
  /* What the old build left on a teacher's device. */
  local['rsms_'+SID+'_assignments']=JSON.stringify(JSON.stringify([{id:'a1',title:'Old HW',by:'Teacher',cls:CLASS}]));
  const p=openTeacher(fakeFirebase({schools:{[SID]:{info:school}}}),local,session);
  try{
    p.window.initPortal(); /* establishes ME and MY_CLASS, as the page load does */
    assert.doesNotThrow(()=>p.window.renderAssignments(),'legacy value does not crash the page');
    assert.match(p.document.getElementById('assign-list').textContent,/Old HW/,'the existing assignment is shown');
    assert.deepEqual(p.errors,[]);
  }finally{ p.close(); }
});

test('teacher sync: roster saves use the real cloud writer, not the missing RSMS_FB.save', async ()=>{
  const {school,students,local,session}=fixture();
  const fb=fakeFirebase({schools:{[SID]:{info:school,students}}});
  const p=openTeacher(fb,local,session);
  try{
    assert.equal(typeof p.window.RSMS_FB.save,'undefined','RSMS_FB.save never existed');
    p.window.saveStudents(students);
    await flush(40);
    assert.ok(fb.writes.some(w=>w.path==='schools/'+SID+'/students'),'roster pushed to the school database');
    assert.deepEqual(p.errors,[]);
  }finally{ p.close(); }
});

test('class-teacher sync: Mark Register and workflow submissions reach the school database', async ()=>{
  const {school,students,local}=fixture();
  const session={rsms_user:{id:'ct1',name:'Class Teacher',role:'classteacher',schoolId:SID,myClass:CLASS},rsms_auth:'true'};
  const fb=fakeFirebase({schools:{[SID]:{info:school,students}}});
  const p=loadPortal('rsms-classteacher.html',{firebase:fb,localStorage:local,sessionStorage:session});
  try{
    p.window.RSMS_FB.setSchoolId(SID);
    const today=p.window.ATT.todayKey();
    p.window.ATT.save(CLASS,{s1:{status:'absent'}});
    p.window.WF.submit('notes',{subject:'Mathematics',topic:'Decimals',content:'x',by:'Class Teacher'});
    await flush(60);
    assert.ok(fb.writes.some(w=>w.path==='schools/'+SID+'/attendance/'+CLASS.replace(/\s+/g,'_')+'/'+today),'attendance pushed');
    assert.ok(fb.writes.some(w=>w.path==='schools/'+SID+'/wf_notes'),'workflow collection pushed');
    assert.equal(fb.state.schools[SID].wf_notes[0].status,'submitted','waiting for HOD review');
    assert.deepEqual(p.errors,[]);
  }finally{ p.close(); }
});

/* ── Scores ────────────────────────────────────────────────────────────
   Reported again: "why is the data of scores never get to the database".
   Three separate causes, each covered below. */

function scoreContext(p){
  const w=p.window, CLASS='JSS 1';
  const c=w.document.getElementById('sc-class');
  if(!Array.from(c.options).some(o=>o.value===CLASS)){
    const o=w.document.createElement('option');o.value=CLASS;o.textContent=CLASS;c.appendChild(o);
  }
  c.value=CLASS;
  const sel=w.document.getElementById('sc-subject');
  sel.innerHTML='<option value="">Select</option><option>Mathematics</option>';
  sel.value='Mathematics';
  w.document.getElementById('sc-term').value=TERM;
  w.document.getElementById('sc-session').value=SESS;
  w.loadScoreTable();
}

test('scores: a save reaches schools/<sid>/score_entries on a healthy connection', async ()=>{
  const {school,students,local,session}=fixture();
  const fb=fakeFirebase({schools:{[SID]:{info:Object.assign({},school,{assessment:{tests:2,ca1:20,ca2:20,ca3:0,exam:60}}),students}}});
  const p=openTeacher(fb,local,session);
  try{
    scoreContext(p);
    setInput(p.window,'ca1_s1','8');setInput(p.window,'ca2_s1','9');setInput(p.window,'exam_s1','55');
    p.window.saveTeacherScores();
    await flush(120);
    const entries=fb.state.schools[SID].score_entries;
    assert.ok(entries,'score_entries node written');
    const key=Object.keys(entries)[0];
    assert.equal(key,'JSS_1_First_Term_2025_2026','the Firebase key the other portals read');
    assert.equal(entries[key].s1_Mathematics.total,72);
    assert.deepEqual(p.errors,[]);
  }finally{ p.close(); }
});

test('scores: when the database is not connected the save is queued AND reported, never silently lost', async ()=>{
  const {school,students,local,session}=fixture();
  /* A Firebase namespace that is present but not initialised reproduces the
     real "not ready" window: SDK still loading, App Check pending, or a
     connection that dropped. */
  const p=loadPortal('rsms-teacher.html',{firebase:{apps:[],initializeApp(){},database(){throw new Error('not ready');},auth(){return{};}},
    localStorage:local,sessionStorage:session});
  const errors=[];
  try{
    /* The school has to be selected before any cloud path is attempted. */
    p.window.RSMS_FB.setSchoolId(SID);
    p.window.addEventListener('rsms:write-error',e=>errors.push((e.detail&&e.detail.message)||'error'));
    p.window.RSMS_FB.saveScores('JSS 1',TERM,SESS,{s1_Mathematics:{total:50}});
    await flush(120);
    const outbox=JSON.parse(p.window.localStorage.getItem('rsms_outbox')||'[]');
    assert.equal(outbox.length,1,'the save is held in the durable outbox');
    assert.match(outbox[0].path,/score_entries/);
    assert.equal(p.window.RSMS_FB.syncPending(),1,'the sync chip can count it');
    assert.ok(errors.length>0,'the page is told the save is pending, not that it succeeded');
  }finally{ p.close(); }
});

test('scores: a save that only reached the device is not announced as saved', async ()=>{
  const {school,students,local,session}=fixture();
  const p=loadPortal('rsms-teacher.html',{firebase:{apps:[],initializeApp(){},database(){throw new Error('not ready');},auth(){return{};}},
    localStorage:local,sessionStorage:session});
  try{
    p.window.RSMS_FB.setSchoolId(SID);
    scoreContext(p);
    setInput(p.window,'ca1_s1','8');setInput(p.window,'ca2_s1','9');setInput(p.window,'exam_s1','55');
    p.window.saveTeacherScores();
    await flush(120);
    const toast=p.document.getElementById('rsms-toast').textContent;
    assert.match(toast,/on this device/,'the teacher is told the scores are pending');
    assert.doesNotMatch(toast,/^Scores saved for/,'it is not announced as saved to the database');
  }finally{ p.close(); }
});

test('scores: LAN mode posts score_entries to the appliance server', async ()=>{
  const {school,students,local,session}=fixture();
  const p=openTeacher(fakeFirebase({}),local,session);
  const posted=[];
  try{
    p.window.fetch=(url,opts)=>{
      const body=opts&&opts.body?JSON.parse(opts.body):{};
      if(String(url).indexOf('/api/school/collections')===0){
        posted.push({collection:String(url).split('/').pop(),body:body});
      }
      return Promise.resolve({ok:true,status:200,json:()=>Promise.resolve({ok:true,collections:{}})});
    };
    p.window.RSMS_LOCAL={mode:'lan',schoolId:SID};
    p.window.eval(require('node:fs').readFileSync(require('node:path').join(__dirname,'..','offline','rsms-local-adapter.js'),'utf8'));
    await flush(120);
    scoreContext(p);
    setInput(p.window,'ca1_s1','8');setInput(p.window,'ca2_s1','9');setInput(p.window,'exam_s1','55');
    p.window.saveTeacherScores();
    await flush(200);
    const hit=posted.filter(function(x){ return x.collection==='score_entries'; });
    assert.equal(hit.length,1,'scores are posted to the appliance, not only localStorage');
    assert.equal(hit[0].body.rows.key,'JSS_1_First_Term_2025_2026','carries the cloud-key shape');
    assert.equal(hit[0].body.rows.rows.s1_Mathematics.total,72);
  }finally{ p.close(); }
});

/* ── Recovering data already stranded on devices ─────────────────────── */

test('recovery: data an old build left on the device is pushed without overwriting the database', async ()=>{
  const {school,students,local,session}=fixture();
  const today=new Date().toISOString().slice(0,10);
  const CLASS='JSS 1';
  /* What a teacher's device holds after months on a broken build. */
  local['rsms_'+SID+'_att_'+CLASS+'_'+today]=JSON.stringify({s1:{status:'present'}});
  local['rsms_wf_plans']=JSON.stringify([{id:'wf1',topic:'Fractions',status:'submitted',by:'Teacher'}]);
  local['rsms_'+SID+'_wf_notes']=JSON.stringify([{id:'wf2',topic:'Decimals',status:'submitted'}]);
  local['rsms_'+SID+'_assignments']=JSON.stringify([{id:'a1',title:'Old HW',cls:CLASS,by:'Teacher'}]);
  /* The database already holds its own rows — these must survive. */
  const fb=fakeFirebase({schools:{[SID]:{info:school,students,
    assignments:[{id:'cloud1',title:'Cloud HW'}],
    wf_plans:[{id:'cloudplan',topic:'Existing'}]}}});
  const p=loadPortal('rsms-teacher.html',{firebase:fb,localStorage:local,sessionStorage:session});
  try{
    p.window.RSMS_FB.setSchoolId(SID);
    const res=await p.window.RSMS_FB.recoverStrandedData();
    await flush(150);
    assert.ok(res.total>0,'something was recovered');
    const cloud=fb.state.schools[SID];
    assert.ok(cloud.attendance[CLASS.replace(/\s+/g,'_')][today],'attendance reached the database');
    assert.deepEqual(cloud.assignments.map(a=>a.id),['cloud1','a1'],'existing row kept, local row added');
    assert.deepEqual(cloud.wf_plans.map(a=>a.id),['cloudplan','wf1'],'existing plan kept, local plan added');
    assert.deepEqual(cloud.wf_notes.map(a=>a.id),['wf2'],'notes recovered');
    assert.deepEqual(p.errors,[]);
  }finally{ p.close(); }
});

test('recovery: a register the database already holds is left alone', async ()=>{
  const {school,students,local,session}=fixture();
  const today=new Date().toISOString().slice(0,10);
  const CLASS='JSS 1';
  local['rsms_'+SID+'_att_'+CLASS+'_'+today]=JSON.stringify({s1:{status:'present'}});
  /* Same register already recorded in the database with different detail. */
  const fb=fakeFirebase({schools:{[SID]:{info:school,students,
    attendance:{[CLASS.replace(/\s+/g,'_')]:{[today]:{s1:{status:'absent',markedBy:'Admin'}}}}}}});
  const p=loadPortal('rsms-teacher.html',{firebase:fb,localStorage:local,sessionStorage:session});
  try{
    p.window.RSMS_FB.setSchoolId(SID);
    const res=await p.window.RSMS_FB.recoverStrandedAttendance();
    await flush(120);
    assert.equal(res.added,0,'nothing overwritten');
    assert.equal(fb.state.schools[SID].attendance[CLASS.replace(/\s+/g,'_')][today].s1.status,'absent',
      'the database keeps its own record');
  }finally{ p.close(); }
});

test('recovery: nothing local means nothing is written', async ()=>{
  const {school,students,local,session}=fixture();
  const fb=fakeFirebase({schools:{[SID]:{info:school,students}}});
  const p=loadPortal('rsms-teacher.html',{firebase:fb,localStorage:local,sessionStorage:session});
  try{
    p.window.RSMS_FB.setSchoolId(SID);
    const before=fb.writes.length;
    const res=await p.window.RSMS_FB.recoverStrandedData();
    await flush(100);
    assert.equal(res.total,0);
    assert.equal(fb.writes.length,before,'an empty device writes nothing');
  }finally{ p.close(); }
});

test('recovery: on the LAN appliance it says there is nothing to recover instead of claiming a push', async ()=>{
  const {school,students,local,session}=fixture();
  local['rsms_wf_plans']=JSON.stringify([{id:'wf1',topic:'Fractions',status:'submitted'}]);
  const fb=fakeFirebase({schools:{[SID]:{info:school,students}}});
  const p=openTeacher(fb,local,session);
  try{
    p.window.RSMS_LOCAL={mode:'lan',schoolId:SID};   /* Firebase writes are disabled here */
    p.window.RSMS_FB.setSchoolId(SID);
    const before=fb.writes.length;
    const res=await p.window.RSMS_FB.recoverStrandedData();
    await flush(100);
    assert.equal(res.lan,true,'LAN mode is reported to the caller');
    assert.equal(res.total,0);
    assert.equal(fb.writes.length,before,'no write is attempted that the mode would discard');
  }finally{ p.close(); }
});
