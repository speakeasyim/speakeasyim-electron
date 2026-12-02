import { SOCKET_REQUEST_BOUNDED_BY_CONNECTION, isConnectionCancellation } from '../socketHandlers/socketMessages.js';
import { MEDIA_OPERATION_REFUSED_EVENT, decodeMediaOperationRefusalEnvelope } from '../../shared/mediaOperationRefusalContract.mjs';
import { assertExactPeerClosedDTO } from '../../shared/roomDtoContract.mjs';
import { describeOwnerFailure, normalizeRemoteResponse, reportOwnerFailure } from './voiceOwnerResults.js';

export class RealtimeSession {
    constructor(dependencies, nowMonoMs = () => performance.now()) {
        for (const name of ['getSocket', 'getConnectionGeneration', 'getClientId', 'getScreenWatchManager',
            'getMultiRoomManager', 'createVoiceSession', 'beginStopScreenShareCapture', 'getScreenSharePublication',
            'setActiveVoiceSession', 'dispatchGlobalEvent', 'isSocketOpen', 'captureConnectionLease',
            'assertConnectionLease', 'createPeerCloseSender', 'registerVoiceCommandRoomOperation']) {
            if (typeof dependencies[name] !== 'function') throw new TypeError(`RealtimeSession requires ${name}`);
            this[name] = dependencies[name];
        }
        this.logger = dependencies.logger;
        this._nowMonoMs = nowMonoMs;
        this._collections = new Map();
        this._entries = new Map();
        this._sessionEntries = new WeakMap();
        this._transitionRecords = new Map();
        this._lifecycleListeners = new Set();
        this._transitionPromise = Promise.resolve();
        this._voiceCommandIntent = null;
        this._transition = null;
        this._activeVoiceSession = null;
        this._pendingOperation = null;
        this._lastTerminal = null;
        this._lifecycleState = 'idle';
        this._ownerRevision = 0;
    }

    getActiveVoiceSession() { return this._activeVoiceSession; }

    _sessionIdentity(session = this._activeVoiceSession) {
        return session ? this._sessionEntries.get(session).identity : null;
    }

    _publisherReadiness(session = this._activeVoiceSession) {
        const entry = session && this._sessionEntries.get(session);
        const membershipActive = Boolean(entry && !entry.retirement && !entry.owner.scope.retired
            && this._lifecycleState === 'active' && this._pendingOperation === null
            && entry.socket === this.getSocket() && this.isSocketOpen(entry.socket));
        return Object.freeze({ membershipActive,
            browserSendTransportReady: Boolean(membershipActive && session.transportManager.sendTransport && !session.transportManager.sendTransport.closed),
            nativePublishReady: Boolean(membershipActive && session.deviceManager.routerRtpCapabilities),
            microphonePublished: Boolean(membershipActive && session.audioProducer.micProducer && !session.audioProducer.micProducer.closed) });
    }

    getLifecycleSnapshot() {
        const sampledAtMonoMs = this._nowMonoMs();
        const pendingOperations = [...this._transitionRecords.values()].map((record, queueIndex) => Object.freeze({
            operationId: record.intent.operationId, kind: record.intent.command,
            expectedSessionIdentity: record.expectedSessionIdentity,
            connectionGeneration: record.intent.connectionGeneration,
            stage: record.startedAtMonoMs === null ? 'accepted' : 'running', queueIndex,
            acceptedAtMonoMs: record.acceptedAtMonoMs, startedAtMonoMs: record.startedAtMonoMs,
            ageMs: sampledAtMonoMs - record.acceptedAtMonoMs
        }));
        const head = pendingOperations[0];
        return Object.freeze({ version: 2, ownerRevision: this._ownerRevision,
            connectionGeneration: this.getConnectionGeneration(), phase: this._lifecycleState,
            session: this._sessionIdentity(), readiness: this._publisherReadiness(),
            pendingOperation: this._pendingOperation, pendingOperations: Object.freeze(pendingOperations),
            queue: Object.freeze({ depth: pendingOperations.length, headOperationId: head?.operationId ?? null,
                headAgeMs: head?.ageMs ?? null, sampledAtMonoMs }),
            lastTerminal: this._lastTerminal, retirements: this.getRetirements() });
    }

    subscribeLifecycle(listener) {
        if (typeof listener !== 'function') throw new TypeError('Voice lifecycle listener is required');
        this._lifecycleListeners.add(listener);
        listener(this.getLifecycleSnapshot());
        return () => this._lifecycleListeners.delete(listener);
    }

    _publishLifecycle() {
        if (this._lifecycleState === 'retiring' && !this._activeVoiceSession
            && this.getRetirements().every(receipt => receipt.mediaStopped && receipt.local.state !== 'pending')) this._lifecycleState = 'idle';
        this._releaseCompletedSessionGraphs();
        this._ownerRevision += 1;
        for (const listener of this._lifecycleListeners) listener(this.getLifecycleSnapshot());
    }

    _collection(socket, connectionGeneration) {
        const existing = this._collections.get(connectionGeneration);
        if (existing) {
            if (existing.socket !== socket) throw new TypeError('Voice connection identity changed');
            this.assertConnectionLease(existing.connectionLease, 'voice-admission');
            return existing;
        }
        const connectionLease = this.captureConnectionLease(connectionGeneration);
        this.assertConnectionLease(connectionLease, 'voice-admission');
        if (socket !== this.getSocket()) throw new TypeError('Voice connection lease/socket pairing changed');
        const collection = { socket, connectionGeneration, connectionLease, entries: new Set(), owner: null };
        collection.owner = connectionLease.child('voice', {
            stop: reason => { for (const entry of collection.entries) this._beginSessionRetirement(entry, reason); },
            onLateDisposal: event => {
                if (event.failure) this._reportFailure(event.failure);
                this._publishLifecycle();
            }
        });
        this._collections.set(connectionGeneration, collection);
        return collection;
    }

    issueVoiceCommandIntent(command, target = null) {
        if (command !== 'join' && command !== 'leave') throw new TypeError('Unknown voice command');
        const socket = this.getSocket();
        const connectionGeneration = this.getConnectionGeneration();
        const collection = this.isSocketOpen(socket) ? this._collection(socket, connectionGeneration) : null;
        const operationId = crypto.randomUUID();
        const owner = collection ? collection.owner.scope.child(`command-${operationId}`) : null;
        const original = this._activeVoiceSession && this._sessionEntries.get(this._activeVoiceSession);
        const intent = Object.freeze({ operationId, command, socket, connectionGeneration,
            clientId: this.getClientId(), collection, owner, target });
        if (owner && command === 'join' && target && intent.clientId) {
            owner.scope.adopt('command-room-operation', this.registerVoiceCommandRoomOperation({
                roomId: target.mediaRoomId, close: () => {
                    if (original) this.retireVoiceForAccessLoss({ session: original.session, reason: 'room-keys-ended' });
                    owner.retire('room-keys-ended').then(outcome => this._observeOutcome(original, outcome));
                }
            }), unregister => unregister());
        }
        const previous = this._transition;
        if (previous) {
            if (previous.entry && !previous.startupSettled) this._beginSessionRetirement(previous.entry, 'superseded');
            previous.owner.retire('superseded').then(outcome => this._observeOutcome(null, outcome));
        }
        if (this._voiceCommandIntent?.owner && this._voiceCommandIntent.owner !== previous?.owner) {
            this._voiceCommandIntent.owner.retire('superseded').then(outcome => this._observeOutcome(null, outcome));
        }
        this._voiceCommandIntent = intent;
        return intent;
    }

    assertVoiceCommandIntent(intent, stage) {
        if (intent !== this._voiceCommandIntent || intent.owner?.scope.retired) return false;
        if (intent.collection) this.assertConnectionLease(intent.collection.connectionLease, stage);
        return true;
    }

    async completeVoiceCommand(intent) {
        if (!intent.owner) return null;
        const outcome = await intent.owner.retire('command-complete');
        this._observeOutcome(null, outcome);
        return outcome;
    }

    capturePublicationContext({ provider, expectedSessionIdentity }) {
        if (![null, 'native-sender', 'browser-display-media', 'desktop-capturer'].includes(provider)) throw new TypeError('Unknown publisher provider');
        const session = this._activeVoiceSession;
        const entry = session && this._sessionEntries.get(session);
        const readiness = this._publisherReadiness(session);
        if (!entry || !readiness.membershipActive || (provider === null ? false : provider === 'native-sender' ? !readiness.nativePublishReady : !readiness.browserSendTransportReady)) {
            return Object.freeze({ disposition: 'refused', reason: 'voice-not-active', value: null, failure: null });
        }
        if (expectedSessionIdentity !== null && (expectedSessionIdentity.requestOwner !== entry.identity.requestOwner || expectedSessionIdentity.roomId !== entry.identity.roomId || expectedSessionIdentity.connectionGeneration !== entry.identity.connectionGeneration)) {
            return Object.freeze({ disposition: 'refused', reason: 'voice-changed', value: null, failure: null });
        }
        return Object.freeze({ disposition: 'applied', reason: null, failure: null, value: Object.freeze({
            sessionIdentity: entry.identity, sessionScope: entry.owner.scope, socket: entry.socket,
            retainCaptureStopReceipt: receipt => {
                entry.captureStops.add(receipt);
                receipt.completion.then(() => this._publishLifecycle(), error => this.reportSessionFailure(entry.identity, { owner: entry.identity.requestOwner, stage: 'capture-stop', error }));
            },
            registerRemoteResource: specification => this._registerRemoteResource(entry, specification)
        }) });
    }

    _result(intent, disposition, entry = null, reason = null, failures = []) {
        return Object.freeze({ operationId: intent.operationId, command: intent.command,
            session: entry?.identity ?? null, disposition, reason,
            failures: Object.freeze(failures.map(describeOwnerFailure)), retirements: this.getRetirements() });
    }

    _enqueue(intent, execute) {
        const record = { intent, expectedSessionIdentity: this._sessionIdentity(), acceptedAtMonoMs: this._nowMonoMs(), startedAtMonoMs: null };
        this._transitionRecords.set(intent.operationId, record);
        this._pendingOperation = Object.freeze({ operationId: intent.operationId, kind: intent.command, expectedSessionIdentity: record.expectedSessionIdentity });
        this._publishLifecycle();
        const run = this._transitionPromise.then(async () => {
            record.startedAtMonoMs = this._nowMonoMs();
            this._publishLifecycle();
            let result;
            try { result = await execute(); }
            catch (error) {
                const failure = Object.freeze({ owner: 'voice-command', stage: intent.command, error });
                this._reportFailure(failure);
                result = this._result(intent, 'failed', null, 'command-failed', [failure]);
            }
            await this.completeVoiceCommand(intent);
            this._lastTerminal = result;
            this._transitionRecords.delete(intent.operationId);
            if (this._pendingOperation?.operationId === intent.operationId) this._pendingOperation = null;
            this._publishLifecycle();
            return result;
        });
        this._transitionPromise = run.then(() => undefined);
        return run;
    }

    switchVoiceRoom(targetConfig, intent = this.issueVoiceCommandIntent(targetConfig ? 'join' : 'leave', targetConfig)) {
        return this._enqueue(intent, () => this._switch(targetConfig, intent));
    }

    async _switch(config, intent) {
        if (!this.assertVoiceCommandIntent(intent, 'voice-switch')) return this._result(intent, 'cancelled', null, 'superseded');
        if (!config) return this._leave(intent, 'voice-room-leave');
        if (!intent.collection) return this._result(intent, 'refused', null, 'connection-unavailable');
        if (!intent.clientId) return this._result(intent, 'refused', null, 'identity-unavailable');
        const active = this._activeVoiceSession && this._sessionEntries.get(this._activeVoiceSession);
        if (active && active.identity.roomId === config.roomId && !active.retirement && active.session.sessionLifecycleState === 'active' && !active.session.mediaFault) {
            return this._result(intent, 'applied', active);
        }
        if (active) this._beginSessionRetirement(active, 'voice-room-switch');
        if ([...this._entries.values()].some(entry => entry.retirement && !this._retirementView(entry).mediaStopped)) {
            return this._result(intent, 'refused', null, 'local-media-retirement-unsafe');
        }
        const owner = intent.owner;
        const transition = { owner, entry: null, startupSettled: false };
        this._transition = transition;
        let entry = null;
        let result;
        try {
            entry = this._allocateSession(config, intent);
            transition.entry = entry;
            entry.session = this.createVoiceSession({ ...config, socket: intent.socket, clientId: intent.clientId,
                requestOwner: entry.identity.requestOwner, connectionGeneration: intent.connectionGeneration,
                connectionLease: intent.collection.connectionLease, sessionScope: entry.owner.scope,
                closeSession: reason => this.retireVoiceForAccessLoss({ session: entry.session, reason }),
                bindSessionStop: stop => { if (entry.stopLocal) throw new TypeError('Session stop already bound'); entry.stopLocal = stop; },
                reportOwnerFailure: failure => { entry.failures.push(failure); this._publishLifecycle(); this._reportFailure(failure); },
                registerRemoteResource: specification => this._registerRemoteResource(entry, specification),
                getRetirementView: () => this._retirementView(entry) });
            this._sessionEntries.set(entry.session, entry);
            entry.owner.scope.adopt('session-bindings', entry.session, session => {
                for (const [event, listener] of entry.listeners) session.off(event, listener);
            });
            for (const [event, listener] of [
                ['connectionError', () => this.clearActiveVoiceSession({ expectedSession: entry.session, reason: 'connection-error' })],
                ['connectionRefused', () => this.clearActiveVoiceSession({ expectedSession: entry.session, reason: 'media-refused' })],
                ['roomKeysEnded', () => this.retireVoiceForAccessLoss({ session: entry.session, reason: 'room-keys-ended' })],
                ['mediaFault', () => this._publishLifecycle()]
            ]) {
                entry.session.on(event, listener);
                entry.listeners.push([event, listener]);
            }
            owner.scope.commit('session-publication', () => {
                entry.session.sessionLifecycleState = 'joining';
                this._lifecycleState = 'joining';
                this._applyActiveVoiceSession(entry.session);
                this.getMultiRoomManager().setActiveVoiceRoom(config.roomId, config.roomName);
            });
            const observer = owner.scope.child('startup-observer');
            const startup = entry.session.join(config.roomId);
            entry.startup = startup;
            const joined = await observer.scope.run('observe-startup', () => startup);
            transition.startupSettled = true;
            observer.retire('observed');
            if (joined.disposition !== 'applied') {
                result = this._result(intent, joined.disposition, entry, joined.reason,
                    joined.failure ? [{ owner: entry.identity.requestOwner, stage: 'startup', error: joined.failure }] : []);
            } else {
                owner.scope.commit('join-publication', () => {
                    entry.session.sessionLifecycleState = 'active';
                    this._lifecycleState = 'active';
                    for (const previous of this._entries.values()) {
                        if (previous !== entry && previous.identity.roomId === entry.identity.roomId) previous.superseded = true;
                    }
                });
                result = this._result(intent, 'applied', entry);
            }
        } catch (error) {
            const cancellation = owner.scope.isCancellation(error);
            const failure = cancellation ? null : Object.freeze({ owner: entry?.identity.requestOwner ?? 'voice', stage: 'startup', error });
            if (failure) {
                if (entry) entry.failures.push(failure);
                this._publishLifecycle();
                this._reportFailure(failure);
            }
            result = this._result(intent, cancellation ? 'cancelled' : 'failed', entry,
                cancellation ? 'superseded' : 'startup-failed', failure ? [failure] : []);
        } finally {
            transition.startupSettled = true;
            if (entry && result?.disposition !== 'applied') this._beginSessionRetirement(entry, 'startup-ended');
            await owner.retire('transition-complete');
            if (this._transition === transition) this._transition = null;
            if (!this._activeVoiceSession) this._lifecycleState = 'idle';
            this._publishLifecycle();
        }
        const acquisitionFailures = entry?.lateFailures.filter(failure => failure.kind === 'body') ?? [];
        if (result.disposition === 'cancelled' && acquisitionFailures.length) return this._result(intent, 'failed', entry, 'startup-failed', acquisitionFailures);
        return Object.freeze({ ...result, retirements: this.getRetirements() });
    }

    _allocateSession(config, intent) {
        const requestOwner = `voice-session:${crypto.randomUUID()}`;
        const entry = { identity: Object.freeze({ requestOwner, roomId: config.roomId, connectionGeneration: intent.connectionGeneration }),
            socket: intent.socket, peerId: intent.clientId, session: null, stopLocal: null, collection: intent.collection,
            owner: null, retirement: null, superseded: false, localCompletion: null, localOutcome: null, mediaStopped: false,
            lateFailures: [], failures: [], listeners: [], resources: new Set(), captureStops: new Set(),
            peerReceipt: { state: 'not-requested', reason: null, failure: null }, peerSettled: false,
            sendClosePeer: this.createPeerCloseSender({ socket: intent.socket, roomId: config.roomId, requestOwner, peerId: intent.clientId }) };
        entry.owner = intent.collection.owner.scope.child(requestOwner, {
            stop: reason => { this._stopSession(entry, reason); },
            onLateDisposal: event => {
                if (entry.receipt && event.failure) { this.reportSessionFailure(entry.identity, event.failure); return; }
                if (event.failure) entry.lateFailures.push(event.failure);
                this._publishLifecycle();
                if (event.failure) this._reportFailure(event.failure);
            }
        });
        this._entries.set(requestOwner, entry);
        intent.collection.entries.add(entry);
        return entry;
    }

    _stopSession(entry, reason) {
        if (entry.retirement) return;
        entry.retirement = { reason };
        if (this._activeVoiceSession === entry.session && entry.session) {
            this._lifecycleState = 'retiring';
            this._applyActiveVoiceSession(null);
            this.getMultiRoomManager().setActiveVoiceRoom(null, '');
        }
        const failures = [];
        if (entry.session) { entry.session.isRetiring = true; entry.session.sessionLifecycleState = 'retiring'; }
        const publication = this.getScreenSharePublication();
        if (publication?.requestOwner === entry.identity.requestOwner) {
            try { this.beginStopScreenShareCapture({ expectedPublication: publication, reason }); }
            catch (error) { failures.push(error); }
        }
        try { entry.stopLocal?.(); entry.mediaStopped = true; } catch (error) { failures.push(error); }
        for (const resource of entry.resources) resource.retire();
        this._closeVoicePeer(entry);
        this._publishLifecycle();
        if (failures.length) throw new AggregateError(failures, 'Voice synchronous media stop failed');
    }

    _beginSessionRetirement(entry, reason) {
        if (!entry) return null;
        if (entry.receipt) return entry.localCompletion;
        if (!entry.localCompletion) {
            entry.localCompletion = entry.owner.retire(reason).then(outcome => {
                const retained = entry.failures.filter(failure => failure.kind !== 'disposal'
                    && ![...outcome.disposerFailures, ...outcome.bodyFailures].some(record => record.error === failure.error));
                entry.localOutcome = Object.freeze({ ...outcome, bodyFailures: Object.freeze([...outcome.bodyFailures, ...retained]),
                    get mediaDispositions() { return outcome.mediaDispositions; } });
                entry.publicOutcome = Object.freeze({ ...entry.localOutcome,
                    disposerFailures: Object.freeze(entry.localOutcome.disposerFailures.map(describeOwnerFailure)),
                    bodyFailures: Object.freeze(entry.localOutcome.bodyFailures.map(describeOwnerFailure)),
                    get mediaDispositions() { return outcome.mediaDispositions; } });
                this._observeOutcome(entry, entry.localOutcome);
                if (entry.session && this._retirementView(entry).mediaStopped) entry.session.sessionLifecycleState = 'idle';
                this._publishLifecycle();
                return entry.localOutcome;
            });
        }
        return entry.localCompletion;
    }

    _observeOutcome(entry, outcome) {
        if (entry?.receipt) {
            for (const failure of [...outcome.disposerFailures, ...outcome.bodyFailures]) this.reportSessionFailure(entry.identity, failure);
            return;
        }
        for (const failure of [...outcome.disposerFailures, ...outcome.bodyFailures]) {
            if (entry && !entry.failures.some(record => record.error === failure.error)) entry.failures.push(failure);
            this._publishLifecycle();
            this._reportFailure(failure);
        }
    }


    _reportFailure(failure) { reportOwnerFailure(this.logger, failure); }

    _closeVoicePeer(entry) {
        if (entry.peerReceipt.state !== 'not-requested') return;
        entry.peerReceipt.state = 'pending';
        let request;
        try { request = entry.sendClosePeer(SOCKET_REQUEST_BOUNDED_BY_CONNECTION); }
        catch (error) { request = Promise.reject(error); }
        entry.peerPromise = Promise.resolve(request).then(response => {
            if (response.event === MEDIA_OPERATION_REFUSED_EVENT) {
                const refusal = decodeMediaOperationRefusalEnvelope(response, 'closePeer', { roomId: entry.identity.roomId });
                if (entry.peerReceipt.state === 'pending') entry.peerReceipt.reason = refusal.reason;
                return;
            }
            const data = assertExactPeerClosedDTO(response.data);
            if (response.event !== 'peerClosed' || data.roomId !== entry.identity.roomId || data.peerId !== entry.peerId) throw new TypeError('Peer retirement identity changed');
            entry.peerReceipt.state = data.reason === 'already-retired' ? 'already-retired' : 'closed';
            entry.peerReceipt.reason = data.reason;
        }, error => {
            if (!isConnectionCancellation(error, entry.socket)) throw error;
            entry.peerReceipt.state = 'connection-lost';
            entry.peerReceipt.reason = 'connection-lost';
        }).catch(error => {
            const failure = Object.freeze({ owner: entry.identity.requestOwner, stage: 'close-peer', error });
            entry.peerReceipt.state = 'failed';
            entry.peerReceipt.failure = failure;
            this._publishLifecycle();
            this._reportFailure(failure);
        }).then(() => { entry.peerSettled = true; this._publishLifecycle(); });
    }

    _registerRemoteResource(entry, { kind, eventName, requestData, start, idFromAnswer, close, validateClose }) {
        const record = { kind, id: null, retireRequested: false, state: 'acquiring', failure: null, answer: null, settled: false };
        entry.resources.add(record);
        const finish = error => {
            const failure = Object.freeze({ owner: entry.identity.requestOwner, stage: `${kind}-remote`, error });
            record.state = 'failed'; record.failure = failure;
            this.reportSessionFailure(entry.identity, failure);
        };
        const retire = () => {
            record.retireRequested = true;
            if (['closed', 'already-retired', 'target-gone', 'connection-lost', 'failed', 'closing', 'peer-owned'].includes(record.state)) return;
            if (entry.retirement) { record.state = 'peer-owned'; this._publishLifecycle(); return; }
            if (record.state === 'refused') return;
            if (!record.id) return;
            record.state = 'closing';
            let raw;
            try { raw = close(record.id); } catch (error) { raw = Promise.reject(error); }
            normalizeRemoteResponse(raw, entry.socket, kind.includes('transport') ? 'closeWebRtcTransport' : kind === 'consumer' ? 'closeConsumer' : 'closeProducer', entry.identity.requestOwner, { [kind.includes('transport') ? 'transportId' : kind === 'consumer' ? 'consumerId' : 'producerId']: record.id }).then(response => {
                const result = response.disposition ? response : validateClose(response, record.id);
                if (!['applied', 'cancelled', 'refused', 'target-gone', 'already-retired'].includes(result.disposition)) throw new TypeError('Invalid remote retirement outcome');
                record.state = result.disposition === 'cancelled' ? 'connection-lost'
                    : result.disposition === 'refused' ? 'refused'
                    : result.disposition === 'target-gone' ? 'target-gone'
                    : result.disposition === 'already-retired' ? 'already-retired' : 'closed';
                if (record.state !== 'refused') entry.resources.delete(record);
            }, error => {
                if (!isConnectionCancellation(error, entry.socket)) throw error;
                record.state = 'connection-lost'; entry.resources.delete(record);
            }).catch(finish).then(() => this._publishLifecycle());
        };
        let raw;
        try { raw = start(); } catch (error) { raw = Promise.reject(error); }
        const answer = normalizeRemoteResponse(raw, entry.socket, eventName, entry.identity.requestOwner, requestData).then(response => {
            record.settled = true;
            record.answer = response;
            record.id = response.disposition ? null : idFromAnswer(response);
            if (record.state !== 'peer-owned') record.state = record.id ? 'active' : 'target-gone';
            if (record.retireRequested) retire();
            if (record.state === 'target-gone' || record.state === 'peer-owned') entry.resources.delete(record);
            this._publishLifecycle();
            return response;
        });
        answer.catch(error => { record.settled = true; if (isConnectionCancellation(error, entry.socket)) record.state = 'connection-lost'; else finish(error); this._publishLifecycle(); });
        record.retire = retire;
        return Object.freeze({ answer, dispose: retire, get snapshot() { return Object.freeze({ kind, id: record.id, state: record.state, failure: record.failure && describeOwnerFailure(record.failure) }); } });
    }

    _retirementView(entry) {
        if (entry.receipt) return entry.receipt;
        const scopeSnapshot = entry.owner.scope.snapshot();
        const outcome = entry.localOutcome;
        const capturesStopped = [...entry.captureStops].every(receipt => receipt.mediaStopped);
        for (const receipt of entry.captureStops) if (receipt.scopeSnapshot.retired && receipt.mediaStopped) entry.captureStops.delete(receipt);
        const recordedFailure = entry.failures.length > 0 || entry.lateFailures.length > 0;
        const failed = recordedFailure || Boolean(outcome && (outcome.disposerFailures.length || outcome.bodyFailures.length));
        return Object.freeze({ session: entry.identity, reason: entry.retirement?.reason ?? null, mediaStopped: entry.mediaStopped && capturesStopped,
            local: Object.freeze({ state: failed ? 'failed' : !outcome || scopeSnapshot.pendingAcquisitions.length
                || scopeSnapshot.mediaDispositions.some(record => record.pendingOperationIds.length) ? 'pending' : 'complete',
                retireOutcome: entry.publicOutcome ?? null,
                scopeSnapshot, lateFailures: Object.freeze(entry.lateFailures.map(describeOwnerFailure)) }),
            peerReceipt: Object.freeze({ state: entry.peerReceipt.state, reason: entry.peerReceipt.reason,
                failure: entry.peerReceipt.failure && describeOwnerFailure(entry.peerReceipt.failure) }) });
    }

    getRetirements({ includeSuperseded = true } = {}) {
        return Object.freeze([...this._entries.values()]
            .filter(entry => entry.retirement && (includeSuperseded || !entry.superseded))
            .map(entry => this._retirementView(entry)));
    }

    _releaseCompletedSessionGraphs() {
        if (this._transitionRecords.size) return;
        for (const entry of this._entries.values()) {
            if (entry.receipt || !entry.localOutcome || this._transition?.entry === entry) continue;
            const receipt = this._retirementView(entry);
            if (!receipt.mediaStopped || receipt.local.scopeSnapshot.pendingAcquisitions.length || entry.captureStops.size) continue;
            if (receipt.local.scopeSnapshot.mediaDispositions.some(record => record.pendingOperationIds.length)) continue;
            if (!entry.peerSettled || ['pending', 'not-requested'].includes(entry.peerReceipt.state)) continue;
            if ([...entry.resources].some(resource => !resource.settled || resource.state === 'closing')) continue;
            entry.receipt = receipt;
            entry.describedFailures = Object.freeze([...entry.failures, ...entry.lateFailures].map(describeOwnerFailure));
            entry.failureIdentities = new WeakSet([...entry.failures, ...entry.lateFailures].map(failure => failure.error));
            entry.collection.entries.delete(entry);
            for (const field of ['collection', 'session', 'socket', 'stopLocal', 'sendClosePeer', 'startup', 'owner', 'peerPromise', 'localOutcome']) entry[field] = null;
            entry.localCompletion = Promise.resolve(entry.publicOutcome);
            entry.peerReceipt = receipt.peerReceipt;
            entry.failures.length = 0;
            entry.lateFailures.length = 0;
            entry.listeners.length = 0;
            entry.resources.clear();
        }
        for (const [generation, collection] of this._collections) {
            if (collection.owner.scope.retired && collection.entries.size === 0) this._collections.delete(generation);
        }
    }

    clearActiveVoiceSession({ expectedSession = this._activeVoiceSession, reason = 'voice-room-leave' } = {}) {
        const entry = expectedSession && this._sessionEntries.get(expectedSession);
        if (expectedSession && this._activeVoiceSession !== expectedSession) {
            this._beginSessionRetirement(entry, reason);
            return Promise.resolve(this._result(this._voiceCommandIntent, 'already-retired', entry, reason));
        }
        const intent = this.issueVoiceCommandIntent('leave');
        if (entry) this._beginSessionRetirement(entry, reason);
        return this._enqueue(intent, () => this._leave(intent, reason, entry));
    }

    _leave(intent, reason, entry = this._activeVoiceSession && this._sessionEntries.get(this._activeVoiceSession)) {
        if (!entry) return this._result(intent, 'already-retired', null, reason);
        if (entry.receipt) return this._result(intent, 'already-retired', entry, reason);
        this._beginSessionRetirement(entry, reason);
        if (!this._activeVoiceSession) this._lifecycleState = 'idle';
        const view = this._retirementView(entry);
        return this._result(intent, view.local.state === 'failed' || view.peerReceipt.state === 'failed' ? 'retirement-failed'
            : view.local.state === 'pending' || view.peerReceipt.state === 'pending' ? 'retirement-pending' : 'applied', entry, reason, [...entry.failures, ...entry.lateFailures, ...(entry.peerReceipt.failure ? [entry.peerReceipt.failure] : [])]);
    }

    retireVoiceForAccessLoss({ session = this._activeVoiceSession, reason }) {
        if (typeof reason !== 'string' || !reason) throw new TypeError('Access retirement requires a reason');
        const entry = session && this._sessionEntries.get(session);
        const current = this._voiceCommandIntent;
        const intent = Object.freeze({ operationId: crypto.randomUUID(), command: 'leave',
            socket: entry?.socket ?? current?.socket ?? null, connectionGeneration: entry?.identity.connectionGeneration ?? this.getConnectionGeneration() });
        if (!entry) return Promise.resolve(this._result(intent, 'already-retired', null, reason));
        if (current?.target?.mediaRoomId === entry.session?.mediaRoomId) current.owner?.retire(reason).then(outcome => this._observeOutcome(entry, outcome));
        this._beginSessionRetirement(entry, reason);
        return this._enqueue(intent, () => this._leave(intent, reason, entry));
    }

    handleSocketClosed({ socket, connectionGeneration }) {
        const collection = this._collections.get(connectionGeneration);
        if (!collection || collection.socket !== socket) return Promise.resolve(null);
        const local = collection.owner.retire('connection-retired').then(outcome => {
            this._observeOutcome(null, outcome);
            return outcome;
        });
        if (collection.connectionLease.retired) {
            for (const entry of collection.entries) {
                if (entry.peerReceipt.state === 'pending') {
                    entry.peerReceipt.state = 'connection-lost';
                    entry.peerReceipt.reason = 'connection-lost';
                }
                for (const resource of entry.resources) if (resource.state === 'refused') {
                    resource.state = 'connection-lost';
                    entry.resources.delete(resource);
                }
            }
            this._publishLifecycle();
        }
        const watches = this.getScreenWatchManager().retireConnectionWatches({ connectionGeneration, reason: 'connection-retired' });
        return Promise.all([local, watches]).then(([outcome]) => outcome);
    }

    sessionCommandResult(session, command, disposition, reason) {
        return this._result({ operationId: crypto.randomUUID(), command }, disposition, this._sessionEntries.get(session), reason);
    }

    commandFailure(intent, error) {
        const failure = { owner: 'voice-command', stage: 'preflight', error };
        const result = this.commandResult(intent, 'failed', 'preflight-failed', [failure]);
        this._reportFailure(failure);
        return result;
    }

    commandResult(intent, disposition, reason = null, failures = []) {
        const result = this._result(intent, disposition, null, reason, failures);
        if (intent === this._voiceCommandIntent && !this._transitionRecords.has(intent.operationId)) this._lastTerminal = result;
        this._publishLifecycle();
        return result;
    }

    reportSessionFailure(identity, failure) {
        const entry = this._entries.get(identity.requestOwner);
        if (!entry || identity.roomId !== entry.identity.roomId || identity.connectionGeneration !== entry.identity.connectionGeneration) throw new TypeError('Failure requires its original session');
        if (entry.receipt) {
            if (!entry.failureIdentities.has(failure.error)) {
                entry.failureIdentities.add(failure.error);
                const described = describeOwnerFailure(failure);
                entry.describedFailures = Object.freeze([...entry.describedFailures, described]);
                entry.receipt = Object.freeze({ ...entry.receipt, local: Object.freeze({ ...entry.receipt.local,
                    state: 'failed', lateFailures: Object.freeze([...entry.receipt.local.lateFailures, described]) }) });
            }
            this._publishLifecycle();
            this._reportFailure(failure);
            return;
        }
        if (!entry.failures.some(record => record.error === failure.error)) entry.failures.push(failure);
        if (entry.localOutcome && !entry.lateFailures.some(record => record.error === failure.error)) entry.lateFailures.push(failure);
        this._publishLifecycle();
        this._reportFailure(failure);
    }

    _applyActiveVoiceSession(session) {
        this._activeVoiceSession = session;
        this.setActiveVoiceSession(session);
        this.dispatchGlobalEvent(new CustomEvent('active-voice-session-changed', { detail: { activeVoiceSession: session } }));
        this._publishLifecycle();
    }
}
