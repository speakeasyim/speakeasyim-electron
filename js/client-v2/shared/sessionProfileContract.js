import { parseOpaqueId, parseServerProfileId, parseBetterAuthId } from '../../../shared/idFamilyContract.mjs';
import { ServerOriginUtils } from '../../utils.js';

function normalizeRequiredText(value, fieldName, context) {
    if (typeof value !== 'string') {
        throw new Error(`[ClientV2] ${context} requires ${fieldName}`);
    }
    const trimmed = value.trim();
    if (!trimmed) {
        throw new Error(`[ClientV2] ${context} requires ${fieldName}`);
    }
    return trimmed;
}

export function requireCanonicalServerProfile(profile, context = 'server profile') {
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
        throw new Error(`[ClientV2] ${context} is required`);
    }

    return Object.freeze({
        id: parseOpaqueId(profile.id),
        name: normalizeRequiredText(profile.name, 'name', context),
        host: normalizeRequiredText(profile.host, 'host', context),
        port: normalizeRequiredText(profile.port, 'port', context)
    });
}

/**
 * canonical client-profile → E2EE-scope mapping entries, recorded from
 * the welcome payload and consumed by server-profile removal cleanup.
 */
export function normalizeServerProfileE2eeScope(scope, context = 'server profile') {
    if (!scope || typeof scope !== 'object' || Array.isArray(scope)) {
        throw new Error(`[ClientV2] ${context} e2eeScope must be an object`);
    }
    const keys = Object.keys(scope).sort();
    if (keys.length !== 2 || keys[0] !== 'serverProfileId' || keys[1] !== 'userId') {
        throw new Error(`[ClientV2] ${context} e2eeScope must be exactly { serverProfileId, userId }`);
    }
    return {
        serverProfileId: parseServerProfileId(scope.serverProfileId),
        userId: parseBetterAuthId(scope.userId)
    };
}

export function normalizeServerProfileE2eeScopes(value, context = 'server profile') {
    if (value === null || value === undefined) {
        return [];
    }
    if (!Array.isArray(value)) {
        throw new Error(`[ClientV2] ${context} e2eeScopes must be an array`);
    }
    const normalized = [];
    const seen = new Set();
    value.forEach((scope) => {
        const normalizedScope = normalizeServerProfileE2eeScope(scope, context);
        const dedupeKey = `${normalizedScope.serverProfileId}::${normalizedScope.userId}`;
        if (seen.has(dedupeKey)) {
            return;
        }
        seen.add(dedupeKey);
        normalized.push(normalizedScope);
    });
    return normalized;
}

export function createProfileServerUrl(profile, context = 'server profile') {
    const canonicalProfile = requireCanonicalServerProfile(profile, context);
    const serverUrl = ServerOriginUtils.buildServerBaseUrl(canonicalProfile.host, canonicalProfile.port);
    if (!serverUrl) {
        throw new Error(`[ClientV2] ${context} has an invalid host or port`);
    }
    return ServerOriginUtils.stripTrailingSlash(serverUrl);
}

export function createProfileAuthScope(profile, context = 'server profile') {
    const canonicalProfile = requireCanonicalServerProfile(profile, context);
    return Object.freeze({
        serverProfileId: canonicalProfile.id,
        serverUrl: createProfileServerUrl(canonicalProfile, context)
    });
}
