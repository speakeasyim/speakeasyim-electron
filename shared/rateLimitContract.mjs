export const RATE_LIMIT_EXCEEDED_CODE = 'RATE_LIMIT_EXCEEDED';
export const E2EE_DELIVERY_RATE_LIMIT_POLICY_ID = 'ws.e2ee.delivery';
export const E2EE_IDENTITY_RATE_LIMIT_POLICY_ID = 'ws.e2ee.identity';
export const DIRECTORY_READ_RATE_LIMIT_POLICY_ID = 'ws.directory.read';
export const AUTHENTICATED_INGRESS_RATE_LIMIT_POLICY_ID = 'ws.authenticated.ingress';

export function rateLimitRetryAfterMs(error, policyId) {
    if (error?.code !== RATE_LIMIT_EXCEEDED_CODE || error.details?.policyId !== policyId) return null;
    const { retryAfterMs, windowMs } = error.details;
    if (!Number.isSafeInteger(windowMs) || windowMs <= 0) return null;
    if (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0 || retryAfterMs > windowMs) return null;
    return retryAfterMs;
}
