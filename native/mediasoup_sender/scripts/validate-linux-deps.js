#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const projectRoot = path.resolve(__dirname, '..');
const depsRoot = process.env.SPEAKEASY_MSENDER_LINUX_DEPS_ROOT
  ? path.resolve(process.env.SPEAKEASY_MSENDER_LINUX_DEPS_ROOT)
  : path.join(projectRoot, 'deps-linux');

const requiredFiles = [
  {
    label: 'Linux libwebrtc static library',
    path: path.join(depsRoot, 'libwebrtc', 'lib', 'libwebrtc.a')
  },
  {
    label: 'Linux WebRTC libc++ static library',
    path: path.join(depsRoot, 'libwebrtc', 'lib', 'buildtools', 'third_party', 'libc++', 'libc++.a')
  },
  {
    label: 'Linux WebRTC libc++abi static library',
    path: path.join(depsRoot, 'libwebrtc', 'lib', 'buildtools', 'third_party', 'libc++abi', 'libc++abi.a')
  },
  {
    label: 'Linux libmediasoupclient static library',
    path: path.join(depsRoot, 'libmediasoupclient', 'lib', 'libmediasoupclient.a')
  },
  {
    label: 'Linux libsdptransform static library',
    path: path.join(depsRoot, 'libsdptransform', 'lib', 'libsdptransform.a')
  },
  {
    label: 'WebRTC field_trials.cc',
    path: path.join(depsRoot, 'libwebrtc', 'src', 'api', 'field_trials.cc')
  },
  {
    label: 'WebRTC include directory',
    path: path.join(depsRoot, 'libwebrtc', 'include')
  },
  {
    label: 'WebRTC libc++ config include directory',
    path: path.join(depsRoot, 'libwebrtc', 'include', 'buildtools', 'third_party', 'libc++')
  },
  {
    label: 'WebRTC libc++ include directory',
    path: path.join(depsRoot, 'libwebrtc', 'include', 'third_party', 'libc++', 'src', 'include')
  },
  {
    label: 'WebRTC libc++abi include directory',
    path: path.join(depsRoot, 'libwebrtc', 'include', 'third_party', 'libc++abi', 'src', 'include')
  },
  {
    label: 'nlohmann/json include directory',
    path: path.join(depsRoot, 'json', 'include')
  },
  {
    label: 'libmediasoupclient include directory',
    path: path.join(depsRoot, 'libmediasoupclient', 'include')
  },
  {
    label: 'libsdptransform include directory',
    path: path.join(depsRoot, 'libsdptransform', 'include')
  }
];

const windowsOnlyArtifacts = [
  path.join(depsRoot, 'libwebrtc', 'lib', 'webrtc.lib'),
  path.join(depsRoot, 'libmediasoupclient', 'lib', 'mediasoupclient.lib'),
  path.join(depsRoot, 'libsdptransform', 'lib', 'sdptransform.lib')
];
const requiredTools = [
  'clang-19',
  'clang++-19',
  'ld.lld-19',
  'llvm-ar-19',
  'llvm-ranlib-19'
];

const staleRuntimeArtifacts = [
  path.join(projectRoot, 'build', 'Release', 'mediasoup_sender.node'),
  path.join(projectRoot, 'build', 'Release', 'Release', 'mediasoup_sender.node')
];

function relative(filePath) {
  return path.relative(projectRoot, filePath).replace(/\\/g, '/');
}

function isElfSharedObject(filePath) {
  if (!fs.existsSync(filePath)) {
    return false;
  }

  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    return bytesRead === 4
      && header[0] === 0x7f
      && header[1] === 0x45
      && header[2] === 0x4c
      && header[3] === 0x46;
  } finally {
    fs.closeSync(fd);
  }
}

function validateThinArchive(filePath) {
  const stat = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  const descriptor = fs.openSync(filePath, 'r');
  const header = Buffer.alloc(8);
  try {
    fs.readSync(descriptor, header, 0, header.length, 0);
  } finally {
    fs.closeSync(descriptor);
  }
  if (header.toString('ascii') !== '!<thin>\n') return null;
  const listing = spawnSync('llvm-ar-19', ['t', filePath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (listing.status !== 0) return `cannot enumerate thin archive ${relative(filePath)}`;
  const missingMember = listing.stdout.split(/\r?\n/u).filter(Boolean).find((member) => {
    if (path.isAbsolute(member)) return true;
    if (member.split(/[\\/]/u).includes('..')) return true;
    return !fs.statSync(path.resolve(path.dirname(filePath), member), { throwIfNoEntry: false })?.isFile();
  });
  return missingMember ? `thin archive member is missing: ${relative(path.resolve(path.dirname(filePath), missingMember))}` : null;
}

const missing = requiredFiles.filter((entry) => !fs.existsSync(entry.path));
const missingTools = requiredTools.filter((tool) => {
  const result = spawnSync(tool, ['--version'], { stdio: 'ignore' });
  return result.error || result.status !== 0;
});
const presentWindowsArtifacts = windowsOnlyArtifacts.filter((filePath) => fs.existsSync(filePath));
if (missingTools.length > 0) {
  console.error('[mediasoup-sender:linux] Missing required LLVM 19 toolchain command(s):');
  for (const tool of missingTools) {
    console.error(`- ${tool}`);
  }
  console.error('');
  console.error('Install clang/lld/llvm-ar/llvm-ranlib 19 before running build:linux.');
  process.exit(1);
}

if (presentWindowsArtifacts.length > 0) {
  console.error('[mediasoup-sender:linux] Windows dependency libraries are present in the Linux dependency tree:');
  for (const filePath of presentWindowsArtifacts) {
    console.error(`- ${relative(filePath)}`);
  }
  console.error('');
  console.error('Stage Linux-built .a archives only before running build:linux.');
  process.exit(1);
}

if (missing.length > 0) {
  console.error('[mediasoup-sender:linux] Missing Linux dependency artifacts:');
  for (const entry of missing) {
    console.error(`- ${entry.label}: ${relative(entry.path)}`);
  }

  const presentStaleRuntimeArtifacts = staleRuntimeArtifacts.filter((filePath) => fs.existsSync(filePath));
  if (presentStaleRuntimeArtifacts.length > 0) {
    console.error('');
    console.error('[mediasoup-sender:linux] Stale non-Linux sender runtime artifacts cannot satisfy a Linux build:');
    for (const filePath of presentStaleRuntimeArtifacts) {
      console.error(`- ${relative(filePath)}`);
    }
  }

  console.error('');
  console.error(
    'Stage Linux-built libwebrtc, libmediasoupclient, and libsdptransform outputs before running build:linux.'
  );
  process.exit(1);
}

const invalidThinArchives = requiredFiles.map((entry) => validateThinArchive(entry.path)).filter(Boolean);
if (invalidThinArchives.length > 0) {
  console.error('[mediasoup-sender:linux] Invalid thin dependency archive closure:');
  for (const problem of invalidThinArchives) {
    console.error(`- ${problem}`);
  }
  process.exit(1);
}

const linuxAddonCandidates = [
  path.join(projectRoot, 'build', 'linux', 'Release', 'mediasoup_sender.node'),
  path.join(projectRoot, 'prebuilds', 'linux-x64', 'node.napi.node')
];
const nonElfAddons = linuxAddonCandidates
  .filter((filePath) => fs.existsSync(filePath))
  .filter((filePath) => !isElfSharedObject(filePath));

if (nonElfAddons.length > 0) {
  console.error('[mediasoup-sender:linux] Non-ELF sender addon found at Linux candidate path:');
  for (const filePath of nonElfAddons) {
    console.error(`- ${relative(filePath)}`);
  }
  process.exit(1);
}

console.log('[mediasoup-sender:linux] Linux dependency preflight passed');
