'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { exportEd25519PublicKeySpkiBase64, signReleaseKeyLink } = require('../../js/updater/UpdateArtifactAuthenticity');
const { validateUpdateTrustDocument } = require('./update-artifact-authenticity');

function requireArg(args, name) {
  const value = args[name];
  if (typeof value !== 'string' || !value) throw new Error(`--${name} is required`);
  return value;
}

function publicKey(file) {
  return exportEd25519PublicKeySpkiBase64(crypto.createPublicKey(fs.readFileSync(file)));
}

function outsideWorktree(file) {
  if (!path.isAbsolute(file)) throw new Error('Key output paths must be absolute');
  const result = spawnSync('git', ['-C', path.dirname(file), 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status === 0) throw new Error('Key output must be outside every git work tree');
  if (!fs.statSync(path.dirname(file)).isDirectory()) throw new Error('Key output directory is unavailable');
}

function run(command, args) {
  if (command === 'generate') {
    const keyId = requireArg(args, 'key-id');
    const privateFile = requireArg(args, 'private-key-out');
    const publicFile = requireArg(args, 'public-key-out');
    outsideWorktree(privateFile);
    outsideWorktree(publicFile);
    const pair = crypto.generateKeyPairSync('ed25519');
    const publicKeySpkiBase64 = exportEd25519PublicKeySpkiBase64(pair.publicKey);
    validateUpdateTrustDocument({
      schemaVersion: 2,
      recoveryKey: { keyId: 'validation-recovery', publicKeySpkiBase64: exportEd25519PublicKeySpkiBase64(crypto.generateKeyPairSync('ed25519').publicKey) },
      genesisKey: { keyId, publicKeySpkiBase64 }, links: [],
      feedHosts: { sequence: 0, origins: ['https://validation.invalid'] }
    });
    fs.writeFileSync(privateFile, pair.privateKey.export({ format: 'pem', type: 'pkcs8' }), { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(publicFile, pair.publicKey.export({ format: 'pem', type: 'spki' }), { flag: 'wx', mode: 0o644 });
    console.log(JSON.stringify({ keyId, publicKeySpkiBase64 }));
    return;
  }
  const trustFile = requireArg(args, 'trust-file');
  if (command === 'init-trust') {
    const document = {
      schemaVersion: 2,
      recoveryKey: { keyId: requireArg(args, 'recovery-key-id'), publicKeySpkiBase64: publicKey(requireArg(args, 'recovery-public-key-file')) },
      genesisKey: { keyId: requireArg(args, 'genesis-key-id'), publicKeySpkiBase64: publicKey(requireArg(args, 'genesis-public-key-file')) },
      links: [],
      feedHosts: { sequence: 0, origins: requireArg(args, 'feed-origins').split(',') }
    };
    validateUpdateTrustDocument(document);
    fs.writeFileSync(trustFile, JSON.stringify(document, null, 2) + '\n', { flag: 'wx' });
    return;
  }
  if (!['endorse', 'set-feed-hosts', 'upgrade-trust'].includes(command)) {
    throw new Error('Expected generate, init-trust, endorse, set-feed-hosts or upgrade-trust');
  }
  const document = JSON.parse(fs.readFileSync(trustFile, 'utf8'));
  if (command === 'upgrade-trust') {
    if (!document || document.schemaVersion !== 1 ||
        JSON.stringify(Object.keys(document)) !== JSON.stringify(['schemaVersion', 'recoveryKey', 'genesisKey', 'links'])) {
      throw new Error('upgrade-trust requires a schema-1 update trust document');
    }
    document.schemaVersion = 2;
    document.feedHosts = { sequence: 0, origins: requireArg(args, 'feed-origins').split(',') };
    writeTrustDocument(trustFile, document);
    return;
  }
  const trust = validateUpdateTrustDocument(document);
  if (command === 'set-feed-hosts') {
    document.feedHosts = { sequence: trust.feedHosts.sequence + 1, origins: requireArg(args, 'feed-origins').split(',') };
    writeTrustDocument(trustFile, document);
    return;
  }
  const signer = requireArg(args, 'signer');
  if (!['release', 'recovery'].includes(signer)) throw new Error('Signer must be release or recovery');
  const privateKey = crypto.createPrivateKey(fs.readFileSync(requireArg(args, 'signer-private-key-file')));
  const expected = signer === 'release' ? trust.releaseKey : trust.recoveryKey;
  if (exportEd25519PublicKeySpkiBase64(privateKey) !== expected.publicKeySpkiBase64) throw new Error('Signer does not match trust');
  document.links.push(signReleaseKeyLink({
    epoch: signer === 'recovery' ? trust.releaseKey.epoch + 1 : trust.releaseKey.epoch,
    sequence: signer === 'recovery' ? 0 : trust.releaseKey.sequence + 1,
    keyId: requireArg(args, 'next-key-id'),
    publicKeySpkiBase64: publicKey(requireArg(args, 'next-public-key-file')),
    signedBy: signer
  }, privateKey));
  writeTrustDocument(trustFile, document);
}

function writeTrustDocument(trustFile, document) {
  validateUpdateTrustDocument(document);
  const staged = `${trustFile}.${crypto.randomUUID()}.new`;
  fs.writeFileSync(staged, JSON.stringify(document, null, 2) + '\n', { flag: 'wx' });
  fs.renameSync(staged, trustFile);
}

if (require.main === module) {
  try {
    const [command, ...argv] = process.argv.slice(2);
    const args = Object.fromEntries(argv.map((arg) => {
      const match = /^--([^=]+)=(.+)$/.exec(arg);
      if (!match) throw new Error('Expected --name=value');
      return [match[1], match[2]];
    }));
    run(command, args);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { run };
