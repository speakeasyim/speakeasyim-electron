const crypto = require('node:crypto');
const { LOCAL_SEAL_MIN_PASSPHRASE_LENGTH } = require('../shared/localSealContract.mjs');
const RECORD_KEY = '_encrypted_speakeasy-local-seal-passphrase';
const TAG = Buffer.from('spp1');
const CHECK = 'speakeasy-local-seal-check';
const KDF = Object.freeze({ N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });

function createLocalSeal({ safeStorage, getDb }) {
    let record;
    let key = null;
    let creating = false;
    function readRecord() {
        if (record !== undefined) return record;
        const db = getDb();
        if (!db) return null;
        const row = db.prepare('SELECT value FROM preferences WHERE key = ?').get(RECORD_KEY);
        if (!row) { record = null; return record; }
        try {
            const value = JSON.parse(row.value);
            if (Object.keys(value).sort().join(',') !== 'N,check,kdf,p,r,salt,schemaVersion'
                || value.schemaVersion !== 1 || value.kdf !== 'scrypt'
                || value.N !== KDF.N || value.r !== KDF.r || value.p !== KDF.p
                || typeof value.salt !== 'string' || typeof value.check !== 'string'
                || Buffer.from(value.salt, 'base64url').length !== 16
                || Buffer.from(value.salt, 'base64url').toString('base64url') !== value.salt
                || Buffer.from(value.check, 'base64url').length < 32
                || Buffer.from(value.check, 'base64url').toString('base64url') !== value.check
                || !Buffer.from(value.check, 'base64url').subarray(0, 4).equals(TAG)) throw new Error('Invalid record');
            record = value;
            return record;
        } catch (cause) {
            throw Object.assign(new Error('Local protection record is invalid', { cause }), { code: 'LOCAL_SEAL_RECORD_INVALID' });
        }
    }
    function keyringReady() {
        if (!safeStorage.isEncryptionAvailable()) return false;
        if (typeof safeStorage.getSelectedStorageBackend === 'function') {
            const backend = safeStorage.getSelectedStorageBackend();
            if (backend === 'basic_text' || backend === 'unknown') return false;
        }
        return true;
    }
    function status() {
        if (readRecord()) return Object.freeze({ protection: 'passphrase', state: key ? 'ready' : 'locked' });
        return Object.freeze({ protection: 'keyring', state: keyringReady() ? 'ready' : 'unavailable' });
    }
    function canSeal() { return status().state === 'ready'; }
    function sealWithKey(plaintext, sealKey) {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', sealKey, iv);
        cipher.setAAD(TAG);
        return Buffer.concat([TAG, iv, cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
    }
    function openWithKey(bytes, sealKey) {
        const decipher = crypto.createDecipheriv('aes-256-gcm', sealKey, bytes.subarray(4, 16));
        decipher.setAAD(TAG);
        decipher.setAuthTag(bytes.subarray(-16));
        return Buffer.concat([decipher.update(bytes.subarray(16, -16)), decipher.final()]).toString('utf8');
    }
    function seal(plaintext) {
        if (!canSeal()) throw Object.assign(new Error('Local protection is unavailable'), { code: 'LOCAL_SEAL_UNAVAILABLE' });
        return status().protection === 'passphrase' ? sealWithKey(plaintext, key) : safeStorage.encryptString(plaintext);
    }
    function open(bytes) {
        const passphrase = bytes.subarray(0, 4).equals(TAG);
        if (passphrase ? !key : !keyringReady()) return Object.freeze({ status: 'locked', value: null });
        try {
            return Object.freeze({ status: 'readable', value: passphrase ? openWithKey(bytes, key) : safeStorage.decryptString(bytes) });
        } catch (error) {
            return Object.freeze({ status: 'unreadable', value: null, error });
        }
    }
    function derive(passphrase, salt) {
        return new Promise((resolve, reject) => crypto.scrypt(passphrase, salt, 32, KDF, (error, derived) => error ? reject(error) : resolve(derived)));
    }
    async function createPassphrase(passphrase) {
        const current = status();
        if (creating || current.protection !== 'keyring' || current.state !== 'unavailable') return { status: 'not-offered' };
        if ([...passphrase].length < LOCAL_SEAL_MIN_PASSPHRASE_LENGTH) return { status: 'too-short' };
        creating = true;
        try {
            const salt = crypto.randomBytes(16);
            const derived = await derive(passphrase, salt);
            const next = { schemaVersion: 1, kdf: 'scrypt', N: KDF.N, r: KDF.r, p: KDF.p, salt: salt.toString('base64url'), check: sealWithKey(CHECK, derived).toString('base64url') };
            getDb().prepare('INSERT INTO preferences (key, value) VALUES (?, ?)').run(RECORD_KEY, JSON.stringify(next));
            record = next;
            key = derived;
            return { status: 'created' };
        } finally { creating = false; }
    }
    async function unlock(passphrase) {
        const current = status();
        if (current.protection !== 'passphrase' || current.state !== 'locked') return { status: 'not-locked' };
        const derived = await derive(passphrase, Buffer.from(record.salt, 'base64url'));
        try {
            if (openWithKey(Buffer.from(record.check, 'base64url'), derived) !== CHECK) return { status: 'wrong-passphrase' };
        } catch { return { status: 'wrong-passphrase' }; }
        key = derived;
        return { status: 'unlocked' };
    }
    return Object.freeze({ status, canSeal, seal, open, createPassphrase, unlock });
}
module.exports = { createLocalSeal };
