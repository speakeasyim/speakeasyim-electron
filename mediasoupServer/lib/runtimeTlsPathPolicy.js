import path from 'path';
import {
  getSelfHostedRuntimePaths,
  isSelfHostedMode,
  normalizePlatform
} from './selfHostedRuntimePaths.js';

export const TLS_ALLOWED_EXTENSIONS = new Set(['.pem', '.crt', '.key']);

export const TLS_DEFAULT_ALLOWED_ROOTS = [
  path.resolve(process.cwd()),
  '/etc/letsencrypt',
  '/etc/ssl'
];

function isWindowsAbsolutePath(value) {
  const normalized = String(value || '');
  return /^[a-z]:[\\/]/iu.test(normalized) || normalized.startsWith('\\\\');
}

export function normalizeRuntimeTlsPath(value) {
  const normalized = String(value || '');
  if (normalized.startsWith('\\\\?\\UNC\\')) {
    return `\\\\${normalized.slice('\\\\?\\UNC\\'.length)}`;
  }
  if (/^\\\\\?\\[a-z]:[\\/]/iu.test(normalized)) {
    return normalized.slice('\\\\?\\'.length);
  }
  return normalized;
}

function getPathModuleForValue(value, platform = process.platform) {
  const normalized = normalizeRuntimeTlsPath(value);
  return normalizePlatform(platform) === 'win32' || isWindowsAbsolutePath(normalized) ? path.win32 : path.posix;
}

function splitAllowlist(value) {
  return String(value || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function getRuntimeTlsAllowedRoots(options = {}) {
  const env = options.env || process.env;
  const platform = normalizePlatform(options.platform || process.platform);

  if (isSelfHostedMode(env)) {
    const runtimePaths = getSelfHostedRuntimePaths({ env, platform });
    const roots = [runtimePaths.certsDir, runtimePaths.certbotConfigDir];
    if (env.SELFHOST_SETUP_MODE === 'cloud') roots.push(...splitAllowlist(env.RUNTIME_TLS_PATH_ALLOWLIST));
    return roots;
  }

  return [
    ...TLS_DEFAULT_ALLOWED_ROOTS,
    ...splitAllowlist(env.RUNTIME_TLS_PATH_ALLOWLIST)
  ];
}

export function buildSelfHostedRuntimeTlsPathAllowlist(options = {}) {
  const env = options.env || process.env;
  const platform = normalizePlatform(options.platform || process.platform);
  return getSelfHostedRuntimePaths({ env, platform }).certsDir;
}

export function isRuntimeTlsPathAllowed(candidatePath, options = {}) {
  const platform = normalizePlatform(options.platform || process.platform);
  const normalizedCandidatePath = normalizeRuntimeTlsPath(candidatePath);
  const candidatePathModule = getPathModuleForValue(normalizedCandidatePath, platform);
  const resolvedCandidatePath = candidatePathModule.resolve(normalizedCandidatePath);
  const allowedRoots = options.allowedRoots || getRuntimeTlsAllowedRoots({ env: options.env, platform });

  return allowedRoots.some((allowedRoot) => {
    const normalizedAllowedRoot = normalizeRuntimeTlsPath(allowedRoot);
    const rootPathModule = getPathModuleForValue(normalizedAllowedRoot, platform);
    const candidateForRoot = rootPathModule.resolve(resolvedCandidatePath);
    const resolvedAllowedRoot = rootPathModule.resolve(normalizedAllowedRoot);
    const relativePath = rootPathModule.relative(resolvedAllowedRoot, candidateForRoot);
    return relativePath === '' || (!relativePath.startsWith('..') && !rootPathModule.isAbsolute(relativePath));
  });
}

export function getRuntimeTlsPathExtension(filePath, options = {}) {
  const platform = normalizePlatform(options.platform || process.platform);
  return getPathModuleForValue(filePath, platform).extname(String(filePath || '')).toLowerCase();
}
