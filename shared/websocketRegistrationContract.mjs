import { parseRegistrationId } from './idFamilyContract.mjs';
export const WEBSOCKET_REGISTRATION_MAX_BYTES = 8192;

function assertExactObject(value, fields, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const actual = Object.keys(value).sort();
  const expected = [...fields].sort();
  if (actual.length !== expected.length || expected.some((field, index) => field !== actual[index])) {
    throw new TypeError(`${label} must contain exactly ${expected.join(', ')}`);
  }
}

function assertNullableInteger(value, label, maximum) {
  if (value !== null && (!Number.isInteger(value) || value < 0 || value > maximum)) {
    throw new TypeError(`${label} must be null or an integer from 0 to ${maximum}`);
  }
}

export function assertWebSocketRegistration(value) {
  assertExactObject(value, ['id', 'clientInfo'], 'WebSocket registration');
  parseRegistrationId(value.id, 'WebSocket registration id');
  assertExactObject(value.clientInfo, ['clientType', 'platform', 'userAgent', 'hints', 'capabilities'], 'WebSocket registration clientInfo');
  if (!['electron', 'web'].includes(value.clientInfo.clientType)) {
    throw new TypeError('WebSocket registration clientType is invalid');
  }
  for (const [field, maximum] of [['platform', 128], ['userAgent', 2048]]) {
    if (typeof value.clientInfo[field] !== 'string' || value.clientInfo[field].length > maximum) {
      throw new TypeError(`WebSocket registration ${field} is invalid`);
    }
  }
  assertExactObject(value.clientInfo.hints, ['isMobile', 'viewportWidth', 'viewportHeight', 'effectiveConnectionType', 'saveData'], 'WebSocket registration hints');
  if (typeof value.clientInfo.hints.isMobile !== 'boolean' || typeof value.clientInfo.hints.saveData !== 'boolean') {
    throw new TypeError('WebSocket registration mobile/save-data hints must be boolean');
  }
  assertNullableInteger(value.clientInfo.hints.viewportWidth, 'viewportWidth', 100000);
  assertNullableInteger(value.clientInfo.hints.viewportHeight, 'viewportHeight', 100000);
  if (value.clientInfo.hints.effectiveConnectionType !== null && (typeof value.clientInfo.hints.effectiveConnectionType !== 'string' || value.clientInfo.hints.effectiveConnectionType.length > 32)) {
    throw new TypeError('WebSocket registration effectiveConnectionType is invalid');
  }
  assertExactObject(value.clientInfo.capabilities, ['canPublishScreenShare', 'canWatchScreenShare', 'supportsElectronBridge'], 'WebSocket registration capabilities');
  for (const field of ['canPublishScreenShare', 'canWatchScreenShare', 'supportsElectronBridge']) {
    if (typeof value.clientInfo.capabilities[field] !== 'boolean') {
      throw new TypeError(`WebSocket registration capability ${field} must be boolean`);
    }
  }
  return value;
}
