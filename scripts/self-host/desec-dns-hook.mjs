#!/usr/bin/env node
import dns from 'node:dns/promises';
import { pathToFileURL } from 'node:url';
import { readDdnsTokenFile } from '../../mediasoupServer/lib/selfHosted/ddnsSecret.js';

const DESEC_API_BASE = 'https://desec.io/api/v1';
const DEFAULT_PROPAGATION_TIMEOUT_MS = 120_000;
const DEFAULT_PROPAGATION_INTERVAL_MS = 5_000;
const DEFAULT_NS_HOSTNAMES = ['ns1.desec.io', 'ns2.desec.org'];
const DEFAULT_TTL_SECONDS = 3600;

function trimString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeHostname(value, fieldName = 'hostname') {
  const hostname = trimString(value)
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/u, '')
    .replace(/\.$/u, '')
    .toLowerCase();

  if (!hostname) {
    throw new Error(`${fieldName} is required.`);
  }
  return hostname;
}

export function resolveDesecToken(env = process.env) {
  const token = trimString(env.DESEC_TOKEN);
  if (token) {
    return token;
  }

  const tokenFile = trimString(env.DESEC_TOKEN_FILE);
  if (tokenFile) {
    return readDdnsTokenFile(tokenFile, {
      throwOnFileError: true
    });
  }

  throw new Error('DESEC_TOKEN or DESEC_TOKEN_FILE is required for deSEC DNS-01.');
}

function parsePositiveInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseCommand(argv = process.argv.slice(2), env = process.env) {
  const [action, identifierArg, recordNameArg, tokenArg] = argv;

  if (action === 'create' || action === 'delete') {
    return {
      action,
      identifier: identifierArg,
      recordName: recordNameArg,
      tokenValue: tokenArg
    };
  }

  if (action === 'certbot-auth') {
    return {
      action: 'create',
      identifier: env.CERTBOT_DOMAIN,
      recordName: `_acme-challenge.${env.CERTBOT_DOMAIN || ''}`,
      tokenValue: env.CERTBOT_VALIDATION
    };
  }

  if (action === 'certbot-cleanup') {
    return {
      action: 'delete',
      identifier: env.CERTBOT_DOMAIN,
      recordName: `_acme-challenge.${env.CERTBOT_DOMAIN || ''}`,
      tokenValue: env.CERTBOT_VALIDATION
    };
  }

  throw new Error('Usage: desec-dns-hook.mjs create|delete <identifier> <recordName> <token> | certbot-auth | certbot-cleanup');
}

async function readJsonResponse(response) {
  const text = await response.text();
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function desecRequest({ path, method = 'GET', token, body = null }) {
  if (typeof fetch !== 'function') {
    throw new Error('fetch is required for deSEC DNS-01 updates.');
  }

  const headers = {
    accept: 'application/json',
    authorization: `Token ${token}`
  };
  if (body !== null) {
    headers['content-type'] = 'application/json';
  }

  const response = await fetch(`${DESEC_API_BASE}${path}`, {
    method,
    headers,
    body: body === null ? null : JSON.stringify(body)
  });
  const payload = await readJsonResponse(response);

  if (!response.ok) {
    const details = typeof payload === 'string' ? payload : JSON.stringify(payload);
    throw new Error(`deSEC API ${method} ${path} failed with HTTP ${response.status}: ${details}`);
  }

  return payload;
}

async function findResponsibleDomain(recordName, token, env = process.env) {
  const configuredDomain = trimString(env.DESEC_DOMAIN);
  if (configuredDomain) {
    const domain = normalizeHostname(configuredDomain, 'DESEC_DOMAIN');
    if (recordName === domain || recordName.endsWith(`.${domain}`)) {
      return domain;
    }
  }

  const qname = encodeURIComponent(recordName);
  const domains = await desecRequest({
    path: `/domains/?owns_qname=${qname}`,
    token
  });
  if (!Array.isArray(domains) || domains.length === 0) {
    throw new Error(`deSEC has no responsible domain for ${recordName}.`);
  }

  return normalizeHostname(domains[0].name, 'responsible domain');
}

function deriveSubname(recordName, domain) {
  if (recordName === domain) {
    return '';
  }

  const suffix = `.${domain}`;
  if (!recordName.endsWith(suffix)) {
    throw new Error(`${recordName} is not inside deSEC domain ${domain}.`);
  }

  return recordName.slice(0, -suffix.length);
}

function rrsetPath(domain, subname, type) {
  const endpointSubname = subname === '' ? '@' : subname;
  return `/domains/${encodeURIComponent(domain)}/rrsets/${encodeURIComponent(endpointSubname)}/${encodeURIComponent(type)}/`;
}

function quoteTxtRecord(value) {
  return `"${String(value).replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')}"`;
}

async function upsertTxtRecord({ recordName, token, tokenValue, env }) {
  const domain = await findResponsibleDomain(recordName, token, env);
  const subname = deriveSubname(recordName, domain);
  await desecRequest({
    path: `/domains/${encodeURIComponent(domain)}/rrsets/`,
    method: 'PUT',
    token,
    body: [{
      subname,
      type: 'TXT',
      ttl: parsePositiveInteger(env.DESEC_TTL_SECONDS, DEFAULT_TTL_SECONDS),
      records: [quoteTxtRecord(tokenValue)]
    }]
  });
  return {
    domain
  };
}

async function deleteTxtRecord({ recordName, token, env }) {
  const domain = await findResponsibleDomain(recordName, token, env);
  const subname = deriveSubname(recordName, domain);
  await desecRequest({
    path: rrsetPath(domain, subname, 'TXT'),
    method: 'DELETE',
    token
  });
}

function flattenTxtRecords(records = []) {
  return records.flatMap((entry) => Array.isArray(entry) ? entry : [entry]).map((value) => String(value));
}

async function resolveAuthoritativeServers(domain) {
  let hostnames = [];
  try {
    hostnames = await dns.resolveNs(domain);
  } catch {
    hostnames = DEFAULT_NS_HOSTNAMES;
  }
  if (hostnames.length === 0) {
    hostnames = DEFAULT_NS_HOSTNAMES;
  }

  const addresses = [];
  for (const hostname of hostnames) {
    try {
      addresses.push(...await dns.resolve4(hostname));
    } catch {
      // IPv4 is optional.
    }
    try {
      addresses.push(...await dns.resolve6(hostname));
    } catch {
      // IPv6 is optional.
    }
  }

  return Array.from(new Set(addresses));
}

async function authoritativeTxtValues(recordName, server) {
  const resolver = new dns.Resolver();
  resolver.setServers([server]);
  return flattenTxtRecords(await resolver.resolveTxt(recordName));
}

async function waitForTxtRecord({ recordName, domain, expectedValue, timeoutMs, intervalMs }) {
  const servers = await resolveAuthoritativeServers(domain);
  if (servers.length === 0) {
    throw new Error(`Unable to resolve authoritative deSEC nameserver addresses for ${domain}.`);
  }

  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    let visibleCount = 0;
    for (const server of servers) {
      try {
        const values = await authoritativeTxtValues(recordName, server);
        if (values.includes(String(expectedValue))) {
          visibleCount += 1;
        }
      } catch (error) {
        if (!['ENODATA', 'ENOTFOUND', 'SERVFAIL'].includes(String(error?.code || ''))) {
          throw error;
        }
      }
    }

    if (visibleCount === servers.length) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  throw new Error(`Timed out waiting for authoritative deSEC TXT propagation for ${recordName}.`);
}

export async function main() {
  const command = parseCommand();
  const tokenValue = trimString(command.tokenValue);
  if (command.action === 'create' && !tokenValue) {
    throw new Error('ACME token value is required for deSEC DNS-01 create.');
  }

  const recordName = normalizeHostname(command.recordName, 'recordName');
  const token = resolveDesecToken();

  if (command.action === 'create') {
    const result = await upsertTxtRecord({
      recordName,
      token,
      tokenValue,
      env: process.env
    });
    await waitForTxtRecord({
      recordName,
      domain: result.domain,
      expectedValue: tokenValue,
      timeoutMs: parsePositiveInteger(process.env.SELFHOST_DESEC_DNS_PROPAGATION_TIMEOUT_MS, DEFAULT_PROPAGATION_TIMEOUT_MS),
      intervalMs: parsePositiveInteger(process.env.SELFHOST_DESEC_DNS_PROPAGATION_INTERVAL_MS, DEFAULT_PROPAGATION_INTERVAL_MS)
    });
    return;
  }

  await deleteTxtRecord({
    recordName,
    token,
    env: process.env
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
}
