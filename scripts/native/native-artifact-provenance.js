'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const BUILD_INFO_SCHEMA_VERSION = 1;

const SENDER_HOST_BASE_INPUTS = Object.freeze([
  'scripts/runtime/windowsPath.js',
  'scripts/runtime/windows-path.sh',
  'mediasoup-sender-utility-process.js',
  'js/utils/KeyframeRecoveryTracker.js',
  'js/utils/NativeCaptureRetirement.js',
  'js/utils/BoundaryValidators.js',
  'js/utils/LinuxPortalScreenCastSession.js',
  'js/utils/NativeSenderInputDiagnosticContract.js',
  'js/utils/NativeSenderProducerContract.js',
  'js/utils/CaptureEncoderTopologyContract.js',
  'shared/mediaOperationRefusalContract.mjs',
  'shared/captureEncoderCadenceContract.mjs',
  'shared/idFamilyContract.mjs',
  'shared/e2eeRecoveryBinaryContract.mjs',
  'js/capture/ScreenShareEncodingConfig.js',
  'scripts/release/build-native-sender-exe.js',
  'scripts/release/prepare-client-resources.js',
  'scripts/release/client-resource-selection.js',
  'scripts/release/client-platform-manifest.js',
  'shared/clientInstallIdentity.js',
  'js/utils/NativeSenderRuntimeResolver.js',
  'package.json',
  'package-lock.json',
]);

const PROJECTED_PACKAGE_INPUTS = Object.freeze({
  'package.json': 'config/native-sender-package.scripts-free.json',
});

const COMMON_WINDOWS_NATIVE_INPUTS = Object.freeze([
  'scripts/runtime/windowsPath.js',
  'scripts/runtime/windows-path.sh',
  'native/native-dependency-manifest.json',
  'native/shared_abi'
]);

const PLATFORM_GRAPHS = Object.freeze({
  win32: Object.freeze({
    captureAddon: Object.freeze({
      inputs: Object.freeze(['captureExtensionBuild', ...COMMON_WINDOWS_NATIVE_INPUTS]),
      toolchainKeys: Object.freeze(['dependencyAggregate', 'fxcSha256', 'nodeAddonApi', 'nodeGyp', 'nodeRuntime', 'platformToolset', 'vcToolsVersion', 'windowsSdkVersion'])
    }),
    senderAddon: Object.freeze({
      inputs: Object.freeze(['native/mediasoup_sender', 'captureExtensionBuild/debug_log.cpp', 'captureExtensionBuild/debug_log.h', ...COMMON_WINDOWS_NATIVE_INPUTS]),
      toolchainKeys: Object.freeze(['cmake', 'dependencyAggregate', 'electronHeaders', 'libwebrtcCommit', 'nodeAddonApi', 'platformToolset', 'vcToolsVersion', 'windowsSdkVersion'])
    }),
    senderHost: Object.freeze({
      inputs: SENDER_HOST_BASE_INPUTS,
      toolchainKeys: Object.freeze(['esbuild', 'nodeRuntime', 'postject'])
    }),
    nativeDependencies: Object.freeze({
      inputs: Object.freeze(['native/native-dependency-manifest.json']),
      toolchainKeys: Object.freeze([])
    }),
    shaders: Object.freeze({
      inputs: Object.freeze(['captureExtensionBuild/BGRAtoNV12.hlsl', 'captureExtensionBuild/build-addon.js', 'captureExtensionBuild/binding.gyp']),
      toolchainKeys: Object.freeze(['fxcSha256', 'windowsSdkVersion'])
    })
  }),
  linux: Object.freeze({
    captureAddon: Object.freeze({
      inputs: Object.freeze(['native/linux_media', 'native/shared_abi', 'native/native-dependency-manifest.json']),
      toolchainKeys: Object.freeze(['compiler', 'nodeAddonApi', 'nodeGyp', 'nodeRuntime'])
    }),
    senderAddon: Object.freeze({
      inputs: Object.freeze(['native/mediasoup_sender', 'native/shared_abi', 'native/native-dependency-manifest.json']),
      toolchainKeys: Object.freeze(['cmake', 'compiler', 'dependencyAggregate', 'libwebrtcCommit', 'nodeAddonApi'])
    }),
    senderHost: Object.freeze({ inputs: SENDER_HOST_BASE_INPUTS, toolchainKeys: Object.freeze(['nodeRuntime']) }),
    nativeDependencies: Object.freeze({ inputs: Object.freeze(['native/native-dependency-manifest.json']), toolchainKeys: Object.freeze([]) })
  })
});

function runGit(rootDir, args, options = {}) {
  return execFileSync('git', args, {
    cwd: rootDir,
    encoding: options.encoding === null ? null : 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}


function assertCommit(value, label) {
  if (!/^[a-f0-9]{40}$/u.test(value)) throw new Error(`${label} must be a complete lowercase commit`);
}


function repositoryAuthority(rootDir) {
  const commit = runGit(rootDir, ['rev-parse', 'HEAD']).trim();
  const status = runGit(rootDir, ['status', '--porcelain=v1', '--untracked-files=all']).trim();
  assertCommit(commit, 'repository commit');
  return { commit, clean: status === '' };
}

function assertCleanRepository(rootDir) {
  const authority = repositoryAuthority(rootDir);
  if (!authority.clean) throw new Error('repository is not clean');
  return authority.commit;
}

function treeInputRows(rootDir, commit, inputPaths) {
  assertCommit(commit, 'input commit');
  if (!Array.isArray(inputPaths) || inputPaths.some((entry) => typeof entry !== 'string' || entry === '' || path.isAbsolute(entry))) {
    throw new Error('input paths must be non-empty repository-relative strings');
  }
  if (inputPaths.length === 0) return [];
  const output = runGit(rootDir, ['ls-tree', '-r', '-z', '--full-tree', commit, '--', ...inputPaths], { encoding: null });
  const records = [];
  for (const entry of output.toString('utf8').split('\0')) {
    if (!entry) continue;
    const match = /^(\d+)\s+(blob)\s+([a-f0-9]{40})\t(.+)$/u.exec(entry);
    if (!match) throw new Error(`unsupported Git tree entry: ${entry}`);
    records.push({ mode: match[1], object: match[3], path: match[4] });
  }
  records.sort((left, right) => left.path.localeCompare(right.path));
  return projectInputRows(rootDir, records);
}

function listTrackedInputsAtCommit(rootDir, commit, inputPaths) {
  const records = treeInputRows(rootDir, commit, inputPaths);
  if (inputPaths.length > 0 && records.length === 0) throw new Error(`declared inputs match no tracked files at ${commit}: ${inputPaths.join(', ')}`);
  return records;
}

function indexInputRows(rootDir, inputPaths) {
  if (!Array.isArray(inputPaths) || inputPaths.some((entry) => typeof entry !== 'string' || entry === '' || path.isAbsolute(entry))) {
    throw new Error('input paths must be non-empty repository-relative strings');
  }
  if (inputPaths.length === 0) return [];
  const output = runGit(rootDir, ['ls-files', '--stage', '-z', '--', ...inputPaths], { encoding: null });
  const records = [];
  for (const entry of output.toString('utf8').split('\0')) {
    if (!entry) continue;
    const match = /^(\d{6}) ([a-f0-9]{40}) (\d)\t(.+)$/u.exec(entry);
    if (!match) throw new Error(`unsupported Git index entry: ${entry}`);
    if (match[3] !== '0') throw new Error(`unmerged Git index entry: ${match[4]}`);
    records.push({ mode: match[1], object: match[2], path: match[4] });
  }
  return projectInputRows(rootDir, records.sort((left, right) => left.path.localeCompare(right.path)));
}

function changedInputPaths(recorded, current) {
  const byPath = new Map(current.map((row) => [row.path, row]));
  return recorded.filter((row) => byPath.get(row.path)?.object !== row.object || byPath.get(row.path)?.mode !== row.mode).map((row) => row.path);
}

function readInputBlobs(rootDir, records) {
  const blobs = [];
  for (let chunkStart = 0; chunkStart < records.length; chunkStart += 64) {
    const chunk = records.slice(chunkStart, chunkStart + 64);
    const batch = spawnSync('git', ['cat-file', '--batch'], {
      cwd: rootDir,
      input: Buffer.from(`${chunk.map((record) => record.object).join('\n')}\n`),
      maxBuffer: 128 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    if (batch.status !== 0) throw new Error(`git cat-file --batch failed: ${batch.error?.message || String(batch.stderr || '').trim()}`);
    let offset = 0;
    for (const record of chunk) {
      const headerEnd = batch.stdout.indexOf(0x0a, offset);
      if (headerEnd < 0) throw new Error(`git cat-file returned a truncated header for ${record.path}`);
      const header = batch.stdout.subarray(offset, headerEnd).toString('utf8');
      if (/^[a-f0-9]{40} missing$/u.test(header)) throw new Error(`sender input object ${record.object} for ${record.path} is missing`);
      const match = /^([a-f0-9]{40}) blob (\d+)$/u.exec(header);
      if (!match || match[1] !== record.object) throw new Error(`git cat-file returned invalid identity for ${record.path}`);
      const size = Number(match[2]);
      const start = headerEnd + 1;
      const end = start + size;
      if (!Number.isSafeInteger(size) || batch.stdout[end] !== 0x0a) throw new Error(`git cat-file returned invalid bytes for ${record.path}`);
      blobs.push(batch.stdout.subarray(start, end));
      offset = end + 1;
    }
    if (offset !== batch.stdout.length) throw new Error('git cat-file returned unexpected trailing bytes');
  }
  return blobs;
}

function projectedPackageBytes(filePath, bytes) {
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); } catch (error) { throw new Error(`sender input ${filePath} is not a JSON object: ${error.message}`); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`sender input ${filePath} is not a JSON object`);
  delete value.scripts;
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function storeBlob(rootDir, bytes) {
  return execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: rootDir, input: bytes, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function projectInputRows(rootDir, records) {
  const projected = records.filter((record) => Object.hasOwn(PROJECTED_PACKAGE_INPUTS, record.path));
  const bytes = readInputBlobs(rootDir, projected);
  const objects = new Map(projected.map((record, index) => [record.path, storeBlob(rootDir, projectedPackageBytes(record.path, bytes[index]))]));
  return records.map((record) => (objects.has(record.path) ? { ...record, object: objects.get(record.path) } : record));
}

function digestInputRows(rootDir, records) {
  const hash = crypto.createHash('sha256');
  const blobs = readInputBlobs(rootDir, records);
  records.forEach((record, index) => {
    hash.update(`${record.mode}\0${record.path}\0${blobs[index].length}\0`, 'utf8');
    hash.update(blobs[index]);
  });
  return hash.digest('hex');
}

function digestTrackedInputsAtCommit(rootDir, commit, inputPaths) {
  const records = listTrackedInputsAtCommit(rootDir, commit, inputPaths);
  return { sha256: digestInputRows(rootDir, records), files: records.map(({ mode, path: filePath }) => ({ mode, path: filePath })) };
}

function graphDeclaration(platform, artifact, inputs) {
  const platformGraph = PLATFORM_GRAPHS[platform];
  if (!platformGraph) throw new Error(`unsupported native provenance platform: ${platform}`);
  const node = platformGraph[artifact];
  if (!node) throw new Error(`unsupported native provenance artifact: ${platform}.${artifact}`);
  const declaredInputs = inputs || node.inputs;
  return {
    platform,
    artifact,
    inputs: [...declaredInputs].sort(),
    toolchainKeys: [...node.toolchainKeys].sort()
  };
}

function createInputGraph({ rootDir, platform, artifact, commit, inputs }) {
  const declaration = graphDeclaration(platform, artifact, inputs);
  const digest = digestTrackedInputsAtCommit(rootDir, commit, declaration.inputs);
  return { ...declaration, files: digest.files, sha256: digest.sha256 };
}

function fileRecord(rootDir, filePath) {
  const resolved = path.resolve(rootDir, filePath);
  const relative = path.relative(rootDir, resolved).replace(/\\/gu, '/');
  if (relative.startsWith('../') || path.isAbsolute(relative)) throw new Error(`output escapes repository root: ${filePath}`);
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Error(`output is missing: ${relative}`);
  return { path: relative, size: stat.size, sha256: crypto.createHash('sha256').update(fs.readFileSync(resolved)).digest('hex') };
}

module.exports = {
  BUILD_INFO_SCHEMA_VERSION,
  SENDER_HOST_BASE_INPUTS,
  PLATFORM_GRAPHS,
  repositoryAuthority,
  assertCleanRepository,
  digestTrackedInputsAtCommit,
  createInputGraph,
  fileRecord
};
