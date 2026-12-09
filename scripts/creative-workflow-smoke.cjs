'use strict';
const { _electron: electron } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { createHash } = require('node:crypto');
const { Store } = require('../src/store');
const enter = require('./enter-workspace.cjs');

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'xiaoxiao-creative-'));
  const clip = await fs.readFile(path.join(__dirname,'fixtures/moving-square.mp4'));
  const conversationId = '11111111-1111-4111-8111-111111111111';
  let posts = 0, polls = 0, online = false, frameHash, app;
  const pollMethods = [];
  const server = http.createServer(async (req,res) => {
    if (req.method === 'POST' && req.url === '/v1/videos') {
      posts++;
      const parts = await new Response(req,{headers:req.headers}).formData();
      frameHash = createHash('sha256').update(Buffer.from(await parts.get('input_reference').arrayBuffer())).digest('hex');
      return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({id:'selected-poster'}));
    }
    if (req.url === '/v1/videos/selected-poster') {
      pollMethods.push(req.method);
      polls++;
      return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({status:online?'completed':'pending'}));
    }
    if (req.url === '/v1/videos/selected-poster/content') return res.writeHead(200,{'content-type':'video/mp4'}).end(clip);
    res.writeHead(200,{'content-type':'application/json'}).end('{"data":[]}');
  });
  const launch = async () => {
    const executablePath = process.env.XIAOXIAO_SMOKE_EXECUTABLE;
    app = await electron.launch({executablePath,args:executablePath?[]:['.'],cwd:path.resolve(__dirname,'..'),env:{...process.env,XIAOXIAO_SMOKE_DIR:dir}});
    const page = await app.firstWindow();
    page.setDefaultTimeout(12000);
    await enter(page);
    await page.locator('#history .session-row[data-session="'+conversationId+'"] .session-link').click();
    return page;
  };
  try {
    server.listen(0,'127.0.0.1'); await once(server,'listening');
    const db = new Store(dir);
    db.write('conversations',[{id:conversationId,title:'简报会话',providerId:'fixture',messages:[],updatedAt:Date.now()}]);
    db.write('providers',[{id:'fixture',kind:'ollama',model:'clip',name:'隔离服务',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'}]);
    let page = await launch();
    const click = id => page.locator('#'+id).click();
    await click('openProofFromRail');
    await click('proofExport');
    await click('proofAdoptPoster');
    await page.locator('#creativeWorkflowArt').waitFor();
    await page.locator('#generationVideoModel').selectOption('fixture');
    await click('runGeneration');
    await click('cancelCreativeVideo');
    assert.equal(posts,0);
    const target = path.join(dir,'approved.png');
    await app.evaluate(({dialog},file)=>{dialog.showSaveDialog=async()=>({filePath:file,canceled:false});},target);
    await click('creativeWorkflowPoster');
    await page.locator('#creativeWorkflowStatus').filter({hasText:'回读核验'}).waitFor();
    const savedHash = createHash('sha256').update(await fs.readFile(target)).digest('hex');
    assert.equal(posts,0);
    await click('runGeneration');
    await page.locator('#creativeVideoConfirmCheck').check();
    await click('submitCreativeVideo');
    for (const deadline = Date.now() + 12000; ; ) {
      if (Object.values(db.read('video-receipts',{})).some(receipt => receipt.remoteId === 'selected-poster')) break;
      assert(Date.now() < deadline, 'Accepted video receipt did not reach disk');
      await delay(25);
    }
    assert.equal(posts,1); assert.equal(frameHash,savedHash);
    const exited=once(app.process(),'exit'); app.process().kill('SIGKILL'); await exited;
    online = true;
    page = await launch();
    await click('openGenerationStudio');
    await page.locator('#generationHistory button').filter({hasText:'让灵感成形'}).first().click();
    await page.getByRole('button',{name:'继续查询原视频'}).click();
    await page.waitForFunction(()=>document.querySelector('.creation-turn video')?.duration>0);
    assert(polls>=1); assert(pollMethods.every(method => method === 'GET')); assert.equal(posts,1);
    await click('creativeWorkflowVoice');
    await page.locator('#generationAudioModel').selectOption('macos-system-speech');
    await click('runGeneration');
    await page.waitForFunction(()=>document.querySelector('.creation-turn audio')?.duration>0);
    const [flow] = db.read('creative-workflows',[]);
    assert.equal(flow.videoAttempts.length,1); assert.equal(flow.narrationAttempts.length,1);
    assert.equal(flow.videoAttempts[0].output.sha256,createHash('sha256').update(clip).digest('hex'));
    assert.equal(flow.narrationAttempts[0].videoRequestId,flow.videoAttempts[0].requestId);
    await click('closeGenerationStudio');
    await click('toggleTaskPane');
    const links=page.locator('#conversationCreationList button');
    assert.equal(await links.count(),2);
    await links.filter({hasText:'视频'}).first().click();
    assert.equal(await page.locator('.creation-turn:focus').getAttribute('id'),'creation-'+flow.videoAttempts[0].requestId);
    await click('closeGenerationStudio');
    await click('newChat');
    assert(await page.locator('#conversationCreations').isHidden());
    console.log('PASS: accepted and exported exact poster, declined video without POST, approved one multipart POST, resumed original clip after hard kill, linked local narration.');
  } finally { await app?.close().catch(()=>{}); server.closeAllConnections(); server.close(); await fs.rm(dir,{recursive:true,force:true}); }
})().catch(error=>{ console.error(error); process.exitCode=1; });
