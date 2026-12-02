export const DEFAULT_SCREEN_SHARE_MAX_BITRATE_BPS = 70_000_000;
export const MIN_SCREEN_SHARE_MAX_BITRATE_BPS = 100_000;
export const MAX_SCREEN_SHARE_MAX_BITRATE_BPS = 150_000_000;
const CODEC_BITRATE_PARAMETER_KEYS = Object.freeze([
  'x-google-max-bitrate',
  'x-google-start-bitrate',
  'x-google-min-bitrate'
]);

export function parseScreenShareMaxBitrateBps(rawValue) {
  if (rawValue === undefined) return undefined;
  const bitrate = Number(rawValue);
  if (!/^\d+$/u.test(rawValue) || bitrate < MIN_SCREEN_SHARE_MAX_BITRATE_BPS || bitrate > MAX_SCREEN_SHARE_MAX_BITRATE_BPS) {
    throw new Error(`SCREEN_SHARE_MAX_BITRATE_BPS must be an integer bitrate from ${MIN_SCREEN_SHARE_MAX_BITRATE_BPS} to ${MAX_SCREEN_SHARE_MAX_BITRATE_BPS} bps`);
  }
  return bitrate;
}

function normalizePositiveInteger(value, fallback) {
  const numericValue = Number(value);
  if (Number.isFinite(numericValue) && numericValue > 0) {
    return Math.floor(numericValue);
  }
  return fallback;
}

export function normalizeScreenShareBitrateCap(value, fallback = DEFAULT_SCREEN_SHARE_MAX_BITRATE_BPS) {
  const normalizedFallback = normalizePositiveInteger(fallback, DEFAULT_SCREEN_SHARE_MAX_BITRATE_BPS);
  const boundedFallback = Math.min(
    Math.max(normalizedFallback, MIN_SCREEN_SHARE_MAX_BITRATE_BPS),
    MAX_SCREEN_SHARE_MAX_BITRATE_BPS
  );
  const normalizedValue = normalizePositiveInteger(value, boundedFallback);
  return Math.min(
    Math.max(normalizedValue, MIN_SCREEN_SHARE_MAX_BITRATE_BPS),
    MAX_SCREEN_SHARE_MAX_BITRATE_BPS
  );
}

export function getScreenShareBitrateCapPolicy({
  enabled = false,
  configuredCapBitrateBps = DEFAULT_SCREEN_SHARE_MAX_BITRATE_BPS
} = {}) {
  const normalizedCap = normalizeScreenShareBitrateCap(configuredCapBitrateBps);
  const isEnabled = enabled === true;

  return {
    enabled: isEnabled,
    configuredCapBitrateBps: normalizedCap,
    effectiveCapBitrateBps: isEnabled ? normalizedCap : null
  };
}

function getMaxBitrateFromRtpParameters(rtpParameters) {
  if (!rtpParameters || typeof rtpParameters !== 'object') {
    return null;
  }

  let maxBitrate = null;
  if (Array.isArray(rtpParameters.encodings)) {
    for (const encoding of rtpParameters.encodings) {
      const candidate = Number(encoding?.maxBitrate);
      if (Number.isFinite(candidate) && candidate > 0) {
        maxBitrate = maxBitrate === null ? candidate : Math.max(maxBitrate, candidate);
      }
    }
  }

  if (Array.isArray(rtpParameters.codecs)) {
    for (const codec of rtpParameters.codecs) {
      const parameters = codec?.parameters;
      if (!parameters || typeof parameters !== 'object') {
        continue;
      }
      for (const key of CODEC_BITRATE_PARAMETER_KEYS) {
        const candidate = Number(parameters[key]);
        if (Number.isFinite(candidate) && candidate > 0) {
          maxBitrate = maxBitrate === null ? candidate : Math.max(maxBitrate, candidate);
        }
      }
    }
  }

  return maxBitrate;
}

export function applyScreenShareBitrateCapPolicy({
  kind,
  isScreenShare = false,
  rtpParameters,
  enabled = false,
  configuredCapBitrateBps = DEFAULT_SCREEN_SHARE_MAX_BITRATE_BPS
} = {}) {
  const basePolicy = getScreenShareBitrateCapPolicy({
    enabled,
    configuredCapBitrateBps
  });

  if (!basePolicy.enabled || !isScreenShare || kind !== 'video') {
    return {
      rtpParameters,
      changed: false,
      clampedEncodingCount: 0,
      policy: {
        ...basePolicy,
        clamped: false,
        clampedEncodingCount: 0,
        clampedCodecParameterCount: 0,
        requestedMaxBitrateBps: getMaxBitrateFromRtpParameters(rtpParameters),
        warning: ''
      }
    };
  }

  const capBitrateBps = basePolicy.effectiveCapBitrateBps;
  if (!rtpParameters || typeof rtpParameters !== 'object') {
    return {
      rtpParameters: {
        encodings: [{ maxBitrate: capBitrateBps }]
      },
      changed: true,
      clampedEncodingCount: 1,
      clampedCodecParameterCount: 0,
      policy: {
        ...basePolicy,
        clamped: true,
        clampedEncodingCount: 1,
        clampedCodecParameterCount: 0,
        requestedMaxBitrateBps: null,
        warning: `Screen share bitrate capped at ${capBitrateBps} bps by server policy.`
      }
    };
  }

  const requestedMaxBitrateBps = getMaxBitrateFromRtpParameters(rtpParameters);
  let changed = false;
  let clampedEncodingCount = 0;
  let clampedCodecParameterCount = 0;

  const sourceEncodings = Array.isArray(rtpParameters.encodings) ? rtpParameters.encodings : [];
  const nextEncodings = sourceEncodings.map((encoding) => {
    const nextEncoding = {
      ...(encoding && typeof encoding === 'object' ? encoding : {})
    };

    const currentMaxBitrate = Number(nextEncoding.maxBitrate);
    const hasValidBitrate = Number.isFinite(currentMaxBitrate) && currentMaxBitrate > 0;
    const shouldClamp = !hasValidBitrate || currentMaxBitrate > capBitrateBps;

    if (shouldClamp) {
      nextEncoding.maxBitrate = capBitrateBps;
      changed = true;
      clampedEncodingCount += 1;
    }

    return nextEncoding;
  });

  if (nextEncodings.length === 0) {
    nextEncodings.push({ maxBitrate: capBitrateBps });
    changed = true;
    clampedEncodingCount += 1;
  }

  let nextCodecs = rtpParameters.codecs;
  if (Array.isArray(rtpParameters.codecs)) {
    nextCodecs = rtpParameters.codecs.map((codec) => {
      const nextCodec = {
        ...(codec && typeof codec === 'object' ? codec : {})
      };
      const parameters = nextCodec.parameters;
      if (!parameters || typeof parameters !== 'object') {
        return nextCodec;
      }

      const nextParameters = { ...parameters };
      for (const key of CODEC_BITRATE_PARAMETER_KEYS) {
        const rawValue = Number(nextParameters[key]);
        if (!Number.isFinite(rawValue) || rawValue <= 0) {
          continue;
        }
        if (rawValue > capBitrateBps) {
          nextParameters[key] = capBitrateBps;
          changed = true;
          clampedCodecParameterCount += 1;
        }
      }
      nextCodec.parameters = nextParameters;
      return nextCodec;
    });
  }

  if (!changed) {
    return {
      rtpParameters,
      changed: false,
      clampedEncodingCount: 0,
      clampedCodecParameterCount: 0,
      policy: {
        ...basePolicy,
        clamped: false,
        clampedEncodingCount: 0,
        clampedCodecParameterCount: 0,
        requestedMaxBitrateBps,
        warning: ''
      }
    };
  }

  const nextRtpParameters = {
    ...rtpParameters,
    encodings: nextEncodings,
    ...(Array.isArray(nextCodecs) ? { codecs: nextCodecs } : {})
  };

  const warning = `Screen share bitrate capped at ${capBitrateBps} bps by server policy.`;

  return {
    rtpParameters: nextRtpParameters,
    changed: true,
    clampedEncodingCount,
    clampedCodecParameterCount,
    policy: {
      ...basePolicy,
      clamped: true,
      clampedEncodingCount,
      clampedCodecParameterCount,
      requestedMaxBitrateBps,
      warning
    }
  };
}
