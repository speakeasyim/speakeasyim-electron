#!/usr/bin/env node
'use strict';

// Builds the dedicated Windows native sender executable
// (speakeasy-native-sender.exe) as a Node single executable application:
// the sender utility script is bundled with esbuild, converted to an SEA
// blob by the bundled-runtime Windows node.exe, and injected into a copy of
// that node.exe. The result owns libwebrtc/native capture initialization for
// packaged and dev Windows clients without any host-installed Node runtime.
//
// Run from WSL (Windows binaries execute through interop, like the other
// native Windows build scripts).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { toWindowsPath, toWslPath } = require('../runtime/windowsPath');
const { execFileSync } = require('child_process');
const { createRequire } = require('module');

const { resolveWindowsNodeRuntimeSource } = require('./prepare-client-resources');
const { WINDOWS_SENDER_EXECUTABLE_NAME } = require('../../js/utils/NativeSenderRuntimeResolver');
const {
  BUILD_INFO_SCHEMA_VERSION,
  SENDER_HOST_BASE_INPUTS,
  assertCleanRepository,
  createInputGraph,
  fileRecord
} = require('../native/native-artifact-provenance');

const projectRoot = path.resolve(__dirname, '..', '..');
const outputDir = path.join(projectRoot, 'build', 'native-sender-sea');
const bundlePath = path.join(outputDir, 'native-sender-bundle.cjs');
const seaConfigPath = path.join(outputDir, 'sea-config.json');
const seaBlobPath = path.join(outputDir, 'native-sender.blob');
const executablePath = path.join(outputDir, WINDOWS_SENDER_EXECUTABLE_NAME);
const buildInfoPath = path.join(outputDir, 'build-info.json');
const entryPoint = path.join(projectRoot, 'mediasoup-sender-utility-process.js');

const NODE_SEA_SENTINEL_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const PE_SECURITY_DIRECTORY_INDEX = 4;
function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function resolveBuildPackageVersion(packageName) {
  const packageRoot = path.join(projectRoot, 'package.json');
  const packageRequire = createRequire(packageRoot);
  const packageJsonPath = packageRequire.resolve(`${packageName}/package.json`);
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  if (typeof packageJson.version !== 'string' || packageJson.version === '') {
    throw new Error(`${packageName} package version is required`);
  }
  return packageJson.version;
}

function resolveBuildPackageIdentity(packageName) {
  const packageRoot = path.join(projectRoot, 'package.json');
  const packageRequire = createRequire(packageRoot);
  const packageJsonPath = packageRequire.resolve(`${packageName}/package.json`);
  return {
    version: resolveBuildPackageVersion(packageName),
    packageJsonSha256: sha256(packageJsonPath)
  };
}

function createNativeSenderCacheKey({
  resolveRuntime = resolveWindowsNodeRuntimeSource,
  executeFile = execFileSync,
  readBytes = fs.readFileSync,
  resolvePackageVersion = resolveBuildPackageVersion
} = {}) {
  const runtimeSource = resolveRuntime();
  const nodePath = runtimeSource.nodeExePath;
  const expectedVersion = require('../../package.json').engines.node;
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
    throw new Error(`Failed to execute Windows Node runtime ${nodePath}`, { cause });
  }
  const nodeVersion = String(stdout).trim();
  if (nodeVersion !== `v${expectedVersion}`) {
    throw new Error(`Windows Node runtime ${nodePath} is ${nodeVersion || 'empty'}, expected v${expectedVersion}`);
  }
  const nodeSha256 = crypto.createHash('sha256').update(readBytes(nodePath)).digest('hex');
  return JSON.stringify({
    nodeVersion,
    nodeSha256,
    esbuildVersion: resolvePackageVersion('esbuild'),
    postjectVersion: resolvePackageVersion('postject')
  });
}

function bundleSenderScript() {
  const esbuild = require('esbuild');
  const result = esbuild.buildSync({
    entryPoints: [entryPoint],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    outfile: bundlePath,
    sourcemap: false,
    minify: false,
    logLevel: 'warning',
    metafile: true
  });
  if (result.errors && result.errors.length > 0) {
    throw new Error(`esbuild reported errors bundling the sender script: ${JSON.stringify(result.errors)}`);
  }
  return Object.keys(result.metafile.inputs)
    .map((input) => path.relative(projectRoot, path.resolve(projectRoot, input)).replace(/\\/gu, '/'))
    .sort();
}

function resolveProbeAddonPath(addonPath) {
  if (process.platform === 'win32') return addonPath;
  return toWslPath(addonPath);
}

function generateSeaBlob(windowsNodeExePath) {
  const seaConfig = {
    main: path.basename(bundlePath),
    output: path.basename(seaBlobPath),
    disableExperimentalSEAWarning: true
  };
  fs.writeFileSync(seaConfigPath, JSON.stringify(seaConfig, null, 2) + '\n', 'utf8');
  execFileSync(windowsNodeExePath, ['--experimental-sea-config', path.basename(seaConfigPath)], {
    cwd: outputDir,
    stdio: ['ignore', 'inherit', 'inherit']
  });
  if (!fs.existsSync(seaBlobPath)) {
    throw new Error(`SEA blob was not produced: ${seaBlobPath}`);
  }
}

// The copied node.exe carries the Node.js Authenticode signature, which blob
// injection invalidates. Strip the certificate table so the artifact is
// cleanly unsigned; release signing re-signs it like every other executable.
function stripAuthenticodeSignature(peFilePath) {
  const buffer = fs.readFileSync(peFilePath);
  if (buffer.length < 0x40 || buffer.readUInt16LE(0) !== 0x5a4d) {
    throw new Error(`Not a PE executable: ${peFilePath}`);
  }

  const peHeaderOffset = buffer.readUInt32LE(0x3c);
  if (buffer.readUInt32LE(peHeaderOffset) !== 0x00004550) {
    throw new Error(`Missing PE signature: ${peFilePath}`);
  }

  const optionalHeaderOffset = peHeaderOffset + 24;
  const magic = buffer.readUInt16LE(optionalHeaderOffset);
  if (magic !== 0x20b) {
    throw new Error(`Expected PE32+ (x64) executable, got optional-header magic 0x${magic.toString(16)}: ${peFilePath}`);
  }

  const dataDirectoryOffset = optionalHeaderOffset + 112;
  const securityEntryOffset = dataDirectoryOffset + PE_SECURITY_DIRECTORY_INDEX * 8;
  const certificateTableOffset = buffer.readUInt32LE(securityEntryOffset);
  const certificateTableSize = buffer.readUInt32LE(securityEntryOffset + 4);

  if (certificateTableSize === 0) {
    return { stripped: false };
  }

  buffer.writeUInt32LE(0, securityEntryOffset);
  buffer.writeUInt32LE(0, securityEntryOffset + 4);

  // The attribute certificate table lives at the end of the file; drop it
  // entirely when it does so the stripped bytes are not left behind.
  const endsAtEof = certificateTableOffset + certificateTableSize === buffer.length;
  const output = endsAtEof ? buffer.subarray(0, certificateTableOffset) : buffer;
  fs.writeFileSync(peFilePath, output);
  return { stripped: true, truncated: endsAtEof, certificateTableSize };
}

async function injectSeaBlob() {
  const rootRequire = createRequire(path.join(projectRoot, 'package.json'));
  let postject;
  try {
    postject = rootRequire('postject');
  } catch (error) {
    throw new Error(`postject is required to build the native sender executable: ${error.message}`);
  }

  await postject.inject(executablePath, 'NODE_SEA_BLOB', fs.readFileSync(seaBlobPath), {
    sentinelFuse: NODE_SEA_SENTINEL_FUSE,
    machoSegmentName: undefined
  });
}

function appendSharedWslEnvVars(existingWslEnv, varNames) {
  const parts = typeof existingWslEnv === 'string' && existingWslEnv.trim() !== ''
    ? existingWslEnv.split(':')
    : [];
  for (const name of varNames) {
    if (!parts.some((part) => part === name || part.startsWith(`${name}/`))) {
      parts.push(name);
    }
  }
  return parts.join(':');
}

// Prove the executable launches and initializes the native sender addon.
// This is the same probe contract the client uses for availability checks.
function probeExecutable() {
  const { spawnSync } = require('child_process');
  const probeEnvVars = [
    'SPEAKEASY_IS_PACKAGED',
    'SPEAKEASY_RESOURCES_PATH',
    'SPEAKEASY_APP_ROOT',
    'SPEAKEASY_NATIVE_LOG_DIR'
  ];
  const probeLogDir = path.join(outputDir, 'probe-logs');
  fs.mkdirSync(probeLogDir, { recursive: true });
  const result = spawnSync(executablePath, ['--probe-native-sender'], {
    cwd: outputDir,
    env: {
      ...process.env,
      SPEAKEASY_IS_PACKAGED: '0',
      SPEAKEASY_RESOURCES_PATH: '',
      SPEAKEASY_APP_ROOT: toWindowsPath(projectRoot),
      SPEAKEASY_NATIVE_LOG_DIR: toWindowsPath(probeLogDir),
      // Windows binaries launched through WSL interop only receive env vars
      // listed in WSLENV.
      WSLENV: appendSharedWslEnvVars(process.env.WSLENV, probeEnvVars)
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60000
  });

  if (result.error) {
    throw new Error(`native sender executable probe failed to launch: ${result.error.message}`);
  }

  const stdout = (result.stdout || '').trim();
  const lastLine = stdout.split(/\r?\n/).filter(Boolean).at(-1) || '';
  let probe;
  try {
    probe = JSON.parse(lastLine);
  } catch (error) {
    throw new Error(
      `native sender executable probe returned invalid JSON (${error.message}). ` +
      `status=${result.status} stdout tail=${lastLine} stderr tail=${(result.stderr || '').trim().split(/\r?\n/).slice(-5).join(' | ')}`
    );
  }
  if (!probe.ok) {
    throw new Error(`native sender executable probe failed: ${probe.code || 'UNKNOWN'} ${probe.message || ''}`);
  }
  return probe;
}

async function main() {
  const buildCommit = assertCleanRepository(projectRoot);
  const runtimeSource = resolveWindowsNodeRuntimeSource();
  const windowsNodeExePath = runtimeSource.nodeExePath;

  fs.rmSync(outputDir, { recursive: true, force: true });
  fs.mkdirSync(outputDir, { recursive: true });

  console.log(`[native-sender-exe] Bundling ${path.relative(projectRoot, entryPoint)}...`);
  const bundledInputs = bundleSenderScript();

  console.log(`[native-sender-exe] Generating SEA blob with ${windowsNodeExePath}...`);
  generateSeaBlob(windowsNodeExePath);

  console.log(`[native-sender-exe] Assembling ${WINDOWS_SENDER_EXECUTABLE_NAME}...`);
  fs.copyFileSync(windowsNodeExePath, executablePath);
  fs.chmodSync(executablePath, 0o755);
  const signature = stripAuthenticodeSignature(executablePath);
  if (signature.stripped) {
    console.log(`[native-sender-exe] Stripped Node.js Authenticode signature (${signature.certificateTableSize} bytes).`);
  }
  await injectSeaBlob();

  console.log('[native-sender-exe] Probing executable launch + addon initialization...');
  const probe = probeExecutable();
  console.log(`[native-sender-exe] Probe ok: addon=${probe.addonPath}, node=${probe.nodeVersion}`);

  const inputGraph = createInputGraph({
    rootDir: projectRoot,
    platform: 'win32',
    artifact: 'senderHost',
    commit: buildCommit,
    inputs: [...new Set([...SENDER_HOST_BASE_INPUTS, ...bundledInputs])].sort()
  });
  const buildInfo = {
    schemaVersion: BUILD_INFO_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    buildCommit,
    repositoryClean: true,
    inputGraph,
    toolchain: {
      esbuild: resolveBuildPackageIdentity('esbuild'),
      nodeRuntime: {
        source: runtimeSource.sourceName,
        path: path.basename(windowsNodeExePath),
        version: probe.nodeVersion,
        sha256: sha256(windowsNodeExePath)
      },
      postject: resolveBuildPackageIdentity('postject')
    },
    outputs: {
      executable: fileRecord(projectRoot, executablePath),
      bundle: fileRecord(projectRoot, bundlePath),
      seaBlob: fileRecord(projectRoot, seaBlobPath)
    },
    launchProbe: {
      ok: true,
      addonPath: path.basename(resolveProbeAddonPath(probe.addonPath)),
      addonSha256: sha256(resolveProbeAddonPath(probe.addonPath)),
      nodeVersion: probe.nodeVersion
    }
  };
  fs.writeFileSync(buildInfoPath, JSON.stringify(buildInfo, null, 2) + '\n', 'utf8');

  console.log(`[native-sender-exe] Output: ${path.relative(projectRoot, executablePath)} (${buildInfo.outputs.executable.size} bytes)`);
  console.log(`[native-sender-exe] SHA-256: ${buildInfo.outputs.executable.sha256}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error('[native-sender-exe] Failed to build native sender executable.');
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = {
  createNativeSenderCacheKey,
  stripAuthenticodeSignature
};
