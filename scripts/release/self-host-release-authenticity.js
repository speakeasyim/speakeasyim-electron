'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { artifactName, manifestName, officialFeed, packageKinds, schema, trustedUrl, verifyRelease } = require('../../shared/selfHostUpdateContract.mjs');
const { assertArtifactIntegrity, measureFile } = require('../../shared/selfHostArtifactIntegrity.mjs');
const { verifyWindowsAuthenticode } = require('./verify-update-publish-output');
const { loadUpdateSigningIdentity, loadUpdatePublicTrust, loadWindowsSignaturePolicy } = require('./update-artifact-authenticity');

function location(kind) {
  return kind === 'windows-installer' ? 'windows' : 'linux';
}

async function signRelease({ directories, version, releasedAt, env, kinds = packageKinds }) {
  const identity = loadUpdateSigningIdentity(env);
  const feed = trustedUrl(env.SPEAKEASY_SERVER_UPDATE_FEED_URL ?? officialFeed, identity);
  const releaseNotesUrl = trustedUrl(env.SPEAKEASY_SERVER_RELEASE_NOTES_URL, identity);
  const artifacts = [];
  for (const packageKind of kinds) {
    const fileName = artifactName(packageKind, version);
    const folder = location(packageKind);
    const downloadUrl = new URL(`${folder}/${fileName}`, feed).href;
    const integrity = await measureFile(path.join(directories[folder], fileName));
    artifacts.push({ packageKind, fileName, downloadUrl, ...integrity,
      ...(packageKind === 'windows-installer' ? { windowsSignaturePolicy: loadWindowsSignaturePolicy(env) } : {}) });
  }
  const payload = { schema, version, releasedAt, releaseNotesUrl, keyId: identity.keyId, releaseKeyChain: identity.links, artifacts };
  const signature = crypto.sign(null, Buffer.from(JSON.stringify(payload)), identity.privateKey).toString('base64');
  const document = { ...payload, signature };
  verifyRelease(document, identity);
  return document;
}

async function verifyReleaseFiles({ document, directories, version, env, kinds = packageKinds, verifyPublisher = verifyWindowsAuthenticode }) {
  verifyRelease(document, loadUpdatePublicTrust(env));
  if (document.version !== version) throw new Error('Signed server release version mismatch.');
  for (const kind of kinds) {
    const entry = document.artifacts.find(row => row.packageKind === kind);
    if (!entry) throw new Error(`Missing signed ${kind} artifact.`);
    const file = path.join(directories[location(kind)], entry.fileName);
    assertArtifactIntegrity(await measureFile(file, entry.bytes), entry);
    if (entry.windowsSignaturePolicy?.policy === 'required') verifyPublisher(file, entry.windowsSignaturePolicy.publisherNames);
  }
}

async function main([mode, root, version, releasedAt]) {
  const source = { linux: path.join(root, 'self-host-linux'), windows: path.join(root, 'self-host-windows') };
  if (mode === 'sign' || mode === 'sign-linux') {
    const linuxOnly = mode === 'sign-linux';
    const directories = linuxOnly ? { linux: root } : source;
    const kinds = linuxOnly ? packageKinds.filter(kind => kind !== 'windows-installer') : packageKinds;
    const options = { directories, version, releasedAt, env: process.env, kinds };
    const document = await signRelease(options);
    await verifyReleaseFiles({ ...options, document });
    for (const dir of Object.values(directories)) await fs.writeFile(path.join(dir, manifestName), JSON.stringify(document) + '\n');
  } else if (mode === 'verify' || mode === 'verify-linux') {
    const linuxOnly = mode === 'verify-linux';
    const directories = { linux: linuxOnly ? root : path.join(root, 'linux'), windows: path.join(root, 'windows') };
    const document = JSON.parse(await fs.readFile(path.join(root, manifestName), 'utf8'));
    await verifyReleaseFiles({ document, directories, version, env: process.env,
      kinds: linuxOnly ? packageKinds.filter(kind => kind !== 'windows-installer') : packageKinds });
  } else throw new Error('Expected sign or verify mode.');
}

if (require.main === module) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { officialFeed, signRelease, verifyReleaseFiles };
