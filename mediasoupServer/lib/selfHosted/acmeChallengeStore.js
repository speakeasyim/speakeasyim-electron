import fs from 'fs';
import path from 'path';
import { getSelfHostedRuntimePaths } from '../selfHostedRuntimePaths.js';

export function normalizeAcmeChallengeToken(token) {
  const normalized = String(token ?? '').trim();
  if (!/^[A-Za-z0-9_-]+$/u.test(normalized)) {
    throw new Error('ACME challenge token must be non-empty base64url.');
  }
  return normalized;
}

export function getAcmeChallengeFilePath(token, options = {}) {
  const runtimePaths = getSelfHostedRuntimePaths(options);
  const normalizedToken = normalizeAcmeChallengeToken(token);
  return path.join(runtimePaths.acmeChallengesDir, normalizedToken);
}

export function writeAcmeChallengeToken(token, content, options = {}) {
  const filePath = getAcmeChallengeFilePath(token, options);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, String(content ?? ''), 'utf8');
  return filePath;
}

export function readAcmeChallengeToken(token, options = {}) {
  const filePath = getAcmeChallengeFilePath(token, options);
  return fs.readFileSync(filePath, 'utf8');
}

export function removeAcmeChallengeToken(token, options = {}) {
  const filePath = getAcmeChallengeFilePath(token, options);
  fs.rmSync(filePath, { force: true });
}
