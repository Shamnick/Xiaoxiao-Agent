'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {receiptState, runMediaWorkflow} = require('../src/media-workflow');
const p = {baseUrl:'http://localhost/v1', kind:'ollama', model:'fixture'};
const input = {kind:'image', providerId:'fixture', prompt:'private text'};
function ledger() {
  let row;
  return {read:() => row, write:value => { row = value; }};
}

test('a signed status URL is used live but not written to the receipt; unknown/recovery never resubmits', async () => {
  const slot = ledger(), calls = [];
  const settings = {pollDelayMs:0, request:async (url, init) => {
    calls.push(init.method || 'GET');
    if (calls.length === 1) {
      assert.equal(receiptState(slot.read()), 'unknown');
      return Response.json({status_url:'/v1/job/1?sig=mock-secret'});
    }
    assert(url.endsWith('?sig=mock-secret'));
    return new Response('',{status:503});
  }};
  await assert.rejects(runMediaWorkflow(p,input,settings,slot), /503/);
  assert.deepEqual(Object.keys(slot.read()).sort(),['connection','kind']);
  for (const flags of [{},{resume:true},{resume:true,kind:'audio'},{cancelRemote:true}]) {
    await assert.rejects(runMediaWorkflow(p,{...input,...flags},settings,slot));
  }
  assert.deepEqual(calls,['POST','GET']);
});

test('poll failure reported by provider is terminal, rejected submission is not a live job', async () => {
  const slot = ledger();
  let count = 0;
  const settings = {pollDelayMs:0,request:async () => ++count === 1 ? Response.json({status_url:'/v1/job/2'}) : Response.json({status:'failed'})};
  await assert.rejects(runMediaWorkflow(p,input,settings,slot), /服务端报告/);
  assert.equal(receiptState(slot.read()), 'failed');
  await assert.rejects(runMediaWorkflow(p,{...input,resume:true},settings,slot));
  assert.equal(count,2);
  const second = ledger();
  await assert.rejects(runMediaWorkflow(p,input,{request:async()=>new Response(null,{status:400})},second), /HTTP 400/);
  assert.equal(receiptState(second.read()), null);
});
