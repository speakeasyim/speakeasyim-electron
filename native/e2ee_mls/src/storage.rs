use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::{E2eeMlsError, E2eeMlsResult};

#[derive(Debug, Clone)]
pub struct TransactionalMlsStorage {
    profile_storage_id: String,
    next_transaction_id: u64,
    accepted_group_states: BTreeMap<Vec<u8>, StoredGroupStateV1>,
    open_transactions: BTreeMap<u64, OpenStorageTransactionV1>,
}

impl TransactionalMlsStorage {
    pub fn new(input: CreateStorageInputV1) -> E2eeMlsResult<Self> {
        if input.profile_storage_id.is_empty() {
            return Err(E2eeMlsError::MissingRequiredField {
                field: "profileStorageId",
            });
        }

        Ok(Self {
            profile_storage_id: input.profile_storage_id,
            next_transaction_id: 1,
            accepted_group_states: BTreeMap::new(),
            open_transactions: BTreeMap::new(),
        })
    }

    pub fn restore(input: RestoreStorageInputV1) -> E2eeMlsResult<Self> {
        if input.snapshot.profile_storage_id.is_empty() {
            return Err(E2eeMlsError::MissingRequiredField {
                field: "profileStorageId",
            });
        }

        Ok(Self {
            profile_storage_id: input.snapshot.profile_storage_id,
            next_transaction_id: 1,
            accepted_group_states: input
                .snapshot
                .group_states
                .into_iter()
                .map(|state| (state.mls_group_id.clone(), state))
                .collect(),
            open_transactions: BTreeMap::new(),
        })
    }

    pub fn begin_transaction(
        &mut self,
        input: BeginStorageTransactionInputV1,
    ) -> E2eeMlsResult<BeginStorageTransactionOutputV1> {
        if input.transaction_label.is_empty() {
            return Err(E2eeMlsError::MissingRequiredField {
                field: "transactionLabel",
            });
        }

        let transaction_id = self.next_transaction_id;
        self.next_transaction_id += 1;
        self.open_transactions.insert(
            transaction_id,
            OpenStorageTransactionV1 {
                transaction_id,
                transaction_label: input.transaction_label,
                staged_group_states: BTreeMap::new(),
            },
        );

        Ok(BeginStorageTransactionOutputV1 { transaction_id })
    }

    pub fn stage_group_state(&mut self, input: StageGroupStateInputV1) -> E2eeMlsResult<()> {
        input.group_state.validate_shape()?;
        let transaction = self
            .open_transactions
            .get_mut(&input.transaction_id)
            .ok_or(E2eeMlsError::StorageTransactionMissing {
                transaction_id: input.transaction_id,
            })?;
        transaction
            .staged_group_states
            .insert(input.group_state.mls_group_id.clone(), input.group_state);
        Ok(())
    }

    pub fn commit_transaction(
        &mut self,
        input: CommitStorageTransactionInputV1,
    ) -> E2eeMlsResult<CommitStorageTransactionOutputV1> {
        let transaction = self.open_transactions.remove(&input.transaction_id).ok_or(
            E2eeMlsError::StorageTransactionMissing {
                transaction_id: input.transaction_id,
            },
        )?;
        let committed_group_count = transaction.staged_group_states.len();
        self.accepted_group_states
            .extend(transaction.staged_group_states);
        Ok(CommitStorageTransactionOutputV1 {
            committed_group_count,
        })
    }

    pub fn rollback_transaction(
        &mut self,
        input: RollbackStorageTransactionInputV1,
    ) -> E2eeMlsResult<()> {
        self.open_transactions.remove(&input.transaction_id).ok_or(
            E2eeMlsError::StorageTransactionMissing {
                transaction_id: input.transaction_id,
            },
        )?;
        Ok(())
    }

    pub fn load_group_state(
        &self,
        input: LoadGroupStateInputV1,
    ) -> E2eeMlsResult<StoredGroupStateV1> {
        self.accepted_group_states
            .get(&input.mls_group_id)
            .cloned()
            .ok_or_else(|| E2eeMlsError::GroupStateMissing {
                mls_group_id_hex: hex::encode(input.mls_group_id),
            })
    }

    pub fn delete_group_state(
        &mut self,
        input: DeleteGroupStateInputV1,
    ) -> E2eeMlsResult<DeleteGroupStateOutputV1> {
        if input.mls_group_id.is_empty() {
            return Err(E2eeMlsError::MissingRequiredField {
                field: "mlsGroupId",
            });
        }

        let deleted = self
            .accepted_group_states
            .remove(&input.mls_group_id)
            .is_some();

        Ok(DeleteGroupStateOutputV1 { deleted })
    }

    pub fn export_snapshot(&self) -> StorageSnapshotV1 {
        StorageSnapshotV1 {
            profile_storage_id: self.profile_storage_id.clone(),
            group_states: self.accepted_group_states.values().cloned().collect(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateStorageInputV1 {
    pub profile_storage_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RestoreStorageInputV1 {
    pub snapshot: StorageSnapshotV1,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StorageSnapshotV1 {
    pub profile_storage_id: String,
    pub group_states: Vec<StoredGroupStateV1>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BeginStorageTransactionInputV1 {
    pub transaction_label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BeginStorageTransactionOutputV1 {
    pub transaction_id: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StageGroupStateInputV1 {
    pub transaction_id: u64,
    pub group_state: StoredGroupStateV1,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommitStorageTransactionInputV1 {
    pub transaction_id: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommitStorageTransactionOutputV1 {
    pub committed_group_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RollbackStorageTransactionInputV1 {
    pub transaction_id: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoadGroupStateInputV1 {
    pub mls_group_id: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteGroupStateInputV1 {
    pub mls_group_id: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeleteGroupStateOutputV1 {
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredGroupStateV1 {
    pub mls_group_id: Vec<u8>,
    pub epoch: u64,
    pub serialized_state: Vec<u8>,
}

impl StoredGroupStateV1 {
    pub fn validate_shape(&self) -> E2eeMlsResult<()> {
        if self.mls_group_id.is_empty() {
            return Err(E2eeMlsError::MissingRequiredField {
                field: "mlsGroupId",
            });
        }
        if self.serialized_state.is_empty() {
            return Err(E2eeMlsError::MissingRequiredField {
                field: "serializedState",
            });
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenStorageTransactionV1 {
    transaction_id: u64,
    transaction_label: String,
    staged_group_states: BTreeMap<Vec<u8>, StoredGroupStateV1>,
}
