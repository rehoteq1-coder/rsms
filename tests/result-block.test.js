'use strict';
/* v3.3.59: the school admin can block or unblock a student's result for
   unpaid fees. Blocked students see a withheld note on the student portal
   and parent portal, are skipped in result emails, and their cards are
   never rendered for student/parent viewers on the shared result page. */
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {loadPortal,fakeFirebase,flush}=require('./portal-harness');
const SID='REH-TEST';
const CLASS='JSS 1',TERM='First Term',SESS='2025/2026';
const SCOPED='rsms_'+SID+'_scores_'+'JSS_1_First_Term_2025_2026';
function baseStorage(){
  const school={schoolId:SID,name:'Block School',term:TERM,session:SESS};
  const students=[{id:'s1',surname:'Okafor',firstname:'Ada',class:CLASS,reg:'001',parentEmail:'parent@example.com'}];
  const score={stuId:'s1',student:'Okafor Ada',class:CLASS,subject:'Mathematics',term:TERM,session:SESS,ca1:10,ca2:10,exam:30,total:50};
  const local={rsms_school:school,['rsms_'+SID+'_students']:students,[SCOPED]:{s1_Mathematics:score},
    ['rsms_'+SID+'_published_results']:{[CLASS]:{[TERM]:true}}};
  return {school,students,score,local};
}
function session(role,extra={}){return {rsms_user:Object.assign({id:role+'1',name:role+' user',role,schoolId:SID},extra),rsms_auth:'true'};}

test('student and parent portals hide a blocked student\'s result',async()=>{
  const {school,students,score,local}=baseStorage();
  local['rsms_'+SID+'_result_blocks']={s1:{blocked:true,reason:'Unpaid fees'}};
  const fb=fakeFirebase({schools:{[SID]:{info:school,students:Object.fromEntries(students.map(s=>[s.id,s])),
    score_entries:{JSS_1_First_Term_2025_2026:{s1_Mathematics:score}},result_blocks:{s1:{blocked:true,reason:'Unpaid fees'}}}}});
  const pages=[];
  try{
    const student=loadPortal('rsms-student.html',{firebase:fb,localStorage:local,sessionStorage:session('student',{id:'s1',name:'Okafor Ada',class:CLASS})});
    pages.push(student);
    student.window.MY_ID='s1';student.window.MY_NAME='Okafor Ada';student.window.MY_CLASS=CLASS;
    student.window.renderResults();
    assert.match(student.document.getElementById('s-results-list').textContent,/Result withheld/);
    const parent=loadPortal('rsms-parent.html',{firebase:fb,localStorage:local,sessionStorage:session('parent',{childId:'s1',childName:'Okafor Ada',class:CLASS})});
    pages.push(parent);
    parent.window.CHILD_ID='s1';parent.window.CHILD_NAME='Okafor Ada';parent.window.CHILD_CLASS=CLASS;
    parent.window.renderChildResults();
    assert.match(parent.document.getElementById('p-results-list').textContent,/Result withheld/);
    for(const p of pages)assert.deepEqual(p.errors,[],p.window.location.href);
  }finally{await flush();pages.forEach(p=>p.close());}
});

test('unblocked students keep their results and the admin toggle writes the block',async()=>{
  const {school,students,score,local}=baseStorage();
  const fb=fakeFirebase({schools:{[SID]:{info:school,students:Object.fromEntries(students.map(s=>[s.id,s])),
    score_entries:{JSS_1_First_Term_2025_2026:{s1_Mathematics:score}}}}});
  const pages=[];
  try{
    const student=loadPortal('rsms-student.html',{firebase:fb,localStorage:local,sessionStorage:session('student',{id:'s1',name:'Okafor Ada',class:CLASS})});
    pages.push(student);
    student.window.MY_ID='s1';student.window.MY_NAME='Okafor Ada';student.window.MY_CLASS=CLASS;
    student.window.renderResults();
    assert.match(student.document.getElementById('s-results-list').textContent,/Mathematics/);

    const admin=loadPortal('rsms-admin.html',{firebase:fb,localStorage:student.storage(),sessionStorage:session('admin')});
    pages.push(admin);
    admin.window.renderStudents();
    const row=admin.document.querySelector('.stu-row');
    assert.ok(row,'student row renders');
    const bBtn=[...admin.document.querySelectorAll('.stu-row .icon-btn')].find(b=>b.innerHTML.includes('\ud83d\udd13'));
    assert.ok(bBtn,'block button renders for admin');
    // Unblock path is immediate; block path asks for confirmation.
    admin.window.saveResultBlocksAdmin({s1:{blocked:true,reason:'Unpaid fees',by:'admin',at:1}});
    assert.deepEqual(JSON.parse(admin.window.localStorage.getItem('rsms_'+SID+'_result_blocks')),{s1:{blocked:true,reason:'Unpaid fees',by:'admin',at:1}});
    assert.deepEqual(fb.state.schools[SID].result_blocks,{s1:{blocked:true,reason:'Unpaid fees',by:'admin',at:1}});
    for(const p of pages)assert.deepEqual(p.errors,[],p.window.location.href);
  }finally{await flush();pages.forEach(p=>p.close());}
});
