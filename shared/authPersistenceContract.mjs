export function assertAuthPersistenceStatus(value, authScope) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).sort().join(',') !== 'authScope,code,status'
        || !value.authScope || typeof value.authScope !== 'object' || Array.isArray(value.authScope)
        || Object.keys(value.authScope).sort().join(',') !== 'serverProfileId,serverUrl'
        || value.authScope.serverProfileId !== authScope.serverProfileId
        || value.authScope.serverUrl !== authScope.serverUrl
        || !['saved', 'storage-unavailable', 'retired'].includes(value.status)
        || value.code !== (value.status === 'storage-unavailable' ? 'AUTH_STORAGE_UNAVAILABLE' : null)) {
        throw new Error('Invalid auth persistence status');
    }
    return value;
}

export const SAFE_STORAGE_KEY_LOST = 'SAFE_STORAGE_KEY_LOST';

export function assertStoredSessionOutcome(value) {
    if (value !== null && value !== SAFE_STORAGE_KEY_LOST) {
        throw new Error('Invalid stored session outcome');
    }
    return value;
}
