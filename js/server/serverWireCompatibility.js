import wireProtocol from '../../shared/wireProtocol.json' with { type: 'json' };

export const CLIENT_WIRE_COMPATIBILITY_EPOCH = wireProtocol.wireCompatibilityEpoch;

function compatibility(outcome, reason, serverWireCompatibilityEpoch) {
    return Object.freeze({ outcome, reason, serverWireCompatibilityEpoch });
}

export function classifyServerHealth(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.status !== 'ok') return compatibility('unavailable', 'health-invalid', null);
    const version = body.wireCompatibilityEpoch;
    if (!Number.isSafeInteger(version) || version < 1) return compatibility('unavailable', 'health-invalid', null);
    if (version < CLIENT_WIRE_COMPATIBILITY_EPOCH) return compatibility('server-older', null, version);
    if (version > CLIENT_WIRE_COMPATIBILITY_EPOCH) return compatibility('client-older', null, version);
    return compatibility('compatible', null, version);
}

export async function readServerWireCompatibility({ fetch, serverUrl, signal }) {
    const response = await fetch(`${serverUrl}/health`, { method: 'GET', credentials: 'omit', cache: 'no-store', headers: { Accept: 'application/json' }, signal });
    if (!response.ok) return compatibility('unavailable', 'health-unavailable', null);
    let body;
    try {
        body = await response.json();
    } catch (error) {
        if (error instanceof SyntaxError) return compatibility('unavailable', 'health-invalid', null);
        throw error;
    }
    return classifyServerHealth(body);
}
