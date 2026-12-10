'use strict';

// Run each signed package against a newly created profile on the same Mac.
const { _electron: electron } = require('playwright');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const enter = require('./enter-workspace.cjs');

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0ioAAAAASUVORK5CYII=';
const oldExe = process.env.XIAOXIAO_OLD_EXECUTABLE;
const newExe = process.env.XIAOXIAO_SMOKE_EXECUTABLE;
const qa = process.env.XIAOXIAO_SMOKE_QA_DIR;

async function run(previous = oldExe, current = newExe, activate = source => source) {
  assert(previous && current && previous !== current, 'Set both executable paths to different packaged builds');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xiaoxiao-upgrade-'));
  const profile = path.join(root, 'profile');
  const backup = path.join(root, 'backup');
  const restored = path.join(root, 'restored');
  let requests = 0, app, page, upgradedImage;
  const newTitle = '升级后新增的简报';
  const newPrompt = '升级后的封面';
  const newReply = '新版简报已确认，地点为二楼展厅。';
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') return res.end(JSON.stringify({data:[{id:'fixture'}]}));
    requests++;
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && req.url === '/v1/images/generations') return res.end(JSON.stringify({data:[{b64_json:upgradedImage || png}]}));
    if (req.method === 'POST' && req.url === '/v1/chat/completions') return res.end(JSON.stringify({choices:[{message:{role:'assistant',content:upgradedImage ? newReply : '工作坊改到周五。'},finish_reason:'stop'}]}));
    res.writeHead(404).end();
  });
  async function launch(source, dir) {
    const executablePath = await activate(source);
    app = await electron.launch({executablePath,args:[],env:{...process.env,XIAOXIAO_SMOKE_DIR:dir}});
    const info = await app.evaluate(({app})=>({version:app.getVersion(),dir:app.getPath('userData'),exe:app.getPath('exe')}));
    assert.equal(info.dir, dir);
    assert.equal(await fs.realpath(info.exe),await fs.realpath(executablePath));
    page = await app.firstWindow();
    page.setDefaultTimeout(12000);
    await enter(page);
    return info.version;
  }
  async function close() { if (app) { await app.close(); app = null; } }
  try {
    server.listen(0, '127.0.0.1');
    await once(server,'listening');
    const from = await launch(previous,profile);
    const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
    const ids = await page.evaluate(async baseUrl => {
      const providerId = await nova.providers.save({name:'升级验证',kind:'openai-compatible',baseUrl,model:'fixture',stream:false});
      await nova.preferences.set({key:'textSize',value:'large'});
      await nova.preferences.set({key:'defaultModel',value:providerId});
      const c = await nova.conversations.create({title:'升级前的会话',providerId});
      await nova.conversations.save({id:c.id,pinned:true});
      await nova.chat.send({conversationId:c.id,requestId:crypto.randomUUID(),text:'活动改到周五'});
      return {providerId,conversationId:c.id};
    },baseUrl);
    // Reload so the old creation workspace sees the saved connection.
    await page.reload();
    await enter(page);
    await page.locator('#openGenerationStudio').click();
    await page.locator('#generationImageModel').selectOption(ids.providerId);
    await page.locator('#generationImagePrompt').fill('升级前的作品');
    await page.locator('#runGeneration').click();
    await page.locator('.generation-result').waitFor();
    await page.locator('#generationImagePrompt').fill('升级前未提交的草稿');
    await close();
    await fs.cp(profile,backup,{recursive:true});
    const before = requests;
    assert.equal(before,2);
    async function verify(dir) {
      const requestsBeforeOpen = requests;
      const version = await launch(current,dir);
      assert.notEqual(version,from);
      const result = await page.evaluate(async ids => {
        const c = (await nova.conversations.list()).find(row=>row.id===ids.conversationId);
        const p = (await nova.providers.list()).find(row=>row.id===ids.providerId);
        const prefs = await nova.preferences.get();
        return {title:c?.title,pinned:c?.pinned,text:c?.messages.map(m=>m.content),connection:p?.baseUrl,
          model:p?.model,defaultModel:prefs.defaultModel,textSize:prefs.textSize};
      },ids);
      assert.deepEqual(result,{title:'升级前的会话',pinned:true,text:['活动改到周五','工作坊改到周五。'],connection:baseUrl,
        model:'fixture',defaultModel:ids.providerId,textSize:'large'});
      await page.locator('#openGenerationStudio').click();
      await page.locator('#generationHistory button').filter({hasText:'升级前的作品'}).click();
      await page.locator('.generation-result').waitFor();
      assert.equal(await page.locator('#generationImagePrompt').inputValue(),'升级前未提交的草稿');
      const output = path.join(dir,'restored.png');
      await app.evaluate(({dialog},file)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:file});},output);
      await page.locator('#saveGeneration').click();
      await page.getByText(/作品已保存 · SHA-256 回读核对一致/).waitFor();
      assert.equal((await fs.readFile(output)).toString('base64'),png);
      assert.equal(requests,requestsBeforeOpen);
      await close();
      return version;
    }
    const to = await verify(profile);
    await launch(current,profile);
    upgradedImage = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 2;
      canvas.height = 1;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#b6dfc9';
      ctx.fillRect(0, 0, 2, 1);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    const newId = await page.evaluate(async ({providerId, title}) => {
      const c = await nova.conversations.create({title, providerId});
      await nova.chat.send({conversationId:c.id, requestId:crypto.randomUUID(), text:'请确认新版简报的地点'});
      return c.id;
    }, {providerId:ids.providerId, title:newTitle});
    const exported = path.join(root, '新版简报.md');
    await app.evaluate(({dialog}, file) => {dialog.showSaveDialog = async () => ({canceled:false, filePath:file});}, exported);
    const receipt = await page.evaluate(id => nova.conversations.export(id), newId);
    assert.equal(receipt.verification, 'matched');
    const documentBytes = await fs.readFile(exported);
    assert(documentBytes.toString().includes(newReply));
    await page.locator('#openGenerationStudio').click();
    await page.locator('#generationNew').click();
    await page.locator('#generationImageModel').selectOption(ids.providerId);
    await page.locator('#generationImagePrompt').fill(newPrompt);
    await page.locator('#runGeneration').click();
    await page.locator('.generation-result').waitFor();
    await close();
    const expectedRequests = before + 2;
    assert.equal(requests, expectedRequests);
    for (const [executable, version] of [[previous,from], [current,to]]) {
      assert.equal(await launch(executable, profile), version);
      await page.locator(`#history [data-session="${newId}"] .session-link`).click();
      await page.locator('#chat .assistant').getByText(newReply, {exact:true}).waitFor();
      assert.deepEqual(await fs.readFile(exported), documentBytes);
      await page.locator('#openGenerationStudio').click();
      await page.locator('#generationHistory button').filter({hasText:newPrompt}).click();
      const image = page.locator('img.generation-result');
      await image.waitFor();
      const decoded = await image.evaluate(async img => {
        await img.decode();
        return {width:img.naturalWidth, height:img.naturalHeight, src:img.src};
      });
      assert.deepEqual(decoded, {width:2, height:1, src:'data:image/png;base64,' + upgradedImage});
      const file = path.join(root, 'reopened-' + version + '.png');
      await app.evaluate(({dialog}, file) => {dialog.showSaveDialog = async () => ({canceled:false, filePath:file});}, file);
      await page.locator('#saveGeneration').click();
      await page.getByText(/作品已保存 · SHA-256 回读核对一致/).waitFor();
      assert.equal((await fs.readFile(file)).toString('base64'), upgradedImage);
      await close();
      assert.equal(requests, expectedRequests);
    }
    await verify(profile);
    await fs.cp(backup,restored,{recursive:true});
    await verify(restored);
    const report = {from,to,platform:process.platform,arch:process.arch,upgrade:true,restored:true,rollbackPreservedNewData:true,
      verified:['messages','pin','model connection','preferences','media history','unsent draft','export bytes',
        'post-upgrade chat reply','post-upgrade Markdown bytes','post-upgrade decoded image and re-export bytes'],
      expectedSubmissions:expectedRequests, repeatRequests:requests-expectedRequests};
    if (qa) {
      await fs.mkdir(qa,{recursive:true});
      await fs.writeFile(path.join(qa,'upgrade-'+from+'-to-'+to+'.json'),JSON.stringify(report,null,2));
    }
    console.log('PASS',report);
    return report;
  } finally {
    try { await close(); } finally { server.closeAllConnections(); server.close(); await fs.rm(root,{recursive:true,force:true}); }
  }
}
module.exports = {run};
if (require.main === module) run().catch(error=>{console.error(error);process.exitCode=1;});
