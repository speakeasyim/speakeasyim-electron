import { subscribeRuntimeConfigChanges } from '../runtimeConfig.js';
import { coerceIntegerWithinRange } from '../utils/coercion.js';

const DEFAULT_LINK_PREVIEW_DNS_TIMEOUT_MS = 3000;
const MIN_LINK_PREVIEW_DNS_TIMEOUT_MS = 250;
const MAX_LINK_PREVIEW_DNS_TIMEOUT_MS = 20000;
const DEFAULT_LINK_PREVIEW_TOTAL_TIMEOUT_MS = 20000;
const MIN_LINK_PREVIEW_TOTAL_TIMEOUT_MS = 1000;
const MAX_LINK_PREVIEW_TOTAL_TIMEOUT_MS = 120000;
const DEFAULT_LINK_PREVIEW_RETRY_ATTEMPTS = 2;
const MIN_LINK_PREVIEW_RETRY_ATTEMPTS = 1;
const MAX_LINK_PREVIEW_RETRY_ATTEMPTS = 6;
const DEFAULT_LINK_PREVIEW_RETRY_DELAY_MS = 250;
const MIN_LINK_PREVIEW_RETRY_DELAY_MS = 0;
const MAX_LINK_PREVIEW_RETRY_DELAY_MS = 10000;
const DEFAULT_LINK_PREVIEW_SUCCESS_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_LINK_PREVIEW_SUCCESS_TTL_MS = 60 * 1000;
const MAX_LINK_PREVIEW_SUCCESS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_LINK_PREVIEW_FAILURE_TTL_MS = 60 * 60 * 1000;
const MIN_LINK_PREVIEW_FAILURE_TTL_MS = 30 * 1000;
const MAX_LINK_PREVIEW_FAILURE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LINK_PREVIEW_MAX_URLS_PER_MESSAGE = 3;
const MIN_LINK_PREVIEW_MAX_URLS_PER_MESSAGE = 1;
const MAX_LINK_PREVIEW_MAX_URLS_PER_MESSAGE = 20;
const DEFAULT_LINK_PREVIEW_MAX_URL_LENGTH = 2048;
const MIN_LINK_PREVIEW_MAX_URL_LENGTH = 256;
const MAX_LINK_PREVIEW_MAX_URL_LENGTH = 8192;
const LINK_PREVIEW_RUNTIME_CONFIG_KEYS = new Set([
  'chat.linkPreview.dnsTimeoutMs',
  'chat.linkPreview.totalRequestTimeoutMs',
  'chat.linkPreview.retryAttempts',
  'chat.linkPreview.retryDelayMs',
  'chat.linkPreview.successTtlMs',
  'chat.linkPreview.failureTtlMs',
  'chat.linkPreview.maxUrlsPerMessage',
  'chat.linkPreview.maxUrlLength',
  'chat.linkPreview.blockedDomainsCsv'
]);

function parseBlockedDomainSet(value) {
  if (value === undefined || value === null) {
    return new Set();
  }
  return new Set(
    String(value)
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
  );
}

export class LinkPreviewPolicyStore {
  constructor() {
    // Timeout configuration (in milliseconds)
    this._timeouts = {
      dns: coerceIntegerWithinRange(
        process.env.LINK_PREVIEW_DNS_TIMEOUT,
        DEFAULT_LINK_PREVIEW_DNS_TIMEOUT_MS,
        MIN_LINK_PREVIEW_DNS_TIMEOUT_MS,
        MAX_LINK_PREVIEW_DNS_TIMEOUT_MS
      ),
      totalRequest: coerceIntegerWithinRange(
        process.env.LINK_PREVIEW_TOTAL_TIMEOUT,
        DEFAULT_LINK_PREVIEW_TOTAL_TIMEOUT_MS,
        MIN_LINK_PREVIEW_TOTAL_TIMEOUT_MS,
        MAX_LINK_PREVIEW_TOTAL_TIMEOUT_MS
      )
    };

    this._retryPolicy = {
      attempts: coerceIntegerWithinRange(
        process.env.LINK_PREVIEW_RETRY_ATTEMPTS,
        DEFAULT_LINK_PREVIEW_RETRY_ATTEMPTS,
        MIN_LINK_PREVIEW_RETRY_ATTEMPTS,
        MAX_LINK_PREVIEW_RETRY_ATTEMPTS
      ),
      delayMs: coerceIntegerWithinRange(
        process.env.LINK_PREVIEW_RETRY_DELAY_MS,
        DEFAULT_LINK_PREVIEW_RETRY_DELAY_MS,
        MIN_LINK_PREVIEW_RETRY_DELAY_MS,
        MAX_LINK_PREVIEW_RETRY_DELAY_MS
      )
    };

    this._cachePolicy = {
      successTtlMs: coerceIntegerWithinRange(
        process.env.LINK_PREVIEW_SUCCESS_TTL_MS,
        DEFAULT_LINK_PREVIEW_SUCCESS_TTL_MS,
        MIN_LINK_PREVIEW_SUCCESS_TTL_MS,
        MAX_LINK_PREVIEW_SUCCESS_TTL_MS
      ),
      failureTtlMs: coerceIntegerWithinRange(
        process.env.LINK_PREVIEW_FAILURE_TTL_MS,
        DEFAULT_LINK_PREVIEW_FAILURE_TTL_MS,
        MIN_LINK_PREVIEW_FAILURE_TTL_MS,
        MAX_LINK_PREVIEW_FAILURE_TTL_MS
      )
    };

    this._messagePolicy = {
      maxUrlsPerMessage: coerceIntegerWithinRange(
        process.env.LINK_PREVIEW_MAX_URLS_PER_MESSAGE,
        DEFAULT_LINK_PREVIEW_MAX_URLS_PER_MESSAGE,
        MIN_LINK_PREVIEW_MAX_URLS_PER_MESSAGE,
        MAX_LINK_PREVIEW_MAX_URLS_PER_MESSAGE
      ),
      maxUrlLength: coerceIntegerWithinRange(
        process.env.LINK_PREVIEW_MAX_URL_LENGTH,
        DEFAULT_LINK_PREVIEW_MAX_URL_LENGTH,
        MIN_LINK_PREVIEW_MAX_URL_LENGTH,
        MAX_LINK_PREVIEW_MAX_URL_LENGTH
      ),
      blockedDomains: parseBlockedDomainSet(process.env.LINK_PREVIEW_BLOCKED_DOMAINS)
    };
    this._runtimeConfigUnsubscribe = null;

    this._runtimeConfigUnsubscribe = subscribeRuntimeConfigChanges(({ changedKeys, values }) => {
      if (!changedKeys.some((key) => LINK_PREVIEW_RUNTIME_CONFIG_KEYS.has(key))) {
        return;
      }
      this.applyRuntimeConfigValues(values);
    });
  }

  get timeouts() {
    return this._timeouts;
  }

  get retryPolicy() {
    return this._retryPolicy;
  }

  get cachePolicy() {
    return this._cachePolicy;
  }

  get messagePolicy() {
    return this._messagePolicy;
  }

  applyRuntimeConfigSnapshot(snapshot) {
    this.applyRuntimeConfigValues(snapshot.values);
  }

  applyRuntimeConfigValues(values) {
    this._timeouts = {
      dns: coerceIntegerWithinRange(
        values['chat.linkPreview.dnsTimeoutMs'],
        this._timeouts.dns,
        MIN_LINK_PREVIEW_DNS_TIMEOUT_MS,
        MAX_LINK_PREVIEW_DNS_TIMEOUT_MS
      ),
      totalRequest: coerceIntegerWithinRange(
        values['chat.linkPreview.totalRequestTimeoutMs'],
        this._timeouts.totalRequest,
        MIN_LINK_PREVIEW_TOTAL_TIMEOUT_MS,
        MAX_LINK_PREVIEW_TOTAL_TIMEOUT_MS
      )
    };

    this._retryPolicy = {
      attempts: coerceIntegerWithinRange(
        values['chat.linkPreview.retryAttempts'],
        this._retryPolicy.attempts,
        MIN_LINK_PREVIEW_RETRY_ATTEMPTS,
        MAX_LINK_PREVIEW_RETRY_ATTEMPTS
      ),
      delayMs: coerceIntegerWithinRange(
        values['chat.linkPreview.retryDelayMs'],
        this._retryPolicy.delayMs,
        MIN_LINK_PREVIEW_RETRY_DELAY_MS,
        MAX_LINK_PREVIEW_RETRY_DELAY_MS
      )
    };

    this._cachePolicy = {
      successTtlMs: coerceIntegerWithinRange(
        values['chat.linkPreview.successTtlMs'],
        this._cachePolicy.successTtlMs,
        MIN_LINK_PREVIEW_SUCCESS_TTL_MS,
        MAX_LINK_PREVIEW_SUCCESS_TTL_MS
      ),
      failureTtlMs: coerceIntegerWithinRange(
        values['chat.linkPreview.failureTtlMs'],
        this._cachePolicy.failureTtlMs,
        MIN_LINK_PREVIEW_FAILURE_TTL_MS,
        MAX_LINK_PREVIEW_FAILURE_TTL_MS
      )
    };

    this._messagePolicy = {
      maxUrlsPerMessage: coerceIntegerWithinRange(
        values['chat.linkPreview.maxUrlsPerMessage'],
        this._messagePolicy.maxUrlsPerMessage,
        MIN_LINK_PREVIEW_MAX_URLS_PER_MESSAGE,
        MAX_LINK_PREVIEW_MAX_URLS_PER_MESSAGE
      ),
      maxUrlLength: coerceIntegerWithinRange(
        values['chat.linkPreview.maxUrlLength'],
        this._messagePolicy.maxUrlLength,
        MIN_LINK_PREVIEW_MAX_URL_LENGTH,
        MAX_LINK_PREVIEW_MAX_URL_LENGTH
      ),
      blockedDomains: Object.prototype.hasOwnProperty.call(values, 'chat.linkPreview.blockedDomainsCsv')
        ? parseBlockedDomainSet(values['chat.linkPreview.blockedDomainsCsv'])
        : this._messagePolicy.blockedDomains
    };
  }

  destroy() {
    if (typeof this._runtimeConfigUnsubscribe === 'function') {
      this._runtimeConfigUnsubscribe();
    }
    this._runtimeConfigUnsubscribe = null;
  }
}
