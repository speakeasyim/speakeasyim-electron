export function normalizeDomainHost(domainValue) {
  if (!domainValue) {
    return '';
  }

  const rawValue = String(domainValue).trim();
  if (!rawValue) {
    return '';
  }

  try {
    const parsed = rawValue.includes('://')
      ? new URL(rawValue)
      : new URL(`https://${rawValue}`);
    return parsed.hostname.toLowerCase();
  } catch {
    return rawValue
      .replace(/^https?:\/\//i, '')
      .replace(/(?::\d+)?(?:\/.*)?$/, '')
      .replace(/\.$/, '')
      .toLowerCase();
  }
}

export function computeDefaultClientOrigin({ explicitClientOrigin, domainValue }) {
  if (explicitClientOrigin) {
    return explicitClientOrigin;
  }

  const normalizedDomain = normalizeDomainHost(domainValue);
  if (!normalizedDomain) {
    return 'http://localhost:3000';
  }

  return `https://${normalizedDomain}`;
}

function parseAbsoluteUrl(value, label) {
  const trimmedValue = String(value || '').trim();
  if (!trimmedValue) {
    throw new Error(`${label} is required`);
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(trimmedValue);
  } catch {
    throw new Error(`${label} must be an absolute URL`);
  }
  if (!parsedUrl.hostname) {
    throw new Error(`${label} must include a hostname`);
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error(`${label} must not include credentials`);
  }
  return parsedUrl;
}

function assertAllowedWebProtocol(parsedUrl, label) {
  const allowHttp = process.env.NODE_ENV === 'test';
  if (parsedUrl.protocol === 'https:' || (allowHttp && parsedUrl.protocol === 'http:')) {
    return;
  }
  throw new Error(
    allowHttp
      ? `${label} must use https:// (http:// is allowed only in tests)`
      : `${label} must use https://`
  );
}

export function normalizeConfiguredWebOrigin(value, label = 'origin') {
  const parsedUrl = parseAbsoluteUrl(value, label);
  assertAllowedWebProtocol(parsedUrl, label);
  return parsedUrl.origin;
}
