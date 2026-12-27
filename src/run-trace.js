'use strict';
const { randomUUID } = require('node:crypto');
const { publicEvidence } = require('./delivery-evidence');

// Local evidence only. Never serialize arbitrary event payloads: tool details,
// request bodies, URLs, user text and absolute paths do not belong in this log.
const LIMIT = 96;
function createTrace(previous) {
  return { id: randomUUID(), ...(previous && { parent: previous.id }), status: 'running',
    count: 1, events: [{ kind: 'start', at: Date.now() }] };
}
function add(trace, kind, fields = {}, at = Date.now()) {
  if (!trace || trace.status !== 'running') return;
  trace.events.push({ kind, at, ...fields });
  trace.count++;
  if (trace.events.length > LIMIT) trace.events.splice(1, 1); // preserve the start and latest events
}
function metric(trace, event, worker) {
  if (event.kind === 'attempt') add(trace, worker ? 'workerRequest' : 'request');
  if (event.kind === 'first-body') add(trace, worker ? 'workerBody' : 'body', { ms: Math.round(event.firstBodyMs) });
}
function tool(trace, { phase, name, outcome, evidence, stats, eventId, durationMs, at = Date.now() }) {
  if (!['start', 'end', 'skip'].includes(phase)) return;
  const callId = typeof eventId === 'string' && /^[a-f\d-]{36}$/i.test(eventId) ? eventId : undefined;
  const start = phase === 'end' && callId
    ? trace?.events?.findLast(event => event.kind === 'toolStart' && event.callId === callId)
    : null;
  const elapsed = Number.isSafeInteger(durationMs) && durationMs >= 0
    ? durationMs
    : start ? Math.max(0, at - start.at) : undefined;
  add(trace, {start:'toolStart', end:'toolEnd', skip:'toolSkip'}[phase], {
    name: /^\w{1,64}$/.test(name) ? name : 'tool',
    ...(phase === 'start' && callId && { callId }),
    ...(phase === 'end' && outcome && { outcome }),
    ...(phase === 'end' && Number.isSafeInteger(elapsed) && { durationMs: elapsed }),
    ...(phase === 'end' && stats && { stats:Object.fromEntries(
      ['hits','counted','skipped','files','patchSize','limited','unavailable']
        .filter(key => Number.isSafeInteger(stats[key]) || typeof stats[key] === 'boolean').map(key => [key,stats[key]])) }),
    ...(phase === 'end' && publicEvidence(evidence) && { evidence: publicEvidence(evidence) })
  }, at);
}
function interaction(trace, kind, decision) {
  if (kind === 'approval') add(trace, decision === true ? 'allowed' : decision === false ? 'denied' : 'approval');
  else add(trace, decision === undefined ? 'question' : 'answered');
}
function delivery(trace, index, receipt) {
  add(trace, 'file', { index, bytes: receipt.bytesWritten, verified: receipt.verification === 'matched', ...(publicEvidence(receipt.evidence) && { evidence: publicEvidence(receipt.evidence) }) });
}
function finish(trace, status) {
  if (!trace || trace.status !== 'running') return;
  // The time the app reopens is NOT the time the previous process stopped.
  if (status !== 'interrupted') add(trace, status);
  trace.status = status;
}
module.exports = { createTrace, metric, tool, interaction, delivery, finish,
  steering: (trace, state) => add(trace, {queued:'queued', requested:'requested', accepted:'accepted'}[state]) };
