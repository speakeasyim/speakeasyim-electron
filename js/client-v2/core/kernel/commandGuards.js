import { createForbiddenRoomDTOFieldSet } from '../../../../shared/roomDtoForbiddenFields.mjs';
import { normalizeRuntimeString, cloneRuntimeState } from './runtimeStatePrimitives.js';

const FORBIDDEN_ROOM_COMMAND_FIELDS = createForbiddenRoomDTOFieldSet();

function rejectRoomCommandAliases(payload, commandName) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error(`[ClientV2] ${commandName} requires one object payload`);
    }
    const forbidden = Object.keys(payload).filter((key) => FORBIDDEN_ROOM_COMMAND_FIELDS.has(key));
    if (forbidden.length > 0) {
        throw new Error(`[ClientV2] ${commandName} rejects room command alias fields: ${forbidden.join(', ')}`);
    }
    return payload;
}

function assertExactCommandPayload(payload, commandName, allowedFields) {
    rejectRoomCommandAliases(payload, commandName);
    const allowed = new Set(allowedFields);
    const unknown = Object.keys(payload).filter((fieldName) => !allowed.has(fieldName));
    if (unknown.length > 0) {
        throw new Error(`[ClientV2] ${commandName} rejects unknown fields: ${unknown.join(', ')}`);
    }
    return payload;
}

function createPendingRoomOpenAnchorState() {
    let pendingAnchor = null;

    return Object.freeze({
        source: 'client-v2-pending-room-open-anchor-state',
        setAnchor(anchor = {}) {
            const roomId = normalizeRuntimeString(anchor.roomId);
            const messageId = normalizeRuntimeString(anchor.messageId);
            const openSequence = anchor.openSequence;
            const lifecycleGeneration = anchor.lifecycleGeneration;
            if (!roomId || !messageId) {
                throw new Error('[ClientV2] pending room open anchor requires roomId and messageId');
            }
            if (
                !Number.isSafeInteger(openSequence)
                || openSequence <= 0
                || !Number.isSafeInteger(lifecycleGeneration)
                || lifecycleGeneration <= 0
            ) {
                throw new Error('[ClientV2] pending room open anchor requires positive integer openSequence and lifecycleGeneration');
            }
            pendingAnchor = Object.freeze({
                roomId,
                messageId,
                openSequence,
                lifecycleGeneration,
                source: normalizeRuntimeString(anchor.source) || 'openConversation',
                createdAt: new Date().toISOString()
            });
            return pendingAnchor;
        },
        getAnchor(roomId) {
            const normalizedRoomId = normalizeRuntimeString(roomId);
            if (!pendingAnchor || pendingAnchor.roomId !== normalizedRoomId) {
                return null;
            }
            return cloneRuntimeState(pendingAnchor);
        },
        clearAnchor(anchor = {}) {
            if (
                pendingAnchor
                && pendingAnchor.roomId === normalizeRuntimeString(anchor.roomId)
                && pendingAnchor.messageId === normalizeRuntimeString(anchor.messageId)
                && pendingAnchor.openSequence === anchor.openSequence
                && pendingAnchor.lifecycleGeneration === anchor.lifecycleGeneration
            ) {
                pendingAnchor = null;
                return true;
            }
            return false;
        },
        getSnapshot() {
            return pendingAnchor ? cloneRuntimeState(pendingAnchor) : null;
        }
    });
}

export {
    rejectRoomCommandAliases,
    assertExactCommandPayload,
    createPendingRoomOpenAnchorState
};
