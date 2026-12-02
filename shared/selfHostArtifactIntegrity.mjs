import { createHash } from 'node:crypto';
import fs, { createReadStream, constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { Writable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { UpdateError } from './selfHostUpdateContract.mjs';

export async function measureArtifact(source, destination, limit) {
  const sha256 = createHash('sha256');
  const sha512 = createHash('sha512');
  let bytes = 0;
  await pipeline(source, new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > limit) return callback(new UpdateError('untrusted-metadata', 'Download exceeds signed size.'));
      sha256.update(chunk);
      sha512.update(chunk);
      callback(null, chunk);
    }
  }), destination ?? new Writable({ write(chunk, encoding, callback) { callback(); } }));
  return { bytes, sha256: sha256.digest('hex'), sha512: sha512.digest('hex') };
}

export function measureFile(file, limit = Number.MAX_SAFE_INTEGER) {
  return measureArtifact(createReadStream(file), null, limit);
}

export function assertArtifactIntegrity(actual, expected) {
  if (actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256 || actual.sha512 !== expected.sha512) {
    throw new UpdateError('untrusted-metadata', 'Downloaded package differs from the signed release.');
  }
}

export async function openRegularFile(file) {
  const expected = process.platform === 'win32' && !constants.O_NOFOLLOW ? await lstat(file, { bigint: true }) : null;
  if (expected && !expected.isFile()) throw new UpdateError('malformed-metadata', 'Expected a regular update file.');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = await handle.stat({ bigint: true });
    if (!actual.isFile() || expected && (actual.dev !== expected.dev || actual.ino !== expected.ino)) {
      throw new UpdateError('malformed-metadata', 'Expected a regular update file.');
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export function fileSha256Sync(file) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let size;
    while ((size = fs.readSync(fd, buffer, 0, buffer.length)) > 0) hash.update(buffer.subarray(0, size));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}
