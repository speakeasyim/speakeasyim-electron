/* tslint:disable */
/* eslint-disable */
export function initializeProfileStorage(payload: any): any;
export function createDevice(payload: any): any;
export function assertDeviceStored(payload: any): any;
export function listStoredDevices(payload: any): any;
export function getDeviceRootKeyStatus(payload: any): any;
export function getOwnRoomAdmissionAuthorizationSignerCertificateChain(payload: any): any;
export function createLinkedDeviceCredential(payload: any): any;
export function importLinkedDeviceCredential(payload: any): any;
export function prepareRoomConversationMlsBootstrap(payload: any): any;
export function prepareRoomConversationMlsExternalJoin(payload: any): any;
export function discardRoomConversationMlsPendingState(payload: any): any;
export function listPendingRoomConversationMlsStates(payload: any): any;
export function compareRoomConversationMlsGroupContext(payload: any): any;
export function detachRoomConversationMlsState(payload: any): any;
export function hasGroupState(payload: any): any;
export function applyRoomConversationMlsCommit(payload: any): any;
export function observeRoomConversationMlsGroup(payload: any): any;
export function publishRoomConversationMlsExternalJoinInfo(payload: any): any;
export function validateRoomConversationMlsCommit(payload: any): any;
export function prepareRoomConversationMlsRemovalCommit(payload: any): any;
export function proposeRoomConversationMlsSelfRemove(payload: any): any;
export function validateRoomConversationMlsProposal(payload: any): any;
export function stageRoomConversationMlsSelectedProposalCommit(payload: any): any;
export function stageRoomConversationMlsDirectRemoveNoCache(payload: any): any;
export function stageRoomConversationMlsSelfUpdate(payload: any): any;
export function finalizeRoomConversationMlsStagedCommit(payload: any): any;
export function discardRoomConversationMlsStagedCommit(payload: any): any;
export function finalizeRoomConversationMlsPendingState(payload: any): any;
export function encryptApplicationEvent(payload: any): any;
export function decryptApplicationEvent(payload: any): any;
export function stageDecryptApplicationEvents(payload: any): any;
export function verifyRoomAdmissionAuthorization(payload: any): any;
export function getPinnedUserRoot(payload: any): any;
export function pinUserRootIfAbsent(payload: any): any;
export function applyVerifiedRootRotationToPin(payload: any): any;
export function replacePinnedUserRoot(payload: any): any;
export function generateUserRootIdentity(payload: any): any;
export function createRootDelegationCertificate(payload: any): any;
export function createRootDelegationCertificateWithStoredRoot(payload: any): any;
export function finalizeStagedDecryptBatch(payload: any): any;
export function discardStagedDecryptBatch(payload: any): any;
export function exportRoomConversationSecret(payload: any): any;
export function exportRoomMediaEpoch(payload: any): any;
export function sealToDevice(payload: any): any;
export function openDeviceSeal(payload: any): any;
export function signDevicePayload(payload: any): any;
export function verifyDeviceSignature(payload: any): any;
export function canonicalizeRoomAdmissionAuthorization(payload: any): any;
export function verifyRootDelegationChain(payload: any): any;
export function createRootRevocation(payload: any): any;
export function createRootRevocationWithDevice(payload: any): any;
export function verifyRootRevocation(payload: any): any;
export function createRootEscrowEnrollment(payload: any): any;
export function createRootEscrowEnrollmentWithStoredRoot(payload: any): any;
export function verifyRootEscrowEnrollment(payload: any): any;
export function canonicalizeRootEscrowEnvelope(payload: any): any;
export function openRootEscrow(payload: any): any;
export function sealWebclientMasterKey(payload: any): any;
export function openWebclientMasterKey(payload: any): any;
export function restoreReplacementDevice(payload: any): any;
export function deleteGroupState(payload: any): any;
export function createRootRotation(payload: any): any;
export function verifyRootRotation(payload: any): any;
export function canonicalizeRootDelegationCertificate(payload: any): any;
export function canonicalizeRootRevocation(payload: any): any;
export function canonicalizeRootRotation(payload: any): any;
export function generateRootRecoveryPhrase(payload: any): any;
export function sealRootEscrow(payload: any): any;
export function sealRootEscrowWithStoredRoot(payload: any): any;
export function retireRoomConversationMlsStateForMembershipLoss(payload: any): any;
export function recoveryOpaqueCreateServerSetup(payload: any): any;
export function startOpaqueRecoveryRegistration(payload: any): any;
export function migrateProfileRecordsToV3(payload: any): any;
export function recoveryOpaqueServerStartRegistration(payload: any): any;
export function finishOpaqueRecoveryRegistration(payload: any): any;
export function recoveryOpaqueServerFinishRegistration(payload: any): any;
export function startOpaqueRecoveryLogin(payload: any): any;
export function recoveryOpaqueServerStartLogin(payload: any): any;
export function finishOpaqueRecoveryLogin(payload: any): any;
export function recoveryOpaqueServerFinishLogin(payload: any): any;
export function retireRoomConversationMlsEpochs(payload: any): any;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly applyRoomConversationMlsCommit: (a: any) => [number, number, number];
  readonly applyVerifiedRootRotationToPin: (a: any) => [number, number, number];
  readonly assertDeviceStored: (a: any) => [number, number, number];
  readonly canonicalizeRoomAdmissionAuthorization: (a: any) => [number, number, number];
  readonly canonicalizeRootDelegationCertificate: (a: any) => [number, number, number];
  readonly canonicalizeRootEscrowEnvelope: (a: any) => [number, number, number];
  readonly canonicalizeRootRevocation: (a: any) => [number, number, number];
  readonly canonicalizeRootRotation: (a: any) => [number, number, number];
  readonly compareRoomConversationMlsGroupContext: (a: any) => [number, number, number];
  readonly createDevice: (a: any) => [number, number, number];
  readonly createLinkedDeviceCredential: (a: any) => [number, number, number];
  readonly createRootDelegationCertificate: (a: any) => [number, number, number];
  readonly createRootDelegationCertificateWithStoredRoot: (a: any) => [number, number, number];
  readonly createRootEscrowEnrollment: (a: any) => [number, number, number];
  readonly createRootEscrowEnrollmentWithStoredRoot: (a: any) => [number, number, number];
  readonly createRootRevocation: (a: any) => [number, number, number];
  readonly createRootRevocationWithDevice: (a: any) => [number, number, number];
  readonly createRootRotation: (a: any) => [number, number, number];
  readonly decryptApplicationEvent: (a: any) => [number, number, number];
  readonly deleteGroupState: (a: any) => [number, number, number];
  readonly detachRoomConversationMlsState: (a: any) => [number, number, number];
  readonly discardRoomConversationMlsPendingState: (a: any) => [number, number, number];
  readonly discardRoomConversationMlsStagedCommit: (a: any) => [number, number, number];
  readonly discardStagedDecryptBatch: (a: any) => [number, number, number];
  readonly encryptApplicationEvent: (a: any) => [number, number, number];
  readonly exportRoomConversationSecret: (a: any) => [number, number, number];
  readonly exportRoomMediaEpoch: (a: any) => [number, number, number];
  readonly finalizeRoomConversationMlsPendingState: (a: any) => [number, number, number];
  readonly finalizeRoomConversationMlsStagedCommit: (a: any) => [number, number, number];
  readonly finalizeStagedDecryptBatch: (a: any) => [number, number, number];
  readonly finishOpaqueRecoveryLogin: (a: any) => [number, number, number];
  readonly finishOpaqueRecoveryRegistration: (a: any) => [number, number, number];
  readonly generateRootRecoveryPhrase: (a: any) => [number, number, number];
  readonly generateUserRootIdentity: (a: any) => [number, number, number];
  readonly getDeviceRootKeyStatus: (a: any) => [number, number, number];
  readonly getOwnRoomAdmissionAuthorizationSignerCertificateChain: (a: any) => [number, number, number];
  readonly getPinnedUserRoot: (a: any) => [number, number, number];
  readonly hasGroupState: (a: any) => [number, number, number];
  readonly importLinkedDeviceCredential: (a: any) => [number, number, number];
  readonly initializeProfileStorage: (a: any) => [number, number, number];
  readonly listPendingRoomConversationMlsStates: (a: any) => [number, number, number];
  readonly listStoredDevices: (a: any) => [number, number, number];
  readonly migrateProfileRecordsToV3: (a: any) => [number, number, number];
  readonly observeRoomConversationMlsGroup: (a: any) => [number, number, number];
  readonly openDeviceSeal: (a: any) => [number, number, number];
  readonly openRootEscrow: (a: any) => [number, number, number];
  readonly openWebclientMasterKey: (a: any) => [number, number, number];
  readonly pinUserRootIfAbsent: (a: any) => [number, number, number];
  readonly prepareRoomConversationMlsBootstrap: (a: any) => [number, number, number];
  readonly prepareRoomConversationMlsExternalJoin: (a: any) => [number, number, number];
  readonly prepareRoomConversationMlsRemovalCommit: (a: any) => [number, number, number];
  readonly proposeRoomConversationMlsSelfRemove: (a: any) => [number, number, number];
  readonly publishRoomConversationMlsExternalJoinInfo: (a: any) => [number, number, number];
  readonly recoveryOpaqueCreateServerSetup: (a: any) => [number, number, number];
  readonly recoveryOpaqueServerFinishLogin: (a: any) => [number, number, number];
  readonly recoveryOpaqueServerFinishRegistration: (a: any) => [number, number, number];
  readonly recoveryOpaqueServerStartLogin: (a: any) => [number, number, number];
  readonly recoveryOpaqueServerStartRegistration: (a: any) => [number, number, number];
  readonly replacePinnedUserRoot: (a: any) => [number, number, number];
  readonly restoreReplacementDevice: (a: any) => [number, number, number];
  readonly retireRoomConversationMlsEpochs: (a: any) => [number, number, number];
  readonly retireRoomConversationMlsStateForMembershipLoss: (a: any) => [number, number, number];
  readonly sealRootEscrow: (a: any) => [number, number, number];
  readonly sealRootEscrowWithStoredRoot: (a: any) => [number, number, number];
  readonly sealToDevice: (a: any) => [number, number, number];
  readonly sealWebclientMasterKey: (a: any) => [number, number, number];
  readonly signDevicePayload: (a: any) => [number, number, number];
  readonly stageDecryptApplicationEvents: (a: any) => [number, number, number];
  readonly stageRoomConversationMlsDirectRemoveNoCache: (a: any) => [number, number, number];
  readonly stageRoomConversationMlsSelectedProposalCommit: (a: any) => [number, number, number];
  readonly stageRoomConversationMlsSelfUpdate: (a: any) => [number, number, number];
  readonly startOpaqueRecoveryLogin: (a: any) => [number, number, number];
  readonly startOpaqueRecoveryRegistration: (a: any) => [number, number, number];
  readonly validateRoomConversationMlsCommit: (a: any) => [number, number, number];
  readonly validateRoomConversationMlsProposal: (a: any) => [number, number, number];
  readonly verifyDeviceSignature: (a: any) => [number, number, number];
  readonly verifyRoomAdmissionAuthorization: (a: any) => [number, number, number];
  readonly verifyRootDelegationChain: (a: any) => [number, number, number];
  readonly verifyRootEscrowEnrollment: (a: any) => [number, number, number];
  readonly verifyRootRevocation: (a: any) => [number, number, number];
  readonly verifyRootRotation: (a: any) => [number, number, number];
  readonly __wbindgen_malloc: (a: number, b: number) => number;
  readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
  readonly __wbindgen_exn_store: (a: number) => void;
  readonly __externref_table_alloc: () => number;
  readonly __wbindgen_export_4: WebAssembly.Table;
  readonly __externref_table_dealloc: (a: number) => void;
  readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;
/**
* Instantiates the given `module`, which can either be bytes or
* a precompiled `WebAssembly.Module`.
*
* @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
*
* @returns {InitOutput}
*/
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
* If `module_or_path` is {RequestInfo} or {URL}, makes a request and
* for everything else, calls `WebAssembly.instantiate` directly.
*
* @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
*
* @returns {Promise<InitOutput>}
*/
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
