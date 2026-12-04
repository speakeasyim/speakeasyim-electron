import fs from 'fs';
import path from 'path';
import { createHash, randomUUID } from 'node:crypto';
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
    case '':
    case 'automatic':
    case 'delayed-automatic':
      return 'Automatic';
    default:
      throw new Error('Unknown Windows service start mode: ' + startMode);
  }
}

function serviceCommand(command, args, run) {
  const result = run(command, args, { encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed (${result.status}): ${result.stderr ?? ''} ${result.stdout ?? ''}`);
  return result.stdout;
}

export function queryWindowsService(name, run = spawnSync) {
  const state = run('sc.exe', ['query', name], { encoding: 'utf8', windowsHide: true });
  if (state.status === 1060) return { registered: false, running: false, startMode: null };
  if (state.error) throw state.error;
  if (state.status !== 0) throw new Error(`Windows service query failed (${state.status}): ${state.stdout}`);
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$name = $env:SPEAKEASY_SERVICE_QUERY_NAME',
    "$configuration = Get-ItemProperty -LiteralPath ('HKLM:\\SYSTEM\\CurrentControlSet\\Services\\' + $name)",
    '$service = Get-Service -Name ([System.Management.Automation.WildcardPattern]::Escape($name))',
    '@{ state = [int]$service.Status; start = $configuration.Start; delayed = $configuration.DelayedAutoStart } | ConvertTo-Json -Compress'
  ].join('\n');
  const result = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, SPEAKEASY_SERVICE_QUERY_NAME: name }
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('The Windows service startup policy could not be read: ' + result.stderr);
  const { state: status, start, delayed } = JSON.parse(result.stdout);
  const startMode = start === 2 && delayed === 1 ? 'delayed-automatic' : ['boot', 'system', 'automatic', 'manual', 'disabled'][start];
  if (!Number.isInteger(status) || status < 1 || status > 7 || !startMode) throw new Error('Invalid Windows service state or startup policy');
  return { registered: true, running: status !== 1, startMode };
}

function savedPolicyPath(root, name) {
  return path.join(root, 'service', name + '.start-mode');
}

function readSavedStartMode(file) {
  let startMode;
  try {
    startMode = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!['boot', 'system', 'automatic', 'delayed-automatic', 'manual', 'disabled'].includes(startMode)) {
    throw new Error('Invalid saved service startup policy at ' + file);
  }
  return startMode;
}

export function readWindowsServicePolicy(root, name, run = spawnSync) {
  const service = queryWindowsService(name, run);
  if (service.registered) return service;
  return { ...service, startMode: readSavedStartMode(savedPolicyPath(root, name)) };
}

export function registerWindowsService(metadata, run = spawnSync) {
  const { name, displayName, description } = metadata.service;
  const { wrapperTemplatePath, wrapperExecutablePath } = metadata.registration.windows;
  const service = queryWindowsService(name, run);
  const saved = savedPolicyPath(metadata.paths.DATA_ROOT, name);
  const savedMode = service.registered ? null : readSavedStartMode(saved);
  if (savedMode && metadata.service.startMode !== savedMode) {
    throw new Error('The saved startup policy changed. Run setup again.');
  }
  if (service.running) serviceCommand(wrapperExecutablePath, ['stopwait'], run);
  const staged = wrapperExecutablePath + '.' + randomUUID() + '.tmp';
  try {
    fs.copyFileSync(wrapperTemplatePath, staged, fs.constants.COPYFILE_EXCL);
    fs.renameSync(staged, wrapperExecutablePath);
  } finally {
    fs.rmSync(staged, { force: true });
  }
  if (service.registered) {
    serviceCommand('sc.exe', ['config', name, 'binPath=', `"${wrapperExecutablePath}"`, 'DisplayName=', displayName], run);
    serviceCommand('sc.exe', ['description', name, description], run);
  } else {
    serviceCommand(wrapperExecutablePath, ['install'], run);
  }
  const registered = queryWindowsService(name, run);
  if (!registered.registered) throw new Error(`The Windows service ${name} is missing after registration`);
  if (savedMode && registered.startMode !== savedMode) {
    throw new Error('Service registration did not restore the saved startup policy.');
  }
  fs.rmSync(saved, { force: true });
  return { serviceName: name, startAllowed: registered.startMode !== 'disabled', binPath: wrapperExecutablePath, wrapperExecutablePath };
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
  if (options.startMode === 'delayed-automatic') lines.push('  <delayedAutoStart>true</delayedAutoStart>');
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
