import { getRuntimeConfigValue } from './runtimeConfig.js';
import { normalizeConfiguredWebOrigin } from './clientOrigin.js';

export const ELECTRON_APP_ORIGIN = 'app://-';

function getSingleHeaderValue(value) {
  if (Array.isArray(value)) {
    return String(value[0] || '').trim();
  }

  return String(value || '').trim();
}

export function getCanonicalServerOrigin() {
  return normalizeConfiguredWebOrigin(process.env.BETTER_AUTH_URL, 'BETTER_AUTH_URL');
}

export async function getCanonicalClientOrigin() {
  const runtimeClientOrigin = await getRuntimeConfigValue('server.clientOrigin', null);
  const configuredClientOrigin = String(runtimeClientOrigin ?? process.env.CLIENT_ORIGIN ?? '').trim();

  if (!configuredClientOrigin) {
    return getCanonicalServerOrigin();
  }

  return normalizeConfiguredWebOrigin(configuredClientOrigin, 'server.clientOrigin');
}

export async function getAllowedWebSocketOrigins() {
  const allowedOrigins = new Set([
    ELECTRON_APP_ORIGIN,
    getCanonicalServerOrigin(),
    await getCanonicalClientOrigin()
  ]);

  return Array.from(allowedOrigins);
}

export function normalizeRequestOriginHeader(originHeader) {
  const rawOrigin = getSingleHeaderValue(originHeader);
  if (!rawOrigin) {
    throw new Error('Origin header is required');
  }

  if (rawOrigin === ELECTRON_APP_ORIGIN) {
    return ELECTRON_APP_ORIGIN;
  }

  return normalizeConfiguredWebOrigin(rawOrigin, 'Origin header');
}

function getForwardedProto(request) {
  const rawForwardedProto = getSingleHeaderValue(request?.headers?.['x-forwarded-proto']);
  if (!rawForwardedProto) {
    return '';
  }

  return rawForwardedProto.split(',')[0].trim().toLowerCase();
}

export function isSecureRequestTransport(request, { trustProxy = false } = {}) {
  if (request?.socket?.encrypted === true) {
    return true;
  }

  if (!trustProxy) {
    return false;
  }

  const forwardedProto = getForwardedProto(request);
  return forwardedProto === 'https' || forwardedProto === 'wss';
}

export function hasCanonicalServerHost(request, canonicalServerOrigin = getCanonicalServerOrigin()) {
  const rawHostHeader = getSingleHeaderValue(request?.headers?.host);
  if (!rawHostHeader) {
    return false;
  }

  const canonicalServerUrl = new URL(canonicalServerOrigin);

  try {
    const requestTargetUrl = new URL(`${canonicalServerUrl.protocol}//${rawHostHeader}`);
    return requestTargetUrl.origin === canonicalServerOrigin;
  } catch {
    return false;
  }
}

function normalizeOriginFormRequestTarget(value) {
  const requestTarget = String(value || '/');
  if (requestTarget.startsWith('/')) {
    if (requestTarget.startsWith('//')) {
      return `/${requestTarget.replace(/^\/+/u, '')}`;
    }
    return requestTarget;
  }

  try {
    const parsedTarget = new URL(requestTarget);
    return `${parsedTarget.pathname}${parsedTarget.search}`;
  } catch {
    return '/';
  }
}

export function getCanonicalHostRedirectLocation(request, canonicalServerOrigin = getCanonicalServerOrigin()) {
  const rawHostHeader = getSingleHeaderValue(request?.headers?.host);
  if (!rawHostHeader) {
    return null;
  }

  const canonicalServerUrl = new URL(canonicalServerOrigin);
  let requestHostUrl;
  try {
    requestHostUrl = new URL(`${canonicalServerUrl.protocol}//${rawHostHeader}`);
  } catch {
    return null;
  }

  const canonicalHostname = canonicalServerUrl.hostname.toLowerCase();
  const requestHostname = requestHostUrl.hostname.toLowerCase();
  if (requestHostname !== `www.${canonicalHostname}`) {
    return null;
  }

  const requestPath = normalizeOriginFormRequestTarget(request?.url);
  const redirectUrl = new URL(requestPath, canonicalServerOrigin);
  if (redirectUrl.origin !== canonicalServerOrigin) {
    return new URL('/', canonicalServerOrigin).toString();
  }
  return redirectUrl.toString();
}
