import {
    ACTIVE_ROOM_MLS_MEMBER_FIELDS, DEVICE_CREDENTIAL_FIELDS, GENESIS_CREATOR_DEVICE_FIELDS, GROUP_CONTEXT_FIELDS,
    IDENTITY_AUTHORITY_DEVICE_FIELDS, IDENTITY_AUTHORITY_FIELDS, PREPARED_CONTEXT_FIELDS,
    PREPARED_CONTEXT_USER_DEVICE_FIELDS, PREPARED_CONTEXT_USER_FIELDS
} from '../wireContracts.js';
import {
    requireArray, requireBoolean, requireExactObject, requireInteger,
    requireNullableString, requirePlainObject, requireString
} from '../wireValidation.js';

export const MLS_IDENTITY_AUTHORITY_TRUST_STATES = new Set([
    'trusted',
    'replacement_pending',
    'revocation_pending',
    'revoked'
]);

export function normalizeGroupContext(groupContext, expected, fieldName = 'groupContext') {
    requireExactObject(groupContext, GROUP_CONTEXT_FIELDS, fieldName);
    const normalized = Object.freeze({
        extensionVersion: requireString(groupContext.extensionVersion, `${fieldName}.extensionVersion`),
        serverProfileId: requireString(groupContext.serverProfileId, `${fieldName}.serverProfileId`),
        roomId: requireString(groupContext.roomId, `${fieldName}.roomId`),
        mlsGroupId: requireString(groupContext.mlsGroupId, `${fieldName}.mlsGroupId`),
        conversationType: requireString(groupContext.conversationType, `${fieldName}.conversationType`),
        admissionAuthorizationRequired: requireBoolean(
            groupContext.admissionAuthorizationRequired,
            `${fieldName}.admissionAuthorizationRequired`
        ),
        historyTransferEnabled: requireBoolean(groupContext.historyTransferEnabled, `${fieldName}.historyTransferEnabled`)
    });
    for (const [key, value] of Object.entries(expected)) {
        if (normalized[key] !== value) {
            throw new Error(`[MLSGroupManager] ${fieldName}.${key} does not match`);
        }
    }
    return normalized;
}

export function normalizeDeviceCredential(credential, fieldName) {
    requireExactObject(credential, DEVICE_CREDENTIAL_FIELDS, fieldName);
    return Object.freeze({
        credentialVersion: requireString(credential.credentialVersion, `${fieldName}.credentialVersion`),
        serverProfileId: requireString(credential.serverProfileId, `${fieldName}.serverProfileId`),
        userId: requireString(credential.userId, `${fieldName}.userId`),
        userIdentityPublicKey: requireString(credential.userIdentityPublicKey, `${fieldName}.userIdentityPublicKey`),
        userIdentityGeneration: requireInteger(credential.userIdentityGeneration, `${fieldName}.userIdentityGeneration`),
        deviceId: requireString(credential.deviceId, `${fieldName}.deviceId`),
        deviceIdentityPublicKey: requireString(credential.deviceIdentityPublicKey, `${fieldName}.deviceIdentityPublicKey`),
        deviceLabel: requireString(credential.deviceLabel, `${fieldName}.deviceLabel`),
        createdAt: requireString(credential.createdAt, `${fieldName}.createdAt`),
        issuerCertificateChain: Object.freeze(requireArray(credential.issuerCertificateChain, `${fieldName}.issuerCertificateChain`)
            .map((entry, index) => Object.freeze({ ...requirePlainObject(entry, `${fieldName}.issuerCertificateChain[${index}]`) }))),
        deviceSignatureByUserIdentityKey: requireString(
            credential.deviceSignatureByUserIdentityKey,
            `${fieldName}.deviceSignatureByUserIdentityKey`
        )
    });
}

export function normalizeGenesisCreatorDevice(device, serverProfileId, fieldName) {
    if (device === null) {
        return null;
    }
    requireExactObject(device, GENESIS_CREATOR_DEVICE_FIELDS, fieldName);
    const credential = normalizeDeviceCredential(device.credential, `${fieldName}.credential`);
    const normalizedDevice = Object.freeze({
        userId: requireString(device.userId, `${fieldName}.userId`),
        deviceId: requireString(device.deviceId, `${fieldName}.deviceId`),
        credential,
        deviceSigningPublicKey: requireString(device.deviceSigningPublicKey, `${fieldName}.deviceSigningPublicKey`),
        userIdentityPublicKey: requireString(device.userIdentityPublicKey, `${fieldName}.userIdentityPublicKey`),
        userIdentityGeneration: requireInteger(device.userIdentityGeneration, `${fieldName}.userIdentityGeneration`),
        trustState: requireString(device.trustState, `${fieldName}.trustState`),
        continuityCredentials: Object.freeze(requireArray(
            device.continuityCredentials,
            `${fieldName}.continuityCredentials`
        ).map((entry, index) => normalizeDeviceCredential(
            entry,
            `${fieldName}.continuityCredentials[${index}]`
        )))
    });
    if (!MLS_IDENTITY_AUTHORITY_TRUST_STATES.has(normalizedDevice.trustState) && normalizedDevice.trustState !== 'retired') {
        throw new Error(`[MLSGroupManager] ${fieldName}.trustState is not supported`);
    }
    if (credential.serverProfileId !== serverProfileId) {
        throw new Error(`[MLSGroupManager] ${fieldName}.credential.serverProfileId does not match`);
    }
    for (const key of ['userId', 'deviceId', 'userIdentityPublicKey', 'userIdentityGeneration']) {
        if (credential[key] !== normalizedDevice[key]) {
            throw new Error(`[MLSGroupManager] ${fieldName}.credential.${key} does not match`);
        }
    }
    if (credential.deviceIdentityPublicKey !== normalizedDevice.deviceSigningPublicKey) {
        throw new Error(`[MLSGroupManager] ${fieldName}.credential.deviceIdentityPublicKey does not match`);
    }
    const generations = new Set();
    for (const [index, continuityCredential] of normalizedDevice.continuityCredentials.entries()) {
        if (continuityCredential.serverProfileId !== serverProfileId || continuityCredential.userId !== normalizedDevice.userId) {
            throw new Error(`[MLSGroupManager] ${fieldName}.continuityCredentials[${index}] does not match creator identity`);
        }
        if (generations.has(continuityCredential.userIdentityGeneration)) {
            throw new Error(`[MLSGroupManager] ${fieldName}.continuityCredentials contains a duplicate root generation`);
        }
        generations.add(continuityCredential.userIdentityGeneration);
    }
    if (!generations.has(normalizedDevice.userIdentityGeneration)) {
        throw new Error(`[MLSGroupManager] ${fieldName}.continuityCredentials omits the genesis root generation`);
    }
    return normalizedDevice;
}

export function normalizeIdentityAuthority(identityAuthority, { serverProfileId, roomId }, fieldName = 'preparedContext.identityAuthority') {
    requireExactObject(identityAuthority, IDENTITY_AUTHORITY_FIELDS, fieldName);
    if (!Array.isArray(identityAuthority.devices)) {
        throw new Error(`[MLSGroupManager] ${fieldName}.devices must be an array`);
    }
    const normalized = Object.freeze({
        serverProfileId: requireString(identityAuthority.serverProfileId, `${fieldName}.serverProfileId`),
        roomId: requireString(identityAuthority.roomId, `${fieldName}.roomId`),
        revokedCertificates: Object.freeze(requireArray(identityAuthority.revokedCertificates, `${fieldName}.revokedCertificates`).map((entry) => {
            requireExactObject(entry, ['certificateHash', 'revokedAt'], 'revoked certificate');
            const certificateHash = requireString(entry.certificateHash, 'certificateHash');
            const revokedAt = requireString(entry.revokedAt, 'revokedAt');
            if (!/^[A-Za-z0-9_-]{43}$/.test(certificateHash) || !Number.isFinite(Date.parse(revokedAt)) || new Date(revokedAt).toISOString() !== revokedAt) throw new Error('Invalid revoked certificate');
            return Object.freeze({ certificateHash, revokedAt });
        })),
        revokedDeviceIds: Object.freeze(requireArray(identityAuthority.revokedDeviceIds, `${fieldName}.revokedDeviceIds`)
            .map((deviceId, index) => requireString(deviceId, `${fieldName}.revokedDeviceIds[${index}]`))),
        devices: Object.freeze(identityAuthority.devices.map((device, index) => {
            const deviceField = `${fieldName}.devices[${index}]`;
            requireExactObject(device, IDENTITY_AUTHORITY_DEVICE_FIELDS, deviceField);
            const credential = normalizeDeviceCredential(device.credential, `${deviceField}.credential`);
            const normalizedDevice = Object.freeze({
                userId: requireString(device.userId, `${deviceField}.userId`),
                deviceId: requireString(device.deviceId, `${deviceField}.deviceId`),
                credential,
                deviceSigningPublicKey: requireString(device.deviceSigningPublicKey, `${deviceField}.deviceSigningPublicKey`),
                userIdentityPublicKey: requireString(device.userIdentityPublicKey, `${deviceField}.userIdentityPublicKey`),
                userIdentityGeneration: requireInteger(device.userIdentityGeneration, `${deviceField}.userIdentityGeneration`),
                trustState: requireString(device.trustState, `${deviceField}.trustState`)
            });
            if (!MLS_IDENTITY_AUTHORITY_TRUST_STATES.has(normalizedDevice.trustState)) {
                throw new Error(`[MLSGroupManager] ${deviceField}.trustState is not supported`);
            }
            if (credential.serverProfileId !== serverProfileId) {
                throw new Error(`[MLSGroupManager] ${deviceField}.credential.serverProfileId does not match identity authority`);
            }
            for (const key of ['userId', 'deviceId', 'userIdentityPublicKey', 'userIdentityGeneration']) {
                if (credential[key] !== normalizedDevice[key]) {
                    throw new Error(`[MLSGroupManager] ${deviceField}.credential.${key} does not match`);
                }
            }
            if (credential.deviceIdentityPublicKey !== normalizedDevice.deviceSigningPublicKey) {
                throw new Error(`[MLSGroupManager] ${deviceField}.credential.deviceIdentityPublicKey does not match`);
            }
            return normalizedDevice;
        }))
    });
    if (normalized.serverProfileId !== serverProfileId || normalized.roomId !== roomId) {
        throw new Error(`[MLSGroupManager] ${fieldName} does not match room identity`);
    }
    return normalized;
}




export function normalizeGroup(group) {
    if (group === null) {
        return null;
    }
    requireExactObject(group, [
        'roomId',
        'mlsGroupId',
        'serverProfileId',
        'ciphersuite',
        'mlsProtocolVersion',
        'groupContext',
        'epoch',
        'latestSequence',
        'historyTransferEnabled',
        'externalJoinEpoch',
        'createdByDeviceId',
        'createdAt',
        'updatedAt'
    ], 'group');
    const roomId = requireString(group.roomId, 'group.roomId');
    const mlsGroupId = requireString(group.mlsGroupId, 'group.mlsGroupId');
    const serverProfileId = requireString(group.serverProfileId, 'group.serverProfileId');
    return Object.freeze({
        roomId,
        mlsGroupId,
        serverProfileId,
        ciphersuite: requireString(group.ciphersuite, 'group.ciphersuite'),
        mlsProtocolVersion: requireString(group.mlsProtocolVersion, 'group.mlsProtocolVersion'),
        groupContext: normalizeGroupContext(group.groupContext, {
            serverProfileId,
            roomId,
            mlsGroupId
        }, 'group.groupContext'),
        epoch: requireInteger(group.epoch, 'group.epoch'),
        latestSequence: requireInteger(group.latestSequence, 'group.latestSequence'),
        historyTransferEnabled: requireBoolean(group.historyTransferEnabled, 'group.historyTransferEnabled'),
        externalJoinEpoch: requireInteger(group.externalJoinEpoch, 'group.externalJoinEpoch'),
        createdByDeviceId: requireString(group.createdByDeviceId, 'group.createdByDeviceId'),
        createdAt: requireString(group.createdAt, 'group.createdAt'),
        updatedAt: requireString(group.updatedAt, 'group.updatedAt')
    });
}

export function normalizeExternalJoinInfo(externalJoinInfo) {
    if (externalJoinInfo === null) {
        return null;
    }
    requireExactObject(externalJoinInfo, [
        'externalJoinId',
        'roomId',
        'mlsGroupId',
        'epoch',
        'groupInfo',
        'ratchetTree',
        'createdByDeviceId',
        'createdAt'
    ], 'externalJoinInfo');
    return Object.freeze({
        externalJoinId: requireString(externalJoinInfo.externalJoinId, 'externalJoinInfo.externalJoinId'),
        roomId: requireString(externalJoinInfo.roomId, 'externalJoinInfo.roomId'),
        mlsGroupId: requireString(externalJoinInfo.mlsGroupId, 'externalJoinInfo.mlsGroupId'),
        epoch: requireInteger(externalJoinInfo.epoch, 'externalJoinInfo.epoch'),
        groupInfo: requireString(externalJoinInfo.groupInfo, 'externalJoinInfo.groupInfo'),
        ratchetTree: requireNullableString(externalJoinInfo.ratchetTree, 'externalJoinInfo.ratchetTree'),
        createdByDeviceId: requireString(externalJoinInfo.createdByDeviceId, 'externalJoinInfo.createdByDeviceId'),
        createdAt: requireString(externalJoinInfo.createdAt, 'externalJoinInfo.createdAt')
    });
}

export function normalizePreparedContext(preparedContext) {
    if (preparedContext === null) {
        return null;
    }
    requireExactObject(preparedContext, PREPARED_CONTEXT_FIELDS, 'preparedContext');
    const groupContext = normalizeGroupContext(preparedContext.groupContext, {}, 'preparedContext.groupContext');
    if (!Array.isArray(preparedContext.users)) {
        throw new Error('[MLSGroupManager] preparedContext.users must be an array');
    }
    return Object.freeze({
        groupContext,
        identityAuthority: normalizeIdentityAuthority(
            preparedContext.identityAuthority,
            {
                serverProfileId: groupContext.serverProfileId,
                roomId: groupContext.roomId
            }
        ),
        users: Object.freeze(preparedContext.users.map((user, userIndex) => {
            const userField = `preparedContext.users[${userIndex}]`;
            requireExactObject(user, PREPARED_CONTEXT_USER_FIELDS, userField);
            if (!Array.isArray(user.devices)) {
                throw new Error(`[MLSGroupManager] ${userField}.devices must be an array`);
            }
            return Object.freeze({
                userId: requireString(user.userId, `${userField}.userId`),
                userIdentityPublicKey: requireString(user.userIdentityPublicKey, `${userField}.userIdentityPublicKey`),
                devices: Object.freeze(user.devices.map((device, deviceIndex) => {
                    const deviceField = `${userField}.devices[${deviceIndex}]`;
                    requireExactObject(device, PREPARED_CONTEXT_USER_DEVICE_FIELDS, deviceField);
                    return Object.freeze({
                        deviceId: requireString(device.deviceId, `${deviceField}.deviceId`),
                        credential: normalizeDeviceCredential(device.credential, `${deviceField}.credential`)
                    });
                }))
            });
        }))
    });
}

export function normalizeReplayPreparedContext(preparedContext, fieldName = 'replayPreparedContext') {
    requirePlainObject(preparedContext, fieldName);
    if (Object.prototype.hasOwnProperty.call(preparedContext, 'users')) {
        return normalizePreparedContext(preparedContext);
    }

    requireExactObject(preparedContext, ['groupContext', 'identityAuthority'], fieldName);
    const groupContext = normalizeGroupContext(preparedContext.groupContext, {}, `${fieldName}.groupContext`);
    return Object.freeze({
        groupContext,
        identityAuthority: normalizeIdentityAuthority(
            preparedContext.identityAuthority,
            {
                serverProfileId: groupContext.serverProfileId,
                roomId: groupContext.roomId
            },
            `${fieldName}.identityAuthority`
        )
    });
}


export function normalizeRequesterMembership(requesterMembership) {
    if (requesterMembership === null) {
        return null;
    }
    requireExactObject(requesterMembership, [
        'memberState',
        'mlsGroupId',
        'leafIndex',
        'addedEpoch'
    ], 'requesterMembership');
    const memberState = requireString(requesterMembership.memberState, 'requesterMembership.memberState');
    if (memberState !== 'active') {
        throw new Error('[MLSGroupManager] requesterMembership.memberState must be active');
    }
    return Object.freeze({
        memberState,
        mlsGroupId: requireString(requesterMembership.mlsGroupId, 'requesterMembership.mlsGroupId'),
        leafIndex: requireInteger(requesterMembership.leafIndex, 'requesterMembership.leafIndex'),
        addedEpoch: requireInteger(requesterMembership.addedEpoch, 'requesterMembership.addedEpoch')
    });
}

export function normalizeActiveRoomMlsMember(member, index) {
    const fieldName = `activeMembers[${index}]`;
    requireExactObject(member, ACTIVE_ROOM_MLS_MEMBER_FIELDS, fieldName);
    return Object.freeze({
        userId: requireString(member.userId, `${fieldName}.userId`),
        deviceId: requireString(member.deviceId, `${fieldName}.deviceId`),
        leafIndex: requireInteger(member.leafIndex, `${fieldName}.leafIndex`),
        identityRootPublicKey: requireString(member.identityRootPublicKey, `${fieldName}.identityRootPublicKey`),
        identityRootGeneration: requireInteger(member.identityRootGeneration, `${fieldName}.identityRootGeneration`)
    });
}

export function normalizeActiveRoomMlsMembers(activeMembers) {
    if (!Array.isArray(activeMembers)) {
        throw new Error('[MLSGroupManager] activeMembers must be an array');
    }
    const normalized = activeMembers.map((member, index) => normalizeActiveRoomMlsMember(member, index));
    const seenLeafIndexes = new Set();
    const seenDevices = new Set();
    let previousLeafIndex = -1;
    for (const member of normalized) {
        if (member.leafIndex <= previousLeafIndex) {
            throw new Error('[MLSGroupManager] activeMembers must be sorted by leafIndex');
        }
        previousLeafIndex = member.leafIndex;
        if (seenLeafIndexes.has(member.leafIndex)) {
            throw new Error('[MLSGroupManager] activeMembers leafIndex values must be unique');
        }
        if (seenDevices.has(member.deviceId)) {
            throw new Error('[MLSGroupManager] activeMembers deviceId values must be unique');
        }
        seenLeafIndexes.add(member.leafIndex);
        seenDevices.add(member.deviceId);
    }
    return Object.freeze(normalized);
}

export function normalizeLocalRoomMlsMember(member, fieldName) {
    requireExactObject(member, ['userId', 'deviceId', 'leafIndex'], fieldName);
    return Object.freeze({
        userId: requireString(member.userId, `${fieldName}.userId`),
        deviceId: requireString(member.deviceId, `${fieldName}.deviceId`),
        leafIndex: requireInteger(member.leafIndex, `${fieldName}.leafIndex`)
    });
}

export function normalizeLocalRoomMlsMembers(members, fieldName) {
    if (!Array.isArray(members)) {
        throw new Error(`[MLSGroupManager] ${fieldName} must be an array`);
    }
    return Object.freeze(members
        .map((member, index) => normalizeLocalRoomMlsMember(member, `${fieldName}[${index}]`))
        .sort((left, right) => left.leafIndex - right.leafIndex));
}

// Validate the group state before publishing it.
export function rosterSignature(members) {
    return JSON.stringify(members.map((member) => [member.leafIndex, member.userId, member.deviceId]));
}

export function activeMemberRosterProjection(activeMembers) {
    return activeMembers.map((member) => Object.freeze({
        userId: member.userId,
        deviceId: member.deviceId,
        leafIndex: member.leafIndex
    }));
}

export function normalizeLocalGroupContextComparison(value, fieldName) {
    requireExactObject(value, ['deviceId', 'mlsGroupId', 'localEpoch', 'groupInfoEpoch', 'contextMatches', 'externalPubMatches'], fieldName);
    return Object.freeze({
        deviceId: requireString(value.deviceId, `${fieldName}.deviceId`),
        mlsGroupId: requireString(value.mlsGroupId, `${fieldName}.mlsGroupId`),
        localEpoch: requireInteger(value.localEpoch, `${fieldName}.localEpoch`),
        groupInfoEpoch: requireInteger(value.groupInfoEpoch, `${fieldName}.groupInfoEpoch`),
        contextMatches: requireBoolean(value.contextMatches, `${fieldName}.contextMatches`),
        externalPubMatches: requireBoolean(value.externalPubMatches, `${fieldName}.externalPubMatches`)
    });
}
