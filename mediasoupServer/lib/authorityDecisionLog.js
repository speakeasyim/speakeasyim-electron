import { afterAuthorityCommit } from './e2eeDelivery/transactionInfra.js';

export const AUTHORITY_DECISION_EVENTS = Object.freeze([
  'turn_created',
  'turn_state',
  'turn_grant_blocked',
  'turn_refused',
  'scope_created',
  'scope_retired',
  'incarnation_reset',
  'revision_advance',
  'scheduler_wake',
  'reservation_parked',
  'head_published',
  'media_forwarding_stopped',
  'media_forwarding_stop_failed'
]);

const AUTHORITY_DECISION_EVENT_SET = new Set(AUTHORITY_DECISION_EVENTS);
const AUTHORITY_DECISION_KINDS = new Set(['committed', 'refused', 'emitted']);
const RESERVED_RECORD_KEYS = new Set(['kind', 'at']);

function isLoggableValue(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

export function authorityDecisionLine(kind, record) {
  if (!AUTHORITY_DECISION_KINDS.has(kind)) throw new TypeError(`Unknown authority decision kind ${String(kind)}`);
  if (record === null || typeof record !== 'object' || Array.isArray(record)) throw new TypeError('Authority decision record must be an object');
  if (!AUTHORITY_DECISION_EVENT_SET.has(record.event)) throw new TypeError(`Unknown authority decision event ${String(record.event)}`);
  for (const [key, value] of Object.entries(record)) {
    if (RESERVED_RECORD_KEYS.has(key)) throw new TypeError(`Authority decision record cannot set ${key}`);
    if (!isLoggableValue(value)) throw new TypeError(`Authority decision field ${key} must be a string, boolean, null or string array`);
  }
  return `[authority-decision] ${JSON.stringify({ kind, at: new Date().toISOString(), ...record })}`;
}

export function logAuthorityDecisionAfterCommit(trx, record) {
  const line = authorityDecisionLine('committed', record);
  afterAuthorityCommit(trx, () => console.debug(line));
}

export function logAuthorityDecisionNow(kind, record) {
  console.debug(authorityDecisionLine(kind, record));
}

export function dbTime(date) {
  return date === null ? null : date.toISOString();
}
