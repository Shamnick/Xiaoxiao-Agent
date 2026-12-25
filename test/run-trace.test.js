'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const T = require('../src/run-trace');
const { failRun } = require('../src/run-recovery');

test('run evidence copies facts, not prompts, arguments, receipts, answers or paths', () => {
  const t = T.createTrace();
  T.metric(t,{kind:'attempt'}, true);
  T.tool(t,{phase:'start',name:'write_file',detail:'private args'});
  T.interaction(t,'approval'); T.interaction(t,'approval',false);
  T.tool(t,{phase:'end',name:'write_file',outcome:'denied',workspaceFile:'/private/file'});
  T.delivery(t, 0, { bytesWritten:22, verification:'unconfirmed',path:'/private/file', evidence:{version:1,existence:{status:'present',method:'safe-readback',bytes:22},content:{status:'mismatch',method:'sha256-readback'},behavior:{status:'not_run',method:'not_applicable'}} });
  T.finish(t,'replied');
  T.metric(t,{kind:'attempt'});
  assert.equal(t.events.at(-1).kind,'replied');
  assert.equal(t.events.find(e=>e.kind==='file').verified,false);
  assert.equal(t.events.find(e=>e.kind==='file').evidence.content.status, 'mismatch');
  assert.deepEqual(t.events.map(e=>e.kind),['start','workerRequest','toolStart','approval','denied','toolEnd','file','replied']);
  assert(!JSON.stringify(t).includes('private'));
});

test('tool durations pair overlapping calls by host-generated event id', () => {
  const t = T.createTrace();
  const first = '11111111-1111-4111-8111-111111111111';
  const second = '22222222-2222-4222-8222-222222222222';
  T.tool(t,{phase:'start',name:'read_file',eventId:first,at:1000});
  T.tool(t,{phase:'start',name:'read_file',eventId:second,at:1100});
  T.tool(t,{phase:'end',name:'read_file',eventId:second,at:1650});
  T.tool(t,{phase:'end',name:'read_file',eventId:first,at:2400});
  const completed = t.events.filter(event => event.kind === 'toolEnd');
  assert.deepEqual(completed.map(event => event.durationMs), [550,1400]);
  assert.equal(JSON.stringify(t).includes('private/path'), false);
});

test('retention preserves start and final; app restart never invents a finish timestamp', () => {
  const t = T.createTrace();
  for (let i=0;i<130;i++) T.metric(t,{kind:'attempt'});
  assert.equal(t.events.length,96);
  assert.equal(t.count,131);
  assert.equal(t.events[0].kind,'start');
  const c = failRun({messages:[{role:'user'}],pendingRun:{userIndex:0,trace:t}},'restart');
  const previous = c.messages.at(-1).recovery.trace;
  assert.equal(previous.status,'interrupted');
  assert.equal(previous.events.at(-1).kind,'request');
  const next = T.createTrace(previous);
  assert.notEqual(next.id,previous.id);
  assert.equal(next.parent,previous.id);
  assert.equal(next.count,1);
});
