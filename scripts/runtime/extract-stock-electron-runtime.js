const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadStockElectronPackageAuthority, loadStockElectronManifest, verifyStockRuntimeMirror } = require('./stock-electron-runtime');

function unzipArchive(archive, directory) {
  const result = spawnSync('unzip', ['-q', archive, '-d', directory], { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(`unzip failed: ${result.error?.message ?? result.stderr}`);
}

function extractStockElectronRuntime({ platform, architecture, manifestPath, unpack }) {
  if (typeof unpack !== 'function') throw new Error('unpack is required');
  const options = { platform, architecture, manifestPath };
  const authority = loadStockElectronPackageAuthority(options);
  const { extractedDirectory, archivePath, manifest } = authority;
  if (fs.existsSync(extractedDirectory)) {
    loadStockElectronManifest(options);
    return { status: 'present', extractedDirectory };
  }
  const staging = fs.mkdtempSync(path.join(path.dirname(extractedDirectory), 'extracted.staging-'));
  try {
    unpack(archivePath, staging);
    verifyStockRuntimeMirror(staging, manifest);
    fs.renameSync(staging, extractedDirectory);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  loadStockElectronManifest(options);
  return { status: 'extracted', extractedDirectory };
}

function main(args) {
  const values = {};
  for (const arg of args) {
    const match = /^--(platform|architecture)=(.+)$/u.exec(arg);
    if (!match || Object.hasOwn(values, match[1])) throw new Error(`invalid argument: ${arg}`);
    values[match[1]] = match[2];
  }
  if (!['win32', 'linux'].includes(values.platform) || values.architecture !== 'x64') throw new Error('platform and architecture are required');
  console.log(JSON.stringify(extractStockElectronRuntime({ ...values, unpack: unzipArchive })));
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { extractStockElectronRuntime, unzipArchive };
