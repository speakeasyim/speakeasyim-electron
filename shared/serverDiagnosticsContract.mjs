export const SERVER_DIAGNOSTICS_SAMPLER_FIELDS = Object.freeze([
  'schedule',
  'collection',
  'lastSuccessAt',
  'lastFailureAt'
]);

export const SERVER_DIAGNOSTICS_FEED_FIELDS = Object.freeze([
  'intervalMs',
  'snapshot',
  'history',
  'sampler'
]);

export const SERVER_DIAGNOSTICS_CORRELATION_FIELDS = Object.freeze([
  'enabled',
  'sampleCount',
  'samples',
  'sampler'
]);

const SCHEDULE_VALUES = new Set(['running', 'disabled', 'stopped']);
const COLLECTION_VALUES = new Set(['pending', 'healthy', 'partial', 'failed']);

function assertExactObject(value, fields, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const expected = new Set(fields);
  const unexpected = Object.keys(value).filter((field) => !expected.has(field));
  const missing = fields.filter((field) => !Object.prototype.hasOwnProperty.call(value, field));
  if (unexpected.length > 0 || missing.length > 0) {
    throw new TypeError(`${label} fields must be exactly ${fields.join(',')}`);
  }
  return value;
}

function assertTimestamp(value, label) {
  if (value !== null && (!Number.isSafeInteger(value) || value < 0)) {
    throw new TypeError(`${label} must be a non-negative safe integer or null`);
  }
}

export function assertServerDiagnosticsSampler(value) {
  const sampler = assertExactObject(value, SERVER_DIAGNOSTICS_SAMPLER_FIELDS, 'ServerDiagnosticsSampler');
  if (!SCHEDULE_VALUES.has(sampler.schedule)) {
    throw new TypeError('ServerDiagnosticsSampler schedule is invalid');
  }
  if (!COLLECTION_VALUES.has(sampler.collection)) {
    throw new TypeError('ServerDiagnosticsSampler collection is invalid');
  }
  assertTimestamp(sampler.lastSuccessAt, 'ServerDiagnosticsSampler lastSuccessAt');
  assertTimestamp(sampler.lastFailureAt, 'ServerDiagnosticsSampler lastFailureAt');
  return sampler;
}

export function assertServerDiagnosticsFeed(value) {
  const feed = assertExactObject(value, SERVER_DIAGNOSTICS_FEED_FIELDS, 'ServerDiagnosticsFeed');
  if (!Number.isSafeInteger(feed.intervalMs) || feed.intervalMs <= 0 || !Array.isArray(feed.history)) {
    throw new TypeError('ServerDiagnosticsFeed values are invalid');
  }
  assertServerDiagnosticsSampler(feed.sampler);
  return feed;
}

export function assertServerDiagnosticsCorrelation(value) {
  const response = assertExactObject(value, SERVER_DIAGNOSTICS_CORRELATION_FIELDS, 'ServerDiagnosticsCorrelation');
  if (typeof response.enabled !== 'boolean' || !Number.isSafeInteger(response.sampleCount)
      || response.sampleCount < 0 || !Array.isArray(response.samples)
      || response.sampleCount !== response.samples.length) {
    throw new TypeError('ServerDiagnosticsCorrelation values are invalid');
  }
  assertServerDiagnosticsSampler(response.sampler);
  return response;
}
