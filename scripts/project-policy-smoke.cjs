'use strict';
const { _electron: electron } = require('playwright');
const {Store} = require('../src/store');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const {once} = require('node:events');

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
    const message={role:'assistant',tool_calls:[{id:'approved-write',function:{name:'write_file',arguments:JSON.stringify({path:'result.txt',content:secret})}}]};
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({choices:[{message,finish_reason:'tool_calls'}]}));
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
    const target=path.join(dir,'audit.json');
    await app.evaluate(({dialog},file)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:file});},target);
    await page.evaluate(()=>nova.policy.export('A'));
    const exported=await fs.readFile(target,'utf8');
    assert(!exported.includes(secret) && !exported.includes(dir) && !exported.includes(model.baseUrl));
    assert(JSON.parse(exported).some(e=>e.event==='approvalExpired'));
    await page.evaluate(()=>nova.policy.clear('A'));
    await page.evaluate(()=>nova.policy.export('A'));
    assert.deepEqual(JSON.parse(await fs.readFile(target,'utf8')),[]);
    console.log('PASS: two project policies; forbidden text, media and tools, revoked approval, redacted admin export and deletion.');
  } finally {await app?.close();server.closeAllConnections();server.close();await fs.rm(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
