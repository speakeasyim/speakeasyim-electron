import { getAppFeature } from '../../appFeatures.js';
import { getRuntimeConfigValue } from '../../runtimeConfig.js';
import {
  DEFAULT_SCREEN_SHARE_MAX_BITRATE_BPS,
  getScreenShareBitrateCapPolicy,
  normalizeScreenShareBitrateCap
} from './screenShareBitrateCapPolicy.js';

/**
 * One server-side computation of the current screen-share bitrate cap policy.
 * Lives outside screenShareBitrateCapPolicy.js because runtimeConfig.js imports
 * that module at evaluation time and this resolver imports runtimeConfig.js.
 */
export async function resolveCurrentScreenSharePolicy() {
  const screenShareBitrateCapEnabled = (await getAppFeature('features.screenShareBitrateCap')) === true;
  if (!screenShareBitrateCapEnabled) {
    return getScreenShareBitrateCapPolicy({
      enabled: false,
      configuredCapBitrateBps: DEFAULT_SCREEN_SHARE_MAX_BITRATE_BPS
    });
  }

  const configuredScreenShareCap = await getRuntimeConfigValue(
    'media.screenShare.maxBitrateBps',
    DEFAULT_SCREEN_SHARE_MAX_BITRATE_BPS
  );
  return getScreenShareBitrateCapPolicy({
    enabled: true,
    configuredCapBitrateBps: normalizeScreenShareBitrateCap(
      configuredScreenShareCap,
      DEFAULT_SCREEN_SHARE_MAX_BITRATE_BPS
    )
  });
}
