import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { requireRoomAccess } from '../../conversationAccessService.js';
import { authorizePrivateRoomMemberAdmission } from '../../privateRoomMembership/roomAdmissionAuthorization.js';
import { broadcastE2eeEventToUser } from '../../e2eeSocketEvents.js';
import { assertExactSocketData } from '../roomDtoValidation.js';
import { assertPrivateRoomAdmissionBatchSize } from '../../../../shared/roomDtoContract.mjs';
import { normalizePendingPrivateRoomInviteDTO } from '../../../../shared/chatDtoContract.mjs';
import Logger from '../../Logger.js';

const logger = new Logger('AddPrivateRoomMemberHandler');

const ADD_PRIVATE_ROOM_MEMBER_FIELDS = Object.freeze([
    'roomId',
    'ownerDeviceId',
    'signedRoomAdmissionAuthorizations'
]);
const SIGNED_ROOM_ADMISSION_AUTHORIZATION_FIELDS = Object.freeze([
    'authorization',
    'signature',
    'signerCertificateChain'
]);
const PRIVATE_ROOM_MEMBER_ADMISSION_AUTHORIZED_FIELDS = Object.freeze([
    'roomId',
    'admissionOperationId',
    'authorizations'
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

function normalizeSignedRoomAdmissionAuthorizations(value) {
    assertPrivateRoomAdmissionBatchSize(
        value,
        'addPrivateRoomMember signedRoomAdmissionAuthorizations'
    );
    return value.map((entry, index) => {
        assertExactObject(
            entry,
            `signedRoomAdmissionAuthorizations[${index}]`,
            SIGNED_ROOM_ADMISSION_AUTHORIZATION_FIELDS
        );
        if (!entry.authorization || typeof entry.authorization !== 'object' || Array.isArray(entry.authorization)) {
            throw new Error(`signedRoomAdmissionAuthorizations[${index}].authorization must be an object`);
        }
        normalizeRequiredText(entry.signature, `signedRoomAdmissionAuthorizations[${index}].signature`);
        if (!Array.isArray(entry.signerCertificateChain) || entry.signerCertificateChain.length === 0) {
            throw new Error(`signedRoomAdmissionAuthorizations[${index}].signerCertificateChain must be a non-empty array`);
        }
        return entry;
    });
}

function inviteDtoFromAuthorization(authorization, stored) {
    const authorizationId = normalizeRequiredText(
        authorization.authorizationId,
        'roomAdmissionAuthorization.authorizationId'
    );
    const targetUserId = normalizeRequiredText(
        authorization.targetUserId,
        'roomAdmissionAuthorization.targetUserId'
    );
    const targetMembershipGeneration = normalizePositiveInteger(
        authorization.targetMembershipGeneration,
        'roomAdmissionAuthorization.targetMembershipGeneration'
    );
    if (
        stored.authorizationId !== authorizationId
        || stored.targetUserId !== targetUserId
        || Number(stored.targetMembershipGeneration) !== targetMembershipGeneration
    ) {
        throw new Error('stored room-admission authorization does not match signed authorization');
    }
    return normalizePendingPrivateRoomInviteDTO({
        authorizationId,
        roomId: stored.roomId,
        targetUserId,
        targetMembershipGeneration,
        authorizingOwnerUserId: normalizeRequiredText(
            authorization.authorizingOwnerUserId,
            'roomAdmissionAuthorization.authorizingOwnerUserId'
        ),
        authorizingOwnerDeviceId: normalizeRequiredText(
            authorization.authorizingOwnerDeviceId,
            'roomAdmissionAuthorization.authorizingOwnerDeviceId'
        ),
        authorizedAt: normalizeRequiredText(
            authorization.authorizedAt,
            'roomAdmissionAuthorization.authorizedAt'
        ),
        status: normalizeRequiredText(stored.status, 'storedRoomAdmissionAuthorization.status')
    }, 'PrivateRoomMemberAdmissionAuthorizedDTO.authorization');
}

function assertPrivateRoomMemberAdmissionAuthorizedDTO(
    data,
    label = 'PrivateRoomMemberAdmissionAuthorizedDTO'
) {
    assertExactObject(data, label, PRIVATE_ROOM_MEMBER_ADMISSION_AUTHORIZED_FIELDS);
    normalizeRequiredText(data.roomId, `${label}.roomId`);
    normalizeRequiredText(data.admissionOperationId, `${label}.admissionOperationId`);
    if (!Array.isArray(data.authorizations) || data.authorizations.length === 0) {
        throw new Error(`${label}.authorizations must be a non-empty array`);
    }
    return data;
}

export class AddPrivateRoomMemberHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'AddPrivateRoomMemberHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_ROOM_CONTROL;
        this.requiredPermissions = [];
        this.requireAuth = true;
        this.auditLog = false;
    }

    getMetadata() {
        return {
            event: 'addPrivateRoomMember',
            category: 'room',
            description: 'Store owner-signed room-admission authorizations for a private room',
            requiresAuth: true
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(message, 'addPrivateRoomMember', ADD_PRIVATE_ROOM_MEMBER_FIELDS);
        normalizeRequiredText(data.roomId, 'addPrivateRoomMember data.roomId');
        normalizeRequiredText(data.ownerDeviceId, 'addPrivateRoomMember data.ownerDeviceId');
        normalizeSignedRoomAdmissionAuthorizations(data.signedRoomAdmissionAuthorizations);
    }

    async execute(socket, message, context) {
        const ownerUserId = normalizeRequiredText(context.user?.id, 'authenticated user id');
        const roomId = normalizeRequiredText(message.data.roomId, 'addPrivateRoomMember data.roomId');
        const ownerDeviceId = normalizeRequiredText(message.data.ownerDeviceId, 'addPrivateRoomMember data.ownerDeviceId');
        const signedRoomAdmissionAuthorizations = normalizeSignedRoomAdmissionAuthorizations(
            message.data.signedRoomAdmissionAuthorizations
        );

        await requireRoomAccess({
            userId: ownerUserId,
            roomId,
            action: 'manage_private_members',
            surface: 'addPrivateRoomMember'
        });

        const addResult = await authorizePrivateRoomMemberAdmission({
            roomId,
            ownerUserId,
            ownerDeviceId,
            signedRoomAdmissionAuthorizations
        });
        const signedByAuthorizationId = new Map(signedRoomAdmissionAuthorizations.map((entry) => [
            normalizeRequiredText(
                entry.authorization.authorizationId,
                'roomAdmissionAuthorization.authorizationId'
            ),
            entry.authorization
        ]));
        const authorizations = addResult.authorizations.map((stored) => {
            const authorization = signedByAuthorizationId.get(stored.authorizationId);
            if (!authorization) {
                throw new Error('stored room-admission authorization was not present in signed request');
            }
            return inviteDtoFromAuthorization(authorization, stored);
        });
        const data = assertPrivateRoomMemberAdmissionAuthorizedDTO({
            roomId: addResult.roomId,
            admissionOperationId: addResult.admissionOperationId,
            authorizations
        });

        await this.sendSuccess(socket, {
            event: 'privateRoomMemberAddAuthorized',
            data,
            id: message.id
        });

        setImmediate(async () => {
            for (const authorization of data.authorizations) {
                try {
                    await broadcastE2eeEventToUser({
                        userId: authorization.targetUserId,
                        event: 'pendingPrivateRoomInviteCreated',
                        data: {
                            invite: authorization
                        }
                    });
                } catch (error) {
                    logger.error('Private room member invitation fanout failed after ACK', {
                        roomId: data.roomId,
                        admissionOperationId: data.admissionOperationId,
                        authorizationId: authorization.authorizationId,
                        targetUserId: authorization.targetUserId,
                        error: error?.message || String(error)
                    });
                }
            }
        });

        return data;
    }
}

export default AddPrivateRoomMemberHandler;
