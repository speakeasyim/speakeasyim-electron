import os from 'os';
import { EventEmitter } from 'node:events';
import { createSocket } from 'node:dgram';
import { gateway4async } from 'default-gateway';
import { upnpNat } from '@achingbrain/nat-port-mapper';
import { createSelfHostedPcpGateway, createSelfHostedNatPmpGateway } from './pcpGateway.js';
import { createSelfHostedUpnpGateway } from './upnpGateway.js';
import { runSelfHostedRouterMapping } from './routerMapping.js';

const DEFAULT_UPNP_DISCOVERY_TIMEOUT_MS = 4_000;
const DEFAULT_MAX_UPNP_GATEWAYS = 2;
const DEFAULT_NAT_PMP_PREFLIGHT_TIMEOUT_MS = 1_500;
const DEFAULT_RETIREMENT_TIMEOUT_MS = 15_000;

function normalizeInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function isAbortLikeError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

function isPrivateIpv4(address) {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(String(address || ''));
}

function chooseTextValue(values, fallback = null) {
  for (const value of values) {
    const normalized = String(value ?? '').trim();
    if (normalized) {
      return normalized;
    }
  }

  return fallback;
}

function getIpv4InterfaceAddresses(networkInterfacesValue, preferredInterface = null) {
  const entries = Object.entries(networkInterfacesValue || {});
  const addresses = [];

  for (const [interfaceName, records] of entries) {
    for (const record of records || []) {
      const family = String(record?.family || '').toLowerCase();
      if (family !== 'ipv4') {
        continue;
      }

      if (record.internal) {
        continue;
      }

      addresses.push({
        interfaceName,
        address: record.address,
        preferred: preferredInterface != null && interfaceName === preferredInterface,
        private: isPrivateIpv4(record.address)
      });
    }
  }

  addresses.sort((left, right) => {
    if (left.preferred !== right.preferred) {
      return left.preferred ? -1 : 1;
    }
    if (left.private !== right.private) {
      return left.private ? -1 : 1;
    }
    return left.interfaceName.localeCompare(right.interfaceName);
  });

  return addresses;
}

export async function resolveSelfHostedLocalNetworkContext(options = {}) {
  const gatewayResolver = options.gateway4asyncImpl || gateway4async;
  const networkInterfacesImpl = options.networkInterfacesImpl || os.networkInterfaces;
  let gatewayInfo = null;
  let gatewayError = null;

  try {
    gatewayInfo = await gatewayResolver();
  } catch (error) {
    gatewayError = String(error.message || error);
  }

  const interfaceName = gatewayInfo?.int || null;
  const addresses = getIpv4InterfaceAddresses(networkInterfacesImpl(), interfaceName);
  const localAddress = addresses[0]?.address || null;

  return {
    localAddress,
    interfaceName,
    gatewayAddress: gatewayInfo?.gateway || null,
    gatewayError
  };
}

async function discoverUpnpGateways(options = {}) {
  options.signal.throwIfAborted();
  const client = (options.upnpNatImpl || upnpNat)({
    autoRefresh: false,
    description: 'Speakeasy Self-Host'
  });
  const timeoutMs = normalizeInteger(options.discoveryTimeoutMs, DEFAULT_UPNP_DISCOVERY_TIMEOUT_MS);
  const maxGateways = normalizeInteger(options.maxGateways, DEFAULT_MAX_UPNP_GATEWAYS);
  const controller = new AbortController();
  const onAbort = () => controller.abort(options.signal.reason);
  options.signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const gateways = [];

  try {
    for await (const service of client.findGateways({
      signal: controller.signal
    })) {
      if (service.family === 'IPv6') { await service.stop(); continue; }
      const gateway = (options.createUpnpGatewayImpl || createSelfHostedUpnpGateway)(service, { description: 'Speakeasy Self-Host' });
      options.registerGateway(gateway);
      gateways.push(gateway);
      options.signal.throwIfAborted();
      if (gateways.length >= maxGateways) {
        controller.abort();
        break;
      }
    }
  } catch (error) {
    if (!isAbortLikeError(error)) {
      throw error;
    }
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', onAbort);
  }

  return gateways;
}

async function probeNatPmpGateway(gatewayAddress, timeoutMs = DEFAULT_NAT_PMP_PREFLIGHT_TIMEOUT_MS, signal) {
  signal.throwIfAborted();
  return await new Promise((resolve) => {
    const socket = createSocket('udp4');
    let settled = false;
    const finish = (responsive) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      socket.close();
      resolve(responsive);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);

    socket.once('message', () => {
      finish(true);
    });
    socket.once('error', () => {
      finish(false);
    });
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    socket.send(Buffer.from([0, 0]), 5351, gatewayAddress);
  });
}

export function createSelfHostedRouterMappingRuntime(options = {}) {
  const signal = options.signal;
  if (!(signal instanceof AbortSignal)) {
    throw new TypeError('createSelfHostedRouterMappingRuntime requires a lifecycle AbortSignal.');
  }

  const admission = new AbortController();
  const gateways = new Map();
  let networkContext = null;
  let plan = null;
  let running = Promise.resolve();
  let retirement = null;
  let stopped = false;

  const retirementTimeoutMs = normalizeInteger(options.retirementTimeoutMs, DEFAULT_RETIREMENT_TIMEOUT_MS);
  function boundRetirement(work) {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Router mapping retirement deadline expired; disposal remains unconfirmed.')), retirementTimeoutMs);
    });
    return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
  }

  const fence = () => admission.signal.throwIfAborted();
  const skipped = () => ({ enabled: true, skipped: true, reason: 'shutting-down', results: [], summary: { succeeded: 0, manualInterventionRequired: true }, blocked: true });

  function registerGateway(gateway, methodKey) {
    if (gateways.has(gateway)) return gateways.get(gateway).adapter;
    const entries = new Map();
    const record = { gateway, methodKey, entries, invalid: false, retirement: null, retirementWork: null, disposition: 'live' };
    const invalidate = (error) => {
      if (record.invalid) return;
      record.invalid = true;
      record.error = error;
    };
    const onLoss = (error) => {
      if (record.invalid) return;
      invalidate(error);
      if (!admission.signal.aborted) runtime.emit('mapping-lost', { method: gateway.method, gatewayId: gateway.id, error });
    };
    gateway.on?.('error', onLoss);
    gateway.on?.('invalidated', invalidate);
    record.onInvalidated = invalidate;
    record.onLoss = onLoss;
    record.adapter = new Proxy(gateway, {
      get(target, property) {
        if (property === 'mappingWaiterTimedOut') return () => {
          record.invalid = true;
          for (const entry of entries.values()) entry.disposition = 'pending-retirement';
          retireGateway(record).catch((error) => { record.retirementError = error; });
        };
        const value = Reflect.get(target, property);
        if (!['map', 'mapPort', 'mapBinding', 'mapAll', 'mapRange', 'mapPortRange', 'mapRangePort', 'mapAllRange'].includes(property) || typeof value !== 'function') return value;
        return (port, address, mapOptions) => {
          fence();
          if (record.retirement) throw new Error('Router gateway is retiring.');
          const { signal: _signal, ...binding } = mapOptions;
          const identity = JSON.stringify([property, port, address, binding]);
          const existing = entries.get(identity);
          if (existing) return existing.promise;
          const entry = { disposition: 'pending', admitted: false, promise: null };
          entries.set(identity, entry);
          entry.promise = Promise.resolve().then(() => {
            fence();
            entry.admitted = true;
            return value.call(target, port, address, { ...binding, signal: admission.signal });
          }).then((response) => {
            if (admission.signal.aborted || record.invalid) {
              entry.disposition = 'pending-retirement';
              return { status: 'skipped' };
            }
            if (response?.status === 'mapped') entry.disposition = 'adopted';
            else entries.delete(identity);
            return response;
          }, (error) => {
            if (admission.signal.aborted) entry.disposition = 'pending-retirement';
            else entries.delete(identity);
            throw error;
          });
          return entry.promise;
        };
      }
    });
    gateways.set(gateway, record);
    if (stopped) retireGateway(record).catch((error) => { record.retirementError = error; });
    return record.adapter;
  }

  function retireGateway(record) {
    if (record.retirement) return record.retirement;
    record.disposition = 'pending-retirement';
    record.retirementWork = (async () => {
      await Promise.allSettled(Array.from(record.entries.values(), (entry) => entry.promise));
      const report = await record.gateway.stop();
      record.gateway.off?.('error', record.onLoss);
      record.gateway.off?.('invalidated', record.onInvalidated);
      return report;
    })();
    record.retirement = boundRetirement(record.retirementWork).then(() => {
      record.disposition = 'disposed';
    }, (error) => {
      record.disposition = 'failed-retirement';
      record.retirementError = error;
      throw error;
    });
    return record.retirement;
  }

  async function retireRecords(records) {
    const outcomes = await Promise.allSettled(records.map(retireGateway));
    for (const record of records) gateways.delete(record.gateway);
    return outcomes.flatMap((outcome, index) => outcome.status === 'rejected'
      ? [`${records[index].gateway.method} ${records[index].gateway.id}: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`] : []);
  }

  const liveRecords = (key) => Array.from(gateways.values()).filter((record) => record.methodKey === key && record.disposition === 'live' && !record.invalid);
  async function discoverMissing() {
    fence();
    const discoveryErrors = {};
    let pcpGateway = null;
    let natPmpGateway = null;
    try {
      if (!liveRecords('upnp').length) await discoverUpnpGateways({ ...options, signal: admission.signal, registerGateway: (gateway) => registerGateway(gateway, 'upnp') });
    } catch (error) {
      fence();
      discoveryErrors.upnp = String(error.message || error);
    }
    fence();
    try {
      if (networkContext.gatewayAddress && !liveRecords('pcp').length) {
        pcpGateway = (options.createPcpGatewayImpl || createSelfHostedPcpGateway)(networkContext.gatewayAddress, { description: 'Speakeasy Self-Host' });
        registerGateway(pcpGateway, 'pcp');
      }
    } catch (error) {
      fence();
      discoveryErrors.pcp = String(error.message || error);
    }
    fence();
    try {
      if (networkContext.gatewayAddress && !liveRecords('natPmp').length) {
        const probeGateway = options.probeNatPmpGatewayImpl || probeNatPmpGateway;
        const responsive = await probeGateway(networkContext.gatewayAddress,
          normalizeInteger(options.natPmpPreflightTimeoutMs, DEFAULT_NAT_PMP_PREFLIGHT_TIMEOUT_MS), admission.signal);
        fence();
        if (responsive) {
          natPmpGateway = (options.createNatPmpGatewayImpl || createSelfHostedNatPmpGateway)(networkContext.gatewayAddress, { description: 'Speakeasy Self-Host' });
          registerGateway(natPmpGateway, 'natPmp');
        } else discoveryErrors.natPmp = `NAT-PMP gateway ${networkContext.gatewayAddress} did not respond to preflight.`;
      }
    } catch (error) {
      fence();
      discoveryErrors.natPmp = String(error.message || error);
    }
    fence();
    return discoveryErrors;
  }

  function stop() {
    if (retirement) return retirement;
    stopped = true;
    admission.abort(signal.aborted ? signal.reason : undefined);
    signal.removeEventListener('abort', onAbort);
    const children = Array.from(gateways.values(), retireGateway);
    const work = (async () => {
      await Promise.allSettled([running, ...children]);
      const records = Array.from(gateways.values());
      const outcomes = await Promise.allSettled(records.map(retireGateway));
      const failures = outcomes.filter((outcome) => outcome.status === 'rejected').map((outcome) => outcome.reason);
      if (failures.length) throw new AggregateError(failures, 'Router mapping retirement failed.');
      for (const record of records) gateways.delete(record.gateway);
    })();
    retirement = boundRetirement(work);
    retirement.catch((error) => { runtime.retirementError = error; });
    return retirement;
  }

  const onAbort = () => { stop().catch((error) => { runtime.retirementError = error; }); };
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();

  function run(input = {}) {
    if (stopped) return Promise.resolve(skipped());
    const pending = running.then(async () => {
      if (stopped) return skipped();
      const nextPlan = JSON.stringify([input.portRoles, input.localAddress, input.publicAddress, input.publicHost, input.includeRangeTargets, input.autoFallbackToSamples]);
      const nextContext = await resolveSelfHostedLocalNetworkContext(options);
      fence();
      const contextChanged = networkContext !== null && ['localAddress', 'interfaceName', 'gatewayAddress'].some((key) => networkContext[key] !== nextContext[key]);
      const retireAll = plan !== nextPlan || contextChanged;
      const stale = Array.from(gateways.values()).filter((record) => {
        if (retireAll || record.invalid) return true;
        return record.gateway.hasLostMappings?.();
      });
      const retirementErrors = await retireRecords(stale);
      fence();
      plan = nextPlan;
      networkContext = nextContext;
      const discoveryErrors = await discoverMissing();
      if (nextContext.gatewayError) discoveryErrors.gateway = nextContext.gatewayError;
      if (retirementErrors.length) discoveryErrors.retirement = retirementErrors.join('; ');
      fence();
      const clients = Object.fromEntries(['upnp', 'pcp', 'natPmp'].map((key) => [key, liveRecords(key).length
        ? { discoverGateways: () => liveRecords(key).map((record) => record.adapter) } : null]));
      const runMapping = options.runRouterMappingImpl || runSelfHostedRouterMapping;
      const result = await runMapping({
        ...input,
        signal: admission.signal,
        clients,
        localAddress: input.localAddress || networkContext.localAddress,
        publicAddress: chooseTextValue([input.publicAddress, input.publicHost])
      });
      if (stopped) return skipped();
      return { ...result, localAddress: result.localAddress || networkContext.localAddress, gatewayAddress: networkContext.gatewayAddress, interfaceName: networkContext.interfaceName, discoveryErrors };
    }).catch((error) => {
      if (admission.signal.aborted && error === admission.signal.reason) return skipped();
      throw error;
    });
    running = pending.catch((error) => { runtime.lastRunError = error; });
    return pending;
  }

  const runtime = Object.assign(new EventEmitter(), { run, stop });
  return runtime;
}

export async function runLiveSelfHostedRouterMapping(options = {}) {
  if (!options.routerMappingRuntime || typeof options.routerMappingRuntime.run !== 'function') {
    throw new TypeError('runLiveSelfHostedRouterMapping requires its owner routerMappingRuntime.');
  }
  return options.routerMappingRuntime.run(options);
}
