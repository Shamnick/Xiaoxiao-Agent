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
const auditEvents = new Set(['modelAllowed','modelDenied','toolAllowed','toolDenied','approvalExpired','export']);
function audit(store,projectId,policy,event) {
  if (!policy) return;
  if (!auditEvents.has(event)) throw Error('策略事件无效');
  const name=auditName(projectId);
  const rows=store.read(name,[]);
  rows.push({at:Date.now(),actor:createHash('sha256').update(os.userInfo().username).digest('hex').slice(0,16),
    role:roleNames.has(policy.role)?policy.role:'unassigned',event,revision:policy.revision});
  store.write(name,rows.slice(-2000));
}
function records(store,projectId,policy) {
  if (!['admin','reviewer'].includes(policy?.role)) throw Error('需要审阅者或管理员角色才能导出日志');
  return store.read(auditName(projectId),[]).filter(r=>auditEvents.has(r.event) && Number.isSafeInteger(r.at) &&
    /^[a-f0-9]{16}$/.test(r.actor) && /^[a-f0-9]{64}$/.test(r.revision)).map(r=>({
    at:r.at,actor:r.actor,role:roleNames.has(r.role)?r.role:'unassigned',event:r.event,revision:r.revision}));
}
function clear(store,projectId,policy) {
  if (policy?.role!=='admin') throw Error('需要管理员角色才能清除策略日志');
  store.remove(auditName(projectId));
}
module.exports={serverFingerprint,readPolicy,allowsModel,audit,records,clear};
