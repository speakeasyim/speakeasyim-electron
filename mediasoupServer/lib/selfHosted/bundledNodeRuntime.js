import fs from 'fs';
import path from 'path';

const WINDOWS_PLATFORM_VALUES = new Set(['win32', 'windows']);

export function normalizePackagedPlatform(platform = process.platform) {
  return WINDOWS_PLATFORM_VALUES.has(String(platform || '').toLowerCase()) ? 'windows' : 'linux';
}

export function getBundledNodeRelativePath(platform = process.platform) {
  return normalizePackagedPlatform(platform) === 'windows'
    ? path.join('runtime', 'node', 'node.exe')
    : path.join('runtime', 'node', 'bin', 'node');
}

export function resolveBundledNodeExecutable(appRoot, platform = process.platform, existsSync = fs.existsSync) {
  if (!appRoot) {
    return null;
  }

  const candidate = path.resolve(appRoot, getBundledNodeRelativePath(platform));
  return existsSync(candidate) ? candidate : null;
}
