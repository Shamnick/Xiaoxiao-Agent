const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { createArtifactTool } = require('../src/artifacts');
const { upsertOperation } = require('../src/operation-journal');
const { runAgent } = require('../src/providers');
const { replyFiles } = require('../src/reply-files');

test('cancel or stop during save leaves an existing file untouched', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xx-export-'));
  t.after(() => fs.rm(dir, {force:true,recursive:true}));
  const file = path.join(dir,'页.html');
  await fs.writeFile(file,'original');
  const input = {filename:'页.html', content:'replacement'};
  const canceled = createArtifactTool({choosePath:async () => null});
  assert.deepEqual(await canceled.execute(input), {canceled:true});
  const stop = new AbortController();
  const aborted = createArtifactTool({signal:stop.signal, choosePath:async () => { stop.abort(); return file; }});
  await assert.rejects(aborted.execute(input), {name:'AbortError'});
  assert.equal(await fs.readFile(file,'utf8'),'original');
  assert.deepEqual(await fs.readdir(dir),['页.html']);
});

test('standalone delivery recovers a file written before its receipt and will not overwrite a later user edit', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xx-export-recovery-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  const target = path.join(dir, 'report.html');
  const operations = [];
  const input = { filename: 'report.html', content: '<h1>Ready</h1>' };
  let failReceipt = true, choices = 0;
  const create = (choosePath, onOperation, recoveryOperations = []) => createArtifactTool({ recoveryOperations, choosePath, onOperation });
  const first = create(async () => { choices++; return target; }, operation => {
    if (operation.state === 'committed' && failReceipt) { failReceipt = false; throw Error('simulated crash after rename'); }
    upsertOperation(operations, operation);
  });
  await assert.rejects(first.execute(input), /crash after rename/);
  assert.equal(await fs.readFile(target, 'utf8'), input.content);
  assert.equal(operations[0].state, 'prepared');
  const before = await fs.stat(target, { bigint: true });
  const recovered = create(async () => assert.fail('recovery must use the persisted destination'), operation => upsertOperation(operations, operation), operations.map(operation => ({ ...operation })));
  const recoveredReceipt = await recovered.execute(input);
  assert.equal(recoveredReceipt.recovered, true);
  assert.equal(recoveredReceipt.evidence.existence.status, 'present');
  assert.equal(recoveredReceipt.evidence.content.status, 'matched');
  assert.equal(recoveredReceipt.evidence.behavior.status, 'not_run');
  const after = await fs.stat(target, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.equal(choices, 1);

  operations[0].state = 'prepared';
  delete operations[0].recoveryResolved;
  await fs.writeFile(target, 'user edit');
  const uncertain = create(async () => assert.fail('must not ask for a new destination'), operation => upsertOperation(operations, operation), operations.map(operation => ({ ...operation })));
  await assert.rejects(uncertain.execute(input), error => error.code === 'WORKSPACE_OPERATION_UNKNOWN');
  assert.equal(await fs.readFile(target, 'utf8'), 'user edit');
});

test('only plain file names and matching text formats can be delivered', async () => {
  let choices = 0;
  const tool = createArtifactTool({choosePath:async () => { choices++; return '/unexpected.app'; }});
  for (const filename of ['../file.html','x/y.html','.hidden.html','result.exe','x\\file.html']) {
    await assert.rejects(tool.execute({filename,content:'text'}));
  }
  assert.equal(choices,0);
  await assert.rejects(tool.execute({filename:'safe.html',content:'text'}),/扩展名/);
});

test('a text-only connection explicitly rejecting tools still returns exportable HTML', async () => {
  const source = '<!doctype html><title>动画</title>';
  const markdown = '```html\n'+source+'\n```';
  let requests = 0;
  const answer = await runAgent({kind:'ollama',model:'test',baseUrl:'http://fixture'},[{role:'user',content:'HTML 文件'}], {
    tools:[createArtifactTool({choosePath:()=>assert.fail()})],
    request:async (_url,opts) => {
      const body = JSON.parse(opts.body);
      if (++requests === 1) {
        assert(body.tools);
        return Response.json({error:'model does not support tools'}, {status:400});
      }
      assert.equal(body.tools,undefined);
      return Response.json({choices:[{message:{content:markdown}}]});
    }
  });
  assert.equal(requests,2);
  assert.deepEqual(replyFiles(answer),[{filename:'动画.html', content:source+'\n'}]);
  assert.deepEqual(replyFiles(markdown.slice(0,-3)),[]);
});

test('canceled PDF printing leaves the previous document intact', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xx-pdf-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, '活动.pdf');
  await fs.writeFile(target, 'previous');
  const signal = new AbortController();
  const input = { filename: '活动.pdf', content: '新的日期' };
  const make = (choosePath, renderPdf) => createArtifactTool({ choosePath, renderPdf, signal: signal.signal });
  const dismissed = make(async () => null, () => assert.fail('printing after cancel'));
  assert.deepEqual(await dismissed.execute(input), { canceled: true });
  const interrupted = make(async () => target, async draft => {
    assert.deepEqual(draft, { title: '活动', markdown: '新的日期' });
    signal.abort();
    return Buffer.from('%PDF-');
  });
  await assert.rejects(interrupted.execute(input), { name: 'AbortError' });
  assert.equal(await fs.readFile(target, 'utf8'), 'previous');
  assert.deepEqual(await fs.readdir(root), ['活动.pdf']);
});

test('PDF delivery proves saved bytes while leaving body inspection unknown without a decoder', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xx-pdf-evidence-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'report.pdf');
  const tool = createArtifactTool({ choosePath: async () => target, renderPdf: async () => Buffer.from('%PDF-1.7\nfixture') });
  const receipt = await tool.execute({ filename: 'report.pdf', content: '# Report' });
  assert.equal(receipt.verification, 'matched');
  assert.equal(receipt.evidence.existence.status, 'present');
  assert.equal(receipt.evidence.content.status, 'matched');
  assert.equal(receipt.evidence.inspection.kind, 'pdf_text');
  assert.equal(receipt.evidence.inspection.status, 'unknown');
});
