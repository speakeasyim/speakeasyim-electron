import {
  SELF_HOST_PORT_ROLE_ID,
  SELF_HOST_PORT_TARGET_KIND,
  flattenSelfHostedPortBindings,
  listSelfHostedPortRanges
} from './portRoles.js';

export const SELF_HOST_REACHABILITY_STATUS = Object.freeze({
  REACHABLE: 'reachable',
  UNREACHABLE: 'unreachable',
  TIMEOUT: 'timeout',
  INDETERMINATE: 'indeterminate',
  SKIPPED: 'skipped',
  ERROR: 'error'
});

const SUCCESS_STATUSES = new Set([
  SELF_HOST_REACHABILITY_STATUS.REACHABLE
]);

const BLOCKER_STATUSES = new Set([
  SELF_HOST_REACHABILITY_STATUS.UNREACHABLE,
  SELF_HOST_REACHABILITY_STATUS.TIMEOUT,
  SELF_HOST_REACHABILITY_STATUS.ERROR,
  SELF_HOST_REACHABILITY_STATUS.INDETERMINATE
]);

const UNVERIFIABLE_UDP_METHODS = new Set([
  'udp-probe',
  'udp-range-sample'
]);

const UDP_UNVERIFIABLE_STATUSES = new Set([
  SELF_HOST_REACHABILITY_STATUS.TIMEOUT,
  SELF_HOST_REACHABILITY_STATUS.INDETERMINATE
]);

function normalizeHost(host) {
  const normalized = String(host || '').trim();
  if (!normalized) {
    throw new TypeError('publicHost is required to build a reachability verification plan.');
  }

  return normalized;
}

function getRequestPathForRole(roleId, options) {
  if (roleId === SELF_HOST_PORT_ROLE_ID.ACME_HTTP) {
    return options.acmeChallengePath || '/.well-known/acme-challenge/speakeasy-probe';
  }

  if (roleId === SELF_HOST_PORT_ROLE_ID.PUBLIC_HTTPS) {
    return options.httpsHealthCheckPath || '/health';
  }

  return null;
}

function createBindingCheck(roleBinding, options = {}) {
  const requestPath = getRequestPathForRole(roleBinding.roleId, options);

  return {
    id: `verify:${roleBinding.id}`,
    roleId: roleBinding.roleId,
    bindingId: roleBinding.id,
    targetKind: SELF_HOST_PORT_TARGET_KIND.SINGLE,
    protocol: roleBinding.protocol,
    method: roleBinding.reachabilityStrategy,
    host: normalizeHost(options.publicHost),
    publicPort: roleBinding.publicPort,
    requestPath,
    description: roleBinding.description
  };
}

function createRangeCheck(rangeTarget, options = {}) {
  const samplePorts = [rangeTarget.publicStartPort, rangeTarget.publicEndPort]
    .filter((value, index, values) => values.indexOf(value) === index);

  return {
    id: `verify:${rangeTarget.id}`,
    roleId: rangeTarget.roleId,
    targetId: rangeTarget.id,
    targetKind: SELF_HOST_PORT_TARGET_KIND.RANGE,
    protocol: rangeTarget.protocol,
    method: rangeTarget.reachabilityStrategy,
    host: normalizeHost(options.publicHost),
    publicStartPort: rangeTarget.publicStartPort,
    publicEndPort: rangeTarget.publicEndPort,
    samplePorts,
    notes: Array.isArray(rangeTarget.notes) ? [...rangeTarget.notes] : []
  };
}

export function createReachabilityVerificationPlan(options = {}) {
  const portRoles = Array.isArray(options.portRoles) ? options.portRoles : [];
  const bindingChecks = flattenSelfHostedPortBindings(portRoles).map((binding) => createBindingCheck(binding, options));
  const rangeChecks = listSelfHostedPortRanges(portRoles).map((range) => createRangeCheck(range, options));

  return [...bindingChecks, ...rangeChecks];
}

function normalizeStatus(status) {
  const normalized = String(status || '').toLowerCase();
  if (!Object.values(SELF_HOST_REACHABILITY_STATUS).includes(normalized)) {
    throw new TypeError(`Unsupported reachability status "${status}".`);
  }
  return normalized;
}

export function createReachabilityCheckResult(input = {}) {
  const roleId = (input.roleId || '');
  if (!roleId) {
    throw new TypeError('roleId is required for a reachability result.');
  }

  const status = normalizeStatus(input.status);
  const method = input.method ? String(input.method).toLowerCase() : null;
  const blocking = BLOCKER_STATUSES.has(status) &&
    !(UNVERIFIABLE_UDP_METHODS.has(method) && UDP_UNVERIFIABLE_STATUSES.has(status));

  return {
    checkId: (input.checkId || `${roleId}:check`),
    roleId,
    targetKind: input.targetKind || SELF_HOST_PORT_TARGET_KIND.SINGLE,
    protocol: input.protocol ? String(input.protocol).toLowerCase() : null,
    method,
    host: input.host ? String(input.host) : null,
    publicPort: input.publicPort == null ? null : Number(input.publicPort),
    publicStartPort: input.publicStartPort == null ? null : Number(input.publicStartPort),
    publicEndPort: input.publicEndPort == null ? null : Number(input.publicEndPort),
    status,
    latencyMs: input.latencyMs == null ? null : Number(input.latencyMs),
    errorCode: input.errorCode ? String(input.errorCode) : null,
    errorMessage: input.errorMessage ? String(input.errorMessage) : null,
    observedAt: input.observedAt ? new Date(input.observedAt).toISOString() : new Date().toISOString(),
    details: input.details && typeof input.details === 'object' ? { ...input.details } : {},
    reachable: SUCCESS_STATUSES.has(status),
    blocking
  };
}

export function getBlockingReachabilityResults(results = []) {
  return results
    .map((result) => createReachabilityCheckResult(result))
    .filter((result) => result.blocking);
}

export function summarizeReachabilityCheckResults(results = []) {
  const byStatus = Object.fromEntries(
    Object.values(SELF_HOST_REACHABILITY_STATUS).map((status) => [status, 0])
  );
  const byRole = {};
  const normalizedResults = results.map((result) => createReachabilityCheckResult(result));

  for (const result of normalizedResults) {
    byStatus[result.status] += 1;

    if (!byRole[result.roleId]) {
      byRole[result.roleId] = {
        total: 0,
        byStatus: Object.fromEntries(
          Object.values(SELF_HOST_REACHABILITY_STATUS).map((status) => [status, 0])
        ),
        blocking: false
      };
    }

    byRole[result.roleId].total += 1;
    byRole[result.roleId].byStatus[result.status] += 1;
    byRole[result.roleId].blocking = byRole[result.roleId].blocking || result.blocking;
  }

  const blockers = normalizedResults.filter((result) => result.blocking);

  return {
    total: normalizedResults.length,
    reachable: normalizedResults.filter((result) => result.reachable).length,
    blockerCount: blockers.length,
    manualInterventionRequired: blockers.length > 0,
    byStatus,
    byRole,
    blockers
  };
}
