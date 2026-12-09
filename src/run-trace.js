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
function add(trace, kind, fields = {}) {
  if (!trace || trace.status !== 'running') return;
  trace.events.push({ kind, at: Date.now(), ...fields });
  trace.count++;
  if (trace.events.length > LIMIT) trace.events.splice(1, 1); // preserve the start and latest events
}
function metric(trace, event, worker) {
  if (event.kind === 'attempt') add(trace, worker ? 'workerRequest' : 'request');
  if (event.kind === 'first-body') add(trace, worker ? 'workerBody' : 'body', { ms: Math.round(event.firstBodyMs) });
}
function tool(trace, { phase, name, outcome, evidence }) {
  if (!['start', 'end', 'skip'].includes(phase)) return;
  add(trace, {start:'toolStart', end:'toolEnd', skip:'toolSkip'}[phase], {
    name: /^\w{1,64}$/.test(name) ? name : 'tool',
    ...(phase === 'end' && outcome && { outcome }),
    ...(phase === 'end' && publicEvidence(evidence) && { evidence: publicEvidence(evidence) })
  });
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
