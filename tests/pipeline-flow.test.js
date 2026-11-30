// Result forwarding flow (v3.3.28): the pipeline and the published flag live in
// the school database so submissions and approvals cross devices; basic classes
// (Creche, Baby Class, Nursery, KG, Primary) publish through the Head Teacher
// after HOD approval, secondary classes (JSS/SSS) publish through the Principal
// after VP approval; the class teacher's comment and signature ride along.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

const PAGES = ['rsms-hod.html', 'rsms-vp.html', 'rsms-hm.html', 'rsms-principal.html'];

const basicRxOf = src => {
  const m = src.match(/function _rpIsBasic\(cls\)\{ return \/(.+?)\/i\.test/);
  assert.ok(m, '_rpIsBasic defined');
  return new RegExp(m[1], 'i');
};
const mergeFnOf = src => {
  const m = src.match(/function _rpMergeObj\(cloud, local\)\{[\s\S]*?\n\}/);
  assert.ok(m, '_rpMergeObj defined');
  return new Function('cloud', 'local', 'var f=' + m[0] + '; return f(cloud, local);');
};

for (const f of PAGES) {
  test(f + ': class routing helper exists', () => {
    const rx = basicRxOf(read(f));
    for (const c of ['Creche', 'Baby Class', 'Nursery 1', 'KG 2', 'Primary 5', 'Basic 3', 'Pre-Nursery']) {
      assert.ok(rx.test(c), c + ' is basic');
    }
    for (const c of ['JSS 1', 'SSS 2', 'Secondary 2', 'JSS1A']) {
      assert.ok(!rx.test(c), c + ' is secondary');
    }
  });

  test(f + ': pipeline helpers present (cloud load + pub flag load)', () => {
    const src = read(f);
    assert.ok(src.includes('function RP_load(cb)'), 'RP_load defined');
    assert.ok(src.includes("ref('schools/'+id+'/result_pipeline')"), 'pipeline cloud node read');
    assert.ok(src.includes('function RP_loadPub(cb)'), 'RP_loadPub defined');
    assert.ok(src.includes("ref('schools/'+id+'/published_results')"), 'published flag cloud node read');
    assert.ok(src.includes('function RP_ctSigHtml'), 'CT signature carried');
    assert.ok(src.includes('function RP_loadSigs'), 'signatures fetched from the school database');
  });

  test(f + ': boot sync runs on portal load', () => {
    const src = read(f);
    assert.ok(src.includes("RP_load(function(){}); if(typeof RP_loadPub==='function') RP_loadPub(function(){});"), 'initPortal boots the cloud sync');
  });
}

test('merge: cloud wins, local-only keys survive, stage numbers keep the furthest', () => {
  const merge = mergeFnOf(read('rsms-hod.html'));
  const cloud = { 'Primary 1': { 'First Term': 1, 'First Term_ct_note': 'Good cohort' } };
  const local = { 'Primary 1': { 'First Term': 2, 'First Term_hod_note': 'checked' }, 'JSS 1': { 'First Term': 3 } };
  const m = merge(cloud, local);
  assert.strictEqual(m['Primary 1']['First Term'], 2, 'furthest stage wins');
  assert.strictEqual(m['Primary 1']['First Term_ct_note'], 'Good cohort', 'cloud note wins');
  assert.strictEqual(m['Primary 1']['First Term_hod_note'], 'checked', 'local-only note survives');
  assert.strictEqual(m['JSS 1']['First Term'], 3, 'local-only class survives');
});

test('merge: offline approval ahead of a stale cloud copy is kept', () => {
  const merge = mergeFnOf(read('rsms-hm.html'));
  const m = merge({ 'KG 2': { 'First Term': 1 } }, { 'KG 2': { 'First Term': 2 } });
  assert.strictEqual(m['KG 2']['First Term'], 2);
});

test('merge: an empty cloud note does not erase a local one', () => {
  const merge = mergeFnOf(read('rsms-principal.html'));
  const m = merge({ 'Primary 2': { 'First Term_ct_note': '' } }, { 'Primary 2': { 'First Term_ct_note': 'kept' } });
  assert.strictEqual(m['Primary 2']['First Term_ct_note'], 'kept');
});

test('classteacher: submission merges with the school database before writing', () => {
  const src = read('rsms-classteacher.html');
  assert.ok(src.includes('function RP_loadCT(cb)'), 'RP_loadCT defined');
  assert.ok(src.includes('function submitCTForward(){\n  var cls=MY_CLASS'), 'submitCTForward intact');
  const body = src.match(/function submitCTForward\(\)\{[\s\S]*?\n\}/)[0];
  assert.ok(body.includes('RP_loadCT(function(p){'), 'submission reads the merged pipeline');
  assert.ok(body.includes("term+'_ct_note'"), 'CT comment stored');
  assert.ok(body.includes("term+'_ct_name'"), 'CT name stored');
});

test('HOD: approve routes basic classes to the Head Teacher, others to the VP', () => {
  const src = read('rsms-hod.html');
  const body = src.match(/function hodApproveClass\(cls,term\)\{[\s\S]*?\n\}\n\n/)[0];
  assert.ok(body.includes('RP_load(function(p){'), 'approve reads the merged pipeline');
  assert.ok(body.includes("_rpIsBasic(cls)?cls+' approved & sent to the Head Teacher for publishing"), 'basic routing toast');
  assert.ok(body.includes("cls+' approved & forwarded to VP"), 'secondary routing toast');
});

test('VP: basic classes show the no-VP-step note; approvals still go to the Principal', () => {
  const src = read('rsms-vp.html');
  assert.ok(src.includes('No VP step needed'), 'basic-class note shown');
  const body = src.match(/function vpApproveClass\(cls,term\)\{[\s\S]*?\n\}\n\n/)[0];
  assert.ok(body.includes('RP_load(function(p){'), 'approve reads the merged pipeline');
});

test('Head Teacher: publishes basic classes after HOD approval, no self-approval', () => {
  const src = read('rsms-hm.html');
  const rp = src.match(/function _renderPublishPageBody\(pipeline,pub,sigs\)\{[\s\S]*?\n\}\n/)[0];
  assert.ok(rp.includes('Awaiting HOD approval'), 'basic classes wait for the HOD');
  assert.ok(rp.includes("publishClass(\\''+cls"), 'basic classes get the publish button at stage 2');
  assert.ok(rp.includes('With the Principal for publishing'), 'secondary classes are not published here');
  assert.ok(!/Approve First/.test(src), 'self-approval button removed');
  const ac = src.match(/function approveClass\(cls,term\)\{[\s\S]*?\n\}/)[0];
  assert.ok(!ac.includes("pipeline[cls][term]=3"), 'no stage-3 self-approval');
  const pa = src.match(/function publishAll\(\)\{[\s\S]*?\n\}\n/)[0];
  assert.ok(pa.includes('RP_loadPub(function(pub){'), 'publish-all reads the school database');
  assert.ok(pa.includes('_rpIsBasic(cls)?stage>=2:stage>=3'), 'publish-all gating by class type');
});

test('Principal: publishes secondary classes after VP approval, no self-approval', () => {
  const src = read('rsms-principal.html');
  const rp = src.match(/function _renderPublishPageBody\(pipeline,pub,sigs\)\{[\s\S]*?\n\}\n/)[0];
  assert.ok(rp.includes('Awaiting VP approval'), 'secondary classes wait for the VP');
  assert.ok(rp.includes('Head Teacher publishes basic-class results'), 'basic classes are not published here');
  assert.ok(!/Approve First/.test(src), 'self-approval button removed');
  const ac = src.match(/function approveClass\(cls,term\)\{[\s\S]*?\n\}/)[0];
  assert.ok(!ac.includes("pipeline[cls][term]=3"), 'no stage-3 self-approval');
  const pa = src.match(/function publishAll\(\)\{[\s\S]*?\n\}\n/)[0];
  assert.ok(pa.includes('!_rpIsBasic(cls)&&stage>=3'), 'publish-all is secondary-only');
});

test('publish writes the flag to the school database from HM and Principal', () => {
  for (const f of ['rsms-hm.html', 'rsms-principal.html']) {
    const src = read(f);
    const pc = src.match(/function publishClass\(cls,term\)\{[\s\S]*?\n\}\n/)[0];
    assert.ok(pc.includes("RP_loadPub(function(pub){"), f + ': publish reads the merged flag');
    assert.ok(pc.includes("_lsset('published_results',pub)"), f + ': publish writes the flag (which syncs out)');
  }
});

test('results-print: the publish gate syncs the flag from the school database on load', () => {
  const src = read('rsms-results-print.html');
  assert.ok(src.includes("rpPull('published_results')"), 'published flag pulled on load');
  assert.ok(src.includes("rpPull('result_pipeline')"), 'pipeline pulled on load');
});
