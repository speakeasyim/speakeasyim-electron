#!/usr/bin/env node
import { digitalOceanRecordSet } from '../../mediasoupServer/lib/selfHosted/ddns.js';
import {
  normalizeHookHostname, parseHookCommand, propagationOptions, readHookProviderToken,
  runHookWhenMain, unquoteTxtValue, waitForAuthoritativeTxt
} from './dns-hook-common.mjs';

export async function main(argv = process.argv.slice(2), env = process.env, { apiBaseUrl, waitForTxt = waitForAuthoritativeTxt } = {}) {
  const command = parseHookCommand('digitalocean-dns-hook.mjs', argv, env);
  const recordName = normalizeHookHostname(command.recordName, 'recordName');
  const tokenValue = command.tokenValue?.trim();
  if (!tokenValue) throw new Error('ACME validation value is required for DigitalOcean DNS-01.');
  const token = readHookProviderToken('digitalocean', 'DigitalOcean', env);
  const set = await digitalOceanRecordSet({ domain: recordName, token, apiBaseUrl });
  const matches = set.records.filter(record => record.type === 'TXT' && unquoteTxtValue(record.data) === tokenValue);
  if (command.action === 'create') {
    if (!matches.length) await set.create({ type: 'TXT', data: tokenValue, ttl: 30 });
    await waitForTxt({ recordName, expectedValue: tokenValue, providerLabel: 'DigitalOcean', ...propagationOptions('DIGITALOCEAN', env) });
  } else {
    for (const record of matches) await set.remove(record.id);
  }
}

runHookWhenMain(import.meta.url, main);
