import { execFile as defaultExecFile, spawn as defaultSpawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { hardenSecretFile } from './secretFileAcl.js';
import { createAcmeProcessRunner } from './acmeProcessRunner.js';
import { readTlsPairFiles, TlsPairRefusedError } from './tlsCertificateValidity.js';

export const CERTBOT_DEFAULT_BINARY = 'certbot';
export const CERTBOT_WINDOWS_FALLBACK_BINARY = 'certbot.exe';
export const CERTBOT_WEBROOT_MODE = 'webroot';
export const CERTBOT_DNS_MANUAL_MODE = 'dns-manual';
export const CERTBOT_COMMAND_KIND = Object.freeze({
  DETECT: 'detect',
  ISSUE: 'issue',
  RENEW: 'renew'
});

export const CERTBOT_DETECT_TIMEOUT_MS = 15_000;
export const CERTBOT_COMMAND_TIMEOUT_MS = 600_000;
export const CERTBOT_OUTPUT_CAPTURE_LIMIT_BYTES = 1_048_576;
const CERTBOT_KILL_GRACE_MS = 5_000;
const CERTBOT_TIMEOUT_ERROR = `certbot exceeded ${CERTBOT_COMMAND_TIMEOUT_MS}ms and was terminated`;
const CERTBOT_CANCELLED_ERROR = 'certbot run was cancelled before completion';

function trimString(value) {
  if (typeof value !== 'string') {
    return '';
  }

  return value.trim();
}

function toStringArray(values = []) {
  return values
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .map((value) => trimString(String(value)))
    .filter(Boolean);
}

function normalizeCommandSpec(candidate) {
  if (!candidate) {
    return null;
  }

  if (typeof candidate === 'string') {
    return {
      command: candidate,
      args: [],
      label: candidate
    };
  }

  if (typeof candidate === 'object' && typeof candidate.command === 'string') {
    return {
      command: candidate.command,
      args: Array.isArray(candidate.args) ? [...candidate.args] : [],
      label: candidate.label || candidate.command
    };
  }

  return null;
}

function normalizePath(value, fieldName) {
  const trimmed = trimString(value);
  if (!trimmed) {
    throw new TypeError(`${fieldName} is required.`);
  }

  return trimmed;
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

function buildCertbotArgs(baseArgs, options = {}) {
  const args = [...baseArgs];

  if (options.configDir) {
    args.push('--config-dir', normalizePath(options.configDir, 'configDir'));
  }

  if (options.workDir) {
    args.push('--work-dir', normalizePath(options.workDir, 'workDir'));
  }

  if (options.logsDir) {
    args.push('--logs-dir', normalizePath(options.logsDir, 'logsDir'));
  }

  if (options.server) {
    args.push('--server', normalizePath(options.server, 'server'));
  }

  if (options.staging === true) {
    args.push('--staging');
  }

  if (options.dryRun === true) {
    args.push('--dry-run');
  }

  return args;
}

function buildBaseCommand(command, args = [], metadata = {}) {
  return {
    kind: metadata.kind || CERTBOT_COMMAND_KIND.DETECT,
    command,
    args: [...args],
    metadata: { ...metadata }
  };
}

function normalizeChallengeType(value) {
  const normalized = trimString(value).toLowerCase();
  return normalized === 'dns-01' ? 'dns-01' : 'http-01';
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

function buildDefaultCertbotCandidates(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const candidates = [];

  if (options.binaryPath) {
    candidates.push({ command: options.binaryPath, args: [], label: 'explicit-binary-path' });
  }

  if (env.CERTBOT_BINARY) {
    candidates.push({ command: env.CERTBOT_BINARY, args: [], label: 'env:CERTBOT_BINARY' });
  }

  if (platform === 'win32') {
    candidates.push({ command: CERTBOT_WINDOWS_FALLBACK_BINARY, args: [], label: 'windows-fallback' });
  }

  candidates.push({ command: CERTBOT_DEFAULT_BINARY, args: [], label: 'default-binary' });
  return candidates;
}

export function buildCertbotWebrootIssueCommand(options = {}) {
  const domain = normalizeDomain(options.domain, 'domain');
  const email = normalizeEmail(options.email, 'email');
  const webrootPath = normalizePath(options.webrootPath, 'webrootPath');
  const certName = trimString(options.certName) || domain;
  const domains = [domain, ...toStringArray(options.additionalDomains).map((entry) => normalizeDomain(entry, 'additionalDomains'))];

  const args = buildCertbotArgs([
    'certonly',
    '--webroot',
    '--webroot-path',
    webrootPath,
    '--non-interactive',
    '--agree-tos',
    '--keep-until-expiring',
    '--email',
    email,
    '--cert-name',
    certName,
    ...domains.flatMap((entry) => ['-d', entry])
  ], options);

  return buildBaseCommand(options.binaryPath || CERTBOT_DEFAULT_BINARY, args, {
    kind: CERTBOT_COMMAND_KIND.ISSUE,
    challengeType: 'http-01',
    domain,
    email,
    webrootPath,
    certName,
    domains
  });
}

export function buildCertbotDnsManualIssueCommand(options = {}) {
  const domain = normalizeDomain(options.domain, 'domain');
  const email = normalizeEmail(options.email, 'email');
  const certName = trimString(options.certName) || domain;
  const domains = [domain, ...toStringArray(options.additionalDomains).map((entry) => normalizeDomain(entry, 'additionalDomains'))];
  const authHookCommand = normalizePath(options.manualAuthHook, 'manualAuthHook');
  const cleanupHookCommand = normalizePath(
    options.manualCleanupHook || authHookCommand,
    'manualCleanupHook'
  );

  const args = buildCertbotArgs([
    'certonly',
    '--manual',
    '--preferred-challenges',
    'dns',
    '--manual-public-ip-logging-ok',
    '--manual-auth-hook',
    authHookCommand,
    '--manual-cleanup-hook',
    cleanupHookCommand,
    '--disable-hook-validation',
    '--non-interactive',
    '--agree-tos',
    '--keep-until-expiring',
    '--email',
    email,
    '--cert-name',
    certName,
    ...domains.flatMap((entry) => ['-d', entry])
  ], options);

  return buildBaseCommand(options.binaryPath || CERTBOT_DEFAULT_BINARY, args, {
    kind: CERTBOT_COMMAND_KIND.ISSUE,
    challengeType: 'dns-01',
    domain,
    email,
    certName,
    domains,
    authHookCommand,
    cleanupHookCommand
  });
}

export function buildCertbotRenewCommand(options = {}) {
  const certName = trimString(options.certName) || null;
  const args = buildCertbotArgs([
    'renew',
    '--non-interactive',
    '--quiet',
    '--disable-hook-validation'
  ], options);

  if (certName) {
    args.push('--cert-name', certName);
  }

  if (trimString(options.deployHook)) {
    args.push('--deploy-hook', trimString(options.deployHook));
  }

  return buildBaseCommand(options.binaryPath || CERTBOT_DEFAULT_BINARY, args, {
    kind: CERTBOT_COMMAND_KIND.RENEW,
    certName,
    deployHook: trimString(options.deployHook) || null
  });
}

export async function detectCertbotBinary(options = {}) {
  const execFile = options.execFile || defaultExecFile;
  const candidates = (Array.isArray(options.candidates) && options.candidates.length > 0)
    ? options.candidates.map(normalizeCommandSpec).filter(Boolean)
    : buildDefaultCertbotCandidates(options).map(normalizeCommandSpec).filter(Boolean);

  const candidateResults = [];

  for (const candidate of candidates) {
    const execResult = await callExecFile(
      execFile,
      candidate.command,
      [...candidate.args, '--version'],
      {
        ...options.execOptions,
        timeout: CERTBOT_DETECT_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        maxBuffer: CERTBOT_OUTPUT_CAPTURE_LIMIT_BYTES
      }
    );

    const candidateResult = {
      command: candidate.command,
      args: [...candidate.args, '--version'],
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
        command: candidate.command,
        args: [...candidate.args],
        version: execResult.stdout.trim() || null,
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

function resolveCertbotExitError(exitCode) {
  return exitCode === 0 ? null : `certbot exited with code ${exitCode}`;
}

const runCertbotProcess = createAcmeProcessRunner({
  commandTimeoutMs: CERTBOT_COMMAND_TIMEOUT_MS,
  outputCaptureLimitBytes: CERTBOT_OUTPUT_CAPTURE_LIMIT_BYTES,
  killGraceMs: CERTBOT_KILL_GRACE_MS,
  timeoutError: CERTBOT_TIMEOUT_ERROR,
  cancelledError: CERTBOT_CANCELLED_ERROR,
  resolveExitError: resolveCertbotExitError
});

export async function runCertbotCommand(commandSpec, options = {}) {
  return await runCertbotProcess(commandSpec, {
    spawn: options.spawn || defaultSpawn,
    spawnOptions: options.spawnOptions,
    signal: options.signal || null
  });
}

export function readCertbotPemFiles(options = {}) {
  const configDir = normalizePath(options.configDir, 'configDir');
  const certName = trimString(options.certName) || normalizeDomain(options.domain, 'domain');
  const liveDir = path.join(configDir, 'live', certName);
  const fullchainPemPath = path.join(liveDir, 'fullchain.pem');
  const privateKeyPemPath = path.join(liveDir, 'privkey.pem');

  ensureCertbotOutputExists(fullchainPemPath, 'certbot fullchain PEM');
  ensureCertbotOutputExists(privateKeyPemPath, 'certbot private key PEM');
  const status = readTlsPairFiles(fullchainPemPath, privateKeyPemPath, normalizeDomain(options.domain, 'domain'));
  if (!status.ok) throw new TlsPairRefusedError(status);
  hardenSecretFile(privateKeyPemPath, options);

  return {
    certName,
    fullchainPemPath,
    privateKeyPemPath,
    certificatePath: fullchainPemPath,
    privateKeyPath: privateKeyPemPath
  };
}

function ensureCertbotOutputExists(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} was not created: ${filePath}`);
  }
}

async function runAndReadCertbotCommand(commandSpec, options) {
  const result = await runCertbotCommand(commandSpec, options);
  if (!result.ok) {
    return result;
  }

  try {
    return {
      ...result,
      outputPaths: readCertbotPemFiles(options)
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

export function createCertbotHelper(deps = {}) {
  const execFile = deps.execFile || defaultExecFile;
  const spawn = deps.spawn || defaultSpawn;

  return {
    detectBinary: (options = {}) => detectCertbotBinary({ ...options, execFile }),
    buildIssueCommand: (options = {}) => normalizeChallengeType(options.challengeType) === 'dns-01'
      ? buildCertbotDnsManualIssueCommand(options)
      : buildCertbotWebrootIssueCommand(options),
    buildRenewCommand: buildCertbotRenewCommand,
    issue: async (options = {}) => {
      const commandSpec = normalizeChallengeType(options.challengeType) === 'dns-01'
        ? buildCertbotDnsManualIssueCommand(options)
        : buildCertbotWebrootIssueCommand(options);
      return await runAndReadCertbotCommand(commandSpec, { ...options, spawn });
    },
    renew: async (options = {}) => {
      const commandSpec = buildCertbotRenewCommand(options);
      return await runAndReadCertbotCommand(commandSpec, { ...options, spawn });
    }
  };
}
