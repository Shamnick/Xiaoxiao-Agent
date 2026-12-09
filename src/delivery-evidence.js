(function () {
'use strict';

const HASH = /^[a-f0-9]{64}$/;
const SIGNAL = /^[A-Z0-9]{1,24}$/;

function fileEvidence(readback, extension = '') {
  const existence = readback?.existence;
  const content = readback?.content;
  const result = {
    version: 1,
    existence: {
      status: ['present', 'missing', 'unknown'].includes(existence?.status) ? existence.status : 'unknown',
      method: 'safe-readback',
      ...(Number.isSafeInteger(existence?.bytes) && existence.bytes >= 0 && { bytes: existence.bytes })
    },
    content: {
      status: ['matched', 'mismatch', 'unknown'].includes(content?.status) ? content.status : 'unknown',
      method: 'sha256-readback',
      ...(HASH.test(content?.expectedSha256 || '') && { expectedSha256: content.expectedSha256 }),
      ...(HASH.test(content?.observedSha256 || '') && { observedSha256: content.observedSha256 })
    },
    behavior: { status: 'not_run', method: 'not_applicable' }
  };
  if (String(extension).toLowerCase() === 'pdf') {
    result.inspection = { kind: 'pdf_text', status: 'unknown', reason: 'decoder_unavailable' };
  }
  return result;
}

function commandEvidence({ code, signal } = {}) {
  const validCode = Number.isSafeInteger(code) ? code : null;
  const validSignal = typeof signal === 'string' && SIGNAL.test(signal) ? signal : null;
  return {
    version: 1,
    existence: { status: 'not_applicable', method: 'process' },
    content: { status: 'not_applicable', method: 'process' },
    behavior: {
      status: validCode === 0 && signal == null ? 'passed' : validCode !== null || signal != null ? 'failed' : 'unknown',
      method: 'process-exit',
      ...(validCode !== null && { exitCode: validCode }),
      ...(validSignal && { signal: validSignal })
    }
  };
}

function mediaEvidence(kind, result = {}) {
  const allowed = kind === 'image' ? ['decoded', 'failed', 'unknown'] : kind === 'audio' ? ['measured', 'failed', 'unknown'] : ['measured', 'failed', 'unknown'];
  const status = allowed.includes(result.status) ? result.status : 'unknown';
  const output = {
    version: 1,
    existence: { status: 'present', method: 'decoded-response-bytes' },
    content: { status: 'received', method: 'media-response' },
    behavior: { status: 'not_run', method: 'not_applicable' },
    inspection: {
      kind: kind === 'image' ? 'image_decode' : kind === 'audio' ? 'audio_duration' : 'video_duration',
      status,
      method: kind === 'image' ? 'chromium-image-decode' : 'chromium-media-metadata',
      ...(Number.isSafeInteger(result.width) && result.width > 0 && { width: result.width }),
      ...(Number.isSafeInteger(result.height) && result.height > 0 && { height: result.height }),
      ...(Number.isFinite(result.durationSeconds) && result.durationSeconds > 0 && { durationSeconds: Number(result.durationSeconds.toFixed(3)) })
    }
  };
  return output;
}

function publicEvidence(evidence) {
  if (!evidence || evidence.version !== 1) return undefined;
  const status = (value, allowed) => allowed.includes(value) ? value : 'unknown';
  const out = {
    version: 1,
    existence: { status: status(evidence.existence?.status, ['present','missing','unknown','not_applicable']), method: ['safe-readback','decoded-response-bytes','process'].includes(evidence.existence?.method) ? evidence.existence.method : 'unknown', ...(Number.isSafeInteger(evidence.existence?.bytes) && evidence.existence.bytes >= 0 && {bytes:evidence.existence.bytes}) },
    content: { status: status(evidence.content?.status, ['matched','mismatch','unknown','received','not_applicable']), method: ['sha256-readback','media-response','process'].includes(evidence.content?.method) ? evidence.content.method : 'unknown', ...(HASH.test(evidence.content?.expectedSha256 || '') && {expectedSha256:evidence.content.expectedSha256}), ...(HASH.test(evidence.content?.observedSha256 || '') && {observedSha256:evidence.content.observedSha256}) },
    behavior: { status: status(evidence.behavior?.status, ['passed','failed','unknown','not_run','not_applicable']), method: ['process-exit','not_applicable','process'].includes(evidence.behavior?.method) ? evidence.behavior.method : 'unknown', ...(Number.isSafeInteger(evidence.behavior?.exitCode) && {exitCode:evidence.behavior.exitCode}), ...(typeof evidence.behavior?.signal === 'string' && SIGNAL.test(evidence.behavior.signal) && {signal:evidence.behavior.signal}) }
  };
  if (evidence.inspection) {
    const kind = ['pdf_text','image_decode','audio_duration','video_duration'].includes(evidence.inspection.kind) ? evidence.inspection.kind : 'unknown';
    const method = ['chromium-image-decode','chromium-media-metadata','unsupported'].includes(evidence.inspection.method) ? evidence.inspection.method : 'unsupported';
    const inspection = { kind, status:status(evidence.inspection.status,['matched','mismatch','unknown','decoded','measured','failed']), method };
    if (['decoder_unavailable','decode_failed'].includes(evidence.inspection.reason)) inspection.reason=evidence.inspection.reason;
    if (Number.isSafeInteger(evidence.inspection.width) && evidence.inspection.width>0) inspection.width=evidence.inspection.width;
    if (Number.isSafeInteger(evidence.inspection.height) && evidence.inspection.height>0) inspection.height=evidence.inspection.height;
    if (Number.isFinite(evidence.inspection.durationSeconds) && evidence.inspection.durationSeconds>0) inspection.durationSeconds=Number(evidence.inspection.durationSeconds.toFixed(3));
    out.inspection=inspection;
  }
  return out;
}

const api = { fileEvidence, commandEvidence, mediaEvidence, publicEvidence };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else globalThis.XiaoxiaoDeliveryEvidence = api;
})();
