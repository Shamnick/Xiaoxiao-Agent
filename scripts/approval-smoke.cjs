'use strict';

const enterWorkspace = require('./enter-workspace.cjs');
const { _electron: electron } = require('playwright');
const { createServer } = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { Store } = require('../src/store');

const root = path.resolve(__dirname, '..');

async function main() {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'xiaoxiao-approval-'));
  const workspaceA = path.join(data, 'workspace-a');
  const workspaceB = path.join(data, 'workspace-b');
  await Promise.all([fs.mkdir(workspaceA), fs.mkdir(workspaceB)]);
  const calls = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"fixture-model"}]}'); return; }
      const body = JSON.parse(raw);
      const user = body.messages.filter(message => message.role === 'user').at(-1)?.content || '';
      const toolResult = body.messages.find(message => message.role === 'tool');
      calls.push({ user, toolResult: Boolean(toolResult) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (toolResult) res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: '收到工具回执。' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      else res.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'write-' + calls.length, function: { name: 'write_file', arguments: JSON.stringify({ path: user.includes('关闭') ? 'window-close.txt' : 'scope-change.txt', content: '# 仅获批后写入' }) } }] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
    } catch (error) {
      res.destroy(error);
    }
  });
  let app;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const store = new Store(data);
    store.write('providers', [{ id: 'fixture', name: '本地审批测试', model: 'fixture-model', kind: 'ollama', baseUrl: `http://127.0.0.1:${server.address().port}/v1` }]);
    store.write('projects', [
      { id: 'project-a', name: '项目甲', workspace: workspaceA, instructions: '', sources: [] },
      { id: 'project-b', name: '项目乙', workspace: workspaceB, instructions: '', sources: [] }
    ]);
    const base = { agent: true, providerId: 'fixture', systemPrompt: '', messages: [], updatedAt: Date.now() };
    store.write('conversations', [
      { ...base, id: 'scope-check', title: '审批范围校验', projectId: 'project-a' },
      { ...base, id: 'project-b-write', title: '项目乙隔离写入', projectId: 'project-b' },
      { ...base, id: 'window-check', title: '关窗审批校验', projectId: 'project-a' }
    ]);
    app = await electron.launch({ args: process.env.XIAOXIAO_SMOKE_EXECUTABLE ? [] : ['.'], executablePath: process.env.XIAOXIAO_SMOKE_EXECUTABLE, cwd: root, env: { ...process.env, XIAOXIAO_SMOKE_DIR: data } });
    const page = await app.firstWindow();
    page.setDefaultTimeout(10000);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 600));
    const select = id => page.locator(`#history .session-row[data-session="${id}"] .session-link`).click();
    const send = async text => { await page.locator('#prompt').fill(text); await page.locator('#send').click(); };
    await enterWorkspace(page);
    await select('scope-check');
    await send('测试项目范围');
    await page.waitForFunction(() => document.getElementById('interactionTitle').textContent === '文件改动待审阅');
    await page.locator('#openChangeReview').click();
    await page.locator('#changeReviewDialog').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#reviewApprovalScope').textContent(), '项目 · 项目甲');
    assert.match(await page.locator('#reviewApprovalRisk').textContent(), /会写入文件/);
    assert.equal(await page.locator('#reviewApprovalGrant').textContent(), '仅允许本次操作');
    assert.equal(await page.locator('#applyReviewedWrite').textContent(), '仅应用本次改动');
    if (process.env.XIAOXIAO_APPROVAL_QA_DIR) {
      await fs.mkdir(process.env.XIAOXIAO_APPROVAL_QA_DIR, { recursive: true });
      await page.screenshot({ path: path.join(process.env.XIAOXIAO_APPROVAL_QA_DIR, 'approval-review.png'), scale: 'css', animations: 'disabled' });
    }
    await page.locator('#closeChangeReview').click();
    const interaction = (await page.evaluate(() => window.nova.chat.runs())).find(run => run.conversationId === 'scope-check').interaction;
    assert.equal(interaction.approval.scopeLabel, '项目 · 项目甲');
    assert(interaction.expiresAt > Date.now());
    const conversationsPath = path.join(data, 'conversations.json');
    const attachDirectory = async dir => {
      await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, dir);
      await page.evaluate(() => window.nova.projects.pickWorkspace('project-a'));
    };
    const run = (await page.evaluate(() => window.nova.chat.runs())).find(row => row.conversationId === 'scope-check');
    await attachDirectory(workspaceB);
    await assert.rejects(page.evaluate(input => window.nova.chat.answer(input), {
      conversationId: run.conversationId, requestId: run.requestId, interactionId: interaction.id, answer: true
    }), /项目或工作目录已变化/);
    const finished = id => page.waitForFunction(async id => !(await window.nova.chat.runs()).some(run => run.conversationId === id), id);
    await finished('scope-check');
    for (const dir of [workspaceA, workspaceB]) await assert.rejects(fs.stat(path.join(dir, 'scope-change.txt')), { code:'ENOENT' });
    await attachDirectory(workspaceA);
    // Send using the same public IPC as the composer, and open the running session for review.
    const start = async (conversationId, text) => {
      await page.evaluate(({ conversationId, text }) => {
        void window.nova.chat.send({ conversationId, requestId: crypto.randomUUID(), text }).catch(() => {});
      }, { conversationId, text });
      await page.waitForFunction(async id => (await window.nova.chat.runs()).some(run => run.conversationId === id && run.interaction?.kind === 'approval'), conversationId);
    };
    await start('project-b-write', '测试项目乙隔离');
    const other = (await page.evaluate(() => window.nova.chat.runs())).find(row => row.conversationId === 'project-b-write');
    await assert.rejects(page.evaluate(input => window.nova.chat.answer(input), {
      conversationId: other.conversationId, requestId: other.requestId, interactionId: interaction.id, answer:true
    }), /已经结束/);
    assert.equal(other.interaction.approval.scopeLabel, '项目 · 项目乙');
    await page.evaluate(input => window.nova.chat.answer(input), {
      conversationId: other.conversationId, requestId: other.requestId, interactionId: other.interaction.id, answer:true
    });
    await finished('project-b-write');
    assert.equal(await fs.readFile(path.join(workspaceB, 'scope-change.txt'), 'utf8'), '# 仅获批后写入');
    await assert.rejects(fs.stat(path.join(workspaceA, 'scope-change.txt')), { code:'ENOENT' });
    await start('window-check', '测试关闭窗口时取消操作');
    const beforeClose = calls.length;
    await app.evaluate(({ BrowserWindow }) => {
      globalThis.__approvalCloseTrace = [];
      const win = BrowserWindow.getAllWindows()[0];
      const trace = globalThis.__approvalCloseTrace;
      const webContentsId = win.webContents.id;
      win.webContents.on('will-prevent-unload', () => trace.push({ type: 'will-prevent-unload', webContentsId }));
      win.on('close', () => trace.push({ type: 'close', webContentsId }));
      win.on('closed', () => trace.push({ type: 'closed', webContentsId }));
    });
    // Drive a single native close. If the renderer asks about an unsaved
    // draft, select the same discard choice a user would make.
    await app.evaluate(({ BrowserWindow, dialog }) => {
      const win = BrowserWindow.getAllWindows()[0];
      dialog.showMessageBoxSync = (_, options) => {
        if (options.buttons?.[1] !== '放弃修改') throw Error('Unexpected close dialog');
        return 1;
      };
      win.close();
    });
    const closeDeadline = Date.now() + 10000;
    while (!await app.evaluate(() => globalThis.__approvalCloseTrace.some(row => row.type === 'closed'))) {
      if (Date.now() >= closeDeadline) throw Error('native close did not finish');
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    const closeTrace = await app.evaluate(() => globalThis.__approvalCloseTrace);
    assert(closeTrace.some(event => event.type === 'close'), 'Electron close event must be observed');
    assert(closeTrace.some(event => event.type === 'closed'), `Electron closed listener must be observed: ${JSON.stringify(closeTrace)}`);
    assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 0, 'the Electron window must actually be closed');
    await assert.rejects(fs.stat(path.join(workspaceA, 'window-close.txt')), { code: 'ENOENT' });
    const deadline = Date.now() + 10000;
    let saved;
    while (Date.now() < deadline) {
      saved = JSON.parse(await fs.readFile(conversationsPath, 'utf8')).find(item => item.id === 'window-check');
      if (saved?.messages?.at(-1)?.failed && !saved.pendingRun) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert(saved?.messages?.at(-1)?.failed, 'window close must persist a canceled terminal state');
    assert.match(saved.messages.at(-1).error, /窗口关闭/);
    assert.equal(calls.length, beforeClose, 'closing the approval window must not trigger another model/tool round');
    assert(closeTrace.every(event => event.webContentsId === closeTrace[0].webContentsId), 'close lifecycle must belong to one renderer');
    await app.close();
    app = null;
    console.log('PASS: approval shows action, risk, project scope and one-time grant; project change and window close both cancel before file write.');
  } finally {
    if (app) {
      await Promise.race([
        app.evaluate(({ app, BrowserWindow, dialog }) => {
          app.exit(0);
        }).catch(() => {}),
        new Promise(resolve => setTimeout(resolve, 5000))
      ]);
      await Promise.race([app.close().catch(() => {}), new Promise(resolve => setTimeout(resolve, 5000))]);
    }
    server.closeAllConnections();
    server.close();
    await fs.rm(data, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
