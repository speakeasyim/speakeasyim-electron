import { AUTHENTICATED_INGRESS_RATE_LIMIT_POLICY_ID, DIRECTORY_READ_RATE_LIMIT_POLICY_ID, E2EE_DELIVERY_RATE_LIMIT_POLICY_ID, E2EE_IDENTITY_RATE_LIMIT_POLICY_ID } from '../../shared/rateLimitContract.mjs';

export function formatRetryWait(seconds) {
  return seconds === 1 ? '1 second' : `${seconds} seconds`;
}

export const RATE_LIMIT_SUBJECT = Object.freeze({
  IP: 'ip',
  USER: 'user',
  SOCKET: 'socket'
});

const MIN_RATE_LIMIT_REQUESTS = 1;
const MIN_RATE_LIMIT_WINDOW_MS = 1_000;
const MAX_RATE_LIMIT_WINDOW_MS = 24 * 60 * 60 * 1000;

export const RATE_LIMIT_POLICY_IDS = Object.freeze({
  HTTP_AUTH_FLOWS: 'http.auth.flows',
  HTTP_AUTH_CREDENTIAL: 'http.auth.credential',
  HTTP_AUTH_DELIVERY: 'http.auth.delivery',
  HTTP_WEBSOCKET_HANDSHAKE: 'http.websocket.handshake',
  HTTP_WEBSOCKET_ADMISSION: 'http.websocket.admission',
  HTTP_SOCIAL_PROVIDER_READ: 'http.socialProvider.read',
  HTTP_ASSET_READ: 'http.assets.read',
  HTTP_ASSET_WRITE: 'http.assets.write',
  HTTP_SOUNDBOARD_READ: 'http.soundboard.read',
  HTTP_SOUNDBOARD_WRITE: 'http.soundboard.write',
  WS_AUTHENTICATED_INGRESS: AUTHENTICATED_INGRESS_RATE_LIMIT_POLICY_ID,
  WS_DIRECTORY_READ: DIRECTORY_READ_RATE_LIMIT_POLICY_ID,
  WS_MEDIA_CONTROL: 'ws.media.control',
  WS_ADMIN_ROOM_WRITE: 'ws.admin.rooms.write',
  WS_TELEMETRY_WRITE: 'ws.telemetry.write',
  WS_MONITORING_CONTROL: 'ws.monitoring.control',
  WS_CHAT_READ: 'ws.chat.read',
  WS_CHAT_WRITE: 'ws.chat.write',
  WS_E2EE_DELIVERY: E2EE_DELIVERY_RATE_LIMIT_POLICY_ID,
  WS_E2EE_EPHEMERAL: 'ws.e2ee.ephemeral',
  WS_E2EE_DELIVERY_GAP_POLL: 'ws.e2ee.deliveryGapPoll',
  WS_E2EE_IDENTITY: E2EE_IDENTITY_RATE_LIMIT_POLICY_ID,
  WS_E2EE_ACCOUNT_REAUTH: 'ws.e2ee.accountReauth',
  WS_E2EE_RECOVERY: 'ws.e2ee.recovery',
  WS_E2EE_RECOVERY_READ: 'ws.e2ee.recovery.read',
  WS_E2EE_RECOVERY_HISTORY: 'ws.e2ee.recovery.history',
  WS_ROOM_CONTROL: 'ws.room.control',
  WS_CALL_CONTROL: 'ws.call.control',
  WS_FORUM_READ: 'ws.forum.read',
  WS_FORUM_WRITE: 'ws.forum.write',
  WS_FILE_UPLOAD: 'ws.file.upload',
  WS_SOUNDBOARD_CONTROL: 'ws.soundboard.control',
  WS_PING: 'ws.ping'
});

function createPolicy({
  id,
  runtimeKeyPrefix,
  subject,
  maxConfigurableRequests,
  minConfigurableWindowMs,
  description
}) {
  if (!Number.isSafeInteger(maxConfigurableRequests) || maxConfigurableRequests < MIN_RATE_LIMIT_REQUESTS) {
    throw new TypeError(`Rate-limit policy ${id} requires a positive safe-integer request ceiling`);
  }
  if (
    !Number.isSafeInteger(minConfigurableWindowMs)
    || minConfigurableWindowMs < MIN_RATE_LIMIT_WINDOW_MS
    || minConfigurableWindowMs > MAX_RATE_LIMIT_WINDOW_MS
  ) {
    throw new TypeError(`Rate-limit policy ${id} requires a safe window floor inside the supported interval`);
  }
  return Object.freeze({
    id,
    runtimeKeyPrefix,
    subject,
    maxConfigurableRequests,
    minConfigurableWindowMs,
    description,
    maxRequestsKey: `${runtimeKeyPrefix}.maxRequests`,
    windowMsKey: `${runtimeKeyPrefix}.windowMs`
  });
}

export const RATE_LIMIT_POLICY_DEFINITIONS = Object.freeze({
  [RATE_LIMIT_POLICY_IDS.HTTP_AUTH_FLOWS]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.HTTP_AUTH_FLOWS,
    runtimeKeyPrefix: 'rateLimit.http.auth.flows',
    subject: RATE_LIMIT_SUBJECT.IP,
    maxConfigurableRequests: 30,
    minConfigurableWindowMs: 60000,
    description: 'HTTP auth and social flow requests per client IP.'
  }),
  [RATE_LIMIT_POLICY_IDS.HTTP_AUTH_CREDENTIAL]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.HTTP_AUTH_CREDENTIAL,
    runtimeKeyPrefix: 'rateLimit.http.auth.credential',
    subject: RATE_LIMIT_SUBJECT.IP,
    maxConfigurableRequests: 20,
    minConfigurableWindowMs: 60000,
    description: 'Credential and verification attempts per client IP.'
  }),
  [RATE_LIMIT_POLICY_IDS.HTTP_AUTH_DELIVERY]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.HTTP_AUTH_DELIVERY,
    runtimeKeyPrefix: 'rateLimit.http.auth.delivery',
    subject: RATE_LIMIT_SUBJECT.IP,
    maxConfigurableRequests: 3,
    minConfigurableWindowMs: 60000,
    description: 'Authentication email and OTP sends per client IP.'
  }),
  [RATE_LIMIT_POLICY_IDS.HTTP_WEBSOCKET_HANDSHAKE]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.HTTP_WEBSOCKET_HANDSHAKE,
    runtimeKeyPrefix: 'rateLimit.http.websocket.handshake',
    subject: RATE_LIMIT_SUBJECT.IP,
    maxConfigurableRequests: 20,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket handshake requests per client IP.'
  }),
  [RATE_LIMIT_POLICY_IDS.HTTP_WEBSOCKET_ADMISSION]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.HTTP_WEBSOCKET_ADMISSION,
    runtimeKeyPrefix: 'rateLimit.http.websocket.admission',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 60,
    minConfigurableWindowMs: 60000,
    description: 'Authenticated WebSocket admission ticket requests per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.HTTP_SOCIAL_PROVIDER_READ]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.HTTP_SOCIAL_PROVIDER_READ,
    runtimeKeyPrefix: 'rateLimit.http.socialProvider.read',
    subject: RATE_LIMIT_SUBJECT.IP,
    maxConfigurableRequests: 600,
    minConfigurableWindowMs: 60000,
    description: 'Social provider metadata requests per client IP.'
  }),
  [RATE_LIMIT_POLICY_IDS.HTTP_ASSET_READ]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.HTTP_ASSET_READ,
    runtimeKeyPrefix: 'rateLimit.http.assets.read',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 600,
    minConfigurableWindowMs: 60000,
    description: 'Authenticated asset-read requests per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.HTTP_ASSET_WRITE]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.HTTP_ASSET_WRITE,
    runtimeKeyPrefix: 'rateLimit.http.assets.write',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 60,
    minConfigurableWindowMs: 60000,
    description: 'Authenticated asset-write requests per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.HTTP_SOUNDBOARD_READ]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.HTTP_SOUNDBOARD_READ,
    runtimeKeyPrefix: 'rateLimit.http.soundboard.read',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 120,
    minConfigurableWindowMs: 60000,
    description: 'Authenticated soundboard-read requests per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.HTTP_SOUNDBOARD_WRITE]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.HTTP_SOUNDBOARD_WRITE,
    runtimeKeyPrefix: 'rateLimit.http.soundboard.write',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 30,
    minConfigurableWindowMs: 60000,
    description: 'Authenticated soundboard-write requests per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_AUTHENTICATED_INGRESS]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_AUTHENTICATED_INGRESS,
    runtimeKeyPrefix: 'rateLimit.ws.authenticated.ingress',
    subject: RATE_LIMIT_SUBJECT.SOCKET,
    maxConfigurableRequests: 1200,
    minConfigurableWindowMs: 60000,
    description: 'Authenticated WebSocket JSON frames per connection.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_DIRECTORY_READ]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_DIRECTORY_READ,
    runtimeKeyPrefix: 'rateLimit.ws.directory.read',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 120,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket directory-style reads per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_MEDIA_CONTROL,
    runtimeKeyPrefix: 'rateLimit.ws.media.control',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 240,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket media control operations per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_ADMIN_ROOM_WRITE]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_ADMIN_ROOM_WRITE,
    runtimeKeyPrefix: 'rateLimit.ws.admin.rooms.write',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 30,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket admin room mutations per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_TELEMETRY_WRITE]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_TELEMETRY_WRITE,
    runtimeKeyPrefix: 'rateLimit.ws.telemetry.write',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 240,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket telemetry writes per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_MONITORING_CONTROL]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_MONITORING_CONTROL,
    runtimeKeyPrefix: 'rateLimit.ws.monitoring.control',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 120,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket monitoring subscription controls per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_CHAT_READ]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_CHAT_READ,
    runtimeKeyPrefix: 'rateLimit.ws.chat.read',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 120,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket chat permission reads per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_CHAT_WRITE]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_CHAT_WRITE,
    runtimeKeyPrefix: 'rateLimit.ws.chat.write',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 120,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket chat mutations per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_E2EE_DELIVERY]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_E2EE_DELIVERY,
    runtimeKeyPrefix: 'rateLimit.ws.e2ee.delivery',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 600,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket E2EE delivery operations per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_E2EE_EPHEMERAL]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_E2EE_EPHEMERAL,
    runtimeKeyPrefix: 'rateLimit.ws.e2ee.ephemeral',
    subject: RATE_LIMIT_SUBJECT.SOCKET,
    maxConfigurableRequests: 1200,
    minConfigurableWindowMs: 60000,
    description: 'Encrypted typing and other ephemeral room events per connection.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_E2EE_DELIVERY_GAP_POLL]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_E2EE_DELIVERY_GAP_POLL,
    runtimeKeyPrefix: 'rateLimit.ws.e2ee.deliveryGapPoll',
    subject: RATE_LIMIT_SUBJECT.SOCKET,
    maxConfigurableRequests: 1200,
    minConfigurableWindowMs: 60000,
    description: 'Delivery-gap high-water-mark reads per connection.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_E2EE_IDENTITY]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_E2EE_IDENTITY,
    runtimeKeyPrefix: 'rateLimit.ws.e2ee.identity',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 120,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket E2EE device identity operations per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_E2EE_ACCOUNT_REAUTH]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_E2EE_ACCOUNT_REAUTH,
    runtimeKeyPrefix: 'rateLimit.ws.e2ee.accountReauth',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 5,
    minConfigurableWindowMs: 900000,
    description: 'WebSocket E2EE account password reauthentication attempts per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_E2EE_RECOVERY]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_E2EE_RECOVERY,
    runtimeKeyPrefix: 'rateLimit.ws.e2ee.recovery',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 30,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket E2EE recovery operations per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_E2EE_RECOVERY_READ]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_E2EE_RECOVERY_READ,
    runtimeKeyPrefix: 'rateLimit.ws.e2ee.recovery.read',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 240,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket E2EE recovery metadata reads per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_E2EE_RECOVERY_HISTORY]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_E2EE_RECOVERY_HISTORY,
    runtimeKeyPrefix: 'rateLimit.ws.e2ee.recovery.history',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 600,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket E2EE recovery history backup operations per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_ROOM_CONTROL]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_ROOM_CONTROL,
    runtimeKeyPrefix: 'rateLimit.ws.room.control',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 120,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket room lifecycle and membership operations per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_CALL_CONTROL]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_CALL_CONTROL,
    runtimeKeyPrefix: 'rateLimit.ws.call.control',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 120,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket conversation call operations per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_FORUM_READ]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_FORUM_READ,
    runtimeKeyPrefix: 'rateLimit.ws.forum.read',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 120,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket forum reads per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_FORUM_WRITE,
    runtimeKeyPrefix: 'rateLimit.ws.forum.write',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 60,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket forum mutations per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_FILE_UPLOAD]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_FILE_UPLOAD,
    runtimeKeyPrefix: 'rateLimit.ws.file.upload',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 30,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket file upload initializations per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_SOUNDBOARD_CONTROL]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_SOUNDBOARD_CONTROL,
    runtimeKeyPrefix: 'rateLimit.ws.soundboard.control',
    subject: RATE_LIMIT_SUBJECT.USER,
    maxConfigurableRequests: 120,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket soundboard operations per user.'
  }),
  [RATE_LIMIT_POLICY_IDS.WS_PING]: createPolicy({
    id: RATE_LIMIT_POLICY_IDS.WS_PING,
    runtimeKeyPrefix: 'rateLimit.ws.ping',
    subject: RATE_LIMIT_SUBJECT.SOCKET,
    maxConfigurableRequests: 600,
    minConfigurableWindowMs: 60000,
    description: 'WebSocket liveness pings per connection.'
  })
});

function createRuntimeConfigEntry(policy, fieldName) {
  const isMaxField = fieldName === 'maxRequests';
  const key = isMaxField ? policy.maxRequestsKey : policy.windowMsKey;
  const descriptionSuffix = isMaxField
    ? 'Maximum requests allowed inside each rate-limit window.'
    : 'Window size in milliseconds for this rate-limit policy.';

  return [
    key,
    {
      type: 'number',
      storage: 'runtime_configs',
      mutability: 'hot-reload',
      min: isMaxField ? MIN_RATE_LIMIT_REQUESTS : policy.minConfigurableWindowMs,
      max: isMaxField ? policy.maxConfigurableRequests : MAX_RATE_LIMIT_WINDOW_MS,
      description: `${policy.description} ${descriptionSuffix}`
    }
  ];
}

export const RATE_LIMIT_RUNTIME_CONFIG_SCHEMA = Object.freeze(
  Object.fromEntries(
    Object.values(RATE_LIMIT_POLICY_DEFINITIONS).flatMap((policy) => [
      createRuntimeConfigEntry(policy, 'maxRequests'),
      createRuntimeConfigEntry(policy, 'windowMs')
    ])
  )
);

export function getRateLimitPolicyDefinition(policyId) {
  const definition = RATE_LIMIT_POLICY_DEFINITIONS[policyId];
  if (!definition) {
    throw new Error(`Unknown rate-limit policy: ${policyId}`);
  }
  return definition;
}

export function listRateLimitPolicyDefinitions() {
  return Object.values(RATE_LIMIT_POLICY_DEFINITIONS);
}

const AUTH_DELIVERY_PATHS = new Set([
  '/request-password-reset',
  '/send-verification-email',
  '/email-otp/send-verification-otp',
  '/email-otp/request-password-reset',
  '/two-factor/send-otp'
]);

const AUTH_CREDENTIAL_PREFIXES = Object.freeze([
  '/sign-in',
  '/sign-up',
  '/change-password',
  '/change-email',
  '/two-factor/verify-',
  '/two-factor/enable',
  '/two-factor/disable',
  '/email-otp/verify-',
  '/email-otp/sign-in',
  '/verify-email'
]);

export function classifyBetterAuthRateLimitPolicy(pathname, method) {
  if (String(method || '').toUpperCase() !== 'POST') {
    return null;
  }
  const normalizedPath = String(pathname || '').replace(/^\/api\/auth/u, '');
  if (AUTH_DELIVERY_PATHS.has(normalizedPath) || normalizedPath.startsWith('/forget-password')) {
    return RATE_LIMIT_POLICY_IDS.HTTP_AUTH_DELIVERY;
  }
  if (AUTH_CREDENTIAL_PREFIXES.some((prefix) => normalizedPath.startsWith(prefix))) {
    return RATE_LIMIT_POLICY_IDS.HTTP_AUTH_CREDENTIAL;
  }
  return null;
}
