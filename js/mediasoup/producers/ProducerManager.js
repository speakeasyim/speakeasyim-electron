import { EventEmitter } from '../core/EventEmitter.js';
import { classifyRoomMediaPrecondition, mediaResult, normalizeMediaSdkOutcome, normalizeRemoteResponse, normalizeVoiceResponse } from '../voiceOwnerResults.js';

export class ProducerManager extends EventEmitter {
    constructor(dependencies) {
        super();
        for (const name of ['request', 'retireManager', 'reportOwnerFailure']) {
            if (typeof dependencies[name] !== 'function') throw new TypeError(`ProducerManager requires ${name}`);
            this[name] = dependencies[name];
        }
        if (typeof dependencies.ownerScope?.child !== 'function') throw new TypeError('ProducerManager requires ownerScope');
        this.scope = dependencies.ownerScope;
        this.logger = dependencies.logger;
        this.transportManager = dependencies.transportManager;
        this.stateManager = dependencies.stateManager;
        this.mediaEncryptionManager = dependencies.mediaEncryptionManager;
        this.mediaTransformController = dependencies.mediaTransformController;
        this.options = dependencies.options;
        this._producers = new Map();
        this._producerOwnersById = new Map();
        this._transformAttachmentIdsByProducerId = new Map();
        this._trackIntentByProducer = new WeakMap();
        for (const name of ['whenTransformWorkerReady', 'attachSenderTransform', 'detachTransform']) {
            if (typeof this.mediaTransformController?.[name] !== 'function') throw new TypeError(`ProducerManager requires MediaTransformController.${name}`);
        }
    }

    async createProducer(track, options) {
        if (typeof options.ownerScope?.child !== 'function') throw new TypeError('Producer acquisition requires its resource scope');
        const owner = options.ownerScope.child('producer');
        const scope = owner.scope;
        const attachment = { id: null, pending: null, producer: null };
        let raw = null;
        let unregister = null;
        try {
            const result = await scope.run('producer-create', async operation => {
                const transport = this.transportManager.sendTransport;
                if (!transport || transport.closed) return mediaResult('target-gone', 'send-transport-unavailable');
                const encrypted = await this._createEncryptedProducerOptions(track, options, attachment, operation);
                const retiredBeforeProduce = this.transportManager.admitContinuation(transport, operation, 'producer-admission');
                if (retiredBeforeProduce) return retiredBeforeProduce;
                if (track.readyState === 'ended') return mediaResult('target-gone', 'producer-track-unavailable');
                operation.commit('producer-library-admission', () => {
                    unregister = this.transportManager.registerProducerScope(encrypted.appData, operation);
                    raw = normalizeMediaSdkOutcome(transport.produce({ track, ...encrypted, stopTracks: false, disableTrackOnPause: false }), this.transportManager, transport);
                });
                raw.then(() => unregister(), () => unregister());
                const producer = await operation.wait('producer-acquisition', () => raw, resource => { if (!resource.disposition && !resource.closed) resource.close(); });
                if (producer.disposition) {
                    if (attachment.pending) await operation.run('producer-binding-complete', () => attachment.pending);
                    return producer;
                }
                const retiredAfterProduce = this.transportManager.admitContinuation(transport, operation, 'producer-acquired');
                if (retiredAfterProduce) return retiredAfterProduce;
                operation.commit('producer-transform-target', () => { attachment.producer = producer; });
                if (attachment.pending) await operation.run('producer-binding-complete', () => attachment.pending);
                const retiredAfterBinding = this.transportManager.admitContinuation(transport, operation, 'producer-binding');
                if (retiredAfterBinding) return retiredAfterBinding;
                operation.adopt('producer-index', producer, resource => {
                    if (this._producers.get(resource.id) !== resource) return;
                    this._producers.delete(resource.id);
                    this._producerOwnersById.delete(resource.id);
                    this._transformAttachmentIdsByProducerId.delete(resource.id);
                    this.stateManager.removeProducer(resource.id);
                    this.emit('producerClosed', { producerId: resource.id, producer: resource });
                });
                this._setupProducerEventHandlers(producer, owner);
                return operation.commit('producer-publication', () => {
                    this._producers.set(producer.id, producer);
                    this._producerOwnersById.set(producer.id, owner);
                    if (attachment.id !== null) this._transformAttachmentIdsByProducerId.set(producer.id, attachment.id);
                    this.stateManager.addProducer(producer);
                    this._trackIntentByProducer.set(producer, options.getTrackEnabled ?? (() => true));
                    producer.track.enabled = !producer.paused && this._trackIntentByProducer.get(producer)();
                    options.onProducerTarget?.(producer);
                    this.emit('producerCreated', producer);
                    return mediaResult('applied', null, producer);
                });
            });
            if (result.disposition !== 'applied') await this._retireProducer(owner, result.reason);
            return result;
        } catch (error) {
            const ownCancellation = scope.isCancellation(error);
            const precondition = ownCancellation ? null : classifyRoomMediaPrecondition(error, {
                mediaEncryptionManager: this.mediaEncryptionManager, roomId: this.stateManager.mediaRoomId, logger: this.logger
            });
            if (!ownCancellation && !precondition) this.reportOwnerFailure(Object.freeze({ owner: 'producer', stage: 'acquisition', error }));
            await this._retireProducer(owner, 'acquisition-ended');
            if (ownCancellation) return mediaResult('cancelled', 'producer-retired');
            return precondition ?? mediaResult('failed', 'producer-acquisition-failed', null, error);
        }
    }

    async _createEncryptedProducerOptions(track, options, attachment, scope) {
        const roomId = this.stateManager.mediaRoomId;
        const peerId = this.stateManager.peerId;
        const displayName = this.stateManager.displayName;
        if (!roomId || !peerId || !displayName) throw new TypeError('Producer requires exact room and peer authority');
        await scope.wait('producer-room-keys', () => this.mediaEncryptionManager.whenRoomKeysReady(roomId));
        await scope.wait('producer-transform-worker-ready', () => this.mediaTransformController.whenTransformWorkerReady());
        const appData = options.appData ?? {};
        const codec = options.codec ?? (track.kind === 'audio' ? 'audio/opus' : null);
        const binding = await scope.wait('producer-binding', () => this.mediaEncryptionManager.createMediaProducerBinding({
            roomId, mediaSurfaceType: appData.share === true ? 'screen_share' : 'room_media',
            mediaSurfaceId: appData.share === true ? appData.mediaSurfaceId : roomId, kind: track.kind, codec
        }), resource => this.mediaEncryptionManager.discardProducerBinding(resource));
        return { ...options, appData: { ...appData, ...binding.metadata, peerId, displayName },
            onRtpSender: sender => {
                attachment.pending = scope.run('sender-binding', operation => {
                    const id = operation.adopt('sender-transform', this.mediaTransformController.attachSenderTransform({
                        sender, binding, producerId: binding.metadata.mediaStreamId, kind: track.kind,
                        codec, surfaceType: binding.metadata.mediaSurfaceType
                    }), transform => this.mediaTransformController.detachTransform(transform, 'producer-retired'));
                    operation.commit('sender-binding-index', () => { attachment.id = id; options.onRtpSender?.(sender); });
                });
                return attachment.pending;
            }
        };
    }

    _setupProducerEventHandlers(producer, owner) {
        const bind = (event, listener) => {
            producer.on(event, listener);
            owner.scope.adopt(`producer-${event}`, listener, handler => producer.off(event, handler));
        };
        bind('transportclose', () => { this._retireProducer(owner, 'transport-closed'); this.emit('producerTransportClosed', producer); });
        bind('trackended', () => { this._retireProducer(owner, 'track-ended'); this._handleTrackEnded(producer); });
    }

    _handleTrackEnded(producer) { this.closeProducer(producer.id); }

    _retireProducer(owner, reason) {
        return owner.retire(reason).then(outcome => {
            for (const failure of [...outcome.disposerFailures, ...outcome.bodyFailures]) this.reportOwnerFailure(failure);
            return outcome;
        });
    }

    async closeProducer(producerId) {
        const owner = this._producerOwnersById.get(producerId);
        if (!owner) return mediaResult('already-retired', 'producer-absent');
        const outcome = await this._retireProducer(owner, 'producer-closed');
        return mediaResult(outcome.bodyFailures.length || outcome.disposerFailures.length ? 'failed' : 'applied', 'producer-closed', outcome, outcome.bodyFailures[0]?.error ?? outcome.disposerFailures[0]?.error ?? null);
    }

    async retireProducerFromServer(producerId) {
        const owner = this._producerOwnersById.get(producerId);
        if (!owner) return mediaResult('already-retired', 'producer-absent');
        const outcome = await this._retireProducer(owner, 'server-retired');
        return mediaResult(outcome.bodyFailures.length || outcome.disposerFailures.length ? 'failed' : 'applied', 'server-retired', outcome, outcome.bodyFailures[0]?.error ?? outcome.disposerFailures[0]?.error ?? null);
    }

    getProducer(id) { return this._producers.get(id); }

    async _controlProducer(id, paused) {
        const producer = this._producers.get(id);
        const owner = this._producerOwnersById.get(id);
        if (!producer || !owner) return mediaResult('target-gone', 'producer-absent');
        try {
            return await owner.scope.run('producer-control', async scope => {
                const previous = { paused: producer.paused, enabled: producer.track?.enabled };
                if (paused) scope.commit('local-pause', () => { producer.pause(); if (producer.track) producer.track.enabled = false; });
                const eventName = paused ? 'pauseProducer' : 'resumeProducer';
                const request = { producerId: id, roomId: this.stateManager.roomId };
                let answer = null;
                let failure = null;
                try {
                    answer = await scope.wait('producer-control-answer', () => normalizeVoiceResponse(scope, this.request(eventName, request), this.options.socket, eventName, this.options.requestOwner, request));
                } catch (error) {
                    if (scope.isCancellation(error) || scope.retired) throw error;
                    failure = error;
                }
                if (failure || answer.disposition === 'refused') scope.commit(failure ? 'producer-control-failed' : 'producer-control-refused', () => {
                    if (previous.paused) producer.pause(); else producer.resume();
                    if (producer.track) producer.track.enabled = previous.enabled;
                });
                if (failure) throw failure;
                if (answer.disposition) return answer;
                return scope.commit('producer-control-complete', () => {
                    if (!paused) producer.resume();
                    if (producer.track) producer.track.enabled = !paused && this._trackIntentByProducer.get(producer)();
                    this.emit(paused || !producer.track?.enabled ? 'producerPaused' : 'producerResumed', { producerId: id, producer });
                    return mediaResult('applied', null, producer);
                });
            });
        } catch (error) {
            if (owner.scope.isCancellation(error)) return mediaResult('cancelled', 'producer-retired');
            this.reportOwnerFailure(Object.freeze({ owner: 'producer', stage: 'control', error }));
            return mediaResult('failed', 'producer-control-failed', null, error);
        }
    }

    pauseProducer(id) { return this._controlProducer(id, true); }
    resumeProducer(id) { return this._controlProducer(id, false); }

    async replaceProducerTrack(id, candidate) {
        const producer = this._producers.get(id);
        const owner = this._producerOwnersById.get(id);
        if (!owner || owner.scope.retired || !producer || producer.closed) { await candidate.retire('target-gone'); return mediaResult('target-gone', 'producer-absent'); }
        const transport = this.transportManager.sendTransport;
        let committed = false;
        try {
            const replacement = await candidate.scope.run('replace-track', async scope => {
                const replaced = await scope.wait('library-replace-track', () => candidate.track.readyState === 'ended' ? mediaResult('target-gone', 'producer-track-unavailable')
                    : normalizeMediaSdkOutcome(producer.replaceTrack({ track: candidate.track }), this.transportManager, transport));
                if (replaced?.disposition) return replaced;
                const retiredAfterReplacement = this.transportManager.admitContinuation(transport, scope, 'producer-track-replaced');
                if (retiredAfterReplacement) return retiredAfterReplacement;
                scope.commit('replacement-publication', () => { candidate.commit(producer); committed = true;
                    if (producer.track) producer.track.enabled = !producer.paused && this._trackIntentByProducer.get(producer)(); });
            });
            if (replacement?.disposition) { await candidate.retire('replacement-ended'); return Object.freeze({ ...replacement, replacementCommitted: false }); }
            return Object.freeze({ ...mediaResult('applied', null, producer), replacementCommitted: true });
        } catch (error) {
            if (!committed) await candidate.retire('replacement-failed');
            return Object.freeze({ ...mediaResult(candidate.scope.isCancellation(error) ? 'cancelled' : 'failed',
                'replacement-ended', committed ? producer : null, candidate.scope.isCancellation(error) ? null : error), replacementCommitted: committed });
        }
    }

    stopMedia() {
        for (const producer of this._producers.values()) if (producer.track) producer.track.enabled = false;
    }

    cleanup() { return this.retireManager('producer-manager-close'); }
    getProducerRetirements() { return this.options.getRetirementView().local.scopeSnapshot.pendingAcquisitions; }
    async getProducerStats(id) {
        const producer = this._producers.get(id);
        if (!producer) return null;
        const scope = this._producerOwnersById.get(id).scope;
        try {
            return await scope.run('producer-diagnostic-stats', async scope => {
                const stats = await scope.wait('producer-stats', () => producer.getStats());
                return scope.commit('producer-stats-publication', () => stats);
            });
        } catch (error) {
            if (scope.isCancellation(error)) return mediaResult('cancelled', 'owner-retired');
            throw error;
        }
    }
    async getProducerRemoteStats(producerId) {
        if (!this._producers.has(producerId)) return null;
        const request = { producerId };
        return normalizeRemoteResponse(this.request('getProducerStats', request), this.options.socket, 'getProducerStats', this.options.requestOwner, request);
    }
    getDebugInfo() { return { producerCount: this._producers.size, producers: [...this._producers.values()].map(producer => ({
        id: producer.id, kind: producer.kind, paused: producer.paused, appData: producer.appData, closed: producer.closed
    })) }; }
}
