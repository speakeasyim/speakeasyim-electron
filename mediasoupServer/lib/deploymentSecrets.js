import { randomBytes } from 'node:crypto';

const BETTER_AUTH_SECRET_ERROR =
  'BETTER_AUTH_SECRET must be non-empty and must not use a shipped placeholder.';
const PLACEHOLDER_BETTER_AUTH_SECRETS = new Set([
  'change_me_generated',
  'you_need_a_random_auth_secret_here',
  'replace_with_strong_random_secret',
  'invalid!generate_with_setup_env'
]);

const POSTGRES_PROTOCOLS = new Set(['postgres:', 'postgresql:']);

const PLACEHOLDER_POSTGRES_PASSWORD_VALUES = new Set([
  'change_me',
  'password',
  'postgres_password',
  'replace_with_strong_db_password'
]);

function normalizeComparableValue(value) {
  if (typeof value !== 'string') {
    return '';
  }

  return value.trim();
}

function normalizeComparableKey(value) {
  return normalizeComparableValue(value).toLowerCase();
}

export function isProductionDeploymentEnvironment(env = process.env) {
  const nodeEnv = normalizeComparableKey(env?.NODE_ENV);
  const environment = normalizeComparableKey(env?.ENVIRONMENT);

  return nodeEnv === 'production' || environment === 'production';
}

export function isPlaceholderPostgresPassword(value) {
  const normalized = normalizeComparableKey(value);
  return normalized.length > 0 && PLACEHOLDER_POSTGRES_PASSWORD_VALUES.has(normalized);
}

export function generateBetterAuthSecret() {
  return randomBytes(32).toString('base64url');
}

export function getBetterAuthSecretValidationError(value) {
  if (typeof value !== 'string' || value.trim().length === 0 ||
      PLACEHOLDER_BETTER_AUTH_SECRETS.has(normalizeComparableKey(value))) {
    return BETTER_AUTH_SECRET_ERROR;
  }
  return null;
}

export function parseBetterAuthSecretsEnv(value) {
  if (!value) return null;
  const secrets = value.split(',').map(entry => {
    const trimmed = entry.trim();
    const separator = trimmed.indexOf(':');
    if (separator === -1) throw new Error('BETTER_AUTH_SECRETS entries require <version>:<secret>.');
    const version = Number.parseInt(trimmed.slice(0, separator), 10);
    if (!Number.isInteger(version) || version < 0) throw new Error('BETTER_AUTH_SECRETS has an invalid version.');
    const secret = trimmed.slice(separator + 1).trim();
    if (!secret) throw new Error('BETTER_AUTH_SECRETS has an empty value.');
    return { version, value: secret };
  });
  const versions = new Set();
  for (const secret of secrets) {
    const validatedVersion = Number.parseInt(String(secret.version), 10);
    if (!Number.isInteger(validatedVersion) || validatedVersion < 0 || String(validatedVersion) !== String(secret.version).trim()) {
      throw new Error('BETTER_AUTH_SECRETS has an invalid version.');
    }
    if (versions.has(secret.version)) throw new Error('BETTER_AUTH_SECRETS has a duplicate version.');
    versions.add(secret.version);
  }
  if (PLACEHOLDER_BETTER_AUTH_SECRETS.has(normalizeComparableKey(secrets[0].value))) {
    throw new Error('BETTER_AUTH_SECRETS current entry uses a shipped placeholder.');
  }
  return secrets;
}

function getBetterAuthConfigurationError(env) {
  if (env?.BETTER_AUTH_SECRETS) {
    try {
      parseBetterAuthSecretsEnv(env.BETTER_AUTH_SECRETS);
      return null;
    } catch (error) {
      return error.message;
    }
  }
  return getBetterAuthSecretValidationError(env?.BETTER_AUTH_SECRET);
}

export function getBetterAuthSecretFormatNotice(env = process.env) {
  const configurationError = getBetterAuthConfigurationError(env);
  if (configurationError) return null;
  const secrets = parseBetterAuthSecretsEnv(env.BETTER_AUTH_SECRETS);
  const value = secrets ? secrets[0].value : env.BETTER_AUTH_SECRET;
  const decoded = Buffer.from(value, 'base64url');
  const isHex = /^(?:[0-9a-f]{2}){32,}$/iu.test(value);
  if (!isHex && decoded.length >= 32 && decoded.toString('base64url') === value) return null;
  return 'Keep the configured Better Auth secret to preserve two-factor credentials.';
}

export function requireSecureBetterAuthSecret(env = process.env) {
  const configurationError = getBetterAuthConfigurationError(env);
  if (configurationError) {
    const error = new Error(`Insecure Better Auth configuration: ${configurationError}`);
    error.code = 'INSECURE_BETTER_AUTH_CONFIGURATION';
    throw error;
  }

  return env.BETTER_AUTH_SECRET;
}

export function getDatabaseUrlPassword(databaseUrl) {
  const normalizedUrl = normalizeComparableValue(databaseUrl);
  if (!normalizedUrl) {
    return '';
  }

  try {
    const parsedUrl = new URL(normalizedUrl);
    if (!POSTGRES_PROTOCOLS.has(parsedUrl.protocol)) {
      return '';
    }

    return normalizeComparableValue(decodeURIComponent(parsedUrl.password || ''));
  } catch {
    return '';
  }
}

export function getInsecureDeploymentSecretErrors(env = process.env) {
  const errors = [];
  const betterAuthError = getBetterAuthConfigurationError(env);

  if (betterAuthError) {
    errors.push(betterAuthError);
  }

  const configuredDbType = normalizeComparableKey(env?.DB_TYPE) || 'postgres';
  if (configuredDbType === 'sqlite') {
    return errors;
  }

  const pgPassword = normalizeComparableValue(env?.PGPASSWORD);
  if (pgPassword && isPlaceholderPostgresPassword(pgPassword)) {
    errors.push('PGPASSWORD still uses a shipped placeholder value.');
  }

  const databaseUrlPassword = getDatabaseUrlPassword(env?.DATABASE_URL);
  if (databaseUrlPassword && isPlaceholderPostgresPassword(databaseUrlPassword)) {
    errors.push('DATABASE_URL still embeds a shipped placeholder database password.');
  }

  return errors;
}

export function assertSecureDeploymentSecrets(env = process.env) {
  const errors = getInsecureDeploymentSecretErrors(env);
  if (errors.length === 0) {
    return;
  }

  const error = new Error(`Insecure deployment configuration:\n- ${errors.join('\n- ')}`);
  error.code = 'INSECURE_DEPLOYMENT_CONFIGURATION';
  throw error;
}
