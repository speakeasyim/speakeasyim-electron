import policy from './e2eeRootDelegationValidityPolicy.json' with { type: 'json' };

if (Object.keys(policy).length !== 1 || !Number.isSafeInteger(policy.clockSkewMs) || policy.clockSkewMs <= 0) {
  throw new TypeError('Root delegation validity policy must contain a positive integer clockSkewMs');
}

const ROOT_DELEGATION_CLOCK_SKEW_MS = policy.clockSkewMs;

function timestampMillis(field, value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) {
    throw new TypeError(`${field} must be a canonical UTC millisecond timestamp`);
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== value) {
    throw new TypeError(`${field} must be a valid canonical UTC millisecond timestamp`);
  }
  return milliseconds;
}

export function rootDelegationValidityRefusal(certificate, now) {
  const issuedAtMs = timestampMillis('issuedAt', certificate.issuedAt);
  const nowMs = timestampMillis('now', now);
  if (nowMs < issuedAtMs - ROOT_DELEGATION_CLOCK_SKEW_MS) {
    return 'certificate-not-yet-valid';
  }
  return null;
}

export function rootDelegationRefusalForError(error) {
  if (error?.code === 'root_signing_certificate_not_yet_valid') {
    return 'certificate-not-yet-valid';
  }
  return null;
}
