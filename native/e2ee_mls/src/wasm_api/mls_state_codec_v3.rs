use super::*;

const V2: &str = "speakeasy-e2ee-keyed-profile-record-v2";

fn migration_failed() -> ApiError {
    ApiError::new("mls_state_migration_failed", "MLS state migration failed")
}

struct StateReader<'a> {
    remaining: &'a [u8],
    output: Vec<u8>,
}

impl<'a> StateReader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self {
            remaining: bytes,
            output: Vec::new(),
        }
    }

    fn copy<T: MlsDecode>(&mut self) -> Result<T, ApiError> {
        let before = self.remaining;
        let value = T::mls_decode(&mut self.remaining).map_err(|_| migration_failed())?;
        self.output
            .extend_from_slice(&before[..before.len() - self.remaining.len()]);
        Ok(value)
    }

    fn blob(&mut self) -> Result<Vec<u8>, ApiError> {
        let before = self.remaining;
        let value = mls_rs_codec::byte_vec::mls_decode(&mut self.remaining)
            .map_err(|_| migration_failed())?;
        self.output
            .extend_from_slice(&before[..before.len() - self.remaining.len()]);
        Ok(value)
    }

    fn private_tree(&mut self) -> Result<(), ApiError> {
        self.copy::<u32>()?;
        self.blob()?;
        Ok(())
    }

    fn epoch_secrets(&mut self) -> Result<(), ApiError> {
        self.blob()?;
        let old: Vec<u8> = mls_rs_codec::byte_vec::mls_decode(&mut self.remaining)
            .map_err(|_| migration_failed())?;
        let mut nodes = StateReader::new(&old);
        while !nodes.remaining.is_empty() {
            nodes.copy::<u32>()?;
            match nodes.copy::<u8>()? {
                0 => {
                    nodes.blob()?;
                }
                1 => {
                    for _ in 0..2 {
                        nodes.blob()?;
                        nodes.copy::<u32>()?;
                        nodes.output.push(0);
                    }
                }
                _ => return Err(migration_failed()),
            }
        }
        mls_rs_codec::byte_vec::mls_encode(&nodes.output, &mut self.output)
            .map_err(|_| migration_failed())?;
        self.copy::<u32>()?;
        Ok(())
    }

    fn key_schedule(&mut self) -> Result<(), ApiError> {
        for _ in 0..5 {
            self.blob()?;
        }
        Ok(())
    }

    fn finish(self) -> Result<Vec<u8>, ApiError> {
        if !self.remaining.is_empty() {
            return Err(migration_failed());
        }
        Ok(self.output)
    }
}

fn migration_client(storage: DeviceMlsStorage) -> Client<impl MlsConfig> {
    Client::builder()
        .identity_provider(BootstrapMlsIdentityProvider)
        .crypto_provider(RustCryptoProvider::with_enabled_cipher_suites(vec![
            MlsCipherSuite::CURVE25519_AES128,
        ]))
        .key_package_repo(storage.clone())
        .group_state_storage(storage)
        .mls_rules(speakeasy_mls_rules())
        .extension_type(SPEAKEASY_GROUP_CONTEXT_EXTENSION_TYPE)
        .build()
}

pub(super) fn migrate_group_state_v2(bytes: &[u8]) -> Result<Vec<u8>, ApiError> {
    let mut reader = StateReader::new(bytes);
    if reader.copy::<u16>()? != 1 {
        return Err(migration_failed());
    }
    let context = reader.copy::<mls_rs_core::group::GroupContext>()?;
    for _ in 0..5 {
        reader.blob()?;
    }
    reader.copy::<Option<mls_rs::group::proposal::ReInitProposal>>()?;
    reader.blob()?;
    reader.private_tree()?;
    reader.epoch_secrets()?;
    reader.key_schedule()?;
    reader.blob()?;
    match reader.copy::<u8>()? {
        0 => {}
        1 => {
            let mut tagged = vec![1];
            tagged.extend_from_slice(reader.remaining);
            let encoded = mls_rs::group::CommitSecrets::from_bytes(&tagged)
                .map_err(|_| migration_failed())?
                .to_bytes()
                .map_err(|_| migration_failed())?;
            let length = encoded.len() - 1;
            if reader.remaining.len() < length {
                return Err(migration_failed());
            }
            reader.output.extend_from_slice(&reader.remaining[..length]);
            reader.remaining = &reader.remaining[length..];
        }
        2 => {
            let pending: Vec<u8> = mls_rs_codec::byte_vec::mls_decode(&mut reader.remaining)
                .map_err(|_| migration_failed())?;
            let mut inner = StateReader::new(&pending);
            inner.copy::<mls_rs::group::GroupState>()?;
            inner.epoch_secrets()?;
            inner.private_tree()?;
            inner.key_schedule()?;
            inner.blob()?;
            inner.copy::<mls_rs::group::CommitMessageDescription>()?;
            inner.blob()?;
            mls_rs_codec::byte_vec::mls_encode(&inner.finish()?, &mut reader.output)
                .map_err(|_| migration_failed())?;
        }
        _ => return Err(migration_failed()),
    }
    reader.blob()?;
    let migrated = reader.finish()?;
    let storage = DeviceMlsStorage::default();
    storage
        .restore_group_state(MlsGroupStateRecordV2 {
            mls_group_id: context.group_id.clone(),
            state: migrated.clone(),
        })
        .map_err(|_| migration_failed())?;
    let group = migration_client(storage)
        .load_group(&context.group_id)
        .map_err(|_| migration_failed())?;
    if group.context().group_id() != context.group_id || group.context().epoch != context.epoch {
        return Err(migration_failed());
    }
    Ok(migrated)
}

pub(super) fn migrate_prior_epoch_v2(bytes: &[u8]) -> Result<Vec<u8>, ApiError> {
    let mut reader = StateReader::new(bytes);
    let context = reader.copy::<mls_rs_core::group::GroupContext>()?;
    reader.copy::<u32>()?;
    reader.epoch_secrets()?;
    reader.copy::<Vec<Option<SignaturePublicKey>>>()?;
    let migrated = reader.finish()?;
    validate_restored_epoch(&context.group_id, context.epoch, &migrated)
        .map_err(|_| migration_failed())?;
    Ok(migrated)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct MigrateProfileRecordsToV3Input {
    pub(super) server_profile_id: String,
    pub(super) profile_storage_id: String,
    pub(super) records: Vec<StoredProfileRecordInputV1>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MigrationFailure {
    pub(super) record_key: String,
    pub(super) code: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MigrateProfileRecordsToV3Output {
    pub(super) migrated_records: Vec<StorageRecordPutV1>,
    pub(super) storage_changes: StorageChangeSetV1,
    pub(super) migration_failures: Vec<MigrationFailure>,
}

fn migrate_group_record(group: &mut MlsGroupStateRecordV2) -> Result<u64, ApiError> {
    group.state = migrate_group_state_v2(&group.state)?;
    let mut reader = group.state.as_slice();
    u16::mls_decode(&mut reader).map_err(|_| migration_failed())?;
    let context = mls_rs_core::group::GroupContext::mls_decode(&mut reader)
        .map_err(|_| migration_failed())?;
    if context.group_id != group.mls_group_id {
        return Err(migration_failed());
    }
    Ok(context.epoch)
}

fn migrate_record(row: &StoredProfileRecordInputV1) -> Result<serde_json::Value, ApiError> {
    let mut record = row.record.clone();
    record["recordVersion"] = KEYED_STORAGE_RECORD_VERSION.into();
    match record["kind"].as_str().ok_or_else(migration_failed)? {
        "device-mls-group-state" => {
            let mut value: KeyedMlsGroupStateRecordV2 =
                serde_json::from_value(record).map_err(|_| migration_failed())?;
            if row.record_key
                != device_mls_group_state_record_key(
                    &value.device_id,
                    &value.group_state.mls_group_id,
                )
                || value.mls_group_id != encode_b64url(&value.group_state.mls_group_id)
            {
                return Err(migration_failed());
            }
            migrate_group_record(&mut value.group_state)?;
            keyed_record_value(&value)
        }
        "device-mls-epoch" => {
            let mut value: KeyedMlsEpochRecordV1 =
                serde_json::from_value(record).map_err(|_| migration_failed())?;
            if row.record_key
                != device_mls_epoch_record_key(
                    &value.device_id,
                    &decode_b64url("mlsGroupId", &value.mls_group_id)?,
                    value.epoch,
                )
            {
                return Err(migration_failed());
            }
            value.state = migrate_prior_epoch_v2(&value.state)?;
            validate_restored_epoch(
                &decode_b64url("mlsGroupId", &value.mls_group_id)?,
                value.epoch,
                &value.state,
            )?;
            keyed_record_value(&value)
        }
        "pending-room-conversation-mls" => {
            let mut value: KeyedPendingRoomConversationMlsRecordV1 =
                serde_json::from_value(record).map_err(|_| migration_failed())?;
            if row.record_key != pending_room_conversation_mls_record_key(&value.pending_state_id)
                || value.pending_state_id != value.pending_state.pending_state_id
            {
                return Err(migration_failed());
            }
            let pending = &mut value.pending_state;
            let storage = &mut pending.mls_storage;
            if storage.target_group.mls_group_id != pending.mls_group_id
                || migrate_group_record(&mut storage.target_group)? != pending.next_epoch
            {
                return Err(migration_failed());
            }
            for epoch in &mut storage.target_epochs {
                epoch.state = migrate_prior_epoch_v2(&epoch.state)?;
                validate_restored_epoch(
                    &storage.target_group.mls_group_id,
                    epoch.epoch,
                    &epoch.state,
                )?;
            }
            keyed_record_value(&value)
        }
        "device-core" => {
            let value: KeyedDeviceCoreRecordV1 =
                serde_json::from_value(record).map_err(|_| migration_failed())?;
            if row.record_key != device_core_record_key(&value.device_id) {
                return Err(migration_failed());
            }
            keyed_record_value(&value)
        }
        "device-room-conversation-group" => {
            let value: KeyedRoomConversationGroupRecordV1 =
                serde_json::from_value(record).map_err(|_| migration_failed())?;
            if row.record_key
                != device_room_conversation_group_record_key(
                    &value.device_id,
                    &value.room_id,
                    &value.group.mls_group_id,
                )
                || value.mls_group_id != encode_b64url(&value.group.mls_group_id)
                || value.room_id != value.group.room_id
            {
                return Err(migration_failed());
            }
            keyed_record_value(&value)
        }
        "user-trusted-root" => {
            let value: KeyedTrustedUserRootRecordV1 =
                serde_json::from_value(record).map_err(|_| migration_failed())?;
            if row.record_key != trusted_user_root_record_key(&value.user_id) {
                return Err(migration_failed());
            }
            keyed_record_value(&KeyedTrustedUserRootHistoryRecordV1 {
                record_version: value.record_version,
                server_profile_id: value.server_profile_id,
                profile_storage_id: value.profile_storage_id,
                kind: "user-trusted-root-history-v2".to_string(),
                user_id: value.user_id,
                root_public_key: value.root_public_key,
                root_generation: value.root_generation,
                pinned_at: value.pinned_at,
                updated_at: value.updated_at,
                superseded_roots: Vec::new(),
            })
        }
        _ => Err(migration_failed()),
    }
}

pub(super) fn migrate_profile_records_to_v3_impl(
    input: MigrateProfileRecordsToV3Input,
) -> Result<MigrateProfileRecordsToV3Output, ApiError> {
    validate_required_string("serverProfileId", &input.server_profile_id)
        .map_err(ApiError::from)?;
    validate_required_string("profileStorageId", &input.profile_storage_id)
        .map_err(ApiError::from)?;
    reject_unsupported_identity_format(input.records.iter().map(|row| &row.record))?;
    let mut output = MigrateProfileRecordsToV3Output {
        migrated_records: Vec::new(),
        storage_changes: StorageChangeSetV1 {
            puts: Vec::new(),
            deletes: Vec::new(),
        },
        migration_failures: Vec::new(),
    };
    let mut boundary_rows = BTreeMap::<String, KeyedRoomRootBoundaryRecordV1>::new();
    for row in &input.records {
        if row.record["kind"] == "device-room-root-boundary" {
            if let Ok(record) = serde_json::from_value::<KeyedRoomRootBoundaryRecordV1>(row.record.clone()) {
                boundary_rows.insert(row.record_key.clone(), record);
            }
        }
    }
    let mut migrated_boundary_keys = BTreeSet::new();
    for row in input.records {
        let version = row.record["recordVersion"].as_str();
        let old_history = version == Some(KEYED_STORAGE_RECORD_VERSION)
            && row.record["kind"] == "user-trusted-root-history";
        let transformed = version == Some(V2) || (version == Some(KEYED_STORAGE_RECORD_VERSION)
            && row.record["kind"] == "user-trusted-root") || old_history;
        let scope_matches = row.record["serverProfileId"] == input.server_profile_id
            && row.record["profileStorageId"] == input.profile_storage_id;
        let result = (|| {
            if !scope_matches { return Err(migration_failed()); }
            if old_history {
                let mut record = row.record.clone();
                let observations = record.as_object_mut().ok_or_else(migration_failed)?.remove("roomGenerations")
                    .unwrap_or_else(|| serde_json::json!({}));
                let observations: BTreeMap<String, BTreeMap<u32, u64>> = serde_json::from_value(observations).map_err(|_| migration_failed())?;
                record["kind"] = "user-trusted-root-history-v2".into();
                let pin: KeyedTrustedUserRootHistoryRecordV1 = serde_json::from_value(record.clone()).map_err(|_| migration_failed())?;
                if row.record_key != trusted_user_root_record_key(&pin.user_id) { return Err(migration_failed()); }
                let mut extracted = Vec::new();
                for (key, generations) in observations {
                    let (device_id, group_id) = key.strip_prefix("device:").and_then(|key| key.split_once(":mls-group-state:")).ok_or_else(migration_failed)?;
                    let group_bytes = decode_b64url("mlsGroupId", group_id)?;
                    if device_id.is_empty() || group_bytes.is_empty() || generations.contains_key(&0) { return Err(migration_failed()); }
                    if generations.is_empty() { continue; }
                    let record_key = room_root_boundary_record_key(device_id, &group_bytes, &pin.user_id);
                    extracted.push((record_key, KeyedRoomRootBoundaryRecordV1 {
                        record_version: KEYED_STORAGE_RECORD_VERSION.to_string(),
                        server_profile_id: pin.server_profile_id.clone(), profile_storage_id: pin.profile_storage_id.clone(),
                        kind: "device-room-root-boundary".to_string(), device_id: device_id.to_string(),
                        mls_group_id: encode_b64url(&group_bytes), user_id: pin.user_id.clone(), generations,
                    }));
                }
                for (key, record) in extracted {
                    migrated_boundary_keys.insert(key.clone());
                    if let Some(existing) = boundary_rows.get_mut(&key) {
                        if existing.server_profile_id != record.server_profile_id || existing.profile_storage_id != record.profile_storage_id {
                            return Err(migration_failed());
                        }
                        for (generation, epoch) in record.generations {
                            let first = existing.generations.entry(generation).or_insert(epoch);
                            *first = (*first).min(epoch);
                        }
                    } else { boundary_rows.insert(key, record); }
                }
                Ok(record)
            } else if transformed {
                migrate_record(&row)
            } else if version == Some(KEYED_STORAGE_RECORD_VERSION) {
                Ok(row.record.clone())
            } else { Err(migration_failed()) }
        })();
        match result {
            Ok(record) => {
                let put = StorageRecordPutV1 { record_key: row.record_key, record };
                if transformed { output.storage_changes.puts.push(put.clone()); }
                output.migrated_records.push(put);
            }
            Err(_) => output.migration_failures.push(MigrationFailure {
                record_key: row.record_key, code: "mls_state_migration_failed",
            }),
        }
    }
    for key in migrated_boundary_keys {
        let record = keyed_record_value(&boundary_rows[&key])?;
        output.migrated_records.retain(|row| row.record_key != key);
        let put = StorageRecordPutV1 { record_key: key, record };
        output.migrated_records.push(put.clone());
        output.storage_changes.puts.push(put);
    }
    Ok(output)
}
