'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatElapsed, formatDuration, activity, steering } = require('../src/run-overview');

test('formats elapsed time without rolling back and supports long runs', () => {
  assert.equal(formatElapsed(1000, 1000), '00:00');
  assert.equal(formatElapsed(1000, 65000), '01:04');
  assert.equal(formatElapsed(1000, 3662000), '1:01:01');
  assert.equal(formatElapsed(2000, 1000), '00:00');
  assert.equal(formatElapsed(undefined, 1000), '—');
  assert.equal(formatDuration(84), '84 毫秒');
  assert.equal(formatDuration(1250), '1.3 秒');
  assert.equal(formatDuration(12500), '13 秒');
  assert.equal(formatDuration(125000), '2 分 05 秒');
});

test('shows the current actionable state from real run data', () => {
  assert.equal(activity(null), '');
  assert.equal(activity({ status: '正在准备', text: '' }), '正在理解并执行任务');
  assert.equal(activity({ status: '正在准备', text: '部分回复' }), '正在生成回复');
  assert.equal(activity({ tools: [{ name: 'write_file', workspaceFile: 'README.md', finished: false }] }, { write_file: '写入文件' }), '写入文件 · README.md');
  assert.equal(activity({ tools: [{ name: 'write_file', workspaceFile: 'README.md', startedAt: 1000, finished: false }] }, { write_file: '写入文件' }, '', 3250), '写入文件 · README.md · 执行 2.3 秒');
  assert.equal(activity({ startedAt: 2000, trace: { parent: 'prior-run' }, status: '等待模型响应', tools: [{ name: 'run_command', startedAt: 1000, finished: false }] }, {}, '等待模型响应', 3000), '正在理解并执行任务');
  assert.equal(activity({ interaction: { kind: 'approval' } }), '等待你确认一项操作');
  assert.equal(activity({ interaction: { kind: 'question' } }), '等待你的回答');
  assert.equal(activity({ interaction: { review: true } }), '文件改动等待审阅');
  assert.equal(activity({ stopping: true }), '正在停止任务');
});

test('summarizes the latest instruction receipt without overstating delivery', () => {
  assert.equal(steering(null), '');
  assert.equal(steering({ text: '改成蓝色' }), '最新补充要求 · 已排队');
  assert.equal(steering({ delivery: 'requested' }), '最新补充要求 · 服务处理中');
  assert.equal(steering({ delivery: 'accepted' }), '最新补充要求 · 服务已响应');
  assert.equal(steering({ immediate: true, sent: true }), '最新改向 · 已进入模型请求');
});
