function readRtpMetric(value, name, integer = false) {
    if (value === undefined) return 0;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0
        || (integer && !Number.isSafeInteger(value))) {
        throw new Error(`Invalid RTP ${name}`);
    }
    return value;
}

class RtpTelemetrySnapshotOwner {
    constructor({ logger, getScreenProducer, getTransportManager, getCaptureTelemetryCollector }) {
        if (typeof getScreenProducer !== 'function') {
            throw new Error('RtpTelemetrySnapshotOwner requires getScreenProducer function');
        }
        if (typeof getTransportManager !== 'function') {
            throw new Error('RtpTelemetrySnapshotOwner requires getTransportManager function');
        }
        if (typeof getCaptureTelemetryCollector !== 'function') {
            throw new Error('RtpTelemetrySnapshotOwner requires getCaptureTelemetryCollector function');
        }
        this.logger = logger;
        this.getScreenProducer = getScreenProducer;
        this.getTransportManager = getTransportManager;
        this.getCaptureTelemetryCollector = getCaptureTelemetryCollector;
        this.telemetryCollector = null;
        this._telemetrySnapshotTimeout = null;
        this._telemetrySnapshotGeneration = 0;
        this._lastRtpStats = {};
    }

    start() {
        this.stop();
        const screenProducer = this.getScreenProducer();
        if (!screenProducer?.isScreenSharing) {
            return;
        }
        this.telemetryCollector = this.getCaptureTelemetryCollector();
        if (!this.telemetryCollector?.isActive) {
            this.logger?.client?.debug?.('[VoiceSession] No active telemetry session from CaptureProviderLifecycleOwner');
            this.telemetryCollector = null;
            return;
        }
        this.logger?.client?.debug?.('[VoiceSession] Using active CaptureProviderLifecycleOwner telemetry session');
        const generation = ++this._telemetrySnapshotGeneration;
        this._lastRtpStats = {};

        const scheduleNextSnapshot = () => {
            if (generation !== this._telemetrySnapshotGeneration) {
                return;
            }
            this._telemetrySnapshotTimeout = setTimeout(async () => {
                this._telemetrySnapshotTimeout = null;
                if (generation !== this._telemetrySnapshotGeneration) {
                    return;
                }
                const currentScreenProducer = this.getScreenProducer();
                if (!currentScreenProducer?.isScreenSharing || !this.telemetryCollector?.isActive) {
                    this.stop();
                    return;
                }
                try {
                    const metrics = await this._collectComprehensiveRtpStats();
                    if (generation === this._telemetrySnapshotGeneration && metrics && this.telemetryCollector?.isActive) {
                        this.telemetryCollector.recordSnapshot(metrics);
                    }
                } catch (err) {
                    this.logger?.client?.warn?.('[VoiceSession] RTP telemetry snapshot collection failed:', err);
                }
                if (generation !== this._telemetrySnapshotGeneration) {
                    return;
                }
                if (!this.getScreenProducer()?.isScreenSharing || !this.telemetryCollector?.isActive) {
                    this.stop();
                    return;
                }
                scheduleNextSnapshot();
            }, 2000);
        };
        scheduleNextSnapshot();
    }

    async _collectComprehensiveRtpStats() {
        const producer = this.getScreenProducer()?.shareVideoProducer;
        if (!producer || producer.closed) return null;

        const now = Date.now();
        const metrics = {
            component: 'producer', timestamp: now, frameRate: 0, bitrate: 0, packetsSent: 0,
            packetsLost: 0, packetLossPercent: 0, rttMs: 0, jitter: 0, framesEncoded: 0,
            keyFramesSent: 0, qualityLimitationReason: 'none', qualityLimitationDuration: 0
        };
        try {
            const stats = await this.getTransportManager().getProducerLocalStats(producer);
            if (!stats || stats.disposition) return null;
            for (const report of stats.values()) {
                if (report.type === 'outbound-rtp' && report.kind === 'video') {
                    metrics.frameRate = report.framesPerSecond || 0;
                    metrics.framesEncoded = report.framesEncoded || 0;
                    metrics.keyFramesSent = report.keyFramesEncoded || 0;
                    metrics.qualityLimitationReason = report.qualityLimitationReason || 'none';
                    if (report.qualityLimitationDurations) {
                        const durations = report.qualityLimitationDurations;
                        metrics.qualityLimitationDuration = (durations.cpu || 0) + (durations.bandwidth || 0) + (durations.other || 0);
                    }
                    const bytesSent = readRtpMetric(report.bytesSent, 'bytesSent', true);
                    const lastStats = this._lastRtpStats.video || {};
                    const timeDelta = (now - (lastStats.timestamp || now)) / 1000;
                    if (timeDelta > 0) {
                        const bytesDelta = bytesSent - (lastStats.bytesSent ?? 0);
                        metrics.bitrate = bytesDelta > 0 ? Math.round((bytesDelta * 8) / timeDelta) : 0;
                        metrics.packetsSent = report.packetsSent || 0;
                        const packetsDelta = metrics.packetsSent - (lastStats.packetsSent || 0);
                        const retransmittedDelta = (report.retransmittedPacketsSent || 0) - (lastStats.retransmittedPacketsSent || 0);
                        if (packetsDelta > 0 && retransmittedDelta > 0) {
                            metrics.packetLossPercent = (retransmittedDelta / packetsDelta) * 100;
                        }
                    }
                    this._lastRtpStats.video = {
                        timestamp: now,
                        bytesSent,
                        packetsSent: report.packetsSent || 0,
                        retransmittedPacketsSent: report.retransmittedPacketsSent || 0
                    };
                }
                if (report.type === 'remote-inbound-rtp' && report.kind === 'video') {
                    metrics.rttMs = Math.round(readRtpMetric(report.roundTripTime, 'roundTripTime') * 1000);
                    metrics.jitter = report.jitter ? report.jitter * 1000 : 0;
                    metrics.packetsLost = report.packetsLost || 0;
                    const fractionLost = report.fractionLost || 0;
                    if (fractionLost > 0) metrics.packetLossPercent = fractionLost * 100;
                }
                if (report.type === 'candidate-pair' && report.state === 'succeeded') {
                    const roundTripTime = readRtpMetric(report.currentRoundTripTime, 'currentRoundTripTime');
                    if (!metrics.rttMs) metrics.rttMs = Math.round(roundTripTime * 1000);
                    metrics.availableOutgoingBitrate = report.availableOutgoingBitrate || 0;
                }
            }
        } catch (err) {
            this.logger?.client?.warn?.('[VoiceSession] Failed to collect producer RTP stats:', err);
            throw err;
        }
        try {
            const transportStats = await this.getTransportManager().getSendTransportLocalStats();
            if (transportStats?.disposition) return null;
            if (transportStats) {
                for (const report of transportStats.values()) {
                    if (report.type === 'transport') {
                        metrics.transportBytesReceived = report.bytesReceived || 0;
                        metrics.transportBytesSent = report.bytesSent || 0;
                        metrics.selectedCandidatePairChanges = report.selectedCandidatePairChanges || 0;
                    }
                }
            }
        } catch (err) {
            this.logger?.client?.warn?.('[VoiceSession] Failed to collect transport RTP stats:', err);
        }
        return {
            component: metrics.component,
            frameRate: metrics.frameRate,
            bitrate: metrics.bitrate,
            packetLossPercent: metrics.packetLossPercent,
            rttMs: metrics.rttMs,
            jitterMs: metrics.jitter,
            availableBandwidthMbps: Number(metrics.availableOutgoingBitrate || 0) / 1_000_000
        };
    }

    stop() {
        this._telemetrySnapshotGeneration += 1;
        if (this._telemetrySnapshotTimeout) {
            clearTimeout(this._telemetrySnapshotTimeout);
            this._telemetrySnapshotTimeout = null;
        }
        this.telemetryCollector = null;
        this._lastRtpStats = {};
    }
}

export function createRtpTelemetrySnapshotOwner(dependencies) {
    return new RtpTelemetrySnapshotOwner(dependencies);
}
