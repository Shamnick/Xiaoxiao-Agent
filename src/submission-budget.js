'use strict';

const { createHash } = require('node:crypto');

function amount(value) {
  if (value == null || value === '') return null;
  if (!Number.isSafeInteger(value) || value < 0 || value > 100000000) throw Error('预算金额须为 0 至 100 万元以内的整分');
  return value;
}

function dayKey(date) {
  return [date.getFullYear(), String(date.getMonth()+1).padStart(2,'0'), String(date.getDate()).padStart(2,'0')].join('-');
}

function ruleKey(provider, operation) {
  if (!['text','image','audio','video'].includes(operation)) throw Error('预算操作类型无效');
  return createHash('sha256').update(JSON.stringify([provider.id, provider.kind, provider.baseUrl, provider.model, operation])).digest('hex');
}

function snapshot(store, date = new Date()) {
  const data = store.read('submission-budget', {limit:null, bounds:{}, days:{}});
  return {data, day:dayKey(date)};
}

function inspect(store, provider, operation, date) {
  const {data, day} = snapshot(store, date);
  return {day, limit:data.limit, reserved:data.days[day]?.reserved ?? 0, count:data.days[day]?.count ?? 0,
    estimated:data.days[day]?.estimated ?? null, samples:data.days[day]?.samples ?? 0,
    estimate:provider ? data.estimates?.[ruleKey(provider,operation)] ?? null : null,
    bound:provider ? data.bounds[ruleKey(provider, operation)] ?? null : null};
}

function configure(store, provider, operation, limit, bound, estimate) {
  const {data} = snapshot(store);
  data.limit = amount(limit);
  if (provider) {
    const key = ruleKey(provider, operation);
    data.estimates ??= {};
    if (amount(estimate) === null) delete data.estimates[key];
    else data.estimates[key] = estimate;
    if (amount(bound) === null) delete data.bounds[key];
    else data.bounds[key] = bound;
  }
  store.write('submission-budget',data);
  return inspect(store,provider,operation);
}

// The app owns a single main process per profile. This synchronous read/check/write
// reserves before yielding to the network, including parallel workers and retries.
function reserve(store, provider, operation, date) {
  const {data, day} = snapshot(store,date);
  const estimate = amount(data.estimates?.[ruleKey(provider,operation)]);
  if (data.limit == null && estimate == null) return;
  const bound = amount(data.bounds[ruleKey(provider, operation)]);
  if (data.limit != null && bound === null) throw Error('本地预算已开启，此模型和操作缺少经核实的单次费用上界。请在设置中填写后再提交。');
  const row = data.days[day] ?? {reserved:0, count:0};
  if (data.limit != null && row.reserved + bound > data.limit) throw Error('本日可用预算不足，此次请求已在提交前停止。');
  if (data.limit != null) {
    row.reserved += bound;
    row.count++;
  }
  if (estimate != null) {
    row.estimated = (row.estimated ?? 0) + estimate;
    row.samples = (row.samples ?? 0) + 1;
  }
  data.days[day] = row;
  store.write('submission-budget',data);
}

module.exports = {configure,inspect,reserve};
