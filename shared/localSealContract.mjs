export const LOCAL_SEAL_MIN_PASSPHRASE_LENGTH = 8;
const LOCAL_SEAL_STATES = Object.freeze({ keyring: ['ready', 'unavailable'], passphrase: ['ready', 'locked'] });
const LOCAL_SEAL_RESULTS = Object.freeze({ create: ['created', 'too-short', 'not-offered'], unlock: ['unlocked', 'wrong-passphrase', 'not-locked'] });
export function assertLocalSealStatus(value) {
    if (!value || Object.keys(value).sort().join(',') !== 'protection,state'
        || !Object.hasOwn(LOCAL_SEAL_STATES, value.protection)
        || !LOCAL_SEAL_STATES[value.protection].includes(value.state)) throw new Error('Invalid local seal status');
    return value;
}
export function assertLocalSealResult(value, action) {
    if (!value || Object.keys(value).join(',') !== 'status'
        || !Object.hasOwn(LOCAL_SEAL_RESULTS, action)
        || !LOCAL_SEAL_RESULTS[action].includes(value.status)) throw new Error('Invalid local seal result');
    return value;
}
