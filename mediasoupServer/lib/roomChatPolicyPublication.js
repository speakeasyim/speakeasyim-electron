import { db } from './kyselyDb.js';
import { loadRoomChatPolicy } from './roomChatSettingsPolicy.js';
import { listAuthorizedUserIdsForRoom } from './conversationAccessService.js';
import { getPeersByUserId, isSocketOpen } from './mediasoup/peerManager.js';
import { sendRoomPostAckMessages } from './roomPostAckConvergence.js';
import { assertRoomChatPolicyChangedDTO } from './socketHandlers/chat/chatResponseValidation.js';

export async function publishRoomChatPolicyChanged({ roomId }) {
    const policy = await loadRoomChatPolicy(db(), roomId);
    const data = assertRoomChatPolicyChangedDTO({ roomId, chatPolicyRevision: policy.revision, allowReactions: policy.allowReactions, allowReplies: policy.allowReplies, allowEdits: policy.allowEdits, editTimeLimitMinutes: policy.editTimeLimitMinutes, maxMessageLength: policy.maxMessageLength });
    const userIds = [...new Set(await listAuthorizedUserIdsForRoom({ roomId, action: 'read' }))];
    const sockets = userIds.flatMap((userId) => getPeersByUserId(userId).filter((peer) => isSocketOpen(peer?.socket)).map((peer) => peer.socket));
    await sendRoomPostAckMessages({ sockets, message: { event: 'roomChatPolicyChanged', data } });
}
