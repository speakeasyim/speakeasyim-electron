import { PASSWORD_CHANGE_REFUSAL } from '../../shared/websocketAdmissionContract.mjs';
import { readServerWireCompatibility } from '../server/serverWireCompatibility.js';
import { ServerOriginUtils } from '../utils.js';
import { sendSocketMessage } from '../socketHandlers/socketMessages.js';
import { assertWebSocketRegistration } from '../../shared/websocketRegistrationContract.mjs';

const CONNECTION_HEARTBEAT_INTERVAL_MS = 20000;
const CONNECTION_HEARTBEAT_TIMEOUT_MS = 10000;

function connectResult(outcome, reason = null) {
    return Object.freeze({ outcome, reason });
}

function resolveNavigatorPlatform(navInfo) {
    if (navInfo?.userAgentData?.platform) {
        return navInfo.userAgentData.platform;
    }
    if (navInfo?.platform) {
        return navInfo.platform;
    }
    return '';
}

export class ConnectionManager {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('ConnectionManager requires a dependencies object');
        }

        const requiredFunctions = [
            'refreshRooms',
            'addGlobalEventListener',
            'removeGlobalEventListener',
            'activateChatTab',
            'setGlobalSocketRefs',
            'clearGlobalSocketRefs',
            'retireSocketRequests',
            'createWebSocket',
            'fetch',
            'getActiveVoiceSession',
            'getRealtimeSession',
            'getConnectionGeneration',
            'getMultiRoomManager',
            'getServerSidebarManager',
            'getChatUI',
            'resetRoomSessionState',
            'getCurrentLocation',
            'getActiveServerProfile',
            'getNavigatorInfo',
            'getViewportSize',
            'hasElectronBridge',
            'showAlert',
            'scheduleTimeout',
            'clearScheduledTimeout',
            'readMonotonicTimeMs'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`ConnectionManager requires function dependency: ${fnName}`);
            }
        }
        const connectionAuthOperations = dependencies.connectionAuthOperations;
        if (!connectionAuthOperations || typeof connectionAuthOperations !== 'object') {
            throw new Error('ConnectionManager requires connectionAuthOperations dependency');
        }
        const requiredAuthOperationNames = [
            'getCurrentUser',
            'getAuthToken',
            'captureConnectionAuthScope',
            'assertConnectionAuthScope',
            'releaseConnectionAuthScope',
            'refreshAuthSession'
        ];
        for (const operationName of requiredAuthOperationNames) {
            if (typeof connectionAuthOperations[operationName] !== 'function') {
                throw new Error(`ConnectionManager connectionAuthOperations requires function dependency: ${operationName}`);
            }
        }
        const webSocketReadyStates = dependencies.webSocketReadyStates;
        if (!webSocketReadyStates || typeof webSocketReadyStates !== 'object') {
            throw new Error('ConnectionManager requires webSocketReadyStates dependency');
        }
        const requiredReadyStates = ['connecting', 'open', 'closing', 'closed'];
        for (const readyStateName of requiredReadyStates) {
            if (typeof webSocketReadyStates[readyStateName] !== 'number') {
                throw new Error(`ConnectionManager requires numeric webSocketReadyStates.${readyStateName}`);
            }
        }
        const socketIngressDispatcher = dependencies.socketIngressDispatcher;
        if (
            !socketIngressDispatcher
            || typeof socketIngressDispatcher.setupMessageHandler !== 'function'
            || typeof socketIngressDispatcher.updateClientId !== 'function'
            || typeof socketIngressDispatcher.endIngressConnection !== 'function'
        ) {
            throw new Error('ConnectionManager requires socketIngressDispatcher dependency');
        }

        this.electron = dependencies.electron;
        this.logger = dependencies.logger;
        this.elements = dependencies.elements;
        this.connectionAuthOperations = Object.freeze({
            getCurrentUser: connectionAuthOperations.getCurrentUser,
            getAuthToken: connectionAuthOperations.getAuthToken,
            captureConnectionAuthScope: connectionAuthOperations.captureConnectionAuthScope,
            assertConnectionAuthScope: connectionAuthOperations.assertConnectionAuthScope,
            releaseConnectionAuthScope: connectionAuthOperations.releaseConnectionAuthScope,
            refreshAuthSession: connectionAuthOperations.refreshAuthSession
        });
        this._authRefreshInFlightAttempt = null;
        this._chatStateResetPending = false;
        this.socketIngressDispatcher = socketIngressDispatcher;
        this.clientId = dependencies.clientId;
        this.refreshRooms = dependencies.refreshRooms;
        this.addGlobalEventListener = dependencies.addGlobalEventListener;
        this.removeGlobalEventListener = dependencies.removeGlobalEventListener;
        this.activateChatTab = dependencies.activateChatTab;
        this.setGlobalSocketRefs = dependencies.setGlobalSocketRefs;
        this.clearGlobalSocketRefs = dependencies.clearGlobalSocketRefs;
        this.retireSocketRequests = dependencies.retireSocketRequests;
        this.createWebSocket = dependencies.createWebSocket;
        this.fetch = dependencies.fetch;
        this.getActiveVoiceSession = dependencies.getActiveVoiceSession;
        this.getRealtimeSession = dependencies.getRealtimeSession;
        this.getConnectionGeneration = dependencies.getConnectionGeneration;
        this.getMultiRoomManager = dependencies.getMultiRoomManager;
        this.getServerSidebarManager = dependencies.getServerSidebarManager;
        this.getChatUI = dependencies.getChatUI;
        this.resetRoomSessionState = dependencies.resetRoomSessionState;
        this.getCurrentLocation = dependencies.getCurrentLocation;
        this.getActiveServerProfile = dependencies.getActiveServerProfile;
        this.getNavigatorInfo = dependencies.getNavigatorInfo;
        this.getViewportSize = dependencies.getViewportSize;
        this.hasElectronBridge = dependencies.hasElectronBridge;
        this.showAlert = dependencies.showAlert;
        this.scheduleTimeout = dependencies.scheduleTimeout;
        this.clearScheduledTimeout = dependencies.clearScheduledTimeout;
        this.readMonotonicTimeMs = dependencies.readMonotonicTimeMs;
        this._heartbeatTimer = null;
        this.webSocketReadyStates = Object.freeze({
            connecting: webSocketReadyStates.connecting,
            open: webSocketReadyStates.open,
            closing: webSocketReadyStates.closing,
            closed: webSocketReadyStates.closed
        });
        this.serverOriginUtils = ServerOriginUtils;

        // One monotonic state machine owns transport setup, authentication,
        // accepted-handshake state, reconnects, and teardown.
        this.socket = null;
        this._connectionPhase = 'idle';
        this._attemptGeneration = 0;
        this._activeAttempt = null;
        this._destroyed = false;
        this._destroyPromise = null;
        this.manualDisconnect = false;
        this.pendingAutoChatSwitch = false;

        // Reconnection settings
        this._reconnectAttempts = 0;
        this._inboundFrameCount = 0;
        this._lastInboundAtMs = this.readMonotonicTimeMs();
        this._heartbeatObservedFrameCount = 0;
        this._heartbeatPingsSent = 0;
        this._heartbeatPingsAnswered = 0;
        this._heartbeatTimeoutCloses = 0;
        this._preSocketRequest = null;
        this._pendingPreSocketRetirements = new Set();
        this._baseReconnectDelay = 1000; // 1 second
        this._maxReconnectDelay = 30000; // 30 seconds
        this._reconnectTimeoutId = null;
        this._reconnectTimeoutOwner = null;
        this._handshakeTimeoutId = null;
        this._handshakeTimeoutOwner = null;
        this._handshakeTimeoutMs = 10000;
        this._heartbeatOwner = null;
        this._trustedServerOrigins = new Set();

        this.setupEventListeners();
    }

    isSocketOpen(socket) {
        return socket?.readyState === this.webSocketReadyStates.open;
    }

    setupEventListeners() {
        // Store handler references for cleanup
        this._connectClickHandler = async () => {
            this.clearManualDisconnectFlag();
            try {
                await this.connect();
            } catch (error) {
                // connect() already presents setup failure state. The click
                // boundary owns the rejection so event dispatch cannot leak it.
                this.logger.client.error('[ConnectionManager] Connect button setup failed', error);
            }
        };
        this._disconnectClickHandler = () => {
            this.disconnect({ manual: true });
        };
        this._refreshRoomsHandler = async () => {
            this.logger.client.debug('[ConnectionManager] refresh-rooms event received, refreshing directory');
            if (this.isConnected()) {
                await this.refreshRooms(this.socket, this.clientId);
            }
        };

        // Connect button
        if (this.elements.$btnConnect) {
            this.elements.$btnConnect.addEventListener('click', this._connectClickHandler);
        }

        this.elements.$passwordChangeRetry?.addEventListener('click', this._connectClickHandler);

        // Disconnect button
        if (this.elements.$btnDisconnect) {
            this.elements.$btnDisconnect.addEventListener('click', this._disconnectClickHandler);
        }

        // Listen for refresh-rooms events
        this.addGlobalEventListener('refresh-rooms', this._refreshRoomsHandler);
        this._onlineHandler = () => this.rearmReconnect();
        this.addGlobalEventListener('online', this._onlineHandler);
    }

    /**
     * Cleanup event listeners to prevent memory leaks
     */
    destroy() {
        if (this._destroyPromise) return this._destroyPromise;
        let resolveDestroy;
        let rejectDestroy;
        this._destroyPromise = new Promise((resolve, reject) => { resolveDestroy = resolve; rejectDestroy = reject; });
        this._destroyed = true;
        this.manualDisconnect = true;
        const retirement = this._endConnection({ reason: 'runtime-destroy', phase: 'destroyed' });
        const failures = [];
        for (const remove of [
            () => this.elements.$btnConnect?.removeEventListener('click', this._connectClickHandler),
            () => this.elements.$passwordChangeRetry?.removeEventListener('click', this._connectClickHandler),
            () => this.elements.$btnDisconnect?.removeEventListener('click', this._disconnectClickHandler),
            () => this.removeGlobalEventListener('refresh-rooms', this._refreshRoomsHandler),
            () => this.removeGlobalEventListener('online', this._onlineHandler)
        ]) {
            try { remove(); } catch (error) { failures.push(error); }
        }
        this._connectClickHandler = null;
        this._disconnectClickHandler = null;
        this._refreshRoomsHandler = null;
        const finishing = (async () => {
            try { await retirement; } catch (error) { failures.push(error); }
            try { await this.getMultiRoomManager()?.destroy(); } catch (error) { failures.push(error); }
            if (failures.length) throw new AggregateError(failures, 'Connection runtime cleanup failed');
            this.logger.client.debug('[ConnectionManager] Cleanup complete');
        })();
        finishing.then(resolveDestroy, rejectDestroy);
        return this._destroyPromise;
    }

    _endConnection({ reason, phase, closedAttempt = null }) {
        const failures = [];
        const retirements = [];
        const attempt = (run) => {
            try { return run(); } catch (error) { failures.push(error); }
        };
        const socket = this.socket;
        const connectionGeneration = attempt(() => this.getConnectionGeneration());
        const realtimeSession = attempt(() => this.getRealtimeSession());
        attempt(() => this._clearHandshakeTimeout(reason, closedAttempt));
        attempt(() => this._stopHeartbeat(closedAttempt));
        if (!closedAttempt) attempt(() => this._cancelReconnect());
        attempt(() => {
            const local = socket ? realtimeSession?.handleSocketClosed({ socket, connectionGeneration })
                : realtimeSession?.clearActiveVoiceSession({ reason });
            retirements.push(Promise.resolve(local));
        });
        if (!closedAttempt) attempt(() => this._invalidateActiveAttempt(reason));
        retirements.push(...this._pendingPreSocketRetirements);
        attempt(() => this.socketIngressDispatcher.endIngressConnection({ reason }));
        attempt(() => this.retireSocketRequests({ socket, reason }));
        this.socket = null;
        this.pendingAutoChatSwitch = false;
        attempt(() => this.clearGlobalSocketRefs());
        if (phase === 'disconnected' && !closedAttempt) attempt(() => {
            const chatUI = this.getChatUI();
            if (!chatUI) return;
            if (typeof chatUI.resetChatState !== 'function') throw new Error('[ConnectionManager] Chat UI requires resetChatState()');
            chatUI.resetChatState({ reason });
            this._chatStateResetPending = true;
        });
        if (!closedAttempt) attempt(() => this._resetSessionContent());
        attempt(() => this.updateConnectionUI(phase));
        attempt(() => {
            if (socket?.readyState === this.webSocketReadyStates.open) socket.close();
        });
        return Promise.allSettled(retirements).then((results) => {
            failures.push(...results.filter((result) => result.status === 'rejected').map((result) => result.reason));
            if (failures.length) throw new AggregateError(failures, 'Connection retirement failed');
        });
    }

    isConnected() {
        return this._connectionPhase === 'connected' && this.isSocketOpen(this.socket);
    }

    isConnectedOrConnecting() {
        return [
            'connecting',
            'handshaking',
            'connected',
            'reconnecting'
        ].includes(this._connectionPhase);
    }

    clearManualDisconnectFlag() {
        if (this.manualDisconnect) {
            this.logger.client.debug('[ConnectionManager] Clearing manual disconnect flag');
        }
        this.manualDisconnect = false;
    }

    markManualDisconnect() {
        this.manualDisconnect = true;
        this.logger.client.debug('[ConnectionManager] Manual disconnect flag set');
    }

    buildHandshakeClientInfo() {
        const navInfo = this.getNavigatorInfo();
        const hasNavigator = !!navInfo;
        const hasElectronBridge = this.hasElectronBridge();
        const viewport = this.getViewportSize();
        const viewportWidth = Number.isFinite(viewport?.width) ? Math.floor(viewport.width) : null;
        const viewportHeight = Number.isFinite(viewport?.height) ? Math.floor(viewport.height) : null;

        const clientType = hasElectronBridge ? 'electron' : 'web';
        const networkInfo = hasNavigator && navInfo.connection ? navInfo.connection : null;
        const userAgent = hasNavigator ? (navInfo.userAgent || '') : '';
        const userAgentDataMobile = hasNavigator && navInfo.userAgentData && typeof navInfo.userAgentData.mobile === 'boolean'
            ? navInfo.userAgentData.mobile
            : null;
        const inferredMobileFromUa = /iphone|ipad|ipod|android|mobile/i.test(userAgent);

        return {
            clientType,
            platform: hasNavigator ? resolveNavigatorPlatform(navInfo) : '',
            userAgent,
            hints: {
                isMobile: userAgentDataMobile ?? inferredMobileFromUa,
                viewportWidth,
                viewportHeight,
                effectiveConnectionType: typeof networkInfo?.effectiveType === 'string' ? networkInfo.effectiveType : null,
                saveData: networkInfo?.saveData === true
            },
            capabilities: {
                // web sessions publish via getDisplayMedia where the
                // browser supports it; the server trusts this feature-detect
                // as the one canonical screen-share-publish capability.
                canPublishScreenShare: hasElectronBridge ||
                    (hasNavigator && typeof navInfo.mediaDevices?.getDisplayMedia === 'function'),
                canWatchScreenShare: true,
                supportsElectronBridge: hasElectronBridge
            }
        };
    }

    _createStaleAttemptError(stage) {
        const error = new Error(`[ConnectionManager] Connection attempt is stale during ${stage}`);
        error.code = 'CONNECTION_ATTEMPT_STALE';
        return error;
    }

    _getActiveProfileScope() {
        const profile = this.getActiveServerProfile();
        if (!profile?.id) {
            return null;
        }
        const serverUrl = this.serverOriginUtils.buildServerBaseUrl(profile.host, profile.port);
        if (!serverUrl) {
            return null;
        }
        return Object.freeze({
            serverProfileId: String(profile.id),
            serverUrl: this.serverOriginUtils.stripTrailingSlash(serverUrl)
        });
    }

    _isAttemptIdentityCurrent(attempt) {
        if (
            this._destroyed
            || !attempt
            || this._activeAttempt !== attempt
            || this._attemptGeneration !== attempt.generation
        ) {
            return false;
        }
        const activeScope = this._getActiveProfileScope();
        if (
            !activeScope
            || activeScope.serverProfileId !== attempt.serverProfileId
            || activeScope.serverUrl !== attempt.serverUrl
        ) {
            return false;
        }
        return true;
    }

    _isAttemptAuthorityCurrent(attempt) {
        if (!this._isAttemptIdentityCurrent(attempt)) return false;
        try {
            this.connectionAuthOperations.assertConnectionAuthScope(attempt.connectionAuthScope);
            return true;
        } catch (_) {
            return false;
        }
    }

    _assertAttemptAuthority(attempt, stage, socket = null) {
        if (!this._isAttemptAuthorityCurrent(attempt)) {
            throw this._createStaleAttemptError(stage);
        }
        if (socket && this.socket !== socket) {
            throw this._createStaleAttemptError(stage);
        }
        return attempt;
    }

    _invalidateActiveAttempt(reason) {
        const attempt = this._activeAttempt;
        const request = this._preSocketRequest;
        if (request) {
            this._clearPreSocketDeadline(request);
            request.controller.abort();
            this._pendingPreSocketRetirements.add(request.settled);
            void request.settled.then(() => this._pendingPreSocketRetirements.delete(request.settled));
            this._preSocketRequest = null;
        }
        this._attemptGeneration += 1;
        this._activeAttempt = null;
        this._authRefreshInFlightAttempt = null;
        if (attempt?.connectionAuthScope) {
            this.connectionAuthOperations.releaseConnectionAuthScope(attempt.connectionAuthScope);
        }
        this.logger.client.debug('[ConnectionManager] Invalidated connection attempt', {
            reason,
            generation: this._attemptGeneration
        });
        return attempt;
    }

    _installAttempt({ serverProfileId, serverUrl, socketUrl, connectionAuthScope }, reason) {
        this._invalidateActiveAttempt(reason);
        const attempt = Object.freeze({
            generation: this._attemptGeneration,
            serverProfileId,
            serverUrl,
            socketUrl,
            authenticatedUserId: connectionAuthScope.authenticatedUserId,
            connectionAuthScope
        });
        this._activeAttempt = attempt;
        return attempt;
    }

    _closeSocketQuietly(socket, reason) {
        if (!socket) {
            return;
        }
        try {
            socket.close();
        } catch (error) {
            this.logger.client.debug('[ConnectionManager] Socket close failed', { reason, error });
        }
    }
    _normalizeTrustedOrigin(serverUrl) {
        return this.serverOriginUtils.buildServerBaseUrl(serverUrl) || '';
    }

    async _ensureTrustedOrigin(serverUrl) {
        const trustedOrigin = this._normalizeTrustedOrigin(serverUrl);

        if (!trustedOrigin) {
            return;
        }

        if (!this.electron || typeof this.electron.addTrustedUrl !== 'function') {
            this.logger.client.debug('[ConnectionManager] Skipping certificate trust update: API unavailable in this runtime');
            return;
        }

        if (this._trustedServerOrigins.has(trustedOrigin)) {
            this.logger.client.debug('[ConnectionManager] Skipping certificate trust update: origin already trusted', trustedOrigin);
            return;
        }

        try {
            const trustedResult = await this.electron.addTrustedUrl(trustedOrigin);
            this.logger.client.debug('[ConnectionManager] Added trusted URL result:', trustedResult);

            if (trustedResult?.success) {
                this._trustedServerOrigins.add(trustedOrigin);
                this.logger.client.debug('[ConnectionManager] Certificate trust successfully added for:', trustedResult.urls || trustedOrigin);
                return;
            }

            if (trustedResult?.skipped) {
                this.logger.client.debug('[ConnectionManager] Certificate trust update skipped:', trustedResult.reason);
                return;
            }

            this.logger.client.error('[ConnectionManager] Failed to add certificate trust:', trustedResult?.error);
        } catch (error) {
            this.logger.client.error('[ConnectionManager] addTrustedUrl error:', error);
        }
    }

    _cleanupConnectionSetup(attempt) {
        if (!attempt || this._activeAttempt !== attempt) return;
        this.socket = null;
        this.clearGlobalSocketRefs();
        this.pendingAutoChatSwitch = false;
        this._clearHandshakeTimeout('connection setup failed', attempt);
        this._stopHeartbeat(attempt);
    }

    _clearPreSocketDeadline(request) {
        if (request.deadlineId !== null) this.clearScheduledTimeout(request.deadlineId);
        request.deadlineId = null;
    }

    _runPreSocketRequest(attempt, read) {
        const controller = new AbortController();
        const request = { attempt, controller, deadlineId: null, deadlineFired: false, settled: null };
        request.deadlineId = this.scheduleTimeout(() => {
            request.deadlineId = null;
            request.deadlineFired = true;
            controller.abort();
        }, this._handshakeTimeoutMs);
        request.settled = read(controller.signal, request).finally(() => {
            this._clearPreSocketDeadline(request);
            if (this._preSocketRequest === request) this._preSocketRequest = null;
        });
        this._preSocketRequest = request;
        return request.settled;
    }

    async _fetchServerCompatibility(attempt, signal, request) {
        try {
            const result = await readServerWireCompatibility({ fetch: this.fetch, serverUrl: attempt.serverUrl, signal });
            if (!this._isAttemptAuthorityCurrent(attempt)) return { outcome: 'superseded' };
            return result;
        } catch (error) {
            if (!this._isAttemptAuthorityCurrent(attempt) || (signal.aborted && !request.deadlineFired)) return { outcome: 'superseded' };
            this.logger.client.debug('[ConnectionManager] Server health unavailable', error);
            return { outcome: 'unavailable', reason: request.deadlineFired ? 'health-deadline' : 'health-network' };
        }
    }

    async _fetchAdmissionTicket(attempt, signal, request) {
        try {
            const response = await this.fetch(`${attempt.serverUrl}/api/ws-admission-ticket`, {
                method: 'POST', credentials: 'include', signal,
                headers: attempt.connectionAuthScope.authToken
                    ? { authorization: `Bearer ${attempt.connectionAuthScope.authToken}` } : {}
            });
            if (!this._isAttemptAuthorityCurrent(attempt)) return { outcome: 'superseded' };
            if (response.status === 401) return { outcome: 'unauthenticated' };
            if (response.status === 403) {
                const body = await response.json();
                if (!this._isAttemptAuthorityCurrent(attempt)) return { outcome: 'superseded' };
                if (body?.code === PASSWORD_CHANGE_REFUSAL.code) return { outcome: 'password-change-required' };
                return { outcome: 'forbidden', reason: typeof body?.error === 'string' && body.error.trim() ? body.error : 'Connection forbidden.' };
            }
            if (!response.ok) return { outcome: 'unavailable', reason: 'admission-unavailable' };
            const body = await response.json();
            if (!this._isAttemptAuthorityCurrent(attempt)) return { outcome: 'superseded' };
            if (!body || typeof body !== 'object' || Array.isArray(body)
                || Object.keys(body).sort().join(',') !== 'expiresAt,ticket'
                || typeof body.ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(body.ticket)
                || !Number.isFinite(Date.parse(body.expiresAt))) {
                this.logger.client.warn('[ConnectionManager] Admission response is invalid');
                return { outcome: 'unavailable', reason: 'admission-invalid' };
            }
            return { outcome: 'ticket', ticket: body.ticket };
        } catch (error) {
            if (!this._isAttemptAuthorityCurrent(attempt) || (signal.aborted && !request.deadlineFired)) return { outcome: 'superseded' };
            this.logger.client.debug('[ConnectionManager] Admission unavailable', error);
            return { outcome: 'unavailable', reason: request.deadlineFired ? 'admission-deadline' : 'admission-network' };
        }
    }

    async connect(options = {}) {
        const { autoSwitchToChat = false } = options;
        this.logger.client.debug('[ConnectionManager] Connect method called');

        if (this._destroyed || this._destroyPromise) {
            throw new Error('[ConnectionManager] Cannot connect after destroy');
        }
        if (this.isConnected()) {
            if (autoSwitchToChat) {
                await this.activateChatTab();
            }
            this.pendingAutoChatSwitch = false;
            return connectResult('already-connected');
        }
        if (this._connectionPhase === 'connecting' || this._connectionPhase === 'handshaking') {
            if (autoSwitchToChat) {
                this.pendingAutoChatSwitch = true;
            }
            return connectResult('in-progress');
        }

        let socket = null;
        let attempt = null;
        try {
            const activeProfile = this.getActiveServerProfile();
            if (!activeProfile?.id) {
                throw new Error('[ConnectionManager] Active server profile is required');
            }
            const serverAddressParts = this.serverOriginUtils.getServerAddressParts(
                activeProfile.host,
                activeProfile.port,
                '443'
            );
            if (!serverAddressParts) {
                throw new Error('[ConnectionManager] Active server profile has an invalid host or port');
            }

            const serverProfileId = String(activeProfile.id);
            const serverUrl = this.serverOriginUtils.stripTrailingSlash(serverAddressParts.serverUrl);
            const connectionAuthScope = this.connectionAuthOperations.captureConnectionAuthScope({
                serverProfileId,
                serverUrl
            });
            if (!connectionAuthScope?.hasAuthenticatedUser) {
                this.connectionAuthOperations.releaseConnectionAuthScope(connectionAuthScope);
                this.pendingAutoChatSwitch = false;
                this.showAlert('Please login first before connecting to the server.');
                return connectResult('not-signed-in');
            }

            attempt = this._installAttempt({
                serverProfileId,
                serverUrl,
                socketUrl: serverAddressParts.socketUrl,
                connectionAuthScope
            }, 'replacement connect');
            this.pendingAutoChatSwitch = autoSwitchToChat;
            this.updateConnectionUI('connecting');
            await this._ensureTrustedOrigin(attempt.serverUrl);
            this._assertAttemptAuthority(attempt, 'certificate trust');
            const compatibility = await this._runPreSocketRequest(attempt, (signal, request) => this._fetchServerCompatibility(attempt, signal, request));
            if (compatibility.outcome !== 'compatible') {
                this._cleanupConnectionSetup(attempt);
                if (compatibility.outcome === 'superseded') return connectResult('superseded');
                if (compatibility.outcome === 'unavailable') {
                    this._scheduleReconnect(attempt);
                    return connectResult('retry-scheduled', compatibility.reason);
                }
                this.updateConnectionUI(compatibility.outcome);
                this._invalidateActiveAttempt('wire protocol mismatch');
                return connectResult(compatibility.outcome);
            }
            const admission = await this._runPreSocketRequest(attempt, (signal, request) => this._fetchAdmissionTicket(attempt, signal, request));
            if (admission.outcome !== 'ticket') {
                this._cleanupConnectionSetup(attempt);
                if (admission.outcome === 'superseded') return connectResult('superseded');
                if (admission.outcome === 'unauthenticated') {
                    this.updateConnectionUI('auth-failed');
                    void this._handleAuthFailedClose(attempt);
                    return connectResult('authentication-required');
                }
                if (admission.outcome === 'password-change-required') {
                    this._presentPasswordChangeRequired(attempt);
                    return connectResult(admission.outcome);
                }
                if (admission.outcome === 'forbidden') {
                    this._resetSessionContent();
                    this.updateConnectionUI('auth-failed');
                    this.showAlert(admission.reason);
                    this._invalidateActiveAttempt('admission forbidden');
                    return connectResult('forbidden', admission.reason);
                }
                this._scheduleReconnect(attempt);
                return connectResult('retry-scheduled', admission.reason);
            }

            this.logger.client.debug('[ConnectionManager] Prepared WebSocket connection', {
                host: serverAddressParts.host,
                port: serverAddressParts.port,
                serverUrl: attempt.socketUrl,
                authServerUrl: attempt.serverUrl
            });

            this.logger.client.debug('[ConnectionManager] Connecting to', attempt.socketUrl);
            try {
                socket = this.createWebSocket(attempt.socketUrl, [`speakeasy-ticket.${admission.ticket}`]);
            } catch (error) {
                this.logger.client.debug('[ConnectionManager] Transport creation failed', error);
                this._cleanupConnectionSetup(attempt);
                this._scheduleReconnect(attempt);
                return connectResult('retry-scheduled', 'transport-failed');
            }
            if (
                !socket
                || typeof socket !== 'object'
                || typeof socket.send !== 'function'
                || typeof socket.close !== 'function'
                || typeof socket.addEventListener !== 'function'
                || !Number.isFinite(socket.readyState)
            ) {
                throw new Error('[ConnectionManager] createWebSocket() returned an invalid socket');
            }
            this._assertAttemptAuthority(attempt, 'socket creation');
            this.socket = socket;
            this.logger.client.debug('[ConnectionManager] WebSocket created, readyState:', socket.readyState);
            this.setupSocketHandlers(socket, attempt);
            return connectResult('started');
        } catch (error) {
            if (socket) {
                this._closeSocketQuietly(socket, 'connection setup failed');
            }
            this._cleanupConnectionSetup(attempt);
            if (error?.code === 'CONNECTION_ATTEMPT_STALE') return connectResult('superseded');
            if (attempt && this._activeAttempt === attempt) this.updateConnectionUI('error');
            this.logger.client.error('[ConnectionManager] Error during connection setup:', error);
            throw error;
        }
    }

    setupSocketHandlers(socket = this.socket, attempt = this._activeAttempt) {
        if (!socket || !attempt) {
            throw new Error('[ConnectionManager] setupSocketHandlers requires an active WebSocket attempt');
        }

        socket.onopen = () => {
            try {
                this._assertAttemptAuthority(attempt, 'socket open', socket);
            } catch (error) {
                this.logger.client.debug('[ConnectionManager] Ignoring open event from stale WebSocket', error);
                this._closeSocketQuietly(socket, 'stale socket open');
                return;
            }

            this.logger.client.debug('[ConnectionManager] WebSocket transport open; awaiting accepted welcome');
            this.setGlobalSocketRefs(socket);
            try {
                const authMessage = assertWebSocketRegistration({
                    id: '1',
                    clientInfo: this.buildHandshakeClientInfo()
                });
                socket.send(JSON.stringify(authMessage));
                this._assertAttemptAuthority(attempt, 'peer registration send', socket);
                this.logger.client.debug('[ConnectionManager] Peer registration sent:', JSON.stringify({
                    id: authMessage.id,
                    clientType: authMessage.clientInfo?.clientType
                }));
                this.updateConnectionUI('handshaking');
                this._startHandshakeTimeout(socket, attempt);
            } catch (error) {
                this.logger.client.error('[ConnectionManager] Failed to send peer registration:', error);
                this.showAlert('Failed to register with server. Please try again.');
                this._closeSocketQuietly(socket, 'peer registration failed');
            }
        };

        socket.onclose = (event) => {
            if (!this._isAttemptAuthorityCurrent(attempt) || this.socket !== socket) {
                this.logger.client.debug('[ConnectionManager] Ignoring close event from stale WebSocket', {
                    code: event.code,
                    reason: event.reason || ''
                });
                return;
            }
            const authFailureCloseCodes = new Set([4400, 4401, 4402, 4403]);
            const willAttemptReconnect = (
                this.manualDisconnect !== true
                && !authFailureCloseCodes.has(event.code)
            );
            const closeDetails = {
                code: event.code,
                reason: event.reason || '',
                willAttemptReconnect,
                connectionGeneration: attempt.generation,
                serverProfileId: attempt.serverProfileId
            };
            if (willAttemptReconnect) {
                this.logger.client.debug('[ConnectionManager] WebSocket closed; scheduling reconnect', closeDetails);
            } else if (this.manualDisconnect === true) {
                this.logger.client.debug('[ConnectionManager] WebSocket closed after manual disconnect', closeDetails);
            } else if (authFailureCloseCodes.has(event.code)) {
                this.logger.client.debug('[ConnectionManager] WebSocket closed by server policy', closeDetails);
            } else {
                this.logger.client.debug('[ConnectionManager] WebSocket closed', closeDetails);
            }

            this._endConnection({
                reason: event.reason || `socket-close-${event.code}`, phase: 'disconnected', closedAttempt: attempt
            }).catch((error) => {
                this.logger.client.error('[ConnectionManager] Socket-close cleanup failed', error);
            });

            if (event.code === 4401) {
                this.updateConnectionUI('auth-failed');
                void this._handleAuthFailedClose(attempt);
            } else if (event.code === 4402) {
                this.updateConnectionUI('disconnected');
                void this._handleAuthFailedClose(attempt);
            } else if (event.code === 4400) {
                this.updateConnectionUI('bad-request');
                this.showAlert('Invalid WebSocket request.');
                this._resetSessionContent();
                this._invalidateActiveAttempt('terminal policy close');
            } else if (event.code === 4403 && event.reason === PASSWORD_CHANGE_REFUSAL.code) {
                this._presentPasswordChangeRequired(attempt);
            } else if (event.code === 4403) {
                this.updateConnectionUI('auth-failed');
                this.showAlert(event.reason || 'Connection forbidden.');
                this._resetSessionContent();
                this._invalidateActiveAttempt('terminal policy close');
            } else {
                this.updateConnectionUI('reconnecting');
                this._scheduleReconnect(attempt);
            }
        };

        socket.onerror = (error) => {
            if (!this._isAttemptAuthorityCurrent(attempt) || this.socket !== socket) {
                this.logger.client.debug('[ConnectionManager] Ignoring error event from stale WebSocket', error);
                return;
            }
            this.logger.client.error('[ConnectionManager] WS error', error);
        };

        this._assertAttemptAuthority(attempt, 'message handler installation', socket);
        socket.addEventListener('message', () => this._recordInboundFrame());
        this.socketIngressDispatcher.setupMessageHandler(socket, Object.freeze({
            clientProfileId: attempt.serverProfileId,
            connectionAttemptGeneration: attempt.generation
        }));
    }

    async _handleAuthFailedClose(attempt) {
        if (!this._isAttemptAuthorityCurrent(attempt) || this._authRefreshInFlightAttempt) return;
        this._authRefreshInFlightAttempt = attempt;
        try {
            const refreshed = await this.connectionAuthOperations.refreshAuthSession(attempt.connectionAuthScope);
            if (!['restored', 'login-required', 'server-unavailable'].includes(refreshed)) {
                throw new Error('[ConnectionManager] Unknown auth refresh outcome');
            }
            if (refreshed === 'login-required') {
                if (!this._isAttemptIdentityCurrent(attempt)) return;
                this.showAlert('Authentication failed. Please login first before connecting to the server.');
                this._invalidateActiveAttempt('session ended');
                return;
            }
            this._assertAttemptAuthority(attempt, 'auth refresh completion');
            if (refreshed === 'restored') this._reconnectAttempts = 0;
            this._scheduleReconnect(attempt);
        } catch (error) {
            if (!this._isAttemptAuthorityCurrent(attempt)) {
                this.logger.client.debug('[ConnectionManager] Ignoring stale auth refresh completion', error);
                return Object.freeze({ outcome: 'superseded' });
            }
            this.logger.client.warn('[ConnectionManager] Auth session refresh failed', error);
            this._scheduleReconnect(attempt);
        } finally {
            if (this._authRefreshInFlightAttempt === attempt) this._authRefreshInFlightAttempt = null;
        }
    }

    disconnect(options = {}) {
        const { manual = false } = options;
        const reason = options.reason || (manual ? 'manual-disconnect' : 'disconnect');
        if (manual) {
            this.markManualDisconnect();
        }

        return this._endConnection({ reason, phase: 'disconnected' });
    }

    _presentPasswordChangeRequired(attempt) {
        this._assertAttemptAuthority(attempt, 'password change prompt');
        this._cancelReconnect();
        this._resetSessionContent();
        this.elements.$passwordChangeLink.href = new URL(PASSWORD_CHANGE_REFUSAL.actionPath, attempt.serverUrl).href;
        this.updateConnectionUI('password-change-required');
        this._invalidateActiveAttempt('password change required');
    }

    updateConnectionUI(state) {
        const presentations = Object.freeze({
            idle: Object.freeze({ text: 'Disconnected', connect: false, disconnect: true, publish: true }),
            connecting: Object.freeze({ text: 'Connecting...', connect: true, disconnect: false, publish: true }),
            handshaking: Object.freeze({ text: 'Authenticating...', connect: true, disconnect: false, publish: true }),
            connected: Object.freeze({ text: 'Connected', connect: true, disconnect: false, publish: false }),
            reconnecting: Object.freeze({
                text: 'Reconnecting...',
                connect: true,
                disconnect: false,
                publish: true
            }),
            disconnecting: Object.freeze({ text: 'Disconnecting...', connect: true, disconnect: true, publish: true }),
            disconnected: Object.freeze({ text: 'Disconnected', connect: false, disconnect: true, publish: true }),
            'server-older': Object.freeze({ text: 'Server is older', connect: false, disconnect: true, publish: true }),
            'client-older': Object.freeze({ text: 'Update required', connect: false, disconnect: true, publish: true }),
            'password-change-required': Object.freeze({ text: PASSWORD_CHANGE_REFUSAL.error, connect: false, disconnect: true, publish: true }),
            'auth-failed': Object.freeze({ text: 'Authentication Failed', connect: false, disconnect: true, publish: true }),
            'bad-request': Object.freeze({ text: 'Bad Request', connect: false, disconnect: true, publish: true }),
            error: Object.freeze({ text: 'Connection Error', connect: false, disconnect: true, publish: true }),
            destroyed: Object.freeze({ text: 'Disconnected', connect: true, disconnect: true, publish: true })
        });
        const presentation = presentations[state];
        if (!presentation) {
            throw new Error(`[ConnectionManager] Unknown connection phase: ${state}`);
        }
        this._connectionPhase = state;
        if (this.elements.$passwordChangeNotice) {
            this.elements.$passwordChangeNotice.hidden = state !== 'password-change-required';
            if (this.elements.$passwordChangeNotice.hidden) this.elements.$passwordChangeLink.removeAttribute('href');
        }
        this.elements.$txtConnection.textContent = presentation.text;
        this.elements.$btnConnect.disabled = presentation.connect;
        this.elements.$btnDisconnect.disabled = presentation.disconnect;
        if (this.elements.$fsPublish) {
            this.elements.$fsPublish.disabled = presentation.publish;
        }

        const serverSidebarManager = this.getServerSidebarManager();
        if (serverSidebarManager?.updateConnectionStatus) {
            serverSidebarManager.updateConnectionStatus(state);
        }
    }

    resetUI() {
        this._resetSessionContent();
        this.updateConnectionUI('disconnected');
    }

    _resetSessionContent() {
        this.resetRoomSessionState();
        if (this._chatStateResetPending) {
            this._chatStateResetPending = false;
            return;
        }
        const chatUI = this.getChatUI();
        if (chatUI) {
            if (typeof chatUI.resetChatState !== 'function') {
                throw new Error('[ConnectionManager] Chat UI requires resetChatState()');
            }
            chatUI.resetChatState({ reason: 'connection-ui-reset' });
        }
    }

    // Public methods
    getSocket() {
        return this.socket;
    }

    getClientId() {
        return this.clientId;
    }

    updateClientId(newClientId) {
        this.clientId = newClientId;
        this.socketIngressDispatcher.updateClientId(newClientId);
    }

    getRuntimeSnapshot({ webSocketStates } = {}) {
        if (
            !webSocketStates
            || typeof webSocketStates.CONNECTING !== 'number'
            || typeof webSocketStates.OPEN !== 'number'
            || typeof webSocketStates.CLOSING !== 'number'
            || typeof webSocketStates.CLOSED !== 'number'
        ) {
            throw new Error('[ConnectionManager] Runtime snapshot requires WebSocket state constants');
        }
        const socketReadyState = Number(this.socket?.readyState);
        return Object.freeze({
            available: true,
            connectionStatus: this._connectionPhase,
            socketReadyState: Number.isFinite(socketReadyState) ? socketReadyState : null
        });
    }

    // Reconnection methods
    _scheduleReconnect(ownerAttempt = this._activeAttempt) {
        if (
            !this._isAttemptAuthorityCurrent(ownerAttempt)
            || this.manualDisconnect
            || this._destroyed
        ) {
            this.logger.client.debug('[ConnectionManager] Skipping auto-reconnect: stale or manually disconnected attempt');
            return;
        }
        if (this._reconnectTimeoutId !== null) this.clearScheduledTimeout(this._reconnectTimeoutId);
        const delay = Math.round(Math.min(this._maxReconnectDelay,
            this._baseReconnectDelay * 2 ** Math.min(this._reconnectAttempts, 5)) * (0.5 + 0.5 * Math.random()));
        this._reconnectAttempts++;
        this.logger.client.debug(`[ConnectionManager] Scheduling reconnect attempt ${this._reconnectAttempts} in ${delay}ms`);
        this.updateConnectionUI('reconnecting');
        this._reconnectTimeoutOwner = ownerAttempt;
        this._reconnectTimeoutId = this.scheduleTimeout(async () => {
            if (this._reconnectTimeoutOwner !== ownerAttempt) {
                return;
            }
            this._reconnectTimeoutId = null;
            this._reconnectTimeoutOwner = null;
            if (
                !this._isAttemptAuthorityCurrent(ownerAttempt)
                || this.manualDisconnect
                || this._destroyed
                || this.isConnected()
            ) {
                return;
            }
            this.logger.client.debug(`[ConnectionManager] Attempting reconnect ${this._reconnectAttempts}`);
            try {
                await this.connect();
            } catch (error) {
                this.logger.client.error('[ConnectionManager] Reconnect attempt threw', error);
            }
        }, delay);
    }

    _cancelReconnect() {
        if (this._reconnectTimeoutId !== null) {
            this.clearScheduledTimeout(this._reconnectTimeoutId);
            this._reconnectTimeoutId = null;
        }
        this._reconnectTimeoutOwner = null;
        this._reconnectAttempts = 0;
    }

    holdForSystemSuspend() {
        const attempt = this._activeAttempt;
        if (!attempt || this.manualDisconnect || this._destroyed || !this.isConnectedOrConnecting()) {
            return Object.freeze({ outcome: 'not-connected' });
        }
        this._cancelReconnect();
        if (this.socket) {
            this._endConnection({ reason: 'system-suspend', phase: 'reconnecting', closedAttempt: attempt }).catch((error) => {
                this.logger.client.error('[ConnectionManager] System-suspend socket retirement failed', error);
            });
        } else if (this._connectionPhase === 'connecting') {
            const connectionAuthScope = this.connectionAuthOperations.captureConnectionAuthScope({
                serverProfileId: attempt.serverProfileId,
                serverUrl: attempt.serverUrl
            });
            if (!connectionAuthScope?.hasAuthenticatedUser) {
                this.connectionAuthOperations.releaseConnectionAuthScope(connectionAuthScope);
                this._invalidateActiveAttempt('system-suspend');
                this.updateConnectionUI('disconnected');
                return Object.freeze({ outcome: 'not-connected' });
            }
            this._installAttempt({ ...attempt, connectionAuthScope }, 'system-suspend');
        }
        this.updateConnectionUI('reconnecting');
        this.logger.client.debug('[ConnectionManager] Holding reconnect until system resume', {
            generation: this._activeAttempt.generation
        });
        return Object.freeze({ outcome: 'held' });
    }

    rearmReconnect() {
        const attempt = this._activeAttempt;
        if (!attempt || this.manualDisconnect || this._destroyed || this._connectionPhase !== 'reconnecting') return false;
        this._cancelReconnect();
        this._scheduleReconnect(attempt);
        return true;
    }

    getConnectionLivenessDiagnostics() {
        return Object.freeze({ phase: this._connectionPhase, reconnectAttempts: this._reconnectAttempts,
            inboundFrames: this._inboundFrameCount, reconnectTimerArmed: this._reconnectTimeoutId !== null, heartbeatPingsSent: this._heartbeatPingsSent,
            heartbeatPingsAnswered: this._heartbeatPingsAnswered, heartbeatTimeoutCloses: this._heartbeatTimeoutCloses });
    }

    resetReconnectBackoff() {
        this._cancelReconnect();
    }

    handleAcceptedWelcome(socket, { allowChatActivation }) {
        if (typeof allowChatActivation !== 'boolean') {
            throw new Error('[ConnectionManager] Accepted welcome requires an exact chat activation mode');
        }
        const attempt = this._activeAttempt;
        if (this.socket === socket && !this._isAttemptAuthorityCurrent(attempt)) {
            this.socketIngressDispatcher.endIngressConnection({ reason: 'accepted-welcome-auth-retired' });
        }
        this._assertAttemptAuthority(attempt, 'accepted welcome', socket);
        if (this._connectionPhase !== 'handshaking' || !this.isSocketOpen(socket)) {
            throw new Error('[ConnectionManager] Accepted welcome requires the active handshaking WebSocket');
        }
        this._clearHandshakeTimeout('welcome', attempt);
        this._reconnectAttempts = 0;
        this.manualDisconnect = false;
        this.updateConnectionUI('connected');
        this._rearmHeartbeat(socket, attempt);
        if (this.pendingAutoChatSwitch && allowChatActivation) {
            this.pendingAutoChatSwitch = false;
            Promise.resolve(this.activateChatTab()).catch((error) => {
                if (this._isAttemptAuthorityCurrent(attempt)) {
                    this.logger.client.warn('[ConnectionManager] Accepted-welcome chat activation failed', error);
                }
            });
        } else {
            this.pendingAutoChatSwitch = false;
        }
    }

    _recordInboundFrame() {
        this._inboundFrameCount += 1;
        this._lastInboundAtMs = this.readMonotonicTimeMs();
    }

    _rearmHeartbeat(socket, attempt) {
        this._heartbeatObservedFrameCount = this._inboundFrameCount;
        const delayMs = Number(socket.bufferedAmount) > 0
            ? CONNECTION_HEARTBEAT_INTERVAL_MS
            : Math.max(0, Math.ceil(this._lastInboundAtMs + CONNECTION_HEARTBEAT_INTERVAL_MS - this.readMonotonicTimeMs()));
        this._startHeartbeat(socket, attempt, delayMs);
    }

    _startHeartbeat(socket, attempt, delayMs) {
        this._stopHeartbeat();
        if (
            !this._isAttemptAuthorityCurrent(attempt)
            || this.socket !== socket
            || this._connectionPhase !== 'connected'
        ) {
            return;
        }
        this._heartbeatOwner = attempt;
        this._heartbeatTimer = this.scheduleTimeout(() => {
            if (this._heartbeatOwner !== attempt) {
                return;
            }
            this._heartbeatTimer = null;
            void this._runHeartbeatTick(socket, attempt);
        }, delayMs);
    }

    _stopHeartbeat(ownerAttempt = null) {
        if (ownerAttempt && this._heartbeatOwner && this._heartbeatOwner !== ownerAttempt) {
            return;
        }
        if (this._heartbeatTimer !== null) {
            this.clearScheduledTimeout(this._heartbeatTimer);
            this._heartbeatTimer = null;
        }
        this._heartbeatOwner = null;
    }

    async _runHeartbeatTick(socket, attempt) {
        if (
            !this._isAttemptAuthorityCurrent(attempt)
            || this.socket !== socket
            || this._connectionPhase !== 'connected'
            || socket.readyState !== this.webSocketReadyStates.open
        ) {
            return;
        }
        if (this._inboundFrameCount !== this._heartbeatObservedFrameCount || Number(socket.bufferedAmount) > 0) {
            this._rearmHeartbeat(socket, attempt);
            return;
        }
        const frameCount = this._inboundFrameCount;
        this._heartbeatPingsSent += 1;
        try {
            await sendSocketMessage(socket, { event: 'ping', data: {} }, {
                owner: 'connection-heartbeat',
                timeoutMs: CONNECTION_HEARTBEAT_TIMEOUT_MS
            });
        } catch (error) {
            if (
                !this._isAttemptAuthorityCurrent(attempt)
                || this.socket !== socket
                || this._connectionPhase !== 'connected'
                || socket.readyState !== this.webSocketReadyStates.open
            ) {
                return;
            }
            if (this._inboundFrameCount !== frameCount || Number(socket.bufferedAmount) > 0) {
                this._rearmHeartbeat(socket, attempt);
                return;
            }
            this.logger.client.debug('[ConnectionManager] Heartbeat ping got no response; closing half-open socket', {
                error: error?.message || String(error)
            });
            try {
                this._heartbeatTimeoutCloses += 1;
                socket.close(4000, 'heartbeat timeout');
            } catch (closeError) {
                this.logger.client.warn('[ConnectionManager] Failed to close socket after heartbeat timeout', {
                    error: closeError?.message || String(closeError)
                });
            }
            return;
        }
        this._heartbeatPingsAnswered += 1;
        if (this._isAttemptAuthorityCurrent(attempt) && this.socket === socket) {
            this._rearmHeartbeat(socket, attempt);
        }
    }

    _startHandshakeTimeout(socket, attempt = this._activeAttempt) {
        this._clearHandshakeTimeout('restart');
        this.logger.client.debug('[ConnectionManager] Starting WebSocket handshake timeout', {
            timeoutMs: this._handshakeTimeoutMs,
            readyState: Number(socket?.readyState),
            connectionGeneration: attempt?.generation
        });
        this._handshakeTimeoutOwner = attempt;
        this._handshakeTimeoutId = this.scheduleTimeout(() => {
            if (this._handshakeTimeoutOwner !== attempt) {
                return;
            }
            this._handshakeTimeoutId = null;
            this._handshakeTimeoutOwner = null;
            if (
                !this._isAttemptAuthorityCurrent(attempt)
                || this.socket !== socket
                || this._connectionPhase !== 'handshaking'
                || this.manualDisconnect
            ) {
                return;
            }
            const readyState = Number(socket?.readyState);
            if (readyState === this.webSocketReadyStates.closing || readyState === this.webSocketReadyStates.closed) {
                return;
            }
            this.logger.client.error('[ConnectionManager] WebSocket peer registration timed out waiting for welcome', {
                readyState,
                timeoutMs: this._handshakeTimeoutMs
            });
            try {
                socket.close(4408, 'Handshake timeout');
            } catch (error) {
                this.logger.client.error('[ConnectionManager] Failed to close handshake-timeout socket:', error);
            }
        }, this._handshakeTimeoutMs);
    }

    _clearHandshakeTimeout(reason = 'clear', ownerAttempt = null) {
        if (ownerAttempt && this._handshakeTimeoutOwner && this._handshakeTimeoutOwner !== ownerAttempt) {
            return;
        }
        if (this._handshakeTimeoutId !== null) {
            this.clearScheduledTimeout(this._handshakeTimeoutId);
            this._handshakeTimeoutId = null;
            this.logger.client.debug('[ConnectionManager] Cleared WebSocket handshake timeout', { reason });
        }
        this._handshakeTimeoutOwner = null;
    }

}
