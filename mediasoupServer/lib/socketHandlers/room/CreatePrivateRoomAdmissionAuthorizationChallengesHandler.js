import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { createPrivateRoomAdmissionAuthorizationChallenges } from '../../privateRoomMembership/roomAdmissionAuthorization.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { normalizePrivateRoomAdmissionTargetUserIds } from '../../../../shared/roomDtoContract.mjs';

const CREATE_PRIVATE_ROOM_ADMISSION_CHALLENGES_FIELDS = Object.freeze([
    'roomId',
    'ownerDeviceId',
    'targetUserIds'
]);
const PRIVATE_ROOM_ADMISSION_CHALLENGES_DTO_FIELDS = Object.freeze([
    'roomId',
    'ownerUserId',
    'ownerDeviceId',
    'challenges'
]);
const PRIVATE_ROOM_ADMISSION_CHALLENGE_DTO_FIELDS = Object.freeze([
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

function assertPrivateRoomAdmissionChallengeDTO(challenge, label) {
    assertExactObject(challenge, label, PRIVATE_ROOM_ADMISSION_CHALLENGE_DTO_FIELDS);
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

function assertPrivateRoomAdmissionChallengesDTO(data, label = 'PrivateRoomAdmissionChallengesDTO') {
    assertExactObject(data, label, PRIVATE_ROOM_ADMISSION_CHALLENGES_DTO_FIELDS);
    normalizeRequiredText(data.roomId, `${label}.roomId`);
    normalizeRequiredText(data.ownerUserId, `${label}.ownerUserId`);
    normalizeRequiredText(data.ownerDeviceId, `${label}.ownerDeviceId`);
    if (!Array.isArray(data.challenges) || data.challenges.length === 0) {
        throw new Error(`${label}.challenges must be a non-empty array`);
    }
    data.challenges.forEach((challenge, index) => {
        assertPrivateRoomAdmissionChallengeDTO(challenge, `${label}.challenges[${index}]`);
    });
    return data;
}

export class CreatePrivateRoomAdmissionAuthorizationChallengesHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'CreatePrivateRoomAdmissionAuthorizationChallengesHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_ROOM_CONTROL;
        this.requiredPermissions = [];
        this.requireAuth = true;
        this.auditLog = true;
    }

    getMetadata() {
        return {
            event: 'createPrivateRoomAdmissionAuthorizationChallenges',
            category: 'room',
            description: 'Create canonical room-admission authorization challenges for a finalized private room',
            requiresAuth: true
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(
            message,
            'createPrivateRoomAdmissionAuthorizationChallenges',
            CREATE_PRIVATE_ROOM_ADMISSION_CHALLENGES_FIELDS
        );
        normalizeRequiredText(data.roomId, 'createPrivateRoomAdmissionAuthorizationChallenges data.roomId');
        normalizeRequiredText(data.ownerDeviceId, 'createPrivateRoomAdmissionAuthorizationChallenges data.ownerDeviceId');
        normalizePrivateRoomAdmissionTargetUserIds(
            data.targetUserIds,
            'createPrivateRoomAdmissionAuthorizationChallenges data.targetUserIds'
        );
    }

    async execute(socket, message, context) {
        const ownerUserId = normalizeRequiredText(context.user?.id, 'authenticated user id');
        const roomId = normalizeRequiredText(message.data.roomId, 'createPrivateRoomAdmissionAuthorizationChallenges data.roomId');
        const ownerDeviceId = normalizeRequiredText(message.data.ownerDeviceId, 'createPrivateRoomAdmissionAuthorizationChallenges data.ownerDeviceId');
        const targetUserIds = normalizePrivateRoomAdmissionTargetUserIds(
            message.data.targetUserIds,
            'createPrivateRoomAdmissionAuthorizationChallenges data.targetUserIds'
        );

        await requireRoomAccess({
            userId: ownerUserId,
            roomId,
            action: 'manage_private_members',
            surface: 'createPrivateRoomAdmissionAuthorizationChallenges'
        });

        const challengeSet = await createPrivateRoomAdmissionAuthorizationChallenges({
            roomId,
            ownerUserId,
            ownerDeviceId,
            targetUserIds
        });
        const data = assertPrivateRoomAdmissionChallengesDTO(challengeSet);
        await this.sendSuccess(socket, {
            event: 'privateRoomAdmissionAuthorizationChallengesCreated',
            data,
            id: message.id
        });
        return data;
    }
}

export default CreatePrivateRoomAdmissionAuthorizationChallengesHandler;
