'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function sha256Buffer(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const file = fs.openSync(filePath, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead;
    do {
      bytesRead = fs.readSync(file, buffer, 0, buffer.length, null);
      if (bytesRead > 0) {
        hash.update(buffer.subarray(0, bytesRead));
      }
    } while (bytesRead > 0);
  } finally {
    fs.closeSync(file);
  }
  return hash.digest('hex');
}

function collectRuntimeInventory(rootPath) {
  const entries = [];
  function visit(directoryPath, relativeDirectory) {
    const names = fs.readdirSync(directoryPath).sort();
    for (const name of names) {
      const absolutePath = path.join(directoryPath, name);
      const relativePath = path.posix.join(relativeDirectory, name);
      const stat = fs.lstatSync(absolutePath);
      if (stat.isDirectory()) {
        visit(absolutePath, relativePath);
        continue;
      }
      if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(absolutePath);
        entries.push({
          path: relativePath,
          type: 'symlink',
          size: Buffer.byteLength(target),
          sha256: sha256Buffer(target)
        });
        continue;
      }
      if (!stat.isFile()) {
        throw new Error(`Unsupported runtime inventory entry: ${absolutePath}`);
      }
      entries.push({
        path: relativePath,
        type: 'file',
        size: stat.size,
        sha256: sha256File(absolutePath)
      });
    }
  }
  visit(rootPath, '');
  const canonical = entries.map((entry) => JSON.stringify(entry)).join('\n');
  return {
    fileCount: entries.length,
    sha256: sha256Buffer(canonical)
  };
}

module.exports = {
  collectRuntimeInventory,
  sha256File
};
