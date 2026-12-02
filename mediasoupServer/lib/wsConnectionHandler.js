import { INTERNAL_ERROR_CODE } from '../../shared/requestRefusalContract.mjs';
import { PASSWORD_CHANGE_REFUSAL } from '../../shared/websocketAdmissionContract.mjs';
import { SERVER_WIRE_COMPATIBILITY_EPOCH } from './wireCompatibility.js';
import { ATTACHMENT_UPLOAD_REFUSAL_CODES } from '../../shared/e2eeDeliveryContract.mjs';
import { decodeRoomUploadChunk, UPLOAD_CHUNK_REFUSAL_CODES } from '../../shared/roomUploadChunkContract.mjs';
import { UNEXPECTED_SOCKET_ERROR_MESSAGE, logSocketHandlerError, clientSocketErrorMessage } from './socketHandlers/base/expectedErrors.js';
import runtime from '../serverRuntime.js';
import { parseBetterAuthId } from '../../shared/idFamilyContract.mjs';
import { cancelConnectionAuthorityTransitions } from './e2eeRoomAuthorityTransitions.js';
import { initializeE2eeSocketDeviceOwner, retireE2eeSocketDevice } from './e2eeSocketEvents.js';
import { publishRoomLeafRemovalRequirements, publishRoomLeafRemovalRequirementsForDevice } from './e2eeDelivery/deviceLeafRemoval.js';
import callManager from './callManager.js';
import crypto from 'crypto';
import { addPeer, removePeer, peerConnections, registerPendingSocketStartup, releasePendingSocketStartup } from './mediasoup/peerManager.js';
import { sendSocketMessage, parseSocketMessageRedux, isRetiredSocketDeliveryError } from './socketFuncs.js';
import { sendError, authenticatedSocketMessageQueues } from './socketMessageUtils.js';
import { allRooms } from './mediasoup/roomManager.js';
import Logger from './Logger.js';
import { getAppFeature } from './appFeatures.js';
import { reconcileConversationCallPeerLoss } from './socketHandlers/call/ConversationCallHandlers.js';
import { buildClientSessionContext } from './webClientCompat.js';
import { resolveHttpClientNetworkContext } from './httpClientIp.js';
import { resolveCurrentScreenSharePolicy } from './socketHandlers/media/resolveScreenSharePolicy.js';
import userProfilesDb from './userProfilesDb.js';
import { resolveAccountAccess } from './accountAccess.js';
import { attachAvatarMetadataToUser } from './userAvatarService.js';
import { getServerIcon, isServerIconFeatureEnabled, toServerIconMetadata } from './serverIconService.js';
import { getServerProfileMetadata as getE2eeServerProfileMetadata } from './e2eeServerProfileDb.js';
import { discardEncryptedFileUploadSession, storeEncryptedFileUploadBinary } from './e2eeDelivery/attachments.js';
import { handleForumFileUploadBinary } from './socketHandlers/forum/ForumHandlers.js';
import { clearForumFileUploadSession, retireForumFileUploadSession } from './socketHandlers/forum/forumFileUploadSession.js';
import {
  getAllowedWebSocketOrigins,
  getCanonicalServerOrigin,
  hasCanonicalServerHost,
  isSecureRequestTransport,
  normalizeRequestOriginHeader
} from './serverOrigin.js';
import {
  assertNoForbiddenRoomDTOFields
} from '../../shared/roomDtoForbiddenFields.mjs';
import {
  WEBSOCKET_REGISTRATION_MAX_BYTES,
  assertWebSocketRegistration
} from '../../shared/websocketRegistrationContract.mjs';
import {
  assertSocketRequestId,
  SOCKET_INBOUND_JSON_MAX_BYTES,
  SOCKET_MAX_PAYLOAD_BYTES,
  SOCKET_PENDING_FRAME_MAX_BYTES,
  SOCKET_PENDING_FRAME_MAX_COUNT
} from '../../shared/socketEnvelopeContract.mjs';
import { RATE_LIMIT_POLICY_IDS } from './rateLimitPolicies.js';
import {
  applyWebSocketRateLimit,
  buildWebSocketRateLimitErrorPayload
} from './rateLimitService.js';
import {
  assertCleanupSocketMessageAllowed,
  requestAccountDeletionReconciliation
} from './accountDeletionService.js';

const logger = new Logger('WSConnectionHandler');
const WELCOME_DATA_FIELDS = Object.freeze(['peerId', 'userId', 'clientContext', 'wireCompatibilityEpoch']);
const WELCOME_CLIENT_CONTEXT_FIELDS = Object.freeze([
  'accountAccessMode',
  'capabilities',
  'deviceClass',
  'featureFlags',
  'screenSharePolicy',
  'hints',
  'mobilePolicy',
  'server',
  'e2ee'
]);
const WELCOME_CAPABILITY_FIELDS = Object.freeze([
  'canPublishScreenShare',
  'canWatchScreenShare'
]);
const ACCOUNT_DELETION_RECONCILIATION_EVENTS = new Set([
  'e2eeSendEncryptedRoomProtocolControlEvent',
  'e2eeCommitRoomConversationMemberRemove',
  'e2eeCommitRoomConversationDeviceRemove',
  'e2eeUploadRoomConversationMemberSelfRemove',
  'e2eeCommitRoomConversationMemberSelfRemoveDrain',
  'e2eePublishRoomConversationExternalJoinInfo',
  'confirmPrivateRoomPurge'
]);
const WELCOME_E2EE_METADATA_FIELDS = Object.freeze([
  'protocol',
  'serverProfileId',
  'ciphersuite',
  'mlsProtocolVersion'
]);
const authenticatedSocketFinalizers = new WeakMap();
const SOCKET_HANDSHAKE_RETIRED = 'handshake-retired';
const authenticatedSocketRetirements = new WeakMap();
const retainedAuthenticatedSocketRetirements = new Set();
const SOCKET_FRAME_PROCESSED = 'processed';
const SOCKET_FRAME_CONNECTION_RETIRED = 'connection-retired';
const SOCKET_FRAME_RUNTIME_REFUSED = 'runtime-refused';
const SOCKET_FRAME_CLEANUP_REFUSED = 'cleanup-refused';
const ACCOUNT_DELETION_CLEANUP_REFUSAL_CODES = Object.freeze(new Set([
  'ACCOUNT_DELETION_CLEANUP_OPERATION_DENIED',
  'ACCOUNT_DELETION_CLEANUP_TASK_SCOPE_DENIED'
]));

export async function closeSocketForServerShutdown(socket) {
  const queueDrain = closeAuthenticatedSocketMessageQueue(socket);
  const finalize = authenticatedSocketFinalizers.get(socket);
  const finalization = finalize ? finalize() : Promise.resolve();
  const outcomes = await Promise.allSettled([queueDrain, finalization, Promise.resolve().then(() => socket.terminate())]);
  const errors = outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason);
  if (errors.length) throw new AggregateError(errors, 'Server socket shutdown failed');
}

export async function joinAuthenticatedSocketFinalizations() {
  const joined = new Set();
  const errors = [];
  while (true) {
    const retirements = [...retainedAuthenticatedSocketRetirements].filter(retirement => !joined.has(retirement));
    if (!retirements.length) break;
    for (const retirement of retirements) joined.add(retirement);
    const results = await Promise.allSettled(retirements.map(retirement => retirement.promise));
    errors.push(...results.filter(result => result.status === 'rejected').map(result => result.reason));
  }
  if (errors.length) throw new AggregateError(errors, 'Authenticated socket finalization failed');
}

const SOCKET_PING_FRAME_MAX_BYTES = 256;

function isLivenessPingFrame(binaryData, isBinary) {
  if (isBinary || binaryData.length > SOCKET_PING_FRAME_MAX_BYTES) return false;
  try {
    return JSON.parse(binaryData.toString('utf8'))?.event === 'ping';
  } catch {
    return false;
  }
}

function readFrameRequestId(binaryData) {
  try {
    return assertSocketRequestId(JSON.parse(binaryData.toString('utf8')).id);
  } catch {
    return null;
  }
}

function createAuthenticatedSocketMessageQueue(closed) {
  return { tail: Promise.resolve(), concurrent: new Set(), pendingCount: 0, pendingBytes: 0, failures: [], closed };
}

export function queueAuthenticatedSocketMessage(socket, message, user, isBinary = false) {
  if (runtime.servingRuntimeDraining || runtime.servingRuntimeStopping || runtime.servingRuntimeOwnershipLost) {
    return Promise.resolve(SOCKET_FRAME_RUNTIME_REFUSED);
  }
  const binaryData = Buffer.isBuffer(message) ? message : Buffer.from(String(message));
  const messageBytes = binaryData.length;
  if (!isBinary && messageBytes > SOCKET_INBOUND_JSON_MAX_BYTES) {
    return Promise.reject(new Error(`Authenticated JSON frame exceeds ${SOCKET_INBOUND_JSON_MAX_BYTES} bytes`));
  }
  const queue = authenticatedSocketMessageQueues.get(socket) ?? createAuthenticatedSocketMessageQueue(false);
  authenticatedSocketMessageQueues.set(socket, queue);
  if (queue.closed) {
    return Promise.resolve(SOCKET_FRAME_CONNECTION_RETIRED);
  }
  if (
    queue.pendingCount + 1 > SOCKET_PENDING_FRAME_MAX_COUNT
    || queue.pendingBytes + messageBytes > SOCKET_PENDING_FRAME_MAX_BYTES
  ) {
    return Promise.reject(new Error('Authenticated socket message queue capacity exceeded'));
  }
  queue.pendingCount += 1;
  queue.pendingBytes += messageBytes;
  if (isLivenessPingFrame(binaryData, isBinary)) {
    const work = processAuthenticatedSocketMessage(socket, binaryData, user, false, queue)
      .then(disposition => disposition ?? SOCKET_FRAME_PROCESSED);
    const retained = work.then(() => undefined, error => { queue.failures.push(error); });
    queue.concurrent.add(retained);
    void retained.then(() => queue.concurrent.delete(retained));
    return work.finally(() => {
      queue.pendingCount -= 1;
      queue.pendingBytes -= messageBytes;
    });
  }
  const processUnlessRetired = () => (queue.closed
    ? SOCKET_FRAME_CONNECTION_RETIRED
    : processAuthenticatedSocketMessage(socket, binaryData, user, isBinary, queue).then(disposition => disposition ?? SOCKET_FRAME_PROCESSED));
  const current = queue.tail.then(processUnlessRetired, processUnlessRetired);
  queue.tail = current.then(
    () => undefined,
    error => { queue.failures.push(error); }
  );
  return current.finally(() => {
    queue.pendingCount -= 1;
    queue.pendingBytes -= messageBytes;
  });
}

export function closeAuthenticatedSocketMessageQueue(socket) {
  const queue = authenticatedSocketMessageQueues.get(socket) ?? createAuthenticatedSocketMessageQueue(true);
  queue.closed = true;
  authenticatedSocketMessageQueues.set(socket, queue);
  queue.retirementPromise ??= Promise.allSettled([queue.tail, ...queue.concurrent]).then(() => {
    if (queue.failures.length) throw new AggregateError(queue.failures, 'Authenticated socket request processing failed');
  });
  return queue.retirementPromise;
}

function assertExactObject(value, label, allowedFields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const expected = [...allowedFields].sort();
  const actual = Object.keys(value).sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`${label} shape is invalid`);
  }
  return value;
}

function assertWelcomePayload(welcomeData) {
  assertNoForbiddenRoomDTOFields(welcomeData, 'welcome data', { recursive: false });
  assertExactObject(welcomeData, 'welcome data', WELCOME_DATA_FIELDS);
  assertNoForbiddenRoomDTOFields(welcomeData.clientContext, 'welcome clientContext', { recursive: false });
  assertExactObject(welcomeData.clientContext, 'welcome clientContext', WELCOME_CLIENT_CONTEXT_FIELDS);
  assertExactObject(welcomeData.clientContext.capabilities, 'welcome clientContext.capabilities', WELCOME_CAPABILITY_FIELDS);
  for (const field of WELCOME_CAPABILITY_FIELDS) {
    if (typeof welcomeData.clientContext.capabilities[field] !== 'boolean') {
      throw new Error(`welcome capability ${field} must be boolean`);
    }
  }
  assertExactObject(welcomeData.clientContext.e2ee, 'welcome clientContext.e2ee', WELCOME_E2EE_METADATA_FIELDS);
  return welcomeData;
}

function logDebug(message, metadata = undefined) {
  if (logger.debug.enabled === true) {
    logger.debug(message, metadata);
  }
}

function logInfo(message, metadata = undefined) {
  if (logger.info.enabled === true) {
    logger.info(message, metadata);
  }
}

function logWarn(message, metadata = undefined) {
  if (logger.warn.enabled === true) {
    logger.warn(message, metadata);
  }
}


function logHandshakeDiagnostic(level, message, metadata = undefined) {
  const method = level === 'warn' ? 'warn' : level === 'error' ? 'error' : 'info';
  const payload = metadata && typeof metadata === 'object'
    ? ` ${JSON.stringify(metadata)}`
    : '';
  console[method](`[WSConnectionHandler] ${message}${payload}`);
}

function summarizeSocketUserForLog(user) {
  return {
    hasUserId: Boolean(user?.id),
    hasEmail: typeof user?.email === 'string' && user.email.trim() !== '',
    hasDisplayName: typeof user?.displayName === 'string' && user.displayName.trim() !== ''
  };
}

function resolveSocketUserDisplayName(user, profile) {
  const profileDisplayName = typeof profile?.display_name === 'string'
    ? profile.display_name.trim()
    : '';
  if (profileDisplayName) {
    return profileDisplayName;
  }

  const accountName = typeof user?.name === 'string'
    ? user.name.trim()
    : '';
  if (accountName) {
    return accountName;
  }

  throw new Error('Authenticated user is missing required name');
}

function createSocketPeerId() {
  return `peer_${crypto.randomUUID()}`;
}

function createInitialAuthMessageWait(socket, authTimeoutMs) {
  let settled = false;
  let resolvePromise;
  let rejectPromise;

  const cleanup = () => {
    clearTimeout(authTimeout);
    socket.off('message', handleMessage);
    socket.off('close', handleClose);
    socket.off('error', handleError);
  };

  const settle = (fn, value) => {
    if (settled) return;
    settled = true;
    cleanup();
    fn(value);
  };

  const handleMessage = (message) => {
    logHandshakeDiagnostic('info', 'WebSocket initial auth message received', {
      byteLength: typeof message === 'string'
        ? message.length
        : Buffer.isBuffer(message)
          ? message.length
          : undefined
    });
    settle(resolvePromise, message);
  };

  const handleClose = () => settle(resolvePromise, SOCKET_HANDSHAKE_RETIRED);

  const handleError = (error) => {
    settle(rejectPromise, error instanceof Error ? error : new Error(String(error)));
  };

  const authTimeout = setTimeout(() => {
    logHandshakeDiagnostic('warn', 'WebSocket auth timeout before initial auth message', {
      timeoutMs: authTimeoutMs,
      readyState: socket.readyState
    });
    logWarn(`WebSocket auth timeout - no auth message received within ${authTimeoutMs}ms`);
    settle(rejectPromise, new Error('WebSocket auth timeout'));
    try {
      socket.close(4408, 'Auth timeout');
    } catch (_error) {}
  }, authTimeoutMs);

  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  socket.once('message', handleMessage);
  socket.once('close', handleClose);
  socket.once('error', handleError);

  return {
    promise,
    cancel() {
      settle(resolvePromise, SOCKET_HANDSHAKE_RETIRED);
    }
  };
}

export async function processAuthenticatedSocketMessage(socket, message, user, isBinary = false, queue = null) {
  if (runtime.servingRuntimeDraining || runtime.servingRuntimeStopping || runtime.servingRuntimeOwnershipLost) {
    return 'runtime-refused';
  }
  const binaryData = Buffer.isBuffer(message) ? message : Buffer.from(String(message));
  if (socket.accountAccessMode === 'account_deletion_cleanup') {
    let parsedMessage = null;
    try {
      if (isBinary) {
        const error = new Error('Account deletion cleanup mode does not allow binary uploads');
        error.code = 'ACCOUNT_DELETION_CLEANUP_OPERATION_DENIED';
        throw error;
      }
      parsedMessage = JSON.parse(binaryData.toString('utf8'));
      await assertCleanupSocketMessageAllowed({
        userId: user.id,
        socket,
        message: parsedMessage
      });
      if (queue?.closed || socket.readyState !== 1) return 'connection-retired';
      if (runtime.servingRuntimeDraining || runtime.servingRuntimeStopping || runtime.servingRuntimeOwnershipLost) return 'runtime-refused';
    } catch (error) {
      const refused = ACCOUNT_DELETION_CLEANUP_REFUSAL_CODES.has(error?.code);
      if (!refused) logger.error('Account deletion cleanup request failed', { error: error.message, stack: error.stack });
      if (queue?.closed || socket.readyState !== 1) {
        if (refused) return SOCKET_FRAME_CONNECTION_RETIRED;
        throw error;
      }
      try {
        await sendError(socket, {
          code: error.code || INTERNAL_ERROR_CODE,
          message: refused ? error.message : UNEXPECTED_SOCKET_ERROR_MESSAGE,
          id: parsedMessage?.id ?? null
        });
      } catch (deliveryError) {
        if (!isRetiredSocketDeliveryError(socket, deliveryError)) throw deliveryError;
        logDebug('Cleanup denial delivery refused after connection retirement', { socketId: socket.id });
        return 'connection-retired';
      }
      if (refused) {
        logDebug('Account deletion cleanup frame refused', { socketId: socket.id, code: error.code });
        return SOCKET_FRAME_CLEANUP_REFUSED;
      }
      error.handled = true;
      throw error;
    }
  }
  if (isBinary) {
    await handleBinaryFileUpload(socket, binaryData, user);
    return 'processed';
  }
  let rateLimit;
  try {
    rateLimit = await applyWebSocketRateLimit(RATE_LIMIT_POLICY_IDS.WS_AUTHENTICATED_INGRESS, socket, { user });
  } catch (error) {
    logger.error('Authenticated ingress admission unavailable', { socketId: socket.id, error: error.message });
    rateLimit = null;
  }
  if (queue?.closed || socket.readyState !== 1) return 'connection-retired';
  if (runtime.servingRuntimeDraining || runtime.servingRuntimeStopping || runtime.servingRuntimeOwnershipLost) return 'runtime-refused';
  if (rateLimit === null || !rateLimit.allowed) {
    const payload = rateLimit === null
      ? { code: 'RATE_LIMIT_UNAVAILABLE', message: 'Request admission is temporarily unavailable', id: readFrameRequestId(binaryData) }
      : { ...buildWebSocketRateLimitErrorPayload(rateLimit), id: readFrameRequestId(binaryData) };
    try {
      await sendError(socket, payload);
    } catch (error) {
      if (isRetiredSocketDeliveryError(socket, error)) {
        logDebug('Ingress denial delivery refused after connection retirement', { socketId: socket.id });
        return 'connection-retired';
      }
      throw error;
    }
    return 'ingress-refused';
  }
  const messageText = binaryData.toString('utf8');
  const disposition = await parseSocketMessageRedux(socket, messageText);
  if (disposition === 'connection-retired') return disposition;
  const parsed = JSON.parse(messageText);
  if (ACCOUNT_DELETION_RECONCILIATION_EVENTS.has(parsed?.event)) {
    requestAccountDeletionReconciliation();
  }
  return 'processed';
}

export async function handleWsConnection(socket, req) {
  if (runtime.servingRuntimeDraining || runtime.servingRuntimeStopping || runtime.servingRuntimeOwnershipLost) {
    socket.close(1012, 'Server is draining');
    return;
  }
  // WebSocket authentication is handled purely through the first message protocol
  // No Better Auth API calls to avoid triggering hooks during WebSocket connections
  let user = null;
  let authenticatedSessionId = null;
  let peerId;
  let initialAuthMessageWait = null;
  let connectionClosed = false;
  let closeFinalizationPromise = null;
  let welcomeHandshakeTimeout = null;
  let welcomeHandshakeCompleted = false;
  initializeE2eeSocketDeviceOwner(socket);
  authenticatedSocketFinalizers.set(socket, finalizeAuthenticatedSocketClose);

  socket.on('close', fenceAuthenticatedSocketClose);

  function fenceAuthenticatedSocketClose() {
    connectionClosed = true;
    void finalizeAuthenticatedSocketClose().catch((error) => {
      logger.error('Authenticated socket close finalization failed', {
        socketId: socket.id,
        error: error.message
      });
    });
  }

  const configuredAuthTimeoutMs = Number.parseInt(process.env.WS_AUTH_TIMEOUT_MS, 10);
  const authTimeoutMs = Number.isFinite(configuredAuthTimeoutMs) && configuredAuthTimeoutMs > 0
    ? configuredAuthTimeoutMs
    : 10_000;
  initialAuthMessageWait = createInitialAuthMessageWait(socket, authTimeoutMs);
  const initialAuthOutcome = initialAuthMessageWait.promise.then(message => ({ message }), error => ({ error }));
  const startupPromise = Promise.resolve().then(startAuthenticatedSocket).finally(() => {
    releasePendingSocketStartup(user?.id, socket);
  });
  return startupPromise;

  async function startAuthenticatedSocket() {

  socket.isAlive = true;
  socket.on('pong', () => {
    socket.isAlive = true;
  });

  socket.userAgent = req?.headers?.['user-agent'] || '';
  if (!req?.wsAdmissionContext?.user?.id || !req?.wsAdmissionContext?.sessionId) {
    initialAuthMessageWait.cancel();
    socket.close(4401, 'WebSocket admission context required');
    return;
  }
  user = req.wsAdmissionContext.user;
  authenticatedSessionId = parseBetterAuthId(req.wsAdmissionContext.sessionId, 'WebSocket sessionId');
  parseBetterAuthId(user.id, 'WebSocket userId');
  if (isWelcomeConnectionRetired()) return finishRetiredWelcome();
  registerPendingSocketStartup(user.id, socket, fenceAuthenticatedSocketClose);

  const canonicalServerOrigin = getCanonicalServerOrigin();
  if (!hasCanonicalServerHost(req, canonicalServerOrigin)) {
    initialAuthMessageWait.cancel();
    socket.close(4403, 'Host not allowed');
    return;
  }

  let networkContext;
  let allowedOrigins;
  try {
    networkContext = await resolveHttpClientNetworkContext(req);
    allowedOrigins = new Set(await getAllowedWebSocketOrigins());
  } catch (error) {
    initialAuthMessageWait.cancel();
    logger.error('WebSocket connection policy unavailable', { error: error.message });
    socket.close(1011, 'Server unavailable');
    return;
  }
  socket.ipAddress = networkContext.clientIp;
  if (!isSecureRequestTransport(req, { trustProxy: networkContext.trustedProxy })) {
    initialAuthMessageWait.cancel();
    socket.close(4403, 'Secure transport required');
    return;
  }

  let normalizedOrigin;
  try {
    normalizedOrigin = normalizeRequestOriginHeader(req?.headers?.origin);
  } catch {
    normalizedOrigin = null;
  }
  if (normalizedOrigin === null || !allowedOrigins.has(normalizedOrigin)) {
    initialAuthMessageWait.cancel();
    socket.close(4403, 'Origin not allowed');
    return;
  }

  // Store the canonical server URL from configuration for later use
  logDebug('WebSocket connection established', {
    hasReq: !!req,
    hasHeaders: !!req?.headers,
    url: req?.url,
    method: req?.method
  });

  socket.serverUrl = canonicalServerOrigin;

  logDebug('Using canonical server URL for WebSocket session', { serverUrl: socket.serverUrl });
  logDebug('WebSocket connection established, waiting for auth message...');

  let initialAuthMessage;
  try {
    const outcome = await initialAuthOutcome;
    if (outcome.error) throw outcome.error;
    initialAuthMessage = outcome.message;
  } catch (error) {
    logWarn('WebSocket initial auth wait failed', { message: error.message });
    return;
  }

  if (initialAuthMessage === SOCKET_HANDSHAKE_RETIRED || isWelcomeConnectionRetired()) return finishRetiredWelcome();

  let welcomeHandshakeStage = 'received-auth-message';
  welcomeHandshakeTimeout = setTimeout(() => {
    if (welcomeHandshakeCompleted) {
      return;
    }
    logHandshakeDiagnostic('warn', 'WebSocket welcome processing timeout', {
      stage: welcomeHandshakeStage,
      timeoutMs: authTimeoutMs,
      readyState: socket.readyState,
      hasPeerId: Boolean(peerId),
      hasUser: Boolean(user?.id)
    });
    logWarn('WebSocket welcome processing timeout', {
      stage: welcomeHandshakeStage,
      timeoutMs: authTimeoutMs,
      hasPeerId: Boolean(peerId),
      hasUser: Boolean(user?.id)
    });
    try {
      socket.close(4408, 'Welcome timeout');
    } catch (_error) {}
  }, authTimeoutMs);

  function isWelcomeConnectionRetired() {
    return [connectionClosed, socket.readyState !== 1, runtime.servingRuntimeDraining, runtime.servingRuntimeStopping, runtime.servingRuntimeOwnershipLost, authenticatedSocketMessageQueues.get(socket)?.closed === true].some(Boolean);
  }
  function finishRetiredWelcome() {
    welcomeHandshakeCompleted = true;
    clearTimeout(welcomeHandshakeTimeout);
    if (!connectionClosed && socket.readyState === 1) socket.close(1012, 'Server is draining');
    return SOCKET_HANDSHAKE_RETIRED;
  }

  try {
      welcomeHandshakeStage = 'parse-auth-message';
      logDebug('Received raw WebSocket auth message', {
        byteLength: typeof initialAuthMessage === 'string'
          ? initialAuthMessage.length
          : Buffer.isBuffer(initialAuthMessage)
            ? initialAuthMessage.length
            : undefined
      });
      const byteLength = Buffer.byteLength(initialAuthMessage);
      if (byteLength > WEBSOCKET_REGISTRATION_MAX_BYTES) {
        throw new Error('WebSocket registration exceeds the byte limit');
      }
      const initialMessage = assertWebSocketRegistration(JSON.parse(initialAuthMessage));
      const messageId = initialMessage.id;
      const handshakeClientInfo = initialMessage.clientInfo;

      logDebug('Received WebSocket registration message');

      welcomeHandshakeStage = 'load-feature-flags';
      const [
        webClientCompatEnabled,
        mobileWebProfileEnabled,
        screenShareBitrateCapEnabled
      ] = await Promise.all([
        getAppFeature('features.webClientCompat'),
        getAppFeature('features.mobileWebProfile'),
        getAppFeature('features.screenShareBitrateCap')
      ]);
      welcomeHandshakeStage = 'load-screen-share-bitrate-cap';
      const screenSharePolicy = await resolveCurrentScreenSharePolicy();
      let serverMetadata = toServerIconMetadata(null);
      welcomeHandshakeStage = 'load-e2ee-server-profile-metadata';
      const e2eeMetadata = await getE2eeServerProfileMetadata();
      try {
        welcomeHandshakeStage = 'load-server-icon-metadata';
        const serverIconsEnabled = await isServerIconFeatureEnabled();
        if (serverIconsEnabled) {
          serverMetadata = {
            ...toServerIconMetadata(await getServerIcon()),
            e2ee: e2eeMetadata
          };
        } else {
          serverMetadata = {
            ...serverMetadata,
            e2ee: e2eeMetadata
          };
        }
      } catch (serverIconError) {
        logger.warn(`Failed to resolve server icon metadata for welcome payload: ${serverIconError?.message || serverIconError}`);
        serverMetadata = {
          ...serverMetadata,
          e2ee: e2eeMetadata
        };
      }

      socket.clientContext = buildClientSessionContext({
        reqHeaders: req?.headers || {},
        handshakeClientInfo,
        webClientCompatEnabled,
        mobileWebProfileEnabled
      });

      welcomeHandshakeStage = 'load-user-profile';
      const accountAccess = await resolveAccountAccess(user.id);
      if (accountAccess.mode === 'denied' || accountAccess.mode === 'password_change_required') {
        logWarn('WebSocket rejected for inactive account', {
          ...summarizeSocketUserForLog(user),
          status: accountAccess.status,
          requiresPasswordChange: accountAccess.requiresPasswordChange
        });
        welcomeHandshakeCompleted = true;
        clearTimeout(welcomeHandshakeTimeout);
        socket.close(4403, accountAccess.mode === 'password_change_required' ? PASSWORD_CHANGE_REFUSAL.code : `Account not active: ${accountAccess.status}`);
        return;
      }
      const userProfile = await userProfilesDb.getUserProfile(user.id);
      socket.accountAccessMode = accountAccess.mode;

      user = {
        ...user,
        displayName: resolveSocketUserDisplayName(user, userProfile)
      };

      peerId = createSocketPeerId();
      socket.id = peerId;

      if (socket.clientContext?.clientTypeClaimDowngraded) {
        logWarn('Downgraded claimed electron session to web based on request user-agent evidence', {
          hasPeerId: Boolean(peerId),
          browserFamily: socket.clientContext?.browserFamily || 'unknown'
        });
      }
      if (socket.clientContext?.mobilePolicy?.unsupportedBrowser) {
        logWarn('Unsupported mobile browser detected under constrained profile', {
          hasPeerId: Boolean(peerId),
          browserFamily: socket.clientContext?.browserFamily || 'unknown'
        });
      }

      try {
        welcomeHandshakeStage = 'attach-avatar-metadata';
        user = await attachAvatarMetadataToUser(user);
      } catch (avatarError) {
        logger.warn(`Failed to enrich WebSocket user avatar metadata: ${avatarError?.message || avatarError}`);
      }

      if (isWelcomeConnectionRetired()) return finishRetiredWelcome();

      logInfo('WebSocket authenticated successfully', summarizeSocketUserForLog(user));
      socket.user = user;
      socket.authenticatedSessionId = authenticatedSessionId;
      socket.peerId = peerId;

      addPeer(peerId, socket, user);
      releasePendingSocketStartup(user.id, socket);

      welcomeHandshakeStage = 'build-welcome-payload';
      const welcomeData = assertWelcomePayload({
        wireCompatibilityEpoch: SERVER_WIRE_COMPATIBILITY_EPOCH,
        peerId,
        userId: user.id,
        clientContext: {
          accountAccessMode: accountAccess.mode,
          capabilities: {
            canPublishScreenShare: Boolean(socket.clientContext?.capabilities?.canPublishScreenShare),
            canWatchScreenShare: Boolean(socket.clientContext?.capabilities?.canWatchScreenShare)
          },
          deviceClass: socket.clientContext?.deviceClass || 'unknown',
          featureFlags: {
            mobileWebProfile: Boolean(socket.clientContext?.featureFlags?.mobileWebProfile),
            screenShareBitrateCap: Boolean(screenShareBitrateCapEnabled)
          },
          screenSharePolicy,
          hints: {
            isMobile: socket.clientContext?.hints?.isMobile ?? null,
            viewportWidth: socket.clientContext?.hints?.viewportWidth ?? null,
            viewportHeight: socket.clientContext?.hints?.viewportHeight ?? null,
            effectiveConnectionType: socket.clientContext?.hints?.effectiveConnectionType ?? null,
            saveData: socket.clientContext?.hints?.saveData ?? null
          },
          mobilePolicy: {
            enabled: Boolean(socket.clientContext?.mobilePolicy?.enabled),
            profile: socket.clientContext?.mobilePolicy?.profile || 'default',
            unsupportedBrowser: Boolean(socket.clientContext?.mobilePolicy?.unsupportedBrowser),
            constraints: socket.clientContext?.mobilePolicy?.constraints || null,
            signalingHints: socket.clientContext?.mobilePolicy?.signalingHints || null
          },
          server: serverMetadata,
          e2ee: e2eeMetadata
        }
      });
      welcomeHandshakeStage = 'send-welcome';
      try {
        await sendSocketMessage(socket, {
          event: 'welcome',
          data: welcomeData,
          id: messageId
        });
      } catch (error) {
        if (isRetiredSocketDeliveryError(socket, error)) return finishRetiredWelcome();
        logger.error('WebSocket welcome delivery failed', { error: error.message });
        socket.close(1011, 'Welcome delivery failed');
        return;
      }
      if (isWelcomeConnectionRetired()) return finishRetiredWelcome();
      welcomeHandshakeCompleted = true;
      clearTimeout(welcomeHandshakeTimeout);
      logHandshakeDiagnostic('info', 'WebSocket welcome sent', {
        hasPeerId: Boolean(peerId),
        hasUser: Boolean(user?.id)
      });
      logDebug('WebSocket welcome sent', {
        hasPeerId: Boolean(peerId),
        hasUser: Boolean(user?.id)
      });

      socket.on('message', (msg, isBinary) => {
        void queueAuthenticatedSocketMessage(socket, msg, user, isBinary).then((disposition) => {
          if (disposition === SOCKET_FRAME_CONNECTION_RETIRED) {
            logDebug('Authenticated frame refused after connection retirement', { socketId: socket.id });
          } else if (disposition === SOCKET_FRAME_RUNTIME_REFUSED) {
            logDebug('Authenticated frame refused by serving runtime', { socketId: socket.id });
            if (socket.readyState === 1) socket.close(1012, 'Server is draining');
          }
        }, (error) => {
          if (error?.handled === true) {
            return;
          }
          logger.error('Authenticated WebSocket message handling failed', {
            socketId: socket.id,
            userId: user.id,
            error: error.message,
            stack: error.stack
          });
          if (socket.readyState === 1) {
            socket.close(1011, 'Message handling failed');
          }
        });
      });
  } catch (err) {
    welcomeHandshakeCompleted = true;
    clearTimeout(welcomeHandshakeTimeout);
    if (welcomeHandshakeStage === 'parse-auth-message') {
      logHandshakeDiagnostic('warn', 'Error processing WebSocket auth message', {
        stage: welcomeHandshakeStage,
        message: err.message
      });
      logWarn('Error processing auth message', { message: err.message });
      socket.close(4400, 'Invalid handshake');
    } else {
      logger.error('WebSocket handshake failed on the server', { stage: welcomeHandshakeStage, error: err.message });
      socket.close(1011, 'Handshake failed');
    }
  }

  socket.on('error', (error) => {
    initialAuthMessageWait.cancel();
    if (error?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
      logDebug('WebSocket frame exceeded the transport payload limit', {
        maxPayloadBytes: SOCKET_MAX_PAYLOAD_BYTES
      });
      return;
    }
    logWarn('WebSocket error', { message: error.message });
  });
  }

  function finalizeAuthenticatedSocketClose() {
    if (!closeFinalizationPromise) {
      connectionClosed = true;
      releasePendingSocketStartup(user?.id, socket);
      initialAuthMessageWait?.cancel();
      clearTimeout(welcomeHandshakeTimeout);
      closeFinalizationPromise = retireAuthenticatedSocket(socket, peerId, startupPromise);
    }
    return closeFinalizationPromise;
  }
}

export function retireAuthenticatedSocket(socket, peerId, startupPromise = Promise.resolve()) {
  const existing = authenticatedSocketRetirements.get(socket);
  if (existing) return existing.promise;
  const retirement = { promise: null, error: null };
  authenticatedSocketRetirements.set(socket, retirement);
  retainedAuthenticatedSocketRetirements.add(retirement);
  retirement.promise = (async () => {
    const cleanupFailures = [];
    const deviceCleanup = retireE2eeSocketDevice(socket);
    const queueCleanup = Promise.allSettled([closeAuthenticatedSocketMessageQueue(socket), startupPromise, deviceCleanup]);
    if (runtime.servingRuntimeOwnershipLost || !peerId) {
      cleanupFailures.push(...(await queueCleanup).filter(result => result.status === 'rejected').map(result => result.reason));
      if (cleanupFailures.length) throw new AggregateError(cleanupFailures, 'Socket message cleanup failed');
      return;
    }
    const peerInfo = peerConnections.get(peerId);
    for (const room of allRooms.values()) {
      const peer = room._peers?.get(peerId);
      if (peer) peer.retiring = true;
      if (!room._isTextOnly) room.screenShareWatch.fenceSocketAdmission(socket);
    }
    try {
      const cancelledRoomIds = await cancelConnectionAuthorityTransitions({ connectionId: peerId, deviceId: socket.e2eeDeviceId ?? null, reason: 'socket_close' });
      if (socket.e2eeDeviceId) await publishRoomLeafRemovalRequirementsForDevice({ deviceId: socket.e2eeDeviceId, roomIds: cancelledRoomIds });
      else await publishRoomLeafRemovalRequirements({ roomIds: cancelledRoomIds });
    } catch (error) {
      cleanupFailures.push(error);
    }
    cleanupFailures.push(...(await queueCleanup).filter(result => result.status === 'rejected').map(result => result.reason));
    const mediaRooms = [...allRooms.values()].filter((room) => !room._isTextOnly);
    const call = peerInfo?.user?.id ? callManager.getCallByUserId(peerInfo.user.id) : null;
    const mediaCleanup = Promise.allSettled([
      ...mediaRooms.map((room) => room.screenShareWatch.retireSocketWatches(socket)),
      ...mediaRooms.map((room) => room.closePeer(peerId)),
      ...(call ? [reconcileConversationCallPeerLoss({ callId: call.callId, peerId, userId: peerInfo.user.id })] : [])
    ]);
    logger.debug('WebSocket closed for authenticated peer');

    try { await clearForumFileUploadSession(socket); } catch (error) { cleanupFailures.push(error); }

    if (socket.activeEncryptedUploadSessionId && peerConnections.get(peerId)?.user?.id) {
      try {
        await discardEncryptedFileUploadSession({
          userId: peerConnections.get(peerId).user.id,
          uploadId: socket.activeEncryptedUploadSessionId
        });
        delete socket.activeEncryptedUploadSessionId;
        delete socket.pendingEncryptedUploadId;
      } catch (error) { cleanupFailures.push(error); }
    }

    if (socket.activeTelemetrySession) {
      const orphanedSession = socket.activeTelemetrySession;
      try {
        const telemetryDb = await import('./telemetryDb.js');
        await telemetryDb.endSession({ authority: orphanedSession, status: 'timeout' });
        delete socket.activeTelemetrySession;
        logger.info('Telemetry session timed out on socket close', { sessionId: orphanedSession.sessionId });
      } catch (error) {
        logger.error('Failed to end telemetry session on socket close', { message: error.message });
        cleanupFailures.push(error);
      }
    }

    const results = await mediaCleanup;
    cleanupFailures.push(...results.filter((result) => result.status === 'rejected').map((result) => result.reason));
    if (peerConnections.get(peerId) === peerInfo) removePeer(peerId);
    if (cleanupFailures.length) throw new AggregateError(cleanupFailures, 'Socket media cleanup failed');
  })();
  void retirement.promise.then(
    () => retainedAuthenticatedSocketRetirements.delete(retirement),
    error => { retirement.error = error; }
  );
  return retirement.promise;
}

/**
 * Handle binary file upload messages
 * @param {WebSocket} socket - The WebSocket connection
 * @param {Buffer} binaryData - The binary file data
 * @param {Object} user - The authenticated user
 */
export async function handleBinaryFileUpload(socket, binaryData, user) {
  let chunk;
  try { chunk = decodeRoomUploadChunk(binaryData); }
  catch (error) {
    if (error.code !== UPLOAD_CHUNK_REFUSAL_CODES.invalidChunk) throw error;
    await sendError(socket, { code: error.code, message: error.message });
    socket.close(1002, 'Invalid upload chunk');
    return;
  }
  if (socket.pendingEncryptedUploadId === chunk.uploadId || socket.activeEncryptedUploadSessionId === chunk.uploadId) {
    await handleEncryptedBinaryFileUpload(socket, chunk, user);
    return;
  }
  if (socket.pendingForumUploadId === chunk.uploadId || socket.activeForumUploadSession?.uploadId === chunk.uploadId) {
    const uploadId = chunk.uploadId;
    try {
      if (chunk.kind !== 'forum' || !socket.pendingForumUploadId) throw Object.assign(new Error('Forum upload chunk does not match its active session'), { code: UPLOAD_CHUNK_REFUSAL_CODES.invalidChunk });
      const result = await handleForumFileUploadBinary(socket, Buffer.from(chunk.bytes), user, chunk.chunkIndex);
      await sendSocketMessage(socket, { event: 'fileUploadChunkStored', data: { uploadId: result.uploadId, chunkIndex: result.chunkIndex } });
    } catch (error) {
      await retireForumFileUploadSession(socket, uploadId);
      await sendForumUploadChunkRefused(socket, uploadId, error);
    }
    return;
  }
  if (chunk.kind === 'encrypted') {
    await sendError(socket, { code: 'E2EE_UPLOAD_ERROR', message: 'Upload session is no longer active', details: { uploadId: chunk.uploadId, refusalCode: ATTACHMENT_UPLOAD_REFUSAL_CODES.sessionMissing } });
  } else {
    await sendForumUploadChunkRefused(socket, chunk.uploadId, Object.assign(new Error('Upload session is no longer active'), { code: UPLOAD_CHUNK_REFUSAL_CODES.sessionMissing }));
  }
}

async function sendForumUploadChunkRefused(socket, uploadId, error) {
  logSocketHandlerError(logger, 'Forum upload chunk refused', { uploadId, error: error.message, stack: error.stack }, error);
  if (typeof error.code !== 'string') throw error;
  await sendSocketMessage(socket, { event: 'fileUploadChunkRefused', data: { uploadId, code: error.code, message: clientSocketErrorMessage(error) } });
}

async function handleEncryptedBinaryFileUpload(socket, chunk, user) {
  const uploadId = chunk.uploadId;
  try {
    if (chunk.kind !== 'encrypted' || !socket.pendingEncryptedUploadId) throw Object.assign(new Error('Encrypted upload has already received its last chunk'), { code: UPLOAD_CHUNK_REFUSAL_CODES.invalidChunk });
    const result = await storeEncryptedFileUploadBinary({ userId: user.id, uploadId, chunkIndex: chunk.chunkIndex, binaryData: Buffer.from(chunk.bytes) });
    if (!result.complete) {
      await sendSocketMessage(socket, { event: 'e2eeEncryptedRoomFileChunkStored', data: { uploadId: result.uploadId, chunkIndex: result.chunkIndex } });
      return;
    }
    await sendSocketMessage(socket, { event: 'e2eeEncryptedRoomFileBinaryStored', data: {
      uploadId: result.uploadId, serverProfileId: result.serverProfileId, roomId: result.roomId,
      attachmentId: result.attachmentId, ciphertextSize: result.ciphertextSize, success: true
    } });
  } catch (error) {
    await discardEncryptedFileUploadSession({ userId: user.id, uploadId });
    logSocketHandlerError(logger, 'Encrypted upload chunk refused', { uploadId, error: error.message, stack: error.stack }, error);
    if (typeof error.code !== 'string') throw error;
    await sendError(socket, { code: 'E2EE_UPLOAD_ERROR', message: clientSocketErrorMessage(error), details: { uploadId, refusalCode: error.code } });
  }
}
