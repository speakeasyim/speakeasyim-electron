export const ACTIVE_USER_PROFILE_STATUS = 'ACTIVE';

export function isActiveUserProfileStatus(status) {
  return status === ACTIVE_USER_PROFILE_STATUS;
}

export function getInactiveUserProfileMessage(status) {
  switch (status) {
    case 'PENDING_EMAIL_VERIFICATION':
      return 'Verify your email address before signing in.';
    case 'PENDING_MANUAL_APPROVAL':
      return 'Your account is awaiting administrator approval.';
    default:
      return 'Your account is not active.';
  }
}
