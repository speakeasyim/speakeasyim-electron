import { randomBytes as generateRandomBytes } from 'node:crypto';
import { createSocket as createDgramSocket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import net from 'node:net';

const PCP_VERSION = 2;
const PCP_RESPONSE_MASK = 0x80;
const PCP_OPCODE_MAP = 1;
const PCP_SERVER_PORT = 5351;
const PCP_DEFAULT_REQUEST_TIMEOUT_MS = 4_000;
const PCP_DEFAULT_LIFETIME_MS = 3_600_000;
const PCP_MIN_RENEWAL_MS = 1_000;

const PCP_PROTOCOL = Object.freeze({
  tcp: 6,
  udp: 17
});

const PCP_RESULT_CODE = Object.freeze({
  0: 'SUCCESS',
  1: 'UNSUPP_VERSION',
  2: 'NOT_AUTHORIZED',
  3: 'MALFORMED_REQUEST',
  4: 'UNSUPP_OPCODE',
  5: 'UNSUPP_OPTION',
  6: 'MALFORMED_OPTION',
  7: 'NETWORK_FAILURE',
  8: 'NO_RESOURCES',
  9: 'UNSUPP_PROTOCOL',
  10: 'USER_EX_QUOTA',
  11: 'CANNOT_PROVIDE_EXTERNAL',
  12: 'ADDRESS_MISMATCH',
  13: 'EXCESSIVE_REMOTE_PEERS'
});

function normalizePositiveInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function toIpv4MappedIpv6Buffer(address) {
  if (!net.isIPv4(address)) {
    throw new Error(`PCP currently requires an IPv4 address, received "${address}".`);
  }

  const octets = String(address)
    .split('.')
    .map((segment) => Number.parseInt(segment, 10));

  if (octets.length !== 4 || octets.some((segment) => !Number.isInteger(segment) || segment < 0 || segment > 255)) {  
    throw new Error(`Invalid IPv4 address "${address}" supplied to PCP.`);
  }

  return Buffer.from([
    0, 0, 0, 0,
    0, 0, 0, 0,
    0, 0, 0xff, 0xff,
    ...octets
  ]);
}

function decodePcpAddress(buffer) {
  const view = Buffer.from(buffer || []);
  if (view.length !== 16) {
    return null;
  }

  if (view.every((value) => value === 0)) {
    return null;
  }

  const isIpv4Mapped = view.subarray(0, 10).every((value) => value === 0) && view[10] === 0xff && view[11] === 0xff;
  if (isIpv4Mapped) {
    return Array.from(view.subarray(12, 16)).join('.');
  }

  const segments = [];
  for (let index = 0; index < 16; index += 2) {
    segments.push(view.readUInt16BE(index).toString(16));
  }
  return segments.join(':');
}

function normalizeProtocolNumber(protocol) {
  const normalized = String(protocol || '').trim().toLowerCase();
  const protocolNumber = PCP_PROTOCOL[normalized];

  if (!protocolNumber) {
    throw new Error(`Unsupported PCP protocol "${protocol}".`);
  }

  return protocolNumber;
}

function normalizePort(port, label) {
  const parsed = Number(port);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`${label} must be an integer between 0 and 65535.`);
  }

  return parsed;
}

function normalizeLifetimeSeconds(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0xffffffff) {
    throw new Error('lifetimeSeconds must be an integer between 0 and 4294967295.');
  }

  return parsed;
}

function createPcpError(message, code, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function safeCloseSocket(socket) {
  if (!socket || typeof socket.close !== 'function') {
    return;
  }

  try {
    socket.close();
  } catch (error) {
    if (error.code !== 'ERR_SOCKET_DGRAM_NOT_RUNNING') throw error;
  }
}

export function buildSelfHostedPcpMapRequest(input = {}) {
  const clientAddress = toIpv4MappedIpv6Buffer(String(input.clientAddress || '').trim());
  const externalAddress = input.externalAddress
    ? toIpv4MappedIpv6Buffer(String(input.externalAddress).trim())
    : Buffer.alloc(16);
  const lifetimeSeconds = normalizeLifetimeSeconds(
    input.lifetimeSeconds == null ? 3600 : input.lifetimeSeconds
  );
  const internalPort = normalizePort(input.internalPort, 'internalPort');
  const externalPort = normalizePort(input.externalPort == null ? internalPort : input.externalPort, 'externalPort');
  const protocolNumber = normalizeProtocolNumber(input.protocol);
  const nonce = Buffer.from(input.nonce || generateRandomBytes(12));

  if (nonce.length !== 12) {
    throw new Error('PCP mapping nonce must be exactly 12 bytes.');
  }

  const buffer = Buffer.alloc(60);
  buffer.writeUInt8(PCP_VERSION, 0);
  buffer.writeUInt8(PCP_OPCODE_MAP, 1);
  buffer.writeUInt16BE(0, 2);
  buffer.writeUInt32BE(lifetimeSeconds, 4);
  clientAddress.copy(buffer, 8);
  nonce.copy(buffer, 24);
  buffer.writeUInt8(protocolNumber, 36);
  buffer.writeUInt16BE(internalPort, 40);
  buffer.writeUInt16BE(externalPort, 42);
  externalAddress.copy(buffer, 44);

  return {
    buffer,
    nonce,
    protocolNumber,
    internalPort,
    externalPort,
    lifetimeSeconds
  };
}

export function parseSelfHostedPcpMapResponse(buffer, expected = {}) {
  const response = Buffer.from(buffer || []);

  if (response.length >= 8 && response.readUInt8(0) === 0 && (response.readUInt8(1) & PCP_RESPONSE_MASK) === PCP_RESPONSE_MASK) {
    throw createPcpError('Gateway responded with NAT-PMP semantics instead of PCP.', 'UNSUPPORTED', { resultCode: 1 });
  }

  if (response.length < 60) {
    throw createPcpError('PCP gateway response was shorter than the MAP response header.', 'MALFORMED_RESPONSE');
  }

  const version = response.readUInt8(0);
  if (version !== PCP_VERSION) {
    throw createPcpError(`Unsupported PCP version ${version}.`, 'UNSUPPORTED');
  }

  const opcode = response.readUInt8(1);
  if ((opcode & PCP_RESPONSE_MASK) !== PCP_RESPONSE_MASK || (opcode & 0x7f) !== PCP_OPCODE_MAP) {
    throw createPcpError('Gateway response did not contain a PCP MAP response opcode.', 'MALFORMED_RESPONSE');
  }

  const nonce = response.subarray(24, 36);
  if (expected.nonce && !Buffer.from(expected.nonce).equals(nonce)) {
    throw createPcpError('PCP gateway response nonce did not match the request.', 'NONCE_MISMATCH');
  }

  const protocolNumber = response.readUInt8(36);
  if (expected.protocolNumber != null && expected.protocolNumber !== protocolNumber) {
    throw createPcpError('PCP gateway response protocol did not match the request.', 'MALFORMED_RESPONSE');
  }

  const internalPort = response.readUInt16BE(40);
  if (expected.internalPort != null && expected.internalPort !== internalPort) {
    throw createPcpError('PCP gateway response internal port did not match the request.', 'MALFORMED_RESPONSE');
  }

  const resultCode = response.readUInt8(3);
  const lifetimeSeconds = response.readUInt32BE(4);
  const epochTime = response.readUInt32BE(8);
  const externalPort = response.readUInt16BE(42);
  const externalAddress = decodePcpAddress(response.subarray(44, 60));
  const protocol = protocolNumber === PCP_PROTOCOL.tcp
    ? 'TCP'
    : protocolNumber === PCP_PROTOCOL.udp
      ? 'UDP'
      : String(protocolNumber);

  if (resultCode !== 0) {
    const errorName = PCP_RESULT_CODE[resultCode] || `RESULT_${resultCode}`;
    throw createPcpError(`PCP MAP request failed: ${errorName}.`, errorName, {
      resultCode,
      lifetimeSeconds,
      epochTime,
      response: {
        externalAddress,
        externalPort,
        internalPort,
        protocol
      }
    });
  }

  return {
    lifetimeSeconds,
    epochTime,
    nonce,
    protocolNumber,
    protocol,
    internalPort,
    externalPort,
    externalAddress
  };
}

function isTemporaryPcpError(error) {
  return ['ETIMEDOUT', 'NETWORK_FAILURE', 'NO_RESOURCES', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOBUFS'].includes(error?.code);
}

async function exchangeLeaseRequest({
  parse,
  gatewayAddress,
  localAddress,
  request,
  timeoutMs,
  signal,
  createSocketImpl,
  randomImpl,
  setRequestTimeoutImpl,
  clearRequestTimeoutImpl,
  isStopped,
  onSend
}) {
  signal?.throwIfAborted();
  const socket = createSocketImpl('udp4');

  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      let retryTimer = null;
      let lastTemporaryError = null;
      let deadlineTimer = null;

      const finish = (error, response) => {
        if (settled) return;
        settled = true;
        clearRequestTimeoutImpl(deadlineTimer);
        if (retryTimer) clearRequestTimeoutImpl(retryTimer);
        socket.off('message', onMessage);
        socket.off('error', onError);
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve(response);
      };
      const onMessage = (message, remoteInfo) => {
        if (remoteInfo?.address && remoteInfo.address !== gatewayAddress) return;
        try {
          const response = parse(message, {
            nonce: request.nonce,
            protocolNumber: request.protocolNumber,
            internalPort: request.internalPort,
            opcode: request.opcode
          });
          if (response) finish(null, response);
        } catch (error) {
          if (isTemporaryPcpError(error)) lastTemporaryError = error;
          else finish(error);
        }
      };
      const onError = (error) => {
        if (isTemporaryPcpError(error)) lastTemporaryError = error;
        else finish(error);
      };
      const onAbort = () => finish(signal.reason);
      const send = () => {
        retryTimer = null;
        if (settled) return;
        if (isStopped()) {
          finish(null, { status: 'stopped' });
          return;
        }
        if (signal?.aborted) {
          onAbort();
          return;
        }
        const delay = Math.max(1, Math.round(3_000 * (0.9 + randomImpl() * 0.2)));
        retryTimer = setRequestTimeoutImpl(send, delay);
        retryTimer.unref?.();
        onSend();
        try {
          socket.send(request.buffer, PCP_SERVER_PORT, gatewayAddress, (error) => {
            if (error) onError(error);
          });
        } catch (error) {
          onError(error);
        }
      };

      deadlineTimer = setRequestTimeoutImpl(() => {
        finish(lastTemporaryError || createPcpError(`Timed out waiting for PCP gateway ${gatewayAddress}.`, 'ETIMEDOUT'));
      }, timeoutMs);
      deadlineTimer.unref?.();
      socket.on('message', onMessage);
      socket.on('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      try {
        socket.bind({ address: localAddress, port: 0 }, send);
      } catch (error) {
        finish(error);
      }
    });
  } finally {
    safeCloseSocket(socket);
  }
}

function createLeaseGateway(gatewayAddress, codec, options = {}) {
  const host = String(gatewayAddress || '').trim();
  if (!net.isIPv4(host)) {
    throw new Error(`PCP currently requires an IPv4 gateway address, received "${gatewayAddress}".`);
  }

  const timeoutMs = normalizePositiveInteger(options.requestTimeoutMs, PCP_DEFAULT_REQUEST_TIMEOUT_MS);
  const createSocketImpl = options.createSocketImpl || createDgramSocket;
  const randomBytesImpl = options.randomBytesImpl || generateRandomBytes;
  const randomImpl = options.randomImpl || Math.random;
  const nowImpl = options.nowImpl || Date.now;
  const setTimeoutImpl = options.setTimeoutImpl || setTimeout;
  const clearTimeoutImpl = options.clearTimeoutImpl || clearTimeout;
  const setRequestTimeoutImpl = options.setRequestTimeoutImpl || setTimeout;
  const clearRequestTimeoutImpl = options.clearRequestTimeoutImpl || clearTimeout;
  const mappings = new Map();
  const gateway = new EventEmitter();
  let stopped = false;
  let retirement = null;

  function exchangeMapping(entry, lifetimeSeconds, signal, budgetMs = timeoutMs) {
    const request = codec.build({
      clientAddress: entry.clientAddress,
      internalPort: entry.internalPort,
      externalPort: entry.externalPort,
      externalAddress: entry.externalAddress,
      lifetimeSeconds,
      protocol: entry.protocol,
      nonce: entry.nonce
    });
    return exchangeLeaseRequest({
      parse: codec.parse,
      gatewayAddress: host,
      localAddress: entry.clientAddress,
      request,
      timeoutMs: budgetMs,
      signal,
      createSocketImpl,
      randomImpl,
      setRequestTimeoutImpl,
      clearRequestTimeoutImpl,
      isStopped: () => stopped && lifetimeSeconds !== 0,
      onSend: () => {
        if (lifetimeSeconds > 0) {
          entry.sent = true;
          entry.remoteExpiresAt = Math.max(entry.remoteExpiresAt, nowImpl() + lifetimeSeconds * 1000);
        }
      }
    });
  }

  function retainUncertain(entry) {
    entry.disposition = 'uncertain';
  }

  async function disposeEntry(entry) {
    if (!entry.sent || entry.disposition === 'disposed' || entry.deleteAcknowledged) return;
    if (nowImpl() >= entry.remoteExpiresAt) { entry.disposition = 'expired'; return; }
    if (entry.retirementError) throw entry.retirementError;
    try {
      await exchangeMapping(entry, 0, undefined, Math.min(timeoutMs, entry.remoteExpiresAt - nowImpl()));
      entry.disposition = 'disposed';
      entry.deleteAcknowledged = true;
    } catch (error) {
      entry.error = error;
      if (isTemporaryPcpError(error)) entry.disposition = 'expires-unconfirmed';
      else { entry.disposition = 'failed-retirement'; entry.retirementError = error; throw error; }
    }
  }

  function loseMapping(entry, error) {
    entry.disposition = 'lost';
    entry.grantedLifetimeSeconds = 0;
    entry.error = error;
    gateway.emit('error', error);
  }

  function adoptResponse(entry, response) {
    entry.deleteAcknowledged = false;
    entry.externalPort = response.externalPort;
    entry.externalAddress = response.externalAddress;
    entry.grantedLifetimeSeconds = response.lifetimeSeconds;
    entry.grantedAt = nowImpl();
    entry.expiresAt = entry.grantedAt + response.lifetimeSeconds * 1000;
    entry.remoteExpiresAt = Math.max(entry.remoteExpiresAt, entry.expiresAt);
    entry.disposition = response.lifetimeSeconds > 0 ? 'adopted' : 'lost';
    entry.error = null;
    entry.renewalFailures = 0;
  }

  function scheduleRenewal(entry, retry = false) {
    if (stopped || entry.disposition !== 'adopted') return;
    const remainingMs = entry.expiresAt - nowImpl();
    if (remainingMs <= 0) {
      loseMapping(entry, createPcpError('PCP mapping lease expired without a renewal acknowledgement.', 'LEASE_EXPIRED'));
      return;
    }
    if (retry) entry.renewalFailures += 1;
    const dueAt = nextLeaseRenewalAt({ grantedAt: entry.grantedAt, lifetimeMs: entry.grantedLifetimeSeconds * 1000,
      renewalFailures: entry.renewalFailures, expiresAt: entry.expiresAt, now: nowImpl() });
    const delay = Math.min(remainingMs, Math.max(1, dueAt - nowImpl()));
    entry.timer = setTimeoutImpl(() => {
      entry.timer = null;
      entry.pending = renewMapping(entry);
    }, delay);
    entry.timer.unref?.();
  }

  async function renewMapping(entry) {
    const remainingMs = entry.expiresAt - nowImpl();
    if (stopped) return;
    if (remainingMs <= 0) {
      loseMapping(entry, createPcpError('PCP mapping lease expired without a renewal acknowledgement.', 'LEASE_EXPIRED'));
      return;
    }
    try {
      const response = await exchangeMapping(entry, entry.requestedLifetimeSeconds, undefined, Math.min(timeoutMs, remainingMs));
      if (response.status === 'stopped') return;
      const previousPort = entry.externalPort;
      adoptResponse(entry, response);
      if (stopped) return;
      if (response.externalPort !== previousPort) {
        await disposeEntry(entry);
        loseMapping(entry, createPcpError('Gateway renewed the mapping on a different external port.', 'MAPPING_PORT_CHANGED'));
      } else if (entry.disposition === 'lost') {
        loseMapping(entry, createPcpError('PCP gateway returned a zero lifetime for a live mapping.', 'LEASE_EXPIRED'));
      } else {
        scheduleRenewal(entry);
      }
    } catch (error) {
      entry.error = error;
      if (stopped) return;
      if (isTemporaryPcpError(error) && nowImpl() < entry.expiresAt) scheduleRenewal(entry, true);
      else loseMapping(entry, isTemporaryPcpError(error) ? createPcpError('PCP mapping lease expired without a renewal acknowledgement.', 'LEASE_EXPIRED') : error);
    } finally {
      entry.pending = null;
    }
  }

  Object.assign(gateway, {
    id: host,
    host,
    port: PCP_SERVER_PORT,
    family: 'IPv4',
    method: codec.method,
    hasLostMappings() {
      return Array.from(mappings.values()).some((entry) => entry.disposition === 'lost' || (entry.disposition === 'adopted' && nowImpl() >= entry.expiresAt));
    },
    async map(localPort, localHost, mapOptions = {}) {
      mapOptions.signal?.throwIfAborted();
      if (stopped) throw new Error('PCP mapping owner has stopped.');
      const requestedExternalAddress = String(mapOptions.publicAddress ?? '').trim();
      const lifetimeMs = mapOptions.ttl ?? options.ttl ?? PCP_DEFAULT_LIFETIME_MS;
      let entry = {
        clientAddress: String(localHost || '').trim(),
        internalPort: localPort,
        externalPort: mapOptions.externalPort ?? localPort,
        externalAddress: net.isIPv4(requestedExternalAddress) ? requestedExternalAddress : null,
        requestedLifetimeSeconds: Math.round(lifetimeMs / 1000),
        protocol: mapOptions.protocol || 'tcp',
        nonce: Buffer.from(randomBytesImpl(12)),
        grantedLifetimeSeconds: 0,
        grantedAt: null,
        expiresAt: null,
        renewalFailures: 0,
        disposition: 'pending',
        sent: false,
        remoteExpiresAt: 0,
        error: null,
        pending: null,
        timer: null
      };
      const key = `${entry.clientAddress}:${entry.protocol}:${entry.internalPort}`;
      let existing = mappings.get(key);
      if (['expires-unconfirmed', 'failed-retirement'].includes(existing?.disposition)) {
        existing.pending = disposeEntry(existing);
        try { await existing.pending; } finally { existing.pending = null; }
        if (['disposed', 'expired'].includes(existing.disposition)) {
          mappings.delete(key);
          existing = null;
        } else return { status: 'blocked', externalPort: existing.externalPort };
        if (stopped) return { status: 'stopped' };
      }
      if (existing) {
        if (!['uncertain', 'lost'].includes(existing.disposition)) throw new Error('PCP mapping already owned for this binding.');
        Object.assign(existing, { externalPort: entry.externalPort, externalAddress: entry.externalAddress, requestedLifetimeSeconds: entry.requestedLifetimeSeconds });
        entry = existing;
      } else mappings.set(key, entry);
      const requestedExternalPort = entry.externalPort;
      const priorCustody = entry.sent && !entry.deleteAcknowledged && entry.remoteExpiresAt > nowImpl();
      try {
        entry.pending = exchangeMapping(entry, entry.requestedLifetimeSeconds, mapOptions.signal);
        const response = await entry.pending;
        if (stopped || mapOptions.signal?.aborted) {
          if (response.lifetimeSeconds != null) {
            entry.externalPort = response.externalPort;
            entry.externalAddress = response.externalAddress;
            entry.remoteExpiresAt = Math.max(entry.remoteExpiresAt, nowImpl() + response.lifetimeSeconds * 1000);
          }
          retainUncertain(entry);
          if (mapOptions.signal?.aborted) throw mapOptions.signal.reason;
          return { status: 'stopped' };
        }
        adoptResponse(entry, response);
        const portChanged = response.externalPort !== requestedExternalPort;
        if (portChanged) {
          entry.pending = disposeEntry(entry);
          await entry.pending;
          if (['disposed', 'expired'].includes(entry.disposition)) mappings.delete(key);
        }
        else scheduleRenewal(entry);
        return {
          status: portChanged ? 'blocked' : entry.disposition === 'adopted' ? 'mapped' : 'lost',
          externalAddress: response.externalAddress,
          externalHost: response.externalAddress,
          externalPort: response.externalPort,
          internalHost: entry.clientAddress,
          internalPort: response.internalPort,
          protocol: response.protocol,
          leaseDurationSeconds: response.lifetimeSeconds,
          details: { epochTime: response.epochTime, ...(response.nonce ? { nonce: response.nonce.toString('hex') } : {}) }
        };
      } catch (error) {
        if (entry.retirementError) throw error;
        entry.error = error;
        const explicitRefusal = Number.isInteger(error.resultCode) && !isTemporaryPcpError(error);
        if (!entry.sent || (explicitRefusal && !priorCustody)) {
          entry.disposition = 'disposed';
          mappings.delete(key);
        } else {
          retainUncertain(entry);
        }
        throw error;
      } finally {
        entry.pending = null;
      }
    },
    stop() {
      if (retirement) return retirement;
      stopped = true;
      const entries = Array.from(mappings.values());
      for (const entry of entries) {
        if (entry.timer) clearTimeoutImpl(entry.timer);
        entry.timer = null;
      }
      retirement = (async () => {
        await Promise.allSettled(entries.map((entry) => entry.pending));
        const results = await Promise.allSettled(entries.map(disposeEntry));
        const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, 'PCP mapping retirement failed.');
        return { unconfirmed: entries.filter((entry) => entry.disposition === 'expires-unconfirmed').map(({ protocol, internalPort, externalPort, remoteExpiresAt }) => ({ protocol, internalPort, externalPort, expiresAt: remoteExpiresAt })) };
      })();
      return retirement;
    }
  });

  return gateway;
}

export function nextLeaseRenewalAt({ grantedAt, lifetimeMs, renewalFailures, expiresAt, now }) {
  if (renewalFailures === 0) return grantedAt + Math.max(lifetimeMs / 2, PCP_MIN_RENEWAL_MS);
  if (renewalFailures === 1) return grantedAt + lifetimeMs * 0.75;
  if (renewalFailures === 2) return grantedAt + lifetimeMs * 0.875;
  return now + Math.max(PCP_MIN_RENEWAL_MS, (expiresAt - now) / 2);
}

export function buildSelfHostedNatPmpMapRequest(input = {}) {
  const internalPort = normalizePort(input.internalPort, 'internalPort');
  const lifetimeSeconds = normalizeLifetimeSeconds(input.lifetimeSeconds ?? 3600);
  const externalPort = lifetimeSeconds === 0 ? 0 : normalizePort(input.externalPort ?? internalPort, 'externalPort');
  const opcode = normalizeProtocolNumber(input.protocol) === PCP_PROTOCOL.udp ? 1 : 2;
  const buffer = Buffer.alloc(12);
  buffer.writeUInt8(opcode, 1);
  buffer.writeUInt16BE(internalPort, 4);
  buffer.writeUInt16BE(externalPort, 6);
  buffer.writeUInt32BE(lifetimeSeconds, 8);
  return { buffer, internalPort, externalPort, lifetimeSeconds, opcode };
}

export function parseSelfHostedNatPmpMapResponse(buffer, expected = {}) {
  const response = Buffer.from(buffer);
  if (response.length < 16 || response.readUInt8(0) !== 0 || response.readUInt8(1) !== 128 + expected.opcode) {
    throw createPcpError('Invalid NAT-PMP MAP response header.', 'MALFORMED_RESPONSE');
  }
  const internalPort = response.readUInt16BE(8);
  if (internalPort !== expected.internalPort) return null;
  const resultCode = response.readUInt16BE(2);
  if (resultCode !== 0) {
    const code = ({ 1: 'UNSUPP_VERSION', 2: 'NOT_AUTHORIZED', 3: 'NETWORK_FAILURE', 4: 'NO_RESOURCES', 5: 'UNSUPP_OPCODE' })[resultCode] ?? `RESULT_${resultCode}`;
    throw createPcpError(`NAT-PMP MAP request failed: ${code}.`, code, { resultCode });
  }
  return { internalPort, externalPort: response.readUInt16BE(10), lifetimeSeconds: response.readUInt32BE(12),
    epochTime: response.readUInt32BE(4), externalAddress: null, protocol: expected.opcode === 1 ? 'UDP' : 'TCP' };
}

const PCP_CODEC = { method: 'pcp', build: buildSelfHostedPcpMapRequest, parse: parseSelfHostedPcpMapResponse };
const NAT_PMP_CODEC = { method: 'nat-pmp', build: buildSelfHostedNatPmpMapRequest, parse: parseSelfHostedNatPmpMapResponse };

export function createSelfHostedPcpGateway(gatewayAddress, options = {}) {
  return createLeaseGateway(gatewayAddress, PCP_CODEC, options);
}

export function createSelfHostedNatPmpGateway(gatewayAddress, options = {}) {
  return createLeaseGateway(gatewayAddress, NAT_PMP_CODEC, options);
}
