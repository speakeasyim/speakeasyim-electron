import { createReachabilityCheckResult } from './reachabilityContracts.js';
import { normalizeProbeResponse } from './reachabilityVerifier.js';
import { SELF_HOST_PORT_TARGET_KIND } from './portRoles.js';

const DEFAULT_CHECK_HOST_BASE_URL = 'https://check-host.net';
const DEFAULT_MAX_NODES = 2;

function toIsoString(value = Date.now()) {
  return new Date(value).toISOString();
}

function normalizeBaseUrl(value) {
  return String(value || DEFAULT_CHECK_HOST_BASE_URL).trim().replace(/\/+$/, '');
}

function normalizeInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function getFetchImpl(fetchImpl) {
  if (typeof fetchImpl === 'function') {
    return fetchImpl;
  }

  if (typeof globalThis.fetch === 'function') {
    return globalThis.fetch.bind(globalThis);
  }

  throw new TypeError('A fetch implementation is required for Check-Host probes.');
}

function getCheckType(kind) {
  if (kind === 'http-request' || kind === 'https-request') {
    return 'http';
  }

  if (kind === 'tcp-connect' || kind === 'tcp-range-sample') {
    return 'tcp';
  }

  if (kind === 'udp-probe' || kind === 'udp-range-sample') {
    return 'udp';
  }

  throw new TypeError(`Unsupported reachability probe kind "${kind}".`);
}

function buildTarget(request, portOverride = null) {
  const port = Number.isInteger(portOverride) ? portOverride : request.publicPort;

  if (request.kind === 'http-request') {
    return `http://${request.host}:${port}${request.requestPath || '/'}`;
  }

  if (request.kind === 'https-request') {
    return `https://${request.host}:${port}${request.requestPath || '/'}`;
  }

  return `${request.host}:${port}`;
}

function buildStartUrl(request, options = {}, portOverride = null) {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const maxNodes = normalizeInteger(options.maxNodes, DEFAULT_MAX_NODES);
  const checkType = getCheckType(request.kind);
  const url = new URL(`${baseUrl}/check-${checkType}`);
  url.searchParams.set('host', buildTarget(request, portOverride));
  url.searchParams.set('max_nodes', String(maxNodes));
  return url.toString();
}

async function fetchCheckHostJson(url, options = {}) {
  const fetchImpl = getFetchImpl(options.fetchImpl);
  const response = await fetchImpl(url, {
    headers: {
      Accept: 'application/json'
    },
    signal: options.signal
  });

  if (!response.ok) {
    throw new Error(`Check-Host request failed with ${response.status}.`);
  }

  return response.json();
}

function getSampleCheck(check, port) {
  return {
    id: `${check.id}:sample:${port}`,
    roleId: check.roleId,
    targetKind: SELF_HOST_PORT_TARGET_KIND.SINGLE,
    protocol: check.protocol,
    method: check.protocol === 'udp' ? 'udp-probe' : 'tcp-connect',
    host: check.host,
    publicPort: port
  };
}

function aggregateRangeStatus(results = []) {
  if (results.length === 0) {
    return 'indeterminate';
  }

  const reachable = results.filter((result) => result.status === 'reachable');
  const timeout = results.filter((result) => result.status === 'timeout');
  const error = results.filter((result) => result.status === 'error');

  if (reachable.length === results.length) {
    return 'reachable';
  }

  if (reachable.length > 0) {
    return 'indeterminate';
  }

  if (timeout.length === results.length) {
    return 'timeout';
  }

  if (error.length === results.length) {
    return 'error';
  }

  return 'indeterminate';
}

function aggregateSampleResults(startResult, normalizedSamples, now) {
  const check = startResult.check;
  const status = aggregateRangeStatus(normalizedSamples);
  const firstReachable = normalizedSamples.find((result) => result.status === 'reachable');

  return createReachabilityCheckResult({
    checkId: check.id,
    roleId: check.roleId,
    targetKind: check.targetKind,
    protocol: check.protocol,
    method: check.method,
    host: check.host,
    publicStartPort: check.publicStartPort ?? null,
    publicEndPort: check.publicEndPort ?? null,
    status,
    latencyMs: firstReachable?.latencyMs ?? null,
    observedAt: now,
    details: {
      samplePorts: [...startResult.samplePorts],
      sampleResults: normalizedSamples
    }
  });
}

function hasPendingObservation(result) {
  return (result.details?.counts?.pending ?? 0) > 0;
}

export function createCheckHostProbeClient(deps = {}) {
  const baseUrl = normalizeBaseUrl(deps.baseUrl);
  const maxNodes = normalizeInteger(deps.maxNodes, DEFAULT_MAX_NODES);

  return {
    async startProbe({ check, request, signal }) {
      const samplePorts = Array.isArray(request.samplePorts) && request.samplePorts.length > 0
        ? [...request.samplePorts]
        : [];

      if (request.kind === 'tcp-range-sample' || request.kind === 'udp-range-sample') {
        const startResults = await Promise.all(samplePorts.map((samplePort) => fetchCheckHostJson(
          buildStartUrl(request, { baseUrl, maxNodes }, samplePort),
          { fetchImpl: deps.fetchImpl, signal }
        )));

        return {
          check,
          samplePorts,
          requestIds: startResults.map((result) => result.request_id),
          permanentLinks: startResults.map((result) => result.permanent_link).filter(Boolean),
          raw: startResults
        };
      }

      const raw = await fetchCheckHostJson(
        buildStartUrl(request, { baseUrl, maxNodes }),
        { fetchImpl: deps.fetchImpl, signal }
      );

      return {
        requestId: raw.request_id,
        permanentLink: raw.permanent_link ?? null,
        raw,
        check
      };
    },

    async pollProbe({ requestId, startResult, signal }) {
      if (Array.isArray(startResult?.requestIds) && startResult.requestIds.length > 0) {
        const samplePayloads = await Promise.all(startResult.requestIds.map((sampleRequestId) => fetchCheckHostJson(
          `${baseUrl}/check-result/${encodeURIComponent(sampleRequestId)}`,
          { fetchImpl: deps.fetchImpl, signal }
        )));
        const now = toIsoString();
        const normalizedSamples = startResult.samplePorts.map((port, index) => normalizeProbeResponse(samplePayloads[index], {
          check: getSampleCheck(startResult.check, port),
          now
        }));

        if (normalizedSamples.some(hasPendingObservation)) {
          return {
            completed: false,
            samples: normalizedSamples
          };
        }

        return {
          completed: true,
          result: aggregateSampleResults(startResult, normalizedSamples, now)
        };
      }

      return fetchCheckHostJson(
        `${baseUrl}/check-result/${encodeURIComponent(requestId)}`,
        { fetchImpl: deps.fetchImpl, signal }
      );
    }
  };
}

export {
  DEFAULT_CHECK_HOST_BASE_URL,
  DEFAULT_MAX_NODES,
  buildStartUrl,
  buildTarget
};
