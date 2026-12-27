'use strict';
const { _electron: electron } = require('playwright');
const {Store} = require('../src/store');
const enter = require('./enter-workspace.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const {once} = require('node:events');

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'xiaoxiao-budget-'));
  let app, posts = 0;
  const server = http.createServer((req,res) => {
    if (req.method === 'POST') posts++;
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({choices:[{message:{content:'预算用例通过'},finish_reason:'stop'}]}));
  });
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    new Store(dir).write('providers',[{id:'fixture',kind:'ollama', name:'预算服务',model:'fixture',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',stream:false}]);
    const executablePath = process.env.XIAOXIAO_SMOKE_EXECUTABLE;
    app = await electron.launch({executablePath,args:executablePath?[]:['.'],env:{...process.env,XIAOXIAO_SMOKE_DIR:dir}});
    const page = await app.firstWindow();
    await enter(page);
    const settings = page.locator('#settings:visible, #settingsCompact:visible').first();
    await settings.click();
    await page.locator('#budgetTab').click();
    await page.locator('#budgetLimit').fill('1');
    await page.locator('#budgetBound').fill('0.65');
    await page.locator('#budgetEstimate').fill('0.25');
    await page.getByRole('button',{name:'保存预算',exact:true}).click();
    await page.getByText('本地预算已保存。',{exact:true}).waitFor();
    await page.locator('#closeSettings').click();
    await page.locator('#prompt').fill('第一次');
    await page.locator('#prompt').press('Enter');
    await page.locator('#chat .assistant').filter({hasText:'预算用例通过'}).waitFor();
    await page.locator('#prompt').fill('第二次');
    await page.locator('#prompt').press('Enter');
    await page.locator('#errorBanner').filter({hasText:'可用预算不足'}).waitFor();
    assert.equal(posts,1);
    await settings.click();
    await page.locator('#budgetTab').click();
    await page.locator('#budgetUsage').filter({hasText:'已预留 ¥0.65 · 1 次预算内提交 · 参考估算 ¥0.25'}).waitFor();
    console.log('PASS: settings to chat, rejected second request before POST, separate estimate and reservation.');
  } finally {
    await app?.close();
    server.closeAllConnections();
    server.close();
    await fs.rm(dir,{recursive:true,force:true});
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
