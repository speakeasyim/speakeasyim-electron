'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { readNativeBinaryIdentity } = require('./client-resource-selection');
const { digestTrackedInputsAtCommit, repositoryAuthority } = require('../native/native-artifact-provenance');

const projectRoot = path.resolve(__dirname, '..', '..');

function stampDir(rootDir) {
  return path.join(rootDir, 'buildVersions', 'build-stamps');
}

function stampPath(rootDir, name) {
  return path.join(stampDir(rootDir), `${name}.json`);
}

/**
 * Content fingerprint for a build step. Returns null when any source path has
 * uncommitted changes (dirty state always rebuilds and clears the stamp, so a
 * later revert can never match outputs produced from unversioned source).
 */
function computeSourceFingerprint({ sourcePaths = [], extraKey = '', rootDir = projectRoot }) {
  const hash = crypto.createHash('sha256');
  hash.update(extraKey);

  if (sourcePaths.length > 0) {
    const authority = repositoryAuthority(rootDir);
    if (!authority.clean) return null;
    hash.update(digestTrackedInputsAtCommit(rootDir, authority.commit, sourcePaths).sha256);
  } else if (!extraKey) {
    throw new Error('Build cache requires sourcePaths or extraKey');
  }

  return hash.digest('hex');
}

function resolveOutputPath(rootDir, relativePath) {
  if (typeof relativePath !== 'string' || relativePath === '' || path.isAbsolute(relativePath)) {
    throw new Error(`Build cache output path must be relative: ${relativePath}`);
  }
  const outputPath = path.resolve(rootDir, relativePath);
  const relative = path.relative(rootDir, outputPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Build cache output escapes root: ${relativePath}`);
  }
  return { outputPath, relativePath: relative.replace(/\\/g, '/') };
}

function createOutputManifest({ outputPaths = [], outputFormat = null, rootDir = projectRoot }) {
  if (outputPaths.length === 0) {
    throw new Error('Build cache requires outputPaths');
  }
  return outputPaths.map((configuredPath) => {
    const { outputPath, relativePath } = resolveOutputPath(rootDir, configuredPath);
    const stat = fs.statSync(outputPath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) {
      throw new Error(`Build cache output is missing: ${relativePath}`);
    }
    if (outputFormat && ['.node', '.exe', '.dll'].includes(path.extname(outputPath).toLowerCase())) {
      const identity = readNativeBinaryIdentity(outputPath);
      if (identity.format !== outputFormat) {
        throw new Error(`Build cache output ${relativePath} is ${identity.format}, expected ${outputFormat}`);
      }
    }
    return Object.freeze({
      path: relativePath,
      size: stat.size,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(outputPath)).digest('hex')
    });
  });
}

function evaluateBuildCache({ name, sourcePaths, extraKey, outputPaths, outputFormat, rootDir = projectRoot }) {
  const recordedPath = stampPath(rootDir, name);
  const recorded = fs.existsSync(recordedPath) ? JSON.parse(fs.readFileSync(recordedPath, 'utf8')) : null;
  const stamp = recorded ? { recordedAt: recorded.recordedAt, fingerprint: recorded.fingerprint } : null;
  const fingerprint = computeSourceFingerprint({ sourcePaths, extraKey, rootDir });
  if (fingerprint === null) {
    fs.rmSync(recordedPath, { force: true });
    return { skip: false, fingerprint: null, stamp, reason: 'source has uncommitted changes' };
  }
  if (!recorded) return { skip: false, fingerprint, stamp, reason: 'no previous build recorded' };
  if (recorded.schemaVersion !== 1 || Number.isNaN(Date.parse(recorded.recordedAt))) {
    return { skip: false, fingerprint, stamp, reason: 'recorded stamp is not schema 1 with a recordedAt time' };
  }
  if (recorded.fingerprint !== fingerprint) return { skip: false, fingerprint, stamp, reason: 'source changed since last build' };
  let outputs;
  try {
    outputs = createOutputManifest({ outputPaths, outputFormat, rootDir });
  } catch (_error) {
    return { skip: false, fingerprint, stamp, reason: 'outputs missing, invalid, or changed' };
  }
  if (JSON.stringify(recorded.outputs) !== JSON.stringify(outputs)) {
    return { skip: false, fingerprint, stamp, reason: 'outputs missing, invalid, or changed' };
  }
  return { skip: true, fingerprint, stamp, reason: 'source unchanged and outputs verified' };
}

function recordBuildStamp({ name, fingerprint, outputPaths, outputFormat, rootDir = projectRoot }) {
  if (!fingerprint) {
    return;
  }
  const outputs = createOutputManifest({ outputPaths, outputFormat, rootDir });
  fs.mkdirSync(stampDir(rootDir), { recursive: true });
  fs.writeFileSync(
    stampPath(rootDir, name),
    `${JSON.stringify({ schemaVersion: 1, fingerprint, outputs, recordedAt: new Date().toISOString() }, null, 2)}\n`,
    'utf8'
  );
}

module.exports = {
  computeSourceFingerprint,
  createOutputManifest,
  evaluateBuildCache,
  recordBuildStamp
};
