import { consumeOnTransport } from '../shared/consumeOnTransport.js';
import { EventEmitter } from '../core/EventEmitter.js';
import { normalizeNegotiatedH264 } from '../../e2ee/mediaEncryption/negotiatedH264.js';
import { mediaResult, runMediaCommand, normalizeVoiceResponse, normalizeRemoteResponse, validateVoiceRetirementResponse, normalizeMediaSdkOutcome } from '../voiceOwnerResults.js';


export class ConsumerManager extends EventEmitter {
    constructor(dependencies) {
        super();
        for (const name of ['request', 'retireManager', 'registerRemoteResource', 'reportOwnerFailure']) {
            if (typeof dependencies[name] !== 'function') throw new TypeError(`ConsumerManager requires ${name}`);
            this[name] = dependencies[name];
        }
        if (typeof dependencies.ownerScope?.child !== 'function') throw new TypeError('ConsumerManager requires ownerScope');
        this.scope = dependencies.ownerScope;
        this.logger = dependencies.logger;
        this.transportManager = dependencies.transportManager;
        this.stateManager = dependencies.stateManager;
        this.mediaEncryptionManager = dependencies.mediaEncryptionManager;
        this.mediaTransformController = dependencies.mediaTransformController;
        this.options = dependencies.options;
        this._consumers = new Map();
        this._consumerOwnersById = new Map();
        this._transformAttachmentIdsByConsumerId = new Map();
        this._pendingCreateIds = new Set();
        this._pendingCloseIds = new Map();
        this._pendingStateById = new Map();
        for (const name of ['whenTransformWorkerReady', 'attachReceiverTransform', 'detachTransform']) {
            if (typeof this.mediaTransformController?.[name] !== 'function') throw new TypeError(`ConsumerManager requires MediaTransformController.${name}`);
        }
    }

    async createConsumer(consumerOptions) {
        const id = consumerOptions.id;
        if (this._pendingCreateIds.has(id) || this._consumers.has(id)) throw new TypeError('Duplicate consumer identity');
        const record = { owner: null, peerId: consumerOptions.appData.peerId, consumer: null, attachment: null, pending: null };
        record.owner = this.scope.child(`consumer-${id}`, { stop: () => {
            if (record.consumer && !record.consumer.closed) record.consumer.close();
        } });
        this._consumerOwnersById.set(id, record);
        this._pendingCreateIds.add(id);
        const resource = this.registerRemoteResource({ kind: 'consumer', start: () => Promise.resolve(consumerOptions),
            idFromAnswer: answer => answer.id,
            close: consumerId => this.request('closeConsumer', { consumerId }),
            validateClose: (response, id) => validateVoiceRetirementResponse(response, 'consumerClosed', 'consumerId', id, consumerOptions.roomId) });
        record.owner.scope.adopt('remote-consumer', resource, remote => remote.dispose());
        const result = await runMediaCommand(record.owner.scope, 'consumer-create', async scope => {
            if (this._pendingCloseIds.has(id)) return mediaResult('target-gone', 'consumer-closed-before-delivery');
            const transport = this.transportManager.recvTransport;
            if (!transport || transport.closed) return mediaResult('target-gone', 'receive-transport-unavailable');
            const encrypted = await this._createEncryptedConsumerOptions(consumerOptions, record, scope);
            const acquired = await consumeOnTransport(transport, encrypted, scope, this.transportManager);
            if (acquired.disposition) {
                if (record.pending) await scope.run('consumer-binding-complete', () => record.pending);
                return acquired;
            }
            const retiredAfterConsume = this.transportManager.admitContinuation(transport, scope, 'consumer-acquired');
            if (retiredAfterConsume) return retiredAfterConsume;
            scope.commit('consumer-target', () => { record.consumer = acquired; });
            if (record.pending) await scope.run('consumer-binding-complete', () => record.pending);
            const retiredAfterBinding = this.transportManager.admitContinuation(transport, scope, 'consumer-binding');
            if (retiredAfterBinding) return retiredAfterBinding;
            const consumer = record.consumer;
            if (this._pendingCloseIds.has(id)) return mediaResult('target-gone', 'consumer-closed-before-publication');
            scope.adopt('consumer-indices', consumer, value => {
                if (this._consumers.get(id) !== value) return;
                this._consumers.delete(id);
                this._transformAttachmentIdsByConsumerId.delete(id);
                this.stateManager.removeConsumer(id);
                this.emit('consumerClosed', { consumerId: id, consumer: value });
            });
            scope.commit('consumer-listeners', () => this._setupConsumerEventHandlers(consumer, record));
            scope.commit('consumer-publication', () => {
                this._consumers.set(id, consumer);
                if (record.attachment !== null) this._transformAttachmentIdsByConsumerId.set(id, record.attachment);
                this.stateManager.addConsumer(consumer);
            });
            const setup = await scope.run('consumer-setup', () => this._setupConsumer(consumer, consumerOptions, scope));
            if (setup?.disposition && setup.disposition !== 'applied') return setup;
            const retiredAfterSetup = this.transportManager.admitContinuation(transport, scope, 'consumer-ready');
            if (retiredAfterSetup) return retiredAfterSetup;
            return scope.commit('consumer-ready', () => {
                const pending = this._pendingStateById.get(id);
                if (pending?.state === 'paused' || (!pending && consumerOptions.producerPaused)) consumer.pause();
                else consumer.resume();
                this.emit('consumerCreated', consumer);
                return mediaResult('applied', null, consumer);
            });
        }, this.reportOwnerFailure);
        this._pendingCreateIds.delete(id);
        this._pendingCloseIds.delete(id);
        this._pendingStateById.delete(id);
        if (result.disposition !== 'applied') await this._retireConsumer(record, 'consumer-start-ended');
        if (record.owner.scope.retired && this._consumerOwnersById.get(id) === record) this._consumerOwnersById.delete(id);
        return result;
    }

    async _createEncryptedConsumerOptions(options, record, scope) {
        const metadata = this.mediaEncryptionManager.requireMetadataFromAppData(options.appData);
        if (metadata.roomId !== this.stateManager.mediaRoomId) throw new TypeError('Consumer encryption room mismatch');
        const producerOwnerUserId = options.appData.userId;
        if (!producerOwnerUserId) throw new TypeError('Consumer requires producer owner identity');
        await scope.wait('consumer-room-keys', () => this.mediaEncryptionManager.whenRoomKeysReady(metadata.roomId));
        await scope.wait('consumer-transform-worker-ready', () => this.mediaTransformController.whenTransformWorkerReady());
        const codec = this._resolveCodecFromRtpParameters(options.rtpParameters, options.kind);
        const negotiatedH264 = codec.mimeType.toLowerCase() === 'video/h264' ? normalizeNegotiatedH264(codec, options.rtpParameters.encodings) : null;
        return { ...options, onRtpReceiver: receiver => {
            record.pending = scope.run('receiver-binding', operation => {
                const id = operation.adopt('receiver-transform', this.mediaTransformController.attachReceiverTransform({
                    receiver, metadata, producerOwnerUserId, negotiatedH264, producerId: metadata.mediaStreamId,
                    onTerminal: outcome => this._handleAuthenticationTerminal(options.id, record, outcome),
                    kind: options.kind, codec, surfaceType: metadata.mediaSurfaceType, consumerId: options.id, roomId: options.roomId
                }), transform => this.mediaTransformController.detachTransform(transform, 'consumer-retired'));
                operation.commit('receiver-binding-index', () => { record.attachment = id; options.onRtpReceiver?.(receiver); });
            });
            return record.pending;
        } };
    }

    _handleAuthenticationTerminal(id, record, outcome) {
        if (this._consumerOwnersById.get(id) !== record || record.attachment !== outcome.attachmentId || record.authenticationTerminal) return Promise.resolve(false);
        record.authenticationTerminal = outcome;
        return this._retireConsumer(record, outcome.cause);
    }

    _setupConsumerEventHandlers(consumer, record) {
        for (const event of ['transportclose', 'trackended']) {
            const listener = () => { this._retireConsumer(record, event); };
            consumer.on(event, listener);
            record.owner.scope.adopt(`consumer-${event}`, listener, dispose => consumer.off(event, dispose));
        }
    }
    _setupConsumer() { return Promise.resolve(); }

    _retireConsumer(record, reason) {
        if (!record) return Promise.resolve(null);
        return record.owner.retire(reason).then(outcome => {
            for (const failure of [...outcome.disposerFailures, ...outcome.bodyFailures]) this.reportOwnerFailure(failure);
            return outcome;
        });
    }

    async closeConsumer(id) {
        const record = this._consumerOwnersById.get(id);
        if (!record) return mediaResult('already-retired', 'consumer-absent');
        const outcome = await this._retireConsumer(record, 'consumer-closed');
        if (!this._pendingCreateIds.has(id) && this._consumerOwnersById.get(id) === record) {
            this._consumerOwnersById.delete(id);
            this._pendingCloseIds.delete(id);
            this._pendingStateById.delete(id);
        }
        return mediaResult(outcome.disposerFailures.length || outcome.bodyFailures.length ? 'failed' : 'applied', 'consumer-closed', outcome, outcome.disposerFailures[0]?.error ?? outcome.bodyFailures[0]?.error ?? null);
    }
    closeConsumerAndNotifyServer(id) { return this.closeConsumer(id); }

    pauseConsumer(consumer) { return this._controlConsumer(consumer, true, true); }
    resumeConsumer(consumer, notifyServer = false) { return this._controlConsumer(consumer, false, notifyServer); }
    _controlConsumer(consumer, paused, notify) {
        const record = consumer && this._consumerOwnersById.get(consumer.id);
        if (!record || record.consumer !== consumer || record.owner.scope.retired) return Promise.resolve(mediaResult('target-gone', 'consumer-absent'));
        return runMediaCommand(record.owner.scope, 'consumer-control', async scope => {
            if (notify) {
                const eventName = paused ? 'pauseConsumer' : 'resumeConsumer';
                const request = { consumerId: consumer.id, roomId: this.stateManager.roomId };
                const answer = await scope.wait('consumer-control-answer', () => normalizeVoiceResponse(scope, this.request(eventName, request), this.options.socket, eventName, this.options.requestOwner, request));
                if (answer.disposition) return answer;
            }
            return scope.commit('consumer-control-publication', () => {
                if (paused) consumer.pause(); else consumer.resume();
                this.emit(paused ? 'consumerPaused' : 'consumerResumed', consumer);
                return mediaResult('applied', null, consumer);
            });
        }, this.reportOwnerFailure);
    }

    markPendingClose(id, peerId = null) {
        this._pendingStateById.delete(id);
        this._pendingCloseIds.set(id, peerId);
        const record = this._consumerOwnersById.get(id);
        if (record) this.closeConsumer(id);
    }
    markPendingPause(id, peerId = null) {
        if (!this._pendingCloseIds.has(id)) this._pendingStateById.set(id, { state: 'paused', peerId });
    }
    markPendingResume(id, peerId = null) {
        if (!this._pendingCloseIds.has(id)) this._pendingStateById.set(id, { state: 'resumed', peerId });
    }
    isConsumerCreationPending(id) { return this._pendingCreateIds.has(id); }
    clearPendingForPeer(peerId) {
        for (const [id, record] of this._consumerOwnersById) {
            if (record.peerId !== peerId) continue;
            this.markPendingClose(id, peerId);
            this._retireConsumer(record, 'peer-departed');
        }
        for (const [id, value] of this._pendingCloseIds) if (value === peerId && !this._pendingCreateIds.has(id)) this._pendingCloseIds.delete(id);
        for (const [id, value] of this._pendingStateById) if (value.peerId === peerId && !this._pendingCreateIds.has(id)) this._pendingStateById.delete(id);
    }

    createConsumerWithScalability(data) {
        return this.createConsumer({ ...data, paused: true, streamId: `${data.peerId}-mic-webcam`,
            appData: { ...data.appData, peerId: data.peerId, userId: data.userId } });
    }
    stopMedia() { for (const consumer of this._consumers.values()) if (!consumer.closed) consumer.close(); }
    cleanup() { return this.retireManager('consumer-manager-close'); }
    getConsumerRetirements() { return this.scope.snapshot().pendingAcquisitions; }
    getDebugInfo() { return { consumerCount: this._consumers.size, consumers: [...this._consumers.values()].map(consumer => ({ id: consumer.id, producerId: consumer.producerId, peerId: consumer.appData.peerId })) }; }

    _resolveCodecFromRtpParameters(rtpParameters, kind) {
        if (!rtpParameters || typeof rtpParameters !== 'object') {
            throw new Error('Consumer RTP parameters are required for media encryption');
        }
        if (!Array.isArray(rtpParameters.codecs) || rtpParameters.codecs.length === 0) {
            throw new Error('Consumer codec parameters are required for media encryption');
        }
        const primaryCodec = rtpParameters.codecs.find((codec) => {
            const mimeType = typeof codec?.mimeType === 'string' ? codec.mimeType.toLowerCase() : '';
            return mimeType && !mimeType.endsWith('/rtx');
        });
        if (!primaryCodec) {
            throw new Error('Consumer primary codec is required for media encryption');
        }
        if (kind === 'audio' && primaryCodec.mimeType.toLowerCase() !== 'audio/opus') {
            throw new Error('Encrypted audio consumers require Opus');
        }
        return primaryCodec;
    }
    _parseScalabilityMode(scalabilityMode = '') {
        if (typeof scalabilityMode !== 'string') {
            return { spatialLayers: 1, temporalLayers: 1 };
        }

        const match = scalabilityMode.trim().match(/[LS](\d+)T(\d+)/i);
        if (!match) {
            return { spatialLayers: 1, temporalLayers: 1 };
        }

        return {
            spatialLayers: Math.max(1, Number.parseInt(match[1], 10) || 1),
            temporalLayers: Math.max(1, Number.parseInt(match[2], 10) || 1)
        };
    }

    _derivePreferredLayersFromRtpParameters(rtpParameters) {
        const encodings = Array.isArray(rtpParameters?.encodings)
            ? rtpParameters.encodings.filter(Boolean)
            : [];

        if (encodings.length === 0) {
            return { spatialLayer: 0, temporalLayer: 0 };
        }

        let spatialLayerCount = encodings.length;
        const temporalLayerCounts = [];

        for (const encoding of encodings) {
            const { spatialLayers, temporalLayers } = this._parseScalabilityMode(encoding?.scalabilityMode);
            spatialLayerCount = Math.max(spatialLayerCount, spatialLayers);
            temporalLayerCounts.push(temporalLayers);
        }
        if (encodings.length === 1 && spatialLayerCount > 1) {
            while (temporalLayerCounts.length < spatialLayerCount) {
                temporalLayerCounts.push(temporalLayerCounts[0] || 1);
            }
        }

        const preferredLayers = {
            spatialLayer: Math.max(0, spatialLayerCount - 1)
        };

        preferredLayers.temporalLayer = Math.max(
            0,
            (temporalLayerCounts[preferredLayers.spatialLayer] || 1) - 1
        );

        return preferredLayers;
    }

    async getConsumerStats(consumerId) {
        const consumer = this._consumers.get(consumerId);
        if (!consumer) {
            return null;
        }

        const transport = this.transportManager.recvTransport;
        if (!transport) return null;
        const stats = await normalizeMediaSdkOutcome(consumer.getStats(), this.transportManager, transport);
        if (stats?.disposition) this.logger.client.debug('Consumer stats transport owner retired');
        return stats;
    }

    async getConsumerRemoteStats(consumerId) {
        if (!this._consumers.has(consumerId)) return null;
        const request = { consumerId };
        return normalizeRemoteResponse(this.request('getConsumerStats', request), this.options.socket, 'getConsumerStats', this.options.requestOwner, request);
    }
    getConsumer(consumerId) {
        return this._consumers.get(consumerId);
    }

    getConsumersByPeerId(peerId) {
        return Array.from(this._consumers.values())
            .filter(consumer => consumer.appData?.peerId === peerId);
    }
 }
