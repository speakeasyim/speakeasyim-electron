#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const productionProjectRoot = path.resolve(__dirname, '..');

const requiredExports = [
  'initialize',
  'close',
  'registerCallback',
  'loadDevice',
  'createSendTransport',
  'produceVideo',
  'produceAudio',
  'feedEncodedFrame',
  'feedAudioFrame',
  'resolveTransportConnect',
  'rejectTransportConnect',
  'resolveProduce',
  'rejectProduce',
  'requestKeyframe',
  'pause',
  'resume',
  'collectStats',
  'isInitialized',
  'isProducing',
  'isProducingAudio'
];

const currentContractExports = [
  ...requiredExports,
  'installMediaEncryptionKey',
  'getRateControlCursorSnapshot',
  'getNativeSink'
];

function createRelative(projectRoot) {
  return (filePath) => path.relative(projectRoot, filePath).replace(/\\/g, '/');
}

function isElfSharedObject(filePath, fsOps) {
  const descriptor = fsOps.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(4);
    const bytesRead = fsOps.readSync(descriptor, header, 0, header.length, 0);
    return bytesRead === 4
      && header[0] === 0x7f
      && header[1] === 0x45
      && header[2] === 0x4c
      && header[3] === 0x46;
  } finally {
    fsOps.closeSync(descriptor);
  }
}

function newestMtimeMs(filePaths, fsOps, relative) {
  let newest = 0;
  for (const filePath of filePaths) {
    if (!fsOps.existsSync(filePath)) continue;
    const stats = fsOps.lstatSync(filePath);
    if (stats.isSymbolicLink()) {
      throw new Error(`Symbolic links are not supported in Linux sender build inputs: ${relative(filePath)}`);
    }
    if (stats.isDirectory()) {
      const descendants = fsOps.readdirSync(filePath, { withFileTypes: true })
        .map((entry) => path.join(filePath, entry.name));
      newest = Math.max(newest, newestMtimeMs(descendants, fsOps, relative));
    } else {
      newest = Math.max(newest, stats.mtimeMs);
    }
  }
  return newest;
}

function readUnresolvedLoaderSymbols(filePath) {
  const output = execFileSync('ldd', ['-r', filePath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => line.startsWith('undefined symbol: '))
    .map((line) => line.replace(/^undefined symbol:\s+/, '').split(/\s+/)[0])
    .filter(Boolean);
}

function isExpectedNodeRuntimeSymbol(symbol) {
  return ['napi_', 'node_api_', 'node_module_'].some((prefix) => symbol.startsWith(prefix));
}

function validateLinuxRuntimeArtifact(options = {}) {
  const projectRoot = path.resolve(options.projectRoot || productionProjectRoot);
  const fsOps = options.fsOps || fs;
  const readSymbols = options.readSymbols || readUnresolvedLoaderSymbols;
  const loadAddon = options.loadAddon || ((artifactPath) => require(artifactPath));
  const relative = createRelative(projectRoot);
  const candidates = options.candidates || [
    path.join(projectRoot, 'build', 'linux', 'Release', 'mediasoup_sender.node'),
    path.join(projectRoot, 'prebuilds', 'linux-x64', 'node.napi.node')
  ];
  const artifactPath = candidates.find((candidate) => fsOps.existsSync(candidate));
  if (!artifactPath) {
    throw new Error(`Missing Linux sender runtime artifact. Expected one of: ${candidates.map(relative).join(', ')}`);
  }
  if (!isElfSharedObject(artifactPath, fsOps)) {
    throw new Error(`Artifact is not an ELF shared object: ${relative(artifactPath)}`);
  }
  const unexpectedUndefinedSymbols = readSymbols(artifactPath)
    .filter((symbol) => !isExpectedNodeRuntimeSymbol(symbol));
  if (unexpectedUndefinedSymbols.length > 0) {
    throw new Error(`Unexpected unresolved runtime symbols in ${relative(artifactPath)}: ${unexpectedUndefinedSymbols.join(', ')}`);
  }
  const linuxDependencyRoot = path.join(projectRoot, 'deps-linux');
  if (!fsOps.existsSync(linuxDependencyRoot)) {
    throw new Error('Missing Linux dependency bundle: deps-linux');
  }
  const dependencyStat = fsOps.lstatSync(linuxDependencyRoot);
  if (dependencyStat.isSymbolicLink()) {
    throw new Error('Symbolic links are not supported in Linux sender build inputs: deps-linux');
  }
  if (!dependencyStat.isDirectory()) {
    throw new Error('Linux dependency bundle is not a directory: deps-linux');
  }
  const artifactMtimeMs = fsOps.statSync(artifactPath).mtimeMs;
  const buildInputMtimeMs = newestMtimeMs([
    path.join(projectRoot, 'CMakeLists.txt'),
    path.join(projectRoot, 'package.json'),
    path.join(projectRoot, 'package-lock.json'),
    path.join(projectRoot, 'src'),
    path.join(projectRoot, '..', 'shared_abi'),
    linuxDependencyRoot
  ], fsOps, relative);
  if (buildInputMtimeMs > artifactMtimeMs) {
    throw new Error(
      `Sender runtime artifact is stale: ${relative(artifactPath)} is older than native sender source, ` +
      'build metadata, shared ABI, or the Linux dependency bundle'
    );
  }
  const addon = loadAddon(artifactPath);
  const missingExports = requiredExports.filter((name) => typeof addon[name] !== 'function');
  if (missingExports.length > 0) {
    throw new Error(`Missing sender exports: ${missingExports.join(', ')}`);
  }
  const fullContractMissing = currentContractExports.filter((name) => typeof addon[name] !== 'function');
  if (fullContractMissing.length > 0) {
    throw new Error(`Current full sender contract exports are missing: ${fullContractMissing.join(', ')}`);
  }
  return Object.freeze({ artifactPath, relativeArtifactPath: relative(artifactPath) });
}

function main() {
  const result = validateLinuxRuntimeArtifact();
  console.log('[mediasoup-sender:linux-runtime] Current full sender contract exports are present');
  console.log(`[mediasoup-sender:linux-runtime] Loaded ${result.relativeArtifactPath}`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[mediasoup-sender:linux-runtime] ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  requiredExports,
  currentContractExports,
  validateLinuxRuntimeArtifact
};
