import dns from 'dns';
import https from 'https';
import { isIPv4, isIPv6 } from 'net';
import { promisify } from 'util';
import { URL } from 'url';

const lookupAsync = promisify(dns.lookup);

// Outbound metadata fetch contract:
// - HTTPS only
// - no credentials in URLs
// - public destinations only
// - DNS resolution is pinned into the request lookup used for the fetch
export const DEFAULT_OUTBOUND_DNS_TIMEOUT_MS = 3000;
export const DEFAULT_OUTBOUND_REQUEST_TIMEOUT_MS = 8000;

const EXACT_BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'consul',
  'vault',
  'kubernetes',
  'docker'
]);

const BLOCKED_HOSTNAME_SUFFIXES = ['.local', '.localhost', '.internal'];

function isBlockedHostname(hostname) {
  return EXACT_BLOCKED_HOSTNAMES.has(hostname)
    || BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

function withTimeout(promise, timeoutMs, operation) {
  let timeoutId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(Object.assign(new Error(`${operation} timeout`), { code: 'OUTBOUND_DNS_TIMEOUT' }));
    }, timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
  });
}

function normalizeBlockedDomains(blockedDomains) {
  if (blockedDomains instanceof Set) {
    return new Set(
      Array.from(blockedDomains)
        .map((value) => String(value || '').trim().toLowerCase())
        .filter(Boolean)
    );
  }

  if (Array.isArray(blockedDomains)) {
    return new Set(
      blockedDomains
        .map((value) => String(value || '').trim().toLowerCase())
        .filter(Boolean)
    );
  }

  return new Set();
}

function normalizeIpLiteral(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) {
    return '';
  }

  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    return normalized.slice(1, -1);
  }

  return normalized;
}

const HEX_DIGITS = new Set('0123456789abcdef');

function ipv4ToInteger(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) {
    return null;
  }

  let value = 0;
  for (const part of parts) {
    if (part.length === 0 || part.length > 3) {
      return null;
    }

    for (const char of part) {
      if (char < '0' || char > '9') {
        return null;
      }
    }

    const octet = Number.parseInt(part, 10);
    if (octet > 255) {
      return null;
    }

    value = (value * 256) + octet;
  }

  return value;
}

function ipv4MaskFromPrefixLength(prefixLength) {
  if (prefixLength === 0) {
    return 0;
  }
  return (0xffffffff << (32 - prefixLength)) >>> 0;
}

// Every IPv4 range that must never be reachable from an outbound metadata fetch:
// RFC 1918 private space, loopback, link-local (incl. cloud metadata), CGNAT,
// IETF protocol assignments, documentation ranges, benchmarking, 6to4 relay
// anycast, multicast and reserved space.
const PRIVATE_IPV4_CIDRS = Object.freeze([
  Object.freeze({ network: ipv4ToInteger('0.0.0.0'), prefixLength: 8 }),
  Object.freeze({ network: ipv4ToInteger('10.0.0.0'), prefixLength: 8 }),
  Object.freeze({ network: ipv4ToInteger('100.64.0.0'), prefixLength: 10 }),
  Object.freeze({ network: ipv4ToInteger('127.0.0.0'), prefixLength: 8 }),
  Object.freeze({ network: ipv4ToInteger('169.254.0.0'), prefixLength: 16 }),
  Object.freeze({ network: ipv4ToInteger('172.16.0.0'), prefixLength: 12 }),
  Object.freeze({ network: ipv4ToInteger('192.0.0.0'), prefixLength: 24 }),
  Object.freeze({ network: ipv4ToInteger('192.0.2.0'), prefixLength: 24 }),
  Object.freeze({ network: ipv4ToInteger('192.88.99.0'), prefixLength: 24 }),
  Object.freeze({ network: ipv4ToInteger('192.168.0.0'), prefixLength: 16 }),
  Object.freeze({ network: ipv4ToInteger('198.18.0.0'), prefixLength: 15 }),
  Object.freeze({ network: ipv4ToInteger('198.51.100.0'), prefixLength: 24 }),
  Object.freeze({ network: ipv4ToInteger('203.0.113.0'), prefixLength: 24 }),
  Object.freeze({ network: ipv4ToInteger('224.0.0.0'), prefixLength: 4 }),
  Object.freeze({ network: ipv4ToInteger('240.0.0.0'), prefixLength: 4 })
]);

// Canonical hostname form for every outbound policy decision: lowercase with
// the DNS root label stripped, so `example.com.` and `example.com` are one key.
function normalizeHostname(hostname) {
  let normalized = String(hostname).trim().toLowerCase();
  while (normalized.endsWith('.')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function isPrivateIPv4(ip) {
  const address = ipv4ToInteger(ip);
  if (address === null) {
    return true;
  }

  return PRIVATE_IPV4_CIDRS.some(({ network, prefixLength }) => {
    const mask = ipv4MaskFromPrefixLength(prefixLength);
    return ((address & mask) >>> 0) === ((network & mask) >>> 0);
  });
}

function ipv6GroupsToHextets(groups) {
  const hextets = [];

  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index];

    if (group.includes('.')) {
      // A dotted-quad tail is only legal as the final group.
      if (index !== groups.length - 1) {
        return null;
      }
      const embedded = ipv4ToInteger(group);
      if (embedded === null) {
        return null;
      }
      hextets.push((embedded >>> 16) & 0xffff, embedded & 0xffff);
      continue;
    }

    if (group.length === 0 || group.length > 4) {
      return null;
    }
    for (const char of group) {
      if (!HEX_DIGITS.has(char)) {
        return null;
      }
    }
    hextets.push(Number.parseInt(group, 16));
  }

  return hextets;
}

function expandIPv6(normalized) {
  const doubleColonIndex = normalized.indexOf('::');
  if (doubleColonIndex !== normalized.lastIndexOf('::')) {
    return null;
  }

  const headText = doubleColonIndex === -1 ? normalized : normalized.slice(0, doubleColonIndex);
  const tailText = doubleColonIndex === -1 ? '' : normalized.slice(doubleColonIndex + 2);
  const headHextets = ipv6GroupsToHextets(headText === '' ? [] : headText.split(':'));
  const tailHextets = ipv6GroupsToHextets(tailText === '' ? [] : tailText.split(':'));

  if (headHextets === null || tailHextets === null) {
    return null;
  }

  const hextets = new Uint16Array(8);

  if (doubleColonIndex === -1) {
    if (headHextets.length !== 8) {
      return null;
    }
    headHextets.forEach((value, index) => {
      hextets[index] = value;
    });
    return hextets;
  }

  // '::' stands for at least one all-zero hextet.
  if (headHextets.length + tailHextets.length > 7) {
    return null;
  }
  headHextets.forEach((value, index) => {
    hextets[index] = value;
  });
  tailHextets.forEach((value, index) => {
    hextets[8 - tailHextets.length + index] = value;
  });

  return hextets;
}

function embeddedIPv4(hextets) {
  return `${hextets[6] >>> 8}.${hextets[6] & 0xff}.${hextets[7] >>> 8}.${hextets[7] & 0xff}`;
}

function isPrivateIPv6(ip) {
  const normalized = normalizeIpLiteral(ip);
  const hextets = normalized ? expandIPv6(normalized) : null;
  if (hextets === null) {
    return true;
  }

  const leadingIsZero = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0;

  // Unspecified address ::
  if (leadingIsZero && hextets[4] === 0 && hextets[5] === 0 && hextets[6] === 0 && hextets[7] === 0) {
    return true;
  }
  // IPv4-mapped ::ffff:0:0/96 — classify the embedded IPv4 address.
  if (leadingIsZero && hextets[4] === 0 && hextets[5] === 0xffff) {
    return isPrivateIPv4(embeddedIPv4(hextets));
  }
  // IPv4-compatible ::a.b.c.d/96 (covers loopback ::1) — classify the embedded IPv4 address.
  if (leadingIsZero && hextets[4] === 0 && hextets[5] === 0) {
    return isPrivateIPv4(embeddedIPv4(hextets));
  }
  // NAT64 well-known prefix 64:ff9b::/96 translates to arbitrary IPv4 destinations.
  if (hextets[0] === 0x0064 && hextets[1] === 0xff9b && hextets[2] === 0 && hextets[3] === 0) {
    return true;
  }
  // Discard-only 100::/64
  if (hextets[0] === 0x0100 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0) {
    return true;
  }
  // Documentation 2001:db8::/32
  if (hextets[0] === 0x2001 && hextets[1] === 0x0db8) {
    return true;
  }
  // 6to4 2002::/16 embeds an arbitrary IPv4 destination.
  if (hextets[0] === 0x2002) {
    return true;
  }
  // Unique-local fc00::/7
  if ((hextets[0] & 0xfe00) === 0xfc00) {
    return true;
  }
  // Link-local fe80::/10
  if ((hextets[0] & 0xffc0) === 0xfe80) {
    return true;
  }
  // Multicast ff00::/8
  if ((hextets[0] & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

export function isPrivateOrReservedIpAddress(ip) {
  const normalized = normalizeIpLiteral(ip);
  if (!normalized) {
    return true;
  }

  if (isIPv4(normalized)) {
    return isPrivateIPv4(normalized);
  }

  if (isIPv6(normalized)) {
    return isPrivateIPv6(normalized);
  }

  return true;
}

function isDomainBlockedByPolicy(hostname, blockedDomains) {
  if (!blockedDomains || blockedDomains.size === 0) {
    return false;
  }

  for (const blockedDomain of blockedDomains) {
    if (hostname === blockedDomain || hostname.endsWith(`.${blockedDomain}`)) {
      return true;
    }
  }

  return false;
}

function normalizeOutboundUrl(rawUrl, { requireHttps = true } = {}) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('URL is required');
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(trimmed);
  } catch (_) {
    throw new Error('Invalid URL format');
  }

  parsedUrl.hash = '';
  parsedUrl.hostname = normalizeHostname(parsedUrl.hostname);

  if (requireHttps) {
    if (parsedUrl.protocol !== 'https:') {
      throw new Error('Only HTTPS URLs are allowed');
    }
  } else if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    throw new Error('Only HTTP and HTTPS URLs are allowed');
  }

  if (parsedUrl.username || parsedUrl.password) {
    throw new Error('Credentials in URLs are not allowed');
  }

  if (
    (parsedUrl.protocol === 'https:' && parsedUrl.port === '443') ||
    (parsedUrl.protocol === 'http:' && parsedUrl.port === '80')
  ) {
    parsedUrl.port = '';
  }

  return parsedUrl;
}

function normalizeResolvedAddresses(addresses) {
  return addresses
    .map((entry) => ({
      address: normalizeIpLiteral(entry?.address),
      family: Number(entry?.family) === 6 ? 6 : 4
    }))
    .filter((entry) => entry.address);
}

async function resolvePublicAddresses(parsedUrl, { blockedDomains, dnsTimeoutMs }) {
  const hostname = normalizeIpLiteral(parsedUrl.hostname);

  if (isBlockedHostname(hostname)) {
    throw new Error('Blocked hostname pattern detected');
  }

  if (isDomainBlockedByPolicy(hostname, blockedDomains)) {
    throw new Error(`Blocked domain policy: ${hostname}`);
  }

  if (isIPv4(hostname) || isIPv6(hostname)) {
    if (isPrivateOrReservedIpAddress(hostname)) {
      throw new Error('Direct access to private IP addresses is not allowed');
    }

    return [{
      address: hostname,
      family: isIPv6(hostname) ? 6 : 4
    }];
  }

  const addresses = await withTimeout(
    lookupAsync(hostname, { all: true, family: 0 }),
    dnsTimeoutMs,
    'DNS resolution'
  );

  const normalizedAddresses = normalizeResolvedAddresses(addresses);
  if (normalizedAddresses.length === 0) {
    throw new Error('Unable to resolve hostname to IP address');
  }

  for (const { address } of normalizedAddresses) {
    if (isPrivateOrReservedIpAddress(address)) {
      throw new Error(`Hostname resolves to private IP address: ${address}`);
    }
  }

  return normalizedAddresses;
}

function createPinnedLookup(resolvedAddresses) {
  const normalizedAddresses = normalizeResolvedAddresses(resolvedAddresses);

  return (hostname, options, callback) => {
    const family = typeof options === 'number'
      ? options
      : Number(options?.family) || 0;
    const all = Boolean(options && typeof options === 'object' && options.all);

    const familyMatches = family === 0
      ? normalizedAddresses
      : normalizedAddresses.filter((entry) => entry.family === family);

    if (familyMatches.length === 0) {
      callback(new Error(`No validated IP addresses available for ${hostname}`));
      return;
    }

    if (all) {
      callback(null, familyMatches.map(({ address, family: addressFamily }) => ({
        address,
        family: addressFamily
      })));
      return;
    }

    callback(null, familyMatches[0].address, familyMatches[0].family);
  };
}

function toHeaders(rawHeaders) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders || {})) {
    if (value === undefined || value === null) {
      continue;
    }

    if (Array.isArray(value)) {
      value.forEach((item) => headers.append(key, String(item)));
      continue;
    }

    headers.set(key, String(value));
  }
  return headers;
}

function normalizeMaxResponseBytes(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }

  return Math.floor(parsed);
}

function parseContentLengthHeader(rawHeaders) {
  if (!rawHeaders || typeof rawHeaders !== 'object') {
    return null;
  }

  const headerValue = Array.isArray(rawHeaders['content-length'])
    ? rawHeaders['content-length'][0]
    : rawHeaders['content-length'];

  if (headerValue === undefined || headerValue === null || headerValue === '') {
    return null;
  }

  const parsed = Number.parseInt(String(headerValue), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

class BufferedFetchResponse {
  constructor(statusCode, headers, bodyBuffer) {
    this.status = Number(statusCode) || 0;
    this.headers = toHeaders(headers);
    this._bodyBuffer = bodyBuffer;
  }

  async arrayBuffer() {
    return this._bodyBuffer.buffer.slice(
      this._bodyBuffer.byteOffset,
      this._bodyBuffer.byteOffset + this._bodyBuffer.byteLength
    );
  }

  async text() {
    return this._bodyBuffer.toString('utf8');
  }

  async json() {
    return JSON.parse(await this.text());
  }
}

function toAbortError(signal) {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('Outbound request aborted');
}

function performPinnedHttpsRequest(parsedUrl, {
  headers,
  requestTimeoutMs,
  resolvedAddresses,
  maxResponseBytes,
  signal
}) {
  const requestHostname = normalizeIpLiteral(parsedUrl.hostname);
  const lookup = createPinnedLookup(resolvedAddresses);

  return new Promise((resolve, reject) => {
    let settled = false;
    const rejectOnce = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    };

    const resolveOnce = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };

    if (signal !== null && signal.aborted) {
      rejectOnce(toAbortError(signal));
      return;
    }

    const request = https.request({
      protocol: 'https:',
      hostname: requestHostname,
      port: parsedUrl.port ? Number(parsedUrl.port) : 443,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'GET',
      headers: {
        'Accept-Encoding': 'identity',
        ...headers
      },
      lookup,
      servername: isIPv4(requestHostname) || isIPv6(requestHostname)
        ? undefined
        : parsedUrl.hostname
    }, (response) => {
      const chunks = [];
      let totalBytes = 0;
      const declaredContentLength = parseContentLengthHeader(response.headers);

      const failResponseSizeLimit = () => {
        const error = new Error(`Response exceeded size limit of ${maxResponseBytes} bytes`);
        response.destroy(error);
      };

      response.once('error', rejectOnce);

      if (declaredContentLength !== null && declaredContentLength > maxResponseBytes) {
        failResponseSizeLimit();
        return;
      }

      response.on('data', (chunk) => {
        const bufferChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += bufferChunk.length;

        if (totalBytes > maxResponseBytes) {
          failResponseSizeLimit();
          return;
        }

        chunks.push(bufferChunk);
      });

      response.on('end', () => {
        resolveOnce(new BufferedFetchResponse(
          response.statusCode || 0,
          response.headers,
          Buffer.concat(chunks)
        ));
      });
    });

    request.once('error', rejectOnce);
    request.setTimeout(requestTimeoutMs, () => {
      request.destroy(Object.assign(new Error(`Request timed out after ${requestTimeoutMs}ms`), { code: 'OUTBOUND_REQUEST_TIMEOUT' }));
    });

    if (signal !== null) {
      signal.addEventListener('abort', () => {
        request.destroy(toAbortError(signal));
      }, { once: true });
    }

    request.end();
  });
}

export async function validateOutboundUrl(rawUrl, {
  blockedDomains = new Set(),
  dnsTimeoutMs = DEFAULT_OUTBOUND_DNS_TIMEOUT_MS,
  requireHttps = true
} = {}) {
  const parsedUrl = normalizeOutboundUrl(rawUrl, { requireHttps });
  const normalizedBlockedDomains = normalizeBlockedDomains(blockedDomains);
  const resolvedAddresses = await resolvePublicAddresses(parsedUrl, {
    blockedDomains: normalizedBlockedDomains,
    dnsTimeoutMs
  });

  return {
    url: parsedUrl.toString(),
    parsedUrl,
    hostname: normalizeIpLiteral(parsedUrl.hostname),
    resolvedAddresses,
    resolvedIPs: resolvedAddresses.map(({ address }) => address)
  };
}

// Logging shape for outbound URLs: origin + path only, so query-string
// credentials and tokens never reach a durable log line.
export function toLoggableOutboundUrl(rawUrl) {
  try {
    const parsedUrl = new URL(String(rawUrl));
    return `${parsedUrl.origin}${parsedUrl.pathname}`;
  } catch {
    return '[unparseable-url]';
  }
}

export function createSecureFetch({
  blockedDomains = new Set(),
  dnsTimeoutMs = DEFAULT_OUTBOUND_DNS_TIMEOUT_MS,
  requestTimeoutMs = DEFAULT_OUTBOUND_REQUEST_TIMEOUT_MS,
  headers = {},
  requireHttps = true,
  maxResponseBytes
} = {}) {
  const baseHeaders = { ...headers };
  const responseByteLimit = normalizeMaxResponseBytes(maxResponseBytes);
  if (responseByteLimit === null) {
    throw new Error('createSecureFetch requires a positive maxResponseBytes');
  }

  return async function secureFetch(rawUrl, { signal = null } = {}) {
    const validatedUrl = await validateOutboundUrl(rawUrl, {
      blockedDomains,
      dnsTimeoutMs,
      requireHttps
    });

    return performPinnedHttpsRequest(validatedUrl.parsedUrl, {
      headers: baseHeaders,
      requestTimeoutMs,
      resolvedAddresses: validatedUrl.resolvedAddresses,
      maxResponseBytes: responseByteLimit,
      signal
    });
  };
}
