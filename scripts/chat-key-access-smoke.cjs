'use strict';

const assert = require('node:assert/strict');
const {once} = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {_electron: electron} = require('playwright');
const {Store} = require('../src/store');

async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xiaoxiao-key-wait-'));
  const store = new Store(dir);
  let app, requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    if (req.headers.authorization !== 'Bearer synthetic-access') return res.writeHead(401).end();
    res.writeHead(200, {'Content-Type':'text/event-stream'});
    res.write('data: {"choices":[{"delta":{"content":"已收到"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const row = {id:'qa',kind:'openai-compatible',name:'测试',model:'fixture',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'};
    store.write('providers',[row]);
    const executablePath = process.env.XIAOXIAO_SMOKE_EXECUTABLE;
    app = await electron.launch({executablePath, args:executablePath?[]:['.'], cwd:path.resolve(__dirname,'..'),
      env:{...process.env,XIAOXIAO_SMOKE_DIR:dir}});
    const page = await app.firstWindow();
    page.setDefaultTimeout(10000);
    await page.locator('#presenceKnot').click();
    await app.evaluate(({safeStorage}) => {
      safeStorage.decryptString = () => { throw Error('Unexpected synchronous credential read'); };
      safeStorage.isAsyncEncryptionAvailable = async () => true;
      safeStorage.decryptStringAsync = () => new Promise((resolve,reject) => {
        globalThis.finishKeyRead = allow => allow ? resolve({result:'synthetic-access'}) : reject(Error('denied'));
      });
    });
    store.write('providers',[{...row, encrypted:true, apiKey:'c3ludGhldGlj'}]);
    async function sendWaiting() {
      await page.locator('#prompt').fill('验证连接');
      await page.locator('#prompt').press('Enter');
      await page.locator('#runOverviewStatus').filter({hasText:'正在读取系统保存的模型密钥'}).waitFor();
      const active = await page.evaluate(() => nova.chat.runs());
      assert.equal(active.length,1);
      return active[0].conversationId;
    }
    const finishKey = allow => app.evaluate((_,allow)=>globalThis.finishKeyRead(allow),allow);
    const settled = () => page.locator('#stop').waitFor({state:'hidden'});
    const last = id => store.read('conversations',[]).find(row=>row.id===id).messages.at(-1);
    const stopped = await sendWaiting();
    await page.locator('#stop').click();
    await settled();
    assert.equal(last(stopped).failed,true);
    await finishKey(true);
    assert.equal(requests,0);

    const denied = await sendWaiting();
    await finishKey(false);
    await settled();
    assert.match(last(denied).error,/系统密钥授权/);
    assert.equal(requests,0);

    const changed = await sendWaiting();
    store.write('providers',[{...row,model:'updated',encrypted:true,apiKey:'c3ludGhldGlj'}]);
    await finishKey(true);
    await settled();
    assert.match(last(changed).error,/模型连接已更改/);
    assert.equal(requests,0);

    const ok = await sendWaiting();
    await finishKey(true);
    await settled();
    assert.equal(last(ok).content,'已收到');
    assert.equal(requests,1);
    assert(!JSON.stringify(store.read('conversations')).includes('synthetic-access'));
    console.log('PASS: stopped during key access, denied access, edited route, and one authenticated submission ending on an open SSE transport.');
  } finally {
    try { await app?.close(); } finally {
      server.closeAllConnections(); server.close(); await fs.rm(dir,{recursive:true,force:true});
    }
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
