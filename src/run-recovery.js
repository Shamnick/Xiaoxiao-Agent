const { randomUUID } = require('node:crypto');
const { basename } = require('node:path');
const { upsertOperation } = require('./operation-journal');
const MAX_PARTIAL = 24000;
const MAX_TOOLS = 24;
const SIDE_EFFECT_TOOL = name => ['write_file', 'edit_file', 'run_command', 'save_artifact'].includes(name) || name.startsWith('mcp_');

function beginCheckpoint(userIndex, continuation) {
  const prior = continuation?.checkpoint;
  const operations = Array.isArray(prior?.operations) ? prior.operations.map(operation => ({
    ...operation,
    id: operation.id || randomUUID()
  })) : [];
  const recoveryByKey = new Map();
  for (const operation of prior?.recoveryOperations || []) {
    const id = operation.id || randomUUID();
    recoveryByKey.set(operation.key, { ...operation, id });
  }
  for (const operation of operations) {
    const belongsToInterruptedRun = !prior?.runId || operation.runId === prior.runId;
    if (belongsToInterruptedRun) recoveryByKey.set(operation.key, operation);
  }
  return {
    runId: randomUUID(),
    userIndex, originalUserIndex: prior?.originalUserIndex ?? userIndex,
    partial: prior?.partial || '', tools: (prior?.tools || []).slice(-MAX_TOOLS),
    operationLedgerVersion: 2,
    operations,
    recoveryOperations: [...recoveryByKey.values()].filter(operation => !operation.recoveryResolved).map(operation => ({ ...operation })),
    legacyUnknownTools: Array.isArray(prior?.legacyUnknownTools) ? [...prior.legacyUnknownTools] :
      prior?.operationLedgerVersion >= 1 ? [] : [...new Set((prior?.tools || []).filter(tool => !tool.finished && SIDE_EFFECT_TOOL(tool.name)).map(tool => tool.name))],
    clarifications: (prior?.clarifications || []).slice(-8),
    updates: (prior?.updates || []).slice(-24).map(update => ({ ...update })),
    ...(prior?.artifacts?.length && { artifacts: [...prior.artifacts] })
  };
}

function recordTool(run, { name, eventId, phase, progress, outcome, workspaceFile }) {
  if (phase === 'start' || phase === 'skip') {
    run.tools.push(phase === 'skip' ? { name, finished: true, outcome: 'skipped' } : { name, finished: false, ...(eventId && { eventId }) });
    if (run.tools.length > MAX_TOOLS) run.tools.shift();
    return;
  }
  const tool = run.tools.findLast(entry => !entry.finished && entry.name === name && (!eventId || entry.eventId === eventId));
  if (!tool) return;
  if (phase === 'end') {
    tool.finished = true;
    if (outcome) tool.outcome = outcome;
    if (workspaceFile) tool.workspaceFile = workspaceFile;
  }
  if (phase === 'progress') tool.progress = progress;
}

function recordOperation(run, operation) {
  const previous = run.operations?.find(item => item.id === operation.id);
  const recorded = {
    ...operation,
    id: operation.id || randomUUID(),
    runId: operation.runId || previous?.runId || run.runId,
    updatedAt: Date.now()
  };
  run.operations = upsertOperation(run.operations, recorded);
  const recovery = run.recoveryOperations?.find(item => item.id === recorded.id);
  if (recovery) Object.assign(recovery, recorded);
}

function failRun(conversation, message, partial = conversation.pendingRun.partial, status = 'interrupted') {
  const { pendingRun } = conversation;
  require('./run-trace').finish(pendingRun.trace, status);
  const messages = [...conversation.messages];
  messages[pendingRun.userIndex] = { ...messages[pendingRun.userIndex], failed: true };
  messages.push({ role: 'assistant', content: partial || '任务未完成', failed: true, error: message, ...(pendingRun.metrics && { metrics: pendingRun.metrics }), recovery: pendingRun, ...(pendingRun.artifacts && {artifacts: pendingRun.artifacts}) });
  const { pendingRun: _, ...previous } = conversation;
  return { ...previous, messages };
}

function resumeContext(conversation) {
  const last = conversation.messages.at(-1);
  const recovery = last?.failed && last.recovery;
  const request = recovery && conversation.messages[recovery.originalUserIndex];
  if (request?.role !== 'user') throw Error('当前会话没有可继续的任务');
  return {
    checkpoint: recovery,
    text: 'Continue the interrupted task using this saved context. Previous tool calls may already have changed files or external systems. Use savedFiles as delivery receipts. Treat unfinished calls as unknown and verify state before repeating any side-effecting operation. The user may need to reattach the original file.\n' + JSON.stringify({
      originalRequest: request.content,
      attachmentName: request.attachment,
      partialAnswer: recovery.partial,
      recentToolCalls: (recovery.tools || []).map(({ eventId, ...entry }) => entry),
      sideEffectStatus: (recovery.operations || []).map(({ key, name, state, path, outcome }) => ({ key, name, state, ...(path && { path: name === 'save_artifact' ? basename(path) : path }), ...(outcome && { outcome }) })),
      legacyUnknownTools: recovery.legacyUnknownTools || [],
      savedFiles: (recovery.artifacts || []).map(file => file.name),
      clarifications: recovery.clarifications || [],
      additionalUserInstructions: (recovery.updates || []).map(update => update.text)
    })
  };
}

module.exports = { MAX_PARTIAL, beginCheckpoint, recordTool, recordOperation, failRun, resumeContext };
