import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { createReservedRoomAdmissionAuthorizationChallenges } from '../../privateRoomMembership/roomReservation.js';
import { assertExactSocketData } from '../roomDtoValidation.js';

const CREATE_RESERVED_ROOM_ADMISSION_CHALLENGES_FIELDS = Object.freeze([
    'roomId',
    'reserveOperationId',
    'ownerDeviceId'
]);
const RESERVED_ROOM_ADMISSION_CHALLENGES_DTO_FIELDS = Object.freeze([
    'roomId',
    'mlsGroupId',
    'reserveOperationId',
    'challenges'
]);
const RESERVED_ROOM_ADMISSION_CHALLENGE_DTO_FIELDS = Object.freeze([
    'targetUserId',
    'targetMembershipGeneration',
    'authorizationId',
    'authorization',
    'canonicalBytes',
    'canonicalHash',
]);

function normalizeRequiredText(value, label) {
    const normalized = (value ?? '');
    if (!normalized) {
        throw new Error(`${label} is required`);
    }
    return normalized;
}

function normalizePositiveInteger(value, label) {
    const normalized = Number(value);
    if (!Number.isSafeInteger(normalized) || normalized <= 0) {
        throw new Error(`${label} must be a positive safe integer`);
    }
    return normalized;
}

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

function assertReservedRoomAdmissionChallengeDTO(challenge, label) {
    assertExactObject(challenge, label, RESERVED_ROOM_ADMISSION_CHALLENGE_DTO_FIELDS);
    normalizeRequiredText(challenge.targetUserId, `${label}.targetUserId`);
    normalizePositiveInteger(challenge.targetMembershipGeneration, `${label}.targetMembershipGeneration`);
    normalizeRequiredText(challenge.authorizationId, `${label}.authorizationId`);
    if (!challenge.authorization || typeof challenge.authorization !== 'object' || Array.isArray(challenge.authorization)) {
        throw new Error(`${label}.authorization must be an object`);
    }
    normalizeRequiredText(challenge.canonicalBytes, `${label}.canonicalBytes`);
    normalizeRequiredText(challenge.canonicalHash, `${label}.canonicalHash`);
    return challenge;
}

function assertReservedRoomAdmissionChallengesDTO(data, label = 'ReservedRoomAdmissionChallengesDTO') {
    assertExactObject(data, label, RESERVED_ROOM_ADMISSION_CHALLENGES_DTO_FIELDS);
    normalizeRequiredText(data.roomId, `${label}.roomId`);
    normalizeRequiredText(data.mlsGroupId, `${label}.mlsGroupId`);
    normalizeRequiredText(data.reserveOperationId, `${label}.reserveOperationId`);
    if (!Array.isArray(data.challenges) || data.challenges.length === 0) {
        throw new Error(`${label}.challenges must be a non-empty array`);
    }
    data.challenges.forEach((challenge, index) => {
        assertReservedRoomAdmissionChallengeDTO(challenge, `${label}.challenges[${index}]`);
    });
    return data;
}

export class CreateReservedRoomAdmissionAuthorizationChallengesHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'CreateReservedRoomAdmissionAuthorizationChallengesHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_ROOM_CONTROL;
        this.requiredPermissions = [];
        this.requireAuth = true;
        this.auditLog = true;
    }

    getMetadata() {
        return {
            event: 'createReservedRoomAdmissionAuthorizationChallenges',
            category: 'room',
            description: 'Create canonical room-admission authorization challenges for reserved private-room members',
            requiresAuth: true
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(
            message,
            'createReservedRoomAdmissionAuthorizationChallenges',
            CREATE_RESERVED_ROOM_ADMISSION_CHALLENGES_FIELDS
        );
        normalizeRequiredText(data.roomId, 'createReservedRoomAdmissionAuthorizationChallenges data.roomId');
        normalizeRequiredText(data.reserveOperationId, 'createReservedRoomAdmissionAuthorizationChallenges data.reserveOperationId');
        normalizeRequiredText(data.ownerDeviceId, 'createReservedRoomAdmissionAuthorizationChallenges data.ownerDeviceId');
    }

    async execute(socket, message, context) {
        const ownerUserId = normalizeRequiredText(context.user?.id, 'authenticated user id');
        const roomId = normalizeRequiredText(message.data.roomId, 'createReservedRoomAdmissionAuthorizationChallenges data.roomId');
        const reserveOperationId = normalizeRequiredText(message.data.reserveOperationId, 'createReservedRoomAdmissionAuthorizationChallenges data.reserveOperationId');
        const ownerDeviceId = normalizeRequiredText(message.data.ownerDeviceId, 'createReservedRoomAdmissionAuthorizationChallenges data.ownerDeviceId');
        const challengeSet = await createReservedRoomAdmissionAuthorizationChallenges({
            roomId,
            reserveOperationId,
            ownerUserId,
            ownerDeviceId
        });
        const data = assertReservedRoomAdmissionChallengesDTO(challengeSet);
        await this.sendSuccess(socket, {
            event: 'reservedRoomAdmissionAuthorizationChallengesCreated',
            data,
            id: message.id
        });
        return data;
    }
}

export default CreateReservedRoomAdmissionAuthorizationChallengesHandler;
