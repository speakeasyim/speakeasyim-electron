import { parseServerProfileId, parseBetterAuthId } from '../../shared/idFamilyContract.mjs';
import { normalizeRecoveryPhraseForComparison, encodeBase64UrlJson } from './recoveryContracts.js';

export const RECOVERY_KEY_TOKEN_PREFIX = 'speakeasy-recovery-key-v1.';

function validateKey({ serverProfileId, userId, recoverySecret, recoveryPhrase }) {
    parseServerProfileId(serverProfileId);
    parseBetterAuthId(userId);
    if (typeof recoverySecret !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(recoverySecret)) throw new TypeError('Invalid recovery secret');
    const decoded = atob(recoverySecret.replace(/-/g, '+').replace(/_/g, '/') + '=');
    if (decoded.length !== 32 || btoa(decoded).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '') !== recoverySecret) throw new TypeError('Invalid recovery secret');
    if (typeof recoveryPhrase !== 'string' || recoveryPhrase !== normalizeRecoveryPhraseForComparison(recoveryPhrase) || !/^[a-z]+( [a-z]+){11}$/u.test(recoveryPhrase)) throw new TypeError('Invalid recovery phrase');
    return { serverProfileId, userId, recoverySecret, recoveryPhrase };
}

export function generateRecoverySecret() {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

export function createRecoveryKeyToken(key) {
    return RECOVERY_KEY_TOKEN_PREFIX + encodeBase64UrlJson(validateKey(key));
}

export function parseRecoveryKeyToken(text, { serverProfileId, userId }) {
    try {
        if (typeof text !== 'string') return { status: 'malformed' };
        const normalized = text.replace(/[\t\n\v\f\r ]/g, '');
        if (!normalized.startsWith(RECOVERY_KEY_TOKEN_PREFIX)) return { status: 'malformed' };
        const encoded = normalized.slice(RECOVERY_KEY_TOKEN_PREFIX.length);
        if (!/^[A-Za-z0-9_-]+$/u.test(encoded) || encoded.length % 4 === 1) return { status: 'malformed' };
        const binary = atob(encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - encoded.length % 4) % 4));
        const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
        const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'recoveryPhrase,recoverySecret,serverProfileId,userId') return { status: 'malformed' };
        const key = validateKey(value);
        if (key.serverProfileId !== serverProfileId || key.userId !== userId) return { status: 'other-account' };
        return { status: 'ok', key: Object.freeze(key) };
    } catch {
        return { status: 'malformed' };
    }
}

export function recoveryKeysEqual(a, b) {
    return a.serverProfileId === b.serverProfileId && a.userId === b.userId && a.recoverySecret === b.recoverySecret && a.recoveryPhrase === b.recoveryPhrase;
}
