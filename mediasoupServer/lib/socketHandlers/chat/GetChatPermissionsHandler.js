import { db } from '../../kyselyDb.js';
import { loadRoomChatPolicy } from '../../roomChatSettingsPolicy.js';
import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { createPermissionChecker } from '../../rbac.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { assertChatPermissionsResolvedDTO } from './chatResponseValidation.js';

export class GetChatPermissionsHandler extends BaseHandler {
    constructor() {
        super();
        this.requiredPermissions = [];
        this.auditLog = false;
        this.handlerName = 'GetChatPermissionsHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_CHAT_READ;
    }

    getMetadata() {
        return {
            event: 'getChatPermissions',
            category: 'chat',
            description: 'Resolve the requesting user\'s chat message permissions for one room',
            requiresAuth: true
        };
    }

    async validateMessage(message) {
        await super.validateMessage(message, {});
        assertExactSocketData(message, 'getChatPermissions', ['roomId'], {
            requiredFields: ['roomId']
        });
    }

    async execute(socket, message, context) {
        const roomId = message.data.roomId;
        await requireRoomAccess({
            userId: context.user.id,
            roomId,
            action: 'read',
            surface: 'chat_permissions'
        });
        const policy = await loadRoomChatPolicy(db(), roomId);
        const { can } = createPermissionChecker({ cacheMode: 'shared' });
        const [canDeleteOwn, canDeleteAny] = await Promise.all([
            can(context.user.id, 'chat.message.delete_own', roomId),
            can(context.user.id, 'chat.message.delete_any', roomId)
        ]);
        const data = assertChatPermissionsResolvedDTO({
            roomId,
            canDeleteOwn,
            canDeleteAny,
            chatPolicyRevision: policy.revision,
            allowReactions: policy.allowReactions,
            allowReplies: policy.allowReplies,
            allowEdits: policy.allowEdits,
            editTimeLimitMinutes: policy.editTimeLimitMinutes,
            maxMessageLength: policy.maxMessageLength
        });
        await this.sendSuccess(socket, {
            event: 'chatPermissionsResolved',
            data,
            id: message.id
        });
        return {
            roomId: data.roomId,
            canDeleteOwn: data.canDeleteOwn,
            canDeleteAny: data.canDeleteAny,
            chatPolicyRevision: data.chatPolicyRevision,
            allowReactions: data.allowReactions,
            allowReplies: data.allowReplies,
            allowEdits: data.allowEdits,
            editTimeLimitMinutes: data.editTimeLimitMinutes,
            maxMessageLength: data.maxMessageLength
        };
    }
}

export default GetChatPermissionsHandler;
