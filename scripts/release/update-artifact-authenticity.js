#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const { CLIENT_WIRE_COMPATIBILITY_EPOCH } = require('../../js/server/serverWireCompatibility.js');
const fs = require('fs');
const path = require('path');
const {
  UPDATE_AUTHENTICITY_SCHEMA_VERSION,
  advanceReleaseKey,
  validateRecoveryKey,
  validateFeedHosts,
  isFullPublisherDn,
  exportEd25519PublicKeySpkiBase64,
  hashFileSha512,
  hashFileSha512Sync,
  signUpdateAuthenticityManifest,
  verifyUpdateAuthenticitySignature
} = require('../../js/updater/UpdateArtifactAuthenticity');
const {
  createClientArtifactNames,
  getClientPlatformManifest,
  getClientPublication,
  normalizeClientPlatformKey
} = require('./client-platform-manifest');

const UPDATE_SIGNING_PRIVATE_KEY_FILE_ENV = 'SPEAKEASY_UPDATE_SIGNING_PRIVATE_KEY_FILE';
const UPDATE_TRUST_FILE_ENV = 'SPEAKEASY_UPDATE_TRUST_FILE';
const WINDOWS_UPDATE_SIGNATURE_POLICY_ENV = 'WINDOWS_UPDATE_SIGNATURE_POLICY';
const WINDOWS_PUBLISHER_DN_ENV = 'WINDOWS_UPDATE_PUBLISHER_DN';
const UPDATE_SIGNING_ENV_KEYS = Object.freeze([UPDATE_SIGNING_PRIVATE_KEY_FILE_ENV, UPDATE_TRUST_FILE_ENV]);

function loadWindowsSignaturePolicy(env = process.env) {
  const policy = getRequiredEnv(env, WINDOWS_UPDATE_SIGNATURE_POLICY_ENV);
  if (policy === 'none') return Object.freeze({ policy });
  if (policy !== 'required') throw new Error('WINDOWS_UPDATE_SIGNATURE_POLICY must be none or required');
  const publisher = getRequiredEnv(env, WINDOWS_PUBLISHER_DN_ENV);
  if (!isFullPublisherDn(publisher)) throw new Error('WINDOWS_UPDATE_PUBLISHER_DN must be a full distinguished name');
  return Object.freeze({ policy, publisherNames: Object.freeze([publisher]) });
}

function validateUpdateTrustDocument(document) {
  if (!document || JSON.stringify(Object.keys(document)) !== JSON.stringify(['schemaVersion', 'recoveryKey', 'genesisKey', 'links', 'feedHosts']) ||
      document.schemaVersion !== 2) throw new Error('Invalid update trust document');
  const recoveryKey = validateRecoveryKey(document.recoveryKey);
  const genesis = validateRecoveryKey(document.genesisKey);
  const genesisKey = { epoch: 0, sequence: 0, ...genesis };
  const releaseKey = advanceReleaseKey(genesisKey, document.links, recoveryKey);
  return Object.freeze({ releaseKey, recoveryKey, genesisKey, links: document.links, feedHosts: validateFeedHosts(document.feedHosts) });
}

function loadUpdateTrustDocument(env = process.env) {
  return validateUpdateTrustDocument(JSON.parse(fs.readFileSync(requireFile(getRequiredEnv(env, UPDATE_TRUST_FILE_ENV), 'Update trust file'), 'utf8')));
}

function getRequiredEnv(env, key) {
  const value = typeof env[key] === 'string' ? env[key].trim() : '';
  if (!value) {
    throw new Error(`${key} is required for deployable client update releases`);
  }
  return value;
}

function requireFile(filePath, label) {
  const resolved = path.resolve(filePath);
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    throw new Error(`${label} does not exist or is not a file: ${resolved}`);
  }
  return resolved;
}

function loadUpdateSigningIdentity(env = process.env) {
  const trust = loadUpdateTrustDocument(env);
  const privateKeyFile = requireFile(getRequiredEnv(env, UPDATE_SIGNING_PRIVATE_KEY_FILE_ENV), 'Update signing private key file');
  const privateKey = crypto.createPrivateKey(fs.readFileSync(privateKeyFile));
  const publicKeySpkiBase64 = exportEd25519PublicKeySpkiBase64(privateKey);
  if (publicKeySpkiBase64 !== trust.releaseKey.publicKeySpkiBase64) throw new Error('Update signing private key does not match trust head');
  return Object.freeze({ ...trust, ...trust.releaseKey, privateKey, privateKeyFile });
}

function loadUpdatePublicTrust(env = process.env) {
  return loadUpdateTrustDocument(env);
}

function getExpectedArtifactFileNames(platformKey, identityKey, version) {
  const artifacts = createClientArtifactNames(platformKey, identityKey, version);
  if (platformKey === 'win32-x64') {
    return Object.freeze([artifacts.installer]);
  }
  if (platformKey === 'linux-x64') {
    return Object.freeze([artifacts.appImage, artifacts.deb, artifacts.rpm]);
  }
  throw new Error(`Unsupported update authenticity platform: ${platformKey}`);
}

async function createSignedUpdateAuthenticityFiles(options = {}) {
  const platformKey = normalizeClientPlatformKey(options.platformKey);
  const version = String(options.version || '').trim();
  if (!version) {
    throw new Error('Version is required to sign update artifacts');
  }
  const platform = getClientPlatformManifest(platformKey);
  const publication = getClientPublication(platformKey, options.identityKey);
  const publishDir = path.resolve(options.publishDir || publication.publishDir);
  const identity = options.identity || loadUpdateSigningIdentity(options.env || process.env);
  const artifacts = [];
  for (const fileName of getExpectedArtifactFileNames(platformKey, publication.identityKey, version)) {
    const artifactPath = path.join(publishDir, fileName);
    const stat = await fs.promises.stat(artifactPath);
    if (!stat.isFile()) {
      throw new Error(`Update artifact is not a file: ${artifactPath}`);
    }
    artifacts.push({ fileName, size: stat.size, sha512: await hashFileSha512(artifactPath) });
  }
  const manifest = {
    schemaVersion: UPDATE_AUTHENTICITY_SCHEMA_VERSION,
    keyId: identity.keyId,
    appId: publication.updateAppId,
    channel: 'latest',
    platformKey,
    version,
    wireCompatibilityEpoch: CLIENT_WIRE_COMPATIBILITY_EPOCH,
    artifacts,
    windowsSignature: platformKey === 'win32-x64' ? loadWindowsSignaturePolicy(options.env || process.env) : null,
    releaseKeyChain: identity.links,
    feedHosts: identity.feedHosts
  };
  const signed = signUpdateAuthenticityManifest(manifest, identity.privateKey);
  const manifestPath = path.join(publishDir, platform.authenticityManifestFile);
  const signaturePath = path.join(publishDir, platform.authenticitySignatureFile);
  await fs.promises.writeFile(manifestPath, signed.manifestBytes, { flag: 'w', mode: 0o644 });
  await fs.promises.writeFile(signaturePath, signed.signatureBytes, { flag: 'w', mode: 0o644 });
  return Object.freeze({ manifest, manifestPath, signaturePath, publicKeySpkiBase64: identity.publicKeySpkiBase64 });
}

function verifySignedUpdateAuthenticityFiles(options = {}) {
  const platformKey = normalizeClientPlatformKey(options.platformKey);
  const platform = getClientPlatformManifest(platformKey);
  const publication = getClientPublication(platformKey, options.identityKey);
  const publishDir = path.resolve(options.publishDir || publication.publishDir);
  const trust = options.trust || loadUpdatePublicTrust(options.env || process.env);
  const manifestPath = path.join(publishDir, platform.authenticityManifestFile);
  const signaturePath = path.join(publishDir, platform.authenticitySignatureFile);
  const { manifest, releaseKey } = verifyUpdateAuthenticitySignature({
    manifestBytes: fs.readFileSync(manifestPath),
    signatureBytes: fs.readFileSync(signaturePath),
    releaseKey: trust.genesisKey,
    recoveryKey: trust.recoveryKey
  });
  if (JSON.stringify(manifest.releaseKeyChain) !== JSON.stringify(trust.links) ||
      JSON.stringify(releaseKey) !== JSON.stringify(trust.releaseKey)) throw new Error('Signed release chain differs from trust file');
  if (JSON.stringify(manifest.feedHosts) !== JSON.stringify(trust.feedHosts)) throw new Error('Signed feed hosts differ from trust file');
  const version = String(options.version || manifest.version).trim();
  if (manifest.appId !== publication.updateAppId || manifest.channel !== 'latest' || manifest.platformKey !== platformKey || manifest.version !== version) {
    throw new Error('Signed update authenticity manifest release identity does not match the expected release');
  }
  const expectedNames = getExpectedArtifactFileNames(platformKey, publication.identityKey, version);
  if (manifest.artifacts.length !== expectedNames.length || manifest.artifacts.some((artifact, index) => artifact.fileName !== expectedNames[index])) {
    throw new Error(`Signed update authenticity artifact set mismatch; expected ${expectedNames.join(', ')}`);
  }
  for (const artifact of manifest.artifacts) {
    const artifactPath = path.join(publishDir, artifact.fileName);
    const stat = fs.statSync(artifactPath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.size !== artifact.size) {
      throw new Error(`Signed update artifact size mismatch: ${artifact.fileName}`);
    }
    if (hashFileSha512Sync(artifactPath) !== artifact.sha512) {
      throw new Error(`Signed update artifact SHA-512 mismatch: ${artifact.fileName}`);
    }
  }
  return Object.freeze({ manifest, manifestPath, signaturePath, publishDir });
}

function parseArgs(argv) {
  const values = {};
  for (const arg of argv) {
    const match = arg.match(/^--([^=]+)=(.*)$/);
    if (!match) {
      throw new Error(`Expected --name=value argument, got: ${arg}`);
    }
    values[match[1]] = match[2];
  }
  return values;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.identity) {
    throw new Error('--identity=release|test is required');
  }
  const result = await createSignedUpdateAuthenticityFiles({
    platformKey: args.platform,
    identityKey: args.identity,
    version: args.version,
    publishDir: args['publish-dir'],
    env: process.env
  });
  console.log(`[client-release] Signed update authenticity manifest: ${result.manifestPath}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[client-release] Failed to sign update authenticity manifest: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  UPDATE_SIGNING_ENV_KEYS,
  UPDATE_TRUST_FILE_ENV,
  WINDOWS_UPDATE_SIGNATURE_POLICY_ENV,
  WINDOWS_PUBLISHER_DN_ENV,
  loadWindowsSignaturePolicy,
  loadUpdateTrustDocument,
  validateUpdateTrustDocument,
  UPDATE_SIGNING_PRIVATE_KEY_FILE_ENV,
  createSignedUpdateAuthenticityFiles,
  getExpectedArtifactFileNames,
  loadUpdatePublicTrust,
  loadUpdateSigningIdentity,
  verifySignedUpdateAuthenticityFiles
};
