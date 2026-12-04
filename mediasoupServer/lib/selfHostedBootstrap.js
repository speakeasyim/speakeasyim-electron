import { resolveManagedTlsPairPaths } from './selfHosted/tlsSelection.js';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import {
  ensureSelfHostedRuntimeDirectories,
  getSelfHostedRuntimePaths,
  SELF_HOST_FLAG_ENV_KEY,
  SELF_HOST_HOME_ENV_KEY
} from './selfHostedRuntimePaths.js';
import {
  flattenSelfHostedPortBindings,
  getRequiredSelfHostedPortRoles,
  listSelfHostedPortRanges
} from './selfHosted/index.js';
import { MEDIASOUP_DEFAULT_WEBRTC_PORT, resolveMediasoupWorkerCount } from './mediasoupPortPlan.js';
import { SELF_HOST_PUBLIC_HTTPS_DEFAULT_PORT } from '../../shared/selfHostPortContract.mjs';
import { readDdnsTokenFile, writeDdnsTokenFile } from './selfHosted/ddnsSecret.js';
import { getSelfHostDdnsProvider } from './selfHosted/ddns.js';
import { writeSecretFile } from './selfHosted/secretFileAcl.js';
import {
  generateBetterAuthSecret,
  requireSecureBetterAuthSecret
} from './deploymentSecrets.js';

export const SELF_HOST_BOOTSTRAP_VERSION = 1;
export const SELF_HOST_BOOTSTRAP_CONTRACT_ID = 'speakeasy-self-host-bootstrap';
export const SELF_HOST_RUNTIME_CONTRACT_ID = 'speakeasy-self-host-packaged-runtime';
export const DEFAULT_SELF_HOST_FASTIFY_PORT = SELF_HOST_PUBLIC_HTTPS_DEFAULT_PORT;
export const DEFAULT_SELF_HOST_MIN_PORT = 40000;
export const DEFAULT_SELF_HOST_MAX_PORT = 49999;
export const DEFAULT_SELF_HOST_ACME_HTTP_PUBLIC_PORT = 80;
export const DEFAULT_WINDOWS_TLS_PROVIDER = 'win-acme';
export const DEFAULT_LINUX_TLS_PROVIDER = 'certbot';
export const SELF_HOST_TLS_CHALLENGE_TYPE = Object.freeze({
  HTTP_01: 'http-01',
  DNS_01: 'dns-01'
});

function trimString(value) {
  if (typeof value !== 'string') {
    return '';
  }

  return value.trim();
}

function normalizeDomain(value) {
  const trimmed = trimString(value);
  if (!trimmed) {
    return '';
  }

  try {
    const url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    return url.hostname.toLowerCase();
  } catch (_) {
    return trimmed
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/, '')
      .replace(/:\d+$/, '')
      .toLowerCase();
  }
}

function parsePort(value, fallback, fieldName) {
  const resolvedValue = value ?? fallback;
  const parsed = Number.parseInt(String(resolvedValue), 10);

  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`${fieldName} must be an integer between 1 and 65535`);
  }

  return parsed;
}

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }

  if (typeof value === 'boolean') {
    return value;
  }

  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }

  return fallback;
}

function formatPublicOrigin(hostname, publicHttpsPort) {
  const normalizedHost = normalizeDomain(hostname);
  const port = parsePort(publicHttpsPort, DEFAULT_SELF_HOST_FASTIFY_PORT, 'publicHttpsPort');

  if (!normalizedHost) {
    throw new Error('hostname is required to build a public origin');
  }

  return port === 443
    ? `https://${normalizedHost}`
    : `https://${normalizedHost}:${port}`;
}

export function resolveSelfHostedTlsChallengeType(input = {}, env = process.env) {
  const explicit = trimString(
    input.tlsChallengeType ||
    env.SELFHOST_TLS_CHALLENGE_TYPE
  ).toLowerCase();

  if (explicit === SELF_HOST_TLS_CHALLENGE_TYPE.HTTP_01 || explicit === SELF_HOST_TLS_CHALLENGE_TYPE.DNS_01) {
    return explicit;
  }

  const ddnsMode = trimString(input.ddnsMode || env.DDNS_MODE || 'managed-provider').toLowerCase();  
  const ddnsProvider = trimString(input.ddnsProvider || env.DDNS_PROVIDER || '').toLowerCase();  

  if (ddnsMode === 'managed-provider' && getSelfHostDdnsProvider(ddnsProvider)?.dnsHook) {
    return SELF_HOST_TLS_CHALLENGE_TYPE.DNS_01;
  }

  return SELF_HOST_TLS_CHALLENGE_TYPE.HTTP_01;
}

function resolveTlsProvider(explicitProvider, platform = process.platform) {
  const trimmed = trimString(explicitProvider);
  if (trimmed) {
    return trimmed;
  }

  return String(platform).toLowerCase().startsWith('win')
    ? DEFAULT_WINDOWS_TLS_PROVIDER
    : DEFAULT_LINUX_TLS_PROVIDER;
}


function resolveBetterAuthSecret(input) {
  const configuredSecret = input.betterAuthSecret;
  const secret = configuredSecret === undefined || configuredSecret === null || configuredSecret === ''
    ? generateBetterAuthSecret()
    : configuredSecret;

  return requireSecureBetterAuthSecret({
    BETTER_AUTH_SECRET: secret,
    BETTER_AUTH_SECRETS: input.betterAuthSecrets
  });
}

function parseEnvFile(filePath, required) {
  try {
    if (!fs.statSync(filePath).isFile()) {
      throw selfHostSavedStateInvalid(filePath, 'server.env must be a regular file, not a directory or special file. Nothing was changed');
    }
    return dotenv.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (cause) {
    if (cause.code === 'ENOENT') {
      if (!required) return {};
      throw selfHostSavedStateInvalid(filePath, 'server.env is missing while bootstrap-state.json exists. Nothing was changed');
    }
    if (cause.code === 'EISDIR') {
      throw selfHostSavedStateInvalid(filePath, 'server.env became a directory while setup was reading it. Nothing was changed');
    }
    if (cause.code !== 'EACCES' && cause.code !== 'EPERM') throw cause;
    throw Object.assign(new Error(`Setup cannot read the saved configuration at ${filePath}. Nothing was changed. On Windows, run Configure Speakeasy Self Host or the installer as administrator. On Linux, run setup as the account that owns this installation. Keep the existing file and its permissions.`, { cause }), {
      code: 'SELF_HOST_SAVED_ENV_UNREADABLE', path: filePath
    });
  }
}

export const SELF_HOST_SAVED_STATE_INVALID = 'SELF_HOST_SAVED_STATE_INVALID';

export function selfHostSavedStateInvalid(filePath, reason) {
  return Object.assign(
    new Error(`Saved self-host state at ${filePath} is unusable (${reason}); repair it or restore it from backup before running setup again`),
    { code: SELF_HOST_SAVED_STATE_INVALID, path: filePath }
  );
}

function readSavedJsonFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw selfHostSavedStateInvalid(filePath, error.message);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw selfHostSavedStateInvalid(filePath, 'not a JSON object');
  }
  return parsed;
}

export function readSavedBootstrapState(runtimePaths) {
  const savedState = readSavedJsonFile(runtimePaths.bootstrapConfigPath);
  if (savedState === null) {
    return null;
  }
  if (savedState.contractId !== SELF_HOST_BOOTSTRAP_CONTRACT_ID || savedState.schemaVersion !== SELF_HOST_BOOTSTRAP_VERSION) {
    throw selfHostSavedStateInvalid(runtimePaths.bootstrapConfigPath, 'unexpected contractId or schemaVersion');
  }
  return savedState;
}

function resolveTlsRecordWrite(saved, next) {
  if (saved === null || saved.mode !== next.mode || saved.hostname !== next.hostname || typeof saved.certificatePath !== 'string' || typeof saved.privateKeyPath !== 'string' || saved.lastProvisionedAt == null) return { state: next, write: true };
  if (saved.challengeType === next.challengeType) return { state: saved, write: false };
  return { state: { ...saved, challengeType: next.challengeType, lastProvisionedAt: null }, write: true };
}

function resolveDerivedStateWrite(filePath, nextState, identityKeys) {
  const savedDerivedState = readSavedJsonFile(filePath);
  const unchanged = savedDerivedState !== null
    && identityKeys.every((key) => JSON.stringify(savedDerivedState[key]) === JSON.stringify(nextState[key]));
  return unchanged
    ? { state: savedDerivedState, write: false }
    : { state: nextState, write: true };
}

function resolveAdminBootstrapPassword(input = {}) {
  const directPassword = trimString(input.adminPassword);
  if (directPassword) {
    return directPassword;
  }

  const passwordFilePath = trimString(input.adminPasswordFile);
  if (!passwordFilePath) {
    return '';
  }

  return trimString(fs.readFileSync(passwordFilePath, 'utf8'));
}

function resolveDdnsToken(input = {}) {
  const directToken = trimString(input.ddnsToken);
  if (directToken) {
    return directToken;
  }

  const tokenFilePath = trimString(input.ddnsTokenFile);
  if (!tokenFilePath) {
    return '';
  }

  return trimString(fs.readFileSync(tokenFilePath, 'utf8'));
}

function resolvePostgresPassword(input = {}) {
  const directPassword = trimString(input.postgresPassword);
  if (directPassword) {
    return directPassword;
  }

  const passwordFilePath = trimString(input.postgresPasswordFile);
  if (!passwordFilePath) {
    return '';
  }

  return trimString(fs.readFileSync(passwordFilePath, 'utf8'));
}

function normalizeDatabaseType(value) {
  const normalized = trimString(value || 'sqlite').toLowerCase();
  if (normalized !== 'sqlite' && normalized !== 'postgres') {
    throw new Error('databaseType must be sqlite or postgres');
  }
  return normalized;
}

function parseDatabaseUrl(value) {
  const databaseUrl = trimString(value);
  if (!databaseUrl) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch (error) {
    throw new Error(`databaseUrl must be a valid PostgreSQL URL: ${error.message}`);
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('databaseUrl must use postgres:// or postgresql://');
  }

  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!parsed.hostname || !database || !parsed.username) {
    throw new Error('databaseUrl must include host, database name, and username');
  }

  return {
    databaseUrl,
    host: parsed.hostname,
    port: parsed.port || '5432',
    database,
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password || ''),
    sslMode: parsed.searchParams.get('sslmode') || ''
  };
}

function buildPostgresDatabaseUrl({ host, port, database, user, password, sslMode }) {
  const url = new URL('postgres://localhost');
  url.hostname = host;
  url.port = String(port || '5432');
  url.username = user;
  url.password = password;
  url.pathname = `/${database}`;
  if (sslMode) {
    url.searchParams.set('sslmode', sslMode);
  }
  return url.toString();
}

function normalizePostgresConfig(input = {}) {
  const fromUrl = parseDatabaseUrl(input.databaseUrl);
  if (fromUrl) {
    return fromUrl;
  }

  const host = trimString(input.postgresHost);
  const port = trimString(input.postgresPort || '5432');
  const database = trimString(input.postgresDatabase);
  const user = trimString(input.postgresUser);
  const password = resolvePostgresPassword(input);
  const sslMode = trimString(input.postgresSslMode);

  if (!host) {
    throw new Error('postgresHost is required when databaseType is postgres');
  }
  parsePort(port, '5432', 'postgresPort');
  if (!database) {
    throw new Error('postgresDatabase is required when databaseType is postgres');
  }
  if (!user) {
    throw new Error('postgresUser is required when databaseType is postgres');
  }
  if (!password) {
    throw new Error('postgresPassword is required when databaseType is postgres');
  }

  return {
    databaseUrl: buildPostgresDatabaseUrl({ host, port, database, user, password, sslMode }),
    host,
    port,
    database,
    user,
    password,
    sslMode
  };
}

function formatEnvValue(key, value) {
  const stringValue = String(value ?? '');
  if (!/[\s#"'`]/u.test(stringValue)) {
    return stringValue;
  }
  if (!stringValue.includes("'")) {
    return `'${stringValue}'`;
  }
  if (!stringValue.includes('`')) {
    return `\`${stringValue}\``;
  }
  throw new Error(`${key} contains both ' and \` characters, which server.env cannot store`);
}

function serializeEnvFile(envValues) {
  const keyOrder = [
    SELF_HOST_FLAG_ENV_KEY,
    SELF_HOST_HOME_ENV_KEY,
    'NODE_ENV',
    'ENVIRONMENT',
    'USE_INTERNAL_TLS',
    'DOMAIN',
    'CLIENT_ORIGIN',
    'BETTER_AUTH_URL',
    'BETTER_AUTH_SECRET',
    'DB_TYPE',
    'SQLITE_PATH',
    'MIGRATION_SNAPSHOT_DIR',
    'DATABASE_URL',
    'PGHOST',
    'PGPORT',
    'PGUSER',
    'PGPASSWORD',
    'PGDATABASE',
    'FASTIFY_LISTEN_PORT',
    'SELFHOST_PUBLIC_HTTPS_PORT',
    'SELFHOST_HTTP_CHALLENGE_PORT',
    'SELFHOST_INCLUDE_ACME_HTTP_ROLE',
    'SELFHOST_TLS_CHALLENGE_TYPE',
    'MEDIASOUP_ANNOUNCED_IP',
    'MEDIASOUP_WEBRTC_PORT',
    'MEDIASOUP_NUM_WORKERS',
    'MEDIASOUP_MIN_PORT',
    'MEDIASOUP_MAX_PORT',
    'HTTPS_CERT_FULLCHAIN',
    'HTTPS_CERT_PRIVKEY',
    'SELFHOST_WINDOWS_ACME_PATH',
    'ADMIN_USER',
    'ADMIN_CREDENTIALS_FILE',
    'ADMIN_BOOTSTRAP_PASSWORD_FILE',
    'CERTBOT_EMAIL',
    'DDNS_PROVIDER',
    'DDNS_MODE',
    'DDNS_HOSTNAME',
    'DDNS_TOKEN_FILE',
    'DESEC_EMAIL',
    'DESEC_DOMAIN',
    'DESEC_TOKEN_FILE',
    'SELFHOST_BOOTSTRAP_CONFIG',
    'SELFHOST_PORT_STATE_FILE'
  ];
  const orderedKeys = [
    ...keyOrder.filter((key) => envValues[key] !== undefined),
    ...Object.keys(envValues)
      .filter((key) => !keyOrder.includes(key) && envValues[key] !== undefined)
      .sort()
  ];

  const lines = ['# Generated by Speakeasy self-host bootstrap'];
  for (const key of orderedKeys) {
    lines.push(`${key}=${formatEnvValue(key, envValues[key])}`);
  }

  return `${lines.join('\n')}\n`;
}

export function buildRequiredSelfHostedPortRoles(input = {}) {
  const tlsChallengeType = resolveSelfHostedTlsChallengeType(input);
  const includeAcmeHttpRole = tlsChallengeType === SELF_HOST_TLS_CHALLENGE_TYPE.HTTP_01;
  const acmeHttpLocalPort = parsePort(
    input.acmeHttpLocalPort,
    DEFAULT_SELF_HOST_ACME_HTTP_PUBLIC_PORT,
    'acmeHttpLocalPort'
  );
  const fastifyListenPort = parsePort(
    input.fastifyListenPort,
    DEFAULT_SELF_HOST_FASTIFY_PORT,
    'fastifyListenPort'
  );
  const publicHttpsPort = parsePort(
    input.publicHttpsPort ?? fastifyListenPort,
    fastifyListenPort,
    'publicHttpsPort'
  );
  const mediasoupWebRtcPort = parsePort(
    input.mediasoupWebRtcPort,
    MEDIASOUP_DEFAULT_WEBRTC_PORT,
    'mediasoupWebRtcPort'
  );
  const mediasoupMinPort = parsePort(
    input.mediasoupMinPort,
    DEFAULT_SELF_HOST_MIN_PORT,
    'mediasoupMinPort'
  );
  const mediasoupMaxPort = parsePort(
    input.mediasoupMaxPort,
    DEFAULT_SELF_HOST_MAX_PORT,
    'mediasoupMaxPort'
  );

  if (mediasoupMinPort > mediasoupMaxPort) {
    throw new Error('mediasoupMinPort must be less than or equal to mediasoupMaxPort');
  }

  const mediasoupWorkerCount = input.mediasoupWorkerCount ?? resolveMediasoupWorkerCount(process.env);
  const portRoles = getRequiredSelfHostedPortRoles({
    acmeHttpPublicPort: DEFAULT_SELF_HOST_ACME_HTTP_PUBLIC_PORT,
    acmeHttpLocalPort,
    publicHttpsPort,
    fastifyListenPort,
    mediasoupWebRtcPort,
    mediasoupMinPort,
    mediasoupMaxPort,
    mediasoupWorkerCount,
    includeAcmeHttpRole
  });

  return {
    tlsChallengeType,
    includeAcmeHttpRole,
    acmeHttpLocalPort: includeAcmeHttpRole ? acmeHttpLocalPort : null,
    acmeHttpPublicPort: includeAcmeHttpRole ? DEFAULT_SELF_HOST_ACME_HTTP_PUBLIC_PORT : null,
    fastifyListenPort,
    publicHttpsPort,
    mediasoupWebRtcPort,
    mediasoupMinPort,
    mediasoupMaxPort,
    mediasoupWorkerCount,
    portRoles,
    requiredPortBindings: flattenSelfHostedPortBindings(portRoles),
    requiredPortRanges: listSelfHostedPortRanges(portRoles)
  };
}

export function normalizeSelfHostedBootstrapInput(input = {}) {
  const domain = normalizeDomain(input.domain || input.ddnsHostname);
  if (!domain) {
    throw new Error('domain is required');
  }

  const certbotEmail = trimString(input.certbotEmail);
  if (!certbotEmail) {
    throw new Error('certbotEmail is required');
  }

  const ddnsMode = trimString(input.ddnsMode).toLowerCase() || 'managed-provider';
  if (ddnsMode !== 'managed-provider' && ddnsMode !== 'bring-your-own-domain') {
    throw new Error('ddnsMode must be managed-provider or bring-your-own-domain');
  }
  const ddnsProviderInput = trimString(input.ddnsProvider).toLowerCase();
  const ddnsProvider = ddnsMode === 'managed-provider'
    ? ddnsProviderInput || 'pending'
    : ddnsProviderInput || 'external';
  const ddnsHostname = normalizeDomain(input.ddnsHostname || domain);
  const ddnsToken = resolveDdnsToken(input);
  const adminEmail = trimString(input.adminEmail);
  if (!adminEmail) {
    throw new Error('adminEmail is required');
  }
  const adminBootstrapPassword = resolveAdminBootstrapPassword(input);
  const betterAuthSecret = resolveBetterAuthSecret(input);
  const autoMapRequested = parseBoolean(input.autoMapRequested, true);
  const databaseType = normalizeDatabaseType(input.databaseType);
  const postgres = databaseType === 'postgres' ? normalizePostgresConfig(input) : null;
  const ports = buildRequiredSelfHostedPortRoles(input);

  return {
    domain,
    certbotEmail,
    ddnsMode,
    ddnsProvider,
    ddnsHostname,
    ddnsToken,
    adminEmail,
    adminBootstrapPassword,
    betterAuthSecret,
    autoMapRequested,
    database: {
      type: databaseType,
      postgres
    },
    ...ports
  };
}

export function buildSelfHostedBootstrapPlan(input = {}, options = {}) {
  const env = {
    ...(options.env || process.env),
    [SELF_HOST_FLAG_ENV_KEY]: 'true'
  };

  if (options.selfHostedHome) {
    env[SELF_HOST_HOME_ENV_KEY] = options.selfHostedHome;
  }

  const normalized = normalizeSelfHostedBootstrapInput(input);
  const runtimePaths = getSelfHostedRuntimePaths({
    env,
    platform: options.platform,
    homedir: options.homedir
  });
  const tlsProvider = resolveTlsProvider(input.tlsProvider, options.platform || process.platform);
  const windowsAcmePath = tlsProvider === DEFAULT_WINDOWS_TLS_PROVIDER
    ? trimString(input.windowsAcmePath || env.SELFHOST_WINDOWS_ACME_PATH)
    : '';
  const origin = formatPublicOrigin(normalized.domain, normalized.publicHttpsPort);
  const pendingBlockers = [];

  const managedDdns = normalized.ddnsMode === 'managed-provider';
  if (managedDdns && normalized.ddnsProvider === 'pending') {
    pendingBlockers.push('ddns-provider-missing');
  }
  if (managedDdns && !normalized.ddnsToken) {
    pendingBlockers.push('ddns-credentials-missing');
  }
  const database = normalized.database.type === 'postgres'
    ? {
        type: 'postgres',
        migrationSnapshotDir: runtimePaths.migrationSnapshotDir,
        source: 'DATABASE_URL',
        host: normalized.database.postgres.host,
        port: normalized.database.postgres.port,
        database: normalized.database.postgres.database,
        user: normalized.database.postgres.user,
        sslMode: normalized.database.postgres.sslMode || null,
        passwordConfigured: normalized.database.postgres.password.length > 0
      }
    : {
        type: 'sqlite',
        migrationSnapshotDir: runtimePaths.migrationSnapshotDir,
        sqlitePath: runtimePaths.sqlitePath
      };

  return {
    schemaVersion: SELF_HOST_BOOTSTRAP_VERSION,
    contractId: SELF_HOST_BOOTSTRAP_CONTRACT_ID,
    sharedRuntimeContractId: SELF_HOST_RUNTIME_CONTRACT_ID,
    generatedAt: new Date(options.now ?? Date.now()).toISOString(),
    platform: options.platform || process.platform,
    publicHostname: normalized.domain,
    bootstrapStatus: pendingBlockers.length > 0 ? 'partial-foundation' : 'ready-for-service-start',
    lastCompletedStep: 'persist-runtime-env',
    pendingBlockers,
    contract: {
      product: 'speakeasy-self-host-server',
      linuxParityRequired: true,
      runtimeBootstrapModel: 'shared-self-host-contract'
    },
    runtime: {
      rootDir: runtimePaths.rootDir,
      envFilePath: runtimePaths.envFilePath,
      dataDir: runtimePaths.dataDir,
      certsDir: runtimePaths.certsDir,
      configDir: runtimePaths.configDir,
      logsDir: runtimePaths.logsDir
    },
    domain: {
      host: normalized.domain,
      clientOrigin: origin,
      betterAuthBaseUrl: origin
    },
    database,
    admin: {
      email: normalized.adminEmail || null,
      credentialsFile: runtimePaths.adminCredentialsPath,
      bootstrapPasswordProvided: normalized.adminBootstrapPassword.length > 0
    },
    ddns: {
      mode: normalized.ddnsMode,
      provider: normalized.ddnsProvider,
      hostname: normalized.ddnsHostname,
      tokenConfigured: normalized.ddnsToken.length > 0,
      status: managedDdns
        ? (normalized.ddnsToken.length > 0 ? 'configured' : 'pending-credentials')
        : 'externally-managed'
    },
    tls: {
      provider: tlsProvider,
      challengeType: normalized.tlsChallengeType,
      email: normalized.certbotEmail,
      fullchainPath: runtimePaths.tlsCertPath,
      privateKeyPath: runtimePaths.tlsKeyPath,
      status: 'pending-provision',
      clientPath: windowsAcmePath || null
    },
    network: {
      strategy: 'automatic-router-mapping-then-external-verification',
      autoMapRequested: normalized.autoMapRequested,
      mediasoupWorkerCount: normalized.mediasoupWorkerCount,
      listen: {
        fastify: {
          port: normalized.fastifyListenPort,
          publicPort: normalized.publicHttpsPort,
          protocols: ['tcp']
        },
        httpChallenge: normalized.includeAcmeHttpRole
          ? {
              port: normalized.acmeHttpLocalPort,
              publicPort: normalized.acmeHttpPublicPort,
              protocols: ['tcp']
            }
          : null,
        mediasoupWebRtc: {
          port: normalized.mediasoupWebRtcPort,
          protocols: ['udp', 'tcp']
        }
      },
      portRoles: normalized.portRoles,
      requiredPortBindings: normalized.requiredPortBindings,
      requiredPortRanges: normalized.requiredPortRanges,
      portStatePath: runtimePaths.portStatePath
    },
    bootstrap: {
      rerunSafe: true,
      configFilePath: runtimePaths.bootstrapConfigPath,
      nextStages: ['ddns', 'tls-automation', 'router-mapping', 'external-port-verification']
    },
    secrets: {
      betterAuthSecret: normalized.betterAuthSecret,
      databaseUrl: normalized.database.postgres?.databaseUrl,
      postgresPassword: normalized.database.postgres?.password
    }
  };
}

export function buildSelfHostedEnvFileValues(plan, options = {}) {
  const ddnsTokenFile = trimString(options.ddnsTokenFile);
  const adminBootstrapPasswordFile = trimString(options.adminBootstrapPasswordFile);
  const isDesec = plan.ddns.provider === 'desec';
  const tokenFileEnvKey = getSelfHostDdnsProvider(plan.ddns.provider)?.tokenFileEnvKey ?? 'DDNS_TOKEN_FILE';

  return {
    [SELF_HOST_FLAG_ENV_KEY]: 'true',
    [SELF_HOST_HOME_ENV_KEY]: plan.runtime.rootDir,
    NODE_ENV: 'production',
    ENVIRONMENT: 'production',
    USE_INTERNAL_TLS: 'true',
    DOMAIN: plan.domain.host,
    CLIENT_ORIGIN: plan.domain.clientOrigin,
    BETTER_AUTH_URL: plan.domain.betterAuthBaseUrl,
    BETTER_AUTH_SECRET: plan.secrets.betterAuthSecret,
    DB_TYPE: plan.database.type,
    SQLITE_PATH: plan.database.type === 'sqlite' ? plan.database.sqlitePath : undefined,
    DATABASE_URL: plan.database.type === 'postgres' ? plan.secrets.databaseUrl : undefined,
    PGHOST: plan.database.type === 'postgres' ? plan.database.host : undefined,
    PGPORT: plan.database.type === 'postgres' ? plan.database.port : undefined,
    PGUSER: plan.database.type === 'postgres' ? plan.database.user : undefined,
    PGPASSWORD: plan.database.type === 'postgres' ? plan.secrets.postgresPassword : undefined,
    MIGRATION_SNAPSHOT_DIR: plan.database.type === 'postgres' ? plan.database.migrationSnapshotDir : undefined,
    PGDATABASE: plan.database.type === 'postgres' ? plan.database.database : undefined,
    FASTIFY_LISTEN_PORT: String(plan.network.listen.fastify.port),
    SELFHOST_PUBLIC_HTTPS_PORT: String(plan.network.listen.fastify.publicPort ?? plan.network.listen.fastify.port),
    SELFHOST_HTTP_CHALLENGE_PORT: plan.network.listen.httpChallenge?.port != null
      ? String(plan.network.listen.httpChallenge.port)
      : undefined,
    SELFHOST_INCLUDE_ACME_HTTP_ROLE: String(Boolean(plan.network.listen.httpChallenge)),
    SELFHOST_TLS_CHALLENGE_TYPE: plan.tls.challengeType,
    MEDIASOUP_ANNOUNCED_IP: plan.domain.host,
    MEDIASOUP_WEBRTC_PORT: String(plan.network.listen.mediasoupWebRtc.port),
    MEDIASOUP_NUM_WORKERS: String(plan.network.mediasoupWorkerCount),
    MEDIASOUP_MIN_PORT: String(plan.network.requiredPortRanges[0]?.publicStartPort ?? DEFAULT_SELF_HOST_MIN_PORT),
    MEDIASOUP_MAX_PORT: String(plan.network.requiredPortRanges[0]?.publicEndPort ?? DEFAULT_SELF_HOST_MAX_PORT),
    HTTPS_CERT_FULLCHAIN: plan.tls.fullchainPath,
    HTTPS_CERT_PRIVKEY: plan.tls.privateKeyPath,
    SELFHOST_WINDOWS_ACME_PATH: plan.tls.clientPath || undefined,
    ADMIN_USER: plan.admin.email || '',
    ADMIN_CREDENTIALS_FILE: plan.admin.credentialsFile,
    ADMIN_BOOTSTRAP_PASSWORD_FILE: adminBootstrapPasswordFile || undefined,
    CERTBOT_EMAIL: plan.tls.email,
    DDNS_PROVIDER: plan.ddns.provider,
    DDNS_MODE: plan.ddns.mode,
    DDNS_HOSTNAME: plan.ddns.hostname,
    DDNS_TOKEN_FILE: tokenFileEnvKey === 'DDNS_TOKEN_FILE' && ddnsTokenFile ? ddnsTokenFile : undefined,
    DESEC_EMAIL: isDesec ? plan.tls.email : undefined,
    DESEC_DOMAIN: isDesec ? plan.ddns.hostname : undefined,
    DESEC_TOKEN_FILE: tokenFileEnvKey === 'DESEC_TOKEN_FILE' && ddnsTokenFile ? ddnsTokenFile : undefined,
    SELFHOST_AUTO_MAP_PORTS: String(plan.network.autoMapRequested),
    SELFHOST_BOOTSTRAP_CONFIG: plan.bootstrap.configFilePath,
    SELFHOST_PORT_STATE_FILE: plan.network.portStatePath
  };
}

export const BOOTSTRAP_STATE_SECRET_KEY = 'secrets';

// bootstrap-state.json is written next to server.env. server.env is the single
// secret store; the persisted state keeps only non-secret topology. Strip the
// secret sub-object before serialization (mirrors E2eeMlsWorker's opaqueExportKey
// strip). Secrets are recovered on rerun from server.env by mergeExistingBootstrapInput,
// never from this file.
export function toPersistedBootstrapState(plan) {
  const { [BOOTSTRAP_STATE_SECRET_KEY]: _strippedSecrets, ...persistedState } = plan;
  return persistedState;
}

function mergeExistingBootstrapInput(input, { savedState, savedEnv }, options) {
  const existingEnv = savedEnv;
  const existingConfig = savedState;
  const savedDdnsTokenFile = trimString(existingEnv.DDNS_TOKEN_FILE || existingEnv.DESEC_TOKEN_FILE);
  const explicitDdnsToken = resolveDdnsToken(input);
  const ddnsToken = explicitDdnsToken || (savedDdnsTokenFile
    ? readDdnsTokenFile(savedDdnsTokenFile, {
        platform: options.platform,
        execFileSyncImpl: options.execFileSyncImpl,
        powershellCommand: options.powershellCommand,
        throwOnFileError: true
      })
    : '');

  const explicitPostgresFields = ['postgresHost', 'postgresPort', 'postgresDatabase', 'postgresUser', 'postgresPassword', 'postgresPasswordFile', 'postgresSslMode']
    .some((key) => input[key] !== undefined);

  return {
    domain: input.domain || existingConfig?.domain?.host,
    adminEmail: input.adminEmail || existingConfig?.admin?.email,
    certbotEmail: input.certbotEmail || existingConfig?.tls?.email,
    tlsProvider: input.tlsProvider || existingConfig?.tls?.provider,
    windowsAcmePath: input.windowsAcmePath || existingConfig?.tls?.clientPath,
    ddnsMode: input.ddnsMode || existingConfig?.ddns?.mode,
    ddnsProvider: input.ddnsProvider || existingConfig?.ddns?.provider,
    ddnsHostname:
      input.ddnsHostname ||
      existingConfig?.ddns?.hostname ||
      existingEnv.DOMAIN,  
    ddnsToken,
    databaseType: input.databaseType || existingConfig?.database?.type,
    databaseUrl: input.databaseUrl || (explicitPostgresFields ? undefined : existingEnv.DATABASE_URL),
    postgresHost: input.postgresHost || existingConfig?.database?.host,
    postgresPort: input.postgresPort || existingConfig?.database?.port,
    postgresDatabase: input.postgresDatabase || existingConfig?.database?.database,
    postgresUser: input.postgresUser || existingConfig?.database?.user,
    postgresPassword: input.postgresPassword || (input.postgresPasswordFile ? undefined : existingEnv.PGPASSWORD),
    postgresPasswordFile: input.postgresPasswordFile,
    postgresSslMode: input.postgresSslMode || existingConfig?.database?.sslMode,
    autoMapRequested:
      input.autoMapRequested ??
      existingConfig?.network?.autoMapRequested,
    betterAuthSecret: input.betterAuthSecret || existingEnv.BETTER_AUTH_SECRET,
    betterAuthSecrets: existingEnv.BETTER_AUTH_SECRETS || input.betterAuthSecrets,
    adminPassword: input.adminPassword,
    adminPasswordFile: input.adminPasswordFile,
    fastifyListenPort:
      input.fastifyListenPort ||
      existingConfig?.network?.listen?.fastify?.port,
    publicHttpsPort:
      input.publicHttpsPort ||
      existingConfig?.network?.listen?.fastify?.publicPort,
    acmeHttpLocalPort:
      input.acmeHttpLocalPort ||
      existingConfig?.network?.listen?.httpChallenge?.port,
    tlsChallengeType:
      input.tlsChallengeType ||
      existingConfig?.tls?.challengeType,
    mediasoupWebRtcPort:
      input.mediasoupWebRtcPort ||
      existingConfig?.network?.listen?.mediasoupWebRtc?.port,
    mediasoupMinPort:
      input.mediasoupMinPort ||
      existingConfig?.network?.requiredPortRanges?.[0]?.publicStartPort,
    mediasoupMaxPort:
      input.mediasoupMaxPort ||
      existingConfig?.network?.requiredPortRanges?.[0]?.publicEndPort,
    mediasoupWorkerCount:
      input.mediasoupWorkerCount ??
      existingConfig?.network?.mediasoupWorkerCount ??
      resolveMediasoupWorkerCount(options.env)
  };
}

export function prepareSelfHostedBootstrapArtifacts(input = {}, options = {}) {
  const env = {
    ...(options.env || process.env),
    [SELF_HOST_FLAG_ENV_KEY]: 'true'
  };

  if (options.selfHostedHome) {
    env[SELF_HOST_HOME_ENV_KEY] = options.selfHostedHome;
  }

  const pathOptions = { env, platform: options.platform, homedir: options.homedir };
  let runtimePaths = getSelfHostedRuntimePaths(pathOptions);
  const ambientBetterAuthSecrets = input.betterAuthSecrets || env.BETTER_AUTH_SECRETS;
  const savedState = readSavedBootstrapState(runtimePaths);
  const savedEnv = parseEnvFile(runtimePaths.envFilePath, savedState !== null);
  if (savedState) {
    env.SQLITE_PATH = savedEnv.SQLITE_PATH;
    runtimePaths = getSelfHostedRuntimePaths(pathOptions);
    const requiredValues = buildSelfHostedEnvFileValues({
      ...savedState,
      secrets: {
        betterAuthSecret: savedEnv.BETTER_AUTH_SECRET,
        databaseUrl: savedEnv.DATABASE_URL,
        postgresPassword: savedEnv.PGPASSWORD
      }
    });
    const requiredKeys = new Set(['BETTER_AUTH_SECRET']);
    if (savedState.ddns.tokenConfigured) {
      requiredKeys.add(getSelfHostDdnsProvider(savedState.ddns.provider)?.tokenFileEnvKey ?? 'DDNS_TOKEN_FILE');
    }
    if (savedState.database.type === 'sqlite') requiredKeys.add('SQLITE_PATH');
    if (savedState.database.type === 'postgres') {
      requiredKeys.add('DATABASE_URL');
      requiredKeys.add('PGPASSWORD');
    }
    for (const [key, value] of Object.entries(requiredValues)) {
      if (value !== undefined && value !== '') {
        requiredKeys.add(key);
      }
    }
    for (const key of requiredKeys) {
      if (!trimString(savedEnv[key])) {
        throw selfHostSavedStateInvalid(runtimePaths.envFilePath, `${key} is missing or empty`);
      }
    }
  }
  const mergedInput = mergeExistingBootstrapInput({
    ...input,
    betterAuthSecrets: ambientBetterAuthSecrets
  }, { savedState, savedEnv }, { env, platform: options.platform, execFileSyncImpl: options.execFileSyncImpl, powershellCommand: options.powershellCommand });
  const plan = buildSelfHostedBootstrapPlan(mergedInput, {
    env,
    selfHostedHome: runtimePaths.rootDir,
    platform: options.platform,
    homedir: options.homedir,
    now: options.now
  });
  const ddnsToken = resolveDdnsToken(mergedInput);
  const adminBootstrapPassword = plan.admin.bootstrapPasswordProvided
    ? resolveAdminBootstrapPassword(mergedInput)
    : '';
  const resolvedAdminBootstrapPasswordFile = path.join(runtimePaths.configDir, 'admin-bootstrap-password.txt');
  const adminBootstrapPasswordFile = adminBootstrapPassword
    ? resolvedAdminBootstrapPasswordFile
    : '';
  const ddnsTokenFile = ddnsToken
    ? runtimePaths.ddnsTokenPath
    : '';
  const tlsState = {
    mode: plan.tls.provider,
    challengeType: plan.tls.challengeType,
    hostname: plan.publicHostname,
    status: plan.tls.status,
    ...resolveManagedTlsPairPaths({ provider: plan.tls.provider, runtimePaths, hostname: plan.publicHostname }),
    lastProvisionedAt: null,
    lastRenewalAttemptAt: null
  };
  const tlsStateWrite = resolveTlsRecordWrite(readSavedJsonFile(runtimePaths.tlsStatePath), tlsState);
  const publishedPlan = { ...plan, tls: { ...plan.tls, fullchainPath: tlsStateWrite.state.certificatePath, privateKeyPath: tlsStateWrite.state.privateKeyPath, status: tlsStateWrite.state.status } };
  const generatedEnvValues = buildSelfHostedEnvFileValues(publishedPlan, {
    ddnsTokenFile,
    adminBootstrapPasswordFile
  });
  const envValues = {
    ...Object.fromEntries(Object.entries(savedEnv).filter(([key]) => !Object.hasOwn(generatedEnvValues, key))),
    ...generatedEnvValues
  };
  const envFileContents = serializeEnvFile(envValues);
  const portState = {
    version: SELF_HOST_BOOTSTRAP_VERSION,
    updatedAt: plan.generatedAt,
    mappingStatus: 'pending',
    verificationStatus: 'pending',
    portRoles: plan.network.portRoles,
    requiredPortBindings: plan.network.requiredPortBindings,
    requiredPortRanges: plan.network.requiredPortRanges
  };
  const ddnsState = {
    mode: plan.ddns.mode,
    provider: plan.ddns.provider,
    hostname: plan.ddns.hostname,
    status: plan.ddns.status,
    lastKnownPublicIp: null,
    lastSuccessfulUpdateAt: null
  };


  const portStateWrite = resolveDerivedStateWrite(runtimePaths.portStatePath, portState, ['portRoles', 'requiredPortBindings', 'requiredPortRanges']);
  const ddnsStateWrite = resolveDerivedStateWrite(runtimePaths.ddnsStatePath, ddnsState, ['mode', 'provider', 'hostname']);

  return function publishSelfHostedBootstrapArtifacts(stage = file => file) {
    ensureSelfHostedRuntimeDirectories({
      env,
      platform: options.platform,
      homedir: options.homedir
    });
    if (ddnsTokenFile) {
      writeDdnsTokenFile(stage(ddnsTokenFile), ddnsToken, {
        platform: options.platform,
        execFileSyncImpl: options.execFileSyncImpl,
        powershellCommand: options.powershellCommand
      });
    } else if (fs.existsSync(runtimePaths.ddnsTokenPath)) {
      fs.rmSync(stage(runtimePaths.ddnsTokenPath), { force: true });
    }
    writeSecretFile(stage(runtimePaths.envFilePath), envFileContents, options);
    if (adminBootstrapPasswordFile) {
      writeSecretFile(stage(adminBootstrapPasswordFile), `${adminBootstrapPassword}\n`, options);
    } else if (fs.existsSync(resolvedAdminBootstrapPasswordFile)) {
      fs.rmSync(stage(resolvedAdminBootstrapPasswordFile), { force: true });
    }
    fs.writeFileSync(stage(runtimePaths.bootstrapConfigPath), `${JSON.stringify(toPersistedBootstrapState(publishedPlan), null, 2)}\n`, 'utf8');
    for (const [filePath, stateWrite] of [
      [runtimePaths.ddnsStatePath, ddnsStateWrite],
      [runtimePaths.tlsStatePath, tlsStateWrite],
      [runtimePaths.portStatePath, portStateWrite]
    ]) {
      if (stateWrite.write) {
        fs.writeFileSync(stage(filePath), `${JSON.stringify(stateWrite.state, null, 2)}\n`, 'utf8');
      }
    }

    return {
      runtimePaths,
      envValues,
      plan: publishedPlan,
      ddnsState: ddnsStateWrite.state,
      tlsState: tlsStateWrite.state,
      portState: portStateWrite.state
    };
  };
}

export function writeSelfHostedBootstrapArtifacts(input = {}, options = {}) {
  return prepareSelfHostedBootstrapArtifacts(input, options)();
}
