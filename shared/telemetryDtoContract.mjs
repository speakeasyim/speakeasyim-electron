import { parseUuidId as requireSessionId } from './idFamilyContract.mjs';
const SNAPSHOT_FIELDS = Object.freeze([
  'sessionId',
  'component',
  'sequence',
  'frameIntervalAvgMs',
  'frameIntervalMaxMs',
  'encodeLatencyAvgMs',
  'bridgeLatencyAvgMs',
  'deliveryLatencyAvgMs',
  'tsfnQueueDepth',
  'tsfnQueuePercent',
  'decoderQueueSize',
  'fragmentQueueSize',
  'bufferedAmount',
  'fragmentRate',
  'frameRate',
  'bitrate',
  'cpuPercent',
  'memoryMb',
  'gpuPercent',
  'rttMs',
  'packetLossPercent',
  'jitterMs',
  'availableBandwidthMbps',
  'healthScore'
]);

const EVENT_FIELDS = Object.freeze([
  'sessionId',
  'eventType',
  'severity',
  'component',
  'durationMs',
  'sequenceGap',
  'queueDepth',
  'bufferedAmount',
  'cpuPercent',
  'memoryPercent',
  'gpuPercent',
  'networkRttMs',
  'packetLossPercent',
  'metadata'
]);

const SESSION_START_FIELDS = Object.freeze([
  'sessionId',
  'clientVersion',
  'osPlatform',
  'captureResolution',
  'captureFps',
  'encoderType'
]);
const SESSION_END_FIELDS = Object.freeze(['sessionId', 'status']);
const SESSION_STATUS_SET = new Set(['ended', 'crashed', 'timeout']);
const PLATFORM_SET = new Set(['windows', 'macos', 'linux', 'unknown']);
const ENCODER_SET = new Set(['hardware', 'software', 'native-hardware', 'native-software', 'unknown']);

export const TELEMETRY_EVENT_TYPES = Object.freeze([
  'hitch',
  'fragment_gap',
  'queue_overflow',
  'backpressure',
  'encoder_stall',
  'decoder_backup',
  'network_degradation',
  'quality_reduction',
  'keyframe_request',
  'recovery',
  'error',
  'tier2_snapshot',
  'tier2_activation',
  'tier2_deactivation'
]);

const EVENT_TYPE_SET = new Set(TELEMETRY_EVENT_TYPES);
const SEVERITY_SET = new Set(['info', 'warning', 'critical']);
const INTEGER_FIELDS = new Set([
  'sequence',
  'tsfnQueueDepth',
  'decoderQueueSize',
  'fragmentQueueSize',
  'bufferedAmount',
  'bitrate',
  'rttMs',
  'healthScore',
  'durationMs',
  'sequenceGap',
  'queueDepth',
  'networkRttMs'
]);
export const TELEMETRY_COMPONENT_MAX_BYTES = 256;

function requireExactObject(value, fields, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  const unknownFields = Object.keys(value).filter((field) => !fields.includes(field));
  if (unknownFields.length > 0) {
    throw new Error(`${name} contains unknown fields: ${unknownFields.join(', ')}`);
  }
}

function requireNonEmptyString(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value.trim();
}

function requireBoundedComponent(value, name) {
  const normalized = requireNonEmptyString(value, name);
  if (new TextEncoder().encode(normalized).byteLength > TELEMETRY_COMPONENT_MAX_BYTES) {
    throw new Error(`${name} exceeds ${TELEMETRY_COMPONENT_MAX_BYTES} bytes`);
  }
  return normalized;
}



export function normalizeTelemetrySessionStartDTO(value) {
  requireExactObject(value, SESSION_START_FIELDS, 'TelemetrySessionStartDTO');
  const normalized = {
    sessionId: requireSessionId(value.sessionId, 'TelemetrySessionStartDTO.sessionId')
  };
  if (value.clientVersion !== undefined && value.clientVersion !== null) {
    const clientVersion = requireNonEmptyString(value.clientVersion, 'TelemetrySessionStartDTO.clientVersion');
    if (clientVersion.length > 64) {
      throw new Error('TelemetrySessionStartDTO.clientVersion exceeds 64 characters');
    }
    normalized.clientVersion = clientVersion;
  }
  if (value.osPlatform !== undefined && value.osPlatform !== null) {
    if (!PLATFORM_SET.has(value.osPlatform)) {
      throw new Error('TelemetrySessionStartDTO.osPlatform is unsupported');
    }
    normalized.osPlatform = value.osPlatform;
  }
  if (value.captureResolution !== undefined && value.captureResolution !== null) {
    if (typeof value.captureResolution !== 'string' || !/^\d{2,5}x\d{2,5}$/i.test(value.captureResolution)) {
      throw new Error('TelemetrySessionStartDTO.captureResolution is invalid');
    }
    normalized.captureResolution = value.captureResolution.toLowerCase();
  }
  if (value.captureFps !== undefined && value.captureFps !== null) {
    if (!Number.isSafeInteger(value.captureFps) || value.captureFps < 1 || value.captureFps > 240) {
      throw new Error('TelemetrySessionStartDTO.captureFps is invalid');
    }
    normalized.captureFps = value.captureFps;
  }
  if (value.encoderType !== undefined && value.encoderType !== null) {
    if (!ENCODER_SET.has(value.encoderType)) {
      throw new Error('TelemetrySessionStartDTO.encoderType is unsupported');
    }
    normalized.encoderType = value.encoderType;
  }
  return normalized;
}

export function normalizeTelemetrySessionEndDTO(value) {
  requireExactObject(value, SESSION_END_FIELDS, 'TelemetrySessionEndDTO');
  const status = value.status === undefined ? 'ended' : value.status;
  if (!SESSION_STATUS_SET.has(status)) {
    throw new Error('TelemetrySessionEndDTO.status is unsupported');
  }
  return {
    sessionId: requireSessionId(value.sessionId, 'TelemetrySessionEndDTO.sessionId'),
    status
  };
}

function copyNumericFields(value, fields, target, name) {
  for (const field of fields) {
    if (value[field] === undefined || value[field] === null) {
      continue;
    }
    const numericValue = Number(value[field]);
    if (!Number.isFinite(numericValue)) {
      throw new Error(`${name}.${field} must be finite`);
    }
    if (INTEGER_FIELDS.has(field) && !Number.isSafeInteger(numericValue)) {
      throw new Error(`${name}.${field} must be a safe integer`);
    }
    target[field] = numericValue;
  }
}

export function normalizeTelemetrySnapshotDTO(value) {
  requireExactObject(value, SNAPSHOT_FIELDS, 'TelemetrySnapshotDTO');
  const sequence = Number(value.sequence);
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new Error('TelemetrySnapshotDTO.sequence must be a non-negative safe integer');
  }
  const normalized = {
    sessionId: requireSessionId(value.sessionId, 'TelemetrySnapshotDTO.sessionId'),
    component: requireBoundedComponent(value.component, 'TelemetrySnapshotDTO.component'),
    sequence
  };
  copyNumericFields(value, SNAPSHOT_FIELDS.slice(3), normalized, 'TelemetrySnapshotDTO');
  return normalized;
}

export function normalizeTelemetryEventDTO(value) {
  requireExactObject(value, EVENT_FIELDS, 'TelemetryEventDTO');
  const eventType = requireNonEmptyString(value.eventType, 'TelemetryEventDTO.eventType');
  if (!EVENT_TYPE_SET.has(eventType)) {
    throw new Error(`TelemetryEventDTO.eventType is unsupported: ${eventType}`);
  }
  const severity = value.severity === undefined ? 'info' : String(value.severity);
  if (!SEVERITY_SET.has(severity)) {
    throw new Error(`TelemetryEventDTO.severity is unsupported: ${severity}`);
  }
  const metadata = value.metadata === undefined ? {} : value.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new Error('TelemetryEventDTO.metadata must be an object');
  }
  const serializedMetadata = JSON.stringify(metadata);
  if (new TextEncoder().encode(serializedMetadata).byteLength > 64 * 1024) {
    throw new Error('TelemetryEventDTO.metadata exceeds 65536 bytes');
  }
  const normalized = {
    sessionId: requireSessionId(value.sessionId, 'TelemetryEventDTO.sessionId'),
    eventType,
    severity,
    component: requireBoundedComponent(value.component, 'TelemetryEventDTO.component'),
    metadata: JSON.parse(serializedMetadata)
  };
  copyNumericFields(value, EVENT_FIELDS.slice(4, -1), normalized, 'TelemetryEventDTO');
  return normalized;
}

export function getTelemetrySnapshotDTOFields() {
  return [...SNAPSHOT_FIELDS];
}

export function getTelemetryEventDTOFields() {
  return [...EVENT_FIELDS];
}
