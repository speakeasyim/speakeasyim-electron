export const REGISTRATION_POLICY_FIELDS = Object.freeze(['inviteCodeRequired']);

export function assertExactRegistrationPolicyDTO(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('RegistrationPolicyDTO must be an object');
  }
  const expected = new Set(REGISTRATION_POLICY_FIELDS);
  const unexpected = Object.keys(value).filter((field) => !expected.has(field));
  const missing = REGISTRATION_POLICY_FIELDS.filter(
    (field) => !Object.prototype.hasOwnProperty.call(value, field)
  );
  if (unexpected.length > 0 || missing.length > 0) {
    throw new TypeError(
      `RegistrationPolicyDTO fields must be exactly ${REGISTRATION_POLICY_FIELDS.join(',')}`
    );
  }
  if (typeof value.inviteCodeRequired !== 'boolean') {
    throw new TypeError('RegistrationPolicyDTO.inviteCodeRequired must be a boolean');
  }
  return Object.freeze({ inviteCodeRequired: value.inviteCodeRequired });
}
