export const RECOVERY_MAX_BACKUP_CIPHERTEXT_BYTES = 32 * 1024 * 1024;

export const RECOVERY_OPAQUE_BINARY_BYTES = Object.freeze({
  serverSetup: 128,
  opaqueServerPublicKey: 32,
  registrationRequest: 32,
  registrationResponse: 64,
  registrationUpload: 192,
  opaqueRecord: 192,
  credentialRequest: 96,
  serverLoginState: 128,
  credentialResponse: 320,
  credentialFinalization: 64
});

export const RECOVERY_OPAQUE_CREDENTIAL_IDENTIFIER_BYTES = Object.freeze({
  minBytes: 1,
  maxBytes: 512
});

export const RECOVERY_BACKUP_NONCE_BYTES = 12;
export const RECOVERY_SHA256_BYTES = 32;
export const RECOVERY_ED25519_SIGNATURE_BYTES = 64;
export const RECOVERY_PROVIDER_ASSERTION_NONCE_BYTES = 24;
export const RECOVERY_HISTORY_NONCE_BYTES = 12;
export const RECOVERY_HISTORY_MAX_BATCH_ROWS = 64;
export const RECOVERY_HISTORY_MAX_RECORD_CIPHERTEXT_BYTES = 2_484_204;
export const RECOVERY_HISTORY_MAX_BATCH_CIPHERTEXT_BYTES = 2_600_000;
export const RECOVERY_HISTORY_MAX_COVERAGE_IDS = 200;
export const RECOVERY_HISTORY_MAX_PAGE_ROWS = 64;
