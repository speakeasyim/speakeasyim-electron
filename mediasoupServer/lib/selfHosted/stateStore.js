import fs from 'fs';
import path from 'path';
import { randomUUID } from 'node:crypto';

function cloneValue(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

export function readJsonState(filePath, defaultValue = null) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.name === 'SyntaxError')) {
      return cloneValue(defaultValue);
    }
    throw error;
  }
}

export function isUnsupportedDirectoryFsync(error, platform) {
  return platform === 'win32' && error.code === 'EPERM';
}

function fsyncDirectory(directory) {
  const descriptor = fs.openSync(directory, 'r');
  try {
    fs.fsyncSync(descriptor);
  } catch (error) {
    if (!isUnsupportedDirectoryFsync(error, process.platform)) throw error;
  } finally {
    fs.closeSync(descriptor);
  }
}

export function writeFileAtomically(filePath, bytes) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const written = fs.writeSync(descriptor, bytes, offset, bytes.length - offset);
        if (written === 0) throw new Error('Atomic file write made no progress');
        offset += written;
      }
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(temporaryPath);
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') {
        throw new AggregateError([error, cleanupError], 'Atomic file write and temporary-file cleanup failed');
      }
    }
    throw error;
  }
  fsyncDirectory(directory);
}

export function writeJsonState(filePath, value) {
  writeFileAtomically(filePath, Buffer.from(`${JSON.stringify(value, null, 2)}\n`));
  return value;
}

export function updateJsonState(filePath, updater, defaultValue = {}) {
  const previousValue = readJsonState(filePath, defaultValue);
  const nextValue = updater(cloneValue(previousValue));
  return writeJsonState(filePath, nextValue);
}
