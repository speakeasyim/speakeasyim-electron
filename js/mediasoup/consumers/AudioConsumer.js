import { registerMediaSinkTarget } from '../../audio/MediaSinkRouter.js';
import { ConsumerManager } from './ConsumerManager.js';
import { mediaResult } from '../voiceOwnerResults.js';
import {
    RemoteAudioPlaybackPipeline,
    describeAudioTrack,
    normalizeRemotePlaybackMuted,
    normalizeRemotePlaybackVolume
} from '../../audio/RemoteAudioPlaybackPipeline.js';

function describeTrack(track) {
    return describeAudioTrack(track);
}

function summarizeRtpParameters(parameters) {
    if (!parameters || typeof parameters !== 'object') {
        return null;
    }
    return {
        transactionId: parameters.transactionId || null,
        codecs: Array.isArray(parameters.codecs)
            ? parameters.codecs.map((codec) => ({
                mimeType: codec?.mimeType || null,
                payloadType: Number.isFinite(Number(codec?.payloadType)) ? Number(codec.payloadType) : null,
                clockRate: Number.isFinite(Number(codec?.clockRate)) ? Number(codec.clockRate) : null,
                channels: Number.isFinite(Number(codec?.channels)) ? Number(codec.channels) : null,
                sdpFmtpLine: codec?.sdpFmtpLine || null
            }))
            : [],
        headerExtensions: Array.isArray(parameters.headerExtensions)
            ? parameters.headerExtensions.map((extension) => ({
                uri: extension?.uri || null,
                id: Number.isFinite(Number(extension?.id)) ? Number(extension.id) : null,
                encrypted: extension?.encrypted === true
            }))
            : [],
        encodings: Array.isArray(parameters.encodings)
            ? parameters.encodings.map((encoding) => ({
                ssrc: Number.isFinite(Number(encoding?.ssrc)) ? Number(encoding.ssrc) : null,
                rid: encoding?.rid || null,
                active: encoding?.active === true,
                maxBitrate: Number.isFinite(Number(encoding?.maxBitrate)) ? Number(encoding.maxBitrate) : null,
                scalabilityMode: encoding?.scalabilityMode || null
            }))
            : [],
        rtcp: parameters.rtcp && typeof parameters.rtcp === 'object'
            ? {
                cname: parameters.rtcp.cname || null,
                reducedSize: parameters.rtcp.reducedSize === true
            }
            : null
    };
}

function summarizeSources(sources) {
    if (!Array.isArray(sources)) {
        return [];
    }
    return sources.map((source) => ({
        source: Number.isFinite(Number(source?.source)) ? Number(source.source) : null,
        timestamp: Number.isFinite(Number(source?.timestamp)) ? Number(source.timestamp) : null,
        rtpTimestamp: Number.isFinite(Number(source?.rtpTimestamp)) ? Number(source.rtpTimestamp) : null,
        audioLevel: Number.isFinite(Number(source?.audioLevel)) ? Number(source.audioLevel) : null,
        voiceActivityFlag: typeof source?.voiceActivityFlag === 'boolean' ? source.voiceActivityFlag : null
    }));
}

function describeRtpReceiver(receiver) {
    if (!receiver) {
        return null;
    }

    let parameters = null;
    let synchronizationSources = [];
    let contributingSources = [];
    let diagnosticsError = null;
    try {
        if (typeof receiver.getParameters === 'function') {
            parameters = summarizeRtpParameters(receiver.getParameters());
        }
        if (typeof receiver.getSynchronizationSources === 'function') {
            synchronizationSources = summarizeSources(receiver.getSynchronizationSources());
        }
        if (typeof receiver.getContributingSources === 'function') {
            contributingSources = summarizeSources(receiver.getContributingSources());
        }
    } catch (error) {
        diagnosticsError = error?.message || String(error || 'unknown receiver diagnostics error');
    }

    return {
        track: describeTrack(receiver.track || null),
        parameters,
        synchronizationSources,
        contributingSources,
        playoutDelayHint: Number.isFinite(Number(receiver.playoutDelayHint))
            ? Number(receiver.playoutDelayHint)
            : null,
        diagnosticsError
    };
}

function summarizeSessionDescription(description) {
    if (!description || typeof description.sdp !== 'string') {
        return null;
    }
    const mediaSections = description.sdp
        .split(/\r?\nm=/)
        .slice(1)
        .map((section) => `m=${section}`)
        .filter((section) => section.startsWith('m=audio'))
        .map((section) => {
            const mid = /^a=mid:(.+)$/m.exec(section)?.[1] || null;
            const direction = /^a=(sendrecv|sendonly|recvonly|inactive)$/m.exec(section)?.[1] || null;
            const msid = /^a=msid:(.+)$/m.exec(section)?.[1] || null;
            return {
                mid,
                direction,
                msid,
                lineCount: section.split(/\r?\n/).length
            };
        });
    return {
        type: description.type || null,
        sdpLength: description.sdp.length,
        audioMediaSections: mediaSections
    };
}

export class AudioConsumer extends ConsumerManager {
    constructor(dependencies) {
        super(dependencies);
        for (const name of ['getUserVolume', 'getSelectedAudioOutput', 'dispatchClientEvent']) {
            if (typeof dependencies[name] !== 'function') throw new TypeError(`AudioConsumer requires ${name}`);
            this[name] = dependencies[name];
        }
        this._audioElements = new Map();
        this._playbackPipelines = new Map();
        this._peerVolumes = new Map();
        this._peerMuted = new Map();
    }

    handleNewAudioConsumer(data) {
        if (data.appData.share === true) return Promise.resolve(mediaResult('refused', 'screen-audio-owned-by-watch'));
        return this.createConsumerWithScalability(data);
    }

    async _setupConsumer(consumer, data, scope) {
        const peerId = consumer.appData.peerId;
        const previous = this._playbackPipelines.get(peerId);
        if (previous) this.closeConsumer(previous.consumerId);
        const settings = this.getUserVolume(consumer.appData.userId);
        const volume = normalizeRemotePlaybackVolume(settings.volumeLevel);
        const muted = normalizeRemotePlaybackMuted(settings.isMuted);
        let pipeline = null;
        const owner = scope.child('audio-playback', { stop: () => { pipeline?.stopMedia(); } });
        pipeline = owner.scope.adopt('playback-pipeline', new RemoteAudioPlaybackPipeline({
            logger: this.logger, peerId, displayName: consumer.appData.displayName, consumerId: consumer.id,
            audioTrack: consumer.track, volume, muted, getSelectedAudioOutput: this.getSelectedAudioOutput,
            createAudioElement: purpose => this._createHiddenAudioElement(peerId, purpose),
            onElementError: event => {
                const error = new Error('Remote audio playback failed', { cause: event.target.error });
                this.reportOwnerFailure({ owner: 'audio-playback', stage: 'element-error', error });
                this.closeConsumer(consumer.id);
                this._showPlaybackErrorToast(consumer.appData.displayName, error.message);
            }
        }), resource => resource.cleanup());
        owner.scope.adopt('playback-indices', pipeline, resource => {
            if (this._playbackPipelines.get(peerId) !== resource) return;
            this._playbackPipelines.delete(peerId);
            this._audioElements.delete(peerId);
            this._peerVolumes.delete(peerId);
            this._peerMuted.delete(peerId);
        });
        owner.scope.commit('playback-publication', () => {
            this._playbackPipelines.set(peerId, pipeline);
            this._peerVolumes.set(peerId, volume);
            this._peerMuted.set(peerId, muted);
        });
        const started = await pipeline.start(owner.scope, this.reportOwnerFailure);
        if (started.disposition !== 'applied') return started;
        owner.scope.commit('audio-element-publication', () => { registerMediaSinkTarget(started.value, owner.scope); this._audioElements.set(peerId, started.value); });
        return started;
    }

    stopMedia() {
        const failures = [];
        for (const pipeline of this._playbackPipelines.values()) {
            try { pipeline.stopMedia(); } catch (error) { failures.push(error); }
        }
        try { super.stopMedia(); } catch (error) { failures.push(error); }
        if (failures.length) throw new AggregateError(failures, 'Audio consumer stop failed');
    }

    closePeerPlayback(peerId) {
        const pipeline = this._playbackPipelines.get(peerId);
        return pipeline ? this.closeConsumer(pipeline.consumerId) : Promise.resolve(mediaResult('already-retired', 'peer-playback-absent'));
    }
    getDebugInfo() { return { ...super.getDebugInfo(), audioElementCount: this._audioElements.size,
        playbackPipelineCount: this._playbackPipelines.size }; }

    _createHiddenAudioElement(peerId, purpose = 'playback') {
        const audioElement = document.createElement('audio');
        audioElement.dataset.peerId = peerId;
        audioElement.dataset.purpose = purpose;
        audioElement.autoplay = true;
        audioElement.playsInline = true;
        audioElement.controls = false;
        audioElement.style.position = 'fixed';
        audioElement.style.left = '-1px';
        audioElement.style.top = '-1px';
        audioElement.style.width = '1px';
        audioElement.style.height = '1px';
        audioElement.style.opacity = '0';
        audioElement.style.pointerEvents = 'none';
        document.body.appendChild(audioElement);
        return audioElement;
    }

    _showPlaybackErrorToast(displayName, message) {
        const containerId = 'client-v2-remote-audio-toast-container';
        let container = document.getElementById(containerId);
        if (!container) {
            container = document.createElement('div');
            container.id = containerId;
            container.style.position = 'fixed';
            container.style.right = '16px';
            container.style.bottom = '16px';
            container.style.zIndex = '9999';
            container.style.display = 'flex';
            container.style.flexDirection = 'column';
            container.style.gap = '8px';
            document.body.appendChild(container);
        }

        const toast = document.createElement('div');
        toast.className = 'client-v2-remote-audio-toast';
        toast.textContent = `Remote audio failed for ${displayName || 'peer'}: ${message}`;
        toast.style.maxWidth = '320px';
        toast.style.padding = '10px 12px';
        toast.style.border = '1px solid rgba(255,255,255,0.18)';
        toast.style.borderRadius = '8px';
        toast.style.background = 'rgba(30, 33, 40, 0.96)';
        toast.style.color = '#fff';
        toast.style.font = '12px/1.35 system-ui, sans-serif';
        toast.style.boxShadow = '0 8px 24px rgba(0,0,0,0.28)';
        container.appendChild(toast);

        setTimeout(() => {
            toast.remove();
            if (container && container.childElementCount === 0) {
                container.remove();
            }
        }, 7000);
    }

    setPeerVolume(peerId, volume) {
        const normalizedVolume = normalizeRemotePlaybackVolume(volume);
        this._peerVolumes.set(peerId, normalizedVolume);

        const pipeline = this._playbackPipelines.get(peerId);
        if (pipeline) {
            pipeline.setVolume(normalizedVolume);
            this.logger.client.debug(`Set WebAudio gain for peer ${peerId} to ${normalizedVolume}`);
            this.emit('peerVolumeChanged', { peerId, volume: normalizedVolume });
            return true;
        }

        this.logger.client.debug(`No audio playback pipeline found for peer ${peerId}; volume intent is persisted by user settings`);
        return false;
    }

    setPeerMuted(peerId, isMuted) {
        const muted = normalizeRemotePlaybackMuted(isMuted);
        this._peerMuted.set(peerId, muted);

        const pipeline = this._playbackPipelines.get(peerId);
        if (pipeline) {
            pipeline.setMuted(muted);
            this.logger.client.debug(`Set WebAudio mute for peer ${peerId} to ${muted}`);
            this.emit('peerMuteToggled', { peerId, muted });
            return muted;
        }

        this.logger.client.debug(`No audio playback pipeline found for peer ${peerId}; mute intent is persisted by user settings`);
        return null;
    }

    togglePeerMute(peerId, requestedMuted = null) {
        const nextMuted = typeof requestedMuted === 'boolean'
            ? requestedMuted
            : !this.isPeerMuted(peerId);
        return this.setPeerMuted(peerId, nextMuted);
    }

    isPeerMuted(peerId) {
        const pipeline = this._playbackPipelines.get(peerId);
        if (pipeline) {
            return pipeline.muted;
        }
        return this._peerMuted.get(peerId) === true;
    }

    getAudioElement(peerId) {
        return this._audioElements.get(peerId);
    }

    async collectDiagnosticStats(peerId) {
        const normalizedPeerId = (peerId || '');
        const consumer = this.getConsumerByPeerId(normalizedPeerId);
        const scope = consumer ? this._consumerOwnersById.get(consumer.id).owner.scope : this.scope;
        try {
            return await scope.run('consumer-diagnostics', async scope => {
                let stats = null;
                let remoteStats = null;
                let statsError = null;
                if (consumer && !consumer.closed && consumer.getStats) {
                    try {
                        stats = await scope.wait('local-consumer-stats', () => consumer.getStats());
                    } catch (error) {
                        if (scope.isCancellation(error)) throw error;
                        statsError = {
                            source: 'local-consumer-stats',
                            message: error?.message || String(error || 'unknown error')
                        };
                    }
                }
                if (consumer?.id && !consumer.closed) {
                    try {
                        remoteStats = await scope.run('remote-consumer-stats', () => this.getConsumerRemoteStats(consumer.id));
                    } catch (error) {
                        if (scope.isCancellation(error)) throw error;
                        statsError = {
                            source: 'remote-consumer-stats',
                            message: error?.message || String(error || 'unknown error')
                        };
                    }
                }
                return scope.commit('consumer-diagnostic-publication', () => ({
                    source: 'audio-consumer-diagnostic-stats',
                    peerId: normalizedPeerId,
                    consumerId: (consumer?.id) || null,
                    consumerClosed: consumer?.closed === true,
                    candidateConsumers: this._describePeerConsumers(normalizedPeerId),
                    localId: (consumer?.localId) || null,
                    rtpParameters: consumer?.rtpParameters || null,
                    track: describeTrack(consumer?.track || null),
                    rtpReceiver: describeRtpReceiver(consumer?.rtpReceiver || null),
                    recvTransport: this._describeRecvTransportDiagnostics(consumer || null),
                    stats: this._summarizeStatsReport(stats),
                    statsError,
                    serverStats: remoteStats,
                    playback: this._describePlaybackPipeline(this._playbackPipelines.get(normalizedPeerId) || null)
                }));
            });
        } catch (error) {
            if (scope.isCancellation(error)) return mediaResult('cancelled', 'owner-retired');
            throw error;
        }
    }

    getPeerIds() {
        return Array.from(this._playbackPipelines.keys());
    }

    getConsumerByPeerId(peerId) {
        const normalizedPeerId = (peerId || '');
        if (!normalizedPeerId) {
            return null;
        }
        const candidates = Array.from(this._consumers.values())
            .filter((consumer) => (consumer?.appData?.peerId || '') === normalizedPeerId);
        if (candidates.length === 0) {
            return null;
        }
        const liveCandidates = candidates.filter((consumer) => (
            consumer?.closed !== true &&
            consumer?.track?.readyState !== 'ended'
        ));
        const selectable = liveCandidates.length > 0 ? liveCandidates : candidates;
        return selectable[selectable.length - 1];
    }

    _describePeerConsumers(peerId) {
        const normalizedPeerId = (peerId || '');
        if (!normalizedPeerId) {
            return [];
        }
        return Array.from(this._consumers.values())
            .filter((consumer) => (consumer?.appData?.peerId || '') === normalizedPeerId)
            .map((consumer) => ({
                id: consumer.id,
                localId: (consumer.localId) || null,
                producerId: consumer.producerId,
                closed: consumer.closed === true,
                paused: consumer.paused === true,
                track: describeTrack(consumer.track || null),
                rtpReceiver: describeRtpReceiver(consumer.rtpReceiver || null)
            }));
    }

    _describeRecvTransportDiagnostics(consumer) {
        const transport = this.transportManager?.recvTransport || null;
        if (!transport) {
            return null;
        }

        const localId = (consumer?.localId || '');
        const consumerTrackId = (consumer?.track?.id || '');
        const handler = transport._handler || null;
        const peerConnection = handler?._pc || null;
        let transceivers = [];
        let diagnosticsError = null;

        try {
            if (typeof peerConnection?.getTransceivers === 'function') {
                transceivers = peerConnection.getTransceivers().map((transceiver) => ({
                    mid: transceiver.mid || null,
                    direction: transceiver.direction || null,
                    currentDirection: transceiver.currentDirection || null,
                    stopped: transceiver.stopped === true,
                    receiverTrack: describeTrack(transceiver.receiver?.track || null),
                    receiver: describeRtpReceiver(transceiver.receiver || null),
                    senderTrack: describeTrack(transceiver.sender?.track || null),
                    matchesConsumerLocalId: Boolean(localId && transceiver.mid === localId),
                    matchesConsumerTrack: Boolean(consumerTrackId && transceiver.receiver?.track?.id === consumerTrackId)
                }));
            }
        } catch (error) {
            diagnosticsError = error?.message || String(error || 'unknown recv transport diagnostics error');
        }

        return {
            transportId: transport.id || null,
            closed: transport.closed === true,
            connectionState: transport.connectionState ?? null,
            localId: localId || null,
            peerConnection: peerConnection
                ? {
                    connectionState: peerConnection.connectionState || null,
                    iceConnectionState: peerConnection.iceConnectionState || null,
                    iceGatheringState: peerConnection.iceGatheringState || null,
                    signalingState: peerConnection.signalingState || null,
                    localDescription: summarizeSessionDescription(peerConnection.localDescription),
                    remoteDescription: summarizeSessionDescription(peerConnection.remoteDescription)
                }
                : null,
            transceivers,
            selectedTransceiver: transceivers.find((transceiver) => (
                transceiver.matchesConsumerLocalId || transceiver.matchesConsumerTrack
            )) || null,
            diagnosticsError
        };
    }

    _describePlaybackPipeline(pipeline) {
        return pipeline?.describe?.() || null;
    }

    _summarizeStatsReport(statsReport) {
        const entries = [];
        if (!statsReport || typeof statsReport.forEach !== 'function') {
            return entries;
        }
        statsReport.forEach((report) => {
            if (!report || typeof report !== 'object') {
                return;
            }
            const type = String(report.type || '').trim();
            if (!['inbound-rtp', 'remote-outbound-rtp', 'codec', 'candidate-pair', 'transport'].includes(type)) {
                return;
            }
            entries.push({
                id: (report.id || ''),
                type,
                kind: report.kind ?? null,
                mimeType: report.mimeType || null,
                clockRate: Number.isFinite(Number(report.clockRate)) ? Number(report.clockRate) : null,
                sdpFmtpLine: report.sdpFmtpLine || null,
                bytesReceived: Number.isFinite(Number(report.bytesReceived)) ? Number(report.bytesReceived) : null,
                packetsReceived: Number.isFinite(Number(report.packetsReceived)) ? Number(report.packetsReceived) : null,
                packetsLost: Number.isFinite(Number(report.packetsLost)) ? Number(report.packetsLost) : null,
                jitter: Number.isFinite(Number(report.jitter)) ? Number(report.jitter) : null,
                totalAudioEnergy: Number.isFinite(Number(report.totalAudioEnergy)) ? Number(report.totalAudioEnergy) : null,
                totalSamplesDuration: Number.isFinite(Number(report.totalSamplesDuration)) ? Number(report.totalSamplesDuration) : null,
                totalSamplesReceived: Number.isFinite(Number(report.totalSamplesReceived)) ? Number(report.totalSamplesReceived) : null,
                concealedSamples: Number.isFinite(Number(report.concealedSamples)) ? Number(report.concealedSamples) : null,
                silentConcealedSamples: Number.isFinite(Number(report.silentConcealedSamples)) ? Number(report.silentConcealedSamples) : null,
                concealmentEvents: Number.isFinite(Number(report.concealmentEvents)) ? Number(report.concealmentEvents) : null,
                insertedSamplesForDeceleration: Number.isFinite(Number(report.insertedSamplesForDeceleration)) ? Number(report.insertedSamplesForDeceleration) : null,
                removedSamplesForAcceleration: Number.isFinite(Number(report.removedSamplesForAcceleration)) ? Number(report.removedSamplesForAcceleration) : null,
                jitterBufferDelay: Number.isFinite(Number(report.jitterBufferDelay)) ? Number(report.jitterBufferDelay) : null,
                jitterBufferEmittedCount: Number.isFinite(Number(report.jitterBufferEmittedCount)) ? Number(report.jitterBufferEmittedCount) : null,
                roundTripTime: Number.isFinite(Number(report.roundTripTime)) ? Number(report.roundTripTime) : null,
                state: report.state || null,
                selectedCandidatePairId: report.selectedCandidatePairId || null
            });
        });
        return entries;
    } }
