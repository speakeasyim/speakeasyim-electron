import { ProducerManager } from './ProducerManager.js';
import { mediaResult, runMediaCommand, captureDeviceRefusal } from '../voiceOwnerResults.js';

export class VideoProducer extends ProducerManager {
    constructor(dependencies) {
        super(dependencies);
        this._webcamProducer = null;
        this._webcams = new Map();
        this._webcam = {
            device: null,
            resolution: 'hd'
        };
        this._videoConstraints = {
            qvga: { width: { ideal: 320 }, height: { ideal: 240 } },
            vga: { width: { ideal: 640 }, height: { ideal: 480 } },
            hd: { width: { ideal: 1280 }, height: { ideal: 720 } }
        };
        this._enableWebcamLayers = dependencies.options.enableWebcamLayers;
        this._webcamScalabilityMode = dependencies.options.webcamScalabilityMode || 'L1T3';
        this._numSimulcastStreams = dependencies.options.numSimulcastStreams || 1;
        this._forceVP8 = dependencies.options.forceVP8;
        this._forceH264 = dependencies.options.forceH264;
        this._forceVP9 = dependencies.options.forceVP9;
        this._camera = null;
        this._switchTail = Promise.resolve();
    }

    get webcamProducer() { return this._webcamProducer; }

    enable() {
        if (this._camera && !this._camera.owner.scope.retired) return this._camera.startup;
        const camera = { owner: null, current: null, producer: null, startup: null };
        camera.owner = this.scope.child('camera', { stop: () => {
            if (this._camera === camera) this._webcamProducer = null;
        } });
        this._camera = camera;
        camera.startup = (async () => {
        const result = await runMediaCommand(camera.owner.scope, 'camera-enable', async scope => {
            if (!this.transportManager.deviceManager.canProduce('video')) return mediaResult('refused', 'video-unavailable');
            await this._updateWebcams(scope);
            if (!this._webcam.device) return mediaResult('refused', 'camera-unavailable');
            const acquired = await this._createWebcamTrack(camera, this._webcam.device, this._webcam.resolution);
            if (acquired.disposition !== 'applied') return acquired;
            const track = acquired.value;
            scope.commit('camera-current-track', () => { camera.current = track; });
            const transport = this.transportManager.sendTransport;
            const result = await scope.run('camera-producer-create', () => this.createProducer(track.track, { ...this._prepareVideoEncodings(), ownerScope: scope, appData: { producerType: 'webcam' } }));
            if (result.disposition !== 'applied') return result;
            const retiredAfterProduce = this.transportManager.admitContinuation(transport, scope, 'camera-ready');
            if (retiredAfterProduce) return retiredAfterProduce;
            return scope.commit('camera-publication', () => {
                camera.producer = result.value;
                this._webcamProducer = result.value;
                this.emit('webcamEnabled', result.value);
                return result;
            });
        }, this.reportOwnerFailure);
        if (result.disposition !== 'applied') await camera.owner.retire('camera-start-ended');
        return result;
        })();
        return camera.startup;
    }

    disable() { return this._disableCamera(this._camera); }

    async _disableCamera(camera) {
        if (!camera || camera.owner.scope.retired) return mediaResult('already-retired', 'camera-absent');
        const completion = camera.owner.retire('camera-disabled');
        if (this._camera === camera) {
            this._camera = null;
            this.emit('webcamDisabled');
        }
        const outcome = await completion;
        const failures = [...outcome.disposerFailures, ...outcome.bodyFailures];
        for (const failure of failures) this.reportOwnerFailure(failure);
        return mediaResult(failures.length ? 'failed' : 'applied', 'camera-disabled', outcome, failures[0]?.error ?? null);
    }

    async retireProducerFromServer(id) {
        const camera = this._camera;
        if (this._webcamProducer?.id !== id) return mediaResult('target-gone', 'camera-producer-absent');
        const result = await super.retireProducerFromServer(id);
        await this._disableCamera(camera);
        return result;
    }

    setConfiguration(configuration) {
        const camera = this._camera?.owner.scope.retired ? null : this._camera;
        let candidate = null;
        let previous = null;
        const retireCandidate = reason => candidate.owner.retire(reason);
        const command = (camera ? camera.owner.scope : this.scope).child('camera-command', { stop: () => {
            if (candidate && camera.current !== candidate) candidate.owner.retire('command-ended');
        } });
        const previousCommand = this._switchTail;
        const next = (async () => {
            await previousCommand;
            try {
            const result = await runMediaCommand(command.scope, 'camera-configure', async scope => {
            const resolution = configuration.resolution ?? this._webcam.resolution;
            if (!this._videoConstraints[resolution]) throw new TypeError('Unsupported camera resolution');
            await this._updateWebcams(scope);
            const device = this._webcams.get(configuration.deviceId ?? this._webcam.device?.deviceId);
            if (!device) return mediaResult('target-gone', 'camera-device-unavailable');
            if (!camera) return scope.commit('camera-configuration', () => {
                this._webcam = { device, resolution };
                return mediaResult('applied', null, { device, resolution });
            });
            const acquired = await this._createWebcamTrack(camera, device, resolution, command.scope, record => scope.commit('camera-candidate-admission', () => { candidate = record; }));
            if (acquired.disposition !== 'applied') return acquired;
            scope.commit('camera-replacement-candidate', () => { candidate = acquired.value; previous = camera.current; });
            const result = await scope.run('camera-track-replace', () => this.replaceProducerTrack(camera.producer.id, { scope: command.scope, track: candidate.track,
                retire: retireCandidate, commit: () => scope.commit('camera-track-index', () => {
                    camera.current = candidate;
                    candidate.track.enabled = true;
                    this._webcam = { device, resolution };
                }) }));
            return result;
        }, this.reportOwnerFailure);
            if (result.replacementCommitted) {
                const retirement = await previous.owner.retire('track-replaced');
                for (const failure of [...retirement.disposerFailures, ...retirement.bodyFailures]) this.reportOwnerFailure(failure);
                if (retirement.disposerFailures.length || retirement.bodyFailures.length) return Object.freeze({
                    ...mediaResult('failed', 'previous-track-retirement-failed', candidate.track, retirement.disposerFailures[0]?.error ?? retirement.bodyFailures[0]?.error), replacementCommitted: true
                });
                try {
                    command.scope.commit('camera-configuration-notification', () => {
                        this.emit('webcamDeviceChanged', this._webcam.device);
                        this.emit('webcamResolutionChanged', this._webcam.resolution);
                    });
                } catch (error) {
                    this.reportOwnerFailure({ owner: 'camera', stage: 'replacement-notification', error });
                    return Object.freeze({ ...mediaResult('failed', 'replacement-notification-failed', candidate.track, error), replacementCommitted: true });
                }
            }
            return result;
            } finally { await command.retire('command-complete'); }
        })();
        this._switchTail = next.then(() => undefined);
        return next;
    }

    setDevice(deviceId) { return this.setConfiguration({ deviceId }); }
    setResolution(resolution) { return this.setConfiguration({ resolution }); }
    async changeDevice() {
        const devices = [...this._webcams.values()];
        const index = devices.findIndex(device => device.deviceId === this._webcam.device?.deviceId);
        return devices.length ? this.setDevice(devices[(index + 1) % devices.length].deviceId) : mediaResult('target-gone', 'camera-device-unavailable');
    }
    changeResolution() {
        const values = Object.keys(this._videoConstraints);
        return this.setResolution(values[(values.indexOf(this._webcam.resolution) + 1) % values.length]);
    }

    async _createWebcamTrack(camera, device, resolution, commandScope = camera.owner.scope, onCandidate = () => {}) {
        const record = { owner: null, track: null, stream: null };
        record.owner = camera.owner.scope.child('camera-track', { stop: () => {
            const failures = [];
            for (const track of record.stream?.getTracks() ?? []) { try { track.stop(); } catch (error) { failures.push(error); } }
            if (failures.length) throw new AggregateError(failures, 'Camera track stop failed');
        } });
        const disposeUnpublishedStream = stream => {
            if (record.stream === stream) return;
            const failures = [];
            for (const track of stream.getTracks()) { try { track.stop(); } catch (error) { failures.push(error); } }
            if (failures.length) throw new AggregateError(failures, 'Unpublished camera source disposal failed');
        };
        const scope = record.owner.scope;
        commandScope.commit('candidate-admission', () => onCandidate(record));
        const result = await runMediaCommand(scope, 'camera-track-acquisition', async operation => {
            let stream;
                try {
                    stream = await operation.wait('camera-get-user-media', () => navigator.mediaDevices.getUserMedia({ video: {
                        ...this._videoConstraints[resolution], deviceId: { exact: device.deviceId }
                    } }), stream => disposeUnpublishedStream(stream));
                } catch (error) {
                    const refusal = operation.isCancellation(error) ? null : captureDeviceRefusal(error, 'camera-device-unavailable');
                    if (refusal) return refusal;
                    throw error;
                }
            return operation.commit('camera-track-publication', () => {
                record.stream = stream;
                record.track = stream.getVideoTracks()[0];
                if (!record.track) throw new Error('Camera stream has no video track');
                return mediaResult('applied', null, record);
            });
        }, this.reportOwnerFailure);
        if (result.disposition !== 'applied') await record.owner.retire('acquisition-ended');
        return result;
    }

    async _updateWebcams(scope) {
        const devices = await scope.wait('camera-devices', () => navigator.mediaDevices.enumerateDevices());
        return scope.commit('camera-device-index', () => {
            this._webcams = new Map(devices.filter(device => device.kind === 'videoinput').map(device => [device.deviceId, device]));
            if (!this._webcamProducer && !this._webcams.has(this._webcam.device?.deviceId)) this._webcam.device = this._webcams.values().next().value ?? null;
            return this._webcams;
        });
    }

    _prepareVideoEncodings() {
        let encodings;
        let codec;
        const codecOptions = {
            videoGoogleStartBitrate: 5000000
        };
        if (this._forceVP8) {
            codec = this.transportManager.deviceManager.findCodec('video/vp8');
            if (!codec) {
                throw new Error('desired VP8 codec+configuration is not supported');
            }
        } else if (this._forceH264) {
            codec = this.transportManager.deviceManager.findCodec('video/h264');
            if (!codec) {
                throw new Error('desired H264 codec+configuration is not supported');
            }
        } else if (this._forceVP9) {
            codec = this.transportManager.deviceManager.findCodec('video/vp9');
            if (!codec) {
                throw new Error('desired VP9 codec+configuration is not supported');
            }
        }

        if (this._enableWebcamLayers) {
            if (!codec) {
                codec = this.transportManager.deviceManager.device.rtpCapabilities.codecs
                    .find((c) => c.kind === 'video');
            }
            if ((this._forceVP9 && codec) || 
                codec.mimeType.toLowerCase() === 'video/vp9') {
                encodings = [{
                    scaleResolutionDownBy: 1,
                    maxBitrate: 5000000,
                    scalabilityMode: this._webcamScalabilityMode || 'L1T3'
                }];
            } else {
                encodings = [{
                    scaleResolutionDownBy: 1,
                    maxBitrate: 5000000,
                    scalabilityMode: this._webcamScalabilityMode || 'L1T3'
                }];

                if (this._numSimulcastStreams > 1) {
                    encodings.unshift({
                        scaleResolutionDownBy: 1,
                        maxBitrate: 1000000,
                        scalabilityMode: this._webcamScalabilityMode || 'L1T3'
                    });
                }

                if (this._numSimulcastStreams > 2) {
                    encodings.unshift({
                        scaleResolutionDownBy: 1,
                        maxBitrate: 500000,
                        scalabilityMode: this._webcamScalabilityMode || 'L1T3'
                    });
                }
            }
        }

        return { encodings, codec, codecOptions };
    }

    getWebcamDevices() { return Promise.resolve([...this._webcams.values()]); }
    getSelectedDeviceId() { return this._webcam.device?.deviceId ?? null; }
    getSelectedResolution() { return this._webcam.resolution; }
    isEnabled() { return Boolean(this._webcamProducer); }
    getCurrentDevice() { return this._webcam.device; }
    getAvailableDevices() { return [...this._webcams.values()]; }
    _handleTrackEnded(producer) {
        if (producer !== this._webcamProducer) return Promise.resolve(mediaResult('target-gone', 'camera-producer-absent'));
        return this._disableCamera(this._camera);
    }
    getDebugInfo() { return { ...super.getDebugInfo(), webcam: this._webcam, enabled: this.isEnabled() }; }
}
