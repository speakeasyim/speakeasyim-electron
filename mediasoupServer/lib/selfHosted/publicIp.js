export const DEFAULT_PUBLIC_IPV4_ENDPOINTS = Object.freeze([
  {
    url: 'https://api.ipify.org?format=text',
    parse: (body) => String(body || '').trim()
  },
  {
    url: 'https://1.1.1.1/cdn-cgi/trace',
    parse: (body) => {
      const text = String(body || '');
      const line = text
        .split(/\r?\n/)
        .find((entry) => entry.startsWith('ip='));
      return line ? line.slice(3).trim() : '';
    }
  },
  {
    url: 'https://checkip.amazonaws.com/',
    parse: (body) => String(body || '').trim()
  }
]);

export class SelfHostedPublicIpResolutionError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SelfHostedPublicIpResolutionError';
    this.code = 'PUBLIC_IP_RESOLUTION_FAILED';
    this.details = { ...details };
  }
}

export function isValidIpv4Address(value) {
  if (typeof value !== 'string') {
    return false;
  }

  const parts = value.trim().split('.');
  if (parts.length !== 4) {
    return false;
  }

  return parts.every((part) => {
    if (!/^\d+$/.test(part)) {
      return false;
    }

    const numeric = Number(part);
    return Number.isInteger(numeric) && numeric >= 0 && numeric <= 255 && String(numeric) === part;
  });
}

function normalizeFetch(fetchImpl) {
  return typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
}

function createTimeoutSignal(timeoutMs, externalSignal) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { signal: externalSignal || null, cleanup: () => {} };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);

  if (typeof timeoutId.unref === 'function') {
    timeoutId.unref();
  }

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', () => controller.abort(externalSignal.reason), { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timeoutId)
  };
}

export async function resolvePublicIpv4(options = {}) {
  const fetchFn = normalizeFetch(options.fetchImpl);
  if (!fetchFn) {
    throw new SelfHostedPublicIpResolutionError('fetch is not available for public IPv4 resolution.');
  }

  const endpoints = Array.isArray(options.endpoints) && options.endpoints.length > 0
    ? options.endpoints
    : DEFAULT_PUBLIC_IPV4_ENDPOINTS;
  const attempts = [];

  for (const endpoint of endpoints) {
    const endpointUrl = typeof endpoint === 'string' ? endpoint : endpoint?.url;
    if (!endpointUrl) {
      continue;
    }

    const parseBody = typeof endpoint === 'object' && typeof endpoint.parse === 'function'
      ? endpoint.parse
      : (body) => String(body || '').trim();
    const { signal, cleanup } = createTimeoutSignal(options.timeoutMs, options.signal);

    try {
      const response = await fetchFn(endpointUrl, {
        method: 'GET',
        headers: {
          accept: 'text/plain'
        },
        signal: signal || undefined
      });

      const body = await response.text();
      const parsed = parseBody(body).trim();
      if (response.ok && isValidIpv4Address(parsed)) {
        return {
          ip: parsed,
          sourceUrl: endpointUrl,
          attempts: [...attempts, { url: endpointUrl, ok: true, ip: parsed }]
        };
      }

      attempts.push({
        url: endpointUrl,
        ok: false,
        status: response.status,
        body: parsed
      });
    } catch (error) {
      attempts.push({
        url: endpointUrl,
        ok: false,
        error: error?.message || String(error)
      });
    } finally {
      cleanup();
    }
  }

  throw new SelfHostedPublicIpResolutionError('Unable to resolve a public IPv4 address.', {
    attempts
  });
}
