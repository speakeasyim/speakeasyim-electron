use thiserror::Error;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum E2eeMlsError {
    #[error("missing required field: {field}")]
    MissingRequiredField { field: &'static str },

    #[error("invalid required field: {field}: {reason}")]
    InvalidRequiredField {
        field: &'static str,
        reason: &'static str,
    },

    #[error("aad protocol mismatch: expected {expected}, actual {actual}")]
    AadProtocolMismatch { expected: String, actual: String },

    #[error("proposal denied: {reason}")]
    ProposalDenied { reason: &'static str },

    #[error("storage transaction is not open: {transaction_id}")]
    StorageTransactionMissing { transaction_id: u64 },

    #[error("group state is not stored: {mls_group_id_hex}")]
    GroupStateMissing { mls_group_id_hex: String },

    #[error("cryptographic operation failed: {reason}")]
    CryptoFailed { reason: String },

    #[error("serialization failed: {reason}")]
    SerializationFailed { reason: String },
}

pub type E2eeMlsResult<T> = Result<T, E2eeMlsError>;
