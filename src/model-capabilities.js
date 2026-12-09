'use strict';

const { createHash, randomUUID } = require('node:crypto');

const LIMIT = 600;
const PER_CONNECTION = 24;
const OPERATIONS = new Set(['image.generate', 'video.generate', 'audio.generate']);
const REQUEST_FIELDS = new Set(['size', 'quality', 'n', 'complexity', 'seconds', 'response_format', 'speed']);

function identity(connection) {
  const fields = [connection.id, connection.kind, connection.baseUrl, connection.model];
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

function safeParameters(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([key, item]) => REQUEST_FIELDS.has(key) &&
    (typeof item === 'number' && Number.isFinite(item) || typeof item === 'string' && item.length <= 40)));
}

function evidenceKey(connection, operation) {
  if (!OPERATIONS.has(operation)) throw Error('Unsupported model capability operation');
  return identity(connection) + ':' + operation;
}

function record(store, connection, observation) {
  const { operation, route, outcome, httpStatus } = observation || {};
  const key = evidenceKey(connection, operation);
  if (typeof route !== 'string' || !/^\/[a-z\d/_.~-]{0,240}$/i.test(route) || typeof outcome !== 'string' ||
      !['submitted', 'accepted', 'http_rejected', 'observed', 'transport_unknown'].includes(outcome)) throw Error('Invalid model capability evidence');
  if (httpStatus != null && (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599)) throw Error('Invalid model response status');
  if (observation.requestId != null && (typeof observation.requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(observation.requestId))) {
    throw Error('Invalid model capability request identifier');
  }
  const row = {
    id:randomUUID(), key, connectionId: connection.id, kind: connection.kind,
    model: connection.model, operation, route, requested: safeParameters(observation.requested),
    outcome, at: new Date().toISOString(),
    ...(observation.requestId && {requestId:observation.requestId}),
    ...(httpStatus != null && { httpStatus }),
    ...(observation.output && { output: {
      count: Math.max(0, Math.min(10, Number(observation.output.count) || 0)),
      mimeType: typeof observation.output.mimeType === 'string' && /^[\w.+-]{1,64}\/[\w.+-]{1,64}$/.test(observation.output.mimeType) ? observation.output.mimeType : null,
      bytes: Number.isSafeInteger(observation.output.bytes) && observation.output.bytes >= 0 ? observation.output.bytes : null,
      ...(Number.isSafeInteger(observation.output.width) && observation.output.width > 0 && observation.output.width <= 0xffffffff && { width: observation.output.width }),
      ...(Number.isSafeInteger(observation.output.height) && observation.output.height > 0 && observation.output.height <= 0xffffffff && { height: observation.output.height })
    } })
  };
  const rows = (store.read('evidence', []) || []);
  rows.push(row);
  const matching = rows.filter(item => item.key === key).slice(-PER_CONNECTION);
  const kept = rows.filter(item => item.key !== key).slice(-(LIMIT - matching.length));
  store.write('evidence', [...kept, ...matching]);
  return row;
}

function list(store, connection, operation) {
  const key = evidenceKey(connection, operation);
  return (store.read('evidence', []) || []).filter(item => item.key === key).slice(-PER_CONNECTION);
}

module.exports = { LIMIT, PER_CONNECTION, identity, safeParameters, record, list };
