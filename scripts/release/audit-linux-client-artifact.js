#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const linuxMediaDeps = require('../linux-media-deps.json');
const { listType2AppImageEntries } = require('./appimage-squashfs');

const projectRoot = path.resolve(__dirname, '..', '..');

const BANNED_GSTREAMER_PATTERNS = Object.freeze([
  /(?:^|\/)libgstreamer[^/]*\.so(?:[.\d]*)?$/i,
  /(?:^|\/)libgst[^/]*\.so(?:[.\d]*)?$/i,
  /(?:^|\/)gstreamer-1\.0(?:\/|$)/i,
  /gst-plugins-[^/]+/i,
  /(?:^|\/)libopenh264[^/]*\.so(?:[.\d]*)?$/i,
  /(?:^|\/)(?:lib)?gstlibav[^/]*$/i,
  /(?:^|\/)(?:libavcodec|libavformat|libavutil|libswscale|libswresample)[^/]*\.so(?:[.\d]*)?$/i,
  /(?:^|\/)ffmpeg(?:\/|$)/i
]);

function toPosix(filePath) {
  return String(filePath).replace(/\\/g, '/');
}

function relativeToRoot(filePath) {
  return toPosix(path.relative(projectRoot, filePath));
}

function walkDirectory(rootDir) {
  const entries = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      entries.push(toPosix(path.relative(rootDir, entryPath)));
      if (entry.isDirectory()) {
        stack.push(entryPath);
      }
    }
  }
  return entries;
}

function readCommandText(command, args, options = {}) {
  const result = (options.spawn || spawnSync)(command, args, {
    cwd: options.cwd || projectRoot,
    encoding: null,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      LANG: 'C',
      LC_ALL: 'C'
    },
    maxBuffer: 16 * 1024 * 1024,
    timeout: 15000,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false
  });
  if (result.error) {
    throw new Error(`${command} failed to start: ${result.error.message}`);
  }
  if (result.signal) {
    throw new Error(`${command} terminated by signal ${result.signal}`);
  }
  if (result.status !== 0) {
    throw new Error(`${command} failed with exit code ${result.status}`);
  }
  if (!Buffer.isBuffer(result.stdout)) {
    throw new Error(`${command} returned an invalid stdout buffer`);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(result.stdout);
  } catch (error) {
    throw new Error(`${command} returned invalid UTF-8`, { cause: error });
  }
}

function validateArchivePath(value, format) {
  if (!value || value.length > 4096 || value.includes('\\') || /[\0-\x1f\x7f]/.test(value)) {
    throw new Error(`${format} listing contains an invalid path`);
  }
  const components = value.split('/');
  if (components.some((component) => component === '' || component === '.' || component === '..')) {
    throw new Error(`${format} listing contains an unsafe path: ${value}`);
  }
  return value;
}

function assertUniqueBoundedEntries(entries, format) {
  if (entries.length === 0 || entries.length > 200000) {
    throw new Error(`${format} listing has an invalid entry count`);
  }
  const unique = new Set(entries);
  if (unique.size !== entries.length) {
    throw new Error(`${format} listing contains duplicate paths`);
  }
  return entries;
}

function parseDebListing(output) {
  const lines = output.split(/\r?\n/).filter((line) => line !== '');
  const entries = [];
  let rootSeen = false;
  for (const line of lines) {
    const match = /^([bcdlps-][rwxStTs-]{9})\s+([^\s/]+\/[^\s/]+)\s+\d+(?:,\s*\d+)?\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(.+)$/.exec(line);
    if (!match) {
      throw new Error('Debian package listing contains a malformed record');
    }
    const type = match[1][0];
    if (!['d', '-', 'l'].includes(type)) {
      throw new Error(`Debian package listing contains unsupported entry type: ${type}`);
    }
    let displayPath = match[3];
    if (type === 'l') {
      const arrow = displayPath.lastIndexOf(' -> ');
      if (arrow <= 0 || arrow === displayPath.length - 4) {
        throw new Error('Debian package listing contains a malformed symlink record');
      }
      displayPath = displayPath.slice(0, arrow);
    } else if (displayPath.includes(' -> ')) {
      throw new Error('Debian package listing contains an ambiguous path record');
    }
    if (displayPath === './') {
      if (rootSeen || type !== 'd') {
        throw new Error('Debian package listing contains an invalid root record');
      }
      rootSeen = true;
      continue;
    }
    if (!displayPath.startsWith('./')) {
      throw new Error('Debian package listing path is not rooted at ./');
    }
    if (type === 'd' && displayPath.endsWith('/')) {
      displayPath = displayPath.slice(0, -1);
    }
    entries.push(validateArchivePath(displayPath.slice(2), 'Debian package'));
  }
  if (!rootSeen) {
    throw new Error('Debian package listing is missing its root record');
  }
  return assertUniqueBoundedEntries(entries, 'Debian package');
}

function parseRpmListing(output) {
  const lines = output.split(/\r?\n/).filter((line) => line !== '');
  const entries = lines.map((line) => {
    if (!line.startsWith('/') || line === '/') {
      throw new Error('RPM package listing contains a malformed absolute path');
    }
    return validateArchivePath(line.slice(1), 'RPM package');
  });
  return assertUniqueBoundedEntries(entries, 'RPM package');
}

function listDebEntries(artifactPath, options = {}) {
  return parseDebListing(readCommandText('dpkg-deb', ['-c', artifactPath], options));
}

function listRpmEntries(artifactPath, options = {}) {
  return parseRpmListing(readCommandText('rpm', ['-qpl', artifactPath], options));
}


function scanArtifactBytesForPolicyMarkers(artifactPath) {
  const markers = [
    'libgstreamer',
    'gstreamer-1.0/',
    'gst-plugins-',
    'libopenh264',
    'gstlibav',
    'libavcodec',
    'libavformat',
    'ffmpeg/'
  ];
  const remainingMarkers = new Set(markers);
  const maxMarkerLength = Math.max(...markers.map((marker) => marker.length));
  const fd = fs.openSync(artifactPath, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let overlap = '';

  try {
    for (;;) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }

      const chunk = overlap + buffer.subarray(0, bytesRead).toString('latin1').toLowerCase();
      for (const marker of [...remainingMarkers]) {
        if (chunk.includes(marker)) {
          remainingMarkers.delete(marker);
        }
      }
      if (remainingMarkers.size === 0) {
        break;
      }
      overlap = chunk.slice(-(maxMarkerLength - 1));
    }
  } finally {
    fs.closeSync(fd);
  }

  return markers.filter((marker) => !remainingMarkers.has(marker));
}

function listArtifactEntries(artifactPath, options = {}) {
  const stats = fs.statSync(artifactPath);
  if (stats.isDirectory()) {
    return walkDirectory(artifactPath);
  }
  if (/\.deb$/i.test(artifactPath)) {
    return listDebEntries(artifactPath, options);
  }
  if (/\.rpm$/i.test(artifactPath)) {
    return listRpmEntries(artifactPath, options);
  }
  if (/\.appimage$/i.test(artifactPath)) {
    return listType2AppImageEntries(artifactPath);
  }
  throw new Error(`Unsupported Linux artifact type: ${artifactPath}`);
}

function shouldScanArtifactBytesForPolicyMarkers(artifactPath) {
  return fs.statSync(artifactPath).isFile() &&
    !/\.deb$/i.test(artifactPath) &&
    !/\.rpm$/i.test(artifactPath);
}

function hasLinuxBundledNodeEntry(entries) {
  return entries.some((entry) => {
    const normalized = toPosix(entry).replace(/^\.\//, '');
    return normalized === 'resources/runtime/node/bin/node' ||
      normalized.endsWith('/resources/runtime/node/bin/node') ||
      normalized === 'runtime/node/bin/node' ||
      normalized.endsWith('/runtime/node/bin/node');
  });
}

function parseDebDependencies(output) {
  if (!output.trim()) {
    throw new Error('Debian package dependency metadata is empty');
  }
  const identities = new Set();
  for (const group of output.trim().split(',')) {
    const alternatives = group.trim().split('|');
    if (alternatives.length !== 1) {
      continue;
    }
    const match = /^([a-z0-9][a-z0-9+.-]*)(?::[a-z0-9][a-z0-9-]*)?(?:\s*\([^()]+\))?$/.exec(alternatives[0].trim());
    if (!match) {
      throw new Error(`Debian package dependency metadata is malformed: ${alternatives[0].trim()}`);
    }
    identities.add(match[1]);
  }
  return identities;
}

function parseRpmDependencies(output) {
  const lines = output.split(/\r?\n/).filter((line) => line !== '');
  if (lines.length === 0) {
    throw new Error('RPM package dependency metadata is empty');
  }
  const identities = new Set();
  for (const line of lines) {
    if (/^[\s]|[\0-\x1f\x7f]/.test(line)) {
      throw new Error(`RPM package dependency metadata is malformed: ${line}`);
    }
    const match = /^(\S+?)(?:\s+(?:<=|>=|=|<|>)\s+\S+)?$/.exec(line);
    if (!match) {
      throw new Error(`RPM package dependency metadata is malformed: ${line}`);
    }
    identities.add(match[1]);
  }
  return identities;
}

function assertPackageMetadataIncludesRequiredPackages(artifactPath, options = {}) {
  const isDeb = /\.deb$/i.test(artifactPath);
  const isRpm = /\.rpm$/i.test(artifactPath);
  if (!isDeb && !isRpm) {
    return null;
  }

  const requiredPackages = isDeb
    ? linuxMediaDeps.runtimeRequired.apt
    : linuxMediaDeps.runtimeRequired.rpm;
  const metadataText = isDeb
    ? readCommandText('dpkg-deb', ['-f', artifactPath, 'Depends'], options)
    : readCommandText('rpm', ['-qp', '--requires', artifactPath], options);
  const identities = isDeb ? parseDebDependencies(metadataText) : parseRpmDependencies(metadataText);

  const missing = requiredPackages.filter((packageName) => !identities.has(packageName));
  if (missing.length > 0) {
    throw new Error(
      `Linux package metadata for ${relativeToRoot(artifactPath)} is missing required host media dependencies: ` +
      `${missing.join(', ')}`
    );
  }

  return {
    checked: true,
    requiredPackagesChecked: requiredPackages.length
  };
}

function auditLinuxClientArtifact(artifactPath, options = {}) {
  if (!artifactPath || typeof artifactPath !== 'string') {
    throw new Error('artifactPath is required');
  }
  if (!fs.existsSync(artifactPath)) {
    throw new Error(`Linux artifact does not exist: ${artifactPath}`);
  }

  const entries = listArtifactEntries(artifactPath, options).map(toPosix);
  if (!hasLinuxBundledNodeEntry(entries)) {
    throw new Error(
      `Linux artifact is missing bundled Node runtime: ${relativeToRoot(artifactPath)} ` +
      '(expected resources/runtime/node/bin/node)'
    );
  }

  const bannedEntries = entries.filter((entry) => {
    return BANNED_GSTREAMER_PATTERNS.some((pattern) => pattern.test(entry));
  });
  const byteMarkers = shouldScanArtifactBytesForPolicyMarkers(artifactPath)
    ? scanArtifactBytesForPolicyMarkers(artifactPath)
    : [];

  if (bannedEntries.length > 0 || byteMarkers.length > 0) {
    const details = [
      ...bannedEntries.map((entry) => `- bundled path: ${entry}`),
      ...byteMarkers.map((marker) => `- binary marker: ${marker}`)
    ].join('\n');
    throw new Error(
      `Linux artifact violates the host-installed GStreamer boundary: ${relativeToRoot(artifactPath)}\n${details}`
    );
  }
  const dependencyMetadata = assertPackageMetadataIncludesRequiredPackages(artifactPath, options);

  return {
    artifactPath,
    entriesChecked: entries.length,
    byteMarkersChecked: shouldScanArtifactBytesForPolicyMarkers(artifactPath),
    dependencyMetadata
  };
}

function main() {
  const artifacts = process.argv.slice(2);
  if (artifacts.length === 0) {
    throw new Error('Usage: audit-linux-client-artifact.js <artifact-or-directory> [...]');
  }
  for (const artifact of artifacts) {
    const result = auditLinuxClientArtifact(path.resolve(artifact));
    console.log(`[client-release] Linux GStreamer bundle audit passed: ${relativeToRoot(result.artifactPath)}`);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error('[client-release] Linux GStreamer bundle audit failed.');
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = {
  BANNED_GSTREAMER_PATTERNS,
  auditLinuxClientArtifact,
  assertPackageMetadataIncludesRequiredPackages,
  hasLinuxBundledNodeEntry,
  listArtifactEntries,
  parseDebDependencies,
  parseDebListing,
  parseRpmDependencies,
  parseRpmListing,
  readCommandText,
  shouldScanArtifactBytesForPolicyMarkers
};
