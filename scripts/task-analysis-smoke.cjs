'use strict';

const { _electron: electron } = require('playwright');
const { createServer } = require('node:http');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { Store } = require('../src/store');
const enterWorkspace = require('./enter-workspace.cjs');

async function main() {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'xiaoxiao-analysis-'));
  const workerRequests = [];
  const closedWorkers = [];
  let app;
  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"data":[{"id":"fixture-model"}]}');
        return;
      }
      const body = JSON.parse(raw);
      const event = value => res.write('data: ' + JSON.stringify(value) + '\n\n');
      const end = value => { event(value); res.end(); };
      const system = body.messages.find(message => message.role === 'system')?.content || '';
      if (system.includes('independent analyst')) {
        const piece = JSON.parse(body.messages.at(-1).content);
        workerRequests.push({ goal: piece.goal, tools: body.tools || null, maxTokens: body.max_tokens });
        if (piece.goal === '快速证据核对') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          end({ choices: [{ delta: { content: '找到并验证了发布说明中的版本字段。' }, finish_reason: 'stop' }] });
          return;
        }
        res.once('close', () => { if (!res.writableFinished) closedWorkers.push(piece.goal); });
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        return;
      }
      assert(body.tools?.some(item => item.function?.name === 'delegate_analysis'), 'parent request must have the delegate tool');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      end({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'analysis-batch', type: 'function', function: {
        name: 'delegate_analysis', arguments: JSON.stringify({ pieces: [
          { goal: '快速证据核对', context: '版本字段：2.4.1' },
          { goal: '超时的远程核对', context: '远程服务响应缓慢' },
          { goal: '等待取消的核对', context: '需要等待父任务停止' }
        ] })
      } }] }, finish_reason: 'tool_calls' }] });
    } catch (error) {
      console.error('analysis smoke fixture failed:', error);
      res.destroy(error);
    }
  });

  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const store = new Store(data);
    store.write('providers', [{ id: 'fixture', name: '并行分析测试', model: 'fixture-model', kind: 'ollama',
      baseUrl: `http://127.0.0.1:${server.address().port}/v1` }]);
    store.write('conversations', [{ id: 'analysis-check', title: '并行分析验收', agent: true, providerId: 'fixture',
      systemPrompt: '', messages: [], updatedAt: Date.now() }]);
    app = await electron.launch({
      args: process.env.XIAOXIAO_SMOKE_EXECUTABLE ? [] : ['.'],
      ...(process.env.XIAOXIAO_SMOKE_EXECUTABLE ? { executablePath: process.env.XIAOXIAO_SMOKE_EXECUTABLE } : {}),
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, XIAOXIAO_SMOKE_DIR: data, XIAOXIAO_ANALYSIS_TIMEOUT_MS: '1200', XIAOXIAO_ANALYSIS_TIMEOUTS_MS: '[1200,1200,30000]' }
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await enterWorkspace(page);
    await page.locator('#history .session-row[data-session="analysis-check"] .session-link').click();
    await page.locator('#prompt').fill('请并行核对这三项独立资料。');
    await page.locator('#send').click();
    await page.waitForFunction(async () => {
      const row = (await window.nova.conversations.list()).find(item => item.id === 'analysis-check');
      const progress = row?.pendingRun?.tools?.findLast(tool => tool.name === 'delegate_analysis')?.progress;
      return progress?.results?.[0]?.state === 'completed' && progress.results[1]?.state === 'timed_out'
        && progress.results[2]?.state === 'running';
    }, null, { timeout: 12000 });
    assert.deepEqual(workerRequests.map(row => row.goal).sort(), ['快速证据核对', '超时的远程核对', '等待取消的核对'].sort());
    assert(workerRequests.every(row => row.tools === null), 'child analyses must have no tools or workspace access');
    assert(workerRequests.every(row => row.maxTokens === 1200), 'each child model call must carry the hard output-token cap');
    await page.locator('#toggleTaskPane').click();
    const details = page.locator('.analysis-progress');
    await details.waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.querySelector('.analysis-progress')?.textContent.includes('分析请求超时'));
    await details.locator('summary').click();
    assert.match(await details.textContent(), /找到并验证了发布说明中的版本字段/);
    assert.match(await details.textContent(), /分析请求超时/);
    await page.locator('#stop').click();
    await page.waitForFunction(() => document.getElementById('stop').hidden
      && document.getElementById('activityLog').textContent.includes('已取消'));
    const final = await page.evaluate(async () => {
      const row = (await window.nova.conversations.list()).find(item => item.id === 'analysis-check');
      return row.messages.at(-1)?.recovery?.tools?.findLast(tool => tool.name === 'delegate_analysis')?.progress;
    });
    assert.deepEqual(final.results.map(result => result.state), ['completed', 'timed_out', 'canceled']);
    assert.match(final.results[0].text, /发布说明/);
    assert.match(await page.locator('.analysis-progress').textContent(), /已取消/);
    assert.match(await page.locator('.analysis-progress').textContent(), /输出上限 1200 tokens/);
    for (let attempt = 0; attempt < 50 && !closedWorkers.includes('等待取消的核对'); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert(closedWorkers.includes('等待取消的核对'), 'stopping the parent must abort its in-flight child request');
    assert(pageErrors.length === 0, pageErrors.join('\n'));
    console.log('PASS: desktop subtask budget, timeout, parent cancellation, retained findings and visible recovery details; child requests carried no tools.');
  } finally {
    await app?.evaluate(({ app }) => app.exit(0)).catch(() => {});
    await app?.close().catch(() => {});
    server.closeAllConnections();
    server.close();
    await fs.rm(data, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
