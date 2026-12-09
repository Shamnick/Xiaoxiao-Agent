'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ACTIONS, APPROVAL_TIMEOUT_MS, approvalPresentation, scopeIdentity } = require('../src/approval-policy');

test('approval scope binds the conversation, project, and canonical workspace independently', () => {
  const original = { conversationId: 'chat-1', projectId: 'project-a', workspace: '/tmp/work-a' };
  const expected = scopeIdentity(original);
  assert.equal(scopeIdentity(original), expected);
  assert.notEqual(scopeIdentity({ ...original, conversationId: 'chat-2' }), expected);
  assert.notEqual(scopeIdentity({ ...original, projectId: 'project-b' }), expected);
  assert.notEqual(scopeIdentity({ ...original, workspace: '/tmp/work-b' }), expected);
});

test('approval presentation is one-shot and labels shell risk without implying an OS sandbox', () => {
  const view = approvalPresentation({ action: 'shell-command', projectName: '发布项目', workspace: '/tmp/release' });
  assert.equal(view.operation, ACTIONS['shell-command'].operation);
  assert.equal(view.riskLevel, 'critical');
  assert.match(view.riskLabel, /无系统沙箱/);
  assert.equal(view.scopeLabel, '项目 · 发布项目');
  assert.equal(view.scopePath, '/tmp/release');
  assert.match(view.grantLabel, /本次/);
  assert.equal(APPROVAL_TIMEOUT_MS, 300000);
  assert.equal(approvalPresentation({ action: 'unknown' }).riskLevel, 'unknown');
});
