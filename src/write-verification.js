'use strict';
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { createHash } = require('node:crypto');
const { readSnapshot } = require('./workspace-files');

async function verifyWrittenText(target, expected, verifyParent) {
  const bytes = Buffer.from(expected, 'utf8');
  const evidence = await verifyFileEvidence(target, { expectedBytes: bytes.length, expectedHash: hash(bytes) }, verifyParent);
  return evidence.existence.status === 'present' && evidence.content.status === 'matched' ? 'matched' : 'unconfirmed';
}

async function verifyWrittenDigest(target, { afterHash, bytesWritten }, verifyParent) {
  if (!Number.isSafeInteger(bytesWritten) || bytesWritten < 0 || !/^[a-f0-9]{64}$/.test(afterHash || '')) return 'unconfirmed';
  const evidence = await verifyFileEvidence(target, { expectedBytes: bytesWritten, expectedHash: afterHash }, verifyParent);
  return evidence.existence.status === 'present' && evidence.content.status === 'matched' ? 'matched' : 'unconfirmed';
}

function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

async function verifyFileEvidence(target, { expectedBytes, expectedHash } = {}, verifyParent) {
  const expected = Number.isSafeInteger(expectedBytes) && expectedBytes >= 0 && /^[a-f0-9]{64}$/.test(expectedHash || '');
  const unknown = () => ({
    existence: { status: 'unknown', method: 'safe-readback' },
    content: { status: 'unknown', method: 'sha256-readback', ...(expected && { expectedSha256: expectedHash }) }
  });
  try {
    await verifyParent?.();
    const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile()) return {
        existence: { status: 'present', method: 'safe-readback' },
        content: { status: 'mismatch', method: 'sha256-readback', ...(expected && { expectedSha256: expectedHash }) }
      };
      if (!expected) return {
        existence: { status: 'present', method: 'safe-readback', bytes: Number(before.size) },
        content: { status: 'unknown', method: 'sha256-readback' }
      };
      if (before.size !== BigInt(expectedBytes)) return {
        existence: { status: 'present', method: 'safe-readback', bytes: Number(before.size) },
        content: { status: 'mismatch', method: 'sha256-readback', expectedSha256: expectedHash }
      };
      const actual = await readSnapshot(handle, expectedBytes);
      await verifyParent?.();
      const after = await fs.lstat(target, { bigint: true });
      if (after.dev !== before.dev || after.ino !== before.ino || after.ctimeNs !== before.ctimeNs) return unknown();
      const observedHash = hash(actual);
      return {
        existence: { status: 'present', method: 'safe-readback', bytes: expectedBytes },
        content: {
          status: observedHash === expectedHash ? 'matched' : 'mismatch',
          method: 'sha256-readback', expectedSha256: expectedHash, observedSha256: observedHash
        }
      };
    } finally { await handle.close(); }
  } catch (error) {
    if (error?.code === 'ENOENT') return {
      existence: { status: 'missing', method: 'safe-readback' },
      content: { status: 'unknown', method: 'sha256-readback', ...(expected && { expectedSha256: expectedHash }) }
    };
    return unknown();
  }
}

module.exports = { verifyWrittenText, verifyWrittenDigest, verifyFileEvidence };
