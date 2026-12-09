'use strict';

const MAX_WORKFLOWS = 500;
const MAX_ATTEMPTS = 100;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const hash = /^[a-f\d]{64}$/i;
const states = new Set(['submitting', 'accepted', 'unknown', 'completed', 'failed', 'canceled']);

function rowsFor(store) {
  const rows = store.read('creative-workflows', []);
  if (!Array.isArray(rows)) throw Error('跨媒体创作账本格式无效');
  return rows;
}
function scopeKey(value) {
  if (typeof value !== 'string' || !/^(?:home|project:[a-f\d-]{36}|conversation:[a-f\d-]{36})$/i.test(value)) {
    throw Error('创作范围无效');
  }
  return value;
}
function safeWorkflow(row) {
  const { path:posterPath, ...poster } = row.poster;
  return { id:row.id, scope:row.scopeKey, brief:row.brief, poster, createdAt:row.createdAt, updatedAt:row.updatedAt };
}
function publicWorkflow(row) {
  const videoAttempts = row.videoAttempts || [];
  const latestVideo = videoAttempts.at(-1) || null;
  const videoCurrent = Boolean(latestVideo && latestVideo.posterHash === row.poster.sha256);
  const narrationReady = Boolean(videoCurrent && latestVideo.state === 'completed');
  const narrationAttempts = row.narrationAttempts || [];
  const latestNarration = narrationAttempts.at(-1) || null;
  return {
    ...safeWorkflow(row),
    video: { attempts:videoAttempts, latest:latestVideo, current:videoCurrent },
    narration: { attempts:narrationAttempts, latest:latestNarration, ready:narrationReady,
      current:Boolean(narrationReady && latestNarration?.state === 'completed' && latestNarration.videoRequestId === latestVideo.requestId && latestNarration.posterHash === row.poster.sha256) }
  };
}
function list(store, scope, brief) {
  const key = scopeKey(scope);
  if (typeof brief !== 'string' || !/^[a-z0-9_-]{1,40}$/i.test(brief)) throw Error('简报无效');
  return rowsFor(store).filter(row => row.scopeKey === key && row.brief === brief)
    .sort((a,b) => b.updatedAt - a.updatedAt).map(publicWorkflow);
}
function getRecord(store, id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw Error('跨媒体创作编号无效');
  const row = rowsFor(store).find(item => item.id === id);
  if (!row) throw Error('跨媒体创作不存在');
  return row;
}
function get(store, id) { return publicWorkflow(getRecord(store, id)); }
function acceptPoster(store, input) {
  const key = scopeKey(input.scopeKey);
  if (typeof input.brief !== 'string' || !/^[a-z0-9_-]{1,40}$/i.test(input.brief) ||
      typeof input.versionId !== 'string' || !input.versionId || input.versionId.length > 100) throw Error('海报版本无效');
  const poster = input.poster;
  if (!poster || typeof poster.path !== 'string' || !/^Creative\/[a-f\d-]{36}-[a-f\d]{64}\.png$/i.test(poster.path) ||
      !hash.test(poster.sha256) || !Number.isSafeInteger(poster.bytes) || poster.bytes < 24 ||
      !Number.isSafeInteger(poster.width) || poster.width < 1 || !Number.isSafeInteger(poster.height) || poster.height < 1 ||
      typeof poster.title !== 'string' || !poster.title.trim() || poster.title.length > 1000 ||
      typeof poster.body !== 'string' || poster.body.length > 1000 ||
      typeof poster.voice !== 'string' || !poster.voice.trim() || poster.voice.length > 1000 ||
      poster.versionId !== input.versionId ||
      !Number.isSafeInteger(poster.number) || poster.number < 0) throw Error('海报回执无效');
  const rows = rowsFor(store);
  let row = rows.find(item => item.scopeKey === key && item.brief === input.brief);
  const now = Date.now();
  if (row) {
    row.poster = { ...poster };
    row.updatedAt = now;
  } else {
    if (rows.length >= MAX_WORKFLOWS) throw Error('跨媒体创作账本已满，请先清理旧项目');
    row = { id:input.id, scopeKey:key, brief:input.brief, poster:{...poster},
      videoAttempts:[], narrationAttempts:[], createdAt:now, updatedAt:now };
    if (typeof row.id !== 'string' || !uuid.test(row.id)) throw Error('跨媒体创作编号无效');
    rows.push(row);
  }
  store.write('creative-workflows', rows);
  return publicWorkflow(row);
}
function updateStage(store, input) {
  if (!input || typeof input.workflowId !== 'string' || !uuid.test(input.workflowId) ||
      typeof input.requestId !== 'string' || !uuid.test(input.requestId) ||
      !['video','voiceover'].includes(input.stage) || !['begin','state'].includes(input.event)) throw Error('创作节点回执无效');
  const rows = structuredClone(rowsFor(store));
  const row = rows.find(item => item.id === input.workflowId);
  if (!row) throw Error('跨媒体创作不存在');
  const collection = input.stage === 'video' ? row.videoAttempts : row.narrationAttempts;
  const existing = collection.find(item => item.requestId === input.requestId);
  const now = Date.now();
  let attempt = existing;
  if (input.event === 'begin') {
    if (existing) {
      if (!input.resume || !['submitting','accepted','unknown'].includes(existing.state)) throw Error('该创作请求已记录，请勿重复提交');
      existing.updatedAt = now;
    } else {
      if (input.resume) throw Error('没有可恢复的原创作请求');
      if (input.stage === 'voiceover') {
        const video = row.videoAttempts.at(-1);
        if (!video || video.state !== 'completed' || video.posterHash !== row.poster.sha256) {
          throw Error('请先完成当前海报版本的视频，再生成旁白');
        }
      }
      if (collection.length >= MAX_ATTEMPTS) throw Error('此创作节点已达 100 次尝试');
      attempt = { requestId:input.requestId, state:'submitting', posterHash:row.poster.sha256,
        ...(input.stage === 'voiceover' && { videoRequestId:row.videoAttempts.at(-1).requestId }),
        ...(input.textHash && hash.test(input.textHash) && { textHash:input.textHash }),
        createdAt:now, updatedAt:now };
      collection.push(attempt);
    }
  } else {
    if (!existing || !states.has(input.state)) throw Error('创作节点状态无法关联原请求');
    if (existing.state === 'completed' && input.state !== 'completed') return publicWorkflow(row);
    if (input.state === 'completed' && !input.output && !existing.output) throw Error('缺少创作结果回执');
    existing.state = input.state;
    existing.updatedAt = now;
    if (input.output) {
      const { sha256, bytes, mimeType } = input.output;
      if (!hash.test(sha256 || '') || !Number.isSafeInteger(bytes) || bytes < 1 ||
          !(input.stage === 'video' ? mimeType === 'video/mp4' : ['audio/mpeg','audio/wav','audio/opus'].includes(mimeType))) throw Error('创作结果回执无效');
      existing.output = { sha256, bytes, mimeType };
    }
    if (typeof input.httpStatus === 'number' && Number.isInteger(input.httpStatus)) existing.httpStatus = input.httpStatus;
  }
  row.updatedAt = now;
  store.write('creative-workflows', rows);
  return publicWorkflow(row);
}

module.exports = { acceptPoster, get, getRecord, list, updateStage, publicWorkflow };
