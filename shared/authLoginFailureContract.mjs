export const AUTH_LOGIN_FAILURE_CODES = Object.freeze([
    'AUTH_SERVER_UNREACHABLE', 'AUTH_SERVER_UNAVAILABLE', 'AUTH_RATE_LIMITED',
    'AUTH_CREDENTIALS_REJECTED', 'AUTH_SERVER_CERTIFICATE_REJECTED', 'ACCOUNT_INACTIVE'
]);

export function assertLoginFailureResult(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'error,success' || value.success !== false
        || !value.error || typeof value.error !== 'object' || Array.isArray(value.error) || Object.keys(value.error).sort().join(',') !== 'code,message'
        || (value.error.code !== null && !AUTH_LOGIN_FAILURE_CODES.includes(value.error.code))
        || typeof value.error.message !== 'string' || !value.error.message.trim()) {
        throw new TypeError('Invalid login failure result');
    }
    return value;
}
