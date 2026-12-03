'use strict';
/* v3.3.60: the HOD pipeline list reads score counts live from the school
   database instead of the device copy, and a class whose live count is 0
   cannot be approved or forwarded. */
const {test}=require('node:test'); const assert=require('node:assert/strict');
const {loadPortal,fakeFirebase,flush}=require('./portal-harness');
const SID='REH-TEST';
function baseLocal(){
  const school={schoolId:SID,name:'Pipe School',term:'First Term',session:'2026/2027'};
  const students=[{id:'sA',name:'Ada',class:'Primary 3'},{id:'sB',name:'Ben',class:'Primary 3'},
    {id:'sC',name:'Chi',class:'JSS3'},{id:'sD',name:'Dee',class:'Primary 2'}];
  return {rsms_school:school,['rsms_'+SID+'_students']:students};
}
function session(){return {rsms_user:{id:'h1',name:'HOD',role:'hod',schoolId:SID},rsms_auth:'true'};}
test('pipeline counts read live scores; 0-entry submitted class cannot be approved',async()=>{
  const fb=fakeFirebase({schools:{[SID]:{
    info:{schoolId:SID,term:'First Term',session:'2026/2027'},
    result_pipeline:{'Primary 2':{'First Term':1}},
    score_entries:{
      'Primary_3_First_Term_2026_2027':{'sA_Mathematics':{stuId:'sA',ca1:5},'sB_English':{stuId:'sB',ca1:5}},
      'JSS3_First_Term_2025_2026':{'sC_Math':{stuId:'sC',ca1:5}}, // other session: must not count
    }}}});
  const hod=loadPortal('rsms-hod.html',{firebase:fb,localStorage:baseLocal(),sessionStorage:session()});
  try{
    hod.window.document.getElementById('hod-res-term').value='First Term';
    hod.window.renderHODPipeline();
    await flush(hod);
    const html=hod.document.getElementById('hod-pipeline-content').textContent;
    assert.match(html,/2 score entries/,'live count must paint for Primary 3');
    assert.match(html,/Primary 3[\s\S]{0,300}?2 score entries/,'Primary 3 keeps normal waiting flow with live count');
    assert.match(html,/nothing to forward/,'Primary 2 must warn there is nothing to forward');
    assert.doesNotMatch(html,/Approve & Forward/,'Primary 2 approve button must be hidden');
    assert.match(html,/Return to CT/,'Primary 2 keeps the return button');
    assert.doesNotMatch(html,/JSS3[\s\S]{0,200}1 score entries/,'other-session rows must not count');
    assert.deepEqual(hod.errors,[],hod.window.location.href);
  }finally{await flush();hod.close();}
});
