#!/usr/bin/env node
import { fetchCloudflareJson, resolveCloudflareZoneId } from '../../mediasoupServer/lib/selfHosted/ddns.js';
import {
  normalizeHookHostname,
  parseHookCommand,
  propagationOptions,
  readHookProviderToken,
  runHookWhenMain,
  unquoteTxtValue,
  waitForAuthoritativeTxt
} from './dns-hook-common.mjs';

const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';
const CHALLENGE_TTL_SECONDS = 60;

function cloudflareHeaders(token, withBody = false) {
  return {
    authorization: `Bearer ${token}`,
    accept: 'application/json',
    ...(withBody ? { 'content-type': 'application/json' } : {})
  };
}

function optionalEnv(env, key) {
  return String(env[key] ?? '').trim() || undefined;
}

export async function resolveCloudflareChallengeZone({ recordName, token, env = process.env, fetchImpl = fetch }) {
  try {
    return await resolveCloudflareZoneId(fetchImpl, {
      token,
      zoneId: optionalEnv(env, 'DDNS_ZONE_ID'),
      zoneName: optionalEnv(env, 'DDNS_ZONE_NAME'),
      hostname: recordName
    });
  } catch (error) {
    if (Array.isArray(error?.details?.zoneCandidates)) {
      throw new Error(`Cloudflare zone not found for ${recordName}: the token needs Zone Read on this zone, and the domain must be active on Cloudflare.`, { cause: error });
    }
    throw error;
  }
}

async function listMatchingTxtRecords({ zoneId, recordName, tokenValue, token, fetchImpl }) {
  const url = new URL(`${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(zoneId)}/dns_records`);
  url.searchParams.set('type', 'TXT');
  url.searchParams.set('name', recordName);
  url.searchParams.set('per_page', '100');
  const json = await fetchCloudflareJson(fetchImpl, url.toString(), { method: 'GET', headers: cloudflareHeaders(token) });
  const records = Array.isArray(json.result) ? json.result : [];
  return records.filter((record) => unquoteTxtValue(record?.content) === tokenValue);
}

export async function publishCloudflareTxt({ recordName, tokenValue, token, env = process.env, fetchImpl = fetch }) {
  const zoneId = await resolveCloudflareChallengeZone({ recordName, token, env, fetchImpl });
  const existing = await listMatchingTxtRecords({ zoneId, recordName, tokenValue, token, fetchImpl });
  if (existing.length === 0) {
    await fetchCloudflareJson(fetchImpl, `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(zoneId)}/dns_records`, {
      method: 'POST',
      headers: cloudflareHeaders(token, true),
      body: JSON.stringify({ type: 'TXT', name: recordName, content: tokenValue, ttl: CHALLENGE_TTL_SECONDS })
    });
  }
  return zoneId;
}

export async function removeCloudflareTxt({ recordName, tokenValue, token, env = process.env, fetchImpl = fetch }) {
  const zoneId = await resolveCloudflareChallengeZone({ recordName, token, env, fetchImpl });
  const matches = await listMatchingTxtRecords({ zoneId, recordName, tokenValue, token, fetchImpl });
  for (const record of matches) {
    await fetchCloudflareJson(fetchImpl, `${CLOUDFLARE_API_BASE}/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(String(record.id))}`, {
      method: 'DELETE',
      headers: cloudflareHeaders(token)
    });
  }
  return matches.length;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const command = parseHookCommand('cloudflare-dns-hook.mjs', argv, env);
  const tokenValue = String(command.tokenValue ?? '').trim();
  if (!tokenValue) {
    throw new Error('ACME token value is required for Cloudflare DNS-01.');
  }
  const recordName = normalizeHookHostname(command.recordName, 'recordName');
  const token = readHookProviderToken('cloudflare', 'Cloudflare', env);

  if (command.action === 'create') {
    await publishCloudflareTxt({ recordName, tokenValue, token, env });
    await waitForAuthoritativeTxt({
      recordName,
      expectedValue: tokenValue,
      providerLabel: 'Cloudflare',
      ...propagationOptions('CLOUDFLARE', env)
    });
    return;
  }

  await removeCloudflareTxt({ recordName, tokenValue, token, env });
}

runHookWhenMain(import.meta.url, main);
