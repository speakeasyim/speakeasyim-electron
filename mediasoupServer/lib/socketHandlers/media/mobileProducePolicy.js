const DEFAULT_MAX_VIDEO_BITRATE_BPS = 900000;
const DEFAULT_MAX_VIDEO_FRAMERATE = 30;

function normalizePositiveNumber(value, fallback) {
  const numericValue = Number(value);
  if (Number.isFinite(numericValue) && numericValue > 0) {
    return Math.floor(numericValue);
  }
  return fallback;
}

export function shouldRejectMobileVideoProduce({ kind, mobilePolicy } = {}) {
  if (kind !== 'video') return false;
  return Boolean(mobilePolicy?.enabled && mobilePolicy?.unsupportedBrowser);
}

export function getUnsupportedMobileBrowserMessage() {
  return 'Mobile web profile is enabled, but this browser is unsupported for mobile video publishing.';
}

export function applyMobileVideoEncodingPolicy({ rtpParameters, mobilePolicy } = {}) {
  if (!mobilePolicy?.enabled) {
    return { rtpParameters, changed: false };
  }

  const constraints = mobilePolicy?.constraints || {};
  const maxVideoBitrateBps = normalizePositiveNumber(
    constraints.maxVideoBitrateBps,
    DEFAULT_MAX_VIDEO_BITRATE_BPS
  );
  const maxVideoFramerate = normalizePositiveNumber(
    constraints.maxVideoFramerate,
    DEFAULT_MAX_VIDEO_FRAMERATE
  );

  if (!rtpParameters || typeof rtpParameters !== 'object' || !Array.isArray(rtpParameters.encodings)) {
    return {
      rtpParameters,
      changed: false,
      appliedConstraints: {
        maxVideoBitrateBps,
        maxVideoFramerate
      }
    };
  }

  let changed = false;
  const encodings = rtpParameters.encodings.map((encoding) => {
    const nextEncoding = {
      ...(encoding && typeof encoding === 'object' ? encoding : {})
    };

    if (typeof nextEncoding.maxBitrate !== 'number' || nextEncoding.maxBitrate > maxVideoBitrateBps) {
      nextEncoding.maxBitrate = maxVideoBitrateBps;
      changed = true;
    }

    if (typeof nextEncoding.maxFramerate !== 'number' || nextEncoding.maxFramerate > maxVideoFramerate) {
      nextEncoding.maxFramerate = maxVideoFramerate;
      changed = true;
    }

    return nextEncoding;
  });

  if (!changed) {
    return {
      rtpParameters,
      changed: false,
      appliedConstraints: {
        maxVideoBitrateBps,
        maxVideoFramerate
      }
    };
  }

  return {
    rtpParameters: {
      ...rtpParameters,
      encodings
    },
    changed: true,
    appliedConstraints: {
      maxVideoBitrateBps,
      maxVideoFramerate
    }
  };
}
