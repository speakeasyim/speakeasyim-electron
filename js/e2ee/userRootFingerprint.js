import { base64UrlDecode } from './mlsGroup/encoding.js';

const FINGERPRINT_DOMAIN = 'speakeasy-user-root-fingerprint-v1';
const FINGERPRINT_GROUP_COUNT = 5;

export async function deriveUserRootFingerprint(rootPublicKey) {
    const keyBytes = base64UrlDecode(rootPublicKey, 'deriveUserRootFingerprint.rootPublicKey');
    const domainBytes = new TextEncoder().encode(`${FINGERPRINT_DOMAIN}|`);
    const input = new Uint8Array(domainBytes.length + keyBytes.length);
    input.set(domainBytes, 0);
    input.set(keyBytes, domainBytes.length);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
    const groups = [];
    for (let index = 0; index < FINGERPRINT_GROUP_COUNT; index += 1) {
        const value = (digest[index * 2] << 8) | digest[index * 2 + 1];
        groups.push(String(value).padStart(5, '0'));
    }
    return groups.join(' ');
}
