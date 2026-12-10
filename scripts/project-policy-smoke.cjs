'use strict';
const { _electron: electron } = require('playwright');
const {Store} = require('../src/store');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const {once} = require('node:events');
const {createHash} = require('node:crypto');

(async () => {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'xiaoxiao-policy-'));
  const store=new Store(dir);
  const secret='private-test-marker';
  let app;
  const seen=[];
  const server=http.createServer(async(req,res)=>{
    let raw='';
    for await (const chunk of req) raw+=chunk;
    const body=JSON.parse(raw);
    seen.push(body.tools?.map(t=>t.function.name) || []);
    let message;
    if (body.messages.at(-1).role === 'tool') {
      message = {role:'assistant',content:'已收到保存回执'};
    } else {
      const save = seen.at(-1).includes('save_artifact');
      const args = save ? {filename:'private-delivery.txt',content:secret} : {path:'result.txt',content:secret};
      message = {role:'assistant', tool_calls:[{id:'fixture-call', function:{
        name:save ? 'save_artifact' : 'write_file', arguments:JSON.stringify(args)
      }}]};
    }
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
      choices:[{message,finish_reason:message.tool_calls ? 'tool_calls' : 'stop'}]
    }));
  });
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const model={id:'fixture',kind:'ollama',model:'model',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'};
    store.write('providers',[{...model,name:'fixture',stream:false}]);
    const username=os.userInfo().username;
    const policy={version:1,projects:{
      A:{users:{[username]:'admin'},roles:{admin:{models:[model],tools:['write_file']}}},
      B:{users:{[username]:'member'},roles:{member:{models:[],tools:[]}}}
    }};
    for(const id of ['A','B']) await fs.mkdir(path.join(dir,id));
    store.write('projects',['A','B'].map(id=>({id,name:id,workspace:path.join(dir,id)})));
    store.write('managed-policy',policy);
    const executablePath=process.env.XIAOXIAO_SMOKE_EXECUTABLE;
    app=await electron.launch({executablePath,args:executablePath?[]:['.'],env:{...process.env,XIAOXIAO_SMOKE_DIR:dir}});
    const page=await app.firstWindow();
    const make=id=>page.evaluate(async projectId=>{
      const c=await nova.conversations.create({providerId:'fixture',projectId});
      await nova.conversations.save({id:c.id,agent:true});
      return c.id;
    },id);
    const a=await make('A'), b=await make('B');
    const send=id=>page.evaluate(conversationId=>nova.chat.send({conversationId,requestId:crypto.randomUUID(),text:'private-test-marker'}),id);
    await assert.rejects(send(b),/策略禁止/);
    await assert.rejects(page.evaluate(()=>nova.generation.run({kind:'image',providerId:'fixture',projectId:'B',requestId:crypto.randomUUID(),prompt:'fixture'})),/策略禁止/);
    assert.equal(seen.length,0);
    policy.projects.B.roles.member.models=[model];
    store.write('managed-policy',policy);
    await assert.rejects(send(b),/工具调用参数无效/);
    assert.deepEqual(seen,[[]]);
    const pending=send(a).then(()=>null,e=>e);
    const interaction=await page.waitForFunction(async()=>{const r=(await nova.chat.runs()).find(r=>r.interaction); return r && {conversationId:r.conversationId,requestId:r.requestId,interactionId:r.interaction.id};},undefined,{timeout:10000});
    policy.projects.A.roles.admin.tools=[];
    store.write('managed-policy',policy);
    await assert.rejects(page.evaluate(input=>nova.chat.answer({...input,answer:true}),await interaction.jsonValue()),/变化/);
    assert(await pending);
    assert.deepEqual(seen,[[],['write_file']]);
    for(const id of ['A','B']) assert.deepEqual(await fs.readdir(path.join(dir,id)),[]);
    await assert.rejects(page.evaluate(()=>nova.policy.export('B')),/角色/);
    await assert.rejects(page.evaluate(()=>nova.policy.clear('B')),/角色/);
    policy.projects.A.roles.admin.tools = ['save_artifact'];
    store.write('managed-policy',policy);
    const artifactPath = path.join(dir,'private-delivery.txt');
    await app.evaluate(({dialog},filePath) => {dialog.showSaveDialog = async () => ({canceled:false,filePath});},artifactPath);
    const delivered = await send(a);
    const deliveredTrace = delivered.conversation.messages.at(-1).trace.id;
    const actualBytes = await fs.readFile(artifactPath);
    assert.equal(actualBytes.toString(), secret);
    const actualHash = createHash('sha256').update(actualBytes).digest('hex');
    await app.evaluate(({dialog}) => {dialog.showSaveDialog = async () => ({canceled:true});});
    const canceled = await send(a);
    const canceledTrace = canceled.conversation.messages.at(-1).trace.id;
    assert.notEqual(canceledTrace, deliveredTrace);
    const target=path.join(dir,'audit.json');
    await app.evaluate(({dialog},file)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:file});},target);
    await page.evaluate(()=>nova.policy.export('A'));
    const exported=await fs.readFile(target,'utf8');
    assert(!exported.includes(secret) && !exported.includes(dir) && !exported.includes(model.baseUrl));
    const log = JSON.parse(exported);
    assert(!exported.includes('private-delivery.txt'));
    assert(log.some(e=>e.event==='approvalExpired'));
    const files = log.filter(r => r.event === 'fileSavedVerified');
    assert.equal(files.length,1);
    assert.deepEqual([files[0].traceId,files[0].sha256,files[0].bytes,files[0].role],
      [deliveredTrace,actualHash,actualBytes.length,'admin']);
    const { verifyDelivery } = require('./verify-project-delivery.cjs');
    const verified = await verifyDelivery(log,deliveredTrace,artifactPath);
    assert.deepEqual(verified,{traceId:deliveredTrace,bytes:actualBytes.length,sha256:actualHash,matchingReceipts:1});
    await assert.rejects(verifyDelivery(log,canceledTrace,artifactPath), /没有该任务/);
    const altered = path.join(dir,'changed-copy.txt');
    const changedBytes = Buffer.from(actualBytes);
    changedBytes[0] ^= 1;
    await fs.writeFile(altered,changedBytes);
    await assert.rejects(verifyDelivery(log,deliveredTrace,altered), /不匹配/);
    for (const traceId of [deliveredTrace,canceledTrace]) {
      assert(log.some(r => r.event === 'toolAllowed' && r.traceId === traceId));
      assert(log.some(r => r.event === 'modelAllowed' && r.traceId === traceId));
    }

    await page.evaluate(()=>nova.policy.clear('A'));
    await page.evaluate(()=>nova.policy.export('A'));
    assert.deepEqual(JSON.parse(await fs.readFile(target,'utf8')),[]);

    policy.projects.B.roles.reviewer = {models:[], tools:[]};
    policy.projects.B.users[username] = 'reviewer';
    store.write('managed-policy', policy);
    await page.evaluate(() => nova.policy.export('B'));
    const projectB = JSON.parse(await fs.readFile(target, 'utf8'));
    assert(projectB.some(row => row.event === 'modelDenied'));
    await assert.rejects(verifyDelivery(projectB,deliveredTrace,artifactPath), /没有该任务/);
    assert(!projectB.some(row => row.event === 'approvalExpired' || row.traceId === deliveredTrace ||
      row.sha256 === actualHash || row.traceId === canceledTrace));
    await assert.rejects(page.evaluate(() => nova.policy.clear('B')), /管理员/);

    // The role may change while a native save dialog is waiting for the user.
    await app.evaluate(({dialog}) => {
      dialog.showSaveDialog = () => new Promise(resolve => {
        globalThis.finishAuditDialog = resolve;
        console.info('reviewer-export-dialog-opened');
      });
    });
    const opened = app.waitForEvent('console', {predicate:msg => msg.text() === 'reviewer-export-dialog-opened', timeout:10000});
    const denied = assert.rejects(page.evaluate(() => nova.policy.export('B')), /角色/);
    await opened;
    policy.projects.B.users[username] = 'member';
    store.write('managed-policy', policy);
    const revokedTarget = path.join(dir, 'revoked.json');
    await app.evaluate((_, filePath) => globalThis.finishAuditDialog({canceled:false, filePath}), revokedTarget);
    await denied;
    await assert.rejects(fs.stat(revokedTarget), {code:'ENOENT'});
    console.log('PASS: two isolated audit histories, admin and reviewer exports, denied member export, reviewer deletion denied and export revoked during file selection; model, tool and approval restrictions passed.');
  } finally {await app?.close();server.closeAllConnections();server.close();await fs.rm(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
