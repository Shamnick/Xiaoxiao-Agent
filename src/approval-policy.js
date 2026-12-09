'use strict';

const { createHash } = require('node:crypto');
const path = require('node:path');

const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;

const ACTIONS = Object.freeze({
  'workspace-write': Object.freeze({
    operation: '修改项目文件', riskLevel: 'high', riskLabel: '高风险 · 会写入文件'
  }),
  'shell-command': Object.freeze({
    operation: '运行终端命令', riskLevel: 'critical', riskLabel: '极高风险 · 无系统沙箱'
  }),
  'mcp-tool': Object.freeze({
    operation: '调用外部工具', riskLevel: 'unknown', riskLabel: '风险未知 · 每次单独确认'
  }),
  'mcp-connect': Object.freeze({
    operation: '连接外部工具服务', riskLevel: 'unknown', riskLabel: '外部连接 · 需逐次确认'
  })
});

function scopeIdentity({ conversationId, projectId = '', workspace = '' } = {}) {
  return createHash('sha256')
    .update(JSON.stringify([String(conversationId || ''), String(projectId || ''), String(workspace || '')]))
    .digest('hex');
}

function approvalPresentation({ action, projectName, workspace } = {}) {
  const selected = ACTIONS[action] || {
    operation: '未分类操作', riskLevel: 'unknown', riskLabel: '风险未知 · 每次单独确认'
  };
  const folder = typeof workspace === 'string' && workspace ? path.basename(workspace) : '';
  const project = typeof projectName === 'string' ? projectName.trim() : '';
  return {
    ...selected,
    scopeLabel: project ? `项目 · ${project}` : folder ? `工作目录 · ${folder}` : '当前会话',
    ...(workspace && { scopePath: workspace }),
    grantLabel: '仅允许本次操作'
  };
}

module.exports = { APPROVAL_TIMEOUT_MS, ACTIONS, scopeIdentity, approvalPresentation };
