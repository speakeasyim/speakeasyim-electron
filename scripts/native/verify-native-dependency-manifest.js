#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MANIFEST_PATH = path.join(REPO_ROOT, 'native', 'native-dependency-manifest.json');
const WORKSPACE_PINS_PATH = path.join(REPO_ROOT, 'native', 'mediasoup_sender', 'workspace', 'workspace-pins.json');
const LOGICAL_BUNDLE_GROUP = 'mediasoupSenderLinux';
const LINUX_BUNDLE_INVENTORY = Object.freeze({
  webrtcLib: ['libwebrtc/lib/libwebrtc.a', 'file', 'workspace-pins.json#webrtc'],
  webrtcLibcxx: ['libwebrtc/lib/buildtools/third_party/libc++/libc++.a', 'file', 'workspace-pins.json#webrtc'],
  webrtcLibcxxAbi: ['libwebrtc/lib/buildtools/third_party/libc++abi/libc++abi.a', 'file', 'workspace-pins.json#webrtc'],
  mediasoupclientLib: ['libmediasoupclient/lib/libmediasoupclient.a', 'file', 'workspace-pins.json#libmediasoupclient'],
  sdptransformLib: ['libsdptransform/lib/libsdptransform.a', 'file', 'workspace-pins.json#libsdptransform'],
  webrtcFieldTrials: ['libwebrtc/src/api/field_trials.cc', 'file', 'workspace-pins.json#webrtc'],
  webrtcInclude: ['libwebrtc/include', 'tree', 'workspace-pins.json#webrtc'],
  jsonInclude: ['json/include', 'tree', 'workspace-pins.json#json'],
  mediasoupclientInclude: ['libmediasoupclient/include', 'tree', 'workspace-pins.json#libmediasoupclient'],
  sdptransformInclude: ['libsdptransform/include', 'tree', 'workspace-pins.json#libsdptransform']
});

function printUsage() {
  console.error('Usage: node scripts/native/verify-native-dependency-manifest.js [--only <group>] [--bundle-root <path>] [--update | --propose-linux-update]');
}

function parseArgs(argv) {
  const options = { only: new Set(), update: false, proposeLinuxUpdate: false, bundleRoot: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--only') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--only requires a group name');
      }
      options.only.add(value);
      index += 1;
    } else if (arg === '--update') {
      options.update = true;
    } else if (arg === '--propose-linux-update') {
      options.proposeLinuxUpdate = true;
    } else if (arg === '--bundle-root') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--bundle-root requires a path');
      }
      options.bundleRoot = path.resolve(value);
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (options.update && options.proposeLinuxUpdate) {
    throw new Error('--update and --propose-linux-update are mutually exclusive');
  }
  return options;
}

function readManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    throw new Error(`Native dependency manifest not found: ${MANIFEST_PATH}`);
  }
  try {
    return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  } catch (error) {
    throw new Error(`Failed to parse ${MANIFEST_PATH}: ${error.message}`);
  }
}

function resolveManifestPath(relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length === 0 || path.isAbsolute(relativePath)) {
    throw new Error(`manifest path must be a non-empty repo-relative path: ${String(relativePath)}`);
  }
  const absolutePath = path.resolve(REPO_ROOT, relativePath);
  const relativeToRoot = path.relative(REPO_ROOT, absolutePath);
  if (relativeToRoot === '..' || relativeToRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToRoot)) {
    throw new Error(`manifest path escapes the repository: ${relativePath}`);
  }
  return absolutePath;
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function hashFileSync(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function listTreeFiles(treeRoot) {
  const files = [];
  const pending = [treeRoot];
  while (pending.length > 0) {
    const currentDir = pending.pop();
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const absolutePath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        pending.push(absolutePath);
      } else if (entry.isFile()) {
        const relativePath = path.relative(treeRoot, absolutePath).split(path.sep).join('/');
        files.push({ absolutePath, relativePath });
      } else {
        throw new Error(`unsupported non-regular tree entry: ${absolutePath}`);
      }
    }
  }
  files.sort((left, right) => left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0);
  return files;
}

async function hashTree(treeRoot) {
  const hash = crypto.createHash('sha256');
  for (const file of listTreeFiles(treeRoot)) {
    const fileHash = await hashFile(file.absolutePath);
    hash.update(`${file.relativePath}\n${fileHash}\n`);
  }
  return hash.digest('hex');
}

function hashTreeSync(treeRoot) {
  const hash = crypto.createHash('sha256');
  for (const file of listTreeFiles(treeRoot)) {
    hash.update(`${file.relativePath}\n${hashFileSync(file.absolutePath)}\n`);
  }
  return hash.digest('hex');
}

async function hashEntry(entry, absolutePath) {
  const stat = fs.lstatSync(absolutePath, { throwIfNoEntry: false });
  if (!stat) {
    throw new Error('path is missing');
  }
  if (entry.type === 'file') {
    if (!stat.isFile()) {
      throw new Error('expected a regular file');
    }
    return hashFile(absolutePath);
  }
  if (entry.type === 'tree') {
    if (!stat.isDirectory()) {
      throw new Error('expected a directory tree');
    }
    return hashTree(absolutePath);
  }
  throw new Error(`unsupported type ${String(entry.type)}`);
}

function hashEntrySync(entry, absolutePath) {
  const stat = fs.lstatSync(absolutePath, { throwIfNoEntry: false });
  if (!stat) {
    throw new Error('path is missing');
  }
  if (entry.type === 'file') {
    if (!stat.isFile()) {
      throw new Error('expected a regular file');
    }
    return hashFileSync(absolutePath);
  }
  if (entry.type === 'tree') {
    if (!stat.isDirectory()) {
      throw new Error('expected a directory tree');
    }
    return hashTreeSync(absolutePath);
  }
  throw new Error(`unsupported type ${String(entry.type)}`);
}

function resolveBundlePath(bundleRoot, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || path.isAbsolute(relativePath)) {
    throw new Error(`bundle path must be a non-empty relative path: ${String(relativePath)}`);
  }
  const absolutePath = path.resolve(bundleRoot, relativePath);
  const relative = path.relative(bundleRoot, absolutePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`bundle path escapes the bundle root: ${relativePath}`);
  }
  return absolutePath;
}

function validatePinRef(entry, pins) {
  const match = String(entry.pinRef || '').match(/^workspace-pins\.json#([A-Za-z0-9_-]+)$/u);
  if (!match || !Object.prototype.hasOwnProperty.call(pins, match[1])) {
    throw new Error(`invalid pinRef ${String(entry.pinRef)}`);
  }
  const pin = pins[match[1]];
  if (!pin || typeof pin !== 'object' || Array.isArray(pin) || !/^https:\/\//u.test(String(pin.url)) || !/^[a-f0-9]{40}$/u.test(String(pin.commit))) {
    throw new Error(`invalid workspace pin record ${match[1]}`);
  }
}

function validateLogicalManifestStructure(entries, pins = JSON.parse(fs.readFileSync(WORKSPACE_PINS_PATH, 'utf8'))) {
  const actualInventory = Object.fromEntries(entries.map(({ name, entry }) => [name, [entry.path, entry.type, entry.pinRef]]));
  if (JSON.stringify(actualInventory) !== JSON.stringify(LINUX_BUNDLE_INVENTORY)) {
    throw new Error('mediasoupSenderLinux manifest inventory is invalid');
  }
  for (const { name, entry } of entries) {
    validatePinRef(entry, pins);
    if (!/^[a-f0-9]{64}$/u.test(String(entry.sha256))) {
      throw new Error(`mediasoupSenderLinux.${name}: invalid sha256`);
    }
  }
}

function validateLogicalBundleInventory(entries, bundleRoot) {
  validateLogicalManifestStructure(entries);
  const rootStat = fs.lstatSync(bundleRoot, { throwIfNoEntry: false });
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('Linux dependency bundle root must be a regular directory');
  }
  const filePaths = new Set(entries.filter(({ entry }) => entry.type === 'file').map(({ entry }) => entry.path));
  const treePaths = entries.filter(({ entry }) => entry.type === 'tree').map(({ entry }) => entry.path);
  const declaredPaths = entries.map(({ entry }) => entry.path);
  const pending = [bundleRoot];
  while (pending.length > 0) {
    const current = pending.pop();
    for (const dirent of fs.readdirSync(current, { withFileTypes: true })) {
      const absolutePath = path.join(current, dirent.name);
      const relativePath = path.relative(bundleRoot, absolutePath).split(path.sep).join('/');
      if (dirent.isSymbolicLink()) {
        throw new Error(`unsupported symbolic link in Linux dependency bundle: ${relativePath}`);
      }
      const withinTree = treePaths.some((treePath) => relativePath === treePath || relativePath.startsWith(`${treePath}/`));
      const declaredAncestor = declaredPaths.some((declaredPath) => declaredPath.startsWith(`${relativePath}/`));
      if (dirent.isDirectory()) {
        if (!withinTree && !declaredAncestor) {
          throw new Error(`unexpected directory in Linux dependency bundle: ${relativePath}`);
        }
        pending.push(absolutePath);
      } else if (dirent.isFile()) {
        if (!withinTree && !filePaths.has(relativePath)) {
          throw new Error(`unexpected file in Linux dependency bundle: ${relativePath}`);
        }
      } else {
        throw new Error(`unsupported entry in Linux dependency bundle: ${relativePath}`);
      }
    }
  }
}

async function verifyManifestGroup({ groupName, bundleRoot = null }) {
  if (groupName === LOGICAL_BUNDLE_GROUP && !bundleRoot) {
    throw new Error('mediasoupSenderLinux verification requires bundleRoot');
  }
  const manifest = readManifest();
  const entries = selectedEntries(manifest, new Set([groupName]));
  if (groupName === LOGICAL_BUNDLE_GROUP) {
    validateLogicalBundleInventory(entries, bundleRoot);
  }
  const pins = JSON.parse(fs.readFileSync(WORKSPACE_PINS_PATH, 'utf8'));
  const aggregate = crypto.createHash('sha256');
  for (const { name, entry } of entries) {
    if (groupName.startsWith('mediasoupSender')) {
      validatePinRef(entry, pins);
    }
    if (!/^[a-f0-9]{64}$/u.test(String(entry.sha256))) {
      throw new Error(`${groupName}.${name}: invalid sha256`);
    }
    const absolutePath = groupName === LOGICAL_BUNDLE_GROUP
      ? resolveBundlePath(bundleRoot, entry.path)
      : resolveManifestPath(entry.path);
    const actual = await hashEntry(entry, absolutePath);
    if (actual !== entry.sha256) {
      throw new Error(`${groupName}.${name}: expected ${entry.sha256} got ${actual} (${entry.path})`);
    }
    aggregate.update(`${name}\n${entry.path}\n${actual}\n${entry.pinRef}\n`);
  }
  return Object.freeze({ groupName, entryCount: entries.length, aggregateDigest: aggregate.digest('hex') });
}

function verifyManifestGroupSync({ groupName, bundleRoot = null }) {
  if (groupName === LOGICAL_BUNDLE_GROUP && !bundleRoot) {
    throw new Error('mediasoupSenderLinux verification requires bundleRoot');
  }
  const manifest = readManifest();
  const entries = selectedEntries(manifest, new Set([groupName]));
  if (groupName === LOGICAL_BUNDLE_GROUP) {
    validateLogicalBundleInventory(entries, bundleRoot);
  }
  const pins = JSON.parse(fs.readFileSync(WORKSPACE_PINS_PATH, 'utf8'));
  const aggregate = crypto.createHash('sha256');
  for (const { name, entry } of entries) {
    if (groupName.startsWith('mediasoupSender')) {
      validatePinRef(entry, pins);
    }
    if (!/^[a-f0-9]{64}$/u.test(String(entry.sha256))) {
      throw new Error(`${groupName}.${name}: invalid sha256`);
    }
    const absolutePath = groupName === LOGICAL_BUNDLE_GROUP
      ? resolveBundlePath(bundleRoot, entry.path)
      : resolveManifestPath(entry.path);
    const actual = hashEntrySync(entry, absolutePath);
    if (actual !== entry.sha256) {
      throw new Error(`${groupName}.${name}: expected ${entry.sha256} got ${actual} (${entry.path})`);
    }
    aggregate.update(`${name}\n${entry.path}\n${actual}\n${entry.pinRef}\n`);
  }
  return Object.freeze({ groupName, entryCount: entries.length, aggregateDigest: aggregate.digest('hex') });
}

function selectedEntries(manifest, only) {
  const availableGroups = Object.keys(manifest).filter((name) => name !== '$comment');
  for (const groupName of only) {
    if (!availableGroups.includes(groupName)) {
      throw new Error(`Unknown manifest group: ${groupName}`);
    }
  }

  const entries = [];
  for (const groupName of availableGroups) {
    if (only.size > 0 && !only.has(groupName)) {
      continue;
    }
    const group = manifest[groupName];
    if (!group || typeof group !== 'object' || Array.isArray(group)) {
      throw new Error(`Manifest group must be an object: ${groupName}`);
    }
    for (const [name, entry] of Object.entries(group)) {
      if (name === '$comment') {
        continue;
      }
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`Manifest entry must be an object: ${groupName}.${name}`);
      }
      entries.push({ groupName, name, entry });
    }
  }
  return entries;
}

async function run() {
  const options = parseArgs(process.argv.slice(2));
  const manifest = readManifest();
  const entries = selectedEntries(manifest, options.only);
  const failures = [];
  const changes = [];
  const logicalEntries = entries.filter(({ groupName }) => groupName === LOGICAL_BUNDLE_GROUP);
  if (logicalEntries.length > 0 && options.update) {
    throw new Error('The logical Linux dependency manifest cannot learn hashes through --update');
  }
  if (logicalEntries.length > 0) {
    validateLogicalManifestStructure(logicalEntries);
  }
  if (logicalEntries.length > 0 && options.bundleRoot) {
    validateLogicalBundleInventory(logicalEntries, options.bundleRoot);
  }
  if (options.proposeLinuxUpdate) {
    if (options.only.size !== 1 || !options.only.has(LOGICAL_BUNDLE_GROUP) || !options.bundleRoot) {
      throw new Error('--propose-linux-update requires --only mediasoupSenderLinux and --bundle-root');
    }
    const proposal = {};
    for (const { name, entry } of logicalEntries) {
      proposal[name] = {
        ...entry,
        sha256: await hashEntry(entry, resolveBundlePath(options.bundleRoot, entry.path))
      };
    }
    console.log(JSON.stringify({ mediasoupSenderLinux: proposal }, null, 2));
    return;
  }

  let hashVerifiedCount = 0;
  const logicalStructureCheckedCount = logicalEntries.length;
  for (const { groupName, name, entry } of entries) {
    const label = `${groupName}.${name}`;
    if (groupName === LOGICAL_BUNDLE_GROUP && !options.bundleRoot) {
      if (options.only.has(LOGICAL_BUNDLE_GROUP)) {
        failures.push(`${label}: --bundle-root is required for Linux bundle verification`);
      }
      continue;
    }
    let absolutePath;
    try {
      if (groupName.startsWith('mediasoupSender')) {
        validatePinRef(entry, JSON.parse(fs.readFileSync(WORKSPACE_PINS_PATH, 'utf8')));
      }
      absolutePath = groupName === LOGICAL_BUNDLE_GROUP
        ? resolveBundlePath(options.bundleRoot, entry.path)
        : resolveManifestPath(entry.path);
      const actual = await hashEntry(entry, absolutePath);
      if (options.update) {
        if (entry.sha256 !== actual) {
          changes.push(`${label}: ${String(entry.sha256)} -> ${actual}`);
          entry.sha256 = actual;
        }
      } else if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
        failures.push(`${label}: expected a 64-character lowercase sha256 got ${String(entry.sha256)} (${String(entry.path)})`);
      } else if (entry.sha256 !== actual) {
        failures.push(`${label}: expected ${entry.sha256} got ${actual} (${entry.path})`);
      }
      hashVerifiedCount += 1;
    } catch (error) {
      failures.push(`${label}: ${error.message} (${String(entry.path)})`);
    }
  }

  if (failures.length > 0) {
    throw new Error(`Native dependency verification failed:\n${failures.join('\n')}`);
  }

  if (options.update) {
    if (changes.length > 0) {
      fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      for (const change of changes) {
        console.log(`UPDATED ${change}`);
      }
    }
    console.log(`OK: native dependency manifest updated (${entries.length} entries checked, ${changes.length} changed).`);
  } else {
    console.log(`OK: native dependency manifest checked (hash-verified ${hashVerifiedCount}, logical-structure-checked ${logicalStructureCheckedCount}).`);
  }
}

if (require.main === module) {
  run().catch((error) => {
    console.error(`ERROR: ${error.message}`);
    process.exit(1);
  });
}

module.exports = {
  MANIFEST_PATH,
  REPO_ROOT,
  hashEntry,
  listTreeFiles,
  resolveManifestPath,
  validateLogicalManifestStructure,
  validateLogicalBundleInventory,
  verifyManifestGroup,
  verifyManifestGroupSync
};
