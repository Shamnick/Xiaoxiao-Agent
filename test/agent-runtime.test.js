'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runAgent } = require('../src/providers');
const { MAX_SOURCE_REFERENCES, beginCheckpoint, recordTool, recordOperation, recordSource, failRun, resumeContext } = require('../src/run-recovery');
const { AgentContext } = require('../src/agent-context');
const { operationKey, upsertOperation } = require('../src/operation-journal');

const p = { kind: 'openai-compatible', model: 'fixture', baseUrl: 'http://localhost' };
const goal = { role: 'user', content: '创建蓝色的网页' };
const call = (id, name = 'save_artifact') => ({ id, type: 'function', function: { name, arguments: '{}' } });
const tool = execute => ({ name: 'save_artifact', description: 'save', parameters: { type: 'object' }, execute });
const json = (message, finish_reason = 'stop') => Response.json({ choices: [{ message, finish_reason }] });
const sse = events => new Response(events.map(x => 'data: ' + JSON.stringify(x) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream' } });

test('canceling native artifact save returns a local result without another model request', async () => {
  let requests = 0, dialogs = 0;
  const events = [];
  const answer = await runAgent({ ...p, stream: false }, [goal], {
    finishOnSaveCancel: true,
    tools: [tool(() => { dialogs++; return { canceled: true, saved: false }; })],
    onEvent: event => events.push(event),
    request: async () => {
      requests++;
      return json({ content: '准备保存', tool_calls: [call('save-once')] }, 'tool_calls');
    }
  });
  assert.equal(answer, '本次保存已取消。');
  assert.equal(requests, 1);
  assert.equal(dialogs, 1);
  assert(events.some(event => event.type === 'tool' && event.outcome === 'canceled'));
});

test('a revision submitted in the save dialog survives cancellation', async () => {
  let pending = '';
  const requests = [];
  const answer = await runAgent({ ...p, stream: false }, [goal], {
    finishOnSaveCancel: true,
    tools: [tool(() => { pending = '只在对话里显示'; return { canceled: true }; })],
    takeUserUpdate: () => { const next = pending; pending = ''; return next; },
    request: async (_, init) => {
      requests.push(JSON.parse(init.body).messages);
      return requests.length === 1 ? json({ tool_calls: [call('save')] }, 'tool_calls') : json({ content: '这是正文' });
    }
  });
  assert.equal(answer, '这是正文');
  assert.equal(requests.length, 2);
  assert.equal(requests[1].at(-1).content, '只在对话里显示');
});

for (const kind of ['openai-compatible', 'anthropic']) for (const stream of [true, false]) {
  test(kind + (stream ? ' stream' : ' JSON') + ' keeps partial text and never executes a truncated call with valid JSON', async () => {
    const blocks = [{ type: 'text', text: '半成品' }, { type: 'tool_use', id: 'write', name: 'save_artifact', input: {} }];
    const response = kind === 'anthropic'
      ? stream ? sse([
        ...blocks.map((b,index) => ({ type: 'content_block_start', index, content_block: b })),
        { type: 'message_delta', delta: { stop_reason: 'max_tokens' } }, { type: 'message_stop' }
      ]) : Response.json({ content: blocks, stop_reason: 'max_tokens' })
      : stream ? sse([{ choices: [{ delta: { content: '半成品', tool_calls: [{ index: 0, ...call('write') }] }, finish_reason: 'length' }] }])
        : json({ content: '半成品', tool_calls: [call('write')] }, 'length');
    let writes = 0, output = '';
    await assert.rejects(runAgent({ ...p, kind, stream, key: 'fixture' }, [goal], {
      tools: [tool(() => writes++)], request: async () => response,
      onEvent: e => { if (e.type === 'text') output += e.text; }
    }), /上限/);
    assert.equal(writes, 0);
    assert.equal(output, '半成品');
  });
}

test('mid-batch steering keeps a completed action and skips all unstarted actions', async () => {
  let update = '', writes = 0;
  const requests = [], events = [];
  const result = await runAgent(p, [goal], {
    maxSteps: 1, takeUserUpdate: () => { const text = update; update = ''; return text; },
    tools: [tool(() => { writes++; update = '第二个文件不用保存'; return { saved: true, filename: 'first.html' }; })],
    onEvent: e => events.push(e),
    request: async (_, opts) => {
      requests.push(JSON.parse(opts.body).messages);
      return requests.length === 1 ? json({ tool_calls: [call('one'), call('two')] }, 'tool_calls') : json({ content: '只保存了第一个文件' });
    }
  });
  assert.equal(result, '只保存了第一个文件');
  assert.equal(writes, 1);
  const [, , first, second, steering] = requests[1];
  assert.equal(first.tool_call_id, 'one');
  assert.equal(JSON.parse(first.content).saved, true);
  assert.equal(second.tool_call_id, 'two');
  assert.match(second.content, /Skipped/);
  assert.equal(steering.content, '第二个文件不用保存');
  assert(events.some(e => e.phase === 'skip'));
});

test('repeated side-effecting tool calls stop before the third execution', async () => {
  let executions = 0, requests = 0;
  await assert.rejects(runAgent(p, [goal], {
    maxSteps: 6,
    tools: [tool(() => { executions++; throw Error('fixture unavailable'); })],
    request: async () => {
      requests++;
      return json({tool_calls:[call('repeat-' + requests)]}, 'tool_calls');
    }
  }), /重复失败.*未执行第三次/);
  assert.equal(executions, 2);
  assert.equal(requests, 3);
});

test('a real HTTP context refusal gets one smaller request without re-executing the tool', async () => {
  const requests = [];
  let executions = 0;
  await runAgent(p, [goal], {
    tools: [tool(() => { executions++; return 'HEAD' + '文'.repeat(50000) + 'TAIL'; })],
    request: async (_, opts) => {
      requests.push(JSON.parse(opts.body).messages);
      if (requests.length === 1) return json({ reasoning_content: 'opaque', tool_calls: [call('read')] }, 'tool_calls');
      if (requests.length === 2) return Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 });
      return json({ content: 'ok' });
    }
  });
  assert.equal(executions, 1);
  assert.equal(requests.length, 3);
  assert.equal(requests[2][0].content, goal.content);
  assert.equal(requests[2][1].reasoning_content, 'opaque');
  assert.equal(requests[2][2].tool_call_id, 'read');
  assert.match(requests[2][2].content, /^HEAD[\s\S]*省略[\s\S]*TAIL$/);
  assert(requests[2][2].content.length < requests[1][2].content.length / 2);
});

test('oversized pinned input is never removed and unchanged overflow is not retried', async () => {
  let attempts = 0;
  await assert.rejects(runAgent(p, [goal], { request: async () => {
    attempts++; return Response.json({ error: { message: 'prompt is too long' } }, { status: 400 });
  } }), /上下文容量不足/);
  assert.equal(attempts, 1);
});

test('long active task keeps its goal, steering, balanced batches and successful file receipts', () => {
  const image = { role: 'user', content: [{ type: 'image_url', image_url: { url: 'x'.repeat(64000) } }] };
  const ctx = new AgentContext([image, { role: 'assistant', content: '旧图' }, goal], 10);
  ctx.add('exchange', [
    { role: 'assistant', content: [{ type: 'tool_use', name: 'save_artifact', input: { html: 'x'.repeat(20000) } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'saved', content: 'saved' }] }
  ], [{ name: 'save_artifact', outcome: 'returned', filename: '成品.html' }]);
  ctx.add('input', [{ role: 'user', content: '新要求' }]);
  ctx.add('exchange', [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'read', name: 'read_file', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read', content: 'HEAD' + '字'.repeat(30000) + 'TAIL' }] }
  ], [{ name: 'read_file', outcome: 'returned' }]);
  const projected = ctx.prepare(6000);
  assert(projected.size <= 6000);
  assert.equal(projected.messages[0].content, goal.content);
  assert.match(projected.messages[1].content, /成品.html/);
  assert.equal(projected.messages[2].content, '新要求');
  assert.equal(projected.messages[3].content[0].id, projected.messages[4].content[0].tool_use_id);
  assert.match(projected.messages[4].content[0].content, /^HEAD[\s\S]*TAIL$/);
  assert.equal(image.content[0].image_url.url.length, 64000);
});

test('repeated resume keeps original request, reviewed operation, old and new steering and delivered file', () => {
  const run = beginCheckpoint(0);
  const { digest } = require('../src/operation-journal');
  recordSource(run, { path: '资料/brief.md', offsetBytes: 0, bytesRead: 20, size: 20, modifiedAt: 1760000000000,
    sha256: digest('材料'), stable: true, workspaceHash: digest('/workspace') });
  recordSource(run, { path: '/private/secret.md', offsetBytes: 0, bytesRead: 3, size: 3, modifiedAt: 1, sha256: digest('secret') });
  run.operations.push({ key: 'op-1', name: 'write_file', state: 'prepared', path: 'report.md' });
  run.partial = '已经保存';
  run.updates.push({ text: '蓝色', sent: false });
  run.artifacts = [{ name: '成品.html', path: '/private/成品.html' }];
  recordTool(run, { name: 'save_artifact', phase: 'start' });
  recordTool(run, { name: 'save_artifact', phase: 'end' });
  let chat = failRun({ messages: [goal], pendingRun: run }, '断线');
  chat.pendingRun = beginCheckpoint(2, resumeContext(chat, '/workspace'));
  assert.deepEqual(chat.pendingRun.operations.map(({ id, ...operation }) => operation), [{ key: 'op-1', name: 'write_file', state: 'prepared', path: 'report.md' }]);
  chat.messages.push({ role: 'user', content: '继续' });
  chat.pendingRun.updates.push({ text: '保留文件', sent: true });
  recordTool(chat.pendingRun, { name: 'write_file', phase: 'start' });
  chat = failRun(chat, '第二次断线');
  const { text } = resumeContext(chat, '/workspace');
  const context = JSON.parse(text.slice(text.indexOf('\n') + 1));
  assert.equal(context.originalRequest, goal.content);
  assert.equal(context.partialAnswer, '已经保存');
  assert.deepEqual(context.savedFiles, ['成品.html']);
  assert(!text.includes('/private/'));
  assert.deepEqual(context.additionalUserInstructions, ['蓝色', '保留文件']);
  assert.deepEqual(context.sourceReferences, [{ path: '资料/brief.md', offsetBytes: 0, bytesRead: 20, size: 20,
    modifiedAt: 1760000000000, sha256: digest('材料'), stable: true, availableInSelectedWorkspace: true }]);
  const wrongWorkspace = JSON.parse(resumeContext(chat, '/other-workspace').text.split('\n').at(-1));
  assert.equal(wrongWorkspace.sourceReferences[0].availableInSelectedWorkspace, false);
  assert.match(resumeContext(chat, '/workspace').text, /re-read relevant references/);
  assert.deepEqual(context.recentToolCalls.map(x => x.finished), [true, false]);
  assert.deepEqual(chat.messages.at(-1).artifacts, run.artifacts);
});

test('tool execution journal persists actual start, finish and elapsed milliseconds', () => {
  const run = beginCheckpoint(0);
  const started = recordTool(run, { name:'read_file', eventId:'read-1', phase:'start', at:1000 });
  assert.deepEqual({ startedAt:started.startedAt, finished:started.finished }, { startedAt:1000, finished:false });
  const completed = recordTool(run, { name:'read_file', eventId:'read-1', phase:'end', outcome:'returned', at:1875 });
  assert.deepEqual({ startedAt:completed.startedAt, finishedAt:completed.finishedAt, durationMs:completed.durationMs },
    { startedAt:1000, finishedAt:1875, durationMs:875 });
  assert.equal(run.tools[0], completed);
});

test('source evidence is bounded, relative-only, and never persists source contents', () => {
  const run = beginCheckpoint(0);
  const { digest } = require('../src/operation-journal');
  for (let index = 0; index < MAX_SOURCE_REFERENCES + 3; index++) {
    recordSource(run, {
      path: `docs/${index}.md`, offsetBytes: 0, bytesRead: 7, size: 7, modifiedAt: 1760000000000,
      sha256: digest(`source ${index}`), stable: true, workspaceHash: digest('/workspace'), content: 'must not be persisted'
    });
  }
  recordSource(run, {
    path: '../outside.md', offsetBytes: 0, bytesRead: 1, size: 1, modifiedAt: 1,
    sha256: digest('x'), stable: true, workspaceHash: digest('/workspace')
  });
  assert.equal(run.sources.length, MAX_SOURCE_REFERENCES);
  assert.equal(run.sources[0].path, 'docs/0.md');
  assert.equal(run.sources.at(-1).path, `docs/${MAX_SOURCE_REFERENCES + 2}.md`);
  const capturedAt = run.sources[0].capturedAt;
  const resumed = beginCheckpoint(1, { checkpoint: run });
  assert.equal(resumed.sources[0].capturedAt, capturedAt);
  assert(run.sources.every(source => !Object.hasOwn(source, 'content')));
  assert.doesNotMatch(JSON.stringify(run.sources), /must not be persisted/);
});

test('fresh same-argument commands may run again and interrupted operations stay unknown without replay', async () => {
  let sideEffects = 0, requests = 0;
  const operations = [];
  const journal = { operations, async record(operation) { upsertOperation(operations, operation); } };
  const guarded = { ...tool(async () => ({ accepted: ++sideEffects })), name: 'run_command', replayPolicy: 'journal' };
  const answer = await runAgent(p, [goal], {
    maxSteps: 4, tools: [guarded], operationJournal: journal,
    request: async () => {
      requests++;
      if (requests <= 2) return json({ tool_calls: [call('same-' + requests, 'run_command')] }, 'tool_calls');
      return json({ content: 'done' });
    }
  });
  assert.equal(answer, 'done');
  assert.equal(sideEffects, 2);
  assert.equal(operations.length, 2);
  assert.notEqual(operations[0].id, operations[1].id);
  assert.equal(operations[0].state, 'completed');

  const interruptedOps = [{ key: operationKey('run_command', {}), name: 'run_command', state: 'started' }];
  const resumedJournal = { recoveryOperations: interruptedOps, async record(operation) { upsertOperation(interruptedOps, operation); } };
  let resumedEffects = 0;
  requests = 0;
  await runAgent(p, [goal], {
    maxSteps: 2,
    tools: [{ ...guarded, async execute() { resumedEffects++; } }],
    operationJournal: resumedJournal,
    request: async () => ++requests === 1 ? json({ tool_calls: [call('retry', 'run_command')] }, 'tool_calls') : json({ content: 'unknown handled' })
  });
  assert.equal(resumedEffects, 0);
  assert.equal(interruptedOps[0].state, 'unknown');
});

test('a completed recovery is consumed and a later fresh command receives its own operation', async () => {
  const prior = beginCheckpoint(0);
  recordOperation(prior, { id: 'old-command', key: operationKey('run_command', {}), name: 'run_command', state: 'completed' });
  const resumed = beginCheckpoint(2, { checkpoint: prior });
  let effects = 0, requests = 0;
  await runAgent(p, [goal], {
    maxSteps: 3,
    tools: [{ ...tool(async () => ({ code: 0, count: ++effects })), name: 'run_command', replayPolicy: 'journal' }],
    operationJournal: { recoveryOperations: resumed.recoveryOperations, record: operation => recordOperation(resumed, operation) },
    request: async () => ++requests <= 2 ? json({ tool_calls: [call('run-' + requests, 'run_command')] }, 'tool_calls') : json({ content: 'done' })
  });
  assert.equal(effects, 1);
  assert.equal(resumed.operations.length, 2);
  assert.equal(resumed.operations[0].recoveryResolved, true);
  const nextResume = beginCheckpoint(4, { checkpoint: resumed });
  assert.equal(nextResume.recoveryOperations.length, 1);
  assert.equal(nextResume.recoveryOperations[0].id, resumed.operations[1].id);
});

test('the latest operation for equal arguments takes precedence over an older completion', () => {
  const run = beginCheckpoint(0);
  const key = operationKey('run_command', {});
  recordOperation(run, { id: 'first', key, name: 'run_command', state: 'completed' });
  recordOperation(run, { id: 'second', key, name: 'run_command', state: 'started' });
  const resumed = beginCheckpoint(2, { checkpoint: run });
  assert.equal(resumed.recoveryOperations.length, 1);
  assert.equal(resumed.recoveryOperations[0].id, 'second');
  const resumedAgain = beginCheckpoint(4, { checkpoint: resumed });
  assert.deepEqual(resumedAgain.recoveryOperations, resumed.recoveryOperations);
});

test('unknown command results also prevent immediate same-run resubmission', async () => {
  let effects = 0, requests = 0;
  const operations = [];
  await runAgent(p, [goal], {
    maxSteps: 3,
    tools: [{ ...tool(async () => { effects++; throw Error('response lost'); }), name: 'run_command', replayPolicy: 'journal' }],
    operationJournal: { record: operation => upsertOperation(operations, operation) },
    request: async () => ++requests <= 2 ? json({ tool_calls: [call('retry-' + requests, 'run_command')] }, 'tool_calls') : json({ content: 'unknown' })
  });
  assert.equal(effects, 1);
  assert.equal(operations.length, 1);
  assert.equal(operations[0].state, 'unknown');
});

test('legacy checkpoints without an operation ledger conservatively block unfinished side effects', async () => {
  const resumed = beginCheckpoint(2, { checkpoint: { tools: [{ name: 'run_command', finished: false }] } });
  assert.deepEqual(resumed.legacyUnknownTools, ['run_command']);
  assert.deepEqual(beginCheckpoint(4, { checkpoint: resumed }).legacyUnknownTools, ['run_command']);
  let effects = 0, requests = 0;
  await runAgent(p, [goal], {
    maxSteps: 2,
    tools: [{ ...tool(async () => { effects++; }), name: 'run_command', replayPolicy: 'journal' }],
    operationJournal: { operations: resumed.operations, legacyUnknownTools: resumed.legacyUnknownTools, record() { assert.fail('must not start'); } },
    request: async () => ++requests === 1 ? json({ tool_calls: [call('old', 'run_command')] }, 'tool_calls') : json({ content: 'blocked' })
  });
  assert.equal(effects, 0);
});

test('steering a completed text turn preserves its provider reasoning during the active tool session', async () => {
  let waiting = '';
  const requests = [];
  await runAgent(p, [goal], {
    tools: [tool(() => assert.fail('no tool requested'))],
    takeUserUpdate: () => { const text = waiting; waiting = ''; return text; },
    request: async (_, opts) => {
      requests.push(JSON.parse(opts.body).messages);
      if (requests.length === 1) {
        waiting = '补充一条';
        return json({ content: '好的', reasoning_content: 'provider-state' });
      }
      return json({ content: '收到' });
    }
  });
  assert.equal(requests[1][1].reasoning_content, 'provider-state');
  assert.equal(requests[1][2].content, '补充一条');
});

test('successful calls and fresh user steering do not trip the repeat failure guard', async () => {
  let attempts = 0, update = '', requests = 0;
  const answer = await runAgent(p, [goal], {
    maxSteps:8,
    takeUserUpdate:() => { const next = update; update = ''; return next; },
    tools:[tool(() => {
      attempts++;
      if (attempts === 2) update = '问题已修复，再试一次';
      if (attempts <= 2) throw Error('fixture offline');
      return {saved:true};
    })],
    request:async () => ++requests <= 5 ? json({tool_calls:[call('try-' + requests)]}, 'tool_calls') : json({content:'ok'})
  });
  assert.equal(answer, 'ok');
  assert.equal(attempts, 5);
});

for (const [name, value, expected] of [
  ['run_command', { code: 9, signal: null }, 'command_failed'],
  ['mcp_fixture', { isError: true, content: [] }, 'remote_failed']
]) test(name + ' preserves the failed result for the model and timeline across restart', async () => {
  let effects = 0;
  const actual = { ...tool(async () => { effects++; return value; }), name, replayPolicy: 'journal' };
  const first = beginCheckpoint(0);
  async function drive(run) {
    let requests = 0;
    const events = [];
    await runAgent({ ...p, kind: 'anthropic', key: 'fixture', stream: false }, [goal], {
      tools: [actual], operationJournal: { recoveryOperations: run.recoveryOperations, record: op => recordOperation(run, op) },
      onEvent: e => { events.push(e); if (e.type === 'tool') recordTool(run, e); },
      request: async (_, opts) => {
        if (++requests === 1) return Response.json({ content: [{ type: 'tool_use', id: 'op', name, input: {} }], stop_reason: 'tool_use' });
        const result = JSON.parse(opts.body).messages.at(-1).content[0];
        assert.equal(result.is_error, true);
        return Response.json({ content: [{ type: 'text', text: 'failed' }], stop_reason: 'end_turn' });
      }
    });
    assert.equal(events.find(e => e.phase === 'end').outcome, expected);
    assert.equal(run.operations[0].outcome, expected);
  }
  await drive(first);
  await drive(beginCheckpoint(2, { checkpoint: first }));
  assert.equal(effects, 1);
});

const matchedHash = 'a'.repeat(64);
const savedReceipt = { saved:true, filename:'confirmed.pdf', bytesWritten:4, verification:'matched',
  evidence:{ version:1, existence:{status:'present',bytes:4,method:'safe-readback'},
    content:{status:'matched',expectedSha256:matchedHash,observedSha256:matchedHash,method:'sha256-readback'} } };
const fileCall = (id, finalDelivery) => ({ ...call(id), function: {name:'save_artifact', arguments:JSON.stringify({finalDelivery})} });

test('explicit terminal save uses host evidence and never requests a trailing response', async () => {
  let requests = 0;
  const answer = await runAgent({...p,stream:false},[goal],{finishOnVerifiedDelivery:true,tools:[tool(()=>savedReceipt)],
    request:async()=>{assert.equal(++requests,1,'unavailable second response');return json({tool_calls:[fileCall('save',true)]},'tool_calls');}});
  assert.match(answer,/已保存/);
});

for (const [label,flag,receipt] of [
  ['old protocol',undefined,savedReceipt], ['more work',false,savedReceipt],
  ['no proof',true,{...savedReceipt,evidence:null}], ['unconfirmed',true,{...savedReceipt,verification:'unconfirmed'}],
  ['wrong size',true,{...savedReceipt,bytesWritten:5}], ['audit warning',true,{...savedReceipt,auditWarning:'审计失败'}]
]) test('do not locally finish a save: '+label, async () => {
  let requests=0;
  const answer=await runAgent({...p,stream:false},[goal],{finishOnVerifiedDelivery:true,tools:[tool(()=>receipt)],
    request:async()=>++requests===1?json({tool_calls:[fileCall('one',flag)]},'tool_calls'):json({content:'后续说明'})});
  assert.equal(requests,2);assert.equal(answer,'后续说明');
});

test('save completion cannot consume a newer user instruction', async () => {
  let next='',requests=0;
  const answer=await runAgent({...p,stream:false},[goal],{finishOnVerifiedDelivery:true,
    tools:[tool(()=>{next='另加说明';return savedReceipt;})],takeUserUpdate:()=>{const value=next;next='';return value;},
    request:async(_,init)=>{
      if(++requests===1)return json({tool_calls:[fileCall('one',true)]},'tool_calls');
      assert.equal(JSON.parse(init.body).messages.at(-1).content,'另加说明');return json({content:'已补充说明'});
    }});
  assert.equal(answer,'已补充说明');assert.equal(requests,2);
});

test('all calls in a multi-file batch execute and their results reach the model', async()=>{
  let writes=0,requests=0;
  const answer=await runAgent({...p,stream:false},[goal],{finishOnVerifiedDelivery:true,tools:[tool(()=>{writes++;return savedReceipt;})],
    request:async(_,init)=>{
      if(++requests===1)return json({tool_calls:[fileCall('one',true),fileCall('two',false)]},'tool_calls');
      assert.equal(JSON.parse(init.body).messages.filter(m=>m.role==='tool').length,2);return json({content:'两个文件'});
    }});
  assert.equal(writes,2);assert.equal(answer,'两个文件');
});

test('a later final file cannot conceal an earlier audit failure', async()=>{
  let writes=0,requests=0;
  const answer=await runAgent({...p,stream:false},[goal],{finishOnVerifiedDelivery:true,
    tools:[tool(()=>++writes===1?{...savedReceipt,auditWarning:'failed'}:savedReceipt)],
    request:async()=>++requests<=2?json({tool_calls:[fileCall('save-'+requests,requests===2)]},'tool_calls'):json({content:'仍有审计问题'})});
  assert.equal(writes,2);assert.equal(answer,'仍有审计问题');
});
