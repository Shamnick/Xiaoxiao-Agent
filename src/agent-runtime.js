'use strict';

const Ajv = require('ajv');
const AgentRules = require('./agent-rules');
const { randomUUID } = require('node:crypto');
const { AgentContext, DEFAULT_BUDGET, excerpt } = require('./agent-context');
const { operationKey } = require('./operation-journal');
const { commandEvidence, publicEvidence } = require('./delivery-evidence');

// Keep only a fingerprint in memory. Provider call IDs and object-key order are
// not part of the operation; order within arrays (e.g. edits) is significant.
function fingerprint(call, tool) {
  return operationKey(call.name, call.args, tool?.operationIdentity || '');
}
function validateBatch(calls, registry) {
  if (calls.length > 16) throw Error('单轮工具请求过多');
  const ids = new Set();
  for (const call of calls) {
    if (!call.id || ids.has(call.id) || !registry.get(call.name)?.validate(call.args)) throw Error('工具调用参数无效');
    ids.add(call.id);
  }
}

function exchangeMessages(anthropic, result, outputs) {
  if (anthropic) return [{ role: 'assistant', content: result.content }, { role: 'user', content: outputs }];
  return [{
    role: 'assistant', content: result.text || null,
    ...(result.reasoning && { reasoning_content: result.reasoning }),
    tool_calls: result.calls.map(c => ({
      id: c.id, type: 'function', function: { name: c.name, arguments: c.raw ?? JSON.stringify(c.args) },
      ...(c.extra_content && { extra_content: c.extra_content })
    }))
  }, ...outputs.map(o => ({ role: 'tool', tool_call_id: o.tool_use_id, content: o.content }))];
}

const errorOutcomes = new Set(['denied', 'conflict', 'failed', 'command_failed', 'remote_failed', 'unknown', 'unconfirmed']);

async function execute(call, tool, signal, onEvent, journal) {
  const { name } = call;
  const guarded = tool.replayPolicy === 'journal';
  const key = guarded ? fingerprint(call, tool) : null;
  let existing = key && (journal?.recoveryOperations?.find(operation => operation.key === key && !operation.recoveryResolved) || journal?.currentOperations.get(key));
  const legacyUnknown = guarded && journal?.legacyUnknownTools?.includes(name);
  const eventId = randomUUID();
  let operationId;
  if (legacyUnknown) {
    const text = '结果未知：旧版运行记录无法确认此操作是否已经执行。为避免重复产生副作用，未再次提交。请先检查外部状态，确认后用新的明确指令继续。';
    onEvent({ type: 'tool', eventId, name, phase: 'start', detail: 'recovery blocked' });
    onEvent({ type: 'tool', eventId, name, phase: 'end', detail: text, outcome: 'unknown' });
    return { result: { type: 'tool_result', tool_use_id: call.id, content: text, is_error: true }, receipt: { name, outcome: 'unknown' } };
  }
  if (existing?.state === 'completed') {
    const failed = errorOutcomes.has(existing.outcome);
    const outcome = failed ? existing.outcome : 'replayed';
    const text = failed ? '上次调用已返回失败回执（' + outcome + '），不代表任务成功。此次未再次提交。' : 'This exact side-effecting operation already completed earlier. It was not submitted again. Verify the current result using a read-only tool or ask the user if another change is intended.';
    await journal.record({ ...existing, recoveryResolved: true });
    Object.assign(existing, { recoveryResolved: true });
    onEvent({ type: 'tool', eventId, name, phase: 'start', detail: 'replay suppressed' });
    onEvent({ type: 'tool', eventId, name, phase: 'end', detail: text, outcome });
    return { result: { type: 'tool_result', tool_use_id: call.id, content: text, ...(failed && { is_error: true }) }, receipt: { name, outcome } };
  }
  if (existing?.state === 'canceled') {
    await journal.record({ ...existing, recoveryResolved: true });
    Object.assign(existing, { recoveryResolved: true });
    existing = null;
  }
  if (existing) {
    if (existing.state === 'started') await journal.record({ ...existing, state: 'unknown' });
    const text = '结果未知：此前操作开始后没有保存完成回执。为避免重复产生副作用，未再次提交。请先检查外部状态；确认状态后再用新的明确指令继续。';
    onEvent({ type: 'tool', eventId, name, phase: 'start', detail: 'recovery blocked' });
    onEvent({ type: 'tool', eventId, name, phase: 'end', detail: text, outcome: 'unknown' });
    return { result: { type: 'tool_result', tool_use_id: call.id, content: text, is_error: true }, receipt: { name, outcome: 'unknown' } };
  }
  if (guarded) {
    if (typeof journal?.record !== 'function') {
      const text = '无法安全执行：副作用记录不可用，操作未提交。';
      onEvent({ type: 'tool', eventId, name, phase: 'start', detail: 'journal unavailable' });
      onEvent({ type: 'tool', eventId, name, phase: 'end', detail: text, outcome: 'failed' });
      return { result: { type: 'tool_result', tool_use_id: call.id, content: text, is_error: true }, receipt: { name, outcome: 'failed' } };
    }
    operationId = randomUUID();
    await journal.record({ id: operationId, key, name, state: 'started' });
    journal.currentOperations.set(key, { id: operationId, key, name, state: 'started' });
  }
  const fileChange = name === 'write_file' || name === 'edit_file';
  onEvent({ type: 'tool', eventId, name, phase: 'start', detail: JSON.stringify(call.args).slice(0, 4000) });
  let text, outcome, workspaceFile, filename, evidence, stats, verifiedSave = false, returned = false;
  try {
    const value = await tool.execute(call.args);
    returned = true;
    text = typeof value === 'string' ? value : JSON.stringify(value);
    stats = AgentRules.counters(name, value);
    if (fileChange) {
      workspaceFile = value.path;
      if (value.unchanged) outcome = 'unchanged';
    }
    if (name === 'save_artifact') {
      if (value.saved) filename = value.filename;
      if (value.canceled) outcome = 'canceled';
    }
    if (fileChange || name === 'save_artifact') {
      if (value.verification === 'matched') outcome = 'verified';
      if (value.verification === 'unconfirmed') outcome = 'unconfirmed';
      evidence = publicEvidence(value.evidence);
      const hash = evidence?.content.expectedSha256;
      verifiedSave = name === 'save_artifact' && value.saved === true && !value.canceled && !value.auditWarning &&
        Boolean(filename) && outcome === 'verified' && evidence?.existence.status === 'present' &&
        evidence.existence.bytes > 0 && evidence.existence.bytes === value.bytesWritten &&
        evidence.content.status === 'matched' && Boolean(hash) && hash === evidence.content.observedSha256;
    }
    if (name.startsWith('mcp_') && value?.isError === true) outcome = 'remote_failed';
    if (name === 'run_command') {
      outcome = value.code === 0 && !value.signal ? 'exited' : 'command_failed';
      evidence = commandEvidence(value);
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    text = '工具执行失败：' + error.message;
    outcome = error.code === 'APPROVAL_DENIED' ? 'denied' : error.code === 'WORKSPACE_OPERATION_UNKNOWN' ? 'unknown' : error.code === 'WORKSPACE_CHANGED' && fileChange ? 'conflict' : 'failed';
    if (fileChange) workspaceFile = error.workspaceFile;
  }
  if (guarded) {
    const state = returned ? outcome === 'canceled' ? 'canceled' : 'completed' : outcome === 'denied' ? 'canceled' : 'unknown';
    await journal.record({ id: operationId, key, name, state, outcome: outcome || (returned ? 'returned' : 'unknown') });
    if (state === 'unknown') journal.currentOperations.set(key, { id: operationId, key, name, state });
    else journal.currentOperations.delete(key);
  }
  text = excerpt(String(text), 100000);
  onEvent({ type: 'tool', eventId, name, phase: 'end', detail: text.slice(0, 4000), outcome, workspaceFile, ...(stats && {stats}), ...(evidence && { evidence }) });
  return {
    result: { type: 'tool_result', tool_use_id: call.id, content: text, ...(errorOutcomes.has(outcome) && { is_error: true }) },
    verifiedSave,
    receipt: { name, outcome: outcome || 'returned', ...(workspaceFile && { workspaceFile }), ...(filename && { filename }), ...(evidence && { evidence }) }
  };
}

// Only the host marks local, independent reads as shareable. Every other tool
// creates a barrier, including commands, MCP calls and all user interactions.
async function dispatchBatch(calls, registry, signal, onEvent, pullUpdate, failures, journal) {
  const results = [];
  for (let index = 0; index < calls.length;) {
    signal?.throwIfAborted();
    if (pullUpdate()) {
      for (const call of calls.slice(index)) {
        onEvent({ type: 'tool', name: call.name, phase: 'skip', outcome: 'skipped' });
        results.push({
          result: { type: 'tool_result', tool_use_id: call.id, content: 'Skipped before execution because new user instructions arrived.', is_error: true },
          receipt: { name: call.name, outcome: 'skipped' }
        });
      }
      break;
    }
    let end = index + 1;
    if (registry.get(calls[index].name).parallelRead === true) {
      while (end < calls.length && end - index < 3 && registry.get(calls[end].name).parallelRead === true) end++;
    }
    const group = calls.slice(index, end);
    const signature = group.length === 1 ? fingerprint(group[0], registry.get(group[0].name)) : null;
    if (signature && failures.last === signature && failures.count >= 2) {
      throw Error('检测到重复失败：' + group[0].name + ' 用相同参数已连续失败两次。未执行第三次，请核对工具记录或补充要求后继续。');
    }
    const settled = await Promise.allSettled(group.map(call => execute(call, registry.get(call.name), signal, onEvent, journal)));
    for (const item of settled) {
      if (item.status === 'rejected') throw item.reason;
      results.push(item.value);
      if (signature && item.value.result.is_error) {
        failures.count = signature === failures.last ? failures.count + 1 : 1;
        failures.last = signature;
      } else { failures.last = null; failures.count = 0; }
    }
    index = end;
  }
  return results;
}

async function driveAgent(turn, p, messages, {
  tools = [], system = '', signal, request = fetch, onEvent = () => {}, maxSteps = 12, maxOutputTokens, takeUserUpdate = () => '', setInterrupt = () => {}, onMetric, operationJournal,
  finishOnSaveCancel = false, finishOnVerifiedDelivery = false
} = {}) {
  if (maxOutputTokens !== undefined && (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 8192)) {
    throw Error('模型单次输出预算无效');
  }
  const ajv = new Ajv({ strict: false, allErrors: true });
  const registry = new Map(tools.map(t => [t.name, { ...t, validate: ajv.compile(t.parameters) }]));
  const journal = operationJournal && { ...operationJournal, currentOperations: new Map() };
  const context = new AgentContext(messages, system.length + JSON.stringify(tools.map(({ name, description, parameters }) => ({ name, description, parameters }))).length);
  const anthropic = p.kind === 'anthropic';
  let total = '', extraTurns = 0, budget = DEFAULT_BUDGET;
  let eligibleDelivery = finishOnVerifiedDelivery && tools.length === 1 && tools[0].name === 'save_artifact';
  const failures = {last:null, count:0};
  const addUpdate = text => {
    failures.last = null;
    failures.count = 0;
    context.add('input', [{ role: 'user', content: text }]);
    extraTurns = Math.min(8, extraTurns + 1);
  };
  for (let step = 0; step < maxSteps + extraTurns; step++) {
    signal?.throwIfAborted();
    const queued = takeUserUpdate();
    if (queued) addUpdate(queued);
    const status = text => onEvent({ type: 'status', text, step: step + 1 });
    const prepared = context.prepare(budget);
    status(prepared.reduced ? '已整理长任务上下文' : p.stream === false ? '已关闭流式输出，等待完整回复' : '等待模型响应');
    let firstText = true;
    const onText = text => {
      if (firstText) { firstText = false; status('正在接收正文'); }
      total += text;
      onEvent({ type: 'text', text });
    };
    // An immediate edit cancels only the current inference. Tool execution keeps
    // the run signal so an already committed operation is never replayed.
    const inference = new AbortController();
    const inferenceSignal = signal ? AbortSignal.any([signal, inference.signal]) : inference.signal;
    const invoke = (projection, kind) => {
      onMetric?.({ kind, size: projection.size, budget });
      let start, firstBodyMs = null;
      const measuredRequest = onMetric ? (...args) => {
        onMetric({ kind: 'attempt' });
        start = performance.now();
        return request(...args);
      } : request;
      return turn(p, projection.messages, tools, system, inferenceSignal, measuredRequest,
        text => {
          if (inferenceSignal.aborted) return;
          if (onMetric && firstBodyMs === null && text) {
            firstBodyMs = performance.now() - start;
            onMetric({ kind: 'first-body', firstBodyMs });
          }
          onText(text);
        },
        message => { if (!inferenceSignal.aborted) status(message); },
        onMetric && ((usage, complete, preview) => onMetric({ kind: preview ? 'preview' : 'usage', usage, complete, elapsedMs: performance.now() - start })), maxOutputTokens)
        .finally(() => { if (onMetric && start !== undefined) onMetric({ kind: 'settled', elapsedMs: performance.now() - start }); });
    };
    setInterrupt(() => inference.abort());
    let result;
    try {
      try { result = await invoke(prepared, 'step'); }
      catch (error) {
        if (error.code !== 'CONTEXT_OVERFLOW' || inferenceSignal.aborted) throw error;
        budget = Math.floor(prepared.size / 2);
        const retry = context.prepare(budget);
        if (!retry.reduced) throw error;
        status('上下文超限，已精简并重新请求');
        result = await invoke(retry, 'context');
      }
      inferenceSignal.throwIfAborted();
    } catch (error) {
      signal?.throwIfAborted();
      if (!inference.signal.aborted) throw error;
      const revision = takeUserUpdate();
      if (!revision) throw error;
      addUpdate(revision);
      status('已停止上一轮生成，正在按新要求继续');
      if (!firstText) onText('\n\n');
      continue;
    } finally { setInterrupt(null); }
    signal?.throwIfAborted();
    let update = takeUserUpdate();
    if (!result.calls.length) {
      if (!update) return total;
      context.add('reply', [{ role: 'assistant', content: anthropic ? result.content : result.text,
        ...(!anthropic && result.reasoning && { reasoning_content: result.reasoning }) }]);
      addUpdate(update);
      onText('\n\n');
      continue;
    }
    validateBatch(result.calls, registry);
    const completed = await dispatchBatch(result.calls, registry, signal, onEvent, () => (update ||= takeUserUpdate()), failures, journal);
    const messages = exchangeMessages(anthropic, result, completed.map(item => item.result));
    context.add('exchange', messages, completed.map(item => item.receipt));
    update ||= takeUserUpdate();
    // Closing the native save dialog is a local, authoritative result. Do not
    // ask a remote model to narrate it (which could fail, loop, or imply a save).
    if (finishOnSaveCancel && !update && completed.length === 1 &&
        completed[0].receipt.name === 'save_artifact' && completed[0].receipt.outcome === 'canceled') {
      return '本次保存已取消。';
    }
    // The flag is conversational intent, not proof. Earlier failed or unverified
    // deliveries, additional calls in this batch and new input require inference.
    eligibleDelivery &&= completed.every(item => item.verifiedSave === true);
    if (eligibleDelivery && !update && completed.length === 1 && result.calls[0].args.finalDelivery === true) {
      signal?.throwIfAborted();
      return [total.trimEnd(), '文件已保存，已回读核对文件内容。'].filter(Boolean).join('\n\n');
    }
    if (update) addUpdate(update);
  }
  throw Error('已达到工具执行步数上限，请拆分任务后继续');
}

module.exports = { driveAgent };
