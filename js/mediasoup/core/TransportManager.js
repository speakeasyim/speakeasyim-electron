import { EventEmitter } from './EventEmitter.js';
import { admitTransportContinuation, mediaResult, normalizeVoiceResponse, normalizeRemoteResponse, normalizeMediaSdkOutcome, createMediaSdkOutcome, validateVoiceRetirementResponse } from '../voiceOwnerResults.js';

export class TransportManager extends EventEmitter {
    constructor(dependencies) {
        super();
        for (const name of ['request', 'applyScreenSharePolicy', 'retireManager', 'registerRemoteResource']) {
            if (typeof dependencies[name] !== 'function') throw new TypeError(`TransportManager requires ${name}`);
            this[name] = dependencies[name];
        }
        if (typeof dependencies.ownerScope?.child !== 'function') throw new TypeError('TransportManager requires ownerScope');
        this.scope = dependencies.ownerScope;
        this.logger = dependencies.logger;
        this.deviceManager = dependencies.deviceManager;
        this.stateManager = dependencies.stateManager;
        this.mediaTransformController = dependencies.mediaTransformController;
        this.options = dependencies.options;
        this._sendTransport = null;
        this._recvTransport = null;
        this._iceRestartPromise = null;
        this._iceOwner = null;
        this._producerScopes = new WeakMap();
        this._sendOwner = this.scope.child('send', { stop: () => this._stopDirection('send') });
        this._recvOwner = this.scope.child('receive', { stop: () => this._stopDirection('recv') });
        this.scope.adopt('transport-events', this, manager => { manager.emit('closed'); manager.removeAllListeners(); });
    }

    get sendTransport() { return this._sendTransport; }
    get recvTransport() { return this._recvTransport; }
    get sendScope() { return this._sendOwner.scope; }
    get recvScope() { return this._recvOwner.scope; }

    getTransportTypeById(id) {
        return this._sendTransport?.id === id ? 'send' : this._recvTransport?.id === id ? 'recv' : null;
    }

    createSendTransport(roomId, producing) { return this._createTransport('send', roomId, producing); }
    createRecvTransport(roomId, consuming) { return this._createTransport('recv', roomId, consuming); }

    async _createTransport(direction, roomId, enabled) {
        const scope = direction === 'send' ? this.sendScope : this.recvScope;
        try {
            return await scope.run('create-transport', async operation => {
                const current = direction === 'send' ? this._sendTransport : this._recvTransport;
                if (current) return mediaResult('applied', null, current);
                this.mediaTransformController.assertTransformSupport();
                const remote = this.registerRemoteResource({ kind: 'transport', eventName: 'createWebRtcTransport', requestData: { roomId },
                    start: () => this.request('createWebRtcTransport', { roomId, forceTcp: this.options.forceTcp,
                        producing: direction === 'send' && enabled, consuming: direction === 'recv' && enabled }),
                    idFromAnswer: response => {
                        if (typeof response.data?.id !== 'string') throw new TypeError('Transport answer requires id');
                        return response.data.id;
                    },
                    close: transportId => this.request('closeWebRtcTransport', { transportId }),
                    validateClose: (response, id) => {
                        return validateVoiceRetirementResponse(response, 'webRtcTransportClosed', 'transportId', id, roomId);
                    }
                });
                operation.adopt('remote-transport', remote, receipt => { receipt.dispose(); });
                const response = await operation.wait('transport-answer', () => normalizeVoiceResponse(operation, remote.answer, this.options.socket, 'createWebRtcTransport', this.options.requestOwner, { roomId }));
                if (response.disposition) return response;
                const transport = operation.adopt('local-transport', this.deviceManager.device[
                    direction === 'send' ? 'createSendTransport' : 'createRecvTransport'
                ]({ ...response.data, roomId, dtlsParameters: { ...response.data.dtlsParameters, role: 'auto' },
                    iceServers: [], operationScope: operation, additionalSettings: { encodedInsertableStreams: true } }), resource => {
                    if (!resource.closed) resource.close();
                });
                this._setupTransport(transport, direction, roomId, operation);
                return operation.commit('transport-publication', () => {
                    if (direction === 'send') this._sendTransport = transport;
                    else this._recvTransport = transport;
                    this.emit(direction === 'send' ? 'sendTransportCreated' : 'recvTransportCreated', transport);
                    return mediaResult('applied', null, transport);
                });
            });
        } catch (error) {
            return scope.isCancellation(error) ? mediaResult('cancelled', 'transport-retired') : mediaResult('failed', 'transport-acquisition-failed', null, error);
        }
    }

    admitContinuation(transport, scope, stage) {
        return admitTransportContinuation(scope, transport, stage, this.logger);
    }

    registerProducerScope(appData, scope) {
        if (this._producerScopes.has(appData)) throw new TypeError('Producer acquisition already registered');
        this._producerScopes.set(appData, scope);
        return () => this._producerScopes.delete(appData);
    }

    _setupTransport(transport, direction, roomId, scope) {
        const bind = (source, event, listener) => {
            source.on(event, listener);
            scope.adopt(`listener-${event}`, listener, handler => source.off(event, handler));
        };
        bind(transport, 'connect', ({ dtlsParameters }, callback, errback) => {
            let connecting;
            try {
                connecting = scope.run('transport-connect', async operation => {
                    const answer = await operation.wait('connect-answer', () => normalizeVoiceResponse(operation, this.request('connectWebRtcTransport', { roomId, transportId: transport.id, dtlsParameters }), this.options.socket, 'connectWebRtcTransport', this.options.requestOwner, { roomId, transportId: transport.id }));
                    if (answer.disposition) return answer;
                    operation.commit('connect-callback', () => callback());
                });
            } catch (error) { connecting = Promise.reject(error); }
            connecting.then(result => {
                if (!result?.disposition) return;
                try { scope.commit('connect-outcome', () => errback(transport.registerOperationOutcome(createMediaSdkOutcome(result, this), result))); }
                catch (error) { errback(error); }
            }, error => { errback(error); });
        });
        if (direction === 'send') bind(transport, 'produce', ({ kind, rtpParameters, appData }, callback, errback) => {
            const acquisition = this._producerScopes.get(appData);
            if (!acquisition) { errback(new TypeError('Produce callback has no original acquisition scope')); return; }
            let producing;
            try {
                producing = acquisition.run('produce-callback', async operation => {
                    const request = { roomId, transportId: transport.id, kind };
                    const remote = this.registerRemoteResource({ kind: 'producer', eventName: 'produce', requestData: request,
                        start: () => this.request('produce', { ...request, rtpParameters, appData }),
                        idFromAnswer: response => response.data.id,
                        close: producerId => this.request('closeProducer', { producerId }),
                        validateClose: (response, id) => {
                            return validateVoiceRetirementResponse(response, 'producerClosed', 'producerId', id, roomId);
                        }
                    });
                    operation.adopt('remote-producer', remote, receipt => { receipt.dispose(); });
                    const response = await operation.wait('produce-answer', () => normalizeVoiceResponse(operation, remote.answer, this.options.socket, 'produce', this.options.requestOwner, request));
                    if (response.disposition) return response;
                    operation.commit('produce-callback', () => {
                        this._handleScreenSharePolicyFromProduce(response.data);
                        callback({ id: response.data.id });
                    });
                });
            } catch (error) { producing = Promise.reject(error); }
            producing.then(result => {
                if (!result?.disposition) return;
                try { acquisition.commit('produce-outcome', () => errback(transport.registerOperationOutcome(createMediaSdkOutcome(result, this), result))); }
                catch (error) { errback(error); }
            }, error => { errback(error); });
        });
        bind(transport, 'connectionstatechange', state => this.emit(direction === 'send' ? 'sendTransportConnectionChange' : 'recvTransportConnectionChange', state));
        bind(transport.observer, 'close', () => {
            this._retireIce('transport-closed');
            if (direction === 'send' && this._sendTransport === transport) this._sendTransport = null;
            if (direction === 'recv' && this._recvTransport === transport) this._recvTransport = null;
            this.emit(direction === 'send' ? 'sendTransportClosed' : 'recvTransportClosed');
            this.retireManager('transport-closed');
        });
    }

    _handleScreenSharePolicyFromProduce(data) {
        if (!data.screenSharePolicy) return;
        this.applyScreenSharePolicy(data.screenSharePolicy);
        this.emit('screenShareBitratePolicy', data.screenSharePolicy);
    }

    _stopDirection(direction) {
        this._retireIce('direction-retired');
        const transport = direction === 'send' ? this._sendTransport : this._recvTransport;
        if (transport && !transport.closed) transport.close();
    }

    _retireIce(reason) { if (this._iceOwner) this._iceOwner.retire(reason); }

    restartIce() {
        if (this._iceRestartPromise) return this._iceRestartPromise;
        let owner;
        try { owner = this.scope.child('ice-restart', { stop: () => { if (this._iceOwner === owner) { this._iceOwner = null; this._iceRestartPromise = null; } } }); }
        catch (error) { return Promise.resolve(this.scope.isCancellation(error) ? mediaResult('cancelled', 'transport-retired') : mediaResult('failed', null, null, error)); }
        this._iceOwner = owner;
        const sendTransport = this._sendTransport;
        const recvTransport = this._recvTransport;
        this._iceRestartPromise = (async () => {
        try { return await owner.scope.run('restart-ice', async scope => {
            for (const transport of [sendTransport, recvTransport]) {
                if (!transport) continue;
                const answer = await scope.wait('ice-answer', () => normalizeVoiceResponse(scope, this.request('restartIce', { transportId: transport.id }), this.options.socket, 'restartIce', this.options.requestOwner, { transportId: transport.id }));
                if (answer.disposition) return answer;
                const restarted = await scope.wait('library-restart', () => normalizeMediaSdkOutcome(transport.restartIce({ iceParameters: answer.data }), this, transport));
                if (restarted?.disposition) return restarted;
            }
            return scope.commit('ice-complete', () => { this.logger.client.debug('ICE restart completed'); return mediaResult('applied'); });
        }); } catch (error) { return owner.scope.isCancellation(error) ? mediaResult('cancelled', 'transport-retired') : mediaResult('failed', 'ice-restart-failed', null, error); }
        finally { await owner.retire('ice-complete'); }
        })();
        return this._iceRestartPromise;
    }

    stopMedia() { this._stopDirection('send'); this._stopDirection('recv'); }

    close() { return this.retireManager('transport-close'); }
    async getSendTransportRemoteStats() { return this._getRemoteStats(this._sendTransport); }
    async getRecvTransportRemoteStats() { return this._getRemoteStats(this._recvTransport); }
    async _getRemoteStats(transport) {
        if (!transport) return null;
        const request = { transportId: transport.id };
        return normalizeRemoteResponse(this.request('getTransportStats', request), this.options.socket, 'getTransportStats', this.options.requestOwner, request);
    }
    async getSendTransportLocalStats() { return this._getLocalStats(this._sendTransport, transport => transport.getStats()); }
    async getRecvTransportLocalStats() { return this._getLocalStats(this._recvTransport, transport => transport.getStats()); }
    async getProducerLocalStats(producer) { return this._getLocalStats(this._sendTransport, () => producer.getStats()); }

    async _getLocalStats(transport, start) {
        if (!transport) return null;
        const stats = await normalizeMediaSdkOutcome(start(transport), this, transport);
        if (stats?.disposition) this.logger.client.debug('Stats transport owner retired');
        return stats;
    }
}
