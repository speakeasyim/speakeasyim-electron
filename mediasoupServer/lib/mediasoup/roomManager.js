const allRooms = new Map();
const retainedResourceRooms = new Set();

const CONVERSATION_CALL_ROOM_PREFIX = 'conversation-call-';

function isConversationCallRoomKey(roomId) {
    return typeof roomId === 'string' && roomId.startsWith(CONVERSATION_CALL_ROOM_PREFIX);
}

export {
    allRooms,
    retainedResourceRooms,
    CONVERSATION_CALL_ROOM_PREFIX,
    isConversationCallRoomKey
};
