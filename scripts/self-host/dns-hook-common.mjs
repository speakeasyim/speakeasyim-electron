import dns from 'node:dns/promises';
import { pathToFileURL } from 'node:url';
import { resolveDdnsTokenFromEnv } from '../../mediasoupServer/lib/selfHosted/ddnsSecret.js';

export const DEFAULT_PROPAGATION_TIMEOUT_MS = 120_000;
export const DEFAULT_PROPAGATION_INTERVAL_MS = 5_000;
const ABSENT_TXT_CODES = new Set(['ENODATA', 'ENOTFOUND', 'ESERVFAIL']);

function trimString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function normalizeHookHostname(value, fieldName = 'hostname') {
  const hostname = trimString(value)
    .replace(/^https?:\/\//iu, '')
    .replace(/\/.*$/u, '')
    .replace(/\.$/u, '')
    .toLowerCase();
  if (!hostname) {
    throw new Error(`${fieldName} is required.`);
  }
  return hostname;
}

export function parsePositiveInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseHookCommand(hookName, argv = process.argv.slice(2), env = process.env) {
  const [action, identifier, recordName, tokenValue] = argv;
  if (action === 'create' || action === 'delete') {
    return { action, identifier, recordName, tokenValue };
  }
  if (action === 'certbot-auth' || action === 'certbot-cleanup') {
    return {
      action: action === 'certbot-auth' ? 'create' : 'delete',
      identifier: env.CERTBOT_DOMAIN,
      recordName: `_acme-challenge.${env.CERTBOT_DOMAIN || ''}`,
      tokenValue: env.CERTBOT_VALIDATION
    };
  }
  throw new Error(`Usage: ${hookName} create|delete <identifier> <recordName> <token> | certbot-auth | certbot-cleanup`);
}

export function readHookProviderToken(provider, label, env = process.env) {
  const token = resolveDdnsTokenFromEnv(env, { provider, throwOnFileError: true });
  if (!token) {
    throw new Error(`DDNS_TOKEN or DDNS_TOKEN_FILE is required for ${label} DNS-01.`);
  }
  return token;
}

export function zoneNameCandidates(recordName) {
  const labels = normalizeHookHostname(recordName, 'recordName').split('.');
  const candidates = [];
  for (let index = 0; index <= labels.length - 2; index += 1) {
    candidates.push(labels.slice(index).join('.'));
  }
  return candidates;
}

export function relativeRecordName(recordName, zoneName) {
  const record = normalizeHookHostname(recordName, 'recordName');
  const zone = normalizeHookHostname(zoneName, 'zoneName');
  if (record === zone) {
    return '';
  }
  if (!record.endsWith(`.${zone}`)) {
    throw new Error(`${record} is not inside zone ${zone}.`);
  }
  return record.slice(0, -(zone.length + 1));
}

export function unquoteTxtValue(value) {
  const text = String(value ?? '');
  return text.length >= 2 && text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text;
}

async function resolveOptionalAddresses(resolver, hostname) {
  const lookups = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
  return lookups.flatMap((lookup) => lookup.status === 'fulfilled' ? lookup.value : []);
}

export async function resolveAuthoritativeNameServers(recordName, fallbackNameServers = [], resolver = dns) {
  let nameServers = [];
  for (const candidate of zoneNameCandidates(recordName)) {
    try {
      nameServers = await resolver.resolveNs(candidate);
    } catch (error) {
      if (!ABSENT_TXT_CODES.has(String(error?.code || ''))) {
        throw error;
      }
    }
    if (nameServers.length > 0) {
      break;
    }
  }
  if (nameServers.length === 0) {
    nameServers = fallbackNameServers;
  }
  const resolved = [];
  for (const nameServer of nameServers) {
    const addresses = Array.from(new Set(await resolveOptionalAddresses(resolver, nameServer)));
    if (addresses.length > 0) {
      resolved.push({ nameServer, addresses });
    }
  }
  return resolved;
}

async function txtValuesAt(address, recordName, createResolver) {
  const resolver = createResolver();
  resolver.setServers([address]);
  try {
    return (await resolver.resolveTxt(recordName)).map((chunks) => chunks.join(''));
  } catch (error) {
    if (ABSENT_TXT_CODES.has(String(error?.code || ''))) {
      return [];
    }
    throw error;
  }
}

async function txtValuesAtNameServer({ nameServer, addresses }, recordName, providerLabel, createResolver) {
  const failures = [];
  for (const address of addresses) {
    try {
      return await txtValuesAt(address, recordName, createResolver);
    } catch (error) {
      failures.push(`${address} ${String(error?.code || error?.message || error)}`);
    }
  }
  throw new Error(`Could not query the authoritative ${providerLabel} name server ${nameServer} for ${recordName}: ${failures.join(', ')}.`);
}

export async function waitForAuthoritativeTxt({
  recordName,
  expectedValue,
  providerLabel,
  fallbackNameServers = [],
  timeoutMs = DEFAULT_PROPAGATION_TIMEOUT_MS,
  intervalMs = DEFAULT_PROPAGATION_INTERVAL_MS,
  resolver = dns,
  createResolver = () => new dns.Resolver()
}) {
  const nameServers = await resolveAuthoritativeNameServers(recordName, fallbackNameServers, resolver);
  if (nameServers.length === 0) {
    throw new Error(`Unable to resolve the authoritative ${providerLabel} name servers for ${recordName}.`);
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const visible = await Promise.all(nameServers.map((nameServer) => txtValuesAtNameServer(nameServer, recordName, providerLabel, createResolver)));
    if (visible.every((values) => values.includes(String(expectedValue)))) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for authoritative ${providerLabel} TXT propagation for ${recordName}.`);
}

export function propagationOptions(envPrefix, env = process.env) {
  return {
    timeoutMs: parsePositiveInteger(env[`SELFHOST_${envPrefix}_DNS_PROPAGATION_TIMEOUT_MS`], DEFAULT_PROPAGATION_TIMEOUT_MS),
    intervalMs: parsePositiveInteger(env[`SELFHOST_${envPrefix}_DNS_PROPAGATION_INTERVAL_MS`], DEFAULT_PROPAGATION_INTERVAL_MS)
  };
}

export function runHookWhenMain(importMetaUrl, main) {
  if (process.argv[1] && importMetaUrl === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
      console.error(error?.message || error);
      process.exit(1);
    });
  }
}
