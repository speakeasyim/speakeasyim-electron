import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import authenticity from '../js/updater/UpdateArtifactAuthenticity.js';

const semver = createRequire(new URL('../mediasoupServer/package.json', import.meta.url))('semver');
export const compareVersions = semver.compare;
export const manifestName = 'server-release-manifest.json';
export const officialFeed = 'https://speakeasy.im/downloads/self-host/server-release-manifest.json';
export const schema = 'speakeasy-self-host-server-release-v1';
export const packageKinds = Object.freeze(['windows-installer', 'linux-deb', 'linux-tarball', 'docker-bundle', 'docker-image', 'linux-snap']);

export class UpdateError extends Error {
  constructor(status, message, cause) {
    super(message, { cause });
    this.status = status;
  }
}

function malformed(message) {
  throw new UpdateError('malformed-metadata', message);
}

export function requireVersion(version) {
  const parsed = typeof version === 'string' && semver.parse(version);
  if (!parsed || parsed.version !== version) malformed('Invalid server release version.');
  return version;
}

export function artifactName(kind, version) {
  requireVersion(version);
  switch (kind) {
    case 'windows-installer': return `Speakeasy-Self-Host-${version}-Setup.exe`;
    case 'linux-deb': return `speakeasy-self-host_${version}_amd64.deb`;
    case 'linux-snap': return `speakeasy-self-host_${version}_amd64.snap`;
    case 'linux-tarball': return `speakeasy-self-host-${version}-linux-x64.tar.gz`;
    case 'docker-bundle': return `speakeasy-self-host-docker-${version}.tar.gz`;
    case 'docker-image': return `speakeasy-self-host-docker-image-${version}.tar.gz`;
    default: malformed('Unknown server release package kind.');
  }
}

export function trusted(operation) {
  try {
    return operation();
  } catch (cause) {
    throw new UpdateError('untrusted-metadata', 'Server update authentication failed.', cause);
  }
}

export function trustedUrl(value, trust) {
  if (typeof value !== 'string' || !value) malformed('Missing release URL.');
  return trusted(() => {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || !trust.feedHosts.origins.includes(url.origin)) {
      throw new Error('Untrusted update URL.');
    }
    return url.href;
  });
}

function fields(value, names) {
  if (!value || JSON.stringify(Object.keys(value)) !== JSON.stringify(names)) malformed('Invalid server release fields or field order.');
}

export function verifyRelease(document, trust, startKey = trust.releaseKey) {
  fields(document, ['schema', 'version', 'releasedAt', 'releaseNotesUrl', 'keyId', 'releaseKeyChain', 'artifacts', 'signature']);
  const { signature, ...payload } = document;
  if (payload.schema !== schema) malformed('Unknown server release schema.');
  requireVersion(payload.version);
  if (!Number.isFinite(Date.parse(payload.releasedAt)) || new Date(payload.releasedAt).toISOString() !== payload.releasedAt) malformed('Invalid release date.');
  if (!Array.isArray(payload.artifacts) || !payload.artifacts.length || payload.artifacts.length > packageKinds.length) malformed('Invalid release artifacts.');
  trustedUrl(payload.releaseNotesUrl, trust);
  const kinds = new Set();
  for (const entry of payload.artifacts) {
    const required = ['packageKind', 'fileName', 'downloadUrl', 'bytes', 'sha256', 'sha512'];
    if (entry?.packageKind === 'windows-installer') required.push('windowsSignaturePolicy');
    fields(entry, required);
    if (kinds.has(entry.packageKind) || entry.fileName !== artifactName(entry.packageKind, payload.version) ||
        !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(entry.sha256) ||
        typeof entry.sha512 !== 'string' || !/^[a-f0-9]{128}$/u.test(entry.sha512)) malformed('Invalid server artifact metadata.');
    trustedUrl(entry.downloadUrl, trust);
    if (required.includes('windowsSignaturePolicy')) {
      try { authenticity.validateWindowsSignature('win32-x64', entry.windowsSignaturePolicy); }
      catch (cause) { throw new UpdateError('malformed-metadata', 'Invalid Windows publisher policy.', cause); }
    }
    kinds.add(entry.packageKind);
  }
  return trusted(() => {
    const key = authenticity.advanceReleaseKey(startKey, payload.releaseKeyChain, trust.recoveryKey);
    const bytes = Buffer.from(signature, 'base64');
    if (key.keyId !== payload.keyId || bytes.length !== 64 || bytes.toString('base64') !== signature ||
      !crypto.verify(null, Buffer.from(JSON.stringify(payload)), authenticity.parseEd25519PublicKeySpkiBase64(key.publicKeySpkiBase64), bytes)) throw new Error('Signature mismatch.');
    return key;
  });
}

export const validateTrust = authenticity.validateUpdateTrustDocument;
