import { writePackageUpdateProfile } from '../../../scripts/self-host/package-update-profile.mjs';
import fs from 'fs';
import os from 'os';
import path from 'path';
import windowsPath from '../../../scripts/runtime/windowsPath.js';
const { toWindowsPath, toWslPath } = windowsPath;
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { getBundledNodeRelativePath, normalizePackagedPlatform } from './bundledNodeRuntime.js';
import {
  ensureWindowsServiceWrapperExecutable,
  verifyWindowsServiceWrapperDigest,
  DEFAULT_WINSW_LICENSE_RELATIVE_PATH,
  DEFAULT_WINSW_RELATIVE_PATH
} from './windowsServiceWrapper.js';
import {
  ensureWindowsAcmeBundle,
  verifyWindowsAcmeExecutableDigest,
  stageWindowsAcmeBundle,
  DEFAULT_WINDOWS_ACME_RELATIVE_PATH,
  DEFAULT_WIN_ACME_RELATIVE_PATH
} from './windowsAcmeClient.js';

const SERVER_RUNTIME_FILES = Object.freeze([
  'auth.config.js',
  'auth.js',
  'config.js',
  'package-lock.json',
  'package.json',
  'server.js',
  'serverRuntime.js'
]);

const SERVER_RUNTIME_DIRECTORIES = Object.freeze([
  'better-auth_migrations',
  'lib',
  'migrations',
  'node_modules',
  'patches',
  'public',
  'routes',
  'scripts',
  'templates'
]);

const SELF_HOST_APP_DIRECTORIES = Object.freeze([
  ['installer', 'self-host'],
  ['scripts', 'self-host'],
  ['shared'],
  ['js'],
  ['stylesheets'],
  ['assets'],
  ['vendor'],
]);

const SELF_HOST_APP_FILES = Object.freeze([
  ['scripts', 'runtime', 'windowsPath.js'],
  ['index.html'],
  ['LICENSE'],
  ['THIRD_PARTY_NOTICES.md']
]);

const NODE_MODULE_COPY_EXCLUDES = Object.freeze([
  '.bin',
  '.vite',
  '.vite-temp'
]);
const DEFAULT_PACKAGE_MANIFEST_FILE = 'package-manifest.json';
const STAGE_OWNERSHIP_MARKER_FILE = '.speakeasy-self-host-stage';
const MIN_STAGE_PATH_SEGMENTS = 2;
const CRITICAL_PAYLOAD_FILES = Object.freeze([
  ['package.json'],
  ['installer', 'self-host', 'bootstrap-contract.json'],
  ['scripts', 'self-host', 'bootstrap-self-host.mjs'],
  ['scripts', 'self-host', 'bootstrap-self-host-win.ps1'],
  ['scripts', 'self-host', 'interactive-self-host-bootstrap.mjs'],
  ['scripts', 'self-host', 'launch-self-host-bootstrap-win.cmd'],
  ['scripts', 'self-host', 'run-self-host-server.mjs'],
  ['scripts', 'self-host', 'update-self-host-server.mjs'],
  ['js', 'updater', 'UpdateArtifactAuthenticity.js'],
  ['js', 'updater', 'WindowsCodeSignature.js'],
  ['shared', 'selfHostUpdateContract.mjs'],
  ['shared', 'selfHostArtifactIntegrity.mjs'],
  ['mediasoupServer', 'lib', 'selfHosted', 'serverUpdateService.js'],
  ['mediasoupServer', 'package.json'],
  ['mediasoupServer', 'package-lock.json'],
  ['mediasoupServer', 'server.js'],
  ['mediasoupServer', 'serverRuntime.js'],
  ['mediasoupServer', 'lib', 'runtimeConfig.js'],
  ['mediasoupServer', 'lib', 'runtimeTlsPathPolicy.js'],
  ['mediasoupServer', 'lib', 'selfHostedRuntimePaths.js'],
  ['mediasoupServer', 'lib', 'selfHostedBootstrap.js'],
  ['mediasoupServer', 'lib', 'selfHosted', 'acmeChallengeListener.js'],
  ['mediasoupServer', 'lib', 'selfHosted', 'tlsStartupPreflight.js'],
  ['mediasoupServer', 'lib', 'selfHosted', 'tlsSelection.js'],
  ['mediasoupServer', 'lib', 'selfHosted', 'packagedRuntime.js'],
  ['mediasoupServer', 'lib', 'selfHosted', 'automation.js'],
  ['mediasoupServer', 'lib', 'selfHosted', 'services.js'],
  ['mediasoupServer', 'lib', 'selfHosted', 'windowsServiceWrapper.js'],
  ['mediasoupServer', 'lib', 'selfHosted', 'windowsAcmeClient.js']
]);
const REQUIRED_SERVER_RUNTIME_MODULES = Object.freeze([
  '@achingbrain/nat-port-mapper',
  'better-auth',
  'better-sqlite3',
  'default-gateway',
  'fastify',
  'mediasoup',
  'sharp'
]);

function toIsoString(value = Date.now()) {
  return new Date(value).toISOString();
}

function ensureExists(filePath, description) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing required ${description}: ${filePath}`);
  }
}

function writeStageOwnershipMarker(stageRoot) {
  fs.writeFileSync(
    path.join(stageRoot, STAGE_OWNERSHIP_MARKER_FILE),
    `${JSON.stringify({ contractId: 'speakeasy-self-host-stage-root' }, null, 2)}\n`,
    'utf8'
  );
}

export function assertRemovableStageDirectory(stageRoot, repoRoot) {
  const resolved = path.resolve(stageRoot);
  const { root } = path.parse(resolved);
  const segments = path.relative(root, resolved).split(path.sep).filter(Boolean);
  if (segments.length < MIN_STAGE_PATH_SEGMENTS) {
    throw new Error(`Refusing to delete shallow staging root: ${resolved}`);
  }

  const repoRelative = path.relative(resolved, path.resolve(repoRoot));
  if (!repoRelative.startsWith('..') && !path.isAbsolute(repoRelative)) {
    throw new Error(`Refusing to delete a staging root that contains the repository: ${resolved}`);
  }

  if (!fs.existsSync(resolved)) {
    return;
  }

  if (fs.lstatSync(resolved).isSymbolicLink()) {
    throw new Error(`Refusing to delete a symlinked staging root: ${resolved}`);
  }

  const entries = fs.readdirSync(resolved);
  if (entries.length === 0) {
    return;
  }

  if (!fs.existsSync(path.join(resolved, STAGE_OWNERSHIP_MARKER_FILE))) {
    throw new Error(
      `Refusing to delete a directory this build did not stage (missing ${STAGE_OWNERSHIP_MARKER_FILE}): ${resolved}`
    );
  }
}

function removeOwnedStageDirectory(stageRoot, repoRoot) {
  assertRemovableStageDirectory(stageRoot, repoRoot);
  fs.rmSync(stageRoot, { recursive: true, force: true });
}

export function assertPathWithin(parentPath, childPath, description) {
  const relative = path.relative(path.resolve(parentPath), path.resolve(childPath));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`${description} must resolve inside ${parentPath}: ${childPath}`);
  }
}

function ensureExecutableMode(filePath) {
  const currentMode = fs.statSync(filePath).mode;
  fs.chmodSync(filePath, currentMode | 0o755);
}

function getServerRuntimeRoot(repoRoot, options = {}) {
  return path.resolve(options.serverRuntimeRoot || path.join(repoRoot, 'mediasoupServer'));
}

function getRequiredServerRuntimeModuleInfo(serverRuntimeRoot) {
  return REQUIRED_SERVER_RUNTIME_MODULES.map((moduleName) => ({
    name: moduleName,
    path: path.join(serverRuntimeRoot, 'node_modules', ...moduleName.split('/'))
  }));
}

export function getSelfHostedPayloadCopyPlan(repoRoot, options = {}) {
  const absoluteRepoRoot = path.resolve(repoRoot);
  const serverRuntimeRoot = getServerRuntimeRoot(absoluteRepoRoot, options);
  const plan = [];

  for (const sourceSegments of SELF_HOST_APP_DIRECTORIES) {
    plan.push({
      sourcePath: path.join(absoluteRepoRoot, ...sourceSegments),
      targetPath: path.join('app', ...sourceSegments),
      type: 'directory'
    });
  }

  for (const sourceSegments of SELF_HOST_APP_FILES) {
    plan.push({
      sourcePath: path.join(absoluteRepoRoot, ...sourceSegments),
      targetPath: path.join('app', ...sourceSegments),
      type: 'file'
    });
  }

  for (const fileName of SERVER_RUNTIME_FILES) {
    plan.push({
      sourcePath: path.join(serverRuntimeRoot, fileName),
      targetPath: path.join('app', 'mediasoupServer', fileName),
      type: 'file'
    });
  }

  for (const directoryName of SERVER_RUNTIME_DIRECTORIES) {
    plan.push({
      sourcePath: path.join(serverRuntimeRoot, directoryName),
      targetPath: path.join('app', 'mediasoupServer', directoryName),
      type: 'directory'
    });
  }

  return plan;
}

export function validateServerRuntimeSource(serverRuntimeRoot, existsSync = fs.existsSync) {
  const absoluteServerRuntimeRoot = path.resolve(serverRuntimeRoot);
  const requiredPaths = [
    {
      type: 'file',
      path: path.join(absoluteServerRuntimeRoot, 'package.json')
    },
    {
      type: 'file',
      path: path.join(absoluteServerRuntimeRoot, 'server.js')
    },
    {
      type: 'directory',
      path: path.join(absoluteServerRuntimeRoot, 'node_modules')
    },
    ...getRequiredServerRuntimeModuleInfo(absoluteServerRuntimeRoot).map((moduleInfo) => ({
      type: 'directory',
      path: moduleInfo.path
    }))
  ];

  const missingPaths = requiredPaths
    .filter((entry) => !existsSync(entry.path))
    .map((entry) => entry.path);

  return {
    serverRuntimeRoot: absoluteServerRuntimeRoot,
    requiredModules: getRequiredServerRuntimeModuleInfo(absoluteServerRuntimeRoot),
    missingPaths,
    valid: missingPaths.length === 0
  };
}

export function shouldCopyPayloadPath(relativePath, options = {}) {
  const normalized = String(relativePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) {
    return true;
  }

  if (/\.(test|spec)\.js$/iu.test(normalized)) {
    return false;
  }

  const excludes = options.nodeModules
    ? NODE_MODULE_COPY_EXCLUDES
    : [];

  const segments = normalized.split('/').filter(Boolean);
  return !segments.some((segment) => excludes.includes(segment));
}


export function shouldCopyPlanEntryPath(entry, sourcePath) {
  const relativePath = path.relative(entry.sourcePath, sourcePath);
  return shouldCopyPayloadPath(relativePath, { nodeModules: entry.targetPath.includes('node_modules') });
}

export function validateStagedPayloadLayout(stageRoot, platform = process.platform, existsSync = fs.existsSync) {
  const absoluteStageRoot = path.resolve(stageRoot);
  const requiredPaths = [
    path.join('app', 'installer', 'self-host', 'bootstrap-contract.json'),
    path.join('app', 'index.html'),
    path.join('app', 'LICENSE'),
    path.join('app', 'THIRD_PARTY_NOTICES.md'),
    path.join('app', 'shared', 'chatDtoContract.mjs'),
    path.join('app', 'js'),
    path.join('app', 'stylesheets'),
    path.join('app', 'assets'),
    path.join('app', 'scripts', 'self-host', 'bootstrap-self-host.mjs'),
    path.join('app', 'scripts', 'self-host', 'bootstrap-self-host-linux.sh'),
    path.join('app', 'scripts', 'self-host', 'bootstrap-self-host-win.ps1'),
    path.join('app', 'scripts', 'self-host', 'interactive-self-host-bootstrap.mjs'),
    path.join('app', 'scripts', 'self-host', 'launch-self-host-bootstrap-win.cmd'),
    path.join('app', 'scripts', 'self-host', 'run-self-host-server.mjs'),
    path.join('app', 'mediasoupServer', 'package.json'),
    path.join('app', 'mediasoupServer', 'server.js'),
    path.join('app', 'mediasoupServer', 'lib', 'runtimeConfig.js'),
    path.join('app', 'mediasoupServer', 'lib', 'runtimeTlsPathPolicy.js'),
    path.join('app', 'mediasoupServer', 'lib', 'selfHostedRuntimePaths.js'),
    path.join('app', 'mediasoupServer', 'lib', 'selfHostedBootstrap.js'),
    path.join('app', 'mediasoupServer', 'lib', 'selfHosted', 'tlsStartupPreflight.js'),
    path.join('app', 'mediasoupServer', 'patches', 'mediasoup-3.26.0-manifest.json'),
    path.join('app', 'mediasoupServer', 'patches', 'mediasoup-3.26.0-speakeasy.patch'),
    path.join('app', 'mediasoupServer', 'node_modules'),
    path.join('app', getBundledNodeRelativePath(platform))
  ];

  if (normalizePackagedPlatform(platform) === 'windows') {
    requiredPaths.push(path.join(
      'app', 'mediasoupServer', 'node_modules', 'mediasoup', 'worker', 'out', 'Release',
      'mediasoup-worker.exe'
    ));
    requiredPaths.push(path.join(
      'app', 'mediasoupServer', 'node_modules', 'mediasoup', 'worker', 'out', 'Release',
      'mediasoup-worker.exe.speakeasy-receipt.json'
    ));
    requiredPaths.push(path.join('app', DEFAULT_WINSW_RELATIVE_PATH));
    requiredPaths.push(path.join('app', DEFAULT_WINSW_LICENSE_RELATIVE_PATH));
    requiredPaths.push(path.join('app', 'installer', 'self-host', 'windows', 'THIRD_PARTY_NOTICES.md'));
    requiredPaths.push(path.join('app', DEFAULT_WINDOWS_ACME_RELATIVE_PATH));
  } else {
    requiredPaths.push(path.join(
      'app', 'mediasoupServer', 'node_modules', 'mediasoup', 'worker', 'out', 'Release',
      'mediasoup-worker'
    ));
    requiredPaths.push(path.join(
      'app', 'mediasoupServer', 'node_modules', 'mediasoup', 'worker', 'out', 'Release',
      'mediasoup-worker.speakeasy-receipt.json'
    ));
  }

  const missingPaths = requiredPaths
    .map((relativePath) => ({
      relativePath,
      absolutePath: path.join(absoluteStageRoot, relativePath)
    }))
    .filter((entry) => !existsSync(entry.absolutePath))
    .map((entry) => entry.relativePath);

  return {
    stageRoot: absoluteStageRoot,
    missingPaths,
    valid: missingPaths.length === 0
  };
}

function isWindowsHostPlatform(platform = process.platform) {
  return normalizePackagedPlatform(platform) === 'windows';
}

function getHostPathApi(platform = process.platform) {
  return isWindowsHostPlatform(platform) ? path.win32 : path.posix;
}

function isPathLikeCommand(command) {
  return /^[A-Za-z]:[\\/]/.test(command) || command.includes('/') || command.includes('\\');  
}

function normalizeHostCommand(command, platform = process.platform) {
  const trimmed = String(command || '').trim();
  if (!trimmed) {
    return null;
  }

  if (!isPathLikeCommand(trimmed)) {
    return trimmed;
  }

  return getHostPathApi(platform).normalize(trimmed);
}

export function resolveHostNpmCommand(options = {}) {
  const hostPlatform = options.hostPlatform || process.platform;
  const explicitCommand = normalizeHostCommand(
    options.npmCommand || options.env?.SELFHOST_NPM_COMMAND,
    hostPlatform
  );
  if (explicitCommand) {
    return explicitCommand;
  }

  const existsSync = options.existsSync || fs.existsSync;
  const pathApi = getHostPathApi(hostPlatform);
  const candidates = [];
  const addSiblingCandidates = (nodeExecutablePath) => {
    const normalizedNodePath = normalizeHostCommand(nodeExecutablePath, hostPlatform);
    if (!normalizedNodePath || !isPathLikeCommand(normalizedNodePath)) {
      return;
    }

    const nodeDirectory = pathApi.dirname(normalizedNodePath);
    if (isWindowsHostPlatform(hostPlatform)) {
      candidates.push(pathApi.join(nodeDirectory, 'npm.cmd'));
      candidates.push(pathApi.join(nodeDirectory, 'npm.exe'));
      candidates.push(pathApi.join(nodeDirectory, 'npm'));
      return;
    }

    candidates.push(pathApi.join(nodeDirectory, 'npm'));
  };

  addSiblingCandidates(options.execPath || process.execPath);
  addSiblingCandidates(options.nodeRuntimePath);

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return isWindowsHostPlatform(hostPlatform) ? 'npm.cmd' : 'npm';
}

function resolveBundledNodeSourcePath(options = {}) {
  const explicit = options.nodeRuntimePath || options.env?.SELFHOST_NODE_RUNTIME_PATH;
  if (explicit) {
    const resolved = path.resolve(String(explicit));
    ensureExists(resolved, 'bundled Node runtime');
    return resolved;
  }

  const currentPlatform = normalizePackagedPlatform(process.platform);
  const targetPlatform = normalizePackagedPlatform(options.platform);
  if (currentPlatform === targetPlatform && process.execPath) {
    return path.resolve(process.execPath);
  }

  const expectedName = targetPlatform === 'windows' ? 'node.exe' : 'node';
  throw new Error(
    `Bundled Node runtime required for ${targetPlatform} staging. Pass --node-runtime=/path/to/${expectedName}.`
  );
}

function quoteWindowsCmdArg(value) {
  return `"${String(value ?? '').replace(/"/g, '\\"')}"`;
}

function windowsPathExists(value) {
  const windowsPath = toWindowsPath(value);
  return fs.existsSync(process.platform === 'win32' ? windowsPath : toWslPath(windowsPath));
}

function resolveWindowsNpmCommand(options = {}) {
  const explicit = options.windowsNpmCommand || options.env?.SELFHOST_WINDOWS_NPM_COMMAND;
  if (explicit) {
    return toWindowsPath(explicit);
  }

  const candidates = [];
  const addNodeSiblingCandidates = (nodeExecutablePath) => {
    if (!nodeExecutablePath) {
      return;
    }
    const windowsNodePath = toWindowsPath(nodeExecutablePath);
    const nodeDirectory = path.win32.dirname(windowsNodePath);
    candidates.push(path.win32.join(nodeDirectory, 'npm.cmd'));
    candidates.push(path.win32.join(nodeDirectory, 'npm.exe'));
  };

  addNodeSiblingCandidates(options.nodeRuntimePath);
  addNodeSiblingCandidates(process.platform === 'win32' ? process.execPath : null);

  for (const candidate of candidates) {
    if (windowsPathExists(candidate)) {
      return candidate;
    }
  }

  return 'npm.cmd';
}

function copyPlanEntry(entry, stageRoot) {
  assertPathWithin(
    stageRoot,
    path.join(stageRoot, entry.targetPath),
    'staged payload target'
  );
  const absoluteTargetPath = path.join(stageRoot, entry.targetPath);

  if (entry.type === 'file') {
    ensureExists(entry.sourcePath, 'payload source file');
    fs.mkdirSync(path.dirname(absoluteTargetPath), { recursive: true });
    fs.copyFileSync(entry.sourcePath, absoluteTargetPath);
    return;
  }

  ensureExists(entry.sourcePath, 'payload source directory');
  fs.mkdirSync(path.dirname(absoluteTargetPath), { recursive: true });
  fs.cpSync(entry.sourcePath, absoluteTargetPath, {
    recursive: true,
    force: true,
    filter: (sourcePath) => shouldCopyPlanEntryPath(entry, sourcePath)
  });
}

function emitStageProgress(options, payload) {
  if (typeof options.onProgress === 'function') {
    options.onProgress(payload);
  }
}

function readStageManifest(manifestPath) {
  if (!fs.existsSync(manifestPath)) {
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return null;
  }
}

function getFileFingerprint(filePath, existsSync = fs.existsSync, statSync = fs.statSync) {
  if (!existsSync(filePath)) {
    return null;
  }

  const stats = statSync(filePath);
  if (!stats.isFile()) {
    return null;
  }

  return {
    size: stats.size,
    mtimeMs: Math.trunc(stats.mtimeMs)
  };
}

function hashFile(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function getCriticalPayloadFileEntries(repoRoot, installRoot, options = {}) {
  const serverRuntimeRoot = getServerRuntimeRoot(repoRoot, options);
  const entries = [];

  for (const segments of CRITICAL_PAYLOAD_FILES) {
    const relativePath = path.join(...segments);
    const sourcePath = segments[0] === 'mediasoupServer'
      ? path.join(serverRuntimeRoot, ...segments.slice(1))
      : path.join(repoRoot, ...segments);
    const targetRelativePath = segments[0] === 'package.json'
      ? null
      : path.join('app', relativePath);
    entries.push({
      relativePath,
      sourcePath,
      targetRelativePath,
      targetPath: targetRelativePath ? path.join(installRoot, targetRelativePath) : null
    });
  }

  return entries;
}

function buildFileHashRecord(filePath) {
  ensureExists(filePath, 'critical payload file');
  const stats = fs.statSync(filePath);
  if (!stats.isFile()) {
    throw new Error(`Critical payload path is not a file: ${filePath}`);
  }

  return {
    sha256: hashFile(filePath),
    size: stats.size,
    mtimeMs: Math.trunc(stats.mtimeMs)
  };
}

export function buildCriticalPayloadFingerprint(repoRoot, installRoot, options = {}) {
  const entries = getCriticalPayloadFileEntries(path.resolve(repoRoot), path.resolve(installRoot), options);
  return {
    schemaVersion: 1,
    algorithm: 'sha256',
    files: entries.map((entry) => {
      const source = buildFileHashRecord(entry.sourcePath);
      const staged = entry.targetPath && fs.existsSync(entry.targetPath)
        ? buildFileHashRecord(entry.targetPath)
        : null;
      return {
        relativePath: entry.relativePath,
        sourcePath: entry.sourcePath,
        targetRelativePath: entry.targetRelativePath,
        targetPath: entry.targetPath,
        source,
        staged
      };
    })
  };
}

function validateHashRecord(expected, actual) {
  return Boolean(expected && actual) &&
    expected.sha256 === actual.sha256 &&
    expected.size === actual.size;
}

export function validateCriticalPayloadFingerprint(manifest, options = {}) {
  const repoRoot = path.resolve(options.repoRoot || manifest?.repoRoot || process.cwd());  
  const installRoot = path.resolve(options.installRoot || manifest?.installRoot || '');  
  const serverRuntimeRoot = path.resolve(options.serverRuntimeRoot || manifest?.serverRuntimeRoot || getServerRuntimeRoot(repoRoot));  
  const fingerprint = manifest?.criticalPayloadFingerprint;
  const errors = [];

  if (!fingerprint || !Array.isArray(fingerprint.files)) {
    errors.push('package manifest is missing criticalPayloadFingerprint.files');
    return {
      valid: false,
      errors
    };
  }

  const manifestFiles = new Map(fingerprint.files.map((entry) => [entry.relativePath, entry]));
  for (const expectedEntry of getCriticalPayloadFileEntries(repoRoot, installRoot, { serverRuntimeRoot })) {
    const manifestEntry = manifestFiles.get(expectedEntry.relativePath);
    if (!manifestEntry) {
      errors.push(`critical payload manifest is missing ${expectedEntry.relativePath}`);
      continue;
    }

    if (!fs.existsSync(expectedEntry.sourcePath)) {
      errors.push(`critical source file is missing: ${expectedEntry.relativePath}`);
      continue;
    }

    const currentSource = buildFileHashRecord(expectedEntry.sourcePath);
    if (!validateHashRecord(manifestEntry.source, currentSource)) {
      errors.push(`critical source file changed after staging: ${expectedEntry.relativePath}`);
    }

    if (!expectedEntry.targetPath) {
      continue;
    }

    if (!fs.existsSync(expectedEntry.targetPath)) {
      errors.push(`critical staged file is missing: ${expectedEntry.targetRelativePath}`);
      continue;
    }

    const currentStaged = buildFileHashRecord(expectedEntry.targetPath);
    if (!validateHashRecord(manifestEntry.staged, currentStaged)) {
      errors.push(`critical staged file changed after manifest write: ${expectedEntry.targetRelativePath}`);
    }

    if (!validateHashRecord(currentSource, currentStaged)) {
      errors.push(`critical staged file does not match source: ${expectedEntry.targetRelativePath}`);
    }
  }

  return {
    valid: errors.length === 0,
    errors
  };
}

export function assertCriticalPayloadFingerprint(manifest, options = {}) {
  const validation = validateCriticalPayloadFingerprint(manifest, options);
  if (!validation.valid) {
    throw new Error(`Staged payload fingerprint validation failed: ${validation.errors.join('; ')}`);
  }
  return validation;
}

function fileFingerprintsEqual(left, right) {
  if (!left || !right) {
    return false;
  }

  return left.size === right.size && left.mtimeMs === right.mtimeMs;
}

function buildServerRuntimeDependenciesFingerprint(serverRuntimeRoot) {
  return {
    packageJson: getFileFingerprint(path.join(serverRuntimeRoot, 'package.json')),
    packageLockJson: getFileFingerprint(path.join(serverRuntimeRoot, 'package-lock.json'))
  };
}

function canReuseExistingInstallRoot({ installRoot, platform, manifestPath }) {
  if (!fs.existsSync(installRoot)) {
    return {
      reusable: false,
      manifest: null
    };
  }

  const manifest = readStageManifest(manifestPath);
  if (!manifest) {
    return {
      reusable: false,
      manifest: null
    };
  }

  if (manifest.platform !== platform) {
    return {
      reusable: false,
      manifest
    };
  }

  if (path.resolve(manifest.installRoot || '') !== path.resolve(installRoot)) {
    return {
      reusable: false,
      manifest
    };
  }

  const validation = validateStagedPayloadLayout(installRoot, platform);
  return {
    reusable: validation.valid,
    manifest,
    validation
  };
}

function shouldReuseStagedNodeModules(entry, installRoot, serverRuntimeRoot, existingManifest, dependencyFingerprint) {
  if (entry.type !== 'directory' || entry.targetPath !== path.join('app', 'mediasoupServer', 'node_modules')) {
    return false;
  }

  if (!existingManifest?.serverRuntimeDependenciesFingerprint) {
    return false;
  }

  const targetPath = path.join(installRoot, entry.targetPath);
  if (!fs.existsSync(targetPath)) {
    return false;
  }

  const existingFingerprint = existingManifest.serverRuntimeDependenciesFingerprint;
  return fileFingerprintsEqual(existingFingerprint.packageJson, dependencyFingerprint.packageJson) &&
    fileFingerprintsEqual(existingFingerprint.packageLockJson, dependencyFingerprint.packageLockJson);
}

function isServerNodeModulesEntry(entry) {
  return entry.type === 'directory' && entry.targetPath === path.join('app', 'mediasoupServer', 'node_modules');
}

function shouldReuseCopiedFile(entry, installRoot) {
  if (entry.type !== 'file') {
    return false;
  }

  const targetPath = path.join(installRoot, entry.targetPath);
  return fileFingerprintsEqual(
    getFileFingerprint(entry.sourcePath),
    getFileFingerprint(targetPath)
  );
}

function pruneStagedServerDependencies(installRoot, options = {}) {
  execFileSync(resolveHostNpmCommand(options), ['prune', '--omit=dev'], {
    cwd: path.join(installRoot, 'app', 'mediasoupServer'),
    stdio: 'pipe',
    shell: isWindowsHostPlatform(options.hostPlatform || process.platform)
  });
}

function removeStagedServerBinShims(installRoot) {
  const binShimsPath = path.join(installRoot, 'app', 'mediasoupServer', 'node_modules', '.bin');
  assertPathWithin(installRoot, binShimsPath, 'staged server bin shims');
  fs.rmSync(binShimsPath, {
    recursive: true,
    force: true
  });
}

function resolveWindowsLocalTempRoot() {
  if (process.platform === 'win32') {
    return os.tmpdir();
  }
  const windowsTempRoot = execFileSync('/mnt/c/Windows/System32/cmd.exe', ['/d', '/c', 'echo %TEMP%'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
  if (!/^[A-Za-z]:\\/u.test(windowsTempRoot)) {
    throw new Error(`Windows TEMP must be a drive-local path: ${windowsTempRoot}`);
  }
  return windowsTempRoot;
}

function installStagedWindowsServerDependencies(installRoot, options = {}) {
  const serverRoot = path.join(installRoot, 'app', 'mediasoupServer');
  const stagedNodeModulesPath = path.join(serverRoot, 'node_modules');
  assertPathWithin(installRoot, stagedNodeModulesPath, 'windows dependency install root');
  const npmCommand = resolveWindowsNpmCommand(options);
  const windowsTempRoot = resolveWindowsLocalTempRoot();
  const localTempRoot = process.platform === 'win32' ? windowsTempRoot : toWslPath(windowsTempRoot);
  const workRoot = fs.mkdtempSync(path.join(localTempRoot, 'speakeasy-self-host-deps-'));
  assertPathWithin(localTempRoot, workRoot, 'windows dependency work root');
  const windowsWorkRoot = path.win32.join(windowsTempRoot, path.basename(workRoot));
  const cmdExecutable = process.platform === 'win32'
    ? 'cmd.exe'
    : '/mnt/c/Windows/System32/cmd.exe';
  const scriptContents = [
    '@echo off',
    'setlocal',
    `cd /d ${quoteWindowsCmdArg(windowsWorkRoot)}`,
    `${quoteWindowsCmdArg(npmCommand)} ci --omit=dev`,
    ''
  ].join('\r\n');

  try {
    fs.cpSync(serverRoot, workRoot, {
      recursive: true,
      filter: (sourcePath) => sourcePath !== stagedNodeModulesPath
    });
    fs.writeFileSync(path.join(workRoot, 'install-windows-dependencies.cmd'), scriptContents, 'utf8');
    execFileSync(cmdExecutable, ['/d', '/c', path.win32.join(windowsWorkRoot, 'install-windows-dependencies.cmd')], {
      stdio: 'pipe'
    });
    fs.rmSync(stagedNodeModulesPath, { recursive: true, force: true });
    fs.cpSync(path.join(workRoot, 'node_modules'), stagedNodeModulesPath, { recursive: true });
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
}

export function verifyStagedWindowsServiceWrapper(installRoot) {
  return verifyWindowsServiceWrapperDigest(path.join(installRoot, 'app', DEFAULT_WINSW_RELATIVE_PATH), 'staged');
}

export function stageSelfHostedPayload(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || process.cwd());
  const platform = normalizePackagedPlatform(options.platform);
  const serverRuntimeRoot = getServerRuntimeRoot(repoRoot, options);
  const outputRoot = path.resolve(
    options.outputRoot || path.join(repoRoot, 'build', 'self-host', platform)
  );
  const installRoot = path.resolve(
    options.installRoot || path.join(outputRoot, 'install-root')
  );
  const manifestPath = path.join(outputRoot, DEFAULT_PACKAGE_MANIFEST_FILE);
  const sourceValidation = validateServerRuntimeSource(serverRuntimeRoot);
  if (!sourceValidation.valid) {
    throw new Error(
      `Server runtime source is incomplete: ${sourceValidation.missingPaths.join(', ')}`
    );
  }
  const plan = options.plan || getSelfHostedPayloadCopyPlan(repoRoot, {
    serverRuntimeRoot
  });
  const bundledNodeSourcePath = resolveBundledNodeSourcePath({
    platform,
    nodeRuntimePath: options.nodeRuntimePath,
    env: options.env || process.env
  });
  const windowsServiceWrapper = platform === 'windows'
    ? ensureWindowsServiceWrapperExecutable({
      repoRoot,
      wrapperPath: options.windowsServiceWrapperPath,
      env: options.env || process.env
    })
    : null;
  const windowsAcmeClient = platform === 'windows'
    ? ensureWindowsAcmeBundle({
      repoRoot,
      clientPath: options.windowsAcmeClientDir || options.windowsAcmeExecutablePath,
      env: options.env || process.env
    })
    : null;
  const bundledNodeRelativePath = getBundledNodeRelativePath(platform);
  const bundledNodeTargetPath = path.join(installRoot, 'app', bundledNodeRelativePath);
  const dependencyFingerprint = buildServerRuntimeDependenciesFingerprint(serverRuntimeRoot);
  const existingStage = canReuseExistingInstallRoot({
    installRoot,
    platform,
    manifestPath
  });
  const cleanStagedPayload = options.cleanStagedPayload ?? platform === 'windows';

  if (cleanStagedPayload) {
    emitStageProgress(options, {
      action: 'reset-staged-payload',
      installRoot,
      manifestPath
    });
    removeOwnedStageDirectory(installRoot, repoRoot);
    fs.rmSync(manifestPath, { force: true });
  } else if (!existingStage.reusable) {
    emitStageProgress(options, {
      action: 'reset-install-root',
      installRoot
    });
    removeOwnedStageDirectory(installRoot, repoRoot);
  } else {
    if (platform === 'windows') {
      verifyWindowsAcmeExecutableDigest(path.join(installRoot, 'app', DEFAULT_WINDOWS_ACME_RELATIVE_PATH));
    }
    emitStageProgress(options, {
      action: 'reuse-install-root',
      installRoot
    });
  }
  fs.mkdirSync(installRoot, { recursive: true });
  writeStageOwnershipMarker(installRoot);

  for (const entry of plan) {
    const absoluteTargetPath = path.join(installRoot, entry.targetPath);
    assertPathWithin(installRoot, absoluteTargetPath, 'staged payload target');

    if (platform === 'windows' && isServerNodeModulesEntry(entry)) {
      emitStageProgress(options, {
        action: 'skip-entry',
        reason: 'target-platform-dependencies-installed-with-windows-npm',
        targetPath: entry.targetPath
      });
      continue;
    }

    if (shouldReuseStagedNodeModules(
      entry,
      installRoot,
      serverRuntimeRoot,
      existingStage.manifest,
      dependencyFingerprint
    )) {
      emitStageProgress(options, {
        action: 'skip-entry',
        reason: 'dependencies-unchanged',
        targetPath: entry.targetPath
      });
      continue;
    }

    if (shouldReuseCopiedFile(entry, installRoot)) {
      emitStageProgress(options, {
        action: 'skip-entry',
        reason: 'source-unchanged',
        targetPath: entry.targetPath
      });
      continue;
    }

    if (entry.type === 'directory' && fs.existsSync(absoluteTargetPath)) {
      fs.rmSync(absoluteTargetPath, { recursive: true, force: true });
    }

    emitStageProgress(options, {
      action: 'copy-entry',
      targetPath: entry.targetPath
    });
    copyPlanEntry(entry, installRoot);
  }

  if (platform === 'windows') {
    installStagedWindowsServerDependencies(installRoot, {
      ...options,
      nodeRuntimePath: bundledNodeSourcePath
    });
  } else if (options.pruneDependencies) {
    pruneStagedServerDependencies(installRoot, options);
  }
  if (platform === 'windows') {
    removeStagedServerBinShims(installRoot);
  }

  fs.mkdirSync(path.dirname(bundledNodeTargetPath), { recursive: true });
  fs.copyFileSync(bundledNodeSourcePath, bundledNodeTargetPath);
  if (windowsServiceWrapper) {
    const serviceWrapperTargetPath = path.join(installRoot, 'app', windowsServiceWrapper.relativePath);
    fs.mkdirSync(path.dirname(serviceWrapperTargetPath), { recursive: true });
    fs.copyFileSync(windowsServiceWrapper.sourcePath, serviceWrapperTargetPath);
    verifyStagedWindowsServiceWrapper(installRoot);
    fs.copyFileSync(
      windowsServiceWrapper.licenseSourcePath,
      path.join(installRoot, 'app', windowsServiceWrapper.licenseRelativePath)
    );
  }
  if (windowsAcmeClient) {
    stageWindowsAcmeBundle(windowsAcmeClient, path.join(installRoot, 'app'));
  }
  if (platform !== 'windows') {
    ensureExecutableMode(bundledNodeTargetPath);
    const linuxWrapperPath = path.join(
      installRoot,
      'app',
      'scripts',
      'self-host',
      'bootstrap-self-host-linux.sh'
    );
    if (fs.existsSync(linuxWrapperPath)) {
      ensureExecutableMode(linuxWrapperPath);
    }
  }

  const validation = validateStagedPayloadLayout(installRoot, platform);
  if (!validation.valid) {
    throw new Error(
      `Staged payload layout is incomplete: ${validation.missingPaths.join(', ')}`
    );
  }

  if (options.updateProfile) writePackageUpdateProfile(path.join(installRoot, 'app'), options.updateProfile);
  const manifest = {
    ...options.updateProfile,
    schemaVersion: 1,
    contractId: 'speakeasy-self-host-package-manifest',
    generatedAt: toIsoString(options.now),
    platform,
    repoRoot,
    serverRuntimeRoot,
    outputRoot,
    installRoot,
    appRoot: path.join(installRoot, 'app'),
    nodeRuntime: {
      sourcePath: bundledNodeSourcePath,
      relativePath: bundledNodeRelativePath,
      targetPath: bundledNodeTargetPath
    },
    windowsServiceWrapper: windowsServiceWrapper
      ? {
        sourcePath: windowsServiceWrapper.sourcePath,
        relativePath: windowsServiceWrapper.relativePath,
        targetPath: path.join(installRoot, 'app', windowsServiceWrapper.relativePath),
        version: windowsServiceWrapper.version,
        source: windowsServiceWrapper.source,
        sha256: windowsServiceWrapper.sha256,
        downloadUrl: windowsServiceWrapper.downloadUrl,
        licenseRelativePath: windowsServiceWrapper.licenseRelativePath,
        licenseTargetPath: path.join(installRoot, 'app', windowsServiceWrapper.licenseRelativePath)
      }
      : null,
    windowsAcmeClient: windowsAcmeClient
      ? {
        sourceRoot: windowsAcmeClient.sourceRoot,
        sourceExecutablePath: windowsAcmeClient.executablePath,
        relativePath: windowsAcmeClient.relativePath,
        executableRelativePath: windowsAcmeClient.executableRelativePath,
        targetPath: path.join(installRoot, 'app', windowsAcmeClient.relativePath),
        version: windowsAcmeClient.version,
        downloadUrl: windowsAcmeClient.downloadUrl,
        assetName: windowsAcmeClient.assetName
      }
      : null,
    copiedEntries: plan.map((entry) => ({
      type: entry.type,
      sourcePath: entry.sourcePath,
      targetPath: path.join(installRoot, entry.targetPath)
    })),
    serverRuntimeDependenciesFingerprint: dependencyFingerprint,
    criticalPayloadFingerprint: buildCriticalPayloadFingerprint(repoRoot, installRoot, {
      serverRuntimeRoot
    }),
    prunedDevDependencies: Boolean(options.pruneDependencies),
    sourceValidation,
    validation
  };
  assertCriticalPayloadFingerprint(manifest, {
    repoRoot,
    installRoot,
    serverRuntimeRoot
  });
  fs.mkdirSync(outputRoot, { recursive: true });
  emitStageProgress(options, {
    action: 'write-manifest',
    manifestPath
  });
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return {
    platform,
    outputRoot,
    installRoot,
    appRoot: manifest.appRoot,
    manifestPath,
    manifest,
    validation
  };
}

export {
  DEFAULT_WINSW_RELATIVE_PATH,
  DEFAULT_WIN_ACME_RELATIVE_PATH,
  CRITICAL_PAYLOAD_FILES,
  DEFAULT_PACKAGE_MANIFEST_FILE,
  NODE_MODULE_COPY_EXCLUDES,
  REQUIRED_SERVER_RUNTIME_MODULES,
  SELF_HOST_APP_DIRECTORIES,
  SERVER_RUNTIME_DIRECTORIES,
  SERVER_RUNTIME_FILES
};
