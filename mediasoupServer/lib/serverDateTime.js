import { isSqlite, normalizeSqliteWriteValue } from './kyselyDb.js';

const SQLITE_DATETIME_TEXT_PATTERN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/;

export function normalizeDate(value, fieldName) {
  if (typeof value !== 'string' && !(value instanceof Date)) {
    throw new TypeError(`${fieldName} must be a valid timestamp`);
  }
  const source = typeof value === 'string' && SQLITE_DATETIME_TEXT_PATTERN.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;
  const date = source instanceof Date ? source : new Date(source);
  if (!Number.isFinite(date.getTime())) {
    throw new TypeError(`${fieldName} must be a valid timestamp`);
  }
  return date;
}

export function isoTimestamp(value, fieldName) {
  return normalizeDate(value, fieldName).toISOString();
}

export function toDbTimestamp(value, fieldName) {
  return normalizeSqliteWriteValue(normalizeDate(value, fieldName));
}

export function encodeAuthDate(date) {
  return isSqlite() ? date.toISOString() : date;
}

const ZONED_ISO_INSTANT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

function zonedTimestampRequired(fieldName) {
  const error = new TypeError(`${fieldName} must be an ISO 8601 timestamp with Z or an explicit UTC offset`);
  error.code = 'TIMESTAMP_ZONE_REQUIRED';
  return error;
}

export function parseZonedIsoInstant(value, fieldName) {
  const match = typeof value === 'string' ? ZONED_ISO_INSTANT_PATTERN.exec(value) : null;
  if (!match) throw zonedTimestampRequired(fieldName);
  const [, year, month, day, hour, minute, second = '00', offsetHour = '00', offsetMinute = '00'] = match;
  const leapYear = Number(year) % 4 === 0 && (Number(year) % 100 !== 0 || Number(year) % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][Number(month) - 1];
  if (Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > daysInMonth
    || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59
    || Number(offsetHour) > 23 || Number(offsetMinute) > 59) throw zonedTimestampRequired(fieldName);
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) throw zonedTimestampRequired(fieldName);
  return instant;
}
