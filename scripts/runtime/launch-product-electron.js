'use strict';

const childProcess = require('child_process');
const path = require('path');
const { resolveStockElectronRuntime } = require('./stock-electron-runtime');

function launch(argv = process.argv.slice(2)) {
  const runtime = resolveStockElectronRuntime({ platform: process.platform, architecture: process.arch });
  const child = childProcess.spawn(runtime.executablePath, argv, {
    cwd: path.resolve(__dirname, '..', '..'),
    env: process.env,
    stdio: 'inherit',
    windowsHide: false
  });
  child.on('error', (error) => {
    throw error;
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}

if (require.main === module) launch();

module.exports = { launch };
