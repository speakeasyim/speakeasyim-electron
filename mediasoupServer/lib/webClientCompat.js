import { buildMobileWebPolicy } from './mobileWebPolicy.js';

const SUPPORTED_WEB_BROWSER_FAMILIES = new Set([
  'chrome',
  'firefox',
  'edge',
  'safari-ios',
  'safari-desktop'
]);

function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeFinitePositiveInteger(value) {
  const numericValue = Number(value);
  if (Number.isFinite(numericValue) && numericValue > 0) {
    return Math.floor(numericValue);
  }
  return null;
}

export function inferClientTypeFromUserAgent(userAgent) {
  const normalized = normalizeString(userAgent).toLowerCase();
  return normalized.includes('electron/') ? 'electron' : 'web';
}

export function detectBrowserFamily(userAgent) {
  const normalized = normalizeString(userAgent).toLowerCase();
  if (!normalized) return 'unknown';

  const isIos = /iphone|ipad|ipod/.test(normalized);
  const isEdge = normalized.includes('edg/');
  const isFirefox = isFirefoxUserAgent(normalized);
  const isChromium = isChromiumUserAgent(normalized);
  const isSafari = normalized.includes('safari/') && !isEdge && !isFirefox && !isChromium;

  if (isEdge) return 'edge';
  if (isFirefox) return 'firefox';
  if (isChromium) return 'chrome';
  if (isSafari && isIos) return 'safari-ios';
  if (isSafari) return 'safari-desktop';
  return 'unknown';
}

function isFirefoxUserAgent(normalizedUserAgent) {
  if (normalizedUserAgent.includes('firefox/')) {
    return true;
  }
  return normalizedUserAgent.includes('fxios/');
}

function isChromiumUserAgent(normalizedUserAgent) {
  if (normalizedUserAgent.includes('chrome/')) {
    return true;
  }
  if (normalizedUserAgent.includes('chromium/')) {
    return true;
  }
  return normalizedUserAgent.includes('crios/');
}

export function isTargetWebBrowserFamily(browserFamily) {
  return SUPPORTED_WEB_BROWSER_FAMILIES.has(browserFamily);
}

export function buildClientSessionContext({
  reqHeaders = {},
  handshakeClientInfo = {},
  webClientCompatEnabled = false,
  mobileWebProfileEnabled = false
} = {}) {
  const headerUserAgent = normalizeString(reqHeaders['user-agent']);
  const requestedUserAgent = normalizeString(handshakeClientInfo.userAgent);
  const userAgent = headerUserAgent || requestedUserAgent;

  const requestedClientType = normalizeString(handshakeClientInfo.clientType).toLowerCase();
  const inferredClientType = inferClientTypeFromUserAgent(userAgent);
  let clientType = requestedClientType === 'electron' || requestedClientType === 'web'
    ? requestedClientType
    : inferredClientType;

  const clientTypeClaimDowngraded = Boolean(
    requestedClientType === 'electron' &&
    inferredClientType !== 'electron'
  );

  if (clientTypeClaimDowngraded) {
    clientType = 'web';
  }

  const browserFamily = detectBrowserFamily(userAgent);
  const targetBrowserSupported = isTargetWebBrowserFamily(browserFamily);

  const requestedHints = handshakeClientInfo.hints && typeof handshakeClientInfo.hints === 'object'
    ? handshakeClientInfo.hints
    : {};

  const normalizedHints = {
    isMobile: typeof requestedHints.isMobile === 'boolean' ? requestedHints.isMobile : null,
    viewportWidth: normalizeFinitePositiveInteger(requestedHints.viewportWidth),
    viewportHeight: normalizeFinitePositiveInteger(requestedHints.viewportHeight),
    effectiveConnectionType: normalizeString(requestedHints.effectiveConnectionType).toLowerCase() || null,
    saveData: typeof requestedHints.saveData === 'boolean' ? requestedHints.saveData : null
  };

  const mobilePolicy = buildMobileWebPolicy({
    mobileWebProfileEnabled,
    clientType,
    userAgent,
    clientHintIsMobile: normalizedHints.isMobile,
    targetBrowserSupported
  });

  const requestedCapabilities = handshakeClientInfo.capabilities && typeof handshakeClientInfo.capabilities === 'object'
    ? handshakeClientInfo.capabilities
    : {};

  const requestedCanPublishScreenShare = typeof requestedCapabilities.canPublishScreenShare === 'boolean'
    ? requestedCapabilities.canPublishScreenShare
    : null;

  // the client's getDisplayMedia feature-detect is the canonical
  // screen-share-publish capability; produce-time enforcement and the client
  // UI gate both read this same field.
  const defaultCanPublishScreenShare = clientType === 'electron';
  const canPublishScreenShare = requestedCanPublishScreenShare ?? defaultCanPublishScreenShare;

  const canWatchScreenShare = true;

  const supportsElectronBridge = clientType === 'electron';

  return {
    clientType,
    platform: normalizeString(handshakeClientInfo.platform),
    userAgent,
    hints: normalizedHints,
    deviceClass: mobilePolicy.deviceClass,
    browserFamily,
    targetBrowserSupported,
    mobilePolicy,
    clientTypeClaimDowngraded,
    featureFlags: {
      webClientCompat: Boolean(webClientCompatEnabled),
      mobileWebProfile: Boolean(mobileWebProfileEnabled)
    },
    capabilities: {
      canPublishScreenShare,
      canWatchScreenShare,
      supportsElectronBridge
    }
  };
}

export function isWebClientSession(socket) {
  const explicitType = normalizeString(socket?.clientContext?.clientType).toLowerCase();
  if (explicitType === 'web') return true;
  if (explicitType === 'electron') return false;

  const userAgent = normalizeString(socket?.clientContext?.userAgent || socket?.userAgent);
  if (!userAgent) return false;
  return inferClientTypeFromUserAgent(userAgent) === 'web';
}
