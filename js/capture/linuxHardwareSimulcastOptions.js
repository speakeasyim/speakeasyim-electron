const BITRATE_SCALE_EXPONENT = 0.75;
const MIN_BITRATE_BPS = 100_000;
const SENDER_SCALABILITY_MODE = 'L1T3';

export function buildLinuxHardwareSimulcastFpsProduceOptions(
    nativeProduceOptions = {},
    captureStats = null
) {
    if (
        !captureStats ||
        captureStats.providerTier !== 'hardware-simulcast-fps' ||
        captureStats.hardwareParityMode !== 'simulcast-fps-presets' ||
        captureStats.hardwareSimulcastFpsSatisfied !== true ||
        !Array.isArray(captureStats.branchStats) ||
        captureStats.branchStats.length === 0
    ) {
        return nativeProduceOptions;
    }

    const sourceLayers = Array.isArray(nativeProduceOptions?.simulcastLayers)
        ? nativeProduceOptions.simulcastLayers
        : [];
    const normalizedSourceLayers = sourceLayers
        .map((layer) => ({
            branchIndex: Number(layer?.branchIndex),
            width: Number(layer?.width),
            height: Number(layer?.height),
            maxFramerate: Number(layer?.maxFramerate),
            maxBitrate: Number(layer?.maxBitrate),
            minBitrate: Number(layer?.minBitrate),
            startBitrateKbps: Number(layer?.startBitrateKbps)
        }))
        .filter((layer) => (
            Number.isInteger(layer.branchIndex) &&
            Number.isFinite(layer.width) &&
            Number.isFinite(layer.height) &&
            Number.isFinite(layer.maxFramerate) &&
            Number.isFinite(layer.maxBitrate) &&
            layer.width > 0 &&
            layer.height > 0 &&
            layer.maxFramerate > 0 &&
            layer.maxBitrate > 0
        ))
        .sort((a, b) => {
            const areaDelta = (a.width * a.height) - (b.width * b.height);
            if (areaDelta !== 0) return areaDelta;
            const fpsDelta = a.maxFramerate - b.maxFramerate;
            if (fpsDelta !== 0) return fpsDelta;
            return a.maxBitrate - b.maxBitrate;
        });
    const requestedPrimaryLayer = normalizedSourceLayers[normalizedSourceLayers.length - 1] || null;

    const branchLayers = captureStats.branchStats
        .map((branch) => {
            const branchIndex = Number(branch?.branchIndex);
            const width = Number(branch?.width);
            const height = Number(branch?.height);
            const maxFramerate = Number(branch?.configuredFps ?? branch?.targetFps);
            if (
                !Number.isInteger(branchIndex) ||
                !Number.isFinite(width) ||
                !Number.isFinite(height) ||
                !Number.isFinite(maxFramerate) ||
                width <= 0 ||
                height <= 0 ||
                maxFramerate <= 0
            ) {
                return null;
            }
            return {
                branchIndex,
                width: Math.trunc(width),
                height: Math.trunc(height),
                maxFramerate: Math.trunc(maxFramerate),
                scalabilityMode: SENDER_SCALABILITY_MODE
            };
        })
        .filter((layer) => layer !== null)
        .sort((a, b) => {
            const areaDelta = (a.width * a.height) - (b.width * b.height);
            if (areaDelta !== 0) return areaDelta;
            const fpsDelta = a.maxFramerate - b.maxFramerate;
            if (fpsDelta !== 0) return fpsDelta;
            return a.branchIndex - b.branchIndex;
        })
        .map((layer, index) => ({
            ...layer,
            rid: `r${index}`
        }));

    if (branchLayers.length === 0) {
        return nativeProduceOptions;
    }

    const primaryLayer = branchLayers[branchLayers.length - 1];
    const primarySourceLayer = normalizedSourceLayers
        .filter((layer) => (
            layer.width >= primaryLayer.width &&
            layer.height >= primaryLayer.height
        ))
        .sort((a, b) => {
            const areaDelta = (a.width * a.height) - (b.width * b.height);
            if (areaDelta !== 0) return areaDelta;
            const fpsDelta = a.maxFramerate - b.maxFramerate;
            if (fpsDelta !== 0) return fpsDelta;
            return a.maxBitrate - b.maxBitrate;
        })[0] || requestedPrimaryLayer;
    const fallbackPrimaryMaxBitrate = Number(nativeProduceOptions.maxBitrate);
    const primaryMaxBitrate = Math.trunc(
        Number.isFinite(primarySourceLayer?.maxBitrate) && primarySourceLayer.maxBitrate > 0
            ? primarySourceLayer.maxBitrate
            : (Number.isFinite(fallbackPrimaryMaxBitrate) && fallbackPrimaryMaxBitrate > 0
                ? fallbackPrimaryMaxBitrate
                : MIN_BITRATE_BPS)
    );
    const primaryMinBitrate = Number.isFinite(primarySourceLayer?.minBitrate) && primarySourceLayer.minBitrate > 0
        ? Math.min(Math.trunc(primarySourceLayer.minBitrate), primaryMaxBitrate)
        : null;
    const primaryPixelRate = Math.max(
        1,
        primaryLayer.width * primaryLayer.height * primaryLayer.maxFramerate
    );
    const layersWithBitrate = branchLayers.map((layer) => {
        const layerPixelRate = Math.max(1, layer.width * layer.height * layer.maxFramerate);
        const pixelRateRatio = Math.min(1, layerPixelRate / primaryPixelRate);
        const scaledMaxBitrate = layer.branchIndex === primaryLayer.branchIndex
            ? primaryMaxBitrate
            : Math.round(
                primaryMaxBitrate *
                Math.pow(Math.max(pixelRateRatio, 0), BITRATE_SCALE_EXPONENT)
            );
        const maxBitrate = Math.max(
            MIN_BITRATE_BPS,
            Math.min(primaryMaxBitrate, scaledMaxBitrate)
        );
        return {
            ...layer,
            maxBitrate,
            ...(layer.branchIndex === primaryLayer.branchIndex && primaryMinBitrate
                ? { minBitrate: primaryMinBitrate }
                : {}),
            startBitrateKbps: Math.max(100, Math.round(maxBitrate / 1000))
        };
    });
    const resolvedPrimaryLayer = layersWithBitrate[layersWithBitrate.length - 1];
    const resolvedOptions = {
        ...nativeProduceOptions,
        maxBitrate: resolvedPrimaryLayer.maxBitrate,
        maxFramerate: resolvedPrimaryLayer.maxFramerate,
        startBitrateKbps: resolvedPrimaryLayer.startBitrateKbps,
        temporalLayerCount: 3,
        scalabilityMode: SENDER_SCALABILITY_MODE,
        simulcastLayers: layersWithBitrate
    };
    if (Number.isInteger(resolvedPrimaryLayer.minBitrate)) {
        resolvedOptions.minBitrate = resolvedPrimaryLayer.minBitrate;
    } else {
        delete resolvedOptions.minBitrate;
    }
    return resolvedOptions;
}
