use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};

use crate::{E2eeMlsError, E2eeMlsResult, SignedRootDelegationCertificateV1};

pub const DEVICE_CREDENTIAL_VERSION: &str = "speakeasy-device-credential-v2";
pub const AAD_PROTOCOL: &str = "speakeasy-e2ee-v1";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnsignedDeviceCredentialV1 {
    pub server_profile_id: String,
    pub user_id: String,
    pub device_id: String,
    pub device_identity_public_key: String,
    pub user_identity_public_key: String,
    pub user_identity_generation: u32,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SpeakeasyDeviceCredentialV1 {
    pub credential_version: String,
    pub server_profile_id: String,
    pub user_id: String,
    pub user_identity_public_key: Vec<u8>,
    pub user_identity_generation: u32,
    pub device_id: String,
    pub device_identity_public_key: Vec<u8>,
    pub device_label: String,
    pub created_at: String,
    pub device_signature_by_user_identity_key: Vec<u8>,
    #[serde(default)]
    pub issuer_certificate_chain: Vec<SignedRootDelegationCertificateV1>,
}

impl SpeakeasyDeviceCredentialV1 {
    pub fn unsigned_payload(&self) -> UnsignedDeviceCredentialV1 {
        UnsignedDeviceCredentialV1 {
            server_profile_id: self.server_profile_id.clone(),
            user_id: self.user_id.clone(),
            device_id: self.device_id.clone(),
            device_identity_public_key: URL_SAFE_NO_PAD.encode(&self.device_identity_public_key),
            user_identity_public_key: URL_SAFE_NO_PAD.encode(&self.user_identity_public_key),
            user_identity_generation: self.user_identity_generation,
            created_at: self.created_at.clone(),
        }
    }

    pub fn validate_shape(&self) -> E2eeMlsResult<()> {
        validate_required_string("credentialVersion", &self.credential_version)?;
        validate_required_string("serverProfileId", &self.server_profile_id)?;
        validate_required_string("userId", &self.user_id)?;
        validate_required_bytes("userIdentityPublicKey", &self.user_identity_public_key, 32)?;
        if self.user_identity_generation < 1 {
            return Err(E2eeMlsError::MissingRequiredField {
                field: "userIdentityGeneration",
            });
        }
        validate_required_string("deviceId", &self.device_id)?;
        validate_required_bytes(
            "deviceIdentityPublicKey",
            &self.device_identity_public_key,
            32,
        )?;
        validate_required_string("deviceLabel", &self.device_label)?;
        validate_required_string("createdAt", &self.created_at)?;
        validate_required_bytes(
            "deviceSignatureByUserIdentityKey",
            &self.device_signature_by_user_identity_key,
            64,
        )?;
        if self.issuer_certificate_chain.len() > 1 {
            return Err(E2eeMlsError::InvalidRequiredField {
                field: "issuerCertificateChain",
                reason: "credential issuer chain must contain zero or one certificate",
            });
        }
        for certificate in &self.issuer_certificate_chain {
            certificate
                .validate()
                .map_err(|_| E2eeMlsError::InvalidRequiredField {
                    field: "issuerCertificateChain",
                    reason: "invalid issuer certificate",
                })?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SpeakeasyMlsAadV1 {
    pub protocol: String,
    pub server_profile_id: String,
    pub room_id: String,
    pub mls_group_id: Vec<u8>,
    pub group_sequence: u64,
    pub epoch: u64,
    pub event_kind: SpeakeasyMlsEventKindV1,
    pub sender_user_id: String,
    pub sender_device_id: String,
    pub client_event_id: String,
    pub created_at: String,
}

impl SpeakeasyMlsAadV1 {
    pub fn validate_shape(&self) -> E2eeMlsResult<()> {
        validate_required_string("protocol", &self.protocol)?;
        if self.protocol != AAD_PROTOCOL {
            return Err(E2eeMlsError::AadProtocolMismatch {
                expected: AAD_PROTOCOL.to_string(),
                actual: self.protocol.clone(),
            });
        }
        validate_required_string("serverProfileId", &self.server_profile_id)?;
        validate_required_string("roomId", &self.room_id)?;
        validate_required_nonempty_bytes("mlsGroupId", &self.mls_group_id)?;
        validate_required_string("senderUserId", &self.sender_user_id)?;
        validate_required_string("senderDeviceId", &self.sender_device_id)?;
        validate_required_string("clientEventId", &self.client_event_id)?;
        validate_required_string("createdAt", &self.created_at)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum SpeakeasyMlsEventKindV1 {
    MlsProposal,
    MlsCommit,
    MlsWelcome,
    Application,
    HistoryRequest,
    HistoryGrant,
    DeviceNotice,
}

pub fn canonical_protocol_bytes<T: Serialize>(value: &T) -> E2eeMlsResult<Vec<u8>> {
    serde_json::to_vec(value).map_err(|error| E2eeMlsError::SerializationFailed {
        reason: error.to_string(),
    })
}

pub fn validate_required_string(field: &'static str, value: &str) -> E2eeMlsResult<()> {
    if value.is_empty() {
        return Err(E2eeMlsError::MissingRequiredField { field });
    }
    Ok(())
}

pub fn validate_required_bytes(
    field: &'static str,
    value: &[u8],
    expected_len: usize,
) -> E2eeMlsResult<()> {
    validate_required_nonempty_bytes(field, value)?;
    if value.len() != expected_len {
        return Err(E2eeMlsError::InvalidRequiredField {
            field,
            reason: "unexpected byte length",
        });
    }
    Ok(())
}

pub fn validate_required_nonempty_bytes(field: &'static str, value: &[u8]) -> E2eeMlsResult<()> {
    if value.is_empty() {
        return Err(E2eeMlsError::MissingRequiredField { field });
    }
    Ok(())
}
