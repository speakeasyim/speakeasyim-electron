'use strict';

const fs = require('fs');
const path = require('path');
const {
  collectRuntimeInventory,
  sha256File
} = require('./runtime-inventory');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const STOCK_RUNTIME_CONTRACT_ID = 'speakeasy-stock-electron-package-v1';
const STOCK_RUNTIME_MANIFEST_SCHEMA_VERSION = 1;
const STOCK_RUNTIME_VERSIONS = Object.freeze({ electron: '43.8.13', chrome: '150.0.7871.250', node: '24.22.3' });
const STOCK_RUNTIME_PLATFORMS = Object.freeze({
  'win32-x64': Object.freeze({ executableName: 'electron.exe', manifestName: 'stock-electron-runtime-manifest.json' }),
  'linux-x64': Object.freeze({ executableName: 'electron', manifestName: 'stock-electron-runtime-linux-x64-manifest.json' })
});

function requireStockRuntimePlatform({ platform, architecture }) {
  const runtimePlatform = STOCK_RUNTIME_PLATFORMS[`${platform}-${architecture}`];
  if (!runtimePlatform) throw new Error(`stock Electron runtime platform is unsupported: ${platform}-${architecture}`);
  return runtimePlatform;
}

function getStockElectronManifestPath(options) {
  return path.join(PROJECT_ROOT, 'config', requireStockRuntimePlatform(options).manifestName);
}

function assertExactKeys(value, expectedKeys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const actual = Object.keys(value).sort();
  const expected = [...expectedKeys].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label} has schema drift: expected ${expected.join(', ')}, received ${actual.join(', ')}`);
  }
}

function assertSha256(value, label) {
  if (!/^[a-f0-9]{64}$/u.test(value)) throw new Error(`${label} must be a lowercase SHA-256 digest`);
}

function assertPositiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a positive integer`);
}

function resolveAuthorityPath(manifestPath, relativePath, label) {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.trim() !== relativePath || path.isAbsolute(relativePath)) {
    throw new Error(`${label} must be a normalized relative path`);
  }
  const resolved = path.resolve(path.dirname(manifestPath), relativePath);
  const relative = path.relative(PROJECT_ROOT, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`${label} escapes the repository authority root`);
  }
  return resolved;
}

function fileRecord(manifestPath, filePath) {
  const resolved = path.resolve(filePath);
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Error(`stock runtime input is missing: ${resolved}`);
  const relative = path.relative(path.dirname(manifestPath), resolved).split(path.sep).join('/');
  if (!relative || path.isAbsolute(relative)) throw new Error(`stock runtime input cannot be encoded: ${resolved}`);
  return { path: relative, size: stat.size, sha256: sha256File(resolved) };
}

function verifyFileRecord(record, manifestPath, label) {
  assertExactKeys(record, ['path', 'sha256', 'size'], label);
  assertPositiveInteger(record.size, `${label}.size`);
  assertSha256(record.sha256, `${label}.sha256`);
  const filePath = resolveAuthorityPath(manifestPath, record.path, `${label}.path`);
  const stat = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size !== record.size || sha256File(filePath) !== record.sha256) {
    throw new Error(`${label} does not match its file`);
  }
  return filePath;
}

function createStockElectronManifest({ platform, architecture, manifestPath, archivePath, extractedDirectory, chromeVersion, nodeVersion }) {
  const runtimePlatform = requireStockRuntimePlatform({ platform, architecture });
  if (chromeVersion !== STOCK_RUNTIME_VERSIONS.chrome || nodeVersion !== STOCK_RUNTIME_VERSIONS.node) {
    throw new Error('stock runtime version authority is invalid');
  }
  const resolvedManifestPath = path.resolve(manifestPath);
  const rootPackagePath = path.join(PROJECT_ROOT, 'package.json');
  const lockfilePath = path.join(PROJECT_ROOT, 'package-lock.json');
  const electronPackagePath = path.join(PROJECT_ROOT, 'node_modules', 'electron', 'package.json');
  const checksumsPath = path.join(PROJECT_ROOT, 'node_modules', 'electron', 'checksums.json');
  const rootPackage = JSON.parse(fs.readFileSync(rootPackagePath, 'utf8'));
  const lockfile = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
  const electronPackage = JSON.parse(fs.readFileSync(electronPackagePath, 'utf8'));
  const checksums = JSON.parse(fs.readFileSync(checksumsPath, 'utf8'));
  const electronSpecifier = rootPackage.devDependencies?.electron;
  const locked = lockfile.packages?.['node_modules/electron'];
  if (electronSpecifier !== STOCK_RUNTIME_VERSIONS.electron || electronPackage.version !== electronSpecifier || locked?.version !== electronSpecifier) {
    throw new Error(`stock Electron package declaration, lock, and installation must equal ${STOCK_RUNTIME_VERSIONS.electron}`);
  }
  const archiveName = `electron-v${electronSpecifier}-${platform}-${architecture}.zip`;
  const officialArchiveSha256 = checksums[archiveName];
  assertSha256(officialArchiveSha256, `checksums.${archiveName}`);
  const resolvedArchivePath = path.resolve(archivePath);
  if (path.basename(resolvedArchivePath) !== archiveName || sha256File(resolvedArchivePath) !== officialArchiveSha256) {
    throw new Error('stock Electron archive does not match the official package checksum');
  }
  const resolvedExtractedDirectory = path.resolve(extractedDirectory);
  const executablePath = path.join(resolvedExtractedDirectory, runtimePlatform.executableName);
  const executableStat = fs.statSync(executablePath, { throwIfNoEntry: false });
  if (!executableStat?.isFile()) throw new Error('stock Electron executable is missing');
  const extractedRelative = path.relative(path.dirname(resolvedManifestPath), resolvedExtractedDirectory).split(path.sep).join('/');
  return {
    schemaVersion: STOCK_RUNTIME_MANIFEST_SCHEMA_VERSION,
    contractId: STOCK_RUNTIME_CONTRACT_ID,
    runtimeKind: 'stock-electron-package',
    runtimeVersions: {
      electron: electronSpecifier,
      chrome: chromeVersion,
      node: nodeVersion
    },
    packageAuthority: {
      rootPackage: fileRecord(resolvedManifestPath, rootPackagePath),
      lockfile: fileRecord(resolvedManifestPath, lockfilePath),
      electronPackage: fileRecord(resolvedManifestPath, electronPackagePath),
      checksums: fileRecord(resolvedManifestPath, checksumsPath),
      npmResolved: locked.resolved,
      npmIntegrity: locked.integrity,
      officialArchiveSha256
    },
    runtime: {
      platform,
      architecture,
      archive: fileRecord(resolvedManifestPath, resolvedArchivePath),
      extractedDirectory: extractedRelative,
      executable: {
        relativePath: runtimePlatform.executableName,
        size: executableStat.size,
        sha256: sha256File(executablePath)
      },
      inventory: collectRuntimeInventory(resolvedExtractedDirectory)
    }
  };
}

function loadStockElectronPackageAuthority({ platform, architecture, manifestPath }) {
  const runtimePlatform = requireStockRuntimePlatform({ platform, architecture });
  const resolvedManifestPath = path.resolve(manifestPath ?? getStockElectronManifestPath({ platform, architecture }));
  const manifest = JSON.parse(fs.readFileSync(resolvedManifestPath, 'utf8'));
  assertExactKeys(manifest, ['contractId', 'packageAuthority', 'runtime', 'runtimeKind', 'runtimeVersions', 'schemaVersion'], 'stock runtime manifest');
  if (
    manifest.schemaVersion !== STOCK_RUNTIME_MANIFEST_SCHEMA_VERSION ||
    manifest.contractId !== STOCK_RUNTIME_CONTRACT_ID ||
    manifest.runtimeKind !== 'stock-electron-package'
  ) throw new Error('stock runtime manifest identity is invalid');
  assertExactKeys(manifest.runtime, ['architecture', 'archive', 'executable', 'extractedDirectory', 'inventory', 'platform'], 'runtime');
  if (manifest.runtime.platform !== platform || manifest.runtime.architecture !== architecture) {
    throw new Error('stock runtime platform authority is invalid');
  }
  assertExactKeys(manifest.runtimeVersions, ['chrome', 'electron', 'node'], 'runtimeVersions');
  if (
    manifest.runtimeVersions.electron !== STOCK_RUNTIME_VERSIONS.electron ||
    manifest.runtimeVersions.chrome !== STOCK_RUNTIME_VERSIONS.chrome ||
    manifest.runtimeVersions.node !== STOCK_RUNTIME_VERSIONS.node
  ) throw new Error('stock runtime version authority is invalid');
  assertExactKeys(
    manifest.packageAuthority,
    ['checksums', 'electronPackage', 'lockfile', 'npmIntegrity', 'npmResolved', 'officialArchiveSha256', 'rootPackage'],
    'packageAuthority'
  );
  for (const name of ['rootPackage', 'lockfile', 'electronPackage', 'checksums']) {
    verifyFileRecord(manifest.packageAuthority[name], resolvedManifestPath, `packageAuthority.${name}`);
  }
  assertSha256(manifest.packageAuthority.officialArchiveSha256, 'packageAuthority.officialArchiveSha256');
  const rootPackage = JSON.parse(fs.readFileSync(resolveAuthorityPath(resolvedManifestPath, manifest.packageAuthority.rootPackage.path, 'rootPackage.path'), 'utf8'));
  const lockfile = JSON.parse(fs.readFileSync(resolveAuthorityPath(resolvedManifestPath, manifest.packageAuthority.lockfile.path, 'lockfile.path'), 'utf8'));
  const electronPackage = JSON.parse(fs.readFileSync(resolveAuthorityPath(resolvedManifestPath, manifest.packageAuthority.electronPackage.path, 'electronPackage.path'), 'utf8'));
  const checksums = JSON.parse(fs.readFileSync(resolveAuthorityPath(resolvedManifestPath, manifest.packageAuthority.checksums.path, 'checksums.path'), 'utf8'));
  const locked = lockfile.packages?.['node_modules/electron'];
  const archiveName = `electron-v${STOCK_RUNTIME_VERSIONS.electron}-${platform}-${architecture}.zip`;
  if (
    rootPackage.devDependencies?.electron !== STOCK_RUNTIME_VERSIONS.electron ||
    electronPackage.version !== STOCK_RUNTIME_VERSIONS.electron ||
    locked?.version !== STOCK_RUNTIME_VERSIONS.electron ||
    locked.resolved !== manifest.packageAuthority.npmResolved ||
    locked.integrity !== manifest.packageAuthority.npmIntegrity ||
    checksums[archiveName] !== manifest.packageAuthority.officialArchiveSha256
  ) throw new Error('stock Electron package authority does not match the pinned installation');
  const archivePath = verifyFileRecord(manifest.runtime.archive, resolvedManifestPath, 'runtime.archive');
  if (path.basename(archivePath) !== archiveName || manifest.runtime.archive.sha256 !== manifest.packageAuthority.officialArchiveSha256) {
    throw new Error('stock runtime archive authority is invalid');
  }
  assertExactKeys(manifest.runtime.executable, ['relativePath', 'sha256', 'size'], 'runtime.executable');
  assertExactKeys(manifest.runtime.inventory, ['fileCount', 'sha256'], 'runtime.inventory');
  assertPositiveInteger(manifest.runtime.executable.size, 'runtime.executable.size');
  assertPositiveInteger(manifest.runtime.inventory.fileCount, 'runtime.inventory.fileCount');
  assertSha256(manifest.runtime.executable.sha256, 'runtime.executable.sha256');
  assertSha256(manifest.runtime.inventory.sha256, 'runtime.inventory.sha256');
  if (manifest.runtime.executable.relativePath !== runtimePlatform.executableName) throw new Error('stock runtime executable name is invalid');
  const extractedDirectory = resolveAuthorityPath(resolvedManifestPath, manifest.runtime.extractedDirectory, 'runtime.extractedDirectory');
  const executablePath = path.join(extractedDirectory, manifest.runtime.executable.relativePath);
  return { manifest, manifestPath: resolvedManifestPath, archivePath, extractedDirectory, executablePath };
}

function loadStockElectronManifest({ platform, architecture, manifestPath }) {
  const authority = loadStockElectronPackageAuthority({ platform, architecture, manifestPath });
  const { manifest, extractedDirectory, executablePath } = authority;
  if (!fs.statSync(extractedDirectory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`stock runtime extraction is absent: ${extractedDirectory}; run node scripts/runtime/extract-stock-electron-runtime.js --platform=${platform} --architecture=${architecture}`);
  }
  const executableStat = fs.statSync(executablePath, { throwIfNoEntry: false });
  if (
    !executableStat?.isFile() ||
    executableStat.size !== manifest.runtime.executable.size ||
    sha256File(executablePath) !== manifest.runtime.executable.sha256
  ) throw new Error('stock runtime executable does not match the manifest');
  const inventory = collectRuntimeInventory(extractedDirectory);
  if (inventory.fileCount !== manifest.runtime.inventory.fileCount || inventory.sha256 !== manifest.runtime.inventory.sha256) {
    throw new Error('stock runtime inventory does not match the manifest');
  }
  return authority;
}

function resolveStockElectronRuntime(options) {
  return loadStockElectronManifest(options);
}

function stockRuntimeMirrorMismatch(kind, mirrorDirectory) {
  const error = new Error(`stock runtime mirror ${kind} mismatch: ${mirrorDirectory}`);
  error.code = `STOCK_RUNTIME_MIRROR_${kind.toUpperCase()}_MISMATCH`;
  return error;
}

function verifyStockRuntimeMirror(mirrorDirectory, manifest) {
  const executablePath = path.join(mirrorDirectory, manifest.runtime.executable.relativePath);
  const executableStat = fs.statSync(executablePath, { throwIfNoEntry: false });
  if (
    !executableStat?.isFile() ||
    executableStat.size !== manifest.runtime.executable.size ||
    sha256File(executablePath) !== manifest.runtime.executable.sha256
  ) throw stockRuntimeMirrorMismatch('executable', mirrorDirectory);
  const inventory = collectRuntimeInventory(mirrorDirectory);
  if (inventory.fileCount !== manifest.runtime.inventory.fileCount || inventory.sha256 !== manifest.runtime.inventory.sha256) {
    throw stockRuntimeMirrorMismatch('inventory', mirrorDirectory);
  }
  return executablePath;
}

function resolveWindowsLocalStockElectronRuntime(options) {
  if (options.platform !== 'win32') throw new Error('Windows-local stock runtime requires win32');
  const authority = resolveStockElectronRuntime(options);
  const localAppData = process.env.LOCALAPPDATA;
  if (typeof localAppData !== 'string' || !path.isAbsolute(localAppData)) {
    throw new Error('Windows-local stock runtime requires an absolute LOCALAPPDATA path');
  }
  const mirrorParent = path.join(localAppData, 'Speakeasy', 'electron-runtime');
  const mirrorName = `stock-win32-${options.architecture}-${authority.manifest.runtimeVersions.electron}-${authority.manifest.runtime.executable.sha256.slice(0, 16)}`;
  const mirrorDirectory = path.join(mirrorParent, mirrorName);
  if (!fs.existsSync(mirrorDirectory)) {
    fs.mkdirSync(mirrorParent, { recursive: true });
    const stagingDirectory = fs.mkdtempSync(path.join(mirrorParent, `${mirrorName}-staging-`));
    fs.cpSync(authority.extractedDirectory, stagingDirectory, { recursive: true });
    verifyStockRuntimeMirror(stagingDirectory, authority.manifest);
    fs.renameSync(stagingDirectory, mirrorDirectory);
  }
  const executablePath = verifyStockRuntimeMirror(mirrorDirectory, authority.manifest);
  return { ...authority, extractedDirectory: mirrorDirectory, executablePath };
}

module.exports = {
  getStockElectronManifestPath,
  STOCK_RUNTIME_CONTRACT_ID,
  STOCK_RUNTIME_VERSIONS,
  STOCK_RUNTIME_MANIFEST_SCHEMA_VERSION,
  createStockElectronManifest,
  loadStockElectronPackageAuthority,
  loadStockElectronManifest,
  verifyStockRuntimeMirror,
  resolveStockElectronRuntime,
  resolveWindowsLocalStockElectronRuntime
};
