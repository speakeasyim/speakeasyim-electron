import { mediaResult, runMediaCommand } from '../mediasoup/voiceOwnerResults.js';

const REMOTE_PLAYBACK_WORKLET_URL = new URL('./remote-playback-processor-worklet.js', import.meta.url).href;

const workletModuleReadyByContext = new WeakMap();

export function normalizeRemotePlaybackVolume(volume) {
    const numeric = Number(volume);
    return Number.isFinite(numeric) ? Math.max(0, Math.min(2, numeric)) : 1.0;
}

export function normalizeRemotePlaybackMuted(isMuted) {
    return isMuted === true;
}

export function describeAudioTrack(track) {
    if (!track) {
        return null;
    }
    return {
        id: track.id,
        kind: track.kind,
        label: track.label || '',
        enabled: track.enabled !== false,
        muted: track.muted === true,
        readyState: track.readyState,
        settings: typeof track.getSettings === 'function' ? track.getSettings() : {}
    };
}

function createHiddenAudioElement(peerId, purpose = 'playback') {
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

function cleanupAudioElementNode(audioElement, removeElement, expectedSrcObject) {
    if (!audioElement || (audioElement.srcObject && audioElement.srcObject !== expectedSrcObject)) return;
    const errors = [];
    for (const operation of [
        () => audioElement.pause?.(),
        () => { audioElement.srcObject = null; },
        () => audioElement.removeAttribute('src'),
        () => audioElement.load?.(),
        () => { if (removeElement) audioElement.remove?.(); }
    ]) {
        try { operation(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Remote audio element cleanup failed');
}

async function ensureRemotePlaybackWorklet(context, scope) {
    const existing = workletModuleReadyByContext.get(context);
    if (existing) {
        await scope.wait('playback-worklet-module', () => existing);
        return;
    }

    const loading = context.audioWorklet.addModule(REMOTE_PLAYBACK_WORKLET_URL);
    workletModuleReadyByContext.set(context, loading);
    await scope.wait('playback-worklet-module', () => loading);
}

export class RemoteAudioPlaybackPipeline {
    constructor(options = {}) {
        const peerId = (options.peerId || '');
        if (!peerId) {
            throw new Error('RemoteAudioPlaybackPipeline requires peerId');
        }
        if (!options.audioTrack || options.audioTrack.kind !== 'audio') {
            throw new Error(`RemoteAudioPlaybackPipeline requires an audio track for ${peerId}`);
        }

        this.logger = options.logger || null;
        this.peerId = peerId;
        this.displayName = options.displayName || peerId;
        this.consumerId = options.consumerId || null;
        this.audioTrack = options.audioTrack;
        this.volume = normalizeRemotePlaybackVolume(options.volume);
        this.muted = normalizeRemotePlaybackMuted(options.muted);
        this.getSelectedAudioOutput = typeof options.getSelectedAudioOutput === 'function'
            ? options.getSelectedAudioOutput
            : (() => '');
        this.createAudioElement = typeof options.createAudioElement === 'function'
            ? options.createAudioElement
            : ((purpose) => createHiddenAudioElement(peerId, purpose));
        this.audioElement = options.audioElement || null;
        this.removeAudioElementOnCleanup = options.removeAudioElementOnCleanup !== false;
        this.routeLabel = options.routeLabel || `peer audio ${peerId}`;
        this.onElementError = typeof options.onElementError === 'function'
            ? options.onElementError
            : null;

        this.context = null;
        this.sourceStream = null;
        this.sourceNode = null;
        this.playbackNode = null;
        this.destinationNode = null;
        this.decodeDriverElement = null;
        this.status = 'new';
        this.eventHandlers = {};
        this.meter = this._createEmptyMeter();
        this.scope = null;
        this._resourceClosePromise = null;
        this._mediaResources = new Set();
    }

    start(scope, reportOwnerFailure) {
        if (this.scope !== null) throw new Error(`RemoteAudioPlaybackPipeline for ${this.peerId} has already started`);
        this.scope = scope;
        this.reportOwnerFailure = reportOwnerFailure;
        if (this.audioElement) scope.bindMedia({ resource: this.audioElement, logger: this.logger, report: reportOwnerFailure });
        return runMediaCommand(scope, 'playback-start', () => this._start(scope), reportOwnerFailure);
    }

    async _start(scope) {
        if (typeof scope?.wait !== 'function') throw new TypeError('Playback startup requires its scope');
        this.scope = scope;
        if (this.status !== 'new') {
            throw new Error(`RemoteAudioPlaybackPipeline for ${this.peerId} has already started`);
        }
        if (this.audioTrack.readyState === 'ended') {
            return mediaResult('target-gone', 'audio-track-ended');
        }
        this.status = 'starting';

        try {
            this.context = new AudioContext({
                sampleRate: 48000,
                latencyHint: 'interactive'
            });

            scope.bindMedia({ resource: this.context, logger: this.logger, report: this.reportOwnerFailure });
            await ensureRemotePlaybackWorklet(this.context, scope);
            if (this.context.state !== 'running') {
                await scope.waitMedia({ site: 'playback-context-resume', operation: 'resume', resource: this.context, start: () => this.context.resume() });
            }

            scope.commit('playback-graph-publication', () => {
                this.sourceStream = new MediaStream([this.audioTrack]);
                this.sourceNode = this.context.createMediaStreamSource(this.sourceStream);
                this._mediaResources.add(this.sourceNode);
                this.playbackNode = new AudioWorkletNode(this.context, 'remote-playback-processor', {
                    numberOfInputs: 1,
                    numberOfOutputs: 1,
                    outputChannelCount: [1],
                    processorOptions: {
                        volume: this.volume,
                        muted: this.muted,
                        limiterEnabled: true
                    }
                });
                this._mediaResources.add(this.playbackNode);
                this.destinationNode = this.context.createMediaStreamDestination();
                this._mediaResources.add(this.destinationNode);
                for (const track of this.destinationNode.stream.getTracks()) this._mediaResources.add(track);
                this.sourceNode.connect(this.playbackNode);
                this.playbackNode.connect(this.destinationNode);

                if (!this.audioElement) {
                    this.audioElement = this.createAudioElement('playback');
                    scope.bindMedia({ resource: this.audioElement, logger: this.logger, report: this.reportOwnerFailure });
                }
                this.audioElement.srcObject = this.destinationNode.stream;
                this.audioElement.volume = 1.0;
                this.audioElement.muted = false;
            });
            const selectedOutput = this.getSelectedAudioOutput();
            const routed = await this.routeOutput(selectedOutput);
            if (routed.disposition !== 'applied') return routed;

            scope.commit('playback-drivers-publication', () => {
                this.decodeDriverElement = this.createAudioElement('decode-driver');
                scope.bindMedia({ resource: this.decodeDriverElement, logger: this.logger, report: this.reportOwnerFailure });
                this.decodeDriverElement.srcObject = this.sourceStream;
                this.decodeDriverElement.volume = 0;
                this.decodeDriverElement.muted = true;

                this.playbackNode.port.onmessage = (event) => {
                    if (scope.retired || event?.data?.type !== 'meter') {
                        return;
                    }
                    Object.assign(this.meter, {
                        preGainPeak: Number(event.data.preGainPeak || 0),
                        preGainRms: Number(event.data.preGainRms || 0),
                        postGainPeak: Number(event.data.postGainPeak || 0),
                        postGainRms: Number(event.data.postGainRms || 0),
                        postLimiterPeak: Number(event.data.postLimiterPeak || 0),
                        postLimiterRms: Number(event.data.postLimiterRms || 0),
                        limiterGainReductionDb: Number(event.data.limiterGainReductionDb || 0),
                        limiterEventCount: Number(event.data.limiterEventCount || 0)
                    });
                };

                const onElementError = (event) => {
                    if (scope.retired || this.status === 'closed') {
                        return;
                    }
                    this.status = 'error';
                    this.onElementError?.(event, this);
                };
                this.audioElement.addEventListener('error', onElementError);
                this.eventHandlers.error = onElementError;

                this.status = 'ready';
            });
            await scope.waitMedia({ site: 'playback-decode-play', operation: 'play', resource: this.decodeDriverElement, start: () => this.decodeDriverElement.play() });
            if (this.audioTrack.readyState === 'ended') {
                return mediaResult('target-gone', 'audio-track-ended');
            }
            await scope.waitMedia({ site: 'playback-element-play', operation: 'play', resource: this.audioElement, start: () => this.audioElement.play() });
            return scope.commit('playback-playing', () => {
                this.status = 'playing';
                return mediaResult('applied', null, this.audioElement);
            });
        } catch (error) {
            throw error;
        }
    }









    async routeOutput(deviceId = this.getSelectedAudioOutput()) {
        return runMediaCommand(this.scope, 'playback-output', async scope => {
            if (!this.audioElement) return mediaResult('target-gone', 'audio-element-absent');
            if (typeof this.audioElement.setSinkId !== 'function') return mediaResult('refused', 'audio-output-routing-unavailable');
            const sinkId = typeof deviceId === 'string' ? deviceId : '';
            await scope.waitMedia({ site: 'playback-set-sink', operation: 'setSinkId', resource: this.audioElement, start: () => this.audioElement.setSinkId(sinkId) });
            return scope.commit('playback-output-applied', () => mediaResult('applied', null, { sinkId }));
        }, this.reportOwnerFailure);
    }

    setVolume(volume) {
        this.volume = normalizeRemotePlaybackVolume(volume);
        this.playbackNode?.port?.postMessage({
            type: 'set-volume',
            volume: this.volume
        });
        return this.volume;
    }

    setMuted(isMuted) {
        this.muted = normalizeRemotePlaybackMuted(isMuted);
        this.playbackNode?.port?.postMessage({
            type: 'set-muted',
            muted: this.muted
        });
        return this.muted;
    }

    getOutputTrack() {
        return this.destinationNode?.stream?.getAudioTracks?.()[0] || null;
    }

    cloneOutputTrack() {
        return this.getOutputTrack()?.clone?.() || null;
    }

    describe() {
        return {
            status: this.status,
            contextState: this.context?.state || null,
            contextSampleRate: Number.isFinite(Number(this.context?.sampleRate))
                ? Number(this.context.sampleRate)
                : null,
            sinkId: this.audioElement?.sinkId || null,
            volume: this.volume,
            muted: this.muted,
            elementVolume: this.audioElement?.volume ?? null,
            elementMuted: this.audioElement?.muted ?? null,
            paused: this.audioElement?.paused ?? null,
            readyState: this.audioElement?.readyState ?? null,
            sourceTrack: describeAudioTrack(this.audioTrack),
            destinationTrackCount: this.destinationNode?.stream?.getTracks?.().length || 0,
            meter: { ...this.meter }
        };
    }

    stopMedia() {
        const errors = [];
        for (const operation of [
            () => { if (this.audioElement?.srcObject === this.destinationNode?.stream) this.audioElement?.pause(); },
            () => { if (this.decodeDriverElement?.srcObject === this.sourceStream) this.decodeDriverElement?.pause(); }
        ]) { try { operation(); } catch (error) { errors.push(error); } }
        for (const resource of this._mediaResources) {
            this._mediaResources.delete(resource);
            try { if (resource.kind) resource.stop(); else resource.disconnect(); } catch (error) { errors.push(error); }
        }
        if (errors.length) throw new AggregateError(errors, 'Playback synchronous stop failed');
    }

    cleanup() { return this._closeResources(); }

    _closeResources() {
        if (this._resourceClosePromise) return this._resourceClosePromise;
        let resolveClose;
        let rejectClose;
        this._resourceClosePromise = new Promise((resolve, reject) => { resolveClose = resolve; rejectClose = reject; });
        this.status = 'closed';
        const errors = [];
        const attempt = operation => {
            try { operation(); } catch (error) { errors.push(error); }
        };
        attempt(() => {
            if (this.audioElement && this.eventHandlers.error) this.audioElement.removeEventListener('error', this.eventHandlers.error);
        });
        this.eventHandlers = {};
        attempt(() => { if (this.playbackNode?.port) this.playbackNode.port.onmessage = null; });
        attempt(() => this.stopMedia());
        attempt(() => cleanupAudioElementNode(this.decodeDriverElement, true, this.sourceStream));
        attempt(() => cleanupAudioElementNode(this.audioElement, this.removeAudioElementOnCleanup, this.destinationNode?.stream));
        let contextClose;
        attempt(() => { if (this.context && this.context.state !== 'closed') contextClose = this.context.close(); });
        Promise.resolve(contextClose).then(() => {
            if (errors.length) rejectClose(new AggregateError(errors, 'Remote audio resource cleanup failed'));
            else resolveClose();
        }, error => {
            errors.push(error);
            rejectClose(new AggregateError(errors, 'Remote audio resource cleanup failed'));
        });
        return this._resourceClosePromise;
    }

    _createEmptyMeter() {
        return {
            preGainPeak: 0,
            preGainRms: 0,
            postGainPeak: 0,
            postGainRms: 0,
            postLimiterPeak: 0,
            postLimiterRms: 0,
            limiterGainReductionDb: 0,
            limiterEventCount: 0
        };
    }
}
