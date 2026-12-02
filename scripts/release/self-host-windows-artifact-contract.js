'use strict';

const { fileSha256Sync } = require('../../shared/selfHostArtifactIntegrity.mjs');
const fs = require('fs');
const path = require('path');
const { artifactName } = require('../../shared/selfHostUpdateContract.mjs');

const SELF_HOST_WINDOWS_RELEASE_MANIFEST_FILE = 'release-manifest.json';
const SELF_HOST_WINDOWS_SHA256SUMS_FILE = 'SHA256SUMS';
const SELF_HOST_WINDOWS_RELEASE_MANIFEST_SCHEMA = 'speakeasy-self-host-windows-release-manifest-v1';
const SELF_HOST_WINDOWS_INSTALLER_BASENAME = 'Speakeasy-Self-Host';

function selfHostWindowsInstallerFileName(version) {
  return artifactName('windows-installer', version);
}

function writePublicFile(filePath, contents) {
  fs.writeFileSync(filePath, contents);
  fs.chmodSync(filePath, 0o644);
}

function stageSelfHostWindowsRelease({ sourceDir, stageDir, version }) {
  const fileName = selfHostWindowsInstallerFileName(version);
  const source = path.join(sourceDir, fileName);
  const stat = fs.statSync(source, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    throw new Error(`Missing self-host Windows installer for ${version}: ${source}`);
  }
  fs.mkdirSync(stageDir, { recursive: true });
  const staged = path.join(stageDir, fileName);
  fs.copyFileSync(source, staged);
  fs.chmodSync(staged, 0o644);
  const manifest = {
    schema: SELF_HOST_WINDOWS_RELEASE_MANIFEST_SCHEMA,
    packageName: 'speakeasy-self-host',
    packageVersion: version,
    platform: 'windows',
    architecture: 'x64',
    artifacts: [{
      kind: 'windows-installer',
      fileName,
      bytes: fs.statSync(staged).size,
      sha256: fileSha256Sync(staged)
    }]
  };
  writePublicFile(path.join(stageDir, SELF_HOST_WINDOWS_RELEASE_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  writePublicFile(path.join(stageDir, SELF_HOST_WINDOWS_SHA256SUMS_FILE), `${manifest.artifacts[0].sha256}  ${fileName}\n`);
  return manifest;
}

module.exports = {
  SELF_HOST_WINDOWS_INSTALLER_BASENAME,
  SELF_HOST_WINDOWS_RELEASE_MANIFEST_FILE,
  SELF_HOST_WINDOWS_RELEASE_MANIFEST_SCHEMA,
  SELF_HOST_WINDOWS_SHA256SUMS_FILE,
  selfHostWindowsInstallerFileName,
  stageSelfHostWindowsRelease
};
