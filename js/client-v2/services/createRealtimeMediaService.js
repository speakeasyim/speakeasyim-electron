function normalizeString(value) {
    return (value || '');
}

function requireFunction(value, label) {
    if (typeof value !== 'function') {
        throw new Error(`[ClientV2] ${label} is unavailable`);
    }
    return value;
}

function resolveRoomName({ roomName, roomId }) {
    const normalizedRoomName = normalizeString(roomName);
    if (normalizedRoomName) {
        return normalizedRoomName;
    }

    const normalizedRoomId = normalizeString(roomId);
    if (normalizedRoomId) {
        return normalizedRoomId;
    }

    return 'Voice Room';
}

function normalizeEncoderSettings(encoderSettings, audioMode) {
    const normalized = encoderSettings && typeof encoderSettings === 'object'
        ? { ...encoderSettings }
        : null;
    if (!normalized) {
        return null;
    }

    if (audioMode != null) {
        normalized.audioMode = audioMode;
    }

    return normalized;
}

function normalizeWatchedProducerId(value) {
    const producerId = normalizeString(value);
    if (!producerId) {
        throw new Error('[ClientV2] producerId is required');
    }

    return producerId;
}

export function createRealtimeMediaService(options = {}) {
    const { syncRuntimeState, mediaEngines, voiceRoomCommands } = options;
    if (typeof syncRuntimeState !== 'function') {
        throw new Error('[ClientV2] createRealtimeMediaService requires syncRuntimeState');
    }
    if (!mediaEngines || typeof mediaEngines !== 'object') {
        throw new Error('[ClientV2] createRealtimeMediaService requires mediaEngines');
    }
    if (!voiceRoomCommands || typeof voiceRoomCommands !== 'object') {
        throw new Error('[ClientV2] createRealtimeMediaService requires voiceRoomCommands');
    }
    const waitForE2eeDeviceIdentityReady = requireFunction(options.waitForE2eeDeviceIdentityReady, 'createRealtimeMediaService.waitForE2eeDeviceIdentityReady');
    const getSocket = requireFunction(options.getSocket, 'createRealtimeMediaService.getSocket');
    const getClientId = requireFunction(options.getClientId, 'createRealtimeMediaService.getClientId');

    function getRuntimeState() {
        return syncRuntimeState();
    }

    return Object.freeze({
        async joinVoiceRoom({
            roomId,
            roomName,
            roomType = null,
            hiddenRoom = false,
            mediaRoomId = null,
            skipInitialMedia = false,
            onIdentityPending = null
        } = {}) {
            const normalizedRoomId = normalizeString(roomId);
            if (!normalizedRoomId) {
                throw new Error('[ClientV2] joinVoiceRoom requires roomId');
            }
            const normalizedMediaRoomId = normalizeString(mediaRoomId);
            if (hiddenRoom === true && !normalizedMediaRoomId) {
                throw new Error('[ClientV2] hidden joinVoiceRoom requires mediaRoomId');
            }
            if (hiddenRoom !== true && normalizedMediaRoomId && normalizedMediaRoomId !== normalizedRoomId) {
                throw new Error('[ClientV2] non-hidden joinVoiceRoom cannot override mediaRoomId');
            }

            const socket = getSocket();
            const clientId = normalizeString(getClientId());

            const joinVoiceRoom = requireFunction(voiceRoomCommands.joinVoiceRoom, 'voiceRoomCommands.joinVoiceRoom');
            const result = await joinVoiceRoom(
                socket,
                clientId,
                normalizedRoomId,
                resolveRoomName({ roomName, roomId: normalizedRoomId }),
                {
                    waitForE2eeDeviceIdentityReady,
                    onIdentityPending,
                    ...(hiddenRoom === true ? { hiddenRoom: true } : {}),
                    ...(roomType ? { roomType: normalizeString(roomType).toLowerCase() } : {}),
                    ...(normalizedMediaRoomId ? { mediaRoomId: normalizedMediaRoomId } : {}),
                    ...(skipInitialMedia === true ? { skipInitialMedia: true } : {})
                }
            );

            getRuntimeState();
            return result;
        },

        async leaveVoiceRoom() {
            const leaveVoiceRoom = requireFunction(voiceRoomCommands.leaveVoiceRoom, 'voiceRoomCommands.leaveVoiceRoom');
            const result = await leaveVoiceRoom();
            getRuntimeState();
            return result;
        },

        async retireVoiceRoomForAccessLoss({ reason }) {
            const retireVoiceRoomForAccessLoss = requireFunction(
                voiceRoomCommands.retireVoiceRoomForAccessLoss,
                'voiceRoomCommands.retireVoiceRoomForAccessLoss'
            );
            const result = await retireVoiceRoomForAccessLoss({ reason });
            getRuntimeState();
            return result;
        },

        async startConversationCall({ roomId, title = null } = {}) {
            const normalizedRoomId = normalizeString(roomId);
            if (!normalizedRoomId) {
                throw new Error('[ClientV2] startConversationCall requires roomId');
            }

            const callManager = mediaEngines.getCallManager?.();
            requireFunction(callManager?.startCall, 'CallManager.startCall');
            return await callManager.startCall(
                normalizedRoomId,
                normalizeString(title) || 'Conversation Call'
            );
        },

        async acceptConversationCall() {
            const callManager = mediaEngines.getCallManager?.();
            requireFunction(callManager?.acceptCall, 'CallManager.acceptCall');
            return await callManager.acceptCall();
        },

        async declineConversationCall() {
            const callManager = mediaEngines.getCallManager?.();
            requireFunction(callManager?.declineCall, 'CallManager.declineCall');
            return await callManager.declineCall();
        },

        async joinConversationCall({ callId } = {}) {
            const normalizedCallId = normalizeString(callId);
            if (!normalizedCallId) {
                throw new Error('[ClientV2] joinConversationCall requires callId');
            }
            const callManager = mediaEngines.getCallManager?.();
            requireFunction(callManager?.joinCall, 'CallManager.joinCall');
            return await callManager.joinCall(normalizedCallId);
        },

        async leaveConversationCall({ callId } = {}) {
            const normalizedCallId = normalizeString(callId);
            if (!normalizedCallId) throw new Error('[ClientV2] leaveConversationCall requires callId');
            const callManager = mediaEngines.getCallManager?.();
            requireFunction(callManager?.endCall, 'CallManager.endCall');
            if (callManager.activeCall?.callId === normalizedCallId) return await callManager.endCall();
            requireFunction(callManager?.leaveCallOnOtherDevice, 'CallManager.leaveCallOnOtherDevice');
            return await callManager.leaveCallOnOtherDevice(normalizedCallId);
        },

        async getActiveConversationCalls() {
            const callManager = mediaEngines.getCallManager?.();
            requireFunction(callManager?.getActiveConversationCalls, 'CallManager.getActiveConversationCalls');
            return await callManager.getActiveConversationCalls();
        },

        async startScreenShare({
            sourceType = 'window',
            handle,
            name,
            sourceId = null,
            sourceMetadata = null,
            expectedSessionIdentity,
            encoderSettings = null,
            audioMode = null,
            startViaModal = false
        } = {}) {
            const normalizedSourceType = normalizeString(sourceType) || 'window';
            const normalizedName = normalizeString(name) || 'Screen Share';
            const numericHandle = Number(handle);
            if (!Number.isFinite(numericHandle)) {
                throw new Error('[ClientV2] startScreenShare requires numeric handle');
            }

            const captureProviderLifecycleOwner = mediaEngines.getCaptureProviderLifecycleOwner?.();
            requireFunction(
                captureProviderLifecycleOwner?.startShareWithSource,
                'CaptureProviderLifecycleOwner.startShareWithSource'
            );
            const resolvedEncoderSettings = normalizeEncoderSettings(encoderSettings, audioMode);

            if (startViaModal === true) {
                requireFunction(
                    captureProviderLifecycleOwner.getScreenShareModal,
                    'CaptureProviderLifecycleOwner.getScreenShareModal'
                );
                const modal = captureProviderLifecycleOwner.getScreenShareModal();
                requireFunction(modal?.startShare, 'ScreenShareModal.startShare');
                return await modal.startShare(
                    normalizedSourceType,
                    numericHandle,
                    normalizedName,
                    resolvedEncoderSettings,
                    sourceId || null,
                    sourceMetadata,
                    { expectedSessionIdentity }
                );
            } else {
                return await captureProviderLifecycleOwner.startShareWithSource(
                    normalizedSourceType,
                    numericHandle,
                    normalizedName,
                    resolvedEncoderSettings,
                    sourceId || null,
                    sourceMetadata,
                    { expectedSessionIdentity }
                );
            }
        },

        async stopScreenShare(options = {}) {
            const captureProviderLifecycleOwner = mediaEngines.getCaptureProviderLifecycleOwner?.();
            requireFunction(
                captureProviderLifecycleOwner?.stopCapture,
                'CaptureProviderLifecycleOwner.stopCapture'
            );
            return await captureProviderLifecycleOwner.stopCapture(options);
        },

        async watchScreenShare({
            roomId,
            mediaRoomId = null,
            roomName = '',
            producerId,
            peerDisplayName = '',
            requestedVideoLayers = null
        } = {}) {
            const normalizedProducerId = normalizeWatchedProducerId(producerId);
            const screenWatchManager = mediaEngines.getScreenWatchManager?.();
            requireFunction(screenWatchManager?.watchScreenShare, 'ScreenWatchManager.watchScreenShare');
            return await screenWatchManager.watchScreenShare({
                roomId: normalizeString(roomId) || null,
                mediaRoomId: normalizeString(mediaRoomId) || null,
                roomName: normalizeString(roomName),
                producerId: normalizedProducerId,
                peerDisplayName: normalizeString(peerDisplayName),
                requestedVideoLayers
            });
        },

        async unwatchScreenShare({ producerId } = {}) {
            const normalizedProducerId = normalizeWatchedProducerId(producerId);
            const screenWatchManager = mediaEngines.getScreenWatchManager?.();
            requireFunction(screenWatchManager?.stopWatchingScreenShare, 'ScreenWatchManager.stopWatchingScreenShare');
            await screenWatchManager.stopWatchingScreenShare(normalizedProducerId);
            return getRuntimeState().screenShares;
        }
    });
}
