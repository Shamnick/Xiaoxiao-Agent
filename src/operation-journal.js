'use strict';

const { createHash } = require('node:crypto');

const MAX_OPERATIONS = 256;

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  }
  return value;
}

function digest(value) {
  const hash = createHash('sha256');
  hash.update(Buffer.isBuffer(value) ? value : typeof value === 'string' ? value : JSON.stringify(value));
  return hash.digest('hex');
}

function operationKey(name, args, identity = '') {
  return digest(JSON.stringify([name, stable(args), identity]));
}

function upsertOperation(operations, operation) {
  const rows = Array.isArray(operations) ? operations : [];
  const index = rows.findIndex(row => operation.id ? row.id === operation.id : row.key === operation.key && !row.id);
  if (index < 0 && rows.length >= MAX_OPERATIONS) {
    throw Object.assign(new Error('本次任务的副作用记录已满。为避免重复执行，请先结束并新建任务。'), { code: 'OPERATION_LEDGER_FULL' });
  }
  if (index < 0) rows.push({ ...operation });
  else rows[index] = { ...rows[index], ...operation };
  return rows;
}

module.exports = { MAX_OPERATIONS, stable, digest, operationKey, upsertOperation };
