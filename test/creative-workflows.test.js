'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Workflows = require('../src/creative-workflows');

const scope = 'project:11111111-1111-4111-8111-111111111111';
const workflowId = '22222222-2222-4222-8222-222222222222';
const posterHash = 'a'.repeat(64);
const replacementHash = 'b'.repeat(64);
const requestVideo = '33333333-3333-4333-8333-333333333333';
const requestVoice = '44444444-4444-4444-8444-444444444444';

function memoryStore() {
  const data = {};
  return {
    read(name, fallback) { return data[name] ?? fallback; },
    write(name, value) { data[name] = structuredClone(value); }
  };
}
function poster({versionId='launch:original', sha256=posterHash, number=0}={}) {
  return {
    versionId, number, title:'让灵感成形。', body:'一起试做。', voice:'让灵感成形。',
    sha256, bytes:128, width:1024, height:1024,
    path:'Creative/' + workflowId + '-' + sha256 + '.png'
  };
}
function accept(store, value=poster()) {
  return Workflows.acceptPoster(store, {id:workflowId, scopeKey:scope, brief:'launch', versionId:value.versionId, poster:value});
}
function begin(store, stage, requestId, extra={}) {
  return Workflows.updateStage(store, {workflowId, stage, requestId, event:'begin', ...extra});
}
function state(store, stage, requestId, next, extra={}) {
  return Workflows.updateStage(store, {workflowId, stage, requestId, event:'state', state:next, ...extra});
}

test('an accepted poster is scoped, immutable by reference, and omits its local path', () => {
  const store = memoryStore();
  const row = accept(store);
  assert.equal(row.scope, scope);
  assert.equal(row.poster.versionId, 'launch:original');
  assert.equal(row.poster.sha256, posterHash);
  assert.equal('posterPath' in row, false);
  assert.equal(JSON.stringify(row).includes('Creative/'), false);
  assert.equal(Workflows.list(store, scope, 'launch').length, 1);
  assert.equal(Workflows.list(store, 'home', 'launch').length, 0);
});

test('video attempts persist the accepted poster hash and recovery reuses one request id', () => {
  const store = memoryStore();
  accept(store);
  begin(store, 'video', requestVideo);
  state(store, 'video', requestVideo, 'accepted', {httpStatus:200});
  const resumed = begin(store, 'video', requestVideo, {resume:true});
  assert.equal(resumed.video.latest.requestId, requestVideo);
  assert.equal(resumed.video.latest.posterHash, posterHash);
  assert.equal(resumed.video.latest.state, 'accepted');
  assert.throws(() => begin(store, 'video', requestVideo), /重复提交/);
});

test('voiceover stays locked until a completed video matches the accepted poster', () => {
  const store = memoryStore();
  accept(store);
  assert.throws(() => begin(store, 'voiceover', requestVoice), /先完成/);
  begin(store, 'video', requestVideo);
  state(store, 'video', requestVideo, 'accepted');
  assert.throws(() => begin(store, 'voiceover', requestVoice), /先完成/);
  state(store, 'video', requestVideo, 'completed', {
    output:{sha256:'c'.repeat(64),bytes:4096,mimeType:'video/mp4'}
  });
  const row = begin(store, 'voiceover', requestVoice, {textHash:'d'.repeat(64)});
  assert.equal(row.narration.ready, true);
  assert.equal(row.narration.latest.videoRequestId, requestVideo);
  assert.equal(row.narration.latest.textHash, 'd'.repeat(64));
});

test('replacing the poster preserves prior video and voice files but marks dependent nodes stale', () => {
  const store = memoryStore();
  accept(store);
  begin(store, 'video', requestVideo);
  state(store, 'video', requestVideo, 'completed', {
    output:{sha256:'c'.repeat(64),bytes:4096,mimeType:'video/mp4'}
  });
  begin(store, 'voiceover', requestVoice);
  state(store, 'voiceover', requestVoice, 'completed', {
    output:{sha256:'e'.repeat(64),bytes:512,mimeType:'audio/wav'}
  });

  const replaced = poster({versionId:'launch:revision-1',sha256:replacementHash,number:1});
  const updated = accept(store, replaced);
  assert.equal(updated.id, workflowId);
  assert.equal(updated.poster.versionId, 'launch:revision-1');
  assert.equal(updated.video.attempts.length, 1);
  assert.equal(updated.video.current, false);
  assert.equal(updated.narration.attempts.length, 1);
  assert.equal(updated.narration.ready, false);
  assert.equal(updated.narration.current, false);
  assert.throws(() => begin(store, 'voiceover', '55555555-5555-4555-8555-555555555555'), /先完成/);

  const secondVideo = '66666666-6666-4666-8666-666666666666';
  begin(store, 'video', secondVideo);
  const latest = Workflows.get(store, workflowId);
  assert.equal(latest.video.attempts.length, 2);
  assert.equal(latest.video.latest.posterHash, replacementHash);
});

test('unknown or failed jobs never unlock narration and output receipts are validated', () => {
  const store = memoryStore();
  accept(store);
  begin(store, 'video', requestVideo);
  state(store, 'video', requestVideo, 'unknown');
  assert.throws(() => begin(store, 'voiceover', requestVoice), /先完成/);
  assert.throws(() => state(store, 'video', requestVideo, 'completed', {
    output:{sha256:'bad',bytes:1,mimeType:'video/mp4'}
  }), /回执无效/);
  assert.throws(() => state(store, 'video', requestVideo, 'completed'), /缺少创作结果回执/);
  assert.throws(() => state(store, 'video', requestVideo, 'completed', {
    output:{sha256:'c'.repeat(64),bytes:16,mimeType:'audio/wav'}
  }), /回执无效/);
  state(store, 'video', requestVideo, 'failed', {httpStatus:503});
  assert.throws(() => begin(store, 'voiceover', requestVoice), /先完成/);
  assert.throws(() => begin(store, 'video', '77777777-7777-4777-8777-777777777777', {resume:true}), /可恢复/);
});

test('invalid scopes, versions and poster metadata fail closed', () => {
  const store = memoryStore();
  assert.throws(() => Workflows.acceptPoster(store, {id:workflowId,scopeKey:'../../',brief:'launch',versionId:'x',poster:poster()}), /范围无效/);
  assert.throws(() => Workflows.acceptPoster(store, {id:workflowId,scopeKey:scope,brief:'bad brief',versionId:'x',poster:poster()}), /海报版本无效/);
  assert.throws(() => Workflows.acceptPoster(store, {id:workflowId,scopeKey:scope,brief:'launch',versionId:'launch:other',poster:poster()}), /回执无效/);
  assert.throws(() => Workflows.acceptPoster(store, {id:workflowId,scopeKey:scope,brief:'launch',versionId:'x',poster:{...poster(),path:'../private.png'}}), /回执无效/);
});
