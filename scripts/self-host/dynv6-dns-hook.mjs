#!/usr/bin/env node
import { findDynv6Zone, requestDynv6Json } from '../../mediasoupServer/lib/selfHosted/ddns.js';
import {
  normalizeHookHostname,
  parseHookCommand,
  propagationOptions,
  readHookProviderToken,
  relativeRecordName,
  runHookWhenMain,
  unquoteTxtValue,
  waitForAuthoritativeTxt,
  zoneNameCandidates
} from './dns-hook-common.mjs';

const DYNV6_NAME_SERVERS = Object.freeze(['ns1.dynv6.com', 'ns2.dynv6.com', 'ns3.dynv6.com']);

function zoneLookupOrder(recordName, preferredZone) {
  const candidates = zoneNameCandidates(recordName);
  const preferred = preferredZone ? normalizeHookHostname(preferredZone, 'DDNS_HOSTNAME') : '';
  return preferred && candidates.includes(preferred)
    ? [preferred, ...candidates.filter((candidate) => candidate !== preferred)]
    : candidates;
}

export async function findDynv6ZoneForRecord({ recordName, token, preferredZone = '', fetchImpl = fetch }) {
  for (const zoneName of zoneLookupOrder(recordName, preferredZone)) {
    const zone = await findDynv6Zone(fetchImpl, { zoneName, token });
    if (zone) {
      return { id: String(zone.id), name: normalizeHookHostname(zone.name || zoneName, 'zone name') };
    }
  }
  throw new Error(`dynv6 has no zone for ${recordName} in this account. Check the name matches a zone on dynv6.com and that the token is allowed to use it.`);
}

async function listMatchingTxtRecords({ zone, name, tokenValue, token, fetchImpl }) {
  const { json } = await requestDynv6Json(fetchImpl, {
    path: `/zones/${encodeURIComponent(zone.id)}/records`,
    token
  });
  const records = Array.isArray(json) ? json : [];
  return records.filter((record) => String(record?.type || '').toUpperCase() === 'TXT'
    && String(record?.name ?? '') === name
    && unquoteTxtValue(record?.data) === tokenValue);
}

export async function publishDynv6Txt({ recordName, tokenValue, token, preferredZone = '', fetchImpl = fetch }) {
  const zone = await findDynv6ZoneForRecord({ recordName, token, preferredZone, fetchImpl });
  const name = relativeRecordName(recordName, zone.name);
  const existing = await listMatchingTxtRecords({ zone, name, tokenValue, token, fetchImpl });
  if (existing.length === 0) {
    await requestDynv6Json(fetchImpl, {
      path: `/zones/${encodeURIComponent(zone.id)}/records`,
      method: 'POST',
      token,
      body: { type: 'TXT', name, data: tokenValue }
    });
  }
  return zone;
}

export async function removeDynv6Txt({ recordName, tokenValue, token, preferredZone = '', fetchImpl = fetch }) {
  const zone = await findDynv6ZoneForRecord({ recordName, token, preferredZone, fetchImpl });
  const name = relativeRecordName(recordName, zone.name);
  const matches = await listMatchingTxtRecords({ zone, name, tokenValue, token, fetchImpl });
  for (const record of matches) {
    await requestDynv6Json(fetchImpl, {
      path: `/zones/${encodeURIComponent(zone.id)}/records/${encodeURIComponent(String(record.id))}`,
      method: 'DELETE',
      token,
      notFoundIsAbsent: true
    });
  }
  return matches.length;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const command = parseHookCommand('dynv6-dns-hook.mjs', argv, env);
  const tokenValue = String(command.tokenValue ?? '').trim();
  if (!tokenValue) {
    throw new Error('ACME token value is required for dynv6 DNS-01.');
  }
  const recordName = normalizeHookHostname(command.recordName, 'recordName');
  const token = readHookProviderToken('dynv6', 'dynv6', env);

  if (command.action === 'create') {
    await publishDynv6Txt({ recordName, tokenValue, token, preferredZone: env.DDNS_HOSTNAME });
    await waitForAuthoritativeTxt({
      recordName,
      expectedValue: tokenValue,
      providerLabel: 'dynv6',
      fallbackNameServers: DYNV6_NAME_SERVERS,
      ...propagationOptions('DYNV6', env)
    });
    return;
  }

  await removeDynv6Txt({ recordName, tokenValue, token, preferredZone: env.DDNS_HOSTNAME });
}

runHookWhenMain(import.meta.url, main);
