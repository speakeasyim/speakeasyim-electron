const { ExternalUrlPolicy: externalUrlPolicy } = require('./ExternalUrlPolicy');

if (!externalUrlPolicy || typeof externalUrlPolicy.normalize !== 'function') {
  throw new Error('MainWindowNavigationPolicy requires ExternalUrlPolicy.normalize');
}

const APP_PROTOCOL_PREFIX = 'app://';
const ABOUT_BLANK_URL = 'about:blank';

function normalizeExternalHttpUrl(rawUrl) {
  const normalized = externalUrlPolicy.normalize(rawUrl);
  return typeof normalized === 'string' && normalized.length > 0
    ? normalized
    : null;
}

function isAppNavigationAllowed(navigationUrl) {
  return typeof navigationUrl === 'string' && navigationUrl.startsWith(APP_PROTOCOL_PREFIX);
}

function guardMainWindowNavigation(webContents, logger) {
  const listener = (event, navigationUrl) => {
    if (isAppNavigationAllowed(navigationUrl)) return;
    event.preventDefault();
    logger.debug(`[Security] Blocked navigation attempt to: ${navigationUrl}`, { webContentsId: webContents.id });
  };
  webContents.on('will-navigate', listener);
  return listener;
}

function getWindowOpenDecision(url, options = {}) {
  const popupCount = Number.isFinite(options.popupCount) ? options.popupCount : 0;
  const popupLimit = Number.isFinite(options.popupLimit) ? options.popupLimit : 0;

  if (url === ABOUT_BLANK_URL) {
    if (popupCount >= popupLimit) {
      return { action: 'deny', reason: 'popup-rate-limit' };
    }

    return { action: 'allow', reason: 'about-blank-popup' };
  }

  const externalUrl = normalizeExternalHttpUrl(url);
  if (externalUrl) {
    return {
      action: 'deny',
      reason: 'external-http-url',
      externalUrl
    };
  }

  return { action: 'deny', reason: 'blocked-url' };
}

module.exports = {
  ABOUT_BLANK_URL,
  APP_PROTOCOL_PREFIX,
  guardMainWindowNavigation,
  getWindowOpenDecision,
  isAppNavigationAllowed,
  normalizeExternalHttpUrl
};
