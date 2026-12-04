import fs from 'fs';
import path from 'path';
import { createHash } from 'node:crypto';
import { execFile as defaultExecFile, spawn as defaultSpawn, spawnSync } from 'child_process';
import { hardenSecretFile } from './secretFileAcl.js';
import { createAcmeProcessRunner } from './acmeProcessRunner.js';
import { readTlsPairFiles, TlsPairRefusedError } from './tlsCertificateValidity.js';

export const DEFAULT_WIN_ACME_TAG = 'v2.2.9.1701';
export const DEFAULT_WIN_ACME_VERSION = '2.2.9.1701';
export const DEFAULT_WIN_ACME_ARCH = 'x64';
export const DEFAULT_WIN_ACME_PACKAGE_KIND = 'pluggable';
export const DEFAULT_WIN_ACME_ASSET_NAME = `win-acme.v${DEFAULT_WIN_ACME_VERSION}.${DEFAULT_WIN_ACME_ARCH}.${DEFAULT_WIN_ACME_PACKAGE_KIND}.zip`;
export const DEFAULT_WIN_ACME_RELATIVE_PATH = path.join('scripts', 'self-host', 'windows-acme');
export const DEFAULT_WIN_ACME_EXECUTABLE_NAME = 'wacs.exe';
export const DEFAULT_WIN_ACME_SETTINGS_NAME = 'settings.json';
export const DEFAULT_WIN_ACME_PEM_NAME = 'cert';
export const DEFAULT_WIN_ACME_DOWNLOAD_URL = `https://github.com/win-acme/win-acme/releases/download/${DEFAULT_WIN_ACME_TAG}/${DEFAULT_WIN_ACME_ASSET_NAME}`;
export const DEFAULT_WIN_ACME_STAGING_DIRECTORY_URL = 'https://acme-staging-v02.api.letsencrypt.org/';
export const DEFAULT_WINDOWS_ACME_RELATIVE_DIR = DEFAULT_WIN_ACME_RELATIVE_PATH;
export const DEFAULT_WINDOWS_ACME_RELATIVE_PATH = path.join(
  DEFAULT_WIN_ACME_RELATIVE_PATH,
  DEFAULT_WIN_ACME_EXECUTABLE_NAME
);
export const DEFAULT_WINDOWS_ACME_EXECUTABLE = DEFAULT_WIN_ACME_EXECUTABLE_NAME;
export const DEFAULT_WINDOWS_ACME_VERSION = DEFAULT_WIN_ACME_VERSION;
export const DEFAULT_WINDOWS_ACME_DOWNLOAD_URL = DEFAULT_WIN_ACME_DOWNLOAD_URL;
export const DEFAULT_WIN_ACME_EXECUTABLE_SHA256 = '64407d4e4a1bcd7c33006399d813ad8f569bffe79756d398480f1fd3a803da61';
export const WIN_ACME_DETECT_TIMEOUT_MS = 15_000;
export const WIN_ACME_COMMAND_TIMEOUT_MS = 600_000;
export const WIN_ACME_OUTPUT_CAPTURE_LIMIT_BYTES = 1_048_576;
const WIN_ACME_KILL_GRACE_MS = 5_000;
const WIN_ACME_TIMEOUT_ERROR = `win-acme exceeded ${WIN_ACME_COMMAND_TIMEOUT_MS}ms and was terminated`;
const WIN_ACME_CANCELLED_ERROR = 'win-acme run was cancelled before completion';

function trimString(value) {
  if (typeof value !== 'string') {
    return '';
  }

  return value.trim();
}

function normalizePath(value, fieldName) {
  const trimmed = trimString(value);
  if (!trimmed) {
    throw new TypeError(`${fieldName} is required.`);
  }

  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('\\')) {
    return path.win32.resolve(trimmed);
  }

  return path.resolve(trimmed);
}

function normalizeDomain(value, fieldName = 'domain') {
  const trimmed = trimString(value);
  if (!trimmed) {
    throw new TypeError(`${fieldName} is required.`);
  }

  return trimmed
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .toLowerCase();
}

function normalizeEmail(value, fieldName = 'email') {
  const trimmed = trimString(value);
  if (!trimmed) {
    throw new TypeError(`${fieldName} is required.`);
  }

  return trimmed;
}

function normalizeChallengeType(value) {
  const normalized = trimString(value).toLowerCase();
  return normalized === 'dns-01' ? 'dns-01' : 'http-01';
}

function escapePowerShellSingleQuoted(value) {
  return String(value ?? '').replaceAll("'", "''");
}

function resolveCommandCandidates(explicit, env = process.env) {
  const candidates = [];

  if (explicit) {
    candidates.push(String(explicit));
  }
  if (env.POWERSHELL_PATH) {
    candidates.push(String(env.POWERSHELL_PATH));
  }

  if (process.platform === 'win32') {
    candidates.push('powershell.exe', 'powershell');
  } else {
    candidates.push('powershell.exe', 'pwsh', 'powershell');
  }

  return Array.from(new Set(candidates.filter(Boolean)));
}

function commandExists(command, args = []) {
  const result = spawnSync(command, args, {
    encoding: 'utf8'
  });

  return !result.error && result.status === 0;
}

function resolvePowerShellCommand(options = {}) {
  const candidates = resolveCommandCandidates(options.powerShellCommand, options.env);

  for (const candidate of candidates) {
    if (commandExists(candidate, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'])) {
      return candidate;
    }
  }

  return null;
}

function resolveZipExtractor(options = {}) {
  if (process.platform !== 'win32' && commandExists('unzip', ['-v'])) {
    return {
      kind: 'unzip',
      command: 'unzip'
    };
  }

  const powerShellCommand = resolvePowerShellCommand(options);
  if (powerShellCommand) {
    return {
      kind: 'powershell',
      command: powerShellCommand
    };
  }

  if (commandExists('unzip', ['-v'])) {
    return {
      kind: 'unzip',
      command: 'unzip'
    };
  }

  throw new Error('Unable to find a ZIP extractor for the bundled win-acme payload. Install PowerShell or unzip.');
}

function downloadFileWithCurlSync(url, destinationPath, options = {}) {
  const curlCommand = options.curlCommand || (process.platform === 'win32' ? 'curl.exe' : 'curl');
  const result = spawnSync(curlCommand, ['-fL', url, '-o', destinationPath], {
    encoding: 'utf8'
  });

  if (result.error) {
    throw new Error(`Failed to download win-acme with ${curlCommand}: ${result.error.message}`);
  }

  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`Failed to download win-acme from ${url}${detail ? `: ${detail}` : ''}`);
  }
}

function extractZipWithPowerShellSync(zipPath, destinationPath, options = {}) {
  const powerShellCommand = resolvePowerShellCommand(options);
  if (!powerShellCommand) {
    throw new Error('PowerShell is required for ZIP extraction on this platform.');
  }

  const script = [
    `$zip = '${escapePowerShellSingleQuoted(zipPath)}'`,
    `$dest = '${escapePowerShellSingleQuoted(destinationPath)}'`,
    'if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }',
    'New-Item -ItemType Directory -Path $dest -Force | Out-Null',
    'Expand-Archive -LiteralPath $zip -DestinationPath $dest -Force'
  ].join('; ');

  const result = spawnSync(powerShellCommand, [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    script
  ], {
    encoding: 'utf8'
  });

  if (result.error) {
    throw new Error(`Failed to extract win-acme ZIP with ${powerShellCommand}: ${result.error.message}`);
  }

  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`Failed to extract win-acme ZIP${detail ? `: ${detail}` : ''}`);
  }
}

function extractZipWithUnzipSync(zipPath, destinationPath) {
  fs.rmSync(destinationPath, { recursive: true, force: true });
  fs.mkdirSync(destinationPath, { recursive: true });

  const result = spawnSync('unzip', ['-oq', zipPath, '-d', destinationPath], {
    encoding: 'utf8'
  });

  if (result.error) {
    throw new Error(`Failed to extract win-acme ZIP with unzip: ${result.error.message}`);
  }

  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`Failed to extract win-acme ZIP${detail ? `: ${detail}` : ''}`);
  }
}

function extractZipSync(zipPath, destinationPath, options = {}) {
  const extractor = resolveZipExtractor(options);

  if (extractor.kind === 'powershell') {
    extractZipWithPowerShellSync(zipPath, destinationPath, {
      ...options,
      powerShellCommand: extractor.command
    });
    return;
  }

  extractZipWithUnzipSync(zipPath, destinationPath);
}

function ensureExists(filePath, description) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing required ${description}: ${filePath}`);
  }
}

export class WindowsAcmeDigestError extends Error {
  constructor(sourcePath, actualSha256) {
    const expectedSha256 = DEFAULT_WIN_ACME_EXECUTABLE_SHA256;
    super(`win-acme executable SHA-256 mismatch: expected ${expectedSha256}, received ${actualSha256}: ${sourcePath}`);
    this.name = 'WindowsAcmeDigestError';
    this.code = 'WIN_ACME_DIGEST_MISMATCH';
    this.details = { sourcePath, expectedSha256, actualSha256 };
  }
}

function requireRegularExecutable(executablePath, stats) {
  if (!stats.isFile()) {
    throw new Error(`win-acme executable must be a non-symlink regular file: ${executablePath}`);
  }
}

function readVerifiedWindowsAcmeExecutable(executablePath) {
  requireRegularExecutable(executablePath, fs.lstatSync(executablePath));
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd;
  try {
    fd = fs.openSync(executablePath, O_RDONLY | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0));
  } catch (error) {
    if (error.code === 'ELOOP') {
      requireRegularExecutable(executablePath, fs.lstatSync(executablePath));
    }
    throw error;
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    requireRegularExecutable(executablePath, opened);
    if (!O_NOFOLLOW) {
      const entry = fs.lstatSync(executablePath, { bigint: true });
      requireRegularExecutable(executablePath, entry);
      if (opened.dev !== entry.dev || opened.ino !== entry.ino) {
        throw new Error(`win-acme executable changed while opening: ${executablePath}`);
      }
    }
    const bytes = fs.readFileSync(fd);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== DEFAULT_WIN_ACME_EXECUTABLE_SHA256) {
      throw new WindowsAcmeDigestError(executablePath, digest);
    }
    return { bytes, digest };
  } finally {
    fs.closeSync(fd);
  }
}

export function verifyWindowsAcmeExecutableDigest(executablePath) {
  return readVerifiedWindowsAcmeExecutable(executablePath).digest;
}

function stageVerifiedWindowsAcmeBundle(sourceRoot, executablePath, targetRoot) {
  const { bytes } = readVerifiedWindowsAcmeExecutable(executablePath);
  const stagedExecutable = path.join(targetRoot, DEFAULT_WIN_ACME_EXECUTABLE_NAME);
  const sourceNames = fs.readdirSync(sourceRoot);
  const inPlace = path.relative(sourceRoot, targetRoot) === '';
  if (!inPlace) {
    const source = fs.realpathSync(sourceRoot);
    const target = fs.existsSync(targetRoot) ? fs.realpathSync(targetRoot) : path.resolve(targetRoot);
    const overlaps = [path.relative(source, target), path.relative(target, source)]
      .some(relative => !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..');
    if (overlaps) {
      throw new Error(`win-acme source and destination directories overlap: ${sourceRoot}, ${targetRoot}`);
    }
    fs.rmSync(targetRoot, { recursive: true, force: true });
    fs.mkdirSync(targetRoot, { recursive: true });
  }
  for (const name of sourceNames) {
    if (name.toLowerCase() === DEFAULT_WIN_ACME_EXECUTABLE_NAME) {
      if (inPlace) fs.unlinkSync(path.join(targetRoot, name));
    } else if (!inPlace) {
      fs.cpSync(path.join(sourceRoot, name), path.join(targetRoot, name), { recursive: true });
    }
  }
  fs.writeFileSync(stagedExecutable, bytes, { flag: 'wx' });
  verifyWindowsAcmeExecutableDigest(stagedExecutable);
  return stagedExecutable;
}

export function stageWindowsAcmeBundle(bundle, appRoot) {
  stageVerifiedWindowsAcmeBundle(bundle.sourceRoot, bundle.executablePath, path.join(appRoot, DEFAULT_WIN_ACME_RELATIVE_PATH));
}

function normalizeExplicitSourcePath(explicitSourcePath) {
  const resolvedPath = path.resolve(String(explicitSourcePath));
  const stats = fs.lstatSync(resolvedPath, { throwIfNoEntry: false });
  if (!stats) {
    throw new Error(`Configured win-acme path does not exist: ${resolvedPath}`);
  }

  if (path.basename(resolvedPath).toLowerCase() === DEFAULT_WIN_ACME_EXECUTABLE_NAME) {
    requireRegularExecutable(resolvedPath, stats);
    return { sourceRoot: path.dirname(resolvedPath), executablePath: resolvedPath };
  }
  if (!stats.isDirectory()) {
    throw new Error(`Configured win-acme path must be a directory or a regular file named ${DEFAULT_WIN_ACME_EXECUTABLE_NAME}: ${resolvedPath}`);
  }
  const executablePath = path.join(resolvedPath, DEFAULT_WIN_ACME_EXECUTABLE_NAME);
  requireRegularExecutable(executablePath, fs.lstatSync(executablePath));
  return { sourceRoot: resolvedPath, executablePath };
}

export function resolveBundledWindowsAcmeExecutable(appRoot, existsSync = fs.existsSync) {
  if (!appRoot) {
    return null;
  }

  const candidate = path.resolve(appRoot, DEFAULT_WIN_ACME_RELATIVE_PATH, DEFAULT_WIN_ACME_EXECUTABLE_NAME);
  return existsSync(candidate) ? candidate : null;
}

export function ensureWindowsAcmeBundle(options = {}) {
  const env = options.env ?? process.env;
  const explicitSourcePath = options.clientPath || env.SELFHOST_WINDOWS_ACME_PATH;
  if (explicitSourcePath) {
    const explicit = normalizeExplicitSourcePath(explicitSourcePath);
    verifyWindowsAcmeExecutableDigest(explicit.executablePath);
    return {
      sourceRoot: explicit.sourceRoot,
      executablePath: explicit.executablePath,
      relativePath: DEFAULT_WIN_ACME_RELATIVE_PATH,
      executableRelativePath: path.join(DEFAULT_WIN_ACME_RELATIVE_PATH, DEFAULT_WIN_ACME_EXECUTABLE_NAME),
      version: 'explicit',
      downloadUrl: null,
      assetName: null
    };
  }

  const repoRoot = path.resolve(options.repoRoot || process.cwd());
  const cacheRoot = path.resolve(
    options.cacheRoot || path.join(repoRoot, 'build', 'self-host', 'vendor', 'win-acme', DEFAULT_WIN_ACME_TAG)
  );
  const sourceRoot = path.join(cacheRoot, 'bundle');
  const executablePath = path.join(sourceRoot, DEFAULT_WIN_ACME_EXECUTABLE_NAME);
  const downloadUrl = options.downloadUrl || DEFAULT_WIN_ACME_DOWNLOAD_URL;
  const zipPath = path.join(cacheRoot, DEFAULT_WIN_ACME_ASSET_NAME);
  const downloadFile = options.downloadFile || downloadFileWithCurlSync;

  if (!fs.existsSync(executablePath)) {
    fs.mkdirSync(cacheRoot, { recursive: true });
    if (!fs.existsSync(zipPath)) {
      downloadFile(downloadUrl, zipPath, options);
    }
    extractZipSync(zipPath, sourceRoot, options);
    ensureExists(executablePath, 'bundled win-acme executable');
  }
  verifyWindowsAcmeExecutableDigest(executablePath);

  return {
    sourceRoot,
    executablePath,
    relativePath: DEFAULT_WIN_ACME_RELATIVE_PATH,
    executableRelativePath: path.join(DEFAULT_WIN_ACME_RELATIVE_PATH, DEFAULT_WIN_ACME_EXECUTABLE_NAME),
    version: DEFAULT_WIN_ACME_TAG,
    downloadUrl,
    assetName: DEFAULT_WIN_ACME_ASSET_NAME
  };
}

function buildBaseCommand(command, args = [], metadata = {}) {
  return {
    command,
    args: [...args],
    metadata: { ...metadata }
  };
}

function buildCommonArgs(options = {}) {
  const args = [
    '--friendlyname',
    trimString(options.friendlyName) || `Speakeasy Self Host (${normalizeDomain(options.domain, 'domain')})`,
    '--installation',
    'none',
    '--closeonfinish',
    '--notaskscheduler'
  ];

  if (options.server) {
    args.push('--baseuri', trimString(options.server));
  } else if (options.staging === true || options.dryRun === true) {
    args.push('--baseuri', DEFAULT_WIN_ACME_STAGING_DIRECTORY_URL);
  }

  return args;
}

function buildWindowsAcmeFilesystemIssueCommand(options = {}) {
  const domain = normalizeDomain(options.domain, 'domain');
  const email = normalizeEmail(options.email, 'email');
  const webrootPath = normalizePath(options.webrootPath, 'webrootPath');
  const pemFilesPath = normalizePath(options.pemFilesPath || options.pemOutputDir, 'pemFilesPath');
  const pemFilesName = trimString(options.pemFilesName) || DEFAULT_WIN_ACME_PEM_NAME;

  const args = [
    '--source',
    'manual',
    '--host',
    domain,
    '--accepttos',
    '--emailaddress',
    email,
    '--validation',
    'filesystem',
    '--webroot',
    webrootPath,
    '--store',
    'pemfiles',
    '--pemfilespath',
    pemFilesPath,
    '--pemfilesname',
    pemFilesName,
    ...buildCommonArgs(options)
  ];

  return buildBaseCommand(options.binaryPath, args, {
    provider: 'win-acme',
    mode: 'issue',
    challengeType: 'http-01',
    domain,
    email,
    webrootPath,
    pemFilesPath,
    pemFilesName
  });
}

function buildWindowsAcmeDnsScriptIssueCommand(options = {}) {
  const domain = normalizeDomain(options.domain, 'domain');
  const email = normalizeEmail(options.email, 'email');
  const pemFilesPath = normalizePath(options.pemFilesPath || options.pemOutputDir, 'pemFilesPath');
  const pemFilesName = trimString(options.pemFilesName) || DEFAULT_WIN_ACME_PEM_NAME;
  const dnsScriptPath = normalizePath(options.dnsScriptPath, 'dnsScriptPath');
  const dnsCreateScriptArguments = trimString(options.dnsCreateScriptArguments) || 'create {Identifier} {RecordName} {Token}';
  const dnsDeleteScriptArguments = trimString(options.dnsDeleteScriptArguments) || 'delete {Identifier} {RecordName} {Token}';

  const args = [
    '--source',
    'manual',
    '--host',
    domain,
    '--accepttos',
    '--emailaddress',
    email,
    '--validationmode',
    'dns-01',
    '--validation',
    'script',
    '--dnsscript',
    dnsScriptPath,
    '--dnscreatescriptarguments',
    dnsCreateScriptArguments,
    '--dnsdeletescriptarguments',
    dnsDeleteScriptArguments,
    '--dnsscriptparallelism',
    '0',
    '--store',
    'pemfiles',
    '--pemfilespath',
    pemFilesPath,
    '--pemfilesname',
    pemFilesName,
    ...buildCommonArgs(options)
  ];

  return buildBaseCommand(options.binaryPath, args, {
    provider: 'win-acme',
    mode: 'issue',
    challengeType: 'dns-01',
    domain,
    email,
    pemFilesPath,
    pemFilesName,
    dnsScriptPath,
    dnsCreateScriptArguments,
    dnsDeleteScriptArguments
  });
}

export function buildWindowsAcmeIssueCommand(options = {}) {
  return normalizeChallengeType(options.challengeType) === 'dns-01'
    ? buildWindowsAcmeDnsScriptIssueCommand(options)
    : buildWindowsAcmeFilesystemIssueCommand(options);
}

export function buildWindowsAcmeRenewCommand(options = {}) {
  const domain = normalizeDomain(options.domain, 'domain');
  const args = ['--renew'];

  if (options.server) {
    args.push('--baseuri', trimString(options.server));
  } else if (options.staging === true || options.dryRun === true) {
    args.push('--baseuri', DEFAULT_WIN_ACME_STAGING_DIRECTORY_URL);
  }

  if (options.force === true) {
    args.push('--force');
  }

  return buildBaseCommand(options.binaryPath, args, {
    provider: 'win-acme',
    mode: 'renew',
    domain
  });
}

async function callExecFile(execFile, command, args, options = {}) {
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };

    try {
      execFile(command, args, options, (error, stdout = '', stderr = '') => {
        finish({
          error: error || null,
          stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
          stderr: typeof stderr === 'string' ? stderr : String(stderr ?? '')
        });
      });
    } catch (error) {
      finish({
        error,
        stdout: '',
        stderr: ''
      });
    }
  });
}

function createExecOptions(commandPath, options = {}) {
  const explicitCwd = trimString(options.cwd);
  return {
    ...options,
    cwd: explicitCwd || path.dirname(commandPath),
    timeout: WIN_ACME_DETECT_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: WIN_ACME_OUTPUT_CAPTURE_LIMIT_BYTES
  };
}

export async function detectWindowsAcmeBinary(options = {}) {
  const execFile = options.execFile || defaultExecFile;
  const runtimePaths = options.runtimePaths || {};
  const candidateRoots = [];

  if (options.binaryPath) {
    candidateRoots.push({ command: options.binaryPath, label: 'explicit-binary-path' });
  }
  if (options.env?.WIN_ACME_BINARY) {
    candidateRoots.push({ command: options.env.WIN_ACME_BINARY, label: 'env:WIN_ACME_BINARY' });
  }
  if (options.env?.SELFHOST_WIN_ACME_BINARY) {
    candidateRoots.push({ command: options.env.SELFHOST_WIN_ACME_BINARY, label: 'env:SELFHOST_WIN_ACME_BINARY' });
  }
  if (options.env?.SELFHOST_WINDOWS_ACME_PATH) {
    candidateRoots.push({ command: options.env.SELFHOST_WINDOWS_ACME_PATH, label: 'env:SELFHOST_WINDOWS_ACME_PATH' });
  }
  if (runtimePaths.winAcmeExecutablePath) {
    candidateRoots.push({ command: runtimePaths.winAcmeExecutablePath, label: 'runtime-path' });
  }
  if (options.appRoot) {
    const bundledExecutable = resolveBundledWindowsAcmeExecutable(options.appRoot);
    if (bundledExecutable) {
      candidateRoots.push({ command: bundledExecutable, label: 'bundled-app-root' });
    }
  }

  const candidates = Array.from(
    new Map(candidateRoots.map((candidate) => [path.resolve(String(candidate.command)), candidate])).values()
  );
  const candidateResults = [];

  for (const candidate of candidates) {
    const resolvedCommand = path.resolve(String(candidate.command));
    const execOptions = createExecOptions(resolvedCommand, options.execOptions);
    const execResult = await callExecFile(
      execFile,
      resolvedCommand,
      ['--version'],
      execOptions
    );
    const candidateResult = {
      command: resolvedCommand,
      args: ['--version'],
      label: candidate.label,
      stdout: execResult.stdout,
      stderr: execResult.stderr,
      ok: !execResult.error,
      error: execResult.error ? String(execResult.error.message || execResult.error) : null
    };
    candidateResults.push(candidateResult);

    if (candidateResult.ok) {
      return {
        available: true,
        command: resolvedCommand,
        args: [],
        version: execResult.stdout.trim() || execResult.stderr.trim() || null,  
        candidateResults
      };
    }
  }

  return {
    available: false,
    command: null,
    args: [],
    version: null,
    candidateResults
  };
}

function resolveWindowsAcmeExitError(exitCode) {
  return exitCode === 0 ? null : `win-acme exited with code ${exitCode}`;
}

const runWindowsAcmeProcess = createAcmeProcessRunner({
  commandTimeoutMs: WIN_ACME_COMMAND_TIMEOUT_MS,
  outputCaptureLimitBytes: WIN_ACME_OUTPUT_CAPTURE_LIMIT_BYTES,
  killGraceMs: WIN_ACME_KILL_GRACE_MS,
  timeoutError: WIN_ACME_TIMEOUT_ERROR,
  cancelledError: WIN_ACME_CANCELLED_ERROR,
  resolveExitError: resolveWindowsAcmeExitError
});

export async function runWindowsAcmeCommand(commandSpec, options = {}) {
  return await runWindowsAcmeProcess(commandSpec, {
    spawn: options.spawn || defaultSpawn,
    spawnOptions: options.spawnOptions,
    signal: options.signal || null
  });
}

export function createWindowsAcmeSettings(options = {}) {
  return {
    Client: {
      ClientName: trimString(options.clientName) || 'speakeasy-self-host',
      ConfigurationPath: normalizePath(options.configurationPath, 'configurationPath'),
      LogPath: normalizePath(options.logPath, 'logPath'),
      VersionCheck: false
    },
    Acme: {
      DefaultBaseUri: 'https://acme-v02.api.letsencrypt.org/',
      DefaultBaseUriTest: 'https://acme-staging-v02.api.letsencrypt.org/'
    },
    Cache: {
      ReuseDays: 1,
      DeleteStaleFiles: false,
      DeleteStaleFilesDays: 120,
      Path: null
    },
    Security: {
      EncryptConfig: false,
      FriendlyNameDateTimeStamp: false
    },
    Store: {
      DefaultStore: 'pemfiles',
      PemFiles: {
        DefaultPath: normalizePath(options.pemFilesPath, 'pemFilesPath'),
        DefaultPassword: null
      }
    },
    Installation: {
      DefaultInstallation: 'none'
    }
  };
}

export function writeWindowsAcmeSettingsFile(settingsPath, options = {}) {
  const absoluteSettingsPath = normalizePath(settingsPath, 'settingsPath');
  const settings = createWindowsAcmeSettings(options);
  fs.mkdirSync(path.dirname(absoluteSettingsPath), { recursive: true });
  fs.writeFileSync(absoluteSettingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  return {
    settingsPath: absoluteSettingsPath,
    settings
  };
}

export function prepareWindowsAcmeRuntimeBundle(options = {}) {
  const templateRoot = normalizePath(options.templateRoot, 'templateRoot');
  const runtimeRoot = normalizePath(options.runtimeRoot, 'runtimeRoot');
  const templateExecutablePath = path.join(templateRoot, DEFAULT_WIN_ACME_EXECUTABLE_NAME);
  const destination = options.stage ? options.stage(runtimeRoot, true) : runtimeRoot;
  stageVerifiedWindowsAcmeBundle(templateRoot, templateExecutablePath, destination);

  const settingsPath = path.resolve(options.settingsPath || path.join(runtimeRoot, DEFAULT_WIN_ACME_SETTINGS_NAME));
  const relativeSettings = path.relative(runtimeRoot, settingsPath);
  const inBundle = !path.isAbsolute(relativeSettings) && relativeSettings.split(path.sep)[0] !== '..';
  let settingsDestination = settingsPath;
  if (inBundle) settingsDestination = path.join(destination, relativeSettings);
  else if (options.stage) settingsDestination = options.stage(settingsPath);
  const settingsResult = writeWindowsAcmeSettingsFile(settingsDestination, {
    clientName: options.clientName,
    configurationPath: options.configurationPath,
    logPath: options.logPath,
    pemFilesPath: options.pemFilesPath
  });

  return {
    templateRoot,
    runtimeRoot,
    executablePath: path.join(runtimeRoot, DEFAULT_WIN_ACME_EXECUTABLE_NAME),
    settingsPath,
    settings: settingsResult.settings
  };
}

export function getWindowsAcmePemOutputPaths(options = {}) {
  const pemFilesPath = normalizePath(options.pemFilesPath || options.pemOutputDir, 'pemFilesPath');
  const pemFilesName = trimString(options.pemFilesName) || DEFAULT_WIN_ACME_PEM_NAME;

  return {
    certificatePemPath: path.join(pemFilesPath, `${pemFilesName}-crt.pem`),
    privateKeyPemPath: path.join(pemFilesPath, `${pemFilesName}-key.pem`),
    fullchainPemPath: path.join(pemFilesPath, `${pemFilesName}-chain.pem`),
    chainOnlyPemPath: path.join(pemFilesPath, `${pemFilesName}-chain-only.pem`)
  };
}

export function readWindowsAcmePemFiles(options = {}) {
  const outputPaths = getWindowsAcmePemOutputPaths(options);
  ensureExists(outputPaths.fullchainPemPath, 'win-acme fullchain PEM');
  ensureExists(outputPaths.privateKeyPemPath, 'win-acme private key PEM');
  const status = readTlsPairFiles(outputPaths.fullchainPemPath, outputPaths.privateKeyPemPath, normalizeDomain(options.domain, 'domain'));
  if (!status.ok) throw new TlsPairRefusedError(status);
  hardenSecretFile(outputPaths.privateKeyPemPath, options);
  return {
    ...outputPaths,
    certificatePath: outputPaths.fullchainPemPath,
    privateKeyPath: outputPaths.privateKeyPemPath
  };
}

function createSpawnOptionsForBinary(binaryPath, options = {}) {
  return {
    ...options,
    cwd: trimString(options.cwd) || path.dirname(binaryPath)
  };
}

async function runProvisionCommand(commandSpec, options = {}) {
  const result = await runWindowsAcmeCommand(commandSpec, {
    ...options,
    spawnOptions: createSpawnOptionsForBinary(commandSpec.command, options.spawnOptions || {})
  });

  if (!result.ok) {
    return result;
  }

  try {
    const normalizedOutputPaths = readWindowsAcmePemFiles(options);
    return {
      ...result,
      outputPaths: normalizedOutputPaths
    };
  } catch (error) {
    return {
      ...result,
      ok: false,
      promotionRefusal: error instanceof TlsPairRefusedError ? error.refusal : null,
      promotionError: String(error?.message || error),
      error: String(error?.message || error)
    };
  }
}

export function createWindowsAcmeHelper(deps = {}) {
  const execFile = deps.execFile || defaultExecFile;
  const spawn = deps.spawn || defaultSpawn;
  const execFileSyncImpl = deps.execFileSyncImpl;
  const powershellCommand = deps.powershellCommand;

  return {
    detectBinary: (options = {}) => detectWindowsAcmeBinary({ ...options, execFile }),
    buildIssueCommand: buildWindowsAcmeIssueCommand,
    buildRenewCommand: buildWindowsAcmeRenewCommand,
    issue: async (options = {}) => {
      const domain = normalizeDomain(options.domain, 'domain');
      const binaryPath = normalizePath(options.binaryPath, 'binaryPath');
      const pemFilesPath = normalizePath(options.pemFilesPath || options.pemOutputDir, 'pemFilesPath');
      const pemFilesName = trimString(options.pemFilesName) || DEFAULT_WIN_ACME_PEM_NAME;
      const commonOptions = {
        ...options,
        domain,
        binaryPath,
        pemFilesPath,
        pemFilesName
      };

      const issueCommand = buildWindowsAcmeIssueCommand(commonOptions);
      const issueResult = await runProvisionCommand(issueCommand, {
        ...commonOptions,
        execFileSyncImpl,
        powershellCommand,
        spawn
      });

      return {
        ...issueResult,
        operation: 'issue'
      };
    },
    renew: async (options = {}) => {
      const binaryPath = normalizePath(options.binaryPath, 'binaryPath');
      const renewCommand = buildWindowsAcmeRenewCommand({
        ...options,
        binaryPath
      });

      return await runProvisionCommand(renewCommand, {
        ...options,
        binaryPath,
        execFileSyncImpl,
        powershellCommand,
        spawn
      });
    }
  };
}
