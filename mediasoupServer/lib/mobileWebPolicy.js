const MOBILE_UA_REGEX = /(iphone|ipod|android.*mobile|windows phone|blackberry|iemobile|opera mini)/i;
const TABLET_UA_REGEX = /(ipad|android(?!.*mobile)|tablet|kindle|silk)/i;

function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function detectDeviceClass(userAgent) {
  const normalized = normalizeString(userAgent).toLowerCase();
  if (!normalized) return 'unknown';

  if (MOBILE_UA_REGEX.test(normalized)) return 'mobile';
  if (TABLET_UA_REGEX.test(normalized)) return 'tablet';
  return 'desktop';
}

export function buildMobileWebPolicy({
  mobileWebProfileEnabled = false,
  clientType = '',
  userAgent = '',
  clientHintIsMobile = null,
  targetBrowserSupported = false
} = {}) {
  let deviceClass = detectDeviceClass(userAgent);
  if (deviceClass === 'unknown' && typeof clientHintIsMobile === 'boolean') {
    deviceClass = clientHintIsMobile ? 'mobile' : 'desktop';
  }
  const isMobileDevice = deviceClass === 'mobile' || deviceClass === 'tablet';
  const isWebClient = normalizeString(clientType).toLowerCase() === 'web';
  const enabled = Boolean(mobileWebProfileEnabled && isWebClient && isMobileDevice);
  const unsupportedBrowser = enabled && !Boolean(targetBrowserSupported);

  return {
    enabled,
    profile: enabled ? 'mobile-constrained-v1' : 'default',
    deviceClass,
    isMobileDevice,
    unsupportedBrowser,
    constraints: enabled
      ? {
          maxVideoBitrateBps: 900000,
          maxVideoFramerate: 30
        }
      : null,
    signalingHints: enabled
      ? {
          reconnectBackoffMs: 1500,
          preferReducedUiChurn: true
        }
      : null
  };
}
