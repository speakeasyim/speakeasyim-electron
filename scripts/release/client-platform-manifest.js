'use strict';

const path = require('path');
const { resolveClientInstallIdentity } = require('../../shared/clientInstallIdentity');

const DEFAULT_CLIENT_PLATFORM_KEY = 'win32-x64';

const CLIENT_PLATFORM_MANIFEST = Object.freeze({
  'win32-x64': Object.freeze({
    key: 'win32-x64',
    platform: 'win32',
    arch: 'x64',
    updatePlatformPath: 'win32',
    latestMetadataFile: 'latest.yml',
    authenticityManifestFile: 'latest-authenticity.json',
    authenticitySignatureFile: 'latest-authenticity.json.sig',
    installerArtifactKind: 'nsis',
    nativeBinaryFormat: 'pe',
    nativeBinaryBits: 64
  }),
  'linux-x64': Object.freeze({
    key: 'linux-x64',
    platform: 'linux',
    arch: 'x64',
    updatePlatformPath: 'linux-x64',
    latestMetadataFile: 'latest-linux.yml',
    authenticityManifestFile: 'latest-authenticity.json',
    authenticitySignatureFile: 'latest-authenticity.json.sig',
    installerArtifactKind: 'appimage-deb-rpm',
    nativeBinaryFormat: 'elf',
    nativeBinaryBits: 64
  })
});

const CLIENT_ARTIFACT_NAME_FACTORIES = Object.freeze({
  'win32-x64': (appName, version) => Object.freeze({
    installer: `${appName} Setup ${version}.exe`,
    installerBlockmap: `${appName} Setup ${version}.exe.blockmap`,
    downloadInstaller: `${appName}-${version} Setup.exe`
  }),
  'linux-x64': (appName, version) => Object.freeze({
    appImage: `${appName}-${version}-linux-x64.AppImage`,
    deb: `${appName}-${version}-linux-x64.deb`,
    rpm: `${appName}-${version}-linux-x64.rpm`,
    latestMetadata: 'latest-linux.yml'
  })
});

function normalizeClientPlatformKey(value = DEFAULT_CLIENT_PLATFORM_KEY) {
  const key = typeof value === 'string' && value.trim()
    ? value.trim()
    : DEFAULT_CLIENT_PLATFORM_KEY;

  if (!Object.prototype.hasOwnProperty.call(CLIENT_PLATFORM_MANIFEST, key)) {
    throw new Error(`Unsupported client platform: ${key}`);
  }

  return key;
}

function resolveClientPlatformKey(options = {}) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  return normalizeClientPlatformKey(`${platform}-${arch}`);
}

function getClientPlatformManifest(platformKey = DEFAULT_CLIENT_PLATFORM_KEY) {
  return CLIENT_PLATFORM_MANIFEST[normalizeClientPlatformKey(platformKey)];
}

function getClientPublication(platformKey, identityKey) {
  const manifest = getClientPlatformManifest(platformKey);
  const identity = resolveClientInstallIdentity(identityKey);
  const appName = identity.appName;
  const createArtifactNames = CLIENT_ARTIFACT_NAME_FACTORIES[manifest.key];
  return Object.freeze({
    platformKey: manifest.key,
    identityKey: identity.key,
    updateAppId: appName,
    updateFeedPath: `/updates/${appName}/${manifest.updatePlatformPath}`,
    publishDir: path.join('dist', 'updates', appName, manifest.updatePlatformPath),
    artifactNames(version) {
      return createArtifactNames(appName, version);
    }
  });
}

function createClientArtifactNames(platformKey, identityKey, version) {
  const publication = getClientPublication(platformKey, identityKey);
  if (typeof version !== 'string' || version.trim() === '') {
    throw new Error('package.json version is required for client artifact names');
  }
  return publication.artifactNames(version.trim());
}

function getClientUpdatePublishDir(platformKey, identityKey) {
  return getClientPublication(platformKey, identityKey).publishDir;
}

function getClientUpdateFeedPath(platformKey, identityKey) {
  return getClientPublication(platformKey, identityKey).updateFeedPath;
}

function getClientUpdateMetadataFile(platformKey = DEFAULT_CLIENT_PLATFORM_KEY) {
  return getClientPlatformManifest(platformKey).latestMetadataFile;
}

function getClientUpdateAuthenticityFiles(platformKey = DEFAULT_CLIENT_PLATFORM_KEY) {
  const manifest = getClientPlatformManifest(platformKey);
  return Object.freeze({
    manifestFile: manifest.authenticityManifestFile,
    signatureFile: manifest.authenticitySignatureFile
  });
}

module.exports = {
  CLIENT_PLATFORM_MANIFEST,
  DEFAULT_CLIENT_PLATFORM_KEY,
  createClientArtifactNames,
  getClientPlatformManifest,
  getClientPublication,
  getClientUpdateFeedPath,
  getClientUpdateAuthenticityFiles,
  getClientUpdateMetadataFile,
  getClientUpdatePublishDir,
  normalizeClientPlatformKey,
  resolveClientPlatformKey
};
