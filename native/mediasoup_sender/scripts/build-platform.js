#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');

const script = process.platform === 'win32' ? 'build:win32' : 'build:linux';
const result = spawnSync('npm', ['run', script], {
  stdio: 'inherit',
  shell: process.platform === 'win32'
});

process.exit(result.status === null ? 1 : result.status);
