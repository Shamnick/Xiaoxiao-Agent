'use strict';
const { _electron: electron } = require('playwright');
const { Store } = require('../src/store');
const enter = require('./enter-workspace.cjs');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0ioAAAAASUVORK5CYII=';

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xiaoxiao-image-checkpoint-'));
  const calls = [];
  let mode = 'pending', app;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') return res.end(JSON.stringify({data:[]}));
    calls.push(req.method + ' ' + req.url);
    if (mode === 'lost') return req.socket.destroy();
    if (req.method === 'POST' && req.url === '/v1/images/generations') {
      return res.end(JSON.stringify({status_url:'/v1/jobs/first', status:'queued'}));
    }
    if (req.method === 'GET' && req.url === '/v1/jobs/first') {
      return res.end(JSON.stringify(mode === 'pending' ? {status:'pending'} : {status:'completed', data:[{b64_json:png}]}));
    }
    res.writeHead(404).end();
  });
  const launch = async () => {
    const executablePath = process.env.XIAOXIAO_SMOKE_EXECUTABLE;
    app = await electron.launch({executablePath, args:executablePath ? [] : ['.'], cwd:path.resolve(__dirname,'..'),
      env:{...process.env, XIAOXIAO_SMOKE_DIR:dir}});
    const page = await app.firstWindow();
    page.setDefaultTimeout(12000);
    await enter(page);
    await page.locator('#openGenerationStudio').click();
    return page;
  };
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const store = new Store(dir);
    const p = {id:'fixture', model:'image-fixture', kind:'ollama', name:'测试', baseUrl:'http://127.0.0.1:' + server.address().port + '/v1'};
    store.write('providers',[p]);
    let page = await launch();
    await page.locator('#generationImageModel').selectOption(p.id);
    await page.locator('#generationImagePrompt').fill('重启验证');
    await page.locator('#runGeneration').click();
    await page.waitForFunction(async () => Object.values(await nova.generation.receipts()).includes('accepted'));
    const receiptDeadline = Date.now() + 5000;
    let receiptEntries = Object.entries(store.read('video-receipts', {}));
    while (!receiptEntries.some(([, row]) => row.imagePath === '/v1/jobs/first') && Date.now() < receiptDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
      receiptEntries = Object.entries(store.read('video-receipts', {}));
    }
    const [id, receipt] = receiptEntries.find(([, row]) => row.imagePath === '/v1/jobs/first') || [];
    assert(id && receipt, 'accepted image job did not persist its recovery receipt');
    assert.deepEqual(Object.keys(receipt).sort(), ['connection','imagePath','kind']);
    assert.equal(receipt.imagePath, '/v1/jobs/first');
    const exited = once(app.process(),'exit');
    app.process().kill('SIGKILL');
    await exited;
    const before = calls.length;
    mode = 'ready';
    page = await launch();
    await page.locator('#generationHistory button').filter({hasText:'重启验证'}).click();
    const resume = page.getByRole('button',{name:'继续查询原图片'});
    store.write('providers',[{...p, model:'different'}]);
    await resume.click();
    await page.locator('.creation-preview').filter({hasText:'原连接已更改'}).waitFor();
    assert.deepEqual(calls.slice(before), []);
    store.write('providers',[p]);
    await resume.click();
    await page.getByText('已取回原图片',{exact:true}).waitFor();
    await page.waitForFunction(id => document.querySelector('#creation-' + id + ' img')?.naturalWidth === 1, id);
    assert.equal(await page.evaluate(async id => (await readAssets(id))[0].data, id), png);
    assert.deepEqual(calls.slice(before), ['GET /v1/jobs/first']);
    assert.equal(calls.filter(c => c.startsWith('POST')).length,1);
    const evidence = new Store(path.join(dir,'ModelCapabilities')).read('evidence', []);
    const recovered = evidence.find(row => row.requestId === id && row.outcome === 'observed');
    assert(recovered);
    assert.deepEqual(recovered.output, {count:1,mimeType:'image/png',bytes:Buffer.from(png,'base64').length,width:1,height:1});
    assert.equal(JSON.stringify(evidence).includes('重启验证'), false);
    assert.equal(JSON.stringify(evidence).includes(p.baseUrl), false);
    await page.waitForFunction(async id => !(id in await nova.generation.receipts()), id);
    mode = 'lost';
    await page.locator('#generationNew').click();
    await page.locator('#generationImagePrompt').fill('丢失响应');
    await page.locator('#runGeneration').click();
    await page.locator('.creation-preview').filter({hasText:'提交结果未知'}).waitFor();
    assert(await resume.isHidden());
    const dialog = page.waitForEvent('dialog');
    const click = page.getByRole('button',{name:'重新生成这一轮'}).click();
    await (await dialog).dismiss();
    await click;
    assert.equal(calls.filter(c => c.startsWith('POST')).length,2);
    console.log('PASS: after hard kill, original image recovered with 1 GET and 0 new submissions; changed model rejected; lost response prompts before resubmitting.');
  } finally {
    await app?.close(); server.closeAllConnections(); server.close(); await fs.rm(dir,{recursive:true,force:true});
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
