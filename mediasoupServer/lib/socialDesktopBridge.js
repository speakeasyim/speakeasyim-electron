import { parseSocialProviderId } from '../../shared/idFamilyContract.mjs';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';

const DEFAULT_FLOW_TTL_MS = 4 * 60 * 1000;
const MIN_FLOW_TTL_MS = 30 * 1000;
export const MAX_ACTIVE_FLOWS = 2000;
export const MAX_ACTIVE_FLOWS_PER_CREATOR = 8;
const BASE64URL_32_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const CALLBACK_PATH_PATTERN = /^\/auth\/desktop\/social\/callback\/([A-Za-z0-9_-]{43})$/;

// This process is explicitly single-instance (ecosystem.config.cjs: instances=1,
// exec_mode=fork). Do not scale out without moving both maps to shared storage
// with atomic one-use transitions. Restart loss is intentionally fail-closed.
const desktopSocialFlows = new Map();
const desktopSocialCodes = new Map();
let sweepTimer = null;
let sweepInProgress = false;

function nowMs() {
  return Date.now();
}

function hashSecret(secret) {
  return createHash('sha256').update(String(secret || ''), 'utf8').digest('hex');
}

function constantTimeHashEquals(leftHash, rightHash) {
  if (!leftHash || !rightHash) return false;
  const left = Buffer.from(String(leftHash), 'utf8');
  const right = Buffer.from(String(rightHash), 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function randomBase64Url32() {
  return randomBytes(32).toString('base64url');
}

function normalizeTtlMs(ttlMs) {
  const value = Number(ttlMs);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_FLOW_TTL_MS;
  return Math.min(DEFAULT_FLOW_TTL_MS, Math.max(MIN_FLOW_TTL_MS, Math.round(value)));
}

function eraseFlow(flow) {
  flow.beginSecretHash = null;
  flow.oauthBindingHash = null;
  flow.twoFactorIdentifierHash = null;
  flow.presentationHandleHash = null;
  flow.pendingCode = null;
  flow.exchangeCodeHash = null;
  flow.redirectUri = null;
  flow.clientState = null;
  flow.codeChallenge = null;
  flow.token = null;
  flow.user = null;
  flow.discardSession = null;
}

async function discardFlow(flowId, reason = 'discarded') {
  const flow = desktopSocialFlows.get(flowId);
  if (!flow) return false;
  desktopSocialFlows.delete(flowId);
  if (flow.exchangeCodeHash) desktopSocialCodes.delete(flow.exchangeCodeHash);
  const discardSession = flow.discardSession;
  flow.status = reason;
  eraseFlow(flow);
  stopSweeperIfIdle();
  if (typeof discardSession === 'function') {
    try {
      await discardSession();
    } catch {
      console.error('[DesktopSocialBridge] Security cleanup failed to revoke an unexchanged session');
    }
  }
  return true;
}

function stopSweeperIfIdle() {
  if (desktopSocialFlows.size !== 0 || sweepTimer === null) return;
  clearInterval(sweepTimer);
  sweepTimer = null;
}

function ensureSweeper() {
  if (sweepTimer !== null) return;
  sweepTimer = setInterval(() => {
    if (sweepInProgress) return;
    sweepInProgress = true;
    Promise.resolve(cleanupExpiredDesktopSocialFlows())
      .finally(() => {
        sweepInProgress = false;
        stopSweeperIfIdle();
      });
  }, 30_000);
  sweepTimer.unref?.();
}

export async function cleanupExpiredDesktopSocialFlows(referenceMs = nowMs()) {
  const expired = [];
  for (const [flowId, flow] of desktopSocialFlows.entries()) {
    if (flow.expiresAtMs <= referenceMs) expired.push(flowId);
  }
  await Promise.all(expired.map((flowId) => discardFlow(flowId, 'expired')));
}

export class DesktopSocialFlowCapacityError extends Error {
  constructor(scope) {
    super(`Desktop social flow capacity reached for scope ${scope}`);
    this.name = 'DesktopSocialFlowCapacityError';
    this.code = 'desktop_social_flow_capacity';
    this.scope = scope;
  }
}

function requireCreatorKey(creatorKey) {
  const normalized = String(creatorKey ?? '').trim();
  if (!normalized) {
    throw new TypeError('Desktop social flow creatorKey is required');
  }
  return normalized;
}

async function assertFlowCapacity(creatorKey, referenceMs) {
  await cleanupExpiredDesktopSocialFlows(referenceMs);
  if (desktopSocialFlows.size >= MAX_ACTIVE_FLOWS) {
    throw new DesktopSocialFlowCapacityError('global');
  }
  let creatorFlowCount = 0;
  for (const flow of desktopSocialFlows.values()) {
    if (flow.creatorKey === creatorKey) creatorFlowCount += 1;
  }
  if (creatorFlowCount >= MAX_ACTIVE_FLOWS_PER_CREATOR) {
    throw new DesktopSocialFlowCapacityError('creator');
  }
}

function getFlow(flowId) {
  const normalizedFlowId = (flowId || '');
  const flow = desktopSocialFlows.get(normalizedFlowId);
  if (!flow) return { ok: false, code: 'invalid_flow' };
  if (flow.expiresAtMs <= nowMs()) {
    void discardFlow(normalizedFlowId, 'expired');
    return { ok: false, code: 'expired' };
  }
  return { ok: true, flowId: normalizedFlowId, flow };
}

function normalizeProviderId(providerId) {
  return parseSocialProviderId(providerId, 'Desktop social providerId');
}

export function validateDesktopSocialRedirectUri(value) {
  const raw = String(value || '');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new TypeError('Desktop social redirectUri is invalid');
  }
  if (
    parsed.protocol !== 'http:'
    || parsed.username
    || parsed.password
    || parsed.hostname !== '127.0.0.1'
    || !parsed.port
    || parsed.search
    || parsed.hash
    || !CALLBACK_PATH_PATTERN.test(parsed.pathname)
    || parsed.toString() !== raw
  ) {
    throw new TypeError('Desktop social redirectUri is invalid');
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new TypeError('Desktop social redirectUri port is invalid');
  }
  return raw;
}

function requireBase64Url32(value, label) {
  const normalized = String(value || '');
  if (!BASE64URL_32_PATTERN.test(normalized)) {
    throw new TypeError(`${label} is invalid`);
  }
  return normalized;
}

function buildLoopbackLocation(flow, fields) {
  const location = new URL(flow.redirectUri);
  location.search = new URLSearchParams(fields).toString();
  return location.toString();
}

export async function createDesktopSocialFlow(options = {}) {
  const creatorKey = requireCreatorKey(options.creatorKey);
  const providerId = normalizeProviderId(options.providerId);
  const redirectUri = validateDesktopSocialRedirectUri(options.redirectUri);
  const clientState = requireBase64Url32(options.clientState, 'Desktop social state');
  const codeChallenge = requireBase64Url32(options.codeChallenge, 'Desktop social codeChallenge');
  if (options.codeChallengeMethod !== 'S256') {
    throw new TypeError('Desktop social codeChallengeMethod must be S256');
  }
  const inviteCode = String(options.inviteCode ?? '');

  const createdAtMs = nowMs();
  const expiresAtMs = createdAtMs + normalizeTtlMs(options.ttlMs);
  await assertFlowCapacity(creatorKey, createdAtMs);
  const flowId = randomUUID();
  const beginSecret = randomBase64Url32();
  desktopSocialFlows.set(flowId, {
    flowId,
    creatorKey,
    providerId,
    beginSecretHash: hashSecret(beginSecret),
    redirectUri,
    clientState,
    codeChallenge,
    inviteCode,
    oauthBindingHash: null,
    twoFactorIdentifierHash: null,
    presentationHandleHash: null,
    pendingCode: null,
    exchangeCodeHash: null,
    status: 'created',
    token: null,
    user: null,
    discardSession: null,
    fixedError: null,
    createdAtMs,
    expiresAtMs
  });
  ensureSweeper();
  return { flowId, beginSecret, expiresAt: new Date(expiresAtMs).toISOString() };
}

export function beginDesktopSocialFlow({ flowId, beginSecret }) {
  const resolved = getFlow(flowId);
  if (!resolved.ok) return resolved;
  const { flow } = resolved;
  if (flow.status !== 'created' || !flow.beginSecretHash) {
    return { ok: false, code: 'begin_already_consumed' };
  }
  if (!constantTimeHashEquals(flow.beginSecretHash, hashSecret(String(beginSecret || '')))) {
    return { ok: false, code: 'invalid_flow' };
  }

  flow.status = 'beginning';
  flow.beginSecretHash = null;
  const oauthBinding = randomBase64Url32();
  const presentationHandle = randomBase64Url32();
  flow.oauthBindingHash = hashSecret(oauthBinding);
  flow.presentationHandleHash = hashSecret(presentationHandle);
  return {
    ok: true,
    flowId: flow.flowId,
    providerId: flow.providerId,
    inviteCode: flow.inviteCode,
    oauthBinding,
    presentationHandle
  };
}

export function markDesktopSocialFlowAwaitingOAuth({ flowId }) {
  const resolved = getFlow(flowId);
  if (!resolved.ok) return resolved;
  if (resolved.flow.status !== 'beginning') return { ok: false, code: 'invalid_flow_state' };
  resolved.flow.status = 'awaiting_oauth';
  return { ok: true };
}

export async function failDesktopSocialBegin({ flowId }) {
  const resolved = getFlow(flowId);
  if (!resolved.ok) return resolved;
  if (resolved.flow.status !== 'beginning') return { ok: false, code: 'invalid_flow_state' };
  const location = buildLoopbackLocation(resolved.flow, {
    error: 'provider_begin_failed',
    state: resolved.flow.clientState
  });
  await discardFlow(resolved.flowId, 'begin_failed');
  return { ok: true, location };
}

export function settleDesktopSocialFlowFromVerifiedOAuth({
  flowId,
  providerId,
  oauthBinding,
  session = null,
  error = null
}) {
  const resolved = getFlow(flowId);
  if (!resolved.ok) return resolved;
  const { flow } = resolved;
  if (flow.status !== 'awaiting_oauth') return { ok: false, code: 'flow_already_settled' };
  const refusal = verifyOAuthSettlement(flow, providerId, oauthBinding);
  if (refusal) return refusal;

  flow.oauthBindingHash = null;
  if (error) {
    flow.status = 'callback_ready_error';
    flow.fixedError = error.code === 'access_denied' ? 'access_denied' : 'social_login_failed';
    return { ok: true, status: 'error' };
  }

  return completeFlowWithSession(flow, session);
}

function verifyOAuthSettlement(flow, providerId, oauthBinding) {
  let normalizedProvider;
  try {
    normalizedProvider = normalizeProviderId(providerId);
  } catch {
    return { ok: false, code: 'provider_mismatch' };
  }
  if (normalizedProvider !== flow.providerId) return { ok: false, code: 'provider_mismatch' };
  if (!constantTimeHashEquals(flow.oauthBindingHash, hashSecret(String(oauthBinding || '')))) {
    return { ok: false, code: 'invalid_oauth_binding' };
  }

  return null;
}

function completeFlowWithSession(flow, session) {
  const token = String(session?.token || '').trim();
  const user = session?.user;
  if (!token || !user || typeof user !== 'object' || Array.isArray(user)) {
    flow.status = 'callback_ready_error';
    flow.fixedError = 'social_login_failed';
    return { ok: true, status: 'error' };
  }

  const code = randomBase64Url32();
  flow.status = 'callback_ready_success';
  flow.pendingCode = code;
  flow.exchangeCodeHash = hashSecret(code);
  flow.token = token;
  flow.user = { ...user };
  flow.discardSession = typeof session.discardSession === 'function' ? session.discardSession : null;
  return { ok: true, status: 'completed' };
}
export function deferDesktopSocialFlowToTwoFactor({ flowId, providerId, oauthBinding, twoFactorIdentifier }) {
  const resolved = getFlow(flowId);
  if (!resolved.ok) return resolved;
  const { flow } = resolved;
  if (flow.status !== 'awaiting_oauth') return { ok: false, code: 'flow_already_settled' };
  const refusal = verifyOAuthSettlement(flow, providerId, oauthBinding);
  if (refusal) return refusal;
  flow.oauthBindingHash = null;
  flow.status = 'awaiting_two_factor';
  flow.twoFactorIdentifierHash = hashSecret(twoFactorIdentifier);
  return { ok: true, status: 'awaiting_two_factor' };
}

function findTwoFactorFlow(twoFactorIdentifier) {
  const identifierHash = hashSecret(String(twoFactorIdentifier || ''));
  for (const flow of desktopSocialFlows.values()) {
    if (flow.status === 'awaiting_two_factor' && constantTimeHashEquals(flow.twoFactorIdentifierHash, identifierHash)) {
      return getFlow(flow.flowId);
    }
  }
  return { ok: false, code: 'invalid_flow' };
}

export function hasLiveDesktopSocialTwoFactorFlow(twoFactorIdentifier) {
  return findTwoFactorFlow(twoFactorIdentifier).ok === true;
}

export function settleDesktopSocialFlowFromTwoFactor({ twoFactorIdentifier, session }) {
  const resolved = findTwoFactorFlow(twoFactorIdentifier);
  if (!resolved.ok) return resolved;
  resolved.flow.twoFactorIdentifierHash = null;
  return completeFlowWithSession(resolved.flow, session);
}

export async function presentDesktopSocialFlow({ flowId, presentationHandle, providerError = null }) {
  const resolved = getFlow(flowId);
  if (!resolved.ok) return { ok: false, code: 'invalid_flow' };
  const { flow } = resolved;
  if (!flow.presentationHandleHash || !constantTimeHashEquals(
    flow.presentationHandleHash,
    hashSecret(String(presentationHandle || ''))
  )) {
    return { ok: false, code: 'invalid_flow' };
  }

  if (providerError && ['beginning', 'awaiting_oauth', 'callback_ready_error'].includes(flow.status)) {
    const location = buildLoopbackLocation(flow, {
      error: providerError === 'access_denied' ? 'access_denied' : 'social_login_failed',
      state: flow.clientState
    });
    flow.presentationHandleHash = null;
    await discardFlow(flow.flowId, 'provider_error');
    return { ok: true, location };
  }

  if (flow.status === 'callback_ready_error') {
    const location = buildLoopbackLocation(flow, {
      error: flow.fixedError || 'social_login_failed',
      state: flow.clientState
    });
    flow.presentationHandleHash = null;
    await discardFlow(flow.flowId, 'callback_error');
    return { ok: true, location };
  }
  if (flow.status !== 'callback_ready_success' || !flow.pendingCode || !flow.exchangeCodeHash) {
    return { ok: false, code: 'invalid_flow' };
  }

  const location = buildLoopbackLocation(flow, { code: flow.pendingCode, state: flow.clientState });
  desktopSocialCodes.set(flow.exchangeCodeHash, flow.flowId);
  flow.pendingCode = null;
  flow.presentationHandleHash = null;
  flow.status = 'code_issued';
  return { ok: true, location };
}

export function exchangeDesktopSocialCode({ code, redirectUri, codeVerifier }) {
  const normalizedCode = String(code || '');
  if (!BASE64URL_32_PATTERN.test(normalizedCode)) return { ok: false, code: 'invalid_request' };
  let normalizedRedirectUri;
  try {
    normalizedRedirectUri = validateDesktopSocialRedirectUri(redirectUri);
  } catch {
    return { ok: false, code: 'invalid_request' };
  }
  const verifier = String(codeVerifier || '');
  if (!PKCE_VERIFIER_PATTERN.test(verifier)) return { ok: false, code: 'invalid_request' };

  const codeHash = hashSecret(normalizedCode);
  const flowId = desktopSocialCodes.get(codeHash);
  const flow = flowId ? desktopSocialFlows.get(flowId) : null;
  if (!flow || flow.status !== 'code_issued' || flow.exchangeCodeHash !== codeHash) {
    return { ok: false, code: 'invalid_grant' };
  }
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  if (
    normalizedRedirectUri !== flow.redirectUri
    || !constantTimeHashEquals(flow.codeChallenge, challenge)
  ) {
    return { ok: false, code: 'invalid_grant' };
  }

  flow.status = 'exchanging';
  desktopSocialCodes.delete(codeHash);
  desktopSocialFlows.delete(flow.flowId);
  const result = { ok: true, status: 'completed', token: flow.token, user: { ...flow.user } };
  // Successful exchange transfers ownership of the DB session to Electron.
  flow.discardSession = null;
  eraseFlow(flow);
  stopSweeperIfIdle();
  return result;
}

export function getDesktopSocialFlowDebugSnapshot() {
  return Array.from(desktopSocialFlows.values()).map((flow) => Object.freeze({
    flowId: flow.flowId,
    status: flow.status,
    expiresAt: new Date(flow.expiresAtMs).toISOString(),
    hasSession: Boolean(flow.token || flow.user),
    hasPendingCode: Boolean(flow.pendingCode)
  }));
}

