import { ROOM_OWNER_AUTHORITY_FIELDS, ROOM_OWNER_AUTHORITY_OWNER_FIELDS } from '../../../../shared/e2eeDeliveryContract.mjs';
import { createRoomMlsError } from '../errors.js';
import {
    ROOM_ADMISSION_AUTHORIZATION_EVIDENCE_FIELDS,
    ROOM_ADMISSION_AUTHORIZATION_FIELDS,
    ROOM_ADMISSION_JOIN_PREPARED_FIELDS,
    ROOM_ADMISSION_PENDING_ADD_JOIN_PREPARED_FIELDS,
    ROOM_ADMISSION_OWNER_AUTHORITY_CHAIN_ENTRY_FIELDS
} from '../wireContracts.js';
import { requireArray, requireExactObject, requireInteger, requirePlainObject, requireString } from '../wireValidation.js';
import {
    normalizeExternalJoinInfo,
    normalizeGenesisCreatorDevice,
    normalizeGroup,
    normalizePreparedContext
} from './group.js';

function normalizeSignerCertificateChain(value, fieldName) {
    return Object.freeze(requireArray(value, fieldName)
        .map((entry, index) => Object.freeze({
            ...requirePlainObject(entry, `${fieldName}[${index}]`)
        })));
}

export function normalizeOwnerAuthorityChain(value, fieldName) {
    return Object.freeze(requireArray(value, fieldName).map((entry, index) => {
        const entryFieldName = `${fieldName}[${index}]`;
        requireExactObject(entry, ROOM_ADMISSION_OWNER_AUTHORITY_CHAIN_ENTRY_FIELDS, entryFieldName);
        return Object.freeze({
            transition: Object.freeze({
                ...requirePlainObject(entry.transition, `${entryFieldName}.transition`)
            }),
            canonicalBytes: requireString(entry.canonicalBytes, `${entryFieldName}.canonicalBytes`),
            transitionHash: requireString(entry.transitionHash, `${entryFieldName}.transitionHash`),
            signature: requireString(entry.signature, `${entryFieldName}.signature`),
            signerCertificateChain: normalizeSignerCertificateChain(
                entry.signerCertificateChain,
                `${entryFieldName}.signerCertificateChain`
            )
        });
    }));
}

export function normalizeRoomAdmissionAuthorizationEvidence(
    evidence,
    fieldName = 'room admission authorization'
) {
    requireExactObject(evidence, ROOM_ADMISSION_AUTHORIZATION_EVIDENCE_FIELDS, fieldName);
    const authorizationFieldName = `${fieldName}.authorization`;
    const authorization = requireExactObject(
        evidence.authorization,
        ROOM_ADMISSION_AUTHORIZATION_FIELDS,
        authorizationFieldName
    );
    const normalizedAuthorization = Object.freeze({
        protocol: requireString(authorization.protocol, `${authorizationFieldName}.protocol`),
        authorizationKind: requireString(
            authorization.authorizationKind,
            `${authorizationFieldName}.authorizationKind`
        ),
        authorizationId: requireString(authorization.authorizationId, `${authorizationFieldName}.authorizationId`),
        roomId: requireString(authorization.roomId, `${authorizationFieldName}.roomId`),
        mlsGroupId: requireString(authorization.mlsGroupId, `${authorizationFieldName}.mlsGroupId`),
        targetUserId: requireString(authorization.targetUserId, `${authorizationFieldName}.targetUserId`),
        targetMembershipGeneration: requireInteger(
            authorization.targetMembershipGeneration,
            `${authorizationFieldName}.targetMembershipGeneration`
        ),
        authorizingOwnerUserId: requireString(
            authorization.authorizingOwnerUserId,
            `${authorizationFieldName}.authorizingOwnerUserId`
        ),
        authorizingOwnerDeviceId: requireString(
            authorization.authorizingOwnerDeviceId,
            `${authorizationFieldName}.authorizingOwnerDeviceId`
        ),
        authorizingDevicePublicKey: requireString(
            authorization.authorizingDevicePublicKey,
            `${authorizationFieldName}.authorizingDevicePublicKey`
        ),
        authorizingDeviceTrustEpoch: requireInteger(
            authorization.authorizingDeviceTrustEpoch,
            `${authorizationFieldName}.authorizingDeviceTrustEpoch`
        ),
        authorizingOwnerMembershipGeneration: requireInteger(
            authorization.authorizingOwnerMembershipGeneration,
            `${authorizationFieldName}.authorizingOwnerMembershipGeneration`
        ),
        authorizingOwnerRoleEpoch: requireInteger(
            authorization.authorizingOwnerRoleEpoch,
            `${authorizationFieldName}.authorizingOwnerRoleEpoch`
        ),
        authorizedAt: requireString(authorization.authorizedAt, `${authorizationFieldName}.authorizedAt`)
    });
    if (
        normalizedAuthorization.protocol !== 'speakeasy-e2ee-v1'
        || normalizedAuthorization.authorizationKind !== 'private_room_admission_v1'
    ) {
        throw new Error(`[MLSGroupManager] ${fieldName} protocol/authorizationKind is invalid`);
    }
    const normalized = Object.freeze({
        authorizationId: requireString(evidence.authorizationId, `${fieldName}.authorizationId`),
        authorization: normalizedAuthorization,
        canonicalBytes: requireString(evidence.canonicalBytes, `${fieldName}.canonicalBytes`),
        canonicalHash: requireString(evidence.canonicalHash, `${fieldName}.canonicalHash`),
        signature: requireString(evidence.signature, `${fieldName}.signature`),
        signerCertificateChain: normalizeSignerCertificateChain(
            evidence.signerCertificateChain,
            `${fieldName}.signerCertificateChain`
        ),
        ownerAuthorityChain: normalizeOwnerAuthorityChain(
            evidence.ownerAuthorityChain,
            `${fieldName}.ownerAuthorityChain`
        )
    });
    if (normalized.authorization.authorizationId !== normalized.authorizationId) {
        throw new Error(`[MLSGroupManager] ${fieldName}.authorizationId does not match signed authorization`);
    }
    return normalized;
}

export function normalizePreparedRoomAdmissionAuthorization(data, {
    authorizationId = null,
    fieldName = 'prepared room admission',
    ...unexpectedOptions
} = {}) {
    if (Object.keys(unexpectedOptions).length > 0) {
        throw new Error('[MLSGroupManager] prepared room admission options contain unsupported fields');
    }
    requirePlainObject(data, fieldName);
    const expectedAuthorizationId = authorizationId === null
        ? null
        : requireString(authorizationId, `expected ${fieldName} authorizationId`);
    const preparedContext = normalizePreparedContext(data.preparedContext);
    if (preparedContext === null) {
        throw new Error(`[MLSGroupManager] ${fieldName} requires preparedContext`);
    }
    const admissionAuthorizationRequired = preparedContext.groupContext.admissionAuthorizationRequired;
    const roomAdmissionAuthorization = data.roomAdmissionAuthorization === null
        ? null
        : normalizeRoomAdmissionAuthorizationEvidence(
            data.roomAdmissionAuthorization,
            `${fieldName}.roomAdmissionAuthorization`
        );
    if (admissionAuthorizationRequired && roomAdmissionAuthorization === null) {
        throw new Error(`[MLSGroupManager] ${fieldName} requires authorization evidence`);
    }
    if (!admissionAuthorizationRequired && roomAdmissionAuthorization !== null) {
        throw new Error(`[MLSGroupManager] ${fieldName} must not carry authorization evidence`);
    }
    if (
        expectedAuthorizationId !== null
        && roomAdmissionAuthorization?.authorizationId !== expectedAuthorizationId
    ) {
        throw new Error(`[MLSGroupManager] ${fieldName} authorization id does not match request`);
    }
    const roomId = requireString(data.roomId, `${fieldName}.roomId`);
    const mlsGroupId = requireString(data.mlsGroupId, `${fieldName}.mlsGroupId`);
    if (
        roomAdmissionAuthorization !== null
        && (
            roomAdmissionAuthorization.authorization.roomId !== roomId
            || roomAdmissionAuthorization.authorization.mlsGroupId !== mlsGroupId
        )
    ) {
        throw new Error(`[MLSGroupManager] ${fieldName} authorization does not match prepared room/group`);
    }
    return Object.freeze({
        roomId,
        mlsGroupId,
        preparedContext,
        roomAdmissionAuthorization
    });
}

export function normalizeRoomAdmissionJoinPreparedResponse(data, {
    authorizationId = null,
    joinerDeviceId,
    ...unexpectedOptions
}) {
    if (Object.keys(unexpectedOptions).length > 0) {
        throw new Error('[MLSGroupManager] room admission prepare options contain unsupported fields');
    }
    requireExactObject(data, authorizationId === null
        ? ROOM_ADMISSION_JOIN_PREPARED_FIELDS
        : ROOM_ADMISSION_PENDING_ADD_JOIN_PREPARED_FIELDS, 'room admission external join prepared');
    if (authorizationId !== null && requireString(data.authorizationId, 'roomAdmissionPrepared.authorizationId') !== authorizationId) {
        throw new Error('[MLSGroupManager] room admission prepare authorizationId does not match requested authorization');
    }
    const expectedJoinerDeviceId = requireString(joinerDeviceId, 'expected room admission joinerDeviceId');
    if (
        requireString(data.joinerDeviceId, 'roomAdmissionPrepared.joinerDeviceId')
        !== expectedJoinerDeviceId
    ) {
        throw new Error('[MLSGroupManager] room admission prepare joinerDeviceId does not match local device');
    }
    const {
        roomId,
        mlsGroupId,
        preparedContext,
        roomAdmissionAuthorization
    } = normalizePreparedRoomAdmissionAuthorization(data, {
        authorizationId,
        fieldName: 'roomAdmissionPrepared'
    });
    return Object.freeze({
        serverProfileId: requireString(data.serverProfileId, 'roomAdmissionPrepared.serverProfileId'),
        roomId,
        joinerDeviceId: expectedJoinerDeviceId,
        mlsGroupId,
        groupSequence: requireInteger(data.groupSequence, 'roomAdmissionPrepared.groupSequence'),
        epoch: requireInteger(data.epoch, 'roomAdmissionPrepared.epoch'),
        group: normalizeGroup(data.group),
        externalJoinInfo: normalizeExternalJoinInfo(data.externalJoinInfo),
        preparedContext,
        clientEventId: requireString(data.clientEventId, 'roomAdmissionPrepared.clientEventId'),
        authenticatedData: requireString(data.authenticatedData, 'roomAdmissionPrepared.authenticatedData'),
        roomAdmissionAuthorization,
        genesisCreatorDevice: normalizeGenesisCreatorDevice(
            data.genesisCreatorDevice,
            requireString(data.serverProfileId, 'roomAdmissionPrepared.serverProfileId'),
            'roomAdmissionPrepared.genesisCreatorDevice'
        )
    });
}

export function normalizeRoomOwnerAuthority(data, { roomId, mlsGroupId, scope }) {
    requireExactObject(data, ROOM_OWNER_AUTHORITY_FIELDS, 'roomOwnerAuthority');
    if (data.serverProfileId !== scope.serverProfileId || data.roomId !== roomId
        || data.mlsGroupId !== mlsGroupId || data.requesterDeviceId !== scope.deviceId) {
        throw createRoomMlsError('room owner authority response does not match its request');
    }
    if (data.owner !== null) requireExactObject(data.owner, ROOM_OWNER_AUTHORITY_OWNER_FIELDS, 'roomOwnerAuthority.owner');
    return Object.freeze({
        owner: data.owner === null ? null : Object.freeze({
            userId: requireString(data.owner.userId, 'roomOwnerAuthority.owner.userId'),
            membershipGeneration: requireInteger(data.owner.membershipGeneration, 'roomOwnerAuthority.owner.membershipGeneration'),
            ownerRoleEpoch: requireInteger(data.owner.ownerRoleEpoch, 'roomOwnerAuthority.owner.ownerRoleEpoch')
        }),
        ownerAuthorityChain: normalizeOwnerAuthorityChain(data.ownerAuthorityChain, 'roomOwnerAuthority.ownerAuthorityChain')
    });
}
