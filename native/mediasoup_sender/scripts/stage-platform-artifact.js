#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const projectRoot = path.resolve(__dirname, '..');
const platform = process.argv[2];

if (platform !== 'linux-x64' && platform !== 'win32-x64') {
  console.error('Usage: node scripts/stage-platform-artifact.js <linux-x64|win32-x64>');
  process.exit(1);
}

const source = platform === 'linux-x64'
  ? path.join(projectRoot, 'build', 'linux', 'Release', 'mediasoup_sender.node')
  : path.join(projectRoot, 'build', 'Release', 'mediasoup_sender.node');
const target = path.join(projectRoot, 'prebuilds', platform, 'node.napi.node');

function isElfSharedObject(filePath) {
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

if (!fs.existsSync(source)) {
  console.error(`Missing native sender build artifact: ${path.relative(projectRoot, source)}`);
  process.exit(1);
}

if (platform === 'linux-x64' && !isElfSharedObject(source)) {
  console.error(`Linux sender build artifact is not an ELF shared object: ${path.relative(projectRoot, source)}`);
  process.exit(1);
}

fs.mkdirSync(path.dirname(target), { recursive: true });
fs.copyFileSync(source, target);
console.log(`Staged ${path.relative(projectRoot, source)} -> ${path.relative(projectRoot, target)}`);
