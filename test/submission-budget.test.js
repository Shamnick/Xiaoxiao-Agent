'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {mkdtempSync,rmSync} = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {Store} = require('../src/store');
const budget = require('../src/submission-budget');
const {runAgent} = require('../src/providers');
const {runMediaWorkflow} = require('../src/media-workflow');

function setup(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(),'xiaoxiao-budget-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db = new Store(dir);
  const p = {id:'fixture', kind:'ollama',model:'model',baseUrl:'http://127.0.0.1:1/v1',stream:false};
  p.beforeSubmit = operation => budget.reserve(db,p,operation);
  return {db,p};
}
test('concurrent submissions share a durable daily cap and a failed transport retains its reservation', async t=>{
  const {db,p} = setup(t);
  budget.configure(db,p,'text',100,60,20);
  let calls = 0;
  const request = async () => {calls++; throw Error('connection lost');};
  const results = await Promise.allSettled([1,2].map(()=>runAgent(p,[{role:'user',content:'ok'}],{request})));
  assert.equal(calls,1);
  assert.match(results[0].reason.message,/lost/);
  assert.match(results[1].reason.message,/不足/);
  const totals = budget.inspect(new Store(db.root),p,'text');
  assert.deepEqual([totals.count,totals.reserved,totals.estimated,totals.samples],[1,60,20,1]);
});
test('estimate alone cannot qualify a submission and a media budget refusal creates no unknown receipt',async t=>{
  const {db,p} = setup(t);
  budget.configure(db,p,'image',300,null,20);
  await assert.rejects(runMediaWorkflow(p,{kind:'image',prompt:'poster',providerId:p.id},{request:()=>assert.fail('network')},
    {read(){}, write(){assert.fail('receipt')}}),/缺少/);
  budget.configure(db,p,'video',300,100);
  assert.throws(()=>budget.reserve(db,{...p,id:'other'},'video'),/缺少/);
  assert.throws(()=>budget.reserve(db,{...p,baseUrl:p.baseUrl+'/changed'},'video'),/缺少/);
  assert.throws(()=>budget.reserve(db,p,'audio'),/缺少/);
});
test('each physical retry reserves separately and disabled budgets permit unpriced requests',async t=>{
  const {db,p} = setup(t);
  budget.reserve(db,p,'text');
  budget.configure(db,p,'text',100,100,0);
  let calls=0;
  await assert.rejects(runAgent({...p,stream:true},[{role:'user',content:'ok'}],{
    onMetric(){},request:async()=>{calls++;return new Response('unsupported stream_options',{status:400});}
  }),/不足/);
  assert.equal(calls,1);
});
