import os from 'os';

export const MEDIASOUP_DEFAULT_WEBRTC_PORT = 44444;

export function resolveMediasoupWorkerCount(env = process.env) {
  const configured = Number.parseInt(env.MEDIASOUP_NUM_WORKERS ?? '', 10);
  if (Number.isInteger(configured) && configured > 0) {
    return configured;
  }

  return Math.max(1, Math.floor(os.cpus().length / 2));
}

export function resolveMediasoupWebRtcPort(env = process.env) {
  const configured = Number.parseInt(env.MEDIASOUP_WEBRTC_PORT ?? '', 10);
  return Number.isInteger(configured) && configured > 0 ? configured : MEDIASOUP_DEFAULT_WEBRTC_PORT;
}
