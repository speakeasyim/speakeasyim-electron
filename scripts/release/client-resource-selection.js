'use strict';

const fs = require('fs');
const path = require('path');
const {
  getClientPlatformManifest,
  normalizeClientPlatformKey
} = require('./client-platform-manifest');

const PE_ARCHITECTURES = new Map([
  [0x014c, 'x86'],
  [0x8664, 'x64'],
  [0xaa64, 'arm64']
]);
const ELF_ARCHITECTURES = new Map([
  [0x0003, 'x86'],
  [0x003e, 'x64'],
  [0x00b7, 'arm64']
]);
const MAX_PE_HEADER_OFFSET = 1024 * 1024;

function nativeIdentity(format, architecture = null, bits = null) {
  return Object.freeze({ format, architecture, bits });
}

function classifyNativeBinaryIdentity(header) {
  if (!Buffer.isBuffer(header)) {
    throw new TypeError('Native binary header must be a Buffer');
  }
  if (header[0] === 0x4d && header[1] === 0x5a) {
    if (header.length < 64) {
      return nativeIdentity('pe');
    }
    const peOffset = header.readUInt32LE(0x3c);
    if (
      peOffset > MAX_PE_HEADER_OFFSET ||
      peOffset + 26 > header.length ||
      header.subarray(peOffset, peOffset + 4).compare(Buffer.from('PE\0\0', 'binary')) !== 0
    ) {
      return nativeIdentity('pe');
    }
    const machine = header.readUInt16LE(peOffset + 4);
    const optionalMagic = header.readUInt16LE(peOffset + 24);
    const bits = optionalMagic === 0x20b ? 64 : optionalMagic === 0x10b ? 32 : null;
    return nativeIdentity('pe', PE_ARCHITECTURES.get(machine) || null, bits);
  }
  if (header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) {
    const bits = header[4] === 2 ? 64 : header[4] === 1 ? 32 : null;
    if (header.length < 20 || header[6] !== 1 || (header[5] !== 1 && header[5] !== 2)) {
      return nativeIdentity('elf', null, bits);
    }
    const machine = header[5] === 1 ? header.readUInt16LE(18) : header.readUInt16BE(18);
    const architecture = header[5] === 1 ? ELF_ARCHITECTURES.get(machine) || null : null;
    return nativeIdentity('elf', architecture, bits);
  }
  if (
    header.length >= 4 &&
    (
      header[0] === 0xfe && header[1] === 0xed && header[2] === 0xfa &&
        (header[3] === 0xce || header[3] === 0xcf) ||
      (header[0] === 0xce || header[0] === 0xcf) &&
        header[1] === 0xfa && header[2] === 0xed && header[3] === 0xfe
    )
  ) {
    return nativeIdentity('mach-o', null, header[0] === 0xcf || header[3] === 0xcf ? 64 : 32);
  }
  return nativeIdentity('unknown');
}

function readNativeBinaryIdentity(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const prefix = Buffer.alloc(64);
    const prefixBytes = fs.readSync(fd, prefix, 0, prefix.length, 0);
    let header = prefix.subarray(0, prefixBytes);
    if (header[0] === 0x4d && header[1] === 0x5a && header.length >= 64) {
      const peOffset = header.readUInt32LE(0x3c);
      if (peOffset <= MAX_PE_HEADER_OFFSET && peOffset + 26 > header.length) {
        const peHeader = Buffer.alloc(peOffset + 26);
        const peHeaderBytes = fs.readSync(fd, peHeader, 0, peHeader.length, 0);
        header = peHeader.subarray(0, peHeaderBytes);
      }
    }
    return classifyNativeBinaryIdentity(header);
  } finally {
    fs.closeSync(fd);
  }
}

function assertNativeBinaryIdentityMatchesPlatform(identity, filePath, platformKey) {
  const normalizedPlatformKey = normalizeClientPlatformKey(platformKey);
  const manifest = getClientPlatformManifest(normalizedPlatformKey);
  if (
    identity.format !== manifest.nativeBinaryFormat ||
    identity.architecture !== manifest.arch ||
    identity.bits !== manifest.nativeBinaryBits
  ) {
    throw new Error(
      `Native artifact ${filePath} is ${identity.format}/${identity.architecture || 'unknown'}/${identity.bits || 'unknown'}, ` +
      `expected ${manifest.nativeBinaryFormat}/${manifest.arch}/${manifest.nativeBinaryBits} for ${normalizedPlatformKey}`
    );
  }
  return identity;
}

function assertNativeBinaryMatchesPlatform(filePath, platformKey) {
  return assertNativeBinaryIdentityMatchesPlatform(readNativeBinaryIdentity(filePath), filePath, platformKey);
}

function assertNativeResourcesInDirectoryMatchPlatform(directoryPath, platformKey) {
  if (!fs.existsSync(directoryPath)) {
    return;
  }

  const entries = fs.readdirSync(directoryPath, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isDirectory()) {
      assertNativeResourcesInDirectoryMatchPlatform(entryPath, platformKey);
      continue;
    }
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.node')) {
      assertNativeBinaryMatchesPlatform(entryPath, platformKey);
    }
  }
}

function resolveExistingPlatformResource(candidates, platformKey, options = {}) {
  const rootDir = options.projectRoot || process.cwd();
  const requireNativeCheck = options.requireNativeCheck !== false;

  for (const candidate of candidates) {
    const absolutePath = path.isAbsolute(candidate)
      ? candidate
      : path.join(rootDir, candidate);
    if (!fs.existsSync(absolutePath)) {
      continue;
    }
    if (requireNativeCheck && absolutePath.toLowerCase().endsWith('.node')) {
      assertNativeBinaryMatchesPlatform(absolutePath, platformKey);
    }
    return absolutePath;
  }

  return null;
}

function isWindowsNsisElevateHelper(relativePath, platformKey) {
  return normalizeClientPlatformKey(platformKey) === 'win32-x64' &&
    relativePath.split(path.sep).join('/') === 'resources/elevate.exe';
}

function assertWindowsNsisElevateHelperIdentity(identity, filePath) {
  if (identity.format !== 'pe' || identity.architecture !== 'x86' || identity.bits !== 32) {
    throw new Error(
      `NSIS elevate helper ${filePath} is ${identity.format}/${identity.architecture || 'unknown'}/${identity.bits || 'unknown'}, expected pe/x86/32`
    );
  }
  return identity;
}

module.exports = {
  assertNativeBinaryIdentityMatchesPlatform,
  assertWindowsNsisElevateHelperIdentity,
  isWindowsNsisElevateHelper,
  assertNativeBinaryMatchesPlatform,
  classifyNativeBinaryIdentity,
  assertNativeResourcesInDirectoryMatchPlatform,
  readNativeBinaryIdentity,
  resolveExistingPlatformResource
};
