#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const {
  assertNativeBinaryIdentityMatchesPlatform,
  assertWindowsNsisElevateHelperIdentity,
  classifyNativeBinaryIdentity,
  isWindowsNsisElevateHelper,
  readNativeBinaryIdentity
} = require('./client-resource-selection');
const { normalizeClientPlatformKey } = require('./client-platform-manifest');
const {
  inspectType2AppImageRegularEntries
} = require('./appimage-squashfs');
const {
  readValidatedMediasoupWorkerReceipt
} = require('../../mediasoupServer/lib/mediasoup/mediasoupWorkerBuildAuthority.cjs');

const projectRoot = path.resolve(__dirname, '..', '..');
const NATIVE_EXTENSIONS = new Set(['.node', '.dll', '.exe', '.so', '.dylib']);

function toPosix(filePath) {
  return String(filePath).replace(/\\/g, '/');
}

function relativeToRoot(filePath) {
  const relative = path.relative(projectRoot, filePath);
  return relative.startsWith('..') ? toPosix(filePath) : toPosix(relative);
}

function commandExists(command) {
  const result = spawnSync(command, ['--version'], {
    stdio: 'ignore'
  });
  return !result.error;
}

function run(command, args, options = {}) {
  execFileSync(command, args, {
    cwd: options.cwd || projectRoot,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function walkFiles(rootDir) {
  const files = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        stack.push(entryPath);
      } else if (entry.isFile()) {
        files.push(entryPath);
      }
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
}

function extractArtifact(artifactPath, tempRoot) {
  const lower = artifactPath.toLowerCase();
  const extractRoot = fs.mkdtempSync(path.join(tempRoot, 'artifact-'));

  if (/\.t(?:ar\.)?gz$/i.test(lower) || /\.tgz$/i.test(lower) || /\.tar$/i.test(lower)) {
    run('tar', ['-xf', artifactPath, '-C', extractRoot]);
    return extractRoot;
  }

  if (/\.deb$/i.test(lower)) {
    if (!commandExists('dpkg-deb')) {
      throw new Error(`dpkg-deb is required to audit Debian package contents: ${artifactPath}`);
    }
    run('dpkg-deb', ['-x', artifactPath, extractRoot]);
    return extractRoot;
  }

  if (/\.rpm$/i.test(lower)) {
    if (commandExists('rpm2cpio') && commandExists('cpio')) {
      execFileSync('sh', ['-c', `rpm2cpio "$1" | cpio -id --quiet`, 'sh', artifactPath], {
        cwd: extractRoot,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      return extractRoot;
    }
    if (commandExists('bsdtar')) {
      run('bsdtar', ['-xf', artifactPath, '-C', extractRoot]);
      return extractRoot;
    }
    throw new Error(`rpm2cpio and cpio, or bsdtar, are required to audit RPM package contents: ${artifactPath}`);
  }

  if (/\.snap$/i.test(lower)) {
    if (!commandExists('unsquashfs')) {
      throw new Error(`unsquashfs is required to audit Snap package contents: ${artifactPath}`);
    }
    fs.rmSync(extractRoot, { recursive: true, force: true });
    run('unsquashfs', ['-d', extractRoot, artifactPath]);
    return extractRoot;
  }


  if (/\.zip$/i.test(lower)) {
    if (!commandExists('unzip')) {
      throw new Error(`unzip is required to audit zip package contents: ${artifactPath}`);
    }
    run('unzip', ['-q', artifactPath, '-d', extractRoot]);
    return extractRoot;
  }

  if (/\.exe$/i.test(lower)) {
    throw new Error(
      `Compiled Windows installers are opaque to this audit. Audit the staged payload directory used to build it instead: ${artifactPath}`
    );
  }

  throw new Error(`Unsupported native artifact audit input file: ${artifactPath}`);
}

function isSharedObjectName(filePath) {
  const baseName = path.basename(filePath).toLowerCase();
  return baseName.endsWith('.so') || baseName.includes('.so.');
}

function classifyNativePath(filePath, identity) {
  const extension = path.extname(filePath).toLowerCase();
  const baseName = path.basename(filePath).toLowerCase();
  const nativeByName = NATIVE_EXTENSIONS.has(extension) ||
    isSharedObjectName(filePath) ||
    baseName.includes('.dylib.');

  return {
    filePath,
    extension,
    baseName,
    identity,
    nativeByName,
    isNative: nativeByName || identity.format !== 'unknown'
  };
}

function classifyNativeFile(filePath) {
  return classifyNativePath(filePath, readNativeBinaryIdentity(filePath));
}

function auditBundledMediasoupWorker(files, platformKey) {
  const platform = platformKey === 'win32-x64' ? 'win32' : 'linux';
  const binaryName = platform === 'win32' ? 'mediasoup-worker.exe' : 'mediasoup-worker';
  const receiptName = `${binaryName}.speakeasy-receipt.json`;
  const receipts = files.filter((filePath) => path.basename(filePath) === receiptName);
  if (receipts.length !== 1) {
    throw new Error(`Expected exactly one bundled MediaSoup worker receipt for ${platformKey}; found ${receipts.length}`);
  }
  const releaseRoot = path.dirname(receipts[0]);
  const serverRoot = path.resolve(releaseRoot, '..', '..', '..', '..', '..');
  const validated = readValidatedMediasoupWorkerReceipt({ serverRoot, platform, arch: 'x64' });
  if (path.resolve(validated.receiptPath) !== path.resolve(receipts[0])) {
    throw new Error('Bundled MediaSoup worker receipt path is not canonical');
  }
  return 1;
}

function assertNativeClassifications(classifiedFiles, platformKey, auditRoot) {
  const nativeFiles = [];
  for (const classified of classifiedFiles) {
    if (!classified.isNative) {
      continue;
    }
    nativeFiles.push(classified);
    if (isWindowsNsisElevateHelper(path.relative(auditRoot, classified.filePath), platformKey)) {
      assertWindowsNsisElevateHelperIdentity(classified.identity, relativeToRoot(classified.filePath));
    } else {
      assertNativeBinaryIdentityMatchesPlatform(classified.identity, relativeToRoot(classified.filePath), platformKey);
    }
  }
  return nativeFiles;
}

function auditNativeArtifactPlatform(options = {}) {
  const platformKey = normalizeClientPlatformKey(options.platformKey);
  const roots = (options.roots || [])
    .map((root) => path.resolve(root));
  if (roots.length === 0) {
    throw new Error('At least one audit root or artifact path is required.');
  }

  let tempRoot;
  const summaries = [];
  try {
    for (const root of roots) {
      if (!fs.existsSync(root)) {
        throw new Error(`Native artifact audit input does not exist: ${root}`);
      }

      const lstat = fs.lstatSync(root);
      const isAppImage = /\.appimage$/i.test(root);
      if (isAppImage && options.requireMediasoupReceipt) {
        throw new Error('MediaSoup receipt audit requires an extractable package or directory');
      }
      if (isAppImage && lstat.isSymbolicLink()) {
        throw new Error(`Native artifact audit refuses AppImage symlinks: ${relativeToRoot(root)}`);
      }
      if (isAppImage && lstat.isFile()) {
        const inspection = inspectType2AppImageRegularEntries(root);
        const classifiedEntries = inspection.entries.map((entry) => (
          classifyNativePath(entry.path, classifyNativeBinaryIdentity(entry.header))
        ));
        const nativeFiles = assertNativeClassifications(classifiedEntries, platformKey, '');
        if (options.requireNative && nativeFiles.length === 0) {
          throw new Error(`No native binaries found under ${relativeToRoot(root)}`);
        }
        summaries.push({
          root,
          auditRoot: null,
          platformKey,
          filesChecked: inspection.regularFileCount,
          nativeFilesChecked: nativeFiles.length
        });
        continue;
      }

      const stats = fs.statSync(root);
      if (!stats.isDirectory() && tempRoot === undefined) {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'speakeasy-native-audit-'));
      }
      const auditRoot = stats.isDirectory() ? root : extractArtifact(root, tempRoot);
      const files = walkFiles(auditRoot);
      const nativeFiles = assertNativeClassifications(files.map(classifyNativeFile), platformKey, auditRoot);
      if (options.requireNative && nativeFiles.length === 0) {
        throw new Error(`No native binaries found under ${relativeToRoot(root)}`);
      }

      summaries.push({
        root,
        auditRoot,
        platformKey,
        filesChecked: files.length,
        nativeFilesChecked: nativeFiles.length,
        mediasoupReceiptsChecked: options.requireMediasoupReceipt
          ? auditBundledMediasoupWorker(files, platformKey)
          : 0
      });
    }
  } finally {
    if (tempRoot !== undefined) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }

  return {
    platformKey,
    rootsChecked: summaries.length,
    filesChecked: summaries.reduce((total, summary) => total + summary.filesChecked, 0),
    nativeFilesChecked: summaries.reduce((total, summary) => total + summary.nativeFilesChecked, 0),
    mediasoupReceiptsChecked: summaries.reduce(
      (total, summary) => total + (summary.mediasoupReceiptsChecked || 0),
      0
    ),
    summaries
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
    const separatorIndex = arg.indexOf('=');
    if (separatorIndex === -1) {
      args[arg.slice(2)] = true;
    } else {
      args[arg.slice(2, separatorIndex)] = arg.slice(separatorIndex + 1);
    }
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = auditNativeArtifactPlatform({
    platformKey: args.platform,
    roots: args.roots,
    requireNative: Boolean(args['require-native']),
    requireMediasoupReceipt: Boolean(args['require-mediasoup-receipt'])
  });
  console.log(
    `[artifact-audit] Native binary platform audit passed for ${result.rootsChecked} root(s), ` +
    `${result.filesChecked} file(s), ${result.nativeFilesChecked} native file(s), platform=${result.platformKey}.`
  );
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error('[artifact-audit] Native binary platform audit failed.');
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = {
  auditNativeArtifactPlatform,
  classifyNativeFile,
  walkFiles
};
