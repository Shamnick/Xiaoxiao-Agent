'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { verifyFileEvidence } = require('../src/write-verification');
const { fileEvidence, commandEvidence, mediaEvidence, publicEvidence } = require('../src/delivery-evidence');
const sha = value => createHash('sha256').update(value).digest('hex');

test('readback evidence separates file presence from exact byte match', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xx-evidence-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'brief.md');
  const expected = Buffer.from('brief content');
  await fs.writeFile(target, expected);
  const matched = await verifyFileEvidence(target, { expectedBytes: expected.length, expectedHash: sha(expected) });
  assert.equal(matched.existence.status, 'present');
  assert.equal(matched.content.status, 'matched');
  assert.equal(matched.content.observedSha256, sha(expected));

  const replacement = Buffer.from('other content');
  await fs.writeFile(target, replacement);
  const mismatch = await verifyFileEvidence(target, { expectedBytes: expected.length, expectedHash: sha(expected) });
  assert.equal(mismatch.existence.status, 'present');
  assert.equal(mismatch.content.status, 'mismatch');
  assert.notEqual(mismatch.content.observedSha256, mismatch.content.expectedSha256);

  const missing = await verifyFileEvidence(path.join(root, 'missing.md'), { expectedBytes: expected.length, expectedHash: sha(expected) });
  assert.equal(missing.existence.status, 'missing');
  assert.equal(missing.content.status, 'unknown');
});

test('PDF byte verification does not claim PDF body verification without a decoder', () => {
  const proof = fileEvidence({
    existence: { status: 'present', bytes: 12 },
    content: { status: 'matched', expectedSha256: sha('pdf bytes'), observedSha256: sha('pdf bytes') }
  }, 'pdf');
  assert.equal(proof.existence.status, 'present');
  assert.equal(proof.content.status, 'matched');
  assert.deepEqual(proof.inspection, { kind: 'pdf_text', status: 'unknown', reason: 'decoder_unavailable' });
  assert.equal(publicEvidence(proof).inspection.status, 'unknown');
});

test('process exit evidence never marks a nonzero command as passed', () => {
  assert.equal(commandEvidence({ code: 0, signal: null }).behavior.status, 'passed');
  assert.equal(commandEvidence({ code: 9, signal: null }).behavior.status, 'failed');
  assert.equal(commandEvidence({ code: 0, signal: 'SIGTERM' }).behavior.status, 'failed');
  assert.notEqual(commandEvidence({ code: 0, signal: 'bad/path' }).behavior.status, 'passed');
  assert.equal(commandEvidence({}).behavior.status, 'unknown');
  assert.equal(commandEvidence({ code: 9, signal: null }).behavior.exitCode, 9);
});

test('media proof records decoded pixels or measured duration with explicit methods', () => {
  const image = mediaEvidence('image', { status: 'decoded', width: 2048, height: 1024 });
  assert.deepEqual(image.inspection, { kind: 'image_decode', status: 'decoded', method: 'chromium-image-decode', width: 2048, height: 1024 });
  const audio = mediaEvidence('audio', { status: 'measured', durationSeconds: 2.75 });
  assert.equal(audio.inspection.kind, 'audio_duration');
  assert.equal(audio.inspection.durationSeconds, 2.75);
  const safe = publicEvidence({ ...audio, path: '/private/file', prompt: 'secret', inspection: { ...audio.inspection, path: '/private/file' } });
  assert(!JSON.stringify(safe).includes('/private'));
  assert(!JSON.stringify(safe).includes('secret'));
});
