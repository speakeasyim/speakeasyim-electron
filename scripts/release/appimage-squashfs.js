'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { TextDecoder } = require('util');

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const SQUASHFS_SUPERBLOCK_SIZE = 96n;
const PROCESS_TIMEOUT_MS = 30_000;
const PROCESS_MAX_BUFFER = 16 * 1024 * 1024;
const CAT_PROCESS_MAX_BUFFER = 64 * 1024;
const INSPECTION_DEADLINE_MS = 10 * 60 * 1000;
const MAX_ENTRY_COUNT = 200_000;
const MAX_REGULAR_FILE_COUNT = 4_096;
const MAX_PATH_BYTES = 4_096;
const REQUIRED_UNSQUASHFS_ERROR = 'unsquashfs >= 4.4 is required to audit AppImage contents';
const REQUIRED_NATIVE_UNSQUASHFS_ERROR = 'unsquashfs >= 4.5 is required to inspect AppImage file headers';

function invalidAppImage(artifactPath, reason) {
  return new Error(`Invalid Type 2 AppImage ${artifactPath}: ${reason}`);
}

function readExactly(fd, length, position, artifactPath, description) {
  if (!Number.isSafeInteger(position) || position < 0) {
    throw invalidAppImage(artifactPath, `${description} offset is not a safe integer`);
  }
  const buffer = Buffer.alloc(length);
  let bytesRead = 0;
  while (bytesRead < length) {
    const count = fs.readSync(fd, buffer, bytesRead, length - bytesRead, position + bytesRead);
    if (count === 0) {
      throw invalidAppImage(artifactPath, `${description} is truncated`);
    }
    bytesRead += count;
  }
  return buffer;
}

function toSafeNumber(value, artifactPath, description) {
  if (value < 0n || value > MAX_SAFE_BIGINT) {
    throw invalidAppImage(artifactPath, `${description} is not a safe integer`);
  }
  return Number(value);
}

function createElfReader(littleEndian) {
  return {
    uint16(buffer, offset) {
      return littleEndian ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset);
    },
    uint32(buffer, offset) {
      return littleEndian ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset);
    },
    uint64(buffer, offset) {
      return littleEndian ? buffer.readBigUInt64LE(offset) : buffer.readBigUInt64BE(offset);
    }
  };
}

function validateTable({ artifactPath, fileSize, headerSize, name, offset, entrySize, count, minimumEntrySize }) {
  if (count === 0) {
    if (offset !== 0n) {
      throw invalidAppImage(artifactPath, `${name} offset must be zero when its count is zero`);
    }
    return 0n;
  }
  if (entrySize < minimumEntrySize) {
    throw invalidAppImage(artifactPath, `${name} entry size ${entrySize} is smaller than ${minimumEntrySize}`);
  }
  if (offset < BigInt(headerSize)) {
    throw invalidAppImage(artifactPath, `${name} starts inside the ELF header`);
  }
  toSafeNumber(offset, artifactPath, `${name} offset`);
  const end = offset + BigInt(entrySize) * BigInt(count);
  toSafeNumber(end, artifactPath, `${name} end`);
  if (end > fileSize) {
    throw invalidAppImage(artifactPath, `${name} is out of file bounds`);
  }
  return end;
}

function readType2AppImageSquashfsOffset(inputPath) {
  const artifactPath = path.resolve(inputPath);
  let fd;
  try {
    fd = fs.openSync(artifactPath, 'r');
    const stats = fs.fstatSync(fd, { bigint: true });
    if (!stats.isFile()) {
      throw invalidAppImage(artifactPath, 'artifact is not a regular file');
    }
    if (stats.size > MAX_SAFE_BIGINT) {
      throw invalidAppImage(artifactPath, 'file size is not a safe integer');
    }
    if (stats.size < 52n + SQUASHFS_SUPERBLOCK_SIZE) {
      throw invalidAppImage(artifactPath, 'artifact is too small');
    }

    const ident = readExactly(fd, 16, 0, artifactPath, 'ELF identification');
    if (!ident.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
      throw invalidAppImage(artifactPath, 'ELF magic is missing');
    }
    const elfClass = ident[4];
    if (elfClass !== 1 && elfClass !== 2) {
      throw invalidAppImage(artifactPath, `unsupported ELF class ${elfClass}`);
    }
    const dataEncoding = ident[5];
    if (dataEncoding !== 1 && dataEncoding !== 2) {
      throw invalidAppImage(artifactPath, `unsupported ELF data encoding ${dataEncoding}`);
    }
    if (ident[6] !== 1) {
      throw invalidAppImage(artifactPath, `unsupported ELF identification version ${ident[6]}`);
    }
    if (ident[8] !== 0x41 || ident[9] !== 0x49 || ident[10] !== 0x02) {
      throw invalidAppImage(artifactPath, 'Type 2 AI signature is missing');
    }

    const isElf64 = elfClass === 2;
    const layout = isElf64
      ? {
          headerSize: 64,
          programHeaderSize: 56,
          sectionHeaderSize: 64,
          phoff: 32,
          shoff: 40,
          ehsize: 52,
          phentsize: 54,
          phnum: 56,
          shentsize: 58,
          shnum: 60,
          shstrndx: 62,
          segmentOffset: 8,
          segmentFileSize: 32,
          sectionOffset: 24,
          sectionSize: 32
        }
      : {
          headerSize: 52,
          programHeaderSize: 32,
          sectionHeaderSize: 40,
          phoff: 28,
          shoff: 32,
          ehsize: 40,
          phentsize: 42,
          phnum: 44,
          shentsize: 46,
          shnum: 48,
          shstrndx: 50,
          segmentOffset: 4,
          segmentFileSize: 16,
          sectionOffset: 16,
          sectionSize: 20
        };
    if (stats.size < BigInt(layout.headerSize) + SQUASHFS_SUPERBLOCK_SIZE) {
      throw invalidAppImage(artifactPath, 'artifact is too small for its ELF class');
    }

    const header = readExactly(fd, layout.headerSize, 0, artifactPath, 'ELF header');
    const reader = createElfReader(dataEncoding === 1);
    if (reader.uint32(header, 20) !== 1) {
      throw invalidAppImage(artifactPath, 'unsupported ELF header version');
    }
    if (reader.uint16(header, layout.ehsize) !== layout.headerSize) {
      throw invalidAppImage(artifactPath, 'ELF header size does not match its class');
    }

    const phoff = isElf64 ? reader.uint64(header, layout.phoff) : BigInt(reader.uint32(header, layout.phoff));
    const shoff = isElf64 ? reader.uint64(header, layout.shoff) : BigInt(reader.uint32(header, layout.shoff));
    const phentsize = reader.uint16(header, layout.phentsize);
    const phnum = reader.uint16(header, layout.phnum);
    const shentsize = reader.uint16(header, layout.shentsize);
    const shnum = reader.uint16(header, layout.shnum);
    const shstrndx = reader.uint16(header, layout.shstrndx);

    if (phnum === 0xffff) {
      throw invalidAppImage(artifactPath, 'extended program-header counts are unsupported');
    }
    if (shnum === 0) {
      throw invalidAppImage(artifactPath, 'zero or extended section-header counts are unsupported');
    }
    if (shstrndx === 0xffff) {
      throw invalidAppImage(artifactPath, 'extended section-name indexes are unsupported');
    }
    if (shstrndx !== 0 && shstrndx >= shnum) {
      throw invalidAppImage(artifactPath, 'section-name index is out of range');
    }

    const programTableEnd = validateTable({
      artifactPath,
      fileSize: stats.size,
      headerSize: layout.headerSize,
      name: 'program-header table',
      offset: phoff,
      entrySize: phentsize,
      count: phnum,
      minimumEntrySize: layout.programHeaderSize
    });
    const sectionTableEnd = validateTable({
      artifactPath,
      fileSize: stats.size,
      headerSize: layout.headerSize,
      name: 'section-header table',
      offset: shoff,
      entrySize: shentsize,
      count: shnum,
      minimumEntrySize: layout.sectionHeaderSize
    });

    const lastSectionPosition = shoff + BigInt(shentsize) * BigInt(shnum - 1);
    const lastSection = readExactly(
      fd,
      shentsize,
      toSafeNumber(lastSectionPosition, artifactPath, 'last section-header offset'),
      artifactPath,
      'last section header'
    );
    const lastSectionOffset = isElf64
      ? reader.uint64(lastSection, layout.sectionOffset)
      : BigInt(reader.uint32(lastSection, layout.sectionOffset));
    const lastSectionSize = isElf64
      ? reader.uint64(lastSection, layout.sectionSize)
      : BigInt(reader.uint32(lastSection, layout.sectionSize));
    const lastSectionEnd = lastSectionOffset + lastSectionSize;
    toSafeNumber(lastSectionEnd, artifactPath, 'last section end');
    const candidate = sectionTableEnd > lastSectionEnd ? sectionTableEnd : lastSectionEnd;
    const candidateNumber = toSafeNumber(candidate, artifactPath, 'SquashFS offset');

    if (programTableEnd > candidate) {
      throw invalidAppImage(artifactPath, 'program-header table extends beyond the structural end');
    }
    if (candidate + SQUASHFS_SUPERBLOCK_SIZE > stats.size) {
      throw invalidAppImage(artifactPath, 'SquashFS superblock is truncated or out of bounds');
    }

    for (let index = 0; index < phnum; index += 1) {
      const position = phoff + BigInt(phentsize) * BigInt(index);
      const entry = readExactly(
        fd,
        phentsize,
        toSafeNumber(position, artifactPath, `program header ${index} offset`),
        artifactPath,
        `program header ${index}`
      );
      const segmentOffset = isElf64
        ? reader.uint64(entry, layout.segmentOffset)
        : BigInt(reader.uint32(entry, layout.segmentOffset));
      const segmentFileSize = isElf64
        ? reader.uint64(entry, layout.segmentFileSize)
        : BigInt(reader.uint32(entry, layout.segmentFileSize));
      if (segmentFileSize === 0n) {
        continue;
      }
      const segmentEnd = segmentOffset + segmentFileSize;
      toSafeNumber(segmentOffset, artifactPath, `program header ${index} file offset`);
      toSafeNumber(segmentEnd, artifactPath, `program header ${index} file end`);
      if (segmentEnd > stats.size || segmentEnd > candidate) {
        throw invalidAppImage(artifactPath, `program header ${index} file range exceeds the structural end`);
      }
    }

    for (let index = 0; index < shnum; index += 1) {
      const position = shoff + BigInt(shentsize) * BigInt(index);
      const entry = readExactly(
        fd,
        shentsize,
        toSafeNumber(position, artifactPath, `section header ${index} offset`),
        artifactPath,
        `section header ${index}`
      );
      const sectionType = reader.uint32(entry, 4);
      const sectionOffset = isElf64
        ? reader.uint64(entry, layout.sectionOffset)
        : BigInt(reader.uint32(entry, layout.sectionOffset));
      const sectionSize = isElf64
        ? reader.uint64(entry, layout.sectionSize)
        : BigInt(reader.uint32(entry, layout.sectionSize));
      if (sectionType === 8 || sectionSize === 0n) {
        continue;
      }
      const sectionEnd = sectionOffset + sectionSize;
      toSafeNumber(sectionOffset, artifactPath, `section header ${index} file offset`);
      toSafeNumber(sectionEnd, artifactPath, `section header ${index} file end`);
      if (sectionEnd > stats.size || sectionEnd > candidate) {
        throw invalidAppImage(artifactPath, `section header ${index} file range exceeds the structural end`);
      }
    }

    const superblock = readExactly(
      fd,
      Number(SQUASHFS_SUPERBLOCK_SIZE),
      candidateNumber,
      artifactPath,
      'SquashFS superblock'
    );
    if (!superblock.subarray(0, 4).equals(Buffer.from('hsqs', 'ascii'))) {
      throw invalidAppImage(artifactPath, `SquashFS magic is missing at structural offset ${candidateNumber}`);
    }
    const inodeCount = superblock.readUInt32LE(4);
    const blockSize = superblock.readUInt32LE(12);
    const fragmentCount = superblock.readUInt32LE(16);
    const blockLog = superblock.readUInt16LE(22);
    const majorVersion = superblock.readUInt16LE(28);
    const minorVersion = superblock.readUInt16LE(30);
    const bytesUsed = superblock.readBigUInt64LE(40);
    if (majorVersion !== 4 || minorVersion !== 0) {
      throw invalidAppImage(
        artifactPath,
        `unsupported SquashFS version ${majorVersion}.${minorVersion}; expected 4.0`
      );
    }
    if (inodeCount < 1 || inodeCount > MAX_ENTRY_COUNT) {
      throw invalidAppImage(artifactPath, `SquashFS inode count exceeds safe bounds: ${inodeCount}`);
    }
    if (fragmentCount > MAX_ENTRY_COUNT) {
      throw invalidAppImage(artifactPath, `SquashFS fragment count exceeds safe bounds: ${fragmentCount}`);
    }
    if (
      blockSize < 4 * 1024 ||
      blockSize > 1024 * 1024 ||
      (blockSize & (blockSize - 1)) !== 0
    ) {
      throw invalidAppImage(artifactPath, `SquashFS block size is invalid: ${blockSize}`);
    }
    if (blockLog < 12 || blockLog > 20 || 2 ** blockLog !== blockSize) {
      throw invalidAppImage(artifactPath, `SquashFS block log does not match block size: ${blockLog}`);
    }
    const availableSquashfsBytes = stats.size - candidate;
    if (bytesUsed < SQUASHFS_SUPERBLOCK_SIZE || bytesUsed > availableSquashfsBytes) {
      throw invalidAppImage(artifactPath, `SquashFS bytes_used is outside artifact bounds: ${bytesUsed}`);
    }
    return candidateNumber;
  } catch (error) {
    if (error && error.message && error.message.startsWith('Invalid Type 2 AppImage ')) {
      throw error;
    }
    throw invalidAppImage(artifactPath, error && error.message ? error.message : String(error));
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function createUnsquashfsEnv() {
  const executablePath = process.env.PATH || process.env.Path;
  return {
    ...(executablePath === undefined ? {} : { PATH: executablePath }),
    LANG: 'C',
    LC_ALL: 'C'
  };
}

function runUnsquashfs(args, options = {}) {
  return spawnSync('unsquashfs', args, {
    encoding: null,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    timeout: options.timeout || PROCESS_TIMEOUT_MS,
    maxBuffer: options.maxBuffer || PROCESS_MAX_BUFFER,
    env: createUnsquashfsEnv()
  });
}

function parseUnsquashfsVersion(result) {
  if (result.error || result.signal !== null && result.signal !== undefined) {
    throw new Error(REQUIRED_UNSQUASHFS_ERROR);
  }
  let stdout;
  let stderr;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    stdout = decoder.decode(result.stdout);
    stderr = decoder.decode(result.stderr);
  } catch (_error) {
    throw new Error(REQUIRED_UNSQUASHFS_ERROR);
  }
  const lines = `${stdout}\n${stderr}`.split(/\r?\n/);
  const matches = lines
    .map((line) => /^unsquashfs version (\d+)\.(\d+)(?:\.\d+)?(?: \([^\r\n()]+\))?$/.exec(line))
    .filter(Boolean);
  if (matches.length !== 1 || result.status !== 0 && result.status !== 1) {
    throw new Error(REQUIRED_UNSQUASHFS_ERROR);
  }
  const major = Number(matches[0][1]);
  const minor = Number(matches[0][2]);
  if (major < 4 || major === 4 && minor < 4) {
    throw new Error(REQUIRED_UNSQUASHFS_ERROR);
  }
  return { major, minor };
}

function parseArchivePath(displayPath, artifactPath, operation) {
  if (
    /[\u0000-\u001f\u007f-\u009f]/u.test(displayPath) ||
    displayPath.includes('\\') ||
    displayPath === 'squashfs-root'
  ) {
    if (displayPath === 'squashfs-root') {
      return null;
    }
    throw new Error(`${operation} ${artifactPath}: unsquashfs output contains an unsafe path`);
  }
  if (!displayPath.startsWith('squashfs-root/')) {
    throw new Error(`${operation} ${artifactPath}: output escaped the listing root`);
  }
  const relativePath = displayPath.slice('squashfs-root/'.length);
  const components = relativePath.split('/');
  if (
    Buffer.byteLength(relativePath, 'utf8') > MAX_PATH_BYTES ||
    path.posix.isAbsolute(relativePath) ||
    components.some((component) => component === '' || component === '.' || component === '..')
  ) {
    throw new Error(`${operation} ${artifactPath}: unsquashfs output contains an unsafe path`);
  }
  return relativePath;
}

function parseListingOutput(stdout, artifactPath) {
  const operation = 'Failed to list AppImage contents';
  if (!Buffer.isBuffer(stdout)) {
    throw new Error(`${operation} ${artifactPath}: unsquashfs returned invalid output`);
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout);
  } catch (_error) {
    throw new Error(`${operation} ${artifactPath}: unsquashfs output is not valid UTF-8`);
  }
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  if (lines.length === 0 || lines.some((line) => line === '')) {
    throw new Error(`${operation} ${artifactPath}: unsquashfs output is empty or ambiguous`);
  }

  const entries = [];
  const seen = new Set();
  let rootCount = 0;
  for (const line of lines) {
    const relativePath = parseArchivePath(line, artifactPath, operation);
    if (relativePath === null) {
      rootCount += 1;
      if (rootCount > 1) {
        throw new Error(`${operation} ${artifactPath}: duplicate listing root`);
      }
      continue;
    }
    if (seen.has(relativePath)) {
      throw new Error(`${operation} ${artifactPath}: duplicate listing path ${relativePath}`);
    }
    seen.add(relativePath);
    entries.push(relativePath);
    if (entries.length > MAX_ENTRY_COUNT) {
      throw new Error(`${operation} ${artifactPath}: entry count exceeds ${MAX_ENTRY_COUNT}`);
    }
  }
  if (entries.length === 0) {
    throw new Error(`${operation} ${artifactPath}: unsquashfs output is empty or has an ambiguous root`);
  }
  return entries;
}

function runListing(artifactPath, offset, timeout) {
  const result = runUnsquashfs([
    '-lc',
    '-o',
    String(offset),
    '-d',
    'squashfs-root',
    artifactPath
  ], { timeout });
  if (result.error || result.signal !== null && result.signal !== undefined || result.status !== 0) {
    const reason = result.error && result.error.message ? result.error.message : `exit status ${result.status}`;
    throw new Error(`Failed to list AppImage contents ${artifactPath}: ${reason}`);
  }
  return parseListingOutput(result.stdout, artifactPath);
}

function listType2AppImageEntries(inputPath) {
  const artifactPath = path.resolve(inputPath);
  const offset = readType2AppImageSquashfsOffset(artifactPath);
  const versionResult = runUnsquashfs(['-version']);
  parseUnsquashfsVersion(versionResult);
  return runListing(artifactPath, offset);
}

function parseSafeMetadataInteger(value, artifactPath) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Failed to inspect AppImage metadata ${artifactPath}: numeric field is outside safe bounds`);
  }
  return parsed;
}

function parseMetadataOutput(stdout, artifactPath) {
  const operation = 'Failed to inspect AppImage metadata';
  if (!Buffer.isBuffer(stdout)) {
    throw new Error(`${operation} ${artifactPath}: unsquashfs returned invalid output`);
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout);
  } catch (_error) {
    throw new Error(`${operation} ${artifactPath}: unsquashfs output is not valid UTF-8`);
  }
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  if (lines.length === 0 || lines.some((line) => line === '')) {
    throw new Error(`${operation} ${artifactPath}: unsquashfs output is empty or ambiguous`);
  }

  const entries = [];
  const seen = new Set();
  let rootCount = 0;
  for (const line of lines) {
    if (/[\u0000-\u001f\u007f-\u009f]/u.test(line) || line.includes('\\')) {
      throw new Error(`${operation} ${artifactPath}: unsquashfs output contains unsafe metadata`);
    }
    const match = /^([bcdlps-])[rwxStTs-]{9} +(\d+)\/(\d+) +(\d+)(?:, *(\d+))? +(\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?) +(.+)$/.exec(line);
    if (!match) {
      throw new Error(`${operation} ${artifactPath}: malformed metadata record`);
    }
    const [, type, uid, gid, sizeOrMajor, minor, , pathAndTarget] = match;
    parseSafeMetadataInteger(uid, artifactPath);
    parseSafeMetadataInteger(gid, artifactPath);
    parseSafeMetadataInteger(sizeOrMajor, artifactPath);
    if (minor !== undefined) {
      parseSafeMetadataInteger(minor, artifactPath);
    }

    let displayPath = pathAndTarget;
    if (type === 'l') {
      const arrowIndex = pathAndTarget.indexOf(' -> ');
      if (arrowIndex < 0 || arrowIndex === pathAndTarget.length - 4) {
        throw new Error(`${operation} ${artifactPath}: malformed symlink metadata`);
      }
      displayPath = pathAndTarget.slice(0, arrowIndex);
    } else if (pathAndTarget.includes(' -> ')) {
      throw new Error(`${operation} ${artifactPath}: ambiguous metadata path`);
    }
    const relativePath = parseArchivePath(displayPath, artifactPath, operation);
    if (relativePath === null) {
      rootCount += 1;
      if (rootCount > 1 || type !== 'd') {
        throw new Error(`${operation} ${artifactPath}: invalid metadata root`);
      }
      continue;
    }
    if (seen.has(relativePath)) {
      throw new Error(`${operation} ${artifactPath}: duplicate metadata path ${relativePath}`);
    }
    seen.add(relativePath);
    if (entries.length >= MAX_ENTRY_COUNT) {
      throw new Error(`${operation} ${artifactPath}: entry count exceeds ${MAX_ENTRY_COUNT}`);
    }
    if (type === 'b' || type === 'c' || type === 'p' || type === 's') {
      throw new Error(`${operation} ${artifactPath}: unsupported special file type ${type} at ${relativePath}`);
    }
    if (minor !== undefined) {
      throw new Error(`${operation} ${artifactPath}: unexpected device metadata at ${relativePath}`);
    }
    entries.push({ path: relativePath, type });
  }
  if (rootCount !== 1 || entries.length === 0) {
    throw new Error(`${operation} ${artifactPath}: metadata root or contents are missing`);
  }
  return entries;
}

function snapshotArtifactIdentity(artifactPath) {
  const stats = fs.lstatSync(artifactPath, { bigint: true });
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw invalidAppImage(artifactPath, 'artifact must be a regular nonsymlink file');
  }
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs
  };
}

function assertArtifactIdentity(artifactPath, expected) {
  let actual;
  try {
    actual = snapshotArtifactIdentity(artifactPath);
  } catch (_error) {
    throw invalidAppImage(artifactPath, 'artifact identity changed during inspection');
  }
  if (
    actual.dev !== expected.dev ||
    actual.ino !== expected.ino ||
    actual.size !== expected.size ||
    actual.mtimeNs !== expected.mtimeNs ||
    actual.ctimeNs !== expected.ctimeNs
  ) {
    throw invalidAppImage(artifactPath, 'artifact identity changed during inspection');
  }
}

function remainingInspectionTime(deadline, artifactPath) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new Error(`Failed to inspect AppImage ${artifactPath}: inspection deadline exceeded`);
  }
  return Math.min(PROCESS_TIMEOUT_MS, remaining);
}

function runInspectionCommand(args, deadline, artifactPath, maxBuffer = PROCESS_MAX_BUFFER) {
  const result = runUnsquashfs(args, {
    timeout: remainingInspectionTime(deadline, artifactPath),
    maxBuffer
  });
  remainingInspectionTime(deadline, artifactPath);
  return result;
}

function readRegularFileHeader(artifactPath, offset, relativePath, deadline) {
  const result = runInspectionCommand([
    '-quiet',
    '-no-progress',
    '-no-wildcards',
    '-processors',
    '1',
    '-data-queue',
    '8',
    '-frag-queue',
    '8',
    '-cat',
    '-o',
    String(offset),
    artifactPath,
    relativePath
  ], deadline, artifactPath, CAT_PROCESS_MAX_BUFFER);
  if (!Buffer.isBuffer(result.stdout) || !Buffer.isBuffer(result.stderr)) {
    throw new Error(`Failed to read AppImage entry ${relativePath} from ${artifactPath}: invalid process output`);
  }
  const signaled = result.signal !== null && result.signal !== undefined;
  if (!result.error && !signaled && result.status === 0) {
    return Buffer.from(result.stdout.subarray(0, 64));
  }
  if (
    result.error &&
    result.error.code === 'ENOBUFS' &&
    result.stdout.length >= 64 &&
    result.stderr.length === 0
  ) {
    return Buffer.from(result.stdout.subarray(0, 64));
  }
  const reason = result.error && result.error.message ? result.error.message : `exit status ${result.status}`;
  throw new Error(`Failed to read AppImage entry ${relativePath} from ${artifactPath}: ${reason}`);
}

function inspectType2AppImageRegularEntries(inputPath) {
  const artifactPath = path.resolve(inputPath);
  const identity = snapshotArtifactIdentity(artifactPath);
  const deadline = Date.now() + INSPECTION_DEADLINE_MS;
  let inspectionResult;
  let inspectionError;
  try {
    const offset = readType2AppImageSquashfsOffset(artifactPath);
    assertArtifactIdentity(artifactPath, identity);
    const versionResult = runInspectionCommand(['-version'], deadline, artifactPath);
    const version = parseUnsquashfsVersion(versionResult);
    if (version.major < 4 || version.major === 4 && version.minor < 5) {
      throw new Error(REQUIRED_NATIVE_UNSQUASHFS_ERROR);
    }
    const listedPaths = runListing(
      artifactPath,
      offset,
      remainingInspectionTime(deadline, artifactPath)
    );
    remainingInspectionTime(deadline, artifactPath);

    const metadataResult = runInspectionCommand([
      '-lln',
      '-UTC',
      '-o',
      String(offset),
      '-d',
      'squashfs-root',
      artifactPath
    ], deadline, artifactPath);
    if (
      metadataResult.error ||
      metadataResult.signal !== null && metadataResult.signal !== undefined ||
      metadataResult.status !== 0
    ) {
      const reason = metadataResult.error && metadataResult.error.message
        ? metadataResult.error.message
        : `exit status ${metadataResult.status}`;
      throw new Error(`Failed to inspect AppImage metadata ${artifactPath}: ${reason}`);
    }
    const metadataEntries = parseMetadataOutput(metadataResult.stdout, artifactPath);
    const listedPathSet = new Set(listedPaths);
    const metadataPathSet = new Set(metadataEntries.map((entry) => entry.path));
    if (
      listedPaths.some((listedPath) => !metadataPathSet.has(listedPath)) ||
      metadataEntries.some((entry) => entry.type !== 'd' && !listedPathSet.has(entry.path))
    ) {
      throw new Error(`Failed to inspect AppImage metadata ${artifactPath}: listing and metadata path sets differ`);
    }

    const regularEntries = metadataEntries.filter((entry) => entry.type === '-');
    if (regularEntries.length > MAX_REGULAR_FILE_COUNT) {
      throw new Error(
        `Failed to inspect AppImage metadata ${artifactPath}: regular file count exceeds ${MAX_REGULAR_FILE_COUNT}`
      );
    }
    const entries = regularEntries.map((entry) => ({
      path: entry.path,
      header: readRegularFileHeader(artifactPath, offset, entry.path, deadline)
    }));
    inspectionResult = {
      entries,
      regularFileCount: regularEntries.length
    };
  } catch (error) {
    inspectionError = error;
  }

  assertArtifactIdentity(artifactPath, identity);
  if (inspectionError) {
    throw inspectionError;
  }
  return inspectionResult;
}

module.exports = {
  inspectType2AppImageRegularEntries,
  listType2AppImageEntries,
  readType2AppImageSquashfsOffset
};
