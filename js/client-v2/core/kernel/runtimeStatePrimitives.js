function validateWebSocketClass(webSocketClass, ownerName) {
    if (!webSocketClass || typeof webSocketClass.OPEN !== 'number') {
        throw new Error(`[ClientV2] ${ownerName} requires webSocketClass`);
    }
}

function cloneRuntimeState(value) {
    return JSON.parse(JSON.stringify(value));
}

function normalizeRuntimeString(value) {
    return (value ?? '');
}

function isCanonicalRuntimeRoomId(value) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test((value || ''));
}

function requireCanonicalRuntimeRoomId(value, label) {
    const roomId = normalizeRuntimeString(value);
    if (!isCanonicalRuntimeRoomId(roomId)) {
        throw new Error(`[ClientV2] ${label} requires canonical roomId`);
    }
    return roomId;
}

export {
    validateWebSocketClass,
    cloneRuntimeState,
    normalizeRuntimeString,
    requireCanonicalRuntimeRoomId
};
