#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { replaceLinuxBundle, verifyLinuxBundle, withLinuxBundleLock } = require('./linux-dependency-bundle');

const projectRoot = path.resolve(__dirname, '..');
const targetDepsRoot = path.join(projectRoot, 'deps-linux');

function usage() {
  console.log('Usage: node scripts/import-linux-deps.js --source <path-to-deps-linux-or-mediasoup-sender-root>');
  console.log('');
  console.log('Copies a Linux mediasoup_sender dependency bundle into native/mediasoup_sender/deps-linux/.');
  console.log('The copied directory is intentionally gitignored; release builds still rebuild the addon from source.');
}

function parseArgs(argv) {
  let source = process.env.SPEAKEASY_MSENDER_LINUX_DEPS_ROOT || '';

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    }
    if (arg === '--source') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('--source requires a path');
      }
      source = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--source=')) {
      source = arg.slice('--source='.length);
      continue;
    }
    throw new Error(`Unsupported argument: ${arg}`);
  }

  if (!source) {
    throw new Error('--source or SPEAKEASY_MSENDER_LINUX_DEPS_ROOT is required');
  }

  return {
    source: path.resolve(source)
  };
}

function resolveDepsRoot(source) {
  const directMarker = path.join(source, 'libwebrtc', 'lib', 'libwebrtc.a');
  if (fs.existsSync(directMarker)) {
    return source;
  }

  const nested = path.join(source, 'deps-linux');
  const nestedMarker = path.join(nested, 'libwebrtc', 'lib', 'libwebrtc.a');
  if (fs.existsSync(nestedMarker)) {
    return nested;
  }

  throw new Error(
    `Linux deps bundle not found at ${source}. Expected libwebrtc/lib/libwebrtc.a or deps-linux/libwebrtc/lib/libwebrtc.a`
  );
}

function runValidation(root = targetDepsRoot) {
  const result = spawnSync(process.execPath, [path.join(projectRoot, 'scripts', 'validate-linux-deps.js')], {
    cwd: projectRoot,
    env: { ...process.env, SPEAKEASY_MSENDER_LINUX_DEPS_ROOT: root },
    stdio: 'inherit',
    shell: false
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`Linux deps validation failed with exit code ${result.status}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sourceDepsRoot = resolveDepsRoot(args.source);

  if (path.resolve(sourceDepsRoot) === path.resolve(targetDepsRoot)) {
    const verification = await withLinuxBundleLock('import-linux-deps-validate', async () => {
      const result = await verifyLinuxBundle(targetDepsRoot);
      runValidation();
      return result;
    });
    console.log(`[mediasoup-sender:linux] deps-linux already staged and verified (${verification.aggregateDigest})`);
    return;
  }

  const verification = await replaceLinuxBundle('import-linux-deps', async (stageDir) => {
    fs.cpSync(sourceDepsRoot, stageDir, {
      recursive: true,
      force: true,
      dereference: false,
      verbatimSymlinks: true
    });
    runValidation(stageDir);
  });

  console.log(
    `[mediasoup-sender:linux] Imported verified deps-linux from ${sourceDepsRoot} (${verification.aggregateDigest})`
  );
}

main().catch((error) => {
  console.error(`[mediasoup-sender:linux] ${error.message}`);
  process.exit(1);
});
