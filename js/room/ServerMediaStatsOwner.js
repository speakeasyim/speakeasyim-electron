import { isExpectedPreconditionError } from '../client-v2/shared/preconditionErrorCodes.js';

export class ServerMediaStatsOwner {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('ServerMediaStatsOwner requires a dependencies object');
        }

        const requiredFunctions = [
            'getMultiRoomManager',
            'getConnectionSocket',
            'sendSocketRequest',
            'addWindowEventListener',
            'removeWindowEventListener'
        ];
        for (const dependencyName of requiredFunctions) {
            if (typeof dependencies[dependencyName] !== 'function') {
                throw new Error(`ServerMediaStatsOwner requires function dependency: ${dependencyName}`);
            }
        }

        this.logger = dependencies.logger || null;
        this._getMultiRoomManager = dependencies.getMultiRoomManager;
        this.getConnectionSocket = dependencies.getConnectionSocket;
        this.sendSocketRequest = dependencies.sendSocketRequest;
        this.addWindowEventListener = dependencies.addWindowEventListener;
        this.removeWindowEventListener = dependencies.removeWindowEventListener;

        this._activeVoiceSession = null;
        this._latestServerMediaByProducer = new Map();
        this._serverMediaStatsVoiceSession = null;
        this._serverMediaStatsSubscribed = false;
        this._serverMediaStatsSubscriptionInFlight = null;
        this._serverMediaStatsDiagnostics = {
            subscribeAttemptCount: 0,
            subscribeSuccessCount: 0,
            subscribeFailureCount: 0,
            unavailableNoVoiceSessionCount: 0,
            unavailableNoRequestPathCount: 0,
            statsEventCount: 0,
            lastAttemptAt: null,
            lastSuccessAt: null,
            lastFailure: null,
            lastStatsAt: null
        };

        this._boundOnServerMediaStats = this._handleServerMediaStats.bind(this);
        this._boundOnActiveVoiceSessionChanged = this._onActiveVoiceSessionChangedEvent.bind(this);
        this._boundOnScreenViewStarted = this._handleScreenViewStarted.bind(this);
        this._boundOnScreenViewStopped = this._handleScreenViewStopped.bind(this);

        this.addWindowEventListener('active-voice-session-changed', this._boundOnActiveVoiceSessionChanged);

        const multiRoomManager = this._getMultiRoomManager();
        if (!multiRoomManager || typeof multiRoomManager.on !== 'function') {
            throw new Error('ServerMediaStatsOwner requires a constructed MultiRoomManager with an event emitter API before attach');
        }
        multiRoomManager.on('screenViewStarted', this._boundOnScreenViewStarted);
        multiRoomManager.on('screenViewStopped', this._boundOnScreenViewStopped);
    }

    _onActiveVoiceSessionChangedEvent(event) {
        const activeVoiceSession = event?.detail?.activeVoiceSession || null;
        this.setActiveVoiceSession(activeVoiceSession);
    }

      setActiveVoiceSession(activeVoiceSession) {
        if (this._activeVoiceSession !== activeVoiceSession) {
            this._detachServerMediaStatsListener();
            this._serverMediaStatsSubscribed = false;
            this._serverMediaStatsSubscriptionInFlight = null;
        }
        this._activeVoiceSession = activeVoiceSession;
    }

     _handleScreenViewStarted() {
        this.ensureServerMediaStatsSubscription();
    }

         _handleScreenViewStopped(payload) {
        const producerId = payload?.producerId;
        if (producerId) {
            this._latestServerMediaByProducer.delete(producerId);
        }
    }

     _attachServerMediaStatsListener() {
        const voiceSession = this._activeVoiceSession;
        if (!voiceSession || typeof voiceSession.on !== 'function') {
            return null;
        }

        if (this._serverMediaStatsVoiceSession === voiceSession) {
            return voiceSession;
        }

        this._detachServerMediaStatsListener();
        voiceSession.on('serverMediaStats', this._boundOnServerMediaStats);
        this._serverMediaStatsVoiceSession = voiceSession;
        return voiceSession;
    }

     _detachServerMediaStatsListener() {
        if (!this._serverMediaStatsVoiceSession) {
            return;
        }

        if (typeof this._serverMediaStatsVoiceSession.off === 'function') {
            this._serverMediaStatsVoiceSession.off('serverMediaStats', this._boundOnServerMediaStats);
        } else if (typeof this._serverMediaStatsVoiceSession.removeListener === 'function') {
            this._serverMediaStatsVoiceSession.removeListener('serverMediaStats', this._boundOnServerMediaStats);
        }

        this._serverMediaStatsVoiceSession = null;
    }

     _recordServerMediaStatsSubscribeFailure(error) {
        this._serverMediaStatsDiagnostics.subscribeFailureCount += 1;
        this._serverMediaStatsDiagnostics.lastFailure = {
            name: error?.name || 'Error',
            message: error?.message || String(error),
            code: error?.code || null,
            occurredAt: new Date().toISOString()
        };
    }

     _sendServerMediaStatsSubscribeRequest(voiceSession) {
        if (voiceSession?.requestManager?.sendRequest) {
            return voiceSession.requestManager.sendRequest('serverMediaStatsSubscribe', {}, 5000);
        }
        if (voiceSession?.sendRequest) {
            return voiceSession.sendRequest('serverMediaStatsSubscribe', {}, 5000);
        }

        const socket = this.getConnectionSocket();
        if (socket && typeof this.sendSocketRequest === 'function') {
            return this.sendSocketRequest(socket, {
                event: 'serverMediaStatsSubscribe',
                data: {}
            });
        }

        return null;
    }

     ensureServerMediaStatsSubscription() {
        if (this._serverMediaStatsSubscribed || this._serverMediaStatsSubscriptionInFlight) {
            return this._serverMediaStatsSubscriptionInFlight;
        }

        const voiceSession = this._attachServerMediaStatsListener();
        if (
            !voiceSession ||
            (
                typeof voiceSession.sendRequest !== 'function' &&
                typeof voiceSession.requestManager?.sendRequest !== 'function'
            )
        ) {
            this._serverMediaStatsDiagnostics.unavailableNoVoiceSessionCount += 1;
            return null;
        }

        this._serverMediaStatsDiagnostics.subscribeAttemptCount += 1;
        this._serverMediaStatsDiagnostics.lastAttemptAt = new Date().toISOString();
        const request = this._sendServerMediaStatsSubscribeRequest(voiceSession);
        if (!request || typeof request.then !== 'function') {
            this._serverMediaStatsDiagnostics.unavailableNoRequestPathCount += 1;
            return null;
        }

        this._serverMediaStatsSubscriptionInFlight = request.then((response) => {
            const data = response?.data;
            if (data?.subscribed === true) {
                this._serverMediaStatsSubscribed = true;
                this._serverMediaStatsDiagnostics.subscribeSuccessCount += 1;
                this._serverMediaStatsDiagnostics.lastSuccessAt = new Date().toISOString();
            } else if (data?.disabled === true) {
                this._serverMediaStatsDiagnostics.lastFailure = {
                    name: 'ServerMediaStatsDisabled',
                    message: 'Server media stats are disabled',
                    code: 'DISABLED',
                    occurredAt: new Date().toISOString()
                };
            }
        }).catch((error) => {
            this._recordServerMediaStatsSubscribeFailure(error);
            const logFailure = isExpectedPreconditionError(error)
                ? this.logger?.client?.debug
                : this.logger?.client?.warn;
            logFailure?.call(this.logger?.client, '[ServerMediaStatsOwner] Server media stats subscribe failed:', error);
        }).finally(() => {
            this._serverMediaStatsSubscriptionInFlight = null;
        });
        return this._serverMediaStatsSubscriptionInFlight;
    }

       getLatestServerMediaSnapshot(producerId) {
        const normalizedProducerId = (producerId || '');
        if (!normalizedProducerId) {
            return null;
        }
        return this._latestServerMediaByProducer.get(normalizedProducerId) || null;
    }

        _buildServerMediaSnapshot(target, serverStats) {
        if (!target?.producerId || !target?.videoConsumerId) {
            return null;
        }

        const producerStats = Array.isArray(serverStats?.producers)
            ? serverStats.producers.find((entry) => entry.id === target.producerId)
            : null;
        const consumerStats = Array.isArray(serverStats?.consumers)
            ? serverStats.consumers.find((entry) => entry.id === target.videoConsumerId)
            : null;

        if (!producerStats && !consumerStats) {
            return null;
        }

        return {
            timestamp: serverStats?.timestamp || Date.now(),
            producerId: target.producerId,
            consumerId: target.videoConsumerId,
            producerStatsAvailable: Boolean(producerStats),
            consumerStatsAvailable: Boolean(consumerStats),
            producerBitrateMbps: producerStats?.bitrate != null
                ? +(producerStats.bitrate / 1_000_000).toFixed(2)
                : null,
            consumerBitrateMbps: consumerStats?.bitrate != null
                ? +(consumerStats.bitrate / 1_000_000).toFixed(2)
                : null,
            producerScore: producerStats?.score ?? null,
            consumerScore: consumerStats?.score ?? null,
            currentLayers: consumerStats?.currentLayers || null,
            preferredLayers: consumerStats?.preferredLayers || null,
            targetLayers: consumerStats?.targetLayers || null,
            layerCapacity: consumerStats?.layerCapacity || null,
            availableOutgoingBitrate: consumerStats?.transport?.availableOutgoingBitrate ?? null,
            transportSendBitrate: consumerStats?.transport?.sendBitrate ?? null,
            transportRtpSendBitrate: consumerStats?.transport?.rtpSendBitrate ?? null,
            producerPacketCount: producerStats?.packetCount || 0,
            consumerPacketCount: consumerStats?.packetCount || 0,
            consumerPacketsLost: consumerStats?.packetsLost || 0,
            consumerFramesDecoded: consumerStats?.framesDecoded || 0
        };
    }

             _handleServerMediaStats(serverStats) {
        if (!serverStats || typeof serverStats !== 'object') {
            return;
        }

        this._serverMediaStatsSubscribed = true;
        this._serverMediaStatsDiagnostics.statsEventCount += 1;
        this._serverMediaStatsDiagnostics.lastStatsAt = new Date().toISOString();

        const multiRoomManager = this._getMultiRoomManager();
        const activeWatchTargets = typeof multiRoomManager?.getActiveWatchTargets === 'function'
            ? multiRoomManager.getActiveWatchTargets()
            : [];

        const nextSnapshotByProducer = new Map();
        for (const target of activeWatchTargets) {
            const snapshot = this._buildServerMediaSnapshot(target, serverStats);
            if (snapshot) {
                nextSnapshotByProducer.set(target.producerId, snapshot);
            }
        }
        this._latestServerMediaByProducer = nextSnapshotByProducer;
    }

     getDiagnostics() {
        return {
            subscribed: this._serverMediaStatsSubscribed === true,
            subscriptionInFlight: Boolean(this._serverMediaStatsSubscriptionInFlight),
            diagnostics: { ...this._serverMediaStatsDiagnostics },
            latestServerMediaByProducer: Array.from(this._latestServerMediaByProducer.entries()).map(
                ([producerId, snapshot]) => ({ producerId, snapshot })
            )
        };
    }

      destroy() {
        this.removeWindowEventListener('active-voice-session-changed', this._boundOnActiveVoiceSessionChanged);

        const multiRoomManager = this._getMultiRoomManager();
        if (multiRoomManager && typeof multiRoomManager.off === 'function') {
            multiRoomManager.off('screenViewStarted', this._boundOnScreenViewStarted);
            multiRoomManager.off('screenViewStopped', this._boundOnScreenViewStopped);
        }

        this._detachServerMediaStatsListener();
        this._latestServerMediaByProducer.clear();
        this._serverMediaStatsSubscribed = false;
        this._serverMediaStatsSubscriptionInFlight = null;
        this._activeVoiceSession = null;
    }
}
