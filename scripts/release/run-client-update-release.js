#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { toWindowsPath, toWindowsCwdPath } = require('../runtime/windowsPath');
const { spawnSync } = require('child_process');
const {
  SIGNING_ENV_KEYS,
  UPDATE_SIGNING_ENV_KEYS,
  normalizeReleaseMode,
  resolveBuildInstallIdentity
} = require('./update-release-config');
const { loadDeployEnvFile } = require('../deploy/deploy-env');
const {
  DEFAULT_CLIENT_PLATFORM_KEY,
  createClientArtifactNames,
  getClientPlatformManifest,
  getClientPublication,
  normalizeClientPlatformKey
} = require('./client-platform-manifest');
const { resolveClientInstallIdentity } = require('../../shared/clientInstallIdentity');
const { evaluateBuildCache, recordBuildStamp } = require('./native-build-cache');
const {
  verifyLinuxBundleSync,
  withLinuxBundleLockSync
} = require('../../native/mediasoup_sender/scripts/linux-dependency-bundle');
const {
  createNativeSenderCacheKey
} = require('./build-native-sender-exe');
const { PLATFORM_GRAPHS } = require('../native/native-artifact-provenance');

const projectRoot = path.resolve(__dirname, '..', '..');
const DEV_SIGNING_ENV_KEYS = Object.freeze([
  'WINDOWS_UPDATE_SIGNATURE_POLICY',
  ...SIGNING_ENV_KEYS,
  ...UPDATE_SIGNING_ENV_KEYS,
  'WINDOWS_UPDATE_PUBLISHER_DN',
  'CSC_LINK',
  'CSC_NAME',
  'CSC_KEY_PASSWORD',
  'WIN_CSC_LINK',
  'WIN_CSC_KEY_PASSWORD',
  'WINDOWS_CERTIFICATE_PASSWORD'
]);
// Shared across the Windows and Linux pipelines: wasm32 output is host-independent.
const E2EE_WASM_CACHE = Object.freeze({
  name: 'e2ee-mls-wasm',
  sourcePaths: ['native/e2ee_mls'],
  outputPaths: [
    'js/e2ee/wasm/speakeasy_e2ee_mls_bg.wasm',
    'mediasoupServer/lib/e2ee/wasm/speakeasy_e2ee_mls_bg.wasm'
  ]
});
function betterSqlite3CacheKey(platformTag) {
  const electronVersion = require(path.join(projectRoot, 'node_modules', 'electron', 'package.json')).version;
  const moduleVersion = require(path.join(projectRoot, 'node_modules', 'better-sqlite3', 'package.json')).version;
  return `electron=${electronVersion} better-sqlite3=${moduleVersion} ${platformTag}`;
}

// Linux builds stage the better-sqlite3 native module.
function pruneBetterSqlite3BuildDir() {
  const prebuiltCopyDir = path.join(projectRoot, 'node_modules', 'better-sqlite3', 'bin');
  if (fs.existsSync(prebuiltCopyDir)) {
    fs.rmSync(prebuiltCopyDir, { recursive: true, force: true });
    console.log('[client-release] Pruned better-sqlite3 prebuilt copy directory: bin');
  }
  const releaseDir = path.join(projectRoot, 'node_modules', 'better-sqlite3', 'build', 'Release');
  if (!fs.existsSync(releaseDir)) {
    return;
  }
  // .forge-meta is electron-rebuild's rebuilt-ABI marker; removing it forces
  // a needless rebuild during packaging.
  for (const entry of fs.readdirSync(releaseDir)) {
    if (entry === 'better_sqlite3.node' || entry === '.forge-meta') {
      continue;
    }
    fs.rmSync(path.join(releaseDir, entry), { recursive: true, force: true });
    console.log(`[client-release] Pruned better-sqlite3 build artifact: ${entry}`);
  }
}

const CLIENT_RELEASE_BUILD_STEPS = Object.freeze([
  {
    label: 'Rebuilding Windows capture addon',
    command: 'bash',
    args: [path.join(projectRoot, 'captureExtensionBuild', 'build-windows-from-wsl.sh')],
    // Vendored headers live under captureExtensionBuild/deps, so the source
    // fingerprint covers every capture addon build input committed in-repo.
    cache: {
      name: 'capture-addon-win32',
      sourcePaths: PLATFORM_GRAPHS.win32.captureAddon.inputs,
      outputPaths: [
        'buildVersions/build_Latest/capture_addon.node',
        'buildVersions/build_Latest/ptt_addon.node',
        'buildVersions/build_Latest/process_qos_addon.node',
        'buildVersions/build_Latest/BGRAtoNV12.cso',
        'buildVersions/build_Latest/BGRAtoNV12_exact.cso'
      ],
      outputFormat: 'pe'
    }
  },
  {
    label: 'Rebuilding native mediasoup sender addon',
    command: 'bash',
    args: [path.join(projectRoot, 'native', 'mediasoup_sender', 'build-windows-from-wsl.sh')],
    cache: {
      name: 'mediasoup-sender-win32',
      sourcePaths: PLATFORM_GRAPHS.win32.senderAddon.inputs,
      outputPaths: ['native/mediasoup_sender/build/Release/mediasoup_sender.node'],
      outputFormat: 'pe'
    }
  },
  {
    label: 'Building native sender executable',
    command: process.execPath,
    args: [path.join(projectRoot, 'scripts', 'release', 'build-native-sender-exe.js')],
    // The executable embeds the sender utility bundle and probes the freshly
    // built addon, so both source sets participate in the cache key.
    cache: {
      name: 'native-sender-exe-win32',
      sourcePaths: PLATFORM_GRAPHS.win32.senderHost.inputs,
      extraKey: createNativeSenderCacheKey,
      outputPaths: ['build/native-sender-sea/speakeasy-native-sender.exe'],
      outputFormat: 'pe'
    }
  },
  {
    label: 'Rebuilding E2EE MLS WASM bindings',
    command: 'bash',
    args: [path.join(projectRoot, 'native', 'e2ee_mls', 'build-wasm-from-wsl.sh'), 'build'],
    cache: E2EE_WASM_CACHE
  }
]);
const LINUX_CLIENT_RELEASE_BUILD_STEPS = Object.freeze([
  {
    label: 'Rebuilding Linux capture addon',
    command: 'npm',
    args: ['run', 'native:capture:linux'],
    cache: {
      name: 'capture-addon-linux',
      sourcePaths: PLATFORM_GRAPHS.linux.captureAddon.inputs,
      outputPaths: ['native/linux_media/build/Release/linux_capture_addon.node'],
      outputFormat: 'elf'
    }
  },
  {
    label: 'Rebuilding Linux native mediasoup sender addon',
    command: 'npm',
    args: ['run', 'native:sender:linux'],
    cache: {
      name: 'mediasoup-sender-linux',
      sourcePaths: PLATFORM_GRAPHS.linux.senderAddon.inputs,
      outputPaths: ['native/mediasoup_sender/prebuilds/linux-x64/node.napi.node'],
      outputFormat: 'elf',
      linuxBundle: true
    }
  },
  {
    label: 'Validating Linux native mediasoup sender runtime',
    command: 'npm',
    args: ['run', 'native:sender:linux:validate']
  },
  {
    label: 'Rebuilding Linux push-to-talk addon',
    command: 'npm',
    args: ['run', 'native:ptt:linux'],
    cache: {
      name: 'ptt-addon-linux',
      sourcePaths: ['native/linux_ptt'],
      outputPaths: ['native/linux_ptt/build/Release/linux_ptt_addon.node'],
      outputFormat: 'elf'
    }
  },
  {
    label: 'Rebuilding E2EE MLS WASM bindings',
    command: process.execPath,
    args: [path.join(projectRoot, 'native', 'e2ee_mls', 'build-wasm-linux.js'), 'build'],
    cache: E2EE_WASM_CACHE
  },
  {
    label: 'Rebuilding Linux Electron better-sqlite3 addon',
    command: 'env',
    args: ['CC=clang-19', 'CXX=clang++-19', 'npm', 'run', 'rebuild'],
    cache: {
      name: 'better-sqlite3-linux',
      sourcePaths: [],
      extraKey: () => betterSqlite3CacheKey('linux'),
      outputPaths: ['node_modules/better-sqlite3/build/Release/better_sqlite3.node'],
      outputFormat: 'elf'
    }
  }
]);

function parseMode(argv) {
  const modeArg = argv.find((arg) => arg.startsWith('--mode='));
  return normalizeReleaseMode(modeArg ? modeArg.slice('--mode='.length) : 'production');
}

function parseIdentity(argv) {
  const identityArg = argv.find((arg) => arg.startsWith('--identity='));
  if (!identityArg) {
    throw new Error('--identity=release|test is required');
  }
  return resolveClientInstallIdentity(identityArg.slice('--identity='.length)).key;
}

function parsePlatform(argv) {
  const platformArg = argv.find((arg) => arg.startsWith('--platform='));
  return normalizeClientPlatformKey(platformArg ? platformArg.slice('--platform='.length) : DEFAULT_CLIENT_PLATFORM_KEY);
}

function electronBuilderCliPath() {
  return path.join(projectRoot, 'node_modules', 'electron-builder', 'cli.js');
}

function powerShellSingleQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function convertBuilderArgForWindows(arg) {
  if (typeof arg === 'string' && path.isAbsolute(arg)) {
    return toWindowsPath(arg);
  }
  return arg;
}

function createWindowsNodeStepInvocation({ powerShellExe, nodeExe, projectWinPath, scriptWinPath, windowsArgs, env }) {
  const signingKeys = [...new Set(DEV_SIGNING_ENV_KEYS)];
  const forwardableKeys = [...signingKeys, 'CSC_IDENTITY_AUTO_DISCOVERY'];
  const forwardedKeys = [];
  const envRemovals = [];
  for (const key of signingKeys) {
    if (typeof env[key] === 'string' && env[key] !== '') {
      forwardedKeys.push(key);
    } else {
      envRemovals.push(`Remove-Item Env:${key} -ErrorAction SilentlyContinue`);
    }
  }
  if (env.CSC_IDENTITY_AUTO_DISCOVERY) {
    forwardedKeys.push('CSC_IDENTITY_AUTO_DISCOVERY');
  }
  const inheritedWslEnv = typeof env.WSLENV === 'string' ? env.WSLENV.split(':') : [];
  const wslEnv = [
    ...inheritedWslEnv.filter((part) => part !== '' && !forwardableKeys.includes(part.split('/')[0])),
    ...forwardedKeys
  ].join(':');
  const commandArgs = [
    powerShellSingleQuote(scriptWinPath),
    ...windowsArgs.map((arg) => powerShellSingleQuote(arg))
  ].join(' ');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `if (-not (Test-Path ${powerShellSingleQuote(nodeExe)})) { throw 'Windows node.exe not found: ${nodeExe}' }`,
    `Set-Location ${powerShellSingleQuote(projectWinPath)}`,
    ...envRemovals,
    `& ${powerShellSingleQuote(nodeExe)} ${commandArgs}`,
    'exit $LASTEXITCODE'
  ].join('; ');
  return {
    command: powerShellExe,
    args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
    env: { ...env, WSLENV: wslEnv }
  };
}

function runWindowsNodeStep(label, scriptPath, args, options = {}) {
  const projectWinPath = toWindowsCwdPath(projectRoot);
  const invocation = createWindowsNodeStepInvocation({
    powerShellExe: process.env.POWERSHELL_EXE || 'powershell.exe',
    nodeExe: process.env.WINDOWS_NODE_EXE || 'node.exe',
    projectWinPath,
    scriptWinPath: toWindowsPath(scriptPath),
    windowsArgs: args.map(convertBuilderArgForWindows),
    env: options.env || process.env
  });
  runStep(label, invocation.command, invocation.args, { env: invocation.env });
}

function writeElectronRebuildMarker(moduleName, platform, arch) {
  const electronVersion = require(path.join(projectRoot, 'node_modules', 'electron', 'package.json')).version;
  const nodeAbi = require(require.resolve('node-abi', { paths: [path.dirname(require.resolve('@electron/rebuild'))] }));
  const marker = path.join(projectRoot, 'node_modules', moduleName, 'build', 'Release', '.forge-meta');
  fs.writeFileSync(marker, `${platform}--${arch}--${nodeAbi.getAbi(electronVersion, 'electron')}`);
}

function runWindowsElectronRebuild(moduleName) {
  const electronVersion = require(path.join(projectRoot, 'node_modules', 'electron', 'package.json')).version;
  runWindowsNodeStep(
    `Rebuilding Windows Electron ${moduleName} addon`,
    path.join(projectRoot, 'node_modules', 'node-gyp', 'bin', 'node-gyp.js'),
    ['rebuild', '--release', '--directory', path.join(projectRoot, 'node_modules', moduleName), `--target=${electronVersion}`, '--runtime=electron', '--dist-url=https://electronjs.org/headers', '--arch=x64']
  );
}

function createBuilderEnv(mode, baseEnv = process.env) {
  if (mode === 'local' && baseEnv.WINDOWS_UPDATE_SIGNATURE_POLICY === 'required') {
    if (Object.prototype.hasOwnProperty.call(baseEnv, 'CSC_KEY_PASSWORD')) {
      throw new Error('Local client update releases reject pre-set CSC_KEY_PASSWORD');
    }
    const password = typeof baseEnv.WINDOWS_CERTIFICATE_PASSWORD === 'string'
      ? baseEnv.WINDOWS_CERTIFICATE_PASSWORD.trim()
      : '';
    if (!password) {
      throw new Error('Local client update releases require WINDOWS_CERTIFICATE_PASSWORD');
    }
    const env = { ...baseEnv, CSC_KEY_PASSWORD: password };
    delete env.WINDOWS_CERTIFICATE_PASSWORD;
    return env;
  }

  if (mode !== 'dev') {
    return { ...baseEnv };
  }

  const env = { ...baseEnv };
  for (const key of DEV_SIGNING_ENV_KEYS) {
    delete env[key];
  }
  env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
  return env;
}

function runStep(label, command, args, options = {}) {
  console.log(`[client-release] ${label}`);
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    env: options.env || process.env,
    stdio: 'inherit',
    shell: false
  });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status}`);
  }
}

function readPackageVersion() {
  const packageJson = require(path.join(projectRoot, 'package.json'));
  if (typeof packageJson.version !== 'string' || packageJson.version.trim() === '') {
    throw new Error('package.json version is required for client release artifacts');
  }
  return packageJson.version.trim();
}

function getReleaseBuildSteps(platformKey) {
  if (platformKey === 'linux-x64') {
    return LINUX_CLIENT_RELEASE_BUILD_STEPS;
  }
  return CLIENT_RELEASE_BUILD_STEPS;
}

function prepareClientResources(platformKey) {
  const manifest = getClientPlatformManifest(platformKey);
  runStep('Preparing client resources', process.execPath, [
    path.join(projectRoot, 'scripts', 'release', 'prepare-client-resources.js'),
    `--platform=${manifest.platform}`,
    `--arch=${manifest.arch}`
  ]);
}

function generateAppIcons() {
  runStep('Generating app icons', process.execPath, [
    path.join(projectRoot, 'scripts', 'generate-app-icons.js')
  ]);
}

function writeBuilderConfig(mode, identityKey, platformKey) {
  runStep('Preparing electron-builder update config', process.execPath, [
    path.join(projectRoot, 'scripts', 'release', 'update-release-config.js'),
    `--mode=${mode}`,
    `--identity=${identityKey}`,
    `--platform=${platformKey}`
  ]);
}

function buildUpdateArtifacts(mode, platformKey) {
  if (platformKey === 'linux-x64') {
    runStep('Building Linux update artifacts', process.execPath, [
      electronBuilderCliPath(),
      '--linux',
      'AppImage',
      'deb',
      'rpm',
      '--x64',
      '--config',
      path.join(projectRoot, 'build', 'electron-builder.update-config.json'),
      '--publish',
      'never'
    ], {
      env: createBuilderEnv(mode)
    });
    return;
  }

  runWindowsNodeStep('Building NSIS update artifacts', electronBuilderCliPath(), [
    '--win',
    'nsis',
    '--x64',
    '--config',
    path.join(projectRoot, 'build', 'electron-builder.update-config.json'),
    '--publish',
    'never'
  ], {
    env: createBuilderEnv(mode)
  });
}

function auditLinuxArtifacts(platformKey, identityKey, mode) {
  if (platformKey !== 'linux-x64') {
    return;
  }
  const outputRoot = getPackagedOutputRoot(platformKey, identityKey, mode);
  const artifacts = createClientArtifactNames(platformKey, identityKey, readPackageVersion());
  const artifactPaths = [
    artifacts.appImage,
    artifacts.deb,
    artifacts.rpm
  ].map((fileName) => path.join(outputRoot, fileName));
  runStep('Auditing Linux artifacts for bundled GStreamer payloads', process.execPath, [
    path.join(projectRoot, 'scripts', 'release', 'audit-linux-client-artifact.js'),
    ...artifactPaths
  ]);
  runStep('Auditing Linux artifact native binary formats', process.execPath, [
    path.join(projectRoot, 'scripts', 'release', 'audit-native-artifact-platform.js'),
    '--platform=linux-x64',
    '--require-native',
    ...artifactPaths
  ]);
}

function getPackagedOutputRoot(platformKey, identityKey, mode) {
  const manifest = getClientPlatformManifest(platformKey);
  const identity = resolveClientInstallIdentity(identityKey);
  const outputDir = mode === 'dev'
    ? path.join('dist', 'local-client', identity.appName, manifest.updatePlatformPath)
    : getClientPublication(platformKey, identity.key).publishDir;
  return path.join(projectRoot, outputDir);
}

function getPackagedOutputDirectory(platformKey, identityKey, mode) {
  const unpackedDir = platformKey === 'linux-x64' ? 'linux-unpacked' : 'win-unpacked';
  return path.join(getPackagedOutputRoot(platformKey, identityKey, mode), unpackedDir);
}

function auditClientPlatformBinaries(platformKey, identityKey, mode) {
  const resourceRoot = path.join(projectRoot, 'build', 'client-resources');
  const packagedOutputDir = getPackagedOutputDirectory(platformKey, identityKey, mode);
  if (!path.isAbsolute(packagedOutputDir) || !packagedOutputDir.startsWith(projectRoot)) {
    throw new Error(`Unexpected packaged output directory: ${packagedOutputDir}`);
  }

  runStep('Auditing staged client resources for target platform', process.execPath, [
    path.join(projectRoot, 'scripts', 'release', 'audit-client-platform-binaries.js'),
    `--platform=${platformKey}`,
    resourceRoot
  ]);
  runStep('Auditing packaged client binaries for target platform', process.execPath, [
    path.join(projectRoot, 'scripts', 'release', 'audit-client-platform-binaries.js'),
    `--platform=${platformKey}`,
    '--require-better-sqlite3',
    packagedOutputDir
  ]);
  runStep('Auditing packaged client native binary formats', process.execPath, [
    path.join(projectRoot, 'scripts', 'release', 'audit-native-artifact-platform.js'),
    `--platform=${platformKey}`,
    '--require-native',
    packagedOutputDir
  ]);
  runStep('Auditing packaged Electron runtime identity', process.execPath, [
    path.join(projectRoot, 'scripts', 'release', 'audit-packaged-electron-runtime.js'),
    `--platform=${platformKey}`,
    `--identity=${identityKey}`,
    packagedOutputDir
  ]);
}

function signUpdateOutput(platformKey, identityKey) {
  const publication = getClientPublication(platformKey, identityKey);
  runStep('Signing update authenticity manifest', process.execPath, [
    path.join(projectRoot, 'scripts', 'release', 'update-artifact-authenticity.js'),
    `--platform=${platformKey}`,
    `--identity=${identityKey}`,
    `--version=${readPackageVersion()}`,
    `--publish-dir=${path.join(projectRoot, publication.publishDir)}`
  ]);
}

function verifyUpdateOutput(platformKey, identityKey) {
  runStep('Verifying update publish output', process.execPath, [
    path.join(projectRoot, 'scripts', 'release', 'verify-update-publish-output.js'),
    `--platform=${platformKey}`,
    `--identity=${identityKey}`
  ]);
}

function formatBuildCacheDecision({ name, label, gate }) {
  const stampText = `stamp recordedAt=${gate.stamp?.recordedAt ?? 'none'} fingerprint=${gate.stamp?.fingerprint ?? 'none'}`;
  if (gate.skip) {
    return `[client-release] Skipping ${label}: ${gate.reason}; cache ${name} hit, ${stampText}`;
  }
  return `[client-release] Cache miss ${name} for ${label}: ${gate.reason}; ${stampText}; source fingerprint=${gate.fingerprint ?? 'none'}`;
}

function runCachedStep(label, cache, execute) {
  let verifiedLinuxDigest = null;
  const resolveCache = () => cache
    ? {
        ...cache,
        extraKey: [
          typeof cache.extraKey === 'function' ? cache.extraKey() : cache.extraKey,
          verifiedLinuxDigest ? `linux-bundle=${verifiedLinuxDigest}` : ''
        ].filter(Boolean).join(' ')
      }
    : null;
  let resolvedCache;
  let gate;
  if (cache?.linuxBundle) {
    withLinuxBundleLockSync('release-cache-evaluate', () => {
      verifiedLinuxDigest = verifyLinuxBundleSync().aggregateDigest;
      resolvedCache = resolveCache();
      gate = evaluateBuildCache(resolvedCache);
    });
  } else {
    resolvedCache = resolveCache();
    gate = resolvedCache ? evaluateBuildCache(resolvedCache) : null;
  }
  if (gate) {
    console.log(formatBuildCacheDecision({ name: resolvedCache.name, label, gate }));
    if (gate.skip) return;
  }
  execute();
  if (cache?.linuxBundle) {
    withLinuxBundleLockSync('release-cache-record', () => {
      const postBuildDigest = verifyLinuxBundleSync().aggregateDigest;
      if (postBuildDigest !== verifiedLinuxDigest) {
        throw new Error('Linux dependency bundle changed during the release build');
      }
    });
  }
  if (gate) {
    recordBuildStamp({
      name: resolvedCache.name,
      fingerprint: gate.fingerprint,
      outputPaths: resolvedCache.outputPaths,
      outputFormat: resolvedCache.outputFormat
    });
  }
}

function run(mode, identityKey, platformKey = DEFAULT_CLIENT_PLATFORM_KEY) {
  const normalizedMode = normalizeReleaseMode(mode);
  const normalizedIdentityKey = resolveBuildInstallIdentity(identityKey, normalizedMode).key;
  const normalizedPlatformKey = normalizeClientPlatformKey(platformKey);
  if (normalizedMode !== 'dev') {
    runStep('Checking third-party notices', process.execPath, [path.join(__dirname, 'third-party-notices.mjs'), '--check']);
  }
  for (const step of getReleaseBuildSteps(normalizedPlatformKey)) {
    runCachedStep(step.label, step.cache, () => runStep(step.label, step.command, step.args));
  }
  if (normalizedPlatformKey === DEFAULT_CLIENT_PLATFORM_KEY) {
    runCachedStep('Rebuilding Windows Electron better-sqlite3 addon', {
      name: 'better-sqlite3-win32',
      sourcePaths: [],
      extraKey: () => betterSqlite3CacheKey('win32'),
      outputPaths: ['node_modules/better-sqlite3/build/Release/better_sqlite3.node'],
      outputFormat: 'pe'
    }, () => runWindowsElectronRebuild('better-sqlite3'));
    writeElectronRebuildMarker('better-sqlite3', 'win32', 'x64');
  }
  pruneBetterSqlite3BuildDir();
  generateAppIcons();
  prepareClientResources(normalizedPlatformKey);
  writeBuilderConfig(normalizedMode, normalizedIdentityKey, normalizedPlatformKey);
  buildUpdateArtifacts(normalizedMode, normalizedPlatformKey);
  auditLinuxArtifacts(normalizedPlatformKey, normalizedIdentityKey, normalizedMode);
  auditClientPlatformBinaries(normalizedPlatformKey, normalizedIdentityKey, normalizedMode);
  if (normalizedMode !== 'dev') {
    signUpdateOutput(normalizedPlatformKey, normalizedIdentityKey);
    verifyUpdateOutput(normalizedPlatformKey, normalizedIdentityKey);
  } else {
    console.log('[client-release] Dev artifact built without updater feed or promotion metadata.');
  }
}

function main() {
  loadDeployEnvFile(projectRoot);
  const argv = process.argv.slice(2);
  const mode = parseMode(argv);
  const identityKey = parseIdentity(argv);
  const platformKey = parsePlatform(argv);
  run(mode, identityKey, platformKey);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error('[client-release] Client update release failed.');
    console.error(error?.message || error);
    process.exit(1);
  }
}

module.exports = {
  CLIENT_RELEASE_BUILD_STEPS,
  LINUX_CLIENT_RELEASE_BUILD_STEPS,
  createBuilderEnv,
  createWindowsNodeStepInvocation,
  DEV_SIGNING_ENV_KEYS,
  electronBuilderCliPath,
  formatBuildCacheDecision,
  getPackagedOutputDirectory,
  parseIdentity,
  parsePlatform,
  parseMode,
  signUpdateOutput,
  run
};
