export {
    E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
    ROOM_ADMISSION_AUTHENTICATED_DATA_FIELDS,
    ROOM_ADMISSION_AUTHORIZATION_EVIDENCE_FIELDS,
    ROOM_ADMISSION_AUTHORIZATION_FIELDS,
    ROOM_ADMISSION_JOIN_PREPARED_FIELDS,
    ROOM_ADMISSION_PENDING_ADD_JOIN_PREPARED_FIELDS,
    ROOM_ADMISSION_OWNER_AUTHORITY_CHAIN_ENTRY_FIELDS,
    ROOM_MLS_STATE_PAGE_FIELDS,
    ROOM_MLS_STATE_ROSTER_PAGE_FIELDS
} from '../../../shared/e2eeDeliveryContract.mjs';

export const RESPONSE_EVENTS = Object.freeze({
    state: 'e2eeRoomConversationMlsState',
    createPrepared: 'e2eeRoomConversationMlsCreatePrepared',
    created: 'e2eeRoomConversationMlsCreated',
    joinPrepared: 'e2eeRoomConversationExternalJoinPrepared',
    pendingAddJoinPrepared: 'e2eeRoomConversationPendingAddExternalJoinPrepared',
    pendingAddJoinCommitted: 'e2eeRoomConversationPendingAddExternalJoinCommitted',
    memberRemovePrepared: 'e2eeRoomConversationMemberRemovePrepared',
    memberRemoved: 'e2eeRoomConversationMemberRemoved',
    deviceRemovePrepared: 'e2eeRoomConversationDeviceRemovePrepared',
    deviceRemoved: 'e2eeRoomConversationDeviceRemoved',
    selfUpdatePrepared: 'e2eeRoomConversationSelfUpdatePrepared',
    selfUpdated: 'e2eeRoomConversationSelfUpdated',
    memberSelfRemovePrepared: 'e2eeRoomConversationMemberSelfRemovePrepared',
    memberSelfRemoveUploaded: 'e2eeRoomConversationMemberSelfRemoveUploaded',
    memberSelfRemoveDrainPrepared: 'e2eeRoomConversationMemberSelfRemoveDrainPrepared',
    memberSelfRemoveDrained: 'e2eeRoomConversationMemberSelfRemoveDrained',
    joinCommitted: 'e2eeRoomConversationExternalJoinCommitted',
    replacementJoinPrepared: 'e2eeIdentityReplacementRoomJoinPrepared',
    replacementJoinCommitted: 'e2eeIdentityReplacementRoomJoinCommitted',
    replacementNoticeStored: 'e2eeIdentityReplacementRoomNoticeStored',
    replacementRemovePrepared: 'e2eeIdentityReplacementRoomRemovePrepared',
    replacementRemoveCommitted: 'e2eeIdentityReplacementRoomRemoveCommitted',
    replacementMlsState: 'e2eeIdentityReplacementRoomMlsState',
    joinInfoPublished: 'e2eeRoomConversationExternalJoinInfoPublished',
    catchUpPage: 'e2eeEncryptedRoomCatchUpPage',
    roomOwnerAuthority: 'e2eeRoomOwnerAuthority',
    protocolControlEventStored: 'e2eeEncryptedRoomProtocolControlEventStored'
});

export function compareCanonicalStrings(left, right) {
    const normalizedLeft = String(left);
    const normalizedRight = String(right);
    if (normalizedLeft === normalizedRight) {
        return 0;
    }
    return normalizedLeft < normalizedRight ? -1 : 1;
}

export function compareAuthorityDevices(left, right) {
    const userComparison = compareCanonicalStrings(left.userId, right.userId);
    return userComparison === 0
        ? compareCanonicalStrings(left.deviceId, right.deviceId)
        : userComparison;
}

export const CREATE_PREPARED_FIELDS = Object.freeze([
    'authorizationId',
    'authorityTransition',
    'roomIncarnationId',
    'serverAuthorityRevision',
    'expectedTransitionRevision',
    'serverProfileId',
    'roomId',
    'requesterDeviceId',
    'mlsGroupId',
    'group',
    'externalJoinInfo',
    'preparedContext',
    'requesterMembership',
    'latestCommit',
    'activeMembers',
    'clientEventId',
    'authenticatedData',
    'roomAdmissionAuthorization'
]);

export const GROUP_CONTEXT_FIELDS = Object.freeze([
    'extensionVersion',
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'conversationType',
    'admissionAuthorizationRequired',
    'historyTransferEnabled'
]);
export const DEVICE_CREDENTIAL_FIELDS = Object.freeze([
    'credentialVersion',
    'serverProfileId',
    'userId',
    'userIdentityPublicKey',
    'userIdentityGeneration',
    'deviceId',
    'deviceIdentityPublicKey',
    'deviceLabel',
    'createdAt',
    'issuerCertificateChain',
    'deviceSignatureByUserIdentityKey'
]);
export const IDENTITY_AUTHORITY_FIELDS = Object.freeze([
    'serverProfileId',
    'roomId',
    'revokedDeviceIds',
    'revokedCertificates',
    'devices'
]);
export const IDENTITY_AUTHORITY_DEVICE_FIELDS = Object.freeze([
    'userId',
    'deviceId',
    'credential',
    'deviceSigningPublicKey',
    'userIdentityPublicKey',
    'userIdentityGeneration',
    'trustState'
]);
export const GENESIS_CREATOR_DEVICE_FIELDS = Object.freeze([
    ...IDENTITY_AUTHORITY_DEVICE_FIELDS,
    'continuityCredentials'
]);
export const PREPARED_CONTEXT_FIELDS = Object.freeze([
    'groupContext',
    'identityAuthority',
    'users'
]);
export const PREPARED_CONTEXT_USER_FIELDS = Object.freeze([
    'userId',
    'userIdentityPublicKey',
    'devices'
]);
export const PREPARED_CONTEXT_USER_DEVICE_FIELDS = Object.freeze([
    'deviceId',
    'credential'
]);
export const AAD_FIELDS = Object.freeze([
    'protocol',
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'eventKind',
    'senderUserId',
    'senderDeviceId',
    'clientEventId',
    'createdAt'
]);
export const ROOM_SECURITY_NOTICE_PAYLOAD_FIELDS = Object.freeze([
    'version',
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'noticeKind',
    'replacementId',
    'actorUserId',
    'actorDeviceId',
    'actorDisplayName',
    'affectedUserId',
    'affectedDeviceId',
    'userIdentityGeneration',
    'visibleNotice',
    'createdAt'
]);
export const ROOM_SECURITY_NOTICE_FIELDS = Object.freeze([
    'noticeId',
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'noticeKind',
    'replacementId',
    'actorUserId',
    'actorDeviceId',
    'actorDisplayName',
    'affectedUserId',
    'affectedDeviceId',
    'userIdentityGeneration',
    'visibleNotice',
    'canonicalPayload',
    'deviceSignature',
    'createdAt'
]);
export const ROOM_MLS_KEY_CHANGE_NOTICE_PLAINTEXT_FIELDS = Object.freeze([
    'version',
    'reason',
    'visibleNotice',
    'payload'
]);
export const ROOM_MLS_KEY_CHANGE_NOTICE_PAYLOAD_FIELDS = Object.freeze([
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'senderUserId',
    'senderDeviceId',
    'userIdentityGeneration',
    'senderDisplayName'
]);
export const ACTIVE_ROOM_MLS_MEMBER_FIELDS = Object.freeze([
    'userId',
    'deviceId',
    'leafIndex',
    'identityRootPublicKey',
    'identityRootGeneration'
]);
