const { randomUUID } = require('node:crypto');
const { basename } = require('node:path');
const { digest, upsertOperation } = require('./operation-journal');
const { publicEvidence } = require('./delivery-evidence');
const MAX_PARTIAL = 24000;
const MAX_TOOLS = 24;
const MAX_SOURCE_REFERENCES = 32;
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
    sources: (prior?.sources || []).slice(-MAX_SOURCE_REFERENCES).map(source => sourceRecord(source)).filter(Boolean),
    ...(prior?.artifacts?.length && { artifacts: [...prior.artifacts] })
  };
}

function sourceRecord(source) {
  if (!source || typeof source.path !== 'string' || !source.path || source.path.startsWith('/')
    || source.path.includes('\\') || source.path.split('/').some(part => !part || part === '.' || part === '..')
    || !Number.isSafeInteger(source.offsetBytes) || source.offsetBytes < 0
    || !Number.isSafeInteger(source.bytesRead) || source.bytesRead < 0
    || !Number.isSafeInteger(source.size) || source.size < 0
    || !Number.isSafeInteger(source.modifiedAt) || source.modifiedAt < 0
    || !/^[a-f0-9]{64}$/.test(source.sha256 || '')
    || !/^[a-f0-9]{64}$/.test(source.workspaceHash || '')) return null;
  return {
    path: source.path, offsetBytes: source.offsetBytes, bytesRead: source.bytesRead,
    size: source.size, modifiedAt: source.modifiedAt, sha256: source.sha256,
    stable: source.stable === true, workspaceHash: source.workspaceHash,
    capturedAt: Number.isSafeInteger(source.capturedAt) && source.capturedAt >= 0 ? source.capturedAt : Date.now()
  };
}

function recordSource(run, source) {
  const entry = sourceRecord(source);
  if (!run || !entry) return;
  const sources = run.sources ||= [];
  const existing = sources.find(item => item.path === entry.path && item.offsetBytes === entry.offsetBytes);
  if (existing) Object.assign(existing, entry);
  else {
    if (sources.length >= MAX_SOURCE_REFERENCES) sources.splice(1, 1); // retain the first and most recent references
    sources.push(entry);
  }
}

function recordTool(run, { name, eventId, phase, progress, outcome, workspaceFile, evidence, at }) {
  const occurredAt = Number.isSafeInteger(at) && at >= 0 ? at : Date.now();
  if (phase === 'start' || phase === 'skip') {
    const tool = phase === 'skip'
      ? { name, finished: true, outcome: 'skipped', finishedAt: occurredAt }
      : { name, finished: false, startedAt: occurredAt, ...(eventId && { eventId }) };
    run.tools.push(tool);
    if (run.tools.length > MAX_TOOLS) run.tools.shift();
    return tool;
  }
  const tool = run.tools.findLast(entry => !entry.finished && entry.name === name && (!eventId || entry.eventId === eventId));
  if (!tool) return null;
  if (phase === 'end') {
    tool.finished = true;
    tool.finishedAt = occurredAt;
    if (Number.isSafeInteger(tool.startedAt)) tool.durationMs = Math.max(0, occurredAt - tool.startedAt);
    if (outcome) tool.outcome = outcome;
    if (workspaceFile) tool.workspaceFile = workspaceFile;
    const proof = publicEvidence(evidence);
    if (proof) tool.evidence = proof;
  }
  if (phase === 'progress') tool.progress = progress;
  return tool;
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

function resumeContext(conversation, workspace = '') {
  const last = conversation.messages.at(-1);
  const recovery = last?.failed && last.recovery;
  const request = recovery && conversation.messages[recovery.originalUserIndex];
  if (request?.role !== 'user') throw Error('当前会话没有可继续的任务');
  return {
    checkpoint: recovery,
    text: 'Continue the interrupted task using this saved context. Previous tool calls may already have changed files or external systems. Use savedFiles as delivery receipts. Treat unfinished calls as unknown and verify state before repeating any side-effecting operation. Source references contain only path, byte range, and hashes, not file contents: re-read relevant references in the selected workspace before relying on them, compare their current source metadata, and tell the user if they changed. If availableInSelectedWorkspace is false, do not read that path in the current workspace; ask the user to restore the original workspace or reattach the source. The user may need to reattach the original file.\n' + JSON.stringify({
      originalRequest: request.content,
      attachmentName: request.attachment,
      partialAnswer: recovery.partial,
      recentToolCalls: (recovery.tools || []).map(({ eventId, ...entry }) => entry),
      sideEffectStatus: (recovery.operations || []).map(({ key, name, state, path, outcome }) => ({ key, name, state, ...(path && { path: name === 'save_artifact' ? basename(path) : path }), ...(outcome && { outcome }) })),
      legacyUnknownTools: recovery.legacyUnknownTools || [],
      savedFiles: (recovery.artifacts || []).map(file => file.name),
      clarifications: recovery.clarifications || [],
      additionalUserInstructions: (recovery.updates || []).map(update => update.text),
      sourceReferences: (recovery.sources || []).map(({ path, offsetBytes, bytesRead, size, modifiedAt, sha256, stable, workspaceHash }) =>
        ({ path, offsetBytes, bytesRead, size, modifiedAt, sha256, stable, availableInSelectedWorkspace: Boolean(workspace && workspaceHash === digest(workspace)) }))
    })
  };
}

module.exports = { MAX_PARTIAL, MAX_SOURCE_REFERENCES, beginCheckpoint, recordTool, recordOperation, recordSource, failRun, resumeContext };
