'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { Store } = require('../src/store');
const { beginCheckpoint, recordOperation, failRun, resumeContext } = require('../src/run-recovery');
const { createTools } = require('../src/tools');
const { createArtifactTool } = require('../src/artifacts');
const { runAgent } = require('../src/providers');

const repository = path.resolve(__dirname, '..');
const input = { filename: 'report.txt', content: 'ready' };
const write = { path: 'report.txt', content: 'ready' };
const edit = { path: 'report.txt', edits: [{ old_text: 'old', new_text: 'ready' }] };
const command = { command: 'printf once >> command.txt' };
const crashAfterEffect = `
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const { Store } = require('./src/store');
  const { beginCheckpoint, recordOperation } = require('./src/run-recovery');
  const { createTools } = require('./src/tools');
  const { createArtifactTool } = require('./src/artifacts');
  const { runAgent } = require('./src/providers');
  (async () => {
    const [root, kind, stopPoint] = process.argv.slice(1);
    const store = new Store(path.join(root, 'data'));
    const chat = { id: 'fixture', messages: [{ role: 'user', content: 'create report' }], pendingRun: beginCheckpoint(0) };
    const persist = () => store.write('conversations', [chat]);
    const record = operation => {
      if (operation.state === 'committed' || operation.state === 'completed') process.exit(71);
      recordOperation(chat.pendingRun, operation);
      persist();
      if (stopPoint === 'prepared' && operation.state === 'prepared') process.exit(74);
    };
    persist();
    if (kind === 'save_artifact' || kind === 'pdf') {
      const tool = createArtifactTool({
        choosePath: async () => path.join(root, kind === 'pdf' ? 'report.pdf' : 'report.txt'),
        renderPdf: async () => Buffer.from('%PDF original render'), onOperation: record
      });
      await tool.execute({ filename: kind === 'pdf' ? 'report.pdf' : 'report.txt', content: 'ready' });
    } else {
      const tools = await createTools({ workspace: root, approve: async () => true, onOperation: record });
      if (kind === 'run_command') {
        await runAgent({ kind: 'ollama', model: 'fixture', baseUrl: 'http://localhost' }, chat.messages, {
          tools, operationJournal: { record },
          request: async () => Response.json({ choices: [{ message: { tool_calls: [{
            id: 'command', type: 'function', function: { name: 'run_command', arguments: JSON.stringify(${JSON.stringify(command)}) }
          }] }, finish_reason: 'tool_calls' }] })
        });
      } else {
        if (kind === 'edit_file') await fs.writeFile(path.join(root, 'report.txt'), 'old');
        await tools.find(tool => tool.name === kind).execute(kind === 'edit_file' ? ${JSON.stringify(edit)} : ${JSON.stringify(write)});
      }
    }
    process.exit(72);
  })().catch(error => { console.error(error); process.exit(73); });
`;

for (const kind of ['write_file', 'edit_file', 'save_artifact', 'pdf', 'run_command']) {
  test(kind + ' restores the persisted pre-effect record after process exit and verifies without repeating', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xx-durable-recovery-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const child = spawnSync(process.execPath, ['-e', crashAfterEffect, root, kind], { cwd: repository, encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 71, child.stderr);
    const store = new Store(path.join(root, 'data'));
    let chat = store.read('conversations', [])[0];
    assert.equal(chat.pendingRun.operations.length, 1);
    assert.equal(chat.pendingRun.operations[0].state, kind === 'run_command' ? 'started' : 'prepared');
    chat = failRun(chat, '应用退出，任务已中断');
    const continuation = resumeContext(chat);
    chat.pendingRun = beginCheckpoint(chat.messages.length, continuation);
    chat.messages.push({ role: 'user', content: 'continue' });
    const record = operation => {
      recordOperation(chat.pendingRun, operation);
      store.write('conversations', [chat]);
    };
    const file = path.join(root, kind === 'run_command' ? 'command.txt' : kind === 'pdf' ? 'report.pdf' : 'report.txt');
    const before = await fs.stat(file, { bigint: true });
    if (kind === 'save_artifact' || kind === 'pdf') {
      const tool = createArtifactTool({
        recoveryOperations: chat.pendingRun.recoveryOperations,
        choosePath: () => assert.fail('a resumed delivery must keep its destination'),
        renderPdf: () => assert.fail('a committed PDF is checked by its original digest'), onOperation: record
      });
      const result = await tool.execute({ ...input, filename: kind === 'pdf' ? 'report.pdf' : input.filename });
      assert.equal(result.recovered, true);
      assert.equal(result.verification, 'matched');
    } else {
      const tools = await createTools({
        workspace: root, recoveryOperations: chat.pendingRun.recoveryOperations,
        approve: () => assert.fail('recovery must not request another operation'), onOperation: record
      });
      if (kind === 'run_command') {
        let requests = 0;
        await runAgent({ kind: 'ollama', model: 'fixture', baseUrl: 'http://localhost' }, [{ role: 'user', content: 'continue' }], {
          tools, operationJournal: { recoveryOperations: chat.pendingRun.recoveryOperations, record },
          request: async (_url, options) => {
            if (++requests === 1) return Response.json({ choices: [{ message: { tool_calls: [{
              id: 'retry', type: 'function', function: { name: kind, arguments: JSON.stringify(command) }
            }] }, finish_reason: 'tool_calls' }] });
            const result = JSON.parse(options.body).messages.at(-1);
            assert.match(result.content, /结果未知/);
            return Response.json({ choices: [{ message: { content: 'unknown' } }] });
          }
        });
        assert.equal(await fs.readFile(file, 'utf8'), 'once');
      } else {
        const result = await tools.find(tool => tool.name === kind).execute(kind === 'edit_file' ? edit : write);
        assert.equal(result.recovered, true);
        assert.equal(result.verification, 'matched');
      }
    }
    const after = await fs.stat(file, { bigint: true });
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeNs, before.mtimeNs);
    const saved = new Store(path.join(root, 'data')).read('conversations', [])[0].pendingRun;
    assert.equal(saved.operations.length, 1);
    assert.equal(saved.operations[0].state, kind === 'run_command' ? 'unknown' : 'committed');
    assert.equal(saved.recoveryOperations[0].state, saved.operations[0].state);
  });
}

test('fresh writes and exports with equal arguments get new approvals and operation identifiers', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xx-repeat-intent-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const checkpoint = beginCheckpoint(0);
  const operations = operation => recordOperation(checkpoint, operation);
  let approvals = 0;
  const tools = await createTools({ workspace: root, approve: async () => { approvals++; return true; }, onOperation: operations });
  const writeTool = tools.find(tool => tool.name === 'write_file');
  await writeTool.execute(write);
  await fs.writeFile(path.join(root, 'report.txt'), 'changed');
  await writeTool.execute(write);
  assert.equal(approvals, 2);
  let choices = 0;
  const artifact = createArtifactTool({ choosePath: async () => path.join(root, 'export-' + ++choices + '.txt'), onOperation: operations });
  await artifact.execute(input);
  await artifact.execute(input);
  assert.equal(choices, 2);
  assert.equal(checkpoint.operations.length, 4);
  assert.equal(new Set(checkpoint.operations.map(operation => operation.id)).size, 4);
});

for (const kind of ['write_file', 'edit_file', 'save_artifact']) {
  for (const changed of [false, true]) test(kind + ' restarts a prepared operation with the persisted original file state, changed=' + changed, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xx-prepared-recovery-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const child = spawnSync(process.execPath, ['-e', crashAfterEffect, root, kind, 'prepared'], {
      cwd: repository, encoding: 'utf8', timeout: 10000
    });
    assert.equal(child.status, 74, child.stderr);
    const store = new Store(path.join(root, 'data'));
    let chat = failRun(store.read('conversations', [])[0], '应用退出');
    chat.pendingRun = beginCheckpoint(chat.messages.length, resumeContext(chat));
    const file = path.join(root, 'report.txt');
    if (changed) await fs.writeFile(file, 'user edit');
    const before = changed && await fs.stat(file, { bigint: true });
    const options = {
      recoveryOperations: chat.pendingRun.recoveryOperations,
      onOperation: op => { recordOperation(chat.pendingRun, op); store.write('conversations', [chat]); }
    };
    const tool = kind === 'save_artifact'
      ? createArtifactTool({ ...options, choosePath: () => assert.fail('keep reviewed target') })
      : (await createTools({ ...options, workspace: root, approve: () => assert.fail('original approval persisted') })).find(tool => tool.name === kind);
    const args = kind === 'save_artifact' ? input : kind === 'edit_file' ? edit : write;
    if (changed) {
      await assert.rejects(tool.execute(args), { code: 'WORKSPACE_OPERATION_UNKNOWN' });
      assert.equal(await fs.readFile(file, 'utf8'), 'user edit');
      const after = await fs.stat(file, { bigint: true });
      assert.equal(after.ino, before.ino);
      assert.equal(after.mtimeNs, before.mtimeNs);
    } else {
      assert.equal((await tool.execute(args)).verification, 'matched');
      assert.equal(await fs.readFile(file, 'utf8'), 'ready');
    }
    const saved = new Store(path.join(root, 'data')).read('conversations', [])[0].pendingRun;
    assert.equal(saved.operations[0].state, changed ? 'unknown' : 'committed');
  });
}
