use mls_rs_core::{
    error::IntoAnyError,
    identity::{Credential, CredentialType, CustomCredential, SigningIdentity},
};

use crate::{E2eeMlsError, E2eeMlsResult, SpeakeasyDeviceCredentialV1};

pub const SPEAKEASY_MLS_CREDENTIAL_TYPE: CredentialType = CredentialType::new(65010);

impl IntoAnyError for E2eeMlsError {}

pub fn speakeasy_credential_from_signing_identity(
    signing_identity: &SigningIdentity,
) -> E2eeMlsResult<SpeakeasyDeviceCredentialV1> {
    let Credential::Custom(custom) = &signing_identity.credential else {
        return Err(E2eeMlsError::InvalidRequiredField {
            field: "credential",
            reason: "Speakeasy custom credential is required",
        });
    };
    if custom.credential_type() != SPEAKEASY_MLS_CREDENTIAL_TYPE {
        return Err(E2eeMlsError::InvalidRequiredField {
            field: "credentialType",
            reason: "unsupported Speakeasy credential type",
        });
    }
    serde_json::from_slice(custom.data()).map_err(|error| E2eeMlsError::SerializationFailed {
        reason: error.to_string(),
    })
}

pub fn speakeasy_mls_credential(
    credential: SpeakeasyDeviceCredentialV1,
) -> E2eeMlsResult<Credential> {
    let data =
        serde_json::to_vec(&credential).map_err(|error| E2eeMlsError::SerializationFailed {
            reason: error.to_string(),
        })?;
    Ok(Credential::Custom(CustomCredential::new(
        SPEAKEASY_MLS_CREDENTIAL_TYPE,
        data,
    )))
}
