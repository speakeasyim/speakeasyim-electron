#!/usr/bin/env node
'use strict';

const { inspectLinuxBundleRecovery, recoverLinuxBundle } = require('./linux-dependency-bundle');

function parseArgs(argv) {
  const options = { inspect: false, recover: false, confirmOwnerStopped: false, expectedLockId: null, expectedTransaction: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--inspect') options.inspect = true;
    else if (arg === '--recover') options.recover = true;
    else if (arg === '--confirm-owner-stopped') options.confirmOwnerStopped = true;
    else if (arg === '--lock-id') options.expectedLockId = argv[++index] || null;
    else if (arg === '--transaction') options.expectedTransaction = argv[++index] || null;
    else throw new Error(`Unsupported argument: ${arg}`);
  }
  if (options.inspect === options.recover) throw new Error('Choose exactly one of --inspect or --recover');
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const result = options.inspect ? inspectLinuxBundleRecovery() : recoverLinuxBundle(options);
  console.log(JSON.stringify(result, null, 2));
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
