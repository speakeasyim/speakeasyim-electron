import {
  E2eeAbandonIdentityReplacementHandler,
  E2eeApproveDeviceLinkRequestHandler,
  E2eeBeginIdentityReplacementHandler,
  E2eeCompleteIdentityReplacementHandler,
  E2eeCreateAccountReauthTokenHandler,
  E2eeCreateDeviceLinkRequestHandler,
  E2eeGetDeviceStateHandler,
  E2eeGetDeviceLinkDecisionHandler,
  E2eeListDevicesHandler,
  E2eeRegisterFirstDeviceHandler,
  E2eeRejectDeviceLinkRequestHandler
} from './E2eeDeviceHandlers.js';
import {
  E2eeCommitCreateRoomConversationMlsHandler,
  E2eeCommitIdentityReplacementRoomJoinHandler,
  E2eeCommitIdentityReplacementRoomRemoveHandler,
  E2eeCommitRoomConversationMemberSelfRemoveDrainHandler,
  E2eeCommitRoomConversationMemberRemoveHandler,
  E2eeCommitRoomConversationPendingAddExternalJoinHandler,
  E2eeCommitRoomConversationExternalJoinHandler,
  E2eeCompleteEncryptedFileUploadHandler,
  E2eeCreateEncryptedAttachmentDownloadTicketHandler,
  E2eeCreateHistoryTransferRequestHandler,
  E2eeCompleteHistoryTransferImportHandler,
  E2eeDeleteEncryptedFileAttachmentHandler,
  E2eeDiscardEncryptedFileUploadHandler,
  E2eeGetRoomGroupSequenceHighWaterMarkHandler,
  E2eeGetRoomConversationMlsStateHandler,
  E2eeGetIdentityReplacementRoomMlsStateHandler,
  E2eeGetEncryptedHistoryPageHandler,
  E2eeGetRoomOwnerAuthorityHandler,
  E2eeGetEncryptedRoomCatchUpPageHandler,
  E2eeSendEphemeralRoomEventHandler,
  E2eeGetEncryptedUnreadCountsHandler,
  E2eeGetRoomSecurityNoticesHandler,
  E2eeGetHistoryTransferGrantsHandler,
  E2eeInitEncryptedFileUploadHandler,
  E2eeListHistoryTransferRequestsHandler,
  E2eeMarkEncryptedEventsReadHandler,
  E2eePrepareIdentityReplacementRoomJoinHandler,
  E2eePrepareIdentityReplacementRoomRemoveHandler,
  E2eeCommitRoomConversationDeviceRemoveHandler,
  E2eePrepareRoomConversationSelfUpdateHandler,
  E2eeCommitRoomConversationSelfUpdateHandler,
  E2eePrepareRoomConversationDeviceRemoveHandler,
  E2eePrepareRoomConversationMemberSelfRemoveDrainHandler,
  E2eePrepareRoomConversationMemberSelfRemoveHandler,
  E2eePrepareRoomConversationMemberRemoveHandler,
  E2eePrepareRoomConversationPendingAddExternalJoinHandler,
  E2eePrepareRoomConversationExternalJoinHandler,
  E2eePrepareCreateRoomConversationMlsHandler,
  E2eePublishRoomConversationExternalJoinInfoHandler,
  E2eeAcquireAuthorityTransitionHandler,
  E2eeGetAuthorityTransitionHandler,
  E2eeSealAuthorityTransitionHandler,
  E2eeCancelAuthorityTransitionHandler,

  E2eeRejectHistoryTransferRequestHandler,
  E2eeReserveEncryptedRoomEventSequenceHandler,
  E2eeSendEncryptedEventHandler,
  E2eeSendEncryptedProtocolControlEventHandler,
  E2eeStoreIdentityReplacementRoomNoticeHandler,
  E2eeSubmitHistoryTransferGrantHandler,
  E2eeUploadRoomConversationMemberSelfRemoveHandler
} from './E2eeDeliveryHandlers.js';
import {
  E2eeFetchRecoveryBackupHandler,
  E2eeUploadRecoveryHistoryRecordsHandler,
  E2eeGetRecoveryHistoryCoverageHandler,
  E2eeGetRecoveryHistoryPageHandler,
  E2eeSettleRecoveryHistoryRestoreHandler,
  E2eeFinishRecoveryLoginHandler,
  E2eeFinishRecoveryRegistrationHandler,
  E2eeCreateThresholdRecoveryRequestHandler,
  E2eeGetRecoveryAdminStateHandler,
  E2eeGetRecoveryMetadataHandler,
  E2eeRegisterRecoveredDeviceHandler,
  E2eeEnrollRecoveryProviderKeyHandler,
  E2eeSubmitRecoveryProviderCheckHandler,
  E2eeSubmitRecoveryProviderWarningOverrideHandler,
  E2eeSubmitThresholdRecoveryApprovalHandler,
  E2eeStartRecoveryLoginHandler,
  E2eeStartRecoveryRegistrationHandler,
  E2eeSubmitRecoveryConsentHandler,
  E2eeUpdateRecoveryPolicyHandler,
  E2eeUploadRecoveryBackupHandler
} from './E2eeRecoveryHandlers.js';
import {
  E2eeFetchRootEscrowBlobHandler,
  E2eeListPendingDeviceRevocationsHandler,
  E2eeListRootDelegationCertificatesHandler,
  E2eeRevokeRootDelegationCertificateHandler,
  E2eeStoreRootDelegationCertificateHandler,
  E2eeStoreRootEscrowBlobHandler
} from './E2eeRootAuthorityHandlers.js';
import { ListAccountDeletionTasksHandler } from './AccountDeletionHandlers.js';

function createE2eeHandlers() {
  return [
    new ListAccountDeletionTasksHandler(),
    new E2eeGetDeviceStateHandler(),
    new E2eeGetDeviceLinkDecisionHandler(),
    new E2eeRegisterFirstDeviceHandler(),
    new E2eeCreateAccountReauthTokenHandler(),
    new E2eeBeginIdentityReplacementHandler(),
    new E2eeCompleteIdentityReplacementHandler(),
    new E2eeAbandonIdentityReplacementHandler(),
    new E2eeCreateDeviceLinkRequestHandler(),
    new E2eeApproveDeviceLinkRequestHandler(),
    new E2eeRejectDeviceLinkRequestHandler(),
    new E2eeListDevicesHandler(),
    new E2eeListRootDelegationCertificatesHandler(),
    new E2eeStoreRootDelegationCertificateHandler(),
    new E2eeRevokeRootDelegationCertificateHandler(),
    new E2eeListPendingDeviceRevocationsHandler(),
    new E2eeStoreRootEscrowBlobHandler(),
    new E2eeFetchRootEscrowBlobHandler(),
    new E2eeAcquireAuthorityTransitionHandler(),
    new E2eeGetAuthorityTransitionHandler(),
    new E2eeSealAuthorityTransitionHandler(),
    new E2eeCancelAuthorityTransitionHandler(),

    new E2eeGetRoomConversationMlsStateHandler(),
    new E2eeGetRoomGroupSequenceHighWaterMarkHandler(),
    new E2eePublishRoomConversationExternalJoinInfoHandler(),
    new E2eePrepareCreateRoomConversationMlsHandler(),
    new E2eeCommitCreateRoomConversationMlsHandler(),
    new E2eePrepareRoomConversationPendingAddExternalJoinHandler(),
    new E2eeCommitRoomConversationPendingAddExternalJoinHandler(),
    new E2eePrepareRoomConversationMemberRemoveHandler(),
    new E2eeCommitRoomConversationMemberRemoveHandler(),
    new E2eePrepareRoomConversationDeviceRemoveHandler(),
    new E2eeCommitRoomConversationDeviceRemoveHandler(),
    new E2eePrepareRoomConversationSelfUpdateHandler(),
    new E2eeCommitRoomConversationSelfUpdateHandler(),
    new E2eePrepareRoomConversationMemberSelfRemoveHandler(),
    new E2eeUploadRoomConversationMemberSelfRemoveHandler(),
    new E2eePrepareRoomConversationMemberSelfRemoveDrainHandler(),
    new E2eeCommitRoomConversationMemberSelfRemoveDrainHandler(),
    new E2eePrepareRoomConversationExternalJoinHandler(),
    new E2eeCommitRoomConversationExternalJoinHandler(),
    new E2eePrepareIdentityReplacementRoomJoinHandler(),
    new E2eeCommitIdentityReplacementRoomJoinHandler(),
    new E2eeStoreIdentityReplacementRoomNoticeHandler(),
    new E2eePrepareIdentityReplacementRoomRemoveHandler(),
    new E2eeCommitIdentityReplacementRoomRemoveHandler(),
    new E2eeGetIdentityReplacementRoomMlsStateHandler(),
    new E2eeReserveEncryptedRoomEventSequenceHandler(),
    new E2eeSendEncryptedEventHandler(),
    new E2eeSendEncryptedProtocolControlEventHandler(),
    new E2eeGetEncryptedHistoryPageHandler(),
    new E2eeGetRoomSecurityNoticesHandler(),
    new E2eeGetRoomOwnerAuthorityHandler(),
    new E2eeGetEncryptedRoomCatchUpPageHandler(),
    new E2eeSendEphemeralRoomEventHandler(),
    new E2eeMarkEncryptedEventsReadHandler(),
    new E2eeGetEncryptedUnreadCountsHandler(),
    new E2eeInitEncryptedFileUploadHandler(),
    new E2eeDiscardEncryptedFileUploadHandler(),
    new E2eeCompleteEncryptedFileUploadHandler(),
    new E2eeDeleteEncryptedFileAttachmentHandler(),
    new E2eeCreateEncryptedAttachmentDownloadTicketHandler(),
    new E2eeCreateHistoryTransferRequestHandler(),
    new E2eeCompleteHistoryTransferImportHandler(),
    new E2eeListHistoryTransferRequestsHandler(),
    new E2eeSubmitHistoryTransferGrantHandler(),
    new E2eeGetHistoryTransferGrantsHandler(),
    new E2eeRejectHistoryTransferRequestHandler(),
    new E2eeGetRecoveryMetadataHandler(),
    new E2eeStartRecoveryRegistrationHandler(),
    new E2eeFinishRecoveryRegistrationHandler(),
    new E2eeStartRecoveryLoginHandler(),
    new E2eeFinishRecoveryLoginHandler(),
    new E2eeUploadRecoveryBackupHandler(),
    new E2eeFetchRecoveryBackupHandler(),
    new E2eeUploadRecoveryHistoryRecordsHandler(),
    new E2eeGetRecoveryHistoryCoverageHandler(),
    new E2eeGetRecoveryHistoryPageHandler(),
    new E2eeSettleRecoveryHistoryRestoreHandler(),
    new E2eeSubmitRecoveryConsentHandler(),
    new E2eeCreateThresholdRecoveryRequestHandler(),
    new E2eeSubmitThresholdRecoveryApprovalHandler(),
    new E2eeSubmitRecoveryProviderCheckHandler(),
    new E2eeSubmitRecoveryProviderWarningOverrideHandler(),
    new E2eeRegisterRecoveredDeviceHandler(),
    new E2eeGetRecoveryAdminStateHandler(),
    new E2eeUpdateRecoveryPolicyHandler(),
    new E2eeEnrollRecoveryProviderKeyHandler()
  ];
}

export function registerE2eeHandlers(router) {
  const handlers = createE2eeHandlers();
  const registeredHandlers = [];
  for (const handler of handlers) {
    const metadata = handler.getMetadata();
    router.registerHandler(metadata.event, handler);
    registeredHandlers.push({
      event: metadata.event,
      handler: handler.constructor.name,
      category: metadata.category
    });
  }

  return registeredHandlers;
}

export const E2EE_MESSAGE_TYPES = [
  ...createE2eeHandlers().map((handler) => handler.getMetadata().event)
];

export default {
  registerE2eeHandlers,
  E2EE_MESSAGE_TYPES
};
