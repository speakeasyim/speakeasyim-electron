import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { recordChatMessageUserDeletion } from '../../e2eeDelivery/delivery.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { assertChatMessageDeletedForMeDTO } from './chatResponseValidation.js';

export class DeleteMessageForMeHandler extends BaseHandler {
    constructor() {
        super();
        this.requiredPermissions = [];
        this.auditLog = false;
        this.handlerName = 'DeleteMessageForMeHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_CHAT_WRITE;
    }

    getMetadata() {
        return {
            event: 'deleteMessageForMe',
            category: 'chat',
            description: 'Suppress a conversation message for the requesting account only',
            requiresAuth: true
        };
    }

    async validateMessage(message) {
        await super.validateMessage(message, {});
        assertExactSocketData(message, 'deleteMessageForMe', ['roomId', 'messageId'], {
            requiredFields: ['roomId', 'messageId']
        });
    }

    async execute(socket, message, context) {
        const recorded = await recordChatMessageUserDeletion({
            userId: context.user.id,
            roomId: message.data.roomId,
            messageId: message.data.messageId
        });
        const data = assertChatMessageDeletedForMeDTO({
            messageId: recorded.messageId,
            roomId: recorded.roomId
        });
        await this.sendSuccess(socket, {
            event: 'chatMessageDeletedForMe',
            data,
            id: message.id
        });
        return {
            roomId: data.roomId,
            messageId: data.messageId
        };
    }
}

export default DeleteMessageForMeHandler;
