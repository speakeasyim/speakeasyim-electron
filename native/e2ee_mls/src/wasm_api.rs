use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::convert::Infallible;
use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use mls_rs::client_builder::{MlsConfig, PaddingMode};
use mls_rs::extension::built_in::ExternalPubExt;
use mls_rs::external_client::{ExternalClient, ExternalReceivedMessage, ExternalSnapshot};
use mls_rs::group::proposal::Proposal;
use mls_rs::group::{CachedProposal, CommitEffect, ExportedTree, ProposalSender, ReceivedMessage};
use mls_rs::identity::SigningIdentity;
use mls_rs::mls_rs_codec::{self, MlsDecode, MlsEncode};
use mls_rs::mls_rules::{CommitOptions, DefaultMlsRules, EncryptionOptions};
use mls_rs::{
    CipherSuite as MlsCipherSuite, Client, ExtensionList, GroupStateStorage, IdentityProvider,
    KeyPackageStorage, MlsMessage,
};
use mls_rs_core::crypto::{
    CipherSuite, CipherSuiteProvider, CryptoProvider, HpkeCiphertext, HpkePublicKey, HpkeSecretKey,
    SignaturePublicKey, SignatureSecretKey,
};
use mls_rs_core::extension::{ExtensionError, ExtensionType, MlsExtension};
use mls_rs_core::group::{EpochRecord, GroupState, Member};
use mls_rs_core::identity::{CredentialType, MemberValidationContext};
use mls_rs_core::key_package::KeyPackageData;
use mls_rs_core::time::MlsTime;
use mls_rs_crypto_rustcrypto::RustCryptoProvider;
use opaque_ke::{
    CipherSuite as OpaqueCipherSuite, ClientLogin, ClientLoginFinishParameters, ClientRegistration,
    ClientRegistrationFinishParameters, CredentialFinalization, CredentialRequest,
    CredentialResponse, RegistrationRequest, RegistrationResponse, RegistrationUpload,
    Ristretto255, ServerLogin, ServerLoginParameters, ServerRegistration, ServerSetup, TripleDh,
};
use rand08::rngs::OsRng;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wasm_bindgen::prelude::*;
use zeroize::{Zeroize, Zeroizing};

use crate::root_signing::{
    decode_public_key as root_decode_public_key, decode_root_escrow_ciphertext,
    decode_root_escrow_nonce, decode_root_escrow_salt, decode_root_key_record,
    decode_secret_key as root_decode_secret_key, decode_signature as root_decode_signature,
    derive_root_escrow_kek, encode_root_key_record, normalize_root_recovery_phrase,
    root_escrow_aead_open, root_escrow_aead_seal, root_escrow_envelope_canonical_hash,
    validate_root_escrow_envelope_shape, verify_credential_signature_with_chain,
    RootDelegationCertificateV1, RootEscrowEnrollmentV1, RootEscrowEnvelopeV1, RootKeyRecordV1,
    RevokedCertificateV1, RootRevocationV1, RootRotationV1, RootSigningError, SignedRootDelegationCertificateV1,
    VerifyRootDelegationChainInputV1, VerifyRootDelegationChainOutputV1,
    ROOT_DELEGATION_CERTIFICATE_KIND, ROOT_ESCROW_ENROLLMENT_KIND, ROOT_ESCROW_KDF_PROFILE,
    ROOT_ESCROW_KIND, ROOT_ESCROW_NONCE_LEN, ROOT_ESCROW_SALT_LEN, ROOT_KEY_RECORD_KIND,
};
use crate::{
    canonical_protocol_bytes, validate_required_string, E2eeMlsError, SpeakeasyDeviceCredentialV1,
    SpeakeasyMlsAadV1, SpeakeasyMlsEventKindV1, UnsignedDeviceCredentialV1, AAD_PROTOCOL,
    DEVICE_CREDENTIAL_VERSION, SPEAKEASY_MLS_CIPHERSUITE,
};









mod mls_state_codec_v3;





const SENDER_GENERATION_ROTATE_AT: u32 = 768;
const SENDER_GENERATION_BUDGET: u32 = 1000;

const MLS_PROTOCOL_VERSION: &str = "mls-1.0";
const ROOM_ADMISSION_AUTHORIZATION_KIND: &str = "private_room_admission_v1";
const KEYED_STORAGE_RECORD_VERSION: &str = "speakeasy-e2ee-keyed-profile-record-v3";
const STORAGE_BACKEND_INDEXEDDB: &str = "indexeddb";
const STORAGE_KEY_BYTES: usize = 32;
const MAX_EXPORT_SECRET_LENGTH: usize = 4096;
const ROOM_MEDIA_EXPORT_LABEL: &[u8] = b"speakeasy-media-v4";
const ROOM_MEDIA_BASE_KEY_BYTES: usize = 32;
const SPEAKEASY_GROUP_CONTEXT_EXTENSION_TYPE: ExtensionType = ExtensionType::new(65011);
const ROOM_CONVERSATION_GROUP_CONTEXT_VERSION: &str = "speakeasy-room-conversation-mls-v2";
const LINK_ROOT_UNCONFIRMED_CODE: &str = "link_root_unconfirmed";
const ROOT_PINNED_ROOT_MISMATCH_CODE: &str = "root_signing_pinned_root_mismatch";
const ROOM_HISTORY_ROOT_UNVERIFIABLE_CODE: &str = "room_history_root_unverifiable";
const RECOVERY_OPAQUE_KDF_PROFILE: &str = "argon2id-rfc9106-v1-m65536-t3-p4";
const RECOVERY_OPAQUE_ARGON2_MEMORY_COST_KIB: u32 = 65_536;
const RECOVERY_OPAQUE_ARGON2_TIME_COST: u32 = 3;
const RECOVERY_OPAQUE_ARGON2_PARALLELISM: u32 = 4;
// webclient master-key escrow: interactive Argon2id profile, deliberately
// cheaper than the recovery profile because this KDF runs at every webclient
// session unlock (including mobile browsers), not at rare recovery events.
const WEBCLIENT_MASTER_KEY_KIND: &str = "webclient_master_key_escrow_v1";
const WEBCLIENT_MASTER_KEY_KDF_PROFILE: &str = "argon2id-rfc9106-v1-m19456-t2-p1";
const WEBCLIENT_MASTER_KEY_ARGON2_MEMORY_COST_KIB: u32 = 19_456;
const WEBCLIENT_MASTER_KEY_ARGON2_TIME_COST: u32 = 2;
const WEBCLIENT_MASTER_KEY_ARGON2_PARALLELISM: u32 = 1;
const WEBCLIENT_MASTER_KEY_KEK_LEN: usize = 32;
const WEBCLIENT_MASTER_KEY_HKDF_INFO: &[u8] = b"speakeasy-webclient-master-key-escrow-v1";

struct SpeakeasyRecoveryOpaqueSuite;

impl OpaqueCipherSuite for SpeakeasyRecoveryOpaqueSuite {
    type OprfCs = Ristretto255;
    type KeyExchange = TripleDh<Ristretto255, sha2::Sha512>;
    type Ksf = opaque_ke::argon2::Argon2<'static>;
}

fn recovery_opaque_argon2id() -> opaque_ke::argon2::Argon2<'static> {
    let params = opaque_ke::argon2::Params::new(
        RECOVERY_OPAQUE_ARGON2_MEMORY_COST_KIB,
        RECOVERY_OPAQUE_ARGON2_TIME_COST,
        RECOVERY_OPAQUE_ARGON2_PARALLELISM,
        None,
    )
    .expect("fixed recovery Argon2id KDF parameters must be valid");
    opaque_ke::argon2::Argon2::new(
        opaque_ke::argon2::Algorithm::Argon2id,
        opaque_ke::argon2::Version::V0x13,
        params,
    )
}

thread_local! {
    static RUNTIME: RefCell<Option<WasmMlsRuntime>> = const { RefCell::new(None) };
    static STAGED_DECRYPT_BATCH: RefCell<Option<StagedDecryptBatch>> = const { RefCell::new(None) };
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ApiFailure {
    code: String,
    message: String,
}

#[derive(Debug, Clone)]
struct ApiError {
    code: &'static str,
    message: String,
}

impl ApiError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn missing(field: &'static str) -> Self {
        Self::new(
            "missing_required_field",
            format!("missing required field: {field}"),
        )
    }

    fn invalid(field: &'static str, reason: &'static str) -> Self {
        Self::new(
            "invalid_required_field",
            format!("invalid required field: {field}: {reason}"),
        )
    }
}

impl From<E2eeMlsError> for ApiError {
    fn from(error: E2eeMlsError) -> Self {
        match error {
            E2eeMlsError::MissingRequiredField { field } => Self::missing(field),
            E2eeMlsError::InvalidRequiredField { field, reason } => Self::invalid(field, reason),
            E2eeMlsError::AadProtocolMismatch { .. } => {
                Self::invalid("protocol", "unsupported aad protocol")
            }
            E2eeMlsError::ProposalDenied { .. } => {
                Self::new("proposal_denied", "proposal was denied")
            }
            E2eeMlsError::StorageTransactionMissing { .. } => Self::new(
                "storage_transaction_missing",
                "storage transaction is not open",
            ),
            E2eeMlsError::GroupStateMissing { .. } => {
                Self::new("group_state_missing", "group state is not stored")
            }
            E2eeMlsError::CryptoFailed { .. } => {
                Self::new("crypto_failed", "cryptographic operation failed")
            }
            E2eeMlsError::SerializationFailed { .. } => {
                Self::new("serialization_failed", "protocol serialization failed")
            }
        }
    }
}

impl From<RootSigningError> for ApiError {
    fn from(error: RootSigningError) -> Self {
        Self::new(error.code(), error.message().to_string())
    }
}

fn js_error(error: ApiError) -> JsValue {
    serde_wasm_bindgen::to_value(&ApiFailure {
        code: error.code.to_string(),
        message: error.message,
    })
    .unwrap_or_else(|_| JsValue::from_str("e2ee wasm error"))
}

fn parse_input<T: DeserializeOwned>(payload: JsValue) -> Result<T, JsValue> {
    let json_value: serde_json::Value =
        serde_wasm_bindgen::from_value(payload).map_err(|error| {
            js_error(ApiError::new(
                "invalid_request",
                format!("invalid input object: {error}"),
            ))
        })?;
    serde_json::from_value(json_value).map_err(|error| {
        js_error(ApiError::new(
            "invalid_request",
            format!("invalid input object: {error}"),
        ))
    })
}

fn to_js<T: Serialize>(value: &T) -> Result<JsValue, JsValue> {
    let serializer = serde_wasm_bindgen::Serializer::new()
        .serialize_missing_as_null(true)
        .serialize_maps_as_objects(true);
    value.serialize(&serializer).map_err(|_| {
        js_error(ApiError::new(
            "serialization_failed",
            "protocol serialization failed",
        ))
    })
}

fn execute<I, O>(
    payload: JsValue,
    operation: impl FnOnce(I) -> Result<O, ApiError>,
) -> Result<JsValue, JsValue>
where
    I: DeserializeOwned,
    O: Serialize,
{
    let input = parse_input(payload)?;
    let output = operation(input).map_err(js_error)?;
    to_js(&output)
}

fn execute_with_storage_changes<I, O>(
    payload: JsValue,
    operation: impl FnOnce(I) -> Result<O, ApiError>,
) -> Result<JsValue, JsValue>
where
    I: DeserializeOwned,
    O: Serialize,
{
    let input = parse_input(payload)?;
    let output = operation(input).map_err(js_error)?;
    let storage_changes = with_runtime_mut(emit_scoped_storage_changes).map_err(js_error)?;
    let mut value = serde_json::to_value(output).map_err(|_| {
        js_error(ApiError::new(
            "serialization_failed",
            "protocol serialization failed",
        ))
    })?;
    let object = value.as_object_mut().ok_or_else(|| {
        js_error(ApiError::new(
            "serialization_failed",
            "protocol serialization failed",
        ))
    })?;
    object.insert(
        "storageChanges".to_string(),
        serde_json::to_value(storage_changes).map_err(|_| {
            js_error(ApiError::new(
                "serialization_failed",
                "protocol serialization failed",
            ))
        })?,
    );
    to_js(&value)
}

fn with_runtime_mut<O>(
    operation: impl FnOnce(&mut WasmMlsRuntime) -> Result<O, ApiError>,
) -> Result<O, ApiError> {
    RUNTIME.with(|runtime| {
        let mut runtime = runtime.borrow_mut();
        let runtime = runtime.as_mut().ok_or_else(|| {
            ApiError::new(
                "runtime_not_initialized",
                "profile storage is not initialized",
            )
        })?;
        operation(runtime)
    })
}

fn with_runtime<O>(
    operation: impl FnOnce(&WasmMlsRuntime) -> Result<O, ApiError>,
) -> Result<O, ApiError> {
    RUNTIME.with(|runtime| {
        let runtime = runtime.borrow();
        let runtime = runtime.as_ref().ok_or_else(|| {
            ApiError::new(
                "runtime_not_initialized",
                "profile storage is not initialized",
            )
        })?;
        operation(runtime)
    })
}

fn validate_protocol_version(value: &str) -> Result<(), ApiError> {
    if value != MLS_PROTOCOL_VERSION {
        return Err(ApiError::invalid(
            "protocolVersion",
            "unsupported protocol version",
        ));
    }
    Ok(())
}

fn validate_ciphersuite(value: &str) -> Result<(), ApiError> {
    if value != SPEAKEASY_MLS_CIPHERSUITE {
        return Err(ApiError::invalid("ciphersuite", "unsupported ciphersuite"));
    }
    Ok(())
}

fn decode_b64url(field: &'static str, value: &str) -> Result<Vec<u8>, ApiError> {
    if value.is_empty() {
        return Err(ApiError::missing(field));
    }
    if value.contains('=') {
        return Err(ApiError::invalid(field, "base64url must be unpadded"));
    }
    URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| ApiError::invalid(field, "invalid base64url"))
}

fn decode_nullable_b64url_value(
    field: &'static str,
    value: &serde_json::Value,
) -> Result<Option<Vec<u8>>, ApiError> {
    match value {
        serde_json::Value::Null => Ok(None),
        serde_json::Value::String(text) => decode_b64url(field, text).map(Some),
        _ => Err(ApiError::invalid(
            field,
            "expected base64url string or null",
        )),
    }
}

fn encode_b64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Serde helper for persisted keyed-record byte fields: unpadded base64url
/// strings instead of serde's default JSON integer arrays. Storage-only —
/// protocol types whose serde shape feeds `canonical_protocol_bytes`
/// (credential signatures) must never use this.
mod b64_field {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&URL_SAFE_NO_PAD.encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
        let value = String::deserialize(deserializer)?;
        if value.contains('=') {
            return Err(serde::de::Error::custom("base64url must be unpadded"));
        }
        URL_SAFE_NO_PAD
            .decode(&value)
            .map_err(|_| serde::de::Error::custom("invalid base64url"))
    }
}

mod optional_b64_field {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(
        bytes: &Option<Vec<u8>>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        match bytes {
            Some(bytes) => serializer.serialize_some(&URL_SAFE_NO_PAD.encode(bytes)),
            None => serializer.serialize_none(),
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Vec<u8>>, D::Error> {
        let value = Option::<String>::deserialize(deserializer)?;
        let Some(value) = value else {
            return Ok(None);
        };
        if value.contains('=') {
            return Err(serde::de::Error::custom("base64url must be unpadded"));
        }
        URL_SAFE_NO_PAD
            .decode(&value)
            .map(Some)
            .map_err(|_| serde::de::Error::custom("invalid base64url"))
    }
}

fn opaque_error() -> ApiError {
    ApiError::new(
        "opaque_recovery_failed",
        "OPAQUE recovery protocol operation failed",
    )
}

fn decode_json_b64url<T: DeserializeOwned>(
    field: &'static str,
    value: &str,
) -> Result<T, ApiError> {
    let bytes = decode_b64url(field, value)?;
    serde_json::from_slice(&bytes).map_err(|_| ApiError::invalid(field, "invalid protocol object"))
}

fn encode_json_b64url<T: Serialize>(value: &T) -> Result<String, ApiError> {
    let bytes = serde_json::to_vec(value)
        .map_err(|_| ApiError::new("serialization_failed", "protocol serialization failed"))?;
    Ok(encode_b64url(&bytes))
}

fn suite_provider() -> Result<<RustCryptoProvider as CryptoProvider>::CipherSuiteProvider, ApiError>
{
    let provider =
        RustCryptoProvider::with_enabled_cipher_suites(vec![CipherSuite::CURVE25519_AES128]);
    provider
        .cipher_suite_provider(CipherSuite::CURVE25519_AES128)
        .ok_or_else(|| ApiError::invalid("ciphersuite", "unsupported ciphersuite"))
}

fn crypto_error() -> ApiError {
    ApiError::new("crypto_failed", "cryptographic operation failed")
}

fn mls_error(error: mls_rs::error::MlsError) -> ApiError {
    ApiError::new("crypto_failed", format!("MLS operation failed: {error}"))
}

fn application_decrypt_error(error: mls_rs::error::MlsError, prior_epoch: bool) -> ApiError {
    match error {
        mls_rs::error::MlsError::InvalidFutureGeneration(generation) => ApiError::new(
            "mls_generation_gap",
            format!("sender generation {generation} is beyond this device's ratchet window"),
        ),
        mls_rs::error::MlsError::MemberNotFound if prior_epoch => ApiError::new(
            "mls_sender_removed",
            "the sending device no longer holds its leaf in this group",
        ),
        other => mls_error(other),
    }
}

fn mls_codec_error(error: mls_rs::mls_rs_codec::Error) -> ApiError {
    ApiError::new(
        "serialization_failed",
        format!("MLS serialization failed: {error}"),
    )
}

fn mls_extension_error(error: ExtensionError) -> ApiError {
    ApiError::new(
        "serialization_failed",
        format!("MLS extension serialization failed: {error:?}"),
    )
}

fn random_bytes(len: usize) -> Result<Vec<u8>, ApiError> {
    suite_provider()?
        .random_bytes_vec(len)
        .map_err(|_| crypto_error())
}

fn random_uuid_v4() -> Result<String, ApiError> {
    let mut bytes = random_bytes(16)?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    Ok(format!(
        "{}-{}-{}-{}-{}",
        hex::encode(&bytes[0..4]),
        hex::encode(&bytes[4..6]),
        hex::encode(&bytes[6..8]),
        hex::encode(&bytes[8..10]),
        hex::encode(&bytes[10..16])
    ))
}

fn aad_bytes(aad: &SpeakeasyMlsAadV1) -> Result<Vec<u8>, ApiError> {
    canonical_protocol_bytes(aad).map_err(ApiError::from)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApiDeviceCredentialV1 {
    credential_version: String,
    server_profile_id: String,
    user_id: String,
    user_identity_public_key: String,
    user_identity_generation: u32,
    device_id: String,
    device_identity_public_key: String,
    device_label: String,
    created_at: String,
    device_signature_by_user_identity_key: String,
    #[serde(default)]
    issuer_certificate_chain: Vec<SignedRootDelegationCertificateV1>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GroupMemberOutput {
    device_id: String,
    user_id: String,
    leaf_index: u32,
}

fn group_member_outputs(members: Vec<Member>) -> Result<Vec<GroupMemberOutput>, ApiError> {
    let mut output = members
        .into_iter()
        .map(|member| {
            let credential =
                crate::speakeasy_credential_from_signing_identity(member.signing_identity())
                    .map_err(ApiError::from)?;
            Ok(GroupMemberOutput {
                device_id: credential.device_id,
                user_id: credential.user_id,
                leaf_index: member.index(),
            })
        })
        .collect::<Result<Vec<_>, ApiError>>()?;
    output.sort_by(|left, right| left.leaf_index.cmp(&right.leaf_index));
    Ok(output)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HistoricalLeafFingerprint {
    user_id: String,
    device_id: String,
    bytes: Vec<u8>,
}

fn member_leaf_fingerprint(member: &Member) -> Result<HistoricalLeafFingerprint, ApiError> {
    let credential = crate::speakeasy_credential_from_signing_identity(member.signing_identity())
        .map_err(ApiError::from)?;
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"speakeasy-room-mls-leaf-fingerprint-v1");
    bytes.extend_from_slice(
        &member
            .signing_identity()
            .mls_encode_to_vec()
            .map_err(mls_codec_error)?,
    );
    bytes.extend_from_slice(
        &member
            .capabilities()
            .mls_encode_to_vec()
            .map_err(mls_codec_error)?,
    );
    bytes.extend_from_slice(
        &member
            .extensions()
            .mls_encode_to_vec()
            .map_err(mls_codec_error)?,
    );
    Ok(HistoricalLeafFingerprint {
        user_id: credential.user_id,
        device_id: credential.device_id,
        bytes,
    })
}

fn member_fingerprints_by_leaf_index(
    members: Vec<Member>,
) -> Result<BTreeMap<u32, HistoricalLeafFingerprint>, ApiError> {
    let mut fingerprints = BTreeMap::new();
    for member in members {
        if fingerprints
            .insert(member.index(), member_leaf_fingerprint(&member)?)
            .is_some()
        {
            return Err(ApiError::new(
                "identity_rejected",
                "duplicate room MLS leaf index",
            ));
        }
    }
    Ok(fingerprints)
}

fn signing_identity_fingerprint(signing_identity: &SigningIdentity) -> Result<Vec<u8>, ApiError> {
    signing_identity
        .mls_encode_to_vec()
        .map_err(mls_codec_error)
}

fn historical_signing_identity_fingerprints(
    members: Vec<Member>,
) -> Result<BTreeSet<Vec<u8>>, ApiError> {
    let mut fingerprints = BTreeSet::new();
    for member in members {
        fingerprints.insert(signing_identity_fingerprint(member.signing_identity())?);
    }
    Ok(fingerprints)
}

impl ApiDeviceCredentialV1 {
    fn from_core(credential: &SpeakeasyDeviceCredentialV1) -> Self {
        Self {
            credential_version: credential.credential_version.clone(),
            server_profile_id: credential.server_profile_id.clone(),
            user_id: credential.user_id.clone(),
            user_identity_public_key: encode_b64url(&credential.user_identity_public_key),
            user_identity_generation: credential.user_identity_generation,
            device_id: credential.device_id.clone(),
            device_identity_public_key: encode_b64url(&credential.device_identity_public_key),
            device_label: credential.device_label.clone(),
            created_at: credential.created_at.clone(),
            device_signature_by_user_identity_key: encode_b64url(
                &credential.device_signature_by_user_identity_key,
            ),
            issuer_certificate_chain: credential.issuer_certificate_chain.clone(),
        }
    }

    fn to_core(&self) -> Result<SpeakeasyDeviceCredentialV1, ApiError> {
        Ok(SpeakeasyDeviceCredentialV1 {
            credential_version: self.credential_version.clone(),
            server_profile_id: self.server_profile_id.clone(),
            user_id: self.user_id.clone(),
            user_identity_public_key: decode_b64url(
                "userIdentityPublicKey",
                &self.user_identity_public_key,
            )?,
            user_identity_generation: self.user_identity_generation,
            device_id: self.device_id.clone(),
            device_identity_public_key: decode_b64url(
                "deviceIdentityPublicKey",
                &self.device_identity_public_key,
            )?,
            device_label: self.device_label.clone(),
            created_at: self.created_at.clone(),
            device_signature_by_user_identity_key: decode_b64url(
                "deviceSignatureByUserIdentityKey",
                &self.device_signature_by_user_identity_key,
            )?,
            issuer_certificate_chain: self.issuer_certificate_chain.clone(),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoomConversationGroupContextV2 {
    extension_version: String,
    server_profile_id: String,
    room_id: String,
    mls_group_id: String,
    conversation_type: String,
    admission_authorization_required: bool,
    history_transfer_enabled: bool,
}

impl RoomConversationGroupContextV2 {
    fn validate_shape(&self) -> Result<(), ApiError> {
        validate_required_string("extensionVersion", &self.extension_version)
            .map_err(ApiError::from)?;
        validate_required_string("serverProfileId", &self.server_profile_id)
            .map_err(ApiError::from)?;
        validate_required_string("roomId", &self.room_id).map_err(ApiError::from)?;
        validate_required_string("mlsGroupId", &self.mls_group_id).map_err(ApiError::from)?;
        if self.extension_version != ROOM_CONVERSATION_GROUP_CONTEXT_VERSION {
            return Err(ApiError::invalid(
                "extensionVersion",
                "unsupported room conversation group context version",
            ));
        }
        if !matches!(
            self.conversation_type.as_str(),
            "text" | "direct" | "group_direct" | "voice"
        ) {
            return Err(ApiError::invalid(
                "conversationType",
                "room conversation MLS only supports text, direct, group_direct, and voice rooms",
            ));
        }
        decode_b64url("mlsGroupId", &self.mls_group_id)?;
        Ok(())
    }

    fn validate_group_id(&self, mls_group_id: &[u8]) -> Result<(), ApiError> {
        self.validate_shape()?;
        if decode_b64url("mlsGroupId", &self.mls_group_id)? != mls_group_id {
            return Err(ApiError::new("group_mismatch", "group identifier mismatch"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoomConversationIdentityAuthorityV2 {
    server_profile_id: String,
    room_id: String,
    revoked_device_ids: Vec<String>,
    revoked_certificates: Vec<RevokedCertificateV1>,
    devices: Vec<RoomConversationIdentityAuthorityDeviceV2>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoomConversationIdentityAuthorityDeviceV2 {
    user_id: String,
    device_id: String,
    credential: ApiDeviceCredentialV1,
    device_signing_public_key: String,
    user_identity_public_key: String,
    user_identity_generation: u32,
    trust_state: String,
}

#[derive(Debug, Clone)]
struct RoomConversationAuthorityDeviceCoreV2 {
    device_id: String,
    credential: SpeakeasyDeviceCredentialV1,
    device_signing_public_key: Vec<u8>,
}

struct ParsedRoomConversationAuthorityDevice {
    current_root: bool,
    trusted: bool,
    user_id: String,
    device_id: String,
    user_identity_generation: u32,
    credential: SpeakeasyDeviceCredentialV1,
    device_signing_public_key: Vec<u8>,
    user_identity_public_key: Vec<u8>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RoomConversationAuthorityDeviceAdmission {
    Admissible,
    Superseded,
    RootMismatch,
}

fn raise_user_generation(generations: &mut BTreeMap<String, u32>, user_id: &str, generation: u32) {
    let entry = generations.entry(user_id.to_string()).or_insert(generation);
    if generation > *entry {
        *entry = generation;
    }
}

fn is_successor_root_device(
    device: &ParsedRoomConversationAuthorityDevice,
    pin: Option<&TrustedUserRootRecordV1>,
    max_generation: u32,
) -> bool {
    device.user_identity_generation == max_generation
        && pin.map_or(true, |pin| max_generation > pin.root_generation)
}

fn classify_current_root_device(
    device: &ParsedRoomConversationAuthorityDevice,
    pin: Option<&TrustedUserRootRecordV1>,
    max_generation: u32,
    successor_roots: Option<&BTreeSet<Vec<u8>>>,
) -> RoomConversationAuthorityDeviceAdmission {
    if let Some(pin) = pin.filter(|pin| pin.root_generation == device.user_identity_generation) {
        return if pin.root_public_key == device.user_identity_public_key {
            RoomConversationAuthorityDeviceAdmission::Admissible
        } else {
            RoomConversationAuthorityDeviceAdmission::RootMismatch
        };
    }
    if !is_successor_root_device(device, pin, max_generation) {
        return RoomConversationAuthorityDeviceAdmission::Superseded;
    }
    if successor_roots.is_some_and(|roots| roots.len() == 1) {
        RoomConversationAuthorityDeviceAdmission::Admissible
    } else {
        RoomConversationAuthorityDeviceAdmission::RootMismatch
    }
}

#[derive(Debug, PartialEq, Eq)]
enum PinnedLeafRoot {
    Unpinned,
    Current(Vec<u8>),
    Superseded(Vec<u8>),
}

fn pinned_root_for_leaf(
    pin: Option<&TrustedUserRootRecordV1>,
    leaf_generation: u32,
    leaf_root_public_key: &[u8],
    highest_pre_commit_generation: Option<u32>,
) -> Result<PinnedLeafRoot, ApiError> {
    let Some(pin) = pin else {
        return Ok(PinnedLeafRoot::Unpinned);
    };
    if pin.root_generation <= leaf_generation {
        if pin.root_generation == leaf_generation && pin.root_public_key == leaf_root_public_key {
            return Ok(PinnedLeafRoot::Current(pin.root_public_key.clone()));
        }
        return Err(ApiError::new(
            ROOT_PINNED_ROOT_MISMATCH_CODE,
            "identity authority root contradicts the pinned user root",
        ));
    }
    if highest_pre_commit_generation.map_or(true, |generation| generation <= leaf_generation) {
        if let Some(root) = pin.superseded_roots.iter().find(|root|
            root.root_generation == leaf_generation && root.root_public_key == leaf_root_public_key
        ) {
            return Ok(PinnedLeafRoot::Superseded(root.root_public_key.clone()));
        }
    }
    Err(ApiError::new(
        ROOM_HISTORY_ROOT_UNVERIFIABLE_CODE,
        "replayed leaf root is not a root this device pinned before the user's newer root reached this room",
    ))
}

fn highest_generation_by_user(members: &[Member]) -> Result<BTreeMap<String, u32>, ApiError> {
    let mut generations = BTreeMap::new();
    for member in members {
        let credential = crate::speakeasy_credential_from_signing_identity(member.signing_identity())
            .map_err(ApiError::from)?;
        raise_user_generation(&mut generations, &credential.user_id, credential.user_identity_generation);
    }
    Ok(generations)
}

fn commit_attested_root(
    commit_identity_authority: &RoomConversationIdentityAuthorityV2,
    credential: &SpeakeasyDeviceCredentialV1,
    mls_signing_public_key: &[u8],
) -> Result<Vec<u8>, ApiError> {
    let refused = || ApiError::new(
        ROOM_HISTORY_ROOT_UNVERIFIABLE_CODE,
        "replayed leaf of a user this device has not pinned is not listed as trusted by the authority recorded for this commit",
    );
    let recorded = commit_identity_authority.devices.iter()
        .find(|recorded| recorded.device_id == credential.device_id).ok_or_else(refused)?;
    if recorded.user_id != credential.user_id
        || recorded.trust_state != "trusted"
        || recorded.user_identity_generation != credential.user_identity_generation
        || recorded.credential.to_core().map_err(|_| refused())? != *credential
        || decode_b64url("deviceSigningPublicKey", &recorded.device_signing_public_key).map_err(|_| refused())? != mls_signing_public_key
    {
        return Err(refused());
    }
    let root = decode_b64url("userIdentityPublicKey", &recorded.user_identity_public_key).map_err(|_| refused())?;
    if root != credential.user_identity_public_key {
        return Err(refused());
    }
    Ok(root)
}

#[derive(Clone, Debug)]
struct RoomConversationMlsIdentityProvider {
    server_profile_id: String,
    devices_by_id: BTreeMap<String, RoomConversationAuthorityDeviceCoreV2>,
    root_mismatch_device_ids: BTreeSet<String>,
    admissible_device_ids: BTreeSet<String>,
    revoked_device_ids: Vec<String>,
    revoked_certificates: Vec<RevokedCertificateV1>,
}

impl RoomConversationMlsIdentityProvider {
    // Pinning constructor: used on the profile-holding worker for the LOCAL
    // device's own group operations. Each user's root is TOFU-pinned in the
    // runtime and a per-call authority that contradicts the pin fails hard.
    fn new(
        runtime: &mut WasmMlsRuntime,
        authority: RoomConversationIdentityAuthorityV2,
    ) -> Result<Self, ApiError> {
        Self::build(authority, Some(runtime))
    }

    // Stateless constructor: used by read-only observe / external-join /
    // commit-validation paths that run on non-profile pool workers (no pinned
    // record is reachable there). Credentials still must carry a valid
    // delegation chain to the authority-supplied root — the membership trust
    // gate that consults the pin is the room-admission verification path.
    fn new_stateless(authority: RoomConversationIdentityAuthorityV2) -> Result<Self, ApiError> {
        Self::build(authority, None)
    }

    fn build(
        authority: RoomConversationIdentityAuthorityV2,
        mut pin_runtime: Option<&mut WasmMlsRuntime>,
    ) -> Result<Self, ApiError> {
        validate_required_string("serverProfileId", &authority.server_profile_id)
            .map_err(ApiError::from)?;
        if let Some(runtime) = pin_runtime.as_deref_mut() {
            runtime.ensure_server_profile(&authority.server_profile_id)?;
        }
        validate_required_string("roomId", &authority.room_id).map_err(ApiError::from)?;
        if authority.devices.is_empty() {
            return Err(ApiError::missing("devices"));
        }

        let revoked_device_ids = authority
            .revoked_device_ids
            .iter()
            .map(|device_id| {
                validate_required_string("revokedDeviceIds[]", device_id)
                    .map_err(ApiError::from)?;
                Ok(device_id.clone())
            })
            .collect::<Result<Vec<_>, ApiError>>()?;
        let mut previous_sort_key: Option<(String, String)> = None;
        let mut parsed_devices: Vec<ParsedRoomConversationAuthorityDevice> =
            Vec::with_capacity(authority.devices.len());
        for device in authority.devices {
            validate_required_string("devices[].userId", &device.user_id)
                .map_err(ApiError::from)?;
            validate_required_string("devices[].deviceId", &device.device_id)
                .map_err(ApiError::from)?;
            if !matches!(
                device.trust_state.as_str(),
                "trusted"
                    | "replacement_pending"
                    | "revocation_pending"
                    | "revoked"
            ) {
                return Err(ApiError::new(
                    "identity_rejected",
                    "identity authority device trust state is not supported",
                ));
            }
            if device.user_identity_generation < 1 {
                return Err(ApiError::invalid(
                    "devices[].userIdentityGeneration",
                    "user identity generation must be at least 1",
                ));
            }
            let sort_key = (device.user_id.clone(), device.device_id.clone());
            if previous_sort_key
                .as_ref()
                .is_some_and(|previous| previous >= &sort_key)
            {
                return Err(ApiError::invalid(
                    "devices",
                    "identity authority devices must be sorted by userId then deviceId",
                ));
            }
            previous_sort_key = Some(sort_key);

            let credential = device.credential.to_core()?;
            credential.validate_shape().map_err(ApiError::from)?;
            if credential.server_profile_id != authority.server_profile_id {
                return Err(ApiError::new(
                    "server_profile_mismatch",
                    "server profile mismatch",
                ));
            }
            if credential.user_id != device.user_id || credential.device_id != device.device_id {
                return Err(ApiError::invalid(
                    "devices[].credential",
                    "credential identity does not match authority device",
                ));
            }
            let device_signing_public_key = decode_b64url(
                "devices[].deviceSigningPublicKey",
                &device.device_signing_public_key,
            )?;
            let user_identity_public_key = decode_b64url(
                "devices[].userIdentityPublicKey",
                &device.user_identity_public_key,
            )?;
            parsed_devices.push(ParsedRoomConversationAuthorityDevice {
                current_root: matches!(
                    device.trust_state.as_str(),
                    "trusted" | "replacement_pending"
                ),
                trusted: device.trust_state == "trusted",
                user_id: device.user_id,
                device_id: device.device_id,
                user_identity_generation: device.user_identity_generation,
                credential,
                device_signing_public_key,
                user_identity_public_key,
            });
        }

        let mut max_trusted_generation_by_user: BTreeMap<String, u32> = BTreeMap::new();
        let mut max_generation_by_user: BTreeMap<String, u32> = BTreeMap::new();
        for device in parsed_devices.iter().filter(|device| device.current_root) {
            raise_user_generation(
                &mut max_generation_by_user,
                &device.user_id,
                device.user_identity_generation,
            );
            if device.trusted {
                raise_user_generation(
                    &mut max_trusted_generation_by_user,
                    &device.user_id,
                    device.user_identity_generation,
                );
            }
        }
        if let Some(runtime) = pin_runtime.as_deref_mut() {
            for user_id in max_generation_by_user.keys() {
                runtime.require_available_pin(user_id)?;
            }
            for device in &parsed_devices {
                if device.trusted
                    && max_trusted_generation_by_user.get(&device.user_id)
                        == Some(&device.user_identity_generation)
                    && !runtime.trusted_roots.contains_key(&device.user_id)
                {
                    runtime.pin_user_root_if_absent(
                        &device.user_id,
                        device.user_identity_public_key.clone(),
                        device.user_identity_generation,
                    )?;
                }
            }
        }
        let pinned_roots = pin_runtime.as_deref().map(|runtime| &runtime.trusted_roots);

        let mut devices_by_id = BTreeMap::new();
        let mut root_mismatch_device_ids: BTreeSet<String> = BTreeSet::new();
        let mut admissible_device_ids: BTreeSet<String> = BTreeSet::new();
        let mut successor_roots_by_user: BTreeMap<String, BTreeSet<Vec<u8>>> = BTreeMap::new();
        if let Some(pinned_roots) = pinned_roots {
            for device in parsed_devices.iter().filter(|device| device.current_root) {
                if is_successor_root_device(
                    device,
                    pinned_roots.get(&device.user_id),
                    max_generation_by_user[&device.user_id],
                ) {
                    successor_roots_by_user
                        .entry(device.user_id.clone())
                        .or_default()
                        .insert(device.user_identity_public_key.clone());
                }
            }
        }
        for device in parsed_devices {
            let admission = match pinned_roots {
                Some(pinned_roots) if device.current_root => classify_current_root_device(
                    &device,
                    pinned_roots.get(&device.user_id),
                    max_generation_by_user[&device.user_id],
                    successor_roots_by_user.get(&device.user_id),
                ),
                _ => RoomConversationAuthorityDeviceAdmission::Superseded,
            };
            if admission == RoomConversationAuthorityDeviceAdmission::RootMismatch {
                if !root_mismatch_device_ids.insert(device.device_id.clone()) {
                    return Err(ApiError::invalid("devices", "duplicate device"));
                }
                continue;
            }
            let credential = device.credential;
            if credential.device_identity_public_key != device.device_signing_public_key {
                return Err(ApiError::new(
                    "identity_rejected",
                    "device signing identity does not match the credential",
                ));
            }
            if credential.user_identity_public_key != device.user_identity_public_key
                || credential.user_identity_generation != device.user_identity_generation
            {
                return Err(ApiError::new(
                    "identity_rejected",
                    "user identity root does not match the credential",
                ));
            }
            let signature_payload =
                canonical_protocol_bytes(&credential.unsigned_payload()).map_err(ApiError::from)?;
            verify_credential_signature_with_chain(
                &signature_payload,
                &credential.device_signature_by_user_identity_key,
                &credential.issuer_certificate_chain,
                &device.user_identity_public_key,
                revoked_device_ids.clone(),
                authority.revoked_certificates.clone(),
                &credential.created_at,
                &credential.created_at,
            )
            .map_err(ApiError::from)?;

            if admission == RoomConversationAuthorityDeviceAdmission::Admissible {
                admissible_device_ids.insert(device.device_id.clone());
            }
            if devices_by_id
                .insert(
                    device.device_id.clone(),
                    RoomConversationAuthorityDeviceCoreV2 {
                        device_id: device.device_id,
                        credential,
                        device_signing_public_key: device.device_signing_public_key,
                    },
                )
                .is_some()
            {
                return Err(ApiError::invalid("devices", "duplicate device"));
            }
        }

        Ok(Self {
            server_profile_id: authority.server_profile_id,
            devices_by_id,
            root_mismatch_device_ids,
            admissible_device_ids,
            revoked_device_ids,
            revoked_certificates: authority.revoked_certificates,
        })
    }

    fn validate_local_device(&self, device: &DeviceRecordV1) -> Result<(), ApiError> {
        self.validate_device_credential(&device.credential, &device.signature_public_key)
            .map(|_| ())
    }

    fn validate_device_credential(
        &self,
        credential: &SpeakeasyDeviceCredentialV1,
        mls_signing_public_key: &[u8],
    ) -> Result<RoomConversationAuthorityDeviceCoreV2, ApiError> {
        credential.validate_shape().map_err(ApiError::from)?;
        if credential.credential_version != DEVICE_CREDENTIAL_VERSION {
            return Err(ApiError::invalid(
                "credentialVersion",
                "unsupported credential version",
            ));
        }
        if credential.server_profile_id != self.server_profile_id {
            return Err(ApiError::new(
                "server_profile_mismatch",
                "server profile mismatch",
            ));
        }
        if self.root_mismatch_device_ids.contains(&credential.device_id) {
            return Err(ApiError::new(
                ROOT_PINNED_ROOT_MISMATCH_CODE,
                "identity authority root contradicts the pinned user root",
            ));
        }
        let authority_device = self
            .devices_by_id
            .get(&credential.device_id)
            .ok_or_else(|| ApiError::new("identity_rejected", "device is absent from authority"))?;
        if authority_device.credential != *credential {
            return Err(ApiError::new(
                "identity_rejected",
                "credential does not match identity authority",
            ));
        }
        if authority_device.device_signing_public_key != mls_signing_public_key {
            return Err(ApiError::new(
                "identity_rejected",
                "device signing identity does not match the authority",
            ));
        }
        Ok(authority_device.clone())
    }

    fn validate_signing_identity(
        &self,
        signing_identity: &SigningIdentity,
    ) -> Result<(), ApiError> {
        let credential = crate::speakeasy_credential_from_signing_identity(signing_identity)
            .map_err(ApiError::from)?;
        self.validate_device_credential(&credential, signing_identity.signature_key.as_bytes())
            .map(|_| ())
    }

    fn authority_device_for_signing_identity(
        &self,
        signing_identity: &SigningIdentity,
    ) -> Result<RoomConversationAuthorityDeviceCoreV2, ApiError> {
        let credential = crate::speakeasy_credential_from_signing_identity(signing_identity)
            .map_err(ApiError::from)?;
        self.validate_device_credential(&credential, signing_identity.signature_key.as_bytes())
    }

    fn contains_current_signing_identity(&self, signing_identity: &SigningIdentity) -> bool {
        self.validate_signing_identity(signing_identity).is_ok()
    }
}

impl IdentityProvider for RoomConversationMlsIdentityProvider {
    type Error = E2eeMlsError;

    fn validate_member(
        &self,
        signing_identity: &SigningIdentity,
        _: Option<MlsTime>,
        _: MemberValidationContext<'_>,
    ) -> Result<(), Self::Error> {
        let credential = crate::speakeasy_credential_from_signing_identity(signing_identity)?;
        self.validate_device_credential(&credential, signing_identity.signature_key.as_bytes())
            .map_err(|_| E2eeMlsError::ProposalDenied {
                reason: "room identity authority rejected member credential",
            })?;
        Ok(())
    }

    fn validate_external_sender(
        &self,
        _: &SigningIdentity,
        _: Option<MlsTime>,
        _: Option<&ExtensionList>,
    ) -> Result<(), Self::Error> {
        Err(E2eeMlsError::ProposalDenied {
            reason: "external senders are not supported",
        })
    }

    fn identity(
        &self,
        signing_identity: &SigningIdentity,
        _: &ExtensionList,
    ) -> Result<Vec<u8>, Self::Error> {
        let credential = crate::speakeasy_credential_from_signing_identity(signing_identity)?;
        let authority_device = self
            .validate_device_credential(&credential, signing_identity.signature_key.as_bytes())
            .map_err(|_| E2eeMlsError::ProposalDenied {
                reason: "room identity authority rejected member credential",
            })?;
        Ok(authority_device.device_id.into_bytes())
    }

    fn valid_successor(
        &self,
        predecessor: &SigningIdentity,
        successor: &SigningIdentity,
        _: &ExtensionList,
    ) -> Result<bool, Self::Error> {
        let predecessor_credential =
            crate::speakeasy_credential_from_signing_identity(predecessor)?;
        let successor_credential = crate::speakeasy_credential_from_signing_identity(successor)?;
        Ok(predecessor_credential.unsigned_payload() == successor_credential.unsigned_payload())
    }

    fn supported_types(&self) -> Vec<CredentialType> {
        vec![crate::SPEAKEASY_MLS_CREDENTIAL_TYPE]
    }
}

#[derive(Clone, Debug)]
struct HistoricalRoomMlsReplayIdentityProvider {
    commit_identity_authority: RoomConversationIdentityAuthorityV2,
    current: RoomConversationMlsIdentityProvider,
    historical_signing_identity_fingerprints: BTreeSet<Vec<u8>>,
    pinned_user_roots: BTreeMap<String, TrustedUserRootRecordV1>,
    unavailable_record_keys: BTreeSet<String>,
    pre_commit_generations: BTreeMap<String, u32>,
    typed_refusal: Arc<Mutex<Option<&'static str>>>,
}

impl HistoricalRoomMlsReplayIdentityProvider {
    fn new(
        runtime: &mut WasmMlsRuntime,
        authority: RoomConversationIdentityAuthorityV2,
        commit_identity_authority: RoomConversationIdentityAuthorityV2,
        historical_signing_identity_fingerprints: BTreeSet<Vec<u8>>,
        pre_commit_generations: BTreeMap<String, u32>,
    ) -> Result<Self, ApiError> {
        let current = RoomConversationMlsIdentityProvider::new(runtime, authority)?;
        Ok(Self {
            commit_identity_authority,
            current,
            historical_signing_identity_fingerprints,
            pinned_user_roots: runtime.trusted_roots.clone(),
            unavailable_record_keys: runtime.unavailable_record_keys.clone(),
            pre_commit_generations,
            typed_refusal: Arc::new(Mutex::new(None)),
        })
    }

    fn require_available_pin(&self, user_id: &str) -> Result<(), ApiError> {
        if self.unavailable_record_keys.contains(&trusted_user_root_record_key(user_id))
        {
            return Err(ApiError::new(
                "profile_record_unavailable",
                "stored trust data could not be read and has been kept",
            ));
        }
        Ok(())
    }

    fn record_refusal(&self, error: &ApiError) {
        let code = match error.code {
            ROOT_PINNED_ROOT_MISMATCH_CODE => ROOT_PINNED_ROOT_MISMATCH_CODE,
            ROOM_HISTORY_ROOT_UNVERIFIABLE_CODE => ROOM_HISTORY_ROOT_UNVERIFIABLE_CODE,
            "root_signing_certificate_revoked" => "root_signing_certificate_revoked",
            _ => return,
        };
        self.typed_refusal.lock().expect("replay refusal record lock poisoned").get_or_insert(code);
    }

    fn typed_refusal(&self) -> Option<&'static str> {
        *self.typed_refusal.lock().expect("replay refusal record lock poisoned")
    }

    fn historical_identity_allowed(
        &self,
        signing_identity: &SigningIdentity,
    ) -> Result<bool, ApiError> {
        Ok(self
            .historical_signing_identity_fingerprints
            .contains(&signing_identity_fingerprint(signing_identity)?))
    }

    fn validate_replay_signing_identity(
        &self,
        signing_identity: &SigningIdentity,
    ) -> Result<(), ApiError> {
        let credential = crate::speakeasy_credential_from_signing_identity(signing_identity)
            .map_err(ApiError::from)?;
        self.require_available_pin(&credential.user_id)?;
        if self
            .current
            .validate_signing_identity(signing_identity)
            .is_ok()
        {
            return Ok(());
        }
        if self.historical_identity_allowed(signing_identity)? {
            return Ok(());
        }
        if let Ok(credential) = crate::speakeasy_credential_from_signing_identity(signing_identity) {
            if self
                .current
                .root_mismatch_device_ids
                .contains(&credential.device_id)
            {
                return Err(ApiError::new(
                    ROOT_PINNED_ROOT_MISMATCH_CODE,
                    "identity authority root contradicts the pinned user root",
                ));
            }
        }
        match self.validate_replay_admitted_leaf_credential(signing_identity) {
            Ok(_) => return Ok(()),
            Err(error) if error.code == ROOT_PINNED_ROOT_MISMATCH_CODE
                || error.code == "profile_record_unavailable"
                || error.code == "root_signing_certificate_revoked"
                || error.code == ROOM_HISTORY_ROOT_UNVERIFIABLE_CODE => return Err(error),
            Err(_) => {}
        }
        Err(ApiError::new(
            "identity_rejected",
            "member is absent from current authority and historical replay set",
        ))
    }

    fn validate_replay_admitted_leaf_credential(
        &self,
        signing_identity: &SigningIdentity,
    ) -> Result<SpeakeasyDeviceCredentialV1, ApiError> {
        let credential = crate::speakeasy_credential_from_signing_identity(signing_identity)
            .map_err(ApiError::from)?;
        self.require_available_pin(&credential.user_id)?;
        credential.validate_shape().map_err(ApiError::from)?;
        if credential.credential_version != DEVICE_CREDENTIAL_VERSION {
            return Err(ApiError::invalid(
                "credentialVersion",
                "unsupported credential version",
            ));
        }
        if credential.server_profile_id != self.current.server_profile_id {
            return Err(ApiError::new(
                "server_profile_mismatch",
                "server profile mismatch",
            ));
        }
        if credential.device_identity_public_key != signing_identity.signature_key.as_bytes() {
            return Err(ApiError::new(
                "identity_rejected",
                "device signing identity does not match the credential",
            ));
        }
        if self
            .current
            .root_mismatch_device_ids
            .contains(&credential.device_id)
        {
            return Err(ApiError::new(
                ROOT_PINNED_ROOT_MISMATCH_CODE,
                "identity authority root contradicts the pinned user root",
            ));
        }
        let (expected_root_public_key, revoked_device_ids, revoked_certificates) = match pinned_root_for_leaf(
            self.pinned_user_roots.get(&credential.user_id),
            credential.user_identity_generation,
            &credential.user_identity_public_key,
            self.pre_commit_generations.get(&credential.user_id).copied(),
        )? {
            PinnedLeafRoot::Current(root) | PinnedLeafRoot::Superseded(root) => (
                root, self.current.revoked_device_ids.clone(), self.current.revoked_certificates.clone(),
            ),
            PinnedLeafRoot::Unpinned => (
                commit_attested_root(&self.commit_identity_authority, &credential, signing_identity.signature_key.as_bytes())?,
                self.commit_identity_authority.revoked_device_ids.clone(),
                self.commit_identity_authority.revoked_certificates.clone(),
            ),
        };
        let signature_payload =
            canonical_protocol_bytes(&credential.unsigned_payload()).map_err(ApiError::from)?;
        verify_credential_signature_with_chain(
            &signature_payload,
            &credential.device_signature_by_user_identity_key,
            &credential.issuer_certificate_chain,
            &expected_root_public_key,
            revoked_device_ids,
            revoked_certificates,
            &credential.created_at,
            &credential.created_at,
        )
        .map_err(ApiError::from)?;
        Ok(credential)
    }
}

impl IdentityProvider for HistoricalRoomMlsReplayIdentityProvider {
    type Error = E2eeMlsError;

    fn validate_member(
        &self,
        signing_identity: &SigningIdentity,
        _: Option<MlsTime>,
        _: MemberValidationContext<'_>,
    ) -> Result<(), Self::Error> {
        self.validate_replay_signing_identity(signing_identity)
            .map_err(|error| {
                self.record_refusal(&error);
                E2eeMlsError::ProposalDenied {
                    reason: "room replay identity authority rejected member credential (absent from authority)",
                }
            })?;
        Ok(())
    }

    fn validate_external_sender(
        &self,
        _: &SigningIdentity,
        _: Option<MlsTime>,
        _: Option<&ExtensionList>,
    ) -> Result<(), Self::Error> {
        Err(E2eeMlsError::ProposalDenied {
            reason: "external senders are not supported",
        })
    }

    fn identity(
        &self,
        signing_identity: &SigningIdentity,
        _: &ExtensionList,
    ) -> Result<Vec<u8>, Self::Error> {
        if let Ok(authority_device) = self
            .current
            .authority_device_for_signing_identity(signing_identity)
        {
            return Ok(authority_device.device_id.into_bytes());
        }
        if self
            .historical_identity_allowed(signing_identity)
            .map_err(|_| E2eeMlsError::ProposalDenied {
                reason: "room replay identity authority rejected member credential (unresolvable credential)",
            })?
        {
            let credential = crate::speakeasy_credential_from_signing_identity(signing_identity)?;
            return Ok(credential.device_id.into_bytes());
        }
        match self.validate_replay_admitted_leaf_credential(signing_identity) {
            Ok(credential) => return Ok(credential.device_id.into_bytes()),
            Err(error) => self.record_refusal(&error),
        }
        Err(E2eeMlsError::ProposalDenied {
            reason: "room replay identity authority rejected member credential (unresolvable credential)",
        })
    }

    fn valid_successor(
        &self,
        predecessor: &SigningIdentity,
        successor: &SigningIdentity,
        _: &ExtensionList,
    ) -> Result<bool, Self::Error> {
        let predecessor_credential =
            crate::speakeasy_credential_from_signing_identity(predecessor)?;
        let successor_credential = crate::speakeasy_credential_from_signing_identity(successor)?;
        Ok(predecessor_credential.unsigned_payload() == successor_credential.unsigned_payload())
    }

    fn supported_types(&self) -> Vec<CredentialType> {
        vec![crate::SPEAKEASY_MLS_CREDENTIAL_TYPE]
    }
}

fn require_pinned_root_admissions(
    identity_provider: &RoomConversationMlsIdentityProvider,
    after_members: &[Member],
    added_leaf_indexes: &[u32],
    pinned_roots: &BTreeMap<String, TrustedUserRootRecordV1>,
    pre_commit_generations: &BTreeMap<String, u32>,
) -> Result<(), ApiError> {
    for member in after_members
        .iter()
        .filter(|member| added_leaf_indexes.contains(&member.index()))
    {
        if !identity_provider.contains_current_signing_identity(member.signing_identity()) {
            continue;
        }
        let device = identity_provider.authority_device_for_signing_identity(member.signing_identity())?;
        if identity_provider.admissible_device_ids.contains(&device.device_id) {
            continue;
        }
        let credential = &device.credential;
        if let Some(pin) = pinned_roots.get(&credential.user_id)
            .filter(|pin| pin.root_generation >= credential.user_identity_generation)
        {
            match pinned_root_for_leaf(
                Some(pin), credential.user_identity_generation, &credential.user_identity_public_key,
                pre_commit_generations.get(&credential.user_id).copied(),
            ) {
                Ok(PinnedLeafRoot::Current(_)) | Ok(PinnedLeafRoot::Superseded(_)) => continue,
                Err(error) if error.code == ROOM_HISTORY_ROOT_UNVERIFIABLE_CODE => return Err(error),
                _ => {}
            }
        }
        return Err(ApiError::new(
            "room_admission_root_unverified",
            "room MLS commit admits a device whose identity root is not the user's pinned root",
        ));
    }
    Ok(())
}

fn validate_historical_replay_leaf_boundary(
    replay_identity_provider: &HistoricalRoomMlsReplayIdentityProvider,
    before_leaf_fingerprints: &BTreeMap<u32, HistoricalLeafFingerprint>,
    after_members: &[Member],
    committer_leaf_index: u32,
) -> Result<(), ApiError> {
    for member in after_members {
        if replay_identity_provider
            .current
            .contains_current_signing_identity(member.signing_identity())
        {
            continue;
        }
        let credential =
            crate::speakeasy_credential_from_signing_identity(member.signing_identity())
                .map_err(ApiError::from)?;
        if replay_identity_provider
            .current
            .root_mismatch_device_ids
            .contains(&credential.device_id)
        {
            return Err(ApiError::new(
                ROOT_PINNED_ROOT_MISMATCH_CODE,
                "identity authority root contradicts the pinned user root",
            ));
        }
        let after_fingerprint = member_leaf_fingerprint(member)?;
        let Some(before_fingerprint) = before_leaf_fingerprints.get(&member.index()) else {
            if member.index() != committer_leaf_index {
                return Err(ApiError::new(
                    "identity_rejected",
                    "historical replay added a non-current authority leaf",
                ));
            }
            replay_identity_provider
                .validate_replay_admitted_leaf_credential(member.signing_identity())?;
            continue;
        };
        if before_fingerprint != &after_fingerprint {
            return Err(ApiError::new(
                "identity_rejected",
                "historical replay changed a non-current authority leaf",
            ));
        }
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RoomConversationGroupContextExtension {
    group_context: RoomConversationGroupContextV2,
}

impl MlsExtension for RoomConversationGroupContextExtension {
    type SerializationError = E2eeMlsError;
    type DeserializationError = E2eeMlsError;

    fn extension_type() -> ExtensionType {
        SPEAKEASY_GROUP_CONTEXT_EXTENSION_TYPE
    }

    fn to_bytes(&self) -> Result<Vec<u8>, Self::SerializationError> {
        canonical_protocol_bytes(&self.group_context)
    }

    fn from_bytes(data: &[u8]) -> Result<Self, Self::DeserializationError> {
        let group_context: RoomConversationGroupContextV2 =
            serde_json::from_slice(data).map_err(|error| E2eeMlsError::SerializationFailed {
                reason: error.to_string(),
            })?;
        group_context
            .validate_shape()
            .map_err(|_| E2eeMlsError::InvalidRequiredField {
                field: "groupContext",
                reason: "invalid room conversation group context",
            })?;
        Ok(Self { group_context })
    }
}

fn room_conversation_group_context_extensions(
    group_context: &RoomConversationGroupContextV2,
) -> Result<ExtensionList, ApiError> {
    group_context.validate_shape()?;
    let mut extensions = ExtensionList::new();
    extensions
        .set_from(RoomConversationGroupContextExtension {
            group_context: group_context.clone(),
        })
        .map_err(mls_extension_error)?;
    Ok(extensions)
}

fn extract_room_conversation_group_context(
    extensions: &ExtensionList,
) -> Result<RoomConversationGroupContextV2, ApiError> {
    let extension = extensions
        .get(SPEAKEASY_GROUP_CONTEXT_EXTENSION_TYPE)
        .ok_or_else(|| ApiError::missing("groupContext"))?;
    let decoded = RoomConversationGroupContextExtension::from_extension(&extension)
        .map_err(mls_extension_error)?;
    Ok(decoded.group_context)
}

#[derive(Clone, Debug)]
struct BootstrapMlsIdentityProvider;

impl IdentityProvider for BootstrapMlsIdentityProvider {
    type Error = E2eeMlsError;

    fn validate_member(
        &self,
        _: &SigningIdentity,
        _: Option<MlsTime>,
        _: MemberValidationContext<'_>,
    ) -> Result<(), Self::Error> {
        Ok(())
    }

    fn validate_external_sender(
        &self,
        _: &SigningIdentity,
        _: Option<MlsTime>,
        _: Option<&ExtensionList>,
    ) -> Result<(), Self::Error> {
        Err(E2eeMlsError::ProposalDenied {
            reason: "external senders are not supported",
        })
    }

    fn identity(
        &self,
        signing_identity: &SigningIdentity,
        _: &ExtensionList,
    ) -> Result<Vec<u8>, Self::Error> {
        Ok(signing_identity.signature_key.as_bytes().to_vec())
    }

    fn valid_successor(
        &self,
        _: &SigningIdentity,
        _: &SigningIdentity,
        _: &ExtensionList,
    ) -> Result<bool, Self::Error> {
        Ok(false)
    }

    fn supported_types(&self) -> Vec<CredentialType> {
        vec![crate::SPEAKEASY_MLS_CREDENTIAL_TYPE]
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApiMlsAadV1 {
    protocol: String,
    server_profile_id: String,
    room_id: String,
    mls_group_id: String,
    group_sequence: u64,
    epoch: u64,
    event_kind: SpeakeasyMlsEventKindV1,
    sender_user_id: String,
    sender_device_id: String,
    client_event_id: String,
    created_at: String,
}

impl ApiMlsAadV1 {
    fn to_core(&self) -> Result<SpeakeasyMlsAadV1, ApiError> {
        Ok(SpeakeasyMlsAadV1 {
            protocol: self.protocol.clone(),
            server_profile_id: self.server_profile_id.clone(),
            room_id: self.room_id.clone(),
            mls_group_id: decode_b64url("mlsGroupId", &self.mls_group_id)?,
            group_sequence: self.group_sequence,
            epoch: self.epoch,
            event_kind: self.event_kind.clone(),
            sender_user_id: self.sender_user_id.clone(),
            sender_device_id: self.sender_device_id.clone(),
            client_event_id: self.client_event_id.clone(),
            created_at: self.created_at.clone(),
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(transparent)]
struct RequiredNullable<T>(Option<T>);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApiApplicationMlsAadV1 {
    protocol: String,
    server_profile_id: String,
    room_id: String,
    mls_group_id: String,
    group_sequence: u64,
    epoch: u64,
    event_kind: SpeakeasyMlsEventKindV1,
    visible_event_type: RequiredNullable<String>,
    visible_target_event_id: RequiredNullable<u64>,
    visible_target_attachment_id: RequiredNullable<String>,
    sender_user_id: String,
    sender_device_id: String,
    client_event_id: String,
    created_at: String,
}

impl ApiApplicationMlsAadV1 {
    fn to_core(&self) -> Result<SpeakeasyMlsAadV1, ApiError> {
        if let Some(event_type) = &self.visible_event_type.0 {
            validate_required_string("visibleEventType", event_type).map_err(ApiError::from)?;
        }
        if self.visible_target_event_id.0 == Some(0) {
            return Err(ApiError::invalid(
                "visibleTargetEventId",
                "visible event target must be positive",
            ));
        }
        if let Some(attachment_id) = &self.visible_target_attachment_id.0 {
            validate_required_string("visibleTargetAttachmentId", attachment_id)
                .map_err(ApiError::from)?;
        }
        Ok(SpeakeasyMlsAadV1 {
            protocol: self.protocol.clone(),
            server_profile_id: self.server_profile_id.clone(),
            room_id: self.room_id.clone(),
            mls_group_id: decode_b64url("mlsGroupId", &self.mls_group_id)?,
            group_sequence: self.group_sequence,
            epoch: self.epoch,
            event_kind: self.event_kind.clone(),
            sender_user_id: self.sender_user_id.clone(),
            sender_device_id: self.sender_device_id.clone(),
            client_event_id: self.client_event_id.clone(),
            created_at: self.created_at.clone(),
        })
    }

    fn canonical_bytes(&self) -> Result<Vec<u8>, ApiError> {
        canonical_protocol_bytes(self).map_err(ApiError::from)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
enum ApiEncryptedApplicationAadV1 {
    Visible(ApiApplicationMlsAadV1),
    Protocol(ApiMlsAadV1),
}

impl ApiEncryptedApplicationAadV1 {
    fn to_core(&self) -> Result<SpeakeasyMlsAadV1, ApiError> {
        match self {
            Self::Visible(aad) => aad.to_core(),
            Self::Protocol(aad) => aad.to_core(),
        }
    }

    fn canonical_bytes(&self) -> Result<Vec<u8>, ApiError> {
        match self {
            Self::Visible(aad) => aad.canonical_bytes(),
            Self::Protocol(aad) => aad_bytes(&aad.to_core()?),
        }
    }
}

#[derive(Debug, Clone)]
struct DeviceRecordV1 {
    device_id: String,
    server_profile_id: String,
    user_id: String,
    device_label: String,
    credential: SpeakeasyDeviceCredentialV1,
    user_root_secret_key: Option<Vec<u8>>,
    user_root_public_key: Option<Vec<u8>>,
    own_root_delegation_certificate: Option<SignedRootDelegationCertificateV1>,
    signature_secret_key: Vec<u8>,
    signature_public_key: Vec<u8>,
    hpke_secret_key: Vec<u8>,
    hpke_public_key: Vec<u8>,
    mls_storage: DeviceMlsStorage,
    room_conversation_groups: Vec<RoomConversationDeviceGroupRecordV2>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum RoomAdmissionGenerationStateV1 {
    Active,
    Closed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoomAdmissionGenerationLedgerEntryV1 {
    authorization_id: String,
    target_membership_generation: u64,
    state: RoomAdmissionGenerationStateV1,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoomConversationDeviceGroupRecordV2 {
    #[serde(with = "b64_field")]
    mls_group_id: Vec<u8>,
    room_id: String,
    epoch: u64,
    group_context: RoomConversationGroupContextV2,
    #[serde(default)]
    admission_generation_ledger: BTreeMap<String, RoomAdmissionGenerationLedgerEntryV1>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MlsKeyPackageRecordV1 {
    #[serde(with = "b64_field")]
    key_package_ref: Vec<u8>,
    #[serde(with = "b64_field")]
    key_package_data: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MlsGroupStateRecordV2 {
    #[serde(with = "b64_field")]
    mls_group_id: Vec<u8>,
    #[serde(with = "b64_field")]
    state: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MlsEpochRecordV1 {
    epoch: u64,
    #[serde(with = "b64_field")]
    state: Vec<u8>,
}

/// The trimmed storage a pending room-conversation attempt carries: exactly
/// what `finalize` consumes — the target group plus the device key packages.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PendingRoomConversationMlsStorageV1 {
    target_group: MlsGroupStateRecordV2,
    target_epochs: Vec<MlsEpochRecordV1>,
    key_packages: Vec<MlsKeyPackageRecordV1>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DetachedRoomConversationMlsStateV1 {
    detached_state_id: String,
    device_id: String,
    group: RoomConversationDeviceGroupRecordV2,
    target_group: MlsGroupStateRecordV2,
    target_epochs: Vec<MlsEpochRecordV1>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PendingRoomConversationMlsStateV2 {
    pending_state_id: String,
    operation: PendingRoomConversationOperationV2,
    device_id: String,
    room_id: String,
    #[serde(with = "b64_field")]
    mls_group_id: Vec<u8>,
    expected_epoch: u64,
    next_epoch: u64,
    #[serde(with = "b64_field")]
    authenticated_data: Vec<u8>,
    #[serde(with = "b64_field")]
    commit_hash: Vec<u8>,
    group_context: RoomConversationGroupContextV2,
    #[serde(default)]
    admission_generation_ledger:
        Option<BTreeMap<String, RoomAdmissionGenerationLedgerEntryV1>>,
    mls_storage: PendingRoomConversationMlsStorageV1,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListPendingRoomConversationMlsStatesInput {
    device_id: String,
    room_id: Option<String>,
    mls_group_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PendingRoomConversationMlsStateSummary {
    pending_state_id: String,
    operation: PendingRoomConversationOperationV2,
    device_id: String,
    room_id: String,
    mls_group_id: String,
    expected_epoch: u64,
    next_epoch: u64,
    authenticated_data: String,
    commit_hash: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ListPendingRoomConversationMlsStatesOutput {
    device_id: String,
    room_id: Option<String>,
    mls_group_id: Option<String>,
    pending_states: Vec<PendingRoomConversationMlsStateSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
enum PendingRoomConversationOperationV2 {
    Bootstrap,
    ExternalJoin,
    Removal,
    StagedSelectedProposalCommit,
    StagedDirectRemoveNoCache,
    StagedSelfUpdate,
}

#[derive(Clone, Debug, Default)]
struct DeviceMlsStorage {
    inner: Arc<Mutex<DeviceMlsStorageInner>>,
}

#[derive(Debug, Default)]
struct DeviceMlsStorageInner {
    key_packages: BTreeMap<Vec<u8>, KeyPackageData>,
    group_states: BTreeMap<Vec<u8>, DeviceMlsGroupState>,
    dirty: StorageDirtyScope,
}

#[derive(Debug, Clone, Default)]
struct DeviceMlsGroupState {
    state: Vec<u8>,
    epochs: BTreeMap<u64, Vec<u8>>,
}

/// Mutation ledger for one device's MLS storage. Every group/epoch/key-package
/// change lands here and `emit_scoped_storage_changes` drains it after each
/// storage-changing call. Entries are advisory: current existence in the maps
/// decides put vs delete at drain time, so insert-then-delete sequences and
/// an errored call whose ledger survives into the next drain both resolve to
/// the correct persisted state.
#[derive(Debug, Clone, Default)]
struct StorageDirtyScope {
    groups: BTreeSet<Vec<u8>>,
    epochs: BTreeSet<(Vec<u8>, u64)>,
    key_packages_touched: bool,
}

impl DeviceMlsStorage {
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, DeviceMlsStorageInner>, ApiError> {
        self.inner
            .lock()
            .map_err(|_| ApiError::new("storage_failed", "MLS storage lock failed"))
    }

    /// Deep copy for a throwaway prepare attempt. The fork's dirty ledger is
    /// never drained; a pending state captures the fork's target group via
    /// `snapshot_group` instead.
    fn fork(&self) -> Result<Self, ApiError> {
        let inner = self.lock()?;
        Ok(Self {
            inner: Arc::new(Mutex::new(DeviceMlsStorageInner {
                key_packages: inner.key_packages.clone(),
                group_states: inner.group_states.clone(),
                dirty: StorageDirtyScope::default(),
            })),
        })
    }

    /// Restore paths bypass the dirty ledger: restored records are already
    /// persisted.
    fn restore_key_packages(&self, records: &[MlsKeyPackageRecordV1]) -> Result<(), ApiError> {
        let mut inner = self.lock()?;
        for record in records {
            let data = KeyPackageData::mls_decode(&mut record.key_package_data.as_slice())
                .map_err(mls_codec_error)?;
            inner
                .key_packages
                .insert(record.key_package_ref.clone(), data);
        }
        Ok(())
    }

    fn restore_group_state(&self, record: MlsGroupStateRecordV2) -> Result<(), ApiError> {
        if record.mls_group_id.is_empty() {
            return Err(ApiError::missing("mlsGroupId"));
        }
        let mut inner = self.lock()?;
        let group = inner.group_states.entry(record.mls_group_id).or_default();
        group.state = record.state;
        Ok(())
    }

    fn restore_epoch(
        &self,
        mls_group_id: &[u8],
        epoch: u64,
        state: Vec<u8>,
    ) -> Result<(), ApiError> {
        validate_restored_epoch(mls_group_id, epoch, &state)?;
        let mut inner = self.lock()?;
        let group = inner.group_states.get_mut(mls_group_id).ok_or_else(|| {
            ApiError::invalid(
                "storedProfileRecords[]",
                "epoch record has no matching group state record",
            )
        })?;
        group.epochs.insert(epoch, state);
        Ok(())
    }

    /// Adopts a pending fork's target group into the live storage, replacing
    /// any previous state for that group. Marks the union of previous and
    /// imported epochs dirty so replaced-away epochs emit deletes.
    fn import_group_record(
        &self,
        group: MlsGroupStateRecordV2,
        epochs: Vec<MlsEpochRecordV1>,
    ) -> Result<(), ApiError> {
        if group.mls_group_id.is_empty() {
            return Err(ApiError::missing("mlsGroupId"));
        }
        let group_id = group.mls_group_id;
        let state = DeviceMlsGroupState {
            state: group.state,
            epochs: epochs
                .into_iter()
                .map(|record| (record.epoch, record.state))
                .collect(),
        };
        let mut inner = self.lock()?;
        if let Some(previous) = inner.group_states.get(&group_id) {
            let previous_epochs = previous.epochs.keys().copied().collect::<Vec<_>>();
            for epoch in previous_epochs {
                inner.dirty.epochs.insert((group_id.clone(), epoch));
            }
        }
        for epoch in state.epochs.keys() {
            inner.dirty.epochs.insert((group_id.clone(), *epoch));
        }
        inner.dirty.groups.insert(group_id.clone());
        inner.group_states.insert(group_id, state);
        Ok(())
    }

    fn import_key_packages(&self, records: Vec<MlsKeyPackageRecordV1>) -> Result<(), ApiError> {
        if records.is_empty() {
            return Ok(());
        }
        let mut inner = self.lock()?;
        for record in records {
            let data = KeyPackageData::mls_decode(&mut record.key_package_data.as_slice())
                .map_err(mls_codec_error)?;
            if inner.key_packages.get(&record.key_package_ref) == Some(&data) {
                continue;
            }
            inner
                .key_packages
                .insert(record.key_package_ref.clone(), data);
            inner.dirty.key_packages_touched = true;
        }
        Ok(())
    }

    fn snapshot_group(
        &self,
        mls_group_id: &[u8],
    ) -> Result<Option<(MlsGroupStateRecordV2, Vec<MlsEpochRecordV1>)>, ApiError> {
        let inner = self.lock()?;
        Ok(inner.group_states.get(mls_group_id).map(|group| {
            (
                MlsGroupStateRecordV2 {
                    mls_group_id: mls_group_id.to_vec(),
                    state: group.state.clone(),
                },
                group
                    .epochs
                    .iter()
                    .map(|(epoch, state)| MlsEpochRecordV1 {
                        epoch: *epoch,
                        state: state.clone(),
                    })
                    .collect(),
            )
        }))
    }

    fn key_packages_snapshot(&self) -> Result<Vec<MlsKeyPackageRecordV1>, ApiError> {
        let inner = self.lock()?;
        inner
            .key_packages
            .iter()
            .map(|(key_package_ref, key_package_data)| {
                Ok(MlsKeyPackageRecordV1 {
                    key_package_ref: key_package_ref.clone(),
                    key_package_data: key_package_data
                        .mls_encode_to_vec()
                        .map_err(mls_codec_error)?,
                })
            })
            .collect()
    }

    fn has_group(&self, mls_group_id: &[u8]) -> Result<bool, ApiError> {
        Ok(self.lock()?.group_states.contains_key(mls_group_id))
    }

    fn group_state_bytes(&self, mls_group_id: &[u8]) -> Result<Option<Vec<u8>>, ApiError> {
        Ok(self
            .lock()?
            .group_states
            .get(mls_group_id)
            .map(|group| group.state.clone()))
    }

    fn epoch_state_bytes(
        &self,
        mls_group_id: &[u8],
        epoch: u64,
    ) -> Result<Option<Vec<u8>>, ApiError> {
        Ok(self
            .lock()?
            .group_states
            .get(mls_group_id)
            .and_then(|group| group.epochs.get(&epoch).cloned()))
    }

    fn drain_dirty_scope(&self) -> Result<StorageDirtyScope, ApiError> {
        Ok(std::mem::take(&mut self.lock()?.dirty))
    }

    fn retire_epochs_through(&self, group_id: &[u8], through: u64) -> Result<(Vec<u64>, Vec<u64>), ApiError> {
        let mut inner = self.lock()?;
        let group = inner.group_states.get_mut(group_id).ok_or_else(|| ApiError::new("group_state_missing", "MLS group state is missing"))?;
        let retired = group.epochs.range(..=through).map(|(epoch, _)| *epoch).collect::<Vec<_>>();
        for epoch in &retired { group.epochs.remove(epoch); }
        let retained = group.epochs.keys().copied().collect();
        for epoch in &retired { inner.dirty.epochs.insert((group_id.to_vec(), *epoch)); }
        Ok((retired, retained))
    }

    fn delete_group(&self, mls_group_id: &[u8]) -> Result<bool, ApiError> {
        let mut inner = self.lock()?;
        match inner.group_states.remove(mls_group_id) {
            Some(previous) => {
                for epoch in previous.epochs.keys() {
                    inner.dirty.epochs.insert((mls_group_id.to_vec(), *epoch));
                }
                inner.dirty.groups.insert(mls_group_id.to_vec());
                Ok(true)
            }
            None => Ok(false),
        }
    }

    fn fork_preserving_dirty(&self) -> Result<Self, ApiError> {
        let inner = self.lock()?;
        Ok(Self {
            inner: Arc::new(Mutex::new(DeviceMlsStorageInner {
                key_packages: inner.key_packages.clone(),
                group_states: inner.group_states.clone(),
                dirty: inner.dirty.clone(),
            })),
        })
    }
}

impl KeyPackageStorage for DeviceMlsStorage {
    type Error = Infallible;

    fn delete(&mut self, id: &[u8]) -> Result<(), Self::Error> {
        let mut inner = self.inner.lock().expect("MLS storage lock poisoned");
        if inner.key_packages.remove(id).is_some() {
            inner.dirty.key_packages_touched = true;
        }
        Ok(())
    }

    fn insert(&mut self, id: Vec<u8>, pkg: KeyPackageData) -> Result<(), Self::Error> {
        let mut inner = self.inner.lock().expect("MLS storage lock poisoned");
        inner.key_packages.insert(id, pkg);
        inner.dirty.key_packages_touched = true;
        Ok(())
    }

    fn get(&self, id: &[u8]) -> Result<Option<KeyPackageData>, Self::Error> {
        let inner = self.inner.lock().expect("MLS storage lock poisoned");
        Ok(inner.key_packages.get(id).cloned())
    }
}

impl GroupStateStorage for DeviceMlsStorage {
    type Error = Infallible;

    fn state(&self, group_id: &[u8]) -> Result<Option<Zeroizing<Vec<u8>>>, Self::Error> {
        let inner = self.inner.lock().expect("MLS storage lock poisoned");
        Ok(inner
            .group_states
            .get(group_id)
            .map(|group| Zeroizing::new(group.state.clone())))
    }

    fn epoch(
        &self,
        group_id: &[u8],
        epoch_id: u64,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, Self::Error> {
        let inner = self.inner.lock().expect("MLS storage lock poisoned");
        Ok(inner
            .group_states
            .get(group_id)
            .and_then(|group| group.epochs.get(&epoch_id).cloned())
            .map(Zeroizing::new))
    }

    fn write(
        &mut self,
        state: GroupState,
        epoch_inserts: Vec<EpochRecord>,
        epoch_updates: Vec<EpochRecord>,
    ) -> Result<(), Self::Error> {
        let mut inner = self.inner.lock().expect("MLS storage lock poisoned");
        let DeviceMlsStorageInner {
            group_states,
            dirty,
            ..
        } = &mut *inner;
        let group_id = state.id.clone();
        let group = group_states
            .entry(state.id)
            .or_insert_with(DeviceMlsGroupState::default);
        group.state = state.data.to_vec();
        dirty.groups.insert(group_id.clone());
        for epoch in epoch_inserts {
            dirty.epochs.insert((group_id.clone(), epoch.id));
            group.epochs.insert(epoch.id, epoch.data.to_vec());
        }
        for epoch in epoch_updates {
            dirty.epochs.insert((group_id.clone(), epoch.id));
            group.epochs.insert(epoch.id, epoch.data.to_vec());
        }
        Ok(())
    }

    fn max_epoch_id(&self, group_id: &[u8]) -> Result<Option<u64>, Self::Error> {
        let inner = self.inner.lock().expect("MLS storage lock poisoned");
        Ok(inner
            .group_states
            .get(group_id)
            .and_then(|group| group.epochs.keys().next_back().copied()))
    }
}

#[derive(Debug)]
struct WasmMlsRuntime {
    server_profile_id: String,
    profile_storage_id: String,
    devices: BTreeMap<String, DeviceRecordV1>,
    trusted_roots: BTreeMap<String, TrustedUserRootRecordV1>,
    room_root_boundaries: BTreeMap<(String, Vec<u8>, String), BTreeMap<u32, u64>>,
    unavailable_record_keys: BTreeSet<String>,
    pending_room_conversation_mls_states: BTreeMap<String, PendingRoomConversationMlsStateV2>,
    detached_room_conversation_mls_states: BTreeMap<(String, String), DetachedRoomConversationMlsStateV1>,
    dirty: RuntimeDirtyScope,
}

/// Runtime-level mutation ledger covering everything outside `DeviceMlsStorage`:
/// device-core fields, the room group metadata list, and pending states.
/// Marked inside the runtime mutation helpers so coverage is structural, not
/// per-operation. Entries are advisory — existence decides put vs delete at
/// drain time, exactly like `StorageDirtyScope`.
#[derive(Debug, Clone, Default)]
struct RuntimeDirtyScope {
    device_cores: BTreeSet<String>,
    room_groups: BTreeSet<(String, String, Vec<u8>)>,
    trusted_roots: BTreeSet<String>,
    room_root_boundaries: BTreeSet<(String, Vec<u8>, String)>,
    pending_states: BTreeSet<String>,
    detached_states: BTreeSet<(String, String)>,
}

#[derive(Debug)]
struct StagedDecryptBatch {
    stage_id: String,
    runtime: WasmMlsRuntime,
}

impl WasmMlsRuntime {
    fn device(&self, device_id: &str) -> Result<&DeviceRecordV1, ApiError> {
        self.devices
            .get(device_id)
            .ok_or_else(|| ApiError::new("device_missing", "device state is not stored"))
    }

    fn device_mut(&mut self, device_id: &str) -> Result<&mut DeviceRecordV1, ApiError> {
        self.devices
            .get_mut(device_id)
            .ok_or_else(|| ApiError::new("device_missing", "device state is not stored"))
    }

    fn ensure_server_profile(&self, server_profile_id: &str) -> Result<(), ApiError> {
        if server_profile_id != self.server_profile_id {
            return Err(ApiError::new(
                "server_profile_mismatch",
                "server profile mismatch",
            ));
        }
        Ok(())
    }

    fn insert_device(&mut self, record: DeviceRecordV1) {
        self.dirty.device_cores.insert(record.device_id.clone());
        self.devices.insert(record.device_id.clone(), record);
    }

    fn mark_device_core_dirty(&mut self, device_id: &str) {
        self.dirty.device_cores.insert(device_id.to_string());
    }

    fn observe_room_generations(
        &mut self,
        device_id: &str,
        mls_group_id: &[u8],
        members: &[Member],
        epoch: u64,
    ) -> Result<(), ApiError> {
        self.require_available_room_boundaries(device_id, mls_group_id)?;
        for (user_id, generation) in highest_generation_by_user(members)? {
            let key = (device_id.to_string(), mls_group_id.to_vec(), user_id);
            let boundaries = self.room_root_boundaries.entry(key.clone()).or_default();
            if boundaries.get(&generation).map_or(true, |first_epoch| epoch < *first_epoch) {
                boundaries.insert(generation, epoch);
                self.dirty.room_root_boundaries.insert(key);
            }
        }
        Ok(())
    }

    fn observe_stored_room_generations(&mut self, device_id: &str, mls_group_id: &[u8]) -> Result<(), ApiError> {
        let device = self.device(device_id)?;
        let client = bootstrap_client(device, device.mls_storage.clone())?;
        let group = client.load_group(mls_group_id).map_err(mls_error)?;
        self.observe_room_generations(device_id, mls_group_id, &group.roster().members(), group.context().epoch)
    }

    fn upsert_room_conversation_group(
        &mut self,
        device_id: &str,
        room_id: String,
        mls_group_id: Vec<u8>,
        epoch: u64,
        group_context: RoomConversationGroupContextV2,
        admission_generation_ledger: Option<
            BTreeMap<String, RoomAdmissionGenerationLedgerEntryV1>,
        >,
    ) -> Result<(), ApiError> {
        let device = self.device_mut(device_id)?;
        if let Some(group) = device
            .room_conversation_groups
            .iter_mut()
            .find(|group| group.mls_group_id == mls_group_id)
        {
            let admission_generation_ledger_unchanged = admission_generation_ledger
                .as_ref()
                .map_or(true, |ledger| &group.admission_generation_ledger == ledger);
            if group.room_id == room_id
                && group.epoch == epoch
                && group.group_context == group_context
                && admission_generation_ledger_unchanged
            {
                return Ok(());
            }
            let previous_room_id = group.room_id.clone();
            group.room_id = room_id.clone();
            group.epoch = epoch;
            group.group_context = group_context;
            if let Some(ledger) = admission_generation_ledger {
                group.admission_generation_ledger = ledger;
            }
            if previous_room_id != room_id {
                self.dirty.room_groups.insert((
                    device_id.to_string(),
                    previous_room_id,
                    mls_group_id.clone(),
                ));
            }
        } else {
            device
                .room_conversation_groups
                .push(RoomConversationDeviceGroupRecordV2 {
                    mls_group_id: mls_group_id.clone(),
                    room_id: room_id.clone(),
                    epoch,
                    group_context,
                    admission_generation_ledger: admission_generation_ledger.unwrap_or_default(),
                });
        }
        self.dirty
            .room_groups
            .insert((device_id.to_string(), room_id, mls_group_id));
        Ok(())
    }

    fn remove_room_conversation_group(
        &mut self,
        device_id: &str,
        mls_group_id: &[u8],
    ) -> Result<bool, ApiError> {
        let device = self.device_mut(device_id)?;
        let removed_room_ids = device
            .room_conversation_groups
            .iter()
            .filter(|group| group.mls_group_id.as_slice() == mls_group_id)
            .map(|group| group.room_id.clone())
            .collect::<Vec<_>>();
        device
            .room_conversation_groups
            .retain(|group| group.mls_group_id.as_slice() != mls_group_id);
        let removed = !removed_room_ids.is_empty();
        for room_id in removed_room_ids {
            self.dirty
                .room_groups
                .insert((device_id.to_string(), room_id, mls_group_id.to_vec()));
        }
        Ok(removed)
    }

    fn insert_detached_state(&mut self, state: DetachedRoomConversationMlsStateV1) {
        let key = (state.device_id.clone(), state.detached_state_id.clone());
        self.dirty.detached_states.insert(key.clone());
        self.detached_room_conversation_mls_states.insert(key, state);
    }

    fn insert_pending_state(&mut self, state: PendingRoomConversationMlsStateV2) {
        self.dirty
            .pending_states
            .insert(state.pending_state_id.clone());
        self.pending_room_conversation_mls_states
            .insert(state.pending_state_id.clone(), state);
    }

    fn remove_pending_state(
        &mut self,
        pending_state_id: &str,
    ) -> Option<PendingRoomConversationMlsStateV2> {
        let removed = self
            .pending_room_conversation_mls_states
            .remove(pending_state_id);
        if removed.is_some() {
            self.dirty
                .pending_states
                .insert(pending_state_id.to_string());
        }
        removed
    }

    fn require_available_room_boundaries(&self, device_id: &str, group_id: &[u8]) -> Result<(), ApiError> {
        let prefix = room_root_boundary_record_key(device_id, group_id, "");
        if self.unavailable_record_keys.iter().any(|key| key.starts_with(&prefix)) {
            return Err(ApiError::new("profile_record_unavailable", "stored room trust boundary could not be read and has been kept"));
        }
        Ok(())
    }

    fn require_available_pin(&self, user_id: &str) -> Result<(), ApiError> {
        if self.unavailable_record_keys.contains(&trusted_user_root_record_key(user_id)) {
            return Err(ApiError::new("profile_record_unavailable", "stored trust data could not be read and has been kept"));
        }
        Ok(())
    }

    fn pin_user_root_if_absent(
        &mut self,
        user_id: &str,
        root_public_key: Vec<u8>,
        root_generation: u32,
    ) -> Result<TrustedUserRootRecordV1, ApiError> {
        self.require_available_pin(user_id)?;
        validate_required_string("userId", user_id).map_err(ApiError::from)?;
        if root_generation < 1 {
            return Err(ApiError::invalid(
                "rootGeneration",
                "root generation must be at least 1",
            ));
        }
        if let Some(existing) = self.trusted_roots.get(user_id) {
            if existing.root_public_key != root_public_key
                || existing.root_generation != root_generation
            {
                return Err(ApiError::new(
                    ROOT_PINNED_ROOT_MISMATCH_CODE,
                    "pinned user root does not match the supplied root",
                ));
            }
            return Ok(existing.clone());
        }
        let timestamp = pinned_root_timestamp();
        let record = TrustedUserRootRecordV1 {
            user_id: user_id.to_string(),
            root_public_key,
            root_generation,
            pinned_at: timestamp.clone(),
            updated_at: timestamp,
            superseded_roots: Vec::new(),
        };
        self.trusted_roots
            .insert(user_id.to_string(), record.clone());
        self.dirty.trusted_roots.insert(user_id.to_string());
        Ok(record)
    }

    fn replace_pinned_user_root(
        &mut self,
        user_id: &str,
        root_public_key: Vec<u8>,
        root_generation: u32,
    ) -> Result<TrustedUserRootRecordV1, ApiError> {
        self.require_available_pin(user_id)?;
        validate_required_string("userId", user_id).map_err(ApiError::from)?;
        if root_generation < 1 {
            return Err(ApiError::invalid(
                "rootGeneration",
                "root generation must be at least 1",
            ));
        }
        let mut superseded_roots = Vec::new();
        if let Some(existing) = self.trusted_roots.get(user_id) {
            if existing.root_generation > root_generation {
                return Err(ApiError::invalid("rootGeneration", "a pinned user root never moves to a lower generation"));
            }
            superseded_roots = existing.superseded_roots.clone();
            if existing.root_generation < root_generation {
                superseded_roots.push(SupersededUserRootV1 {
                    root_public_key: existing.root_public_key.clone(),
                    root_generation: existing.root_generation,
                });
            }
        }
        let pinned_at = self
            .trusted_roots
            .get(user_id)
            .map(|record| record.pinned_at.clone())
            .unwrap_or_else(pinned_root_timestamp);
        let record = TrustedUserRootRecordV1 {
            user_id: user_id.to_string(),
            root_public_key,
            root_generation,
            pinned_at,
            updated_at: pinned_root_timestamp(),
            superseded_roots,
        };
        self.trusted_roots
            .insert(user_id.to_string(), record.clone());
        self.dirty.trusted_roots.insert(user_id.to_string());
        Ok(record)
    }

    fn fork_for_staged_decrypt(&self, preserve_dirty: bool) -> Result<Self, ApiError> {
        let mut devices = BTreeMap::new();
        for (device_id, device) in &self.devices {
            let mut forked = device.clone();
            forked.mls_storage = if preserve_dirty {
                device.mls_storage.fork_preserving_dirty()?
            } else {
                device.mls_storage.fork()?
            };
            devices.insert(device_id.clone(), forked);
        }
        Ok(Self {
            server_profile_id: self.server_profile_id.clone(),
            profile_storage_id: self.profile_storage_id.clone(),
            devices,
            trusted_roots: self.trusted_roots.clone(),
            room_root_boundaries: self.room_root_boundaries.clone(),
            unavailable_record_keys: self.unavailable_record_keys.clone(),
            pending_room_conversation_mls_states: self.pending_room_conversation_mls_states.clone(),
            detached_room_conversation_mls_states: self.detached_room_conversation_mls_states.clone(),
            dirty: if preserve_dirty {
                self.dirty.clone()
            } else {
                RuntimeDirtyScope::default()
            },
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StorageChangeSetV1 {
    puts: Vec<StorageRecordPutV1>,
    deletes: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StorageRecordPutV1 {
    record_key: String,
    record: serde_json::Value,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredProfileRecordInputV1 {
    record_key: String,
    record: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeyedDeviceCoreRecordV1 {
    record_version: String,
    server_profile_id: String,
    profile_storage_id: String,
    kind: String,
    device_id: String,
    user_id: String,
    device_label: String,
    credential: SpeakeasyDeviceCredentialV1,
    #[serde(default, with = "optional_b64_field")]
    user_root_secret_key: Option<Vec<u8>>,
    #[serde(default, with = "optional_b64_field")]
    user_root_public_key: Option<Vec<u8>>,
    #[serde(default)]
    own_root_delegation_certificate: Option<SignedRootDelegationCertificateV1>,
    #[serde(with = "b64_field")]
    signature_secret_key: Vec<u8>,
    #[serde(with = "b64_field")]
    signature_public_key: Vec<u8>,
    #[serde(with = "b64_field")]
    hpke_secret_key: Vec<u8>,
    #[serde(with = "b64_field")]
    hpke_public_key: Vec<u8>,
    key_packages: Vec<MlsKeyPackageRecordV1>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeyedMlsGroupStateRecordV2 {
    record_version: String,
    server_profile_id: String,
    profile_storage_id: String,
    kind: String,
    device_id: String,
    mls_group_id: String,
    group_state: MlsGroupStateRecordV2,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeyedMlsEpochRecordV1 {
    record_version: String,
    server_profile_id: String,
    profile_storage_id: String,
    kind: String,
    device_id: String,
    mls_group_id: String,
    epoch: u64,
    #[serde(with = "b64_field")]
    state: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeyedRoomConversationGroupRecordV1 {
    record_version: String,
    server_profile_id: String,
    profile_storage_id: String,
    kind: String,
    device_id: String,
    room_id: String,
    mls_group_id: String,
    group: RoomConversationDeviceGroupRecordV2,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeyedPendingRoomConversationMlsRecordV1 {
    record_version: String,
    server_profile_id: String,
    profile_storage_id: String,
    kind: String,
    pending_state_id: String,
    pending_state: PendingRoomConversationMlsStateV2,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeyedDetachedRoomConversationMlsRecordV1 {
    record_version: String,
    server_profile_id: String,
    profile_storage_id: String,
    kind: String,
    device_id: String,
    detached_state_id: String,
    detached_state: DetachedRoomConversationMlsStateV1,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TrustedUserRootRecordV1 {
    user_id: String,
    #[serde(with = "b64_field")]
    root_public_key: Vec<u8>,
    root_generation: u32,
    pinned_at: String,
    updated_at: String,
    superseded_roots: Vec<SupersededUserRootV1>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeyedTrustedUserRootRecordV1 {
    record_version: String,
    server_profile_id: String,
    profile_storage_id: String,
    kind: String,
    user_id: String,
    #[serde(with = "b64_field")]
    root_public_key: Vec<u8>,
    root_generation: u32,
    pinned_at: String,
    updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SupersededUserRootV1 {
    #[serde(with = "b64_field")]
    root_public_key: Vec<u8>,
    root_generation: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeyedTrustedUserRootHistoryRecordV1 {
    record_version: String,
    server_profile_id: String,
    profile_storage_id: String,
    kind: String,
    user_id: String,
    #[serde(with = "b64_field")]
    root_public_key: Vec<u8>,
    root_generation: u32,
    pinned_at: String,
    updated_at: String,
    superseded_roots: Vec<SupersededUserRootV1>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeyedRoomRootBoundaryRecordV1 {
    record_version: String,
    server_profile_id: String,
    profile_storage_id: String,
    kind: String,
    device_id: String,
    mls_group_id: String,
    user_id: String,
    generations: BTreeMap<u32, u64>,
}

fn room_root_boundary_record_key(device_id: &str, mls_group_id: &[u8], user_id: &str) -> String {
    format!("device:{device_id}:room-root-boundary:{}:{user_id}", encode_b64url(mls_group_id))
}

fn device_core_record_key(device_id: &str) -> String {
    format!("device:{device_id}:core")
}

fn device_mls_group_state_record_key(device_id: &str, mls_group_id: &[u8]) -> String {
    format!(
        "device:{device_id}:mls-group-state:{}",
        encode_b64url(mls_group_id)
    )
}

fn device_mls_epoch_record_key(device_id: &str, mls_group_id: &[u8], epoch: u64) -> String {
    format!(
        "device:{device_id}:mls-epoch:{}:{epoch}",
        encode_b64url(mls_group_id)
    )
}

fn device_room_conversation_group_record_key(
    device_id: &str,
    room_id: &str,
    mls_group_id: &[u8],
) -> String {
    format!(
        "device:{device_id}:room-conversation-group:{room_id}:{}",
        encode_b64url(mls_group_id)
    )
}

fn device_detached_room_conversation_group_record_key(device_id: &str, detached_state_id: &str) -> String {
    format!("device:{device_id}:detached-room-conversation-group:{detached_state_id}")
}

fn pending_room_conversation_mls_record_key(pending_state_id: &str) -> String {
    format!("pending-room-conversation-mls:{pending_state_id}")
}

fn trusted_user_root_record_key(user_id: &str) -> String {
    format!("user-trusted-root:{user_id}")
}

fn pinned_root_timestamp() -> String {
    "1970-01-01T00:00:00.000Z".to_string()
}

fn keyed_record_value<T: Serialize>(record: &T) -> Result<serde_json::Value, ApiError> {
    serde_json::to_value(record)
        .map_err(|_| ApiError::new("serialization_failed", "protocol serialization failed"))
}

fn build_device_core_record(
    runtime: &WasmMlsRuntime,
    device: &DeviceRecordV1,
) -> Result<serde_json::Value, ApiError> {
    keyed_record_value(&KeyedDeviceCoreRecordV1 {
        record_version: KEYED_STORAGE_RECORD_VERSION.to_string(),
        server_profile_id: runtime.server_profile_id.clone(),
        profile_storage_id: runtime.profile_storage_id.clone(),
        kind: "device-core".to_string(),
        device_id: device.device_id.clone(),
        user_id: device.user_id.clone(),
        device_label: device.device_label.clone(),
        credential: device.credential.clone(),
        user_root_secret_key: device.user_root_secret_key.clone(),
        user_root_public_key: device.user_root_public_key.clone(),
        own_root_delegation_certificate: device.own_root_delegation_certificate.clone(),
        signature_secret_key: device.signature_secret_key.clone(),
        signature_public_key: device.signature_public_key.clone(),
        hpke_secret_key: device.hpke_secret_key.clone(),
        hpke_public_key: device.hpke_public_key.clone(),
        key_packages: device.mls_storage.key_packages_snapshot()?,
    })
}

fn build_group_state_record(
    runtime: &WasmMlsRuntime,
    device_id: &str,
    mls_group_id: &[u8],
    state: Vec<u8>,
) -> Result<serde_json::Value, ApiError> {
    keyed_record_value(&KeyedMlsGroupStateRecordV2 {
        record_version: KEYED_STORAGE_RECORD_VERSION.to_string(),
        server_profile_id: runtime.server_profile_id.clone(),
        profile_storage_id: runtime.profile_storage_id.clone(),
        kind: "device-mls-group-state".to_string(),
        device_id: device_id.to_string(),
        mls_group_id: encode_b64url(mls_group_id),
        group_state: MlsGroupStateRecordV2 {
            mls_group_id: mls_group_id.to_vec(),
            state,
        },
    })
}

fn build_epoch_record(
    runtime: &WasmMlsRuntime,
    device_id: &str,
    mls_group_id: &[u8],
    epoch: u64,
    state: Vec<u8>,
) -> Result<serde_json::Value, ApiError> {
    keyed_record_value(&KeyedMlsEpochRecordV1 {
        record_version: KEYED_STORAGE_RECORD_VERSION.to_string(),
        server_profile_id: runtime.server_profile_id.clone(),
        profile_storage_id: runtime.profile_storage_id.clone(),
        kind: "device-mls-epoch".to_string(),
        device_id: device_id.to_string(),
        mls_group_id: encode_b64url(mls_group_id),
        epoch,
        state,
    })
}

fn build_room_conversation_group_record(
    runtime: &WasmMlsRuntime,
    device_id: &str,
    group: &RoomConversationDeviceGroupRecordV2,
) -> Result<serde_json::Value, ApiError> {
    keyed_record_value(&KeyedRoomConversationGroupRecordV1 {
        record_version: KEYED_STORAGE_RECORD_VERSION.to_string(),
        server_profile_id: runtime.server_profile_id.clone(),
        profile_storage_id: runtime.profile_storage_id.clone(),
        kind: "device-room-conversation-group".to_string(),
        device_id: device_id.to_string(),
        room_id: group.room_id.clone(),
        mls_group_id: encode_b64url(&group.mls_group_id),
        group: group.clone(),
    })
}

fn build_detached_room_conversation_record(runtime: &WasmMlsRuntime, state: &DetachedRoomConversationMlsStateV1) -> Result<serde_json::Value, ApiError> {
    keyed_record_value(&KeyedDetachedRoomConversationMlsRecordV1 {
        record_version: KEYED_STORAGE_RECORD_VERSION.to_string(),
        server_profile_id: runtime.server_profile_id.clone(),
        profile_storage_id: runtime.profile_storage_id.clone(),
        kind: "device-detached-room-conversation-group".to_string(),
        device_id: state.device_id.clone(),
        detached_state_id: state.detached_state_id.clone(),
        detached_state: state.clone(),
    })
}

fn build_pending_room_conversation_record(
    runtime: &WasmMlsRuntime,
    pending_state: &PendingRoomConversationMlsStateV2,
) -> Result<serde_json::Value, ApiError> {
    keyed_record_value(&KeyedPendingRoomConversationMlsRecordV1 {
        record_version: KEYED_STORAGE_RECORD_VERSION.to_string(),
        server_profile_id: runtime.server_profile_id.clone(),
        profile_storage_id: runtime.profile_storage_id.clone(),
        kind: "pending-room-conversation-mls".to_string(),
        pending_state_id: pending_state.pending_state_id.clone(),
        pending_state: pending_state.clone(),
    })
}

fn build_trusted_user_root_record(
    runtime: &WasmMlsRuntime,
    record: &TrustedUserRootRecordV1,
) -> Result<serde_json::Value, ApiError> {
    keyed_record_value(&KeyedTrustedUserRootHistoryRecordV1 {
        record_version: KEYED_STORAGE_RECORD_VERSION.to_string(),
        server_profile_id: runtime.server_profile_id.clone(),
        profile_storage_id: runtime.profile_storage_id.clone(),
        kind: "user-trusted-root-history-v2".to_string(),
        user_id: record.user_id.clone(),
        root_public_key: record.root_public_key.clone(),
        root_generation: record.root_generation,
        pinned_at: record.pinned_at.clone(),
        updated_at: record.updated_at.clone(),
        superseded_roots: record.superseded_roots.clone(),
    })
}

/// Drains every dirty ledger (runtime-level and each device's storage) and
/// emits exactly the touched records. Existence decides put vs delete, so a
/// ledger surviving an errored call self-heals on the next successful drain.
fn emit_scoped_storage_changes(
    runtime: &mut WasmMlsRuntime,
) -> Result<StorageChangeSetV1, ApiError> {
    let dirty = std::mem::take(&mut runtime.dirty);
    let mut puts = Vec::new();
    let mut deletes = Vec::new();

    for (device_id, device) in &runtime.devices {
        let storage_dirty = device.mls_storage.drain_dirty_scope()?;
        if storage_dirty.key_packages_touched || dirty.device_cores.contains(device_id) {
            puts.push(StorageRecordPutV1 {
                record_key: device_core_record_key(device_id),
                record: build_device_core_record(runtime, device)?,
            });
        }
        for mls_group_id in &storage_dirty.groups {
            let record_key = device_mls_group_state_record_key(device_id, mls_group_id);
            match device.mls_storage.group_state_bytes(mls_group_id)? {
                Some(state) => puts.push(StorageRecordPutV1 {
                    record: build_group_state_record(runtime, device_id, mls_group_id, state)?,
                    record_key,
                }),
                None => deletes.push(record_key),
            }
        }
        for (mls_group_id, epoch) in &storage_dirty.epochs {
            let record_key = device_mls_epoch_record_key(device_id, mls_group_id, *epoch);
            match device.mls_storage.epoch_state_bytes(mls_group_id, *epoch)? {
                Some(state) => puts.push(StorageRecordPutV1 {
                    record: build_epoch_record(runtime, device_id, mls_group_id, *epoch, state)?,
                    record_key,
                }),
                None => deletes.push(record_key),
            }
        }
    }

    for (device_id, room_id, mls_group_id) in &dirty.room_groups {
        let record_key =
            device_room_conversation_group_record_key(device_id, room_id, mls_group_id);
        let group = runtime.devices.get(device_id).and_then(|device| {
            device
                .room_conversation_groups
                .iter()
                .find(|group| &group.mls_group_id == mls_group_id && &group.room_id == room_id)
        });
        match group {
            Some(group) => puts.push(StorageRecordPutV1 {
                record: build_room_conversation_group_record(runtime, device_id, group)?,
                record_key,
            }),
            None => deletes.push(record_key),
        }
    }

    for (device_id, detached_state_id) in &dirty.detached_states {
        let record_key = device_detached_room_conversation_group_record_key(device_id, detached_state_id);
        match runtime.detached_room_conversation_mls_states.get(&(device_id.clone(), detached_state_id.clone())) {
            Some(state) => puts.push(StorageRecordPutV1 { record: build_detached_room_conversation_record(runtime, state)?, record_key }),
            None => deletes.push(record_key),
        }
    }

    for pending_state_id in &dirty.pending_states {
        let record_key = pending_room_conversation_mls_record_key(pending_state_id);
        match runtime
            .pending_room_conversation_mls_states
            .get(pending_state_id)
        {
            Some(pending_state) => puts.push(StorageRecordPutV1 {
                record: build_pending_room_conversation_record(runtime, pending_state)?,
                record_key,
            }),
            None => deletes.push(record_key),
        }
    }

    for key in &dirty.room_root_boundaries {
        let (device_id, mls_group_id, user_id) = key;
        let generations = runtime.room_root_boundaries.get(key).ok_or_else(|| ApiError::invalid("roomRootBoundary", "room boundary cannot be removed"))?;
        puts.push(StorageRecordPutV1 {
            record_key: room_root_boundary_record_key(device_id, mls_group_id, user_id),
            record: keyed_record_value(&KeyedRoomRootBoundaryRecordV1 {
                record_version: KEYED_STORAGE_RECORD_VERSION.to_string(),
                server_profile_id: runtime.server_profile_id.clone(),
                profile_storage_id: runtime.profile_storage_id.clone(),
                kind: "device-room-root-boundary".to_string(),
                device_id: device_id.clone(),
                mls_group_id: encode_b64url(mls_group_id),
                user_id: user_id.clone(),
                generations: generations.clone(),
            })?,
        });
    }

    for user_id in &dirty.trusted_roots {
        let record_key = trusted_user_root_record_key(user_id);
        match runtime.trusted_roots.get(user_id) {
            Some(record) => puts.push(StorageRecordPutV1 {
                record: build_trusted_user_root_record(runtime, record)?,
                record_key,
            }),
            None => deletes.push(record_key),
        }
    }

    Ok(StorageChangeSetV1 { puts, deletes })
}

/// Captures the trimmed pending storage from a prepare attempt's fork: the
/// target group (the only group finalize adopts) plus the key packages.
fn pending_storage_from_fork(
    fork: &DeviceMlsStorage,
    mls_group_id: &[u8],
) -> Result<PendingRoomConversationMlsStorageV1, ApiError> {
    let (target_group, target_epochs) = fork.snapshot_group(mls_group_id)?.ok_or_else(|| {
        ApiError::new(
            "group_state_missing",
            "pending room conversation MLS storage is missing the accepted group state",
        )
    })?;
    Ok(PendingRoomConversationMlsStorageV1 {
        target_group,
        target_epochs,
        key_packages: fork.key_packages_snapshot()?,
    })
}

fn validate_keyed_record_scope(
    record_version: &str,
    server_profile_id: &str,
    profile_storage_id: &str,
    runtime: &WasmMlsRuntime,
) -> Result<(), ApiError> {
    if record_version != KEYED_STORAGE_RECORD_VERSION {
        return Err(ApiError::invalid(
            "storedProfileRecords[]",
            "unsupported keyed profile record version",
        ));
    }
    runtime.ensure_server_profile(server_profile_id)?;
    if profile_storage_id != runtime.profile_storage_id {
        return Err(ApiError::invalid(
            "profileStorageId",
            "keyed profile record profile mismatch",
        ));
    }
    Ok(())
}

pub(super) const IDENTITY_FORMAT_RESET_REQUIRED: &str = "e2ee_identity_format_reset_required";

pub(super) fn reject_unsupported_identity_format<'a>(
    records: impl IntoIterator<Item = &'a serde_json::Value>,
) -> Result<(), ApiError> {
    for record in records {
        if record.get("kind").and_then(serde_json::Value::as_str) != Some("device-core") {
            continue;
        }
        let version = record
            .pointer("/credential/credentialVersion")
            .and_then(serde_json::Value::as_str);
        if let Some(version) = version {
            if version != DEVICE_CREDENTIAL_VERSION {
                return Err(ApiError::new(
                    IDENTITY_FORMAT_RESET_REQUIRED,
                    "local E2EE identity uses an unsupported credential format",
                ));
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProfileRestoreFailure {
    record_key: String,
    code: String,
}

fn restore_keyed_profile_records(
    runtime: &mut WasmMlsRuntime,
    mut records: Vec<StoredProfileRecordInputV1>,
) -> Result<Vec<ProfileRestoreFailure>, ApiError> {
    reject_unsupported_identity_format(records.iter().map(|stored| &stored.record))?;
    records.sort_by_key(|stored| match stored.record.get("kind").and_then(serde_json::Value::as_str) {
        Some("device-core") => 0,
        Some("device-mls-group-state") => 1,
        Some("device-mls-epoch") => 2,
        Some("device-room-conversation-group") => 3,
        _ => 4,
    });
    let mut failures = Vec::new();
    for stored in records {
        let key = stored.record_key.clone();
        let result = (|| -> Result<(), ApiError> {
            let kind = stored.record.get("kind").and_then(serde_json::Value::as_str).unwrap_or("");
            let dependent = if kind == "pending-room-conversation-mls" { &stored.record["pendingState"] } else { &stored.record };
            if kind != "device-core" {
                if let Some(device_id) = dependent.get("deviceId").and_then(serde_json::Value::as_str) {
                    if !runtime.devices.contains_key(device_id) {
                        return Err(ApiError::new("dependency_unavailable", "device core is unavailable"));
                    }
                    if kind == "device-mls-epoch" || kind == "device-room-conversation-group" {
                        let group_id = dependent.get("mlsGroupId").and_then(serde_json::Value::as_str)
                            .ok_or_else(|| ApiError::missing("mlsGroupId"))?;
                        let group_id = decode_b64url("mlsGroupId", group_id)?;
                        if !runtime.device(device_id)?.mls_storage.has_group(&group_id)? {
                            return Err(ApiError::new("dependency_unavailable", "group state is unavailable"));
                        }
                    }
                }
            }
            if kind == "device-mls-group-state" {
                let record: KeyedMlsGroupStateRecordV2 = serde_json::from_value(stored.record.clone())
                    .map_err(|_| ApiError::invalid("storedProfileRecords[].record", "invalid group state"))?;
                let device = runtime.device(&record.device_id)?;
                let storage = device.mls_storage.fork()?;
                storage.restore_group_state(record.group_state.clone())?;
                let group = bootstrap_client(device, storage)?.load_group(&record.group_state.mls_group_id).map_err(mls_error)?;
                if group.context().group_id() != record.group_state.mls_group_id.as_slice() {
                    return Err(ApiError::invalid("mlsGroupId", "snapshot group identity does not match record"));
                }
            }
            if kind == "device-detached-room-conversation-group" {
                let record: KeyedDetachedRoomConversationMlsRecordV1 = serde_json::from_value(stored.record.clone())
                    .map_err(|_| ApiError::invalid("storedProfileRecords[].record", "invalid detached state"))?;
                let state = record.detached_state;
                if state.target_group.mls_group_id != state.group.mls_group_id {
                    return Err(ApiError::invalid("mlsGroupId", "detached snapshot group identity does not match record"));
                }
                let device = runtime.device(&state.device_id)?;
                let storage = device.mls_storage.fork()?;
                for epoch in &state.target_epochs {
                    validate_restored_epoch(&state.group.mls_group_id, epoch.epoch, &epoch.state)?;
                }
                storage.import_group_record(state.target_group, state.target_epochs)?;
                let group = bootstrap_client(device, storage)?.load_group(&state.group.mls_group_id).map_err(mls_error)?;
                if group.context().group_id() != state.group.mls_group_id.as_slice() {
                    return Err(ApiError::invalid("mlsGroupId", "detached snapshot group identity does not match record"));
                }
            }
            if kind == "pending-room-conversation-mls" {
                let record: KeyedPendingRoomConversationMlsRecordV1 = serde_json::from_value(stored.record.clone())
                    .map_err(|_| ApiError::invalid("storedProfileRecords[].record", "invalid pending state"))?;
                let pending = record.pending_state;
                let device = runtime.device(&pending.device_id)?;
                let storage = device.mls_storage.fork()?;
                for epoch in &pending.mls_storage.target_epochs {
                    validate_restored_epoch(&pending.mls_group_id, epoch.epoch, &epoch.state)?;
                }
                storage.import_group_record(pending.mls_storage.target_group, pending.mls_storage.target_epochs)?;
                storage.import_key_packages(pending.mls_storage.key_packages)?;
                let group = bootstrap_client(device, storage)?.load_group(&pending.mls_group_id).map_err(mls_error)?;
                if group.context().group_id() != pending.mls_group_id.as_slice() {
                    return Err(ApiError::invalid("mlsGroupId", "pending snapshot group identity does not match record"));
                }
            }
            adopt_keyed_profile_records(runtime, vec![stored])
        })();
        if let Err(error) = result {
            runtime.unavailable_record_keys.insert(key.clone());
            failures.push(ProfileRestoreFailure { record_key: key, code: error.code.to_string() });
        }
    }
    Ok(failures)
}

fn adopt_keyed_profile_records(
    runtime: &mut WasmMlsRuntime,
    stored_profile_records: Vec<StoredProfileRecordInputV1>,
) -> Result<(), ApiError> {
    reject_unsupported_identity_format(stored_profile_records.iter().map(|stored| &stored.record))?;
    let mut device_cores = BTreeMap::new();
    let mut group_states = Vec::new();
    let mut epoch_records = Vec::new();
    let mut room_groups = Vec::new();
    let mut pending_states = Vec::new();
    let mut detached_states = Vec::new();
    let mut trusted_roots = Vec::new();
    let mut room_root_boundaries = Vec::new();

    for stored_record in stored_profile_records {
        let kind = stored_record
            .record
            .get("kind")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| {
                ApiError::invalid("storedProfileRecords[].record.kind", "missing kind")
            })?;
        match kind {
            "device-core" => {
                let record: KeyedDeviceCoreRecordV1 = serde_json::from_value(stored_record.record)
                    .map_err(|_| {
                        ApiError::invalid(
                            "storedProfileRecords[].record",
                            "invalid device core record",
                        )
                    })?;
                validate_keyed_record_scope(
                    &record.record_version,
                    &record.server_profile_id,
                    &record.profile_storage_id,
                    runtime,
                )?;
                if stored_record.record_key != device_core_record_key(&record.device_id) {
                    return Err(ApiError::invalid(
                        "storedProfileRecords[].recordKey",
                        "device core record key mismatch",
                    ));
                }
                device_cores.insert(record.device_id.clone(), record);
            }
            "device-mls-group-state" => {
                let record: KeyedMlsGroupStateRecordV2 =
                    serde_json::from_value(stored_record.record).map_err(|_| {
                        ApiError::invalid(
                            "storedProfileRecords[].record",
                            "invalid MLS group state record",
                        )
                    })?;
                validate_keyed_record_scope(
                    &record.record_version,
                    &record.server_profile_id,
                    &record.profile_storage_id,
                    runtime,
                )?;
                if stored_record.record_key
                    != device_mls_group_state_record_key(
                        &record.device_id,
                        &record.group_state.mls_group_id,
                    )
                    || record.mls_group_id != encode_b64url(&record.group_state.mls_group_id)
                {
                    return Err(ApiError::invalid(
                        "storedProfileRecords[].recordKey",
                        "MLS group state record key mismatch",
                    ));
                }
                group_states.push(record);
            }
            "device-mls-epoch" => {
                let record: KeyedMlsEpochRecordV1 = serde_json::from_value(stored_record.record)
                    .map_err(|_| {
                        ApiError::invalid(
                            "storedProfileRecords[].record",
                            "invalid MLS epoch record",
                        )
                    })?;
                validate_keyed_record_scope(
                    &record.record_version,
                    &record.server_profile_id,
                    &record.profile_storage_id,
                    runtime,
                )?;
                let mls_group_id = decode_b64url("mlsGroupId", &record.mls_group_id)?;
                if stored_record.record_key
                    != device_mls_epoch_record_key(&record.device_id, &mls_group_id, record.epoch)
                {
                    return Err(ApiError::invalid(
                        "storedProfileRecords[].recordKey",
                        "MLS epoch record key mismatch",
                    ));
                }
                epoch_records.push((record, mls_group_id));
            }
            "device-room-conversation-group" => {
                let record: KeyedRoomConversationGroupRecordV1 =
                    serde_json::from_value(stored_record.record).map_err(|_| {
                        ApiError::invalid(
                            "storedProfileRecords[].record",
                            "invalid room conversation group record",
                        )
                    })?;
                validate_keyed_record_scope(
                    &record.record_version,
                    &record.server_profile_id,
                    &record.profile_storage_id,
                    runtime,
                )?;
                if stored_record.record_key
                    != device_room_conversation_group_record_key(
                        &record.device_id,
                        &record.group.room_id,
                        &record.group.mls_group_id,
                    )
                    || record.room_id != record.group.room_id
                    || record.mls_group_id != encode_b64url(&record.group.mls_group_id)
                {
                    return Err(ApiError::invalid(
                        "storedProfileRecords[].recordKey",
                        "room conversation group record key mismatch",
                    ));
                }
                room_groups.push(record);
            }
            "device-detached-room-conversation-group" => {
                let record: KeyedDetachedRoomConversationMlsRecordV1 = serde_json::from_value(stored_record.record)
                    .map_err(|_| ApiError::invalid("storedProfileRecords[].record", "invalid detached state"))?;
                validate_keyed_record_scope(&record.record_version, &record.server_profile_id, &record.profile_storage_id, runtime)?;
                if stored_record.record_key != device_detached_room_conversation_group_record_key(&record.device_id, &record.detached_state_id)
                    || record.detached_state.device_id != record.device_id
                    || record.detached_state.detached_state_id != record.detached_state_id {
                    return Err(ApiError::invalid("storedProfileRecords[].recordKey", "detached state record key mismatch"));
                }
                detached_states.push(record);
            }
            "pending-room-conversation-mls" => {
                let record: KeyedPendingRoomConversationMlsRecordV1 =
                    serde_json::from_value(stored_record.record).map_err(|_| {
                        ApiError::invalid(
                            "storedProfileRecords[].record",
                            "invalid pending room conversation MLS record",
                        )
                    })?;
                validate_keyed_record_scope(
                    &record.record_version,
                    &record.server_profile_id,
                    &record.profile_storage_id,
                    runtime,
                )?;
                if stored_record.record_key
                    != pending_room_conversation_mls_record_key(&record.pending_state_id)
                    || record.pending_state_id != record.pending_state.pending_state_id
                {
                    return Err(ApiError::invalid(
                        "storedProfileRecords[].recordKey",
                        "pending room conversation MLS record key mismatch",
                    ));
                }
                pending_states.push(record);
            }
            "device-room-root-boundary" => {
                let record: KeyedRoomRootBoundaryRecordV1 = serde_json::from_value(stored_record.record)
                    .map_err(|_| ApiError::invalid("storedProfileRecords[].record", "invalid room root boundary"))?;
                validate_keyed_record_scope(&record.record_version, &record.server_profile_id, &record.profile_storage_id, runtime)?;
                let group_id = decode_b64url("mlsGroupId", &record.mls_group_id)?;
                if stored_record.record_key != room_root_boundary_record_key(&record.device_id, &group_id, &record.user_id)
                    || record.device_id.is_empty() || record.user_id.is_empty() || group_id.is_empty()
                    || record.generations.is_empty() || record.generations.contains_key(&0) {
                    return Err(ApiError::invalid("storedProfileRecords[].record", "invalid room root boundary identity or generations"));
                }
                room_root_boundaries.push((record, group_id));
            }
            "user-trusted-root-history-v2" => {
                let record: KeyedTrustedUserRootHistoryRecordV1 =
                    serde_json::from_value(stored_record.record).map_err(|_| {
                        ApiError::invalid(
                            "storedProfileRecords[].record",
                            "invalid trusted user root record",
                        )
                    })?;
                validate_keyed_record_scope(
                    &record.record_version,
                    &record.server_profile_id,
                    &record.profile_storage_id,
                    runtime,
                )?;
                if stored_record.record_key != trusted_user_root_record_key(&record.user_id) {
                    return Err(ApiError::invalid(
                        "storedProfileRecords[].recordKey",
                        "trusted user root record key mismatch",
                    ));
                }
                if record.root_generation < 1 || record.root_public_key.len() != 32 {
                    return Err(ApiError::invalid(
                        "storedProfileRecords[].record",
                        "trusted user root record is invalid",
                    ));
                }
                let mut previous_generation = 0;
                for root in &record.superseded_roots {
                    if root.root_public_key.len() != 32 || root.root_generation <= previous_generation
                        || root.root_generation >= record.root_generation
                    {
                        return Err(ApiError::invalid("storedProfileRecords[].record", "trusted user root history is invalid"));
                    }
                    previous_generation = root.root_generation;
                }
                trusted_roots.push(record);
            }
            _ => {
                return Err(ApiError::invalid(
                    "storedProfileRecords[].record.kind",
                    "unsupported keyed profile record kind",
                ));
            }
        }
    }

    for record in device_cores.into_values() {
        let mls_storage = DeviceMlsStorage::default();
        mls_storage.restore_key_packages(&record.key_packages)?;
        let device_id = record.device_id.clone();
        let device = DeviceRecordV1 {
                device_id: record.device_id,
                server_profile_id: record.server_profile_id,
                user_id: record.user_id,
                device_label: record.device_label,
                credential: record.credential,
                user_root_secret_key: record.user_root_secret_key,
                user_root_public_key: record.user_root_public_key,
                own_root_delegation_certificate: record.own_root_delegation_certificate,
                signature_secret_key: record.signature_secret_key,
                signature_public_key: record.signature_public_key,
                hpke_secret_key: record.hpke_secret_key,
                hpke_public_key: record.hpke_public_key,
                mls_storage,
                room_conversation_groups: Vec::new(),
            };
        validate_restored_device_core(&device)?;
        bootstrap_client(&device, device.mls_storage.clone())?;
        runtime.devices.insert(device_id, device);
    }

    for record in group_states {
        let device = runtime.device_mut(&record.device_id)?;
        device.mls_storage.restore_group_state(record.group_state)?;
    }
    for (record, mls_group_id) in epoch_records {
        let device = runtime.device_mut(&record.device_id)?;
        device
            .mls_storage
            .restore_epoch(&mls_group_id, record.epoch, record.state)?;
    }
    for record in room_groups {
        let device = runtime.device_mut(&record.device_id)?;
        device.room_conversation_groups.push(record.group);
    }
    for record in detached_states {
        runtime.detached_room_conversation_mls_states.insert((record.device_id, record.detached_state_id), record.detached_state);
    }
    for record in pending_states {
        runtime.pending_room_conversation_mls_states.insert(
            record.pending_state.pending_state_id.clone(),
            record.pending_state,
        );
    }
    for (record, group_id) in room_root_boundaries {
        let generations = runtime.room_root_boundaries.entry((record.device_id, group_id, record.user_id)).or_default();
        for (generation, epoch) in record.generations {
            let first = generations.entry(generation).or_insert(epoch);
            *first = (*first).min(epoch);
        }
    }
    for record in trusted_roots {
        runtime.trusted_roots.insert(
            record.user_id.clone(),
            TrustedUserRootRecordV1 {
                user_id: record.user_id,
                root_public_key: record.root_public_key,
                root_generation: record.root_generation,
                pinned_at: record.pinned_at,
                updated_at: record.updated_at,
                superseded_roots: record.superseded_roots,
            },
        );
    }

    Ok(())
}

fn validate_restored_device_core(device: &DeviceRecordV1) -> Result<(), ApiError> {
    device.credential.validate_shape().map_err(ApiError::from)?;
    let signature_payload = canonical_protocol_bytes(&device.credential.unsigned_payload())
        .map_err(ApiError::from)?;
    verify_credential_signature_with_chain(
        &signature_payload,
        &device.credential.device_signature_by_user_identity_key,
        &device.credential.issuer_certificate_chain,
        &device.credential.user_identity_public_key,
        Vec::new(),
        Vec::new(),
        &device.credential.created_at,
        &device.credential.created_at,
    ).map_err(ApiError::from)?;
    if let Some(certificate) = &device.own_root_delegation_certificate {
        verify_own_root_delegation_certificate(certificate, &device.credential, &device.signature_public_key)?;
    }
    let suite = suite_provider()?;
    if device.signature_secret_key.len() != 64
        || device.signature_public_key.len() != 32
        || device.hpke_secret_key.len() != 32
        || device.hpke_public_key.len() != 32
        || device.credential.device_id != device.device_id
        || device.credential.server_profile_id != device.server_profile_id
        || device.credential.user_id != device.user_id
        || device.credential.device_identity_public_key != device.signature_public_key
    {
        return Err(ApiError::invalid("deviceCore", "invalid device key material"));
    }
    let derived = suite.signature_key_derive_public(
        &SignatureSecretKey::new(device.signature_secret_key.clone()),
    ).map_err(|_| crypto_error())?;
    if derived.as_ref() != device.signature_public_key.as_slice() {
        return Err(ApiError::invalid("deviceCore", "signing key pair mismatch"));
    }
    let challenge = b"speakeasy-restored-device-key-validation-v1";
    let sealed = seal_plaintext_to_public_key(&device.hpke_public_key, challenge)?;
    if open_sealed_payload_with_device(device, sealed)? != challenge {
        return Err(ApiError::invalid("deviceCore", "HPKE key pair mismatch"));
    }
    if let Some(secret) = &device.user_root_secret_key {
        if secret.len() != 64 {
            return Err(ApiError::invalid("deviceCore", "invalid root secret key"));
        }
        let derived = suite.signature_key_derive_public(
            &SignatureSecretKey::new(secret.clone()),
        ).map_err(|_| crypto_error())?;
        if device.user_root_public_key.as_deref() != Some(derived.as_ref()) {
            return Err(ApiError::invalid("deviceCore", "root key pair mismatch"));
        }
    }
    if let Some(public) = &device.user_root_public_key {
        if public.len() != 32 || *public != device.credential.user_identity_public_key {
            return Err(ApiError::invalid("deviceCore", "root public key mismatch"));
        }
    }
    Ok(())
}

fn validate_restored_epoch(group_id: &[u8], epoch: u64, state: &[u8]) -> Result<(), ApiError> {
    restored_epoch_has_application_secrets(group_id, epoch, state).map(|_| ())
}

fn restored_epoch_has_application_secrets(group_id: &[u8], epoch: u64, state: &[u8]) -> Result<bool, ApiError> {
    decode_restored_epoch(group_id, epoch, state).map(|(has_secrets, _)| has_secrets)
}

fn restored_epoch_signature_keys(group_id: &[u8], epoch: u64, state: &[u8]) -> Result<Vec<Option<SignaturePublicKey>>, ApiError> {
    decode_restored_epoch(group_id, epoch, state).map(|(_, signatures)| signatures)
}

fn decode_restored_epoch(group_id: &[u8], epoch: u64, state: &[u8]) -> Result<(bool, Vec<Option<SignaturePublicKey>>), ApiError> {
    let decode = || -> Result<(bool, Vec<Option<SignaturePublicKey>>), mls_rs::mls_rs_codec::Error> {
        let mut reader = state;
        let context = mls_rs_core::group::GroupContext::mls_decode(&mut reader)?;
        let self_index = u32::mls_decode(&mut reader)?;
        let sender_data: Vec<u8> = mls_rs::mls_rs_codec::byte_vec::mls_decode(&mut reader)?;
        let nodes: BTreeMap<u32, RestoredEpochSecretNode> = BTreeMap::mls_decode(&mut reader)?;
        let leaf_count = u32::mls_decode(&mut reader)?;
        let signatures = Vec::<Option<SignaturePublicKey>>::mls_decode(&mut reader)?;

        let empty_secrets = sender_data.is_empty() && nodes.is_empty() && leaf_count == 0;
        let secrets_valid = if empty_secrets {
            self_index as usize <= signatures.len()
        } else {
            sender_data.len() == 32 && leaf_count > 0 && self_index < leaf_count
                && signatures.len().next_power_of_two() == leaf_count as usize
                && (self_index as usize) < signatures.len()
                && nodes.iter().all(|(index, node)| u64::from(*index) < 2 * u64::from(leaf_count) - 1 && node.valid())
        };
        if !reader.is_empty() || context.group_id != group_id || context.epoch != epoch
            || context.cipher_suite != MlsCipherSuite::CURVE25519_AES128
            || !secrets_valid || signatures.is_empty()
            || signatures.iter().flatten().any(|key| key.as_ref().len() != 32)

        {
            return Err(mls_rs::mls_rs_codec::Error::UnexpectedEOF);
        }
        Ok((!empty_secrets, signatures))
    };
    decode().map_err(|_| ApiError::invalid("epoch.state", "invalid MLS epoch payload"))
}

#[derive(mls_rs::mls_rs_codec::MlsDecode)]
#[repr(u8)]
enum RestoredEpochSecretNode {
    Secret(RestoredEpochSecret) = 0u8,
    Ratchet(RestoredEpochRatchets) = 1u8,
}

impl RestoredEpochSecretNode {
    fn valid(&self) -> bool {
        match self {
            Self::Secret(secret) => secret.0.len() == 32,
            Self::Ratchet(ratchets) => [&ratchets.application, &ratchets.handshake]
                .iter().all(|ratchet| ratchet.secret.0.len() == 32 && ratchet.generation < u32::MAX
                    && ratchet.history.iter().all(|key| key.nonce.0.len() == 12 && key.key.0.len() == 16 && key.generation < ratchet.generation)),
        }
    }
}

#[derive(mls_rs::mls_rs_codec::MlsDecode)]
struct RestoredEpochSecret(
    #[mls_codec(with = "mls_rs::mls_rs_codec::byte_vec")]
    zeroize::Zeroizing<Vec<u8>>,
);

#[derive(mls_rs::mls_rs_codec::MlsDecode)]
struct RestoredEpochRatchets {
    application: RestoredEpochRatchet,
    handshake: RestoredEpochRatchet,
}

#[derive(mls_rs::mls_rs_codec::MlsDecode)]
struct RestoredEpochRatchet {
    secret: RestoredEpochSecret,
    generation: u32,
    history: Vec<RestoredMessageKey>,
}

#[derive(mls_rs::mls_rs_codec::MlsDecode)]
struct RestoredMessageKey {
    nonce: RestoredEpochSecret,
    key: RestoredEpochSecret,
    generation: u32,
}

fn sign_credential(
    unsigned: UnsignedDeviceCredentialV1,
    signature_secret_key: &[u8],
    device_label: String,
    issuer_certificate_chain: Vec<SignedRootDelegationCertificateV1>,
) -> Result<SpeakeasyDeviceCredentialV1, ApiError> {
    let payload = canonical_protocol_bytes(&unsigned).map_err(ApiError::from)?;
    let signature = suite_provider()?
        .sign(
            &SignatureSecretKey::new(signature_secret_key.to_vec()),
            &payload,
        )
        .map_err(|_| crypto_error())?;
    let user_identity_public_key =
        decode_b64url("userIdentityPublicKey", &unsigned.user_identity_public_key)?;
    let device_identity_public_key = decode_b64url(
        "deviceIdentityPublicKey",
        &unsigned.device_identity_public_key,
    )?;

    Ok(SpeakeasyDeviceCredentialV1 {
        credential_version: DEVICE_CREDENTIAL_VERSION.to_string(),
        server_profile_id: unsigned.server_profile_id,
        user_id: unsigned.user_id,
        user_identity_public_key,
        user_identity_generation: unsigned.user_identity_generation,
        device_id: unsigned.device_id,
        device_identity_public_key,
        device_label,
        created_at: unsigned.created_at,
        device_signature_by_user_identity_key: signature,
        issuer_certificate_chain,
    })
}

fn validate_aad_for_room_conversation_group(
    runtime: &WasmMlsRuntime,
    group: &RoomConversationDeviceGroupRecordV2,
    aad: &SpeakeasyMlsAadV1,
    expected_kind: SpeakeasyMlsEventKindV1,
) -> Result<(), ApiError> {
    aad.validate_shape().map_err(ApiError::from)?;
    runtime.ensure_server_profile(&aad.server_profile_id)?;
    if aad.room_id != group.room_id {
        return Err(ApiError::new("room_mismatch", "room identifier mismatch"));
    }
    if aad.mls_group_id != group.mls_group_id {
        return Err(ApiError::new("group_mismatch", "group identifier mismatch"));
    }
    if aad.event_kind != expected_kind {
        return Err(ApiError::invalid("eventKind", "unexpected MLS event kind"));
    }
    if aad.epoch != group.epoch {
        return Err(ApiError::new("epoch_mismatch", "group epoch mismatch"));
    }
    Ok(())
}

fn validate_aad_for_room_conversation_group_replay(
    runtime: &WasmMlsRuntime,
    group: &RoomConversationDeviceGroupRecordV2,
    aad: &SpeakeasyMlsAadV1,
    expected_kind: SpeakeasyMlsEventKindV1,
) -> Result<(), ApiError> {
    aad.validate_shape().map_err(ApiError::from)?;
    runtime.ensure_server_profile(&aad.server_profile_id)?;
    if aad.room_id != group.room_id {
        return Err(ApiError::new("room_mismatch", "room identifier mismatch"));
    }
    if aad.mls_group_id != group.mls_group_id {
        return Err(ApiError::new("group_mismatch", "group identifier mismatch"));
    }
    if aad.event_kind != expected_kind {
        return Err(ApiError::invalid("eventKind", "unexpected MLS event kind"));
    }
    if aad.epoch > group.epoch {
        return Err(ApiError::new("epoch_mismatch", "group epoch mismatch"));
    }
    Ok(())
}

fn is_room_conversation_application_message_kind(kind: &SpeakeasyMlsEventKindV1) -> bool {
    matches!(
        kind,
        SpeakeasyMlsEventKindV1::Application
            | SpeakeasyMlsEventKindV1::HistoryRequest
            | SpeakeasyMlsEventKindV1::HistoryGrant
            | SpeakeasyMlsEventKindV1::DeviceNotice
    )
}

fn speakeasy_mls_rules() -> DefaultMlsRules {
    DefaultMlsRules::new()
        .with_commit_options(
            CommitOptions::new()
                .with_ratchet_tree_extension(true)
                .with_single_welcome_message(false),
        )
        .with_encryption_options(EncryptionOptions::new(false, PaddingMode::None))
}

fn signing_identity_for_device(device: &DeviceRecordV1) -> Result<SigningIdentity, ApiError> {
    Ok(SigningIdentity::new(
        crate::speakeasy_mls_credential(device.credential.clone()).map_err(ApiError::from)?,
        SignaturePublicKey::new(device.signature_public_key.clone()),
    ))
}

fn bootstrap_client(
    device: &DeviceRecordV1,
    storage: DeviceMlsStorage,
) -> Result<Client<impl MlsConfig>, ApiError> {
    Ok(Client::builder()
        .identity_provider(BootstrapMlsIdentityProvider)
        .crypto_provider(RustCryptoProvider::with_enabled_cipher_suites(vec![
            MlsCipherSuite::CURVE25519_AES128,
        ]))
        .key_package_repo(storage.clone())
        .group_state_storage(storage)
        .mls_rules(speakeasy_mls_rules())
        .extension_type(SPEAKEASY_GROUP_CONTEXT_EXTENSION_TYPE)
        .signing_identity(
            signing_identity_for_device(device)?,
            SignatureSecretKey::new(device.signature_secret_key.clone()),
            MlsCipherSuite::CURVE25519_AES128,
        )
        .build())
}

fn room_conversation_client(
    runtime: &mut WasmMlsRuntime,
    device: &DeviceRecordV1,
    identity_authority: RoomConversationIdentityAuthorityV2,
    storage: DeviceMlsStorage,
) -> Result<Client<impl MlsConfig>, ApiError> {
    let identity_provider = RoomConversationMlsIdentityProvider::new(runtime, identity_authority)?;
    room_conversation_client_with_provider(device, identity_provider, storage)
}

fn room_conversation_client_with_provider(
    device: &DeviceRecordV1,
    identity_provider: RoomConversationMlsIdentityProvider,
    storage: DeviceMlsStorage,
) -> Result<Client<impl MlsConfig>, ApiError> {
    identity_provider.validate_local_device(device)?;
    Ok(Client::builder()
        .identity_provider(identity_provider)
        .crypto_provider(RustCryptoProvider::with_enabled_cipher_suites(vec![
            MlsCipherSuite::CURVE25519_AES128,
        ]))
        .key_package_repo(storage.clone())
        .group_state_storage(storage)
        .mls_rules(speakeasy_mls_rules())
        .extension_type(SPEAKEASY_GROUP_CONTEXT_EXTENSION_TYPE)
        .signing_identity(
            signing_identity_for_device(device)?,
            SignatureSecretKey::new(device.signature_secret_key.clone()),
            MlsCipherSuite::CURVE25519_AES128,
        )
        .build())
}

fn room_conversation_replay_client(
    runtime: &mut WasmMlsRuntime,
    device: &DeviceRecordV1,
    identity_authority: RoomConversationIdentityAuthorityV2,
    commit_identity_authority: RoomConversationIdentityAuthorityV2,
    historical_signing_identity_fingerprints: BTreeSet<Vec<u8>>,
    pre_commit_generations: BTreeMap<String, u32>,
    storage: DeviceMlsStorage,
) -> Result<
    (
        Client<impl MlsConfig>,
        HistoricalRoomMlsReplayIdentityProvider,
    ),
    ApiError,
> {
    let identity_provider = HistoricalRoomMlsReplayIdentityProvider::new(
        runtime,
        identity_authority,
        commit_identity_authority,
        historical_signing_identity_fingerprints,
        pre_commit_generations,
    )?;
    identity_provider.current.validate_local_device(device)?;
    let client = Client::builder()
        .identity_provider(identity_provider.clone())
        .crypto_provider(RustCryptoProvider::with_enabled_cipher_suites(vec![
            MlsCipherSuite::CURVE25519_AES128,
        ]))
        .key_package_repo(storage.clone())
        .group_state_storage(storage)
        .mls_rules(speakeasy_mls_rules())
        .extension_type(SPEAKEASY_GROUP_CONTEXT_EXTENSION_TYPE)
        .signing_identity(
            signing_identity_for_device(device)?,
            SignatureSecretKey::new(device.signature_secret_key.clone()),
            MlsCipherSuite::CURVE25519_AES128,
        )
        .build();
    Ok((client, identity_provider))
}

fn room_conversation_device_group<'a>(
    device: &'a DeviceRecordV1,
    room_id: &str,
    mls_group_id: &[u8],
) -> Result<&'a RoomConversationDeviceGroupRecordV2, ApiError> {
    device
        .room_conversation_groups
        .iter()
        .find(|group| group.room_id == room_id && group.mls_group_id == mls_group_id)
        .ok_or_else(|| {
            ApiError::new(
                "group_state_missing",
                "room conversation group state is not stored",
            )
        })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InitializeProfileStorageInput {
    server_profile_id: String,
    profile_storage_id: String,
    storage_backend: String,
    sealed_storage_key: String,
    #[serde(default)]
    stored_profile_records: Vec<StoredProfileRecordInputV1>,
    unavailable_record_keys: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct InitializeProfileStorageOutput {
    initialized: bool,
    restore_failures: Vec<ProfileRestoreFailure>,
    server_profile_id: String,
    profile_storage_id: String,
    storage_backend: String,
    ciphersuite: String,
    protocol_version: String,
}

fn initialize_profile_storage_impl(
    input: InitializeProfileStorageInput,
) -> Result<InitializeProfileStorageOutput, ApiError> {
    validate_required_string("serverProfileId", &input.server_profile_id)
        .map_err(ApiError::from)?;
    validate_required_string("profileStorageId", &input.profile_storage_id)
        .map_err(ApiError::from)?;
    if input.storage_backend != STORAGE_BACKEND_INDEXEDDB {
        return Err(ApiError::invalid(
            "storageBackend",
            "unsupported storage backend",
        ));
    }
    let storage_key = decode_b64url("sealedStorageKey", &input.sealed_storage_key)?;
    if storage_key.len() != STORAGE_KEY_BYTES {
        return Err(ApiError::invalid(
            "sealedStorageKey",
            "unexpected storage key length",
        ));
    }
    let _ = suite_provider()?;

    let mut runtime = WasmMlsRuntime {
        server_profile_id: input.server_profile_id.clone(),
        profile_storage_id: input.profile_storage_id.clone(),
        devices: BTreeMap::new(),
        trusted_roots: BTreeMap::new(),
        room_root_boundaries: BTreeMap::new(),
        unavailable_record_keys: input.unavailable_record_keys.into_iter().collect(),
        pending_room_conversation_mls_states: BTreeMap::new(),
        detached_room_conversation_mls_states: BTreeMap::new(),
        dirty: RuntimeDirtyScope::default(),
    };
    let restore_failures = restore_keyed_profile_records(&mut runtime, input.stored_profile_records)?;

    RUNTIME.with(|cell| {
        *cell.borrow_mut() = Some(runtime);
    });
    STAGED_DECRYPT_BATCH.with(|cell| {
        *cell.borrow_mut() = None;
    });

    Ok(InitializeProfileStorageOutput {
        initialized: true,
        restore_failures,
        server_profile_id: input.server_profile_id,
        profile_storage_id: input.profile_storage_id,
        storage_backend: STORAGE_BACKEND_INDEXEDDB.to_string(),
        ciphersuite: SPEAKEASY_MLS_CIPHERSUITE.to_string(),
        protocol_version: MLS_PROTOCOL_VERSION.to_string(),
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AssertDeviceStoredInput {
    device_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AssertDeviceStoredOutput {
    device_id: String,
    stored: bool,
}

fn assert_device_stored_impl(
    input: AssertDeviceStoredInput,
) -> Result<AssertDeviceStoredOutput, ApiError> {
    with_runtime_mut(|runtime| {
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        let device_id = input.device_id;
        runtime.device(&device_id)?;
        Ok(AssertDeviceStoredOutput {
            device_id,
            stored: true,
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListStoredDevicesInput {
    user_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredDeviceOutput {
    device_id: String,
    user_id: String,
    device_label: String,
    credential: ApiDeviceCredentialV1,
    device_public_key: String,
    hpke_public_key: String,
    root_delegation_certificate: Option<SignedRootDelegationCertificateV1>,
    has_user_root_key: bool,
    ciphersuite: String,
    protocol_version: String,
}

#[derive(Debug, Clone, Serialize)]
struct ListStoredDevicesOutput {
    devices: Vec<StoredDeviceOutput>,
}

fn list_stored_devices_impl(input: ListStoredDevicesInput) -> Result<ListStoredDevicesOutput, ApiError> {
    with_runtime(|runtime| {
        validate_required_string("userId", &input.user_id).map_err(ApiError::from)?;
        let mut devices = runtime.devices.values().filter(|device| device.user_id == input.user_id)
            .map(|device| StoredDeviceOutput {
                device_id: device.device_id.clone(),
                user_id: device.user_id.clone(),
                device_label: device.device_label.clone(),
                credential: ApiDeviceCredentialV1::from_core(&device.credential),
                device_public_key: encode_b64url(&device.signature_public_key),
                hpke_public_key: encode_b64url(&device.hpke_public_key),
                root_delegation_certificate: device.own_root_delegation_certificate.clone(),
                has_user_root_key: device.user_root_secret_key.is_some(),
                ciphersuite: SPEAKEASY_MLS_CIPHERSUITE.to_string(),
                protocol_version: MLS_PROTOCOL_VERSION.to_string(),
            }).collect::<Vec<_>>();
        devices.sort_by(|a, b| a.credential.created_at.cmp(&b.credential.created_at).then(a.device_id.cmp(&b.device_id)));
        Ok(ListStoredDevicesOutput { devices })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GetDeviceRootKeyStatusInput {
    device_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GetDeviceRootKeyStatusOutput {
    device_id: String,
    has_user_root_key: bool,
}

fn get_device_root_key_status_impl(
    input: GetDeviceRootKeyStatusInput,
) -> Result<GetDeviceRootKeyStatusOutput, ApiError> {
    with_runtime(|runtime| {
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        let device = runtime.device(&input.device_id)?;
        Ok(GetDeviceRootKeyStatusOutput {
            device_id: input.device_id,
            has_user_root_key: device.user_root_secret_key.is_some(),
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GetOwnRoomAdmissionAuthorizationSignerCertificateChainInput {
    device_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GetOwnRoomAdmissionAuthorizationSignerCertificateChainOutput {
    device_id: String,
    signer_certificate_chain: Vec<SignedRootDelegationCertificateV1>,
}

fn get_own_room_admission_authorization_signer_certificate_chain_impl(
    input: GetOwnRoomAdmissionAuthorizationSignerCertificateChainInput,
) -> Result<GetOwnRoomAdmissionAuthorizationSignerCertificateChainOutput, ApiError> {
    with_runtime(|runtime| {
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        let device = runtime.device(&input.device_id)?;
        let own_certificate = device
            .own_root_delegation_certificate
            .clone()
            .ok_or_else(|| {
                ApiError::new(
                    "root_signing_room_admission_signer_certificate_missing",
                    "device is missing its root delegation signer certificate",
                )
            })?;
        let mut signer_certificate_chain = device.credential.issuer_certificate_chain.clone();
        signer_certificate_chain.push(own_certificate);
        Ok(
            GetOwnRoomAdmissionAuthorizationSignerCertificateChainOutput {
                device_id: input.device_id,
                signer_certificate_chain,
            },
        )
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateDeviceInput {
    server_profile_id: String,
    user_id: String,
    device_label: String,
    user_identity_generation: u32,
    certificate_issued_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateDeviceOutput {
    device_id: String,
    user_id: String,
    credential: ApiDeviceCredentialV1,
    device_public_key: String,
    hpke_public_key: String,
    user_root_public_key: String,
    root_delegation_certificate: SignedRootDelegationCertificateV1,
    ciphersuite: String,
    protocol_version: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateLinkedDeviceCredentialInput {
    server_profile_id: String,
    signer_device_id: String,
    user_id: String,
    device_id: String,
    device_label: String,
    device_identity_public_key: String,
    created_at: String,
    certificate_issued_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateLinkedDeviceCredentialOutput {
    signer_device_id: String,
    device_id: String,
    credential: ApiDeviceCredentialV1,
    new_device_root_delegation_certificate: SignedRootDelegationCertificateV1,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ImportLinkedDeviceCredentialInput {
    device_id: String,
    credential: ApiDeviceCredentialV1,
    own_root_delegation_certificate: SignedRootDelegationCertificateV1,
    confirmed_root_public_key: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportLinkedDeviceCredentialOutput {
    device_id: String,
    imported: bool,
}

fn root_delegation_capabilities() -> Vec<String> {
    vec![
        "device-link-approval".to_string(),
        "membership-authorization".to_string(),
    ]
}

struct RootDelegationCertificateDraft<'a> {
    root_public_key: &'a [u8],
    root_generation: u64,
    subject_user_id: String,
    subject_device_id: String,
    subject_device_public_key: &'a [u8],
    can_delegate: bool,
    depth: u8,
    issuer_device_id: Option<String>,
    issuer_certificate_hash: Option<String>,
    issued_at: String,
}

fn root_delegation_certificate_for_device(
    draft: RootDelegationCertificateDraft<'_>,
) -> RootDelegationCertificateV1 {
    RootDelegationCertificateV1 {
        protocol: AAD_PROTOCOL.to_string(),
        certificate_kind: ROOT_DELEGATION_CERTIFICATE_KIND.to_string(),
        root_public_key: encode_b64url(draft.root_public_key),
        root_generation: draft.root_generation,
        subject_user_id: draft.subject_user_id,
        subject_device_id: draft.subject_device_id,
        subject_device_public_key: encode_b64url(draft.subject_device_public_key),
        capabilities: root_delegation_capabilities(),
        can_delegate: draft.can_delegate,
        depth: draft.depth,
        issuer_device_id: draft.issuer_device_id,
        issuer_certificate_hash: draft.issuer_certificate_hash,
        issued_at: draft.issued_at,
    }
}

fn sign_root_delegation_certificate_with_secret(
    certificate: RootDelegationCertificateV1,
    signing_secret_key: &[u8],
) -> Result<SignedRootDelegationCertificateV1, ApiError> {
    let canonical_bytes = certificate.canonical_bytes().map_err(ApiError::from)?;
    let signature = suite_provider()?
        .sign(
            &SignatureSecretKey::new(signing_secret_key.to_vec()),
            &canonical_bytes,
        )
        .map_err(|_| crypto_error())?;
    Ok(SignedRootDelegationCertificateV1 {
        certificate,
        signature: encode_b64url(&signature),
    })
}

fn verify_own_root_delegation_certificate(
    certificate: &SignedRootDelegationCertificateV1,
    credential: &SpeakeasyDeviceCredentialV1,
    device_public_key: &[u8],
) -> Result<(), ApiError> {
    let mut chain = credential.issuer_certificate_chain.clone();
    chain.push(certificate.clone());
    crate::verify_root_delegation_chain(VerifyRootDelegationChainInputV1 {
        payload_signer_device_public_key: encode_b64url(device_public_key),
        certificate_chain: chain,
        expected_root_public_key: encode_b64url(&credential.user_identity_public_key),
        required_capability: "device-link-approval".to_string(),
        now: credential.created_at.clone(),
        revoked_certificates: Vec::new(),
        revoked_device_ids: Vec::new(),
        subject_issued_at: None,
    })
    .map_err(ApiError::from)?;
    Ok(())
}

fn create_device_impl(input: CreateDeviceInput) -> Result<CreateDeviceOutput, ApiError> {
    with_runtime_mut(|runtime| {
        runtime.ensure_server_profile(&input.server_profile_id)?;
        validate_required_string("userId", &input.user_id).map_err(ApiError::from)?;
        validate_required_string("deviceLabel", &input.device_label).map_err(ApiError::from)?;
        validate_required_string("certificateIssuedAt", &input.certificate_issued_at)
            .map_err(ApiError::from)?;
        if input.user_identity_generation < 1 {
            return Err(ApiError::invalid(
                "userIdentityGeneration",
                "user identity generation must be at least 1",
            ));
        }

        let suite = suite_provider()?;
        let (root_secret_key, root_public_key) =
            suite.signature_key_generate().map_err(|_| crypto_error())?;
        let (signature_secret_key, signature_public_key) =
            suite.signature_key_generate().map_err(|_| crypto_error())?;
        let (hpke_secret_key, hpke_public_key) =
            suite.kem_generate().map_err(|_| crypto_error())?;
        let root_secret_key = root_secret_key.as_ref().to_vec();
        let root_public_key = root_public_key.as_ref().to_vec();
        let signature_secret_key = signature_secret_key.as_ref().to_vec();
        let signature_public_key = signature_public_key.as_ref().to_vec();
        let hpke_secret_key = hpke_secret_key.as_ref().to_vec();
        let hpke_public_key = hpke_public_key.as_ref().to_vec();
        let device_id = random_uuid_v4()?;
        let unsigned = UnsignedDeviceCredentialV1 {
            server_profile_id: runtime.server_profile_id.clone(),
            user_id: input.user_id.clone(),
            device_id: device_id.clone(),
            device_identity_public_key: encode_b64url(&signature_public_key),
            user_identity_public_key: encode_b64url(&root_public_key),
            user_identity_generation: input.user_identity_generation,
            created_at: input.certificate_issued_at.clone(),
        };
        let credential = sign_credential(
            unsigned,
            &root_secret_key,
            input.device_label.clone(),
            Vec::new(),
        )?;
        let root_delegation_certificate = sign_root_delegation_certificate_with_secret(
            root_delegation_certificate_for_device(RootDelegationCertificateDraft {
                root_public_key: &root_public_key,
                root_generation: input.user_identity_generation as u64,
                subject_user_id: input.user_id.clone(),
                subject_device_id: device_id.clone(),
                subject_device_public_key: &signature_public_key,
                can_delegate: true,
                depth: 1,
                issuer_device_id: None,
                issuer_certificate_hash: None,
                issued_at: input.certificate_issued_at,
            }),
            &root_secret_key,
        )?;
        let record = DeviceRecordV1 {
            device_id: device_id.clone(),
            server_profile_id: runtime.server_profile_id.clone(),
            user_id: input.user_id.clone(),
            device_label: input.device_label,
            credential: credential.clone(),
            user_root_secret_key: Some(root_secret_key),
            user_root_public_key: Some(root_public_key.clone()),
            own_root_delegation_certificate: Some(root_delegation_certificate.clone()),
            signature_secret_key,
            signature_public_key: signature_public_key.clone(),
            hpke_secret_key,
            hpke_public_key: hpke_public_key.clone(),
            mls_storage: DeviceMlsStorage::default(),
            room_conversation_groups: Vec::new(),
        };
        runtime.insert_device(record);

        Ok(CreateDeviceOutput {
            device_id,
            user_id: input.user_id,
            credential: ApiDeviceCredentialV1::from_core(&credential),
            device_public_key: encode_b64url(&signature_public_key),
            hpke_public_key: encode_b64url(&hpke_public_key),
            user_root_public_key: encode_b64url(&root_public_key),
            root_delegation_certificate,
            ciphersuite: SPEAKEASY_MLS_CIPHERSUITE.to_string(),
            protocol_version: MLS_PROTOCOL_VERSION.to_string(),
        })
    })
}

fn create_restored_root_holder_device(
    runtime: &mut WasmMlsRuntime,
    server_profile_id: String,
    user_id: String,
    device_label: String,
    user_identity_generation: u32,
    root_public_key: Vec<u8>,
    root_secret_key: Vec<u8>,
    credential_created_at: String,
    certificate_issued_at: String,
) -> Result<CreateDeviceOutput, ApiError> {
    runtime.ensure_server_profile(&server_profile_id)?;
    validate_required_string("userId", &user_id).map_err(ApiError::from)?;
    validate_required_string("deviceLabel", &device_label).map_err(ApiError::from)?;
    validate_required_string("certificateIssuedAt", &certificate_issued_at)
        .map_err(ApiError::from)?;
    if user_identity_generation < 1 {
        return Err(ApiError::invalid(
            "userIdentityGeneration",
            "user identity generation must be at least 1",
        ));
    }

    let suite = suite_provider()?;
    let (signature_secret_key, signature_public_key) =
        suite.signature_key_generate().map_err(|_| crypto_error())?;
    let (hpke_secret_key, hpke_public_key) = suite.kem_generate().map_err(|_| crypto_error())?;
    let signature_secret_key = signature_secret_key.as_ref().to_vec();
    let signature_public_key = signature_public_key.as_ref().to_vec();
    let hpke_secret_key = hpke_secret_key.as_ref().to_vec();
    let hpke_public_key = hpke_public_key.as_ref().to_vec();
    let device_id = random_uuid_v4()?;
    let unsigned = UnsignedDeviceCredentialV1 {
        server_profile_id: runtime.server_profile_id.clone(),
        user_id: user_id.clone(),
        device_id: device_id.clone(),
        device_identity_public_key: encode_b64url(&signature_public_key),
        user_identity_public_key: encode_b64url(&root_public_key),
        user_identity_generation,
        created_at: credential_created_at,
    };
    let credential = sign_credential(unsigned, &root_secret_key, device_label.clone(), Vec::new())?;
    let root_delegation_certificate = sign_root_delegation_certificate_with_secret(
        root_delegation_certificate_for_device(RootDelegationCertificateDraft {
            root_public_key: &root_public_key,
            root_generation: user_identity_generation as u64,
            subject_user_id: user_id.clone(),
            subject_device_id: device_id.clone(),
            subject_device_public_key: &signature_public_key,
            can_delegate: true,
            depth: 1,
            issuer_device_id: None,
            issuer_certificate_hash: None,
            issued_at: certificate_issued_at,
        }),
        &root_secret_key,
    )?;
    let record = DeviceRecordV1 {
        device_id: device_id.clone(),
        server_profile_id: runtime.server_profile_id.clone(),
        user_id: user_id.clone(),
        device_label,
        credential: credential.clone(),
        user_root_secret_key: Some(root_secret_key),
        user_root_public_key: Some(root_public_key.clone()),
        own_root_delegation_certificate: Some(root_delegation_certificate.clone()),
        signature_secret_key,
        signature_public_key: signature_public_key.clone(),
        hpke_secret_key,
        hpke_public_key: hpke_public_key.clone(),
        mls_storage: DeviceMlsStorage::default(),
        room_conversation_groups: Vec::new(),
    };
    runtime.insert_device(record);

    Ok(CreateDeviceOutput {
        device_id,
        user_id,
        credential: ApiDeviceCredentialV1::from_core(&credential),
        device_public_key: encode_b64url(&signature_public_key),
        hpke_public_key: encode_b64url(&hpke_public_key),
        user_root_public_key: encode_b64url(&root_public_key),
        root_delegation_certificate,
        ciphersuite: SPEAKEASY_MLS_CIPHERSUITE.to_string(),
        protocol_version: MLS_PROTOCOL_VERSION.to_string(),
    })
}

fn create_linked_device_credential_impl(
    input: CreateLinkedDeviceCredentialInput,
) -> Result<CreateLinkedDeviceCredentialOutput, ApiError> {
    with_runtime(|runtime| {
        runtime.ensure_server_profile(&input.server_profile_id)?;
        validate_required_string("userId", &input.user_id).map_err(ApiError::from)?;
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        validate_required_string("deviceLabel", &input.device_label).map_err(ApiError::from)?;
        validate_required_string("createdAt", &input.created_at).map_err(ApiError::from)?;
        validate_required_string("certificateIssuedAt", &input.certificate_issued_at)
            .map_err(ApiError::from)?;
        let signer = runtime.device(&input.signer_device_id)?;
        if signer.server_profile_id != input.server_profile_id || signer.user_id != input.user_id {
            return Err(ApiError::new(
                "identity_rejected",
                "linked credential signer does not match the target account",
            ));
        }
        let device_identity_public_key =
            decode_b64url("deviceIdentityPublicKey", &input.device_identity_public_key)?;
        let root_public_key = signer.user_root_public_key.clone().ok_or_else(|| {
            ApiError::new(
                "root_signing_link_approval_not_authorized",
                "signer device has no pinned user root public key",
            )
        })?;
        let unsigned = UnsignedDeviceCredentialV1 {
            server_profile_id: runtime.server_profile_id.clone(),
            user_id: input.user_id.clone(),
            device_id: input.device_id.clone(),
            device_identity_public_key: encode_b64url(&device_identity_public_key),
            user_identity_public_key: encode_b64url(&root_public_key),
            user_identity_generation: signer.credential.user_identity_generation,
            created_at: input.created_at.clone(),
        };
        let root_generation = signer.credential.user_identity_generation as u64;
        let (credential, new_device_root_delegation_certificate) =
            if let Some(root_secret_key) = signer.user_root_secret_key.as_ref() {
                let credential =
                    sign_credential(unsigned, root_secret_key, input.device_label, Vec::new())?;
                let certificate =
                    root_delegation_certificate_for_device(RootDelegationCertificateDraft {
                        root_public_key: &root_public_key,
                        root_generation,
                        subject_user_id: input.user_id.clone(),
                        subject_device_id: input.device_id.clone(),
                        subject_device_public_key: &device_identity_public_key,
                        can_delegate: true,
                        depth: 1,
                        issuer_device_id: None,
                        issuer_certificate_hash: None,
                        issued_at: input.certificate_issued_at,
                    });
                let signed_certificate =
                    sign_root_delegation_certificate_with_secret(certificate, root_secret_key)?;
                (credential, signed_certificate)
            } else if let Some(own_certificate) = signer.own_root_delegation_certificate.clone() {
                if own_certificate.certificate.depth != 1
                    || !own_certificate.certificate.can_delegate
                    || !own_certificate
                        .certificate
                        .capabilities
                        .iter()
                        .any(|capability| capability == "device-link-approval")
                {
                    return Err(ApiError::new(
                        "root_signing_link_approval_not_authorized",
                        "signer device is not authorized to approve linked devices",
                    ));
                }
                crate::verify_root_delegation_chain(VerifyRootDelegationChainInputV1 {
                    payload_signer_device_public_key: encode_b64url(&signer.signature_public_key),
                    certificate_chain: vec![own_certificate.clone()],
                    expected_root_public_key: encode_b64url(&root_public_key),
                    required_capability: "device-link-approval".to_string(),
                    now: input.created_at.clone(),
                    revoked_certificates: Vec::new(),
                    revoked_device_ids: Vec::new(),
        subject_issued_at: None,
                })
                .map_err(ApiError::from)?;
                let credential = sign_credential(
                    unsigned,
                    &signer.signature_secret_key,
                    input.device_label,
                    vec![own_certificate.clone()],
                )?;
                let issuer_certificate_hash = own_certificate
                    .certificate
                    .canonical_hash_b64url()
                    .map_err(ApiError::from)?;
                let certificate =
                    root_delegation_certificate_for_device(RootDelegationCertificateDraft {
                        root_public_key: &root_public_key,
                        root_generation,
                        subject_user_id: input.user_id.clone(),
                        subject_device_id: input.device_id.clone(),
                        subject_device_public_key: &device_identity_public_key,
                        can_delegate: false,
                        depth: 2,
                        issuer_device_id: Some(signer.device_id.clone()),
                        issuer_certificate_hash: Some(issuer_certificate_hash),
                        issued_at: input.certificate_issued_at,
                    });
                let signed_certificate = sign_root_delegation_certificate_with_secret(
                    certificate,
                    &signer.signature_secret_key,
                )?;
                (credential, signed_certificate)
            } else {
                return Err(ApiError::new(
                    "root_signing_link_approval_not_authorized",
                    "signer device is not authorized to approve linked devices",
                ));
            };
        Ok(CreateLinkedDeviceCredentialOutput {
            signer_device_id: input.signer_device_id,
            device_id: input.device_id,
            credential: ApiDeviceCredentialV1::from_core(&credential),
            new_device_root_delegation_certificate,
        })
    })
}

fn import_linked_device_credential_impl(
    input: ImportLinkedDeviceCredentialInput,
) -> Result<ImportLinkedDeviceCredentialOutput, ApiError> {
    with_runtime_mut(|runtime| {
        let credential = input.credential.to_core()?;
        credential.validate_shape().map_err(ApiError::from)?;
        runtime.ensure_server_profile(&credential.server_profile_id)?;
        let device = runtime.device(&input.device_id)?.clone();
        if credential.device_id != input.device_id
            || credential.user_id != device.user_id
            || credential.device_label != device.device_label
            || credential.device_identity_public_key != device.signature_public_key
        {
            return Err(ApiError::new(
                "identity_rejected",
                "linked credential does not match the local device",
            ));
        }
        let signature_payload =
            canonical_protocol_bytes(&credential.unsigned_payload()).map_err(ApiError::from)?;
        verify_credential_signature_with_chain(
            &signature_payload,
            &credential.device_signature_by_user_identity_key,
            &credential.issuer_certificate_chain,
            &credential.user_identity_public_key,
            Vec::new(),
            Vec::new(),
            &credential.created_at,
            &credential.created_at,
        )
        .map_err(ApiError::from)?;

        verify_own_root_delegation_certificate(
            &input.own_root_delegation_certificate,
            &credential,
            &device.signature_public_key,
        )?;
        let confirmed_root_public_key = input
            .confirmed_root_public_key
            .as_deref()
            .map(|value| decode_b64url("confirmedRootPublicKey", value))
            .transpose()?;
        let keeps_stored_root =
            device.credential.user_identity_public_key == credential.user_identity_public_key;
        let confirmed = match confirmed_root_public_key {
            Some(root) => root == credential.user_identity_public_key,
            None => keeps_stored_root,
        };
        if !confirmed {
            return Err(ApiError::new(
                LINK_ROOT_UNCONFIRMED_CODE,
                "linked credential names an account identity this device has not confirmed",
            ));
        }
        let device = runtime.device_mut(&input.device_id)?;
        if device.user_root_public_key.as_ref() != Some(&credential.user_identity_public_key) {
            device.user_root_secret_key = None;
        }
        device.credential = credential;
        device.user_root_public_key = Some(device.credential.user_identity_public_key.clone());
        device.own_root_delegation_certificate = Some(input.own_root_delegation_certificate);
        runtime.mark_device_core_dirty(&input.device_id);
        Ok(ImportLinkedDeviceCredentialOutput {
            device_id: input.device_id,
            imported: true,
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HasGroupStateInput {
    device_id: String,
    mls_group_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct HasGroupStateOutput {
    retained_epochs: Vec<u64>,
    device_id: String,
    mls_group_id: String,
    has_group_state: bool,
    epoch: Option<u64>,
    members: Vec<GroupMemberOutput>,
}

fn has_group_state_impl(input: HasGroupStateInput) -> Result<HasGroupStateOutput, ApiError> {
    with_runtime(|runtime| {
        let device = runtime.device(&input.device_id)?;
        let mls_group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
        let room_group = device
            .room_conversation_groups
            .iter()
            .find(|group| group.mls_group_id == mls_group_id);
        let storage_present = device.mls_storage.has_group(&mls_group_id)?;
        let retained_epochs = match device.mls_storage.lock()?.group_states.get(&mls_group_id) {
            Some(group) => group.epochs.keys().copied().collect(),
            None => Vec::new(),
        };
        match (room_group, storage_present) {
            (Some(stored_group), true) => Ok(HasGroupStateOutput {
                retained_epochs,
                device_id: input.device_id,
                mls_group_id: input.mls_group_id,
                has_group_state: true,
                epoch: Some(stored_group.epoch),
                members: group_member_outputs(
                    bootstrap_client(device, device.mls_storage.clone())?
                        .load_group(&mls_group_id)
                        .map_err(mls_error)?
                        .roster()
                        .members(),
                )?,
            }),
            (None, false) => Ok(HasGroupStateOutput {
                retained_epochs,
                device_id: input.device_id,
                mls_group_id: input.mls_group_id,
                has_group_state: false,
                epoch: None,
                members: Vec::new(),
            }),
            _ => Err(ApiError::new(
                "group_state_missing",
                "group state metadata and MLS storage are inconsistent",
            )),
        }
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CompareRoomConversationMlsGroupContextInput {
    device_id: String,
    mls_group_id: String,
    group_info: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CompareRoomConversationMlsGroupContextOutput {
    device_id: String,
    mls_group_id: String,
    local_epoch: u64,
    group_info_epoch: u64,
    context_matches: bool,
    external_pub_matches: bool,
}

fn compare_room_conversation_mls_group_context_impl(input: CompareRoomConversationMlsGroupContextInput) -> Result<CompareRoomConversationMlsGroupContextOutput, ApiError> {
    with_runtime(|runtime| {
        let device = runtime.device(&input.device_id)?;
        let group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
        if !device.room_conversation_groups.iter().any(|group| group.mls_group_id == group_id) || !device.mls_storage.has_group(&group_id)? {
            return Err(ApiError::new("group_state_missing", "group state is not stored"));
        }
        let group = bootstrap_client(device, device.mls_storage.clone())?.load_group(&group_id).map_err(mls_error)?;
        let message = MlsMessage::from_bytes(&decode_b64url("groupInfo", &input.group_info)?).map_err(mls_error)?;
        let info = message.as_group_info().ok_or_else(|| ApiError::invalid("groupInfo", "expected GroupInfo"))?;
        let published_external_pub = info.extensions().get_as::<ExternalPubExt>().map_err(mls_extension_error)?;
        let local_group_info = group.group_info_message_allowing_ext_commit(false).map_err(mls_error)?;
        let local_external_pub = local_group_info
            .as_group_info()
            .ok_or_else(|| ApiError::invalid("groupInfo", "expected GroupInfo"))?
            .extensions()
            .get_as::<ExternalPubExt>()
            .map_err(mls_extension_error)?;
        if info.group_context().group_id != group_id {
            return Err(ApiError::invalid("groupInfo", "group identity does not match"));
        }
        Ok(CompareRoomConversationMlsGroupContextOutput {
            device_id: input.device_id, mls_group_id: input.mls_group_id,
            local_epoch: group.context().epoch, group_info_epoch: info.group_context().epoch,
            context_matches: group.context() == info.group_context(),
            external_pub_matches: published_external_pub.is_some() && published_external_pub == local_external_pub,
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PrepareRoomConversationMlsBootstrapInput {
    creator_device_id: String,
    room_id: String,
    mls_group_id: String,
    group_context: RoomConversationGroupContextV2,
    authenticated_data: String,
    identity_authority: RoomConversationIdentityAuthorityV2,
    room_admission_authorization: Option<RoomAdmissionAuthorizationEvidenceV1>,
    room_admission_authorization_verification_context:
        Option<RoomAdmissionAuthorizationVerificationContextV1>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PrepareRoomConversationMlsBootstrapOutput {
    pending_state_id: String,
    creator_device_id: String,
    room_id: String,
    mls_group_id: String,
    expected_epoch: u64,
    next_epoch: u64,
    group_info: String,
    bootstrap_commit: String,
    external_join_group_info: String,
    ratchet_tree: String,
    members: Vec<GroupMemberOutput>,
    ciphersuite: String,
    protocol_version: String,
}

fn prepare_room_conversation_mls_bootstrap_impl(
    input: PrepareRoomConversationMlsBootstrapInput,
) -> Result<PrepareRoomConversationMlsBootstrapOutput, ApiError> {
    with_runtime_mut(|runtime| {
        validate_required_string("creatorDeviceId", &input.creator_device_id)
            .map_err(ApiError::from)?;
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        let mls_group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
        let authenticated_data = decode_b64url("authenticatedData", &input.authenticated_data)?;
        runtime.ensure_server_profile(&input.identity_authority.server_profile_id)?;
        if input.identity_authority.room_id != input.room_id {
            return Err(ApiError::invalid(
                "identityAuthority",
                "identity authority room does not match request room",
            ));
        }
        if input.group_context.room_id != input.room_id {
            return Err(ApiError::invalid(
                "groupContext",
                "group context room does not match request room",
            ));
        }
        if input.group_context.server_profile_id != runtime.server_profile_id {
            return Err(ApiError::invalid(
                "groupContext",
                "group context server profile does not match runtime profile",
            ));
        }

        let creator = runtime.device(&input.creator_device_id)?.clone();
        let admission_generation_ledger = initialize_room_admission_generation_ledger(
            runtime,
            input.group_context.admission_authorization_required,
            &authenticated_data,
            &input.group_context.server_profile_id,
            &input.room_id,
            &input.mls_group_id,
            &creator.user_id,
            &creator.device_id,
            input.room_admission_authorization,
            input.room_admission_authorization_verification_context,
        )?;
        let storage = creator.mls_storage.fork()?;
        let client =
            room_conversation_client(runtime, &creator, input.identity_authority, storage.clone())?;
        let group_context = input.group_context.clone();
        group_context.validate_group_id(&mls_group_id)?;
        let mut group = client
            .create_group_with_id(
                mls_group_id.clone(),
                room_conversation_group_context_extensions(&group_context)?,
                ExtensionList::new(),
                None,
            )
            .map_err(mls_error)?;
        let expected_epoch = group.context().epoch;
        if expected_epoch != 0 {
            return Err(ApiError::new(
                "epoch_mismatch",
                "bootstrap group must start at epoch 0",
            ));
        }
        let initial_group_info = group.group_info_message(true).map_err(mls_error)?;
        let commit = group
            .commit_builder()
            .authenticated_data(authenticated_data.clone())
            .build()
            .map_err(mls_error)?;
        let commit_bytes = commit.commit_message.to_bytes().map_err(mls_error)?;
        let commit_hash = Sha256::digest(&commit_bytes).to_vec();
        group.apply_pending_commit().map_err(mls_error)?;
        group.write_to_storage().map_err(mls_error)?;
        let next_epoch = group.context().epoch;
        let external_join_group_info = group
            .group_info_message_allowing_ext_commit(true)
            .map_err(mls_error)?;
        let ratchet_tree = group.export_tree().to_bytes().map_err(mls_error)?;
        let members = group_member_outputs(group.roster().members())?;

        let pending_state_id = random_uuid_v4()?;
        runtime.insert_pending_state(PendingRoomConversationMlsStateV2 {
            pending_state_id: pending_state_id.clone(),
            operation: PendingRoomConversationOperationV2::Bootstrap,
            device_id: input.creator_device_id.clone(),
            room_id: input.room_id.clone(),
            mls_group_id: mls_group_id.clone(),
            expected_epoch,
            next_epoch,
            authenticated_data,
            commit_hash,
            group_context: group_context.clone(),
            admission_generation_ledger,
            mls_storage: pending_storage_from_fork(&storage, &mls_group_id)?,
        });

        Ok(PrepareRoomConversationMlsBootstrapOutput {
            pending_state_id,
            creator_device_id: input.creator_device_id,
            room_id: input.room_id,
            mls_group_id: encode_b64url(&mls_group_id),
            expected_epoch,
            next_epoch,
            group_info: encode_b64url(&initial_group_info.to_bytes().map_err(mls_error)?),
            bootstrap_commit: encode_b64url(&commit_bytes),
            external_join_group_info: encode_b64url(
                &external_join_group_info.to_bytes().map_err(mls_error)?,
            ),
            ratchet_tree: encode_b64url(&ratchet_tree),
            members,
            ciphersuite: SPEAKEASY_MLS_CIPHERSUITE.to_string(),
            protocol_version: MLS_PROTOCOL_VERSION.to_string(),
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PrepareRoomConversationMlsExternalJoinInput {
    device_id: String,
    room_id: String,
    external_join_group_info: String,
    ratchet_tree: serde_json::Value,
    authenticated_data: String,
    identity_authority: RoomConversationIdentityAuthorityV2,
    room_admission_authorization: Option<RoomAdmissionAuthorizationEvidenceV1>,
    room_admission_authorization_verification_context:
        Option<RoomAdmissionAuthorizationVerificationContextV1>,
    resync_leaf_index: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PrepareRoomConversationMlsExternalJoinOutput {
    pending_state_id: String,
    device_id: String,
    room_id: String,
    mls_group_id: String,
    expected_epoch: u64,
    next_epoch: u64,
    external_commit: String,
    external_join_group_info: String,
    ratchet_tree: String,
    members: Vec<GroupMemberOutput>,
    ciphersuite: String,
    protocol_version: String,
}

fn prepare_room_conversation_mls_external_join_impl(
    input: PrepareRoomConversationMlsExternalJoinInput,
) -> Result<PrepareRoomConversationMlsExternalJoinOutput, ApiError> {
    with_runtime_mut(|runtime| {
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        let authenticated_data = decode_b64url("authenticatedData", &input.authenticated_data)?;
        runtime.ensure_server_profile(&input.identity_authority.server_profile_id)?;
        if input.identity_authority.room_id != input.room_id {
            return Err(ApiError::invalid(
                "identityAuthority",
                "identity authority room does not match request room",
            ));
        }

        let group_info_message = MlsMessage::from_bytes(&decode_b64url(
            "externalJoinGroupInfo",
            &input.external_join_group_info,
        )?)
        .map_err(mls_error)?;
        let group_info = group_info_message
            .as_group_info()
            .ok_or_else(|| ApiError::invalid("externalJoinGroupInfo", "expected GroupInfo"))?;
        let mls_group_id = group_info.group_context().group_id.clone();
        let expected_epoch = group_info.group_context().epoch;
        let group_context =
            extract_room_conversation_group_context(&group_info.group_context().extensions)?;
        group_context.validate_group_id(&mls_group_id)?;
        runtime.ensure_server_profile(&group_context.server_profile_id)?;
        if group_context.room_id != input.room_id {
            return Err(ApiError::invalid(
                "roomId",
                "room does not match external join package",
            ));
        }

        let device = runtime.device(&input.device_id)?.clone();
        if device
            .room_conversation_groups
            .iter()
            .any(|group| group.mls_group_id == mls_group_id)
        {
            return Err(ApiError::new(
                "group_state_exists",
                "room conversation MLS state already exists for device",
            ));
        }
        runtime.pin_user_root_if_absent(
            &device.user_id,
            device.credential.user_identity_public_key.clone(),
            device.credential.user_identity_generation,
        )?;
        let admission_generation_ledger = initialize_room_admission_generation_ledger(
            runtime,
            group_context.admission_authorization_required,
            &authenticated_data,
            &group_context.server_profile_id,
            &input.room_id,
            &encode_b64url(&mls_group_id),
            &device.user_id,
            &device.device_id,
            input.room_admission_authorization,
            input.room_admission_authorization_verification_context,
        )?;
        let storage = device.mls_storage.fork()?;
        let client =
            room_conversation_client(runtime, &device, input.identity_authority, storage.clone())?;
        let mut builder = client
            .external_commit_builder()
            .map_err(mls_error)?
            .with_authenticated_data(authenticated_data.clone());
        if let Some(index) = input.resync_leaf_index {
            builder = builder.with_removal(index);
        }
        if let Some(ratchet_tree) =
            decode_nullable_b64url_value("ratchetTree", &input.ratchet_tree)?
        {
            builder =
                builder.with_tree_data(ExportedTree::from_bytes(&ratchet_tree).map_err(mls_error)?);
        }
        let (mut group, external_commit) = builder.build(group_info_message).map_err(mls_error)?;
        let external_commit_bytes = external_commit.to_bytes().map_err(mls_error)?;
        let commit_hash = Sha256::digest(&external_commit_bytes).to_vec();
        group.write_to_storage().map_err(mls_error)?;
        let next_epoch = group.context().epoch;
        let external_join_group_info = group
            .group_info_message_allowing_ext_commit(true)
            .map_err(mls_error)?;
        let ratchet_tree = group.export_tree().to_bytes().map_err(mls_error)?;
        let members = group_member_outputs(group.roster().members())?;

        let pending_state_id = random_uuid_v4()?;
        runtime.insert_pending_state(PendingRoomConversationMlsStateV2 {
            pending_state_id: pending_state_id.clone(),
            operation: PendingRoomConversationOperationV2::ExternalJoin,
            device_id: input.device_id.clone(),
            room_id: input.room_id.clone(),
            mls_group_id: mls_group_id.clone(),
            expected_epoch,
            next_epoch,
            authenticated_data,
            commit_hash,
            group_context: group_context.clone(),
            admission_generation_ledger,
            mls_storage: pending_storage_from_fork(&storage, &mls_group_id)?,
        });

        Ok(PrepareRoomConversationMlsExternalJoinOutput {
            pending_state_id,
            device_id: input.device_id,
            room_id: input.room_id,
            mls_group_id: encode_b64url(&mls_group_id),
            expected_epoch,
            next_epoch,
            external_commit: encode_b64url(&external_commit_bytes),
            external_join_group_info: encode_b64url(
                &external_join_group_info.to_bytes().map_err(mls_error)?,
            ),
            ratchet_tree: encode_b64url(&ratchet_tree),
            members,
            ciphersuite: SPEAKEASY_MLS_CIPHERSUITE.to_string(),
            protocol_version: MLS_PROTOCOL_VERSION.to_string(),
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PrepareRoomConversationMlsRemovalCommitInput {
    device_id: String,
    room_id: String,
    mls_group_id: String,
    remove_leaf_indexes: Vec<u32>,
    authenticated_data: String,
    identity_authority: RoomConversationIdentityAuthorityV2,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PrepareRoomConversationMlsRemovalCommitOutput {
    pending_state_id: String,
    device_id: String,
    room_id: String,
    mls_group_id: String,
    expected_epoch: u64,
    next_epoch: u64,
    mls_message: String,
    external_join_group_info: String,
    ratchet_tree: String,
    members: Vec<GroupMemberOutput>,
    ciphersuite: String,
    protocol_version: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppliedRoomConversationProposalEvidence {
    proposal_ref: Option<String>,
    source: String,
    sender_leaf_index: u32,
    sender_device_id: String,
    sender_user_id: String,
    proposal_type: String,
    removed_leaf_index: u32,
    removed_device_id: String,
    removed_user_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProposeRoomConversationMlsSelfRemoveInput {
    device_id: String,
    room_id: String,
    mls_group_id: String,
    remove_leaf_index: u32,
    authenticated_data: String,
    identity_authority: RoomConversationIdentityAuthorityV2,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProposeRoomConversationMlsSelfRemoveOutput {
    device_id: String,
    room_id: String,
    mls_group_id: String,
    expected_epoch: u64,
    mls_message: String,
    proposal_message_bytes_hash: String,
    proposal_type: String,
    sender_leaf_index: u32,
    sender_device_id: String,
    sender_user_id: String,
    removed_leaf_index: u32,
    removed_device_id: String,
    removed_user_id: String,
    authenticated_data: String,
}

fn room_member_identity(member: &Member) -> Result<SpeakeasyDeviceCredentialV1, ApiError> {
    crate::speakeasy_credential_from_signing_identity(member.signing_identity())
        .map_err(ApiError::from)
}

fn find_room_member_identity_by_leaf(
    members: &[Member],
    leaf_index: u32,
) -> Result<SpeakeasyDeviceCredentialV1, ApiError> {
    members
        .iter()
        .find(|member| member.index() == leaf_index)
        .ok_or_else(|| ApiError::new("member_missing", "requested leaf is not a group member"))
        .and_then(room_member_identity)
}

fn propose_room_conversation_mls_self_remove_impl(
    input: ProposeRoomConversationMlsSelfRemoveInput,
) -> Result<ProposeRoomConversationMlsSelfRemoveOutput, ApiError> {
    with_runtime_mut(|runtime| {
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        runtime.ensure_server_profile(&input.identity_authority.server_profile_id)?;
        if input.identity_authority.room_id != input.room_id {
            return Err(ApiError::invalid(
                "identityAuthority",
                "identity authority room does not match request room",
            ));
        }
        let authenticated_data = decode_b64url("authenticatedData", &input.authenticated_data)?;
        let mls_group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
        let device = runtime.device(&input.device_id)?.clone();
        let stored_group =
            room_conversation_device_group(&device, &input.room_id, &mls_group_id)?.clone();
        let storage = device.mls_storage.clone();
        let client = room_conversation_client(runtime, &device, input.identity_authority, storage)?;
        let mut group = client.load_group(&mls_group_id).map_err(mls_error)?;
        let expected_epoch = group.context().epoch;
        if stored_group.epoch != expected_epoch {
            return Err(ApiError::new(
                "epoch_mismatch",
                "stored room conversation group epoch does not match mls-rs state",
            ));
        }

        let members = group.roster().members();
        let sender = members
            .iter()
            .find_map(|member| {
                room_member_identity(member)
                    .ok()
                    .filter(|credential| credential.device_id == input.device_id)
                    .map(|credential| (member.index(), credential))
            })
            .ok_or_else(|| {
                ApiError::new("member_missing", "signing device is not a group member")
            })?;
        let removed = find_room_member_identity_by_leaf(&members, input.remove_leaf_index)?;
        if sender.1.user_id != removed.user_id {
            return Err(ApiError::invalid(
                "removeLeafIndex",
                "self-remove proposal must target a leaf owned by the signer user",
            ));
        }

        let proposal_message = group
            .propose_remove(input.remove_leaf_index, authenticated_data)
            .map_err(mls_error)?;
        let proposal_message_bytes = proposal_message.to_bytes().map_err(mls_error)?;
        let proposal_message_bytes_hash = Sha256::digest(&proposal_message_bytes);

        Ok(ProposeRoomConversationMlsSelfRemoveOutput {
            device_id: input.device_id,
            room_id: input.room_id,
            mls_group_id: input.mls_group_id,
            expected_epoch,
            mls_message: encode_b64url(&proposal_message_bytes),
            proposal_message_bytes_hash: encode_b64url(proposal_message_bytes_hash.as_slice()),
            proposal_type: "remove".to_string(),
            sender_leaf_index: sender.0,
            sender_device_id: sender.1.device_id,
            sender_user_id: sender.1.user_id,
            removed_leaf_index: input.remove_leaf_index,
            removed_device_id: removed.device_id,
            removed_user_id: removed.user_id,
            authenticated_data: input.authenticated_data,
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StageRoomConversationMlsSelectedProposalCommitInput {
    device_id: String,
    room_id: String,
    mls_group_id: String,
    selected_proposal_refs: Vec<String>,
    proposal_messages: Vec<String>,
    authenticated_data: String,
    identity_authority: RoomConversationIdentityAuthorityV2,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StageRoomConversationMlsCommitOutput {
    pending_state_id: String,
    device_id: String,
    room_id: String,
    mls_group_id: String,
    expected_epoch: u64,
    next_epoch: u64,
    mls_message: String,
    external_join_group_info: String,
    ratchet_tree: String,
    members: Vec<GroupMemberOutput>,
    applied_proposals: Vec<AppliedRoomConversationProposalEvidence>,
    unused_proposal_refs: Vec<String>,
    ciphersuite: String,
    protocol_version: String,
}

fn stage_room_conversation_mls_selected_proposal_commit_impl(
    input: StageRoomConversationMlsSelectedProposalCommitInput,
) -> Result<StageRoomConversationMlsCommitOutput, ApiError> {
    with_runtime_mut(|runtime| {
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        if input.selected_proposal_refs.is_empty() {
            return Err(ApiError::invalid(
                "selectedProposalRefs",
                "at least one proposal ref is required",
            ));
        }
        if input.selected_proposal_refs.len() != input.proposal_messages.len() {
            return Err(ApiError::invalid(
                "proposalMessages",
                "proposal message count must match selected proposal refs",
            ));
        }
        runtime.ensure_server_profile(&input.identity_authority.server_profile_id)?;
        if input.identity_authority.room_id != input.room_id {
            return Err(ApiError::invalid(
                "identityAuthority",
                "identity authority room does not match request room",
            ));
        }
        let authenticated_data = decode_b64url("authenticatedData", &input.authenticated_data)?;
        let mls_group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
        let selected_refs = input
            .selected_proposal_refs
            .iter()
            .map(|proposal_ref| decode_b64url("selectedProposalRefs[]", proposal_ref))
            .collect::<Result<Vec<_>, _>>()?;
        let device = runtime.device(&input.device_id)?.clone();
        let stored_group =
            room_conversation_device_group(&device, &input.room_id, &mls_group_id)?.clone();
        let storage = device.mls_storage.fork()?;
        let client =
            room_conversation_client(runtime, &device, input.identity_authority, storage.clone())?;
        let mut group = client.load_group(&mls_group_id).map_err(mls_error)?;
        let expected_epoch = group.context().epoch;
        if stored_group.epoch != expected_epoch {
            return Err(ApiError::new(
                "epoch_mismatch",
                "stored room conversation group epoch does not match mls-rs state",
            ));
        }
        let before_members = group.roster().members();
        group.clear_proposal_cache();
        let mut observed_refs = Vec::new();
        for proposal_message in input.proposal_messages {
            let message =
                MlsMessage::from_bytes(&decode_b64url("proposalMessages[]", &proposal_message)?)
                    .map_err(mls_error)?;
            let received = group.process_incoming_message(message).map_err(mls_error)?;
            let ReceivedMessage::Proposal(proposal) = received else {
                return Err(ApiError::invalid(
                    "proposalMessages",
                    "expected MLS proposal message",
                ));
            };
            observed_refs.push(proposal.proposal_ref());
        }
        if observed_refs != selected_refs {
            return Err(ApiError::invalid(
                "selectedProposalRefs",
                "selected proposal refs do not match proposal messages",
            ));
        }
        let commit = group
            .commit(authenticated_data.clone())
            .map_err(mls_error)?;
        let commit_bytes = commit.commit_message.to_bytes().map_err(mls_error)?;
        let commit_hash = Sha256::digest(&commit_bytes).to_vec();
        let effect = group.apply_pending_commit().map_err(mls_error)?.effect;
        group.write_to_storage().map_err(mls_error)?;
        let next_epoch = group.context().epoch;
        if next_epoch != expected_epoch + 1 {
            return Err(ApiError::new(
                "epoch_mismatch",
                "selected-proposal commit did not advance exactly one epoch",
            ));
        }
        let CommitEffect::NewEpoch(new_epoch) = effect else {
            return Err(ApiError::invalid(
                "mlsMessage",
                "expected selected proposal commit to keep committer active",
            ));
        };
        let mut applied_proposals = Vec::new();
        let mut applied_refs = BTreeSet::new();
        for proposal in new_epoch.applied_proposals() {
            let Some(proposal_ref) = proposal.proposal_ref() else {
                return Err(ApiError::invalid(
                    "appliedProposals",
                    "selected proposal commit applied a by-value proposal",
                ));
            };
            applied_refs.insert(proposal_ref.as_slice().to_vec());
            let mls_rs::group::Sender::Member(sender_leaf_index) = proposal.sender else {
                return Err(ApiError::invalid(
                    "appliedProposals",
                    "expected member proposal sender",
                ));
            };
            let sender = find_room_member_identity_by_leaf(&before_members, sender_leaf_index)?;
            let Proposal::Remove(remove) = &proposal.proposal else {
                return Err(ApiError::invalid(
                    "appliedProposals",
                    "selected proposal commit applied a non-remove proposal",
                ));
            };
            let removed_leaf_index = remove.to_remove();
            let removed = find_room_member_identity_by_leaf(&before_members, removed_leaf_index)?;
            applied_proposals.push(AppliedRoomConversationProposalEvidence {
                proposal_ref: Some(encode_b64url(proposal_ref.as_slice())),
                source: "by_ref".to_string(),
                sender_leaf_index,
                sender_device_id: sender.device_id,
                sender_user_id: sender.user_id,
                proposal_type: "remove".to_string(),
                removed_leaf_index,
                removed_device_id: removed.device_id,
                removed_user_id: removed.user_id,
            });
        }
        let unused_proposal_refs = selected_refs
            .iter()
            .filter(|proposal_ref| !applied_refs.contains(*proposal_ref))
            .map(|proposal_ref| encode_b64url(proposal_ref))
            .collect::<Vec<_>>();
        if !unused_proposal_refs.is_empty() {
            return Err(ApiError::invalid(
                "selectedProposalRefs",
                "selected proposal commit left selected refs unused",
            ));
        }
        let external_join_group_info = group
            .group_info_message_allowing_ext_commit(true)
            .map_err(mls_error)?;
        let ratchet_tree = group.export_tree().to_bytes().map_err(mls_error)?;
        let members = group_member_outputs(group.roster().members())?;
        let admission_generation_ledger =
            staged_admission_generation_ledger(&stored_group, &members);
        let pending_state_id = random_uuid_v4()?;
        runtime.insert_pending_state(PendingRoomConversationMlsStateV2 {
            pending_state_id: pending_state_id.clone(),
            operation: PendingRoomConversationOperationV2::StagedSelectedProposalCommit,
            device_id: input.device_id.clone(),
            room_id: input.room_id.clone(),
            mls_group_id: mls_group_id.clone(),
            expected_epoch,
            next_epoch,
            authenticated_data,
            commit_hash,
            group_context: stored_group.group_context,
            admission_generation_ledger,
            mls_storage: pending_storage_from_fork(&storage, &mls_group_id)?,
        });
        Ok(StageRoomConversationMlsCommitOutput {
            pending_state_id,
            device_id: input.device_id,
            room_id: input.room_id,
            mls_group_id: input.mls_group_id,
            expected_epoch,
            next_epoch,
            mls_message: encode_b64url(&commit_bytes),
            external_join_group_info: encode_b64url(
                &external_join_group_info.to_bytes().map_err(mls_error)?,
            ),
            ratchet_tree: encode_b64url(&ratchet_tree),
            members,
            applied_proposals,
            unused_proposal_refs: Vec::new(),
            ciphersuite: SPEAKEASY_MLS_CIPHERSUITE.to_string(),
            protocol_version: MLS_PROTOCOL_VERSION.to_string(),
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StageRoomConversationMlsDirectRemoveNoCacheInput {
    device_id: String,
    room_id: String,
    mls_group_id: String,
    remove_leaf_indexes: Vec<u32>,
    authenticated_data: String,
    identity_authority: RoomConversationIdentityAuthorityV2,
}

fn stage_room_conversation_mls_direct_remove_no_cache_impl(
    input: StageRoomConversationMlsDirectRemoveNoCacheInput,
) -> Result<StageRoomConversationMlsCommitOutput, ApiError> {
    if input.remove_leaf_indexes.is_empty() {
        return Err(ApiError::invalid(
            "removeLeafIndexes",
            "at least one leaf index is required",
        ));
    }
    let mut sorted_leaf_indexes = input.remove_leaf_indexes.clone();
    sorted_leaf_indexes.sort_unstable();
    sorted_leaf_indexes.dedup();
    if sorted_leaf_indexes != input.remove_leaf_indexes {
        return Err(ApiError::invalid(
            "removeLeafIndexes",
            "leaf indexes must be sorted and unique",
        ));
    }
    stage_room_conversation_commit_no_cache(
        StageRoomConversationMlsSelfUpdateInput {
            device_id: input.device_id,
            room_id: input.room_id,
            mls_group_id: input.mls_group_id,
            authenticated_data: input.authenticated_data,
            identity_authority: input.identity_authority,
        },
        sorted_leaf_indexes,
        PendingRoomConversationOperationV2::StagedDirectRemoveNoCache,
    )
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StageRoomConversationMlsSelfUpdateInput {
    device_id: String,
    room_id: String,
    mls_group_id: String,
    authenticated_data: String,
    identity_authority: RoomConversationIdentityAuthorityV2,
}

fn stage_room_conversation_mls_self_update_impl(
    input: StageRoomConversationMlsSelfUpdateInput,
) -> Result<StageRoomConversationMlsCommitOutput, ApiError> {
    stage_room_conversation_commit_no_cache(
        input,
        Vec::new(),
        PendingRoomConversationOperationV2::StagedSelfUpdate,
    )
}

fn stage_room_conversation_commit_no_cache(
    input: StageRoomConversationMlsSelfUpdateInput,
    leaf_indexes: Vec<u32>,
    operation: PendingRoomConversationOperationV2,
) -> Result<StageRoomConversationMlsCommitOutput, ApiError> {
    with_runtime_mut(|runtime| {
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        runtime.ensure_server_profile(&input.identity_authority.server_profile_id)?;
        if input.identity_authority.room_id != input.room_id {
            return Err(ApiError::invalid(
                "identityAuthority",
                "identity authority room does not match request room",
            ));
        }
        let authenticated_data = decode_b64url("authenticatedData", &input.authenticated_data)?;
        let mls_group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
        let device = runtime.device(&input.device_id)?.clone();
        let stored_group =
            room_conversation_device_group(&device, &input.room_id, &mls_group_id)?.clone();
        if operation == PendingRoomConversationOperationV2::StagedSelfUpdate {
            let aad: ApiMlsAadV1 = serde_json::from_slice(&authenticated_data)
                .map_err(|_| ApiError::invalid("authenticatedData", "invalid commit aad"))?;
            validate_aad_for_room_conversation_group(
                runtime,
                &stored_group,
                &aad.to_core()?,
                SpeakeasyMlsEventKindV1::MlsCommit,
            )?;
        }
        let storage = device.mls_storage.fork()?;
        let client =
            room_conversation_client(runtime, &device, input.identity_authority, storage.clone())?;
        let mut group = client.load_group(&mls_group_id).map_err(mls_error)?;
        let expected_epoch = group.context().epoch;
        if stored_group.epoch != expected_epoch {
            return Err(ApiError::new(
                "epoch_mismatch",
                "stored room conversation group epoch does not match mls-rs state",
            ));
        }
        let before_members = group.roster().members();
        let own_leaf_index = before_members
            .iter()
            .find(|member| {
                crate::speakeasy_credential_from_signing_identity(member.signing_identity())
                    .map(|credential| credential.device_id == input.device_id)
                    .unwrap_or(false)
            })
            .map(|member| member.index())
            .ok_or_else(|| {
                ApiError::new("member_missing", "committing device is not a group member")
            })?;
        if leaf_indexes.contains(&own_leaf_index) {
            return Err(ApiError::invalid(
                "removeLeafIndexes",
                "direct remove commit must not remove the committing device",
            ));
        }
        group.clear_proposal_cache();
        let mut builder = group
            .commit_builder()
            .authenticated_data(authenticated_data.clone());
        for leaf_index in leaf_indexes {
            builder = builder.remove_member(leaf_index).map_err(mls_error)?;
        }
        let commit = builder.build().map_err(mls_error)?;
        let commit_bytes = commit.commit_message.to_bytes().map_err(mls_error)?;
        let commit_hash = Sha256::digest(&commit_bytes).to_vec();
        let effect = group.apply_pending_commit().map_err(mls_error)?.effect;
        group.write_to_storage().map_err(mls_error)?;
        let next_epoch = group.context().epoch;
        if next_epoch != expected_epoch + 1 {
            return Err(ApiError::new(
                "epoch_mismatch",
                "direct remove commit did not advance exactly one epoch",
            ));
        }
        let CommitEffect::NewEpoch(new_epoch) = effect else {
            return Err(ApiError::invalid(
                "mlsMessage",
                "expected direct remove commit to keep committer active",
            ));
        };
        if operation == PendingRoomConversationOperationV2::StagedSelfUpdate
            && !new_epoch.applied_proposals().is_empty()
        {
            return Err(ApiError::new(
                "applied_proposals_mismatch",
                "self update commit must not apply proposals",
            ));
        }
        let mut applied_proposals = Vec::new();
        for proposal in new_epoch.applied_proposals() {
            if proposal.proposal_ref().is_some() {
                return Err(ApiError::invalid(
                    "appliedProposals",
                    "direct remove commit applied a cached by-ref proposal",
                ));
            }
            let Proposal::Remove(remove) = &proposal.proposal else {
                return Err(ApiError::invalid(
                    "appliedProposals",
                    "direct remove commit applied a non-remove proposal",
                ));
            };
            let removed_leaf_index = remove.to_remove();
            let removed = find_room_member_identity_by_leaf(&before_members, removed_leaf_index)?;
            applied_proposals.push(AppliedRoomConversationProposalEvidence {
                proposal_ref: None,
                source: "by_value".to_string(),
                sender_leaf_index: own_leaf_index,
                sender_device_id: input.device_id.clone(),
                sender_user_id: find_room_member_identity_by_leaf(&before_members, own_leaf_index)?
                    .user_id,
                proposal_type: "remove".to_string(),
                removed_leaf_index,
                removed_device_id: removed.device_id,
                removed_user_id: removed.user_id,
            });
        }
        let external_join_group_info = group
            .group_info_message_allowing_ext_commit(true)
            .map_err(mls_error)?;
        let ratchet_tree = group.export_tree().to_bytes().map_err(mls_error)?;
        let members = group_member_outputs(group.roster().members())?;
        let admission_generation_ledger =
            staged_admission_generation_ledger(&stored_group, &members);
        let pending_state_id = random_uuid_v4()?;
        runtime.insert_pending_state(PendingRoomConversationMlsStateV2 {
            pending_state_id: pending_state_id.clone(),
            operation,
            device_id: input.device_id.clone(),
            room_id: input.room_id.clone(),
            mls_group_id: mls_group_id.clone(),
            expected_epoch,
            next_epoch,
            authenticated_data,
            commit_hash,
            group_context: stored_group.group_context,
            admission_generation_ledger,
            mls_storage: pending_storage_from_fork(&storage, &mls_group_id)?,
        });
        Ok(StageRoomConversationMlsCommitOutput {
            pending_state_id,
            device_id: input.device_id,
            room_id: input.room_id,
            mls_group_id: input.mls_group_id,
            expected_epoch,
            next_epoch,
            mls_message: encode_b64url(&commit_bytes),
            external_join_group_info: encode_b64url(
                &external_join_group_info.to_bytes().map_err(mls_error)?,
            ),
            ratchet_tree: encode_b64url(&ratchet_tree),
            members,
            applied_proposals,
            unused_proposal_refs: Vec::new(),
            ciphersuite: SPEAKEASY_MLS_CIPHERSUITE.to_string(),
            protocol_version: MLS_PROTOCOL_VERSION.to_string(),
        })
    })
}

fn prepare_room_conversation_mls_removal_commit_impl(
    input: PrepareRoomConversationMlsRemovalCommitInput,
) -> Result<PrepareRoomConversationMlsRemovalCommitOutput, ApiError> {
    with_runtime_mut(|runtime| {
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        if input.remove_leaf_indexes.is_empty() {
            return Err(ApiError::invalid(
                "removeLeafIndexes",
                "at least one leaf index is required",
            ));
        }
        let mut sorted_leaf_indexes = input.remove_leaf_indexes.clone();
        sorted_leaf_indexes.sort_unstable();
        sorted_leaf_indexes.dedup();
        if sorted_leaf_indexes != input.remove_leaf_indexes {
            return Err(ApiError::invalid(
                "removeLeafIndexes",
                "leaf indexes must be sorted and unique",
            ));
        }
        runtime.ensure_server_profile(&input.identity_authority.server_profile_id)?;
        if input.identity_authority.room_id != input.room_id {
            return Err(ApiError::invalid(
                "identityAuthority",
                "identity authority room does not match request room",
            ));
        }
        let authenticated_data = decode_b64url("authenticatedData", &input.authenticated_data)?;
        let mls_group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
        let device = runtime.device(&input.device_id)?.clone();
        let stored_group =
            room_conversation_device_group(&device, &input.room_id, &mls_group_id)?.clone();
        let storage = device.mls_storage.fork()?;
        let client =
            room_conversation_client(runtime, &device, input.identity_authority, storage.clone())?;
        let mut group = client.load_group(&mls_group_id).map_err(mls_error)?;
        let expected_epoch = group.context().epoch;
        if stored_group.epoch != expected_epoch {
            return Err(ApiError::new(
                "epoch_mismatch",
                "stored room conversation group epoch does not match mls-rs state",
            ));
        }
        let own_leaf_index = group
            .roster()
            .members()
            .iter()
            .find(|member| {
                crate::speakeasy_credential_from_signing_identity(member.signing_identity())
                    .map(|credential| credential.device_id == input.device_id)
                    .unwrap_or(false)
            })
            .map(|member| member.index())
            .ok_or_else(|| {
                ApiError::new("member_missing", "replacement device is not a group member")
            })?;
        if sorted_leaf_indexes.contains(&own_leaf_index) {
            return Err(ApiError::invalid(
                "removeLeafIndexes",
                "removal commit must not remove the committing replacement device",
            ));
        }
        let mut builder = group
            .commit_builder()
            .authenticated_data(authenticated_data.clone());
        for leaf_index in sorted_leaf_indexes {
            builder = builder.remove_member(leaf_index).map_err(mls_error)?;
        }
        let commit = builder.build().map_err(mls_error)?;
        let commit_bytes = commit.commit_message.to_bytes().map_err(mls_error)?;
        let commit_hash = Sha256::digest(&commit_bytes).to_vec();
        group.apply_pending_commit().map_err(mls_error)?;
        group.write_to_storage().map_err(mls_error)?;
        let next_epoch = group.context().epoch;
        if next_epoch != expected_epoch + 1 {
            return Err(ApiError::new(
                "epoch_mismatch",
                "removal commit did not advance exactly one epoch",
            ));
        }
        let external_join_group_info = group
            .group_info_message_allowing_ext_commit(true)
            .map_err(mls_error)?;
        let ratchet_tree = group.export_tree().to_bytes().map_err(mls_error)?;
        let members = group_member_outputs(group.roster().members())?;
        let admission_generation_ledger =
            staged_admission_generation_ledger(&stored_group, &members);
        let pending_state_id = random_uuid_v4()?;
        runtime.insert_pending_state(PendingRoomConversationMlsStateV2 {
            pending_state_id: pending_state_id.clone(),
            operation: PendingRoomConversationOperationV2::Removal,
            device_id: input.device_id.clone(),
            room_id: input.room_id.clone(),
            mls_group_id: mls_group_id.clone(),
            expected_epoch,
            next_epoch,
            authenticated_data,
            commit_hash,
            group_context: stored_group.group_context,
            admission_generation_ledger,
            mls_storage: pending_storage_from_fork(&storage, &mls_group_id)?,
        });
        Ok(PrepareRoomConversationMlsRemovalCommitOutput {
            pending_state_id,
            device_id: input.device_id,
            room_id: input.room_id,
            mls_group_id: input.mls_group_id,
            expected_epoch,
            next_epoch,
            mls_message: encode_b64url(&commit_bytes),
            external_join_group_info: encode_b64url(
                &external_join_group_info.to_bytes().map_err(mls_error)?,
            ),
            ratchet_tree: encode_b64url(&ratchet_tree),
            members,
            ciphersuite: SPEAKEASY_MLS_CIPHERSUITE.to_string(),
            protocol_version: MLS_PROTOCOL_VERSION.to_string(),
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FinalizeRoomConversationMlsPendingStateInput {
    pending_state_id: String,
    device_id: String,
    room_id: String,
    mls_group_id: String,
    accepted_epoch: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FinalizeRoomConversationMlsPendingStateOutput {
    pending_state_id: String,
    device_id: String,
    room_id: String,
    mls_group_id: String,
    epoch: u64,
    finalized: bool,
}

fn finalize_room_conversation_mls_pending_state_impl(
    input: FinalizeRoomConversationMlsPendingStateInput,
) -> Result<FinalizeRoomConversationMlsPendingStateOutput, ApiError> {
    with_runtime_mut(|runtime| {
        validate_required_string("pendingStateId", &input.pending_state_id)
            .map_err(ApiError::from)?;
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        let mls_group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
        runtime.require_available_room_boundaries(&input.device_id, &mls_group_id)?;
        let pending = runtime
            .remove_pending_state(&input.pending_state_id)
            .ok_or_else(|| {
                ApiError::new("pending_state_missing", "pending MLS state is missing")
            })?;
        if pending.device_id != input.device_id
            || pending.room_id != input.room_id
            || pending.mls_group_id != mls_group_id
        {
            runtime.insert_pending_state(pending);
            return Err(ApiError::new(
                "pending_state_mismatch",
                "pending MLS state does not match finalize request",
            ));
        }
        if pending.next_epoch != input.accepted_epoch {
            runtime.insert_pending_state(pending);
            return Err(ApiError::new("epoch_mismatch", "accepted epoch mismatch"));
        }
        if runtime.device(&input.device_id)?.mls_storage.has_group(&mls_group_id)? {
            runtime.observe_stored_room_generations(&input.device_id, &mls_group_id)?;
        }
        let pending_storage = pending.mls_storage;
        {
            let device = runtime.device(&input.device_id)?;
            device
                .mls_storage
                .import_group_record(pending_storage.target_group, pending_storage.target_epochs)?;
            device
                .mls_storage
                .import_key_packages(pending_storage.key_packages)?;
        }
        runtime.observe_stored_room_generations(&input.device_id, &mls_group_id)?;
        runtime.upsert_room_conversation_group(
            &input.device_id,
            pending.room_id.clone(),
            pending.mls_group_id.clone(),
            pending.next_epoch,
            pending.group_context,
            pending.admission_generation_ledger,
        )?;
        Ok(FinalizeRoomConversationMlsPendingStateOutput {
            pending_state_id: input.pending_state_id,
            device_id: input.device_id,
            room_id: input.room_id,
            mls_group_id: input.mls_group_id,
            epoch: input.accepted_epoch,
            finalized: true,
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DiscardRoomConversationMlsPendingStateInput {
    pending_state_id: String,
    device_id: String,
    room_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiscardRoomConversationMlsPendingStateOutput {
    pending_state_id: String,
    device_id: String,
    room_id: String,
    discarded: bool,
}

fn discard_room_conversation_mls_pending_state_impl(
    input: DiscardRoomConversationMlsPendingStateInput,
) -> Result<DiscardRoomConversationMlsPendingStateOutput, ApiError> {
    with_runtime_mut(|runtime| {
        validate_required_string("pendingStateId", &input.pending_state_id)
            .map_err(ApiError::from)?;
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        let pending = runtime
            .remove_pending_state(&input.pending_state_id)
            .ok_or_else(|| {
                ApiError::new("pending_state_missing", "pending MLS state is missing")
            })?;
        if pending.device_id != input.device_id || pending.room_id != input.room_id {
            runtime.insert_pending_state(pending);
            return Err(ApiError::new(
                "pending_state_mismatch",
                "pending MLS state does not match discard request",
            ));
        }
        Ok(DiscardRoomConversationMlsPendingStateOutput {
            pending_state_id: input.pending_state_id,
            device_id: input.device_id,
            room_id: input.room_id,
            discarded: true,
        })
    })
}

fn list_pending_room_conversation_mls_states_impl(
    input: ListPendingRoomConversationMlsStatesInput,
) -> Result<ListPendingRoomConversationMlsStatesOutput, ApiError> {
    with_runtime(|runtime| {
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        let room_id = input
            .room_id
            .as_ref()
            .map(|value| validate_required_string("roomId", value).map(|_| value.clone()))
            .transpose()
            .map_err(ApiError::from)?;
        let mls_group_id = input
            .mls_group_id
            .as_ref()
            .map(|value| decode_b64url("mlsGroupId", value))
            .transpose()?;
        let pending_states = runtime
            .pending_room_conversation_mls_states
            .values()
            .filter(|pending| pending.device_id == input.device_id)
            .filter(|pending| {
                room_id
                    .as_ref()
                    .map_or(true, |value| pending.room_id == *value)
            })
            .filter(|pending| {
                mls_group_id
                    .as_ref()
                    .map_or(true, |value| pending.mls_group_id == *value)
            })
            .map(|pending| PendingRoomConversationMlsStateSummary {
                pending_state_id: pending.pending_state_id.clone(),
                operation: pending.operation.clone(),
                device_id: pending.device_id.clone(),
                room_id: pending.room_id.clone(),
                mls_group_id: encode_b64url(&pending.mls_group_id),
                expected_epoch: pending.expected_epoch,
                next_epoch: pending.next_epoch,
                authenticated_data: encode_b64url(&pending.authenticated_data),
                commit_hash: encode_b64url(&pending.commit_hash),
            })
            .collect();
        Ok(ListPendingRoomConversationMlsStatesOutput {
            device_id: input.device_id,
            room_id,
            mls_group_id: input.mls_group_id,
            pending_states,
        })
    })
}

fn is_staged_room_conversation_operation(operation: &PendingRoomConversationOperationV2) -> bool {
    matches!(
        operation,
        PendingRoomConversationOperationV2::StagedSelectedProposalCommit
            | PendingRoomConversationOperationV2::StagedDirectRemoveNoCache
            | PendingRoomConversationOperationV2::StagedSelfUpdate
    )
}

fn finalize_room_conversation_mls_staged_commit_impl(
    input: FinalizeRoomConversationMlsPendingStateInput,
) -> Result<FinalizeRoomConversationMlsPendingStateOutput, ApiError> {
    with_runtime_mut(|runtime| {
        validate_required_string("pendingStateId", &input.pending_state_id)
            .map_err(ApiError::from)?;
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        let mls_group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
        runtime.require_available_room_boundaries(&input.device_id, &mls_group_id)?;
        let pending = runtime
            .remove_pending_state(&input.pending_state_id)
            .ok_or_else(|| {
                ApiError::new("pending_state_missing", "pending MLS state is missing")
            })?;
        if !is_staged_room_conversation_operation(&pending.operation) {
            runtime.insert_pending_state(pending);
            return Err(ApiError::new(
                "pending_state_mismatch",
                "pending MLS state is not a staged commit",
            ));
        }
        if pending.device_id != input.device_id
            || pending.room_id != input.room_id
            || pending.mls_group_id != mls_group_id
        {
            runtime.insert_pending_state(pending);
            return Err(ApiError::new(
                "pending_state_mismatch",
                "pending MLS state does not match finalize request",
            ));
        }
        if pending.next_epoch != input.accepted_epoch {
            runtime.insert_pending_state(pending);
            return Err(ApiError::new("epoch_mismatch", "accepted epoch mismatch"));
        }
        if runtime.device(&input.device_id)?.mls_storage.has_group(&mls_group_id)? {
            runtime.observe_stored_room_generations(&input.device_id, &mls_group_id)?;
        }
        let pending_storage = pending.mls_storage;
        {
            let device = runtime.device(&input.device_id)?;
            device
                .mls_storage
                .import_group_record(pending_storage.target_group, pending_storage.target_epochs)?;
            device
                .mls_storage
                .import_key_packages(pending_storage.key_packages)?;
        }
        runtime.observe_stored_room_generations(&input.device_id, &mls_group_id)?;
        runtime.upsert_room_conversation_group(
            &input.device_id,
            pending.room_id.clone(),
            pending.mls_group_id.clone(),
            pending.next_epoch,
            pending.group_context,
            pending.admission_generation_ledger,
        )?;
        Ok(FinalizeRoomConversationMlsPendingStateOutput {
            pending_state_id: input.pending_state_id,
            device_id: input.device_id,
            room_id: input.room_id,
            mls_group_id: input.mls_group_id,
            epoch: input.accepted_epoch,
            finalized: true,
        })
    })
}

fn discard_room_conversation_mls_staged_commit_impl(
    input: DiscardRoomConversationMlsPendingStateInput,
) -> Result<DiscardRoomConversationMlsPendingStateOutput, ApiError> {
    with_runtime_mut(|runtime| {
        validate_required_string("pendingStateId", &input.pending_state_id)
            .map_err(ApiError::from)?;
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        let pending = runtime
            .remove_pending_state(&input.pending_state_id)
            .ok_or_else(|| {
                ApiError::new("pending_state_missing", "pending MLS state is missing")
            })?;
        if !is_staged_room_conversation_operation(&pending.operation) {
            runtime.insert_pending_state(pending);
            return Err(ApiError::new(
                "pending_state_mismatch",
                "pending MLS state is not a staged commit",
            ));
        }
        if pending.device_id != input.device_id || pending.room_id != input.room_id {
            runtime.insert_pending_state(pending);
            return Err(ApiError::new(
                "pending_state_mismatch",
                "pending MLS state does not match discard request",
            ));
        }
        Ok(DiscardRoomConversationMlsPendingStateOutput {
            pending_state_id: input.pending_state_id,
            device_id: input.device_id,
            room_id: input.room_id,
            discarded: true,
        })
    })
}

fn room_conversation_observer_client(
    identity_authority: RoomConversationIdentityAuthorityV2,
) -> Result<ExternalClient<impl mls_rs::external_client::builder::MlsConfig>, ApiError> {
    Ok(ExternalClient::builder()
        .identity_provider(RoomConversationMlsIdentityProvider::new_stateless(
            identity_authority,
        )?)
        .crypto_provider(RustCryptoProvider::with_enabled_cipher_suites(vec![
            MlsCipherSuite::CURVE25519_AES128,
        ]))
        .mls_rules(speakeasy_mls_rules())
        .extension_type(SPEAKEASY_GROUP_CONTEXT_EXTENSION_TYPE)
        .build())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ObserveRoomConversationMlsGroupInput {
    group_info: String,
    ratchet_tree: serde_json::Value,
    group_context: RoomConversationGroupContextV2,
    identity_authority: RoomConversationIdentityAuthorityV2,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ObserveRoomConversationMlsGroupOutput {
    mls_group_id: String,
    room_id: String,
    epoch: u64,
    group_context: RoomConversationGroupContextV2,
    external_pub: serde_json::Value,
    observer_snapshot: String,
    signer_leaf_index: u32,
    members: Vec<GroupMemberOutput>,
}

fn observe_room_conversation_mls_group_impl(
    input: ObserveRoomConversationMlsGroupInput,
) -> Result<ObserveRoomConversationMlsGroupOutput, ApiError> {
    input.group_context.validate_shape()?;
    if input.identity_authority.server_profile_id != input.group_context.server_profile_id {
        return Err(ApiError::new(
            "server_profile_mismatch",
            "server profile mismatch",
        ));
    }
    if input.identity_authority.room_id != input.group_context.room_id {
        return Err(ApiError::invalid(
            "identityAuthority",
            "identity authority room does not match group context",
        ));
    }
    let client = room_conversation_observer_client(input.identity_authority)?;
    let group_info = MlsMessage::from_bytes(&decode_b64url("groupInfo", &input.group_info)?)
        .map_err(mls_error)?;
    let ratchet_tree = decode_nullable_b64url_value("ratchetTree", &input.ratchet_tree)?
        .as_deref()
        .map(ExportedTree::from_bytes)
        .transpose()
        .map_err(mls_error)?;
    let group_info_body = group_info
        .as_group_info()
        .ok_or_else(|| ApiError::invalid("groupInfo", "expected GroupInfo"))?
        .clone();
    let signer_leaf_index = group_info_body.sender();
    let external_pub = group_info_body
        .extensions()
        .get_as::<ExternalPubExt>()
        .map_err(mls_extension_error)?
        .map(|extension| serde_json::Value::String(encode_b64url(extension.external_pub())))
        .unwrap_or(serde_json::Value::Null);
    let group = client
        .observe_group(group_info, ratchet_tree, None)
        .map_err(mls_error)?;
    let context = group.group_context();
    input.group_context.validate_group_id(&context.group_id)?;
    let observed_group_context = extract_room_conversation_group_context(&context.extensions)?;
    if observed_group_context != input.group_context {
        return Err(ApiError::new(
            "group_context_mismatch",
            "embedded room conversation group context mismatch",
        ));
    }

    Ok(ObserveRoomConversationMlsGroupOutput {
        mls_group_id: encode_b64url(&context.group_id),
        room_id: observed_group_context.room_id.clone(),
        epoch: context.epoch,
        group_context: observed_group_context,
        external_pub,
        observer_snapshot: encode_b64url(&group.snapshot().to_bytes().map_err(mls_error)?),
        signer_leaf_index,
        members: group_member_outputs(group.roster().members())?,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PublishRoomConversationMlsExternalJoinInfoInput {
    device_id: String,
    room_id: String,
    mls_group_id: String,
    expected_epoch: u64,
    identity_authority: RoomConversationIdentityAuthorityV2,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PublishRoomConversationMlsExternalJoinInfoOutput {
    device_id: String,
    room_id: String,
    mls_group_id: String,
    epoch: u64,
    external_join_group_info: String,
    ratchet_tree: String,
}

fn publish_room_conversation_mls_external_join_info_impl(
    input: PublishRoomConversationMlsExternalJoinInfoInput,
) -> Result<PublishRoomConversationMlsExternalJoinInfoOutput, ApiError> {
    with_runtime_mut(|runtime| {
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        runtime.ensure_server_profile(&input.identity_authority.server_profile_id)?;
        if input.identity_authority.room_id != input.room_id {
            return Err(ApiError::invalid(
                "identityAuthority",
                "identity authority room does not match request room",
            ));
        }
        let mls_group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
        let device = runtime.device(&input.device_id)?.clone();
        let stored_group =
            room_conversation_device_group(&device, &input.room_id, &mls_group_id)?.clone();
        stored_group
            .group_context
            .validate_group_id(&mls_group_id)?;
        if stored_group.group_context.room_id != input.room_id {
            return Err(ApiError::invalid(
                "roomId",
                "stored room conversation group does not match request room",
            ));
        }
        if stored_group.group_context.server_profile_id
            != input.identity_authority.server_profile_id
        {
            return Err(ApiError::new(
                "server_profile_mismatch",
                "stored room conversation group server profile does not match",
            ));
        }
        let storage = device.mls_storage.clone();
        let client =
            room_conversation_client(runtime, &device, input.identity_authority, storage.clone())?;
        let mut group = client.load_group(&mls_group_id).map_err(mls_error)?;
        let epoch = group.context().epoch;
        if epoch != input.expected_epoch || stored_group.epoch != input.expected_epoch {
            return Err(ApiError::new(
                "epoch_mismatch",
                "stored room conversation group epoch does not match request",
            ));
        }
        let external_join_group_info = group
            .group_info_message_allowing_ext_commit(true)
            .map_err(mls_error)?;
        let ratchet_tree = group.export_tree().to_bytes().map_err(mls_error)?;
        group.write_to_storage().map_err(mls_error)?;
        runtime.upsert_room_conversation_group(
            &input.device_id,
            input.room_id.clone(),
            mls_group_id.clone(),
            epoch,
            stored_group.group_context,
            None,
        )?;
        Ok(PublishRoomConversationMlsExternalJoinInfoOutput {
            device_id: input.device_id,
            room_id: input.room_id,
            mls_group_id: input.mls_group_id,
            epoch,
            external_join_group_info: encode_b64url(
                &external_join_group_info.to_bytes().map_err(mls_error)?,
            ),
            ratchet_tree: encode_b64url(&ratchet_tree),
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ValidateRoomConversationMlsCommitInput {
    observer_snapshot: String,
    group_context: RoomConversationGroupContextV2,
    identity_authority: RoomConversationIdentityAuthorityV2,
    mls_message: String,
    cached_proposals: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ValidateRoomConversationMlsProposalInput {
    observer_snapshot: String,
    group_context: RoomConversationGroupContextV2,
    identity_authority: RoomConversationIdentityAuthorityV2,
    mls_message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ValidateRoomConversationMlsProposalOutput {
    proposal_ref: String,
    proposal_message_bytes_hash: String,
    proposal_type: String,
    sender_leaf_index: u32,
    sender_device_id: String,
    sender_user_id: String,
    removed_leaf_index: u32,
    removed_device_id: String,
    removed_user_id: String,
    proposal_epoch: u64,
    authenticated_data: String,
    cached_proposal: String,
    observer_snapshot: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ValidateRoomConversationMlsCommitOutput {
    accepted_epoch: u64,
    observer_snapshot: String,
    proposal_refs_applied: Vec<String>,
    applied_proposal_types: Vec<String>,
    members: Vec<GroupMemberOutput>,
    authenticated_data: String,
    is_external: bool,
    applied_proposal_count: usize,
    committer_leaf_index: u32,
}

fn applied_proposal_type(proposal: &Proposal) -> &'static str {
    match proposal {
        Proposal::Add(_) => "add",
        Proposal::Update(_) => "update",
        Proposal::Remove(_) => "remove",
        Proposal::ReInit(_) => "re_init",
        Proposal::ExternalInit(_) => "external_init",
        Proposal::GroupContextExtensions(_) => "group_context_extensions",
        _ => "unknown",
    }
}

fn validate_room_conversation_mls_proposal_impl(
    input: ValidateRoomConversationMlsProposalInput,
) -> Result<ValidateRoomConversationMlsProposalOutput, ApiError> {
    input.group_context.validate_shape()?;
    if input.identity_authority.server_profile_id != input.group_context.server_profile_id {
        return Err(ApiError::new(
            "server_profile_mismatch",
            "server profile mismatch",
        ));
    }
    if input.identity_authority.room_id != input.group_context.room_id {
        return Err(ApiError::invalid(
            "identityAuthority",
            "identity authority room does not match group context",
        ));
    }
    let client = room_conversation_observer_client(input.identity_authority)?;
    let snapshot = ExternalSnapshot::from_bytes(&decode_b64url(
        "observerSnapshot",
        &input.observer_snapshot,
    )?)
    .map_err(mls_error)?;
    let mut group = client.load_group(snapshot).map_err(mls_error)?;
    input
        .group_context
        .validate_group_id(group.group_context().group_id())?;
    let proposal_epoch = group.group_context().epoch;
    let members = group.roster().members();

    let message_bytes = decode_b64url("mlsMessage", &input.mls_message)?;
    let message = MlsMessage::from_bytes(&message_bytes).map_err(mls_error)?;
    let received = group.process_incoming_message(message).map_err(mls_error)?;
    let ExternalReceivedMessage::Proposal(proposal) = received else {
        return Err(ApiError::invalid(
            "mlsMessage",
            "expected MLS proposal message",
        ));
    };

    let ProposalSender::Member(sender_leaf_index) = proposal.sender else {
        return Err(ApiError::invalid(
            "mlsMessage",
            "expected member-signed MLS proposal",
        ));
    };
    let sender = find_room_member_identity_by_leaf(&members, sender_leaf_index)?;
    let Proposal::Remove(remove) = &proposal.proposal else {
        return Err(ApiError::invalid(
            "mlsMessage",
            "expected MLS Remove proposal",
        ));
    };
    let removed_leaf_index = remove.to_remove();
    let removed = find_room_member_identity_by_leaf(&members, removed_leaf_index)?;
    let cached_proposal = proposal
        .clone()
        .cached_proposal()
        .to_bytes()
        .map_err(mls_error)?;
    let proposal_message_bytes_hash = Sha256::digest(&message_bytes);

    Ok(ValidateRoomConversationMlsProposalOutput {
        proposal_ref: encode_b64url(&proposal.proposal_ref()),
        proposal_message_bytes_hash: encode_b64url(proposal_message_bytes_hash.as_slice()),
        proposal_type: "remove".to_string(),
        sender_leaf_index,
        sender_device_id: sender.device_id,
        sender_user_id: sender.user_id,
        removed_leaf_index,
        removed_device_id: removed.device_id,
        removed_user_id: removed.user_id,
        proposal_epoch,
        authenticated_data: encode_b64url(&proposal.authenticated_data),
        cached_proposal: encode_b64url(&cached_proposal),
        observer_snapshot: encode_b64url(&group.snapshot().to_bytes().map_err(mls_error)?),
    })
}

fn validate_room_conversation_mls_commit_impl(
    input: ValidateRoomConversationMlsCommitInput,
) -> Result<ValidateRoomConversationMlsCommitOutput, ApiError> {
    input.group_context.validate_shape()?;
    if input.identity_authority.server_profile_id != input.group_context.server_profile_id {
        return Err(ApiError::new(
            "server_profile_mismatch",
            "server profile mismatch",
        ));
    }
    if input.identity_authority.room_id != input.group_context.room_id {
        return Err(ApiError::invalid(
            "identityAuthority",
            "identity authority room does not match group context",
        ));
    }
    let client = room_conversation_observer_client(input.identity_authority)?;
    let snapshot = ExternalSnapshot::from_bytes(&decode_b64url(
        "observerSnapshot",
        &input.observer_snapshot,
    )?)
    .map_err(mls_error)?;
    let mut group = client.load_group(snapshot).map_err(mls_error)?;
    input
        .group_context
        .validate_group_id(group.group_context().group_id())?;
    let mut inserted_refs = BTreeSet::new();
    for cached_proposal in input.cached_proposals {
        let cached_proposal =
            CachedProposal::from_bytes(&decode_b64url("cachedProposals[]", &cached_proposal)?)
                .map_err(mls_error)?;
        inserted_refs.insert(cached_proposal.proposal_ref().as_slice().to_vec());
        group.insert_proposal(cached_proposal);
    }

    let message = MlsMessage::from_bytes(&decode_b64url("mlsMessage", &input.mls_message)?)
        .map_err(mls_error)?;
    let received = group.process_incoming_message(message).map_err(mls_error)?;
    let ExternalReceivedMessage::Commit(commit) = received else {
        return Err(ApiError::invalid(
            "mlsMessage",
            "expected MLS commit message",
        ));
    };
    let CommitEffect::NewEpoch(new_epoch) = &commit.effect else {
        return Err(ApiError::invalid(
            "mlsMessage",
            "expected MLS commit to advance the epoch",
        ));
    };
    let proposal_refs_applied = new_epoch
        .applied_proposals()
        .iter()
        .filter_map(|proposal| proposal.proposal_ref())
        .map(|proposal_ref| proposal_ref.as_slice().to_vec())
        .filter(|proposal_ref| inserted_refs.contains(proposal_ref))
        .map(|proposal_ref| encode_b64url(&proposal_ref))
        .collect();
    let applied_proposal_types = new_epoch
        .applied_proposals()
        .iter()
        .map(|proposal_info| applied_proposal_type(&proposal_info.proposal))
        .map(str::to_owned)
        .collect();

    Ok(ValidateRoomConversationMlsCommitOutput {
        accepted_epoch: new_epoch.epoch(),
        observer_snapshot: encode_b64url(&group.snapshot().to_bytes().map_err(mls_error)?),
        proposal_refs_applied,
        applied_proposal_types,
        members: group_member_outputs(group.roster().members())?,
        authenticated_data: encode_b64url(&commit.authenticated_data),
        is_external: commit.is_external,
        applied_proposal_count: new_epoch.applied_proposals().len(),
        committer_leaf_index: commit.committer,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EncryptApplicationEventInput {
    device_id: String,
    room_id: String,
    mls_group_id: String,
    plaintext_json: String,
    aad: ApiEncryptedApplicationAadV1,
    identity_authority: RoomConversationIdentityAuthorityV2,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EncryptApplicationEventOutput {
    sender_rotation_due: bool,
    mls_group_id: String,
    epoch: u64,
    mls_message: String,
}

fn encrypt_application_event_impl(
    input: EncryptApplicationEventInput,
) -> Result<EncryptApplicationEventOutput, ApiError> {
    with_runtime_mut(|runtime| {
        let device = runtime.device(&input.device_id)?.clone();
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        runtime.ensure_server_profile(&input.identity_authority.server_profile_id)?;
        if input.identity_authority.room_id != input.room_id {
            return Err(ApiError::invalid(
                "identityAuthority",
                "identity authority room does not match request room",
            ));
        }
        if serde_json::from_str::<serde_json::Value>(&input.plaintext_json).is_err() {
            return Err(ApiError::invalid("plaintextJson", "invalid json"));
        }
        let mls_group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
        let application_aad_bytes = input.aad.canonical_bytes()?;
        let aad = input.aad.to_core()?;
        if aad.sender_device_id != input.device_id || aad.sender_user_id != device.user_id {
            return Err(ApiError::invalid("aad", "sender is not the encrypting device"));
        }
        if !is_room_conversation_application_message_kind(&aad.event_kind) {
            return Err(ApiError::invalid("eventKind", "unexpected MLS event kind"));
        }
        let stored_group =
            room_conversation_device_group(&device, &input.room_id, &mls_group_id)?.clone();
        validate_aad_for_room_conversation_group(
            runtime,
            &stored_group,
            &aad,
            aad.event_kind.clone(),
        )?;
        let storage = device.mls_storage.clone();
        let client =
            room_conversation_client(runtime, &device, input.identity_authority, storage.clone())?;
        let mut group = client.load_group(&mls_group_id).map_err(mls_error)?;
        let sender_generation = group.peek_next_key_generation().map_err(mls_error)?;
        if sender_generation >= SENDER_GENERATION_BUDGET {
            return Err(ApiError::new(
                "mls_sender_generation_budget_reached",
                "this device has used its message budget for the current group epoch",
            ));
        }
        let message = group
            .encrypt_application_message(input.plaintext_json.as_bytes(), application_aad_bytes)
            .map_err(mls_error)?;
        group.write_to_storage().map_err(mls_error)?;
        let epoch = group.context().epoch;
        runtime.upsert_room_conversation_group(
            &input.device_id,
            input.room_id.clone(),
            mls_group_id,
            epoch,
            stored_group.group_context,
            None,
        )?;
        Ok(EncryptApplicationEventOutput {
            sender_rotation_due: sender_generation >= SENDER_GENERATION_ROTATE_AT,
            mls_group_id: input.mls_group_id,
            epoch,
            mls_message: encode_b64url(&message.to_bytes().map_err(mls_error)?),
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DecryptApplicationEventInput {
    device_id: String,
    room_id: String,
    mls_group_id: String,
    mls_message: String,
    aad: ApiEncryptedApplicationAadV1,
    identity_authority: RoomConversationIdentityAuthorityV2,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DecryptApplicationEventOutput {
    mls_group_id: String,
    epoch: u64,
    plaintext_json: String,
}

fn decrypt_application_event_with_runtime(
    runtime: &mut WasmMlsRuntime,
    input: DecryptApplicationEventInput,
) -> Result<DecryptApplicationEventOutput, ApiError> {
    let device = runtime.device(&input.device_id)?.clone();
    validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
    runtime.ensure_server_profile(&input.identity_authority.server_profile_id)?;
    if input.identity_authority.room_id != input.room_id {
        return Err(ApiError::invalid(
            "identityAuthority",
            "identity authority room does not match request room",
        ));
    }
    let mls_group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
    let stored_group =
        room_conversation_device_group(&device, &input.room_id, &mls_group_id)?.clone();
    let message = MlsMessage::from_bytes(&decode_b64url("mlsMessage", &input.mls_message)?)
        .map_err(mls_error)?;
    if message.group_id() != Some(mls_group_id.as_slice()) {
        return Err(ApiError::new("group_mismatch", "group identifier mismatch"));
    }
    let application_aad_bytes = input.aad.canonical_bytes()?;
    let aad = input.aad.to_core()?;
    if message.epoch() != Some(aad.epoch) {
        return Err(ApiError::new("epoch_mismatch", "group epoch mismatch"));
    }
    if !is_room_conversation_application_message_kind(&aad.event_kind) {
        return Err(ApiError::invalid("eventKind", "unexpected MLS event kind"));
    }
    validate_aad_for_room_conversation_group_replay(
        runtime,
        &stored_group,
        &aad,
        aad.event_kind.clone(),
    )?;
    let storage = device.mls_storage.clone();
    let accepted_roots = runtime.trusted_roots.clone();
    let identity_provider = RoomConversationMlsIdentityProvider::new(runtime, input.identity_authority)?;
    let client =
        room_conversation_client_with_provider(&device, identity_provider.clone(), storage.clone())?;
    let mut group = client.load_group(&mls_group_id).map_err(mls_error)?;
    let prior_epoch = aad.epoch < group.context().epoch;
    if prior_epoch {
        if let Some(epoch_state) = storage.epoch_state_bytes(&mls_group_id, aad.epoch)? {
            if !restored_epoch_has_application_secrets(&mls_group_id, aad.epoch, &epoch_state)? {
                return Err(mls_error(mls_rs::error::MlsError::EpochNotFound));
            }
        }
    }
    let received = group
        .process_incoming_message(message)
        .map_err(|error| application_decrypt_error(error, prior_epoch))?;
    let ReceivedMessage::ApplicationMessage(application) = received else {
        return Err(ApiError::invalid(
            "mlsMessage",
            "expected MLS application message",
        ));
    };
    let aad_bytes = application_aad_bytes;
    if application.authenticated_data != aad_bytes {
        return Err(ApiError::invalid("aad", "authenticated data mismatch"));
    }
    let prior_epoch_keys = match prior_epoch {
        true => Some(restored_epoch_signature_keys(
            &mls_group_id,
            aad.epoch,
            &storage
                .epoch_state_bytes(&mls_group_id, aad.epoch)?
                .ok_or_else(|| mls_error(mls_rs::error::MlsError::EpochNotFound))?,
        )?),
        false => None,
    };
    let current_sender = group.member_at_index(application.sender_index);
    verify_application_sender(
        &identity_provider,
        &accepted_roots,
        current_sender.as_ref().map(Member::signing_identity),
        prior_epoch_keys
            .as_ref()
            .map(|keys| keys.get(application.sender_index as usize).and_then(Option::as_ref)),
        &aad,
    )?;
    group.write_to_storage().map_err(mls_error)?;
    runtime.upsert_room_conversation_group(
        &input.device_id,
        input.room_id.clone(),
        mls_group_id,
        stored_group.epoch,
        stored_group.group_context,
        None,
    )?;
    let plaintext = application.data();
    let plaintext_json = String::from_utf8(plaintext.to_vec())
        .map_err(|_| ApiError::invalid("mlsMessage", "invalid plaintext encoding"))?;
    if serde_json::from_str::<serde_json::Value>(&plaintext_json).is_err() {
        return Err(ApiError::invalid("mlsMessage", "invalid plaintext json"));
    }
    Ok(DecryptApplicationEventOutput {
        mls_group_id: input.mls_group_id,
        epoch: aad.epoch,
        plaintext_json,
    })
}

fn application_sender_mismatch() -> ApiError {
    ApiError::new(
        "mls_sender_mismatch",
        "the message names a sender other than the device that signed it",
    )
}

fn application_sender_unverifiable() -> ApiError {
    ApiError::new(
        "mls_sender_removed",
        "the device that signed this message can no longer be verified",
    )
}

fn locally_accepted_root(pin: Option<&TrustedUserRootRecordV1>, generation: u32, root_public_key: &[u8]) -> bool {
    pin.is_some_and(|pin| {
        (pin.root_generation == generation && pin.root_public_key == root_public_key)
            || pin.superseded_roots.iter().any(|root| root.root_generation == generation && root.root_public_key == root_public_key)
    })
}

fn verify_application_sender(
    identity_provider: &RoomConversationMlsIdentityProvider,
    accepted_roots: &BTreeMap<String, TrustedUserRootRecordV1>,
    current_sender: Option<&SigningIdentity>,
    prior_epoch_key: Option<Option<&SignaturePublicKey>>,
    aad: &SpeakeasyMlsAadV1,
) -> Result<(), ApiError> {
    let current_signer = |signing_identity: &SigningIdentity| {
        crate::speakeasy_credential_from_signing_identity(signing_identity)
            .map(|credential| (credential.user_id, credential.device_id))
            .map_err(|_| application_sender_mismatch())
    };
    let (user_id, device_id) = match prior_epoch_key {
        None => current_signer(current_sender.ok_or_else(application_sender_mismatch)?)?,
        Some(None) => return Err(application_sender_unverifiable()),
        Some(Some(key)) => match current_sender.filter(|sender| sender.signature_key == *key) {
            Some(sender) => current_signer(sender)?,
            None => {
                let claimed = identity_provider
                    .devices_by_id
                    .get(&aad.sender_device_id)
                    .ok_or_else(application_sender_unverifiable)?;
                if claimed.device_signing_public_key != key.as_bytes() {
                    return Err(application_sender_mismatch());
                }
                let credential = &claimed.credential;
                let bound = match accepted_roots.get(&credential.user_id) {
                    Some(pin) => locally_accepted_root(
                        Some(pin),
                        credential.user_identity_generation,
                        &credential.user_identity_public_key,
                    ),
                    None => identity_provider.admissible_device_ids.contains(&claimed.device_id)
                        && identity_provider.devices_by_id.values().all(|device| {
                            device.credential.user_id != credential.user_id
                                || device.credential.user_identity_public_key == credential.user_identity_public_key
                        }),
                };
                if !bound {
                    return Err(application_sender_unverifiable());
                }
                (credential.user_id.clone(), claimed.device_id.clone())
            }
        },
    };
    if user_id != aad.sender_user_id || device_id != aad.sender_device_id {
        return Err(application_sender_mismatch());
    }
    Ok(())
}

fn decrypt_application_event_impl(
    input: DecryptApplicationEventInput,
) -> Result<DecryptApplicationEventOutput, ApiError> {
    let mut candidate = with_runtime(|runtime| runtime.fork_for_staged_decrypt(true))?;
    let decrypted = decrypt_application_event_with_runtime(&mut candidate, input)?;
    RUNTIME.with(|cell| *cell.borrow_mut() = Some(candidate));
    Ok(decrypted)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StagedDecryptApplicationEventInput {
    event_id: String,
    device_id: String,
    room_id: String,
    mls_group_id: String,
    mls_message: String,
    aad: ApiEncryptedApplicationAadV1,
    identity_authority: RoomConversationIdentityAuthorityV2,
}

impl StagedDecryptApplicationEventInput {
    fn decrypt_input(self) -> DecryptApplicationEventInput {
        DecryptApplicationEventInput {
            device_id: self.device_id,
            room_id: self.room_id,
            mls_group_id: self.mls_group_id,
            mls_message: self.mls_message,
            aad: self.aad,
            identity_authority: self.identity_authority,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StageDecryptApplicationEventsInput {
    events: Vec<StagedDecryptApplicationEventInput>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum StagedDecryptApplicationEventOutcome {
    Decrypted {
        #[serde(rename = "eventId")]
        event_id: String,
        decrypted: DecryptApplicationEventOutput,
    },
    Failed {
        #[serde(rename = "eventId")]
        event_id: String,
        error: ApiFailure,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StageDecryptApplicationEventsOutput {
    stage_id: String,
    outcomes: Vec<StagedDecryptApplicationEventOutcome>,
    storage_changes: StorageChangeSetV1,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StagedDecryptBatchHandleInput {
    stage_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FinalizeStagedDecryptBatchOutput {
    stage_id: String,
    activated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiscardStagedDecryptBatchOutput {
    stage_id: String,
    discarded: bool,
}

fn stage_decrypt_application_events_impl(
    input: StageDecryptApplicationEventsInput,
) -> Result<StageDecryptApplicationEventsOutput, ApiError> {
    if input.events.is_empty() {
        return Err(ApiError::invalid("events", "must not be empty"));
    }
    let first = &input.events[0];
    let mut event_ids = BTreeSet::new();
    for event in &input.events {
        validate_required_string("eventId", &event.event_id).map_err(ApiError::from)?;
        validate_required_string("deviceId", &event.device_id).map_err(ApiError::from)?;
        validate_required_string("roomId", &event.room_id).map_err(ApiError::from)?;
        validate_required_string("mlsGroupId", &event.mls_group_id).map_err(ApiError::from)?;
        if !event_ids.insert(event.event_id.clone()) {
            return Err(ApiError::invalid("events", "eventId must be unique"));
        }
        if event.device_id != first.device_id
            || event.room_id != first.room_id
            || event.mls_group_id != first.mls_group_id
        {
            return Err(ApiError::invalid(
                "events",
                "batch must target one device, room, and MLS group",
            ));
        }
    }
    STAGED_DECRYPT_BATCH.with(|cell| {
        if cell.borrow().is_some() {
            return Err(ApiError::new(
                "staged_decrypt_pending",
                "a staged decrypt batch is already pending",
            ));
        }
        Ok(())
    })?;
    let mut staged_runtime = with_runtime(|runtime| runtime.fork_for_staged_decrypt(true))?;
    let mut outcomes = Vec::with_capacity(input.events.len());
    for event in input.events {
        let event_id = event.event_id.clone();
        let mut candidate = staged_runtime.fork_for_staged_decrypt(true)?;
        match decrypt_application_event_with_runtime(&mut candidate, event.decrypt_input()) {
            Ok(decrypted) => {
                staged_runtime = candidate;
                outcomes.push(StagedDecryptApplicationEventOutcome::Decrypted {
                    event_id,
                    decrypted,
                });
            }
            Err(error) => {
                outcomes.push(StagedDecryptApplicationEventOutcome::Failed {
                    event_id,
                    error: ApiFailure {
                        code: error.code.to_string(),
                        message: error.message,
                    },
                });
            }
        }
    }
    let storage_changes = emit_scoped_storage_changes(&mut staged_runtime)?;
    let stage_id = random_uuid_v4()?;
    STAGED_DECRYPT_BATCH.with(|cell| {
        *cell.borrow_mut() = Some(StagedDecryptBatch {
            stage_id: stage_id.clone(),
            runtime: staged_runtime,
        });
    });
    Ok(StageDecryptApplicationEventsOutput {
        stage_id,
        outcomes,
        storage_changes,
    })
}

fn finalize_staged_decrypt_batch_impl(
    input: StagedDecryptBatchHandleInput,
) -> Result<FinalizeStagedDecryptBatchOutput, ApiError> {
    validate_required_string("stageId", &input.stage_id).map_err(ApiError::from)?;
    let staged = STAGED_DECRYPT_BATCH.with(|cell| {
        let mut staged = cell.borrow_mut();
        if staged.as_ref().map(|value| value.stage_id.as_str()) != Some(input.stage_id.as_str()) {
            return Err(ApiError::new(
                "staged_decrypt_mismatch",
                "staged decrypt batch does not match",
            ));
        }
        staged.take().ok_or_else(|| {
            ApiError::new("staged_decrypt_missing", "staged decrypt batch is missing")
        })
    })?;
    RUNTIME.with(|cell| {
        *cell.borrow_mut() = Some(staged.runtime);
    });
    Ok(FinalizeStagedDecryptBatchOutput {
        stage_id: input.stage_id,
        activated: true,
    })
}

fn discard_staged_decrypt_batch_impl(
    input: StagedDecryptBatchHandleInput,
) -> Result<DiscardStagedDecryptBatchOutput, ApiError> {
    validate_required_string("stageId", &input.stage_id).map_err(ApiError::from)?;
    STAGED_DECRYPT_BATCH.with(|cell| {
        let mut staged = cell.borrow_mut();
        if staged.as_ref().map(|value| value.stage_id.as_str()) != Some(input.stage_id.as_str()) {
            return Err(ApiError::new(
                "staged_decrypt_mismatch",
                "staged decrypt batch does not match",
            ));
        }
        staged.take();
        Ok(())
    })?;
    Ok(DiscardStagedDecryptBatchOutput {
        stage_id: input.stage_id,
        discarded: true,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportSecretOutput {
    mls_group_id: String,
    epoch: u64,
    label: String,
    secret: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExportRoomConversationSecretInput {
    device_id: String,
    room_id: String,
    identity_authority: RoomConversationIdentityAuthorityV2,
    mls_group_id: String,
    label: String,
    context: String,
    length: usize,
}

fn export_room_conversation_secret_impl(
    input: ExportRoomConversationSecretInput,
) -> Result<ExportSecretOutput, ApiError> {
    with_runtime_mut(|runtime| {
        let device = runtime.device(&input.device_id)?.clone();
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        runtime.ensure_server_profile(&input.identity_authority.server_profile_id)?;
        if input.identity_authority.room_id != input.room_id {
            return Err(ApiError::invalid(
                "identityAuthority",
                "identity authority room does not match request room",
            ));
        }
        validate_required_string("label", &input.label).map_err(ApiError::from)?;
        if input.length == 0 || input.length > MAX_EXPORT_SECRET_LENGTH {
            return Err(ApiError::invalid("length", "unsupported export length"));
        }
        let context = decode_b64url("context", &input.context)?;
        let mls_group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
        let stored_group =
            room_conversation_device_group(&device, &input.room_id, &mls_group_id)?.clone();
        let storage = device.mls_storage.clone();
        let client = room_conversation_client(runtime, &device, input.identity_authority, storage)?;
        let group = client.load_group(&mls_group_id).map_err(mls_error)?;
        if stored_group.epoch != group.context().epoch {
            return Err(ApiError::new(
                "epoch_mismatch",
                "stored room conversation group epoch does not match mls-rs state",
            ));
        }
        let exported = group
            .export_secret(input.label.as_bytes(), &context, input.length)
            .map_err(mls_error)?;
        Ok(ExportSecretOutput {
            mls_group_id: input.mls_group_id,
            epoch: group.context().epoch,
            label: input.label,
            secret: encode_b64url(exported.as_ref()),
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExportRoomMediaEpochInput {
    device_id: String,
    room_id: String,
    room_incarnation_id: String,
    identity_authority: RoomConversationIdentityAuthorityV2,
    mls_group_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RoomMediaExportContextV4<'a> {
    server_profile_id: &'a str,
    room_id: &'a str,
    room_incarnation_id: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct RoomMediaRosterEntryOutput {
    leaf_index: u32,
    user_id: String,
    device_id: String,
    signature_public_key: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportRoomMediaEpochOutput {
    room_incarnation_id: String,
    mls_group_id: String,
    epoch: u64,
    base_key: String,
    roster: Vec<RoomMediaRosterEntryOutput>,
}

fn room_media_export_context(
    server_profile_id: &str,
    room_id: &str,
    room_incarnation_id: &str,
) -> Result<Vec<u8>, ApiError> {
    canonical_protocol_bytes(&RoomMediaExportContextV4 {
        server_profile_id,
        room_id,
        room_incarnation_id,
    })
    .map_err(ApiError::from)
}

fn room_media_roster(members: Vec<Member>) -> Result<Vec<RoomMediaRosterEntryOutput>, ApiError> {
    let mut roster = members
        .into_iter()
        .map(|member| {
            let credential =
                crate::speakeasy_credential_from_signing_identity(member.signing_identity())
                    .map_err(ApiError::from)?;
            Ok(RoomMediaRosterEntryOutput {
                leaf_index: member.index(),
                user_id: credential.user_id,
                device_id: credential.device_id,
                signature_public_key: encode_b64url(
                    member.signing_identity().signature_key.as_bytes(),
                ),
            })
        })
        .collect::<Result<Vec<_>, ApiError>>()?;
    roster.sort_by(|left, right| left.leaf_index.cmp(&right.leaf_index));
    Ok(roster)
}

fn export_room_media_epoch_impl(
    input: ExportRoomMediaEpochInput,
) -> Result<ExportRoomMediaEpochOutput, ApiError> {
    with_runtime_mut(|runtime| {
        let device = runtime.device(&input.device_id)?.clone();
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        validate_required_string("roomIncarnationId", &input.room_incarnation_id)
            .map_err(ApiError::from)?;
        runtime.ensure_server_profile(&input.identity_authority.server_profile_id)?;
        if input.identity_authority.room_id != input.room_id {
            return Err(ApiError::invalid(
                "identityAuthority",
                "identity authority room does not match request room",
            ));
        }
        let context = room_media_export_context(
            &input.identity_authority.server_profile_id,
            &input.room_id,
            &input.room_incarnation_id,
        )?;
        let mls_group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
        let stored_group =
            room_conversation_device_group(&device, &input.room_id, &mls_group_id)?.clone();
        let storage = device.mls_storage.clone();
        let client = room_conversation_client(runtime, &device, input.identity_authority, storage)?;
        let group = client.load_group(&mls_group_id).map_err(mls_error)?;
        let epoch = group.context().epoch;
        if stored_group.epoch != epoch {
            return Err(ApiError::new(
                "epoch_mismatch",
                "stored room conversation group epoch does not match mls-rs state",
            ));
        }
        let base_key = group
            .export_secret(ROOM_MEDIA_EXPORT_LABEL, &context, ROOM_MEDIA_BASE_KEY_BYTES)
            .map_err(mls_error)?;
        let roster = room_media_roster(group.roster().members())?;
        Ok(ExportRoomMediaEpochOutput {
            room_incarnation_id: input.room_incarnation_id,
            mls_group_id: input.mls_group_id,
            epoch,
            base_key: encode_b64url(base_key.as_ref()),
            roster,
        })
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeviceSealEnvelopeV1 {
    protocol_version: String,
    ciphersuite: String,
    kem_output: Vec<u8>,
    ciphertext: Vec<u8>,
}

fn seal_plaintext_to_public_key(
    recipient_hpke_public_key: &[u8],
    plaintext: &[u8],
) -> Result<DeviceSealEnvelopeV1, ApiError> {
    let ciphertext = suite_provider()?
        .hpke_seal(
            &HpkePublicKey::from(recipient_hpke_public_key.to_vec()),
            b"speakeasy-device-seal-v1",
            None,
            plaintext,
        )
        .map_err(|_| crypto_error())?;
    Ok(DeviceSealEnvelopeV1 {
        protocol_version: MLS_PROTOCOL_VERSION.to_string(),
        ciphersuite: SPEAKEASY_MLS_CIPHERSUITE.to_string(),
        kem_output: ciphertext.kem_output,
        ciphertext: ciphertext.ciphertext,
    })
}

fn open_sealed_payload_with_device(
    device: &DeviceRecordV1,
    sealed: DeviceSealEnvelopeV1,
) -> Result<Vec<u8>, ApiError> {
    validate_protocol_version(&sealed.protocol_version)?;
    validate_ciphersuite(&sealed.ciphersuite)?;
    let ciphertext = HpkeCiphertext {
        kem_output: sealed.kem_output,
        ciphertext: sealed.ciphertext,
    };
    let plaintext = suite_provider()?
        .hpke_open(
            &ciphertext,
            &HpkeSecretKey::from(device.hpke_secret_key.clone()),
            &HpkePublicKey::from(device.hpke_public_key.clone()),
            b"speakeasy-device-seal-v1",
            None,
        )
        .map_err(|_| crypto_error())?;
    Ok(plaintext.to_vec())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SealToDeviceInput {
    sender_device_id: String,
    recipient_hpke_public_key: String,
    plaintext: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SealToDeviceOutput {
    sender_device_id: String,
    sealed_payload: String,
}

fn seal_to_device_impl(input: SealToDeviceInput) -> Result<SealToDeviceOutput, ApiError> {
    with_runtime(|runtime| {
        let _ = runtime.device(&input.sender_device_id)?;
        let recipient_hpke_public_key =
            decode_b64url("recipientHpkePublicKey", &input.recipient_hpke_public_key)?;
        let plaintext = decode_b64url("plaintext", &input.plaintext)?;
        let sealed = seal_plaintext_to_public_key(&recipient_hpke_public_key, &plaintext)?;
        Ok(SealToDeviceOutput {
            sender_device_id: input.sender_device_id,
            sealed_payload: encode_json_b64url(&sealed)?,
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenDeviceSealInput {
    recipient_device_id: String,
    sealed_payload: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenDeviceSealOutput {
    recipient_device_id: String,
    plaintext: String,
}

fn open_device_seal_impl(input: OpenDeviceSealInput) -> Result<OpenDeviceSealOutput, ApiError> {
    with_runtime(|runtime| {
        let device = runtime.device(&input.recipient_device_id)?;
        let sealed: DeviceSealEnvelopeV1 =
            decode_json_b64url("sealedPayload", &input.sealed_payload)?;
        let plaintext = open_sealed_payload_with_device(device, sealed)?;
        Ok(OpenDeviceSealOutput {
            recipient_device_id: input.recipient_device_id,
            plaintext: encode_b64url(&plaintext),
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SignDevicePayloadInput {
    device_id: String,
    payload: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SignDevicePayloadOutput {
    device_id: String,
    signature: String,
}

fn sign_device_payload_impl(
    input: SignDevicePayloadInput,
) -> Result<SignDevicePayloadOutput, ApiError> {
    with_runtime(|runtime| {
        let device = runtime.device(&input.device_id)?;
        let payload = decode_b64url("payload", &input.payload)?;
        let signature = suite_provider()?
            .sign(
                &SignatureSecretKey::new(device.signature_secret_key.clone()),
                &payload,
            )
            .map_err(|_| crypto_error())?;
        Ok(SignDevicePayloadOutput {
            device_id: input.device_id,
            signature: encode_b64url(&signature),
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VerifyDeviceSignatureInput {
    device_public_key: String,
    payload: String,
    signature: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct VerifyDeviceSignatureOutput {
    verified: bool,
}

fn verify_device_signature_impl(
    input: VerifyDeviceSignatureInput,
) -> Result<VerifyDeviceSignatureOutput, ApiError> {
    let device_public_key = decode_b64url("devicePublicKey", &input.device_public_key)?;
    let payload = decode_b64url("payload", &input.payload)?;
    let signature = decode_b64url("signature", &input.signature)?;
    suite_provider()?
        .verify(
            &SignaturePublicKey::new(device_public_key),
            &signature,
            &payload,
        )
        .map_err(|_| crypto_error())?;
    Ok(VerifyDeviceSignatureOutput { verified: true })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoomAdmissionAuthorizationV1 {
    protocol: String,
    authorization_kind: String,
    authorization_id: String,
    room_id: String,
    mls_group_id: String,
    target_user_id: String,
    target_membership_generation: u64,
    authorizing_owner_user_id: String,
    authorizing_owner_device_id: String,
    authorizing_device_public_key: String,
    authorizing_device_trust_epoch: u64,
    authorizing_owner_membership_generation: u64,
    authorizing_owner_role_epoch: u64,
    authorized_at: String,
}

impl RoomAdmissionAuthorizationV1 {
    fn validate(&self) -> Result<(), ApiError> {
        if self.protocol != AAD_PROTOCOL {
            return Err(ApiError::invalid("protocol", "unexpected protocol"));
        }
        if self.authorization_kind != ROOM_ADMISSION_AUTHORIZATION_KIND {
            return Err(ApiError::invalid(
                "authorizationKind",
                "unexpected authorization kind",
            ));
        }
        validate_required_string("authorizationId", &self.authorization_id)
            .map_err(ApiError::from)?;
        validate_required_string("roomId", &self.room_id).map_err(ApiError::from)?;
        validate_required_string("mlsGroupId", &self.mls_group_id).map_err(ApiError::from)?;
        validate_required_string("targetUserId", &self.target_user_id).map_err(ApiError::from)?;
        if self.target_membership_generation == 0 {
            return Err(ApiError::invalid(
                "targetMembershipGeneration",
                "generation must be positive",
            ));
        }
        validate_required_string("authorizingOwnerUserId", &self.authorizing_owner_user_id)
            .map_err(ApiError::from)?;
        validate_required_string(
            "authorizingOwnerDeviceId",
            &self.authorizing_owner_device_id,
        )
        .map_err(ApiError::from)?;
        let authorizing_public_key = decode_b64url(
            "authorizingDevicePublicKey",
            &self.authorizing_device_public_key,
        )?;
        if authorizing_public_key.len() != 32 {
            return Err(ApiError::invalid(
                "authorizingDevicePublicKey",
                "unexpected byte length",
            ));
        }
        if self.authorizing_device_trust_epoch == 0 {
            return Err(ApiError::invalid(
                "authorizingDeviceTrustEpoch",
                "epoch must be positive",
            ));
        }
        if self.authorizing_owner_membership_generation == 0 {
            return Err(ApiError::invalid(
                "authorizingOwnerMembershipGeneration",
                "generation must be positive",
            ));
        }
        if self.authorizing_owner_role_epoch == 0 {
            return Err(ApiError::invalid(
                "authorizingOwnerRoleEpoch",
                "epoch must be positive",
            ));
        }
        validate_required_string("authorizedAt", &self.authorized_at).map_err(ApiError::from)?;
        Ok(())
    }

    fn canonical_bytes(&self) -> Result<Vec<u8>, ApiError> {
        self.validate()?;
        canonical_protocol_bytes(self).map_err(ApiError::from)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OwnerRoleTransitionV1 {
    protocol: String,
    operation_kind: String,
    server_profile_id: String,
    room_id: String,
    mls_group_id: String,
    group_sequence: u64,
    epoch: u64,
    event_kind: String,
    prior_owner_user_id: String,
    prior_owner_device_id: String,
    prior_owner_membership_generation: u64,
    prior_owner_role_epoch: u64,
    successor_user_id: String,
    next_owner_role_epoch: u64,
    prior_transition_hash: String,
    nonce: String,
    issued_at: String,
    expires_at: String,
}

impl OwnerRoleTransitionV1 {
    fn validate(&self) -> Result<(), ApiError> {
        if self.protocol != AAD_PROTOCOL {
            return Err(ApiError::invalid(
                "ownerAuthorityChain.transition.protocol",
                "unexpected protocol",
            ));
        }
        if self.operation_kind != "owner_role_transition_v1" {
            return Err(ApiError::invalid(
                "ownerAuthorityChain.transition.operationKind",
                "unexpected operation kind",
            ));
        }
        if self.event_kind != "owner_role_transition" {
            return Err(ApiError::invalid(
                "ownerAuthorityChain.transition.eventKind",
                "unexpected event kind",
            ));
        }
        validate_required_string(
            "ownerAuthorityChain.transition.serverProfileId",
            &self.server_profile_id,
        )
        .map_err(ApiError::from)?;
        validate_required_string("ownerAuthorityChain.transition.roomId", &self.room_id)
            .map_err(ApiError::from)?;
        validate_required_string(
            "ownerAuthorityChain.transition.mlsGroupId",
            &self.mls_group_id,
        )
        .map_err(ApiError::from)?;
        if self.group_sequence == 0 {
            return Err(ApiError::invalid(
                "ownerAuthorityChain.transition.groupSequence",
                "sequence must be positive",
            ));
        }
        validate_required_string(
            "ownerAuthorityChain.transition.priorOwnerUserId",
            &self.prior_owner_user_id,
        )
        .map_err(ApiError::from)?;
        validate_required_string(
            "ownerAuthorityChain.transition.priorOwnerDeviceId",
            &self.prior_owner_device_id,
        )
        .map_err(ApiError::from)?;
        if self.prior_owner_membership_generation == 0 || self.prior_owner_role_epoch == 0 {
            return Err(ApiError::invalid(
                "ownerAuthorityChain.transition",
                "prior owner generation and role epoch must be positive",
            ));
        }
        validate_required_string(
            "ownerAuthorityChain.transition.successorUserId",
            &self.successor_user_id,
        )
        .map_err(ApiError::from)?;
        if self.successor_user_id == self.prior_owner_user_id {
            return Err(ApiError::invalid(
                "ownerAuthorityChain.transition.successorUserId",
                "successor must differ from prior owner",
            ));
        }
        if self.prior_owner_role_epoch.checked_add(1) != Some(self.next_owner_role_epoch) {
            return Err(ApiError::invalid(
                "ownerAuthorityChain.transition.nextOwnerRoleEpoch",
                "next owner role epoch must increment exactly once",
            ));
        }
        let prior_hash = decode_b64url(
            "ownerAuthorityChain.transition.priorTransitionHash",
            &self.prior_transition_hash,
        )?;
        if prior_hash.len() != 32 {
            return Err(ApiError::invalid(
                "ownerAuthorityChain.transition.priorTransitionHash",
                "unexpected byte length",
            ));
        }
        validate_required_string("ownerAuthorityChain.transition.nonce", &self.nonce)
            .map_err(ApiError::from)?;
        validate_required_string("ownerAuthorityChain.transition.issuedAt", &self.issued_at)
            .map_err(ApiError::from)?;
        validate_required_string("ownerAuthorityChain.transition.expiresAt", &self.expires_at)
            .map_err(ApiError::from)?;
        Ok(())
    }

    fn canonical_bytes(&self) -> Result<Vec<u8>, ApiError> {
        self.validate()?;
        canonical_protocol_bytes(self).map_err(ApiError::from)
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoomAdmissionOwnerAuthorityChainEntryV1 {
    transition: OwnerRoleTransitionV1,
    canonical_bytes: String,
    transition_hash: String,
    signature: String,
    signer_certificate_chain: Vec<SignedRootDelegationCertificateV1>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoomAdmissionOwnerAuthorityAnchorV1 {
    owner_user_id: String,
    owner_root_public_key: String,
    owner_root_generation: u32,
    owner_membership_generation: u64,
    owner_role_epoch: u64,
    transition_hash: String,
}

impl RoomAdmissionOwnerAuthorityAnchorV1 {
    fn validate(&self) -> Result<(), ApiError> {
        validate_required_string("ownerAuthorityAnchor.ownerUserId", &self.owner_user_id)
            .map_err(ApiError::from)?;
        root_decode_public_key(
            "ownerAuthorityAnchor.ownerRootPublicKey",
            &self.owner_root_public_key,
        )
        .map_err(ApiError::from)?;
        if self.owner_root_generation == 0 {
            return Err(ApiError::invalid(
                "ownerAuthorityAnchor.ownerRootGeneration",
                "generation must be positive",
            ));
        }
        if self.owner_membership_generation != 1 || self.owner_role_epoch != 1 {
            return Err(ApiError::invalid(
                "ownerAuthorityAnchor",
                "group creator authority must begin at membership generation and role epoch 1",
            ));
        }
        if self.transition_hash != "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" {
            return Err(ApiError::invalid(
                "ownerAuthorityAnchor.transitionHash",
                "group creator authority must use the genesis transition hash",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExpectedRoomAdmissionOwnerAuthorityHeadV1 {
    owner_user_id: String,
    owner_membership_generation: Option<u64>,
    owner_role_epoch: u64,
    transition_hash: String,
}

impl ExpectedRoomAdmissionOwnerAuthorityHeadV1 {
    fn validate(&self) -> Result<(), ApiError> {
        validate_required_string("expectedOwnerAuthorityHead.ownerUserId", &self.owner_user_id)
            .map_err(ApiError::from)?;
        if self.owner_membership_generation == Some(0) || self.owner_role_epoch == 0 {
            return Err(ApiError::invalid(
                "expectedOwnerAuthorityHead",
                "owner generation and role epoch must be positive",
            ));
        }
        let transition_hash = decode_b64url(
            "expectedOwnerAuthorityHead.transitionHash",
            &self.transition_hash,
        )?;
        if transition_hash.len() != 32 {
            return Err(ApiError::invalid(
                "expectedOwnerAuthorityHead.transitionHash",
                "unexpected byte length",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
struct VerifiedRoomAdmissionOwnerAuthorityState {
    owner_user_id: String,
    owner_membership_generation: Option<u64>,
    owner_role_epoch: u64,
    transition_hash: String,
}

fn authorization_matches_owner_authority_state(
    authorization: &RoomAdmissionAuthorizationV1,
    state: &VerifiedRoomAdmissionOwnerAuthorityState,
) -> bool {
    authorization.authorizing_owner_user_id == state.owner_user_id
        && authorization.authorizing_owner_role_epoch == state.owner_role_epoch
        && state
            .owner_membership_generation
            .map_or(true, |generation| {
                authorization.authorizing_owner_membership_generation == generation
            })
}

fn room_admission_chain_signer_certificate<'a>(
    certificate_chain: &'a [SignedRootDelegationCertificateV1],
) -> Result<&'a SignedRootDelegationCertificateV1, ApiError> {
    if certificate_chain.is_empty() || certificate_chain.len() > 2 {
        return Err(ApiError::new(
            "root_signing_invalid_room_admission_signer_chain_length",
            "room admission signerCertificateChain length must be 1 or 2",
        ));
    }
    certificate_chain
        .last()
        .ok_or_else(|| ApiError::missing("signerCertificateChain"))
}

fn verify_room_admission_membership_signer_chain(
    runtime: &mut Option<&mut WasmMlsRuntime>,
    signer_user_id: &str,
    signer_device_id: &str,
    signer_device_public_key: &str,
    certificate_chain: &[SignedRootDelegationCertificateV1],
    explicit_expected_root_public_key: Option<&str>,
    signed_at: &str,
    revoked_certificates: &[RevokedCertificateV1],
    revoked_device_ids: &[String],
) -> Result<(), ApiError> {
    let signer_certificate = room_admission_chain_signer_certificate(certificate_chain)?;
    if signer_certificate.certificate.subject_user_id != signer_user_id
        || signer_certificate.certificate.subject_device_id != signer_device_id
        || signer_certificate.certificate.subject_device_public_key != signer_device_public_key
    {
        return Err(ApiError::new(
            "root_signing_payload_signer_mismatch",
            "room admission signer certificate does not match the claimed owner device",
        ));
    }
    let chain_root_certificate = certificate_chain
        .first()
        .ok_or_else(|| ApiError::missing("signerCertificateChain"))?;
    let chain_root_public_key = root_decode_public_key(
        "signerCertificateChain[0].certificate.rootPublicKey",
        &chain_root_certificate.certificate.root_public_key,
    )
    .map_err(ApiError::from)?;
    let chain_root_generation =
        u32::try_from(chain_root_certificate.certificate.root_generation).map_err(|_| {
            ApiError::invalid("rootGeneration", "root generation is out of range")
        })?;
    let expected_root_public_key = match explicit_expected_root_public_key {
        Some(expected_root_public_key) => {
            root_decode_public_key("expectedRootPublicKey", expected_root_public_key)
                .map_err(ApiError::from)?;
            expected_root_public_key.to_string()
        }
        None => match runtime.as_deref_mut() {
            Some(runtime) => {
                let pinned = runtime.pin_user_root_if_absent(
                    signer_user_id,
                    chain_root_public_key.clone(),
                    chain_root_generation,
                )?;
                if pinned.root_public_key != chain_root_public_key {
                    return Err(ApiError::new(
                        ROOT_PINNED_ROOT_MISMATCH_CODE,
                        "room admission signer root contradicts the pinned user root",
                    ));
                }
                encode_b64url(&pinned.root_public_key)
            }
            None => chain_root_certificate.certificate.root_public_key.clone(),
        },
    };
    let chain_verdict = crate::verify_root_delegation_chain(
        VerifyRootDelegationChainInputV1 {
            payload_signer_device_public_key: signer_device_public_key.to_string(),
            certificate_chain: certificate_chain.to_vec(),
            expected_root_public_key,
            required_capability: "membership-authorization".to_string(),
            now: signed_at.to_string(),
            revoked_certificates: revoked_certificates.to_vec(),
            revoked_device_ids: revoked_device_ids.to_vec(),
            subject_issued_at: Some(signed_at.to_string()),
        },
    )
    .map_err(ApiError::from)?;
    if !chain_verdict.verified {
        return Err(ApiError::new(
            "root_signing_room_admission_chain_invalid",
            "room admission signer certificate chain is invalid",
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CanonicalizeRoomAdmissionAuthorizationInput {
    authorization: RoomAdmissionAuthorizationV1,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CanonicalizeRoomAdmissionAuthorizationOutput {
    canonical_bytes: String,
    canonical_hash: String,
}

fn canonicalize_room_admission_authorization_impl(
    input: CanonicalizeRoomAdmissionAuthorizationInput,
) -> Result<CanonicalizeRoomAdmissionAuthorizationOutput, ApiError> {
    let canonical_bytes = input.authorization.canonical_bytes()?;
    let canonical_hash = Sha256::digest(&canonical_bytes);
    Ok(CanonicalizeRoomAdmissionAuthorizationOutput {
        canonical_bytes: encode_b64url(&canonical_bytes),
        canonical_hash: encode_b64url(canonical_hash.as_slice()),
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VerifyRoomAdmissionAuthorizationInput {
    authorization: RoomAdmissionAuthorizationV1,
    signature: String,
    signer_certificate_chain: Vec<SignedRootDelegationCertificateV1>,
    owner_authority_chain: Vec<RoomAdmissionOwnerAuthorityChainEntryV1>,
    owner_authority_anchor: RoomAdmissionOwnerAuthorityAnchorV1,
    expected_owner_authority_head: ExpectedRoomAdmissionOwnerAuthorityHeadV1,
    expected_root_public_key: Option<String>,
    #[serde(default)]
    revoked_certificates: Vec<RevokedCertificateV1>,
    #[serde(default)]
    revoked_device_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct VerifyRoomAdmissionAuthorizationOutput {
    verified: bool,
    canonical_hash: String,
}

fn verify_room_admission_authorization_with_runtime(
    input: VerifyRoomAdmissionAuthorizationInput,
    mut runtime: Option<&mut WasmMlsRuntime>,
) -> Result<VerifyRoomAdmissionAuthorizationOutput, ApiError> {
    let canonical_bytes = input.authorization.canonical_bytes()?;
    let canonical_hash = Sha256::digest(&canonical_bytes);
    input.owner_authority_anchor.validate()?;
    input.expected_owner_authority_head.validate()?;

    if let Some(runtime) = runtime.as_deref_mut() {
        let root_public_key = root_decode_public_key(
            "ownerAuthorityAnchor.ownerRootPublicKey",
            &input.owner_authority_anchor.owner_root_public_key,
        )
        .map_err(ApiError::from)?;
        let anchor_is_historical = runtime
            .trusted_roots
            .get(&input.owner_authority_anchor.owner_user_id)
            .map(|pin| input.owner_authority_anchor.owner_root_generation < pin.root_generation)
            .unwrap_or(false);
        if !anchor_is_historical {
            runtime.pin_user_root_if_absent(
                &input.owner_authority_anchor.owner_user_id,
                root_public_key,
                input.owner_authority_anchor.owner_root_generation,
            )?;
        }
    }

    let mut owner_state = VerifiedRoomAdmissionOwnerAuthorityState {
        owner_user_id: input.owner_authority_anchor.owner_user_id.clone(),
        owner_membership_generation: Some(
            input.owner_authority_anchor.owner_membership_generation,
        ),
        owner_role_epoch: input.owner_authority_anchor.owner_role_epoch,
        transition_hash: input.owner_authority_anchor.transition_hash.clone(),
    };
    let mut authorization_owner_was_verified = false;
    let mut prior_group_sequence: Option<u64> = None;
    let mut prior_transition_epoch: Option<u64> = None;

    for (index, entry) in input.owner_authority_chain.iter().enumerate() {
        let transition = &entry.transition;
        let entry_canonical_bytes = transition.canonical_bytes()?;
        let supplied_canonical_bytes =
            decode_b64url("ownerAuthorityChain.canonicalBytes", &entry.canonical_bytes)?;
        if supplied_canonical_bytes != entry_canonical_bytes {
            return Err(ApiError::new(
                "room_admission_owner_transition_canonical_bytes_mismatch",
                "owner authority transition canonical bytes do not match its fields",
            ));
        }
        let transition_hash = Sha256::digest(&entry_canonical_bytes);
        let supplied_transition_hash =
            decode_b64url("ownerAuthorityChain.transitionHash", &entry.transition_hash)?;
        if supplied_transition_hash.as_slice() != transition_hash.as_slice() {
            return Err(ApiError::new(
                "room_admission_owner_transition_hash_mismatch",
                "owner authority transition hash does not match its canonical bytes",
            ));
        }
        if transition.room_id != input.authorization.room_id
            || transition.mls_group_id != input.authorization.mls_group_id
        {
            return Err(ApiError::new(
                "room_admission_owner_transition_scope_mismatch",
                "owner authority transition does not match the authorization room and MLS group",
            ));
        }
        if transition.prior_owner_user_id != owner_state.owner_user_id
            || transition.prior_owner_role_epoch != owner_state.owner_role_epoch
            || transition.prior_transition_hash != owner_state.transition_hash
            || owner_state
                .owner_membership_generation
                .map_or(false, |generation| {
                    transition.prior_owner_membership_generation != generation
                })
        {
            return Err(ApiError::new(
                "room_admission_owner_transition_discontinuity",
                "owner authority transition does not extend the verified prior owner head",
            ));
        }
        if prior_group_sequence.map_or(false, |sequence| {
            transition.group_sequence <= sequence
        }) || prior_transition_epoch.map_or(false, |epoch| transition.epoch < epoch)
        {
            return Err(ApiError::new(
                "room_admission_owner_transition_order_invalid",
                "owner authority transitions must be strictly sequence ordered",
            ));
        }

        let signer_certificate =
            room_admission_chain_signer_certificate(&entry.signer_certificate_chain)?;
        let signer_device_public_key = signer_certificate
            .certificate
            .subject_device_public_key
            .clone();
        if index == 0
            && entry.signer_certificate_chain[0].certificate.root_generation
                != u64::from(input.owner_authority_anchor.owner_root_generation)
        {
            return Err(ApiError::new(
                "room_admission_owner_transition_anchor_mismatch",
                "first owner transition signer root does not match the genesis owner root anchor",
            ));
        }
        let expected_transition_root = if index == 0 {
            Some(
                input
                    .owner_authority_anchor
                    .owner_root_public_key
                    .as_str(),
            )
        } else {
            None
        };
        verify_room_admission_membership_signer_chain(
            &mut runtime,
            &transition.prior_owner_user_id,
            &transition.prior_owner_device_id,
            &signer_device_public_key,
            &entry.signer_certificate_chain,
            expected_transition_root,
            &transition.issued_at,
            &input.revoked_certificates,
            &input.revoked_device_ids,
        )?;
        let transition_signature =
            decode_b64url("ownerAuthorityChain.signature", &entry.signature)?;
        let signer_public_key = decode_b64url(
            "ownerAuthorityChain.signerDevicePublicKey",
            &signer_device_public_key,
        )?;
        suite_provider()?
            .verify(
                &SignaturePublicKey::new(signer_public_key),
                &transition_signature,
                &entry_canonical_bytes,
            )
            .map_err(|_| crypto_error())?;

        let verified_prior_state = VerifiedRoomAdmissionOwnerAuthorityState {
            owner_user_id: transition.prior_owner_user_id.clone(),
            owner_membership_generation: Some(
                transition.prior_owner_membership_generation,
            ),
            owner_role_epoch: transition.prior_owner_role_epoch,
            transition_hash: transition.prior_transition_hash.clone(),
        };
        if authorization_matches_owner_authority_state(
            &input.authorization,
            &verified_prior_state,
        ) {
            if input.authorization.authorized_at.as_str() > transition.issued_at.as_str() {
                return Err(ApiError::new(
                    "room_admission_authorization_outside_owner_tenure",
                    "a prior owner authorization must predate the transition ending that owner role epoch",
                ));
            }
            authorization_owner_was_verified = true;
        }
        prior_group_sequence = Some(transition.group_sequence);
        prior_transition_epoch = Some(transition.epoch);
        owner_state = VerifiedRoomAdmissionOwnerAuthorityState {
            owner_user_id: transition.successor_user_id.clone(),
            owner_membership_generation: None,
            owner_role_epoch: transition.next_owner_role_epoch,
            transition_hash: entry.transition_hash.clone(),
        };
    }

    let expected_head = &input.expected_owner_authority_head;
    if owner_state.owner_user_id != expected_head.owner_user_id
        || owner_state.owner_role_epoch != expected_head.owner_role_epoch
        || owner_state.transition_hash != expected_head.transition_hash
        || owner_state
            .owner_membership_generation
            .zip(expected_head.owner_membership_generation)
            .map_or(false, |(actual, expected)| actual != expected)
    {
        return Err(ApiError::new(
            "room_admission_owner_authority_head_mismatch",
            "owner authority chain does not reach the locally expected owner head",
        ));
    }
    if authorization_matches_owner_authority_state(&input.authorization, &owner_state)
        && expected_head.owner_membership_generation.map_or(true, |generation| {
            input.authorization.authorizing_owner_membership_generation == generation
        })
    {
        authorization_owner_was_verified = true;
    }
    if !authorization_owner_was_verified {
        return Err(ApiError::new(
            "room_admission_authorizing_owner_not_in_chain",
            "authorization signer was not a verified owner at the claimed role epoch",
        ));
    }

    let explicit_authorization_root = if input.authorization.authorizing_owner_user_id
        == input.owner_authority_anchor.owner_user_id
        && input.authorization.authorizing_owner_role_epoch
            == input.owner_authority_anchor.owner_role_epoch
    {
        let authorization_root_certificate = input
            .signer_certificate_chain
            .first()
            .ok_or_else(|| ApiError::missing("signerCertificateChain"))?;
        if authorization_root_certificate.certificate.root_generation
            != u64::from(input.owner_authority_anchor.owner_root_generation)
        {
            return Err(ApiError::new(
                "room_admission_owner_root_generation_mismatch",
                "authorization signer root generation contradicts the group creator root anchor",
            ));
        }
        if input.expected_root_public_key.as_ref().map_or(false, |root| {
            root != &input.owner_authority_anchor.owner_root_public_key
        }) {
            return Err(ApiError::new(
                "room_admission_owner_root_mismatch",
                "authorization expected root contradicts the group creator root anchor",
            ));
        }
        Some(input.owner_authority_anchor.owner_root_public_key.as_str())
    } else {
        input.expected_root_public_key.as_deref()
    };
    verify_room_admission_membership_signer_chain(
        &mut runtime,
        &input.authorization.authorizing_owner_user_id,
        &input.authorization.authorizing_owner_device_id,
        &input.authorization.authorizing_device_public_key,
        &input.signer_certificate_chain,
        explicit_authorization_root,
        &input.authorization.authorized_at,
        &input.revoked_certificates,
        &input.revoked_device_ids,
    )?;
    let signature = decode_b64url("signature", &input.signature)?;
    let device_public_key = decode_b64url(
        "authorizingDevicePublicKey",
        &input.authorization.authorizing_device_public_key,
    )?;
    suite_provider()?
        .verify(
            &SignaturePublicKey::new(device_public_key),
            &signature,
            &canonical_bytes,
        )
        .map_err(|_| crypto_error())?;

    Ok(VerifyRoomAdmissionAuthorizationOutput {
        verified: true,
        canonical_hash: encode_b64url(canonical_hash.as_slice()),
    })
}

fn verify_room_admission_authorization_impl(
    input: VerifyRoomAdmissionAuthorizationInput,
) -> Result<VerifyRoomAdmissionAuthorizationOutput, ApiError> {
    if input.expected_root_public_key.is_some() {
        verify_room_admission_authorization_with_runtime(input, None)
    } else {
        with_runtime_mut(|runtime| {
            let mut candidate = runtime.fork_for_staged_decrypt(true)?;
            let output =
                verify_room_admission_authorization_with_runtime(input, Some(&mut candidate))?;
            *runtime = candidate;
            Ok(output)
        })
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoomAdmissionAuthorizationEvidenceV1 {
    authorization_id: String,
    authorization: RoomAdmissionAuthorizationV1,
    canonical_bytes: String,
    canonical_hash: String,
    signature: String,
    signer_certificate_chain: Vec<SignedRootDelegationCertificateV1>,
    owner_authority_chain: Vec<RoomAdmissionOwnerAuthorityChainEntryV1>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoomAdmissionAuthorizationVerificationContextV1 {
    owner_authority_anchor: RoomAdmissionOwnerAuthorityAnchorV1,
    expected_owner_authority_head: ExpectedRoomAdmissionOwnerAuthorityHeadV1,
    #[serde(default)]
    revoked_certificates: Vec<RevokedCertificateV1>,
    #[serde(default)]
    revoked_device_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoomMlsCommitAuthenticatedDataV1 {
    protocol: String,
    server_profile_id: String,
    room_id: String,
    mls_group_id: String,
    group_sequence: u64,
    epoch: u64,
    event_kind: String,
    sender_user_id: String,
    sender_device_id: String,
    client_event_id: String,
    created_at: String,
}

impl RoomMlsCommitAuthenticatedDataV1 {
    fn validate(
        &self,
        server_profile_id: &str,
        room_id: &str,
        mls_group_id: &str,
    ) -> Result<(), ApiError> {
        if self.protocol != AAD_PROTOCOL
            || self.event_kind != "mls_commit"
            || self.server_profile_id != server_profile_id
            || self.room_id != room_id
            || self.mls_group_id != mls_group_id
        {
            return Err(ApiError::new(
                "room_mls_authenticated_data_scope_mismatch",
                "room MLS commit authenticated data does not match the local group scope",
            ));
        }
        if self.group_sequence == 0 {
            return Err(ApiError::invalid(
                "authenticatedData.groupSequence",
                "sequence must be positive",
            ));
        }
        validate_required_string("authenticatedData.senderUserId", &self.sender_user_id)
            .map_err(ApiError::from)?;
        validate_required_string("authenticatedData.senderDeviceId", &self.sender_device_id)
            .map_err(ApiError::from)?;
        validate_required_string("authenticatedData.clientEventId", &self.client_event_id)
            .map_err(ApiError::from)?;
        validate_required_string("authenticatedData.createdAt", &self.created_at)
            .map_err(ApiError::from)?;
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoomAdmissionMlsCommitAuthenticatedDataV1 {
    protocol: String,
    server_profile_id: String,
    room_id: String,
    mls_group_id: String,
    group_sequence: u64,
    epoch: u64,
    event_kind: String,
    sender_user_id: String,
    sender_device_id: String,
    client_event_id: String,
    admission_authorization_id: String,
    admission_authorization_hash: String,
    created_at: String,
}

impl RoomAdmissionMlsCommitAuthenticatedDataV1 {
    fn validate(
        &self,
        server_profile_id: &str,
        room_id: &str,
        mls_group_id: &str,
    ) -> Result<(), ApiError> {
        if self.protocol != AAD_PROTOCOL
            || self.event_kind != "mls_commit"
            || self.server_profile_id != server_profile_id
            || self.room_id != room_id
            || self.mls_group_id != mls_group_id
        {
            return Err(ApiError::new(
                "room_admission_authenticated_data_scope_mismatch",
                "room admission authenticated data does not match the local group scope",
            ));
        }
        if self.group_sequence == 0 {
            return Err(ApiError::invalid(
                "authenticatedData.groupSequence",
                "sequence must be positive",
            ));
        }
        validate_required_string("authenticatedData.senderUserId", &self.sender_user_id)
            .map_err(ApiError::from)?;
        validate_required_string("authenticatedData.senderDeviceId", &self.sender_device_id)
            .map_err(ApiError::from)?;
        validate_required_string("authenticatedData.clientEventId", &self.client_event_id)
            .map_err(ApiError::from)?;
        validate_required_string(
            "authenticatedData.admissionAuthorizationId",
            &self.admission_authorization_id,
        )
        .map_err(ApiError::from)?;
        let authorization_hash = decode_b64url(
            "authenticatedData.admissionAuthorizationHash",
            &self.admission_authorization_hash,
        )?;
        if authorization_hash.len() != 32 {
            return Err(ApiError::invalid(
                "authenticatedData.admissionAuthorizationHash",
                "unexpected byte length",
            ));
        }
        validate_required_string("authenticatedData.createdAt", &self.created_at)
            .map_err(ApiError::from)?;
        Ok(())
    }
}

enum ParsedRoomMlsCommitAuthenticatedDataV1 {
    Base(RoomMlsCommitAuthenticatedDataV1),
    Admission(RoomAdmissionMlsCommitAuthenticatedDataV1),
}

fn parse_room_mls_commit_authenticated_data(
    authenticated_data: &[u8],
    server_profile_id: &str,
    room_id: &str,
    mls_group_id: &str,
) -> Result<ParsedRoomMlsCommitAuthenticatedDataV1, ApiError> {
    let value: serde_json::Value = serde_json::from_slice(authenticated_data)
        .map_err(|_| ApiError::invalid("authenticatedData", "expected canonical JSON"))?;
    let object = value
        .as_object()
        .ok_or_else(|| ApiError::invalid("authenticatedData", "expected JSON object"))?;
    let has_admission_id = object.contains_key("admissionAuthorizationId");
    let has_admission_hash = object.contains_key("admissionAuthorizationHash");
    if has_admission_id != has_admission_hash {
        return Err(ApiError::invalid(
            "authenticatedData",
            "admission authorization id and hash must appear together",
        ));
    }
    if has_admission_id {
        let aad: RoomAdmissionMlsCommitAuthenticatedDataV1 =
            serde_json::from_value(value).map_err(|_| {
                ApiError::invalid(
                    "authenticatedData",
                    "invalid room admission authenticated data fields",
                )
            })?;
        aad.validate(server_profile_id, room_id, mls_group_id)?;
        if canonical_protocol_bytes(&aad).map_err(ApiError::from)? != authenticated_data {
            return Err(ApiError::invalid(
                "authenticatedData",
                "room admission authenticated data must use canonical bytes",
            ));
        }
        Ok(ParsedRoomMlsCommitAuthenticatedDataV1::Admission(aad))
    } else {
        let aad: RoomMlsCommitAuthenticatedDataV1 =
            serde_json::from_value(value).map_err(|_| {
                ApiError::invalid(
                    "authenticatedData",
                    "invalid room MLS commit authenticated data fields",
                )
            })?;
        aad.validate(server_profile_id, room_id, mls_group_id)?;
        if canonical_protocol_bytes(&aad).map_err(ApiError::from)? != authenticated_data {
            return Err(ApiError::invalid(
                "authenticatedData",
                "room MLS commit authenticated data must use canonical bytes",
            ));
        }
        Ok(ParsedRoomMlsCommitAuthenticatedDataV1::Base(aad))
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UserRootPinInput {
    user_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PinUserRootInput {
    user_id: String,
    root_public_key: String,
    root_generation: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PinnedUserRootOutput {
    user_id: String,
    root_public_key: String,
    root_generation: u32,
    pinned_at: String,
    updated_at: String,
}

fn pinned_user_root_output(record: TrustedUserRootRecordV1) -> PinnedUserRootOutput {
    PinnedUserRootOutput {
        user_id: record.user_id,
        root_public_key: encode_b64url(&record.root_public_key),
        root_generation: record.root_generation,
        pinned_at: record.pinned_at,
        updated_at: record.updated_at,
    }
}

fn get_pinned_user_root_impl(
    input: UserRootPinInput,
) -> Result<Option<PinnedUserRootOutput>, ApiError> {
    validate_required_string("userId", &input.user_id).map_err(ApiError::from)?;
    with_runtime(|runtime| {
        runtime.require_available_pin(&input.user_id)?;
        Ok(runtime
            .trusted_roots
            .get(&input.user_id)
            .cloned()
            .map(pinned_user_root_output))
    })
}

fn pin_user_root_if_absent_impl(input: PinUserRootInput) -> Result<PinnedUserRootOutput, ApiError> {
    let root_public_key =
        root_decode_public_key("rootPublicKey", &input.root_public_key).map_err(ApiError::from)?;
    with_runtime_mut(|runtime| {
        runtime
            .pin_user_root_if_absent(&input.user_id, root_public_key, input.root_generation)
            .map(pinned_user_root_output)
    })
}

fn replace_pinned_user_root_impl(
    input: PinUserRootInput,
) -> Result<PinnedUserRootOutput, ApiError> {
    let root_public_key =
        root_decode_public_key("rootPublicKey", &input.root_public_key).map_err(ApiError::from)?;
    with_runtime_mut(|runtime| {
        runtime
            .replace_pinned_user_root(&input.user_id, root_public_key, input.root_generation)
            .map(pinned_user_root_output)
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApplyVerifiedRootRotationToPinInput {
    user_id: String,
    rotation: RootRotationV1,
    signature: String,
}

fn apply_verified_root_rotation_to_pin_impl(
    input: ApplyVerifiedRootRotationToPinInput,
) -> Result<PinnedUserRootOutput, ApiError> {
    validate_required_string("userId", &input.user_id).map_err(ApiError::from)?;
    with_runtime_mut(|runtime| {
        runtime.require_available_pin(&input.user_id)?;
        let current = runtime
            .trusted_roots
            .get(&input.user_id)
            .cloned()
            .ok_or_else(|| {
                ApiError::new(
                    "root_signing_pinned_root_missing",
                    "pinned user root is missing",
                )
            })?;
        let expected_previous_root_public_key = encode_b64url(&current.root_public_key);
        verify_root_rotation_impl(VerifyRootRotationInput {
            rotation: input.rotation.clone(),
            signature: input.signature,
            expected_previous_root_public_key,
        })?;
        let new_root_public_key = root_decode_public_key(
            "rotation.newRootPublicKey",
            &input.rotation.new_root_public_key,
        )
        .map_err(ApiError::from)?;
        let new_generation = u32::try_from(input.rotation.new_generation).map_err(|_| {
            ApiError::invalid("rotation.newGeneration", "root generation is out of range")
        })?;
        runtime
            .replace_pinned_user_root(&input.user_id, new_root_public_key, new_generation)
            .map(pinned_user_root_output)
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GenerateUserRootIdentityInput {}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GenerateUserRootIdentityOutput {
    root_public_key: String,
    root_secret_key: String,
    ciphersuite: String,
    protocol_version: String,
}

fn generate_user_root_identity_impl(
    _input: GenerateUserRootIdentityInput,
) -> Result<GenerateUserRootIdentityOutput, ApiError> {
    let (secret_key, public_key) = suite_provider()?
        .signature_key_generate()
        .map_err(|_| crypto_error())?;
    let root_secret_key = Zeroizing::new(secret_key.as_ref().to_vec());
    Ok(GenerateUserRootIdentityOutput {
        root_public_key: encode_b64url(public_key.as_ref()),
        root_secret_key: encode_b64url(root_secret_key.as_slice()),
        ciphersuite: SPEAKEASY_MLS_CIPHERSUITE.to_string(),
        protocol_version: MLS_PROTOCOL_VERSION.to_string(),
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RootSignedPayloadOutput<T: Serialize> {
    payload: T,
    signature: String,
    canonical_hash: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RootCanonicalizeOutput {
    canonical_bytes: String,
    canonical_hash: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RootVerifyPayloadOutput {
    verified: bool,
    canonical_hash: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateRootDelegationCertificateInput {
    signing_secret_key: String,
    certificate: RootDelegationCertificateV1,
}

fn create_root_delegation_certificate_impl(
    input: CreateRootDelegationCertificateInput,
) -> Result<RootSignedPayloadOutput<RootDelegationCertificateV1>, ApiError> {
    let canonical_bytes = input
        .certificate
        .canonical_bytes()
        .map_err(ApiError::from)?;
    let signature = sign_root_canonical_bytes(input.signing_secret_key, &canonical_bytes)?;
    Ok(RootSignedPayloadOutput {
        payload: input.certificate,
        signature,
        canonical_hash: encode_b64url(Sha256::digest(&canonical_bytes).as_slice()),
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateRootDelegationCertificateWithStoredRootInput {
    root_holder_device_id: String,
    certificate: RootDelegationCertificateV1,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateRootDelegationCertificateWithStoredRootOutput {
    certificate: SignedRootDelegationCertificateV1,
    canonical_hash: String,
}

fn create_root_delegation_certificate_with_stored_root_impl(
    input: CreateRootDelegationCertificateWithStoredRootInput,
) -> Result<CreateRootDelegationCertificateWithStoredRootOutput, ApiError> {
    with_runtime(|runtime| {
        let root_holder = runtime.device(&input.root_holder_device_id)?;
        let root_secret_key = root_holder.user_root_secret_key.as_ref().ok_or_else(|| {
            ApiError::new(
                "root_signing_root_not_held",
                "device does not hold the user root signing key",
            )
        })?;
        let root_public_key = root_holder.user_root_public_key.as_ref().ok_or_else(|| {
            ApiError::new(
                "root_signing_root_not_held",
                "device does not hold the user root signing key",
            )
        })?;
        if input.certificate.depth != 1 {
            return Err(ApiError::new(
                "root_signing_invalid_depth",
                "stored-root delegation creation only signs depth-1 certificates",
            ));
        }
        if input.certificate.root_public_key != encode_b64url(root_public_key) {
            return Err(ApiError::new(
                "root_signing_wrong_root_public_key",
                "delegation certificate root does not match the stored root",
            ));
        }
        let canonical_bytes = input
            .certificate
            .canonical_bytes()
            .map_err(ApiError::from)?;
        let certificate =
            sign_root_delegation_certificate_with_secret(input.certificate, root_secret_key)?;
        Ok(CreateRootDelegationCertificateWithStoredRootOutput {
            certificate,
            canonical_hash: encode_b64url(Sha256::digest(&canonical_bytes).as_slice()),
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VerifyRootDelegationChainInput {
    payload_signer_device_public_key: String,
    certificate_chain: Vec<SignedRootDelegationCertificateV1>,
    expected_root_public_key: String,
    required_capability: String,
    now: String,
    revoked_certificates: Vec<RevokedCertificateV1>,
    revoked_device_ids: Vec<String>,
    subject_issued_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct VerifyRootDelegationChainOutput {
    verified: bool,
    signer_device_id: String,
    signer_certificate_hash: String,
}

fn verify_root_delegation_chain_impl(
    input: VerifyRootDelegationChainInput,
) -> Result<VerifyRootDelegationChainOutput, ApiError> {
    let verified = crate::verify_root_delegation_chain(VerifyRootDelegationChainInputV1 {
        payload_signer_device_public_key: input.payload_signer_device_public_key,
        certificate_chain: input.certificate_chain,
        expected_root_public_key: input.expected_root_public_key,
        required_capability: input.required_capability,
        now: input.now,
        revoked_certificates: input.revoked_certificates,
        revoked_device_ids: input.revoked_device_ids,
        subject_issued_at: input.subject_issued_at,
    })
    .map_err(ApiError::from)?;
    let VerifyRootDelegationChainOutputV1 {
        verified,
        signer_device_id,
        signer_certificate_hash,
    } = verified;
    Ok(VerifyRootDelegationChainOutput {
        verified,
        signer_device_id,
        signer_certificate_hash,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateRootRevocationInput {
    signing_secret_key: String,
    revocation: RootRevocationV1,
}

fn create_root_revocation_impl(
    input: CreateRootRevocationInput,
) -> Result<RootSignedPayloadOutput<RootRevocationV1>, ApiError> {
    let canonical_bytes = input.revocation.canonical_bytes().map_err(ApiError::from)?;
    let signature = sign_root_canonical_bytes(input.signing_secret_key, &canonical_bytes)?;
    Ok(RootSignedPayloadOutput {
        payload: input.revocation,
        signature,
        canonical_hash: encode_b64url(Sha256::digest(&canonical_bytes).as_slice()),
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateRootRevocationWithDeviceInput {
    signer_device_id: String,
    revocation: RootRevocationV1,
}

fn create_root_revocation_with_device_impl(
    input: CreateRootRevocationWithDeviceInput,
) -> Result<RootSignedPayloadOutput<RootRevocationV1>, ApiError> {
    with_runtime(|runtime| {
        let signer = runtime.device(&input.signer_device_id)?;
        let canonical_bytes = input.revocation.canonical_bytes().map_err(ApiError::from)?;
        let signature = suite_provider()?
            .sign(
                &SignatureSecretKey::new(signer.signature_secret_key.clone()),
                &canonical_bytes,
            )
            .map_err(|_| crypto_error())?;
        Ok(RootSignedPayloadOutput {
            payload: input.revocation,
            signature: encode_b64url(&signature),
            canonical_hash: encode_b64url(Sha256::digest(&canonical_bytes).as_slice()),
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VerifyRootRevocationInput {
    revocation: RootRevocationV1,
    signature: String,
    signer_public_key: String,
}

fn verify_root_revocation_impl(
    input: VerifyRootRevocationInput,
) -> Result<RootVerifyPayloadOutput, ApiError> {
    let canonical_bytes = input.revocation.canonical_bytes().map_err(ApiError::from)?;
    verify_root_canonical_signature(&input.signer_public_key, &input.signature, &canonical_bytes)?;
    Ok(RootVerifyPayloadOutput {
        verified: true,
        canonical_hash: encode_b64url(Sha256::digest(&canonical_bytes).as_slice()),
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateRootRotationInput {
    signing_secret_key: String,
    rotation: RootRotationV1,
}

fn create_root_rotation_impl(
    input: CreateRootRotationInput,
) -> Result<RootSignedPayloadOutput<RootRotationV1>, ApiError> {
    let canonical_bytes = input.rotation.canonical_bytes().map_err(ApiError::from)?;
    let signature = sign_root_canonical_bytes(input.signing_secret_key, &canonical_bytes)?;
    Ok(RootSignedPayloadOutput {
        payload: input.rotation,
        signature,
        canonical_hash: encode_b64url(Sha256::digest(&canonical_bytes).as_slice()),
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VerifyRootRotationInput {
    rotation: RootRotationV1,
    signature: String,
    expected_previous_root_public_key: String,
}

fn verify_root_rotation_impl(
    input: VerifyRootRotationInput,
) -> Result<RootVerifyPayloadOutput, ApiError> {
    root_decode_public_key(
        "expectedPreviousRootPublicKey",
        &input.expected_previous_root_public_key,
    )
    .map_err(ApiError::from)?;
    if input.rotation.previous_root_public_key != input.expected_previous_root_public_key {
        return Err(ApiError::new(
            "root_signing_rotation_previous_root_mismatch",
            "rotation previousRootPublicKey does not match the expected previous root",
        ));
    }
    let canonical_bytes = input.rotation.canonical_bytes().map_err(ApiError::from)?;
    verify_root_canonical_signature(
        &input.rotation.previous_root_public_key,
        &input.signature,
        &canonical_bytes,
    )?;
    Ok(RootVerifyPayloadOutput {
        verified: true,
        canonical_hash: encode_b64url(Sha256::digest(&canonical_bytes).as_slice()),
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CanonicalizeRootDelegationCertificateInput {
    certificate: RootDelegationCertificateV1,
}

fn canonicalize_root_delegation_certificate_impl(
    input: CanonicalizeRootDelegationCertificateInput,
) -> Result<RootCanonicalizeOutput, ApiError> {
    root_canonicalize_output(
        input
            .certificate
            .canonical_bytes()
            .map_err(ApiError::from)?,
    )
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CanonicalizeRootRevocationInput {
    revocation: RootRevocationV1,
}

fn canonicalize_root_revocation_impl(
    input: CanonicalizeRootRevocationInput,
) -> Result<RootCanonicalizeOutput, ApiError> {
    root_canonicalize_output(input.revocation.canonical_bytes().map_err(ApiError::from)?)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CanonicalizeRootRotationInput {
    rotation: RootRotationV1,
}

fn canonicalize_root_rotation_impl(
    input: CanonicalizeRootRotationInput,
) -> Result<RootCanonicalizeOutput, ApiError> {
    root_canonicalize_output(input.rotation.canonical_bytes().map_err(ApiError::from)?)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GenerateRootRecoveryPhraseInput {}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GenerateRootRecoveryPhraseOutput {
    recovery_phrase: String,
}

fn generate_root_recovery_phrase_impl(
    _input: GenerateRootRecoveryPhraseInput,
) -> Result<GenerateRootRecoveryPhraseOutput, ApiError> {
    let entropy = random_bytes(16)?;
    let mnemonic = bip39::Mnemonic::from_entropy(&entropy).map_err(|_| {
        ApiError::new(
            "root_escrow_phrase_failed",
            "BIP39 phrase generation failed",
        )
    })?;
    Ok(GenerateRootRecoveryPhraseOutput {
        recovery_phrase: mnemonic.to_string(),
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SealRootEscrowInput {
    recovery_phrase: String,
    root_public_key: String,
    root_secret_key: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SealRootEscrowOutput {
    sealed_escrow: RootEscrowEnvelopeV1,
}

fn seal_root_escrow_impl(mut input: SealRootEscrowInput) -> Result<SealRootEscrowOutput, ApiError> {
    let normalized_phrase = Zeroizing::new(
        normalize_root_recovery_phrase(&input.recovery_phrase).map_err(ApiError::from)?,
    );
    input.recovery_phrase.zeroize();
    root_decode_public_key("rootPublicKey", &input.root_public_key).map_err(ApiError::from)?;
    root_decode_secret_key("rootSecretKey", &input.root_secret_key).map_err(ApiError::from)?;
    let salt = random_bytes(ROOT_ESCROW_SALT_LEN)?;
    let nonce = random_bytes(ROOT_ESCROW_NONCE_LEN)?;
    let kek = derive_root_escrow_kek(normalized_phrase.as_str(), &salt).map_err(ApiError::from)?;
    let mut record = RootKeyRecordV1 {
        kind: ROOT_KEY_RECORD_KIND.to_string(),
        root_public_key: input.root_public_key,
        root_secret_key: input.root_secret_key,
    };
    let plaintext = encode_root_key_record(&record).map_err(ApiError::from)?;
    record.root_secret_key.zeroize();
    let ciphertext = root_escrow_aead_seal(kek.as_bytes(), &nonce, plaintext.as_slice())
        .map_err(ApiError::from)?;
    let sealed_escrow = RootEscrowEnvelopeV1 {
        kind: ROOT_ESCROW_KIND.to_string(),
        kdf_profile: ROOT_ESCROW_KDF_PROFILE.to_string(),
        salt: encode_b64url(&salt),
        nonce: encode_b64url(&nonce),
        ciphertext: encode_b64url(&ciphertext),
    };
    Ok(SealRootEscrowOutput { sealed_escrow })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SealRootEscrowWithStoredRootInput {
    root_holder_device_id: String,
    recovery_phrase: String,
}

fn seal_root_escrow_with_stored_root_impl(
    input: SealRootEscrowWithStoredRootInput,
) -> Result<SealRootEscrowOutput, ApiError> {
    let (root_public_key, root_secret_key) = with_runtime(|runtime| {
        let root_holder = runtime.device(&input.root_holder_device_id)?;
        let root_secret_key = root_holder.user_root_secret_key.as_ref().ok_or_else(|| {
            ApiError::new(
                "root_signing_root_not_held",
                "root holder device does not hold the user root signing key",
            )
        })?;
        let root_public_key = root_holder.user_root_public_key.as_ref().ok_or_else(|| {
            ApiError::new(
                "root_signing_root_not_held",
                "root holder device does not hold the user root public key",
            )
        })?;
        Ok((
            encode_b64url(root_public_key),
            encode_b64url(root_secret_key),
        ))
    })?;
    seal_root_escrow_impl(SealRootEscrowInput {
        recovery_phrase: input.recovery_phrase,
        root_public_key,
        root_secret_key,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RootEscrowEnrollmentRequestV1 {
    user_id: String,
    server_profile_id: String,
    root_generation: u64,
    enrolling_device_id: String,
    envelope_canonical_hash: String,
    enrolled_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateRootEscrowEnrollmentInput {
    signing_secret_key: String,
    enrollment: RootEscrowEnrollmentV1,
}

fn create_root_escrow_enrollment_impl(
    input: CreateRootEscrowEnrollmentInput,
) -> Result<RootSignedPayloadOutput<RootEscrowEnrollmentV1>, ApiError> {
    let canonical_bytes = input.enrollment.canonical_bytes().map_err(ApiError::from)?;
    let signature = sign_root_canonical_bytes(input.signing_secret_key, &canonical_bytes)?;
    Ok(RootSignedPayloadOutput {
        payload: input.enrollment,
        signature,
        canonical_hash: encode_b64url(Sha256::digest(&canonical_bytes).as_slice()),
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateRootEscrowEnrollmentWithStoredRootInput {
    root_holder_device_id: String,
    enrollment: RootEscrowEnrollmentRequestV1,
}

fn create_root_escrow_enrollment_with_stored_root_impl(
    input: CreateRootEscrowEnrollmentWithStoredRootInput,
) -> Result<RootSignedPayloadOutput<RootEscrowEnrollmentV1>, ApiError> {
    with_runtime(|runtime| {
        let root_holder = runtime.device(&input.root_holder_device_id)?;
        let root_secret_key = root_holder.user_root_secret_key.as_ref().ok_or_else(|| {
            ApiError::new(
                "root_signing_root_not_held",
                "root holder device does not hold the user root signing key",
            )
        })?;
        let root_public_key = root_holder.user_root_public_key.as_ref().ok_or_else(|| {
            ApiError::new(
                "root_signing_root_not_held",
                "root holder device does not hold the user root public key",
            )
        })?;
        let request = &input.enrollment;
        let enrollment = RootEscrowEnrollmentV1 {
            protocol: AAD_PROTOCOL.to_string(),
            enrollment_kind: ROOT_ESCROW_ENROLLMENT_KIND.to_string(),
            user_id: request.user_id.clone(),
            server_profile_id: request.server_profile_id.clone(),
            root_generation: request.root_generation,
            root_public_key: encode_b64url(root_public_key),
            enrolling_device_id: request.enrolling_device_id.clone(),
            envelope_canonical_hash: request.envelope_canonical_hash.clone(),
            enrolled_at: request.enrolled_at.clone(),
        };
        let canonical_bytes = enrollment.canonical_bytes().map_err(ApiError::from)?;
        let signature = suite_provider()?
            .sign(
                &SignatureSecretKey::new(root_secret_key.clone()),
                &canonical_bytes,
            )
            .map_err(|_| crypto_error())?;
        Ok(RootSignedPayloadOutput {
            payload: enrollment,
            signature: encode_b64url(&signature),
            canonical_hash: encode_b64url(Sha256::digest(&canonical_bytes).as_slice()),
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VerifyRootEscrowEnrollmentInput {
    enrollment: RootEscrowEnrollmentV1,
    signature: String,
    root_public_key: String,
}

fn verify_root_escrow_enrollment_impl(
    input: VerifyRootEscrowEnrollmentInput,
) -> Result<RootVerifyPayloadOutput, ApiError> {
    root_decode_public_key("rootPublicKey", &input.root_public_key).map_err(ApiError::from)?;
    if input.enrollment.root_public_key != input.root_public_key {
        return Err(ApiError::new(
            "root_signing_escrow_enrollment_root_mismatch",
            "escrow enrollment rootPublicKey does not match the expected active root",
        ));
    }
    let canonical_bytes = input.enrollment.canonical_bytes().map_err(ApiError::from)?;
    verify_root_canonical_signature(&input.root_public_key, &input.signature, &canonical_bytes)?;
    Ok(RootVerifyPayloadOutput {
        verified: true,
        canonical_hash: encode_b64url(Sha256::digest(&canonical_bytes).as_slice()),
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CanonicalizeRootEscrowEnvelopeInput {
    envelope: RootEscrowEnvelopeV1,
}

fn canonicalize_root_escrow_envelope_impl(
    input: CanonicalizeRootEscrowEnvelopeInput,
) -> Result<RootCanonicalizeOutput, ApiError> {
    let canonical_hash =
        root_escrow_envelope_canonical_hash(&input.envelope).map_err(ApiError::from)?;
    let canonical_bytes = canonical_protocol_bytes(&input.envelope).map_err(|error| {
        ApiError::new(
            "root_signing_serialization_failed",
            format!("root signing payload serialization failed: {error}"),
        )
    })?;
    Ok(RootCanonicalizeOutput {
        canonical_hash,
        canonical_bytes: encode_b64url(&canonical_bytes),
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenRootEscrowInput {
    recovery_phrase: String,
    sealed_escrow: RootEscrowEnvelopeV1,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenRootEscrowOutput {
    root_public_key: String,
    root_secret_key: String,
}

fn open_root_escrow_impl(mut input: OpenRootEscrowInput) -> Result<OpenRootEscrowOutput, ApiError> {
    let normalized_phrase = Zeroizing::new(
        normalize_root_recovery_phrase(&input.recovery_phrase).map_err(ApiError::from)?,
    );
    input.recovery_phrase.zeroize();
    validate_root_escrow_envelope_shape(&input.sealed_escrow).map_err(ApiError::from)?;
    let salt = decode_root_escrow_salt(&input.sealed_escrow.salt).map_err(ApiError::from)?;
    let nonce = decode_root_escrow_nonce(&input.sealed_escrow.nonce).map_err(ApiError::from)?;
    let ciphertext =
        decode_root_escrow_ciphertext(&input.sealed_escrow.ciphertext).map_err(ApiError::from)?;
    let kek = derive_root_escrow_kek(normalized_phrase.as_str(), &salt).map_err(ApiError::from)?;
    let plaintext =
        root_escrow_aead_open(kek.as_bytes(), &nonce, &ciphertext).map_err(ApiError::from)?;
    let record = decode_root_key_record(plaintext.as_slice()).map_err(ApiError::from)?;
    Ok(OpenRootEscrowOutput {
        root_public_key: record.root_public_key,
        root_secret_key: record.root_secret_key,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WebclientMasterKeyEnvelopeV1 {
    kind: String,
    kdf_profile: String,
    salt: String,
    nonce: String,
    ciphertext: String,
}

fn webclient_master_key_argon2id() -> opaque_ke::argon2::Argon2<'static> {
    let params = opaque_ke::argon2::Params::new(
        WEBCLIENT_MASTER_KEY_ARGON2_MEMORY_COST_KIB,
        WEBCLIENT_MASTER_KEY_ARGON2_TIME_COST,
        WEBCLIENT_MASTER_KEY_ARGON2_PARALLELISM,
        Some(WEBCLIENT_MASTER_KEY_KEK_LEN),
    )
    .expect("fixed webclient master key Argon2id KDF parameters must be valid");
    opaque_ke::argon2::Argon2::new(
        opaque_ke::argon2::Algorithm::Argon2id,
        opaque_ke::argon2::Version::V0x13,
        params,
    )
}

fn derive_webclient_master_key_kek(
    secret: &str,
    salt: &[u8],
) -> Result<Zeroizing<[u8; WEBCLIENT_MASTER_KEY_KEK_LEN]>, ApiError> {
    if salt.len() != ROOT_ESCROW_SALT_LEN {
        return Err(ApiError::invalid("salt", "unexpected byte length"));
    }
    let mut argon_output = Zeroizing::new([0u8; WEBCLIENT_MASTER_KEY_KEK_LEN]);
    webclient_master_key_argon2id()
        .hash_password_into(secret.as_bytes(), salt, argon_output.as_mut_slice())
        .map_err(|_| {
            ApiError::new(
                "webclient_master_key_kdf_failed",
                "webclient master key Argon2id KDF failed",
            )
        })?;
    let hkdf = hkdf::Hkdf::<sha2::Sha256>::new(Some(salt), argon_output.as_slice());
    let mut kek = Zeroizing::new([0u8; WEBCLIENT_MASTER_KEY_KEK_LEN]);
    hkdf.expand(WEBCLIENT_MASTER_KEY_HKDF_INFO, kek.as_mut_slice())
        .map_err(|_| {
            ApiError::new(
                "webclient_master_key_kdf_failed",
                "webclient master key HKDF failed",
            )
        })?;
    Ok(kek)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SealWebclientMasterKeyInput {
    secret: String,
    master_key_b64: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SealWebclientMasterKeyOutput {
    sealed_master_key: WebclientMasterKeyEnvelopeV1,
}

fn seal_webclient_master_key_impl(
    mut input: SealWebclientMasterKeyInput,
) -> Result<SealWebclientMasterKeyOutput, ApiError> {
    let secret = Zeroizing::new(std::mem::take(&mut input.secret));
    if secret.trim().is_empty() {
        return Err(ApiError::invalid("secret", "must not be empty"));
    }
    let master_key = Zeroizing::new(decode_b64url("masterKeyB64", &input.master_key_b64)?);
    input.master_key_b64.zeroize();
    if master_key.len() != STORAGE_KEY_BYTES {
        return Err(ApiError::invalid("masterKeyB64", "unexpected byte length"));
    }
    let salt = random_bytes(ROOT_ESCROW_SALT_LEN)?;
    let nonce = random_bytes(ROOT_ESCROW_NONCE_LEN)?;
    let kek = derive_webclient_master_key_kek(secret.as_str(), &salt)?;
    let ciphertext = root_escrow_aead_seal(kek.as_slice(), &nonce, master_key.as_slice())
        .map_err(ApiError::from)?;
    Ok(SealWebclientMasterKeyOutput {
        sealed_master_key: WebclientMasterKeyEnvelopeV1 {
            kind: WEBCLIENT_MASTER_KEY_KIND.to_string(),
            kdf_profile: WEBCLIENT_MASTER_KEY_KDF_PROFILE.to_string(),
            salt: encode_b64url(&salt),
            nonce: encode_b64url(&nonce),
            ciphertext: encode_b64url(&ciphertext),
        },
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenWebclientMasterKeyInput {
    secret: String,
    sealed_master_key: WebclientMasterKeyEnvelopeV1,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenWebclientMasterKeyOutput {
    master_key_b64: String,
}

fn open_webclient_master_key_impl(
    mut input: OpenWebclientMasterKeyInput,
) -> Result<OpenWebclientMasterKeyOutput, ApiError> {
    let secret = Zeroizing::new(std::mem::take(&mut input.secret));
    if secret.trim().is_empty() {
        return Err(ApiError::invalid("secret", "must not be empty"));
    }
    let envelope = &input.sealed_master_key;
    if envelope.kind != WEBCLIENT_MASTER_KEY_KIND {
        return Err(ApiError::new(
            "webclient_master_key_invalid_envelope",
            "unexpected webclient master key envelope kind",
        ));
    }
    if envelope.kdf_profile != WEBCLIENT_MASTER_KEY_KDF_PROFILE {
        return Err(ApiError::new(
            "webclient_master_key_kdf_profile_mismatch",
            "webclient master key envelope KDF profile is not supported",
        ));
    }
    let salt = decode_b64url("salt", &envelope.salt)?;
    if salt.len() != ROOT_ESCROW_SALT_LEN {
        return Err(ApiError::invalid("salt", "unexpected byte length"));
    }
    let nonce = decode_b64url("nonce", &envelope.nonce)?;
    if nonce.len() != ROOT_ESCROW_NONCE_LEN {
        return Err(ApiError::invalid("nonce", "unexpected byte length"));
    }
    let ciphertext = decode_b64url("ciphertext", &envelope.ciphertext)?;
    if ciphertext.is_empty() {
        return Err(ApiError::invalid("ciphertext", "must not be empty"));
    }
    let kek = derive_webclient_master_key_kek(secret.as_str(), &salt)?;
    let plaintext = root_escrow_aead_open(kek.as_slice(), &nonce, &ciphertext).map_err(|_| {
        ApiError::new(
            "webclient_master_key_open_failed",
            "webclient master key unseal failed",
        )
    })?;
    if plaintext.len() != STORAGE_KEY_BYTES {
        return Err(ApiError::new(
            "webclient_master_key_invalid_envelope",
            "unsealed webclient master key has unexpected length",
        ));
    }
    Ok(OpenWebclientMasterKeyOutput {
        master_key_b64: encode_b64url(plaintext.as_slice()),
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryActiveRootSnapshotInput {
    generation: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryUserIdentityDeviceStateInput {
    active_user_identity_root: RecoveryActiveRootSnapshotInput,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryBackupContentsInput {
    user_identity_device_state: RecoveryUserIdentityDeviceStateInput,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryBackupPlaintextInput {
    contents: RecoveryBackupContentsInput,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RestoreReplacementDevicePreserveInput {
    server_profile_id: String,
    user_id: String,
    device_label: String,
    identity_key_mode: String,
    rotation_access_behavior: String,
    backup_plaintext: RecoveryBackupPlaintextInput,
    recovery_phrase: String,
    sealed_root_escrow: RootEscrowEnvelopeV1,
    certificate_issued_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RestoreReplacementDeviceRotateInput {
    certificate_issued_at: String,
    server_profile_id: String,
    user_id: String,
    device_label: String,
    identity_key_mode: String,
    rotation_access_behavior: String,
    backup_plaintext: RecoveryBackupPlaintextInput,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
enum RestoreReplacementDeviceInput {
    Preserve(RestoreReplacementDevicePreserveInput),
    Rotate(RestoreReplacementDeviceRotateInput),
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RestoreReplacementDeviceOutput {
    device_id: String,
    user_id: String,
    credential: ApiDeviceCredentialV1,
    device_public_key: String,
    hpke_public_key: String,
    user_root_public_key: String,
    root_delegation_certificate: SignedRootDelegationCertificateV1,
    ciphersuite: String,
    protocol_version: String,
    recovery_identity_key_mode: String,
    recovery_rotation_access_behavior: String,
    requires_history_readd: bool,
    requires_post_recovery_rekey: bool,
}

fn validate_recovery_rotation_access_behavior(
    rotation_access_behavior: &str,
) -> Result<(), ApiError> {
    if rotation_access_behavior != "restore_then_rekey"
        && rotation_access_behavior != "require_readd"
    {
        return Err(ApiError::new(
            "invalid_request",
            "rotationAccessBehavior is not supported",
        ));
    }
    Ok(())
}

fn recovery_root_generation(
    backup_plaintext: &RecoveryBackupPlaintextInput,
) -> Result<u32, ApiError> {
    let generation = backup_plaintext
        .contents
        .user_identity_device_state
        .active_user_identity_root
        .generation;
    if generation < 1 {
        return Err(ApiError::invalid(
            "backupPlaintext.contents.userIdentityDeviceState.activeUserIdentityRoot.generation",
            "generation must be at least 1",
        ));
    }
    Ok(generation)
}

fn restore_output(
    created: CreateDeviceOutput,
    identity_key_mode: String,
    rotation_access_behavior: String,
) -> RestoreReplacementDeviceOutput {
    RestoreReplacementDeviceOutput {
        device_id: created.device_id,
        user_id: created.user_id,
        credential: created.credential,
        device_public_key: created.device_public_key,
        hpke_public_key: created.hpke_public_key,
        user_root_public_key: created.user_root_public_key,
        root_delegation_certificate: created.root_delegation_certificate,
        ciphersuite: created.ciphersuite,
        protocol_version: created.protocol_version,
        requires_history_readd: identity_key_mode == "rotate_user_key"
            && rotation_access_behavior == "require_readd",
        requires_post_recovery_rekey: rotation_access_behavior == "restore_then_rekey",
        recovery_identity_key_mode: identity_key_mode,
        recovery_rotation_access_behavior: rotation_access_behavior,
    }
}

fn restore_replacement_device_impl(
    input: RestoreReplacementDeviceInput,
) -> Result<RestoreReplacementDeviceOutput, ApiError> {
    match input {
        RestoreReplacementDeviceInput::Preserve(input) => {
            if input.identity_key_mode != "preserve_user_key" {
                return Err(ApiError::new(
                    "invalid_request",
                    "preserve-mode root escrow input requires identityKeyMode preserve_user_key",
                ));
            }
            validate_recovery_rotation_access_behavior(&input.rotation_access_behavior)?;
            let root_generation = recovery_root_generation(&input.backup_plaintext)?;
            let opened = open_root_escrow_impl(OpenRootEscrowInput {
                recovery_phrase: input.recovery_phrase,
                sealed_escrow: input.sealed_root_escrow,
            })?;
            let root_public_key = root_decode_public_key("rootPublicKey", &opened.root_public_key)
                .map_err(ApiError::from)?;
            let root_secret_key = root_decode_secret_key("rootSecretKey", &opened.root_secret_key)
                .map_err(ApiError::from)?;
            with_runtime_mut(|runtime| {
                let created = create_restored_root_holder_device(
                    runtime,
                    input.server_profile_id,
                    input.user_id,
                    input.device_label,
                    root_generation,
                    root_public_key,
                    root_secret_key.to_vec(),
                    input.certificate_issued_at.clone(),
                    input.certificate_issued_at,
                )?;
                Ok(restore_output(
                    created,
                    "preserve_user_key".to_string(),
                    input.rotation_access_behavior,
                ))
            })
        }
        RestoreReplacementDeviceInput::Rotate(input) => {
            if input.identity_key_mode != "rotate_user_key" {
                return Err(ApiError::new(
                    "invalid_request",
                    "rotate-mode recovery input requires identityKeyMode rotate_user_key",
                ));
            }
            validate_recovery_rotation_access_behavior(&input.rotation_access_behavior)?;
            let recovered_generation = recovery_root_generation(&input.backup_plaintext)?;
            let created = create_device_impl(CreateDeviceInput {
                server_profile_id: input.server_profile_id,
                user_id: input.user_id,
                device_label: input.device_label,
                user_identity_generation: recovered_generation + 1,
                certificate_issued_at: input.certificate_issued_at,
            })?;
            Ok(restore_output(
                created,
                "rotate_user_key".to_string(),
                input.rotation_access_behavior,
            ))
        }
    }
}

fn sign_root_canonical_bytes(
    mut signing_secret_key: String,
    canonical_bytes: &[u8],
) -> Result<String, ApiError> {
    let secret_key =
        root_decode_secret_key("signingSecretKey", &signing_secret_key).map_err(ApiError::from)?;
    signing_secret_key.zeroize();
    let signature = suite_provider()?
        .sign(
            &SignatureSecretKey::new(secret_key.as_slice().to_vec()),
            canonical_bytes,
        )
        .map_err(|_| crypto_error())?;
    Ok(encode_b64url(&signature))
}

fn verify_root_canonical_signature(
    signer_public_key: &str,
    signature: &str,
    canonical_bytes: &[u8],
) -> Result<(), ApiError> {
    let public_key =
        root_decode_public_key("signerPublicKey", signer_public_key).map_err(ApiError::from)?;
    let signature = root_decode_signature("signature", signature).map_err(ApiError::from)?;
    suite_provider()?
        .verify(
            &SignaturePublicKey::new(public_key),
            &signature,
            canonical_bytes,
        )
        .map_err(|_| {
            ApiError::new(
                "root_signing_signature_invalid",
                "root signed payload signature is invalid",
            )
        })
}

fn root_canonicalize_output(canonical_bytes: Vec<u8>) -> Result<RootCanonicalizeOutput, ApiError> {
    Ok(RootCanonicalizeOutput {
        canonical_hash: encode_b64url(Sha256::digest(&canonical_bytes).as_slice()),
        canonical_bytes: encode_b64url(&canonical_bytes),
    })
}



































#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeleteGroupStateInput {
    device_id: String,
    mls_group_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeleteGroupStateOutput {
    mls_group_id: String,
    deleted: bool,
}

fn delete_group_state_impl(
    input: DeleteGroupStateInput,
) -> Result<DeleteGroupStateOutput, ApiError> {
    with_runtime_mut(|runtime| {
        let device = runtime.device(&input.device_id)?.clone();
        let mls_group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
        let storage_deleted = device.mls_storage.delete_group(&mls_group_id)?;
        let room_deleted =
            runtime.remove_room_conversation_group(&input.device_id, &mls_group_id)?;
        Ok(DeleteGroupStateOutput {
            mls_group_id: input.mls_group_id,
            deleted: storage_deleted || room_deleted,
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RetireRoomConversationMlsStateForMembershipLossInput {
    device_id: String,
    room_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RetireRoomConversationMlsStateForMembershipLossOutput {
    device_id: String,
    room_id: String,
    retired_group_count: usize,
    retired_mls_group_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DetachRoomConversationMlsStateOutput {
    device_id: String,
    room_id: String,
    detached_group_count: usize,
    detached_state_ids: Vec<String>,
    detached_mls_group_ids: Vec<String>,
    dangling_mls_group_ids: Vec<String>,
}

fn detach_room_conversation_mls_state_impl(input: RetireRoomConversationMlsStateForMembershipLossInput) -> Result<DetachRoomConversationMlsStateOutput, ApiError> {
    with_runtime_mut(|runtime| {
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        let device = runtime.device(&input.device_id)?.clone();
        let groups = device.room_conversation_groups.iter().filter(|group| group.room_id == input.room_id).cloned().collect::<Vec<_>>();
        let mut detached_state_ids = Vec::new();
        let mut detached_mls_group_ids = Vec::new();
        let mut dangling_mls_group_ids = Vec::new();
        for group in groups {
            let group_id = group.mls_group_id.clone();
            if let Some((target_group, target_epochs)) = device.mls_storage.snapshot_group(&group_id)? {
                let id = random_uuid_v4()?;
                runtime.insert_detached_state(DetachedRoomConversationMlsStateV1 { detached_state_id: id.clone(), device_id: input.device_id.clone(), group, target_group, target_epochs });
                detached_state_ids.push(id);
                detached_mls_group_ids.push(encode_b64url(&group_id));
            } else {
                dangling_mls_group_ids.push(encode_b64url(&group_id));
            }
            device.mls_storage.delete_group(&group_id)?;
            runtime.remove_room_conversation_group(&input.device_id, &group_id)?;
        }
        Ok(DetachRoomConversationMlsStateOutput { device_id: input.device_id, room_id: input.room_id, detached_group_count: detached_state_ids.len(), detached_state_ids, detached_mls_group_ids, dangling_mls_group_ids })
    })
}

fn retire_room_conversation_mls_state_for_membership_loss_impl(
    input: RetireRoomConversationMlsStateForMembershipLossInput,
) -> Result<RetireRoomConversationMlsStateForMembershipLossOutput, ApiError> {
    with_runtime_mut(|runtime| {
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        let device = runtime.device(&input.device_id)?.clone();
        let mls_group_ids = device
            .room_conversation_groups
            .iter()
            .filter(|group| group.room_id == input.room_id)
            .map(|group| group.mls_group_id.clone())
            .collect::<Vec<_>>();
        for mls_group_id in &mls_group_ids {
            device.mls_storage.delete_group(mls_group_id)?;
            runtime.remove_room_conversation_group(&input.device_id, mls_group_id)?;
        }
        Ok(RetireRoomConversationMlsStateForMembershipLossOutput {
            device_id: input.device_id,
            room_id: input.room_id,
            retired_group_count: mls_group_ids.len(),
            retired_mls_group_ids: mls_group_ids
                .iter()
                .map(|mls_group_id| encode_b64url(mls_group_id))
                .collect(),
        })
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApplyRoomConversationMlsCommitInput {
    device_id: String,
    room_id: String,
    mls_group_id: String,
    mls_message: String,
    authenticated_data: String,
    group_context: RoomConversationGroupContextV2,
    commit_identity_authority: RoomConversationIdentityAuthorityV2,
    identity_authority: RoomConversationIdentityAuthorityV2,
    room_admission_authorization: Option<RoomAdmissionAuthorizationEvidenceV1>,
    room_admission_authorization_verification_context:
        Option<RoomAdmissionAuthorizationVerificationContextV1>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ApplyRoomConversationMlsCommitOutput {
    device_id: String,
    room_id: String,
    mls_group_id: String,
    epoch: u64,
    members: Vec<GroupMemberOutput>,
    local_device_member: bool,
    applied: bool,
    // leaves present after the commit but absent before it. Admission is
    // derived here, the only place that sees both rosters atomically, so the
    // owner-evidence gate cannot be keyed on a committer-chosen AAD marker.
    added_leaf_indexes: Vec<u32>,
    verified_admission_authorization_id: Option<String>,
    verified_admission_authorization_hash: Option<String>,
}

// an admission is authorized only when the committer admitted its own leaf
// (mls-rs resolves an external commit's committer to the newly added leaf index).
fn unauthorized_admission_leaf_index(
    added_leaf_indexes: &[u32],
    committer_leaf_index: u32,
) -> Option<u32> {
    added_leaf_indexes
        .iter()
        .copied()
        .find(|leaf_index| *leaf_index != committer_leaf_index)
}
fn reconcile_room_admission_generation_ledger(
    current: &BTreeMap<String, RoomAdmissionGenerationLedgerEntryV1>,
    post_commit_user_ids: &BTreeSet<&str>,
) -> BTreeMap<String, RoomAdmissionGenerationLedgerEntryV1> {
    let mut reconciled = current.clone();
    for (target_user_id, entry) in &mut reconciled {
        if entry.state == RoomAdmissionGenerationStateV1::Active
            && !post_commit_user_ids.contains(target_user_id.as_str())
        {
            entry.state = RoomAdmissionGenerationStateV1::Closed;
        }
    }
    reconciled
}

fn staged_admission_generation_ledger(
    stored_group: &RoomConversationDeviceGroupRecordV2,
    post_commit_members: &[GroupMemberOutput],
) -> Option<BTreeMap<String, RoomAdmissionGenerationLedgerEntryV1>> {
    if !stored_group.group_context.admission_authorization_required {
        return None;
    }
    let post_commit_user_ids = post_commit_members
        .iter()
        .map(|member| member.user_id.as_str())
        .collect::<BTreeSet<_>>();
    Some(reconcile_room_admission_generation_ledger(
        &stored_group.admission_generation_ledger,
        &post_commit_user_ids,
    ))
}

fn activate_room_admission_generation(
    ledger: &mut BTreeMap<String, RoomAdmissionGenerationLedgerEntryV1>,
    target_user_id: &str,
    authorization_id: &str,
    target_membership_generation: u64,
) -> Result<(), ApiError> {
    let Some(current) = ledger.get(target_user_id) else {
        ledger.insert(
            target_user_id.to_string(),
            RoomAdmissionGenerationLedgerEntryV1 {
                authorization_id: authorization_id.to_string(),
                target_membership_generation,
                state: RoomAdmissionGenerationStateV1::Active,
            },
        );
        return Ok(());
    };

    if target_membership_generation < current.target_membership_generation {
        return Err(ApiError::new(
            "room_admission_membership_generation_rollback",
            "room admission membership generation is lower than the persisted generation",
        ));
    }
    if target_membership_generation == current.target_membership_generation {
        if authorization_id != current.authorization_id {
            return Err(ApiError::new(
                "room_admission_authorization_generation_conflict",
                "room admission membership generation is already bound to a different authorization",
            ));
        }
        return match current.state {
            RoomAdmissionGenerationStateV1::Active => Ok(()),
            RoomAdmissionGenerationStateV1::Closed => Err(ApiError::new(
                "room_admission_membership_generation_closed",
                "room admission membership generation is permanently closed",
            )),
        };
    }
    if current.state == RoomAdmissionGenerationStateV1::Active {
        return Err(ApiError::new(
            "room_admission_membership_generation_active",
            "a higher room admission membership generation cannot replace an active generation",
        ));
    }
    if authorization_id == current.authorization_id {
        return Err(ApiError::new(
            "room_admission_authorization_id_reused",
            "a higher room admission membership generation requires a new authorization",
        ));
    }

    ledger.insert(
        target_user_id.to_string(),
        RoomAdmissionGenerationLedgerEntryV1 {
            authorization_id: authorization_id.to_string(),
            target_membership_generation,
            state: RoomAdmissionGenerationStateV1::Active,
        },
    );
    Ok(())
}
#[derive(Debug)]
struct VerifiedBoundRoomAdmissionAuthorization {
    authorization_id: String,
    canonical_hash: String,
    target_user_id: String,
    target_membership_generation: u64,
}

fn verify_bound_room_admission_authorization(
    runtime: &mut WasmMlsRuntime,
    evidence: RoomAdmissionAuthorizationEvidenceV1,
    verification_context: RoomAdmissionAuthorizationVerificationContextV1,
    admission_aad: &RoomAdmissionMlsCommitAuthenticatedDataV1,
    expected_room_id: &str,
    expected_mls_group_id: &str,
    expected_sender_user_id: &str,
    expected_sender_device_id: &str,
) -> Result<VerifiedBoundRoomAdmissionAuthorization, ApiError> {
    let authorization_canonical_bytes = evidence.authorization.canonical_bytes()?;
    let supplied_canonical_bytes =
        decode_b64url("roomAdmissionAuthorization.canonicalBytes", &evidence.canonical_bytes)?;
    if supplied_canonical_bytes != authorization_canonical_bytes {
        return Err(ApiError::new(
            "room_admission_canonical_bytes_mismatch",
            "room admission evidence canonical bytes do not match its authorization fields",
        ));
    }
    let authorization_hash = Sha256::digest(&authorization_canonical_bytes);
    let supplied_authorization_hash =
        decode_b64url("roomAdmissionAuthorization.canonicalHash", &evidence.canonical_hash)?;
    if supplied_authorization_hash.as_slice() != authorization_hash.as_slice()
        || evidence.authorization_id != evidence.authorization.authorization_id
        || admission_aad.admission_authorization_id != evidence.authorization_id
        || admission_aad.admission_authorization_hash != evidence.canonical_hash
    {
        return Err(ApiError::new(
            "room_admission_authorization_binding_mismatch",
            "room admission evidence id or hash does not match its signed payload and MLS authenticated data",
        ));
    }
    if evidence.authorization.room_id != expected_room_id
        || evidence.authorization.mls_group_id != expected_mls_group_id
        || evidence.authorization.target_user_id != expected_sender_user_id
        || admission_aad.sender_user_id != expected_sender_user_id
        || admission_aad.sender_device_id != expected_sender_device_id
    {
        return Err(ApiError::new(
            "room_admission_authorization_scope_mismatch",
            "room admission authorization does not match the room, MLS group, or authenticated sender",
        ));
    }
    let authorization_id = evidence.authorization_id.clone();
    let canonical_hash = evidence.canonical_hash.clone();
    let target_user_id = evidence.authorization.target_user_id.clone();
    let target_membership_generation = evidence.authorization.target_membership_generation;
    let verified = verify_room_admission_authorization_with_runtime(
        VerifyRoomAdmissionAuthorizationInput {
            authorization: evidence.authorization,
            signature: evidence.signature,
            signer_certificate_chain: evidence.signer_certificate_chain,
            owner_authority_chain: evidence.owner_authority_chain,
            owner_authority_anchor: verification_context.owner_authority_anchor,
            expected_owner_authority_head: verification_context.expected_owner_authority_head,
            expected_root_public_key: None,
            revoked_certificates: verification_context.revoked_certificates,
            revoked_device_ids: verification_context.revoked_device_ids,
        },
        Some(runtime),
    )?;
    if !verified.verified || verified.canonical_hash != canonical_hash {
        return Err(ApiError::new(
            "room_admission_signature_verification_failed",
            "room admission authorization signature verification failed",
        ));
    }
    Ok(VerifiedBoundRoomAdmissionAuthorization {
        authorization_id,
        canonical_hash,
        target_user_id,
        target_membership_generation,
    })
}

fn initialize_room_admission_generation_ledger(
    runtime: &mut WasmMlsRuntime,
    admission_authorization_required: bool,
    authenticated_data: &[u8],
    server_profile_id: &str,
    room_id: &str,
    mls_group_id: &str,
    local_user_id: &str,
    local_device_id: &str,
    evidence: Option<RoomAdmissionAuthorizationEvidenceV1>,
    verification_context: Option<RoomAdmissionAuthorizationVerificationContextV1>,
) -> Result<Option<BTreeMap<String, RoomAdmissionGenerationLedgerEntryV1>>, ApiError> {
    let parsed = parse_room_mls_commit_authenticated_data(
        authenticated_data,
        server_profile_id,
        room_id,
        mls_group_id,
    )?;
    if !admission_authorization_required {
        if evidence.is_some()
            || verification_context.is_some()
            || matches!(parsed, ParsedRoomMlsCommitAuthenticatedDataV1::Admission(_))
        {
            return Err(ApiError::new(
                "room_admission_authorization_not_applicable",
                "non-private room MLS preparation must not carry admission authorization",
            ));
        }
        return Ok(None);
    }
    let ParsedRoomMlsCommitAuthenticatedDataV1::Admission(admission_aad) = parsed else {
        return Err(ApiError::new(
            "room_admission_authorization_required",
            "private-room MLS preparation requires admission authenticated data",
        ));
    };
    let verified = verify_bound_room_admission_authorization(
        runtime,
        evidence.ok_or_else(|| {
            ApiError::new(
                "room_admission_authorization_required",
                "private-room MLS preparation requires room admission authorization evidence",
            )
        })?,
        verification_context.ok_or_else(|| {
            ApiError::new(
                "room_admission_verification_context_required",
                "room admission evidence requires a locally pinned authority context",
            )
        })?,
        &admission_aad,
        room_id,
        mls_group_id,
        local_user_id,
        local_device_id,
    )?;
    let mut ledger = BTreeMap::new();
    activate_room_admission_generation(
        &mut ledger,
        &verified.target_user_id,
        &verified.authorization_id,
        verified.target_membership_generation,
    )?;
    Ok(Some(ledger))
}






fn apply_room_conversation_mls_commit_with_runtime(
    runtime: &mut WasmMlsRuntime,
    input: ApplyRoomConversationMlsCommitInput,
) -> Result<ApplyRoomConversationMlsCommitOutput, ApiError> {
        validate_required_string("deviceId", &input.device_id).map_err(ApiError::from)?;
        validate_required_string("roomId", &input.room_id).map_err(ApiError::from)?;
        input.group_context.validate_shape()?;
        if input.group_context.room_id != input.room_id {
            return Err(ApiError::invalid(
                "groupContext",
                "group context room does not match request room",
            ));
        }
        if input.identity_authority.server_profile_id != input.group_context.server_profile_id {
            return Err(ApiError::new(
                "server_profile_mismatch",
                "server profile mismatch",
            ));
        }
        if input.identity_authority.room_id != input.room_id {
            return Err(ApiError::invalid(
                "identityAuthority",
                "identity authority room does not match request room",
            ));
        }
        if input.commit_identity_authority.server_profile_id != input.group_context.server_profile_id {
            return Err(ApiError::new("server_profile_mismatch", "server profile mismatch"));
        }
        if input.commit_identity_authority.room_id != input.room_id {
            return Err(ApiError::invalid(
                "commitIdentityAuthority",
                "commit identity authority room does not match request room",
            ));
        }
        runtime.ensure_server_profile(&input.group_context.server_profile_id)?;
        let mls_group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
        input.group_context.validate_group_id(&mls_group_id)?;
        let mls_message = decode_b64url("mlsMessage", &input.mls_message)?;
        let authenticated_data = decode_b64url("authenticatedData", &input.authenticated_data)?;
        let parsed_authenticated_data = parse_room_mls_commit_authenticated_data(
            &authenticated_data,
            &input.group_context.server_profile_id,
            &input.room_id,
            &input.mls_group_id,
        )?;
        let device = runtime.device(&input.device_id)?.clone();
        let stored_group =
            room_conversation_device_group(&device, &input.room_id, &mls_group_id)?.clone();
        if stored_group.group_context != input.group_context {
            return Err(ApiError::invalid(
                "groupContext",
                "group context does not match stored room conversation group",
            ));
        }
        let storage = device.mls_storage.clone();
        let before_client = bootstrap_client(&device, storage.clone())?;
        let before_group = before_client.load_group(&mls_group_id).map_err(mls_error)?;
        runtime.require_available_room_boundaries(&input.device_id, &mls_group_id)?;
        let before_members = before_group.roster().members();
        let mut pre_commit_generations = highest_generation_by_user(&before_members)?;
        for ((device_id, group_id, user_id), boundaries) in &runtime.room_root_boundaries {
            if device_id == &input.device_id && group_id == &mls_group_id {
                for (generation, first_epoch) in boundaries {
                    if *first_epoch <= before_group.context().epoch.saturating_add(1) {
                        raise_user_generation(&mut pre_commit_generations, user_id, *generation);
                    }
                }
            }
        }
        let before_leaf_fingerprints = member_fingerprints_by_leaf_index(before_members.clone())?;
        let before_commit_user_ids = group_member_outputs(before_members.clone())?
            .into_iter()
            .map(|member| member.user_id)
            .collect::<BTreeSet<_>>();
        let historical_signing_identity_fingerprints =
            historical_signing_identity_fingerprints(before_members)?;
        let current_identity_provider =
            RoomConversationMlsIdentityProvider::new(runtime, input.identity_authority.clone())?;
        current_identity_provider.validate_local_device(&device)?;
        let (client, replay_identity_provider) = room_conversation_replay_client(
            runtime,
            &device,
            input.identity_authority.clone(),
            input.commit_identity_authority.clone(),
            historical_signing_identity_fingerprints,
            pre_commit_generations.clone(),
            storage.clone(),
        )?;
        let mut group = client.load_group(&mls_group_id).map_err(mls_error)?;
        let message = MlsMessage::from_bytes(&mls_message).map_err(mls_error)?;
        if message.group_id() != Some(mls_group_id.as_slice()) {
            return Err(ApiError::new("group_mismatch", "group identifier mismatch"));
        }
        let received = group.process_incoming_message(message).map_err(|error| {
            if let Some(code) = replay_identity_provider.typed_refusal() {
                return ApiError::new(
                    code,
                    "room replay leaf could not be authenticated against this device's pinned roots",
                );
            }
            if !current_identity_provider.root_mismatch_device_ids.is_empty() {
                return ApiError::new(
                    ROOT_PINNED_ROOT_MISMATCH_CODE,
                    "identity authority root contradicts the pinned user root",
                );
            }
            mls_error(error)
        })?;
        let ReceivedMessage::Commit(commit) = received else {
            return Err(ApiError::invalid(
                "mlsMessage",
                "expected MLS commit message",
            ));
        };
        // The caller's AAD copy is a server-stored column; the commit's own
        // authenticated_data is signed inside the MLS FramedContent. Pinning
        // them together makes a rewrite of the stored copy a hard failure
        // even when the envelope columns are rewritten consistently with it.
        if commit.authenticated_data != authenticated_data {
            return Err(ApiError::invalid(
                "authenticatedData",
                "authenticated data mismatch",
            ));
        }
        let epoch = group.context().epoch;
        let after_members = group.roster().members();
        validate_historical_replay_leaf_boundary(
            &replay_identity_provider,
            &before_leaf_fingerprints,
            &after_members,
            commit.committer,
        )?;
        // an add lands in a leaf blanked by an earlier remove, so index
        // presence alone misses it — compare the leaf fingerprint at that index.
        let mut added_leaf_indexes: Vec<u32> = Vec::new();
        for member in after_members.iter() {
            let after_fingerprint = member_leaf_fingerprint(member)?;
            let admitted = (commit.is_external && member.index() == commit.committer)
                || match before_leaf_fingerprints.get(&member.index()) {
                    None => true,
                    Some(before_fingerprint) => before_fingerprint != &after_fingerprint,
                };
            if admitted {
                added_leaf_indexes.push(member.index());
            }
        }
        // every legitimate room admission is an external join whose committer
        // adds its OWN leaf, so a third-party add is rejected before it persists.
        if let Some(unauthorized_leaf_index) =
            unauthorized_admission_leaf_index(&added_leaf_indexes, commit.committer)
        {
            return Err(ApiError::new(
                "unauthorized_admission",
                format!(
                    "room MLS commit admitted leaf {unauthorized_leaf_index} that the committer at leaf {} is not authorized to add",
                    commit.committer
                ),
            ));
        }
        require_pinned_root_admissions(&current_identity_provider, &after_members, &added_leaf_indexes, &runtime.trusted_roots, &pre_commit_generations)?;
        let members = group_member_outputs(after_members)?;
        let local_device_member = members
            .iter()
            .any(|member| member.device_id == input.device_id);
        let post_commit_user_ids = members
            .iter()
            .map(|member| member.user_id.as_str())
            .collect::<BTreeSet<_>>();
        let mut next_admission_generation_ledger =
            if input.group_context.admission_authorization_required {
                let reconciled = reconcile_room_admission_generation_ledger(
                    &stored_group.admission_generation_ledger,
                    &post_commit_user_ids,
                );
                reconcile_room_admission_generation_ledger(
                    &reconciled,
                    &before_commit_user_ids
                        .iter()
                        .map(String::as_str)
                        .collect::<BTreeSet<_>>(),
                )
            } else {
                stored_group.admission_generation_ledger.clone()
            };
        let (
            verified_admission_authorization_id,
            verified_admission_authorization_hash,
        ) = if !input.group_context.admission_authorization_required {
            if input.room_admission_authorization.is_some()
                || input
                    .room_admission_authorization_verification_context
                    .is_some()
                || matches!(
                    parsed_authenticated_data,
                    ParsedRoomMlsCommitAuthenticatedDataV1::Admission(_)
                )
            {
                return Err(ApiError::new(
                    "room_admission_authorization_not_applicable",
                    "non-private room MLS commits must not carry private-room admission authorization evidence",
                ));
            }
            (None, None)
        } else if added_leaf_indexes.is_empty() {
            if input.room_admission_authorization.is_some()
                || input
                    .room_admission_authorization_verification_context
                    .is_some()
                || matches!(
                    parsed_authenticated_data,
                    ParsedRoomMlsCommitAuthenticatedDataV1::Admission(_)
                )
            {
                return Err(ApiError::new(
                    "unexpected_room_admission_authorization",
                    "an MLS commit with an empty added-leaf delta must not carry room admission authorization evidence",
                ));
            }
            (None, None)
        } else {
            let ParsedRoomMlsCommitAuthenticatedDataV1::Admission(admission_aad) =
                parsed_authenticated_data
            else {
                return Err(ApiError::new(
                    "room_admission_authorization_required",
                    "an MLS commit with an added-leaf delta requires admission authenticated data",
                ));
            };
            let evidence = input.room_admission_authorization.ok_or_else(|| {
                ApiError::new(
                    "room_admission_authorization_required",
                    "an MLS commit with an added-leaf delta requires room admission authorization evidence",
                )
            })?;
            let verification_context = input
                .room_admission_authorization_verification_context
                .ok_or_else(|| {
                    ApiError::new(
                        "room_admission_verification_context_required",
                        "room admission authorization evidence requires a locally pinned authority context",
                    )
                })?;
            let committer = members
                .iter()
                .find(|member| member.leaf_index == commit.committer)
                .ok_or_else(|| {
                    ApiError::new(
                        "room_admission_committer_missing",
                        "room admission committer is absent from the post-commit roster",
                    )
                })?;
            if committer.user_id != admission_aad.sender_user_id
                || committer.device_id != admission_aad.sender_device_id
            {
                return Err(ApiError::new(
                    "room_admission_committer_mismatch",
                    "room admission authenticated sender does not match the authenticated MLS committer leaf",
                ));
            }
            let verified = verify_bound_room_admission_authorization(
                runtime,
                evidence,
                verification_context,
                &admission_aad,
                &input.room_id,
                &input.mls_group_id,
                &committer.user_id,
                &committer.device_id,
            )?;
            activate_room_admission_generation(
                &mut next_admission_generation_ledger,
                &verified.target_user_id,
                &verified.authorization_id,
                verified.target_membership_generation,
            )?;
            (
                Some(verified.authorization_id),
                Some(verified.canonical_hash),
            )
        };
        group.write_to_storage().map_err(mls_error)?;
        runtime.observe_room_generations(&input.device_id, &mls_group_id, &before_group.roster().members(), before_group.context().epoch)?;
        runtime.observe_room_generations(&input.device_id, &mls_group_id, &group.roster().members(), epoch)?;
        if local_device_member {
            runtime.upsert_room_conversation_group(
                &input.device_id,
                input.room_id.clone(),
                mls_group_id,
                epoch,
                input.group_context,
                Some(next_admission_generation_ledger),
            )?;
        } else {
            storage.delete_group(&mls_group_id)?;
            runtime.remove_room_conversation_group(&input.device_id, &mls_group_id)?;
        }
        Ok(ApplyRoomConversationMlsCommitOutput {
            device_id: input.device_id,
            room_id: input.room_id,
            mls_group_id: input.mls_group_id,
            epoch,
            members,
            local_device_member,
            applied: true,
            added_leaf_indexes,
            verified_admission_authorization_id,
            verified_admission_authorization_hash,
        })
}

fn apply_room_conversation_mls_commit_impl(
    input: ApplyRoomConversationMlsCommitInput,
) -> Result<ApplyRoomConversationMlsCommitOutput, ApiError> {
    with_runtime_mut(|runtime| {
        if !input.group_context.admission_authorization_required {
            return apply_room_conversation_mls_commit_with_runtime(runtime, input);
        }

        // Private-room apply is transactional across MLS storage, pinned roots,
        // and the admission-generation ledger. A rejected replay never reaches
        // the live runtime, even when signature verification pinned a root.
        let mut candidate = runtime.fork_for_staged_decrypt(true)?;
        let output = apply_room_conversation_mls_commit_with_runtime(&mut candidate, input)?;
        *runtime = candidate;
        Ok(output)
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecoveryOpaqueCreateServerSetupInput {}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryOpaqueCreateServerSetupOutput {
    server_setup: String,
    server_public_key: String,
    kdf_profile: &'static str,
}

fn recovery_opaque_create_server_setup_impl(
    _input: RecoveryOpaqueCreateServerSetupInput,
) -> Result<RecoveryOpaqueCreateServerSetupOutput, ApiError> {
    let mut rng = OsRng;
    let server_setup = ServerSetup::<SpeakeasyRecoveryOpaqueSuite>::new(&mut rng);
    Ok(RecoveryOpaqueCreateServerSetupOutput {
        server_setup: encode_b64url(&server_setup.serialize()),
        server_public_key: encode_b64url(&server_setup.keypair().public().serialize()),
        kdf_profile: RECOVERY_OPAQUE_KDF_PROFILE,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecoveryOpaqueStartRegistrationInput {
    recovery_secret: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryOpaqueStartRegistrationOutput {
    client_registration_state: String,
    registration_request: String,
    kdf_profile: &'static str,
}

fn recovery_opaque_start_registration_impl(
    input: RecoveryOpaqueStartRegistrationInput,
) -> Result<RecoveryOpaqueStartRegistrationOutput, ApiError> {
    let mut rng = OsRng;
    let started = ClientRegistration::<SpeakeasyRecoveryOpaqueSuite>::start(
        &mut rng,
        input.recovery_secret.as_bytes(),
    )
    .map_err(|_| opaque_error())?;
    Ok(RecoveryOpaqueStartRegistrationOutput {
        client_registration_state: encode_b64url(&started.state.serialize()),
        registration_request: encode_b64url(&started.message.serialize()),
        kdf_profile: RECOVERY_OPAQUE_KDF_PROFILE,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecoveryOpaqueServerStartRegistrationInput {
    server_setup: String,
    registration_request: String,
    opaque_credential_identifier: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryOpaqueServerStartRegistrationOutput {
    registration_response: String,
}

fn recovery_opaque_server_start_registration_impl(
    input: RecoveryOpaqueServerStartRegistrationInput,
) -> Result<RecoveryOpaqueServerStartRegistrationOutput, ApiError> {
    let server_setup = ServerSetup::<SpeakeasyRecoveryOpaqueSuite>::deserialize(&decode_b64url(
        "serverSetup",
        &input.server_setup,
    )?)
    .map_err(|_| opaque_error())?;
    let registration_request = RegistrationRequest::<SpeakeasyRecoveryOpaqueSuite>::deserialize(
        &decode_b64url("registrationRequest", &input.registration_request)?,
    )
    .map_err(|_| opaque_error())?;
    let credential_identifier = decode_b64url(
        "opaqueCredentialIdentifier",
        &input.opaque_credential_identifier,
    )?;
    let response = ServerRegistration::<SpeakeasyRecoveryOpaqueSuite>::start(
        &server_setup,
        registration_request,
        &credential_identifier,
    )
    .map_err(|_| opaque_error())?;
    Ok(RecoveryOpaqueServerStartRegistrationOutput {
        registration_response: encode_b64url(&response.message.serialize()),
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecoveryOpaqueFinishRegistrationInput {
    recovery_secret: String,
    client_registration_state: String,
    registration_response: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryOpaqueFinishRegistrationOutput {
    registration_upload: String,
    opaque_export_key: String,
    kdf_profile: &'static str,
}

fn recovery_opaque_finish_registration_impl(
    input: RecoveryOpaqueFinishRegistrationInput,
) -> Result<RecoveryOpaqueFinishRegistrationOutput, ApiError> {
    let mut rng = OsRng;
    let ksf = recovery_opaque_argon2id();
    let client_state = ClientRegistration::<SpeakeasyRecoveryOpaqueSuite>::deserialize(
        &decode_b64url("clientRegistrationState", &input.client_registration_state)?,
    )
    .map_err(|_| opaque_error())?;
    let registration_response = RegistrationResponse::<SpeakeasyRecoveryOpaqueSuite>::deserialize(
        &decode_b64url("registrationResponse", &input.registration_response)?,
    )
    .map_err(|_| opaque_error())?;
    let finished = client_state
        .finish(
            &mut rng,
            input.recovery_secret.as_bytes(),
            registration_response,
            ClientRegistrationFinishParameters {
                ksf: Some(&ksf),
                ..Default::default()
            },
        )
        .map_err(|_| opaque_error())?;
    Ok(RecoveryOpaqueFinishRegistrationOutput {
        registration_upload: encode_b64url(&finished.message.serialize()),
        opaque_export_key: encode_b64url(finished.export_key.as_slice()),
        kdf_profile: RECOVERY_OPAQUE_KDF_PROFILE,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecoveryOpaqueServerFinishRegistrationInput {
    registration_upload: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryOpaqueServerFinishRegistrationOutput {
    opaque_record: String,
}

fn recovery_opaque_server_finish_registration_impl(
    input: RecoveryOpaqueServerFinishRegistrationInput,
) -> Result<RecoveryOpaqueServerFinishRegistrationOutput, ApiError> {
    let registration_upload = RegistrationUpload::<SpeakeasyRecoveryOpaqueSuite>::deserialize(
        &decode_b64url("registrationUpload", &input.registration_upload)?,
    )
    .map_err(|_| opaque_error())?;
    let opaque_record =
        ServerRegistration::<SpeakeasyRecoveryOpaqueSuite>::finish(registration_upload);
    Ok(RecoveryOpaqueServerFinishRegistrationOutput {
        opaque_record: encode_b64url(&opaque_record.serialize()),
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecoveryOpaqueStartLoginInput {
    recovery_secret: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryOpaqueStartLoginOutput {
    client_login_state: String,
    credential_request: String,
    kdf_profile: &'static str,
}

fn recovery_opaque_start_login_impl(
    input: RecoveryOpaqueStartLoginInput,
) -> Result<RecoveryOpaqueStartLoginOutput, ApiError> {
    let mut rng = OsRng;
    let started = ClientLogin::<SpeakeasyRecoveryOpaqueSuite>::start(
        &mut rng,
        input.recovery_secret.as_bytes(),
    )
    .map_err(|_| opaque_error())?;
    Ok(RecoveryOpaqueStartLoginOutput {
        client_login_state: encode_b64url(&started.state.serialize()),
        credential_request: encode_b64url(&started.message.serialize()),
        kdf_profile: RECOVERY_OPAQUE_KDF_PROFILE,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecoveryOpaqueServerStartLoginInput {
    server_setup: String,
    opaque_record: String,
    credential_request: String,
    opaque_credential_identifier: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryOpaqueServerStartLoginOutput {
    server_login_state: String,
    credential_response: String,
}

fn recovery_opaque_server_start_login_impl(
    input: RecoveryOpaqueServerStartLoginInput,
) -> Result<RecoveryOpaqueServerStartLoginOutput, ApiError> {
    let mut rng = OsRng;
    let server_setup = ServerSetup::<SpeakeasyRecoveryOpaqueSuite>::deserialize(&decode_b64url(
        "serverSetup",
        &input.server_setup,
    )?)
    .map_err(|_| opaque_error())?;
    let opaque_record = ServerRegistration::<SpeakeasyRecoveryOpaqueSuite>::deserialize(
        &decode_b64url("opaqueRecord", &input.opaque_record)?,
    )
    .map_err(|_| opaque_error())?;
    let credential_request = CredentialRequest::<SpeakeasyRecoveryOpaqueSuite>::deserialize(
        &decode_b64url("credentialRequest", &input.credential_request)?,
    )
    .map_err(|_| opaque_error())?;
    let credential_identifier = decode_b64url(
        "opaqueCredentialIdentifier",
        &input.opaque_credential_identifier,
    )?;
    let started = ServerLogin::start(
        &mut rng,
        &server_setup,
        Some(opaque_record),
        credential_request,
        &credential_identifier,
        ServerLoginParameters::default(),
    )
    .map_err(|_| opaque_error())?;
    Ok(RecoveryOpaqueServerStartLoginOutput {
        server_login_state: encode_b64url(&started.state.serialize()),
        credential_response: encode_b64url(&started.message.serialize()),
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecoveryOpaqueFinishLoginInput {
    recovery_secret: String,
    client_login_state: String,
    credential_response: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryOpaqueFinishLoginOutput {
    credential_finalization: String,
    opaque_export_key: String,
    client_session_key: String,
    kdf_profile: &'static str,
}

fn recovery_opaque_finish_login_impl(
    input: RecoveryOpaqueFinishLoginInput,
) -> Result<RecoveryOpaqueFinishLoginOutput, ApiError> {
    let mut rng = OsRng;
    let ksf = recovery_opaque_argon2id();
    let client_state = ClientLogin::<SpeakeasyRecoveryOpaqueSuite>::deserialize(&decode_b64url(
        "clientLoginState",
        &input.client_login_state,
    )?)
    .map_err(|_| opaque_error())?;
    let credential_response = CredentialResponse::<SpeakeasyRecoveryOpaqueSuite>::deserialize(
        &decode_b64url("credentialResponse", &input.credential_response)?,
    )
    .map_err(|_| opaque_error())?;
    let finished = client_state
        .finish(
            &mut rng,
            input.recovery_secret.as_bytes(),
            credential_response,
            ClientLoginFinishParameters {
                ksf: Some(&ksf),
                ..Default::default()
            },
        )
        .map_err(|_| opaque_error())?;
    Ok(RecoveryOpaqueFinishLoginOutput {
        credential_finalization: encode_b64url(&finished.message.serialize()),
        opaque_export_key: encode_b64url(finished.export_key.as_slice()),
        client_session_key: encode_b64url(finished.session_key.as_slice()),
        kdf_profile: RECOVERY_OPAQUE_KDF_PROFILE,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecoveryOpaqueServerFinishLoginInput {
    server_login_state: String,
    credential_finalization: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryOpaqueServerFinishLoginOutput {
    server_session_key: String,
}

fn recovery_opaque_server_finish_login_impl(
    input: RecoveryOpaqueServerFinishLoginInput,
) -> Result<RecoveryOpaqueServerFinishLoginOutput, ApiError> {
    let server_state = ServerLogin::<SpeakeasyRecoveryOpaqueSuite>::deserialize(&decode_b64url(
        "serverLoginState",
        &input.server_login_state,
    )?)
    .map_err(|_| opaque_error())?;
    let credential_finalization =
        CredentialFinalization::<SpeakeasyRecoveryOpaqueSuite>::deserialize(&decode_b64url(
            "credentialFinalization",
            &input.credential_finalization,
        )?)
        .map_err(|_| opaque_error())?;
    let finished = server_state
        .finish(credential_finalization, ServerLoginParameters::default())
        .map_err(|_| opaque_error())?;
    Ok(RecoveryOpaqueServerFinishLoginOutput {
        server_session_key: encode_b64url(finished.session_key.as_slice()),
    })
}

#[wasm_bindgen(js_name = initializeProfileStorage)]
pub fn initialize_profile_storage(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, initialize_profile_storage_impl)
}

#[wasm_bindgen(js_name = createDevice)]
pub fn create_device(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, create_device_impl)
}

#[wasm_bindgen(js_name = assertDeviceStored)]
pub fn assert_device_stored(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, assert_device_stored_impl)
}

#[wasm_bindgen(js_name = listStoredDevices)]
pub fn list_stored_devices(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, list_stored_devices_impl)
}

#[wasm_bindgen(js_name = getDeviceRootKeyStatus)]
pub fn get_device_root_key_status(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, get_device_root_key_status_impl)
}

#[wasm_bindgen(js_name = getOwnRoomAdmissionAuthorizationSignerCertificateChain)]
pub fn get_own_room_admission_authorization_signer_certificate_chain(
    payload: JsValue,
) -> Result<JsValue, JsValue> {
    execute(
        payload,
        get_own_room_admission_authorization_signer_certificate_chain_impl,
    )
}

#[wasm_bindgen(js_name = createLinkedDeviceCredential)]
pub fn create_linked_device_credential(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, create_linked_device_credential_impl)
}

#[wasm_bindgen(js_name = importLinkedDeviceCredential)]
pub fn import_linked_device_credential(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, import_linked_device_credential_impl)
}

#[wasm_bindgen(js_name = prepareRoomConversationMlsBootstrap)]
pub fn prepare_room_conversation_mls_bootstrap(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, prepare_room_conversation_mls_bootstrap_impl)
}

#[wasm_bindgen(js_name = prepareRoomConversationMlsExternalJoin)]
pub fn prepare_room_conversation_mls_external_join(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, prepare_room_conversation_mls_external_join_impl)
}

#[wasm_bindgen(js_name = prepareRoomConversationMlsRemovalCommit)]
pub fn prepare_room_conversation_mls_removal_commit(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, prepare_room_conversation_mls_removal_commit_impl)
}

#[wasm_bindgen(js_name = proposeRoomConversationMlsSelfRemove)]
pub fn propose_room_conversation_mls_self_remove(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, propose_room_conversation_mls_self_remove_impl)
}

#[wasm_bindgen(js_name = validateRoomConversationMlsProposal)]
pub fn validate_room_conversation_mls_proposal(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, validate_room_conversation_mls_proposal_impl)
}

#[wasm_bindgen(js_name = stageRoomConversationMlsSelectedProposalCommit)]
pub fn stage_room_conversation_mls_selected_proposal_commit(
    payload: JsValue,
) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(
        payload,
        stage_room_conversation_mls_selected_proposal_commit_impl,
    )
}

#[wasm_bindgen(js_name = stageRoomConversationMlsDirectRemoveNoCache)]
pub fn stage_room_conversation_mls_direct_remove_no_cache(
    payload: JsValue,
) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(
        payload,
        stage_room_conversation_mls_direct_remove_no_cache_impl,
    )
}

#[wasm_bindgen(js_name = stageRoomConversationMlsSelfUpdate)]
pub fn stage_room_conversation_mls_self_update(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, stage_room_conversation_mls_self_update_impl)
}

#[wasm_bindgen(js_name = finalizeRoomConversationMlsStagedCommit)]
pub fn finalize_room_conversation_mls_staged_commit(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, finalize_room_conversation_mls_staged_commit_impl)
}

#[wasm_bindgen(js_name = discardRoomConversationMlsStagedCommit)]
pub fn discard_room_conversation_mls_staged_commit(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, discard_room_conversation_mls_staged_commit_impl)
}

#[wasm_bindgen(js_name = finalizeRoomConversationMlsPendingState)]
pub fn finalize_room_conversation_mls_pending_state(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, finalize_room_conversation_mls_pending_state_impl)
}

#[wasm_bindgen(js_name = discardRoomConversationMlsPendingState)]
pub fn discard_room_conversation_mls_pending_state(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, discard_room_conversation_mls_pending_state_impl)
}

#[wasm_bindgen(js_name = listPendingRoomConversationMlsStates)]
pub fn list_pending_room_conversation_mls_states(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, list_pending_room_conversation_mls_states_impl)
}

#[wasm_bindgen(js_name = compareRoomConversationMlsGroupContext)]
pub fn compare_room_conversation_mls_group_context(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, compare_room_conversation_mls_group_context_impl)
}

#[wasm_bindgen(js_name = detachRoomConversationMlsState)]
pub fn detach_room_conversation_mls_state(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, detach_room_conversation_mls_state_impl)
}

#[wasm_bindgen(js_name = hasGroupState)]
pub fn has_group_state(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, has_group_state_impl)
}

#[wasm_bindgen(js_name = applyRoomConversationMlsCommit)]
pub fn apply_room_conversation_mls_commit(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, apply_room_conversation_mls_commit_impl)
}

#[wasm_bindgen(js_name = observeRoomConversationMlsGroup)]
pub fn observe_room_conversation_mls_group(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, observe_room_conversation_mls_group_impl)
}

#[wasm_bindgen(js_name = publishRoomConversationMlsExternalJoinInfo)]
pub fn publish_room_conversation_mls_external_join_info(
    payload: JsValue,
) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(
        payload,
        publish_room_conversation_mls_external_join_info_impl,
    )
}

#[wasm_bindgen(js_name = validateRoomConversationMlsCommit)]
pub fn validate_room_conversation_mls_commit(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, validate_room_conversation_mls_commit_impl)
}

#[wasm_bindgen(js_name = encryptApplicationEvent)]
pub fn encrypt_application_event(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, encrypt_application_event_impl)
}

#[wasm_bindgen(js_name = decryptApplicationEvent)]
pub fn decrypt_application_event(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, decrypt_application_event_impl)
}

#[wasm_bindgen(js_name = stageDecryptApplicationEvents)]
pub fn stage_decrypt_application_events(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, stage_decrypt_application_events_impl)
}

#[wasm_bindgen(js_name = finalizeStagedDecryptBatch)]
pub fn finalize_staged_decrypt_batch(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, finalize_staged_decrypt_batch_impl)
}

#[wasm_bindgen(js_name = discardStagedDecryptBatch)]
pub fn discard_staged_decrypt_batch(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, discard_staged_decrypt_batch_impl)
}

#[wasm_bindgen(js_name = exportRoomConversationSecret)]
pub fn export_room_conversation_secret(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, export_room_conversation_secret_impl)
}

#[wasm_bindgen(js_name = exportRoomMediaEpoch)]
pub fn export_room_media_epoch(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, export_room_media_epoch_impl)
}

#[wasm_bindgen(js_name = sealToDevice)]
pub fn seal_to_device(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, seal_to_device_impl)
}

#[wasm_bindgen(js_name = openDeviceSeal)]
pub fn open_device_seal(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, open_device_seal_impl)
}

#[wasm_bindgen(js_name = signDevicePayload)]
pub fn sign_device_payload(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, sign_device_payload_impl)
}

#[wasm_bindgen(js_name = verifyDeviceSignature)]
pub fn verify_device_signature(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, verify_device_signature_impl)
}

#[wasm_bindgen(js_name = canonicalizeRoomAdmissionAuthorization)]
pub fn canonicalize_room_admission_authorization(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, canonicalize_room_admission_authorization_impl)
}

#[wasm_bindgen(js_name = verifyRoomAdmissionAuthorization)]
pub fn verify_room_admission_authorization(payload: JsValue) -> Result<JsValue, JsValue> {
    let json_value: serde_json::Value = serde_wasm_bindgen::from_value(payload)
        .map_err(|_| js_error(ApiError::new("invalid_request", "invalid input object")))?;
    let uses_runtime_pin = json_value
        .get("expectedRootPublicKey")
        .and_then(serde_json::Value::as_str)
        .is_none();
    let input: VerifyRoomAdmissionAuthorizationInput = serde_json::from_value(json_value)
        .map_err(|_| js_error(ApiError::new("invalid_request", "invalid input object")))?;
    let output = verify_room_admission_authorization_impl(input).map_err(js_error)?;
    if !uses_runtime_pin {
        return to_js(&output);
    }
    let storage_changes = with_runtime_mut(emit_scoped_storage_changes).map_err(js_error)?;
    let mut value = serde_json::to_value(output).map_err(|_| {
        js_error(ApiError::new(
            "serialization_failed",
            "protocol serialization failed",
        ))
    })?;
    let object = value.as_object_mut().ok_or_else(|| {
        js_error(ApiError::new(
            "serialization_failed",
            "protocol serialization failed",
        ))
    })?;
    object.insert(
        "storageChanges".to_string(),
        serde_json::to_value(storage_changes).map_err(|_| {
            js_error(ApiError::new(
                "serialization_failed",
                "protocol serialization failed",
            ))
        })?,
    );
    to_js(&value)
}

#[wasm_bindgen(js_name = getPinnedUserRoot)]
pub fn get_pinned_user_root(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, get_pinned_user_root_impl)
}

#[wasm_bindgen(js_name = pinUserRootIfAbsent)]
pub fn pin_user_root_if_absent(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, pin_user_root_if_absent_impl)
}

#[wasm_bindgen(js_name = applyVerifiedRootRotationToPin)]
pub fn apply_verified_root_rotation_to_pin(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, apply_verified_root_rotation_to_pin_impl)
}

#[wasm_bindgen(js_name = replacePinnedUserRoot)]
pub fn replace_pinned_user_root(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, replace_pinned_user_root_impl)
}

#[wasm_bindgen(js_name = generateUserRootIdentity)]
pub fn generate_user_root_identity(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, generate_user_root_identity_impl)
}

#[wasm_bindgen(js_name = createRootDelegationCertificate)]
pub fn create_root_delegation_certificate(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, create_root_delegation_certificate_impl)
}

#[wasm_bindgen(js_name = createRootDelegationCertificateWithStoredRoot)]
pub fn create_root_delegation_certificate_with_stored_root(
    payload: JsValue,
) -> Result<JsValue, JsValue> {
    execute(
        payload,
        create_root_delegation_certificate_with_stored_root_impl,
    )
}

#[wasm_bindgen(js_name = verifyRootDelegationChain)]
pub fn verify_root_delegation_chain_binding(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, verify_root_delegation_chain_impl)
}

#[wasm_bindgen(js_name = createRootRevocation)]
pub fn create_root_revocation(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, create_root_revocation_impl)
}

#[wasm_bindgen(js_name = createRootRevocationWithDevice)]
pub fn create_root_revocation_with_device(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, create_root_revocation_with_device_impl)
}

#[wasm_bindgen(js_name = verifyRootRevocation)]
pub fn verify_root_revocation(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, verify_root_revocation_impl)
}

#[wasm_bindgen(js_name = createRootRotation)]
pub fn create_root_rotation(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, create_root_rotation_impl)
}

#[wasm_bindgen(js_name = verifyRootRotation)]
pub fn verify_root_rotation(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, verify_root_rotation_impl)
}

#[wasm_bindgen(js_name = canonicalizeRootDelegationCertificate)]
pub fn canonicalize_root_delegation_certificate(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, canonicalize_root_delegation_certificate_impl)
}

#[wasm_bindgen(js_name = canonicalizeRootRevocation)]
pub fn canonicalize_root_revocation(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, canonicalize_root_revocation_impl)
}

#[wasm_bindgen(js_name = canonicalizeRootRotation)]
pub fn canonicalize_root_rotation(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, canonicalize_root_rotation_impl)
}

#[wasm_bindgen(js_name = generateRootRecoveryPhrase)]
pub fn generate_root_recovery_phrase(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, generate_root_recovery_phrase_impl)
}

#[wasm_bindgen(js_name = sealRootEscrow)]
pub fn seal_root_escrow(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, seal_root_escrow_impl)
}

#[wasm_bindgen(js_name = sealRootEscrowWithStoredRoot)]
pub fn seal_root_escrow_with_stored_root(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, seal_root_escrow_with_stored_root_impl)
}

#[wasm_bindgen(js_name = createRootEscrowEnrollment)]
pub fn create_root_escrow_enrollment(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, create_root_escrow_enrollment_impl)
}

#[wasm_bindgen(js_name = createRootEscrowEnrollmentWithStoredRoot)]
pub fn create_root_escrow_enrollment_with_stored_root(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, create_root_escrow_enrollment_with_stored_root_impl)
}

#[wasm_bindgen(js_name = verifyRootEscrowEnrollment)]
pub fn verify_root_escrow_enrollment(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, verify_root_escrow_enrollment_impl)
}

#[wasm_bindgen(js_name = canonicalizeRootEscrowEnvelope)]
pub fn canonicalize_root_escrow_envelope(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, canonicalize_root_escrow_envelope_impl)
}

#[wasm_bindgen(js_name = openRootEscrow)]
pub fn open_root_escrow(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, open_root_escrow_impl)
}

#[wasm_bindgen(js_name = sealWebclientMasterKey)]
pub fn seal_webclient_master_key(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, seal_webclient_master_key_impl)
}

#[wasm_bindgen(js_name = openWebclientMasterKey)]
pub fn open_webclient_master_key(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, open_webclient_master_key_impl)
}

#[wasm_bindgen(js_name = restoreReplacementDevice)]
pub fn restore_replacement_device(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, restore_replacement_device_impl)
}

#[wasm_bindgen(js_name = deleteGroupState)]
pub fn delete_group_state(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, delete_group_state_impl)
}

#[wasm_bindgen(js_name = retireRoomConversationMlsStateForMembershipLoss)]
pub fn retire_room_conversation_mls_state_for_membership_loss(
    payload: JsValue,
) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(
        payload,
        retire_room_conversation_mls_state_for_membership_loss_impl,
    )
}

#[wasm_bindgen(js_name = recoveryOpaqueCreateServerSetup)]
pub fn recovery_opaque_create_server_setup(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, recovery_opaque_create_server_setup_impl)
}

#[wasm_bindgen(js_name = startOpaqueRecoveryRegistration)]
pub fn start_opaque_recovery_registration(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, recovery_opaque_start_registration_impl)
}

#[wasm_bindgen(js_name = recoveryOpaqueServerStartRegistration)]
pub fn recovery_opaque_server_start_registration(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, recovery_opaque_server_start_registration_impl)
}

#[wasm_bindgen(js_name = finishOpaqueRecoveryRegistration)]
pub fn finish_opaque_recovery_registration(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, recovery_opaque_finish_registration_impl)
}

#[wasm_bindgen(js_name = recoveryOpaqueServerFinishRegistration)]
pub fn recovery_opaque_server_finish_registration(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, recovery_opaque_server_finish_registration_impl)
}

#[wasm_bindgen(js_name = startOpaqueRecoveryLogin)]
pub fn start_opaque_recovery_login(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, recovery_opaque_start_login_impl)
}

#[wasm_bindgen(js_name = recoveryOpaqueServerStartLogin)]
pub fn recovery_opaque_server_start_login(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, recovery_opaque_server_start_login_impl)
}

#[wasm_bindgen(js_name = finishOpaqueRecoveryLogin)]
pub fn finish_opaque_recovery_login(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, recovery_opaque_finish_login_impl)
}

#[wasm_bindgen(js_name = recoveryOpaqueServerFinishLogin)]
pub fn recovery_opaque_server_finish_login(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, recovery_opaque_server_finish_login_impl)
}



#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RetireRoomConversationMlsEpochsInput {
    device_id: String,
    room_id: String,
    mls_group_id: String,
    through_epoch: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RetireRoomConversationMlsEpochsOutput {
    outcome: &'static str,
    retired_epochs: Vec<u64>,
    retained_epochs: Vec<u64>,
}

fn retire_room_conversation_mls_epochs_impl(input: RetireRoomConversationMlsEpochsInput) -> Result<RetireRoomConversationMlsEpochsOutput, ApiError> {
    with_runtime(|runtime| {
        let group_id = decode_b64url("mlsGroupId", &input.mls_group_id)?;
        let device = runtime.device(&input.device_id)?;
        let stored = room_conversation_device_group(device, &input.room_id, &group_id)?;
        if input.through_epoch >= stored.epoch { return Err(ApiError::invalid("throughEpoch", "current and future MLS epochs cannot be retired")); }
        let (retired_epochs, retained_epochs) = device.mls_storage.retire_epochs_through(&group_id, input.through_epoch)?;
        Ok(RetireRoomConversationMlsEpochsOutput { outcome: if retired_epochs.is_empty() { "none" } else { "retired" }, retired_epochs, retained_epochs })
    })
}

#[wasm_bindgen(js_name = retireRoomConversationMlsEpochs)]
pub fn retire_room_conversation_mls_epochs(payload: JsValue) -> Result<JsValue, JsValue> {
    execute_with_storage_changes(payload, retire_room_conversation_mls_epochs_impl)
}

#[wasm_bindgen(js_name = migrateProfileRecordsToV3)]
pub fn migrate_profile_records_to_v3(payload: JsValue) -> Result<JsValue, JsValue> {
    execute(payload, mls_state_codec_v3::migrate_profile_records_to_v3_impl)
}
