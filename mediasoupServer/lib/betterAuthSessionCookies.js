const SECURE_SESSION_COOKIE_NAME = '__Secure-better-auth.session_token';
const DEVELOPMENT_SESSION_COOKIE_NAME = 'better-auth.session_token';

function readSessionCookie(cookies, cookieName) {
  if (!cookies || typeof cookies !== 'object') {
    return null;
  }

  const value = cookies[cookieName];
  if (typeof value !== 'string' || value.trim() === '') {
    return null;
  }

  return value;
}

export function readBetterAuthSessionTokenFromCookies(cookies) {
  const secureToken = readSessionCookie(cookies, SECURE_SESSION_COOKIE_NAME);
  if (secureToken) {
    return secureToken;
  }

  const developmentToken = readSessionCookie(cookies, DEVELOPMENT_SESSION_COOKIE_NAME);
  if (developmentToken) {
    return developmentToken;
  }

  return null;
}
