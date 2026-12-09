'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createTools } = require('../src/tools');
const { upsertOperation } = require('../src/operation-journal');
async function setup(t, options = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-tools-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'workspace');
  await fs.mkdir(workspace);
  const tools = await createTools({ workspace, ...options });
  return { base, workspace, tools: Object.fromEntries(tools.map(tool => [tool.name, tool])) };
}
const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
const command = js => quote(process.execPath) + ' -e ' + quote(js);

test('real workspace reads, bounded listings and canonical symlink containment', async t => {
  const { base, workspace, tools } = await setup(t);
  await fs.writeFile(path.join(workspace, 'big.txt'), 'a'.repeat(70000));
  assert.deepEqual(Object.keys(tools).sort(), ['edit_file', 'list_files', 'read_file', 'run_command', 'search_workspace', 'write_file']);
  const read = await tools.read_file.execute({ path: 'big.txt' });
  assert.equal(Buffer.byteLength(read.content), 65536);
  assert.equal(read.truncated, true);
  await fs.writeFile(path.join(base, 'secret'), 'secret');
  await fs.symlink(base, path.join(workspace, 'escape'));
  await fs.symlink(path.join(workspace, 'big.txt'), path.join(workspace, 'inside'));
  assert.equal((await tools.read_file.execute({ path: 'inside' })).truncated, true);
  await assert.rejects(tools.read_file.execute({ path: '../secret' }), /outside workspace/);
  await assert.rejects(tools.read_file.execute({ path: 'escape/secret' }), /outside workspace/);
  await assert.rejects(tools.list_files.execute({ path: 'escape' }), /outside workspace/);
  await assert.rejects(tools.read_file.execute({ path: '.' }), /regular file/);
  await Promise.all(Array.from({ length: 505 }, (_, i) => fs.writeFile(path.join(workspace, 'file' + i), '')));
  const listing = await tools.list_files.execute();
  assert.equal(listing.entries.length, 500);
  assert.equal(listing.truncated, true);
});

test('writes require fresh explicit approval; reject escapes, symlinks and hard links', async t => {
  const approvals = [];
  let allowed = false;
  const { base, workspace, tools } = await setup(t, { approve: async request => { approvals.push(request); return allowed; } });
  await assert.rejects(tools.write_file.execute({ path: 'note', content: 'no' }), /Approval denied/);
  await assert.rejects(fs.stat(path.join(workspace, 'note')), { code: 'ENOENT' });
  allowed = true;
  assert.equal((await tools.write_file.execute({ path: 'note', content: 'long note' })).bytesWritten, 9);
  await tools.write_file.execute({ path: 'note', content: 'x' });
  assert.equal(await fs.readFile(path.join(workspace, 'note'), 'utf8'), 'x');
  assert.equal(approvals.length, 3);
  assert.match(approvals[1].detail, /long note/);
  await fs.symlink(path.join(base, 'missing'), path.join(workspace, 'link'));
  await assert.rejects(tools.write_file.execute({ path: 'link', content: 'bad' }), /symlink/);
  await fs.link(path.join(workspace, 'note'), path.join(workspace, 'hard'));
  await assert.rejects(tools.write_file.execute({ path: 'hard', content: 'bad' }), /hard links/);
  assert.equal(await fs.readFile(path.join(workspace, 'note'), 'utf8'), 'x');
  await assert.rejects(tools.write_file.execute({ path: '../outside', content: 'bad' }), /outside workspace/);
});

test('command approval, cwd, stderr, exit status, timeout and output cap', async t => {
  let allowed = false;
  const approvals = [];
  const { workspace, tools } = await setup(t, { approve: async request => { approvals.push(request); return allowed; } });
  const run = args => tools.run_command.execute(args);
  const marker = path.join(workspace, 'marker');
  await assert.rejects(run({ command: command('require("fs").writeFileSync("marker","bad")') }), /Approval denied/);
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
  allowed = true;
  const result = await run({ command: command('console.log(process.cwd());console.error("error");process.exitCode=7') });
  assert.equal(result.stdout.trim(), await fs.realpath(workspace));
  assert.equal(result.stderr.trim(), 'error');
  assert.equal(result.code, 7);
  assert.match(approvals[1].detail, /outside workspace/);
  await assert.rejects(run({ command: command('setInterval(()=>{},1000)'), timeout_ms: 50 }), /timed out/);
  await assert.rejects(run({ command: command('process.stdout.write("x".repeat(100000))') }), /exceeds 64 KiB/);
});

test('abort kills the spawned command and prevents later file operations', async t => {
  const controller = new AbortController();
  const { workspace, tools } = await setup(t, { approve: async () => true, signal: controller.signal });
  const pidFile = path.join(workspace, 'pid');
  const pending = tools.run_command.execute({ command: command('require("fs").writeFileSync("pid",String(process.pid));setInterval(()=>{},1000)') });
  // Attach rejection handling immediately, while waiting for the process to start.
  const rejection = assert.rejects(pending, /stop now/);
  let pid;
  for (let i = 0; i < 100; i++) {
    try { pid = Number(await fs.readFile(pidFile, 'utf8')); break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(pid);
  controller.abort(new Error('stop now'));
  await rejection;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  await assert.rejects(tools.list_files.execute(), /stop now/);
});

test('missing approval denies writes and commands; canonical workspace alias and MCP composition', async t => {
  const { base, workspace, tools } = await setup(t);
  await assert.rejects(tools.write_file.execute({ path: 'x', content: 'x' }), /Approval denied/);
  await assert.rejects(tools.run_command.execute({ command: 'true' }), /Approval denied/);
  await fs.symlink(workspace, path.join(base, 'alias'));
  const extra = { name: 'mcp_fixture', description: 'fixture', parameters: {}, execute: async () => 'ok' };
  const combined = await createTools({ workspace: path.join(base, 'alias'), mcp: { tools: async () => [extra] } });
  assert.equal(combined.at(-1), extra);
});

test('empty workspace produces no tools for Agent mode', async () => {
  assert.deepEqual(await createTools({ workspace: '' }), []);
  assert.deepEqual(await createTools({}), []);
});

test('write approval displays full content within native UI preview length', async t => {
  let request;
  const { tools } = await setup(t, { approve: async value => { request = value; return true; } });
  const content = '\n'.repeat(12288);
  await tools.write_file.execute({ path: 'review', content });
  assert.ok(request.detail.length < 14000);
  assert.ok(request.detail.endsWith(content));
  assert.match(request.title, /12288 bytes, full preview/);
  await assert.rejects(tools.write_file.execute({ path: 'review', content: content + 'x' }), /12 KiB/);
});


test('ranges reassemble UTF-8 source exactly with no missing characters or split emoji', async t => {
  const { workspace, tools } = await setup(t);
  const original = '中🙂a文🙂末尾';
  await fs.writeFile(path.join(workspace, 'utf8.txt'), original);
  let offset = 0, text = '';
  do {
    const result = await tools.read_file.execute({ path: 'utf8.txt', offset_bytes: offset, max_bytes: 4 });
    text += result.content;
    if (result.truncated) assert(result.next_offset_bytes > offset);
    offset = result.next_offset_bytes;
  } while (offset !== undefined);
  assert.equal(text, original);
  await assert.rejects(tools.read_file.execute({ path: 'utf8.txt', offset_bytes: 1 }), /UTF-8/);
  await assert.rejects(tools.read_file.execute({ path: 'utf8.txt', offset_bytes: -1 }), /range/);
});

test('workspace reads return and persist a relative, byte-ranged source fingerprint without storing content', async t => {
  const evidence = [];
  const { workspace } = await setup(t, { onEvidence: reference => evidence.push(reference) });
  const original = '前段🙂核心材料\n尾段';
  await fs.writeFile(path.join(workspace, 'source.md'), original);
  const tools = Object.fromEntries((await createTools({ workspace, onEvidence: reference => evidence.push(reference) })).map(tool => [tool.name, tool]));
  const result = await tools.read_file.execute({ path: 'source.md', offset_bytes: Buffer.byteLength('前段'), max_bytes: Buffer.byteLength('🙂核心') });
  assert.equal(result.content, '🙂核心');
  assert.equal(result.source.offset_bytes, Buffer.byteLength('前段'));
  assert.equal(result.source.bytes_read, Buffer.byteLength('🙂核心'));
  assert.equal(result.source.size, Buffer.byteLength(original));
  assert.equal(result.source.stable, true);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].path, 'source.md');
  assert.equal(evidence[0].sha256, require('../src/operation-journal').digest(Buffer.from('🙂核心')));
  assert(!JSON.stringify(evidence).includes('核心材料'));
  assert(!JSON.stringify(evidence).includes(workspace));
});

test('write_file recovers a committed write when its final receipt was not persisted', async t => {
  const { workspace } = await setup(t, { approve: async () => true });
  const operations = [];
  let failCommitReceipt = true, approvals = 0;
  const makeTools = (recoveryOperations = []) => createTools({ workspace, approve: async () => { approvals++; return true; }, recoveryOperations,
    async onOperation(operation) {
      if (operation.state === 'committed' && failCommitReceipt) { failCommitReceipt = false; throw Error('simulated receipt persistence failure'); }
      upsertOperation(operations, operation);
    }
  });
  const first = Object.fromEntries((await makeTools()).map(tool => [tool.name, tool]));
  await assert.rejects(first.write_file.execute({ path: 'result.md', content: '# saved' }), /receipt persistence failure/);
  assert.equal(operations[0].state, 'prepared');
  const file = path.join(workspace, 'result.md');
  const before = await fs.stat(file, { bigint: true });
  const recovered = Object.fromEntries((await makeTools(operations.map(operation => ({ ...operation })))).map(tool => [tool.name, tool]));
  const result = await recovered.write_file.execute({ path: 'result.md', content: '# saved' });
  const after = await fs.stat(file, { bigint: true });
  assert.equal(result.recovered, true);
  assert.equal(result.verification, 'matched');
  assert.equal(operations[0].state, 'committed');
  assert.equal(await fs.readFile(file, 'utf8'), '# saved');
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.equal(approvals, 1);
});

test('edit_file recovery does not replay old_text and preserves user edits when state is ambiguous', async t => {
  const { workspace } = await setup(t, { approve: async () => true });
  const file = path.join(workspace, 'note.md');
  await fs.writeFile(file, 'old title\nbody\n');
  const operations = [];
  let breakCommit = true;
  const makeTools = (recoveryOperations = []) => createTools({ workspace, approve: async () => true, recoveryOperations,
    async onOperation(operation) {
      if (operation.state === 'committed' && breakCommit) { breakCommit = false; throw Error('simulated crash window'); }
      upsertOperation(operations, operation);
    }
  });
  const edits = [{ old_text: 'old title', new_text: 'new title' }];
  await assert.rejects(Object.fromEntries((await makeTools()).map(tool => [tool.name, tool])).edit_file.execute({ path: 'note.md', edits }), /crash window/);
  const committed = await fs.stat(file, { bigint: true });
  const resumed = Object.fromEntries((await makeTools(operations.map(operation => ({ ...operation })))).map(tool => [tool.name, tool]));
  assert.equal((await resumed.edit_file.execute({ path: 'note.md', edits })).recovered, true);
  const checked = await fs.stat(file, { bigint: true });
  assert.equal(checked.ino, committed.ino);
  assert.equal(checked.mtimeNs, committed.mtimeNs);

  const uncertainOps = [];
  const changedTools = Object.fromEntries((await createTools({ workspace, approve: async () => true, operations: uncertainOps,
    onOperation(operation) { upsertOperation(uncertainOps, operation); }
  })).map(tool => [tool.name, tool]));
  await changedTools.write_file.execute({ path: 'uncertain.txt', content: 'agent version' });
  const uncertain = uncertainOps[0];
  uncertain.state = 'prepared';
  const changed = Object.fromEntries((await createTools({ workspace, approve: async () => assert.fail('must not request approval'), recoveryOperations: uncertainOps.map(operation => ({ ...operation })),
    onOperation(operation) { upsertOperation(uncertainOps, operation); }
  })).map(tool => [tool.name, tool]));
  await fs.writeFile(path.join(workspace, 'uncertain.txt'), 'user version');
  await assert.rejects(changed.write_file.execute({ path: 'uncertain.txt', content: 'agent version' }), error => error.code === 'WORKSPACE_OPERATION_UNKNOWN');
  assert.equal(await fs.readFile(path.join(workspace, 'uncertain.txt'), 'utf8'), 'user version');
});
