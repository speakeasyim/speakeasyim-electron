#!/usr/bin/env node
import dns from 'node:dns/promises';
import { pathToFileURL } from 'node:url';
import { readDdnsTokenFile } from '../../mediasoupServer/lib/selfHosted/ddnsSecret.js';

const DEFAULT_PROPAGATION_TIMEOUT_MS = 120_000;
const DEFAULT_PROPAGATION_INTERVAL_MS = 5_000;
const DEFAULT_RESOLVERS = ['1.1.1.1', '8.8.8.8'];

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

function normalizeDuckDnsHostname(value, fieldName = 'hostname') {
  const hostname = normalizeHostname(value, fieldName);
  if (!hostname.endsWith('.duckdns.org')) {
    throw new Error(`${fieldName} must end with .duckdns.org for DuckDNS DNS-01.`);
  }
  return hostname;
}

export function resolveDdnsToken(env = process.env) {
  const token = trimString(env.DDNS_TOKEN);
  if (token) {
    return token;
  }

  const tokenFile = trimString(env.DDNS_TOKEN_FILE);
  if (tokenFile) {
    return readDdnsTokenFile(tokenFile, {
      throwOnFileError: true
    });
  }

  throw new Error('DDNS_TOKEN or DDNS_TOKEN_FILE is required for DuckDNS DNS-01.');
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

  throw new Error('Usage: duckdns-dns-hook.mjs create|delete <identifier> <recordName> <token> | certbot-auth | certbot-cleanup');
}

function managedDuckDnsHostname(command, env = process.env) {
  const candidates = [
    command.recordName && command.recordName.replace(/^_acme-challenge\./iu, ''),
    command.identifier,
    env.DDNS_HOSTNAME,
    env.DOMAIN
  ];

  for (const candidate of candidates) {
    if (!trimString(candidate)) {
      continue;
    }
    try {
      return normalizeDuckDnsHostname(candidate);
    } catch {
      // Continue through explicit candidates before failing.
    }
  }

  throw new Error('Unable to determine the DuckDNS hostname for DNS-01.');
}

function duckDnsSubdomain(hostname) {
  return normalizeDuckDnsHostname(hostname).slice(0, -'.duckdns.org'.length);
}

function flattenTxtRecords(records = []) {
  return records.flatMap((entry) => Array.isArray(entry) ? entry : [entry]).map((value) => String(value));
}

async function updateDuckDnsTxtRecord({ hostname, token, value, clear }) {
  if (typeof fetch !== 'function') {
    throw new Error('fetch is required for DuckDNS DNS-01 updates.');
  }

  const params = new URLSearchParams({
    domains: duckDnsSubdomain(hostname),
    token,
    txt: clear ? '' : String(value ?? ''),
    verbose: 'true'
  });
  if (clear) {
    params.set('clear', 'true');
  }

  const response = await fetch(`https://www.duckdns.org/update?${params.toString()}`, {
    method: 'GET',
    headers: {
      accept: 'text/plain'
    }
  });
  const responseText = await response.text();
  const firstLine = responseText.trim().split(/\r?\n/u)[0];

  if (!response.ok || firstLine !== 'OK') {
    throw new Error(`DuckDNS TXT update failed: ${firstLine || response.status}`);
  }
}

async function waitForTxtRecord({ recordName, expectedValue, timeoutMs, intervalMs }) {
  const resolver = new dns.Resolver();
  resolver.setServers(DEFAULT_RESOLVERS);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const values = flattenTxtRecords(await resolver.resolveTxt(recordName));
      if (values.includes(String(expectedValue))) {
        return;
      }
    } catch (error) {
      if (!['ENODATA', 'ENOTFOUND', 'SERVFAIL'].includes(String(error?.code || ''))) {
        throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  throw new Error(`Timed out waiting for TXT propagation for ${recordName}.`);
}

export async function main() {
  const command = parseCommand();
  const tokenValue = trimString(command.tokenValue);
  if (command.action === 'create' && !tokenValue) {
    throw new Error('ACME token value is required for DuckDNS DNS-01 create.');
  }

  const hostname = managedDuckDnsHostname(command);
  const recordName = normalizeHostname(command.recordName, 'recordName');
  await updateDuckDnsTxtRecord({
    hostname,
    token: resolveDdnsToken(),
    value: tokenValue,
    clear: command.action === 'delete'
  });

  if (command.action === 'create') {
    await waitForTxtRecord({
      recordName,
      expectedValue: tokenValue,
      timeoutMs: parsePositiveInteger(process.env.SELFHOST_DUCKDNS_DNS_PROPAGATION_TIMEOUT_MS, DEFAULT_PROPAGATION_TIMEOUT_MS),
      intervalMs: parsePositiveInteger(process.env.SELFHOST_DUCKDNS_DNS_PROPAGATION_INTERVAL_MS, DEFAULT_PROPAGATION_INTERVAL_MS)
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
}
