import net from 'node:net';
import { getRuntimeConfigValue } from './runtimeConfig.js';

export const CANONICAL_CLIENT_IP_HEADER = 'x-speakeasy-client-ip';
const NETWORK_CONTEXT = Symbol('speakeasyHttpClientNetworkContext');

function readForwardedHops(request) {
  const forwardedFor = request.headers['x-forwarded-for'];
  const rawValues = Array.isArray(forwardedFor) ? forwardedFor : [forwardedFor];
  return rawValues
    .filter((value) => typeof value === 'string')
    .flatMap((value) => value.split(','))
    .map((value) => normalizePeerAddress(value));
}

function createTrustedProxyBlockList(value) {
  const blockList = new net.BlockList();
  const cidrs = String(value || '').split(',').map((entry) => entry.trim()).filter(Boolean);
  if (cidrs.length === 0) {
    throw new Error('server.trustedProxyCidrs is required when server.trustProxy is enabled');
  }
  for (const cidr of cidrs) {
    const [address, prefixText] = cidr.split('/');
    const family = net.isIP(address);
    const prefix = prefixText === undefined ? (family === 4 ? 32 : 128) : Number(prefixText);
    if (!family || !Number.isInteger(prefix) || prefix < 0 || prefix > (family === 4 ? 32 : 128)) {
      throw new Error(`Invalid trusted proxy CIDR: ${cidr}`);
    }
    blockList.addSubnet(address, prefix, family === 4 ? 'ipv4' : 'ipv6');
  }
  return blockList;
}

function normalizePeerAddress(value) {
  const rawAddress = String(value || '').trim();
  if (rawAddress.startsWith('::ffff:') && net.isIP(rawAddress.slice(7)) === 4) {
    return rawAddress.slice(7);
  }
  const zoneIndex = rawAddress.indexOf('%');
  return zoneIndex > 0 ? rawAddress.slice(0, zoneIndex) : rawAddress;
}

export function resolveTrustedForwardedClientIp(forwardedAddresses, trustedProxyCidrs) {
  const blockList = createTrustedProxyBlockList(trustedProxyCidrs);
  const normalizedAddresses = forwardedAddresses.map((address) => normalizePeerAddress(address));
  if (normalizedAddresses.length === 0 || normalizedAddresses.some((address) => !net.isIP(address))) {
    throw new Error('Trusted proxy request has an invalid forwarded address chain');
  }
  let clientIp = normalizedAddresses[0];
  for (let index = normalizedAddresses.length - 1; index >= 0; index -= 1) {
    const candidate = normalizedAddresses[index];
    const candidateFamily = net.isIP(candidate);
    clientIp = candidate;
    if (!blockList.check(candidate, candidateFamily === 4 ? 'ipv4' : 'ipv6')) {
      break;
    }
  }
  return clientIp;
}

async function resolveCanonicalHttpClientNetworkContext(request) {
  const peerAddress = normalizePeerAddress(request?.raw?.socket?.remoteAddress ?? request?.socket?.remoteAddress ?? request?.ip);
  if (!peerAddress) {
    throw new Error('HTTP request has no immediate peer address');
  }
  const trustProxyEnabled = (await getRuntimeConfigValue('server.trustProxy', false)) === true;
  if (!trustProxyEnabled) {
    return Object.freeze({ clientIp: peerAddress, trustedProxy: false });
  }
  const trustedProxyCidrs = await getRuntimeConfigValue('server.trustedProxyCidrs', '');
  const blockList = createTrustedProxyBlockList(trustedProxyCidrs);
  const family = net.isIP(peerAddress);
  if (!family || !blockList.check(peerAddress, family === 4 ? 'ipv4' : 'ipv6')) {
    return Object.freeze({ clientIp: peerAddress, trustedProxy: false });
  }
  const forwardedAddresses = readForwardedHops(request);
  const clientIp = resolveTrustedForwardedClientIp(forwardedAddresses, trustedProxyCidrs);
  return Object.freeze({ clientIp, trustedProxy: true });
}

export function resolveHttpClientNetworkContext(request) {
  if (!request[NETWORK_CONTEXT]) {
    request[NETWORK_CONTEXT] = resolveCanonicalHttpClientNetworkContext(request);
  }
  return request[NETWORK_CONTEXT];
}

export async function resolveHttpClientIp(request) {
  return (await resolveHttpClientNetworkContext(request)).clientIp;
}
