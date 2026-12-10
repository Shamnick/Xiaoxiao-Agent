'use strict';
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { createHash } = require('node:crypto');

async function verifyDelivery(rows, traceId, file) {
  if (!Array.isArray(rows) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(traceId)) {
    throw Error('需要项目审计 JSON 数组和完整的任务编号');
  }
  const candidates = rows.filter(row => row?.traceId === traceId &&
    ['fileSavedVerified', 'fileRecoveredVerified'].includes(row.event));
  if (!candidates.length) throw Error('导出记录中没有该任务的文件回执');
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({bigint:true});
    if (!before.isFile()) throw Error('请选择普通文件');
    const hash = createHash('sha256');
    let bytes = 0;
    const chunk = Buffer.alloc(65536);
    while (BigInt(bytes) < before.size) {
      const {bytesRead} = await handle.read(chunk,0,chunk.length,bytes);
      if (!bytesRead) break;
      hash.update(chunk.subarray(0,bytesRead));
      bytes += bytesRead;
    }
    const after = await fs.lstat(file, {bigint:true});
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs || BigInt(bytes) !== before.size) {
      throw Error('文件在读取期间发生变化');
    }
    const sha256 = hash.digest('hex');
    const matches = candidates.filter(row => row.bytes === bytes && row.sha256 === sha256);
    if (!matches.length) throw Error('成品字节与该任务的回执不匹配');
    return {traceId,bytes,sha256,matchingReceipts:matches.length};
  } finally { await handle.close(); }
}

async function main(args) {
  if (args.length !== 3) throw Error('用法：node scripts/verify-project-delivery.cjs 审计.json 任务编号 成品文件');
  const [audit, traceId, file] = args;
  const rows = JSON.parse(await fs.readFile(audit,'utf8'));
  console.log(JSON.stringify(await verifyDelivery(rows,traceId,file),null,2));
}
module.exports = {verifyDelivery};
if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
