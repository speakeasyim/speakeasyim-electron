import h264ProfileLevelId from 'h264-profile-level-id';

const {
    generateProfileLevelIdStringForAnswer
} = h264ProfileLevelId;

function getPacketizationMode(parameters = {}) {
    if (parameters['packetization-mode'] === undefined || parameters['packetization-mode'] === null) {
        return '0';
    }

    return String(parameters['packetization-mode']);
}

function cloneRtpParameters(rtpParameters) {
    return JSON.parse(JSON.stringify(rtpParameters || null));
}

export function normalizeConsumerRtpParametersForPeer(rtpParameters, peerRtpCapabilities) {
    if (!rtpParameters || !Array.isArray(rtpParameters.codecs) || !peerRtpCapabilities || !Array.isArray(peerRtpCapabilities.codecs)) {
        return { rtpParameters, changed: false, details: [] };
    }

    const localH264Codecs = peerRtpCapabilities.codecs.filter((codec) =>
        String(codec?.mimeType || '').toLowerCase() === 'video/h264'
    );

    if (localH264Codecs.length === 0) {
        return { rtpParameters, changed: false, details: [] };
    }

    const cloned = cloneRtpParameters(rtpParameters);
    const details = [];
    let changed = false;

    for (const codec of cloned.codecs) {
        if (String(codec?.mimeType || '').toLowerCase() !== 'video/h264') {
            continue;
        }

        const remoteParams = { ...(codec.parameters || {}) };
        const remotePacketizationMode = getPacketizationMode(remoteParams);

        for (const localCodec of localH264Codecs) {
            const localParams = { ...(localCodec.parameters || {}) };

            if (getPacketizationMode(localParams) !== remotePacketizationMode) {
                continue;
            }

            try {
                const negotiatedProfileLevelId = generateProfileLevelIdStringForAnswer(localParams, remoteParams);
                const previousProfileLevelId = remoteParams['profile-level-id']
                    ? String(remoteParams['profile-level-id']).toLowerCase()
                    : null;
                const nextProfileLevelId = typeof negotiatedProfileLevelId === 'string'
                    ? negotiatedProfileLevelId.toLowerCase()
                    : previousProfileLevelId;

                if (nextProfileLevelId && nextProfileLevelId !== previousProfileLevelId) {
                    codec.parameters = {
                        ...remoteParams,
                        'profile-level-id': nextProfileLevelId
                    };
                    changed = true;
                    details.push({
                        payloadType: codec.payloadType,
                        packetizationMode: remotePacketizationMode,
                        from: previousProfileLevelId,
                        to: nextProfileLevelId
                    });
                }

                break;
            } catch (_error) {
                // Keep searching for a local codec with a matching H264 profile.
            }
        }
    }

    return {
        rtpParameters: changed ? cloned : rtpParameters,
        changed,
        details
    };
}
