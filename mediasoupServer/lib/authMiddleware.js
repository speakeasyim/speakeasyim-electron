import { getAuth } from './authLoader.js';
import { readBetterAuthSessionTokenFromCookies } from './betterAuthSessionCookies.js';
import { shapeAuthenticatedUser } from './userAvatarService.js';
import { resolveAccountAccess } from './accountAccess.js';
import { getInactiveUserProfileMessage } from './userProfileStatus.js';

// Infrastructure failures (auth loader, better-auth session lookup, profile
// query) must never be rewritten into an authentication verdict. They propagate
// to handleHttpRouteError (registered via fastify.setErrorHandler in server.js),
// which replies 500 and logs the real error. Only genuinely absent or invalid
// credentials produce a 401 / login redirect here.
function getSessionToken(request) {
    return readBetterAuthSessionTokenFromCookies(request.cookies);
}

function getBearerToken(request) {
    const authHeader = request.headers.authorization;
    return authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : null;
}

function getSafeRedirectUrl(request) {
    const rawRedirect = request.url;
    const safeRedirect = (typeof rawRedirect === 'string' && rawRedirect.startsWith('/') && !rawRedirect.startsWith('//'))
        ? rawRedirect
        : '/';
    return encodeURIComponent(safeRedirect);
}

async function resolveRequestAuth(request, { allowBearer = true } = {}) {
    const cacheKey = allowBearer ? '_resolvedAuthWithBearer' : '_resolvedAuthCookieOnly';
    if (request[cacheKey]) {
        return request[cacheKey];
    }

    const sessionToken = getSessionToken(request);
    const bearerToken = allowBearer ? getBearerToken(request) : null;
    const authType = sessionToken ? 'cookie' : (bearerToken ? 'bearer' : null);

    if (!authType) {
        const resolution = {
            sessionToken: null,
            bearerToken: null,
            authType: null,
            user: null,
            session: null,
            accountAccess: null,
            refreshedSessionCookies: []
        };
        request[cacheKey] = resolution;
        return resolution;
    }

    const auth = await getAuth();
    const { headers: authResponseHeaders, response: authSession } = await auth.api.getSession({
        headers: authType === 'cookie'
            ? request.headers
            : { authorization: `Bearer ${bearerToken}` },
        returnHeaders: true
    });

    const resolution = {
        sessionToken,
        bearerToken,
        authType,
        refreshedSessionCookies: authType === 'cookie' ? authResponseHeaders.getSetCookie() : [],
        user: authSession?.user ? shapeAuthenticatedUser(authSession.user) : null,
        session: authSession?.session || null,
        accountAccess: authSession?.user ? await resolveAccountAccess(authSession.user.id) : null
    };
    request[cacheKey] = resolution;
    return resolution;
}

function applyResolvedAuth(request, resolution) {
    if (!resolution?.user) {
        return;
    }

    request.user = resolution.user;
    request.session = resolution.session;
    request.accountAccess = resolution.accountAccess;
}

export async function requireActiveResolvedUser(resolution, reply) {
    const status = resolution.accountAccess?.status ?? 'UNKNOWN';
    if (resolution.accountAccess?.mode === 'normal') {
        return true;
    }

    reply.code(403).send({
        error: getInactiveUserProfileMessage(status),
        status
    });
    return false;
}

const INACTIVE_ACCOUNT_ALLOWED_PATHS = Object.freeze([
    '/auth/waiting-approval',
    '/api/auth/sign-out',
    '/api/auth/get-session',
    '/api/auth/verify-email',
    '/api/auth/send-verification-email',
    '/api/ws-admission-ticket',
    '/auth/login',
    '/auth/register',
    '/auth/forgot-password',
    '/favicon.ico',
    '/webclient', '/webclient/full', '/webclient/shims.js',
    '/client-js/', '/client-css/', '/assets/', '/js/', '/css/'
]);

const PASSWORD_RECOVERY_ALLOWED_PATHS = Object.freeze([
    '/api/auth/change-password',
    '/api/auth/sign-out',
    '/api/auth/get-session',
    '/api/me',
    '/api/ws-admission-ticket',
    '/change-password',
    '/css/',
    '/js/',
    '/favicon.ico'
]);

const ACCOUNT_DELETION_CLEANUP_ALLOWED_PATHS = Object.freeze([
    '/api/me'
]);

function requestPathAllowed(url, allowedPaths) {
    return allowedPaths.some((allowedPath) => allowedPath.endsWith('/')
        ? url.startsWith(allowedPath)
        : url === allowedPath || url.startsWith(`${allowedPath}?`));
}

export function enforceResolvedAccountAccess(request, reply, authContext) {
    if (!authContext.user) {
        return true;
    }
    const accountAccess = authContext.accountAccess;
    if (accountAccess?.mode === 'password_change_required') {
        if (requestPathAllowed(request.url, PASSWORD_RECOVERY_ALLOWED_PATHS)) {
            return true;
        }
        reply.redirect('/change-password');
        return false;
    }
    if (accountAccess?.mode !== 'normal'
        && !(accountAccess?.mode === 'account_deletion_cleanup'
            && requestPathAllowed(request.url, ACCOUNT_DELETION_CLEANUP_ALLOWED_PATHS))
        && !requestPathAllowed(request.url, INACTIVE_ACCOUNT_ALLOWED_PATHS)) {
        reply.redirect('/auth/waiting-approval');
        return false;
    }
    return true;
}

export async function resolveRequestAuthContext(request, options = {}) {
    const resolution = await resolveRequestAuth(request, options);
    applyResolvedAuth(request, resolution);
    return resolution;
}

// Middleware to check if user is authenticated (supports both cookies and bearer tokens)
export async function requireAuth(request, reply) {
    const resolution = await resolveRequestAuth(request);
    const { sessionToken, bearerToken, user } = resolution;

    if (!sessionToken && !bearerToken) {
        reply.code(401).send({ error: 'Not authenticated' });
        return;
    }

    if (sessionToken) {
        if (!user) {
            reply.code(401).send({ error: 'Invalid session' });
            return;
        }
    } else if (bearerToken) {
        if (!user) {
            reply.code(401).send({ error: 'Invalid bearer token' });
            return;
        }
    }

    if (resolution.accountAccess?.mode === 'account_deletion_cleanup'
        && requestPathAllowed(request.url, ACCOUNT_DELETION_CLEANUP_ALLOWED_PATHS)) {
        applyResolvedAuth(request, resolution);
        return;
    }

    if (resolution.accountAccess?.mode === 'password_change_required'
        && requestPathAllowed(request.url, PASSWORD_RECOVERY_ALLOWED_PATHS)) {
        applyResolvedAuth(request, resolution);
        return;
    }

    if (!await requireActiveResolvedUser(resolution, reply)) {
        return;
    }

    applyResolvedAuth(request, resolution);
}

/**
 * Middleware that redirects to login page instead of returning 401 JSON.
 * Used for browser-facing routes where users should be redirected to login.
 * Checks Accept header to distinguish browser requests from API requests.
 */
export async function requireAuthWithRedirect(request, reply) {
    // Check if request accepts HTML (browser vs API client)
    const acceptHeader = request.headers.accept || '';
    const acceptsHtml = acceptHeader.includes('text/html');

    const resolution = await resolveRequestAuth(request);
    const { sessionToken, bearerToken, user } = resolution;

    if (!sessionToken && !bearerToken) {
        if (acceptsHtml) {
            return reply.redirect(`/auth/login?redirect=${getSafeRedirectUrl(request)}`);
        }
        reply.code(401).send({ error: 'Not authenticated' });
        return;
    }

    if (sessionToken) {
        if (!user) {
            if (acceptsHtml) {
                return reply.redirect(`/auth/login?redirect=${getSafeRedirectUrl(request)}`);
            }
            reply.code(401).send({ error: 'Invalid session' });
            return;
        }
    } else if (bearerToken) {
        if (!user) {
            if (acceptsHtml) {
                return reply.redirect(`/auth/login?redirect=${getSafeRedirectUrl(request)}`);
            }
            reply.code(401).send({ error: 'Invalid bearer token' });
            return;
        }
    }

    if (resolution.accountAccess?.mode === 'account_deletion_cleanup'
        && requestPathAllowed(request.url, ACCOUNT_DELETION_CLEANUP_ALLOWED_PATHS)) {
        applyResolvedAuth(request, resolution);
        return;
    }

    if (!await requireActiveResolvedUser(resolution, reply)) {
        return;
    }

    applyResolvedAuth(request, resolution);
}

// Middleware to optionally load user if authenticated
export async function loadUser(request, reply) {
    if (request.user && request.session) {
        return;
    }

    if (!getSessionToken(request)) {
        return;
    }

    const resolution = await resolveRequestAuth(request, { allowBearer: false });
    if (resolution.user) {
        applyResolvedAuth(request, resolution);
    }
}
 

export function applyRefreshedSessionCookies(reply, authContext) {
    for (const cookie of authContext.refreshedSessionCookies) reply.header('set-cookie', cookie);
}
