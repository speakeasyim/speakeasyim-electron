export const E2EE_SCOPE_CUSTODY_DB_NAME = 'speakeasy-e2ee-scope-custody-v1';
export const E2EE_SCOPE_CUSTODY_DB_VERSION = 3;
export const E2EE_SCOPE_CUSTODY_STORE = 'scopes';
export const E2EE_SCOPE_CUSTODY_PURGE_STORE = 'purgedScopes';

export const E2EE_DB_NAME = 'speakeasy-e2ee-mls-v1';
export const E2EE_DB_VERSION = 6;
export const E2EE_PROFILE_STORAGE_STORE = 'profileStorageRecords';
export const E2EE_SET_ASIDE_RECORD_STORE = 'setAsideProfileRecords';
export const E2EE_ENCRYPTED_RECORD_STORE = 'encryptedProfileRecords';
export const E2EE_ENCRYPTED_CONVERSATION_CACHE_STORE = 'encryptedConversationCacheRecords';
export const E2EE_ENCRYPTED_RECOVERY_RECORD_STORE = 'encryptedRecoveryRecords';

const E2EE_SCOPE_COMPONENT_DELIMITERS = /[:.]/;

function requireE2eeScopeComponent(value, fieldName) {
    if (typeof value !== 'string' || value.length === 0) {
        throw new Error(`[E2eeStorageSchema] ${fieldName} must be a non-empty string`);
    }
    if (E2EE_SCOPE_COMPONENT_DELIMITERS.test(value)) {
        throw new Error(`[E2eeStorageSchema] ${fieldName} must not contain the scope key delimiters ':' or '.'`);
    }
    return value;
}

export function e2eeProfileStorageIdLocalStorageKey(serverProfileId, userId) {
    return `speakeasy.e2ee.profileStorageId.${requireE2eeScopeComponent(serverProfileId, 'serverProfileId')}.${requireE2eeScopeComponent(userId, 'userId')}`;
}

export function e2eeSealedStorageKeyLocalStorageKey(serverProfileId, userId) {
    return `speakeasy.e2ee.sealedStorageKey.${requireE2eeScopeComponent(serverProfileId, 'serverProfileId')}.${requireE2eeScopeComponent(userId, 'userId')}`;
}

export function e2eeActiveDeviceIdLocalStorageKey(serverProfileId, userId) {
    return `speakeasy.e2ee.deviceId.${requireE2eeScopeComponent(serverProfileId, 'serverProfileId')}.${requireE2eeScopeComponent(userId, 'userId')}`;
}

export function e2eeScopeLocalStorageKeys(serverProfileId, userId) {
    return [
        e2eeProfileStorageIdLocalStorageKey(serverProfileId, userId),
        e2eeSealedStorageKeyLocalStorageKey(serverProfileId, userId),
        e2eeActiveDeviceIdLocalStorageKey(serverProfileId, userId)
    ];
}

 export function e2eeScopeRowKeyPrefix(serverProfileId, userId) {
    return `${requireE2eeScopeComponent(serverProfileId, 'serverProfileId')}:${requireE2eeScopeComponent(userId, 'userId')}`;
}

export function e2eeScopeCustodyLockNames(serverProfileId, userId) {
    const prefix = `speakeasy.e2ee.scope.${requireE2eeScopeComponent(serverProfileId, 'serverProfileId')}.${requireE2eeScopeComponent(userId, 'userId')}`;
    return Object.freeze({ custody: `${prefix}.custody`, writer: `${prefix}.writer` });
}
