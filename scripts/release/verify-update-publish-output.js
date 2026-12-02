'use strict';

const fs = require('fs');
const path = require('path');
const { toWindowsPath } = require('../runtime/windowsPath');
const { spawnSync } = require('child_process');
const {
  DEFAULT_CLIENT_PLATFORM_KEY,
  getClientPublication,
  getClientUpdateMetadataFile,
  normalizeClientPlatformKey
} = require('./client-platform-manifest');
const {
  loadUpdatePublicTrust,
  verifySignedUpdateAuthenticityFiles
} = require('./update-artifact-authenticity');

const LATEST_YML = 'latest.yml';

function toPosix(filePath) {
  return filePath.replace(/\\/g, '/');
}

function relativeToRoot(projectRoot, filePath) {
  return toPosix(path.relative(projectRoot, filePath));
}

function extractLatestYmlReferences(contents, metadataFileName = LATEST_YML) {
  const references = new Set();
  const lines = String(contents || '').split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^\s*(?:-\s*)?(?:url|path):\s*(.+?)\s*$/);
    if (!match) {
      continue;
    }
    const value = match[1].replace(/^['"]|['"]$/g, '').trim();
    if (!value) {
      continue;
    }
    try {
      const parsed = new URL(value);
      references.add(path.basename(parsed.pathname));
    } catch (_error) {
      references.add(path.basename(value));
    }
  }
  return [...references].filter((name) => name && name !== metadataFileName);
}

function extractLatestYmlVersion(contents) {
  const match = String(contents || '').match(/^version:\s*['"]?([^'"\r\n]+?)['"]?\s*$/m);
  if (!match || !match[1].trim()) {
    throw new Error('Update metadata does not contain a version');
  }
  return match[1].trim();
}

function extractLatestYmlArtifactMetadata(contents) {
  const source = String(contents || '');
  const sha512Match = source.match(/^\s*sha512:\s*['"]?([^'"\r\n]+?)['"]?\s*$/m);
  const sizeMatch = source.match(/^\s*size:\s*(\d+)\s*$/m);
  if (!sha512Match || !sizeMatch) {
    throw new Error('Update metadata must contain artifact sha512 and size');
  }
  const size = Number(sizeMatch[1]);
  if (!Number.isSafeInteger(size)) {
    throw new Error('Update metadata artifact size is invalid');
  }
  return { sha512: sha512Match[1].trim(), size };
}

function extractPublisherNames(contents) {
  const lines = String(contents || '').split(/\r?\n/);
  const names = [];
  for (let index = 0; index < lines.length; index += 1) {
    const inline = lines[index].match(/^publisherName:\s*(.*?)\s*$/);
    if (!inline) {
      continue;
    }
    if (inline[1]) {
      const value = inline[1].replace(/^['"]|['"]$/g, '').trim();
      if (value.startsWith('[') && value.endsWith(']')) {
        for (const entry of value.slice(1, -1).split(',')) {
          if (entry.trim()) names.push(entry.trim().replace(/^['"]|['"]$/g, ''));
        }
      } else {
        names.push(value);
      }
      break;
    }
    for (let next = index + 1; next < lines.length; next += 1) {
      const item = lines[next].match(/^\s+-\s*(.+?)\s*$/);
      if (!item) break;
      names.push(item[1].replace(/^['"]|['"]$/g, '').trim());
    }
    break;
  }
  return names;
}

function verifyWindowsAuthenticode(installerPath, expectedPublisherNames, options = {}) {
  const executable = options.powerShellExecutable || 'powershell.exe';
  let nativeInstallerPath = installerPath;
  if (process.platform !== 'win32') {
    nativeInstallerPath = toWindowsPath(installerPath);
  }
  const quotedPath = nativeInstallerPath.replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$env:PSModulePath = $PSHOME + '\\Modules'",
    `$signature = Get-AuthenticodeSignature -LiteralPath '${quotedPath}'`,
    '$result = [PSCustomObject]@{ Status = [string]$signature.Status; Subject = [string]$signature.SignerCertificate.Subject }',
    '$result | ConvertTo-Json -Compress'
  ].join('; ');
  const result = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    shell: false
  });
  if (result.error) {
    throw new Error(`Authenticode verification is unavailable: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`Authenticode verification failed to run: ${(result.stderr || '').trim()}`);
  }
  let signature;
  try {
    signature = JSON.parse((result.stdout || '').trim());
  } catch (error) {
    throw new Error(`Authenticode verifier returned invalid output: ${error.message}`);
  }
  if (signature.Status !== 'Valid') {
    throw new Error(`Windows installer Authenticode status is not Valid: ${signature.Status || 'missing'}`);
  }
  if (!expectedPublisherNames.includes(signature.Subject)) {
    throw new Error(`Windows installer publisher mismatch: expected ${expectedPublisherNames}, got ${signature.Subject || 'missing'}`);
  }
  return signature;
}

function verifyUpdatePublishOutput(options = {}) {
  const projectRoot = options.projectRoot || path.resolve(__dirname, '..', '..');
  const platformKey = normalizeClientPlatformKey(options.platformKey || DEFAULT_CLIENT_PLATFORM_KEY);
  const publication = getClientPublication(platformKey, options.identityKey);
  const latestMetadataFile = options.latestMetadataFile || getClientUpdateMetadataFile(platformKey);
  const publishDir = options.publishDir || path.join(projectRoot, publication.publishDir);
  const latestYmlPath = path.join(publishDir, latestMetadataFile);
  if (!fs.existsSync(latestYmlPath)) {
    throw new Error(`Missing ${relativeToRoot(projectRoot, latestYmlPath)}`);
  }

  const latestYml = fs.readFileSync(latestYmlPath, 'utf8');
  const version = extractLatestYmlVersion(latestYml);
  const referencedFiles = extractLatestYmlReferences(latestYml, latestMetadataFile);
  if (referencedFiles.length === 0) {
    throw new Error(`${relativeToRoot(projectRoot, latestYmlPath)} does not reference any update files`);
  }
  const missing = referencedFiles.filter((fileName) => !fs.existsSync(path.join(publishDir, fileName)));
  if (missing.length > 0) {
    throw new Error(
      `${relativeToRoot(projectRoot, latestYmlPath)} references missing files:\n` +
      missing.map((fileName) => `- ${fileName}`).join('\n')
    );
  }

  const trust = options.trust || loadUpdatePublicTrust(options.env || process.env);
  const authenticity = verifySignedUpdateAuthenticityFiles({
    publishDir,
    platformKey,
    identityKey: publication.identityKey,
    version,
    trust
  });
  const primaryArtifact = platformKey === 'win32-x64'
    ? authenticity.manifest.artifacts[0]
    : authenticity.manifest.artifacts.find((artifact) => artifact.fileName.endsWith('.AppImage'));
  const expectedReferences = authenticity.manifest.artifacts.map((artifact) => artifact.fileName);
  if (
    !primaryArtifact ||
    referencedFiles.length !== expectedReferences.length ||
    referencedFiles.some((fileName, index) => fileName !== expectedReferences[index])
  ) {
    throw new Error('Update metadata artifact paths do not match the signed artifact set');
  }
  const latestArtifact = extractLatestYmlArtifactMetadata(latestYml);
  if (latestArtifact.sha512 !== primaryArtifact.sha512 || latestArtifact.size !== primaryArtifact.size) {
    throw new Error('Update metadata artifact hash/size does not match the signed manifest');
  }
  const fileNames = fs.readdirSync(publishDir);
  const windowsSignature = authenticity.manifest.windowsSignature;
  if (platformKey === 'win32-x64') {
    const installer = authenticity.manifest.artifacts[0];
    if (!fileNames.includes(`${installer.fileName}.blockmap`)) {
      throw new Error(`Expected installer blockmap ${installer.fileName}.blockmap`);
    }
    const appUpdateYmlPath = path.join(publishDir, 'win-unpacked', 'resources', 'app-update.yml');
    if (extractPublisherNames(fs.readFileSync(appUpdateYmlPath, 'utf8')).length !== 0) {
      throw new Error('Packaged app-update.yml must not contain publisherName');
    }
    if (windowsSignature.policy === 'required') {
      const verify = options.authenticodeVerifier || verifyWindowsAuthenticode;
      verify(path.join(publishDir, installer.fileName), windowsSignature.publisherNames, options);
    }
  } else if (platformKey === 'linux-x64') {
    for (const extension of ['.AppImage', '.deb', '.rpm']) {
      if (!authenticity.manifest.artifacts.some((artifact) => artifact.fileName.endsWith(extension))) {
        throw new Error(`Signed Linux update manifest is missing ${extension} artifact`);
      }
    }
  }

  if (options.stagedDir !== undefined) {
    for (const file of [latestYmlPath, authenticity.manifestPath, authenticity.signaturePath]) {
      const name = path.basename(file);
      if (!fs.readFileSync(path.join(options.stagedDir, name)).equals(fs.readFileSync(file))) {
        throw new Error(`Staged ${name} differs from the verified build output`);
      }
    }
  }

  return {
    publishDir,
    latestYmlPath,
    latestMetadataFile,
    platformKey,
    identityKey: publication.identityKey,
    version,
    referencedFiles,
    authenticity,
    windowsSignature
  };
}

function main() {
  const platformArg = process.argv.find((arg) => arg.startsWith('--platform='));
  const platformKey = platformArg ? platformArg.slice('--platform='.length) : DEFAULT_CLIENT_PLATFORM_KEY;
  const publishDirArg = process.argv.find((arg) => arg.startsWith('--publish-dir='));
  const publishDir = publishDirArg ? publishDirArg.slice('--publish-dir='.length) : undefined;
  const identityArg = process.argv.find((arg) => arg.startsWith('--identity='));
  if (!identityArg) {
    throw new Error('--identity=release|test is required');
  }
  const stageArg = process.argv.find((arg) => arg.startsWith('--staged-dir='));
  const stagedDir = stageArg?.slice('--staged-dir='.length);
  const result = verifyUpdatePublishOutput({ platformKey, identityKey: identityArg.slice('--identity='.length), publishDir, stagedDir });
  console.log(`[client-release] Verified signed update metadata: ${relativeToRoot(path.resolve(__dirname, '..', '..'), result.latestYmlPath)}`);
  console.log(`[client-release] Referenced files: ${result.referencedFiles.join(', ')}`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error('[client-release] Update publish output verification failed.');
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = {
  LATEST_YML,
  extractLatestYmlReferences,
  extractLatestYmlArtifactMetadata,
  extractLatestYmlVersion,
  extractPublisherNames,
  verifyUpdatePublishOutput,
  verifyWindowsAuthenticode
};
