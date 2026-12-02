import { isPlainObject, requireString } from './wireValidation.js';

export function base64UrlEncode(bytes) {
    let binary = '';
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let offset = 0; offset < view.length; offset += 0x8000) {
        const slice = view.subarray(offset, offset + 0x8000);
        binary += String.fromCharCode(...slice);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlDecode(value, fieldName) {
    const normalized = requireString(value, fieldName);
    const padded = normalized.replace(/-/g, '+').replace(/_/g, '/').padEnd(
        Math.ceil(normalized.length / 4) * 4,
        '='
    );
    try {
        const binary = atob(padded);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
        return bytes;
    } catch {
        throw new Error(`[MLSGroupManager] ${fieldName} must be base64url`);
    }
}

export async function sha256Base64Url(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return base64UrlEncode(new Uint8Array(digest));
}

export function decodeAuthenticatedDataJson(encoded, fieldName) {
    const bytes = base64UrlDecode(encoded, fieldName);
    try {
        return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
        throw new Error(`[MLSGroupManager] ${fieldName} must decode to JSON`);
    }
}

export function canonicalJson(value, fields) {
    return JSON.stringify(Object.fromEntries(fields.map((field) => [field, value[field]])));
}

export function canonicalBase64UrlJson(value, fields) {
    return base64UrlEncode(new TextEncoder().encode(canonicalJson(value, fields)));
}

export function describeObjectKeys(value) {
    if (!isPlainObject(value)) {
        return '(non-object)';
    }
    return Object.keys(value).sort().join(',');
}

export function describeAuthorityDevice(authority) {
    if (!isPlainObject(authority)) {
        return 'authority=(non-object)';
    }
    const devices = Array.isArray(authority.devices) ? authority.devices : [];
    const firstDevice = devices[0] || null;
    const credential = isPlainObject(firstDevice?.credential) ? firstDevice.credential : null;
    return (
        `authorityDeviceCount=${devices.length} ` +
        `firstDeviceKeys=${describeObjectKeys(firstDevice)} ` +
        `firstCredentialKeys=${describeObjectKeys(credential)}`
    );
}

const DEVICE_CREDENTIAL_BINDING_FIELDS = Object.freeze([
    'serverProfileId', 'userId', 'deviceId', 'deviceIdentityPublicKey', 'userIdentityPublicKey', 'userIdentityGeneration', 'createdAt'
]);

export function deviceCredentialSignaturePayload(credential) {
    return canonicalBase64UrlJson(credential, DEVICE_CREDENTIAL_BINDING_FIELDS);
}
