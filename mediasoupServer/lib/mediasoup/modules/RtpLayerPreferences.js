function parseScalabilityMode(sc = '') {
    if (typeof sc !== 'string') {
        return { spatialLayers: 1, temporalLayers: 1 };
    }

    const match = sc.trim().match(/[LS](\d+)T(\d+)/i);
    if (!match) {
        return { spatialLayers: 1, temporalLayers: 1 };
    }

    return {
        spatialLayers: Math.max(1, Number.parseInt(match[1], 10) || 1),
        temporalLayers: Math.max(1, Number.parseInt(match[2], 10) || 1)
    };
}

export function normalizeAvailableConsumerLayers(layers) {
    if (!layers || typeof layers !== 'object') {
        return null;
    }

    const spatialLayers = Number(layers.spatialLayers);
    const temporalLayers = Number(layers.temporalLayers);
    const temporalLayerCounts = Array.isArray(layers.temporalLayerCounts)
        ? layers.temporalLayerCounts.map((value) => Number(value))
        : [];
    if (!Number.isInteger(spatialLayers) || spatialLayers < 1) {
        return null;
    }
    if (!Number.isInteger(temporalLayers) || temporalLayers < 1) {
        return null;
    }
    if (
        temporalLayerCounts.length !== spatialLayers ||
        temporalLayerCounts.some((count) => !Number.isInteger(count) || count < 1 || count > temporalLayers)  
    ) {
        return null;
    }

    return { spatialLayers, temporalLayers, temporalLayerCounts };
}

export function deriveAvailableConsumerLayersFromRtpParameters(rtpParameters) {
    const encodings = Array.isArray(rtpParameters?.encodings)
        ? rtpParameters.encodings.filter(Boolean)
        : [];

    if (encodings.length === 0) {
        return null;
    }

    let spatialLayerCount = encodings.length;
    const temporalLayerCounts = [];

    for (const encoding of encodings) {
        const { spatialLayers, temporalLayers } = parseScalabilityMode(encoding?.scalabilityMode);
        spatialLayerCount = Math.max(spatialLayerCount, spatialLayers);
        temporalLayerCounts.push(temporalLayers);
    }

    if (encodings.length === 1 && spatialLayerCount > 1) {
        while (temporalLayerCounts.length < spatialLayerCount) {
            temporalLayerCounts.push(temporalLayerCounts[0] || 1);
        }
    }
    const temporalLayerCount = temporalLayerCounts.reduce((maxCount, count) => Math.max(maxCount, count), 1);

    return normalizeAvailableConsumerLayers({
        spatialLayers: Math.max(1, spatialLayerCount),
        temporalLayers: Math.max(1, temporalLayerCount),
        temporalLayerCounts
    });
}

export function derivePreferredConsumerLayersFromAvailableLayers(availableLayers) {
    const normalizedAvailableLayers = normalizeAvailableConsumerLayers(availableLayers);
    if (!normalizedAvailableLayers) {
        return null;
    }

    const spatialLayer = Math.max(0, normalizedAvailableLayers.spatialLayers - 1);
    const temporalLayerCount = normalizedAvailableLayers.temporalLayerCounts[spatialLayer] || 1;
    return {
        spatialLayer,
        temporalLayer: Math.max(0, temporalLayerCount - 1)
    };
}

export function derivePreferredConsumerLayersFromRtpParameters(rtpParameters) {
    const availableLayers = deriveAvailableConsumerLayersFromRtpParameters(rtpParameters);
    return derivePreferredConsumerLayersFromAvailableLayers(availableLayers);
}
