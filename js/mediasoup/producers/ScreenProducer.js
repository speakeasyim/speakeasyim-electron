import { ProducerManager } from './ProducerManager.js';
import { mediaResult, runMediaCommand } from '../voiceOwnerResults.js';

const SCREEN_SHARE_AUDIO_CODEC_OPTIONS = Object.freeze({ opusStereo: true, opusDtx: false, opusFec: true,
    opusNack: true, opusMaxPlaybackRate: 48000, opusMaxAverageBitrate: 160000 });

export class ScreenProducer extends ProducerManager {
    constructor(dependencies) {
        super(dependencies);
        this.electronBridge = dependencies.electronBridge;
        this.screenShareEncodingConfigApi = dependencies.screenShareEncodingConfigApi;
        this._shareVideoProducer = null;
        this._shareAudioProducer = null;
        this._isScreenSharing = false;
        this._screenShareEncodingProfile = null;
        this._publication = null;
    }

    get shareVideoProducer() { return this._shareVideoProducer; }
    get shareAudioProducer() { return this._shareAudioProducer; }
    get isScreenSharing() { return this._isScreenSharing; }

    async enable(screenStream, { publicationScope, retirePublication, identity }) {
        if (typeof publicationScope?.child !== 'function' || typeof retirePublication !== 'function') throw new TypeError('Screen endpoints require publication authority');
        const publication = { identity, retirePublication, owner: null };
        publication.owner = publicationScope.child('browser-screen-endpoints', { stop: () => {
            if (this._publication === publication) {
                this._shareVideoProducer = null;
                this._shareAudioProducer = null;
                this._isScreenSharing = false;
            }
        } });
        this._publication = publication;
        const result = await runMediaCommand(publication.owner.scope, 'screen-endpoints-create', async scope => {
            const mediaSurfaceId = crypto.randomUUID();
            const videoTrack = screenStream.getVideoTracks()[0];
            if (!videoTrack) return mediaResult('refused', 'screen-video-unavailable');
            const prepared = this._prepareScreenShareVideoEncodings(videoTrack.getSettings(), this._screenShareEncodingProfile);
            const capabilities = this._deriveVideoLayerCapabilities(prepared.encodings);
            const transport = this.transportManager.sendTransport;
            const video = await scope.run('screen-producer-create', () => this.createProducer(videoTrack, { ...prepared, ownerScope: scope, appData: {
                share: true, mediaSurfaceId, ...(capabilities ? { videoLayerCapabilities: capabilities } : {})
            } }));
            if (video.disposition !== 'applied') return video;
            const retiredAfterProduce = this.transportManager.admitContinuation(transport, scope, 'screen-video-ready');
            if (retiredAfterProduce) return retiredAfterProduce;
            const audioTrack = screenStream.getAudioTracks()[0];
            let audio = null;
            if (audioTrack) {
                await this._configureScreenShareAudioTrack(audioTrack, scope);
                audio = await scope.run('screen-audio-producer-create', () => this.createProducer(audioTrack, { ownerScope: scope, codecOptions: SCREEN_SHARE_AUDIO_CODEC_OPTIONS,
                    appData: { share: true, mediaSurfaceId } }));
                if (audio.disposition !== 'applied') return audio;
                const retiredAfterAudioProduce = this.transportManager.admitContinuation(transport, scope, 'screen-audio-ready');
                if (retiredAfterAudioProduce) return retiredAfterAudioProduce;
            }
            return scope.commit('screen-endpoints-publication', () => {
                this._shareVideoProducer = video.value;
                this._shareAudioProducer = audio?.value ?? null;
                this._isScreenSharing = true;
                this.emit('screenShareEnabled', { videoProducer: video.value, audioProducer: audio?.value ?? null });
                return mediaResult('applied', null, publication.identity);
            });
        }, this.reportOwnerFailure);
        if (result.disposition !== 'applied') await publication.owner.retire('screen-start-ended');
        return result;
    }

    captureShareOwnership() { return this._publication?.identity ?? null; }
    getShareRetirement({ owner }) {
        const publication = this._publication;
        if (!publication || publication.identity !== owner) return null;
        const snapshot = publication.owner.scope.snapshot();
        return Object.freeze({ local: snapshot.retired ? snapshot.pendingAcquisitions.length ? 'pending' : 'complete' : 'pending', pending: snapshot.pendingAcquisitions });
    }
    disable({ expectedOwnership = this._publication?.identity } = {}) {
        if (!this._publication || this._publication.identity !== expectedOwnership) return Promise.resolve(mediaResult('already-retired', 'publication-absent'));
        const receipt = this._publication.retirePublication('screen-disabled');
        return Promise.resolve(mediaResult('applied', 'publication-retirement-started', receipt));
    }
    async retireProducerFromServer(id) {
        const publication = this._publication;
        if (this._shareVideoProducer?.id !== id && this._shareAudioProducer?.id !== id) return mediaResult('target-gone', 'screen-producer-absent');
        const result = await super.retireProducerFromServer(id);
        publication.retirePublication('server-retired');
        return result;
    }
    _handleTrackEnded(producer) {
        if (producer === this._shareVideoProducer || producer === this._shareAudioProducer) this._publication?.retirePublication('source-ended');
    }
    getDebugInfo() { return { ...super.getDebugInfo(), isScreenSharing: this._isScreenSharing }; }

    setScreenShareEncodingProfile(profile) {
        if (!profile || typeof profile !== 'object') {
            this._screenShareEncodingProfile = null;
            return;
        }

        const normalizePositiveNumber = (value) => {
            const numericValue = Number(value);
            if (!Number.isFinite(numericValue) || numericValue <= 0) {
                return null;
            }
            return numericValue;
        };

        const normalized = {
            maxBitrate: normalizePositiveNumber(profile.maxBitrate),
            maxFramerate: normalizePositiveNumber(profile.maxFramerate),
            startBitrateKbps: normalizePositiveNumber(profile.startBitrateKbps),
            scaleResolutionDownBy: normalizePositiveNumber(profile.scaleResolutionDownBy)
        };

        if (!normalized.maxBitrate && !normalized.maxFramerate && !normalized.startBitrateKbps && !normalized.scaleResolutionDownBy) {
            this._screenShareEncodingProfile = null;
            return;
        }

        this._screenShareEncodingProfile = normalized;
    }

    _deriveVideoLayerCapabilities(encodings) {
        const configApi = this.screenShareEncodingConfigApi;
        if (typeof configApi?.deriveAvailableVideoLayersFromEncodings !== 'function') {
            return null;
        }

        return configApi.deriveAvailableVideoLayersFromEncodings(encodings);
    }

    _prepareScreenShareVideoEncodings(videoSettings, encodingProfile = null) {
        const width = videoSettings.width || 1920;
        const height = videoSettings.height || 1080;
        let frameRate = videoSettings.frameRate;
        const profileMaxBitrate = Number(encodingProfile?.maxBitrate);
        const profileMaxFramerate = Number(encodingProfile?.maxFramerate);
        const profileStartBitrateKbps = Number(encodingProfile?.startBitrateKbps);
        const profileScaleDownBy = Number(encodingProfile?.scaleResolutionDownBy);

        const maxBitrate = Number.isFinite(profileMaxBitrate) && profileMaxBitrate > 0
            ? Math.round(profileMaxBitrate)
            : 50_000_000;
        const startBitrateKbps = Number.isFinite(profileStartBitrateKbps) && profileStartBitrateKbps > 0
            ? Math.round(profileStartBitrateKbps)
            : 10_000;
        const maxBitrateKbps = Math.max(300, Math.round(maxBitrate / 1000));
        const minBitrateKbps = Math.max(300, Math.round(startBitrateKbps / 2));

        const codecOptions = {
            videoGoogleStartBitrate: startBitrateKbps,
            videoGoogleMaxBitrate: maxBitrateKbps,
            videoGoogleMinBitrate: minBitrateKbps
        };
        let codec = this.transportManager.deviceManager.findCodec('video/h264');
        if (!codec) {
            if (this.electronBridge?.platform === 'win32') {
                throw new Error('Windows screen sharing requires H264 support');
            }
            this.logger.client.warn('H264 not available, falling back to available codec');
        }
        const encodings = [{
            maxBitrate,
            priority: 'high',
            networkPriority: 'high'
        }];
        if (Number.isFinite(profileMaxFramerate) && profileMaxFramerate > 0) {
            frameRate = Math.round(profileMaxFramerate);
        } else if (!frameRate || !isFinite(frameRate)) {
            this.logger.client.warn('Undefined frameRate from track settings, defaulting to 60fps');
            frameRate = 60;
        }
        encodings[0].maxFramerate = frameRate;

        if (Number.isFinite(profileScaleDownBy) && profileScaleDownBy > 1) {
            encodings[0].scaleResolutionDownBy = profileScaleDownBy;
        }

        this.logger.client.debug('[ScreenProducer] Using video encodings:', {
            encodings,
            codecOptions,
            sourceResolution: `${width}x${height}`,
            encodingProfile
        });

        return { encodings, codec, codecOptions };
    }

    async _configureScreenShareAudioTrack(audioTrack, scope) {
        if (!audioTrack) {
            return;
        }

        try {
            audioTrack.contentHint = 'music';
            this.logger.client.debug('[ScreenProducer] Set contentHint=music for share audio track');
        } catch (error) {
            this.logger.client.warn('[ScreenProducer] Unable to set contentHint on share audio track:', error);
        }

        if (typeof audioTrack.applyConstraints !== 'function') {
            this.logger.client.warn('[ScreenProducer] audioTrack.applyConstraints is unavailable; cannot disable audio processing');
            return;
        }

        const supported = (typeof navigator !== 'undefined' &&
            navigator.mediaDevices &&
            typeof navigator.mediaDevices.getSupportedConstraints === 'function')
            ? navigator.mediaDevices.getSupportedConstraints()
            : null;

        const constraintKeys = ['echoCancellation', 'noiseSuppression', 'autoGainControl', 'voiceIsolation'];
        const constraints = {};

        for (const key of constraintKeys) {
            const isSupported = !supported || supported[key];
            if (isSupported) {
                constraints[key] = false;
            }
        }

        if (Object.keys(constraints).length === 0) {
            this.logger.client.debug('[ScreenProducer] No share-audio constraints supported to disable');
            return;
        }

        try {
            await scope.wait('screen-audio-constraints', () => audioTrack.applyConstraints(constraints));
            this.logger.client.debug('[ScreenProducer] Disabled voice-oriented audio processing on share track:', constraints);
        } catch (error) {
            this.logger.client.warn('[ScreenProducer] Failed to disable audio processing on share track:', error);
        }
    }

 }
