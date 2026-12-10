'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {aggregate} = require('../scripts/evaluation-report.cjs');
const {budgetFen, selectedScenarios} = require('../scripts/phase-two-model-qa.cjs');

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
