import { SocketClientError } from '../../SocketClientError.js';
import { prepareRoomConversationSelfUpdate, commitRoomConversationSelfUpdate } from '../../e2eeDelivery/roomSelfUpdate.js';
import { UPLOAD_CHUNK_REFUSAL_CODES } from '../../../../shared/roomUploadChunkContract.mjs';
import { parseUuidId as requireUuid } from '../../../../shared/idFamilyContract.mjs';
import { AUTHORITY_TRANSITION_REQUEST_FIELDS, assertAuthorityTransitionRequest, assertAuthorityTransitionResponse, assertRoomAuthorityPrepareRefusal, isRoomAuthorityPrepareRefusalCode } from '../../../../shared/roomAuthorityTransitionContract.mjs';
import { enqueueAuthorityTransition, readAuthorityTransition, sealAuthorityTransition, cancelAuthorityTransition, ROOM_SEQUENCE_RESERVATION_ABANDONED } from '../../e2eeRoomAuthorityTransitions.js';
import { BaseHandler } from '../base/BaseHandler.js';
import { conversationAccessDenial } from '../../conversationAccessDenial.js';
import { sendError } from '../../socketMessageUtils.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import {
  commitCreateRoomConversationMlsGroup,
  getRoomConversationMlsState,
  getRoomGroupSequenceHighWaterMark,
  prepareCreateRoomConversationMlsGroup,
  reserveEncryptedRoomEventSequence
} from '../../e2eeDelivery/mlsGroupCreation.js';
import {
  commitRoomConversationExternalJoin,
  commitRoomConversationPendingAddExternalJoin,
  prepareRoomConversationExternalJoin,
  prepareRoomConversationPendingAddExternalJoin
} from '../../e2eeDelivery/externalJoins.js';
import { publishRoomConversationExternalJoinInfo } from '../../e2eeDelivery/roomExternalJoinPublication.js';
import {
  commitRoomConversationMemberSelfRemoveDrain,
  prepareRoomConversationMemberSelfRemove,
  prepareRoomConversationMemberSelfRemoveDrain,
  uploadRoomConversationMemberSelfRemove
} from '../../e2eeDelivery/memberSelfRemoval.js';
import {
  commitRoomConversationMemberRemove,
  prepareRoomConversationMemberRemove
} from '../../e2eeDelivery/memberDirectRemoval.js';
import {
  commitRoomConversationDeviceRemove,
  prepareRoomConversationDeviceRemove,
  publishRoomLeafRemovalRequirements
} from '../../e2eeDelivery/deviceLeafRemoval.js';
import {
  getEncryptedRoomHistoryPage,
  getEncryptedRoomCatchUpPage,
  getRoomOwnerAuthority,
  getEncryptedRoomUnreadCounts,
  getRoomSecurityNotices,
  markEncryptedRoomEventsRead,
  sendEncryptedRoomEvent,
  sendEncryptedRoomProtocolControlEvent,
  sendEphemeralRoomEvent
} from '../../e2eeDelivery/delivery.js';
import {
  bindEncryptedFileUploadSession,
  completeEncryptedFileUpload,
  createEncryptedRoomAttachmentDownloadTicket,
  deleteEncryptedRoomFileAttachment,
  discardEncryptedFileUploadSession,
  initEncryptedRoomFileUpload
} from '../../e2eeDelivery/attachments.js';
import {
  commitIdentityReplacementRoomJoin,
  commitIdentityReplacementRoomRemove,
  getIdentityReplacementRoomMlsState,
  prepareIdentityReplacementRoomJoin,
  prepareIdentityReplacementRoomRemove,
  storeIdentityReplacementRoomNotice
} from '../../e2eeDelivery/identityReplacement.js';
import {
  createRoomHistoryTransferRequest,
  completeRoomHistoryTransferImport,
  getRoomHistoryTransferGrants,
  listRoomHistoryTransferRequests,
  rejectRoomHistoryTransferRequest,
  submitRoomHistoryTransferGrant
} from '../../e2eeDelivery/historyTransfer.js';
import {
  broadcastE2eeEventToCommittedMailboxTargets,
  broadcastE2eeEventToUser,
  initializeE2eeSocketDeviceOwner,
  observeSocketDeviceWork,
  rememberE2eeSocketDevice
} from '../../e2eeSocketEvents.js';
import { finalizePendingDeviceRevocation } from '../../e2eeRootAuthorityDb.js';
import Logger from '../../Logger.js';
import { clientSocketErrorMessage, logSocketHandlerError } from '../base/expectedErrors.js';
import { ATTACHMENT_UPLOAD_REFUSAL_CODES, CONVERSATION_ACCESS_DENIED_CODE, ROOM_AUTHORITY_REQUEST_FIELDS, ROOM_AUTHORITY_RESPONSE_FIELDS, ROOM_AUTHORITY_RESPONSE_EVENTS } from '../../../../shared/e2eeDeliveryContract.mjs';
import {
  E2EE_ENCRYPTED_FILE_UPLOADED_FIELDS,
  E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
  ROOM_ADMISSION_AUTHORIZATION_EVIDENCE_FIELDS,
  ROOM_ADMISSION_AUTHORIZATION_FIELDS,
  ROOM_ADMISSION_JOIN_PREPARED_FIELDS,
  ROOM_ADMISSION_PENDING_ADD_JOIN_PREPARED_FIELDS,
  ROOM_ADMISSION_OWNER_AUTHORITY_CHAIN_ENTRY_FIELDS,
  ROOM_OWNER_AUTHORITY_FIELDS
} from '../../../../shared/e2eeDeliveryContract.mjs';
import {
  assertNoForbiddenRoomDTOFields
} from '../../../../shared/roomDtoForbiddenFields.mjs';

const logger = new Logger('E2eeDeliveryHandlers');

const DELIVERY_ERROR_CODES_WITH_DETAILS = new Set([
  'E2EE_AUTHORITY_TRANSITION_CANCELLED',
  'E2EE_AUTHORITY_TRANSITION_EXPIRED',
  'E2EE_GROUP_EPOCH_CONFLICT',
  'E2EE_GROUP_SEQUENCE_CONFLICT',
  'E2EE_IDENTITY_REPLACEMENT_ROOM_STATE',
  ATTACHMENT_UPLOAD_REFUSAL_CODES.storageFull
]);

function assertDataObject(message, label) {
  const data = message?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${label} data is required`);
  }
}



const FORBIDDEN_ROOM_CONVERSATION_EXTRA_FIELDS = Object.freeze([
  'roster',
  'members',
  'memberIds',
  'userIds',
  'affectedChannelIds',
  'channelIds'
]);

const BASE_ROOM_CONVERSATION_FIELDS = Object.freeze([
  'serverProfileId',
  'protocol',
  'ciphersuite',
  'mlsProtocolVersion'
]);
const OWNER_ROLE_TRANSITION_PROOF_FIELDS = Object.freeze([
  'ownerRoleTransitionSignature',
  'ownerRoleTransitionSignerCertificateChain'
]);
const ROOM_CONVERSATION_REQUEST_FIELDS = Object.freeze({
  e2eePrepareCreateRoomConversationMls: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'authorizationId',
    'requesterDeviceId',
    'clientEventId'
  ],
  e2eeCommitCreateRoomConversationMls: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'authorizationId',
    'creatorDeviceId',
    'mlsGroupId',
    'groupInfo',
    'ratchetTree',
    'clientEventId',
    'bootstrapCommit',
    'externalJoinGroupInfo',
    'authenticatedData'
  ],
  e2eePrepareRoomConversationExternalJoin: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'joinerDeviceId',
    'clientEventId'
  ],
  e2eePrepareRoomConversationPendingAddExternalJoin: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'authorizationId',
    'joinerDeviceId',
    'clientEventId'
  ],
  e2eeCommitRoomConversationPendingAddExternalJoin: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'authorizationId',
    'joinerDeviceId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'clientEventId',
    'mlsMessage',
    'externalJoinGroupInfo',
    'ratchetTree',
    'authenticatedData'
  ],
  e2eePrepareRoomConversationMemberRemove: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'ownerDeviceId',
    'targetUserId',
    'clientEventId'
  ],
  e2eeCommitRoomConversationMemberRemove: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'ownerDeviceId',
    'targetUserId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'clientEventId',
    'mlsMessage',
    'externalJoinGroupInfo',
    'ratchetTree',
    'authenticatedData'
  ],
  e2eePrepareRoomConversationDeviceRemove: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'committerDeviceId',
    'targetDeviceId',
    'clientEventId'
  ],
  e2eePrepareRoomConversationSelfUpdate: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'committerDeviceId',
    'clientEventId'
  ],
  e2eeCommitRoomConversationDeviceRemove: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'committerDeviceId',
    'targetDeviceId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'clientEventId',
    'mlsMessage',
    'externalJoinGroupInfo',
    'ratchetTree',
    'authenticatedData'
  ],
  e2eeCommitRoomConversationSelfUpdate: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'committerDeviceId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'clientEventId',
    'mlsMessage',
    'externalJoinGroupInfo',
    'ratchetTree',
    'authenticatedData'
  ],
  e2eePrepareRoomConversationMemberSelfRemove: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'leaverDeviceId',
    'clientEventId'
  ],
  e2eeUploadRoomConversationMemberSelfRemove: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'leaverDeviceId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'clientEventId',
    'proposals'
  ],
  e2eePrepareRoomConversationMemberSelfRemoveDrain: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'committerDeviceId',
    'pendingSelfRemoveIds',
    'clientEventId'
  ],
  e2eeCommitRoomConversationMemberSelfRemoveDrain: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'committerDeviceId',
    'pendingSelfRemoveIds',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'clientEventId',
    'mlsMessage',
    'externalJoinGroupInfo',
    'ratchetTree',
    'authenticatedData'
  ],
  e2eeCommitRoomConversationExternalJoin: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'joinerDeviceId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'clientEventId',
    'recipientDeviceId',
    'mlsMessage',
    'externalJoinGroupInfo',
    'ratchetTree',
    'authenticatedData'
  ],
  e2eePrepareIdentityReplacementRoomJoin: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'replacementId',
    'roomId',
    'replacementDeviceId',
    'clientEventId'
  ],
  e2eeCommitIdentityReplacementRoomJoin: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'replacementId',
    'roomId',
    'replacementDeviceId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'clientEventId',
    'mlsMessage',
    'externalJoinGroupInfo',
    'ratchetTree',
    'authenticatedData'
  ],
  e2eeStoreIdentityReplacementRoomNotice: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'replacementId',
    'roomId',
    'mlsGroupId',
    'replacementDeviceId',
    'deviceSignature'
  ],
  e2eePrepareIdentityReplacementRoomRemove: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'replacementId',
    'roomId',
    'replacementDeviceId',
    'clientEventId'
  ],
  e2eeCommitIdentityReplacementRoomRemove: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'replacementId',
    'roomId',
    'replacementDeviceId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'clientEventId',
    'mlsMessage',
    'externalJoinGroupInfo',
    'ratchetTree',
    'authenticatedData'
  ],
  e2eeGetIdentityReplacementRoomMlsState: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'replacementId',
    'roomId',
    'replacementDeviceId'
  ],
  e2eeGetRoomConversationMlsState: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'requesterDeviceId',
    'rosterPageOffset',
    'rosterPageLimit'
  ],
  e2eeGetRoomGroupSequenceHighWaterMark: [
    'serverProfileId',
    'roomId',
    'requesterDeviceId'
  ],
  e2eePublishRoomConversationExternalJoinInfo: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'requesterDeviceId',
    'mlsGroupId',
    'externalJoinId',
    'clientEventId',
    'externalJoinGroupInfo',
    'ratchetTree'
  ],
  e2eeReserveEncryptedRoomEventSequence: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'mlsGroupId',
    'senderDeviceId',
    'clientEventId'
  ],
  e2eeSendEncryptedRoomEvent: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'eventKind',
    'visibleEventType',
    'visibleTargetEventId',
    'visibleTargetAttachmentId',
    'senderDeviceId',
    'recipientDeviceId',
    'clientEventId',
    'reservationId',
    'mlsMessage',
    'authenticatedData'
  ],
  e2eeSendEncryptedRoomProtocolControlEvent: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'eventKind',
    'visibleEventType',
    'visibleTargetEventId',
    'senderDeviceId',
    'recipientDeviceId',
    'clientEventId',
    'mlsMessage',
    'authenticatedData'
  ],
  e2eeGetEncryptedRoomHistoryPage: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'mlsGroupId',
    'requesterDeviceId',
    'pageDirection',
    'afterSequence',
    'limit'
  ],
  e2eeGetRoomOwnerAuthority: [...BASE_ROOM_CONVERSATION_FIELDS, 'roomId', 'mlsGroupId', 'requesterDeviceId'],
  e2eeGetEncryptedRoomCatchUpPage: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'mlsGroupId',
    'requesterDeviceId',
    'replacementId',
    'fromEpoch',
    'throughEpoch',
    'afterSequence',
    'limit'
  ],
  e2eeSendEphemeralRoomEvent: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'mlsGroupId',
    'epoch',
    'visibleEventType',
    'senderDeviceId',
    'ciphertext',
    'authenticatedData'
  ],
  e2eeMarkEncryptedRoomEventsRead: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'readerDeviceId',
    'eventIds'
  ],
  e2eeGetEncryptedRoomUnreadCounts: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'requesterDeviceId',
    'roomIds'
  ],
  e2eeGetRoomSecurityNotices: [
    'serverProfileId',
    'roomId',
    'requesterDeviceId',
    'afterNoticeId',
    'limit'
  ],
  e2eeInitEncryptedRoomFileUpload: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'attachmentId',
    'uploaderDeviceId',
    'ciphertextSize'
  ],
  e2eeCompleteEncryptedRoomFileUpload: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'uploadId',
    'roomId',
    'attachmentId',
    'uploaderDeviceId',
    'encryptedAttachmentEvent'
  ],
  e2eeDiscardEncryptedRoomFileUpload: [
    'uploadId'
  ],
  e2eeDeleteEncryptedRoomFileAttachment: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'roomId',
    'attachmentId',
    'deleterDeviceId',
    'encryptedAttachmentEvent'
  ],
  e2eeCreateEncryptedRoomAttachmentDownloadTicket: [
    'serverProfileId',
    'roomId',
    'requesterDeviceId',
    'attachmentId'
  ],
  e2eeCreateRoomHistoryTransferRequest: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'historyTransferProtocol',
    'transferKind',
    'roomId',
    'requesterDeviceId',
    'startEventId',
    'endEventId',
    'recipientKeyHeader',
    'recipientKeySignature'
  ],
  e2eeListRoomHistoryTransferRequests: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'transferKind',
    'roomId',
    'requesterDeviceId'
  ],
  e2eeSubmitRoomHistoryTransferGrant: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'historyTransferProtocol',
    'requestId',
    'transferKind',
    'roomId',
    'senderDeviceId',
    'recipientDeviceId',
    'grantCiphertext',
    'grantChunkIndex',
    'grantChunkCount',
    'approvalHeader',
    'approvalSignature'
  ],
  e2eeGetRoomHistoryTransferGrants: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'historyTransferProtocol',
    'requestId',
    'roomId',
    'transferKind',
    'recipientDeviceId',
    'fromChunkIndex'
  ],
  e2eeCompleteRoomHistoryTransferImport: [...BASE_ROOM_CONVERSATION_FIELDS, 'historyTransferProtocol', 'requestId', 'transferKind', 'roomId', 'recipientDeviceId', 'importedEventIds'],
  e2eeRejectRoomHistoryTransferRequest: [
    ...BASE_ROOM_CONVERSATION_FIELDS,
    'requestId',
    'transferKind',
    'roomId',
    'deciderDeviceId',
    'failureReason'
  ]
});
const ROOM_CONVERSATION_RESPONSE_FIELDS = Object.freeze({
  e2eeRoomConversationExternalJoinInfoPublished: ['serverProfileId', 'roomId', 'mlsGroupId', 'externalJoinInfo', 'publication'],
  e2eeEncryptedFileUploaded: E2EE_ENCRYPTED_FILE_UPLOADED_FIELDS,
  e2eeEncryptedRoomEventSequenceReserved: [
    'serverProfileId',
    'reservationId',
    'roomId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'clientEventId',
    'senderDeviceId',
    'expiresAt',
    'replayPreparedContext'
  ],
  e2eeEncryptedRoomEventCommitted: [
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'event',
    'mailboxTargetDeviceCount',
    'mailboxDeliveryRowCount',
    'timingDiagnostics'
  ],
  e2eeEncryptedRoomProtocolControlEventStored: [
    'serverProfileId',
    'event'
  ],
  e2eeEncryptedRoomHistoryPage: [
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'requesterDeviceId',
    'events',
    'identityAuthorities',
    'hasMore',
    'readState',
    'undeliverableEvent'
  ],
  e2eeEncryptedRoomCatchUpPage: [
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'requesterDeviceId',
    'events',
    'identityAuthorities',
    'hasMore',
    'latestEpoch',
    'undeliverableEvent'
  ],
  e2eeRoomOwnerAuthority: [...ROOM_OWNER_AUTHORITY_FIELDS],
  e2eeRoomConversationMlsState: [
    'serverProfileId',
    'authorityScope',
    'roomId',
    'requesterDeviceId',
    'group',
    'externalJoinInfo',
    'preparedContext',
    'requesterMembership',
    'latestCommit',
    'activeMembers',
    'genesisCreatorDevice',
    'rosterPage',
    'pendingLeafRemovals', 'pendingSelfLeaves'
  ],
  e2eeRoomGroupSequenceHighWaterMark: [
    'serverProfileId',
    'roomId',
    'requesterDeviceId',
    'epoch',
    'latestSequence'
  ],
  e2eeRoomConversationMlsCreatePrepared: [
    'authorizationId',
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
  ],
  e2eeRoomConversationMlsCreated: [
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'group',
    'event',
    'externalJoinInfo'
  ],
  e2eeRoomConversationExternalJoinPrepared: ROOM_ADMISSION_JOIN_PREPARED_FIELDS,
  e2eeRoomConversationExternalJoinCommitted: [
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'ratchetTree',
    'event',
    'externalJoinInfo'
  ],
  e2eeRoomConversationPendingAddExternalJoinPrepared: ROOM_ADMISSION_PENDING_ADD_JOIN_PREPARED_FIELDS,
  e2eeRoomConversationPendingAddExternalJoinCommitted: [
    'serverProfileId',
    'authorizationId',
    'roomId',
    'mlsGroupId',
    'ratchetTree',
    'event',
    'externalJoinInfo',
    'member'
  ],
  e2eeRoomConversationMemberRemovePrepared: [
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'group',
    'preparedContext',
    'ownerDeviceId',
    'targetUserId',
    'targetLeafIndexes',
    'clientEventId',
    'authenticatedData'
  ],
  e2eeRoomConversationMemberRemoved: [
    'serverProfileId',
    'roomId',
    'ownerDeviceId',
    'targetUserId',
    'mlsGroupId',
    'event',
    'externalJoinInfo',
    'removedMember'
  ],
  e2eeRoomConversationDeviceRemovePrepared: [
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'group',
    'preparedContext',
    'committerDeviceId',
    'targetDeviceId',
    'targetLeafIndex',
    'clientEventId',
    'authenticatedData'
  ],
  e2eeRoomConversationSelfUpdatePrepared: [
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'group',
    'preparedContext',
    'committerDeviceId',
    'clientEventId',
    'authenticatedData'
  ],
  e2eeRoomConversationDeviceRemoved: [
    'serverProfileId',
    'roomId',
    'committerDeviceId',
    'targetDeviceId',
    'mlsGroupId',
    'event',
    'externalJoinInfo',
    'remainingRevocationRoomIds',
    'revocationFinalized'
  ],
  e2eeRoomConversationSelfUpdated: [
    'serverProfileId',
    'roomId',
    'committerDeviceId',
    'mlsGroupId',
    'event',
    'externalJoinInfo',
  ],
  e2eeRoomConversationMemberSelfRemovePrepared: [
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'group',
    'preparedContext',
    'leaverDeviceId',
    'targetLeafIndexes',
    'viableCommitter',
    'ownerSelfLeave',
    'ownerTransfer',
    'clientEventId',
    'authenticatedData'
  ],
  e2eeRoomConversationMemberSelfRemoveUploaded: [
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'leaverDeviceId',
    'userId',
    'status',
    'pendingSelfRemoves',
    'membershipGeneration',
    'viableCommitter',
    'ownerSelfLeave',
    'ownerTransfer'
  ],
  e2eeRoomConversationMemberSelfRemoveDrainPrepared: [
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'group',
    'preparedContext',
    'pendingSelfRemoveIds',
    'committerDeviceId',
    'targetUserId',
    'pendingSelfRemoves',
    'clientEventId',
    'authenticatedData'
  ],
  e2eeRoomConversationMemberSelfRemoveDrained: [
    'serverProfileId',
    'roomId',
    'committerDeviceId',
    'targetUserId',
    'mlsGroupId',
    'event',
    'externalJoinInfo',
    'removedMember'
  ],
  e2eeIdentityReplacementRoomJoinPrepared: [
    'serverProfileId',
    'replacementId',
    'roomId',
    'replacementDeviceId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'group',
    'externalJoinInfo',
    'preparedContext',
    'clientEventId',
    'authenticatedData',
    'roomAdmissionAuthorization',
    'genesisCreatorDevice',
    'oldDeviceIds',
    'oldLeafIndexes'
  ],
  e2eeIdentityReplacementRoomJoinCommitted: [
    'serverProfileId',
    'replacementId',
    'roomId',
    'replacementDeviceId',
    'mlsGroupId',
    'event',
    'externalJoinInfo'
  ],
  e2eeIdentityReplacementRoomNoticeStored: [
    'serverProfileId',
    'replacementId',
    'roomId',
    'mlsGroupId',
    'notice'
  ],
  e2eeRoomSecurityNotices: [
    'serverProfileId',
    'roomId',
    'requesterDeviceId',
    'notices',
    'hasMore'
  ],
  e2eeIdentityReplacementRoomRemovePrepared: [
    'serverProfileId',
    'replacementId',
    'roomId',
    'replacementDeviceId',
    'mlsGroupId',
    'groupSequence',
    'epoch',
    'group',
    'preparedContext',
    'oldDeviceIds',
    'oldLeafIndexes',
    'clientEventId',
    'authenticatedData'
  ],
  e2eeIdentityReplacementRoomRemoveCommitted: [
    'serverProfileId',
    'replacementId',
    'roomId',
    'replacementDeviceId',
    'mlsGroupId',
    'event',
    'externalJoinInfo'
  ],
  e2eeIdentityReplacementRoomMlsState: [
    'serverProfileId',
    'replacementId',
    'roomId',
    'replacementDeviceId',
    'replacementRoom',
    'group',
    'externalJoinInfo',
    'preparedContext',
    'requesterMembership',
    'latestCommit',
    'activeMembers'
  ],
  e2eeEphemeralRoomEventSent: [
    'serverProfileId',
    'roomId',
    'mlsGroupId',
    'senderDeviceId'
  ],
  e2eeEncryptedRoomFileAttachmentDeleted: [
    'serverProfileId',
    'roomId',
    'attachmentId',
    'event'
  ]
});
const E2EE_SEND_TIMING_DIAGNOSTIC_FIELDS = Object.freeze([
  'transactionTotalMs',
  'transactionBeginMs',
  'transactionWorkMs',
  'transactionCommitMs',
  'roomAccessCheckMs',
  'trustedSenderCheckMs',
  'roomConversationCheckMs',
  'groupLockSelectMs',
  'activeSenderCheckMs',
  'authenticatedDataDecodeMs',
  'storeEventMs',
  'mailboxTargetSelectMs',
  'mailboxBulkInsertMs',
  'mailboxTargetDeviceCount',
  'mailboxDeliveryRowCount'
]);

const SOCKET_BOUND_DELIVERY_EVENTS = new Set([
  ...Object.keys(ROOM_CONVERSATION_REQUEST_FIELDS),
  ...Object.keys(AUTHORITY_TRANSITION_REQUEST_FIELDS)
]);

const SOCKET_DEVICE_ID_FIELD_BY_EVENT = Object.freeze({
  e2eeAcquireAuthorityTransition: 'requesterDeviceId',
  e2eeGetAuthorityTransition: 'requesterDeviceId',
  e2eeSealAuthorityTransition: 'requesterDeviceId',
  e2eeCancelAuthorityTransition: 'requesterDeviceId',
  e2eePrepareCreateRoomConversationMls: 'requesterDeviceId',
  e2eeCommitCreateRoomConversationMls: 'creatorDeviceId',
  e2eePrepareRoomConversationExternalJoin: 'joinerDeviceId',
  e2eePrepareRoomConversationPendingAddExternalJoin: 'joinerDeviceId',
  e2eeCommitRoomConversationPendingAddExternalJoin: 'joinerDeviceId',
  e2eePrepareRoomConversationMemberRemove: 'ownerDeviceId',
  e2eeCommitRoomConversationMemberRemove: 'ownerDeviceId',
  e2eePrepareRoomConversationSelfUpdate: 'committerDeviceId',
  e2eeCommitRoomConversationSelfUpdate: 'committerDeviceId',
  e2eePrepareRoomConversationDeviceRemove: 'committerDeviceId',
  e2eeCommitRoomConversationDeviceRemove: 'committerDeviceId',
  e2eePrepareRoomConversationMemberSelfRemove: 'leaverDeviceId',
  e2eeUploadRoomConversationMemberSelfRemove: 'leaverDeviceId',
  e2eePrepareRoomConversationMemberSelfRemoveDrain: 'committerDeviceId',
  e2eeCommitRoomConversationMemberSelfRemoveDrain: 'committerDeviceId',
  e2eeCommitRoomConversationExternalJoin: 'joinerDeviceId',
  e2eePrepareIdentityReplacementRoomJoin: 'replacementDeviceId',
  e2eeCommitIdentityReplacementRoomJoin: 'replacementDeviceId',
  e2eeStoreIdentityReplacementRoomNotice: 'replacementDeviceId',
  e2eePrepareIdentityReplacementRoomRemove: 'replacementDeviceId',
  e2eeCommitIdentityReplacementRoomRemove: 'replacementDeviceId',
  e2eeGetIdentityReplacementRoomMlsState: 'replacementDeviceId',
  e2eeGetRoomConversationMlsState: 'requesterDeviceId',
  e2eeGetRoomGroupSequenceHighWaterMark: 'requesterDeviceId',
  e2eePublishRoomConversationExternalJoinInfo: 'requesterDeviceId',
  e2eeReserveEncryptedRoomEventSequence: 'senderDeviceId',
  e2eeSendEncryptedRoomEvent: 'senderDeviceId',
  e2eeSendEncryptedRoomProtocolControlEvent: 'senderDeviceId',
  e2eeGetEncryptedRoomHistoryPage: 'requesterDeviceId',
  e2eeGetRoomOwnerAuthority: 'requesterDeviceId',
  e2eeGetEncryptedRoomCatchUpPage: 'requesterDeviceId',
  e2eeSendEphemeralRoomEvent: 'senderDeviceId',
  e2eeMarkEncryptedRoomEventsRead: 'readerDeviceId',
  e2eeGetEncryptedRoomUnreadCounts: 'requesterDeviceId',
  e2eeGetRoomSecurityNotices: 'requesterDeviceId',
  e2eeInitEncryptedRoomFileUpload: 'uploaderDeviceId',
  e2eeCompleteEncryptedRoomFileUpload: 'uploaderDeviceId',
  e2eeDiscardEncryptedRoomFileUpload: null,
  e2eeDeleteEncryptedRoomFileAttachment: 'deleterDeviceId',
  e2eeCreateEncryptedRoomAttachmentDownloadTicket: 'requesterDeviceId',
  e2eeCreateRoomHistoryTransferRequest: 'requesterDeviceId',
  e2eeListRoomHistoryTransferRequests: 'requesterDeviceId',
  e2eeSubmitRoomHistoryTransferGrant: 'senderDeviceId',
  e2eeGetRoomHistoryTransferGrants: 'recipientDeviceId',
  e2eeCompleteRoomHistoryTransferImport: 'recipientDeviceId',
  e2eeRejectRoomHistoryTransferRequest: 'deciderDeviceId'
});

function requireSocketDeviceString(value, fieldName) {
  if (typeof value !== 'string') {
    throw new Error(`${fieldName} is required`);
  }
  const normalized = value;
  if (!normalized) {
    throw new Error(`${fieldName} is required`);
  }
  return normalized;
}

async function rememberSocketDevice(socket, userId, deviceId) {
  return await rememberE2eeSocketDevice({
    socket,
    userId: requireSocketDeviceString(userId, 'userId'),
    deviceId: requireSocketDeviceString(deviceId, 'deviceId')
  });
}

function deliverySocketDeviceId(eventName, data) {
  const fieldName = SOCKET_DEVICE_ID_FIELD_BY_EVENT[eventName];
  if (!fieldName) {
    return null;
  }
  if (typeof data?.[fieldName] === 'string' && data[fieldName]) {
    return data[fieldName];
  }
  throw new Error(`${eventName} requires ${fieldName} to bind the E2EE socket device`);
}

async function rememberDeliverySocketDevice(socket, userId, eventName, data) {
  const socketDeviceId = deliverySocketDeviceId(eventName, data);
  if (socketDeviceId === null) {
    return { status: 'ready' };
  }
  return await rememberSocketDevice(socket, userId, socketDeviceId);
}

function normalizePostAckFanout(postAckFanout, responseEvent) {
  if (postAckFanout === undefined || postAckFanout === null) {
    return [];
  }
  if (!Array.isArray(postAckFanout)) {
    throw new Error(`${responseEvent} postAckFanout must be an array`);
  }
  return postAckFanout.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${responseEvent} postAckFanout[${index}] must be an object`);
    }
    if (typeof entry.event !== 'string' || !entry.event.trim()) {
      throw new Error(`${responseEvent} postAckFanout[${index}].event is required`);
    }
    if (!Array.isArray(entry.targets)) {
      throw new Error(`${responseEvent} postAckFanout[${index}].targets must be an array`);
    }
    if (!entry.data || typeof entry.data !== 'object' || Array.isArray(entry.data)) {
      throw new Error(`${responseEvent} postAckFanout[${index}].data must be an object`);
    }
    return {
      event: entry.event,
      targets: entry.targets,
      data: entry.data,
      excludeRequestSocket: entry.excludeRequestSocket !== false
    };
  });
}

function schedulePostAckFanout({ socket, responseEvent, responseData, postAckFanout, postAckTask }) {
  const fanouts = normalizePostAckFanout(postAckFanout, responseEvent);
  if (postAckTask !== null && typeof postAckTask !== 'function') {
    throw new TypeError(`${responseEvent} postAckTask must be a function`);
  }
  const publishesLeafRemoval = responseData?.event?.eventKind === 'mls_commit' && typeof responseData?.roomId === 'string';
  if (fanouts.length === 0 && postAckTask === null && !publishesLeafRemoval) {
    return;
  }
  setImmediate(async () => {
    for (const fanout of fanouts) {
      try {
        await broadcastE2eeEventToCommittedMailboxTargets({
          targets: fanout.targets,
          event: fanout.event,
          data: fanout.data,
          excludeSocket: fanout.excludeRequestSocket ? socket : null
        });
      } catch (error) {
        logSocketHandlerError(logger, 'Committed E2EE fanout failed after ACK', {
          error: error.message,
          responseEvent,
          fanoutEvent: fanout.event,
          eventId: responseData?.event?.eventId ?? fanout.data?.event?.eventId ?? null,
          roomId: responseData?.roomId ?? fanout.data?.event?.roomId ?? null,
          targetCount: fanout.targets.length,
          failedTargetCount: Number(error?.failedTargetCount || 0),
          socketId: socket?.id
        }, error);
      }
    }
    if (postAckTask) {
      try {
        await postAckTask();
      } catch (error) {
        logSocketHandlerError(logger, 'Committed E2EE task failed after ACK', {
          error: error.message,
          responseEvent,
          socketId: socket?.id
        }, error);
      }
    }
    if (publishesLeafRemoval) {
      try {
        await publishRoomLeafRemovalRequirements({ roomIds: [responseData.roomId] });
      } catch (error) {
        logSocketHandlerError(logger, 'Room leaf removal publication failed after commit ACK', {
          error: error.message,
          responseEvent,
          roomId: responseData.roomId,
          socketId: socket?.id
        }, error);
      }
    }
  });
}

function assertSocketDeviceEventMapComplete() {
  const missingEvents = [...SOCKET_BOUND_DELIVERY_EVENTS].filter((eventName) => !Object.prototype.hasOwnProperty.call(SOCKET_DEVICE_ID_FIELD_BY_EVENT, eventName));
  if (missingEvents.length > 0) {
    throw new Error(`E2EE delivery socket device map is missing events: ${missingEvents.join(', ')}`);
  }
}

assertSocketDeviceEventMapComplete();

function assertNoForbiddenRoomConversationFields(value, label) {
  if (!value || typeof value !== 'object') {
    return;
  }
  assertNoForbiddenRoomDTOFields(value, label);
  for (const fieldName of FORBIDDEN_ROOM_CONVERSATION_EXTRA_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(value, fieldName)) {
      throw new Error(`${label} accepts roomId only; ${fieldName} is not allowed`);
    }
  }
}

const AUTHORITY_ROOM_REQUEST_EVENTS = new Set([
  'e2eePrepareCreateRoomConversationMls', 'e2eeCommitCreateRoomConversationMls',
  'e2eePrepareRoomConversationExternalJoin', 'e2eeCommitRoomConversationExternalJoin',
  'e2eePrepareRoomConversationPendingAddExternalJoin', 'e2eeCommitRoomConversationPendingAddExternalJoin',
  'e2eePrepareRoomConversationMemberRemove', 'e2eeCommitRoomConversationMemberRemove',
  'e2eePrepareRoomConversationDeviceRemove', 'e2eeCommitRoomConversationDeviceRemove',
  'e2eePrepareRoomConversationSelfUpdate', 'e2eeCommitRoomConversationSelfUpdate',
  'e2eePrepareRoomConversationMemberSelfRemove', 'e2eeUploadRoomConversationMemberSelfRemove',
  'e2eePrepareRoomConversationMemberSelfRemoveDrain', 'e2eeCommitRoomConversationMemberSelfRemoveDrain',
  'e2eePrepareIdentityReplacementRoomJoin', 'e2eeCommitIdentityReplacementRoomJoin',
  'e2eePrepareIdentityReplacementRoomRemove', 'e2eeCommitIdentityReplacementRoomRemove',
  'e2eePublishRoomConversationExternalJoinInfo', 'e2eeSendEncryptedRoomProtocolControlEvent'
]);
function assertExactRoomConversationV2Data(data, label, allowedFields) {
  if (!Array.isArray(allowedFields) || allowedFields.length === 0) {
    throw new Error(`${label} validator is missing allowed fields`);
  }
  assertNoForbiddenRoomConversationFields(data, label);
  const allowed = new Set(allowedFields);
  for (const fieldName of Object.keys(data)) {
    if (!allowed.has(fieldName)) {
      throw new Error(`${label} does not allow field ${fieldName}`);
    }
  }
  if (allowed.has('roomId') && (typeof data.roomId !== 'string' || !data.roomId)) {
    throw new Error(`${label} roomId is required`);
  }
}

function assertRoomConversationV2Data(data, label) {
  const baseFields = AUTHORITY_ROOM_REQUEST_EVENTS.has(label)
    ? [...new Set([...ROOM_CONVERSATION_REQUEST_FIELDS[label], ...ROOM_AUTHORITY_REQUEST_FIELDS,
      ...(label.includes('PendingAddExternalJoin') ? ['roomId'] : [])])]
    : ROOM_CONVERSATION_REQUEST_FIELDS[label];
  const isOwnerRoleTransition = (
    label === 'e2eeSendEncryptedRoomProtocolControlEvent'
    && data?.eventKind === 'owner_role_transition'
  );
  const allowedFields = isOwnerRoleTransition
    ? [...baseFields, ...OWNER_ROLE_TRANSITION_PROOF_FIELDS]
    : baseFields;
  assertExactRoomConversationV2Data(data, label, allowedFields);
  if (isOwnerRoleTransition) {
    assertOwnerRoleTransitionProof(data, label);
  }
}

function assertExactContractObject(value, fields, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const expected = new Set(fields);
  const unexpectedFields = Object.keys(value).filter((fieldName) => !expected.has(fieldName));
  const missingFields = fields.filter((fieldName) => !Object.prototype.hasOwnProperty.call(value, fieldName));
  if (unexpectedFields.length > 0 || missingFields.length > 0) {
    throw new Error(
      `${label} shape is invalid; missing=${missingFields.join(',') || '(none)'} ` +
      `unexpected=${unexpectedFields.join(',') || '(none)'}`
    );
  }
  return value;
}

function assertSignerCertificateChain(value, label) {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`);
  }
  value.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${label}[${index}] must be an object`);
    }
  });
}

function assertOwnerRoleTransitionProof(value, label) {
  if (
    typeof value.ownerRoleTransitionSignature !== 'string'
    || !value.ownerRoleTransitionSignature.trim()
  ) {
    throw new Error(`${label} ownerRoleTransitionSignature is required`);
  }
  assertSignerCertificateChain(
    value.ownerRoleTransitionSignerCertificateChain,
    `${label} ownerRoleTransitionSignerCertificateChain`
  );
}

function assertRoomAdmissionAuthorizationEvidence(value, label) {
  const evidence = assertExactContractObject(
    value,
    ROOM_ADMISSION_AUTHORIZATION_EVIDENCE_FIELDS,
    label
  );
  assertExactContractObject(
    evidence.authorization,
    ROOM_ADMISSION_AUTHORIZATION_FIELDS,
    `${label}.authorization`
  );
  assertSignerCertificateChain(evidence.signerCertificateChain, `${label}.signerCertificateChain`);
  if (!Array.isArray(evidence.ownerAuthorityChain)) {
    throw new Error(`${label}.ownerAuthorityChain must be an array`);
  }
  evidence.ownerAuthorityChain.forEach((entry, index) => {
    const entryLabel = `${label}.ownerAuthorityChain[${index}]`;
    assertExactContractObject(entry, ROOM_ADMISSION_OWNER_AUTHORITY_CHAIN_ENTRY_FIELDS, entryLabel);
    if (!entry.transition || typeof entry.transition !== 'object' || Array.isArray(entry.transition)) {
      throw new Error(`${entryLabel}.transition must be an object`);
    }
    assertSignerCertificateChain(entry.signerCertificateChain, `${entryLabel}.signerCertificateChain`);
  });
}

function assertEncryptedRoomEvent(value, label) {
  const event = assertExactContractObject(value, E2EE_ENCRYPTED_ROOM_EVENT_FIELDS, label);
  if (event.roomAdmissionAuthorization !== null) {
    assertRoomAdmissionAuthorizationEvidence(
      event.roomAdmissionAuthorization,
      `${label}.roomAdmissionAuthorization`
    );
  }
  if (event.roomAdmissionAuthorization !== null && event.eventKind !== 'mls_commit') {
    throw new Error(`${label} carries room admission authorization for a non-commit event`);
  }
  if (event.eventKind === 'owner_role_transition') {
    assertOwnerRoleTransitionProof(event, label);
  } else if (
    event.ownerRoleTransitionSignature !== null
    || event.ownerRoleTransitionSignerCertificateChain !== null
  ) {
    throw new Error(`${label} carries owner-role transition proof for a non-transition event`);
  }
}

function assertNestedEncryptedRoomEvents(data, responseEvent) {
  const label = `${responseEvent} response`;
  if (Object.prototype.hasOwnProperty.call(data, 'roomAdmissionAuthorization')) {
    const admissionAuthorizationRequired = (
      data.preparedContext?.groupContext?.admissionAuthorizationRequired
    );
    if (typeof admissionAuthorizationRequired !== 'boolean') {
      throw new Error(`${label}.preparedContext.groupContext.admissionAuthorizationRequired is required`);
    }
    if (admissionAuthorizationRequired) {
      assertRoomAdmissionAuthorizationEvidence(
        data.roomAdmissionAuthorization,
        `${label}.roomAdmissionAuthorization`
      );
    } else if (data.roomAdmissionAuthorization !== null) {
      throw new Error(`${label}.roomAdmissionAuthorization must be null when admission authorization is disabled`);
    }
  }
  if (Object.prototype.hasOwnProperty.call(data, 'event')) {
    assertEncryptedRoomEvent(data.event, `${label}.event`);
  }
  if (Object.prototype.hasOwnProperty.call(data, 'events')) {
    if (!Array.isArray(data.events)) {
      throw new Error(`${label}.events must be an array`);
    }
    data.events.forEach((event, index) => {
      assertEncryptedRoomEvent(event, `${label}.events[${index}]`);
    });
  }
  if (data.latestCommit !== null && data.latestCommit !== undefined) {
    assertEncryptedRoomEvent(data.latestCommit, `${label}.latestCommit`);
  }
}

function assertExactRoomConversationV2ResponseData(data, responseEvent) {
  if (responseEvent === 'e2eeAuthorityTransition') return assertAuthorityTransitionResponse(data);
  const allowedFields = ROOM_AUTHORITY_RESPONSE_EVENTS.includes(responseEvent)
    ? [...new Set([...ROOM_CONVERSATION_RESPONSE_FIELDS[responseEvent], ...ROOM_AUTHORITY_RESPONSE_FIELDS])]
    : ROOM_CONVERSATION_RESPONSE_FIELDS[responseEvent];
  if (!allowedFields) {
    return data;
  }
  if (data.authorityTransition) assertAuthorityTransitionResponse(data.authorityTransition);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${responseEvent} response data must be an object`);
  }
  assertNoForbiddenRoomConversationFields(data, `${responseEvent} response`);
  const allowed = new Set(allowedFields);
  const unexpectedFields = Object.keys(data).filter((fieldName) => !allowed.has(fieldName));
  if (unexpectedFields.length > 0) {
    throw new Error(`${responseEvent} response contains unsupported field(s): ${unexpectedFields.join(', ')}`);
  }
  const requiredFields = responseEvent === 'e2eeEncryptedRoomEventCommitted'
    ? allowedFields.filter((fieldName) => fieldName !== 'timingDiagnostics')
    : allowedFields;
  const missingFields = requiredFields.filter((fieldName) => !Object.prototype.hasOwnProperty.call(data, fieldName));
  if (missingFields.length > 0) {
    throw new Error(`${responseEvent} response is missing required field(s): ${missingFields.join(', ')}`);
  }
  if (Object.prototype.hasOwnProperty.call(data, 'timingDiagnostics')) {
    if (responseEvent !== 'e2eeEncryptedRoomEventCommitted') {
      throw new Error(`${responseEvent} response does not allow timingDiagnostics`);
    }
    const timing = data.timingDiagnostics;
    if (!timing || typeof timing !== 'object' || Array.isArray(timing)) {
      throw new Error(`${responseEvent} response timingDiagnostics must be an object`);
    }
    const timingFields = Object.keys(timing);
    const allowedTiming = new Set(E2EE_SEND_TIMING_DIAGNOSTIC_FIELDS);
    const unexpectedTimingFields = timingFields.filter((fieldName) => !allowedTiming.has(fieldName));
    if (unexpectedTimingFields.length > 0) {
      throw new Error(`${responseEvent} response timingDiagnostics contains unsupported field(s): ${unexpectedTimingFields.join(', ')}`);
    }
    const missingTimingFields = E2EE_SEND_TIMING_DIAGNOSTIC_FIELDS.filter((fieldName) => !Object.prototype.hasOwnProperty.call(timing, fieldName));
    if (missingTimingFields.length > 0) {
      throw new Error(`${responseEvent} response timingDiagnostics is missing field(s): ${missingTimingFields.join(', ')}`);
    }
  }
  assertNestedEncryptedRoomEvents(data, responseEvent);
  return data;
}

function closeAfterParkedDeliveryFailure(socket, context, error) {
  logger.error('Parked E2EE delivery response failed', {
    socketId: socket?.id,
    userId: context.user?.id,
    error: error?.message || String(error),
    stack: error?.stack
  });
  if (socket?.readyState === 1) socket.close(1011, 'Message handling failed');
}

class E2eeDeliveryBaseHandler extends BaseHandler {
  constructor({ event, responseEvent, executeDelivery, parksOnConnection = false }) {
    super();
    this.auditLog = false;
    this.handlerName = this.constructor.name;
    this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_E2EE_DELIVERY;
    this.executeDelivery = executeDelivery;
    this.parksOnConnection = parksOnConnection;
    this.metadata = {
      event,
      category: 'e2ee',
      responseEvent
    };
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    assertDataObject(message, this.handlerName);
    if (AUTHORITY_TRANSITION_REQUEST_FIELDS[this.metadata.event]) assertAuthorityTransitionRequest(this.metadata.event, message.data);
  }

  async execute(socket, message, context) {
    const socketBound = SOCKET_BOUND_DELIVERY_EVENTS.has(this.metadata.event);
    if (socketBound) {
      const binding = await rememberDeliverySocketDevice(socket, context.user.id, this.metadata.event, message.data);
      if (binding.status === 'connection-retired') return null;
    }
    const input = { userId: context.user.id, data: message.data };
    if (socketBound || this.parksOnConnection) input.socket = socket;
    if (this.parksOnConnection) {
      void this.executeDelivery(input)
        .then(data => this.respond(socket, message, context, socketBound, data))
        .catch(error => this.handleError(socket, message, context, error))
        .catch(error => closeAfterParkedDeliveryFailure(socket, context, error));
      return { event: this.metadata.event, responseEvent: this.metadata.responseEvent };
    }
    return await this.respond(socket, message, context, socketBound, await this.executeDelivery(input));
  }

  async respond(socket, message, context, socketBound, data) {
    if (data === ROOM_SEQUENCE_RESERVATION_ABANDONED) return null;
    const {
      postAckFanout = [],
      postAckTask = null,
      ...responseCandidate
    } = data;
    const responseData = assertExactRoomConversationV2ResponseData(responseCandidate, this.metadata.responseEvent);
    if (!socketBound) {
      const binding = await rememberDeliverySocketDevice(socket, context.user.id, this.metadata.event, message.data);
      if (binding.status === 'connection-retired') return null;
    }
    try {
      await this.sendSuccess(socket, {
        event: this.metadata.responseEvent,
        data: responseData,
        id: message.id
      });
    } finally {
      schedulePostAckFanout({
        socket,
        responseEvent: this.metadata.responseEvent,
        responseData,
        postAckFanout,
        postAckTask
      });
    }
    return {
      event: this.metadata.event,
      responseEvent: this.metadata.responseEvent
    };
  }

  async handleError(socket, message, context, error) {
    logSocketHandlerError(logger, `${this.handlerName} failed`, {
      error: error.message,
      stack: error.stack,
      messageType: message?.event,
      userId: context.user?.id,
      socketId: socket?.id
    }, error);

    const denial = error.code === CONVERSATION_ACCESS_DENIED_CODE ? conversationAccessDenial(error) : null;
    const hasClientDetails = denial ? error instanceof SocketClientError
      : isRoomAuthorityPrepareRefusalCode(error.code) || DELIVERY_ERROR_CODES_WITH_DETAILS.has(error.code);
    let details = hasClientDetails ? error.details ?? null : null;
    if (denial) {
      details = details === null ? { reason: denial.reason } : {
        ...assertRoomAuthorityPrepareRefusal(details),
        details: { reason: denial.reason }
      };
    }

    await sendError(socket, {
      code: typeof error?.code === 'string' && error.code ? error.code : 'E2EE_DELIVERY_ERROR',
      message: denial ? denial.message : clientSocketErrorMessage(error),
      id: message?.id,
      details
    });
  }
}

export class E2eePrepareCreateRoomConversationMlsHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eePrepareCreateRoomConversationMls',
      responseEvent: 'e2eeRoomConversationMlsCreatePrepared',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eePrepareCreateRoomConversationMls');
        return prepareCreateRoomConversationMlsGroup(input);
      }
    });
  }
}

export class E2eeCommitCreateRoomConversationMlsHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeCommitCreateRoomConversationMls',
      responseEvent: 'e2eeRoomConversationMlsCreated',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeCommitCreateRoomConversationMls');
        return commitCreateRoomConversationMlsGroup(input);
      }
    });
  }
}

export class E2eePrepareRoomConversationExternalJoinHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eePrepareRoomConversationExternalJoin',
      responseEvent: 'e2eeRoomConversationExternalJoinPrepared',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eePrepareRoomConversationExternalJoin');
        return prepareRoomConversationExternalJoin(input);
      }
    });
  }
}

export class E2eePrepareRoomConversationPendingAddExternalJoinHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eePrepareRoomConversationPendingAddExternalJoin',
      responseEvent: 'e2eeRoomConversationPendingAddExternalJoinPrepared',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eePrepareRoomConversationPendingAddExternalJoin');
        return prepareRoomConversationPendingAddExternalJoin(input);
      }
    });
  }
}

export class E2eeCommitRoomConversationPendingAddExternalJoinHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeCommitRoomConversationPendingAddExternalJoin',
      responseEvent: 'e2eeRoomConversationPendingAddExternalJoinCommitted',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeCommitRoomConversationPendingAddExternalJoin');
        return commitRoomConversationPendingAddExternalJoin(input);
      }
    });
  }
}

export class E2eePrepareRoomConversationMemberRemoveHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eePrepareRoomConversationMemberRemove',
      responseEvent: 'e2eeRoomConversationMemberRemovePrepared',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eePrepareRoomConversationMemberRemove');
        return prepareRoomConversationMemberRemove(input);
      }
    });
  }
}

export class E2eeCommitRoomConversationMemberRemoveHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeCommitRoomConversationMemberRemove',
      responseEvent: 'e2eeRoomConversationMemberRemoved',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeCommitRoomConversationMemberRemove');
        return commitRoomConversationMemberRemove(input);
      }
    });
  }
}

export class E2eePrepareRoomConversationSelfUpdateHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eePrepareRoomConversationSelfUpdate',
      responseEvent: 'e2eeRoomConversationSelfUpdatePrepared',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eePrepareRoomConversationSelfUpdate');
        return prepareRoomConversationSelfUpdate(input);
      }
    });
    this.requiredPermissions = [];
    this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_E2EE_DELIVERY;
  }
}

export class E2eeCommitRoomConversationSelfUpdateHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeCommitRoomConversationSelfUpdate',
      responseEvent: 'e2eeRoomConversationSelfUpdated',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeCommitRoomConversationSelfUpdate');
        return commitRoomConversationSelfUpdate(input);
      }
    });
    this.requiredPermissions = [];
    this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_E2EE_DELIVERY;
  }
}

export class E2eePrepareRoomConversationDeviceRemoveHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eePrepareRoomConversationDeviceRemove',
      responseEvent: 'e2eeRoomConversationDeviceRemovePrepared',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eePrepareRoomConversationDeviceRemove');
        return prepareRoomConversationDeviceRemove(input);
      }
    });
  }
}

export class E2eeCommitRoomConversationDeviceRemoveHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeCommitRoomConversationDeviceRemove',
      responseEvent: 'e2eeRoomConversationDeviceRemoved',
      executeDelivery: async (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeCommitRoomConversationDeviceRemove');
        const result = await commitRoomConversationDeviceRemove(input);
        const finalized = await finalizePendingDeviceRevocation({
          serverProfileId: result.serverProfileId,
          deviceId: result.targetDeviceId
        });
        result.revocationFinalized = finalized !== null && finalized.userId === input.userId;
        if (finalized) {
          await broadcastE2eeEventToUser({
            userId: finalized.userId,
            event: 'e2eeUserDeviceIdentityChanged',
            data: {
              serverProfileId: finalized.serverProfileId,
              userId: finalized.userId,
              device: finalized.device,
              revokedDeviceIds: [finalized.device.deviceId],
              affectedRoomIds: [],
              previousUserIdentityRoot: finalized.activeRoot,
              activeUserIdentityRoot: finalized.activeRoot,
              localUser: true
            }
          });
        }
        return result;
      }
    });
  }
}

export class E2eePrepareRoomConversationMemberSelfRemoveHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eePrepareRoomConversationMemberSelfRemove',
      responseEvent: 'e2eeRoomConversationMemberSelfRemovePrepared',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eePrepareRoomConversationMemberSelfRemove');
        return prepareRoomConversationMemberSelfRemove(input);
      }
    });
  }
}

export class E2eeUploadRoomConversationMemberSelfRemoveHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeUploadRoomConversationMemberSelfRemove',
      responseEvent: 'e2eeRoomConversationMemberSelfRemoveUploaded',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeUploadRoomConversationMemberSelfRemove');
        return uploadRoomConversationMemberSelfRemove(input);
      }
    });
  }
}

export class E2eePrepareRoomConversationMemberSelfRemoveDrainHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eePrepareRoomConversationMemberSelfRemoveDrain',
      responseEvent: 'e2eeRoomConversationMemberSelfRemoveDrainPrepared',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eePrepareRoomConversationMemberSelfRemoveDrain');
        return prepareRoomConversationMemberSelfRemoveDrain(input);
      }
    });
  }
}

export class E2eeCommitRoomConversationMemberSelfRemoveDrainHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeCommitRoomConversationMemberSelfRemoveDrain',
      responseEvent: 'e2eeRoomConversationMemberSelfRemoveDrained',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeCommitRoomConversationMemberSelfRemoveDrain');
        return commitRoomConversationMemberSelfRemoveDrain(input);
      }
    });
  }
}

export class E2eeCommitRoomConversationExternalJoinHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeCommitRoomConversationExternalJoin',
      responseEvent: 'e2eeRoomConversationExternalJoinCommitted',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeCommitRoomConversationExternalJoin');
        return commitRoomConversationExternalJoin(input);
      }
    });
  }
}

export class E2eePrepareIdentityReplacementRoomJoinHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eePrepareIdentityReplacementRoomJoin',
      responseEvent: 'e2eeIdentityReplacementRoomJoinPrepared',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eePrepareIdentityReplacementRoomJoin');
        return prepareIdentityReplacementRoomJoin(input);
      }
    });
  }
}

export class E2eeCommitIdentityReplacementRoomJoinHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeCommitIdentityReplacementRoomJoin',
      responseEvent: 'e2eeIdentityReplacementRoomJoinCommitted',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeCommitIdentityReplacementRoomJoin');
        return commitIdentityReplacementRoomJoin(input);
      }
    });
  }
}

export class E2eeStoreIdentityReplacementRoomNoticeHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeStoreIdentityReplacementRoomNotice',
      responseEvent: 'e2eeIdentityReplacementRoomNoticeStored',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeStoreIdentityReplacementRoomNotice');
        return storeIdentityReplacementRoomNotice(input);
      }
    });
  }
}

export class E2eePrepareIdentityReplacementRoomRemoveHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eePrepareIdentityReplacementRoomRemove',
      responseEvent: 'e2eeIdentityReplacementRoomRemovePrepared',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eePrepareIdentityReplacementRoomRemove');
        return prepareIdentityReplacementRoomRemove(input);
      }
    });
  }
}

export class E2eeCommitIdentityReplacementRoomRemoveHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeCommitIdentityReplacementRoomRemove',
      responseEvent: 'e2eeIdentityReplacementRoomRemoveCommitted',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeCommitIdentityReplacementRoomRemove');
        return commitIdentityReplacementRoomRemove(input);
      }
    });
  }
}

export class E2eeGetIdentityReplacementRoomMlsStateHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeGetIdentityReplacementRoomMlsState',
      responseEvent: 'e2eeIdentityReplacementRoomMlsState',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeGetIdentityReplacementRoomMlsState');
        return getIdentityReplacementRoomMlsState(input);
      }
    });
  }
}

export class E2eeGetRoomConversationMlsStateHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeGetRoomConversationMlsState',
      responseEvent: 'e2eeRoomConversationMlsState',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeGetRoomConversationMlsState');
        return getRoomConversationMlsState(input);
      }
    });
  }
}

export class E2eeGetRoomGroupSequenceHighWaterMarkHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeGetRoomGroupSequenceHighWaterMark',
      responseEvent: 'e2eeRoomGroupSequenceHighWaterMark',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeGetRoomGroupSequenceHighWaterMark');
        return getRoomGroupSequenceHighWaterMark(input);
      }
    });
    this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_E2EE_DELIVERY_GAP_POLL;
  }
}

export class E2eePublishRoomConversationExternalJoinInfoHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eePublishRoomConversationExternalJoinInfo',
      responseEvent: 'e2eeRoomConversationExternalJoinInfoPublished',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eePublishRoomConversationExternalJoinInfo');
        return publishRoomConversationExternalJoinInfo(input);
      }
    });
  }
}

export class E2eeReserveEncryptedRoomEventSequenceHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeReserveEncryptedRoomEventSequence',
      responseEvent: 'e2eeEncryptedRoomEventSequenceReserved',
      parksOnConnection: true,
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeReserveEncryptedRoomEventSequence');
        return reserveEncryptedRoomEventSequence(input);
      }
    });
  }
}

export class E2eeSendEncryptedEventHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeSendEncryptedRoomEvent',
      responseEvent: 'e2eeEncryptedRoomEventCommitted',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeSendEncryptedRoomEvent');
        return sendEncryptedRoomEvent(input);
      }
    });
  }

}

export class E2eeSendEncryptedProtocolControlEventHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeSendEncryptedRoomProtocolControlEvent',
      responseEvent: 'e2eeEncryptedRoomProtocolControlEventStored',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeSendEncryptedRoomProtocolControlEvent');
        return sendEncryptedRoomProtocolControlEvent(input);
      }
    });
  }
}

export class E2eeGetEncryptedHistoryPageHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeGetEncryptedRoomHistoryPage',
      responseEvent: 'e2eeEncryptedRoomHistoryPage',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeGetEncryptedRoomHistoryPage');
        return getEncryptedRoomHistoryPage(input);
      }
    });
  }
}

export class E2eeGetRoomSecurityNoticesHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeGetRoomSecurityNotices',
      responseEvent: 'e2eeRoomSecurityNotices',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeGetRoomSecurityNotices');
        return getRoomSecurityNotices(input);
      }
    });
  }
}

export class E2eeSendEphemeralRoomEventHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeSendEphemeralRoomEvent',
      responseEvent: 'e2eeEphemeralRoomEventSent',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeSendEphemeralRoomEvent');
        return sendEphemeralRoomEvent(input);
      }
    });
    this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_E2EE_EPHEMERAL;
  }
}

export class E2eeGetEncryptedRoomCatchUpPageHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeGetEncryptedRoomCatchUpPage',
      responseEvent: 'e2eeEncryptedRoomCatchUpPage',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeGetEncryptedRoomCatchUpPage');
        return getEncryptedRoomCatchUpPage(input);
      }
    });
    this.requiredPermissions = [];
  }
}

export class E2eeGetRoomOwnerAuthorityHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeGetRoomOwnerAuthority',
      responseEvent: 'e2eeRoomOwnerAuthority',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeGetRoomOwnerAuthority');
        return getRoomOwnerAuthority(input);
      }
    });
    this.requiredPermissions = [];
  }
}

export class E2eeMarkEncryptedEventsReadHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeMarkEncryptedRoomEventsRead',
      responseEvent: 'e2eeEncryptedRoomEventsRead',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeMarkEncryptedRoomEventsRead');
        return markEncryptedRoomEventsRead(input);
      }
    });
  }
}

export class E2eeGetEncryptedUnreadCountsHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeGetEncryptedRoomUnreadCounts',
      responseEvent: 'e2eeEncryptedRoomUnreadCounts',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeGetEncryptedRoomUnreadCounts');
        return getEncryptedRoomUnreadCounts(input);
      }
    });
  }
}

export class E2eeInitEncryptedFileUploadHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeInitEncryptedRoomFileUpload',
      responseEvent: 'e2eeEncryptedRoomFileUploadSessionCreated',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeInitEncryptedRoomFileUpload');
        return initEncryptedRoomFileUpload(input);
      }
    });
    this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_FILE_UPLOAD;
  }

  async execute(socket, message, context) {
    const connection = initializeE2eeSocketDeviceOwner(socket);
    if (connection.retired) return null;
    if (
      socket.pendingEncryptedUploadId ||
      socket.activeEncryptedUploadSessionId ||
      socket.pendingForumUploadId ||
      socket.activeForumUploadSession
    ) {
      throw Object.assign(new Error('Another upload is in progress'), { code: UPLOAD_CHUNK_REFUSAL_CODES.socketBusy });
    }
    let completeCleanup;
    let failCleanup;
    observeSocketDeviceWork(connection, new Promise((resolve, reject) => {
      completeCleanup = resolve;
      failCleanup = reject;
    }));
    try {
      const data = await this.executeDelivery({
        userId: context.user.id,
        data: message.data
      });
      const discardUpload = async bindingError => {
        try {
          await discardEncryptedFileUploadSession({ userId: context.user.id, uploadId: data.uploadId });
        } catch (disposalError) {
          const failure = bindingError === undefined ? disposalError
            : new AggregateError([bindingError, disposalError], 'Encrypted upload binding and disposal failed');
          failCleanup(failure);
          throw failure;
        }
      };
      let binding;
      try {
        binding = await rememberDeliverySocketDevice(socket, context.user.id, this.metadata.event, message.data);
      } catch (error) {
        await discardUpload(error);
        throw error;
      }
      if (connection.retired || binding.status === 'connection-retired') {
        await discardUpload();
        return null;
      }
      try {
        bindEncryptedFileUploadSession({ userId: context.user.id, uploadId: data.uploadId, socket });
        await this.sendSuccess(socket, {
          event: this.metadata.responseEvent,
          data,
          id: message.id
        });
        return {
          event: this.metadata.event,
          responseEvent: this.metadata.responseEvent,
          uploadId: data.uploadId
        };
      } catch (error) {
        await discardUpload(error);
        throw error;
      }
    } finally {
      completeCleanup();
    }
  }
}

export class E2eeCompleteEncryptedFileUploadHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeCompleteEncryptedRoomFileUpload',
      responseEvent: 'e2eeEncryptedFileUploaded',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeCompleteEncryptedRoomFileUpload');
        return completeEncryptedFileUpload(input);
      }
    });
  }

  async execute(socket, message, context) {
    const uploadId = requireUuid(message.data.uploadId, 'uploadId');
    try {
      return await super.execute(socket, message, context);
    } finally {
      if (socket.activeEncryptedUploadSessionId === uploadId) delete socket.activeEncryptedUploadSessionId;
      if (socket.pendingEncryptedUploadId === uploadId) delete socket.pendingEncryptedUploadId;
    }
  }
}

export class E2eeDiscardEncryptedFileUploadHandler extends BaseHandler {
  constructor() {
    super();
    this.auditLog = false;
    this.handlerName = this.constructor.name;
    this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_E2EE_DELIVERY;
    this.metadata = {
      event: 'e2eeDiscardEncryptedRoomFileUpload',
      category: 'e2ee',
      responseEvent: 'e2eeEncryptedRoomFileUploadDiscarded'
    };
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    assertRoomConversationV2Data(message.data, 'e2eeDiscardEncryptedRoomFileUpload');
  }

  async execute(socket, message, context) {
    const uploadId = requireUuid(message.data.uploadId, 'uploadId');
    const ownsUpload = socket.activeEncryptedUploadSessionId === uploadId || socket.pendingEncryptedUploadId === uploadId;
    const discarded = ownsUpload ? await discardEncryptedFileUploadSession({ userId: context.user.id, uploadId }) : false;
    if (socket.activeEncryptedUploadSessionId === uploadId) {
      delete socket.activeEncryptedUploadSessionId;
    }
    if (socket.pendingEncryptedUploadId === uploadId) {
      delete socket.pendingEncryptedUploadId;
    }
    const data = {
      uploadId,
      discarded
    };
    await this.sendSuccess(socket, {
      event: this.metadata.responseEvent,
      data,
      id: message.id
    });
    return {
      event: this.metadata.event,
      responseEvent: this.metadata.responseEvent,
      uploadId,
      discarded
    };
  }
}

export class E2eeDeleteEncryptedFileAttachmentHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeDeleteEncryptedRoomFileAttachment',
      responseEvent: 'e2eeEncryptedRoomFileAttachmentDeleted',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeDeleteEncryptedRoomFileAttachment');
        return deleteEncryptedRoomFileAttachment(input);
      }
    });
  }
}

export class E2eeCreateEncryptedAttachmentDownloadTicketHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeCreateEncryptedRoomAttachmentDownloadTicket',
      responseEvent: 'e2eeEncryptedRoomAttachmentDownloadTicketCreated',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeCreateEncryptedRoomAttachmentDownloadTicket');
        return createEncryptedRoomAttachmentDownloadTicket(input);
      }
    });
  }
}

export class E2eeCreateHistoryTransferRequestHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeCreateRoomHistoryTransferRequest',
      responseEvent: 'e2eeRoomHistoryTransferRequestCreated',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeCreateRoomHistoryTransferRequest');
        return createRoomHistoryTransferRequest(input).then(async (result) => {
          if (result.request.transferKind === 'linked_device') await broadcastE2eeEventToUser({ userId: input.userId, event: 'e2eeRoomHistoryTransferRequestPending', data: { serverProfileId: result.serverProfileId, roomId: result.request.roomId, requestId: result.request.requestId, transferKind: result.request.transferKind, requesterDeviceId: result.request.requesterDeviceId } });
          return result;
        });
      }
    });
  }
}

export class E2eeListHistoryTransferRequestsHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeListRoomHistoryTransferRequests',
      responseEvent: 'e2eeRoomHistoryTransferRequests',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeListRoomHistoryTransferRequests');
        return listRoomHistoryTransferRequests(input);
      }
    });
  }
}

export class E2eeSubmitHistoryTransferGrantHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeSubmitRoomHistoryTransferGrant',
      responseEvent: 'e2eeRoomHistoryTransferGrantSubmitted',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeSubmitRoomHistoryTransferGrant');
        return submitRoomHistoryTransferGrant(input);
      }
    });
  }

  async execute(socket, message, context) {
    const data = await this.executeDelivery({
      userId: context.user.id,
      data: message.data
    });
    if (data.status === 'permission-denied') {
      await sendError(socket, {
        code: this.permissionDeniedCode,
        message: 'member history grants require e2ee.recovery.grant',
        id: message.id
      });
      return null;
    }
    if (message.data.transferKind === 'linked_device' && data.grant.grantChunkIndex === data.grant.grantChunkCount - 1) {
      await broadcastE2eeEventToUser({ userId: context.user.id, event: 'e2eeRoomHistoryTransferRequestDecided', data: { serverProfileId: data.serverProfileId, roomId: message.data.roomId, requestId: message.data.requestId, transferKind: message.data.transferKind, outcome: 'ready' } });
    }
    const binding = await rememberDeliverySocketDevice(socket, context.user.id, this.metadata.event, message.data);
    if (binding.status === 'connection-retired') return null;
    await this.sendSuccess(socket, {
      event: this.metadata.responseEvent,
      data,
      id: message.id
    });
    return {
      event: this.metadata.event,
      responseEvent: this.metadata.responseEvent
    };
  }
}

export class E2eeGetHistoryTransferGrantsHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeGetRoomHistoryTransferGrants',
      responseEvent: 'e2eeRoomHistoryTransferGrants',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeGetRoomHistoryTransferGrants');
        return getRoomHistoryTransferGrants(input);
      }
    });
  }
}

export class E2eeRejectHistoryTransferRequestHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({
      event: 'e2eeRejectRoomHistoryTransferRequest',
      responseEvent: 'e2eeRoomHistoryTransferRequestRejected',
      executeDelivery: (input) => {
        assertRoomConversationV2Data(input.data, 'e2eeRejectRoomHistoryTransferRequest');
        return rejectRoomHistoryTransferRequest(input).then(async (result) => {
          if (result.request.transferKind === 'linked_device') await broadcastE2eeEventToUser({ userId: result.request.requesterUserId, event: 'e2eeRoomHistoryTransferRequestDecided', data: { serverProfileId: result.serverProfileId, roomId: result.request.roomId, requestId: result.request.requestId, transferKind: result.request.transferKind, outcome: result.request.status } });
          return result;
        });
      }
    });
  }
}

export class E2eeAcquireAuthorityTransitionHandler extends E2eeDeliveryBaseHandler {
  constructor() { super({ event: 'e2eeAcquireAuthorityTransition', responseEvent: 'e2eeAuthorityTransition', executeDelivery: enqueueAuthorityTransition }); }
}
export class E2eeGetAuthorityTransitionHandler extends E2eeDeliveryBaseHandler {
  constructor() { super({ event: 'e2eeGetAuthorityTransition', responseEvent: 'e2eeAuthorityTransition', executeDelivery: readAuthorityTransition }); }
}
export class E2eeSealAuthorityTransitionHandler extends E2eeDeliveryBaseHandler {
  constructor() { super({ event: 'e2eeSealAuthorityTransition', responseEvent: 'e2eeAuthorityTransition', executeDelivery: sealAuthorityTransition }); }
}
export class E2eeCancelAuthorityTransitionHandler extends E2eeDeliveryBaseHandler {
  constructor() { super({ event: 'e2eeCancelAuthorityTransition', responseEvent: 'e2eeAuthorityTransition', executeDelivery: cancelAuthorityTransition }); }
}

export class E2eeCompleteHistoryTransferImportHandler extends E2eeDeliveryBaseHandler {
  constructor() {
    super({ event: 'e2eeCompleteRoomHistoryTransferImport', responseEvent: 'e2eeRoomHistoryTransferImportCompleted', executeDelivery: (input) => {
      assertRoomConversationV2Data(input.data, 'e2eeCompleteRoomHistoryTransferImport');
      return completeRoomHistoryTransferImport(input);
    } });
    this.requiredPermissions = [];
  }
}
