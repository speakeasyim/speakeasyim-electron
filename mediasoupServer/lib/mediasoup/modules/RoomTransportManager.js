import { SocketClientError } from '../../SocketClientError.js';
import { recordMediaResourceEvent } from '../mediaResourceDiagnostics.js';
// RoomTransportManager.js - WebRTC transport creation and management
import Logger from '../../Logger.js';
import config from '../../../config.js';
import { errors } from 'mediasoup';
import { peerConnections } from '../peerManager.js';

const logger = new Logger('RoomTransportManager');
const MAX_WEBRTC_TRANSPORTS_PER_PEER = 3;

export class RoomTransportRetiredError extends Error {
    constructor() {
        super('Peer not found');
        this.name = 'RoomTransportRetiredError';
    }
}

function cloneListenInfos(listenInfos = []) {
    return listenInfos.map((listenInfo) => ({ ...listenInfo }));
}


function pushTransportDebugEvent(transport, event, detail = null) {
    recordMediaResourceEvent(transport, event, detail);
}

export class RoomTransportManager {
    constructor(roomCore, peerManager) {
        this._roomCore = roomCore;
        this._peerManager = peerManager;
        this._pendingTransportCreations = new WeakMap();
        this._transportCreations = new Set();
        this._retainedTransports = new Map();
        this._scheduledTransportCensus = null;
        this._peerManager.fencePeerTransports = (peer) => this._fencePeerTransports(peer);
        this._peerManager.retirePeerTransports = (peer) => this._retirePeerTransports(peer);
    }

    _buildTransportOptions(forceTcp, producing, consuming) {
        const baseTransportOptions = config.mediasoup.webRtcTransportOptions;
        const transportOptions = {
            ...baseTransportOptions,
            listenInfos: cloneListenInfos(baseTransportOptions.listenInfos)
        };

        if (forceTcp) {
            transportOptions.listenInfos = transportOptions.listenInfos
                .filter((listenInfo) => listenInfo.protocol === 'tcp');
        }

        // Spread transport options at the top level — mediasoup's
        // createWebRtcTransport destructures flat, not nested.
        const createOptions = {
            ...transportOptions,
            webRtcServer: this._roomCore.webRtcServer,
            iceConsentTimeout: 20,
            appData: { producing, consuming }
        };

        if (forceTcp) {
            createOptions.enableUdp = false;
            createOptions.enableTcp = true;
        }

        return createOptions;
    }

    async createWebRtcTransport(peerId, forceTcp, producing, consuming) {
        const creation = this._createWebRtcTransport(peerId, forceTcp, producing, consuming);
        this._transportCreations.add(creation);
        try {
            return await creation;
        } finally {
            this._transportCreations.delete(creation);
        }
    }

    async _createWebRtcTransport(peerId, forceTcp, producing, consuming) {
        const peer = this._roomCore.peers.get(peerId);
        if (!peer || peer.retiring || this._roomCore.closed) {
            throw new RoomTransportRetiredError();
        }

        const pendingCount = this._pendingTransportCreations.get(peer) || 0;
        if (peer.data.transports.size + pendingCount >= MAX_WEBRTC_TRANSPORTS_PER_PEER) {
            const error = new Error('WebRTC transport capacity reached');
            error.code = 'ROOM_TRANSPORT_CAPACITY_REACHED';
            throw error;
        }
        this._pendingTransportCreations.set(peer, pendingCount + 1);

        let transport = null;
        let committed = false;
        try {
            const webRtcTransportOptions = this._buildTransportOptions(forceTcp, producing, consuming);
            transport = await this._roomCore.mediasoupRouter.createWebRtcTransport(webRtcTransportOptions);
            this._retainedTransports.set(transport.id, { transport, peer, pending: false, evidence: null, error: null, retirement: null });
            const { maxIncomingBitrate, maxOutgoingBitrate } = config.mediasoup.webRtcTransportOptions;

            if (maxIncomingBitrate) {
                try { await transport.setMaxIncomingBitrate(maxIncomingBitrate); }
                catch (error) {
                    logger.warn(`Failed to set max incoming bitrate: ${error.message}`);
                }
            }
            if (maxOutgoingBitrate) {
                try { await transport.setMaxOutgoingBitrate(maxOutgoingBitrate); }
                catch (error) {
                    logger.warn(`Failed to set max outgoing bitrate: ${error.message}`);
                }
            }
            if (this._roomCore.peers.get(peerId) !== peer || this._roomCore.closed || peer.retiring || transport.closed) {
                throw new RoomTransportRetiredError();
            }

            logger.debug(`Created transport ${transport.id}, ICE state: ${transport.iceState}`);
            pushTransportDebugEvent(transport, 'created', {
                iceState: transport.iceState || null,
                dtlsState: transport.dtlsState || null,
                producing: !!producing,
                consuming: !!consuming
            });
            this._setupTransportEventHandlers(transport, peerId, peer);
            peer.data.transports.set(transport.id, transport);
            committed = true;

            return {
                id: transport.id,
                iceParameters: transport.iceParameters,
                iceCandidates: transport.iceCandidates,
                dtlsParameters: transport.dtlsParameters
            };
        } catch (error) {
            if (transport && !committed) {
                try {
                    await this._retireTransport(peer, transport);
                } catch (cleanupError) {
                    throw new AggregateError([error, cleanupError], error.message, { cause: error });
                }
            }
            throw error;
        } finally {
            const remaining = (this._pendingTransportCreations.get(peer) || 1) - 1;
            if (remaining === 0) {
                this._pendingTransportCreations.delete(peer);
            } else {
                this._pendingTransportCreations.set(peer, remaining);
            }
        }
    }

    async connectWebRtcTransport(peerId, transportId, dtlsParameters) {
        const peer = this._roomCore.peers.get(peerId);
        if (!peer || peer.retiring) return 'retired';
        const transport = peer.data.transports.get(transportId);
        if (!transport || transport.closed) return 'retired';

        const isRetired = () => {
            if (this._roomCore.closed || this._roomCore.peers.get(peerId) !== peer || peer.retiring
                || peer.data.transports.get(transportId) !== transport || transport.closed
                || this._retainedTransports.get(transportId)?.pending === true) return true;
            return false;
        };
        if (isRetired()) return 'retired';

        try {
            await transport.connect({ dtlsParameters });
        } catch (error) {
            if (isRetired() && (error instanceof errors.NotFoundError || error instanceof errors.WorkerClosedError)) return 'retired';
            throw error;
        }

        return isRetired() ? 'retired' : 'Success';
    }

    captureTransportTarget(peerId, transportId) {
        const peer = this._roomCore.peers.get(peerId);
        const target = { peerId, peer, transportId, transport: peer?.data.transports.get(transportId), connection: peerConnections.get(peerId), connectionUserId: peerConnections.get(peerId)?.user?.id };
        return this.isTransportTargetCurrent(target) ? target : { outcome: 'refused' };
    }

    isTransportTargetCurrent(target) {
        const { peerId, peer, transportId, transport, connection, connectionUserId } = target;
        return !this._roomCore.closed && Boolean(peer) && !peer.retiring && this._roomCore.peers.get(peerId) === peer
            && peerConnections.get(peerId) === connection && connection?.user?.id === connectionUserId && Boolean(transport) && !transport.closed
            && peer.data.transports.get(transportId) === transport && this._retainedTransports.get(transportId)?.pending !== true;
    }

    async collectTransportStats(target) {
        if (!this.isTransportTargetCurrent(target)) return { outcome: 'refused' };
        let stats;
        try { stats = await target.transport.getStats(); }
        catch (error) {
            if (!(error instanceof AggregateError) && (error instanceof errors.NotFoundError
                || (error instanceof errors.WorkerClosedError && !this.isTransportTargetCurrent(target)))) return { outcome: 'refused' };
            throw error;
        }
        return this.isTransportTargetCurrent(target) ? stats : { outcome: 'refused' };
    }

    // peer-owned transport release. A transport abandoned before it ever
    // connected never reaches the ICE/DTLS close path, so the owning client must
    // be able to free it explicitly.
    async closeWebRtcTransport(peerId, transportId) {
        const retained = this._retainedTransports.get(transportId);
        if (!retained || retained.peer.id !== peerId) {
            throw new SocketClientError('NOT_FOUND', `transport with id "${transportId}" not found`);
        }
        await this._retireTransport(retained.peer, retained.transport);
        return 'Success';
    }

    hasPendingRetainedResources() {
        return this._transportCreations.size > 0
            || Array.from(this._retainedTransports.values()).some((record) => record.pending);
    }

    async _retireTransport(peer, transport) {
        const retained = this._retainedTransports.get(transport.id);
        if (retained?.evidence && !retained.pending && retained.peer.id === peer.id && retained.transport.id === transport.id) return;
        if (!retained || retained.peer !== peer || retained.transport !== transport) throw new Error('Transport ownership changed');
        this._fenceTransport(retained);
        retained.retirement ??= this._confirmTransportDisposal(retained, peer, transport).finally(() => {
            retained.retirement = null;
        });
        return retained.retirement;
    }

    _fenceTransport(retained) {
        if (retained.pending && (!retained.error || retained.retirement)) return;
        retained.pending = true;
        retained.localFailures = [];
        const { peer, transport } = retained;
        for (const operation of [
            () => this.cleanupTransportHandlers(transport),
            () => { if (!transport.closed) transport.close(); },
            () => { if (peer.data.transports.get(transport.id) === transport) peer.data.transports.delete(transport.id); }
        ]) {
            try { operation(); } catch (error) { retained.localFailures.push(error); }
        }
    }

    _fencePeerTransports(peer) {
        for (const record of this._retainedTransports.values()) {
            if (record.peer === peer && (record.pending || peer.data.transports.get(record.transport.id) === record.transport)) {
                this._fenceTransport(record);
            }
        }
    }

    _retireClosedTransport(peer, transport) {
        this._retireTransport(peer, transport).catch((error) => {
            logger.error('Transport retirement failed', { transportId: transport.id, error: error.message });
        });
    }

    _readTransportIdsAfterClose() {
        this._scheduledTransportCensus ??= Promise.resolve().then(async () => {
            // A close after the dump is issued needs a new census.
            this._scheduledTransportCensus = null;
            const census = await this._roomCore.mediasoupRouter.dump();
            if (!Array.isArray(census.transportIds)) throw new Error('Invalid transport parent census');
            return new Set(census.transportIds);
        });
        return this._scheduledTransportCensus;
    }

    async _confirmTransportDisposal(retained, peer, transport) {
        try {
            const router = this._roomCore.mediasoupRouter;
            let failure;
            try {
                const transportIds = await this._readTransportIdsAfterClose();
                if (transportIds.has(transport.id)) throw new Error('Transport remains in owning router');
                retained.evidence = 'router-dump';
            } catch (error) {
                failure = error;
                const worker = this._roomCore._worker;
                if (worker) {
                    try {
                        const census = await worker.dump();
                        if (!Array.isArray(census.routerIds)) throw new Error('Invalid router parent census');
                        if (!census.routerIds.includes(router.id)) retained.evidence = 'worker-dump';
                    } catch (workerError) { failure = workerError; }
                    if (!retained.evidence && worker.closed) {
                        await this._roomCore._workerExit;
                        retained.evidence = 'worker-exit';
                    }
                }
            }
            if (!retained.evidence) throw failure || new Error('Transport disposal is unconfirmed');
            if (retained.localFailures.length > 0) {
                throw new AggregateError(retained.localFailures, 'Transport local close failed', { cause: retained.localFailures[0] });
            }
            if (retained.notification) await retained.notification();
            retained.error = null;
            retained.pending = false;
            retained.peer = { id: peer.id };
            retained.transport = { id: transport.id };
        } catch (error) {
            retained.error = error;
            throw error;
        }
    }

    async _joinRetirements(records, message) {
        const results = await Promise.allSettled(records.map((record) => this._retireTransport(record.peer, record.transport)));
        const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
        if (failures.length) throw new AggregateError(failures, message);
    }

    _retirePeerTransports(peer) {
        return this._joinRetirements(
            Array.from(this._retainedTransports.values()).filter((record) => record.peer === peer
                && (record.pending || peer.data.transports.get(record.transport.id) === record.transport)),
            'Peer transport retirement failed'
        );
    }

    async reconcileRetainedTransports() {
        await Promise.allSettled(this._transportCreations);
        return this._joinRetirements(
            Array.from(this._retainedTransports.values()).filter((record) => record.pending),
            'Retained transport disposal failed'
        );
    }

    hasRetainedTransport(peerId, transportId) {
        return this._retainedTransports.get(transportId)?.peer.id === peerId;
    }

    _setupTransportEventHandlers(transport, peerId, capturedPeer) {
        // Store all handlers for cleanup to prevent memory leaks
        const handlers = {};
        const closeTransportForState = (stateReason) => {
            logger.warn(`Closing transport ${transport.id} for peer ${peerId} due to state: ${stateReason}`);
            const retained = this._retainedTransports.get(transport.id);
            retained.notification = async () => {
                await this._peerManager.notifyPeer(peerId, 'transportClosed', {
                    transportId: transport.id, reason: stateReason
                });
                retained.notification = null;
            };
            this._retireClosedTransport(capturedPeer, transport);
        };

        handlers.icestatechange = (iceState) => {
            pushTransportDebugEvent(transport, 'icestatechange', { iceState });
            if (iceState === 'disconnected') {
                logger.warn(`ICE state disconnected for transport ${transport.id}; waiting for recovery`);
            }
        };

        handlers.dtlsstatechange = (dtlsState) => {
            pushTransportDebugEvent(transport, 'dtlsstatechange', { dtlsState });
            if (dtlsState === 'failed' || dtlsState === 'closed') {
                logger.warn(`DTLS state ${dtlsState} for transport ${transport.id}`);
                closeTransportForState(`dtls:${dtlsState}`);
            }
        };

        // Register handlers
        transport.on('icestatechange', handlers.icestatechange);
        transport.on('dtlsstatechange', handlers.dtlsstatechange);

        // Store handlers for cleanup
        transport.appData.eventHandlers = handlers;

        // Enable bandwidth-estimation trace events when requested.
        if (process.env.ENABLE_FREEZE_TRACE_EVENTS === '1') {
            const traceListener = (trace) => {
                if (trace.type === 'bwe') {
                    this._roomCore.emit('transportBweTrace', {
                        transportId: transport.id,
                        peerId,
                        ts: Date.now(),
                        workerTs: trace.timestamp,
                        direction: trace.direction,
                        info: trace.info
                    });
                }
            };
            transport.enableTraceEvent(['bwe']).catch((error) => {
                logger.error('Failed to enable transport BWE trace', {
                    transportId: transport.id,
                    peerId,
                    error: error?.message || String(error)
                });
            });
            transport.on('trace', traceListener);
            transport.appData.traceListener = traceListener;
        }

        // Observer handlers (these are automatically cleaned up when transport closes)
        transport.observer.on('close', () => {
            pushTransportDebugEvent(transport, 'observerclose', {
                iceState: transport.iceState || null,
                dtlsState: transport.dtlsState || null
            });
            logger.debug(`Transport ${transport.id} closed`);
            if (!this._retainedTransports.get(transport.id).pending) this._retireClosedTransport(capturedPeer, transport);
        });
    }

    /**
     * Clean up transport event handlers before closing
     * Called by RoomPeerManager when closing a peer
     */
    cleanupTransportHandlers(transport) {
        if (!transport) return;

        const handlers = transport.appData?.eventHandlers;
        if (handlers) {
            if (handlers.icestatechange) {
                transport.removeListener('icestatechange', handlers.icestatechange);
            }
            if (handlers.dtlsstatechange) {
                transport.removeListener('dtlsstatechange', handlers.dtlsstatechange);
            }
            transport.appData.eventHandlers = null;
        }

         if (transport.appData?.traceListener) {
            transport.removeListener('trace', transport.appData.traceListener);
            transport.appData.traceListener = null;
        }
    }
}
