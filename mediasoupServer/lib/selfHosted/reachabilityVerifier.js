import {
  createReachabilityCheckResult,
  createReachabilityVerificationPlan,
  summarizeReachabilityCheckResults
} from './reachabilityContracts.js';
import { SELF_HOST_PORT_TARGET_KIND } from './portRoles.js';

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const NODE_OBSERVATION_KEYS = [
  'address',
  'time',
  'timeout',
  'pending',
  'error',
  'error_message',
  'message'
];
const TERMINAL_COUNT_KEYS = [
  'reachable',
  'timeout',
  'error',
  'indeterminate'
];

function toIsoString(value = Date.now()) {
  return new Date(value).toISOString();
}

function normalizeString(value) {
  return (value == null ? '' : value);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOwnProperty(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function hasAnyOwnProperty(value, keys) {
  for (const key of keys) {
    if (hasOwnProperty(value, key)) {
      return true;
    }
  }

  return false;
}

function firstTextValue(values, fallback = null) {
  for (const value of values) {
    const normalized = normalizeString(value);
    if (normalized) {
      return normalized;
    }
  }

  return fallback;
}

function getContextCheckId(context, fallback) {
  if (context.check?.id) {
    return context.check.id;
  }

  if (context.checkId) {
    return context.checkId;
  }

  return fallback;
}

function getContextRoleId(context, fallback) {
  if (context.check?.roleId) {
    return context.check.roleId;
  }

  if (context.roleId) {
    return context.roleId;
  }

  return fallback;
}

function selectSampleObservation(groups, observations) {
  for (const group of groups) {
    if (group.length > 0) {
      return group[0];
    }
  }

  return observations[0] ?? null;
}

function hasPositiveCount(counts, keys) {
  for (const key of keys) {
    if ((counts[key] ?? 0) > 0) {
      return true;
    }
  }

  return false;
}

function isCheckHostNodeKey(key) {
  if (key.endsWith('.node.check-host.net')) {
    return true;
  }

  if (key.startsWith('node-')) {
    return true;
  }

  return key.startsWith('check-');
}

function looksLikeNodeObservation(entry) {
  return isPlainObject(entry) && hasAnyOwnProperty(entry, NODE_OBSERVATION_KEYS);
}

function looksLikeCheckHostHttpTuple(entry) {
  return Array.isArray(entry) &&
    entry.length >= 5 &&
    !Array.isArray(entry[0]) &&
    (
      typeof entry[0] === 'number' ||
      typeof entry[0] === 'string'
    );
}

function normalizeNodeObservation(nodeId, entry) {
  if (entry == null) {
    return {
      nodeId,
      status: 'pending',
      address: null,
      latencyMs: null,
      error: null
    };
  }

  if (Array.isArray(entry)) {
    if (entry.length === 0) {
      return {
        nodeId,
        status: 'pending',
        address: null,
        latencyMs: null,
        error: null
      };
    }

    if (entry.every((item) => looksLikeCheckHostHttpTuple(item))) {
      return normalizeNodeObservation(nodeId, entry[entry.length - 1]);
    }

    if (looksLikeCheckHostHttpTuple(entry)) {
      const successFlag = Number(entry[0]) === 1;
      const latencySeconds = Number(entry[1]);
      const message = normalizeString(entry[2]);
      const responseCode = normalizeString(entry[3]);
      const address = normalizeString(entry[4]) || null;

      if (successFlag || (/^ok$/i.test(message) && /^[23]/.test(responseCode))) {
        return {
          nodeId,
          status: 'reachable',
          address,
          latencyMs: Number.isFinite(latencySeconds) ? latencySeconds * 1000 : null,
          error: null
        };
      }

      if (message.toLowerCase().includes('timeout')) {
        return {
          nodeId,
          status: 'timeout',
          address,
          latencyMs: null,
          error: firstTextValue([message, responseCode])
        };
      }

      return {
        nodeId,
        status: 'error',
        address,
        latencyMs: null,
        error: firstTextValue([message, responseCode], 'HTTP probe failed')
      };
    }

    return normalizeNodeObservation(nodeId, entry[entry.length - 1]);
  }

  if (typeof entry === 'string') {
    const normalized = entry.toLowerCase();

    if (normalized.includes('timeout')) {
      return {
        nodeId,
        status: 'timeout',
        address: null,
        latencyMs: null,
        error: entry
      };
    }

    return {
      nodeId,
      status: 'error',
      address: null,
      latencyMs: null,
      error: entry
    };
  }

  if (!isPlainObject(entry)) {
    return {
      nodeId,
      status: 'indeterminate',
      address: null,
      latencyMs: null,
      error: `Unsupported node observation type: ${typeof entry}`
    };
  }

  if (entry.address && entry.time != null) {
    return {
      nodeId,
      status: 'reachable',
      address: String(entry.address),
      latencyMs: Number(entry.time) * 1000,
      error: null
    };
  }

  if (entry.timeout != null || entry.status === 'timeout') {
    return {
      nodeId,
      status: 'timeout',
      address: entry.address ? String(entry.address) : null,
      latencyMs: null,
      error: entry.error ? String(entry.error) : null
    };
  }

  if (entry.error || entry.error_message || entry.message) {
    return {
      nodeId,
      status: 'error',
      address: entry.address ? String(entry.address) : null,
      latencyMs: null,
      error: firstTextValue([entry.error, entry.error_message, entry.message], 'Probe node reported an error.')
    };
  }

  if (entry.pending === true || entry.status === 'pending') {
    return {
      nodeId,
      status: 'pending',
      address: entry.address ? String(entry.address) : null,
      latencyMs: null,
      error: null
    };
  }

  return {
    nodeId,
    status: 'indeterminate',
    address: entry.address ? String(entry.address) : null,
    latencyMs: null,
    error: `Unsupported node observation shape for ${nodeId}`
  };
}

function extractNodeEntries(raw) {
  if (!raw) {
    return [];
  }

  if (Array.isArray(raw)) {
    return raw.flatMap((entry, index) => {
      const entries = extractNodeEntries(entry);
      return entries.length > 0 ? entries : [[`item-${index}`, entry]];
    });
  }

  if (isPlainObject(raw)) {
    if (looksLikeNodeObservation(raw)) {
      return [[raw.nodeId ?? 'node', raw]];
    }

    if (isPlainObject(raw.nodes)) {
      return Object.entries(raw.nodes);
    }

    if (isPlainObject(raw.result)) {
      return Object.entries(raw.result);
    }

    const keys = Object.keys(raw);
    const nodeLike = keys.some((key) => isCheckHostNodeKey(key));
    if (nodeLike) {
      return Object.entries(raw);
    }

    return Object.entries(raw).flatMap(([key, value]) => {
      if (
        Array.isArray(value) ||
        looksLikeNodeObservation(value) ||
        (isPlainObject(value) && (
          isPlainObject(value.nodes) ||
          isPlainObject(value.result)
        ))
      ) {
        const entries = extractNodeEntries(value);
        return entries.length > 0 ? entries : [[key, value]];
      }

      return [];
    });
  }

  return [];
}

function normalizeProbeResponse(raw, context = {}) {
  if (raw && isPlainObject(raw) && hasOwnProperty(raw, 'status')) {
    const status = String(raw.status ?? '').toLowerCase();
    if (['reachable', 'unreachable', 'timeout', 'indeterminate', 'skipped', 'error'].includes(status)) {
      return createReachabilityCheckResult({
        checkId: normalizeString(raw.checkId ?? getContextCheckId(context, '')),
        roleId: normalizeString(raw.roleId ?? context.check?.roleId),
        targetKind: raw.targetKind ?? context.check?.targetKind ?? SELF_HOST_PORT_TARGET_KIND.SINGLE,
        protocol: raw.protocol ?? context.check?.protocol ?? null,
        method: raw.method ?? context.check?.method ?? null,
        host: raw.host ?? context.check?.host ?? null,
        publicPort: raw.publicPort ?? context.check?.publicPort ?? null,
        publicStartPort: raw.publicStartPort ?? context.check?.publicStartPort ?? null,
        publicEndPort: raw.publicEndPort ?? context.check?.publicEndPort ?? null,
        status,
        latencyMs: raw.latencyMs ?? null,
        errorCode: raw.errorCode ?? null,
        errorMessage: raw.errorMessage ?? null,
        observedAt: raw.observedAt ?? context.now,
        details: raw.details && typeof raw.details === 'object' ? raw.details : {
          raw
        }
      });
    }
  }

  const nodeEntries = extractNodeEntries(raw);
  if (nodeEntries.length === 0) {
    return createReachabilityCheckResult({
      checkId: normalizeString(getContextCheckId(context, 'reachability-check')),
      roleId: normalizeString(getContextRoleId(context, 'unknown-role')),
      targetKind: context.check?.targetKind ?? SELF_HOST_PORT_TARGET_KIND.SINGLE,
      protocol: context.check?.protocol ?? null,
      method: context.check?.method ?? null,
      host: context.check?.host ?? null,
      publicPort: context.check?.publicPort ?? null,
      publicStartPort: context.check?.publicStartPort ?? null,
      publicEndPort: context.check?.publicEndPort ?? null,
      status: 'indeterminate',
      errorCode: 'UNSUPPORTED_PROBE_SHAPE',
      errorMessage: 'Probe response did not contain a recognized result shape.',
      observedAt: context.now,
      details: {
        raw
      }
    });
  }

  const observations = nodeEntries.map(([nodeId, entry]) => normalizeNodeObservation(nodeId, entry));
  const reachable = observations.filter((observation) => observation.status === 'reachable');
  const timeouts = observations.filter((observation) => observation.status === 'timeout');
  const errors = observations.filter((observation) => observation.status === 'error');
  const pending = observations.filter((observation) => observation.status === 'pending');
  const indeterminate = observations.filter((observation) => observation.status === 'indeterminate');
  let status = 'indeterminate';

  if (reachable.length > 0 && reachable.length === observations.length) {
    status = 'reachable';
  } else if (observations.length > 0 && timeouts.length === observations.length) {
    status = 'timeout';
  } else if (observations.length > 0 && errors.length === observations.length) {
    status = 'error';
  } else if (reachable.length > 0 && timeouts.length + pending.length + errors.length + indeterminate.length > 0) {
    status = 'indeterminate';
  } else if (pending.length > 0) {
    status = 'indeterminate';
  } else if (timeouts.length > 0 && reachable.length === 0 && errors.length === 0 && indeterminate.length === 0) {
    status = 'timeout';
  } else if (errors.length > 0 && reachable.length === 0 && timeouts.length === 0 && indeterminate.length === 0) {
    status = 'error';
  }

  const sampleObservation = selectSampleObservation([
    reachable,
    timeouts,
    errors,
    pending,
    indeterminate
  ], observations);

  return createReachabilityCheckResult({
    checkId: normalizeString(getContextCheckId(context, sampleObservation?.nodeId ?? 'reachability-check')),
    roleId: normalizeString(getContextRoleId(context, 'unknown-role')),
    targetKind: context.check?.targetKind ?? SELF_HOST_PORT_TARGET_KIND.SINGLE,
    protocol: context.check?.protocol ?? null,
    method: context.check?.method ?? null,
    host: context.check?.host ?? null,
    publicPort: context.check?.publicPort ?? null,
    publicStartPort: context.check?.publicStartPort ?? null,
    publicEndPort: context.check?.publicEndPort ?? null,
    status,
    latencyMs: reachable.length > 0 && reachable[0].latencyMs != null ? reachable[0].latencyMs : null,
    observedAt: context.now,
    details: {
      raw,
      observations,
      counts: {
        reachable: reachable.length,
        timeout: timeouts.length,
        error: errors.length,
        pending: pending.length,
        indeterminate: indeterminate.length
      }
    }
  });
}

function normalizeCheckId(check) {
  const portLabel =
    check.targetKind === SELF_HOST_PORT_TARGET_KIND.RANGE
      ? `${check.publicStartPort}-${check.publicEndPort}`
      : `${check.publicPort}`;
  return `reachability:${check.roleId}:${check.protocol}:${portLabel}`;
}

function createVerificationRun(check, index, context = {}) {
  return {
    id: `${normalizeCheckId(check)}:${index + 1}`,
    check,
    attempt: 0,
    status: 'pending',
    requestId: null,
    permanentLink: null,
    submittedAt: null,
    completedAt: null,
    result: null,
    context: {
      probeFamily: context.probeFamily || null
    }
  };
}

export function buildReachabilityVerificationRuns(options = {}) {
  const checks = Array.isArray(options.checks)
    ? options.checks
    : createReachabilityVerificationPlan({
        portRoles: options.portRoles || [],
        publicHost: options.publicHost,
        acmeChallengePath: options.acmeChallengePath,
        httpsHealthCheckPath: options.httpsHealthCheckPath
      });
  const probeFamilyByMethod = {
    'http-request': 'http',
    'https-request': 'https',
    'tcp-connect': 'tcp',
    'udp-probe': 'udp',
    'tcp-range-sample': 'tcp',
    'udp-range-sample': 'udp'
  };

  return checks.map((check, index) => createVerificationRun(check, index, {
    probeFamily: probeFamilyByMethod[check.method] || null
  }));
}

async function waitForPollInterval(delayMs, signal) {
  if (delayMs <= 0) {
    return;
  }

  if (signal?.aborted) {
    throw signal.reason || new Error('Reachability verification aborted.');
  }

  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, delayMs);

    if (signal) {
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(signal.reason || new Error('Reachability verification aborted.'));
      }, { once: true });
    }
  });
}

function createProbeSignal(timeoutMs, parentSignal = null) {
  const signals = [];

  if (parentSignal) {
    signals.push(parentSignal);
  }

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    signals.push(AbortSignal.timeout(timeoutMs));
  }

  if (signals.length === 0) {
    return undefined;
  }

  if (signals.length === 1) {
    return signals[0];
  }

  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any(signals);
  }

  const controller = new AbortController();
  const abort = (reason) => {
    if (!controller.signal.aborted) {
      controller.abort(reason);
    }
  };

  for (const signal of signals) {
    if (signal.aborted) {
      abort(signal.reason);
      break;
    }

    signal.addEventListener('abort', () => abort(signal.reason), { once: true });
  }

  return controller.signal;
}

function createStartRequest(check, options = {}) {
  return {
    kind: check.method,
    protocol: check.protocol,
    host: check.host,
    publicPort: check.publicPort ?? null,
    publicStartPort: check.publicStartPort ?? null,
    publicEndPort: check.publicEndPort ?? null,
    requestPath: check.requestPath || null,
    samplePorts: Array.isArray(check.samplePorts) ? [...check.samplePorts] : [],
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    metadata: options.metadata || {}
  };
}

async function pollProbeUntilTerminal(startResult, options = {}) {
  const pollProbe = options.pollProbe;
  const now = options.now || (() => Date.now());
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const pollIntervalMs = Number.isFinite(options.pollIntervalMs) ? options.pollIntervalMs : DEFAULT_POLL_INTERVAL_MS;
  const requestTimeoutMs = Number.isFinite(options.requestTimeoutMs) ? options.requestTimeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;
  const startedAt = now();
  const requestId = normalizeString(startResult?.requestId ?? '');
  let lastRaw = startResult?.raw ?? startResult ?? null;
  let attempt = 0;

  if (startResult?.result) {
    return {
      raw: startResult.result,
      requestId,
      attempts: attempt,
      completedAt: toIsoString(now())
    };
  }

  while (now() - startedAt < timeoutMs) {
    if (typeof pollProbe !== 'function') {
      break;
    }

    attempt += 1;
    const remainingMs = Math.max(1, timeoutMs - (now() - startedAt));
    const polled = await pollProbe({
      requestId,
      startResult,
      attempt,
      timeoutMs,
      pollIntervalMs,
      signal: createProbeSignal(Math.min(requestTimeoutMs, remainingMs), options.signal)
    });

    if (polled == null) {
      lastRaw = polled;
      await waitForPollInterval(pollIntervalMs, options.signal);
      continue;
    }

    if (polled.completed === false) {
      lastRaw = polled;
      await waitForPollInterval(pollIntervalMs, options.signal);
      continue;
    }

    if (polled.completed === true || polled.done === true || polled.status === 'done' || polled.status === 'complete') {
      return {
        raw: polled.result ?? polled,
        requestId,
        attempts: attempt,
        completedAt: toIsoString(now())
      };
    }

    if (polled.result != null && (!isPlainObject(polled) || Object.keys(polled).length <= 2)) {
      return {
        raw: polled.result,
        requestId,
        attempts: attempt,
        completedAt: toIsoString(now())
      };
    }

    lastRaw = polled;
    const current = normalizeProbeResponse(polled, {
      check: options.check,
      now: toIsoString(now())
    });
    const counts = current.details?.counts || {};
    const hasPendingNodeObservation = (counts.pending || 0) > 0;
    const hasTerminalNodeObservation = hasPositiveCount(counts, TERMINAL_COUNT_KEYS);

    if (
      !hasPendingNodeObservation &&
      (
        current.status === 'reachable' ||
        current.status === 'timeout' ||
        current.status === 'error' ||
        current.errorCode === 'UNSUPPORTED_PROBE_SHAPE' ||
        (current.status === 'indeterminate' && hasTerminalNodeObservation)
      )
    ) {
      return {
        raw: polled,
        requestId,
        attempts: attempt,
        completedAt: toIsoString(now())
      };
    }

    await waitForPollInterval(pollIntervalMs, options.signal);
  }

  return {
    raw: lastRaw,
    requestId,
    attempts: attempt,
    completedAt: toIsoString(now()),
    timedOut: true
  };
}

export function createReachabilityVerifier(deps = {}) {
  const startProbe = deps.startProbe;
  const pollProbe = deps.pollProbe;
  const now = deps.now || (() => Date.now());

  return {
    async verify(options = {}) {
      if (typeof startProbe !== 'function') {
        throw new TypeError('startProbe dependency is required to verify reachability.');
      }

      const runs = buildReachabilityVerificationRuns(options);
      const results = [];

      for (const run of runs) {
      const submittedAt = toIsoString(now());
      run.attempt += 1;
      run.submittedAt = submittedAt;
      const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
      const requestTimeoutMs = Number.isFinite(options.requestTimeoutMs) ? options.requestTimeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;

      const startResult = await startProbe({
        check: run.check,
        run,
        request: createStartRequest(run.check, options),
        submittedAt,
        signal: createProbeSignal(Math.min(requestTimeoutMs, timeoutMs), options.signal)
      });
        const requestId = normalizeString(startResult?.requestId ?? '');
        run.requestId = requestId || run.requestId;
        run.permanentLink = normalizeString(startResult?.permanentLink ?? null) || null;

        if (startResult?.result != null || startResult?.completed === true || startResult?.done === true) {
          const normalized = normalizeProbeResponse(startResult.result ?? startResult, {
            check: run.check,
            now: toIsoString(now())
          });
          run.status = normalized.status;
          run.completedAt = toIsoString(now());
          run.result = normalized;
          results.push(normalized);
          continue;
        }

        const polled = await pollProbeUntilTerminal(startResult, {
          check: run.check,
          pollProbe,
          timeoutMs: options.timeoutMs,
          pollIntervalMs: options.pollIntervalMs,
          requestTimeoutMs: options.requestTimeoutMs,
          signal: options.signal,
          now
        });
        const normalized = polled.timedOut
          ? createReachabilityCheckResult({
              checkId: run.check.id,
              roleId: run.check.roleId,
              targetKind: run.check.targetKind,
              protocol: run.check.protocol,
              method: run.check.method,
              host: run.check.host,
              publicPort: run.check.publicPort ?? null,
              publicStartPort: run.check.publicStartPort ?? null,
              publicEndPort: run.check.publicEndPort ?? null,
              status: 'timeout',
              errorCode: 'PROBE_TIMEOUT',
              errorMessage: 'Probe did not return a terminal result before the timeout expired.',
              observedAt: polled.completedAt,
              details: {
                raw: polled.raw,
                requestId: polled.requestId,
                attempts: polled.attempts,
                timedOut: true
              }
            })
          : normalizeProbeResponse(polled.raw, {
              check: run.check,
              now: polled.completedAt
            });
        run.status = normalized.status;
        run.completedAt = polled.completedAt;
        run.result = normalized;
        results.push(normalized);
      }

      return {
        enabled: true,
        runs,
        results,
        summary: summarizeReachabilityCheckResults(results)
      };
    },
    normalizeProbeResponse(raw, context = {}) {
      return normalizeProbeResponse(raw, context);
    },
    createStartRequest(check, options = {}) {
      return createStartRequest(check, options);
    },
    pollProbeUntilTerminal(startResult, options = {}) {
      return pollProbeUntilTerminal(startResult, options);
    }
  };
}

export {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  normalizeProbeResponse,
  normalizeNodeObservation
};
