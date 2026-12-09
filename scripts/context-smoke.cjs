'use strict';

const enterWorkspace = require('./enter-workspace.cjs');
const { _electron: electron } = require('playwright');
const { createServer } = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { Store } = require('../src/store');

async function main() {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'xiaoxiao-context-'));
  const workspace = path.join(data, 'workspace');
  await fs.mkdir(workspace);
  const sourceText = '# 发布简报\n截止日期：2026-12-20\n版本：原始材料。\n';
  const revisedSourceText = '# 发布简报\n截止日期：2026-12-24\n版本：任务中断后更新的材料。\n';
  await fs.writeFile(path.join(workspace, 'brief.md'), sourceText);
  const sourceHash = createHash('sha256').update(sourceText).digest('hex');
  let app;
  let releaseGate;
  let notifyRead;
  const readReached = new Promise(resolve => { notifyRead = resolve; });
  const updateGate = new Promise(resolve => { releaseGate = resolve; });
  let state = 'initial';
  let resumed;
  let callId = 0;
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
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const event = value => res.write('data: ' + JSON.stringify(value) + '\n\n');
      const lastUser = body.messages.findLast(message => message.role === 'user' && typeof message.content === 'string')?.content || '';
      const lastTool = body.messages.findLast(message => message.role === 'tool');
      const tools = calls => {
        event({ choices: [{ delta: { tool_calls: calls.map(([name, args], index) => ({
          index, id: 'fixture-' + (++callId), function: { name, arguments: JSON.stringify(args) }
        })) }, finish_reason: 'tool_calls' }] });
        res.end();
      };
      if (state === 'resume-read' && body.messages.at(-1)?.role === 'user' && lastUser.startsWith('Continue the interrupted task')) {
        resumed = JSON.parse(lastUser.slice(lastUser.indexOf('\n') + 1));
        state = 'resume-read';
        tools([['read_file', { path: 'brief.md' }]]);
        return;
      }
      if (lastTool?.tool_call_id && body.messages.some(message => message.role === 'assistant'
        && message.tool_calls?.some(call => call.id === lastTool.tool_call_id && call.function?.name === 'read_file'))) {
        const read = JSON.parse(lastTool.content);
        if (state === 'initial') {
          state = 'wait-for-steering';
          notifyRead(read);
          await updateGate;
          state = 'steering';
          event({ choices: [{ delta: { content: '已读取原始简报，正在组织内容。' }, finish_reason: 'stop' }] });
          res.end();
          return;
        }
        if (state === 'resume-read') {
          assert.notEqual(read.source.sha256, sourceHash, 'resume must detect that its source changed during the interruption');
          assert.equal(read.source.sha256, createHash('sha256').update(revisedSourceText).digest('hex'));
          assert.equal(read.content, revisedSourceText);
          state = 'resume-drafted';
          tools([['save_task_draft', {
            title: '日期简报',
            markdown: '# 日期简报\n\n截止日期：2026-12-31\n\n来源：`brief.md` 的重启后修订版。已检测到工作区资料在任务中断期间更新；按你的明确要求，简报截止日期仍为 `2026-12-31`。'
          }]]);
          return;
        }
        if (state === 'resume-drafted') {
          assert.equal(read.source.sha256, createHash('sha256').update(revisedSourceText).digest('hex'));
          assert.equal(read.content, revisedSourceText);
          event({ choices: [{ delta: { content: '已重新读取修订资料，确认它在任务中断期间发生变化；我保留了你明确指定的 2026-12-31。' }, finish_reason: 'stop' }] });
          res.end();
          state = 'done';
          return;
        }
        if (state === 'drafted') {
          state = 'crash-pending';
          event({ choices: [{ delta: { content: '已保存 2026-12-31 版本，正在做最后的来源复核。' } }] });
          return;
        }
      }
      if (lastTool?.tool_call_id && body.messages.some(message => message.role === 'assistant'
        && message.tool_calls?.some(call => call.id === lastTool.tool_call_id && call.function?.name === 'save_task_draft'))) {
        tools([['read_file', { path: 'brief.md' }]]);
        return;
      }
      if (lastUser.includes('日期改为 2026-12-31')) {
        state = 'drafted';
        tools([['save_task_draft', {
          title: '日期简报',
          markdown: '# 日期简报\n\n截止日期：2026-12-31\n\n来源：`brief.md`；原始截止日期 `2026-12-20` 已按你的补充要求更新。'
        }]]);
        return;
      }
      tools([['read_file', { path: 'brief.md' }]]);
    } catch (error) {
      console.error('context fixture failed:', error);
      res.destroy(error);
    }
  });

  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const store = new Store(data);
    store.write('providers', [{ id: 'fixture', name: '本地上下文测试', model: 'fixture-model', kind: 'ollama', baseUrl: `http://127.0.0.1:${server.address().port}/v1` }]);
    store.write('projects', [{ id: 'context-project', name: '上下文验收', workspace, instructions: '', sources: [] }]);
    store.write('conversations', [{ id: 'context-check', title: '长任务上下文验收', agent: true, projectId: 'context-project', providerId: 'fixture', systemPrompt: '', messages: [], updatedAt: Date.now() }]);
    const launch = () => electron.launch({
      args: process.env.XIAOXIAO_SMOKE_EXECUTABLE ? [] : ['.'],
      ...(process.env.XIAOXIAO_SMOKE_EXECUTABLE ? { executablePath: process.env.XIAOXIAO_SMOKE_EXECUTABLE } : {}),
      cwd: path.resolve(__dirname, '..'), env: { ...process.env, XIAOXIAO_SMOKE_DIR: data }
    });
    app = await launch();
    let page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    await enterWorkspace(page);
    await page.locator('#history .session-row[data-session="context-check"] .session-link').click();
    await page.locator('#prompt').fill('根据工作区材料写日期简报，先以材料中的日期起草。');
    await page.locator('#send').click();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const originalRead = await Promise.race([
      readReached,
      new Promise((_, reject) => setTimeout(() => reject(Error(`模型未读取原始材料；state=${state}; page=${errors.join(' | ') || 'no page errors'}`)), 15000))
    ]);
    assert.equal(originalRead.content, sourceText);
    await page.locator('#prompt').fill('日期改为 2026-12-31，并据此更新简报。');
    await page.locator('#steer').waitFor({ state: 'visible' });
    await page.locator('#steer').click();
    await page.waitForFunction(() => [...document.querySelectorAll('.task-updates')].some(node => node.textContent.includes('日期改为 2026-12-31')));
    releaseGate();
    await page.waitForFunction(async hash => {
      const row = (await window.nova.conversations.list()).find(item => item.id === 'context-check');
      return row?.pendingRun?.sources?.some(source => source.path === 'brief.md' && source.sha256 === hash);
    }, sourceHash);
    const beforeCrash = await page.evaluate(async () => (await window.nova.conversations.list()).find(item => item.id === 'context-check'));
    assert.match(beforeCrash.drafts[0].markdown, /2026-12-31/);
    assert.doesNotMatch(beforeCrash.drafts[0].markdown, /截止日期：2026-12-20/);
    assert(beforeCrash.pendingRun, 'task remains active at forced restart');
    const child = app.process();
    await new Promise((resolve, reject) => {
      child.once('exit', resolve);
      if (!child.kill('SIGKILL')) reject(Error('could not terminate isolated test app'));
    });
    app = null;
    await fs.writeFile(path.join(workspace, 'brief.md'), revisedSourceText);
    state = 'resume-read';
    app = await launch();
    page = await app.firstWindow();
    await enterWorkspace(page);
    await page.locator('#history .session-row[data-session="context-check"] .session-link').click();
    await page.waitForFunction(() => document.getElementById('chat').textContent.includes('应用退出，任务已中断'));
    await page.locator('#toggleTaskPane').click();
    await page.locator('#sourceEvidenceBlock').waitFor({ state: 'visible' });
    assert.match(await page.locator('#sourceEvidence').textContent(), /brief\.md/);
    await page.locator('#resumeTask').click();
    await page.waitForFunction(() => document.getElementById('chat').textContent.includes('确认它在任务中断期间发生变化')
      && document.getElementById('stop').hidden && !document.getElementById('newChat').disabled);
    assert.equal(resumed.originalRequest, '根据工作区材料写日期简报，先以材料中的日期起草。');
    const reference = resumed.sourceReferences.find(source => source.path === 'brief.md');
    assert.equal(reference.sha256, sourceHash);
    assert.equal(reference.availableInSelectedWorkspace, true);
    assert(resumed.additionalUserInstructions.includes('日期改为 2026-12-31，并据此更新简报。'));
    const final = await page.evaluate(async () => (await window.nova.conversations.list()).find(item => item.id === 'context-check'));
    assert.match(final.drafts[0].markdown, /2026-12-31/);
    assert.doesNotMatch(final.drafts[0].markdown, /截止日期：2026-12-20/);
    assert.doesNotMatch(final.drafts[0].markdown, /2026-12-24/);
    await page.locator('#draftShortcut').click();
    const markdownExport = path.join(data, 'final.md');
    await app.evaluate(({ dialog }, file) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: file }); }, markdownExport);
    await page.locator('#exportDraft').click();
    await page.waitForFunction(() => !document.getElementById('exportDraft').disabled);
    const markdown = await fs.readFile(markdownExport, 'utf8');
    assert.match(markdown, /2026-12-31/);
    assert.doesNotMatch(markdown, /截止日期：2026-12-20/);
    assert.doesNotMatch(markdown, /2026-12-24/);
    const pdfExport = path.join(data, 'final.pdf');
    await app.evaluate(({ dialog }, file) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: file }); }, pdfExport);
    await page.locator('#exportDraftPdf').click();
    await page.waitForFunction(() => !document.getElementById('exportDraftPdf').disabled);
    assert.equal((await fs.readFile(pdfExport)).subarray(0, 5).toString(), '%PDF-');
    assert.equal(state, 'done');
    await app.close();
    app = null;
    console.log('PASS: long task preserves steering and source fingerprints across forced restart, detects changed source bytes, honors the latest date and exports Markdown/PDF.');
  } finally {
    await app?.evaluate(({ app }) => app.exit(0)).catch(() => {});
    await app?.close().catch(() => {});
    server.closeAllConnections();
    server.close();
    await fs.rm(data, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
