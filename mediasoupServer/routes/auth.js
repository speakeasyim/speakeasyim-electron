import { httpIdValidation } from './api/shared/httpValidation.js';
import { parseUuidId, parseBase64UrlId, parseSocialProviderId, parseOpaqueId } from '../../shared/idFamilyContract.mjs';
import { renderTemplateFile, renderResetPasswordTemplate } from '../lib/templateEngine.js';
import { getAppFeature } from '../lib/appFeatures.js';
import { getConfiguredSocialProviderMetadata, isSocialProvidersRuntimeEnabled, setupAuth } from '../auth.js';
import {
    beginDesktopSocialFlow,
    createDesktopSocialFlow,
    DesktopSocialFlowCapacityError,
    exchangeDesktopSocialCode,
    failDesktopSocialBegin,
    markDesktopSocialFlowAwaitingOAuth,
    presentDesktopSocialFlow
} from '../lib/socialDesktopBridge.js';
import {
    DESKTOP_SOCIAL_FLOW_ID_STATE_FIELD,
    DESKTOP_SOCIAL_OAUTH_BINDING_STATE_FIELD
} from '../lib/socialDesktopOAuthCallback.js';
import { resolveHttpClientIp } from '../lib/httpClientIp.js';
import { getCanonicalServerOrigin, hasCanonicalServerHost } from '../lib/serverOrigin.js';
import { RATE_LIMIT_POLICY_IDS } from '../lib/rateLimitPolicies.js';
import { createHttpRateLimitPreHandler } from '../lib/rateLimitService.js';
import {
    assertExactHttpBody,
    assertExactHttpQuery,
    assertExactObjectFields
} from './api/shared/httpValidation.js';

const SOCIAL_PROVIDER_AVAILABILITY_CACHE_TTL_MS = 1000;

let cachedSocialProviderAvailability = null;
let cachedSocialProviderAvailabilityExpiresAt = 0;
let socialProviderAvailabilityPromise = null;

const DESKTOP_SOCIAL_START_BODY_FIELDS = Object.freeze([
    'provider',
    'redirectUri',
    'state',
    'codeChallenge',
    'codeChallengeMethod',
    'inviteCode'
]);
const DESKTOP_SOCIAL_START_RESPONSE_FIELDS = Object.freeze(['authorizationUrl', 'expiresAt']);
const DESKTOP_SOCIAL_FLOW_QUERY_FIELDS = Object.freeze(['flow', 'secret']);
const DESKTOP_SOCIAL_CALLBACK_QUERY_FIELDS = Object.freeze(['flow', 'handle', 'error', 'error_description']);
const DESKTOP_SOCIAL_EXCHANGE_BODY_FIELDS = Object.freeze(['code', 'redirectUri', 'codeVerifier']);

function createBetterAuthRequestHeaders(requestHeaders = {}) {
    const headers = new Headers();
    for (const [name, value] of Object.entries(requestHeaders)) {
        if (Array.isArray(value)) {
            value.forEach((entry) => headers.append(name, String(entry)));
        } else if (value !== undefined) {
            headers.append(name, String(value));
        }
    }
    return headers;
}

function requireProviderRedirect(response) {
    if (!(response instanceof Response)) {
        throw new TypeError('Social provider sign-in did not return an HTTP response');
    }
    if (response.status !== 200) {
        throw new TypeError('Social provider sign-in did not return the expected authorization response');
    }
    const location = response.headers.get('location');
    let redirectUrl;
    try {
        redirectUrl = new URL(String(location || ''));
    } catch {
        throw new TypeError('Social provider sign-in did not return a valid redirect URL');
    }
    if (
        !['http:', 'https:'].includes(redirectUrl.protocol)
        || redirectUrl.username
        || redirectUrl.password
    ) {
        throw new TypeError('Social provider sign-in returned an unsupported redirect URL');
    }
    return redirectUrl.toString();
}

function cloneSocialProviders(providers = []) {
    return providers.map((provider) => ({ ...provider }));
}

// Coalesce back-to-back social login availability checks while keeping staleness bounded.
async function resolveSocialProviderAvailability() {
    const now = Date.now();
    if (cachedSocialProviderAvailability && now < cachedSocialProviderAvailabilityExpiresAt) {
        return {
            enabled: cachedSocialProviderAvailability.enabled,
            configuredProviders: cloneSocialProviders(cachedSocialProviderAvailability.configuredProviders)
        };
    }

    if (!socialProviderAvailabilityPromise) {
        socialProviderAvailabilityPromise = (async () => {
            const socialLoginEnabled = await getAppFeature('features.socialLogin') === true;
            const configuredProviders = getConfiguredSocialProviderMetadata();
            const socialProvidersReady = isSocialProvidersRuntimeEnabled();
            const enabled = socialLoginEnabled && configuredProviders.length > 0 && socialProvidersReady;
            const clonedProviders = cloneSocialProviders(configuredProviders);

            cachedSocialProviderAvailability = {
                enabled,
                configuredProviders: clonedProviders
            };
            cachedSocialProviderAvailabilityExpiresAt = Date.now() + SOCIAL_PROVIDER_AVAILABILITY_CACHE_TTL_MS;

            return {
                enabled,
                configuredProviders: cloneSocialProviders(clonedProviders)
            };
        })().finally(() => {
            socialProviderAvailabilityPromise = null;
        });
    }

    return socialProviderAvailabilityPromise;
}



export default async function authRoutes(fastify, options) {
    const canonicalServerOrigin = getCanonicalServerOrigin();
    const authFlowRateLimitPreHandler = createHttpRateLimitPreHandler(
        RATE_LIMIT_POLICY_IDS.HTTP_AUTH_FLOWS
    );
    const socialProviderReadRateLimitPreHandler = createHttpRateLimitPreHandler(
        RATE_LIMIT_POLICY_IDS.HTTP_SOCIAL_PROVIDER_READ
    );
    const rejectMisdirectedRequest = (request, reply) => {
        if (hasCanonicalServerHost(request, canonicalServerOrigin)) {
            return false;
        }

        reply.code(421);
        return {
            error: 'Request host does not match the configured server origin.'
        };
    };

    // Custom login page route
    fastify.get('/login', async (request, reply) => {
        reply.type('text/html');
        return await renderTemplateFile('login');
    });
    
    // Custom registration page route
    fastify.get('/register', async (request, reply) => {
        reply.type('text/html');
        return await renderTemplateFile('register');
    });
    
    // Forgot password page
    fastify.get('/forgot-password', async (request, reply) => {
        reply.type('text/html');
        return await renderTemplateFile('forgot-password');
    });
    
    // Reset password page
    fastify.get('/reset-password', async (request, reply) => {
        const { token } = request.query;
        reply.type('text/html');
        return await renderResetPasswordTemplate(token);
    });

    // Waiting for approval page
    fastify.get('/waiting-approval', async (request, reply) => {
        reply.type('text/html');
        return await renderTemplateFile('waiting-approval');
    });

    // Public social provider metadata used by login UI.
    fastify.get('/social-providers', {
        preHandler: socialProviderReadRateLimitPreHandler
    }, async (request, reply) => {
        try {
            const { enabled, configuredProviders } = await resolveSocialProviderAvailability();

            return {
                enabled,
                providers: enabled ? configuredProviders : []
            };
        } catch (error) {
            request.log.error({ err: error }, 'Failed to load social provider metadata');
            return {
                enabled: false,
                providers: []
            };
        }
    });

    // Electron binds its loopback listener before creating this public flow.
    fastify.post('/desktop/social/start', {
        preValidation: httpIdValidation({ 'body.provider': parseSocialProviderId, 'body.state': parseBase64UrlId, 'body.codeChallenge': parseBase64UrlId, 'body.inviteCode': parseOpaqueId }),
        preHandler: authFlowRateLimitPreHandler
    }, async (request, reply) => {
        const misdirectedResponse = rejectMisdirectedRequest(request, reply);
        if (misdirectedResponse) return misdirectedResponse;
        reply.header('Cache-Control', 'no-store');

        try {
            assertExactHttpQuery(request, 'Desktop social start', []);
            const body = assertExactHttpBody(
                request,
                'Desktop social start',
                DESKTOP_SOCIAL_START_BODY_FIELDS,
                { requiredFields: DESKTOP_SOCIAL_START_BODY_FIELDS.filter(field => field !== 'inviteCode') }
            );
            const providerId = body.provider;
            const { enabled, configuredProviders } = await resolveSocialProviderAvailability();
            if (!enabled || !configuredProviders.some(
                (provider) => provider.id === providerId
            )) {
                throw new TypeError('Requested social provider is not enabled.');
            }
            const flow = await createDesktopSocialFlow({
                creatorKey: await resolveHttpClientIp(request),
                providerId,
                redirectUri: body.redirectUri,
                clientState: body.state,
                codeChallenge: body.codeChallenge,
                codeChallengeMethod: body.codeChallengeMethod,
                inviteCode: body.inviteCode
            });
            const authorizationUrl = new URL('/auth/desktop/social/begin', canonicalServerOrigin);
            authorizationUrl.search = new URLSearchParams({
                flow: flow.flowId,
                secret: flow.beginSecret
            }).toString();
            return assertExactObjectFields(
                { authorizationUrl: authorizationUrl.toString(), expiresAt: flow.expiresAt },
                'DesktopSocialStartDTO',
                DESKTOP_SOCIAL_START_RESPONSE_FIELDS
            );
        } catch (error) {
            if (error instanceof DesktopSocialFlowCapacityError) {
                reply.code(503);
                return { error: error.message };
            }
            reply.code(400);
            return { error: error.message };
        }
    });

    // The OS browser consumes this one-use capability and owns Better Auth state cookies.
    fastify.get('/desktop/social/begin', {
        preValidation: httpIdValidation({ 'query.flow': parseUuidId, 'query.secret': parseBase64UrlId }),
        preHandler: authFlowRateLimitPreHandler
    }, async (request, reply) => {
        const misdirectedResponse = rejectMisdirectedRequest(request, reply);
        if (misdirectedResponse) return misdirectedResponse;
        reply.header('Cache-Control', 'no-store');
        reply.header('Referrer-Policy', 'no-referrer');

        let begun;
        try {
            const query = assertExactHttpQuery(
                request,
                'Desktop social begin',
                DESKTOP_SOCIAL_FLOW_QUERY_FIELDS
            );
            if (typeof query.flow !== 'string' || typeof query.secret !== 'string') {
                throw new TypeError('Desktop social begin query is invalid');
            }
            begun = beginDesktopSocialFlow({
                flowId: query.flow,
                beginSecret: query.secret
            });
        } catch (error) {
            reply.code(400);
            return { error: error.message };
        }
        if (!begun.ok) {
            reply.code(begun.code === 'begin_already_consumed' ? 409 : 400);
            return { error: begun.code || 'invalid_flow' };
        }

        try {
            const callbackURL = new URL('/auth/desktop/social/callback', canonicalServerOrigin);
            callbackURL.search = new URLSearchParams({
                flow: begun.flowId,
                handle: begun.presentationHandle
            }).toString();
            const auth = await setupAuth();
            const authResponse = await auth.api.signInSocial({
                body: {
                    provider: begun.providerId,
                    callbackURL: callbackURL.toString(),
                    errorCallbackURL: callbackURL.toString(),
                    additionalData: {
                        [DESKTOP_SOCIAL_FLOW_ID_STATE_FIELD]: begun.flowId,
                        [DESKTOP_SOCIAL_OAUTH_BINDING_STATE_FIELD]: begun.oauthBinding,
                        inviteCode: begun.inviteCode
                    }
                },
                headers: createBetterAuthRequestHeaders(request.headers),
                asResponse: true
            });
            const redirectUrl = requireProviderRedirect(authResponse);
            const setCookies = authResponse.headers.getSetCookie();
            if (setCookies.length > 0) reply.header('set-cookie', setCookies);
            const marked = markDesktopSocialFlowAwaitingOAuth({ flowId: begun.flowId });
            if (!marked.ok) throw new Error('Desktop social flow could not await OAuth');
            return reply.redirect(redirectUrl);
        } catch {
            request.log.error({ code: 'provider_begin_failed' }, 'Desktop social begin failed');
            const failed = await failDesktopSocialBegin({ flowId: begun.flowId });
            if (failed.ok) return reply.redirect(failed.location);
            reply.code(400);
            return { error: 'provider_begin_failed' };
        }
    });

    // Secret presentation capability: the resulting code is delivered only to
    // the exact stored loopback listener, never in a public response body.
    fastify.get('/desktop/social/callback', {
        preValidation: httpIdValidation({ 'query.flow': parseUuidId, 'query.handle': parseBase64UrlId }),
        preHandler: authFlowRateLimitPreHandler
    }, async (request, reply) => {
        const misdirectedResponse = rejectMisdirectedRequest(request, reply);
        if (misdirectedResponse) return misdirectedResponse;
        reply.header('Cache-Control', 'no-store');
        reply.header('Referrer-Policy', 'no-referrer');

        let query;
        try {
            query = assertExactHttpQuery(
                request,
                'Desktop social callback',
                DESKTOP_SOCIAL_CALLBACK_QUERY_FIELDS
            );
            if (typeof query.flow !== 'string' || typeof query.handle !== 'string') {
                throw new TypeError('Desktop social callback query is invalid');
            }
            if (query.error !== undefined && typeof query.error !== 'string') {
                throw new TypeError('Desktop social callback error is invalid');
            }
            if (query.error_description !== undefined && typeof query.error_description !== 'string') {
                throw new TypeError('Desktop social callback error description is invalid');
            }
        } catch {
            reply.code(400);
            return { error: 'invalid_request' };
        }
        const presented = await presentDesktopSocialFlow({
            flowId: query.flow,
            presentationHandle: query.handle,
            providerError: query.error || null
        });
        if (!presented.ok) {
            reply.code(400);
            return { error: 'invalid_request' };
        }
        return reply.redirect(presented.location);
    });

    fastify.post('/desktop/social/exchange', {
        preValidation: httpIdValidation({ 'body.code': parseBase64UrlId, 'body.codeVerifier': parseBase64UrlId }),
        preHandler: authFlowRateLimitPreHandler
    }, async (request, reply) => {
        const misdirectedResponse = rejectMisdirectedRequest(request, reply);
        if (misdirectedResponse) return misdirectedResponse;
        reply.header('Cache-Control', 'no-store');

        let body;
        try {
            assertExactHttpQuery(request, 'Desktop social exchange', []);
            body = assertExactHttpBody(
                request,
                'Desktop social exchange',
                DESKTOP_SOCIAL_EXCHANGE_BODY_FIELDS
            );
        } catch {
            reply.code(400);
            return { error: 'invalid_request' };
        }
        const exchanged = exchangeDesktopSocialCode(body);
        if (!exchanged.ok) {
            reply.code(400);
            return { error: exchanged.code };
        }
        return {
            status: 'completed',
            token: exchanged.token,
            user: exchanged.user
        };
    });
    
}
