import { CLIENT_WIRE_COMPATIBILITY_EPOCH } from '../../server/serverWireCompatibility.js';
import { createNonChatSocketContractRegistry } from '../socket/createNonChatSocketContractRegistry.js';
import { createChatSocketContractRegistry, WIRE_CONVERSATION_EVENTS, WIRE_INGRESS_SOURCE } from '../socket/createChatSocketContractRegistry.js';
import { parseRegistrationId, parsePeerId, parseBetterAuthId, parseServerProfileId } from '../../../shared/idFamilyContract.mjs';
import { claimOwnerFailureReport } from '../shared/createOwnerScope.js';
import {
    assertNoForbiddenRoomDTOFields
} from '../../../shared/roomDtoForbiddenFields.mjs';
import { assertSocketRequestId } from '../../../shared/socketEnvelopeContract.mjs';
import {
    assertAccountAccessMode,
    assertAccountDeletionTasksResponse
} from '../../../shared/accountDeletionContract.mjs';

function describeHandlerError(error) {
    if (!(error instanceof Error)) return { name: 'Error', message: String(error) };
    return {
        name: error.name, message: error.message, code: error.code ?? null,
        command: typeof error.command === 'string' ? error.command : null, stack: error.stack ?? null,
        cause: error.cause ? describeHandlerError(error.cause) : null,
        errors: Array.isArray(error.errors) ? error.errors.map(describeHandlerError) : null
    };
}

function createSocketEventOwnerTable() {
    const entries = new Map();
    const add = (eventName, owner) => {
        entries.set(eventName, Object.freeze({
            eventName: eventName,
            owner: owner.owner,
            sourceDomain: owner.sourceDomain,
            callbackOnly: owner.callbackOnly === true,
            suppressFallback: owner.suppressFallback === true,
            roomScoped: owner.roomScoped === true
        }));
    };
    const addMany = (eventNames, owner) => {
        eventNames.forEach((eventName) => add(eventName, owner));
    };

    addMany(WIRE_CONVERSATION_EVENTS, {
        owner: 'client-v2-conversation-event-owner',
        sourceDomain: 'conversation',
        suppressFallback: true
    });

    addMany([
        'screenShareWatcherRoster',
        'screenShareWatcherDelta',
        'screenShareWatcherLifecycle',
        'screenShareLifecycle'
    ], {
        owner: 'client-v2-realtime-media-event-owner',
        sourceDomain: 'realtime-media',
        roomScoped: true
    });
    addMany([
        'conversationCallIncoming',
        'conversationCallStarted',
        'conversationCallJoined',
        'conversationCallDeclined',
        'conversationCallLeft',
        'conversationCallEnded'
    ], {
        owner: 'client-v2-realtime-media-event-owner',
        sourceDomain: 'realtime-media',
        suppressFallback: true
    });
    add('producerClosed', {
        owner: 'client-v2-realtime-media-event-owner',
        sourceDomain: 'realtime-media'
    });

    addMany([
        'soundboardSoundAdded',
        'soundboardSoundTriggered',
        'soundboardSoundDeleted',
        'soundboardSettingsUpdated'
    ], {
        owner: 'client-v2-soundboard-service',
        sourceDomain: 'soundboard',
        suppressFallback: true
    });

    addMany([
        'roomsChanged',
        'roomDeleted',
        'roomRenamed',
        'peerClosed'
    ], {
        owner: 'client-v2-room-directory-event-owner',
        sourceDomain: 'room'
    });

    addMany([
        'serverMetadataUpdated',
        'userAvatarUpdated',
        'userDisplayNameUpdated'
    ], {
        owner: 'client-v2-profile-session-event-owner',
        sourceDomain: 'profile-session'
    });

    add('error', {
        owner: 'client-v2-socket-error-event-owner',
        sourceDomain: 'socket'
    });

    addMany([
        'e2eeDeviceLinkRequestPending',
        'e2eeDeviceLinkRequestDecided',
        'e2eeUserDeviceIdentityChanged',
        'e2eeRootDelegationCertificateIssued',
        'e2eeRootDelegationCertificateRevoked',
        'e2eeRoomConversationMlsCreated',
        'e2eeRoomAuthorityHead',
        'e2eeRoomLeafRemovalRequired',
        'e2eeRoomConversationExternalJoinInfoPublished',
        'e2eeRoomConversationExternalJoinCommitted',
        'e2eeAuthorityTransitionChanged',
        'e2eeEncryptedRoomHistoryPage',
        'e2eeRoomOwnerAuthority',
        'e2eeEncryptedRoomEventsRead',
        'e2eeEncryptedRoomUnreadCounts',
        'e2eeEncryptedRoomFileUploadSessionCreated',
        'e2eeEncryptedRoomFileUploadDiscarded',
        'e2eeEncryptedRoomFileAttachmentDeleted'
    ], {
        owner: 'client-v2-e2ee-device-linking-manager',
        sourceDomain: 'e2ee',
        suppressFallback: true
    });
    addMany([
        'e2eeEncryptedRoomEventAvailable',
        'e2eeEphemeralRoomEvent',
        'e2eeEncryptedRoomProtocolControlEventStored',
        'e2eeEncryptedRoomFileChunkStored',
        'e2eeEncryptedRoomFileBinaryStored',
        'e2eeEncryptedFileUploaded'
    ], {
        owner: 'client-v2-e2ee-conversation-crypto-manager',
        sourceDomain: 'e2ee',
        suppressFallback: true
    });

    addMany([
        'e2eeRoomHistoryTransferRequestCreated',
        'e2eeRoomHistoryTransferRequests',
        'e2eeRoomHistoryTransferGrantSubmitted',
        'e2eeRoomHistoryTransferGrants',
        'e2eeRoomHistoryTransferRequestRejected',
        'e2eeRoomHistoryTransferImportCompleted',
        'e2eeRoomHistoryTransferRequestPending',
        'e2eeRoomHistoryTransferRequestDecided'
    ], {
        owner: 'client-v2-e2ee-history-transfer-manager',
        sourceDomain: 'e2ee',
        suppressFallback: true
    });

    addMany([
        'newConsumer',
        'producerScore',
        'newProducer',
        'consumerRelationState',
        'roomPeerRoster',
        'consumerClosed',
        'consumerPaused',
        'consumerResumed',
        'consumerLayersChanged',
        'consumerScore',
        'producerKeyframeRequested',
        'transportClosed',
        'createdPeer',
        'voiceSpeakingState'
    ], {
        owner: 'client-v2-active-voice-session-event-owner',
        sourceDomain: 'media',
        roomScoped: true
    });
    addMany([
        'serverMediaStats',
        'serverDiagnostics'
    ], {
        owner: 'client-v2-active-voice-session-event-owner',
        sourceDomain: 'media'
    });

    addMany([
        'ghostConsumer',
        'ghostConsumerClosed',
        'ghostConsumerPaused',
        'ghostConsumerResumed'
    ], {
        owner: 'client-v2-ghost-consumer-event-owner',
        sourceDomain: 'ghost-consumer'
    });

    addMany([
        'welcome',
        'customEmojiCatalogUpdated'
    ], {
        owner: 'client-v2-socket-ingress-dispatcher',
        sourceDomain: 'router'
    });
    addMany([
        'accountDeletionTasks'
    ], {
        owner: 'client-v2-socket-ingress-dispatcher',
        sourceDomain: 'account-deletion',
        suppressFallback: true
    });

    return Object.freeze(Object.fromEntries(entries));
}

const SOCKET_EVENT_OWNER_TABLE = createSocketEventOwnerTable();
const SOCKET_EVENT_OWNERS = Object.freeze(Object.values(SOCKET_EVENT_OWNER_TABLE));
const CHAT_EVENTS = Object.freeze(SOCKET_EVENT_OWNERS
    .filter((entry) => entry.sourceDomain === 'conversation')
    .map((entry) => entry.eventName));
const CALL_EVENTS = Object.freeze(SOCKET_EVENT_OWNERS
    .filter((entry) => entry.sourceDomain === 'realtime-media' && entry.suppressFallback === true)
    .map((entry) => entry.eventName));
const SOUNDBOARD_EVENTS = new Set(SOCKET_EVENT_OWNERS
    .filter((entry) => entry.sourceDomain === 'soundboard')
    .map((entry) => entry.eventName));
const KNOWN_SOCKET_EVENT_NAMES = new Set([...Object.keys(SOCKET_EVENT_OWNER_TABLE), ...Object.keys(createNonChatSocketContractRegistry().getDiagnostics().events), ...Object.keys(createChatSocketContractRegistry().getDiagnostics().events)]);
const UNSOLICITED_MESSAGE_EVENTS = new Set(Object.keys(SOCKET_EVENT_OWNER_TABLE));
const CALLBACK_RESPONSE_EVENTS_TO_PUBLISH = new Set([
    'serverMediaStats',
    'serverDiagnostics'
]);
const MAX_INBOUND_SOCKET_MESSAGE_BYTES = 5_000_000;

function summarizeOversizedInboundEnvelope(rawData) {
    const prefix = typeof rawData === 'string' ? rawData.slice(0, 2048) : '';
    const eventMatch = prefix.match(/"event"\s*:\s*"([^"]{1,160})"/);
    const idMatch = prefix.match(/"id"\s*:\s*("([^"]{1,160})"|[0-9]{1,20})/);
    const eventName = eventMatch ? eventMatch[1] : null;
    const idToken = idMatch ? idMatch[2] || idMatch[1] : null;
    return {
        event: eventName,
        id: idToken && idToken.startsWith('"') && idToken.endsWith('"')
            ? idToken.slice(1, -1)
            : idToken
    };
}
const E2EE_PROTOCOL = 'speakeasy-e2ee-v1';
const E2EE_MLS_PROTOCOL_VERSION = 'mls-1.0';
const E2EE_CIPHERSUITE = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519';
const WELCOME_E2EE_METADATA_FIELDS = Object.freeze([
    'protocol',
    'serverProfileId',
    'ciphersuite',
    'mlsProtocolVersion'
]);
const WELCOME_DATA_FIELDS = Object.freeze([
    'peerId',
    'userId',
    'clientContext',
    'wireCompatibilityEpoch'
]);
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

function assertPlainObject(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`[SocketIngressDispatcher] ${label} must be an object`);
    }
}

function assertExactObject(value, fields, label) {
    assertPlainObject(value, label);
    const expected = [...fields].sort();
    const actual = Object.keys(value).sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        throw new Error(`[SocketIngressDispatcher] ${label} shape is invalid`);
    }
}

function requireMetadataString(value, fieldName) {
    if (typeof value !== 'string') {
        throw new Error(`[SocketIngressDispatcher] welcome E2EE metadata requires ${fieldName}`);
    }
    const normalized = value.trim();
    if (!normalized) {
        throw new Error(`[SocketIngressDispatcher] welcome E2EE metadata requires ${fieldName}`);
    }
    return normalized;
}

function normalizeWelcomeE2eeMetadata(value) {
    assertExactObject(value, WELCOME_E2EE_METADATA_FIELDS, 'welcome clientContext.e2ee');
    const metadata = {
        protocol: requireMetadataString(value.protocol, 'protocol'),
        serverProfileId: parseServerProfileId(value.serverProfileId, 'serverProfileId'),
        ciphersuite: requireMetadataString(value.ciphersuite, 'ciphersuite'),
        mlsProtocolVersion: requireMetadataString(value.mlsProtocolVersion, 'mlsProtocolVersion')
    };

    if (metadata.protocol !== E2EE_PROTOCOL) {
        throw new Error('[SocketIngressDispatcher] welcome E2EE protocol is not supported');
    }
    if (metadata.ciphersuite !== E2EE_CIPHERSUITE) {
        throw new Error('[SocketIngressDispatcher] welcome E2EE ciphersuite is not supported');
    }
    if (metadata.mlsProtocolVersion !== E2EE_MLS_PROTOCOL_VERSION) {
        throw new Error('[SocketIngressDispatcher] welcome E2EE MLS protocol version is not supported');
    }

    return metadata;
}

        const ORDERED_MEDIA_EVENTS = new Set([
    'newConsumer',
    'producerScore',
    'newProducer',
    'consumerRelationState',
    'roomPeerRoster',
    'consumerClosed',
    'consumerPaused',
    'consumerResumed',
    'consumerLayersChanged',
    'consumerScore',
    'producerKeyframeRequested',
    'transportClosed',
    'createdPeer',
    'voiceSpeakingState',
    'producerClosed',
    'ghostConsumer',
    'ghostConsumerClosed',
    'ghostConsumerPaused',
    'ghostConsumerResumed',
    'screenShareWatcherRoster',
    'screenShareWatcherDelta',
    'screenShareWatcherLifecycle',
    'screenShareLifecycle'
]);

export class SocketIngressDispatcher {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('SocketIngressDispatcher requires a dependencies object');
        }

        const requiredFunctions = [
            'getActiveVoiceSession',
            'getClientV2SocketGateway',
            'getActiveServerProfile',
            'setClientId',
            'refreshRooms',
            'applyServerMetadata',
            'setAuthContext',
            'recordE2eeScope',
            'dispatchCustomEvent',
            'getCurrentUser',
            'getAuthToken',
            'resolveSocketCallback',
            'getSocketCallbackDebugKeys',
            'applyScreenSharePolicy',
            'applyCapabilityGates',
            'isHotPathDebugEnabled',
            'onWelcomeAccepted',
            'drainAccountDeletionTasks'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`SocketIngressDispatcher requires function dependency: ${fnName}`);
            }
        }
        this.logger = dependencies.logger;
        this._orderedMediaEventGeneration = null;
        this._accountAccessMode = 'denied';
        this._destroyed = false;
        this._orderedMediaEventChain = Promise.resolve();
        this._orderedMediaEventSequence = 0;
        this._orderedMediaPendingEvents = new Map();
        this._orderedMediaLastQueuedEvent = null;
        this._orderedMediaLastCompletedEvent = null;
        this.elements = dependencies.elements;
        this.getCurrentUser = dependencies.getCurrentUser;
        this.getAuthToken = dependencies.getAuthToken;
        this.clientId = dependencies.clientId;
        this.getActiveVoiceSession = dependencies.getActiveVoiceSession;
        this.getClientV2SocketGateway = dependencies.getClientV2SocketGateway;
        this.getActiveServerProfile = dependencies.getActiveServerProfile;
        this.setClientId = dependencies.setClientId;
        this.refreshRooms = dependencies.refreshRooms;
        this.applyServerMetadata = dependencies.applyServerMetadata;
        this.setAuthContext = dependencies.setAuthContext;
        this.recordE2eeScope = dependencies.recordE2eeScope;
        this.dispatchCustomEvent = dependencies.dispatchCustomEvent;
        this.resolveSocketCallback = dependencies.resolveSocketCallback;
        this.getSocketCallbackDebugKeys = dependencies.getSocketCallbackDebugKeys;
        this.applyScreenSharePolicy = dependencies.applyScreenSharePolicy;
        this.applyCapabilityGates = dependencies.applyCapabilityGates;
        this.isHotPathDebugEnabled = dependencies.isHotPathDebugEnabled;
        this.onWelcomeAccepted = dependencies.onWelcomeAccepted;
        this.drainAccountDeletionTasks = dependencies.drainAccountDeletionTasks;
        this.activeVoiceSession = null; // Will be set when VoiceSession is created
    }

    setActiveVoiceSession(activeVoiceSession) {
        this.activeVoiceSession = activeVoiceSession;
        this.logger.client.debug('[SocketIngressDispatcher] VoiceSession registered', {
            roomId: (activeVoiceSession?.roomId ?? '') || null
        });
    }

    hotPathDebug(...args) {
        if (!this.isHotPathDebugEnabled()) {
            return;
        }

        this.logger.client.debug(...args);
    }

    summarizeMessageForLog(msg) {
        const data = msg?.data;
        const appData = data?.appData;

        return {
            event: msg?.event,
            id: msg?.id,
            hasData: !!data,
            dataLength: Array.isArray(data) || typeof data === 'string' ? data.length : undefined,
            kind: data?.kind,
            hasRoomId: typeof data?.roomId === 'string' && data.roomId.length > 0,
            hasPeerId: typeof data?.peerId === 'string' && data.peerId.length > 0,
            hasProducerId: typeof data?.producerId === 'string' && data.producerId.length > 0,
            appDataKeyCount: appData && typeof appData === 'object' ? Object.keys(appData).length : 0
        };
    }

    logIncomingMessage(msg) {
        if (!this.isHotPathDebugEnabled()) {
            return;
        }

        this.logger.client.debug('[SocketIngressDispatcher] WebSocket message received:', this.summarizeMessageForLog(msg));
    }

    endIngressConnection(context = {}) {
        const gateway = this.getClientV2SocketGateway();
        if (!gateway || typeof gateway.endIngressConnection !== 'function') {
            throw new Error('[SocketIngressDispatcher] SocketGateway.endIngressConnection is required');
        }
        return gateway.endIngressConnection(context);
    }

    _resetOrderedMediaDiagnostics(connectionGeneration) {
        this._orderedMediaEventGeneration = connectionGeneration;
        this._orderedMediaEventChain = Promise.resolve();
        this._orderedMediaEventSequence = 0;
        this._orderedMediaPendingEvents.clear();
        this._orderedMediaLastQueuedEvent = null;
        this._orderedMediaLastCompletedEvent = null;
    }

    getOrderedMediaDiagnostics() {
        const nowMs = Date.now();
        const oldestPendingEvent = this._orderedMediaPendingEvents.values().next().value || null;
        const oldestQueuedAtMs = oldestPendingEvent?.queuedAtMs ?? null;
        return Object.freeze({
            connectionGeneration: this._orderedMediaEventGeneration,
            pendingCount: this._orderedMediaPendingEvents.size,
            oldestPendingAgeMs: oldestQueuedAtMs === null ? null : Math.max(0, nowMs - oldestQueuedAtMs),
            lastQueuedEvent: this._orderedMediaLastQueuedEvent,
            lastCompletedEvent: this._orderedMediaLastCompletedEvent
        });
    }

    setupMessageHandler(socket) {
        const gateway = this.getClientV2SocketGateway();
        if (!gateway || typeof gateway.beginIngressConnection !== 'function') {
            throw new Error('[SocketIngressDispatcher] SocketGateway.beginIngressConnection is required');
        }
        const connectionGeneration = gateway.beginIngressConnection({
            reason: 'new-socket-connection'
        });
        this._accountAccessMode = 'denied';
        this._resetOrderedMediaDiagnostics(connectionGeneration);
        const clientProfileId = (this.getActiveServerProfile()?.id || '');
        if (!clientProfileId) {
            throw new Error('[SocketIngressDispatcher] Active client profile is required for ingress setup');
        }
        socket.onmessage = async (event) => {
            if (!gateway.isConnectionGenerationCurrent(connectionGeneration)) {
                this.logger.client.debug('[SocketIngressDispatcher] Dropping stale WebSocket message', {
                    connectionGeneration,
                    currentConnectionGeneration: gateway.getState?.().connectionGeneration ?? null
                });
                if (socket && typeof socket.close === 'function') {
                    socket.close(4408, 'Stale socket connection');
                }
                return;
            }
            if (!this.isIngressHealthy()) {
                const gatewayState = gateway.getState?.() || null;
                this.logger.client.error('[SocketIngressDispatcher] Dropping WebSocket message because ingress is unhealthy', {
                    readyState: Number(socket?.readyState),
                    payloadLength: typeof event?.data === 'string' ? event.data.length : null,
                    connectionState: gatewayState?.connectionState || null,
                    connectionGeneration,
                    healthy: gatewayState?.healthy === true,
                    inboundHealthy: gatewayState?.inbound?.healthy === true,
                    fatalError: gatewayState?.inbound?.fatalError?.message || null,
                    fatalReason: gatewayState?.inbound?.fatalContext?.reason || null
                });
                if (socket && typeof socket.close === 'function') {
                    socket.close(4409, 'Socket ingress unhealthy');
                }
                return;
            }

            try {
                gateway.assertConnectionGeneration(connectionGeneration, 'socket message parse');
                const msg = this.parseInboundMessage(event?.data, connectionGeneration, clientProfileId);
                if (msg !== null) await this.routeMessage(msg, socket);
                gateway.assertConnectionGeneration(connectionGeneration, 'socket message completion');
            } catch (err) {
                const envelope = typeof event?.data === 'string'
                    ? summarizeOversizedInboundEnvelope(event.data)
                    : { event: null, id: null };
                const handlerFailure = gateway.isInboundHandlerFailure(err);
                if (handlerFailure) {
                    const unreportedFailures = err.failures.filter(failure => {
                        const record = claimOwnerFailureReport(failure);
                        const original = claimOwnerFailureReport(failure.error);
                        return record && original;
                    });
                    if (unreportedFailures.length) this.logger.client.error('[SocketIngressDispatcher] Inbound handler failed', {
                        failures: unreportedFailures.map(failure => ({ owner: failure.owner, error: describeHandlerError(failure.error) })),
                        event: envelope.event, id: envelope.id, connectionGeneration
                    });
                }
                const describeDispatchError = (error) => ({
                    event: envelope.event,
                    id: envelope.id,
                    payloadLength: typeof event?.data === 'string' ? event.data.length : null,
                    connectionGeneration,
                    error: error?.message || String(error),
                    code: error?.code || null,
                    stack: error?.stack || null
                });
                const stale = !gateway.isConnectionGenerationCurrent(connectionGeneration);
                const interruption = handlerFailure ? err.interruption : err;
                if (gateway.isOwnedIngressCancellation(interruption, connectionGeneration)) {
                    this.logger.client.debug('[SocketIngressDispatcher] Ingress dispatch cancelled by its connection lease', describeDispatchError(interruption));
                    if (stale && socket && typeof socket.close === 'function') {
                        socket.close();
                    }
                    return Object.freeze({ disposition: 'cancelled', connectionGeneration });
                }
                if (stale) {
                    this.logger.client.debug('[SocketIngressDispatcher] Ingress dispatch aborted by a stale connection generation; closing WebSocket', describeDispatchError(err));
                    if (socket && typeof socket.close === 'function') {
                        socket.close();
                    }
                    return;
                }
                const ingressError = handlerFailure ? err.interruption : err;
                if (ingressError === null) {
                    return;
                }
                this.logger.client.error('[SocketIngressDispatcher] Fatal ingress dispatch error; closing WebSocket', describeDispatchError(ingressError));
                this.markIngressFatal(ingressError, {
                    source: 'SocketIngressDispatcher.setupMessageHandler',
                    operation: 'socket-message',
                    eventName: typeof ingressError?.eventName === 'string' ? ingressError.eventName : null,
                    connectionGeneration,
                    reason: ingressError?.code || 'socket-ingress-dispatch-error'
                });
                if (socket && typeof socket.close === 'function') {
                    socket.close();
                }
            }
        };
    }

    parseInboundMessage(rawData, connectionGeneration, clientProfileId) {
        if (typeof rawData !== 'string') {
            throw new Error('[SocketIngressDispatcher] WebSocket payload must be text');
        }

        if (rawData.length === 0 || rawData.length > MAX_INBOUND_SOCKET_MESSAGE_BYTES) {
            const envelope = summarizeOversizedInboundEnvelope(rawData);
            throw new Error(`[SocketIngressDispatcher] WebSocket payload size is invalid: ${rawData.length} event=${envelope.event || '(unknown)'} id=${envelope.id || '(missing)'}`);
        }

        let msg;
        try {
            msg = JSON.parse(rawData);
        } catch (err) {
            const error = new Error(`[SocketIngressDispatcher] WebSocket payload must be JSON: ${err?.message || String(err)}`);
            error.cause = err;
            throw error;
        }

        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
            throw new Error('[SocketIngressDispatcher] WebSocket message envelope must be an object');
        }

        const hasId = this._isValidInboundMessageId(msg.id, msg.event);
        const hasEvent = typeof msg.event === 'string' && msg.event.trim().length > 0;

        if (!hasId && !hasEvent) {
            throw new Error('[SocketIngressDispatcher] WebSocket message requires id or event');
        }

        if (msg.id !== undefined && !hasId) {
            throw new Error('[SocketIngressDispatcher] WebSocket message id is invalid');
        }

        if (hasEvent) {
            msg.event = msg.event.trim();
        }

        if (!hasId && !this.isAllowedUnsolicitedEvent(msg.event)) {
            if (!KNOWN_SOCKET_EVENT_NAMES.has(msg.event)) {
                this.getClientV2SocketGateway().recordInboundTolerance({ kind: 'unknown-event', eventName: msg.event, connectionGeneration });
                this.logger.client.debug('[SocketIngressDispatcher] Unknown WebSocket event ignored', msg.event);
                return null;
            }
            this.recordInboundEventRejected({
                event: msg.event,
                direction: 'push',
                source: 'SocketIngressDispatcher',
                sourceDomain: 'router',
                reason: 'unexpected-unsolicited-event',
                errors: [`Unexpected unsolicited WebSocket event rejected: ${msg.event}`]
            }, connectionGeneration);
            throw new Error(`[SocketIngressDispatcher] Unexpected unsolicited WebSocket event rejected: ${msg.event}`);
        }
        Object.defineProperty(msg, 'connectionGeneration', {
            value: connectionGeneration,
            enumerable: false
        });
        Object.defineProperty(msg, 'clientProfileId', {
            value: clientProfileId,
            enumerable: false
        });
        return msg;
    }

    isIngressHealthy() {
        const gateway = this.getClientV2SocketGateway();
        if (!gateway || typeof gateway.isHealthy !== 'function') {
            return true;
        }
        return gateway.isHealthy() === true;
    }

    markIngressFatal(error, context = {}) {
        const gateway = this.getClientV2SocketGateway();
        if (gateway && typeof gateway.markIngressFatal === 'function') {
            gateway.markIngressFatal(error, context);
        }
    }

    _isValidInboundMessageId(messageId, event) {
        try {
            if (event === 'welcome') return parseRegistrationId(messageId, 'welcome id') === '1';
            return assertSocketRequestId(messageId, 'Client V2 inbound response id') !== null;
        } catch (_error) {
            return false;
        }
    }

    isAllowedUnsolicitedEvent(eventName) {
        return typeof eventName === 'string' && UNSOLICITED_MESSAGE_EVENTS.has(eventName);
    }

    getSocketEventOwner(eventName) {
        return SOCKET_EVENT_OWNER_TABLE[String(eventName || '').trim()] || null;
    }

    async routeMessage(msg, socket) {
        const gateway = this.getClientV2SocketGateway();
        gateway.assertConnectionGeneration(
            msg?.connectionGeneration,
            'routeMessage'
        );
        this.logIncomingMessage(msg);
        const eventOwner = this.getSocketEventOwner(msg.event);
        if (msg.event === 'screenShareWatchResult' && msg.id !== undefined && msg.id !== null) {
            await this._orderedMediaEventChain;
            gateway.assertConnectionGeneration(
                msg.connectionGeneration,
                'screenShareWatchResult ordered media barrier'
            );
        }

        // Special handling for consumer-related messages that might be ghost consumers
        if (this.isHotPathDebugEnabled() && (msg.event === 'newConsumer' || msg.event === 'ghostConsumer')) {
            const activeVoiceSession = this.activeVoiceSession || this.getActiveVoiceSession();
            this.logger.client.debug(`[SocketIngressDispatcher] Consumer message received: ${msg.event}`, {
                ...this.summarizeMessageForLog(msg),
                hasActiveVoiceSession: !!activeVoiceSession
            });
        }

        // Handle welcome message from server
        if (msg.event === 'welcome') {
            await this.handleWelcomeMessage(msg, socket);
            return;
        }

        const callbackResolved = this.handleCallbackResponse(msg, socket);
        if (callbackResolved) {
            if (!eventOwner || eventOwner.callbackOnly || !CALLBACK_RESPONSE_EVENTS_TO_PUBLISH.has(msg.event)) return;
        }
        if (msg.id !== undefined && msg.id !== null && !callbackResolved) {
            // A response whose callback is no longer pending means the requester
            // already received a timeout error for it; dropping the late reply is
            // correct-by-contract and must not tear down the connection.
            this.recordInboundEventRejected({
                event: msg.event || null,
                id: msg.id,
                direction: 'response',
                source: 'SocketIngressDispatcher',
                sourceDomain: eventOwner?.sourceDomain || 'router',
                reason: 'orphan-callback-response',
                errors: [`Orphan WebSocket callback response dropped for ${msg.event || 'unknown event'} (${msg.id})`]
            }, msg.connectionGeneration);
            this.logger.client.error('[SocketIngressDispatcher] Orphan WebSocket callback response dropped', {
                event: msg.event || null,
                id: msg.id
            });
            return;
        }

        if (this._accountAccessMode === 'account_deletion_cleanup' && msg.event !== 'accountDeletionTasks') {
            this.logger.client.debug('[SocketIngressDispatcher] Ignoring non-cleanup event in account deletion mode', {
                event: msg.event || null
            });
            return;
        }

        // Handle specific events that should work even without a VoiceSession
        if (msg.event === 'roomsChanged') {
            await this.publishClientV2InboundEvent(msg, eventOwner);
            return;
        }

        if (msg.event === 'roomDeleted') {
            await this.publishClientV2InboundEvent(msg, eventOwner);
            return;
        }

        if (msg.event === 'roomRenamed') {
            await this.publishClientV2InboundEvent(msg, eventOwner);
            return;
        }

        if (msg.event === 'peerClosed') {
            await this.publishClientV2InboundEvent(msg, eventOwner);
            return;
        }

        if (msg.event === 'serverMetadataUpdated') {
            await this.publishClientV2InboundEvent(msg, eventOwner);
            return;
        }

        if (msg.event === 'error') {
            await this.publishClientV2InboundEvent({
                ...msg,
                connectionGeneration: msg.connectionGeneration,
                data: msg.data || { error: msg.error || null }
            }, eventOwner);
            return;
        }

        if (msg.event === 'userAvatarUpdated') {
            await this.publishClientV2InboundEvent(msg, eventOwner);
            return;
        }

        if (msg.event === 'userDisplayNameUpdated') {
            await this.publishClientV2InboundEvent(msg, eventOwner);
            return;
        }

        if (eventOwner?.sourceDomain === 'e2ee') {
            if (eventOwner.owner !== 'client-v2-e2ee-conversation-crypto-manager') {
                this.dispatchCustomEvent(msg.event, msg.data || {});
            }
            await this.publishClientV2InboundEvent(msg, eventOwner);
            return;
        }

        // Handle call-related events
        if (this.isCallEvent(msg.event)) {
            await this.publishClientV2InboundEvent(msg, eventOwner);
            return;
        }

        if (SOUNDBOARD_EVENTS.has(msg.event)) {
            await this.publishClientV2InboundEvent(msg, eventOwner);
            return;
        }

        if (msg.event === 'customEmojiCatalogUpdated') {
            this.handleCustomEmojiCatalogUpdated(msg);
            return;
        }
        if (msg.event === 'accountDeletionTasks') {
            const response = assertAccountDeletionTasksResponse(msg.data);
            const currentUserId = String(this.getCurrentUser()?.id || '');
            const executableTasks = this._accountAccessMode === 'normal'
                ? response.tasks.filter((task) => task.details.targetUserId !== currentUserId)
                : response.tasks;
            await this.drainAccountDeletionTasks(executableTasks);
            this.dispatchCustomEvent('account-deletion-tasks-changed', response);
            return;
        }

        // Handle chat-related events
        if (this.isChatEvent(msg.event)) {
            await this.handleChatMessage(msg);
            return;
        }

        // Handle ghostConsumer events - these need to go to MultiRoomManager, not VoiceSession
        if (msg.event === 'ghostConsumer') {
            await this.publishClientV2InboundEvent(msg, eventOwner);
            return;
        }

        // Handle ghostConsumerClosed events - cleanup ghost room when producer stops
        if (msg.event === 'ghostConsumerClosed') {
            await this.publishClientV2InboundEvent(msg, eventOwner);
            return;
        }

        // Handle watched-producer pause/resume state for ghost consumers
        if (msg.event === 'ghostConsumerPaused' || msg.event === 'ghostConsumerResumed') {
            await this.publishClientV2InboundEvent(msg, eventOwner);
            return;
        }

        // Handle producerClosed events - may need to cleanup ghost rooms
        if (msg.event === 'producerClosed') {
            this.hotPathDebug('[SocketIngressDispatcher] producerClosed received:', {
                hasProducerId: typeof msg.data?.producerId === 'string' && msg.data.producerId.length > 0,
                hasId: !!msg.id
            });
            await this.publishClientV2InboundEvent(msg, eventOwner);
            return;
        }

        if (eventOwner?.sourceDomain === 'realtime-media' && eventOwner.roomScoped === true) {
            await this.publishClientV2InboundEvent(msg, eventOwner);
            return;
        }

        if (eventOwner?.sourceDomain === 'media') {
            await this.publishClientV2InboundEvent(msg, eventOwner);
            return;
        }

        if (eventOwner) {
            this.recordInboundEventRejected({
                event: msg.event,
                id: msg.id ?? null,
                direction: msg.id !== undefined && msg.id !== null ? 'response' : 'push',
                source: 'SocketIngressDispatcher',
                sourceDomain: eventOwner.sourceDomain,
                reason: 'registered-event-has-no-route',
                errors: [`Registered WebSocket event ${msg.event} has no explicit SocketIngressDispatcher route`]
            }, msg.connectionGeneration);
            throw new Error(`[SocketIngressDispatcher] Registered WebSocket event has no explicit route: ${msg.event}`);
        }
    }

    async handleWelcomeMessage(msg, socket) {
        const connectionGeneration = msg.connectionGeneration;
        const gateway = this.getClientV2SocketGateway();
        const clientProfileId = (msg.clientProfileId || '');
        if (!clientProfileId) {
            throw new Error('[SocketIngressDispatcher] welcome requires immutable clientProfileId');
        }
        gateway.assertConnectionGeneration(connectionGeneration, 'welcome start');
        assertExactObject(msg.data, WELCOME_DATA_FIELDS, 'welcome data');
        if (!Number.isSafeInteger(msg.data.wireCompatibilityEpoch) || msg.data.wireCompatibilityEpoch < 1 || msg.data.wireCompatibilityEpoch !== CLIENT_WIRE_COMPATIBILITY_EPOCH) {
            const error = new Error('Server wire compatibility epoch does not match this client');
            error.code = 'WIRE_COMPATIBILITY_EPOCH_MISMATCH';
            throw error;
        }
        parsePeerId(msg.data.peerId, 'welcome peerId');
        const welcomeUserId = parseBetterAuthId(msg.data.userId, 'welcome userId');

        const clientContext = msg.data?.clientContext;
        assertNoForbiddenRoomDTOFields(clientContext, '[SocketIngressDispatcher] welcome clientContext', {
            recursive: false
        });
        assertExactObject(clientContext, WELCOME_CLIENT_CONTEXT_FIELDS, 'welcome clientContext');
        assertExactObject(clientContext.capabilities, WELCOME_CAPABILITY_FIELDS, 'welcome clientContext.capabilities');
        for (const field of WELCOME_CAPABILITY_FIELDS) {
            if (typeof clientContext.capabilities[field] !== 'boolean') {
                throw new Error(`[SocketIngressDispatcher] welcome capability ${field} must be boolean`);
            }
        }
        assertAccountAccessMode(clientContext.accountAccessMode);
        this._accountAccessMode = clientContext.accountAccessMode;
        const e2eeMetadata = normalizeWelcomeE2eeMetadata(clientContext.e2ee);
        const authenticatedUser = this.getCurrentUser();
        const authenticatedUserId = authenticatedUser === null || authenticatedUser === undefined
            ? null : parseBetterAuthId(authenticatedUser.id, 'authenticated welcome userId');
        let welcomeAccepted = false;
        if (authenticatedUser) {
            if (!authenticatedUserId) {
                throw new Error('[SocketIngressDispatcher] authenticated session requires currentUser.id');
            }
            if (!welcomeUserId) {
                throw new Error('[SocketIngressDispatcher] welcome payload requires data.userId for authenticated sessions');
            }
            if (welcomeUserId !== authenticatedUserId) {
                const error = new Error('[SocketIngressDispatcher] welcome userId does not match the authenticated user');
                error.code = 'CLIENT_V2_WELCOME_USER_MISMATCH';
                throw error;
            }
            gateway.assertConnectionGeneration(connectionGeneration, 'welcome E2EE scope pin');
            await this.recordE2eeScope(clientProfileId, {
                serverProfileId: e2eeMetadata.serverProfileId,
                userId: authenticatedUserId
            });
            gateway.assertConnectionGeneration(connectionGeneration, 'welcome E2EE scope persisted');
        }
        const serverPeerId = typeof msg.data?.peerId === 'string' ? msg.data.peerId : '';
        const welcomeClientId = serverPeerId || this.clientId;
        if (serverPeerId && serverPeerId !== this.clientId) {
            gateway.assertConnectionGeneration(connectionGeneration, 'welcome client identity');
            this.setClientId(serverPeerId);
        }

        const screenSharePolicy = clientContext.screenSharePolicy;
        const serverMetadata = clientContext.server;
        this.logger.client.debug('[SocketIngressDispatcher] Received welcome message', {
            hasServerPeerId: Boolean(welcomeClientId),
            hasScreenSharePolicy: !!screenSharePolicy,
            hasServerMetadata: !!serverMetadata,
            hasE2eeServerProfileId: Boolean(e2eeMetadata.serverProfileId)
        });
        if (screenSharePolicy && typeof screenSharePolicy === 'object') {
            const featureFlags = clientContext.featureFlags;
            if (!featureFlags || typeof featureFlags !== 'object' || Array.isArray(featureFlags)) {
                throw new Error('[SocketIngressDispatcher] welcome screenSharePolicy requires clientContext.featureFlags');
            }
            gateway.assertConnectionGeneration(connectionGeneration, 'welcome screen-share policy');
            this.applyScreenSharePolicy(screenSharePolicy, featureFlags);
        }
        if (serverMetadata && typeof serverMetadata === 'object') {
            await this.applyServerMetadata(serverMetadata, { connectionGeneration });
            gateway.assertConnectionGeneration(connectionGeneration, 'welcome server metadata');
            this.dispatchCustomEvent('server-metadata-updated', serverMetadata);
        }
        const mobilePolicy = clientContext.mobilePolicy;
        if (mobilePolicy && typeof mobilePolicy === 'object') {
            gateway.assertConnectionGeneration(connectionGeneration, 'welcome mobile policy');
            this.applyCapabilityGates({
                mobilePolicy,
                deviceClass: clientContext.deviceClass,
                canPublishScreenShare: Boolean(clientContext.capabilities?.canPublishScreenShare)
            });
            gateway.assertConnectionGeneration(connectionGeneration, 'welcome mobile policy event');
            this.dispatchCustomEvent('mobile-policy-updated', {
                mobilePolicy,
                deviceClass: clientContext.deviceClass
            });
        }

        gateway.assertConnectionGeneration(connectionGeneration, 'welcome connection presentation');
        if (this.elements.$txtConnection) {
            this.elements.$txtConnection.textContent = 'Connected';
        }

        const cleanupMode = clientContext.accountAccessMode === 'account_deletion_cleanup';
        const result = cleanupMode
            ? { data: [] }
            : await this.refreshRooms(socket, welcomeClientId, {
                connectionGeneration,
                assertBeforeApply: () => {
                    gateway.assertConnectionGeneration(connectionGeneration, 'welcome room snapshot apply');
                }
            });
        gateway.assertConnectionGeneration(connectionGeneration, 'welcome room refresh');

        if (authenticatedUser) {
            if (!result || !Array.isArray(result.data)) {
                throw new Error('[SocketIngressDispatcher] welcome room refresh must return a room array');
            }
            gateway.assertConnectionGeneration(connectionGeneration, 'welcome auth context');
            this.setAuthContext({
                token: this.getAuthToken(),
                socket,
                userId: authenticatedUserId
            });
            this.logger.client.debug('[SocketIngressDispatcher] Auth context updated from welcome payload', {
                hasUserId: true
            });
            await this.onWelcomeAccepted({
                socket,
                clientId: welcomeClientId,
                serverProfileId: e2eeMetadata.serverProfileId,
                userId: authenticatedUserId,
                clientProfileId,
                connectionGeneration,
                accountAccessMode: clientContext.accountAccessMode
            });
            const taskResponse = await gateway.request('listAccountDeletionTasks', {}, {
                owner: 'client-v2-socket-ingress-dispatcher',
                expectedConnectionGeneration: connectionGeneration
            });
            gateway.assertConnectionGeneration(connectionGeneration, 'account deletion startup task list');
            const deletionTasks = assertAccountDeletionTasksResponse(taskResponse.data);
            await this.drainAccountDeletionTasks(deletionTasks.tasks);
            if (cleanupMode) {
                this.dispatchCustomEvent('account-deletion-cleanup-ready', deletionTasks);
            }
            welcomeAccepted = true;
            gateway.assertConnectionGeneration(connectionGeneration, 'welcome accepted callback');
            gateway.assertConnectionGeneration(connectionGeneration, 'welcome E2EE ready event');
            this.dispatchCustomEvent('e2ee-server-profile-ready', {
                ...e2eeMetadata,
                userId: authenticatedUserId,
                clientProfileId,
                connectionGeneration,
                accountAccessMode: clientContext.accountAccessMode
            });
        }

        if (!welcomeAccepted) {
            await this.onWelcomeAccepted({
                socket,
                clientId: welcomeClientId,
                serverProfileId: e2eeMetadata.serverProfileId,
                userId: welcomeUserId,
                clientProfileId,
                connectionGeneration,
            });
        }
        gateway.assertConnectionGeneration(connectionGeneration, 'welcome acceptance');
    }
    isChatEvent(eventName) {
        return CHAT_EVENTS.includes(eventName);
    }

    async publishClientV2InboundEvent(msg, eventOwner = null) {
        if (this._destroyed) {
            throw new Error('[SocketIngressDispatcher] Cannot publish after destroy');
        }
        const gateway = this.getClientV2SocketGateway();
        const eventName = typeof msg?.event === 'string' ? msg.event : null;
        if (!gateway || typeof gateway.publishInboundEvent !== 'function') {
            throw new Error(`[SocketIngressDispatcher] Client V2 socket gateway unavailable for ${eventName || 'unknown event'}`);
        }

        const publish = () => gateway.publishInboundEvent({
            event: eventName,
            id: msg?.id ?? null,
            direction: msg?.id !== undefined && msg?.id !== null ? 'response' : 'push',
            data: msg?.data || {},
            receivedAt: new Date().toISOString(),
            source: WIRE_INGRESS_SOURCE,
            sourceDomain: eventOwner?.sourceDomain || 'conversation'
        }, {
            connectionGeneration: msg?.connectionGeneration
        });

        if (!eventName || !ORDERED_MEDIA_EVENTS.has(eventName)) {
            return await publish();
        }

        const connectionGeneration = msg?.connectionGeneration;
        gateway.assertConnectionGeneration(connectionGeneration, `${eventName} ordered media enqueue`);
        if (this._orderedMediaEventGeneration !== connectionGeneration) {
            this._resetOrderedMediaDiagnostics(connectionGeneration);
        }
        const sequence = this._orderedMediaEventSequence + 1;
        this._orderedMediaEventSequence = sequence;
        this._orderedMediaPendingEvents.set(sequence, {
            queuedAtMs: Date.now()
        });
        this._orderedMediaLastQueuedEvent = eventName;
        const publishCurrent = () => {
            if (this._destroyed) {
                throw new Error('[SocketIngressDispatcher] Ordered media publish became stale after destroy');
            }
            gateway.assertConnectionGeneration(connectionGeneration, `${eventName} ordered media publish`);
            return publish();
        };
        const runPromise = this._orderedMediaEventChain.then(publishCurrent);
        this._orderedMediaEventChain = runPromise.catch(() => {});
        try {
            return await runPromise;
        } finally {
            if (this._orderedMediaEventGeneration === connectionGeneration) {
                this._orderedMediaPendingEvents.delete(sequence);
                this._orderedMediaLastCompletedEvent = eventName;
            }
        }
    }

    recordInboundEventRejected(event, connectionGeneration = event?.connectionGeneration) {
        const gateway = this.getClientV2SocketGateway();
        if (!gateway || typeof gateway.recordInboundEventRejected !== 'function') {
            return;
        }
        gateway.recordInboundEventRejected({
            ...event,
            connectionGeneration
        });
    }

    async handleChatMessage(msg) {
        this.hotPathDebug('[SocketIngressDispatcher] Handling chat message:', msg.event);
        await this.publishClientV2InboundEvent(msg, this.getSocketEventOwner(msg.event));
    }

    handleCallbackResponse(msg, socket) {
        const hasMessageId = msg?.id !== undefined && msg?.id !== null;
        if (hasMessageId) {
            this.hotPathDebug('[SocketIngressDispatcher] Attempting to resolve callback via injected resolver:', msg.id);
            this.hotPathDebug('[SocketIngressDispatcher] Available injected callback IDs:', this.getSocketCallbackDebugKeys());
            try {
                const resolved = this.resolveSocketCallback(msg);
                if (resolved) {
                    this.hotPathDebug('[SocketIngressDispatcher] Callback resolved successfully via injected resolver:', msg.id);
                    return true; // Callback was resolved
                }
            } catch (err) {
                const error = new Error(`[SocketIngressDispatcher] Error resolving callback for ${String(msg.id)}: ${err?.message || String(err)}`);
                error.cause = err;
                throw error;
            }
        }
        if (hasMessageId && !socket?._activeVoiceSession) {
            this.logger.client.warn('[SocketIngressDispatcher] No injected callback found for message id:', msg.id, 'Active callback IDs:', this.getSocketCallbackDebugKeys());
        }
        return false; // No callback was resolved
    }

    destroy() {
        this._destroyed = true;
        this._accountAccessMode = 'denied';
        this.activeVoiceSession = null;
        this._resetOrderedMediaDiagnostics(null);
    }

    // Public methods
    updateClientId(clientId) {
        this.clientId = clientId;
    }

    isCallEvent(eventName) {
        return CALL_EVENTS.includes(eventName);
    }
}
