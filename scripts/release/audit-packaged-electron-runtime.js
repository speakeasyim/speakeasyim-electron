'use strict';

const fs = require('fs');
const path = require('path');
const {
  sha256File
} = require('../runtime/runtime-inventory');
const {
  getStockElectronManifestPath,
  resolveStockElectronRuntime
} = require('../runtime/stock-electron-runtime');
const { resolveClientInstallIdentity } = require('../../shared/clientInstallIdentity');

const INVARIANT_RUNTIME_FILES = Object.freeze([
  'chrome_100_percent.pak',
  'chrome_200_percent.pak',
  'icudtl.dat',
  'resources.pak',
  'snapshot_blob.bin',
  'v8_context_snapshot.bin'
]);

function auditPackagedElectronRuntime(options) {
  const platformKey = options.platformKey;
  const identity = resolveClientInstallIdentity(options.identityKey);
  const packagedRoot = path.resolve(options.packagedRoot);
  const [platform, architecture] = platformKey.split('-');
  const manifestPath = options.manifestPath ?? getStockElectronManifestPath({ platform, architecture });
  const runtime = resolveStockElectronRuntime({ platform, architecture, manifestPath });
  const embeddedManifestPath = path.join(packagedRoot, 'resources', 'electron-runtime-manifest.json');
  if (!fs.existsSync(embeddedManifestPath)) {
    throw new Error(`Packaged Electron runtime manifest is missing: ${embeddedManifestPath}`);
  }
  if (!fs.readFileSync(embeddedManifestPath).equals(fs.readFileSync(manifestPath))) {
    throw new Error('Packaged Electron runtime manifest differs from the tracked authority');
  }
  const executableName = platform === 'win32'
    ? `${identity.executableName}.exe`
    : identity.appName;
  const packagedExecutable = path.join(packagedRoot, executableName);
  if (!fs.statSync(packagedExecutable, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Packaged Electron executable is missing: ${packagedExecutable}`);
  }
  let comparedFiles = 0;
  for (const relativePath of INVARIANT_RUNTIME_FILES) {
    const sourcePath = path.join(runtime.extractedDirectory, relativePath);
    if (!fs.existsSync(sourcePath)) {
      continue;
    }
    const packagedPath = path.join(packagedRoot, relativePath);
    if (!fs.existsSync(packagedPath) || sha256File(packagedPath) !== sha256File(sourcePath)) {
      throw new Error(`Packaged Electron runtime identity mismatch: ${relativePath}`);
    }
    comparedFiles += 1;
  }
  if (comparedFiles < 3) {
    throw new Error(`Packaged Electron runtime identity had only ${comparedFiles} invariant files`);
  }
  return {
    comparedFiles,
    embeddedManifestPath,
    packagedExecutable,
    runtimeKey: `${platform}-${architecture}`
  };
}

function main() {
  const platformArg = process.argv.find((argument) => argument.startsWith('--platform='));
  const identityArg = process.argv.find((argument) => argument.startsWith('--identity='));
  const packagedRoot = process.argv.slice(2).find((argument) => !argument.startsWith('--'));
  if (!platformArg || !identityArg || !packagedRoot) {
    throw new Error('Usage: audit-packaged-electron-runtime.js --platform=<platform-arch> --identity=<release|test> <packaged-root>');
  }
  const result = auditPackagedElectronRuntime({
    platformKey: platformArg.slice('--platform='.length),
    identityKey: identityArg.slice('--identity='.length),
    packagedRoot
  });
  console.log(`PASS Electron package identity: ${result.runtimeKey}, ${result.comparedFiles} invariant files`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { INVARIANT_RUNTIME_FILES, auditPackagedElectronRuntime };
