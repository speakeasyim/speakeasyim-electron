import {
    ROOM_ADMISSION_AUTHORIZATION_EVIDENCE_FIELDS,
    ROOM_ADMISSION_AUTHORIZATION_FIELDS,
    ROOM_ADMISSION_OWNER_AUTHORITY_CHAIN_ENTRY_FIELDS
} from '../../../shared/e2eeDeliveryContract.mjs';
import { createRoomMlsError } from './errors.js';
import {
    requireArray, requireExactObject, requireInteger, requirePlainObject, requireString
} from './wireValidation.js';

const OWNER_AUTHORITY_ANCHOR_FIELDS = Object.freeze([
    'ownerUserId',
    'ownerRootPublicKey',
    'ownerRootGeneration',
    'ownerMembershipGeneration',
    'ownerRoleEpoch',
    'transitionHash'
]);
const OWNER_AUTHORITY_HEAD_FIELDS = Object.freeze([
    'ownerUserId',
    'ownerMembershipGeneration',
    'ownerRoleEpoch',
    'transitionHash'
]);

function requirePositiveInteger(value, fieldName) {
    const normalized = requireInteger(value, fieldName);
    if (normalized < 1) {
        throw createRoomMlsError(`${fieldName} must be a positive integer`);
    }
    return normalized;
}

export async function verifyRoomAdmissionAuthorizationEvidence({
    worker,
    evidence,
    identityAuthority,
    ownerAuthorityAnchor,
    expectedOwnerAuthorityHead,
    expectedRootPublicKey = null,
    expectedRoomId,
    expectedMlsGroupId,
    expectedAuthorizationId,
    expectedTargetUserId,
    expectedTargetMembershipGeneration = null,
    expectedAuthorizationHash = null,
}) {
    if (typeof worker?.canonicalizeRoomAdmissionAuthorization !== 'function') {
        throw createRoomMlsError('E2EE MLS worker canonicalizeRoomAdmissionAuthorization is unavailable');
    }
    if (typeof worker?.verifyRoomAdmissionAuthorization !== 'function') {
        throw createRoomMlsError('E2EE MLS worker verifyRoomAdmissionAuthorization is unavailable');
    }
    requireExactObject(
        evidence,
        ROOM_ADMISSION_AUTHORIZATION_EVIDENCE_FIELDS,
        'roomAdmissionAuthorization'
    );
    const authorizationId = requireString(evidence.authorizationId, 'roomAdmissionAuthorization.authorizationId');
    const authorization = requirePlainObject(
        evidence.authorization,
        'roomAdmissionAuthorization.authorization'
    );
    requireExactObject(
        authorization,
        ROOM_ADMISSION_AUTHORIZATION_FIELDS,
        'roomAdmissionAuthorization.authorization'
    );
    const targetMembershipGeneration = requirePositiveInteger(
        authorization.targetMembershipGeneration,
        'roomAdmissionAuthorization.authorization.targetMembershipGeneration'
    );
    for (const fieldName of [
        'authorizingDeviceTrustEpoch',
        'authorizingOwnerMembershipGeneration',
        'authorizingOwnerRoleEpoch'
    ]) {
        requirePositiveInteger(
            authorization[fieldName],
            `roomAdmissionAuthorization.authorization.${fieldName}`
        );
    }
    if (
        authorization.protocol !== 'speakeasy-e2ee-v1'
        || authorization.authorizationKind !== 'private_room_admission_v1'
        || authorization.authorizationId !== authorizationId
        || authorizationId !== requireString(expectedAuthorizationId, 'expectedAuthorizationId')
        || authorization.roomId !== requireString(expectedRoomId, 'expectedRoomId')
        || authorization.mlsGroupId !== requireString(expectedMlsGroupId, 'expectedMlsGroupId')
        || authorization.targetUserId !== requireString(expectedTargetUserId, 'expectedTargetUserId')
        || (expectedTargetMembershipGeneration !== null
            && targetMembershipGeneration !== requirePositiveInteger(
                expectedTargetMembershipGeneration,
                'expectedTargetMembershipGeneration'
            ))
    ) {
        throw createRoomMlsError('room admission authorization does not match the expected admission');
    }
    for (const fieldName of [
        'authorizingOwnerUserId',
        'authorizingOwnerDeviceId',
        'authorizingDevicePublicKey',
        'authorizedAt'
    ]) {
        requireString(
            authorization[fieldName],
            `roomAdmissionAuthorization.authorization.${fieldName}`
        );
    }
    const canonicalBytes = requireString(
        evidence.canonicalBytes,
        'roomAdmissionAuthorization.canonicalBytes'
    );
    const canonicalHash = requireString(
        evidence.canonicalHash,
        'roomAdmissionAuthorization.canonicalHash'
    );
    if (
        expectedAuthorizationHash !== null
        && canonicalHash !== requireString(expectedAuthorizationHash, 'expectedAuthorizationHash')
    ) {
        throw createRoomMlsError('room admission authorization hash does not match authenticated data');
    }
    const locallyCanonical = await worker.canonicalizeRoomAdmissionAuthorization({ authorization });
    if (
        requireString(locallyCanonical?.canonicalBytes, 'roomAdmissionAuthorization.localCanonicalBytes') !== canonicalBytes
        || requireString(locallyCanonical?.canonicalHash, 'roomAdmissionAuthorization.localCanonicalHash') !== canonicalHash
    ) {
        throw createRoomMlsError('room admission authorization canonical bytes/hash do not match its payload');
    }
    const signerCertificateChain = requireArray(
        evidence.signerCertificateChain,
        'roomAdmissionAuthorization.signerCertificateChain'
    ).map((entry, index) => requirePlainObject(
        entry,
        `roomAdmissionAuthorization.signerCertificateChain[${index}]`
    ));
    if (signerCertificateChain.length === 0) {
        throw createRoomMlsError('room admission authorization signer certificate chain is missing');
    }
    const ownerAuthorityChain = requireArray(
        evidence.ownerAuthorityChain,
        'roomAdmissionAuthorization.ownerAuthorityChain'
    ).map((entry, index) => {
        const fieldName = `roomAdmissionAuthorization.ownerAuthorityChain[${index}]`;
        requireExactObject(entry, ROOM_ADMISSION_OWNER_AUTHORITY_CHAIN_ENTRY_FIELDS, fieldName);
        requirePlainObject(entry.transition, `${fieldName}.transition`);
        requireString(entry.canonicalBytes, `${fieldName}.canonicalBytes`);
        requireString(entry.transitionHash, `${fieldName}.transitionHash`);
        requireString(entry.signature, `${fieldName}.signature`);
        const transitionSignerCertificateChain = requireArray(
            entry.signerCertificateChain,
            `${fieldName}.signerCertificateChain`
        );
        if (transitionSignerCertificateChain.length === 0) {
            throw createRoomMlsError(`${fieldName}.signerCertificateChain is missing`);
        }
        transitionSignerCertificateChain.forEach((certificate, certificateIndex) => {
            requirePlainObject(certificate, `${fieldName}.signerCertificateChain[${certificateIndex}]`);
        });
        return entry;
    });
    const normalizedIdentityAuthority = requirePlainObject(
        identityAuthority,
        'roomAdmissionAuthorization.identityAuthority'
    );
    requireExactObject(
        ownerAuthorityAnchor,
        OWNER_AUTHORITY_ANCHOR_FIELDS,
        'roomAdmissionAuthorization.ownerAuthorityAnchor'
    );
    requireExactObject(
        expectedOwnerAuthorityHead,
        OWNER_AUTHORITY_HEAD_FIELDS,
        'roomAdmissionAuthorization.expectedOwnerAuthorityHead'
    );
    const verified = await worker.verifyRoomAdmissionAuthorization({
        authorization,
        signature: requireString(evidence.signature, 'roomAdmissionAuthorization.signature'),
        signerCertificateChain,
        ownerAuthorityChain,
        ownerAuthorityAnchor,
        expectedOwnerAuthorityHead,
        expectedRootPublicKey,
        revokedCertificates: requireArray(
            normalizedIdentityAuthority.revokedCertificates,
            'roomAdmissionAuthorization.revokedCertificates'
        ),
        revokedDeviceIds: requireArray(
            normalizedIdentityAuthority.revokedDeviceIds,
            'roomAdmissionAuthorization.revokedDeviceIds'
        )
    });
    if (verified?.verified !== true || verified.canonicalHash !== canonicalHash) {
        throw createRoomMlsError('room admission authorization signature or owner authority chain verification failed');
    }
    return Object.freeze({
        authorizationId,
        canonicalHash,
        targetUserId: authorization.targetUserId,
        targetMembershipGeneration
    });
}
