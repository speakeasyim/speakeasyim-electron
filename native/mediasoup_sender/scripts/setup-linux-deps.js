#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { replaceLinuxBundle } = require('./linux-dependency-bundle');

const projectRoot = path.resolve(__dirname, '..');

const webRtcHeaderDirs = [
  'api',
  'rtc_base',
  'modules/include',
  'modules/async_audio_processing',
  'modules/audio_device/include',
  'modules/audio_processing/include',
  'modules/congestion_controller',
  'modules/pacing',
  'modules/portal',
  'modules/rtp_rtcp',
  'modules/video_capture',
  'modules/video_coding',
  'common_video',
  'logging',
  'media/base',
  'media/engine',
  'call',
  'pc',
  'p2p/base',
  'p2p/dtls',
  'video',
  'system_wrappers/include',
  'third_party/abseil-cpp/absl'
];

const headerExtensions = new Set(['.h', '.hpp', '.inc']);

function usage() {
  console.log('Usage: node scripts/setup-linux-deps.js --source-root <path> [--proposal-root <new-path>]');
  console.log('');
  console.log('Stages Linux-built dependencies into native/mediasoup_sender/deps-linux/:');
  console.log('  libwebrtc/include');
  console.log('  libwebrtc/lib/libwebrtc.a');
  console.log('  libwebrtc/lib/buildtools/third_party/libc++');
  console.log('  libwebrtc/lib/buildtools/third_party/libc++abi');
  console.log('  libwebrtc/src/api/field_trials.cc');
  console.log('  libmediasoupclient/include + lib/libmediasoupclient.a');
  console.log('  libsdptransform/include + lib/libsdptransform.a');
  console.log('  json/include');
}

function parseArgs(argv) {
  let sourceRoot = null;
  let proposalRoot = null;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    }
    if (arg === '--source-root') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--source-root requires a path');
      }
      sourceRoot = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--source-root=')) {
      sourceRoot = arg.slice('--source-root='.length);
      continue;
    }
    if (arg === '--proposal-root') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--proposal-root requires a path');
      }
      proposalRoot = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--proposal-root=')) {
      proposalRoot = arg.slice('--proposal-root='.length);
      continue;
    }
    throw new Error(`Unsupported argument: ${arg}`);
  }

  if (!sourceRoot) throw new Error('--source-root requires a path');
  return { sourceRoot: path.resolve(sourceRoot), proposalRoot: proposalRoot ? path.resolve(proposalRoot) : null };
}

function ensureExists(label, filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} not found: ${filePath}`);
  }
  return filePath;
}

function firstExisting(label, candidates) {
  const match = candidates.find((candidate) => fs.existsSync(candidate));
  if (!match) {
    throw new Error(`${label} not found. Checked:\n${candidates.map((candidate) => `- ${candidate}`).join('\n')}`);
  }
  return match;
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function copyFile(sourcePath, targetPath) {
  ensureDir(path.dirname(targetPath));
  fs.copyFileSync(sourcePath, targetPath);
}

function copyArchive(sourcePath, targetPath) {
  if (fs.readFileSync(sourcePath).subarray(0, 8).toString('ascii') !== '!<thin>\n') {
    copyFile(sourcePath, targetPath);
    return;
  }
  const listing = spawnSync('llvm-ar-19', ['t', sourcePath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (listing.status !== 0) throw new Error(`Unable to enumerate thin archive ${sourcePath}: ${String(listing.stderr || '').trim()}`);
  const archiveRoot = path.dirname(sourcePath);
  const members = listing.stdout.split(/\r?\n/u).filter(Boolean).map((member) => {
    const resolved = path.resolve(archiveRoot, member);
    const relative = path.relative(archiveRoot, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative) || !fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Unsafe or missing thin archive member: ${member}`);
    }
    return resolved;
  });
  ensureDir(path.dirname(targetPath));
  const archived = spawnSync('llvm-ar-19', ['rcS', targetPath, ...members], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (archived.status !== 0) throw new Error(`Unable to materialize archive ${targetPath}: ${String(archived.stderr || '').trim()}`);
  const indexed = spawnSync('llvm-ranlib-19', [targetPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (indexed.status !== 0) {
    throw new Error(`Unable to index archive ${targetPath}: ${String(indexed.stderr || '').trim()}`);
  }
}

function copyDirectory(sourceDir, targetDir) {
  ensureDir(path.dirname(targetDir));
  fs.cpSync(sourceDir, targetDir, { recursive: true, force: true });
}

function copyWebRtcHeaders(sourceRoot, targetRoot) {
  for (const relativeDir of webRtcHeaderDirs) {
    const sourceDir = ensureExists(`WebRTC header directory ${relativeDir}`, path.join(sourceRoot, relativeDir));
    const targetDir = path.join(targetRoot, relativeDir);
    const stack = [{ sourceDir, targetDir }];

    while (stack.length > 0) {
      const current = stack.pop();
      ensureDir(current.targetDir);
      for (const entry of fs.readdirSync(current.sourceDir, { withFileTypes: true })) {
        const sourceEntry = path.join(current.sourceDir, entry.name);
        const targetEntry = path.join(current.targetDir, entry.name);
        if (entry.isDirectory()) {
          stack.push({ sourceDir: sourceEntry, targetDir: targetEntry });
          continue;
        }
        if (headerExtensions.has(path.extname(entry.name))) {
          copyFile(sourceEntry, targetEntry);
        }
      }
    }
  }
}

async function main() {
  const { sourceRoot, proposalRoot } = parseArgs(process.argv.slice(2));
  const webRtcSource = ensureExists('WebRTC source root', path.join(sourceRoot, 'webrtc-checkout', 'src'));
  const source = {
    webRtcLib: firstExisting('Linux libwebrtc.a', [
      path.join(webRtcSource, 'out', 'Release', 'obj', 'libwebrtc.a'),
      path.join(webRtcSource, 'out', 'Release', 'libwebrtc.a'),
      path.join(sourceRoot, 'libwebrtc', 'lib', 'libwebrtc.a')
    ]),
    webRtcLibcxxLib: firstExisting('Linux WebRTC libc++.a', [
      path.join(webRtcSource, 'out', 'Release', 'obj', 'buildtools', 'third_party', 'libc++', 'libc++.a'),
      path.join(sourceRoot, 'libwebrtc', 'lib', 'libc++.a')
    ]),
    webRtcLibcxxAbiLib: firstExisting('Linux WebRTC libc++abi.a', [
      path.join(webRtcSource, 'out', 'Release', 'obj', 'buildtools', 'third_party', 'libc++abi', 'libc++abi.a'),
      path.join(sourceRoot, 'libwebrtc', 'lib', 'libc++abi.a')
    ]),
    fieldTrialsCc: ensureExists('WebRTC field_trials.cc', path.join(webRtcSource, 'api', 'field_trials.cc')),
    libcxxConfigInclude: ensureExists('WebRTC libc++ config include directory', path.join(webRtcSource, 'buildtools', 'third_party', 'libc++')),
    libcxxInclude: ensureExists('WebRTC libc++ include directory', path.join(webRtcSource, 'third_party', 'libc++', 'src', 'include')),
    libcxxAbiInclude: ensureExists('WebRTC libc++abi include directory', path.join(webRtcSource, 'third_party', 'libc++abi', 'src', 'include')),
    jsonInclude: firstExisting('nlohmann/json include directory', [
      path.join(sourceRoot, 'json', 'include'),
      path.join(sourceRoot, 'nlohmann-json', 'include')
    ]),
    mediasoupclientInclude: firstExisting('libmediasoupclient include directory', [
      path.join(sourceRoot, 'libmediasoupclient', 'include'),
      path.join(sourceRoot, 'libmediasoupclient-src', 'include')
    ]),
    mediasoupclientLib: firstExisting('Linux libmediasoupclient.a', [
      path.join(sourceRoot, 'libmediasoupclient-linux-build', 'libmediasoupclient.a'),
      path.join(sourceRoot, 'libmediasoupclient-linux-build', 'lib', 'libmediasoupclient.a'),
      path.join(sourceRoot, 'libmediasoupclient-build', 'libmediasoupclient.a'),
      path.join(sourceRoot, 'libmediasoupclient-build', 'lib', 'libmediasoupclient.a'),
      path.join(sourceRoot, 'libmediasoupclient', 'lib', 'libmediasoupclient.a')
    ]),
    sdptransformInclude: firstExisting('libsdptransform include directory', [
      path.join(sourceRoot, 'libmediasoupclient-linux-build', '_deps', 'libsdptransform-src', 'include'),
      path.join(sourceRoot, 'libmediasoupclient-build', '_deps', 'libsdptransform-src', 'include'),
      path.join(sourceRoot, 'libsdptransform', 'include')
    ]),
    sdptransformLib: firstExisting('Linux libsdptransform.a', [
      path.join(sourceRoot, 'libmediasoupclient-linux-build', '_deps', 'libsdptransform-build', 'libsdptransform.a'),
      path.join(sourceRoot, 'libmediasoupclient-linux-build', '_deps', 'libsdptransform-build', 'lib', 'libsdptransform.a'),
      path.join(sourceRoot, 'libmediasoupclient-build', '_deps', 'libsdptransform-build', 'libsdptransform.a'),
      path.join(sourceRoot, 'libmediasoupclient-build', '_deps', 'libsdptransform-build', 'lib', 'libsdptransform.a'),
      path.join(sourceRoot, 'libsdptransform', 'lib', 'libsdptransform.a')
    ])
  };

  const populate = async (stagingRoot) => {
    const stagingTargets = {
      libwebrtc: path.join(stagingRoot, 'libwebrtc'),
      json: path.join(stagingRoot, 'json'),
      mediasoupclient: path.join(stagingRoot, 'libmediasoupclient'),
      sdptransform: path.join(stagingRoot, 'libsdptransform')
    };
    copyFile(source.webRtcLib, path.join(stagingTargets.libwebrtc, 'lib', 'libwebrtc.a'));
    const libcxxTarget = path.join(stagingTargets.libwebrtc, 'lib', 'buildtools', 'third_party', 'libc++', 'libc++.a');
    const libcxxAbiTarget = path.join(stagingTargets.libwebrtc, 'lib', 'buildtools', 'third_party', 'libc++abi', 'libc++abi.a');
    copyArchive(source.webRtcLibcxxLib, libcxxTarget);
    copyArchive(source.webRtcLibcxxAbiLib, libcxxAbiTarget);
    copyFile(source.fieldTrialsCc, path.join(stagingTargets.libwebrtc, 'src', 'api', 'field_trials.cc'));
    copyWebRtcHeaders(webRtcSource, path.join(stagingTargets.libwebrtc, 'include'));
    copyDirectory(
      source.libcxxConfigInclude,
      path.join(stagingTargets.libwebrtc, 'include', 'buildtools', 'third_party', 'libc++')
    );
    copyDirectory(
      source.libcxxInclude,
      path.join(stagingTargets.libwebrtc, 'include', 'third_party', 'libc++', 'src', 'include')
    );
    copyDirectory(
      source.libcxxAbiInclude,
      path.join(stagingTargets.libwebrtc, 'include', 'third_party', 'libc++abi', 'src', 'include')
    );
    copyDirectory(source.jsonInclude, path.join(stagingTargets.json, 'include'));
    copyDirectory(source.mediasoupclientInclude, path.join(stagingTargets.mediasoupclient, 'include'));
    copyFile(
      source.mediasoupclientLib,
      path.join(stagingTargets.mediasoupclient, 'lib', 'libmediasoupclient.a')
    );
    copyDirectory(source.sdptransformInclude, path.join(stagingTargets.sdptransform, 'include'));
    copyFile(source.sdptransformLib, path.join(stagingTargets.sdptransform, 'lib', 'libsdptransform.a'));
  };

  if (proposalRoot) {
    if (fs.existsSync(proposalRoot)) {
      throw new Error(`Linux dependency proposal root must not exist: ${proposalRoot}`);
    }
    const proposalParent = path.dirname(proposalRoot);
    if (!fs.existsSync(proposalParent) || fs.realpathSync(proposalParent) !== path.resolve(proposalParent)) {
      throw new Error(`Linux dependency proposal parent must be an existing physical directory: ${proposalParent}`);
    }
    fs.mkdirSync(proposalRoot);
    try {
      await populate(proposalRoot);
      const verifier = path.resolve(projectRoot, '..', '..', 'scripts', 'native', 'verify-native-dependency-manifest.js');
      const result = spawnSync(process.execPath, [
        verifier,
        '--only', 'mediasoupSenderLinux',
        '--bundle-root', proposalRoot,
        '--propose-linux-update'
      ], { cwd: path.resolve(projectRoot, '..', '..'), stdio: 'inherit', shell: false });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`Linux dependency proposal verification failed with exit code ${result.status}`);
    } catch (error) {
      fs.rmSync(proposalRoot, { recursive: true, force: true });
      throw error;
    }
    console.log(`[mediasoup-sender:linux] Staged Linux dependency proposal from ${sourceRoot} at ${proposalRoot}`);
    return;
  }

  const verification = await replaceLinuxBundle('setup-linux-deps', populate);

  console.log(`[mediasoup-sender:linux] Staged verified Linux dependencies from ${sourceRoot} (${verification.aggregateDigest})`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[mediasoup-sender:linux] ${error.message}`);
    process.exit(1);
  });
}

module.exports = { webRtcHeaderDirs };
