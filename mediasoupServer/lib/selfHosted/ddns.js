import { domainToASCII } from 'url';
import { isValidIpv4Address, resolvePublicIpv4 } from './publicIp.js';

export const SELF_HOST_DDNS_PROVIDER = Object.freeze({
  DUCKDNS: 'duckdns',
  DESEC: 'desec',
  DYNV6: 'dynv6',
  DIGITALOCEAN: 'digitalocean',
  CLOUDFLARE: 'cloudflare'
});

export const DYNV6_API_BASE = 'https://dynv6.com/api/v2';

export const SELF_HOST_DDNS_STATUS = Object.freeze({
  UPDATED: 'updated',
  CREATED: 'created',
  UNCHANGED: 'unchanged',
  BLOCKED: 'blocked',
  FAILED: 'failed'
});

export class SelfHostedDdnsError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SelfHostedDdnsError';
    this.code = 'DDNS_SYNC_FAILED';
    this.details = { ...details };
  }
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

function normalizeHostname(hostname) {
  const trimmed = String(hostname || '').trim().replace(/\.$/, '');
  if (!trimmed) {
    throw new SelfHostedDdnsError('hostname is required for DDNS sync.');
  }

  return domainToASCII(trimmed.toLowerCase()) || trimmed.toLowerCase();
}

function buildZoneCandidates(hostname) {
  const normalized = normalizeHostname(hostname);
  const labels = normalized.split('.');
  if (labels.length < 2) {
    return [normalized];
  }

  const candidates = [];
  for (let index = 0; index <= labels.length - 2; index += 1) {
    const candidate = labels.slice(index).join('.');
    if (candidate.split('.').length >= 2) {
      candidates.push(candidate);
    }
  }

  return Array.from(new Set(candidates));
}

function normalizeDuckDnsDomain(hostname) {
  const normalized = normalizeHostname(hostname);
  if (normalized.includes(',')) {
    throw new SelfHostedDdnsError('DuckDNS helper supports a single domain only.');
  }
  return normalized.endsWith('.duckdns.org')
    ? normalized.slice(0, -'.duckdns.org'.length)
    : normalized;
}

function normalizeDesecDomain(hostname) {
  return normalizeHostname(hostname);
}

function buildResponse(base) {
  return {
    provider: base.provider,
    hostname: base.hostname,
    publicIp: base.publicIp || null,
    status: base.status,
    changed: Boolean(base.changed),
    operation: base.operation || null,
    blocked: Boolean(base.blocked),
    reason: base.reason || null,
    details: base.details || {}
  };
}

async function readJsonResponse(response) {
  const text = await response.text();
  try {
    return { json: JSON.parse(text), text };
  } catch (_) {
    return { json: null, text };
  }
}

export async function fetchCloudflareJson(fetchFn, url, options = {}) {
  const response = await fetchFn(url, options);
  const { json, text } = await readJsonResponse(response);

  if (!response.ok) {
    throw new SelfHostedDdnsError(`Cloudflare request failed with HTTP ${response.status}${response.status === 403 ? ' (the token needs DNS Edit on this zone)' : ''}.`, {
      url,
      status: response.status,
      body: text
    });
  }

  if (!json || json.success !== true) {
    throw new SelfHostedDdnsError('Cloudflare API responded with an error.', {
      url,
      status: response.status,
      body: text,
      errors: json?.errors || []
    });
  }

  return json;
}

function parseDuckDnsResponse(text) {
  const normalized = String(text || '').trim();
  const lines = normalized
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const firstLine = lines[0] || '';
  const lastLine = lines.at(-1) || '';

  if (firstLine === 'OK') {
    if (lastLine === 'NOCHANGE') {
      return {
        ok: true,
        status: SELF_HOST_DDNS_STATUS.UNCHANGED,
        changed: false,
        operation: 'nochange'
      };
    }

    if (lastLine === 'UPDATED') {
      return {
        ok: true,
        status: SELF_HOST_DDNS_STATUS.UPDATED,
        changed: true,
        operation: 'updated'
      };
    }

    return {
      ok: true,
      status: SELF_HOST_DDNS_STATUS.UPDATED,
      changed: true,
      operation: 'updated'
    };
  }

  if (/^KO\b/i.test(firstLine)) {
    return { ok: false, status: SELF_HOST_DDNS_STATUS.FAILED, reason: normalized || 'DuckDNS returned KO' };
  }

  return {
    ok: false,
    status: SELF_HOST_DDNS_STATUS.FAILED,
    reason: normalized || 'DuckDNS returned an unexpected response'
  };
}

function redactUrlQueryValue(url, key) {
  try {
    const parsed = new URL(String(url));
    if (parsed.searchParams.has(key)) {
      parsed.searchParams.set(key, 'REDACTED');
    }
    return parsed.toString();
  } catch (_) {
    return String(url);
  }
}

export function createDuckDnsUpdater(options = {}) {
  const fetchFn = normalizeFetch(options.fetchImpl);
  if (!fetchFn) {
    throw new SelfHostedDdnsError('fetch is not available for DuckDNS sync.');
  }

  const hostname = normalizeDuckDnsDomain(options.hostname || options.domain);
  const token = String(options.token || '').trim();
  if (!token) {
    throw new SelfHostedDdnsError('token is required for DuckDNS sync.');
  }

  const baseUrl = options.baseUrl || 'https://www.duckdns.org/update';

  return {
    provider: SELF_HOST_DDNS_PROVIDER.DUCKDNS,
    hostname,
    async sync(syncOptions = {}) {
      const publicIp = syncOptions.publicIp || null;
      if (publicIp && !isValidIpv4Address(String(publicIp))) {
        throw new SelfHostedDdnsError('DuckDNS only supports IPv4 updates in this helper.', {
          publicIp
        });
      }

      const params = new URLSearchParams({
        domains: hostname,
        token
      });
      if (publicIp) {
        params.set('ip', publicIp);
      }
      if (syncOptions.verbose !== false) {
        params.set('verbose', 'true');
      }

      const url = `${baseUrl}?${params.toString()}`;
      const redactedUrl = redactUrlQueryValue(url, 'token');
      const { signal, cleanup } = createTimeoutSignal(syncOptions.timeoutMs ?? options.timeoutMs, syncOptions.signal);

      try {
        const response = await fetchFn(url, {
          method: 'GET',
          headers: {
            accept: 'text/plain'
          },
          signal: signal || undefined
        });
        const text = await response.text();
        const parsed = parseDuckDnsResponse(text);

        if (!response.ok || !parsed.ok) {
          return buildResponse({
            provider: SELF_HOST_DDNS_PROVIDER.DUCKDNS,
            hostname,
            publicIp,
            status: SELF_HOST_DDNS_STATUS.FAILED,
            blocked: true,
            reason: parsed.reason || `DuckDNS HTTP ${response.status}`,
            details: {
              status: response.status,
              responseText: text,
              requestUrl: redactedUrl
            }
          });
        }

        return buildResponse({
          provider: SELF_HOST_DDNS_PROVIDER.DUCKDNS,
          hostname,
          publicIp,
          status: parsed.status,
          changed: parsed.changed,
          operation: parsed.operation,
          details: {
            status: response.status,
            responseText: text,
            requestUrl: redactedUrl
          }
        });
      } finally {
        cleanup();
      }
    }
  };
}

function parseDesecResponse(text) {
  const normalized = String(text || '').trim();

  if (/^(good|nochg)\b/i.test(normalized)) {
    return {
      ok: true,
      status: /^nochg\b/i.test(normalized)
        ? SELF_HOST_DDNS_STATUS.UNCHANGED
        : SELF_HOST_DDNS_STATUS.UPDATED,
      changed: !/^nochg\b/i.test(normalized),
      operation: /^nochg\b/i.test(normalized) ? 'nochange' : 'updated'
    };
  }

  return {
    ok: false,
    status: SELF_HOST_DDNS_STATUS.FAILED,
    reason: normalized || 'deSEC returned an unexpected response'
  };
}

export function createDesecUpdater(options = {}) {
  const fetchFn = normalizeFetch(options.fetchImpl);
  if (!fetchFn) {
    throw new SelfHostedDdnsError('fetch is not available for deSEC sync.');
  }

  const hostname = normalizeDesecDomain(options.hostname || options.domain);
  const token = String(options.token || '').trim();
  if (!token) {
    throw new SelfHostedDdnsError('token is required for deSEC sync.');
  }

  const baseUrl = options.baseUrl || 'https://update.dedyn.io/';

  return {
    provider: SELF_HOST_DDNS_PROVIDER.DESEC,
    hostname,
    async sync(syncOptions = {}) {
      const publicIp = syncOptions.publicIp || null;
      if (publicIp && !isValidIpv4Address(String(publicIp))) {
        throw new SelfHostedDdnsError('deSEC guided sync currently supports IPv4 updates only.', {
          publicIp
        });
      }

      const url = new URL(baseUrl);
      url.searchParams.set('hostname', hostname);
      if (publicIp) {
        url.searchParams.set('myipv4', publicIp);
      }
      url.searchParams.set('myipv6', 'preserve');

      const { signal, cleanup } = createTimeoutSignal(syncOptions.timeoutMs ?? options.timeoutMs, syncOptions.signal);

      try {
        const response = await fetchFn(url.toString(), {
          method: 'GET',
          headers: {
            authorization: `Token ${token}`,
            accept: 'text/plain'
          },
          signal: signal || undefined
        });
        const text = await response.text();
        const parsed = parseDesecResponse(text);

        if (!response.ok || !parsed.ok) {
          return buildResponse({
            provider: SELF_HOST_DDNS_PROVIDER.DESEC,
            hostname,
            publicIp,
            status: SELF_HOST_DDNS_STATUS.FAILED,
            blocked: true,
            reason: parsed.reason || `deSEC HTTP ${response.status}`,
            details: {
              status: response.status,
              responseText: text,
              requestUrl: url.toString()
            }
          });
        }

        return buildResponse({
          provider: SELF_HOST_DDNS_PROVIDER.DESEC,
          hostname,
          publicIp,
          status: parsed.status,
          changed: parsed.changed,
          operation: parsed.operation,
          details: {
            status: response.status,
            responseText: text,
            requestUrl: url.toString()
          }
        });
      } finally {
        cleanup();
      }
    }
  };
}

export async function requestDynv6Json(fetchFn, { path, method = 'GET', token, body = null, signal, notFoundIsAbsent = false }) {
  const url = `${DYNV6_API_BASE}${path}`;
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/json'
  };
  if (body !== null) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetchFn(url, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
    signal: signal || undefined
  });
  const { json, text } = await readJsonResponse(response);
  if (response.status === 404 && notFoundIsAbsent) {
    return { found: false, json: null };
  }
  if (!response.ok) {
    throw new SelfHostedDdnsError(`dynv6 API ${method} ${path} failed with HTTP ${response.status}${response.status === 401 ? ' (check the dynv6 token)' : ''}.`, {
      url,
      status: response.status,
      body: text
    });
  }
  return { found: true, json };
}

export async function findDynv6Zone(fetchFn, { zoneName, token, signal }) {
  const { found, json } = await requestDynv6Json(fetchFn, {
    path: `/zones/by-name/${encodeURIComponent(normalizeHostname(zoneName))}`,
    token,
    signal,
    notFoundIsAbsent: true
  });
  if (!found) {
    return null;
  }
  if (!json || json.id === undefined || json.id === null) {
    throw new SelfHostedDdnsError('dynv6 zone lookup returned no zone id.', { zoneName });
  }
  return json;
}

export function createDynv6Updater(options = {}) {
  const fetchFn = normalizeFetch(options.fetchImpl);
  if (!fetchFn) {
    throw new SelfHostedDdnsError('fetch is not available for dynv6 sync.');
  }

  const hostname = normalizeHostname(options.hostname || options.domain);
  const token = String(options.token || '').trim();
  if (!token) {
    throw new SelfHostedDdnsError('token is required for dynv6 sync.');
  }

  return {
    provider: SELF_HOST_DDNS_PROVIDER.DYNV6,
    hostname,
    async sync(syncOptions = {}) {
      const publicIp = syncOptions.publicIp || null;
      if (!publicIp) {
        throw new SelfHostedDdnsError('publicIp is required for dynv6 sync.');
      }
      if (!isValidIpv4Address(String(publicIp))) {
        throw new SelfHostedDdnsError('dynv6 sync currently supports IPv4 updates only.', { publicIp });
      }

      const { signal, cleanup } = createTimeoutSignal(syncOptions.timeoutMs ?? options.timeoutMs, syncOptions.signal);
      try {
        const zone = await findDynv6Zone(fetchFn, { zoneName: hostname, token, signal });
        if (!zone) {
          return buildResponse({
            provider: SELF_HOST_DDNS_PROVIDER.DYNV6,
            hostname,
            publicIp,
            status: SELF_HOST_DDNS_STATUS.FAILED,
            blocked: true,
            reason: `dynv6 has no zone named ${hostname} for this token. Enter the zone name exactly as dynv6 shows it, such as yourname.dynv6.net.`,
            details: { requestUrl: `${DYNV6_API_BASE}/zones/by-name/${hostname}` }
          });
        }

        const zoneId = String(zone.id);
        if (String(zone.ipv4address || '') === publicIp) {
          return buildResponse({
            provider: SELF_HOST_DDNS_PROVIDER.DYNV6,
            hostname,
            publicIp,
            status: SELF_HOST_DDNS_STATUS.UNCHANGED,
            changed: false,
            operation: 'nochange',
            details: { zoneId }
          });
        }

        await requestDynv6Json(fetchFn, {
          path: `/zones/${encodeURIComponent(zoneId)}`,
          method: 'PATCH',
          token,
          body: { ipv4address: publicIp },
          signal
        });
        return buildResponse({
          provider: SELF_HOST_DDNS_PROVIDER.DYNV6,
          hostname,
          publicIp,
          status: SELF_HOST_DDNS_STATUS.UPDATED,
          changed: true,
          operation: 'updated',
          details: { zoneId, previousIpv4: zone.ipv4address || null }
        });
      } finally {
        cleanup();
      }
    }
  };
}

export async function resolveCloudflareZoneId(fetchFn, options) {
  if (options.zoneId) {
    return (options.zoneId);
  }

  const zoneCandidates = (options.zoneName || '')
    ? [normalizeHostname(options.zoneName)]
    : buildZoneCandidates(options.hostname || options.recordName);

  for (const normalizedZoneName of zoneCandidates) {
    const url = new URL('https://api.cloudflare.com/client/v4/zones');
    url.searchParams.set('name', normalizedZoneName);
    url.searchParams.set('per_page', '50');

    const json = await fetchCloudflareJson(fetchFn, url.toString(), {
      method: 'GET',
      headers: {
        authorization: `Bearer ${options.token}`,
        accept: 'application/json'
      },
      signal: options.signal || undefined
    });

    const exactMatches = (json.result || []).filter((zone) => domainToASCII(String(zone?.name || '').toLowerCase()) === normalizedZoneName);
    if (exactMatches.length === 1) {
      return String(exactMatches[0].id);
    }

    if (exactMatches.length > 1) {
      throw new SelfHostedDdnsError('Cloudflare zone lookup returned multiple exact matches.', {
        zoneName: normalizedZoneName,
        matches: exactMatches.map((zone) => ({ id: zone.id, name: zone.name }))
      });
    }
  }

  throw new SelfHostedDdnsError('Cloudflare zone not found for DDNS sync.', {
    zoneCandidates
  });
}

export function createCloudflareARecordUpdater(options = {}) {
  const fetchFn = normalizeFetch(options.fetchImpl);
  if (!fetchFn) {
    throw new SelfHostedDdnsError('fetch is not available for Cloudflare sync.');
  }

  const token = String(options.token || '').trim();
  if (!token) {
    throw new SelfHostedDdnsError('token is required for Cloudflare sync.');
  }

  const recordName = normalizeHostname(options.recordName || options.hostname);
  const proxied = Boolean(options.proxied);
  const requestedTtl = Number.isInteger(options.ttl) && options.ttl > 0 ? options.ttl : 1;
  const ttl = proxied ? 1 : requestedTtl;

  return {
    provider: SELF_HOST_DDNS_PROVIDER.CLOUDFLARE,
    hostname: recordName,
    async sync(syncOptions = {}) {
      const publicIp = syncOptions.publicIp || null;
      if (!publicIp) {
        throw new SelfHostedDdnsError('publicIp is required for Cloudflare sync.');
      }
      if (!isValidIpv4Address(String(publicIp))) {
        throw new SelfHostedDdnsError('Cloudflare A-record updates require an IPv4 address.', {
          publicIp
        });
      }

      const { signal, cleanup } = createTimeoutSignal(syncOptions.timeoutMs ?? options.timeoutMs, syncOptions.signal);
      try {
        const zoneId = await resolveCloudflareZoneId(fetchFn, {
          token,
          zoneId: options.zoneId || syncOptions.zoneId,
          zoneName: options.zoneName || syncOptions.zoneName,
          hostname: recordName,
          recordName,
          signal
        });

        const listUrl = new URL(`https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records`);
        listUrl.searchParams.set('type', 'A');
        listUrl.searchParams.set('name', recordName);
        listUrl.searchParams.set('per_page', '100');

        const listJson = await fetchCloudflareJson(fetchFn, listUrl.toString(), {
          method: 'GET',
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json'
          },
          signal: signal || undefined
        });

        const records = Array.isArray(listJson.result) ? listJson.result : [];
        if (records.length > 1) {
          return buildResponse({
            provider: SELF_HOST_DDNS_PROVIDER.CLOUDFLARE,
            hostname: recordName,
            publicIp,
            status: SELF_HOST_DDNS_STATUS.BLOCKED,
            blocked: true,
            reason: 'Multiple A records exist for the requested name.',
            details: {
              zoneId,
              recordName,
              recordCount: records.length
            }
          });
        }

        const desiredRecord = {
          type: 'A',
          name: recordName,
          content: publicIp,
          ttl,
          proxied
        };

        if (records.length === 1) {
          const current = records[0];
          const currentContent = String(current?.content || '');
          const currentProxied = Boolean(current?.proxied);
          const currentTtl = Number(current?.ttl);
          if (currentContent === publicIp && currentProxied === proxied && currentTtl === ttl) {
            return buildResponse({
              provider: SELF_HOST_DDNS_PROVIDER.CLOUDFLARE,
              hostname: recordName,
              publicIp,
              status: SELF_HOST_DDNS_STATUS.UNCHANGED,
              changed: false,
              details: {
                zoneId,
                recordId: current.id,
                recordName,
                desiredRecord
              }
            });
          }

          const patchUrl = `https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records/${current.id}`;
          const patchJson = await fetchCloudflareJson(fetchFn, patchUrl, {
            method: 'PATCH',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
              accept: 'application/json'
            },
            body: JSON.stringify(desiredRecord),
            signal: signal || undefined
          });

          return buildResponse({
            provider: SELF_HOST_DDNS_PROVIDER.CLOUDFLARE,
            hostname: recordName,
            publicIp,
            status: SELF_HOST_DDNS_STATUS.UPDATED,
            changed: true,
            details: {
              zoneId,
              recordId: patchJson.result?.id || current.id,
              recordName,
              desiredRecord
            }
          });
        }

        const createJson = await fetchCloudflareJson(fetchFn, listUrl.toString(), {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json'
          },
          body: JSON.stringify(desiredRecord),
          signal: signal || undefined
        });

        return buildResponse({
          provider: SELF_HOST_DDNS_PROVIDER.CLOUDFLARE,
          hostname: recordName,
          publicIp,
          status: SELF_HOST_DDNS_STATUS.CREATED,
          changed: true,
          details: {
            zoneId,
            recordId: createJson.result?.id || null,
            recordName,
            desiredRecord
          }
        });
      } finally {
        cleanup();
      }
    }
  };
}

export async function digitalOceanRecordSet({ domain, token, apiBaseUrl = 'https://api.digitalocean.com/v2', fetchImpl = fetch, signal }) {
  if (typeof token !== 'string' || !/^[!-~]+$/u.test(token)) {
    throw new SelfHostedDdnsError('DigitalOcean DNS requires a scoped API token.');
  }
  const hostname = domain?.toLowerCase().replace(/\.$/u, '');
  if (!hostname || hostname.length > 253 || !hostname.includes('.') || !hostname.split('.').every(label => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/u.test(label))) {
    throw new SelfHostedDdnsError('DigitalOcean DNS requires a fully qualified DNS name.');
  }

  async function request(endpoint, method = 'GET', body) {
    const response = await fetchImpl(`${apiBaseUrl}${endpoint}`, {
      method, redirect: 'error', signal: signal ?? AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
      body: JSON.stringify(body)
    });
    if (!response.ok) {
      throw new SelfHostedDdnsError(`DigitalOcean DNS ${method} ${endpoint} failed (HTTP ${response.status}). Check the zone and token scopes, then retry.`);
    }
    return response.status === 204 ? null : response.json();
  }

  async function list(endpoint, field, params = {}) {
    const results = [];
    for (let page = 1; ; page++) {
      const query = new URLSearchParams({ ...params, page, per_page: 200 });
      const data = await request(`${endpoint}?${query}`);
      results.push(...data[field]);
      if (!data.links?.pages?.next) return results;
    }
  }

  const zones = await list('/domains', 'domains');
  const zone = buildZoneCandidates(hostname).find(candidate => zones.some(entry => entry.name === candidate));
  if (!zone) throw new SelfHostedDdnsError(`No DigitalOcean DNS zone covers ${hostname}. Add the zone and grant domain:read.`);
  const name = hostname === zone ? '@' : hostname.slice(0, -(zone.length + 1));
  const endpoint = `/domains/${encodeURIComponent(zone)}/records`;
  const records = (await list(endpoint, 'domain_records', { name: hostname })).filter(record => record.name === name);
  return {
    name, records,
    create: body => request(endpoint, 'POST', { ...body, name }),
    update: (id, body) => request(`${endpoint}/${encodeURIComponent(id)}`, 'PATCH', body),
    remove: id => request(`${endpoint}/${encodeURIComponent(id)}`, 'DELETE')
  };
}

export async function syncDigitalOceanDnsRecord({ domain, ipv4, removeStaleAaaa = false, ...options }) {
  if (!isValidIpv4Address(ipv4)) throw new SelfHostedDdnsError('DigitalOcean DNS requires a public IPv4 address.');
  const set = await digitalOceanRecordSet({ domain, ...options });
  const addresses = set.records.filter(record => record.type === 'A');
  if (addresses.length > 1) throw new SelfHostedDdnsError(`Multiple A records exist for ${domain}. Keep one address record and retry.`);
  const [current] = addresses;
  const desired = { data: ipv4, ttl: 300 };
  let status = SELF_HOST_DDNS_STATUS.UNCHANGED;
  if (!current) {
    await set.create({ type: 'A', ...desired });
    status = SELF_HOST_DDNS_STATUS.CREATED;
  } else if (current.data !== ipv4 || current.ttl !== desired.ttl) {
    await set.update(current.id, desired);
    status = SELF_HOST_DDNS_STATUS.UPDATED;
  }
  if (removeStaleAaaa) {
    for (const record of set.records.filter(entry => entry.type === 'AAAA')) {
      await set.remove(record.id);
      if (status === SELF_HOST_DDNS_STATUS.UNCHANGED) status = SELF_HOST_DDNS_STATUS.UPDATED;
    }
  }
  return buildResponse({ provider: 'digitalocean', hostname: domain, publicIp: ipv4, status, changed: status !== SELF_HOST_DDNS_STATUS.UNCHANGED });
}

export function createDigitalOceanARecordUpdater(options = {}) {
  const hostname = normalizeHostname(options.hostname);
  return {
    provider: 'digitalocean', hostname,
    async sync({ publicIp, signal, timeoutMs = options.timeoutMs } = {}) {
      const timeout = createTimeoutSignal(timeoutMs, signal);
      try {
        return await syncDigitalOceanDnsRecord({ ...options, domain: hostname, ipv4: publicIp, signal: timeout.signal });
      } finally {
        timeout.cleanup();
      }
    }
  };
}

export async function resolveSelfHostedDdnsPublicIp(options = {}) {
  return resolvePublicIpv4(options);
}

export const SELF_HOST_DDNS_PROVIDERS = Object.freeze({
  [SELF_HOST_DDNS_PROVIDER.DUCKDNS]: Object.freeze({
    createUpdater: createDuckDnsUpdater,
    dnsHook: 'duckdns-dns-hook',
    tokenFileEnvKey: 'DDNS_TOKEN_FILE'
  }),
  [SELF_HOST_DDNS_PROVIDER.DESEC]: Object.freeze({
    createUpdater: createDesecUpdater,
    dnsHook: 'desec-dns-hook',
    tokenFileEnvKey: 'DESEC_TOKEN_FILE'
  }),
  [SELF_HOST_DDNS_PROVIDER.DYNV6]: Object.freeze({
    createUpdater: createDynv6Updater,
    dnsHook: 'dynv6-dns-hook',
    tokenFileEnvKey: 'DDNS_TOKEN_FILE'
  }),
  [SELF_HOST_DDNS_PROVIDER.DIGITALOCEAN]: Object.freeze({
    platform: 'linux',
    createUpdater: createDigitalOceanARecordUpdater,
    dnsHook: 'digitalocean-dns-hook',
    tokenFileEnvKey: 'DDNS_TOKEN_FILE'
  }),
  [SELF_HOST_DDNS_PROVIDER.CLOUDFLARE]: Object.freeze({
    createUpdater: createCloudflareARecordUpdater,
    dnsHook: 'cloudflare-dns-hook',
    tokenFileEnvKey: 'DDNS_TOKEN_FILE'
  })
});

export function getSelfHostDdnsProvider(provider, platform = process.platform) {
  if (!Object.hasOwn(SELF_HOST_DDNS_PROVIDERS, provider)) return null;
  const entry = SELF_HOST_DDNS_PROVIDERS[provider];
  return entry.platform && entry.platform !== platform ? null : entry;
}

export function listSelfHostDnsChallengeProviders(platform = process.platform) {
  return Object.keys(SELF_HOST_DDNS_PROVIDERS).filter(id => getSelfHostDdnsProvider(id, platform)?.dnsHook);
}

export async function syncSelfHostedDdns(options = {}) {
  const provider = String(options.provider || '').trim().toLowerCase();
  if (!provider) {
    throw new SelfHostedDdnsError('provider is required for DDNS sync.');
  }

  const providerEntry = getSelfHostDdnsProvider(provider);
  if (!providerEntry) {
    throw new SelfHostedDdnsError(`Unsupported DDNS provider "${provider}".`);
  }

  const publicIp = options.publicIp || (options.resolvePublicIp === false
    ? null
    : (await resolvePublicIpv4({
      fetchImpl: options.fetchImpl,
      timeoutMs: options.publicIpTimeoutMs,
      signal: options.signal
    })).ip);

  return providerEntry.createUpdater(options).sync({
    ...options,
    publicIp
  });
}
