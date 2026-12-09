'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {aggregate} = require('../scripts/evaluation-report.cjs');

test('evaluation rates retain failures, missing observations and independent model and protocol strata',()=>{
  const row={schema:1,suite:'brief',mode:'fixture',protocol:'openai-compatible',model:'m',modelVersion:'r1',
    version:'1',build:'source',cases:[{name:'recover',passed:true,run:{firstTextMs:42},installedFiles:1},
      {name:'recover',passed:false,installedFiles:2},{name:'cancel',passed:false}]};
  const groups = aggregate([row,{...row,mode:'live'},{...row,modelVersion:'r2'},{...row,protocol:'anthropic'}]);
  assert.equal(groups.length,8);
  const [recover,cancel] = groups;
  assert.deepEqual([recover.successRate,recover.recoveryRate,recover.samples,recover.duplicateWrites,recover.meanFirstBodyMs,recover.firstBodySamples],
    [0.5,0.5,2,1,42,1]);
  assert.deepEqual([cancel.recoveryRate,cancel.duplicateWrites,cancel.meanFirstBodyMs],[null,null,null]);
});
