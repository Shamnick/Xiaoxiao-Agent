'use strict';
const {createHash} = require('node:crypto');
const {generateAsset, resumeImage, pollVideo, cancelRemoteVideo, videoCancelUrl} = require('./generation');
const {mask} = require('./connection-intent');

function receiptState(row) {
  if (!row) return null;
  if (row.failed) return 'failed';
  if (row.canceled) return 'canceled';
  return row.remoteId || row.imagePath ? 'accepted' : 'unknown';
}

// The host supplies one local receipt slot per creation. No recovery branch can
// reach generateAsset. Existing video receipts have no kind field.
async function runMediaWorkflow(p, input, options, {read, write}) {
  const prior = read();
  const kind = input.kind;
  if (prior && (prior.kind || 'video') !== kind) throw Error('任务类型与原记录不一致');
  const connection = createHash('sha256').update(JSON.stringify([p.baseUrl,input.providerId,p.model])).digest('hex');
  try {
    if (input.resume === true || input.cancelRemote === true) {
      if (input.resume && input.cancelRemote) throw Error('不能同时恢复和取消任务');
      if (receiptState(prior) !== 'accepted') throw Error('没有可查询的原任务，请核对服务商记录');
      if (connection !== prior.connection) throw Error('原连接已更改，请先恢复原模型和地址');
      if (kind === 'image' && input.resume) return await resumeImage(p, prior.imagePath, options);
      if (kind !== 'video') throw Error('此任务不支持该操作');
      if (input.cancelRemote) {
        const canceled = await cancelRemoteVideo(p, prior.routes.cancelEndpoint, prior.remoteId, options);
        if (canceled) write({...prior, canceled:true});
        return {canceled};
      }
      return await pollVideo(p, prior.routes, prior.remoteId, options);
    }
    if (prior) throw Error('已有提交记录，请先核对原任务，避免重复计费');
    if (kind === 'image') {
      const record = {kind, connection};
      return await generateAsset(p, input, {
        ...options, onSubmit:() => write(record),
        onImageJob:route => {
          const url = new URL(route);
          // Query tokens can be used in memory, never persisted in the ledger.
          if (!url.search && url.pathname.length <= 1024 && /^[a-z\d/_.:~-]+$/i.test(url.pathname)
              && mask(url.pathname) === url.pathname && !(p.key && url.pathname.includes(p.key))) {
            write({...record, imagePath:url.pathname});
          }
        }
      });
    }
    if (kind !== 'video') return await generateAsset(p, input, options);
    const routes = {endpoint:input.endpoint, pollEndpoint:input.pollEndpoint, contentEndpoint:input.contentEndpoint, cancelEndpoint:input.cancelEndpoint};
    if (routes.cancelEndpoint) videoCancelUrl(p.baseUrl, routes.cancelEndpoint, 'validate');
    if (Object.values(routes).some(route => route && (typeof route !== 'string' || /[?#]/.test(route) || mask(route) !== route))) throw Error('请移除接口路径中的查询参数和密钥');
    const record = {connection, routes};
    return await generateAsset(p, input, {...options, onSubmit:() => write(record), onVideoId:remoteId => write({...record, remoteId})});
  } catch (error) {
    if (error.code === 'IMAGE_SUBMISSION_REJECTED') write(null);
    if (error.code === 'IMAGE_JOB_FAILED') write({kind, connection, failed:true});
    if (error.code === 'VIDEO_CANCELED') {
      const receipt = read();
      if (receipt?.remoteId) write({...receipt, canceled:true});
    }
    throw error;
  }
}
module.exports = {runMediaWorkflow, receiptState};
