import { requireRoomAccess } from '../../conversationAccessService.js';

/**
 * Room-access check for media handlers that must work in conversation-call
 * rooms. Hidden call SFU rooms have no rooms-table row, so
 * authorization runs against the conversation room instead, and self-scoped
 * 'view' checks become the 'call' action there. Moderation-scoped actions
 * keep their action against the conversation room (fail-closed for ordinary
 * call participants — there is no in-call moderation).
 */
export async function requireMediaRoomAccess({ userId, room, roomId, action, surface }) {
    const isCallRoom = room?._isCallRoom === true;
    return await requireRoomAccess({
        userId,
        roomId: isCallRoom ? room._conversationRoomId : roomId,
        action: isCallRoom && action === 'view' ? 'call' : action,
        surface
    });
}
