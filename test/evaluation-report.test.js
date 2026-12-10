'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {aggregate} = require('../scripts/evaluation-report.cjs');
const {budgetFen, selectedScenarios, inspectFailedOutput} = require('../scripts/phase-two-model-qa.cjs');

test('evaluation rates retain failures, missing observations and independent model and protocol strata',()=>{
  const row={schema:1,suite:'brief',mode:'fixture',protocol:'openai-compatible',model:'m',modelVersion:'r1',
    version:'1',build:'source',cases:[{name:'recover',passed:true,run:{firstTextMs:42},installedFiles:1},
      {name:'recover',passed:false,installedFiles:2},{name:'cancel',passed:false}]};
  const groups = aggregate([row,{...row,mode:'live',requests:3,cases:row.cases.map(c=>({...c,requests:1}))},{...row,modelVersion:'r2'},{...row,protocol:'anthropic'}]);
  assert.equal(groups.length,8);
  const [recover,cancel] = groups;
  assert.deepEqual([recover.successRate,recover.recoveryRate,recover.samples,recover.duplicateWrites,recover.meanFirstBodyMs,recover.firstBodySamples],
    [0.5,0.5,2,1,42,1]);
  assert.deepEqual([cancel.recoveryRate,cancel.duplicateWrites,cancel.meanFirstBodyMs],[null,null,null]);
});

test('live request budgets use positive integer fen within the selected total', () => {
  for (const value of [undefined, '', '0', '-1', '0.5', '2001', 'Infinity']) {
    assert.throws(() => budgetFen(value, 2000), /费用预留/);
  }
  assert.equal(budgetFen('150', 2000), 150);
  assert.equal(budgetFen('2000', 2000), 2000);
});

test('actual live model failures count but a budget refusal before transport does not', () => {
  const run = {schema:1, mode:'live', cases:[
    {name:'normal', passed:false, requests:1, installedFiles:0},
    {name:'redirect', passed:false, requests:0, installedFiles:0}
  ]};
  assert.deepEqual(aggregate([{...run, requests:0}]), []);
  const [normal, ...rest] = aggregate([{...run, requests:1}]);
  assert.equal(normal.scenario, 'normal');
  assert.equal(normal.samples, 1);
  assert.equal(normal.successRate, 0);
  assert.equal(normal.transportRequests, 1);
  assert.deepEqual(rest, []);
  for (const requests of [undefined, -1, '1', 2]) {
    assert.deepEqual(aggregate([{...run, requests:1, cases:[{name:'normal', passed:true, requests}]}]), []);
  }
});

test('a single paid retest selects only the requested scenario', () => {
  assert.deepEqual(selectedScenarios([]), ['normal','redirect','cancel','recover']);
  assert.deepEqual(selectedScenarios(['--case=cancel','--live']), ['cancel']);
  for (const args of [['--case='], ['--case=all'], ['--case=cancel','--case=normal'], ['--typo']]) {
    assert.throws(() => selectedScenarios(args));
  }
});

test('failed runs distinguish missing, invalid and readable PDFs without following links', async t => {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const dir = await fs.mkdtemp(path.join(require('node:os').tmpdir(),'xiaoxiao-qa-output-'));
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  const file = path.join(dir,'brief.pdf');
  assert.deepEqual(await inspectFailedOutput(file,false),{exists:false});
  await fs.writeFile(file,'fixture');
  const valid = (actual, revised) => {
    assert.equal(actual,file);
    assert.equal(revised,true);
    return {pages:1,contentChecked:true};
  };
  assert.deepEqual(await inspectFailedOutput(file,true,valid),{exists:true,pages:1,contentChecked:true});
  assert.deepEqual(await inspectFailedOutput(file,false,()=>{throw Error('invalid PDF');}),{exists:true,contentChecked:false});
  const link = path.join(dir,'other.pdf');
  await fs.symlink(file,link);
  let inspected = false;
  assert.deepEqual(await inspectFailedOutput(link,false,()=>{inspected=true;}),{exists:true,contentChecked:false});
  assert.equal(inspected,false);
});

test('recovery latency starts at resume and token reports cover only observed requests', () => {
  const phase = (calls, tokens, reports, firstTextMs) => ({calls, firstTextMs,
    usage:{totalTokens:tokens, totalReports:reports, completeReports:reports}});
  const before = phase(2, 17, 1, 400);
  const after = {...phase(1, 0, 1, 90), restarted:true};
  const cases = [
    {name:'recover', requests:3, passed:true, beforeRestart:before, run:after},
    {name:'recover', requests:2, passed:false, beforeRestart:before, diagnostics:before},
    {name:'recover', requests:1, passed:false, diagnostics:phase(1,null,0,700)},
    {name:'cancel', requests:1, passed:false, diagnostics:phase(1,null,0,50)}
  ];
  const [recover,cancel] = aggregate([{schema:1, mode:'live', requests:7, cases}]);
  assert.equal(recover.transportRequests,6);
  assert.equal(recover.reportedTokens,34);
  assert.equal(recover.totalTokenReports,3);
  assert.equal(recover.completeTokenReports,3);
  assert.equal(recover.meanFirstBodyMs,90);
  assert.equal(recover.firstBodySamples,1);
  assert.equal(cancel.reportedTokens,null);
  assert.equal(cancel.meanFirstBodyMs,50);
});
