import { SELF_HOST_PORT_PROTOCOL, SELF_HOST_PORT_TARGET_KIND } from './portRoles.js';

export const SELF_HOST_PORT_MAPPING_STATUS = Object.freeze({
  MAPPED: 'mapped',
  ALREADY_MAPPED: 'already-mapped',
  SKIPPED: 'skipped',
  UNSUPPORTED: 'unsupported',
  BLOCKED: 'blocked',
  FAILED: 'failed',
  INDETERMINATE: 'indeterminate'
});

export const SELF_HOST_PORT_MAPPING_METHOD = Object.freeze({
  UPNP: 'upnp',
  NAT_PMP: 'nat-pmp',
  PCP: 'pcp',
  MANUAL: 'manual',
  UNKNOWN: 'unknown'
});

const SUCCESS_STATUSES = new Set([
  SELF_HOST_PORT_MAPPING_STATUS.MAPPED,
  SELF_HOST_PORT_MAPPING_STATUS.ALREADY_MAPPED
]);

const BLOCKER_STATUSES = new Set([
  SELF_HOST_PORT_MAPPING_STATUS.UNSUPPORTED,
  SELF_HOST_PORT_MAPPING_STATUS.BLOCKED,
  SELF_HOST_PORT_MAPPING_STATUS.FAILED
]);

function normalizeProtocol(protocol) {
  if (protocol == null) {
    return null;
  }

  const normalized = String(protocol).toLowerCase();
  if (normalized !== SELF_HOST_PORT_PROTOCOL.TCP && normalized !== SELF_HOST_PORT_PROTOCOL.UDP) {
    throw new TypeError(`Unsupported mapping protocol "${protocol}".`);
  }

  return normalized;
}

function normalizeStatus(status) {
  const normalized = String(status || '').toLowerCase();

  if (!Object.values(SELF_HOST_PORT_MAPPING_STATUS).includes(normalized)) {
    throw new TypeError(`Unsupported mapping status "${status}".`);
  }

  return normalized;
}

function normalizeMethod(method) {
  if (method == null || method === '') {
    return SELF_HOST_PORT_MAPPING_METHOD.UNKNOWN;
  }

  return String(method).toLowerCase();
}

function inferTargetKind(input) {
  if (input.targetKind) {
    return input.targetKind;
  }

  if (
    input.publicStartPort != null ||
    input.publicEndPort != null ||
    input.localStartPort != null ||
    input.localEndPort != null
  ) {
    return SELF_HOST_PORT_TARGET_KIND.RANGE;
  }

  return SELF_HOST_PORT_TARGET_KIND.SINGLE;
}

export function createPortMappingAttemptResult(input = {}) {
  const roleId = (input.roleId || '');
  if (!roleId) {
    throw new TypeError('roleId is required for a port mapping attempt result.');
  }

  const targetKind = inferTargetKind(input);
  const status = normalizeStatus(input.status);
  const protocol = normalizeProtocol(input.protocol);
  const normalized = {
    roleId,
    targetId: (input.targetId || `${roleId}:${targetKind}`),
    targetKind,
    protocol,
    method: normalizeMethod(input.method),
    status,
    gatewayId: input.gatewayId ? String(input.gatewayId) : null,
    externalAddress: input.externalAddress ? String(input.externalAddress) : null,
    leaseDurationSeconds: input.leaseDurationSeconds == null ? null : Number(input.leaseDurationSeconds),
    errorCode: input.errorCode ? String(input.errorCode) : null,
    errorMessage: input.errorMessage ? String(input.errorMessage) : null,
    details: input.details && typeof input.details === 'object' ? { ...input.details } : {},
    observedAt: input.observedAt ? new Date(input.observedAt).toISOString() : new Date().toISOString()
  };

  if (targetKind === SELF_HOST_PORT_TARGET_KIND.RANGE) {
    normalized.publicStartPort = input.publicStartPort == null ? null : Number(input.publicStartPort);
    normalized.publicEndPort = input.publicEndPort == null ? null : Number(input.publicEndPort);
    normalized.localStartPort = input.localStartPort == null ? null : Number(input.localStartPort);
    normalized.localEndPort = input.localEndPort == null ? null : Number(input.localEndPort);
  } else {
    normalized.publicPort = input.publicPort == null ? null : Number(input.publicPort);
    normalized.localPort = input.localPort == null ? null : Number(input.localPort);
  }

  normalized.success = SUCCESS_STATUSES.has(status);
  normalized.requiresManualIntervention =
    input.requiresManualIntervention == null
      ? BLOCKER_STATUSES.has(status)
      : Boolean(input.requiresManualIntervention);

  return normalized;
}

function getPortMappingAttemptIdentity(result) {
  return [
    result.roleId,
    result.targetKind,
    result.targetId,
    result.protocol || ''
  ].join(':');
}

export function getEffectivePortMappingAttempts(results = []) {
  const effectiveResults = new Map();

  for (const result of results.map((entry) => createPortMappingAttemptResult(entry))) {
    effectiveResults.set(getPortMappingAttemptIdentity(result), result);
  }

  return Array.from(effectiveResults.values());
}

export function getBlockingPortMappingAttempts(results = []) {
  return getEffectivePortMappingAttempts(results)
    .filter((result) => result.requiresManualIntervention);
}

export function summarizePortMappingAttemptResults(results = []) {
  const byStatus = Object.fromEntries(
    Object.values(SELF_HOST_PORT_MAPPING_STATUS).map((status) => [status, 0])
  );
  const byRole = {};
  const normalizedResults = getEffectivePortMappingAttempts(results);

  for (const result of normalizedResults) {
    byStatus[result.status] += 1;

    if (!byRole[result.roleId]) {
      byRole[result.roleId] = {
        total: 0,
        byStatus: Object.fromEntries(
          Object.values(SELF_HOST_PORT_MAPPING_STATUS).map((status) => [status, 0])
        ),
        manualInterventionRequired: false
      };
    }

    byRole[result.roleId].total += 1;
    byRole[result.roleId].byStatus[result.status] += 1;
    byRole[result.roleId].manualInterventionRequired =
      byRole[result.roleId].manualInterventionRequired || result.requiresManualIntervention;
  }

  const blockers = normalizedResults.filter((result) => result.requiresManualIntervention);
  const succeeded = normalizedResults.filter((result) => result.success);

  return {
    total: normalizedResults.length,
    succeeded: succeeded.length,
    blockerCount: blockers.length,
    manualInterventionRequired: blockers.length > 0,
    byStatus,
    byRole,
    blockers
  };
}
