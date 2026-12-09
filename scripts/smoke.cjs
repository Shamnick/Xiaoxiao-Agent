const enterWorkspace = require('./enter-workspace.cjs');
const {_electron:electron}=require('playwright');
const {createServer}=require('node:http');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
(async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'xiaoxiao-smoke-'));
 let requests=0, continuation, lastModel, crashRead, conversationId;
 const projectRequests=new Map();
 const sourceText='项目资料快照：交付版本为青竹。';
 const draftMarkdown=['# 工作目录报告','## 检查结果','找到 hello.txt。','| 文件 | 状态 |\n| --- | --- |\n| hello.txt | 已确认 |',...Array.from({length:32},(_, index)=>`### 验证记录 ${index+1}\n\n已核对本地工作目录，文件内容符合任务约定。`)].join('\n\n');
 const server=createServer(async(req,res)=>{
   let data='';for await(const c of req)data+=c;
   if(req.method==='GET'){res.setHeader('content-type','application/json');res.end(JSON.stringify({data:[{id:'fixture-model'},{id:'fixture-pro'}]}));return;}
   requests++;
   const body=JSON.parse(data);
   lastModel = body.model;
   res.setHeader('content-type','text/event-stream');
   const event=e=>res.write('data: '+JSON.stringify(e)+'\n\n');
   const prompt = body.messages.at(-1)?.content;
   if(prompt==='WAIT'){
      event({choices:[{delta:{content:'等待停止'}}]});
     return;
   }
   if(prompt==='CRASH_READ'){
     requestTools([['read_file',{path:'hello.txt'}]]);
     return;
   }
   if(typeof prompt==='string' && prompt.startsWith('Continue the interrupted task')){
     continuation=JSON.parse(prompt.slice(prompt.indexOf('\n')+1));
     if(continuation.originalRequest==='CRASH_READ'){
       requestTools([['read_file',{path:'hello.txt'}]]);
       return;
     }
     event({choices:[{delta:{content:'续跑完成'},finish_reason:'stop'}]});res.end();return;
   }
   const toolNames = body.tools?.map(tool => tool.function.name) || [];
   const completedTools = body.messages.filter(message => message.role === 'tool').map(message => message.tool_call_id);
   const checklist = status => ({steps:[{title:'确认工作目录',status:'completed'},{title:'整理交付稿',status}]});
   function requestTools(calls) {
     event({choices:[{delta:{tool_calls:calls.map(([name,args],index)=>({index,id:name,function:{name,arguments:JSON.stringify(args)}}))},finish_reason:'tool_calls'}]});
     res.end();
   }
   if(body.messages.at(-1)?.role==='tool' && body.messages.at(-1)?.tool_call_id==='read_file'){
     const lastUser=body.messages.findLast(message=>message.role==='user')?.content;
     const read=JSON.parse(prompt);
     if(lastUser==='CRASH_READ'){
       crashRead=read;
       event({choices:[{delta:{content:'重启前已保存的进度'}}]});
       return;
     }
     if(typeof lastUser==='string' && lastUser.startsWith('Continue the interrupted task')){
       assert.equal(read.source.sha256, continuation.sourceReferences.find(source=>source.path==='hello.txt').sha256);
       assert.equal(read.content, 'hello');
       event({choices:[{delta:{content:'续跑完成 · 已按资料摘要复核来源',finish_reason:'stop'}}]});res.end();return;
     }
   }
   if(typeof prompt==='string' && prompt.startsWith('PROJECT_PROBE ')){
     const request={system:body.messages.find(message=>message.role==='system')?.content || '', tools:body.tools || []};
     projectRequests.set(prompt,request);
     const source=request.tools.find(tool=>tool.function.name==='read_project_source');
     if(source){
       requestTools([['read_project_source',{id:source.function.parameters.properties.id.enum[0]}]]);
       return;
     }
     event({choices:[{delta:{content:'项目测试成功'},finish_reason:'stop'}]});res.end();return;
   }
   if(body.messages.at(-1)?.tool_call_id==='read_project_source'){
     const probe=body.messages.findLast(message=>message.role==='user')?.content;
     projectRequests.get(probe).sourceResult=JSON.parse(prompt);
     event({choices:[{delta:{content:'项目测试成功'},finish_reason:'stop'}]});res.end();return;
   }
   if(toolNames.includes('list_files') && !completedTools.length){
     requestTools([['list_files',{path:'.'}],['update_task_plan',checklist('in_progress')]]);
     return;
   }
   if(toolNames.includes('read_file') && completedTools.includes('list_files') && !completedTools.includes('read_file')){
     requestTools([['read_file',{path:'hello.txt'}]]);
     return;
   }
   if(toolNames.includes('save_task_draft') && !completedTools.includes('save_task_draft')){
     requestTools([['save_task_draft',{title:'工作目录报告',markdown:draftMarkdown}]]);
     return;
   }
   event({choices:[{delta:{content:'**Xiaoxiao** '}}]});
   setTimeout(()=>{event({choices:[{delta:{content:'桌面测试成功 ✓'},finish_reason:'stop'}]});res.end();},100);
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 let app;
 const launch=()=>electron.launch({args:process.env.XIAOXIAO_SMOKE_EXECUTABLE?[]:['.'],...(process.env.XIAOXIAO_SMOKE_EXECUTABLE?{executablePath:process.env.XIAOXIAO_SMOKE_EXECUTABLE}:{}),cwd:path.resolve(__dirname,'..'),env:{...process.env,XIAOXIAO_SMOKE_DIR:dir}});
 try{
   app=await launch();let page=await app.firstWindow();
   await enterWorkspace(page);
   const errors=[];page.on('pageerror',e=>errors.push(e.message));
   await page.waitForFunction(()=>window.nova&&document.getElementById('modelSelect').options[0]?.text!=='正在加载模型…');
   assert.equal(await page.locator('#modelPicker').isVisible(),false);
   assert.equal(await page.locator('#send').isVisible(),false);
   assert.equal(await page.locator('#welcomeTitle').textContent(),'今天，一起做点什么？');
   const focused = () => page.evaluate(() => document.activeElement.id);
   const toolsButton = page.locator('#composerToolsButton');
   await toolsButton.press('ArrowDown');
   assert.equal(await focused(), 'attach');
   await page.keyboard.press('End');
   assert.equal(await focused(), 'toggleSystem');
   await page.keyboard.press('ArrowDown');
   assert.equal(await focused(), 'attach');
   await page.keyboard.press('Escape');
   assert.equal(await focused(), 'composerToolsButton');
   await toolsButton.press('ArrowUp');
   await page.keyboard.press('Enter');
   assert.equal(await focused(), 'systemPrompt');
   await page.locator('#systemPrompt').fill('请用中文回答');
   await page.keyboard.press('Escape');
   assert.equal(await focused(), 'prompt');
   await toolsButton.click();
   await page.locator('#toggleSystem').click();
   assert.equal(await page.locator('#systemPrompt').inputValue(), '请用中文回答');
   await page.locator('#closeSystem').click();
   assert.equal(await focused(), 'prompt');
   await page.getByRole('button',{name:'连接模型'}).click();
   await page.locator('#settingsDialog').waitFor();
   await page.waitForFunction(()=>!document.getElementById('providerFields').disabled);
   await page.locator('#providerPreset').selectOption('ollama');
   await page.locator('#providerForm [name=name]').fill('本地测试');
   await page.locator('#providerForm [name=model]').fill('fixture-model');
   await page.locator('#providerForm [name=baseUrl]').fill('http://127.0.0.1:'+server.address().port+'/v1');
   await page.locator('#providerForm [name=model]').fill('');
   await page.locator('#fetchModels').click();
   await page.waitForFunction(() => document.querySelectorAll('#availableModels option').length === 2);
   assert.deepEqual(await page.evaluate(() => nova.providers.list()), []);
   await page.locator('#providerForm [name=model]').fill('fixture-model');
   await page.locator('#providerSubmit').click();
   await page.locator('#providerList button').filter({hasText:'本地测试'}).waitFor();
   const providerId=await page.locator('#modelSelect').inputValue();
   assert(providerId);
   await page.keyboard.press('Escape');
   await page.locator('#settingsDialog').waitFor({state:'hidden'});
   const workspace=path.join(dir,'workspace');await fs.mkdir(workspace);await fs.writeFile(path.join(workspace,'hello.txt'),'hello');
   await app.evaluate(async({dialog},workspace)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[workspace]});},workspace);
   conversationId = await page.evaluate(async id=>{
     const c=await window.nova.conversations.create({providerId:id,title:'集成测试'});
     await window.nova.conversations.save({id:c.id,agent:true});
     return c.id;
   },providerId);
   await page.reload();
   await enterWorkspace(page);
   await page.locator('#history .session-link').filter({hasText:'集成测试'}).click();
   await page.locator('#chatMode').click();
   assert.equal(await page.locator('#workspace').isVisible(),false);
   assert.equal(await page.locator('#welcomeTitle').textContent(),'想聊点什么？');
   assert.equal((await page.evaluate(()=>window.nova.conversations.list()))[0].agent,false);
   const promptInput = page.locator('#prompt');
   const planSuggestion = page.getByRole('button', { name: '制定计划', exact: true });
   const readingSuggestion = page.getByRole('button', { name: '阅读资料', exact: true });
   await planSuggestion.click();
   await page.waitForFunction(() => document.activeElement.id === 'prompt');
   assert.equal(await promptInput.inputValue(), await planSuggestion.getAttribute('data-prompt'));
   await promptInput.fill('我自己写的草稿');
   await page.locator('#chatMode').click();
   await planSuggestion.click();
   await page.waitForFunction(() => document.getElementById('planMode').getAttribute('aria-pressed') === 'true');
   assert.equal(await promptInput.inputValue(), '我自己写的草稿');
   assert.equal((await page.evaluate(()=>window.nova.conversations.list()))[0].planOnly, true);
   await readingSuggestion.click();
   await readingSuggestion.click();
   assert.equal(await promptInput.inputValue(), '我自己写的草稿\n' + await readingSuggestion.getAttribute('data-prompt'));
   await page.locator('#taskMode').click();
   await page.waitForFunction(() => document.activeElement.id === 'prompt');
   assert.equal(requests, 0);

   await page.keyboard.press('ControlOrMeta+Shift+m');
   await page.locator('#discoverModels').click();
   await page.locator('#modelResults button').filter({hasText:'fixture-pro'}).waitFor();
   await page.locator('#modelQuery').fill('fixture-pro');
   await page.locator('#modelQuery').press('Enter');
   await page.waitForFunction(() => document.getElementById('modelName').textContent === 'fixture-pro');
   const switchedId = await page.locator('#modelSelect').inputValue();
   assert.notEqual(switchedId, providerId);
   assert.match(await promptInput.inputValue(), /我自己写的草稿/);
   assert.equal(await focused(), 'prompt');
   await page.locator('#toggleSidebar').click();
   assert.equal(await page.locator('#sidebar').isVisible(),false);
   await page.locator('#settingsCompact').click();
   await page.locator('#settingsDialog').waitFor();
   await page.locator('#defaultModel').selectOption(switchedId);
   await page.locator('#sendKey').selectOption('modifier');
   await page.locator('#textSize').selectOption('large');
   await page.locator('#readingFont').selectOption('system');
   await page.emulateMedia({colorScheme:null});
   await page.locator('#appearance label').filter({hasText:'深色'}).click();
   await page.waitForFunction(() => matchMedia('(prefers-color-scheme: dark)').matches && !document.querySelector('#appearance input:checked').disabled);

   await page.keyboard.press('Escape');
   await page.keyboard.press('ControlOrMeta+k');
   await page.locator('#historyQuery').fill('集成');
   await page.locator('#historyQuery').press('Enter');
   assert.equal(await page.locator('#searchDialog').isVisible(),false);
   await page.locator('#toggleSidebar').click();
   await page.locator('#conversationMenu').click();
   await page.locator('#pinConversation').click();
   await page.waitForFunction(()=>document.getElementById('history').textContent.includes('置顶'));
   await page.locator('#workspace').click();
   await page.locator('#prompt').fill('列出工作目录并报告结果');
   await promptInput.press('Enter');
   assert.match(await promptInput.inputValue(), /\n$/);
   assert.equal(requests, 0);
   await promptInput.press('ControlOrMeta+Enter');
   await page.waitForFunction(()=>document.getElementById('chat').textContent.includes('桌面测试成功 ✓') && document.getElementById('stop').hidden && !document.getElementById('newChat').disabled);
   assert.equal(requests,4);
   const savedSources = await page.evaluate(async id => (await window.nova.conversations.list()).find(row => row.id === id).messages.at(-1).sources, conversationId);
   assert.equal(savedSources.length,1);
   assert.equal(savedSources[0].path,'hello.txt');
   assert.equal(lastModel, 'fixture-pro');
   assert.equal(await page.locator('#taskProgress').textContent(),'1 / 2 已完成');
   assert.equal(await page.locator('#taskSummaryCount').textContent(),'1 / 2 已完成');
   assert.equal(await page.locator('#draftShortcutName').textContent(),'工作目录报告');
   assert.equal(await page.locator('#draftShortcut').isVisible(),true);
   assert.equal(await page.locator('#errorBanner').isVisible(),false);
   assert.equal(await page.locator('#taskPane').isVisible(),false);
   await page.locator('#taskSummary').click();
   assert.equal(await page.locator('#activityPanel').isVisible(),true);
   assert.equal(await page.locator('#sourceEvidenceBlock').isVisible(),true);
   assert.match(await page.locator('#sourceEvidence').textContent(),/hello\.txt/);
   assert.match(await page.locator('#sourceEvidence').textContent(),/片段 SHA-256/);
   assert.equal(await page.locator('#taskPane').isVisible(),true);
   assert.equal(await page.locator('#toggleTaskPane').getAttribute('aria-expanded'),'true');
   assert.equal(await page.locator('#openDraft .i-file').isVisible(),true);
   await page.locator('#closeTaskPane').click();
   assert.equal(await page.locator('#taskPane').isVisible(),false);
   assert.equal(await page.locator('#taskSummary').getAttribute('aria-expanded'),'false');
   await page.locator('#toggleTaskPane').click();
   assert.equal(await page.locator('#taskPane').isVisible(),true);
   await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});
   await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(900,600));
   await page.waitForFunction(()=>innerWidth<=900 && innerHeight<=600);
   assert(await page.evaluate(()=>{
     const composer=document.getElementById('composer').getBoundingClientRect();
     const send=document.getElementById('send').getBoundingClientRect();
     const folder=document.getElementById('workspace').getBoundingClientRect();
     return send.right<=composer.right && send.bottom<=composer.bottom && folder.right<=composer.right && folder.bottom<=innerHeight;
   }),'The composer keeps send and workspace controls visible with both sidebars at the minimum window size');
   assert(await page.evaluate(()=>Math.abs(document.getElementById('chat').getBoundingClientRect().left-
     document.getElementById('composer').getBoundingClientRect().left)<1),
   'Messages and composer line up at the minimum window size');
   await page.keyboard.press('ControlOrMeta+,');
   await page.locator('#settingsDialog').waitFor();
   await page.locator('#providerTab').click();
   await page.waitForFunction(()=>!document.getElementById('providerFields').disabled);
   assert(await page.evaluate(()=>{
     const save=document.getElementById('providerSubmit').getBoundingClientRect();
     return save.bottom<=document.getElementById('settingsDialog').getBoundingClientRect().bottom;
   }),'The model settings save button fits without scrolling at the minimum window size');
   assert(await page.evaluate(()=>document.getElementById('testProvider').getBoundingClientRect().bottom<=
     document.getElementById('settingsBody').getBoundingClientRect().bottom),
   'Connection testing is visible without scrolling at the minimum window size');
   await page.keyboard.press('Escape');
   await page.locator('#settingsDialog').waitFor({state:'hidden'});
   await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1320,860));
   await page.waitForFunction(()=>innerWidth>900 && innerHeight>600);
   await page.emulateMedia({colorScheme:null,reducedMotion:null});
   const rows=await page.evaluate(()=>window.nova.conversations.list());
   assert.equal(rows[0].messages.length,2);assert.match(rows[0].messages[1].content,/测试成功/);
   const draftExport = path.join(dir,'draft.md');
   await app.evaluate(({dialog},target)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:target});},draftExport);
   await page.locator('#closeTaskPane').click();
   await page.locator('#draftShortcut').click();
   assert.equal(await page.locator('#renderedDraft table th').first().textContent(),'文件');
   assert.equal(await page.locator('#draftPreview').isVisible(),false);
   if(process.env.XIAOXIAO_SMOKE_QA_DIR) await page.locator('#draftDialog').screenshot({path:path.join(process.env.XIAOXIAO_SMOKE_QA_DIR,'draft-preview.png')});
   await page.locator('#toggleDraftSource').click();
   assert.equal(await page.locator('#draftPreview').isVisible(),true);
   assert.match(await page.locator('#draftPreview').inputValue(),/找到 hello\.txt/);
   await page.locator('#exportDraft').click();
   await page.waitForFunction(()=>!document.getElementById('exportDraft').disabled);
   assert.match(await fs.readFile(draftExport,'utf8'),/^# 工作目录报告/);
   await page.locator('#toggleDraftSource').click();
   const pdfExport=path.join(dir,'draft.pdf');
   await app.evaluate(({dialog},target)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:target});},pdfExport);
   await page.locator('#exportDraftPdf').click();
   await page.waitForFunction(()=>!document.getElementById('exportDraftPdf').disabled);
   assert.equal((await fs.readFile(pdfExport)).subarray(0,5).toString(),'%PDF-');
   if(process.env.XIAOXIAO_SMOKE_QA_DIR) await fs.copyFile(pdfExport,path.join(process.env.XIAOXIAO_SMOKE_QA_DIR,'draft.pdf'));
   await page.locator('#closeDraft').click();
   await page.locator('#settings').click();await page.locator('#providerTab').click();await page.waitForFunction(()=>!document.getElementById('providerFields').disabled);
   assert.equal(await page.locator('#providerList').textContent().then(s=>s.includes('本地测试')),true);
   await page.locator('#closeSettings').click();
   await fs.mkdir(path.resolve('artifacts'),{recursive:true});
   await page.screenshot({path:path.resolve('artifacts/desktop-chat.png')});
   assert.deepEqual(errors,[]);
   assert.equal(await page.locator('#chat strong').first().textContent(),'Xiaoxiao');
   await page.locator('#conversationMenu').click();
   await page.locator('#renameConversation').click();
   await page.locator('#renameInput').fill('集成测试 · 已保存');
   await page.locator('#renameForm button[type=submit]').click();
   await page.waitForFunction(()=>document.getElementById('conversationTitle').textContent==='集成测试 · 已保存');
   const exported=path.join(dir,'export.md');
   await app.evaluate(({dialog},target)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:target});},exported);
   await page.locator('#conversationMenu').click();
   await page.locator('#exportConversation').click();
   await page.waitForFunction(()=>!document.getElementById('exportConversation').disabled);
   assert.match(await fs.readFile(exported,'utf8'),/桌面测试成功/);
   await page.locator('#prompt').fill('WAIT');
   await page.locator('#send').click();
   await page.waitForFunction(()=>document.getElementById('chat').textContent.includes('等待停止'));
   await page.locator('#stop').click();
   await page.locator('#stop').waitFor({state:'hidden'});
   const stopped=await page.evaluate(()=>window.nova.conversations.list());
   assert.equal(stopped[0].messages.at(-1).failed,true);
   assert.match(stopped[0].messages.at(-1).error,/停止/);
   await page.locator('#dismissError').click();

   await app.close();app=await launch();page=await app.firstWindow();
   await enterWorkspace(page);
   await page.emulateMedia({colorScheme:null});
   await page.waitForFunction(() => document.getElementById('modelName').textContent === 'fixture-pro');
   assert.equal(await page.evaluate(() => document.documentElement.dataset.textSize), 'large');
   assert.equal(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), true);
   assert.equal(await page.evaluate(() => document.documentElement.dataset.readingFont), 'system');
   assert.equal(await page.evaluate(async () => (await window.nova.preferences.get()).sendKey), 'modifier');
   await page.locator('#history .session-link').filter({hasText:'集成测试'}).click();
   await page.waitForFunction(()=>document.getElementById('chat').textContent.includes('桌面测试成功 ✓'));
   assert.equal(await page.title(),require('../src/brand.json').name);
   assert.equal(await page.locator('#taskProgress').textContent(),'1 / 2 已完成');
   assert.match(await page.locator('#history').textContent(),/置顶/);
   await page.locator('#findHistory').click();
   await page.locator('#historyQuery').fill('桌面测试成功');
   assert.equal(await page.locator('#historyResults button').count(),1);
   await page.locator('#historyQuery').press('Escape');
   assert.equal(await page.locator('#searchDialog').isVisible(),false);
   assert.equal(await page.locator('#taskPane').isVisible(),false);
   await page.locator('#draftShortcut').click();
   await page.locator('#draftName').waitFor();
   assert.match(await page.locator('#draftPreview').inputValue(),/找到 hello\.txt/);
   await page.locator('#closeDraft').click();
   assert.equal(await page.locator('#resumeTask').isVisible(),true);
   await page.locator('#resumeTask').click();
   await page.waitForFunction(()=>document.getElementById('chat').textContent.includes('续跑完成') && document.getElementById('stop').hidden && !document.getElementById('newChat').disabled);
   assert.equal(continuation.originalRequest,'WAIT');
   assert.equal(continuation.partialAnswer,'等待停止');
   assert.equal(await page.locator('#resumeTask').isVisible(),false);

   await page.locator('#prompt').fill('CRASH_READ');
   await page.locator('#send').click();
   await page.waitForFunction(async id => {
     const rows = await window.nova.conversations.list();
     const run = rows.find(row => row.id === id)?.pendingRun;
     return run?.sources?.some(source => source.path === 'hello.txt' && source.sha256 === '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
   }, conversationId);
   const child=app.process();
   await new Promise((resolve,reject)=>{
     child.once('exit',resolve);
     if(!child.kill('SIGKILL'))reject(new Error('Unable to stop the test app'));
   });
   app=null;
   app=await launch();page=await app.firstWindow();
   await enterWorkspace(page);
   await page.locator('#history .session-link').filter({hasText:'集成测试'}).click();
   await page.waitForFunction(()=>document.getElementById('chat').textContent.includes('应用退出，任务已中断'));
   await page.locator('#taskSummary').click();
   await page.locator('#sourceEvidenceBlock').waitFor({state:'visible'});
   assert.match(await page.locator('#sourceEvidence').textContent(),/hello\.txt/);
   await page.locator('#resumeTask').click();
   await page.waitForFunction(()=>document.getElementById('chat').textContent.split('续跑完成').length===3 && document.getElementById('stop').hidden && !document.getElementById('newChat').disabled);
   assert.equal(continuation.originalRequest,'CRASH_READ');
   assert.deepEqual(continuation.sourceReferences.map(({path,availableInSelectedWorkspace})=>({path,availableInSelectedWorkspace})),[{path:'hello.txt',availableInSelectedWorkspace:true}]);
   assert.equal(crashRead.content,'hello');
   await app.evaluate(({dialog},workspace)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[workspace]});},workspace);
   await page.locator('#newProject').click();
   await page.locator('#projectName').fill('研究工作区');
   await page.locator('#projectInstructions').fill('PROJECT_RULE_7: use short headings');
   await page.locator('#projectForm button[type=submit]').click();
   await page.locator('#chooseProjectWorkspace').click();
   await page.waitForFunction(()=>document.getElementById('projectPath').textContent.endsWith('/workspace'));
   const sourceFile=path.join(dir,'项目交付规范.md');
   await fs.writeFile(sourceFile,sourceText);
   await app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});},sourceFile);
   await page.locator('#addProjectSource').click();
   await page.getByRole('button',{name:'移除资料 项目交付规范.md'}).waitFor();
   const [project]=await page.evaluate(()=>window.nova.projects.list());
   assert.deepEqual(project.sources,[{id:project.sources[0].id,name:'项目交付规范.md',bytes:Buffer.byteLength(sourceText)}]);
   await fs.writeFile(sourceFile,'保存快照后修改原文件');
   if(process.env.XIAOXIAO_SMOKE_QA_DIR) await page.locator('#projectDialog').screenshot({path:path.join(process.env.XIAOXIAO_SMOKE_QA_DIR,'project-settings.png')});
   await page.locator('#closeProject').click();
   await page.locator('#taskMode').click();
   assert.equal(await page.locator('#conversationProject').textContent(),'研究工作区');
   assert.match(await page.locator('#workspaceLabel').textContent(),/workspace/);
   assert.equal(await page.locator('#history .session-link').count(),0);
   async function probe(name) {
     await page.locator('#prompt').fill('PROJECT_PROBE '+name);
     await page.locator('#send').click();
     await page.waitForFunction(()=>document.getElementById('chat').textContent.includes('项目测试成功') && document.getElementById('stop').hidden && !document.getElementById('newChat').disabled);
     return projectRequests.get('PROJECT_PROBE '+name);
   }
   const firstProjectRequest = await probe('first');
   assert.match(firstProjectRequest.system,/PROJECT_RULE_7/);
   assert(firstProjectRequest.tools.some(tool=>tool.function.name==='list_files'));
   assert.deepEqual(firstProjectRequest.sourceResult,{name:'项目交付规范.md',text:sourceText});
   await page.locator('#newChat').click();
   await page.locator('#chatMode').click();
   const secondProjectRequest = await probe('second');
   assert.match(secondProjectRequest.system,/PROJECT_RULE_7/);
   assert.deepEqual(secondProjectRequest.sourceResult,firstProjectRequest.sourceResult);
   assert(!secondProjectRequest.tools.some(tool=>tool.function.name==='list_files'));
   assert.equal(await page.locator('#history .session-link').count(),2);
   await page.locator('#projectList button').filter({hasText:'全部会话'}).click();
   const outsideRequest = await probe('outside');
   assert.doesNotMatch(outsideRequest.system,/PROJECT_RULE_7/);
   assert(!outsideRequest.tools.some(tool=>['list_files','read_project_source'].includes(tool.function.name)));
   await page.locator('#conversationMenu').click();
   await page.locator('#moveConversation').click();
   await page.locator('#moveTarget').selectOption({label:'研究工作区'});
   await page.locator('#moveForm button[type=submit]').click();
   await page.waitForFunction(()=>!document.getElementById('moveDialog').open);
   await app.close();app=await launch();page=await app.firstWindow();
   await enterWorkspace(page);
   await page.locator('#projectList button').filter({hasText:'研究工作区'}).click();
   assert.equal(await page.locator('#history .session-link').count(),3);
   await page.locator('#editProject').click();
   assert.match(await page.locator('#projectInstructions').inputValue(),/PROJECT_RULE_7/);
   assert.match(await page.locator('#projectPath').textContent(),/workspace$/);
   await page.getByRole('button',{name:'移除资料 项目交付规范.md'}).click();
   await page.waitForFunction(()=>document.getElementById('projectSourceList').childElementCount===0);
   assert.deepEqual((await page.evaluate(()=>window.nova.projects.list()))[0].sources,[]);
   await page.locator('#closeProject').click();
   const afterRemoval=await probe('removed');
   assert(!afterRemoval.tools.some(tool=>tool.function.name==='read_project_source'));
   await probe('before-branch');
   const readSessions = () => page.evaluate(() => window.nova.conversations.list());
   const parent = (await readSessions()).find(row => row.title === 'PROJECT_PROBE removed');
   assert(parent.messages.length >= 4);
   const session = id => page.locator('.session-row[data-session="' + id + '"]');
   await page.locator('#prompt').fill('留在原会话的草稿');
   await page.locator('#chat .message-fork').first().click();
   await page.locator('#branchSource').waitFor();
   const fork = (await readSessions()).find(row => row.branchOf === parent.id);
   assert.equal(fork.messages.length, 2);
   assert.equal(fork.messages[1].content, parent.messages[1].content);
   assert.equal(fork.projectId, parent.projectId);
   assert.equal(fork.providerId, parent.providerId);
   await page.locator('#prompt').fill('WAIT');
   await page.locator('#send').click();
   await page.waitForFunction(() => document.getElementById('chat').textContent.includes('等待停止'));
   await page.locator('#branchSource').click();
   assert.equal(await page.locator('#prompt').inputValue(), '留在原会话的草稿');
   assert.equal(await session(fork.id).count(), 1);
   assert.equal(await page.locator('#projectList [aria-pressed="true"]').evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
   assert.equal(await page.locator('#history .session-link[aria-current="page"]').count(), 1);
   await session(fork.id).locator('.session-link').click({button:'right'});
   await page.locator('#renameConversation').click();
   await page.locator('#renameInput').fill('后台任务新名称');
   await page.locator('#renameForm button[type=submit]').click();
   await session(fork.id).getByText('后台任务新名称').waitFor();
   assert.equal(await page.locator('#conversationTitle').textContent(), parent.title);
   await session(fork.id).locator('.session-more').click();
   await page.locator('#deleteConversation').click();
   assert.equal(await page.locator('#confirmDelete').textContent(), '停止并删除');
   await page.locator('#cancelDelete').click();
   assert.equal(await page.locator('#runningList .session-link').count(), 1);
   await session(fork.id).locator('.session-more').click();
   await page.locator('#deleteConversation').click();
   await page.locator('#confirmDelete').click();
   await session(fork.id).waitFor({state:'hidden'});
   assert(!(await readSessions()).some(row => row.id === fork.id));
   assert.equal(await page.locator('#prompt').inputValue(), '留在原会话的草稿');
   await session(parent.id).locator('.session-more').click();
   await page.locator('#renameConversation').press('ArrowDown');
   assert.equal(await focused(), 'forkConversation');
   await page.keyboard.press('Enter');
   await page.locator('#branchSource').waitFor();
   const full = (await readSessions()).find(row => row.branchOf === parent.id);
   assert.equal(full.messages.length, parent.messages.length);
   await session(parent.id).locator('.session-more').click();
   await page.locator('#deleteConversation').click();
   await page.locator('#confirmDelete').click();
   await session(parent.id).waitFor({state:'hidden'});
   await app.close();app=await launch();page=await app.firstWindow();
   await enterWorkspace(page);
   await session(full.id).locator('.session-link').click();
   assert.equal(await page.locator('#branchSource').isVisible(), false);
   assert.equal(await page.locator('#chat .message').count(), full.messages.length);
   const firstReply = page.locator('#chat .message.assistant').first();
   const firstQuestion = page.locator('#chat .message.user').first();
   // Capture the main-process clipboard write without replacing the user's pasteboard.
   await app.evaluate(({clipboard}) => { clipboard.writeText = text => { globalThis.copiedReply = text; }; });
   await firstReply.getByRole('button', {name:'复制回复'}).click();
   await firstReply.getByRole('status').getByText('已复制').waitFor();
   assert.equal(await app.evaluate(() => globalThis.copiedReply), full.messages[1].content);
   await firstReply.getByRole('button', {name:'有帮助', exact:true}).click();
   await firstReply.locator('[aria-label="有帮助"][aria-pressed=true]').waitFor();
   await firstReply.getByRole('button', {name:'没有帮助'}).click();
   await firstReply.locator('[aria-label="没有帮助"][aria-pressed=true]').waitFor();
   assert.equal((await readSessions()).find(row => row.id === full.id).messages[1].rating, 'down');
   if (process.env.XIAOXIAO_SMOKE_QA_DIR) {
     await fs.mkdir(process.env.XIAOXIAO_SMOKE_QA_DIR, {recursive:true});
     await firstReply.locator('.i-copy').waitFor();
     await firstReply.screenshot({scale:'css', path:path.join(process.env.XIAOXIAO_SMOKE_QA_DIR, 'message-actions.png')});
   }
   await page.locator('#prompt').fill('等待继续的草稿');
   await firstQuestion.getByRole('button', {name:'编辑并重新发送'}).click();
   await page.locator('#cancelRevise').click();
   assert.equal(await page.locator('#prompt').inputValue(), '等待继续的草稿');
   await firstQuestion.getByRole('button', {name:'编辑并重新发送'}).click();
   await page.locator('#reviseText').fill('PROJECT_PROBE edited');
   await page.locator('#sendRevision').click();
   await page.waitForFunction(() => document.querySelector('#chat .assistant .message-fork:enabled') && !document.getElementById('branchSource').hidden);
   const edited = (await readSessions()).find(row => row.branchOf === full.id);
   assert.equal(edited.messages[0].content, 'PROJECT_PROBE edited');
   assert.equal(edited.messages.length, 2);
   await firstReply.getByRole('button', {name:'上一个版本'}).click();
   assert.equal(await firstReply.locator('.reply-versions > span').textContent(), '1 / 2');
   await firstReply.getByRole('button', {name:'下一个版本'}).click();
   assert.equal(await firstQuestion.locator('.message-content').first().textContent(), 'PROJECT_PROBE edited');
   await page.locator('#branchSource').click();
   assert.equal(await page.locator('#prompt').inputValue(), '等待继续的草稿');
   const lastReply = page.locator('#chat .message.assistant').last();
   await lastReply.getByRole('button', {name:'重新生成'}).click();
   if (full.agent) await page.locator('#sendRevision').click();
   await page.waitForFunction(() => !document.getElementById('branchSource').hidden && document.querySelectorAll('#chat .assistant .message-fork').length >= 2 && document.getElementById('stop').hidden);
   const replayed = (await readSessions()).find(row => row.branchOf === full.id && row.id !== edited.id);
   assert.deepEqual(replayed.messages.map(m => [m.role, m.content]), full.messages.map(m => [m.role, m.content]));
   await page.locator('#branchSource').click();
   assert.equal(await page.locator('#prompt').inputValue(), '等待继续的草稿');
   await session(replayed.id).locator('.session-more').click();
   await page.locator('#deleteConversation').click();
   await page.locator('#confirmDelete').click();
   await session(replayed.id).waitFor({state:'detached'});
   assert.equal(await lastReply.locator('.reply-versions').count(), 0);
   assert.equal(await firstReply.locator('.reply-versions > span').textContent(), '1 / 2');
   // Return to an unsent project draft after editing in another chat.
   await page.locator('#projectList button').filter({hasText:'研究工作区'}).click();
   await page.locator('#planMode').click();
   await page.locator('#prompt').fill('项目中的草稿');
   await page.locator('#composerToolsButton').click();
   await page.locator('#toggleSystem').click();
   await page.locator('#systemPrompt').fill('本项目的临时指令');
   await page.locator('#closeSystem').click();
   await session(full.id).locator('.session-link').click();
   await page.locator('#chatMode').click();
   await page.locator('#newChat').click();
   assert.equal(await page.locator('#planMode').getAttribute('aria-pressed'), 'true');
   assert.equal(await page.locator('#prompt').inputValue(), '项目中的草稿');
   assert.equal(await page.locator('#systemPrompt').inputValue(), '本项目的临时指令');
   // Put a menu trigger near the lower edge and verify keyboard dismissal and cancel.
   await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setSize(900,600));
   await page.evaluate(async id => {
     for (let i=0; i<15; i++) await window.nova.conversations.create({title:'布局测试 ' + i, providerId:id});
   },providerId);
   await page.reload();
   await enterWorkspace(page);
   await session(full.id).locator('.session-more').scrollIntoViewIfNeeded();
   for (const colorScheme of ['dark','light']) {
     await page.emulateMedia({colorScheme});
     const trigger = session(full.id).locator('.session-more');
     await trigger.press('Enter');
     assert(await page.locator('#sessionMenu').evaluate(menu => {
       const rect = menu.getBoundingClientRect();
       return rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth;
     }), 'Entire conversation menu fits in compact ' + colorScheme);
     await page.keyboard.press('Escape');
     assert(await trigger.evaluate(node => node === document.activeElement));
     await trigger.press('Enter');
     await page.locator('#deleteConversation').click();
     await page.keyboard.press('Escape');
     await page.waitForFunction(id => document.activeElement.closest('.session-row')?.dataset.session === id, full.id);
   }
   console.log('PASS: Desktop launch, model onboarding, compact dark layout, settings shortcut, provider IPC, workspace dialog, streamed tool loop, persisted history, settings UI, task checklist, draft preview and Markdown/PDF export, rename/export, stop, explicit resume, abrupt process exit, checkpoint restore, and project scope, shared settings, references in chat/task modes, snapshot persistence, removal, move and restart.');
 }finally{if(app)await app.close();server.closeAllConnections();server.close();await fs.rm(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
