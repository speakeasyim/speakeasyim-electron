import { assertExactObject, validateBase64Url } from './wireContracts.js';

export function createDeviceIdentityProfileStorage({ electronBridge } = {}) {
    for (const name of ['e2eeCreateProfileStorageKey', 'e2eeOpenProfileStorageKey']) {
        if (typeof electronBridge?.[name] !== 'function') {
            throw new Error(`[DeviceIdentityProfileStorage] bridge ${name} is required`);
        }
    }
    async function createProfileStorageKey(serverProfileId, userId, signal) {
        const created = await electronBridge.e2eeCreateProfileStorageKey({ serverProfileId, userId }, { signal });
        if (created.status === 'AuthUnavailable') {
            throw Object.assign(new Error('Your sign-in could not be saved on this device. Check disk availability and retry saving your sign-in.'),
                { code: 'AUTH_STORAGE_UNAVAILABLE' });
        }
        if (created.status !== 'Opened') return created;
        assertExactObject(created, ['status', 'storageKey', 'sealedStorageKey'], 'e2eeCreateProfileStorageKey result');
        validateBase64Url(created.storageKey, 'storageKey');
        validateBase64Url(created.sealedStorageKey, 'sealedStorageKey');
        return created;
    }
    async function openSealedStorageKey(serverProfileId, userId, sealedStorageKey, signal) {
        try {
            validateBase64Url(sealedStorageKey, 'sealedStorageKey');
        } catch (cause) {
            const error = new Error('E2EE_SEALED_STORAGE_KEY_UNREADABLE: sealed E2EE storage key is malformed', { cause });
            error.code = 'E2EE_SEALED_STORAGE_KEY_UNREADABLE';
            throw error;
        }
        const opened = await electronBridge.e2eeOpenProfileStorageKey({ serverProfileId, userId, sealedStorageKey }, { signal });
        if (opened.status !== 'Opened') return opened;
        assertExactObject(opened, ['status', 'storageKey', 'sealedStorageKey'], 'e2eeOpenProfileStorageKey result');
        const canonicalSealedStorageKey = validateBase64Url(opened.sealedStorageKey, 'sealedStorageKey');
        return { status: 'Opened', storageKey: validateBase64Url(opened.storageKey, 'storageKey'), sealedStorageKey: canonicalSealedStorageKey };
    }
    return Object.freeze({ createProfileStorageKey, openSealedStorageKey });
}
