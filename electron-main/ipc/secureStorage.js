const crypto = require('crypto');

function createSecureStorageIpc({
    ipcMain,
    validateSender,
    createIpcSenderRejectedError,
    validateExactObjectPayload,
    getAuthService,
    safeStorageKeyDurability
}) {
    if (!ipcMain || typeof ipcMain.handle !== 'function') {
        throw new Error('[createSecureStorageIpc] missing dependency: ipcMain');
    }
    if (typeof validateSender !== 'function') {
        throw new Error('[createSecureStorageIpc] missing dependency: validateSender');
    }
    if (typeof createIpcSenderRejectedError !== 'function') {
        throw new Error('[createSecureStorageIpc] missing dependency: createIpcSenderRejectedError');
    }
    if (typeof validateExactObjectPayload !== 'function') {
        throw new Error('[createSecureStorageIpc] missing dependency: validateExactObjectPayload');
    }
    if (typeof getAuthService !== 'function') {
        throw new Error('[createSecureStorageIpc] missing dependency: getAuthService');
    }
    if (!safeStorageKeyDurability || typeof safeStorageKeyDurability.awaitDurable !== 'function') {
        throw new Error('[createSecureStorageIpc] missing dependency: safeStorageKeyDurability');
    }

    function validateE2eeSealedStorageKey(value) {
        if (typeof value !== 'string' || value.length === 0) {
            throw new Error('sealedStorageKey is required');
        }
        if (value.includes('=') || !/^[A-Za-z0-9_-]+$/.test(value)) {
            throw new Error('sealedStorageKey must be unpadded base64url');
        }
        return Buffer.from(value, 'base64url');
    }

    const E2EE_SEALED_STORAGE_KEY_SCHEMA_VERSION = 4;

    function requireE2eeStorageKeyScope(payload, channelName) {
        const serverProfileId = payload.serverProfileId;
        const userId = payload.userId;
        if (typeof serverProfileId !== 'string' || serverProfileId.trim().length === 0) {
            throw new Error(`${channelName} serverProfileId is required`);
        }
        if (typeof userId !== 'string' || userId.trim().length === 0) {
            throw new Error(`${channelName} userId is required`);
        }
        return { serverProfileId, userId };
    }

    function requireVerifiedSessionContext(scope) {
        const authService = getAuthService();
        const verifiedContext = authService.getVerifiedSessionContext();
        if (
            !verifiedContext
            || typeof verifiedContext !== 'object'
            || typeof verifiedContext.authServerProfileId !== 'string'
            || typeof verifiedContext.authServerUrl !== 'string'
        ) {
            return { status: 'VerifyUnavailable' };
        }
        if (verifiedContext.userId !== scope.userId) return { status: 'Unreadable' };
        return verifiedContext;
    }

    async function verifyScope(scope, channelName) {
        const admitted = requireVerifiedSessionContext(scope, channelName);
        if (admitted.status) return admitted;
        const result = await getAuthService().verifyE2eeStorageScope(scope.serverProfileId);
        if (requireVerifiedSessionContext(scope, channelName) !== admitted) {
            return { status: 'VerifyUnavailable' };
        }
        if (result.status === 'unavailable') {
            return { status: 'VerifyUnavailable' };
        }
        if (result.status !== 'ok') return { status: 'Unreadable' };
        return admitted;
    }

    function sealStorageKey(scope, storageKey) {
        return getAuthService().getLocalSeal().seal(JSON.stringify({
            schemaVersion: E2EE_SEALED_STORAGE_KEY_SCHEMA_VERSION,
            e2eeServerProfileId: scope.serverProfileId,
            userId: scope.userId,
            storageKey
        })).toString('base64url');
    }

    ipcMain.handle('e2ee-create-profile-storage-key', async (event, payload) => {
        if (!validateSender(event.senderFrame, 'e2ee-create-profile-storage-key')) {
            throw createIpcSenderRejectedError('e2ee-create-profile-storage-key');
        }
        validateExactObjectPayload(payload, ['serverProfileId', 'userId'], 'e2ee-create-profile-storage-key');
        const scope = requireE2eeStorageKeyScope(payload, 'e2ee-create-profile-storage-key');
        if (!getAuthService().getLocalSeal().canSeal()) return { status: 'AuthUnavailable' };
        const admittedContext = await verifyScope(scope, 'e2ee-create-profile-storage-key');
        if (admittedContext.status) return admittedContext;
        const persistence = await getAuthService().awaitAuthPersistence({
            serverProfileId: admittedContext.authServerProfileId,
            serverUrl: admittedContext.authServerUrl
        });
        if (persistence.status === 'retired') {
            return { status: 'VerifyUnavailable' };
        }
        if (persistence.status !== 'saved') {
            return { status: 'AuthUnavailable' };
        }
        await safeStorageKeyDurability.awaitDurable();
        const verifiedContext = requireVerifiedSessionContext(scope, 'e2ee-create-profile-storage-key');
        if (verifiedContext !== admittedContext) {
            return { status: 'VerifyUnavailable' };
        }

        const storageKey = crypto.randomBytes(32).toString('base64url');
        const sealedStorageKey = sealStorageKey(scope, storageKey);
        return { status: 'Opened', storageKey, sealedStorageKey };
    });

    ipcMain.handle('e2ee-open-profile-storage-key', async (event, payload) => {
        if (!validateSender(event.senderFrame, 'e2ee-open-profile-storage-key')) {
            throw createIpcSenderRejectedError('e2ee-open-profile-storage-key');
        }
        validateExactObjectPayload(payload, ['sealedStorageKey', 'serverProfileId', 'userId'], 'e2ee-open-profile-storage-key');
        const scope = requireE2eeStorageKeyScope(payload, 'e2ee-open-profile-storage-key');
        const encrypted = validateE2eeSealedStorageKey(payload.sealedStorageKey);
        const opened = getAuthService().getLocalSeal().open(encrypted);
        if (opened.status === 'locked') return { status: 'VerifyUnavailable' };
        if (opened.status === 'unreadable') return { status: 'Unreadable' };
        const localContext = getAuthService().getLocalAccountContext();
        if (localContext?.userId !== scope.userId) {
            return { status: 'Unreadable' };
        }

        let sealedPayload;
        try {
            sealedPayload = JSON.parse(opened.value);
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            return { status: 'Unreadable' };
        }
        if (
            !sealedPayload
            || typeof sealedPayload !== 'object'
            || Array.isArray(sealedPayload)
            || ![3, E2EE_SEALED_STORAGE_KEY_SCHEMA_VERSION].includes(sealedPayload.schemaVersion)
        ) {
            return { status: 'Unreadable' };
        }
        const expectedFields = sealedPayload.schemaVersion === 3
            ? 'authServerProfileId,authServerUrl,e2eeServerProfileId,schemaVersion,storageKey,userId'
            : 'e2eeServerProfileId,schemaVersion,storageKey,userId';
        if (Object.keys(sealedPayload).sort().join(',') !== expectedFields
            || sealedPayload.e2eeServerProfileId !== scope.serverProfileId
            || sealedPayload.userId !== scope.userId
            || (sealedPayload.schemaVersion === 3 && (typeof sealedPayload.authServerProfileId !== 'string'
                || typeof sealedPayload.authServerUrl !== 'string'))) {
            return { status: 'Unreadable' };
        }
        if (typeof sealedPayload.storageKey !== 'string' || !/^[A-Za-z0-9_-]+$/.test(sealedPayload.storageKey)) {
            return { status: 'Unreadable' };
        }
        const storageKeyBytes = Buffer.from(sealedPayload.storageKey, 'base64url');
        if (storageKeyBytes.length !== 32 || storageKeyBytes.toString('base64url') !== sealedPayload.storageKey) {
            return { status: 'Unreadable' };
        }
        if (sealedPayload.schemaVersion === 3) {
            if (!getAuthService().getLocalSeal().canSeal()) return { status: 'VerifyUnavailable' };
            const admitted = await verifyScope(scope, 'e2ee-open-profile-storage-key');
            if (admitted.status) return admitted;
            await safeStorageKeyDurability.awaitDurable();
            if (requireVerifiedSessionContext(scope, 'e2ee-open-profile-storage-key') !== admitted) return { status: 'VerifyUnavailable' };
            return { status: 'Opened', storageKey: sealedPayload.storageKey, sealedStorageKey: sealStorageKey(scope, sealedPayload.storageKey) };
        }
        return { status: 'Opened', storageKey: sealedPayload.storageKey, sealedStorageKey: payload.sealedStorageKey };
    });

    return Object.freeze({});
}

module.exports = {
    createSecureStorageIpc
};
