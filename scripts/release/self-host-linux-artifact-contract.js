'use strict';

const path = require('path');
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function parseVersion(version) {
  const value = typeof version === 'string' ? version.trim() : '';
  const match = VERSION_PATTERN.exec(value);
  if (!match) {
    throw new Error(`Invalid client version: ${version}`);
  }

  const prerelease = match[4] || '';
  if (prerelease) {
    for (const part of prerelease.split('.')) {
      if (/^\d+$/.test(part) && part.length > 1 && part.startsWith('0')) {
        throw new Error(`Invalid client version: ${version}`);
      }
    }
  }

  return {
    raw: value,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    build: match[5] || ''
  };
}

function normalizeVersion(version) {
  return parseVersion(version).raw;
}

const SELF_HOST_RELEASE_MANIFEST_FILE = 'release-manifest.json';
const SELF_HOST_SHA256SUMS_FILE = 'SHA256SUMS';
const SELF_HOST_RELEASE_MANIFEST_SCHEMA = 'speakeasy-self-host-linux-release-manifest-v1';
const SELF_HOST_PACKAGE_NAME = 'speakeasy-self-host';
const SELF_HOST_ARCHITECTURE = 'amd64';
const SELF_HOST_ARTIFACT_KINDS = Object.freeze([
  'deb',
  'tarball',
  'docker-bundle',
  'docker-image-tar',
  'snap'
]);

function normalizeCanonicalVersion(version, label = 'version') {
  if (typeof version !== 'string' || version !== version.trim() || !VERSION_PATTERN.test(version)) {
    throw new Error(`${label} must be a canonical SemVer`);
  }
  try {
    const normalized = normalizeVersion(version);
    if (normalized !== version) {
      throw new Error(`${label} must be a canonical SemVer`);
    }
    return normalized;
  } catch (error) {
    throw new Error(`${label} must be a canonical SemVer`, { cause: error });
  }
}

function createSelfHostLinuxArtifactNames(version) {
  const normalizedVersion = normalizeCanonicalVersion(version);
  return Object.freeze({
    deb: `${SELF_HOST_PACKAGE_NAME}_${normalizedVersion}_${SELF_HOST_ARCHITECTURE}.deb`,
    tarball: `${SELF_HOST_PACKAGE_NAME}_${normalizedVersion}_linux_${SELF_HOST_ARCHITECTURE}.tar.gz`,
    'docker-bundle': `${SELF_HOST_PACKAGE_NAME}_${normalizedVersion}_docker_${SELF_HOST_ARCHITECTURE}.tar.gz`,
    'docker-image-tar': `${SELF_HOST_PACKAGE_NAME}_docker_image_${SELF_HOST_ARCHITECTURE}.tar`,
    snap: `${SELF_HOST_PACKAGE_NAME}_${normalizedVersion}_${SELF_HOST_ARCHITECTURE}.snap`
  });
}

function validateSelfHostLinuxReleaseManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(`${SELF_HOST_RELEASE_MANIFEST_FILE} must contain a JSON object`);
  }
  if (manifest.schema !== SELF_HOST_RELEASE_MANIFEST_SCHEMA) {
    throw new Error(`${SELF_HOST_RELEASE_MANIFEST_FILE} schema must be ${SELF_HOST_RELEASE_MANIFEST_SCHEMA}`);
  }
  if (manifest.packageName !== SELF_HOST_PACKAGE_NAME) {
    throw new Error(`${SELF_HOST_RELEASE_MANIFEST_FILE} packageName must be ${SELF_HOST_PACKAGE_NAME}`);
  }
  if (manifest.architecture !== SELF_HOST_ARCHITECTURE) {
    throw new Error(`${SELF_HOST_RELEASE_MANIFEST_FILE} architecture must be ${SELF_HOST_ARCHITECTURE}`);
  }

  const packageVersion = normalizeCanonicalVersion(
    manifest.packageVersion,
    `${SELF_HOST_RELEASE_MANIFEST_FILE} packageVersion`
  );
  const artifactNames = createSelfHostLinuxArtifactNames(packageVersion);
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length !== SELF_HOST_ARTIFACT_KINDS.length) {
    throw new Error(
      `${SELF_HOST_RELEASE_MANIFEST_FILE} must contain exactly ${SELF_HOST_ARTIFACT_KINDS.length} artifacts`
    );
  }

  const artifactsByKind = Object.create(null);
  for (const artifact of manifest.artifacts) {
    if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) {
      throw new Error(`${SELF_HOST_RELEASE_MANIFEST_FILE} artifacts must be objects`);
    }
    if (!SELF_HOST_ARTIFACT_KINDS.includes(artifact.kind)) {
      throw new Error(`${SELF_HOST_RELEASE_MANIFEST_FILE} contains unsupported artifact kind: ${artifact.kind}`);
    }
    if (artifactsByKind[artifact.kind]) {
      throw new Error(`${SELF_HOST_RELEASE_MANIFEST_FILE} contains duplicate artifact kind: ${artifact.kind}`);
    }
    const expectedFileName = artifactNames[artifact.kind];
    if (artifact.fileName !== expectedFileName) {
      throw new Error(
        `${SELF_HOST_RELEASE_MANIFEST_FILE} artifact ${artifact.kind} fileName must be ${expectedFileName}`
      );
    }
    if (!Number.isSafeInteger(artifact.bytes) || artifact.bytes <= 0) {
      throw new Error(
        `${SELF_HOST_RELEASE_MANIFEST_FILE} artifact ${artifact.fileName} must declare a positive safe byte size`
      );
    }
    if (typeof artifact.sha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(artifact.sha256)) {
      throw new Error(
        `${SELF_HOST_RELEASE_MANIFEST_FILE} artifact ${artifact.fileName} must declare a SHA-256 hash`
      );
    }
    if (artifact.path !== undefined && artifact.path !== null && typeof artifact.path !== 'string') {
      throw new Error(
        `${SELF_HOST_RELEASE_MANIFEST_FILE} artifact ${artifact.fileName} path must be a string when present`
      );
    }
    if (artifact.path && path.basename(artifact.path) !== artifact.fileName) {
      throw new Error(
        `${SELF_HOST_RELEASE_MANIFEST_FILE} artifact ${artifact.fileName} path does not match fileName`
      );
    }

    artifactsByKind[artifact.kind] = Object.freeze({
      kind: artifact.kind,
      fileName: artifact.fileName,
      bytes: artifact.bytes,
      sha256: artifact.sha256.toLowerCase(),
      ...(artifact.path !== undefined ? { path: artifact.path } : {})
    });
  }

  const artifacts = Object.freeze(SELF_HOST_ARTIFACT_KINDS.map((kind) => {
    const artifact = artifactsByKind[kind];
    if (!artifact) {
      throw new Error(`${SELF_HOST_RELEASE_MANIFEST_FILE} is missing artifact kind: ${kind}`);
    }
    return artifact;
  }));

  return Object.freeze({
    packageVersion,
    artifactNames,
    artifacts,
    artifactsByKind: Object.freeze(artifactsByKind)
  });
}

module.exports = {
  SELF_HOST_ARCHITECTURE,
  SELF_HOST_ARTIFACT_KINDS,
  SELF_HOST_PACKAGE_NAME,
  SELF_HOST_RELEASE_MANIFEST_FILE,
  SELF_HOST_RELEASE_MANIFEST_SCHEMA,
  SELF_HOST_SHA256SUMS_FILE,
  createSelfHostLinuxArtifactNames,
  validateSelfHostLinuxReleaseManifest
};
