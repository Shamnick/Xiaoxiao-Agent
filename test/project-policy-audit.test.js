'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {audit,auditDelivery,records,clear} = require('../src/project-policy');

function fixture() {
  const data = new Map();
  return {read:(name, fallback)=>data.get(name) ?? fallback, write:(name,value)=>data.set(name,value), remove:name=>data.delete(name)};
}
const policy = {role:'admin',revision:'a'.repeat(64)};
const sha256 = 'b'.repeat(64);
const good = {verification:'matched',bytesWritten:4,evidence:{
  existence:{status:'present',bytes:4},content:{status:'matched',expectedSha256:sha256,observedSha256:sha256}
}};

test('managed delivery log requires matching readback and distinguishes recovery', () => {
  const store = fixture();
  const traceId = randomUUID();
  for (const saved of [{canceled:true}, {...good,verification:'unconfirmed'}, {...good,bytesWritten:5},
      {...good,evidence:{...good.evidence,content:{...good.evidence.content,observedSha256:'c'.repeat(64)}}}]) {
    auditDelivery(store,'A',policy,traceId,saved);
  }
  auditDelivery(store,'A',null,traceId,good);
  assert.deepEqual(records(store,'A',policy),[]);
  auditDelivery(store,'A',policy,traceId,{...good,recovered:true,path:'private-path'});
  const [row] = records(store,'A',policy);
  assert.deepEqual([row.event,row.sha256,row.traceId,row.bytes],['fileRecoveredVerified',sha256,traceId,4]);
  assert(!JSON.stringify(row).includes('private-path'));
  clear(store,'A',policy);
  assert.deepEqual(records(store,'A',policy),[]);
});

test('audit export preserves legacy rows and filters malformed or unrelated fields', () => {
  const store = fixture();
  audit(store,'A',policy,'export');
  const [old] = records(store,'A',policy);
  const traceId = randomUUID();
  const raw = [old, {...old,event:'modelAllowed',traceId:'private',sha256:'private'},
    {...old,event:'fileSavedVerified',traceId,sha256:[sha256],bytes:1}, {...old,actor:[old.actor]}, null,
    {...old,event:'toolAllowed',traceId,path:'private',bytes:8}];
  const exported = records({read:()=>raw},'A',policy);
  assert.deepEqual(exported,[old,{...old,event:'modelAllowed'},{...old,event:'toolAllowed',traceId}]);
  assert.throws(()=>records(store,'A',{role:'member'}),/角色/);
});
