export const DEPENDENCY_DESCRIPTOR_URI =
    'https://aomediacodec.github.io/av1-rtp-spec/#dependency-descriptor-rtp-header-extension';

function parseTemporalLayerCount(scalabilityMode) {
    if (typeof scalabilityMode !== 'string') {
        return 1;
    }
    const match = scalabilityMode.trim().match(/^[LS]\d+T(\d+)/iu);
    return match ? Math.max(1, Number.parseInt(match[1], 10)) : 1;
}

export function inspectTemporalLayerRtpContract(rtpParameters) {
    if (!rtpParameters || typeof rtpParameters !== 'object' || Array.isArray(rtpParameters)) {
        throw new TypeError('Temporal RTP contract requires rtpParameters object');
    }
    if (!Array.isArray(rtpParameters.encodings) || !Array.isArray(rtpParameters.headerExtensions)) {
        throw new TypeError('Temporal RTP contract requires encodings and headerExtensions arrays');
    }
    const temporalLayerCount = rtpParameters.encodings.reduce((maximum, encoding) => (
        Math.max(maximum, parseTemporalLayerCount(encoding?.scalabilityMode))
    ), 1);
    const dependencyDescriptors = rtpParameters.headerExtensions.filter((extension) => (
        extension?.uri === DEPENDENCY_DESCRIPTOR_URI
    ));
    const dependencyDescriptorId = dependencyDescriptors.length === 1
        ? Number(dependencyDescriptors[0]?.id)
        : null;
    const required = temporalLayerCount > 1;
    const valid = !required || (
        dependencyDescriptors.length === 1
        && Number.isSafeInteger(dependencyDescriptorId)
        && dependencyDescriptorId > 0
        && dependencyDescriptorId <= 255
    );
    return Object.freeze({
        required,
        valid,
        temporalLayerCount,
        dependencyDescriptorId: valid && required ? dependencyDescriptorId : null
    });
}

export function assertTemporalLayerRtpContract(rtpParameters, label) {
    const result = inspectTemporalLayerRtpContract(rtpParameters);
    if (!result.valid) {
        const error = new Error(`${label} requires the exact dependency-descriptor RTP extension`);
        error.code = 'TEMPORAL_RTP_DEPENDENCY_DESCRIPTOR_INVALID';
        throw error;
    }
    return result;
}
