import runtime from '../serverRuntime.js';
import { isSelfHostedMode, getSelfHostedRuntimePaths } from './selfHostedRuntimePaths.js';
import { saveTlsSelection, describeSelfHostTls, TlsSelectionRefusedError, servedTlsSelectionOwner } from './selfHosted/tlsSelection.js';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import { db } from './kyselyDb.js';
import { normalizeConfiguredWebOrigin } from './clientOrigin.js';
import { ENV_FILE_RELOAD_POLICY } from './envBootstrap.js';
import { clearFeatureCache, writeAppFeaturesWithinTransaction } from './appFeatures.js';
import {
  DEFAULT_SCREEN_SHARE_MAX_BITRATE_BPS,
  MAX_SCREEN_SHARE_MAX_BITRATE_BPS,
  MIN_SCREEN_SHARE_MAX_BITRATE_BPS
} from './socketHandlers/media/screenShareBitrateCapPolicy.js';
import { RATE_LIMIT_RUNTIME_CONFIG_SCHEMA } from './rateLimitPolicies.js';
import {
  DEFAULT_ROOM_ATTACHMENT_MAX_PLAINTEXT_BYTES,
  ROOM_ATTACHMENT_MAX_PLAINTEXT_BYTES_LIMIT,
  ROOM_ATTACHMENT_MIN_PLAINTEXT_BYTES
} from '../../shared/roomDtoContract.mjs';
import {
  DEFAULT_POSTGRES_POOL_MAX,
  MIN_POSTGRES_POOL_MAX
} from './postgresPoolPolicy.js';
import {
  getRuntimeTlsAllowedRoots,
  getRuntimeTlsPathExtension,
  isRuntimeTlsPathAllowed,
  TLS_ALLOWED_EXTENSIONS
} from './runtimeTlsPathPolicy.js';

const TLS_SETTING_KEYS = ['server.tls.certPath', 'server.tls.keyPath'];

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_TLS_CERT_PATH = path.resolve(__dirname, '..', 'certs', 'cert.pem');
const DEFAULT_TLS_KEY_PATH = path.resolve(__dirname, '..', 'certs', 'privkey.pem');
const DEFAULT_EMAIL_FROM = '"Speakeasy.im" <noreply@speakeasy.im>';
const DEFAULT_CUSTOM_EMOJI_MAX_COUNT = 100;
const MIN_CUSTOM_EMOJI_MAX_COUNT = 1;
const MAX_CUSTOM_EMOJI_MAX_COUNT = 5000;
const DEFAULT_CUSTOM_EMOJI_MAX_ASSET_SIZE_BYTES = 262144;
const MIN_CUSTOM_EMOJI_MAX_ASSET_SIZE_BYTES = 1024;
const MAX_CUSTOM_EMOJI_MAX_ASSET_SIZE_BYTES = 5 * 1024 * 1024;
const DEFAULT_LINK_PREVIEW_DNS_TIMEOUT_MS = 3000;
const MIN_LINK_PREVIEW_DNS_TIMEOUT_MS = 250;
const MAX_LINK_PREVIEW_DNS_TIMEOUT_MS = 20000;
const DEFAULT_LINK_PREVIEW_TOTAL_TIMEOUT_MS = 20000;
const MIN_LINK_PREVIEW_TOTAL_TIMEOUT_MS = 1000;
const MAX_LINK_PREVIEW_TOTAL_TIMEOUT_MS = 120000;
const DEFAULT_LINK_PREVIEW_RETRY_ATTEMPTS = 2;
const MIN_LINK_PREVIEW_RETRY_ATTEMPTS = 1;
const MAX_LINK_PREVIEW_RETRY_ATTEMPTS = 6;
const DEFAULT_LINK_PREVIEW_RETRY_DELAY_MS = 250;
const MIN_LINK_PREVIEW_RETRY_DELAY_MS = 0;
const MAX_LINK_PREVIEW_RETRY_DELAY_MS = 10000;
const DEFAULT_LINK_PREVIEW_SUCCESS_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_LINK_PREVIEW_SUCCESS_TTL_MS = 60 * 1000;
const MAX_LINK_PREVIEW_SUCCESS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_LINK_PREVIEW_FAILURE_TTL_MS = 60 * 60 * 1000;
const MIN_LINK_PREVIEW_FAILURE_TTL_MS = 30 * 1000;
const MAX_LINK_PREVIEW_FAILURE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LINK_PREVIEW_MAX_URLS_PER_MESSAGE = 3;
const MIN_LINK_PREVIEW_MAX_URLS_PER_MESSAGE = 1;
const MAX_LINK_PREVIEW_MAX_URLS_PER_MESSAGE = 20;
const DEFAULT_LINK_PREVIEW_MAX_URL_LENGTH = 2048;
const MIN_LINK_PREVIEW_MAX_URL_LENGTH = 256;
const MAX_LINK_PREVIEW_MAX_URL_LENGTH = 8192;
const DEFAULT_LINK_PREVIEW_BLOCKED_DOMAINS_CSV = '';
const DEFAULT_EMBED_FETCH_TIMEOUT_MS = 8000;
const MIN_EMBED_FETCH_TIMEOUT_MS = 1000;
const MAX_EMBED_FETCH_TIMEOUT_MS = 60000;
const DEFAULT_EMBED_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_EMBED_CACHE_TTL_MS = 60 * 1000;
const MAX_EMBED_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_EMBED_MAX_TITLE_LENGTH = 160;
const MIN_EMBED_MAX_TITLE_LENGTH = 32;
const MAX_EMBED_MAX_TITLE_LENGTH = 512;
const DEFAULT_EMBED_MAX_DESCRIPTION_LENGTH = 320;
const MIN_EMBED_MAX_DESCRIPTION_LENGTH = 64;
const MAX_EMBED_MAX_DESCRIPTION_LENGTH = 2000;
const DEFAULT_EMBED_MAX_SITE_NAME_LENGTH = 80;
const MIN_EMBED_MAX_SITE_NAME_LENGTH = 16;
const MAX_EMBED_MAX_SITE_NAME_LENGTH = 256;
const DEFAULT_EMBED_FETCH_USER_AGENT = 'SpeakeasyEmbedFetcher/1.0 (+https://speakeasy.im)';
const DEFAULT_SOCIAL_LOGIN_PROVIDERS_CSV = '';
const DEFAULT_SOCIAL_PROVIDER_CLIENT_ID = '';
const DEFAULT_SOCIAL_PROVIDER_CLIENT_SECRET = '';
const DEFAULT_SOCIAL_MICROSOFT_TENANT_ID = '';
export const DEFAULT_E2EE_ENCRYPTED_HISTORY_RETENTION_DAYS = 3650;
export const DEFAULT_CUSTOM_EMOJI_POLICY = Object.freeze({
  maxCount: DEFAULT_CUSTOM_EMOJI_MAX_COUNT,
  maxAssetSizeBytes: DEFAULT_CUSTOM_EMOJI_MAX_ASSET_SIZE_BYTES
});
const CACHE_DURATION_MS = 15000;
export const MUTABILITY_CLASS = Object.freeze({
  HOT_RELOAD: 'hot-reload',
  RECONNECT_REQUIRED: 'reconnect-required',
  RESTART_REQUIRED: 'restart-required'
});
const ENV_FILE_CHANGE_EFFECT = Object.freeze({
  RESTART_REQUIRED: 'restart-required',
  RERUN_SCRIPT_REQUIRED: 'rerun-script-required'
});

const STORAGE_KIND = Object.freeze({
  DB: 'runtime_configs',
  APP_FEATURE: 'app_features'
});

const RUNTIME_CONFIG_SCHEMA = Object.freeze({
  'server.tls.certPath': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.RESTART_REQUIRED,
    envKey: 'HTTPS_CERT_FULLCHAIN',
    defaultValue: DEFAULT_TLS_CERT_PATH,
    description: 'TLS certificate fullchain path used when internal TLS is enabled.'
  },
  'server.tls.keyPath': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.RESTART_REQUIRED,
    envKey: 'HTTPS_CERT_PRIVKEY',
    defaultValue: DEFAULT_TLS_KEY_PATH,
    description: 'TLS private key path used when internal TLS is enabled.'
  },
  'server.clientOrigin': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.RESTART_REQUIRED,
    envKey: 'CLIENT_ORIGIN',
    defaultValue: null,
    description: 'Primary browser/Electron client origin allowed by server CORS policy (requires server restart).'
  },
  'server.trustProxy': {
    type: 'boolean',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.RECONNECT_REQUIRED,
    envKey: 'TRUST_PROXY',
    envFallbackKeys: ['FASTIFY_TRUST_PROXY'],
    defaultValue: false,
    description: 'Trust x-forwarded-for when deriving websocket client IP addresses behind a reverse proxy. Applies to new connections after reconnect.'
  },
  'server.trustedProxyCidrs': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.RECONNECT_REQUIRED,
    envKey: 'TRUSTED_PROXY_CIDRS',
    defaultValue: '',
    description: 'Comma-separated immediate reverse-proxy CIDRs authorized to supply forwarded client addresses.'
  },
  'database.postgres.poolMax': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: DEFAULT_POSTGRES_POOL_MAX,
    min: MIN_POSTGRES_POOL_MAX,
    description: 'Maximum PostgreSQL client connections held by the server pool. Applies live to new pool acquisitions.'
  },
  'e2ee.encryptedHistoryRetentionDays': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'E2EE_ENCRYPTED_HISTORY_RETENTION_DAYS',
    defaultValue: DEFAULT_E2EE_ENCRYPTED_HISTORY_RETENTION_DAYS,
    min: 1,
    max: 3650,
    description: 'Days the server keeps encrypted room history, counted from when the server received it, delivered or not. Clients load room history from this copy, so messages older than this window stop loading for everyone.'
  },
  'telemetry.retentionDays': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: 30,
    min: 1,
    max: 365,
    description: 'Retention window, in days, for completed stream telemetry sessions.'
  },
  'audit.retentionDays': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: 14,
    min: 1,
    max: 365,
    description: 'Retention window, in days, for audit log rows.'
  },
  'smtp.host': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'SMTP_HOST',
    defaultValue: '',
    allowEmpty: true,
    description: 'SMTP host for outbound auth/verification mail delivery.',
    secretRefs: ['SMTP_USER', 'SMTP_PASS']
  },
  'smtp.port': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'SMTP_PORT',
    defaultValue: 587,
    min: 1,
    max: 65535,
    description: 'SMTP port for outbound auth/verification mail delivery.',
    secretRefs: ['SMTP_USER', 'SMTP_PASS']
  },
  'smtp.fromAddress': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'EMAIL_FROM',
    defaultValue: DEFAULT_EMAIL_FROM,
    description: 'From address used for transactional auth emails.'
  },
  'auth.requireEmailVerification': {
    type: 'boolean',
    storage: STORAGE_KIND.APP_FEATURE,
    appFeatureName: 'require_email_verification',
    mutability: MUTABILITY_CLASS.RESTART_REQUIRED,
    envKey: 'REQUIRE_EMAIL_VERIFICATION',
    defaultValue: true,
    description: 'Require users to verify email before account activation (restart required for full Better Auth policy sync).'
  },
  'auth.requireManualApproval': {
    type: 'boolean',
    storage: STORAGE_KIND.APP_FEATURE,
    appFeatureName: 'require_manual_approval',
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'REQUIRE_MANUAL_APPROVAL',
    defaultValue: false,
    description: 'Require manual admin approval after registration flow checks.'
  },
  'auth.twoFactor.verifyBackoffBaseDelayMs': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: 1000,
    min: 0,
    max: 60000,
    description: 'Base delay (ms) for the per-account two-factor verify quadratic backoff: delay = base * failures^2, capped by auth.twoFactor.verifyBackoffMaxDelayMs.'
  },
  'auth.twoFactor.verifyBackoffMaxDelayMs': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: 300000,
    min: 1000,
    max: 86400000,
    description: 'Maximum delay (ms) the two-factor verify quadratic backoff can reach for a single account, regardless of failure count.'
  },
  'auth.twoFactor.trustDeviceMaxAgeSec': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: 2592000,
    min: 3600,
    max: 31536000,
    description: 'How long (seconds) a "trust this device" cookie skips the two-factor challenge on sign-in. Applies live via auth-instance rebuild; shortening immediately invalidates already-issued over-age trust cookies (fail-closed).'
  },
  'auth.social.providersCsv': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: DEFAULT_SOCIAL_LOGIN_PROVIDERS_CSV,
    allowEmpty: true,
    description: 'Comma-separated provider allow-list (e.g. discord,google,apple,microsoft). Empty means auto-detect configured providers. Applies live; in-flight OAuth flows may need retry.'
  },
  'auth.social.discord.clientId': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: DEFAULT_SOCIAL_PROVIDER_CLIENT_ID,
    allowEmpty: true,
    description: 'Discord OAuth client id. Applies live; in-flight OAuth flows may need retry.'
  },
  'auth.social.discord.clientSecret': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    secret: true,
    defaultValue: DEFAULT_SOCIAL_PROVIDER_CLIENT_SECRET,
    allowEmpty: true,
    description: 'Discord OAuth client secret. Write-only: reads report presence, never the value.'
  },
  'auth.social.google.clientId': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: DEFAULT_SOCIAL_PROVIDER_CLIENT_ID,
    allowEmpty: true,
    description: 'Google OAuth client id. Applies live; in-flight OAuth flows may need retry.'
  },
  'auth.social.google.clientSecret': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    secret: true,
    defaultValue: DEFAULT_SOCIAL_PROVIDER_CLIENT_SECRET,
    allowEmpty: true,
    description: 'Google OAuth client secret. Write-only: reads report presence, never the value.'
  },
  'auth.social.apple.clientId': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: DEFAULT_SOCIAL_PROVIDER_CLIENT_ID,
    allowEmpty: true,
    description: 'Apple OAuth client id. Applies live; in-flight OAuth flows may need retry.'
  },
  'auth.social.apple.clientSecret': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    secret: true,
    defaultValue: DEFAULT_SOCIAL_PROVIDER_CLIENT_SECRET,
    allowEmpty: true,
    description: 'Apple OAuth client secret. Write-only: reads report presence, never the value.'
  },
  'auth.social.microsoft.clientId': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: DEFAULT_SOCIAL_PROVIDER_CLIENT_ID,
    allowEmpty: true,
    description: 'Microsoft OAuth client id. Applies live; in-flight OAuth flows may need retry.'
  },
  'auth.social.microsoft.clientSecret': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    secret: true,
    defaultValue: DEFAULT_SOCIAL_PROVIDER_CLIENT_SECRET,
    allowEmpty: true,
    description: 'Microsoft OAuth client secret. Write-only: reads report presence, never the value.'
  },
  'auth.social.microsoft.tenantId': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: DEFAULT_SOCIAL_MICROSOFT_TENANT_ID,
    allowEmpty: true,
    description: 'Optional Microsoft tenant id override. Applies live; in-flight OAuth flows may need retry.'
  },
  'chat.customEmoji.maxCount': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'CUSTOM_EMOJI_MAX_COUNT',
    defaultValue: DEFAULT_CUSTOM_EMOJI_MAX_COUNT,
    min: MIN_CUSTOM_EMOJI_MAX_COUNT,
    max: MAX_CUSTOM_EMOJI_MAX_COUNT,
    description: 'Maximum number of custom emoji assets allowed for this deployment.'
  },
  'chat.customEmoji.maxAssetSizeBytes': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'CUSTOM_EMOJI_MAX_SIZE_BYTES',
    defaultValue: DEFAULT_CUSTOM_EMOJI_MAX_ASSET_SIZE_BYTES,
    min: MIN_CUSTOM_EMOJI_MAX_ASSET_SIZE_BYTES,
    max: MAX_CUSTOM_EMOJI_MAX_ASSET_SIZE_BYTES,
    description: 'Maximum allowed size in bytes for each custom emoji asset.'
  },
  'uploads.storageQuotaBytes': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: 107374182400,
    min: 1048576,
    max: Number.MAX_SAFE_INTEGER,
    description: 'Maximum total bytes stored for uploads.'
  },
  'uploads.minFreeDiskBytes': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: 1073741824,
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
    description: 'Minimum disk space to preserve while receiving uploads.'
  },
  'chat.attachments.maxActiveBytesPerUser': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: 536870912,
    min: 1,
    max: Number.MAX_SAFE_INTEGER,
    description: 'Maximum active encrypted attachment bytes per user.'
  },
  'chat.attachments.maxActiveBytesPerRoom': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: 1073741824,
    min: 1,
    max: Number.MAX_SAFE_INTEGER,
    description: 'Maximum active encrypted attachment bytes per room.'
  },
  'chat.attachments.maxPlaintextBytes': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: DEFAULT_ROOM_ATTACHMENT_MAX_PLAINTEXT_BYTES,
    min: ROOM_ATTACHMENT_MIN_PLAINTEXT_BYTES,
    max: ROOM_ATTACHMENT_MAX_PLAINTEXT_BYTES_LIMIT,
    description: `Server-wide ceiling, in plaintext bytes, for a room attachment. Admin room creation rejects a per-room maxFileSize above this value. The maximum represents the attachment encryption format counter range.`
  },
  'chat.linkPreview.dnsTimeoutMs': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'LINK_PREVIEW_DNS_TIMEOUT',
    defaultValue: DEFAULT_LINK_PREVIEW_DNS_TIMEOUT_MS,
    min: MIN_LINK_PREVIEW_DNS_TIMEOUT_MS,
    max: MAX_LINK_PREVIEW_DNS_TIMEOUT_MS,
    description: 'DNS lookup timeout (ms) used by secure link preview resolution.'
  },
  'chat.linkPreview.totalRequestTimeoutMs': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'LINK_PREVIEW_TOTAL_TIMEOUT',
    defaultValue: DEFAULT_LINK_PREVIEW_TOTAL_TIMEOUT_MS,
    min: MIN_LINK_PREVIEW_TOTAL_TIMEOUT_MS,
    max: MAX_LINK_PREVIEW_TOTAL_TIMEOUT_MS,
    description: 'Total network timeout (ms) for link preview fetch operations.'
  },
  'chat.linkPreview.retryAttempts': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'LINK_PREVIEW_RETRY_ATTEMPTS',
    defaultValue: DEFAULT_LINK_PREVIEW_RETRY_ATTEMPTS,
    min: MIN_LINK_PREVIEW_RETRY_ATTEMPTS,
    max: MAX_LINK_PREVIEW_RETRY_ATTEMPTS,
    description: 'Retry attempts for transient link preview fetch failures.'
  },
  'chat.linkPreview.retryDelayMs': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'LINK_PREVIEW_RETRY_DELAY_MS',
    defaultValue: DEFAULT_LINK_PREVIEW_RETRY_DELAY_MS,
    min: MIN_LINK_PREVIEW_RETRY_DELAY_MS,
    max: MAX_LINK_PREVIEW_RETRY_DELAY_MS,
    description: 'Delay (ms) between retry attempts for link preview fetches.'
  },
  'chat.linkPreview.successTtlMs': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'LINK_PREVIEW_SUCCESS_TTL_MS',
    defaultValue: DEFAULT_LINK_PREVIEW_SUCCESS_TTL_MS,
    min: MIN_LINK_PREVIEW_SUCCESS_TTL_MS,
    max: MAX_LINK_PREVIEW_SUCCESS_TTL_MS,
    description: 'Cache TTL (ms) for successful link preview responses.'
  },
  'chat.linkPreview.failureTtlMs': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'LINK_PREVIEW_FAILURE_TTL_MS',
    defaultValue: DEFAULT_LINK_PREVIEW_FAILURE_TTL_MS,
    min: MIN_LINK_PREVIEW_FAILURE_TTL_MS,
    max: MAX_LINK_PREVIEW_FAILURE_TTL_MS,
    description: 'Cache TTL (ms) for failed link preview responses.'
  },
  'chat.linkPreview.maxUrlsPerMessage': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'LINK_PREVIEW_MAX_URLS_PER_MESSAGE',
    defaultValue: DEFAULT_LINK_PREVIEW_MAX_URLS_PER_MESSAGE,
    min: MIN_LINK_PREVIEW_MAX_URLS_PER_MESSAGE,
    max: MAX_LINK_PREVIEW_MAX_URLS_PER_MESSAGE,
    description: 'Maximum number of URLs extracted and previewed per chat message.'
  },
  'chat.linkPreview.maxUrlLength': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'LINK_PREVIEW_MAX_URL_LENGTH',
    defaultValue: DEFAULT_LINK_PREVIEW_MAX_URL_LENGTH,
    min: MIN_LINK_PREVIEW_MAX_URL_LENGTH,
    max: MAX_LINK_PREVIEW_MAX_URL_LENGTH,
    description: 'Maximum URL character length considered for preview extraction.'
  },
  'chat.linkPreview.blockedDomainsCsv': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'LINK_PREVIEW_BLOCKED_DOMAINS',
    defaultValue: DEFAULT_LINK_PREVIEW_BLOCKED_DOMAINS_CSV,
    allowEmpty: true,
    description: 'Comma-separated domain deny-list applied during link preview SSRF checks.'
  },
  'chat.embed.fetchTimeoutMs': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'EMBED_FETCH_TIMEOUT',
    defaultValue: DEFAULT_EMBED_FETCH_TIMEOUT_MS,
    min: MIN_EMBED_FETCH_TIMEOUT_MS,
    max: MAX_EMBED_FETCH_TIMEOUT_MS,
    description: 'Timeout (ms) for embed metadata fetch operations.'
  },
  'chat.embed.cacheTtlMs': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'EMBED_CACHE_TTL',
    defaultValue: DEFAULT_EMBED_CACHE_TTL_MS,
    min: MIN_EMBED_CACHE_TTL_MS,
    max: MAX_EMBED_CACHE_TTL_MS,
    description: 'In-memory cache TTL (ms) for embed metadata responses.'
  },
  'chat.embed.maxTitleLength': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'EMBED_MAX_TITLE_LENGTH',
    defaultValue: DEFAULT_EMBED_MAX_TITLE_LENGTH,
    min: MIN_EMBED_MAX_TITLE_LENGTH,
    max: MAX_EMBED_MAX_TITLE_LENGTH,
    description: 'Maximum length for embed preview titles after sanitization.'
  },
  'chat.embed.maxDescriptionLength': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'EMBED_MAX_DESCRIPTION_LENGTH',
    defaultValue: DEFAULT_EMBED_MAX_DESCRIPTION_LENGTH,
    min: MIN_EMBED_MAX_DESCRIPTION_LENGTH,
    max: MAX_EMBED_MAX_DESCRIPTION_LENGTH,
    description: 'Maximum length for embed preview descriptions after sanitization.'
  },
  'chat.embed.maxSiteNameLength': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'EMBED_MAX_SITE_NAME_LENGTH',
    defaultValue: DEFAULT_EMBED_MAX_SITE_NAME_LENGTH,
    min: MIN_EMBED_MAX_SITE_NAME_LENGTH,
    max: MAX_EMBED_MAX_SITE_NAME_LENGTH,
    description: 'Maximum length for embed provider/site display names.'
  },
  'chat.embed.fetchUserAgent': {
    type: 'string',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'EMBED_FETCH_USER_AGENT',
    defaultValue: DEFAULT_EMBED_FETCH_USER_AGENT,
    description: 'User-Agent header value used for outbound embed metadata fetches.'
  },
  'media.screenShare.maxBitrateBps': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    envKey: 'SCREEN_SHARE_MAX_BITRATE_BPS',
    defaultValue: DEFAULT_SCREEN_SHARE_MAX_BITRATE_BPS,
    min: MIN_SCREEN_SHARE_MAX_BITRATE_BPS,
    max: MAX_SCREEN_SHARE_MAX_BITRATE_BPS,
    description: 'Server-authoritative max screen share video bitrate cap (bps) applied when features.screenShareBitrateCap is enabled.'
  },
  'rateLimit.ws.screenShare.watch.maxConcurrentPerSocket': {
    type: 'number',
    storage: STORAGE_KIND.DB,
    mutability: MUTABILITY_CLASS.HOT_RELOAD,
    defaultValue: 100,
    min: 1,
    max: 10_000,
    description: 'Maximum concurrent screen-share watch sessions (ghost peers) allowed per client connection.'
  },
  ...RATE_LIMIT_RUNTIME_CONFIG_SCHEMA
});

const RUNTIME_CONFIG_SCHEMA_ENTRIES = Object.entries(RUNTIME_CONFIG_SCHEMA);
const RUNTIME_CONFIG_DB_KEYS = RUNTIME_CONFIG_SCHEMA_ENTRIES
  .filter(([, definition]) => definition.storage === STORAGE_KIND.DB)
  .map(([key]) => key);
const APP_FEATURE_RUNTIME_KEYS = Array.from(new Set(
  RUNTIME_CONFIG_SCHEMA_ENTRIES
    .filter(([, definition]) => definition.storage === STORAGE_KIND.APP_FEATURE && definition.appFeatureName)
    .map(([, definition]) => definition.appFeatureName)
));
function getDefinitionEnvKeys(definition) {
  const envKeys = [];

  if (typeof definition?.envKey === 'string' && definition.envKey.trim().length > 0) {
    envKeys.push(definition.envKey.trim());
  }

  if (Array.isArray(definition?.envFallbackKeys)) {
    definition.envFallbackKeys.forEach((envKey) => {
      if (typeof envKey !== 'string') {
        return;
      }
      const trimmed = envKey.trim();
      if (trimmed.length === 0 || envKeys.includes(trimmed)) {
        return;
      }
      envKeys.push(trimmed);
    });
  }

  return envKeys;
}

const MOVED_TO_ADMIN_ENV_CLASSIFICATION = Object.freeze(
  RUNTIME_CONFIG_SCHEMA_ENTRIES
    .flatMap(([runtimeKey, definition]) =>
      getDefinitionEnvKeys(definition).map((envKey) => ({
        envKey,
        runtimeKey,
        runtimeMutability: definition.mutability
      }))
    )
);
const RETAINED_IN_ENV_CLASSIFICATION = Object.freeze([
  {
    envKey: 'BETTER_AUTH_SECRET',
    reason: 'auth secret',
    accessPhase: 'mixed',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'SMTP_USER',
    reason: 'smtp credential username',
    accessPhase: 'runtime',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'SMTP_PASS',
    reason: 'smtp credential password',
    accessPhase: 'runtime',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'DATABASE_URL',
    reason: 'database credential bundle',
    accessPhase: 'mixed',
    scope: 'server-and-script',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'PGPASSWORD',
    reason: 'database credential',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  }
]);
const ENV_ONLY_CLASSIFICATION = Object.freeze([
  {
    envKey: 'DEBUG',
    reason: 'server debug namespace selection and diagnostic health authority',
    accessPhase: 'mixed',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'ENVIRONMENT',
    reason: 'server logging/environment mode in startup config',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'DOMAIN',
    reason: 'deployment hostname hint for cookie-domain normalization and server metadata',
    accessPhase: 'mixed',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'FASTIFY_LISTEN_PORT',
    reason: 'server listen address and Better Auth fallback URL bootstrap',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'SPEAKEASY_APP_ROOT',
    reason: 'self-host payload root used to retain upgrade snapshot obligations',
    accessPhase: 'mixed',
    scope: 'server-and-script',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  ...[
    'MEDIASOUP_WORKER_LOG_LEVEL',
    'MEDIASOUP_WORKER_LOG_TAGS',
    'MEDIASOUP_DISABLE_VIDEO_NACK'
  ].map((envKey) => ({
    envKey,
    reason: 'mediasoup worker log level, tags and video retransmission diagnostics',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  })),
  {
    envKey: 'ENABLE_FREEZE_TRACE_EVENTS',
    reason: 'freeze-trace diagnostics gate for mediasoup monitoring surfaces',
    accessPhase: 'mixed',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'SERVER_MEDIA_STATS_INTERVAL_MS',
    reason: 'server media-stats polling interval for monitoring handlers',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'DISABLE_SERVER_MEDIA_STATS',
    reason: 'server media-stats collection kill switch',
    accessPhase: 'runtime',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'ENABLE_SERVER_DIAGNOSTICS_CORRELATION',
    reason: 'high-resolution server diagnostics correlation sampler gate',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'DISABLE_SERVER_DIAGNOSTICS_SAMPLER',
    reason: 'server diagnostics sampler kill switch',
    accessPhase: 'runtime',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'SERVER_DIAGNOSTICS_CORRELATION_INTERVAL_MS',
    reason: 'server diagnostics correlation sampler interval',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'SERVER_DIAGNOSTICS_TRACE',
    reason: 'server diagnostics event-loop and sweep-duration trace log gate',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'DB_TYPE',
    reason: 'database backend selection for server startup and auth/migration bootstrap',
    accessPhase: 'mixed',
    scope: 'server-and-script',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'SQLITE_PATH',
    reason: 'SQLite database file path for server/auth/migration bootstrap',
    accessPhase: 'mixed',
    scope: 'server-and-script',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'MIGRATION_SNAPSHOT_DIR',
    reason: 'PostgreSQL pre-migration snapshot directory for migration bootstrap',
    accessPhase: 'mixed',
    scope: 'server-and-script',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'PG_CONNECTION_TIMEOUT_MS',
    reason: 'PostgreSQL client connection timeout tuning for server/auth/migration bootstrap',
    accessPhase: 'mixed',
    scope: 'server-and-script',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'PG_QUERY_TIMEOUT_MS',
    reason: 'PostgreSQL client query timeout tuning for server/auth/migration bootstrap',
    accessPhase: 'mixed',
    scope: 'server-and-script',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'USE_INTERNAL_TLS',
    reason: 'switches Fastify startup between internal HTTPS and plain HTTP',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'BETTER_AUTH_URL',
    reason: 'Better Auth base URL bootstrap',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'IPADDR',
    reason: 'fallback server origin construction for auth/websocket bootstrap',
    accessPhase: 'mixed',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'NODE_ENV',
    reason: 'startup/runtime production guards for cookies and SMTP TLS',
    accessPhase: 'mixed',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'ADMIN_USER',
    reason: 'bootstrap admin email behavior in auth and seed flows',
    accessPhase: 'mixed',
    scope: 'server-and-script',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'ADMIN_PASS',
    reason: 'seed-script bootstrap admin password generation',
    accessPhase: 'script-startup',
    scope: 'script',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RERUN_SCRIPT_REQUIRED
  },
  {
    envKey: 'ADMIN_CREDENTIALS_FILE',
    reason: 'seed-script output path for generated admin credentials',
    accessPhase: 'script-startup',
    scope: 'script',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RERUN_SCRIPT_REQUIRED
  },
  {
    envKey: 'SKIP_SEED_DATA',
    reason: 'seed-script startup guard',
    accessPhase: 'script-startup',
    scope: 'script',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RERUN_SCRIPT_REQUIRED
  },
  {
    envKey: 'SKIP_SQL_MIGRATIONS',
    reason: 'migration-script startup guard',
    accessPhase: 'script-startup',
    scope: 'script',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RERUN_SCRIPT_REQUIRED
  },
  {
    envKey: 'WS_AUTH_TIMEOUT_MS',
    reason: 'websocket authentication first-message timeout',
    accessPhase: 'runtime',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'DISABLE_SCREEN_SHARE_WATCHER_NOTIFICATIONS',
    reason: 'screen-share watcher lifecycle notifications on room instances',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'RUNTIME_TLS_PATH_ALLOWLIST',
    reason: 'runtime-config TLS path validation allow-list',
    accessPhase: 'runtime',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'WORKER_CERT_FULLCHAIN',
    reason: 'mediasoup worker DTLS certificate path in startup config',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'WORKER_CERT_PRIVKEY',
    reason: 'mediasoup worker DTLS private key path in startup config',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'MEDIASOUP_ANNOUNCED_IP',
    reason: 'mediasoup transport/webRTC announced address in startup config',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'MEDIASOUP_LISTEN_IP',
    reason: 'mediasoup transport listen IP in startup config',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'MEDIASOUP_WEBRTC_PORT',
    reason: 'mediasoup WebRTC server port in startup config',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'MEDIASOUP_MIN_PORT',
    reason: 'mediasoup transport port-range floor in startup config',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'MEDIASOUP_MAX_PORT',
    reason: 'mediasoup transport port-range ceiling in startup config',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'MEDIASOUP_NUM_WORKERS',
    reason: 'mediasoup worker pool size in startup config',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'MIGRATION_TRACE',
    reason: 'migration trace diagnostics gate for Kysely migration runs',
    accessPhase: 'mixed',
    scope: 'server-and-script',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  {
    envKey: 'SELFHOST_ROUTER_MAPPING_REQUEST_TIMEOUT_MS',
    reason: 'self-host router port-mapping request timeout',
    accessPhase: 'runtime',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  },
  ...[
    'DISABLE_ALL_HANDLERS',
    'DISABLE_ROOM_HANDLERS',
    'DISABLE_MEDIA_HANDLERS',
    'DISABLE_CHAT_HANDLERS',
    'DISABLE_CONNECTION_HANDLERS',
    'DISABLE_ADMIN_HANDLERS',
    'DISABLE_RECORDING_HANDLERS',
    'DISABLE_FILE_HANDLERS',
    'DISABLE_SCREEN_SHARE_HANDLERS',
    'DISABLE_TELEMETRY_HANDLERS',
    'DISABLE_MONITORING_HANDLERS',
    'DISABLE_SOUNDBOARD_HANDLERS',
    'DISABLE_FORUM_HANDLERS'
  ].map((envKey) => ({
    envKey,
    reason: 'handler-system category enablement is computed at module load',
    accessPhase: 'startup',
    scope: 'server',
    envFileChangeEffect: ENV_FILE_CHANGE_EFFECT.RESTART_REQUIRED
  }))
]);

const ENV_CLASSIFICATION = Object.freeze({
  reloadPolicy: ENV_FILE_RELOAD_POLICY,
  adminManaged: [
    ...MOVED_TO_ADMIN_ENV_CLASSIFICATION
  ],
  retainedInEnv: [...RETAINED_IN_ENV_CLASSIFICATION],
  envOnly: [...ENV_ONLY_CLASSIFICATION]
});

let snapshotCache = null;
let snapshotCacheExpiry = 0;
let snapshotCachePromise = null;
let snapshotCacheGeneration = 0;
servedTlsSelectionOwner.subscribe(clearRuntimeConfigCache);
const runtimeConfigListeners = new Set();

export class RuntimeConfigValidationError extends Error {
  constructor(errors) {
    super('Runtime configuration validation failed');
    this.name = 'RuntimeConfigValidationError';
    this.code = 'VALIDATION_ERROR';
    this.errors = Array.isArray(errors) ? errors : [];
  }
}

export class RuntimeConfigEnvOverrideError extends Error {
  constructor(key, envKey) {
    super('Runtime setting is controlled by an environment value');
    this.name = 'RuntimeConfigEnvOverrideError';
    this.code = 'ENV_OVERRIDE_ACTIVE';
    this.key = key;
    this.envKey = envKey;
  }
}

function isLikelyMissingTableError(error, tableName) {
  const message = String(error?.message || '').toLowerCase();
  return (
    (message.includes('no such table') && message.includes(tableName)) ||
    (message.includes('does not exist') && message.includes(tableName))
  );
}

function parseBoolean(value) {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') {
      return true;
    }
    if (normalized === 'false') {
      return false;
    }
  }
  return null;
}

function normalizeValueForWrite(definition, value, key) {
  if (definition.secret === true) {
    // Secret write contract: null clears, a non-empty string sets, omission leaves
    // unchanged. Empty strings are rejected as ambiguous (redacted reads are '').
    if (value === null) {
      return '';
    }
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new RuntimeConfigValidationError([
        { key, message: 'secret values must be a non-empty string, or null to clear' }
      ]);
    }
    return value.trim();
  }

  if (definition.type === 'string') {
    if (typeof value !== 'string') {
      throw new RuntimeConfigValidationError([
        { key, message: 'must be a string' }
      ]);
    }
    const trimmed = value.trim();
    if (trimmed.length === 0 && definition.allowEmpty !== true && !(isSelfHostedMode(process.env) && TLS_SETTING_KEYS.includes(key))) {
      throw new RuntimeConfigValidationError([
        { key, message: 'cannot be empty' }
      ]);
    }
    if (Array.isArray(definition.allowedValues) && definition.allowedValues.length > 0) {
      const normalized = trimmed.toLowerCase();
      const matched = definition.allowedValues.find((candidate) => String(candidate).toLowerCase() === normalized);
      if (!matched) {
        throw new RuntimeConfigValidationError([
          { key, message: `must be one of: ${definition.allowedValues.join(', ')}` }
        ]);
      }
      return String(matched);
    }
    if (key === 'server.clientOrigin') {
      try {
        return normalizeConfiguredWebOrigin(trimmed, key);
      } catch (error) {
        throw new RuntimeConfigValidationError([{ key, message: error.message }]);
      }
    }
    return trimmed;
  }

  if (definition.type === 'number') {
    if (typeof value !== 'number' || Number.isNaN(value) || !Number.isFinite(value)) {
      throw new RuntimeConfigValidationError([
        { key, message: 'must be a valid number' }
      ]);
    }
    const min = Number.isInteger(definition.min) ? definition.min : Number.MIN_SAFE_INTEGER;
    const max = Number.isInteger(definition.max) ? definition.max : Number.MAX_SAFE_INTEGER;
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new RuntimeConfigValidationError([
        { key, message: `must be an integer between ${min} and ${max}` }
      ]);
    }
    return value;
  }

  if (definition.type === 'boolean') {
    if (typeof value !== 'boolean') {
      throw new RuntimeConfigValidationError([
        { key, message: 'must be a boolean' }
      ]);
    }
    return value;
  }

  throw new RuntimeConfigValidationError([
    { key, message: 'unsupported runtime config type' }
  ]);
}

function parseStoredJsonValue(rawValue) {
  if (rawValue === undefined || rawValue === null) {
    return { hasValue: false, value: null };
  }
  if (typeof rawValue !== 'string') {
    return { hasValue: true, value: rawValue };
  }
  try {
    return { hasValue: true, value: JSON.parse(rawValue) };
  } catch (error) {
    // PostgreSQL json/jsonb decoders may already return plain strings.
    return { hasValue: true, value: rawValue };
  }
}

function isValueValidForDefinition(_key, definition, value) {
  if (definition.type === 'string') {
    if (typeof value !== 'string') {
      return false;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0 && definition.allowEmpty !== true) {
      return false;
    }
    if (Array.isArray(definition.allowedValues) && definition.allowedValues.length > 0) {
      const normalized = trimmed.toLowerCase();
      return definition.allowedValues.some((candidate) => String(candidate).toLowerCase() === normalized);
    }
    return true;
  }
  if (definition.type === 'number') {
    const min = Number.isInteger(definition.min) ? definition.min : Number.MIN_SAFE_INTEGER;
    const max = Number.isInteger(definition.max) ? definition.max : Number.MAX_SAFE_INTEGER;
    return Number.isInteger(value) && value >= min && value <= max;
  }
  if (definition.type === 'boolean') {
    return typeof value === 'boolean';
  }
  return false;
}

async function validateExternalConstraints(updates, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const errors = [];
  const validatedUpdates = { ...updates };
  const workspaceRoot = path.resolve(process.cwd());
  const allowedRoots = getRuntimeTlsAllowedRoots({ env, platform });

  for (const [key, value] of Object.entries(validatedUpdates)) {
    if ((key === 'server.tls.certPath' || key === 'server.tls.keyPath') && typeof value === 'string' && value.length > 0) {
      if (value.includes('\0')) {
        errors.push({ key, message: 'contains invalid path characters' });
        continue;
      }

      const resolvedPath = path.resolve(value);
      const realPathCandidate = await fs.promises.realpath(resolvedPath).catch(() => null);
      if (!realPathCandidate) {
        errors.push({ key, message: 'must reference a readable file path' });
        continue;
      }

      if (!path.isAbsolute(value)) {
        const relativePath = path.relative(workspaceRoot, realPathCandidate);
        if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
          errors.push({ key, message: 'relative TLS paths must stay within the server workspace' });
          continue;
        }
      }

      if (!isRuntimeTlsPathAllowed(realPathCandidate, { env, platform, allowedRoots })) {
        errors.push({ key, message: 'must be within an allowed TLS directory' });
        continue;
      }

      const extension = getRuntimeTlsPathExtension(realPathCandidate, { platform });
      if (!TLS_ALLOWED_EXTENSIONS.has(extension)) {
        errors.push({ key, message: 'must use a .pem, .crt, or .key file' });
        continue;
      }

      try {
        await fs.promises.access(realPathCandidate, fs.constants.R_OK);
        validatedUpdates[key] = realPathCandidate;
      } catch (_) {
        errors.push({ key, message: 'must reference a readable file path' });
      }
    }
  }

  if (errors.length > 0) {
    throw new RuntimeConfigValidationError(errors);
  }

  return validatedUpdates;
}

export async function resolveValidatedTlsPathForStartup(rawPath, configKey, options = {}) {
  const key = configKey === 'server.tls.keyPath' ? 'server.tls.keyPath' : 'server.tls.certPath';
  const validated = await validateExternalConstraints({ [key]: rawPath }, options);
  return validated[key];
}

function parseEnvValue(definition) {
  const envKeys = getDefinitionEnvKeys(definition);
  if (envKeys.length === 0) {
    return { hasValue: false, value: null };
  }

  for (const envKey of envKeys) {
    const rawValue = process.env[envKey];
    if (rawValue === undefined || rawValue === null || rawValue === '') {
      continue;
    }

    if (definition.type === 'string') {
      const trimmed = rawValue.trim();
      if (trimmed.length === 0 && definition.allowEmpty !== true) {
        continue;
      }
      if (Array.isArray(definition.allowedValues) && definition.allowedValues.length > 0) {
        const normalized = trimmed.toLowerCase();
        const matched = definition.allowedValues.find((candidate) => String(candidate).toLowerCase() === normalized);
        if (!matched) {
          continue;
        }
        return { hasValue: true, value: String(matched) };
      }
      return { hasValue: true, value: trimmed };
    }

    if (definition.type === 'number') {
      const parsed = Number.parseInt(rawValue, 10);
      const min = Number.isInteger(definition.min) ? definition.min : Number.MIN_SAFE_INTEGER;
      const max = Number.isInteger(definition.max) ? definition.max : Number.MAX_SAFE_INTEGER;
      if (Number.isInteger(parsed) && parsed >= min && parsed <= max) {
        return { hasValue: true, value: parsed };
      }
      continue;
    }

    if (definition.type === 'boolean') {
      const parsed = parseBoolean(rawValue);
      if (parsed !== null) {
        return { hasValue: true, value: parsed };
      }
      continue;
    }
  }

  return { hasValue: false, value: null };
}

async function readRuntimeConfigRows() {
  try {
    if (RUNTIME_CONFIG_DB_KEYS.length === 0) {
      return new Map();
    }

    const rows = await db()
      .selectFrom('runtime_configs')
      .select(['key', 'value_json', 'value_type', 'mutability_class', 'state'])
      .where('key', 'in', isSelfHostedMode(process.env) ? RUNTIME_CONFIG_DB_KEYS.filter(key => !TLS_SETTING_KEYS.includes(key)) : RUNTIME_CONFIG_DB_KEYS)
      .execute();

    const map = new Map();
    rows.forEach((row) => {
      if (row.state !== 'active' && row.state !== 'inactive') {
        throw new Error(`runtime_configs.state for ${row.key} must be active or inactive`);
      }
      map.set(row.key, row);
    });
    return map;
  } catch (error) {
    if (isLikelyMissingTableError(error, 'runtime_configs')) {
      return new Map();
    }
    throw error;
  }
}

async function readAppFeatureValues(featureNames = APP_FEATURE_RUNTIME_KEYS) {
  try {
    if (!Array.isArray(featureNames) || featureNames.length === 0) {
      return new Map();
    }

    const row = await db()
      .selectFrom('app_features')
      .select(['name', 'status'])
      .where('name', 'in', featureNames)
      .execute();

    const featureValues = new Map();
    row.forEach((featureRow) => {
      featureValues.set(featureRow.name, {
        hasValue: true,
        value: featureRow.status === 'ENABLED'
      });
    });

    return featureValues;
  } catch (error) {
    if (isLikelyMissingTableError(error, 'app_features')) {
      return new Map();
    }
    throw error;
  }
}

function cloneSnapshot(snapshot) {
  return {
    selfHostTls: snapshot.selfHostTls === null ? null : structuredClone(snapshot.selfHostTls),
    values: { ...snapshot.values },
    settings: snapshot.settings.map((setting) => ({ ...setting, inactive: setting.inactive === null ? null : { ...setting.inactive } })),
    envClassification: {
      reloadPolicy: { ...snapshot.envClassification.reloadPolicy },
      adminManaged: snapshot.envClassification.adminManaged.map((entry) => ({ ...entry })),
      retainedInEnv: snapshot.envClassification.retainedInEnv.map((entry) => ({ ...entry })),
      envOnly: snapshot.envClassification.envOnly.map((entry) => ({ ...entry }))
    }
  };
}

export function clearRuntimeConfigCache() {
  snapshotCacheGeneration += 1;
  snapshotCache = null;
  snapshotCacheExpiry = 0;
  snapshotCachePromise = null;
}

export function getRuntimeConfigSchema() {
  return RUNTIME_CONFIG_SCHEMA;
}

export function getRuntimeConfigEnvClassification() {
  return {
    reloadPolicy: { ...ENV_CLASSIFICATION.reloadPolicy },
    adminManaged: ENV_CLASSIFICATION.adminManaged.filter(entry => !isSelfHostedMode(process.env) || !['HTTPS_CERT_FULLCHAIN', 'HTTPS_CERT_PRIVKEY'].includes(entry.envKey)).map((entry) => ({ ...entry })),
    retainedInEnv: ENV_CLASSIFICATION.retainedInEnv.map((entry) => ({ ...entry })),
    envOnly: ENV_CLASSIFICATION.envOnly.map((entry) => ({ ...entry }))
  };
}

export function normalizeRuntimeConfigPatch(updates) {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    throw new RuntimeConfigValidationError([
      { key: '*', message: 'updates must be an object' }
    ]);
  }

  const keys = Object.keys(updates);
  if (keys.length === 0) {
    throw new RuntimeConfigValidationError([
      { key: '*', message: 'at least one key must be provided' }
    ]);
  }

  const normalizedEntries = [];
  const errors = [];
  for (const key of keys) {
    const definition = RUNTIME_CONFIG_SCHEMA[key];
    if (!definition) {
      errors.push({ key, message: 'unknown runtime config key' });
      continue;
    }

    try {
      const normalizedValue = normalizeValueForWrite(definition, updates[key], key);
      normalizedEntries.push([key, normalizedValue]);
    } catch (error) {
      if (error instanceof RuntimeConfigValidationError) {
        errors.push(...error.errors);
      } else {
        errors.push({ key, message: 'invalid runtime config value' });
      }
    }
  }

  if (errors.length > 0) {
    throw new RuntimeConfigValidationError(errors);
  }

  return Object.fromEntries(normalizedEntries);
}

function notifyRuntimeConfigListeners(changeEvent) {
  for (const listener of runtimeConfigListeners) {
    try {
      listener(changeEvent);
    } catch (error) {
      console.warn('runtimeConfig listener error:', error?.message || error);
    }
  }
}

export function subscribeRuntimeConfigChanges(listener) {
  if (typeof listener !== 'function') {
    throw new TypeError('listener must be a function');
  }
  runtimeConfigListeners.add(listener);
  return () => runtimeConfigListeners.delete(listener);
}

function hasFreshRuntimeConfigSnapshot() {
  return Boolean(snapshotCache && Date.now() < snapshotCacheExpiry);
}

async function buildRuntimeConfigSnapshot() {
  const [runtimeRows, appFeatureValues] = await Promise.all([
    readRuntimeConfigRows(),
    readAppFeatureValues()
  ]);
  const values = {};
  const settings = [];
  const selfHosted = isSelfHostedMode(process.env);

  for (const [key, definition] of RUNTIME_CONFIG_SCHEMA_ENTRIES) {
    if (selfHosted && TLS_SETTING_KEYS.includes(key)) {
      values[key] = key === 'server.tls.certPath' ? runtime.servedTlsSelection?.certificatePath ?? null : runtime.servedTlsSelection?.privateKeyPath ?? null;
      continue;
    }
    let source = 'default';
    let value = definition.defaultValue;
    let inactive = null;

    if (definition.storage === STORAGE_KIND.APP_FEATURE) {
      if (definition.appFeatureName) {
        const appFeatureValue = appFeatureValues.get(definition.appFeatureName) || { hasValue: false, value: null };
        const envFallback = parseEnvValue(definition);

        if (envFallback.hasValue) {
          value = envFallback.value;
          source = 'env';
        } else if (appFeatureValue.hasValue) {
          value = appFeatureValue.value;
          source = 'app_feature';
        } else {
          value = definition.defaultValue;
          source = 'default';
        }
      }
    } else {
      const row = runtimeRows.get(key);
      const stored = row ? parseStoredJsonValue(row.value_json) : { hasValue: false, value: null };
      const envFallback = parseEnvValue(definition);

      const storedValid = stored.hasValue && isValueValidForDefinition(key, definition, stored.value);
      if (row?.state === 'inactive') {
        inactive = { value: definition.secret === true ? '' : stored.value, hasValue: stored.hasValue, valid: storedValid };
      }
      if (row?.state === 'active' && storedValid) {
        value = stored.value;
        source = 'db';
      } else if (envFallback.hasValue) {
        value = envFallback.value;
        source = 'env';
      } else {
        value = definition.defaultValue;
        source = 'default';
      }
    }

    values[key] = value;
    const isSecret = definition.secret === true;
    settings.push({
      key,
      value: isSecret ? '' : value,
      secret: isSecret,
      hasValue: isSecret ? typeof value === 'string' && value.length > 0 : undefined,
      inactive,
      type: definition.type,
      mutability: definition.mutability,
      storage: definition.storage,
      source,
      envKey: definition.envKey || null,
      description: definition.description,
      editable: definition.storage === STORAGE_KIND.APP_FEATURE
        ? source !== 'env'
        : true,
      secretRefs: Array.isArray(definition.secretRefs) ? [...definition.secretRefs] : []
    });
  }

  const snapshot = {
    selfHostTls: selfHosted ? describeSelfHostTls({ runtimePaths: getSelfHostedRuntimePaths({ env: process.env }), nowMs: Date.now() }) : null,
    values,
    settings,
    envClassification: getRuntimeConfigEnvClassification()
  };

  return snapshot;
}

export async function getRuntimeConfigSnapshot() {
  if (hasFreshRuntimeConfigSnapshot()) {
    return cloneSnapshot(snapshotCache);
  }

  if (snapshotCachePromise) {
    return cloneSnapshot(await snapshotCachePromise);
  }

  const refreshGeneration = snapshotCacheGeneration;
  let refreshPromise;

  refreshPromise = (async () => {
    try {
      const snapshot = await buildRuntimeConfigSnapshot();
      if (snapshotCacheGeneration !== refreshGeneration) {
        return getRuntimeConfigSnapshot();
      }

      snapshotCache = snapshot;
      snapshotCacheExpiry = Date.now() + CACHE_DURATION_MS;
      return snapshot;
    } finally {
      if (snapshotCachePromise === refreshPromise) {
        snapshotCachePromise = null;
      }
    }
  })();

  snapshotCachePromise = refreshPromise;
  const snapshot = await refreshPromise;

  return cloneSnapshot(snapshot);
}

export async function getRuntimeConfigValue(key, fallbackValue = undefined) {
  const snapshot = await getRuntimeConfigSnapshot();
  if (Object.prototype.hasOwnProperty.call(snapshot.values, key)) {
    return snapshot.values[key];
  }
  return fallbackValue;
}

async function publishRuntimeConfigCommit(changedKeys, values) {
  const snapshot = await getRuntimeConfigSnapshot();

  const applySummary = {
    hotReload: [],
    reconnectRequired: [],
    restartRequired: []
  };

  for (const key of changedKeys) {
    const mutability = RUNTIME_CONFIG_SCHEMA[key].mutability;
    if (mutability === MUTABILITY_CLASS.HOT_RELOAD) {
      applySummary.hotReload.push(key);
    } else if (mutability === MUTABILITY_CLASS.RECONNECT_REQUIRED) {
      applySummary.reconnectRequired.push(key);
    } else if (mutability === MUTABILITY_CLASS.RESTART_REQUIRED) {
      applySummary.restartRequired.push(key);
    }
  }

  if (applySummary.reconnectRequired.length > 0) {
    console.debug('Runtime config updated; reconnect required for keys:', applySummary.reconnectRequired.join(', '));
  }
  if (applySummary.restartRequired.length > 0) {
    console.debug('Runtime config updated; server restart required for keys:', applySummary.restartRequired.join(', '));
  }

  notifyRuntimeConfigListeners({
    changedKeys,
    applySummary,
    values: { ...values }
  });

  return {
    changedKeys,
    applySummary,
    snapshot
  };
}

export async function updateRuntimeConfigValues(updates, { actorId = null } = {}) {
  const normalizedUpdates = normalizeRuntimeConfigPatch(updates);
  if (isSelfHostedMode(process.env) && TLS_SETTING_KEYS.some(key => Object.hasOwn(normalizedUpdates, key))) {
    const certificatePath = normalizedUpdates['server.tls.certPath'];
    const privateKeyPath = normalizedUpdates['server.tls.keyPath'];
    if (Object.keys(normalizedUpdates).length !== 2 || typeof certificatePath !== 'string' || typeof privateKeyPath !== 'string' || Boolean(certificatePath) !== Boolean(privateKeyPath)) {
      throw new RuntimeConfigValidationError([{ key: TLS_SETTING_KEYS[0], message: 'Save the certificate path and the private key path together, and nothing else in the same save.' }]);
    }
    try {
      await saveTlsSelection(getSelfHostedRuntimePaths({ env: process.env }), certificatePath ? { kind: 'custom', certificatePath, privateKeyPath } : { kind: 'managed' }, { env: process.env, platform: process.platform, nowMs: Date.now() });
    } catch (error) {
      if (error instanceof TlsSelectionRefusedError) throw new RuntimeConfigValidationError([{ key: TLS_SETTING_KEYS[0], message: error.message }]);
      throw error;
    }
    return publishRuntimeConfigCommit(TLS_SETTING_KEYS, normalizedUpdates);
  }
  const validatedUpdates = await validateExternalConstraints(normalizedUpdates);
  const changedKeys = Object.keys(validatedUpdates);
  for (const key of changedKeys) {
    const definition = RUNTIME_CONFIG_SCHEMA[key];
    if (definition.storage === STORAGE_KIND.APP_FEATURE && parseEnvValue(definition).hasValue) {
      throw new RuntimeConfigEnvOverrideError(key, definition.envKey);
    }
  }
  const runtimeKeys = changedKeys.filter((key) => RUNTIME_CONFIG_SCHEMA[key].storage === STORAGE_KIND.DB);
  const appFeatureKeys = changedKeys.filter((key) => RUNTIME_CONFIG_SCHEMA[key].storage === STORAGE_KIND.APP_FEATURE);

  const nowValue = new Date();
  const appFeatureUpdates = {};
  for (const key of appFeatureKeys) {
    appFeatureUpdates[RUNTIME_CONFIG_SCHEMA[key].appFeatureName] = validatedUpdates[key] === true;
  }

  try {
    await db().transaction().execute(async (trx) => {
      for (const key of runtimeKeys) {
        const definition = RUNTIME_CONFIG_SCHEMA[key];
        const value = validatedUpdates[key];

        await trx
          .insertInto('runtime_configs')
          .values({
            key,
            value_json: JSON.stringify(value),
            value_type: definition.type,
            mutability_class: definition.mutability,
            state: 'active',
            updated_by: actorId,
            updated_at: nowValue
          })
          .onConflict((oc) =>
            oc.column('key').doUpdateSet({
              value_json: JSON.stringify(value),
              value_type: definition.type,
              mutability_class: definition.mutability,
              state: 'active',
              updated_by: actorId,
              updated_at: nowValue
            })
          )
          .execute();
      }

      await writeAppFeaturesWithinTransaction(trx, appFeatureUpdates);
    });
  } finally {
    clearFeatureCache();
    clearRuntimeConfigCache();
  }

  return publishRuntimeConfigCommit(changedKeys, validatedUpdates);
}

export async function applyInactiveRuntimeConfigValues(keys, { actorId = null } = {}) {
  if (isSelfHostedMode(process.env) && Array.isArray(keys) && keys.some(key => TLS_SETTING_KEYS.includes(key))) throw new RuntimeConfigValidationError([{ key: TLS_SETTING_KEYS[0], message: 'In self-host mode the certificate is chosen in the TLS certificate card.' }]);
  const errors = [];
  if (!Array.isArray(keys) || keys.length === 0) {
    errors.push({ key: '*', message: 'keys must be a nonempty array' });
  } else {
    const seen = new Set();
    for (const key of keys) {
      if (typeof key !== 'string' || RUNTIME_CONFIG_SCHEMA[key]?.storage !== STORAGE_KIND.DB || seen.has(key)) {
        errors.push({ key, message: 'keys must be unique DB-storage schema keys' });
      }
      seen.add(key);
    }
  }
  if (errors.length > 0) {
    throw new RuntimeConfigValidationError(errors);
  }
  const rows = await db().selectFrom('runtime_configs').select(['key', 'value_json', 'state'])
    .where('key', 'in', keys).execute();
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const notInactive = keys.filter((key) => byKey.get(key)?.state !== 'inactive');
  if (notInactive.length > 0) {
    return { outcome: 'refused', reason: 'not-inactive', keys: notInactive };
  }
  const activatedValues = {};
  const invalidKeys = [];
  for (const key of keys) {
    const stored = parseStoredJsonValue(byKey.get(key).value_json);
    try {
      const normalizationInput = RUNTIME_CONFIG_SCHEMA[key].secret === true && stored.value === '' ? null : stored.value;
      const normalized = normalizeRuntimeConfigPatch({ [key]: normalizationInput });
      const validated = await validateExternalConstraints(normalized);
      if (!stored.hasValue || JSON.stringify(validated[key]) !== JSON.stringify(stored.value)) {
        invalidKeys.push(key);
      } else {
        activatedValues[key] = stored.value;
      }
    } catch (error) {
      if (!(error instanceof RuntimeConfigValidationError)) {
        throw error;
      }
      invalidKeys.push(key);
    }
  }
  if (invalidKeys.length > 0) {
    return { outcome: 'refused', reason: 'invalid-saved-value', keys: invalidKeys };
  }
  try {
    const trx = await db().startTransaction().execute();
    try {
      const result = await trx.updateTable('runtime_configs')
        .set({ state: 'active', updated_by: actorId, updated_at: new Date() })
        .where('key', 'in', keys).where('state', '=', 'inactive').executeTakeFirst();
      if (result.numUpdatedRows !== BigInt(keys.length)) {
        await trx.rollback().execute();
        const currentRows = await db().selectFrom('runtime_configs').select(['key', 'state'])
          .where('key', 'in', keys).execute();
        const current = new Map(currentRows.map((row) => [row.key, row.state]));
        return { outcome: 'refused', reason: 'changed-concurrently', keys: keys.filter((key) => current.get(key) !== 'inactive') };
      }
      await trx.commit().execute();
    } catch (error) {
      if (!trx.isRolledBack && !trx.isCommitted) {
        await trx.rollback().execute();
      }
      throw error;
    }
  } finally {
    clearFeatureCache();
    clearRuntimeConfigCache();
  }
  const result = await publishRuntimeConfigCommit(keys, activatedValues);
  return { outcome: 'applied', ...result };
}
