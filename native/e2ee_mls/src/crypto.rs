use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::{
    canonical_protocol_bytes, E2eeMlsError, E2eeMlsResult, SpeakeasyDeviceCredentialV1,
    UnsignedDeviceCredentialV1, DEVICE_CREDENTIAL_VERSION,
};

#[cfg(feature = "native")]
use aws_lc_rs::signature::{Ed25519KeyPair, KeyPair, UnparsedPublicKey, ED25519};

#[cfg(all(feature = "wasm", not(feature = "native")))]
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};

#[cfg(all(feature = "wasm", not(feature = "native")))]
use std::convert::TryInto;

#[cfg(feature = "native")]
pub struct SpeakeasyEd25519KeyPair {
    inner: Ed25519KeyPair,
}

#[cfg(all(feature = "wasm", not(feature = "native")))]
pub struct SpeakeasyEd25519KeyPair {
    inner: SigningKey,
    public_key: [u8; 32],
}

#[cfg(feature = "native")]
impl SpeakeasyEd25519KeyPair {
    pub fn from_seed(seed: &[u8; 32]) -> E2eeMlsResult<Self> {
        let inner = Ed25519KeyPair::from_seed_unchecked(seed).map_err(|error| {
            E2eeMlsError::CryptoFailed {
                reason: format!("{error:?}"),
            }
        })?;
        Ok(Self { inner })
    }

    pub fn public_key(&self) -> &[u8] {
        self.inner.public_key().as_ref()
    }

    pub fn sign(&self, payload: &[u8]) -> Vec<u8> {
        self.inner.sign(payload).as_ref().to_vec()
    }
}

#[cfg(all(feature = "wasm", not(feature = "native")))]
impl SpeakeasyEd25519KeyPair {
    pub fn from_seed(seed: &[u8; 32]) -> E2eeMlsResult<Self> {
        let inner = SigningKey::from_bytes(seed);
        let public_key = inner.verifying_key().to_bytes();
        Ok(Self { inner, public_key })
    }

    pub fn public_key(&self) -> &[u8] {
        &self.public_key
    }

    pub fn sign(&self, payload: &[u8]) -> Vec<u8> {
        self.inner.sign(payload).to_bytes().to_vec()
    }
}

impl UnsignedDeviceCredentialV1 {
    pub fn sign_with_user_identity_key(
        self,
        user_identity_key: &SpeakeasyEd25519KeyPair,
        device_label: String,
    ) -> E2eeMlsResult<SpeakeasyDeviceCredentialV1> {
        let signature_payload = canonical_protocol_bytes(&self)?;
        let signature = user_identity_key.sign(&signature_payload);
        let user_identity_public_key = URL_SAFE_NO_PAD
            .decode(&self.user_identity_public_key)
            .map_err(|error| E2eeMlsError::SerializationFailed {
                reason: error.to_string(),
            })?;
        let device_identity_public_key = URL_SAFE_NO_PAD
            .decode(&self.device_identity_public_key)
            .map_err(|error| E2eeMlsError::SerializationFailed {
            reason: error.to_string(),
        })?;

        Ok(SpeakeasyDeviceCredentialV1 {
            credential_version: DEVICE_CREDENTIAL_VERSION.to_string(),
            server_profile_id: self.server_profile_id,
            user_id: self.user_id,
            user_identity_public_key,
            user_identity_generation: self.user_identity_generation,
            device_id: self.device_id,
            device_identity_public_key,
            device_label,
            created_at: self.created_at,
            device_signature_by_user_identity_key: signature,
            issuer_certificate_chain: Vec::new(),
        })
    }
}

#[cfg(feature = "native")]
pub fn verify_ed25519_signature(
    public_key: &[u8],
    payload: &[u8],
    signature: &[u8],
) -> E2eeMlsResult<()> {
    UnparsedPublicKey::new(&ED25519, public_key)
        .verify(payload, signature)
        .map_err(|error| E2eeMlsError::CryptoFailed {
            reason: format!("{error:?}"),
        })
}

#[cfg(all(feature = "wasm", not(feature = "native")))]
pub fn verify_ed25519_signature(
    public_key: &[u8],
    payload: &[u8],
    signature: &[u8],
) -> E2eeMlsResult<()> {
    let public_key_bytes: &[u8; 32] =
        public_key
            .try_into()
            .map_err(|_| E2eeMlsError::InvalidRequiredField {
                field: "publicKey",
                reason: "unexpected byte length",
            })?;
    let signature_bytes: &[u8; 64] =
        signature
            .try_into()
            .map_err(|_| E2eeMlsError::InvalidRequiredField {
                field: "signature",
                reason: "unexpected byte length",
            })?;

    let verifying_key =
        VerifyingKey::from_bytes(public_key_bytes).map_err(|error| E2eeMlsError::CryptoFailed {
            reason: format!("{error:?}"),
        })?;
    let signature = Signature::from_bytes(signature_bytes);

    verifying_key
        .verify(payload, &signature)
        .map_err(|error| E2eeMlsError::CryptoFailed {
            reason: format!("{error:?}"),
        })
}

#[derive(Debug, Clone, PartialEq, Eq, Zeroize, ZeroizeOnDrop)]
pub struct SecretBytesV1 {
    bytes: Vec<u8>,
}

impl SecretBytesV1 {
    pub fn new(bytes: Vec<u8>) -> E2eeMlsResult<Self> {
        if bytes.is_empty() {
            return Err(E2eeMlsError::MissingRequiredField {
                field: "secretBytes",
            });
        }
        Ok(Self { bytes })
    }

    pub fn expose_for_test(&self) -> &[u8] {
        &self.bytes
    }
}
