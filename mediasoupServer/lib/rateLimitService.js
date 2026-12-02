import { RATE_LIMIT_EXCEEDED_CODE } from '../../shared/rateLimitContract.mjs';
import { SocketClientError } from './SocketClientError.js';
import { parseBetterAuthId, parsePeerId } from '../../shared/idFamilyContract.mjs';
import { getRuntimeConfigSnapshot } from './runtimeConfig.js';
import {
  RATE_LIMIT_POLICY_IDS,
  RATE_LIMIT_SUBJECT,
  formatRetryWait,
  getRateLimitPolicyDefinition
} from './rateLimitPolicies.js';
import { userIdToPeerIds } from './mediasoup/peerManager.js';
import { resolveHttpClientIp } from './httpClientIp.js';
import crypto from 'node:crypto';
import { sql } from 'kysely';
import { db } from './kyselyDb.js';
import { requireSecureBetterAuthSecret } from './deploymentSecrets.js';

const rateLimitBuckets = new Map();
const BUCKET_SWEEP_INTERVAL_MS = 60_000;
let lastBucketSweepAt = 0;
const SHARED_ADMISSION_POLICIES = new Set([
  'http.auth.flows',
  'http.auth.credential',
  'http.auth.delivery',
  'http.websocket.handshake',
  'http.websocket.admission',
  'ws.telemetry.write',
  'ws.file.upload',
  'ws.e2ee.accountReauth'
]);
const SOCKET_RESERVED_USER_POLICIES = new Map([
  [RATE_LIMIT_POLICY_IDS.WS_E2EE_DELIVERY, 30]
]);

function normalizeSubjectKey(subjectKey) {
  if (typeof subjectKey !== 'string' || !subjectKey || subjectKey.trim() !== subjectKey) {
    throw new TypeError('Rate-limit subject key must be an exact nonempty string');
  }
  return subjectKey;
}

function sweepExpiredBuckets(now) {
  if (now - lastBucketSweepAt < BUCKET_SWEEP_INTERVAL_MS) {
    return;
  }

  lastBucketSweepAt = now;
  for (const [bucketKey, bucket] of rateLimitBuckets) {
    if (!bucket || bucket.expiresAt <= now) {
      rateLimitBuckets.delete(bucketKey);
    }
  }
}

async function resolveRateLimitPolicy(policyId) {
  const definition = getRateLimitPolicyDefinition(policyId);
  const snapshot = await getRuntimeConfigSnapshot();
  const settingsByKey = new Map(
    Array.isArray(snapshot.settings)
      ? snapshot.settings.map((setting) => [setting.key, setting])
      : []
  );
  const maxRequestsSetting = settingsByKey.get(definition.maxRequestsKey);
  const windowMsSetting = settingsByKey.get(definition.windowMsKey);

  if (maxRequestsSetting?.source !== 'db' || windowMsSetting?.source !== 'db') {
    throw new Error(
      `Rate-limit policy "${policyId}" is not seeded in runtime_configs`
    );
  }

  const maxRequests = Number(maxRequestsSetting.value);
  const windowMs = Number(windowMsSetting.value);

  if (!Number.isInteger(maxRequests) || maxRequests < 1) {
    throw new Error(`Rate-limit policy "${policyId}" has an invalid maxRequests value`);
  }

  if (!Number.isInteger(windowMs) || windowMs < 1_000) {
    throw new Error(`Rate-limit policy "${policyId}" has an invalid windowMs value`);
  }

  return {
    ...definition,
    maxRequests,
    windowMs
  };
}

async function resolveHttpSubjectKey(policy, request) {
  if (policy.subject === RATE_LIMIT_SUBJECT.USER) {
    const userId = parseBetterAuthId(request?.user?.id);
    if (!userId) {
      throw new Error(`HTTP rate-limit policy "${policy.id}" requires canonical request.user.id`);
    }
    return userId;
  }

  if (policy.subject === RATE_LIMIT_SUBJECT.IP) {
    return resolveHttpClientIp(request);
  }

  if (policy.subject === RATE_LIMIT_SUBJECT.SOCKET) {
    throw new Error(`HTTP rate-limit policy "${policy.id}" cannot use socket subject`);
  }

  throw new Error(`Rate-limit policy "${policy.id}" has unsupported subject "${policy.subject}"`);
}

function resolveWebSocketSubjectKey(policy, socket, context) {
  if (policy.subject === RATE_LIMIT_SUBJECT.USER) {
    const userId = parseBetterAuthId(context?.user?.id);
    if (!userId) {
      throw new Error(`WebSocket rate-limit policy "${policy.id}" requires canonical context.user.id`);
    }
    return userId;
  }

  if (policy.subject === RATE_LIMIT_SUBJECT.IP) {
    const ipAddress = String(socket?.ipAddress ?? '').trim();
    if (!ipAddress) {
      throw new Error(`WebSocket rate-limit policy "${policy.id}" requires canonical socket.ipAddress`);
    }
    return ipAddress;
  }

  if (policy.subject === RATE_LIMIT_SUBJECT.SOCKET) {
    const socketId = parsePeerId(socket?.id);
    if (!socketId) {
      throw new Error(`WebSocket rate-limit policy "${policy.id}" requires canonical socket.id`);
    }
    return socketId;
  }

  throw new Error(`Rate-limit policy "${policy.id}" has unsupported subject "${policy.subject}"`);
}

function buildBucketKey(policyId, subjectKey, windowMs, now) {
  const bucketIndex = Math.floor(now / windowMs);
  return `${policyId}:${subjectKey}:${bucketIndex}`;
}

function buildRateLimitResult(policy, subjectKey, count, now) {
  const bucketStart = Math.floor(now / policy.windowMs) * policy.windowMs;
  const resetAt = bucketStart + policy.windowMs;
  const retryAfterMs = Math.max(resetAt - now, 0);
  const allowed = count <= policy.maxRequests;

  return {
    allowed,
    policyId: policy.id,
    subject: policy.subject,
    subjectKey,
    maxRequests: policy.maxRequests,
    windowMs: policy.windowMs,
    count,
    remaining: allowed ? Math.max(policy.maxRequests - count, 0) : 0,
    retryAfterMs,
    resetAt
  };
}

async function consumeRateLimit(policyId, subjectKey, { now = Date.now() } = {}) {
  const normalizedSubjectKey = normalizeSubjectKey(subjectKey);
  if (!normalizedSubjectKey) {
    throw new Error(`Missing subject key for rate-limit policy: ${policyId}`);
  }

  const policy = await resolveRateLimitPolicy(policyId);
  if (SHARED_ADMISSION_POLICIES.has(policy.id)) {
    const bucketStartMs = Math.floor(now / policy.windowMs) * policy.windowMs;
    const bucketStart = new Date(bucketStartMs);
    const resetAt = bucketStartMs + policy.windowMs;
    const subjectKeyHash = crypto.createHmac('sha256', requireSecureBetterAuthSecret())
      .update(normalizedSubjectKey)
      .digest('hex');
    if (now - lastBucketSweepAt >= BUCKET_SWEEP_INTERVAL_MS) {
      await db().deleteFrom('rate_limit_admission_buckets').where('expires_at', '<=', new Date(now)).execute();
      lastBucketSweepAt = now;
    }
    const row = await db().insertInto('rate_limit_admission_buckets').values({
      policy_id: policy.id,
      subject_key_hash: subjectKeyHash,
      bucket_start: bucketStart,
      count: 1,
      expires_at: new Date(resetAt)
    }).onConflict((conflict) => conflict
      .columns(['policy_id', 'subject_key_hash', 'bucket_start'])
      .doUpdateSet({ count: sql`rate_limit_admission_buckets.count + 1` }))
      .returning('count')
      .executeTakeFirstOrThrow();
    return buildRateLimitResult(policy, normalizedSubjectKey, Number(row.count), now);
  }
  sweepExpiredBuckets(now);

  const bucketKey = buildBucketKey(policy.id, normalizedSubjectKey, policy.windowMs, now);
  const existingBucket = rateLimitBuckets.get(bucketKey);
  const nextCount = (existingBucket?.count || 0) + 1;
  const result = buildRateLimitResult(policy, normalizedSubjectKey, nextCount, now);

  rateLimitBuckets.set(bucketKey, {
    count: nextCount,
    expiresAt: result.resetAt
  });

  return result;
}

export function consumeSocketReservedUserRateLimit(policy, userId, socketId, connectedSocketIds, now) {
  if (!SOCKET_RESERVED_USER_POLICIES.has(policy.id) || !connectedSocketIds.has(socketId)) {
    throw new TypeError(`Rate-limit policy "${policy.id}" requires a reserved policy and the requesting socket among the connected sockets`);
  }
  sweepExpiredBuckets(now);
  const bucketKey = buildBucketKey(policy.id, userId, policy.windowMs, now);
  const bucket = rateLimitBuckets.get(bucketKey) ?? {
    admitted: 0,
    bySocket: new Map(),
    expiresAt: Math.floor(now / policy.windowMs) * policy.windowMs + policy.windowMs
  };
  rateLimitBuckets.set(bucketKey, bucket);
  const share = Math.min(SOCKET_RESERVED_USER_POLICIES.get(policy.id), Math.floor(policy.maxRequests / connectedSocketIds.size));
  const used = bucket.bySocket.get(socketId) ?? 0;
  let reservedForOthers = 0;
  for (const otherSocketId of connectedSocketIds) {
    if (otherSocketId !== socketId) reservedForOthers += Math.max(0, share - (bucket.bySocket.get(otherSocketId) ?? 0));
  }
  const allowed = bucket.admitted < policy.maxRequests
    && (used < share || bucket.admitted + 1 + reservedForOthers <= policy.maxRequests);
  if (allowed) {
    bucket.admitted += 1;
    bucket.bySocket.set(socketId, used + 1);
  }
  const result = buildRateLimitResult(policy, userId, bucket.admitted, now);
  return allowed ? result : { ...result, allowed: false, remaining: 0 };
}

export class RateLimitExceededError extends SocketClientError {
  constructor(result, message = 'Rate limit exceeded') {
    super(RATE_LIMIT_EXCEEDED_CODE, message);
    this.name = 'RateLimitExceededError';
    this.statusCode = 429;
    this.result = result;
  }
}

export function clearRateLimitState() {
  rateLimitBuckets.clear();
  lastBucketSweepAt = 0;
}

export async function applyHttpRateLimit(policyId, request, options = {}) {
  const policy = await resolveRateLimitPolicy(policyId);
  const subjectKey = await resolveHttpSubjectKey(policy, request);
  return consumeRateLimit(policyId, subjectKey, options);
}

export async function applyWebSocketRateLimit(policyId, socket, context, options = {}) {
  const policy = await resolveRateLimitPolicy(policyId);
  const subjectKey = resolveWebSocketSubjectKey(policy, socket, context);
  if (SOCKET_RESERVED_USER_POLICIES.has(policy.id)) {
    const socketId = parsePeerId(socket?.id);
    if (!socketId) {
      throw new Error(`WebSocket rate-limit policy "${policy.id}" requires canonical socket.id`);
    }
    const { now = Date.now() } = options;
    const connectedSocketIds = new Set([socketId, ...(userIdToPeerIds.get(subjectKey) ?? [])]);
    return consumeSocketReservedUserRateLimit(policy, subjectKey, socketId, connectedSocketIds, now);
  }
  return consumeRateLimit(policyId, subjectKey, options);
}

function retryAfterSeconds(result) {
  return Math.max(1, Math.ceil(result.retryAfterMs / 1000));
}

export function applyHttpRateLimitHeaders(reply, result) {
  if (!reply || typeof reply.header !== 'function' || !result) {
    return;
  }

  const resetSeconds = retryAfterSeconds(result);
  reply.header('x-ratelimit-limit', String(result.maxRequests));
  reply.header('x-ratelimit-remaining', String(result.remaining));
  reply.header('x-ratelimit-reset', String(resetSeconds));

  if (!result.allowed) {
    reply.header('retry-after', String(resetSeconds));
  }
}

export function buildHttpRateLimitExceededPayload(result) {
  return {
    code: RATE_LIMIT_EXCEEDED_CODE,
    error: 'Rate limit exceeded',
    message: `Too many attempts. Try again in ${formatRetryWait(retryAfterSeconds(result))}.`,
    details: {
      policyId: result.policyId,
      maxRequests: result.maxRequests,
      windowMs: result.windowMs,
      retryAfterMs: result.retryAfterMs
    }
  };
}

export function buildWebSocketRateLimitErrorPayload(result) {
  return {
    code: RATE_LIMIT_EXCEEDED_CODE,
    message: 'Rate limit exceeded',
    details: {
      policyId: result.policyId,
      maxRequests: result.maxRequests,
      windowMs: result.windowMs,
      retryAfterMs: result.retryAfterMs
    }
  };
}

export function createHttpRateLimitPreHandler(policyId) {
  return async function httpRateLimitPreHandler(request, reply) {
    const result = await applyHttpRateLimit(policyId, request);
    applyHttpRateLimitHeaders(reply, result);

    if (result.allowed) {
      return;
    }

    return reply.code(429).send(buildHttpRateLimitExceededPayload(result));
  };
}
