import {
    MLS_GENERATION_GAP_CODE,
    MLS_SENDER_REMOVED_CODE,
    ROOM_MLS_LOCAL_STATE_LOST_CODE,
    ROOM_MLS_SYNC_PENDING_CODE,
    UNVERIFIED_USER_ROOT_CHANGE_CODE,
    requirePlainObject,
    requireExactPlainObject,
    requireBase64UrlBytes,
    requireSafeInteger,
    requireString
} from './contracts.js';

export function isTerminalRoomMlsLocalReadError(error) {
    let current = error;
    while (current) {
        const code = String(current?.code || '').trim();
        const message = String(current?.message || '');
        if (code === ROOM_MLS_LOCAL_STATE_LOST_CODE) {
            return true;
        }
        if (code === 'group_state_missing' || code === 'epoch_mismatch') {
            return true;
        }
        if (/\blocal room MLS state is lost\b/i.test(message)) {
            return true;
        }
        if (/\bMLS operation failed:\s*key not available,\s*invalid generation\b/i.test(message)) {
            return true;
        }
        if (/\bMLS operation failed:\s*Epoch not found\b/i.test(message)) {
            return true;
        }
        current = current.cause;
    }
    return false;
}

export function isOutOfOrderRoomMlsIngressError(error) {
    let current = error;
    while (current) {
        const code = String(current?.code || '').trim();
        if (code === 'room_admission_owner_authority_head_mismatch'
            || code === 'room_admission_membership_generation_active') {
            return true;
        }
        current = current.cause;
    }
    return false;
}

function validateUnverifiedUserRootChangeClaim(value) {
    const claim = requireExactPlainObject(value, ['userId', 'rootPublicKey', 'rootGeneration'], 'unverifiedUserRoot');
    if (typeof claim.userId !== 'string' || claim.userId.trim().length === 0) {
        throw new Error('unverifiedUserRoot.userId must be a non-empty string');
    }
    if (typeof claim.rootPublicKey !== 'string' || typeof claim.rootGeneration !== 'number') {
        throw new Error('unverifiedUserRoot must contain a string rootPublicKey and numeric rootGeneration');
    }
    requireBase64UrlBytes(claim.rootPublicKey, 'unverifiedUserRoot.rootPublicKey', 32);
    requireSafeInteger(claim.rootGeneration, 'unverifiedUserRoot.rootGeneration', { min: 1 });
    return Object.freeze(claim);
}

export function createUnverifiedUserRootChangeError({ userId, rootPublicKey, rootGeneration }) {
    const claim = validateUnverifiedUserRootChangeClaim({ userId, rootPublicKey, rootGeneration });
    const error = new Error('User identity root requires verification');
    error.code = UNVERIFIED_USER_ROOT_CHANGE_CODE;
    error.unverifiedUserRoot = claim;
    return error;
}

export function getUnverifiedUserRootChangeClaim(error) {
    let current = error;
    while (current) {
        if (String(current?.code || '').trim() === UNVERIFIED_USER_ROOT_CHANGE_CODE
            && Object.prototype.hasOwnProperty.call(current, 'unverifiedUserRoot')) {
            return validateUnverifiedUserRootChangeClaim(current.unverifiedUserRoot);
        }
        current = current.cause;
    }
    return null;
}

export function isUnverifiedUserRootChangeError(error) {
    let current = error;
    while (current) {
        if (String(current?.code || '').trim() === UNVERIFIED_USER_ROOT_CHANGE_CODE) {
            return true;
        }
        current = current.cause;
    }
    return false;
}

export function isHistoricalApplicationForwardSecrecyLoss(error) {
    let current = error;
    while (current) {
        if (String(current?.code || '').trim() === MLS_GENERATION_GAP_CODE) {
            return true;
        }
        const message = String(current?.message || '');
        if (/\bMLS operation failed:\s*key not available,\s*invalid generation\b/i.test(message)) {
            return true;
        }
        if (/\bMLS operation failed:\s*Epoch not found\b/i.test(message)) {
            return true;
        }
        current = current.cause;
    }
    return false;
}

export function isRemovedSenderApplicationError(error) {
    let current = error;
    while (current) {
        if (String(current?.code || '').trim() === MLS_SENDER_REMOVED_CODE) {
            return true;
        }
        current = current.cause;
    }
    return false;
}

export const MLS_SENDER_MISMATCH_CODE = 'mls_sender_mismatch';

export function isSenderMismatchApplicationError(error) {
    let current = error;
    while (current) {
        if (String(current?.code || '').trim() === MLS_SENDER_MISMATCH_CODE) {
            return true;
        }
        current = current.cause;
    }
    return false;
}

export function unavailableSenderCode(error) {
    if (isSenderMismatchApplicationError(error)) return MLS_SENDER_MISMATCH_CODE;
    if (isRemovedSenderApplicationError(error)) return MLS_SENDER_REMOVED_CODE;
    return null;
}

export function createSenderMismatchError(message) {
    return Object.assign(new Error(message), { code: MLS_SENDER_MISMATCH_CODE });
}

export function isSetAsideApplicationReceipt(error) {
    return error?.code === 'profile_record_unavailable';
}

export function roomMlsLocalStateLostFrom(error, { roomId, mlsGroupId, reason }) {
    return createRoomMlsLocalStateLostError({
        roomId,
        mlsGroupId: String(mlsGroupId || error?.mlsGroupId || '(unknown)'),  
        reason,
        cause: error
    });
}

export function createRoomMlsLocalStateLostError({ roomId, mlsGroupId, reason, cause }) {
    // the underlying WASM failure discriminates between root causes
    // (consumed message key vs dropped past-epoch secrets vs epoch fork), so
    // the deepest cause message must survive into the visible error.
    let deepestCause = cause;
    while (deepestCause?.cause) {
        deepestCause = deepestCause.cause;
    }
    const causeMessage = String(deepestCause?.message || cause?.message || '').trim();  
    const error = new Error(
        `[ConversationCryptoManager] local room MLS state is lost for roomId=${roomId} mlsGroupId=${mlsGroupId} reason=${reason}` +
        (causeMessage ? ` cause=${causeMessage}` : '')
    );
    error.code = ROOM_MLS_LOCAL_STATE_LOST_CODE;
    error.roomId = roomId;
    error.mlsGroupId = mlsGroupId;
    error.reason = reason;
    error.cause = cause;
    return error;
}

export function createRoomMlsSyncPendingError({ roomId, reason }) {
    const error = new Error(
        `[ConversationCryptoManager] room MLS send context is not ready for roomId=${roomId} reason=${reason}`
    );
    error.code = ROOM_MLS_SYNC_PENDING_CODE;
    error.roomId = roomId;
    error.reason = reason;
    return error;
}

export function createEncryptedAttachmentUploadError(payload, uploadId) {
    const errorPayload = requirePlainObject(payload, 'encrypted upload error');
    const message = requireString(errorPayload.message, 'encrypted upload error.message');
    const details = requirePlainObject(errorPayload.details, 'encrypted upload error.details');
    const error = new Error(`[ConversationCryptoManager] encrypted attachment upload failed for uploadId=${uploadId}: ${message}`);
    error.code = requireString(details.refusalCode, 'encrypted upload error.details.refusalCode');
    error.details = details;
    return error;
}

