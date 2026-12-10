'use strict';

const {createHash} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');

const {stable,digest} = require('./operation-journal');
const serverFingerprint = config => digest(JSON.stringify(stable(config)));
const roleNames = new Set(['member','reviewer','admin']);
function readPolicy(file, projectId, username=os.userInfo().username) {
  let raw;
  try {raw=fs.readFileSync(file,'utf8');}
  catch(e){if(e.code==='ENOENT') return null; throw e;}
  const doc = JSON.parse(raw);
  if (doc.version !== 1 || !doc.projects || typeof doc.projects !== 'object') throw Error('受管策略格式无效');
  const entry = Object.hasOwn(doc.projects,projectId) ? doc.projects[projectId] : null;
  const role = entry?.users && Object.hasOwn(entry.users,username) ? entry.users[username] : null;
  const rules = roleNames.has(role) && entry.roles && Object.hasOwn(entry.roles,role) ? entry.roles[role] : null;
  if (rules && (!Array.isArray(rules.tools) || !Array.isArray(rules.models))) throw Error('受管角色配置无效');
  return {role:rules ? role : null, tools:rules?.tools ?? [], models:rules?.models ?? [], servers:Array.isArray(rules?.servers) ? rules.servers : [],
    revision:createHash('sha256').update(raw).digest('hex')};
}
function allowsModel(policy,p) {
  return !policy || policy.models.some(m=>m.id===p.id && m.kind===p.kind && m.model===p.model && m.baseUrl===p.baseUrl);
}
function auditName(projectId) {
  return 'policy-audit-' + createHash('sha256').update(projectId || 'home').digest('hex');
}
const deliveryEvents = new Set(['fileSavedVerified','fileRecoveredVerified']);
const auditEvents = new Set(['modelAllowed','modelDenied','toolAllowed','toolDenied','approvalExpired','export',...deliveryEvents]);
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validTraceId = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);

// Apply the same field allowlist when writing and when exporting old local data.
function auditFields(event, details) {
  const fields = {};
  if (validTraceId(details.traceId)) fields.traceId = details.traceId;
  if (deliveryEvents.has(event)) {
    if (!fields.traceId || !validHash(details.sha256) || !Number.isSafeInteger(details.bytes) || details.bytes < 0) return null;
    fields.sha256 = details.sha256;
    fields.bytes = details.bytes;
  }
  return fields;
}
function audit(store, projectId, policy, event, details = {}) {
  if (!policy) return;
  if (!auditEvents.has(event)) throw Error('策略事件无效');
  const fields = auditFields(event, details);
  if (!fields) throw Error('交付审计回执无效');
  const name = auditName(projectId);
  const rows = store.read(name, []);
  rows.push({at:Date.now(), actor:digest(os.userInfo().username).slice(0,16),
    role:roleNames.has(policy.role) ? policy.role : 'unassigned', event, revision:policy.revision, ...fields});
  store.write(name, rows.slice(-2000));
}
function auditDelivery(store, projectId, policy, traceId, saved) {
  if (!policy || saved.verification !== 'matched') return;
  const {existence, content} = saved.evidence || {};
  if (existence?.status !== 'present' || content?.status !== 'matched' ||
      content.expectedSha256 !== content.observedSha256 || !validHash(content.observedSha256) ||
      existence.bytes !== saved.bytesWritten || !Number.isSafeInteger(existence.bytes) || existence.bytes < 0) return;
  audit(store, projectId, policy, saved.recovered ? 'fileRecoveredVerified' : 'fileSavedVerified', {
    traceId, sha256:content.observedSha256, bytes:existence.bytes
  });
}
function records(store,projectId,policy) {
  if (!['admin','reviewer'].includes(policy?.role)) throw Error('需要审阅者或管理员角色才能导出日志');
  const exported = [];
  for (const row of store.read(auditName(projectId), [])) {
    if (!row || !auditEvents.has(row.event) || !Number.isSafeInteger(row.at) || typeof row.actor !== 'string' ||
        !/^[a-f0-9]{16}$/.test(row.actor) || !validHash(row.revision)) continue;
    const fields = auditFields(row.event, row);
    if (fields) exported.push({at:row.at, actor:row.actor, role:roleNames.has(row.role) ? row.role : 'unassigned',
      event:row.event, revision:row.revision, ...fields});
  }
  return exported;
}
function clear(store,projectId,policy) {
  if (policy?.role!=='admin') throw Error('需要管理员角色才能清除策略日志');
  store.remove(auditName(projectId));
}
module.exports={serverFingerprint,readPolicy,allowsModel,audit,auditDelivery,records,clear};
