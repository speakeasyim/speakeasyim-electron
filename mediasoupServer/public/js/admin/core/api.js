// Fetch/auth helper utilities shared across admin sections.
export function readTrimmedText(value) {
    return typeof value === 'string' ? value.trim() : '';
}

export async function parseAdminErrorResponse(response, fallbackMessage) {
    const error = await response.json().catch(() => ({}));
    const details = [];
    if (error.roomId) {
        details.push(`roomId=${error.roomId}`);
    }
    if (error.userId) {
        details.push(`userId=${error.userId}`);
    }
    if (error.deviceId) {
        details.push(`deviceId=${error.deviceId}`);
    }
    const message = error.error || fallbackMessage;
    return details.length > 0 ? `${message} (${details.join(', ')})` : message;
}

export function resolveFirstText(values, fallback) {
    for (const value of values) {
        const text = readTrimmedText(value);
        if (text) {
            return text;
        }
    }
    return fallback;
}

function readAdminBearerToken() {
    return readTrimmedText(sessionStorage.getItem('authToken'));
}

export function buildAdminAuthHeaders(accept = null) {
    const bearerToken = readAdminBearerToken();
    const headers = {};
    if (accept) {
        headers.Accept = accept;
    }
    if (bearerToken) {
        headers.Authorization = `Bearer ${bearerToken}`;
    }
    return headers;
}
