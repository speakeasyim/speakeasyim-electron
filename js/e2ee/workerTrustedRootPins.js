const isPin = (row) => row.recordKey.startsWith('user-trusted-root:');

export function createTrustedRootPinLedger() {
    const rowsByKey = new Map();
    let revision = null;
    return Object.freeze({
        revisionStorageId(profileStorageId) {
            return `${profileStorageId}:trusted-root-pin-revision`;
        },
        restoreRevision(row) {
            if (row !== undefined && (typeof row.revision !== 'string' || row.revision.length === 0)) {
                throw { code: 'profile_record_invalid', message: 'Stored trust revision is invalid' };
            }
            const changed = revision !== (row?.revision ?? null);
            revision = row?.revision ?? null;
            return changed;
        },
        invalidate(store, profileStorageId) {
            store.put({ recordStorageId: this.revisionStorageId(profileStorageId), recordKey: 'trusted-root-pin-revision', revision: crypto.randomUUID() });
        },
        fence(store, profileStorageId, pinKeys, onConflict) {
            const recordStorageId = this.revisionStorageId(profileStorageId);
            const expectedRevision = revision;
            const nextRevision = pinKeys.some(key => key.startsWith('user-trusted-root:'))
                ? crypto.randomUUID() : expectedRevision;
            const request = store.get(recordStorageId);
            request.onsuccess = () => {
                if ((request.result?.revision ?? null) !== expectedRevision
                    || (request.result !== undefined && typeof request.result.revision !== 'string')) {
                    onConflict({ code: 'trusted_root_pin_conflict', message: 'E2EE trusted root pin changed in another runtime' });
                    store.transaction.abort();
                }
            };
            if (nextRevision !== expectedRevision) store.put({ recordStorageId, recordKey: 'trusted-root-pin-revision', revision: nextRevision });
            return () => { revision = nextRevision; };
        },
        ciphertext(recordKey) {
            return rowsByKey.get(recordKey)?.ciphertext ?? null;
        },
        recordKeys() {
            return [...rowsByKey.keys()];
        },
        row(recordKey) {
            return rowsByKey.get(recordKey) ?? null;
        },
        recordRows(rows) {
            for (const row of rows.filter(isPin)) {
                rowsByKey.set(row.recordKey, { ...row });
            }
        }
    });
}

export function assertPinRowsUnchanged(store, puts, ledger, onConflict) {
    for (const row of puts.filter(isPin)) {
        const request = store.get(row.recordStorageId);
        request.onsuccess = () => {
            if ((request.result?.ciphertext ?? null) !== ledger.ciphertext(row.recordKey)) {
                onConflict({
                    code: 'trusted_root_pin_conflict',
                    message: 'E2EE trusted root pin changed in another runtime'
                });
                store.transaction.abort();
            }
        };
    }
}
