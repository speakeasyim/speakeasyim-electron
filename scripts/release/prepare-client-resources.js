#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  DEFAULT_CLIENT_PLATFORM_KEY,
  getClientPlatformManifest,
  normalizeClientPlatformKey
} = require('./client-platform-manifest');
const {
  assertNativeBinaryMatchesPlatform
} = require('./client-resource-selection');

const projectRoot = path.resolve(__dirname, '..', '..');
const stagingRoot = path.join(projectRoot, 'build', 'client-resources');
const stagingCaptureDir = path.join(stagingRoot, 'buildVersions', 'build_Latest');
const stagingExtraDir = path.join(stagingRoot, 'extra');
const EXPECTED_NODE_VERSION = require('../../package.json').engines.node;
const requiredTopLevelFiles = [
  { source: 'capture-utility-process.js', target: 'capture-utility-process.js' },
  // The sender utility script ships only on Linux; Windows embeds it inside
  // speakeasy-native-sender.exe.
  { source: 'mediasoup-sender-utility-process.js', target: 'mediasoup-sender-utility-process.js', platforms: ['linux-x64'] },
  { source: 'ptt-utility-process.js', target: 'ptt-utility-process.js' }
];

const WINDOWS_NATIVE_SENDER_EXECUTABLE = 'speakeasy-native-sender.exe';
const windowsNativeSenderExecutableSource = path.join('build', 'native-sender-sea', WINDOWS_NATIVE_SENDER_EXECUTABLE);

const requiredCaptureRuntimeFiles = [
  'capture_addon.node',
  'ptt_addon.node',
  'process_qos_addon.node',
  'BGRAtoNV12.cso',
  'BGRAtoNV12_exact.cso'
];

const requiredUtilityRuntimeFiles = [
  'js/utils/KeyframeRecoveryTracker.js',
  'js/utils/NativeCaptureRetirement.js',
  'js/utils/BoundaryValidators.js',
  'js/utils/LinuxPortalScreenCastSession.js',
  'js/capture/ScreenShareEncodingConfig.js',
  'js/shared/chat/EmbedUrlPolicy.js',
  'js/utils/NativeSenderInputDiagnosticContract.js',
  'js/utils/NativeSenderProducerContract.js',
  'js/utils/CaptureEncoderTopologyContract.js',
  'shared/mediaOperationRefusalContract.mjs',
  'shared/captureEncoderCadenceContract.mjs',
  'shared/idFamilyContract.mjs',
  'shared/e2eeRecoveryBinaryContract.mjs'
];

const windowsMediasoupSenderCandidates = [
  'native/mediasoup_sender/build/Release/mediasoup_sender.node',
  'native/mediasoup_sender/build/Release/Release/mediasoup_sender.node',
  'native/mediasoup_sender/prebuilds/win32-x64/node.napi.node'
];
const linuxMediasoupSenderCandidates = [
  'native/mediasoup_sender/build/linux/Release/mediasoup_sender.node',
  'native/mediasoup_sender/prebuilds/linux-x64/node.napi.node'
];
const linuxCaptureAddonCandidates = [
  'native/linux_media/build/Release/linux_capture_addon.node'
];
const linuxPttAddonCandidates = [
  'native/linux_ptt/build/Release/linux_ptt_addon.node'
];

const copiedEntries = [];
let targetPlatformKey = DEFAULT_CLIENT_PLATFORM_KEY;

function toPosix(filePath) {
  return filePath.replace(/\\/g, '/');
}

function relativeToRoot(filePath) {
  const relativePath = path.relative(projectRoot, filePath);
  if (!relativePath.startsWith('..') && !path.isAbsolute(relativePath)) {
    return toPosix(relativePath);
  }
  return toPosix(filePath);
}

function ensureFileExists(absolutePath, hint) {
  if (!fs.existsSync(absolutePath)) {
    const detail = hint ? ` ${hint}` : '';
    throw new Error(`Missing required file: ${relativeToRoot(absolutePath)}.${detail}`);
  }
}

function copyFile(absoluteSource, absoluteTarget) {
  if (absoluteSource.toLowerCase().endsWith('.node')) {
    assertNativeBinaryMatchesPlatform(absoluteSource, targetPlatformKey);
  }
  fs.mkdirSync(path.dirname(absoluteTarget), { recursive: true });
  fs.copyFileSync(absoluteSource, absoluteTarget);
  const stat = fs.statSync(absoluteTarget);
  copiedEntries.push({
    source: relativeToRoot(absoluteSource),
    target: relativeToRoot(absoluteTarget),
    sizeBytes: stat.size
  });
}

function isWindowsDrivePath(filePath) {
  return /^[A-Za-z]:[\\/]/.test(filePath);
}

function windowsDrivePathToWslPath(filePath) {
  const drive = filePath[0].toLowerCase();
  const remainder = filePath
    .slice(2)
    .replace(/^[\\/]+/, '')
    .replace(/\\/g, '/');
  return `/mnt/${drive}/${remainder}`;
}

function normalizeRuntimeSourcePath(filePath, hostPlatform = process.platform) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new Error('Node runtime path must be a non-empty string');
  }

  const trimmed = filePath.trim();
  if (hostPlatform !== 'win32' && isWindowsDrivePath(trimmed)) {
    return windowsDrivePathToWslPath(trimmed);
  }

  return path.resolve(trimmed);
}

function validateLinuxNodeRuntime({ nodePath, expectedVersion, executeFile }) {
  if (typeof nodePath !== 'string' || nodePath === '') {
    throw new Error('Linux Node runtime path is required');
  }
  if (typeof expectedVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(expectedVersion)) {
    throw new Error('Exact expected Node runtime version is required');
  }
  if (typeof executeFile !== 'function') {
    throw new Error('Linux Node runtime executeFile dependency is required');
  }
  let stdout;
  try {
    stdout = executeFile(nodePath, ['--version'], {
      encoding: 'utf8',
      maxBuffer: 1024,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000
    });
  } catch (cause) {
    throw new Error(`Failed to execute Linux Node runtime ${nodePath}`, { cause });
  }
  const actualVersion = String(stdout).trim();
  if (actualVersion !== `v${expectedVersion}`) {
    throw new Error(`Linux Node runtime ${nodePath} is ${actualVersion || 'empty'}, expected v${expectedVersion}`);
  }
}

function resolveBundledNodeRuntimeRoot(platformKey, env = process.env, hostPlatform = process.platform) {
  const configuredRoot = env.CLIENT_BUNDLED_NODE_ROOT;
  if (typeof configuredRoot === 'string' && configuredRoot.trim() !== '') {
    return {
      sourceName: 'CLIENT_BUNDLED_NODE_ROOT',
      runtimeRoot: normalizeRuntimeSourcePath(configuredRoot, hostPlatform)
    };
  }


  throw new Error(
    'CLIENT_BUNDLED_NODE_ROOT is required for client resource staging. ' +
    'Point it at the unpacked Node.js runtime for the target platform.'
  );
}

function resolveNodeRuntimeSource(platformKey, env = process.env, hostPlatform = process.platform) {
  const selected = resolveBundledNodeRuntimeRoot(platformKey, env, hostPlatform);
  const isLinuxTarget = platformKey === 'linux-x64';
  const nodePath = isLinuxTarget
    ? path.join(selected.runtimeRoot, 'bin', 'node')
    : path.join(selected.runtimeRoot, 'node.exe');
  const licensePath = path.join(selected.runtimeRoot, 'LICENSE');
  const readmePath = path.join(selected.runtimeRoot, 'README.md');

  if (!fs.existsSync(nodePath)) {
    throw new Error(
      `Missing ${isLinuxTarget ? 'Linux' : 'Windows'} Node runtime executable from ` +
      `${selected.sourceName}: ${nodePath}`
    );
  }
  if (!fs.existsSync(licensePath)) {
    throw new Error(
      `Missing ${isLinuxTarget ? 'Linux' : 'Windows'} Node runtime LICENSE from ` +
      `${selected.sourceName}: ${licensePath}`
    );
  }
  assertNativeBinaryMatchesPlatform(nodePath, platformKey);
  if (isLinuxTarget) {
    const stat = fs.statSync(nodePath);
    if ((stat.mode & 0o111) === 0) {
      throw new Error(`Linux Node runtime executable must have executable mode: ${nodePath}`);
    }
    validateLinuxNodeRuntime({
      nodePath,
      expectedVersion: EXPECTED_NODE_VERSION,
      executeFile: execFileSync
    });
  }

  return {
    sourceName: selected.sourceName,
    platformKey,
    nodePath,
    licensePath,
    readmePath: fs.existsSync(readmePath) ? readmePath : null
  };
}

function resolveWindowsNodeRuntimeSource(env = process.env, hostPlatform = process.platform) {
  const runtimeSource = resolveNodeRuntimeSource('win32-x64', env, hostPlatform);
  return {
    ...runtimeSource,
    nodeExePath: runtimeSource.nodePath
  };
}

function copyFileAndRecord(absoluteSource, absoluteTarget, entries, rootForManifest = projectRoot) {
  fs.mkdirSync(path.dirname(absoluteTarget), { recursive: true });
  fs.copyFileSync(absoluteSource, absoluteTarget);
  const sourceStat = fs.statSync(absoluteSource);
  fs.chmodSync(absoluteTarget, sourceStat.mode & 0o777);
  const stat = fs.statSync(absoluteTarget);
  entries.push({
    source: (() => {
      const relativePath = path.relative(rootForManifest, absoluteSource);
      return (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
        ? toPosix(relativePath)
        : path.basename(absoluteSource);
    })(),
    target: (() => {
      const relativePath = path.relative(rootForManifest, absoluteTarget);
      return (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
        ? toPosix(relativePath)
        : path.basename(absoluteTarget);
    })(),
    sizeBytes: stat.size
  });
}

function copyWindowsNodeRuntimeToStaging({
  runtimeSource,
  stagingRoot,
  entries = copiedEntries,
  rootForManifest = projectRoot
}) {
  if (!runtimeSource || typeof runtimeSource !== 'object') {
    throw new Error('runtimeSource is required');
  }
  const targetDir = path.join(stagingRoot, 'runtime', 'node');
  copyFileAndRecord(runtimeSource.nodeExePath || runtimeSource.nodePath, path.join(targetDir, 'node.exe'), entries, rootForManifest);
  copyFileAndRecord(runtimeSource.licensePath, path.join(targetDir, 'LICENSE'), entries, rootForManifest);
  if (runtimeSource.readmePath) {
    copyFileAndRecord(runtimeSource.readmePath, path.join(targetDir, 'README.md'), entries, rootForManifest);
  }
}

function copyLinuxNodeRuntimeToStaging({
  runtimeSource,
  stagingRoot,
  entries = copiedEntries,
  rootForManifest = projectRoot
}) {
  if (!runtimeSource || typeof runtimeSource !== 'object') {
    throw new Error('runtimeSource is required');
  }
  const targetDir = path.join(stagingRoot, 'runtime', 'node');
  copyFileAndRecord(runtimeSource.nodePath, path.join(targetDir, 'bin', 'node'), entries, rootForManifest);
  copyFileAndRecord(runtimeSource.licensePath, path.join(targetDir, 'LICENSE'), entries, rootForManifest);
  if (runtimeSource.readmePath) {
    copyFileAndRecord(runtimeSource.readmePath, path.join(targetDir, 'README.md'), entries, rootForManifest);
  }
}

function parseExtraResources(raw) {
  if (!raw || !raw.trim()) {
    return [];
  }

  return raw
    .split(/[;,]/)
    .map(entry => entry.trim())
    .filter(Boolean);
}

function resolveFirstExisting(candidates) {
  for (const candidate of candidates) {
    const absolute = path.join(projectRoot, candidate);
    if (fs.existsSync(absolute)) {
      return absolute;
    }
  }
  return null;
}

function parseArgs(argv) {
  const args = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    const eq = arg.indexOf('=');
    if (eq === -1) {
      args[arg.slice(2)] = true;
    } else {
      args[arg.slice(2, eq)] = arg.slice(eq + 1);
    }
  }
  return args;
}

function resolveTargetPlatformKey(args = {}, env = process.env) {
  if (args.platformKey) {
    return normalizeClientPlatformKey(args.platformKey);
  }

  const platform = args.platform || env.CLIENT_TARGET_PLATFORM || 'win32';
  const arch = args.arch || env.CLIENT_TARGET_ARCH || 'x64';
  return normalizeClientPlatformKey(`${platform}-${arch}`);
}

function stageTopLevelScripts() {
  for (const item of requiredTopLevelFiles) {
    if (item.platforms && !item.platforms.includes(targetPlatformKey)) {
      continue;
    }
    const source = path.join(projectRoot, item.source);
    const target = path.join(stagingRoot, item.target);
    ensureFileExists(source);
    copyFile(source, target);
  }
}

function stageWindowsNativeSenderExecutable() {
  if (targetPlatformKey !== 'win32-x64') {
    return;
  }

  const source = path.join(projectRoot, windowsNativeSenderExecutableSource);
  ensureFileExists(
    source,
    'Run `npm run native:sender:win` to build the native sender executable.'
  );
  assertNativeBinaryMatchesPlatform(source, 'win32-x64');
  copyFile(source, path.join(stagingRoot, WINDOWS_NATIVE_SENDER_EXECUTABLE));
}

function stageCaptureRuntime() {
  if (targetPlatformKey === 'linux-x64') {
    return;
  }

  const sourceCaptureDir = path.join(projectRoot, 'buildVersions', 'build_Latest');
  if (!fs.existsSync(sourceCaptureDir)) {
    throw new Error(
      'Missing buildVersions/build_Latest. Run `npm run native:capture:win` before packaging the client.'
    );
  }

  for (const fileName of requiredCaptureRuntimeFiles) {
    const source = path.join(sourceCaptureDir, fileName);
    const target = path.join(stagingCaptureDir, fileName);
    ensureFileExists(source, 'Run `npm run native:capture:win` to produce capture runtime files.');
    copyFile(source, target);
  }

  const sidecarFiles = fs
    .readdirSync(sourceCaptureDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.dll'))
    .map(entry => entry.name);

  for (const fileName of sidecarFiles) {
    copyFile(path.join(sourceCaptureDir, fileName), path.join(stagingCaptureDir, fileName));
  }
}

function stageMediasoupSender() {
  const isLinuxTarget = targetPlatformKey === 'linux-x64';
  const mediasoupSenderCandidates = isLinuxTarget
    ? linuxMediasoupSenderCandidates
    : windowsMediasoupSenderCandidates;
  const source = resolveFirstExisting(mediasoupSenderCandidates);
  if (!source) {
    const list = mediasoupSenderCandidates.map(candidate => `- ${candidate}`).join('\n');
    throw new Error(
      `Missing mediasoup sender native addon. Expected one of:\n${list}\n` +
      'Build or place mediasoup_sender.node before packaging.'
    );
  }

  copyFile(source, path.join(stagingRoot, 'mediasoup_sender.node'));
}

function stageWindowsNodeRuntime() {
  if (targetPlatformKey !== 'win32-x64') {
    return;
  }

  const runtimeSource = resolveWindowsNodeRuntimeSource();
  copyWindowsNodeRuntimeToStaging({
    runtimeSource,
    stagingRoot,
    entries: copiedEntries,
    rootForManifest: projectRoot
  });
}

function stageLinuxNodeRuntime() {
  if (targetPlatformKey !== 'linux-x64') {
    return;
  }

  const runtimeSource = resolveNodeRuntimeSource('linux-x64');
  copyLinuxNodeRuntimeToStaging({
    runtimeSource,
    stagingRoot,
    entries: copiedEntries,
    rootForManifest: projectRoot
  });
}

function resolveRequiredLinuxCaptureAddon(rootDir) {
  const candidate = path.join(rootDir, linuxCaptureAddonCandidates[0]);
  const stat = fs.statSync(candidate, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    throw new Error(
      `Missing Linux capture native addon: ${candidate}. ` +
      'Run `npm run native:capture:linux` before packaging the Linux client.'
    );
  }
  return candidate;
}

function stageLinuxCaptureAddon() {
  if (targetPlatformKey !== 'linux-x64') {
    return;
  }

  const source = resolveRequiredLinuxCaptureAddon(projectRoot);
  copyFile(source, path.join(stagingRoot, 'linux_capture_addon.node'));
}

function stageLinuxPttAddon() {
  if (targetPlatformKey !== 'linux-x64') {
    return;
  }

  const source = resolveFirstExisting(linuxPttAddonCandidates);
  if (!source) {
    const list = linuxPttAddonCandidates.map(candidate => `- ${candidate}`).join('\n');
    throw new Error(
      `Missing Linux push-to-talk native addon. Expected one of:\n${list}\n` +
      'Run `npm run native:ptt:linux` before packaging the Linux client.'
    );
  }

  copyFile(source, path.join(stagingRoot, 'linux_ptt_addon.node'));
}

function stageUtilityRuntimeFiles() {
  for (const filePath of requiredUtilityRuntimeFiles) {
    const source = path.join(projectRoot, filePath);
    const target = path.join(stagingRoot, filePath);
    ensureFileExists(source);
    copyFile(source, target);
  }
}

function stageLinuxMediaDependencyManifest() {
  if (targetPlatformKey !== 'linux-x64') {
    return;
  }
  const source = path.join(projectRoot, 'scripts', 'linux-media-deps.json');
  const target = path.join(stagingRoot, 'linux-media-deps.json');
  ensureFileExists(source);
  copyFile(source, target);
}

function stageExtraResources() {
  const requested = parseExtraResources(process.env.CLIENT_EXTRA_RESOURCES);
  if (requested.length === 0) {
    return;
  }

  const usedTargetNames = new Set();

  for (const requestedPath of requested) {
    const source = path.isAbsolute(requestedPath)
      ? requestedPath
      : path.join(projectRoot, requestedPath);

    ensureFileExists(
      source,
      'If this is optional, remove it from CLIENT_EXTRA_RESOURCES before building.'
    );
    if (source.toLowerCase().endsWith('.node')) {
      assertNativeBinaryMatchesPlatform(source, targetPlatformKey);
    }

    let baseName = path.basename(source);
    let targetName = baseName;
    let suffix = 1;

    while (usedTargetNames.has(targetName)) {
      const ext = path.extname(baseName);
      const stem = ext ? baseName.slice(0, -ext.length) : baseName;
      targetName = `${stem}-${suffix}${ext}`;
      suffix += 1;
    }

    usedTargetNames.add(targetName);
    copyFile(source, path.join(stagingExtraDir, targetName));
  }
}

function writeManifest() {
  const manifestPath = path.join(stagingRoot, 'manifest.json');
  const totalSize = copiedEntries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  const platformManifest = getClientPlatformManifest(targetPlatformKey);

  const manifest = {
    generatedAt: new Date().toISOString(),
    platform: platformManifest.key,
    totalFiles: copiedEntries.length,
    totalSizeBytes: totalSize,
    entries: copiedEntries
  };

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  targetPlatformKey = resolveTargetPlatformKey(args);

  fs.rmSync(stagingRoot, { recursive: true, force: true });
  fs.mkdirSync(stagingRoot, { recursive: true });

  stageTopLevelScripts();
  stageCaptureRuntime();
  stageMediasoupSender();
  stageWindowsNativeSenderExecutable();
  stageWindowsNodeRuntime();
  stageLinuxNodeRuntime();
  stageLinuxCaptureAddon();
  stageLinuxPttAddon();
  stageUtilityRuntimeFiles();
  stageLinuxMediaDependencyManifest();
  stageExtraResources();
  writeManifest();

  console.log(`[client-release] Prepared ${copiedEntries.length} resource files for ${targetPlatformKey}.`);
  console.log(`[client-release] Output: ${relativeToRoot(stagingRoot)}`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error('[client-release] Failed to prepare client resources.');
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = {
  copyLinuxNodeRuntimeToStaging,
  copyWindowsNodeRuntimeToStaging,
  normalizeRuntimeSourcePath,
  resolveRequiredLinuxCaptureAddon,
  resolveNodeRuntimeSource,
  resolveTargetPlatformKey,
  resolveWindowsNodeRuntimeSource,
  validateLinuxNodeRuntime,
  windowsDrivePathToWslPath
};
