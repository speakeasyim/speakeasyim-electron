import { EventEmitter } from 'node:events';
import { nextLeaseRenewalAt } from './pcpGateway.js';

function gatewayError(message, code) {
  return Object.assign(new Error(message), { code });
}

function soapError(error) {
  if (error.name !== 'UPnPError') return error;
  return Object.assign(error, { code: `UPNP_${/Code (\d+) -/.exec(error.message)?.[1] ?? 'UNKNOWN'}` });
}

export function createSelfHostedUpnpGateway(service, options = {}) {
  const now = options.nowImpl || Date.now;
  const setTimer = options.setTimeoutImpl || setTimeout;
  const clearTimer = options.clearTimeoutImpl || clearTimeout;
  const setRequestTimer = options.setRequestTimeoutImpl || setTimeout;
  const clearRequestTimer = options.clearRequestTimeoutImpl || clearTimeout;
  const requestTimeoutMs = options.requestTimeoutMs ?? 3_000;
  const description = options.description ?? 'Speakeasy Self-Host';
  const lifetimeMs = options.ttl ?? 3_600_000;
  const entries = new Map();
  const gateway = new EventEmitter();
  let stopped = false;
  let retirement = null;
  let externalAddress = null;

  async function soap(action, args, signal, onSend = () => {}, timeoutMs = requestTimeoutMs) {
    signal?.throwIfAborted();
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setRequestTimer(() => controller.abort(gatewayError('Router request timed out.', 'ETIMEDOUT')), timeoutMs);
    try {
      let device;
      try {
        device = await service.getGateway({ signal: controller.signal });
      } catch (error) {
        if (controller.signal.aborted) throw controller.signal.reason;
        const failure = gatewayError(`Router gateway is unreachable: ${error.message}`, 'GATEWAY_UNREACHABLE');
        gateway.emit(Array.from(entries.values()).some((entry) => entry.disposition === 'adopted') ? 'error' : 'invalidated', failure);
        throw failure;
      }
      controller.signal.throwIfAborted();
      onSend();
      const body = await device.run('urn:schemas-upnp-org:service:WANIPConnection:2', action, Object.entries(args), { signal: controller.signal });
      const key = Object.keys(body).find((name) => name === `${action}Response` || name.endsWith(`:${action}Response`));
      if (!key) throw gatewayError(`Missing ${action} response.`, 'MALFORMED_RESPONSE');
      return body[key];
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      throw soapError(error);
    } finally {
      clearRequestTimer(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  function addArgs(entry) {
    return { NewRemoteHost: '', NewExternalPort: entry.requestedExternalPort, NewProtocol: entry.protocol.toUpperCase(),
      NewInternalPort: entry.internalPort, NewInternalClient: entry.internalHost, NewEnabled: 1,
      NewPortMappingDescription: entry.description, NewLeaseDuration: entry.lifetimeSeconds };
  }

  async function add(entry, signal) {
    let sentExpiresAt = null;
    try {
      const response = await soap('AddAnyPortMapping', addArgs(entry), signal, () => {
        if (entry.firstSentAt === null) entry.firstSentAt = now();
        sentExpiresAt = now() + entry.lifetimeSeconds * 1000;
        entry.remoteExpiresAt = Math.max(entry.remoteExpiresAt, sentExpiresAt);
      });
      const port = Number(response.NewReservedPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw gatewayError('Router returned an invalid reserved port.', 'MALFORMED_RESPONSE');
      }
      entry.externalPort = port;
      entry.deleteAcknowledged = false;
      entry.grantedAt = now();
      entry.expiresAt = entry.grantedAt + entry.lifetimeSeconds * 1000;
      entry.remoteExpiresAt = Math.max(entry.remoteExpiresAt, entry.expiresAt);
      const previous = entry.allocations.get(port);
      entry.allocations.set(port, {
        authorityExpiresAt: Math.max(previous?.authorityExpiresAt ?? 0, sentExpiresAt),
        custodyExpiresAt: Math.max(previous?.custodyExpiresAt ?? 0, entry.expiresAt)
      });
      return port;
    } catch (error) {
      if (sentExpiresAt !== null && error.name !== 'UPnPError') {
        entry.unidentifiedExpiresAt = Math.max(entry.unidentifiedExpiresAt, sentExpiresAt);
        entry.deleteAcknowledged = false;
      }
      throw error;
    }
  }

  async function dispose(entry) {
    if (entry.firstSentAt === null || entry.deleteAcknowledged) return;
    for (const [port, allocation] of entry.allocations) {
      if (now() >= allocation.custodyExpiresAt) entry.allocations.delete(port);
    }
    if (now() >= entry.unidentifiedExpiresAt) entry.unidentifiedExpiresAt = 0;
    if (entry.allocations.size === 0 && entry.unidentifiedExpiresAt === 0) { entry.disposition = 'expired'; return; }
    if (entry.retirementError) throw entry.retirementError;
    for (const [port, allocation] of entry.allocations) {
      if (now() >= allocation.authorityExpiresAt) continue;
      try {
        await soap('DeletePortMapping', { NewRemoteHost: '', NewExternalPort: port, NewProtocol: entry.protocol.toUpperCase() },
          undefined, undefined, Math.min(requestTimeoutMs, allocation.authorityExpiresAt - now()));
        entry.allocations.delete(port);
      } catch (error) {
        if (error.code === 'UPNP_714') entry.allocations.delete(port);
        else if (error.name === 'UPnPError') {
          entry.disposition = 'failed-retirement';
          entry.retirementError = error;
          throw error;
        } else entry.error = error;
      }
    }
    entry.deleteAcknowledged = entry.allocations.size === 0 && entry.unidentifiedExpiresAt === 0;
    entry.disposition = entry.deleteAcknowledged ? 'disposed' : 'expires-unconfirmed';
  }

  function lose(entry, error) {
    if (entry.disposition === 'lost') return;
    entry.disposition = 'lost';
    entry.error = error;
    gateway.emit('error', error);
  }

  function schedule(entry, retry = false) {
    if (stopped || entry.disposition !== 'adopted') return;
    const remaining = entry.expiresAt - now();
    if (remaining <= 0) { lose(entry, gatewayError('Router mapping lease expired.', 'LEASE_EXPIRED')); return; }
    if (retry) entry.renewalFailures += 1;
    const dueAt = nextLeaseRenewalAt({ grantedAt: entry.grantedAt, lifetimeMs: entry.lifetimeSeconds * 1000,
      renewalFailures: entry.renewalFailures, expiresAt: entry.expiresAt, now: now() });
    entry.timer = setTimer(() => {
      entry.timer = null;
      entry.pending = renew(entry).finally(() => { entry.pending = null; });
    }, Math.min(remaining, Math.max(1, dueAt - now())));
    entry.timer.unref?.();
  }

  async function renew(entry) {
    if (stopped) return;
    if (now() >= entry.expiresAt) { lose(entry, gatewayError('Router mapping lease expired.', 'LEASE_EXPIRED')); return; }
    try {
      const port = await add(entry);
      if (port !== entry.requestedExternalPort) {
        await dispose(entry);
        if (!stopped) lose(entry, gatewayError('Router renewed the mapping on a different external port.', 'MAPPING_PORT_CHANGED'));
      } else if (!stopped) {
        entry.renewalFailures = 0;
        schedule(entry);
      }
    } catch (error) {
      entry.error = error;
      if (stopped) return;
      if (error.name === 'UPnPError') lose(entry, error);
      else if (now() >= entry.expiresAt) lose(entry, gatewayError('Router mapping lease expired.', 'LEASE_EXPIRED'));
      else schedule(entry, true);
    }
  }

  Object.assign(gateway, {
    id: service.id,
    method: 'upnp',
    hasLostMappings() {
      return Array.from(entries.values()).some((entry) => entry.disposition === 'lost' || (entry.disposition === 'adopted' && now() >= entry.expiresAt));
    },
    async map(localPort, localHost, input = {}) {
      input.signal?.throwIfAborted();
      if (stopped) throw new Error('UPnP mapping owner has stopped.');
      const protocol = input.protocol ?? 'tcp';
      const requestedExternalPort = input.externalPort ?? localPort;
      const key = `${protocol}:${requestedExternalPort}`;
      let entry = entries.get(key);
      if (['expires-unconfirmed', 'failed-retirement'].includes(entry?.disposition)) {
        entry.pending = dispose(entry);
        try { await entry.pending; } finally { entry.pending = null; }
        if (['disposed', 'expired'].includes(entry.disposition)) {
          entries.delete(key);
          entry = null;
        } else return { status: 'blocked', externalPort: entry.externalPort };
        if (stopped) return { status: 'stopped' };
      }
      if (entry && !['uncertain', 'lost'].includes(entry.disposition)) throw new Error('UPnP mapping already owned for this binding.');
      if (!entry) {
        entry = { protocol, requestedExternalPort, externalPort: null, allocations: new Map(), unidentifiedExpiresAt: 0, internalPort: localPort, internalHost: localHost,
          description: input.description ?? description,
          lifetimeSeconds: Math.round((input.ttl ?? lifetimeMs) / 1000), firstSentAt: null, expiresAt: null, remoteExpiresAt: 0,
          grantedAt: null, renewalFailures: 0, disposition: 'pending', timer: null, pending: null, deleteAcknowledged: false };
        entries.set(key, entry);
      }
      const priorCustody = entry.firstSentAt !== null && !entry.deleteAcknowledged && entry.remoteExpiresAt > now();
      entry.pending = (async () => {
        try {
          const port = await add(entry, input.signal);
          if (stopped || input.signal?.aborted) {
            entry.disposition = 'uncertain';
            if (input.signal?.aborted) throw input.signal.reason;
            return { status: 'stopped' };
          }
          const changed = port !== requestedExternalPort;
          if (changed) {
            await dispose(entry);
            if (['disposed', 'expired'].includes(entry.disposition)) entries.delete(key);
          }
          else { entry.disposition = 'adopted'; entry.renewalFailures = 0; schedule(entry); }
          const details = {};
          if (!changed && externalAddress === null) {
            try { externalAddress = (await soap('GetExternalIPAddress', {}, input.signal)).NewExternalIPAddress; }
            catch (error) { details.externalAddressError = error.message; }
          }
          return { status: changed ? 'blocked' : 'mapped', externalPort: port, internalPort: localPort, internalHost: localHost,
            externalAddress, protocol: protocol.toUpperCase(), leaseDurationSeconds: entry.lifetimeSeconds, details };
        } catch (error) {
          if (entry.retirementError) throw error;
          if (entry.firstSentAt === null || (error.name === 'UPnPError' && !priorCustody)) {
            entry.disposition = 'disposed';
            entries.delete(key);
          } else entry.disposition = 'uncertain';
          throw error;
        } finally { entry.pending = null; }
      })();
      return entry.pending;
    },
    stop() {
      if (retirement) return retirement;
      stopped = true;
      const retained = Array.from(entries.values());
      for (const entry of retained) { if (entry.timer) clearTimer(entry.timer); entry.timer = null; }
      retirement = (async () => {
        await Promise.allSettled(retained.map((entry) => entry.pending));
        const outcomes = await Promise.allSettled(retained.map(dispose));
        const failures = outcomes.filter((result) => result.status === 'rejected').map((result) => result.reason);
        try { await service.stop(); } catch (error) { failures.push(error); }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) throw new AggregateError(failures, 'UPnP mapping retirement failed.');
        return { unconfirmed: retained.filter((entry) => entry.disposition === 'expires-unconfirmed').flatMap((entry) => {
          const allocations = Array.from(entry.allocations, ([externalPort, allocation]) => ({ externalPort, expiresAt: allocation.custodyExpiresAt }));
          if (entry.unidentifiedExpiresAt > now()) allocations.push({ externalPort: null, expiresAt: entry.unidentifiedExpiresAt });
          return allocations.map((allocation) => ({ protocol: entry.protocol, internalPort: entry.internalPort, ...allocation }));
        }) };
      })();
      return retirement;
    }
  });
  return gateway;
}
