#!/usr/bin/env node
'use strict';

const path = require('path');
const { spawnSync } = require('child_process');
const { verifyLinuxBundle, withLinuxBundleLock } = require('./linux-dependency-bundle');

const projectRoot = path.resolve(__dirname, '..');

function run(command, args) {
  const result = spawnSync(command, args, { cwd: projectRoot, stdio: 'inherit', shell: false });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${path.basename(command)} failed with exit code ${result.status}`);
  }
}

async function main() {
  const mode = process.argv[2];
  if (!['build', 'deps', 'runtime'].includes(mode)) {
    throw new Error('Expected mode build, deps, or runtime');
  }
  await withLinuxBundleLock(`linux-${mode}`, async () => {
    const verification = await verifyLinuxBundle();
    console.log(`[mediasoup-sender:linux] Verified dependency bundle ${verification.aggregateDigest}`);
    run(process.execPath, [path.join(__dirname, 'validate-linux-deps.js')]);
    if (mode === 'deps') {
      return;
    }
    if (mode === 'build') {
      run(path.join(projectRoot, 'node_modules', '.bin', 'cmake-js'), [
        'compile',
        '--runtime=electron',
        '--runtime-version=43.8.13',
        '--out=build/linux',
        '--CDCMAKE_C_COMPILER=clang-19',
        '--CDCMAKE_CXX_COMPILER=clang++-19',
        '--CDSPEAKEASY_TARGET_PLATFORM=linux'
      ]);
      run(process.execPath, [path.join(__dirname, 'stage-platform-artifact.js'), 'linux-x64']);
    }
    run(process.execPath, [path.join(__dirname, 'validate-linux-runtime-artifact.js')]);
  });
}

main().catch((error) => {
  console.error(`[mediasoup-sender:linux] ${error.message}`);
  process.exit(1);
});
