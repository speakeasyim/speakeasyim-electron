#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const {
  DEFAULT_CLIENT_PLATFORM_KEY,
  getClientPlatformManifest,
  normalizeClientPlatformKey
} = require('./client-platform-manifest');
const {
  assertNativeBinaryIdentityMatchesPlatform,
  assertNativeBinaryMatchesPlatform,
  assertWindowsNsisElevateHelperIdentity,
  isWindowsNsisElevateHelper,
  readNativeBinaryIdentity
} = require('./client-resource-selection');

const projectRoot = path.resolve(__dirname, '..', '..');

function toPosix(filePath) {
  return filePath.replace(/\\/g, '/');
}

function relativeToRoot(filePath) {
  return toPosix(path.relative(projectRoot, filePath));
}

function walkFiles(rootDir) {
  const files = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
      } else if (entry.isFile()) {
        files.push(entryPath);
      }
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
}

function isBetterSqliteNativeBinary(filePath) {
  const normalized = toPosix(filePath).toLowerCase();
  return normalized.endsWith('/better_sqlite3.node') && normalized.includes('/better-sqlite3/');
}

function classifyFile(filePath) {
  const identity = readNativeBinaryIdentity(filePath);
  const extension = path.extname(filePath).toLowerCase();
  const baseName = path.basename(filePath).toLowerCase();
  return {
    filePath,
    extension,
    baseName,
    identity,
    isNativeNode: extension === '.node',
    isBetterSqlite: isBetterSqliteNativeBinary(filePath)
  };
}

function isTargetNativeFile(classified) {
  return classified.isNativeNode ||
    ['.dll', '.exe', '.so'].includes(classified.extension) ||
    classified.baseName.includes('.so.');
}

function findWindowsBundledNodeRuntime(rootDir) {
  const candidates = [
    path.join(rootDir, 'runtime', 'node'),
    path.join(rootDir, 'resources', 'runtime', 'node')
  ];
  return candidates.find((candidate) => fs.existsSync(path.join(candidate, 'node.exe'))) || null;
}

function findLinuxBundledNodeRuntime(rootDir) {
  const candidates = [
    path.join(rootDir, 'runtime', 'node'),
    path.join(rootDir, 'resources', 'runtime', 'node')
  ];
  return candidates.find((candidate) => fs.existsSync(path.join(candidate, 'bin', 'node'))) || null;
}

function assertWindowsBundledNodeRuntime(rootDir) {
  const runtimeDir = findWindowsBundledNodeRuntime(rootDir);
  if (!runtimeDir) {
    throw new Error(
      `Windows client artifact is missing bundled Node runtime: ${relativeToRoot(path.join(rootDir, 'resources', 'runtime', 'node', 'node.exe'))}`
    );
  }

  const nodeExePath = path.join(runtimeDir, 'node.exe');
  const licensePath = path.join(runtimeDir, 'LICENSE');
  assertNativeBinaryMatchesPlatform(nodeExePath, 'win32-x64');
  if (!fs.existsSync(licensePath)) {
    throw new Error(`Bundled Windows Node runtime is missing LICENSE: ${relativeToRoot(licensePath)}`);
  }
}

function assertWindowsNativeSenderExecutable(rootDir) {
  const candidates = [
    path.join(rootDir, 'speakeasy-native-sender.exe'),
    path.join(rootDir, 'resources', 'speakeasy-native-sender.exe')
  ];
  const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
  if (!executablePath) {
    throw new Error(
      `Windows client artifact is missing native sender executable: ${relativeToRoot(path.join(rootDir, 'resources', 'speakeasy-native-sender.exe'))}`
    );
  }

  assertNativeBinaryMatchesPlatform(executablePath, 'win32-x64');
}

function assertLinuxBundledNodeRuntime(rootDir) {
  const runtimeDir = findLinuxBundledNodeRuntime(rootDir);
  if (!runtimeDir) {
    throw new Error(
      `Linux client artifact is missing bundled Node runtime: ${relativeToRoot(path.join(rootDir, 'resources', 'runtime', 'node', 'bin', 'node'))}`
    );
  }

  const nodePath = path.join(runtimeDir, 'bin', 'node');
  const licensePath = path.join(runtimeDir, 'LICENSE');
  assertNativeBinaryMatchesPlatform(nodePath, 'linux-x64');
  if ((fs.statSync(nodePath).mode & 0o111) === 0) {
    throw new Error(`Bundled Linux Node runtime must be executable: ${relativeToRoot(nodePath)}`);
  }
  if (!fs.existsSync(licensePath)) {
    throw new Error(`Bundled Linux Node runtime is missing LICENSE: ${relativeToRoot(licensePath)}`);
  }
}

function auditClientPlatformBinaries(options = {}) {
  const platformKey = normalizeClientPlatformKey(options.platformKey || DEFAULT_CLIENT_PLATFORM_KEY);
  const platformManifest = getClientPlatformManifest(platformKey);
  const rootDir = path.resolve(options.rootDir || process.cwd());
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    throw new Error(`Binary audit root must be a directory: ${rootDir}`);
  }

  const files = walkFiles(rootDir);
  const classifiedFiles = files.map(classifyFile);
  for (const classified of classifiedFiles) {
    if (isWindowsNsisElevateHelper(path.relative(rootDir, classified.filePath), platformManifest.key)) {
      assertWindowsNsisElevateHelperIdentity(classified.identity, relativeToRoot(classified.filePath));
    } else if (isTargetNativeFile(classified) || classified.identity.format !== 'unknown') {
      assertNativeBinaryIdentityMatchesPlatform(classified.identity, relativeToRoot(classified.filePath), platformKey);
    }
  }

  if (platformManifest.key === DEFAULT_CLIENT_PLATFORM_KEY) {
    assertWindowsBundledNodeRuntime(rootDir);
    assertWindowsNativeSenderExecutable(rootDir);
  } else if (platformManifest.key === 'linux-x64') {
    assertLinuxBundledNodeRuntime(rootDir);
  }

  const betterSqliteBinaries = classifiedFiles.filter((classified) => classified.isBetterSqlite);
  if (options.requireBetterSqlite && betterSqliteBinaries.length === 0) {
    throw new Error(`Missing packaged better-sqlite3 native binary under ${relativeToRoot(rootDir)}`);
  }
  for (const classified of betterSqliteBinaries) {
    assertNativeBinaryIdentityMatchesPlatform(classified.identity, relativeToRoot(classified.filePath), platformKey);
  }

  return {
    rootDir,
    platformKey,
    filesChecked: classifiedFiles.length,
    nativeNodeFilesChecked: classifiedFiles.filter((classified) => classified.isNativeNode).length,
    betterSqliteBinariesChecked: betterSqliteBinaries.length
  };
}

function parseArgs(argv) {
  const args = {
    roots: []
  };
  for (const arg of argv) {
    if (!arg.startsWith('--')) {
      args.roots.push(arg);
      continue;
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

function main() {
  const args = parseArgs(process.argv.slice(2));
  const platformKey = normalizeClientPlatformKey(args.platform || DEFAULT_CLIENT_PLATFORM_KEY);
  const roots = args.roots.length > 0 ? args.roots : ['build/client-resources'];
  for (const root of roots) {
    const result = auditClientPlatformBinaries({
      platformKey,
      rootDir: path.resolve(projectRoot, root),
      requireBetterSqlite: Boolean(args['require-better-sqlite3'])
    });
    console.log(
      `[client-release] Binary platform audit passed for ${relativeToRoot(result.rootDir)} ` +
      `(${result.platformKey}, ${result.nativeNodeFilesChecked} native .node file(s), ` +
      `${result.betterSqliteBinariesChecked} better-sqlite3 file(s)).`
    );
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error('[client-release] Binary platform audit failed.');
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = {
  assertLinuxBundledNodeRuntime,
  assertWindowsBundledNodeRuntime,
  auditClientPlatformBinaries,
  classifyFile,
  isBetterSqliteNativeBinary,
  walkFiles
};
