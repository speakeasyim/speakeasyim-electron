import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { reservePrivateRoomCreation } from '../../privateRoomMembership/roomReservation.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import {
    normalizePrivateRoomReservationRequest,
    PRIVATE_ROOM_RESERVATION_REQUEST_FIELDS
} from '../../../../shared/roomDtoContract.mjs';
const RESERVE_PRIVATE_CONVERSATION_DTO_FIELDS = Object.freeze([
    'roomId',
    'mlsGroupId',
    'reserveOperationId',
    'ownerAuthorizationId',
    'privateRoomKind',
    'roomName',
    'invitees'
]);
const RESERVED_INVITEE_DTO_FIELDS = Object.freeze(['userId', 'authorizationId']);

function assertExactObject(value, label, allowedFields) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${label} must be an object`);
    }
    const allowed = new Set(allowedFields);
    const unexpected = Object.keys(value).filter((fieldName) => !allowed.has(fieldName));
    if (unexpected.length > 0) {
        throw new Error(`${label} contains unsupported field(s): ${unexpected.join(', ')}`);
    }
    return value;
}

function requireString(value, label) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`${label} must be a non-empty string`);
    }
}

function assertReservedInviteeDTO(invitee, label) {
    assertExactObject(invitee, label, RESERVED_INVITEE_DTO_FIELDS);
    requireString(invitee.userId, `${label}.userId`);
    requireString(invitee.authorizationId, `${label}.authorizationId`);
    return invitee;
}

function assertReservePrivateConversationDTO(data, label = 'ReservePrivateConversationDTO') {
    assertExactObject(data, label, RESERVE_PRIVATE_CONVERSATION_DTO_FIELDS);
    requireString(data.roomId, `${label}.roomId`);
    requireString(data.mlsGroupId, `${label}.mlsGroupId`);
    requireString(data.reserveOperationId, `${label}.reserveOperationId`);
    requireString(data.ownerAuthorizationId, `${label}.ownerAuthorizationId`);
    requireString(data.privateRoomKind, `${label}.privateRoomKind`);
    requireString(data.roomName, `${label}.roomName`);
    if (!Array.isArray(data.invitees)) {
        throw new Error(`${label}.invitees must be an array`);
    }
    data.invitees.forEach((invitee, index) => assertReservedInviteeDTO(invitee, `${label}.invitees[${index}]`));
    return data;
}

export class ReservePrivateConversationHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'ReservePrivateConversationHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_ROOM_CONTROL;
        this.requiredPermissions = [];
        this.requireAuth = true;
        this.auditLog = false;
    }

    getMetadata() {
        return {
            event: 'reservePrivateConversation',
            category: 'room',
            description: 'Reserve a non-visible private conversation bootstrap operation',
            requiresAuth: true
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(
            message,
            'reservePrivateConversation',
            PRIVATE_ROOM_RESERVATION_REQUEST_FIELDS
        );
        normalizePrivateRoomReservationRequest(data, 'reservePrivateConversation data');
    }

    async execute(socket, message, context) {
        const creatorUserId = (context.user?.id || '');
        if (!creatorUserId) {
            throw new Error('reservePrivateConversation requires authenticated user id');
        }
        const request = normalizePrivateRoomReservationRequest(
            message.data,
            'reservePrivateConversation data'
        );
        const memberUserIds = request.memberUserIds;
        if (memberUserIds.includes(creatorUserId)) {
            throw new Error('reservePrivateConversation memberUserIds must not include the creator');
        }
        const reservation = await reservePrivateRoomCreation({
            creatorUserId,
            memberUserIds,
            name: request.name
        });
        const data = assertReservePrivateConversationDTO({
            roomId: reservation.roomId,
            mlsGroupId: reservation.mlsGroupId,
            reserveOperationId: reservation.reserveOperationId,
            ownerAuthorizationId: reservation.ownerAuthorizationId,
            privateRoomKind: reservation.privateRoomKind,
            roomName: reservation.roomName,
            invitees: reservation.invitees
        });
        await this.sendSuccess(socket, {
            event: 'privateConversationReserved',
            data,
            id: message.id
        });
        return data;
    }
}

export default ReservePrivateConversationHandler;
