'use strict';

const { resolveClientPlatformKey } = require('./client-platform-manifest');
const { run } = require('./run-client-update-release');

function main() {
  run('dev', 'test', resolveClientPlatformKey());
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error('[client-release] Local client build failed.');
    console.error(error?.message || error);
    process.exit(1);
  }
}

module.exports = { main };
