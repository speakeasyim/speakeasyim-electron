import fs from 'fs';
import path from 'path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'child_process';

const DEFAULT_WINSW_VERSION = 'v2.12.0';
const DEFAULT_WINSW_ASSET_NAME = 'WinSW-x64.exe';
const DEFAULT_WINSW_RELATIVE_PATH = path.join('scripts', 'self-host', 'windows-service', DEFAULT_WINSW_ASSET_NAME);
const DEFAULT_WINSW_DOWNLOAD_URL = `https://github.com/winsw/winsw/releases/download/${DEFAULT_WINSW_VERSION}/${DEFAULT_WINSW_ASSET_NAME}`;

const DEFAULT_WINSW_EXECUTABLE_SHA256 = '05b82d46ad331cc16bdc00de5c6332c1ef818df8ceefcd49c726553209b3a0da';
const DEFAULT_WINSW_LICENSE_SOURCE_PATH = path.join('licenses', 'WINSW-MIT.txt');
const DEFAULT_WINSW_LICENSE_RELATIVE_PATH = path.join('scripts', 'self-host', 'windows-service', 'WinSW-LICENSE.txt');

function escapeXml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function toWinSwStartMode(startMode) {
  const normalized = String(startMode ?? '').trim().toLowerCase();

  switch (normalized) {
    case 'manual':
    case 'demand':
      return 'Manual';
    case 'disabled':
      return 'Disabled';
    case 'boot':
      return 'Boot';
    case 'system':
      return 'System';
    default:
      return 'Automatic';
  }
}

function renderEnvironmentEntries(environment = {}) {
  return Object.entries(environment).map(([name, value]) => `  <env name="${escapeXml(name)}" value="${escapeXml(value)}" />`);
}

export function renderWindowsServiceWrapperXml(options = {}) {
  const lines = [
    '<service>',
    `  <id>${escapeXml(options.serviceId)}</id>`,
    `  <name>${escapeXml(options.serviceName)}</name>`,
    `  <description>${escapeXml(options.serviceDescription)}</description>`,
    `  <executable>${escapeXml(options.executable)}</executable>`
  ];

  if (String(options.arguments ?? '').trim()) {
    lines.push(`  <arguments>${escapeXml(options.arguments)}</arguments>`);
  }

  if (String(options.workingDirectory ?? '').trim()) {
    lines.push(`  <workingdirectory>${escapeXml(options.workingDirectory)}</workingdirectory>`);
  }

  lines.push(`  <startmode>${escapeXml(toWinSwStartMode(options.startMode))}</startmode>`);
  lines.push('  <priority>Normal</priority>');
  lines.push('  <stoptimeout>15 sec</stoptimeout>');
  lines.push('  <stopparentprocessfirst>true</stopparentprocessfirst>');
  if (options.restartOnFailure === true) {
    lines.push('  <onfailure action="restart" delay="10 sec"/>');
    lines.push('  <onfailure action="restart" delay="20 sec"/>');
    lines.push('  <resetfailure>1 hour</resetfailure>');
  }

  if (String(options.logPath ?? '').trim()) {
    lines.push(`  <logpath>${escapeXml(options.logPath)}</logpath>`);
  }
  lines.push('  <log mode="append" />');

  lines.push(...renderEnvironmentEntries(options.environment));
  lines.push('</service>');

  return `${lines.join('\n')}\n`;
}

function downloadFileWithCurlSync(url, destinationPath, options = {}) {
  const curlCommand = options.curlCommand || (process.platform === 'win32' ? 'curl.exe' : 'curl');
  const result = spawnSync(curlCommand, ['-fL', url, '-o', destinationPath], {
    encoding: 'utf8'
  });

  if (result.error) {
    throw new Error(`Failed to download WinSW with ${curlCommand}: ${result.error.message}`);
  }

  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`Failed to download WinSW from ${url}${detail ? `: ${detail}` : ''}`);
  }
}

export class WindowsServiceWrapperDigestError extends Error {
  constructor(details) {
    super(`WinSW ${details.source} executable SHA-256 mismatch: expected ${details.expectedSha256}, received ${details.actualSha256}: ${details.sourcePath}`);
    this.name = 'WindowsServiceWrapperDigestError';
    this.code = 'WINSW_DIGEST_MISMATCH';
    this.details = { ...details };
  }
}

export function assertWindowsServiceWrapperDigest(actualSha256, source, sourcePath) {
  if (actualSha256 !== DEFAULT_WINSW_EXECUTABLE_SHA256) {
    throw new WindowsServiceWrapperDigestError({
      source,
      sourcePath,
      expectedSha256: DEFAULT_WINSW_EXECUTABLE_SHA256,
      actualSha256
    });
  }
  return actualSha256;
}

export function verifyWindowsServiceWrapperDigest(filePath, source) {
  const actualSha256 = createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  return assertWindowsServiceWrapperDigest(actualSha256, source, filePath);
}

function verifiedWindowsServiceWrapper(repoRoot, sourcePath, source, downloadUrl) {
  const sha256 = verifyWindowsServiceWrapperDigest(sourcePath, source);
  const licenseSourcePath = path.join(repoRoot, DEFAULT_WINSW_LICENSE_SOURCE_PATH);
  if (!fs.existsSync(licenseSourcePath)) {
    throw new Error(`Missing WinSW license text: ${licenseSourcePath}`);
  }
  return {
    sourcePath,
    relativePath: DEFAULT_WINSW_RELATIVE_PATH,
    version: DEFAULT_WINSW_VERSION,
    source,
    sha256,
    downloadUrl,
    licenseSourcePath,
    licenseRelativePath: DEFAULT_WINSW_LICENSE_RELATIVE_PATH
  };
}

export function ensureWindowsServiceWrapperExecutable(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || process.cwd());
  const explicitSourcePath = options.wrapperPath || options.env?.SELFHOST_WINSW_PATH;
  if (explicitSourcePath) {
    const resolvedPath = path.resolve(String(explicitSourcePath));
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`Configured WinSW executable does not exist: ${resolvedPath}`);
    }
    return verifiedWindowsServiceWrapper(repoRoot, resolvedPath, 'explicit', null);
  }

  const downloadUrl = options.downloadUrl || DEFAULT_WINSW_DOWNLOAD_URL;
  const cacheRoot = path.resolve(
    options.cacheRoot || path.join(repoRoot, 'build', 'self-host', 'vendor', 'winsw', DEFAULT_WINSW_VERSION)
  );
  const sourcePath = path.join(cacheRoot, DEFAULT_WINSW_ASSET_NAME);
  if (fs.existsSync(sourcePath)) {
    return verifiedWindowsServiceWrapper(repoRoot, sourcePath, 'cache', downloadUrl);
  }

  const downloadFile = options.downloadFile || downloadFileWithCurlSync;
  const partialPath = `${sourcePath}.download`;
  fs.mkdirSync(cacheRoot, { recursive: true });
  fs.rmSync(partialPath, { force: true });
  downloadFile(downloadUrl, partialPath, options);
  verifyWindowsServiceWrapperDigest(partialPath, 'download');
  fs.renameSync(partialPath, sourcePath);
  return verifiedWindowsServiceWrapper(repoRoot, sourcePath, 'download', downloadUrl);
}

export {
  DEFAULT_WINSW_ASSET_NAME,
  DEFAULT_WINSW_DOWNLOAD_URL,
  DEFAULT_WINSW_EXECUTABLE_SHA256,
  DEFAULT_WINSW_LICENSE_RELATIVE_PATH,
  DEFAULT_WINSW_LICENSE_SOURCE_PATH,
  DEFAULT_WINSW_RELATIVE_PATH,
  DEFAULT_WINSW_VERSION
};
