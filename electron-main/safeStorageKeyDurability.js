const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const LOCAL_STATE_FILE_NAME = 'Local State';
const SAFE_STORAGE_KEY_POLL_INTERVAL_MS = 200;
const SAFE_STORAGE_KEY_DURABILITY_DEADLINE_MS = 30000;
const SAFE_STORAGE_KEY_NOT_DURABLE = 'SAFE_STORAGE_KEY_NOT_DURABLE';

function createSafeStorageKeyNotDurableError(message) {
    const error = new Error(message);
    error.code = SAFE_STORAGE_KEY_NOT_DURABLE;
    return error;
}

function localStateHoldsOsCryptKey(localStatePath) {
    let text;
    try {
        text = fs.readFileSync(localStatePath, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
    }
    const localState = JSON.parse(text);
    const encryptedKey = localState.os_crypt?.encrypted_key;
    return typeof encryptedKey === 'string' && encryptedKey.length > 0;
}

function createSafeStorageKeyDurability({ platform, getLocalStatePath }) {
    let durable = platform !== 'win32';
    let pending = null;

    function pollLocalState() {
        return new Promise((resolve, reject) => {
            const startedAt = Date.now();
            const check = () => {
                let persisted;
                try {
                    persisted = localStateHoldsOsCryptKey(getLocalStatePath());
                } catch (error) {
                    reject(error);
                    return;
                }
                if (persisted) {
                    durable = true;
                    resolve();
                    return;
                }
                if (Date.now() - startedAt >= SAFE_STORAGE_KEY_DURABILITY_DEADLINE_MS) {
                    reject(createSafeStorageKeyNotDurableError(
                        'This device could not save its encryption key, so your sign-in was not stored. Check that the disk has free space and is not read-only, then try again.'
                    ));
                    return;
                }
                setTimeout(check, SAFE_STORAGE_KEY_POLL_INTERVAL_MS);
            };
            check();
        });
    }

    function awaitDurable() {
        if (pending !== null) return pending;
        if (durable) return Promise.resolve();
        if (pending === null) {
            pending = pollLocalState().finally(() => {
                pending = null;
            });
        }
        return pending;
    }

    function isDurable() {
        if (!durable) {
            durable = localStateHoldsOsCryptKey(getLocalStatePath());
        }
        return durable;
    }

    return Object.freeze({ awaitDurable, isDurable });
}

const safeStorageKeyDurability = createSafeStorageKeyDurability({
    platform: process.platform,
    getLocalStatePath: () => path.join(app.getPath('userData'), LOCAL_STATE_FILE_NAME)
});

module.exports = {
    SAFE_STORAGE_KEY_NOT_DURABLE,
    safeStorageKeyDurability
};
