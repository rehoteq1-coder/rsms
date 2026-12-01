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
const {loadPortal,fakeFirebase,flush}=require('./portal-harness');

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
