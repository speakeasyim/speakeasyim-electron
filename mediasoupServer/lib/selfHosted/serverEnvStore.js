import fs from 'fs';
import dotenv from 'dotenv';

export const SELF_HOST_ENV_FILE_MODE = 0o600;

export const SELF_HOST_SERVICE_ENV_KEYS = Object.freeze([
  'SPEAKEASY_SELF_HOST',
  'SPEAKEASY_HOME',
  'SPEAKEASY_SELF_HOST_SERVICE',
  'SPEAKEASY_APP_ROOT',
  'SELFHOST_ENV_FILE',
  'SELFHOST_WINDOWS_ACME_PATH'
]);

export function readSelfHostedServerEnv(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Self-host environment file is missing: ${filePath}`);
  }

  return dotenv.parse(fs.readFileSync(filePath, 'utf8'));
}
