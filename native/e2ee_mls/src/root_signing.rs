use std::collections::BTreeSet;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use bip39::{Language, Mnemonic};
use hkdf::Hkdf;
use opaque_ke::argon2;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::{canonical_protocol_bytes, validate_required_string, verify_ed25519_signature};

#[cfg(feature = "native")]
use aws_lc_rs::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};

#[cfg(all(feature = "wasm", not(feature = "native")))]
use mls_rs_core::crypto::{CipherSuite, CipherSuiteProvider, CryptoProvider};

#[cfg(all(feature = "wasm", not(feature = "native")))]
use mls_rs_crypto_rustcrypto::RustCryptoProvider;

pub const ROOT_DELEGATION_CERTIFICATE_KIND: &str = "root_delegation_certificate_v2";
pub const ROOT_REVOCATION_KIND: &str = "root_revocation_v1";
pub const ROOT_ROTATION_KIND: &str = "root_rotation_v1";
pub const ROOT_ESCROW_ENROLLMENT_KIND: &str = "root_escrow_enrollment_v1";
pub const ROOT_ESCROW_KIND: &str = "root_user_signing_key_escrow_v1";
pub const ROOT_KEY_RECORD_KIND: &str = "root_user_signing_key_record_v1";
pub const ROOT_ESCROW_KDF_PROFILE: &str = "root-escrow-argon2id-hkdf-v1-m65536-t3-p4";
pub const ROOT_ESCROW_ARGON2_MEMORY_COST_KIB: u32 = 65_536;
pub const ROOT_ESCROW_ARGON2_TIME_COST: u32 = 3;
pub const ROOT_ESCROW_ARGON2_PARALLELISM: u32 = 4;
pub const ROOT_ESCROW_ARGON2_OUTPUT_LEN: usize = 32;
pub const ROOT_ESCROW_KEK_LEN: usize = 32;
pub const ROOT_ESCROW_SALT_LEN: usize = 32;
pub const ROOT_ESCROW_NONCE_LEN: usize = 12;
pub const ROOT_SIGNATURE_PUBLIC_KEY_LEN: usize = 32;
// The MLS suite provider's Ed25519 signature secret key format: 32-byte seed
// followed by the 32-byte public key — the shape `sign()` consumes directly.
pub const ROOT_SIGNATURE_SECRET_KEY_LEN: usize = 64;
pub const ROOT_SIGNATURE_LEN: usize = 64;

const AAD_PROTOCOL: &str = "speakeasy-e2ee-v1";
const ROOT_ESCROW_HKDF_INFO: &[u8] = b"speakeasy-root-escrow-kek-v1";
const ROOT_ESCROW_AEAD_AAD: &[u8] = b"speakeasy-root-escrow-aead-v1";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RootDelegationValidityPolicy {
    clock_skew_ms: i64,
}

fn root_delegation_clock_skew_ms() -> RootSigningResult<i64> {
    let policy: RootDelegationValidityPolicy = serde_json::from_str(include_str!(
        "../../../shared/e2eeRootDelegationValidityPolicy.json"
    ))
    .map_err(|_| RootSigningError::invalid("clockSkewMs", "invalid shared validity policy"))?;
    if policy.clock_skew_ms <= 0 || policy.clock_skew_ms > 9_007_199_254_740_991 {
        return Err(RootSigningError::invalid(
            "clockSkewMs",
            "must be a positive safe integer",
        ));
    }
    Ok(policy.clock_skew_ms)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootSigningError {
    code: &'static str,
    message: String,
}

impl RootSigningError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn code(&self) -> &'static str {
        self.code
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    fn invalid(field: &'static str, reason: &'static str) -> Self {
        Self::new(
            "root_signing_invalid_payload",
            format!("invalid root signing field {field}: {reason}"),
        )
    }
}

pub type RootSigningResult<T> = Result<T, RootSigningError>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RootDelegationCertificateV1 {
    pub protocol: String,
    pub certificate_kind: String,
    pub root_public_key: String,
    pub root_generation: u64,
    pub subject_user_id: String,
    pub subject_device_id: String,
    pub subject_device_public_key: String,
    pub capabilities: Vec<String>,
    pub can_delegate: bool,
    pub depth: u8,
    pub issuer_device_id: Option<String>,
    pub issuer_certificate_hash: Option<String>,
    pub issued_at: String,
}

impl RootDelegationCertificateV1 {
    pub fn validate(&self) -> RootSigningResult<()> {
        if self.protocol != AAD_PROTOCOL {
            return Err(RootSigningError::invalid("protocol", "unexpected protocol"));
        }
        if self.certificate_kind != ROOT_DELEGATION_CERTIFICATE_KIND {
            return Err(RootSigningError::invalid(
                "certificateKind",
                "unexpected certificate kind",
            ));
        }
        validate_nonempty("rootPublicKey", &self.root_public_key)?;
        validate_public_key("rootPublicKey", &self.root_public_key)?;
        if self.root_generation == 0 {
            return Err(RootSigningError::invalid(
                "rootGeneration",
                "generation must be positive",
            ));
        }
        validate_nonempty("subjectUserId", &self.subject_user_id)?;
        validate_nonempty("subjectDeviceId", &self.subject_device_id)?;
        validate_nonempty("subjectDevicePublicKey", &self.subject_device_public_key)?;
        validate_public_key("subjectDevicePublicKey", &self.subject_device_public_key)?;
        validate_capabilities(&self.capabilities)?;
        match self.depth {
            1 => {
                if self.issuer_device_id.is_some() || self.issuer_certificate_hash.is_some() {
                    return Err(RootSigningError::new(
                        "root_signing_invalid_depth",
                        "depth-1 certificates must not carry issuer fields",
                    ));
                }
            }
            2 => {
                if self.can_delegate {
                    return Err(RootSigningError::new(
                        "root_signing_depth2_delegate_forbidden",
                        "depth-2 certificates cannot delegate",
                    ));
                }
                validate_optional_string("issuerDeviceId", self.issuer_device_id.as_deref())?;
                validate_optional_string(
                    "issuerCertificateHash",
                    self.issuer_certificate_hash.as_deref(),
                )?;
            }
            _ => {
                return Err(RootSigningError::new(
                    "root_signing_invalid_depth",
                    "delegation certificate depth must be 1 or 2",
                ));
            }
        }
        validate_utc_millis_timestamp("issuedAt", &self.issued_at)?;
        Ok(())
    }

    pub fn canonical_bytes(&self) -> RootSigningResult<Vec<u8>> {
        self.validate()?;
        canonical_protocol_bytes(self).map_err(|error| {
            RootSigningError::new(
                "root_signing_serialization_failed",
                format!("root signing payload serialization failed: {error}"),
            )
        })
    }

    pub fn canonical_hash_bytes(&self) -> RootSigningResult<Vec<u8>> {
        Ok(Sha256::digest(self.canonical_bytes()?).to_vec())
    }

    pub fn canonical_hash_b64url(&self) -> RootSigningResult<String> {
        Ok(URL_SAFE_NO_PAD.encode(self.canonical_hash_bytes()?))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SignedRootDelegationCertificateV1 {
    pub certificate: RootDelegationCertificateV1,
    pub signature: String,
}

impl SignedRootDelegationCertificateV1 {
    pub fn validate(&self) -> RootSigningResult<()> {
        self.certificate.validate()?;
        decode_signature("signature", &self.signature)?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RootRevocationV1 {
    pub protocol: String,
    pub revocation_kind: String,
    pub target_device_id: String,
    pub target_certificate_hash: String,
    pub reason: String,
    pub root_generation: u64,
    pub revoked_at: String,
}

impl RootRevocationV1 {
    pub fn validate(&self) -> RootSigningResult<()> {
        if self.protocol != AAD_PROTOCOL {
            return Err(RootSigningError::invalid("protocol", "unexpected protocol"));
        }
        if self.revocation_kind != ROOT_REVOCATION_KIND {
            return Err(RootSigningError::invalid(
                "revocationKind",
                "unexpected revocation kind",
            ));
        }
        validate_nonempty("targetDeviceId", &self.target_device_id)?;
        validate_nonempty("targetCertificateHash", &self.target_certificate_hash)?;
        validate_nonempty("reason", &self.reason)?;
        if self.root_generation == 0 {
            return Err(RootSigningError::invalid(
                "rootGeneration",
                "generation must be positive",
            ));
        }
        validate_nonempty("revokedAt", &self.revoked_at)?;
        Ok(())
    }

    pub fn canonical_bytes(&self) -> RootSigningResult<Vec<u8>> {
        self.validate()?;
        canonical_protocol_bytes(self).map_err(|error| {
            RootSigningError::new(
                "root_signing_serialization_failed",
                format!("root signing payload serialization failed: {error}"),
            )
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RootRotationV1 {
    pub protocol: String,
    pub rotation_kind: String,
    pub previous_root_public_key: String,
    pub new_root_public_key: String,
    pub new_generation: u64,
    pub rotated_at: String,
    pub reason: String,
}

impl RootRotationV1 {
    pub fn validate(&self) -> RootSigningResult<()> {
        if self.protocol != AAD_PROTOCOL {
            return Err(RootSigningError::invalid("protocol", "unexpected protocol"));
        }
        if self.rotation_kind != ROOT_ROTATION_KIND {
            return Err(RootSigningError::invalid(
                "rotationKind",
                "unexpected rotation kind",
            ));
        }
        validate_nonempty("previousRootPublicKey", &self.previous_root_public_key)?;
        validate_public_key("previousRootPublicKey", &self.previous_root_public_key)?;
        validate_nonempty("newRootPublicKey", &self.new_root_public_key)?;
        validate_public_key("newRootPublicKey", &self.new_root_public_key)?;
        if self.previous_root_public_key == self.new_root_public_key {
            return Err(RootSigningError::invalid(
                "newRootPublicKey",
                "new root must differ from previous root",
            ));
        }
        if self.new_generation == 0 {
            return Err(RootSigningError::invalid(
                "newGeneration",
                "generation must be positive",
            ));
        }
        validate_nonempty("rotatedAt", &self.rotated_at)?;
        validate_nonempty("reason", &self.reason)?;
        Ok(())
    }

    pub fn canonical_bytes(&self) -> RootSigningResult<Vec<u8>> {
        self.validate()?;
        canonical_protocol_bytes(self).map_err(|error| {
            RootSigningError::new(
                "root_signing_serialization_failed",
                format!("root signing payload serialization failed: {error}"),
            )
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RootEscrowEnrollmentV1 {
    pub protocol: String,
    pub enrollment_kind: String,
    pub user_id: String,
    pub server_profile_id: String,
    pub root_generation: u64,
    pub root_public_key: String,
    pub enrolling_device_id: String,
    pub envelope_canonical_hash: String,
    pub enrolled_at: String,
}

impl RootEscrowEnrollmentV1 {
    pub fn validate(&self) -> RootSigningResult<()> {
        if self.protocol != AAD_PROTOCOL {
            return Err(RootSigningError::invalid("protocol", "unexpected protocol"));
        }
        if self.enrollment_kind != ROOT_ESCROW_ENROLLMENT_KIND {
            return Err(RootSigningError::invalid(
                "enrollmentKind",
                "unexpected enrollment kind",
            ));
        }
        validate_nonempty("userId", &self.user_id)?;
        validate_nonempty("serverProfileId", &self.server_profile_id)?;
        if self.root_generation == 0 {
            return Err(RootSigningError::invalid(
                "rootGeneration",
                "generation must be positive",
            ));
        }
        validate_nonempty("rootPublicKey", &self.root_public_key)?;
        validate_public_key("rootPublicKey", &self.root_public_key)?;
        validate_nonempty("enrollingDeviceId", &self.enrolling_device_id)?;
        validate_nonempty("envelopeCanonicalHash", &self.envelope_canonical_hash)?;
        validate_utc_millis_timestamp("enrolledAt", &self.enrolled_at)?;
        Ok(())
    }

    pub fn canonical_bytes(&self) -> RootSigningResult<Vec<u8>> {
        self.validate()?;
        canonical_protocol_bytes(self).map_err(|error| {
            RootSigningError::new(
                "root_signing_serialization_failed",
                format!("root signing payload serialization failed: {error}"),
            )
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RootEscrowEnvelopeV1 {
    pub kind: String,
    pub kdf_profile: String,
    pub salt: String,
    pub nonce: String,
    pub ciphertext: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RootKeyRecordV1 {
    pub kind: String,
    pub root_public_key: String,
    pub root_secret_key: String,
}

impl RootKeyRecordV1 {
    pub fn validate(&self) -> RootSigningResult<()> {
        if self.kind != ROOT_KEY_RECORD_KIND {
            return Err(RootSigningError::invalid(
                "kind",
                "unexpected root key record kind",
            ));
        }
        validate_public_key("rootPublicKey", &self.root_public_key)?;
        validate_secret_key("rootSecretKey", &self.root_secret_key)?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevokedCertificateV1 {
    pub certificate_hash: String,
    pub revoked_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifyRootDelegationChainInputV1 {
    pub payload_signer_device_public_key: String,
    pub certificate_chain: Vec<SignedRootDelegationCertificateV1>,
    pub expected_root_public_key: String,
    pub required_capability: String,
    pub now: String,
    pub revoked_certificates: Vec<RevokedCertificateV1>,
    pub subject_issued_at: Option<String>,
    pub revoked_device_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifyRootDelegationChainOutputV1 {
    pub verified: bool,
    pub signer_device_id: String,
    pub signer_certificate_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Zeroize, ZeroizeOnDrop)]
pub struct RootEscrowKekV1 {
    bytes: [u8; ROOT_ESCROW_KEK_LEN],
}

impl RootEscrowKekV1 {
    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }
}

pub fn canonical_hash_b64url<T: Serialize>(payload: &T) -> RootSigningResult<String> {
    let bytes = canonical_protocol_bytes(payload).map_err(|error| {
        RootSigningError::new(
            "root_signing_serialization_failed",
            format!("root signing payload serialization failed: {error}"),
        )
    })?;
    Ok(URL_SAFE_NO_PAD.encode(Sha256::digest(bytes)))
}

pub fn verify_root_delegation_chain(
    input: VerifyRootDelegationChainInputV1,
) -> RootSigningResult<VerifyRootDelegationChainOutputV1> {
    validate_public_key(
        "payloadSignerDevicePublicKey",
        &input.payload_signer_device_public_key,
    )?;
    validate_public_key("expectedRootPublicKey", &input.expected_root_public_key)?;
    validate_capability("requiredCapability", &input.required_capability)?;
    let now_ms = utc_millis_timestamp("now", &input.now)?;
    let clock_skew_ms = root_delegation_clock_skew_ms()?;
    if input.certificate_chain.is_empty() || input.certificate_chain.len() > 2 {
        return Err(RootSigningError::new(
            "root_signing_invalid_chain_length",
            "delegation chain must contain one or two certificates",
        ));
    }

    let mut revoked_hashes = std::collections::BTreeMap::new();
    for revocation in &input.revoked_certificates {
        let revoked_at = utc_millis_timestamp("revokedAt", &revocation.revoked_at)?;
        if revoked_hashes.insert(revocation.certificate_hash.clone(), revoked_at).is_some() {
            return Err(RootSigningError::invalid("revokedCertificates", "duplicate certificate hash"));
        }
    }
    let revoked_devices = input
        .revoked_device_ids
        .into_iter()
        .collect::<BTreeSet<_>>();
    let mut issuer_device_public_key: Option<String> = None;
    let mut issuer_device_id: Option<String> = None;
    let mut issuer_certificate_hash: Option<String> = None;
    let expected_len = input.certificate_chain.len();

    for (index, signed) in input.certificate_chain.iter().enumerate() {
        let cert = &signed.certificate;
        cert.validate()?;
        if cert.root_public_key != input.expected_root_public_key {
            return Err(RootSigningError::new(
                "root_signing_wrong_root_public_key",
                "delegation chain does not terminate at the expected root public key",
            ));
        }
        if cert.depth as usize != index + 1 {
            return Err(RootSigningError::new(
                "root_signing_invalid_depth",
                "delegation certificate depth does not match chain position",
            ));
        }
        if !cert
            .capabilities
            .iter()
            .any(|cap| cap == &input.required_capability)
        {
            return Err(RootSigningError::new(
                "root_signing_missing_capability",
                "delegation certificate does not carry the required capability",
            ));
        }
        let issued_at_ms = utc_millis_timestamp("issuedAt", &cert.issued_at)?;
        let earliest_ms = issued_at_ms.checked_sub(clock_skew_ms).ok_or_else(|| {
            RootSigningError::invalid("issuedAt", "validity bound overflow")
        })?;
        if now_ms < earliest_ms {
            return Err(RootSigningError::new(
                "root_signing_certificate_not_yet_valid",
                "delegation certificate is not yet valid",
            ));
        }
        let cert_hash = cert.canonical_hash_b64url()?;
        let child_issued_at = input.certificate_chain.get(index + 1)
            .map(|child| child.certificate.issued_at.as_str())
            .or(input.subject_issued_at.as_deref());
        let is_subject = child_issued_at.is_none();
        let revoked_at = revoked_hashes.get(&cert_hash);
        let revoked_before_child = match (revoked_at, child_issued_at) {
            (Some(revoked_at), Some(child_issued_at)) => *revoked_at <= utc_millis_timestamp("subjectIssuedAt", child_issued_at)?,
            (Some(_), None) => true,
            _ => false,
        };
        if revoked_before_child {
            return Err(RootSigningError::new(
                "root_signing_certificate_revoked",
                "delegation certificate hash is revoked",
            ));
        }
        if revoked_devices.contains(&cert.subject_device_id) && (is_subject || revoked_at.is_none()) {
            return Err(RootSigningError::new(
                "root_signing_device_revoked",
                "delegation certificate subject device is revoked",
            ));
        }
        let signature = decode_signature("signature", &signed.signature)?;
        let canonical_bytes = cert.canonical_bytes()?;
        let verifier_public_key = if cert.depth == 1 {
            &cert.root_public_key
        } else {
            if cert.can_delegate {
                return Err(RootSigningError::new(
                    "root_signing_depth2_delegate_forbidden",
                    "depth-2 certificates cannot delegate",
                ));
            }
            if cert.issuer_device_id != issuer_device_id {
                return Err(RootSigningError::new(
                    "root_signing_issuer_mismatch",
                    "depth-2 issuer device does not match the issuer certificate",
                ));
            }
            if cert.issuer_certificate_hash != issuer_certificate_hash {
                return Err(RootSigningError::new(
                    "root_signing_issuer_certificate_hash_mismatch",
                    "depth-2 issuer certificate hash does not match",
                ));
            }
            issuer_device_public_key.as_ref().ok_or_else(|| {
                RootSigningError::new(
                    "root_signing_issuer_missing",
                    "depth-2 certificate has no verified issuer",
                )
            })?
        };
        let verifier_public_key = decode_public_key("verifierPublicKey", verifier_public_key)?;
        verify_ed25519_signature(&verifier_public_key, &canonical_bytes, &signature).map_err(
            |_| {
                RootSigningError::new(
                    "root_signing_signature_invalid",
                    "delegation certificate signature is invalid",
                )
            },
        )?;
        if cert.depth == 1 && expected_len == 2 && !cert.can_delegate {
            return Err(RootSigningError::new(
                "root_signing_issuer_cannot_delegate",
                "issuer certificate is not allowed to delegate",
            ));
        }
        issuer_device_public_key = Some(cert.subject_device_public_key.clone());
        issuer_device_id = Some(cert.subject_device_id.clone());
        issuer_certificate_hash = Some(cert_hash);
    }

    let signer = input
        .certificate_chain
        .last()
        .expect("nonempty chain already checked")
        .certificate
        .clone();
    if signer.subject_device_public_key != input.payload_signer_device_public_key {
        return Err(RootSigningError::new(
            "root_signing_payload_signer_mismatch",
            "payload signer public key does not match the verified delegation subject",
        ));
    }
    let signer_hash = signer.canonical_hash_b64url()?;
    Ok(VerifyRootDelegationChainOutputV1 {
        verified: true,
        signer_device_id: signer.subject_device_id,
        signer_certificate_hash: signer_hash,
    })
}

pub fn verify_credential_signature_with_chain(
    canonical_bytes: &[u8],
    signature: &[u8],
    issuer_certificate_chain: &[SignedRootDelegationCertificateV1],
    expected_root_public_key_bytes: &[u8],
    revoked_device_ids: Vec<String>,
    revoked_certificates: Vec<RevokedCertificateV1>,
    subject_issued_at: &str,
    now: &str,
) -> RootSigningResult<()> {
    if issuer_certificate_chain.len() > 1 {
        return Err(RootSigningError::new(
            "root_signing_invalid_credential_issuer_chain_length",
            "credential issuer chain must contain zero or one certificate",
        ));
    }
    let expected_root_public_key = URL_SAFE_NO_PAD.encode(expected_root_public_key_bytes);
    if issuer_certificate_chain.is_empty() {
        verify_ed25519_signature(expected_root_public_key_bytes, canonical_bytes, signature)
            .map_err(|_| {
                RootSigningError::new(
                    "root_signing_credential_signature_invalid",
                    "credential signature is invalid",
                )
            })?;
        return Ok(());
    }

    let signer_public_key = issuer_certificate_chain[0]
        .certificate
        .subject_device_public_key
        .clone();
    verify_root_delegation_chain(VerifyRootDelegationChainInputV1 {
        payload_signer_device_public_key: signer_public_key.clone(),
        certificate_chain: issuer_certificate_chain.to_vec(),
        expected_root_public_key,
        required_capability: "device-link-approval".to_string(),
        now: now.to_string(),
        revoked_certificates,
        subject_issued_at: Some(subject_issued_at.to_string()),
        revoked_device_ids,
    })?;
    let signer_public_key_bytes =
        decode_public_key("payloadSignerDevicePublicKey", &signer_public_key)?;
    verify_ed25519_signature(&signer_public_key_bytes, canonical_bytes, signature).map_err(|_| {
        RootSigningError::new(
            "root_signing_credential_signature_invalid",
            "credential signature is invalid",
        )
    })
}

pub fn normalize_root_recovery_phrase(phrase: &str) -> RootSigningResult<String> {
    let mnemonic =
        Mnemonic::parse_in_normalized(Language::English, phrase.trim()).map_err(|_| {
            RootSigningError::new(
                "root_escrow_invalid_recovery_phrase",
                "root recovery phrase is not a valid BIP39 English mnemonic",
            )
        })?;
    if mnemonic.word_count() != 12 {
        return Err(RootSigningError::new(
            "root_escrow_invalid_recovery_phrase",
            "root recovery phrase must contain 12 words",
        ));
    }
    Ok(mnemonic.to_string())
}

pub fn root_escrow_argon2id() -> argon2::Argon2<'static> {
    let params = argon2::Params::new(
        ROOT_ESCROW_ARGON2_MEMORY_COST_KIB,
        ROOT_ESCROW_ARGON2_TIME_COST,
        ROOT_ESCROW_ARGON2_PARALLELISM,
        Some(ROOT_ESCROW_ARGON2_OUTPUT_LEN),
    )
    .expect("fixed root escrow Argon2id KDF parameters must be valid");
    argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params)
}

pub fn derive_root_escrow_kek(phrase: &str, salt: &[u8]) -> RootSigningResult<RootEscrowKekV1> {
    if salt.len() != ROOT_ESCROW_SALT_LEN {
        return Err(RootSigningError::invalid("salt", "unexpected byte length"));
    }
    let normalized_phrase = Zeroizing::new(normalize_root_recovery_phrase(phrase)?);
    let mut argon_output = Zeroizing::new([0u8; ROOT_ESCROW_ARGON2_OUTPUT_LEN]);
    root_escrow_argon2id()
        .hash_password_into(
            normalized_phrase.as_bytes(),
            salt,
            argon_output.as_mut_slice(),
        )
        .map_err(|_| {
            RootSigningError::new("root_escrow_kdf_failed", "root escrow Argon2id KDF failed")
        })?;
    let hkdf = Hkdf::<Sha256>::new(Some(salt), argon_output.as_slice());
    let mut kek = RootEscrowKekV1 {
        bytes: [0u8; ROOT_ESCROW_KEK_LEN],
    };
    hkdf.expand(ROOT_ESCROW_HKDF_INFO, &mut kek.bytes)
        .map_err(|_| RootSigningError::new("root_escrow_kdf_failed", "root escrow HKDF failed"))?;
    Ok(kek)
}

pub fn root_escrow_aad() -> &'static [u8] {
    ROOT_ESCROW_AEAD_AAD
}

pub fn root_escrow_aead_seal(
    key: &[u8],
    nonce: &[u8],
    plaintext: &[u8],
) -> RootSigningResult<Vec<u8>> {
    if key.len() != ROOT_ESCROW_KEK_LEN {
        return Err(RootSigningError::invalid("key", "unexpected byte length"));
    }
    if nonce.len() != ROOT_ESCROW_NONCE_LEN {
        return Err(RootSigningError::invalid("nonce", "unexpected byte length"));
    }
    root_escrow_aead_seal_impl(key, nonce, plaintext)
}

pub fn root_escrow_aead_open(
    key: &[u8],
    nonce: &[u8],
    ciphertext: &[u8],
) -> RootSigningResult<Zeroizing<Vec<u8>>> {
    if key.len() != ROOT_ESCROW_KEK_LEN {
        return Err(RootSigningError::invalid("key", "unexpected byte length"));
    }
    if nonce.len() != ROOT_ESCROW_NONCE_LEN {
        return Err(RootSigningError::invalid("nonce", "unexpected byte length"));
    }
    if ciphertext.is_empty() {
        return Err(RootSigningError::invalid("ciphertext", "must not be empty"));
    }
    root_escrow_aead_open_impl(key, nonce, ciphertext)
}

#[cfg(feature = "native")]
fn root_escrow_aead_seal_impl(
    key: &[u8],
    nonce: &[u8],
    plaintext: &[u8],
) -> RootSigningResult<Vec<u8>> {
    let unbound = UnboundKey::new(&AES_256_GCM, key).map_err(|_| {
        RootSigningError::new("root_escrow_aead_failed", "root escrow AEAD key rejected")
    })?;
    let less_safe = LessSafeKey::new(unbound);
    let nonce = Nonce::try_assume_unique_for_key(nonce).map_err(|_| {
        RootSigningError::new("root_escrow_aead_failed", "root escrow AEAD nonce rejected")
    })?;
    let mut ciphertext = plaintext.to_vec();
    less_safe
        .seal_in_place_append_tag(nonce, Aad::from(root_escrow_aad()), &mut ciphertext)
        .map_err(|_| RootSigningError::new("root_escrow_aead_failed", "root escrow seal failed"))?;
    Ok(ciphertext)
}

#[cfg(feature = "native")]
fn root_escrow_aead_open_impl(
    key: &[u8],
    nonce: &[u8],
    ciphertext: &[u8],
) -> RootSigningResult<Zeroizing<Vec<u8>>> {
    let unbound = UnboundKey::new(&AES_256_GCM, key).map_err(|_| {
        RootSigningError::new("root_escrow_aead_failed", "root escrow AEAD key rejected")
    })?;
    let less_safe = LessSafeKey::new(unbound);
    let nonce = Nonce::try_assume_unique_for_key(nonce).map_err(|_| {
        RootSigningError::new("root_escrow_aead_failed", "root escrow AEAD nonce rejected")
    })?;
    let mut plaintext = ciphertext.to_vec();
    let opened = less_safe
        .open_in_place(nonce, Aad::from(root_escrow_aad()), &mut plaintext)
        .map_err(|_| RootSigningError::new("root_escrow_open_failed", "root escrow open failed"))?;
    let opened_len = opened.len();
    plaintext.truncate(opened_len);
    Ok(Zeroizing::new(plaintext))
}

#[cfg(all(feature = "wasm", not(feature = "native")))]
fn root_escrow_aead_provider(
) -> RootSigningResult<<RustCryptoProvider as CryptoProvider>::CipherSuiteProvider> {
    let provider =
        RustCryptoProvider::with_enabled_cipher_suites(vec![CipherSuite::CURVE448_AES256]);
    provider
        .cipher_suite_provider(CipherSuite::CURVE448_AES256)
        .ok_or_else(|| {
            RootSigningError::new(
                "root_escrow_aead_failed",
                "root escrow AES-256-GCM provider unavailable",
            )
        })
}

#[cfg(all(feature = "wasm", not(feature = "native")))]
fn root_escrow_aead_seal_impl(
    key: &[u8],
    nonce: &[u8],
    plaintext: &[u8],
) -> RootSigningResult<Vec<u8>> {
    root_escrow_aead_provider()?
        .aead_seal(key, plaintext, Some(root_escrow_aad()), nonce)
        .map_err(|_| RootSigningError::new("root_escrow_aead_failed", "root escrow seal failed"))
}

#[cfg(all(feature = "wasm", not(feature = "native")))]
fn root_escrow_aead_open_impl(
    key: &[u8],
    nonce: &[u8],
    ciphertext: &[u8],
) -> RootSigningResult<Zeroizing<Vec<u8>>> {
    let plaintext = root_escrow_aead_provider()?
        .aead_open(key, ciphertext, Some(root_escrow_aad()), nonce)
        .map_err(|_| RootSigningError::new("root_escrow_open_failed", "root escrow open failed"))?;
    Ok(plaintext)
}

pub fn validate_root_escrow_envelope_shape(
    envelope: &RootEscrowEnvelopeV1,
) -> RootSigningResult<()> {
    if envelope.kind != ROOT_ESCROW_KIND {
        return Err(RootSigningError::invalid(
            "kind",
            "unexpected root escrow kind",
        ));
    }
    if envelope.kdf_profile != ROOT_ESCROW_KDF_PROFILE {
        return Err(RootSigningError::new(
            "root_escrow_kdf_profile_mismatch",
            "root escrow KDF profile mismatch",
        ));
    }
    let salt = decode_fixed("salt", &envelope.salt, ROOT_ESCROW_SALT_LEN)?;
    let nonce = decode_fixed("nonce", &envelope.nonce, ROOT_ESCROW_NONCE_LEN)?;
    let ciphertext = decode_nonempty("ciphertext", &envelope.ciphertext)?;
    drop((salt, nonce, ciphertext));
    Ok(())
}

pub fn root_escrow_envelope_canonical_hash(
    envelope: &RootEscrowEnvelopeV1,
) -> RootSigningResult<String> {
    validate_root_escrow_envelope_shape(envelope)?;
    canonical_hash_b64url(envelope)
}

pub fn encode_root_key_record(record: &RootKeyRecordV1) -> RootSigningResult<Zeroizing<Vec<u8>>> {
    record.validate()?;
    let bytes = serde_json::to_vec(record).map_err(|_| {
        RootSigningError::new(
            "root_escrow_serialization_failed",
            "root key record serialization failed",
        )
    })?;
    Ok(Zeroizing::new(bytes))
}

pub fn decode_root_key_record(bytes: &[u8]) -> RootSigningResult<RootKeyRecordV1> {
    let record = serde_json::from_slice::<RootKeyRecordV1>(bytes).map_err(|_| {
        RootSigningError::new(
            "root_escrow_invalid_record",
            "root key record plaintext is invalid",
        )
    })?;
    record.validate()?;
    Ok(record)
}

pub fn decode_public_key(field: &'static str, value: &str) -> RootSigningResult<Vec<u8>> {
    decode_fixed(field, value, ROOT_SIGNATURE_PUBLIC_KEY_LEN)
}

pub fn decode_secret_key(
    field: &'static str,
    value: &str,
) -> RootSigningResult<Zeroizing<Vec<u8>>> {
    let bytes = decode_fixed(field, value, ROOT_SIGNATURE_SECRET_KEY_LEN)?;
    Ok(Zeroizing::new(bytes))
}

pub fn decode_signature(field: &'static str, value: &str) -> RootSigningResult<Vec<u8>> {
    decode_fixed(field, value, ROOT_SIGNATURE_LEN)
}

pub fn decode_root_escrow_salt(value: &str) -> RootSigningResult<Vec<u8>> {
    decode_fixed("salt", value, ROOT_ESCROW_SALT_LEN)
}

pub fn decode_root_escrow_nonce(value: &str) -> RootSigningResult<Vec<u8>> {
    decode_fixed("nonce", value, ROOT_ESCROW_NONCE_LEN)
}

pub fn decode_root_escrow_ciphertext(value: &str) -> RootSigningResult<Vec<u8>> {
    decode_nonempty("ciphertext", value)
}

pub fn validate_public_key(field: &'static str, value: &str) -> RootSigningResult<()> {
    decode_public_key(field, value).map(|_| ())
}

pub fn validate_secret_key(field: &'static str, value: &str) -> RootSigningResult<()> {
    decode_secret_key(field, value).map(|_| ())
}

fn validate_nonempty(field: &'static str, value: &str) -> RootSigningResult<()> {
    validate_required_string(field, value)
        .map_err(|_| RootSigningError::invalid(field, "must not be empty"))
}

fn validate_utc_millis_timestamp(field: &'static str, value: &str) -> RootSigningResult<()> {
    utc_millis_timestamp(field, value).map(|_| ())
}

fn utc_millis_timestamp(field: &'static str, value: &str) -> RootSigningResult<i64> {
    let bytes = value.as_bytes();
    let shape_ok = bytes.len() == 24
        && bytes[23] == b'Z'
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[10] == b'T'
        && bytes[13] == b':'
        && bytes[16] == b':'
        && bytes[19] == b'.'
        && bytes.iter().enumerate().all(|(index, byte)| {
            matches!(index, 4 | 7 | 10 | 13 | 16 | 19 | 23) || byte.is_ascii_digit()
        });
    if !shape_ok {
        return Err(RootSigningError::invalid(
            field,
            "must be a UTC millisecond timestamp (YYYY-MM-DDTHH:MM:SS.mmmZ)",
        ));
    }
    let digits = |start: usize, end: usize| {
        bytes[start..end]
            .iter()
            .fold(0i64, |number, digit| number * 10 + i64::from(digit - b'0'))
    };
    let year = digits(0, 4);
    let month = digits(5, 7);
    let day = digits(8, 10);
    let hour = digits(11, 13);
    let minute = digits(14, 16);
    let second = digits(17, 19);
    let millisecond = digits(20, 23);
    let leap_year = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let month_lengths = [31, if leap_year { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if !(1..=12).contains(&month)
        || day < 1
        || day > month_lengths[(month - 1) as usize]
        || hour > 23
        || minute > 59
        || second > 59
    {
        return Err(RootSigningError::invalid(field, "invalid calendar timestamp"));
    }
    let days_before_year = |year: i64| {
        365 * year + (year + 3) / 4 - (year + 99) / 100 + (year + 399) / 400
    };
    let days = days_before_year(year) - days_before_year(1970)
        + month_lengths[..(month - 1) as usize].iter().sum::<i64>()
        + day - 1;
    days.checked_mul(86_400_000)
        .and_then(|milliseconds| milliseconds.checked_add(hour * 3_600_000))
        .and_then(|milliseconds| milliseconds.checked_add(minute * 60_000))
        .and_then(|milliseconds| milliseconds.checked_add(second * 1_000))
        .and_then(|milliseconds| milliseconds.checked_add(millisecond))
        .ok_or_else(|| RootSigningError::invalid(field, "timestamp overflow"))
}

fn validate_optional_string(field: &'static str, value: Option<&str>) -> RootSigningResult<()> {
    match value {
        Some(value) => validate_nonempty(field, value),
        None => Err(RootSigningError::invalid(field, "must be present")),
    }
}

fn validate_capabilities(capabilities: &[String]) -> RootSigningResult<()> {
    if capabilities.is_empty() {
        return Err(RootSigningError::invalid(
            "capabilities",
            "at least one capability is required",
        ));
    }
    let mut seen = BTreeSet::new();
    for capability in capabilities {
        validate_capability("capabilities", capability)?;
        if !seen.insert(capability) {
            return Err(RootSigningError::invalid(
                "capabilities",
                "capabilities must be unique",
            ));
        }
    }
    Ok(())
}

fn validate_capability(field: &'static str, capability: &str) -> RootSigningResult<()> {
    match capability {
        "device-link-approval" | "membership-authorization" => Ok(()),
        _ => Err(RootSigningError::invalid(field, "unsupported capability")),
    }
}

fn decode_fixed(
    field: &'static str,
    value: &str,
    expected_len: usize,
) -> RootSigningResult<Vec<u8>> {
    let bytes = decode_nonempty(field, value)?;
    if bytes.len() != expected_len {
        return Err(RootSigningError::invalid(field, "unexpected byte length"));
    }
    Ok(bytes)
}

fn decode_nonempty(field: &'static str, value: &str) -> RootSigningResult<Vec<u8>> {
    validate_nonempty(field, value)?;
    let mut bytes = URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| RootSigningError::invalid(field, "invalid base64url"))?;
    if bytes.is_empty() {
        bytes.zeroize();
        return Err(RootSigningError::invalid(
            field,
            "must not decode to empty bytes",
        ));
    }
    Ok(bytes)
}
