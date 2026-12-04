import fs from 'fs';
import os from 'os';
import path from 'path';

export const SELF_HOST_FLAG_ENV_KEY = 'SPEAKEASY_SELF_HOST';
export const SELF_HOST_HOME_ENV_KEY = 'SPEAKEASY_HOME';
export const DEFAULT_SELF_HOST_ROOT_DIRNAME = 'speakeasy-server';
export const SELF_HOST_BOOTSTRAP_DIRECTORY_KEYS = Object.freeze([
  'rootDir',
  'dataDir',
  'certsDir',
  'configDir',
  'logsDir',
  'acmeDir',
  'acmeChallengesDir',
  'certbotDir',
  'certbotConfigDir',
  'certbotWorkDir',
  'certbotLogsDir',
  'winAcmeDir',
  'winAcmeConfigDir',
  'winAcmeLogsDir'
]);

function envTrue(value) {
  return String(value ?? '').toLowerCase() === 'true';
}

function normalizePlatform(platform = process.platform) {
  const normalized = String(platform || '').toLowerCase();
  return normalized === 'windows' ? 'win32' : normalized;
}

function getPathModule(platform) {
  return normalizePlatform(platform) === 'win32' ? path.win32 : path.posix;
}

function isWindowsAbsolutePath(value) {
  const normalized = String(value || '');
  return /^[a-z]:[\\/]/iu.test(normalized) || normalized.startsWith('\\\\');
}

function getPathModuleForValue(value, platform) {
  if (isWindowsAbsolutePath(value)) return path.win32;
  if (path.sep === '/' && path.posix.isAbsolute(value)) return path.posix;
  return getPathModule(platform);
}

export function isSelfHostedMode(env = process.env) {
  return envTrue(env[SELF_HOST_FLAG_ENV_KEY]);
}

export function resolveSelfHostedRootDir(options = {}) {
  const env = options.env || process.env;
  const platform = normalizePlatform(options.platform || process.platform);
  const homedir = options.homedir || os.homedir();
  const pathModule = getPathModule(platform);

  if (env[SELF_HOST_HOME_ENV_KEY]) {
    return getPathModuleForValue(env[SELF_HOST_HOME_ENV_KEY], platform).resolve(env[SELF_HOST_HOME_ENV_KEY]);
  }

  if (platform === 'win32') {
    const appDataRoot = env.LOCALAPPDATA || env.APPDATA || pathModule.join(homedir, 'AppData', 'Local');  
    return pathModule.resolve(appDataRoot, DEFAULT_SELF_HOST_ROOT_DIRNAME);
  }

  const dataRoot = env.XDG_DATA_HOME || pathModule.join(homedir, '.local', 'share');
  return pathModule.resolve(dataRoot, DEFAULT_SELF_HOST_ROOT_DIRNAME);
}

export function getSelfHostedRuntimePaths(options = {}) {
  const env = options.env || process.env;
  const platform = normalizePlatform(options.platform || process.platform);
  const enabled = isSelfHostedMode(env);
  const rootDir = resolveSelfHostedRootDir(options);
  const pathModule = getPathModuleForValue(rootDir, platform);
  const dataDir = pathModule.resolve(rootDir, 'data');
  const certsDir = pathModule.resolve(rootDir, 'certs');
  const configDir = pathModule.resolve(rootDir, 'config');
  const logsDir = pathModule.resolve(rootDir, 'logs');
  const acmeDir = pathModule.resolve(rootDir, 'acme');
  const acmeChallengesDir = pathModule.resolve(configDir, 'acme-challenges');
  const certbotDir = pathModule.resolve(rootDir, 'certbot');
  const certbotConfigDir = pathModule.resolve(certbotDir, 'config');
  const certbotWorkDir = pathModule.resolve(certbotDir, 'work');
  const certbotLogsDir = pathModule.resolve(certbotDir, 'logs');
  const winAcmeDir = pathModule.resolve(acmeDir, 'win-acme');
  const winAcmeConfigDir = pathModule.resolve(acmeDir, 'win-acme-config');
  const winAcmeLogsDir = pathModule.resolve(logsDir, 'win-acme');

  return {
    enabled,
    rootDir,
    envFilePath: pathModule.resolve(configDir, 'server.env'),
    legacyEnvFilePath: pathModule.resolve(rootDir, '.env'),
    dataDir,
    certsDir,
    configDir,
    logsDir,
    acmeDir,
    acmeChallengesDir,
    certbotDir,
    certbotConfigDir,
    certbotWorkDir,
    certbotLogsDir,
    winAcmeDir,
    winAcmeConfigDir,
    winAcmeLogsDir,
    winAcmeSettingsPath: pathModule.resolve(winAcmeDir, 'settings.json'),
    winAcmeExecutablePath: pathModule.resolve(winAcmeDir, 'wacs.exe'),
    migrationSnapshotDir: pathModule.resolve(dataDir, 'migration-snapshots'),
    sqlitePath: env.SQLITE_PATH || pathModule.resolve(dataDir, 'database.sqlite'),
    tlsCertPath: env.HTTPS_CERT_FULLCHAIN || pathModule.resolve(certsDir, 'cert.pem'),
    tlsKeyPath: env.HTTPS_CERT_PRIVKEY || pathModule.resolve(certsDir, 'privkey.pem'),
    adminCredentialsPath: env.ADMIN_CREDENTIALS_FILE || pathModule.resolve(dataDir, 'first-admin.txt'),
    ddnsTokenPath: env.DDNS_TOKEN_FILE || pathModule.resolve(configDir, 'ddns-token.txt'),
    bootstrapConfigPath: pathModule.resolve(configDir, 'bootstrap-state.json'),
    ddnsStatePath: pathModule.resolve(configDir, 'ddns-state.json'),
    tlsStatePath: pathModule.resolve(configDir, 'tls-state.json'),
    tlsSelectionPath: pathModule.resolve(configDir, 'tls-selection.json'),
    portStatePath: pathModule.resolve(configDir, 'port-state.json')
  };
}

export function ensureSelfHostedRuntimeDirectories(options = {}) {
  const paths = getSelfHostedRuntimePaths(options);

  if (!paths.enabled) {
    return paths;
  }

  SELF_HOST_BOOTSTRAP_DIRECTORY_KEYS.forEach((key) => {
    fs.mkdirSync(paths[key], { recursive: true });
  });

  return paths;
}

export {
  normalizePlatform
};

export function applySelfHostedRuntimeDefaults(env = process.env, options = {}) {
  const paths = ensureSelfHostedRuntimeDirectories({ ...options, env });

  if (!paths.enabled) {
    return paths;
  }

  if (!env.DB_TYPE) {
    env.DB_TYPE = 'sqlite';
  }

  if (!env.SQLITE_PATH) {
    env.SQLITE_PATH = paths.sqlitePath;
  }

  if (!env.HTTPS_CERT_FULLCHAIN) {
    env.HTTPS_CERT_FULLCHAIN = paths.tlsCertPath;
  }

  if (!env.HTTPS_CERT_PRIVKEY) {
    env.HTTPS_CERT_PRIVKEY = paths.tlsKeyPath;
  }

  if (!env.ADMIN_CREDENTIALS_FILE) {
    env.ADMIN_CREDENTIALS_FILE = paths.adminCredentialsPath;
  }

  return paths;
}
