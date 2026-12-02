#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { parseScreenShareMaxBitrateBps } from '../../mediasoupServer/lib/socketHandlers/media/screenShareBitrateCapPolicy.js';
import readline from 'node:readline/promises';
import {
  SELF_HOST_CONTRACT,
  assertExistingFile,
  canonicalPaths,
  ensureDir,
  optionalValue,
  parseKeyValueArgs,
  renderSysctlTuning,
  requireValue,
  writeEnv,
  writeJson
} from './self-host-contract.mjs';
import { createCheckHostProbeClient } from '../../mediasoupServer/lib/selfHosted/checkHostProbe.js';
import { createReachabilityVerifier } from '../../mediasoupServer/lib/selfHosted/reachabilityVerifier.js';
import {
  resolveSelfHostedLocalNetworkContext,
  createSelfHostedRouterMappingRuntime,
  runLiveSelfHostedRouterMapping
} from '../../mediasoupServer/lib/selfHosted/routerMappingRuntime.js';
import { resolveMediasoupWorkerCount } from '../../mediasoupServer/lib/mediasoupPortPlan.js';
import {
  SELF_HOST_PORT_ROLE_ID,
  getRequiredSelfHostedPortRoles
} from '../../mediasoupServer/lib/selfHosted/portRoles.js';
import {
  generateBetterAuthSecret,
  requireSecureBetterAuthSecret
} from '../../mediasoupServer/lib/deploymentSecrets.js';
import { selfHostSavedStateInvalid } from '../../mediasoupServer/lib/selfHostedBootstrap.js';
import { getSelfHostedRuntimePaths } from '../../mediasoupServer/lib/selfHostedRuntimePaths.js';
import { writeSecretFile } from '../../mediasoupServer/lib/selfHosted/secretFileAcl.js';
import { getSelfHostDdnsProvider, syncDigitalOceanDnsRecord } from '../../mediasoupServer/lib/selfHosted/ddns.js';
import {
  TLS_RENEWAL_WINDOW_MS,
  readTlsCertificateNotAfter
} from '../../mediasoupServer/lib/selfHosted/tlsCertificateValidity.js';

const MIN_PORT = 1;
const MAX_PORT = 65535;
const DESEC_API_BASE = 'https://desec.io/api/v1';
const DESEC_DYNDNS_URL = 'https://update.dedyn.io/';
const DUCKDNS_UPDATE_URL = 'https://www.duckdns.org/update';
const DNS_PROOF_TIMEOUT_MS = 120_000;
const DNS_PROOF_INTERVAL_MS = 5_000;
const lifecycleAbort = new AbortController();
const DESEC_FALLBACK_NS_HOSTNAMES = Object.freeze(['ns1.desec.io', 'ns2.desec.org']);
const PUBLIC_IPV4_SOURCES = Object.freeze([
  {
    name: 'api.ipify.org',
    url: 'https://api.ipify.org?format=json',
    parse: (payload) => JSON.parse(payload).ip
  },
  {
    name: 'checkip.amazonaws.com',
    url: 'https://checkip.amazonaws.com/',
    parse: (payload) => payload.trim()
  }
]);
const IPV4_PATTERN = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/u;

function parseMode(value) {
  if (!['guided', 'advanced', 'cloud'].includes(value)) {
    throw new Error('--mode must be guided, advanced or cloud');
  }
  return value;
}

function parseTlsChallengeType(value, option = '--tls-challenge-type') {
  if (value !== 'dns-01' && value !== 'http-01') {
    throw new Error(`${option} must be dns-01 or http-01`);
  }
  return value;
}

function parsePort(value, label) {
  const port = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    throw new Error(`${label} must be an integer between ${MIN_PORT} and ${MAX_PORT}`);
  }
  return port;
}

function explicitPort(parsed, key) {
  const value = optionalValue(parsed, key, null);
  return value === null || value === '' ? null : parsePort(value, `--${key}`);
}

async function tcpPortAvailable(port) {
  return await new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, '0.0.0.0');
  });
}

async function udpPortAvailable(port) {
  return await new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', () => {
      socket.close();
      resolve(false);
    });
    socket.once('listening', () => {
      socket.close();
      resolve(true);
    });
    socket.bind(port, '0.0.0.0');
  });
}

async function selectTcpPort({ explicit, candidates, label }) {
  if (explicit !== null) {
    if (!(await tcpPortAvailable(explicit))) {
      throw new Error(`BLOCKER: ${label} ${explicit} is already in use on this host.`);
    }
    return explicit;
  }

  for (const candidate of candidates) {
    if (await tcpPortAvailable(candidate)) {
      return candidate;
    }
  }

  throw new Error(`BLOCKER: no available ${label} found in candidates: ${candidates.join(', ')}`);
}

async function selectMediaPort(explicit, workerCount) {
  const candidates = explicit === null
    ? SELF_HOST_CONTRACT.portPreferences.mediaCandidates
    : [explicit];

  for (const candidate of candidates) {
    const endPort = candidate + workerCount - 1;
    if (endPort > MAX_PORT) {
      continue;
    }
    const ports = Array.from({ length: workerCount }, (_, index) => candidate + index);
    const availability = await Promise.all(ports.flatMap((port) => [
      tcpPortAvailable(port),
      udpPortAvailable(port)
    ]));
    if (availability.every(Boolean)) {
      return candidate;
    }
  }

  throw new Error(`BLOCKER: no available mediasoup TCP/UDP port found in candidates: ${candidates.join(', ')}`);
}

function candidatePorts(explicit, candidates) {
  return explicit === null ? [...candidates] : [explicit];
}

function httpsOrigin(domain, publicHttpsPort) {
  return publicHttpsPort === 443 ? `https://${domain}` : `https://${domain}:${publicHttpsPort}`;
}

function normalizeDomain(value) {
  return String(value)
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/u, '')
    .replace(/:\d+$/u, '')
    .toLowerCase();
}

function parseDdnsProvider(value) {
  if (value !== 'duckdns' && value !== 'desec') {
    throw new Error('--ddns-provider must be duckdns or desec in guided mode; use advanced mode for dynv6 or Cloudflare.');
  }
  return value;
}

function inferDdnsProvider(parsed, envValues) {
  const explicitProvider = optionalValue(parsed, 'ddns-provider', null);
  if (explicitProvider !== null && explicitProvider !== '') {
    return parseDdnsProvider(explicitProvider);
  }

  if (envValues.has('DDNS_PROVIDER')) return parseDdnsProvider(envValues.get('DDNS_PROVIDER'));

  if (envValues.has('DESEC_TOKEN') && envValues.has('DESEC_DOMAIN')) {
    return 'desec';
  }

  return 'duckdns';
}

function domainEnvKeysForProvider(provider) {
  if (provider === 'desec') {
    return ['DESEC_DOMAIN', 'DOMAIN'];
  }

  return ['DOMAIN'];
}

function emailEnvKeysForProvider(provider) {
  if (provider === 'desec') {
    return ['DESEC_EMAIL', 'ACME_EMAIL', 'CERTBOT_EMAIL', 'EMAIL', 'SMTP_USER', 'ADMIN_USER'];
  }

  return ['ACME_EMAIL', 'CERTBOT_EMAIL', 'EMAIL', 'SMTP_USER', 'ADMIN_USER'];
}

function tokenEnvKeysForProvider(provider) {
  if (provider === 'desec') {
    return ['DESEC_TOKEN'];
  }

  if (provider === 'duckdns') {
    return ['DDNS_TOKEN'];
  }

  return [];
}

function tokenEnvNameForProvider(provider) {
  if (provider === 'desec') {
    return 'DESEC_TOKEN';
  }

  if (provider === 'duckdns') {
    return 'DDNS_TOKEN';
  }

  return null;
}

function dnsHookPathForProvider(provider, paths) {
  return Object.hasOwn(paths.dnsHookPaths, provider) ? paths.dnsHookPaths[provider] : null;
}

function dnsHookFileForProvider(provider) {
  const dnsHook = getSelfHostDdnsProvider(provider)?.dnsHook;
  return dnsHook ? `${dnsHook}.mjs` : null;
}

function containerDnsHookPathForProvider(provider, containerToolRoot) {
  const hookFile = dnsHookFileForProvider(provider);
  return hookFile === null ? null : path.posix.join(containerToolRoot, 'scripts', 'self-host', hookFile);
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function parseEnvText(text, allowedKeys) {
  const values = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) {
      if (allowedKeys && line.trim() && !line.trimStart().startsWith('#')) throw new Error('Cloud config requires one KEY=value per line');
      continue;
    }
    const [, key, rawValue] = match;
    if (allowedKeys && (!allowedKeys.includes(key) || values.has(key))) throw new Error(`Unexpected or repeated cloud environment key: ${key}`);
    values.set(key, unquoteEnvValue(rawValue));
  }
  return values;
}

function unquoteEnvValue(rawValue) {
  const trimmed = rawValue.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

async function readSavedFile(filePath) {
  try { return await fs.readFile(filePath, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function readSavedJsonState(filePath) {
  const text = await readSavedFile(filePath);
  if (text === null) return null;
  let parsed;
  try { parsed = JSON.parse(text); } catch (error) { throw selfHostSavedStateInvalid(filePath, error.message); }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw selfHostSavedStateInvalid(filePath, 'not a JSON object');
  return parsed;
}

function parseSavedEnvEntries(text) {
  const entries = [];
  for (const raw of text.split(/\r?\n/u)) {
    const match = raw.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/u);
    if (match) entries.push({ key: match[1], value: unquoteEnvValue(match[2]), raw });
  }
  return entries;
}

async function readSavedLinuxInstall({ installRoot, parsed }) {
  const envPath = path.join(installRoot, 'config', SELF_HOST_CONTRACT.stateFiles.env);
  const explicitDataRoot = optionalValue(parsed, 'data-root', null);
  const envText = await readSavedFile(envPath);
  if (envText === null || envText.length === 0) {
    const markerRoot = path.resolve(explicitDataRoot ?? SELF_HOST_CONTRACT.dataRoot);
    const markerPath = path.join(markerRoot, 'config', 'instance-identity.json');
    if (await pathExists(markerPath)) {
      throw selfHostSavedStateInvalid(envPath, `server.env is missing or empty but ${markerPath} shows this server has already run; restore server.env from your backup before running setup again`);
    }
    return null;
  }
  const entries = parseSavedEnvEntries(envText);
  const values = new Map(entries.map(({ key, value }) => [key, value]));
  const savedHome = values.get('SPEAKEASY_HOME');
  const dataRoot = path.resolve(savedHome ?? explicitDataRoot ?? SELF_HOST_CONTRACT.dataRoot);
  if (explicitDataRoot !== null && path.resolve(explicitDataRoot) !== dataRoot) {
    throw selfHostSavedStateInvalid(envPath, `this server keeps its data in ${dataRoot}; setup does not move the data root`);
  }
  const bootstrapStatePath = path.join(dataRoot, SELF_HOST_CONTRACT.stateFiles.bootstrap);
  const bootstrapState = await readSavedJsonState(bootstrapStatePath);
  if (bootstrapState === null) throw selfHostSavedStateInvalid(bootstrapStatePath, `missing while ${envPath} exists; pass the --data-root this server was installed with`);
  if (!values.get('BETTER_AUTH_SECRET') && !values.get('BETTER_AUTH_SECRETS')) throw selfHostSavedStateInvalid(envPath, 'BETTER_AUTH_SECRET is missing or empty');
  try {
    requireSecureBetterAuthSecret(Object.fromEntries(values));
  } catch (error) {
    throw selfHostSavedStateInvalid(envPath, error.message);
  }
  if (!['guided', 'advanced', 'cloud'].includes(bootstrapState.mode)) throw selfHostSavedStateInvalid(bootstrapStatePath, 'mode is invalid');
  if (values.get('DDNS_MODE') === 'managed-provider') {
    const tokenKey = tokenEnvNameForProvider(values.get('DDNS_PROVIDER'));
    if (tokenKey !== null && !values.get(tokenKey)) throw selfHostSavedStateInvalid(envPath, `${tokenKey} is missing or empty`);
  }
  return { envPath, entries, values, dataRoot, bootstrapState, bootstrapStatePath,
    portState: await readSavedJsonState(path.join(dataRoot, SELF_HOST_CONTRACT.stateFiles.port)) };
}
function resolveGuidedBetterAuthSecret(envFileValues, saved) {
  if (saved === null) {
    const configured = envFileValues.get('BETTER_AUTH_SECRET');
    return { value: requireSecureBetterAuthSecret({ BETTER_AUTH_SECRET: configured || generateBetterAuthSecret(), BETTER_AUTH_SECRETS: envFileValues.get('BETTER_AUTH_SECRETS') ?? process.env.BETTER_AUTH_SECRETS }), source: configured ? 'configured' : 'generated' };
  }
  const supplied = envFileValues.get('BETTER_AUTH_SECRET');
  if (supplied && supplied !== saved.values.get('BETTER_AUTH_SECRET')) {
    throw Object.assign(new Error(`--env-file sets a different BETTER_AUTH_SECRET than ${saved.envPath}; changing it signs everyone out and breaks two-factor sign-in. Rotate by editing BETTER_AUTH_SECRETS in server.env instead.`), { code: 'SELF_HOST_AUTH_SECRET_CHANGE_REFUSED' });
  }
  return { value: requireSecureBetterAuthSecret({ BETTER_AUTH_SECRET: saved.values.get('BETTER_AUTH_SECRET'), BETTER_AUTH_SECRETS: saved.values.get('BETTER_AUTH_SECRETS') }), source: 'saved' };
}
function advancedBetterAuthSecretDefault(saved) {
  return saved === null ? generateBetterAuthSecret() : saved.values.get('BETTER_AUTH_SECRET');
}

function assertSavedSecret(saved, secret) {
  if (saved !== null && secret !== saved.values.get('BETTER_AUTH_SECRET')) {
    throw Object.assign(new Error(`Changing BETTER_AUTH_SECRET in ${saved.envPath} signs everyone out and breaks two-factor sign-in; rotate BETTER_AUTH_SECRETS instead`), { code: 'SELF_HOST_AUTH_SECRET_CHANGE_REFUSED' });
  }
}

async function readOptionalEnvFile(parsed, allowedKeys) {
  const configuredPath = optionalValue(parsed, 'env-file', null);
  const values = new Map();

  if (configuredPath === null || configuredPath === '') {
    return {
      paths: [],
      values
    };
  }

  const stat = await fs.stat(configuredPath).catch((error) => {
    if (error.code === 'ENOENT') {
      throw new Error(`--env-file does not exist: ${configuredPath}`);
    }
    throw error;
  });
  if (!stat.isFile()) {
    throw new Error(`--env-file must be a file: ${configuredPath}`);
  }
  const fileValues = parseEnvText(await fs.readFile(configuredPath, 'utf8'), allowedKeys);
  for (const [key, value] of fileValues.entries()) {
    values.set(key, value);
  }

  return {
    paths: [configuredPath],
    values
  };
}

function requireConfigValue(parsed, envValues, key, envKeys) {
  const argValue = optionalValue(parsed, key, null);
  if (argValue !== null && argValue !== '') {
    return argValue;
  }
  for (const envKey of envKeys) {
    const envValue = envValues.get(envKey);
    if (typeof envValue === 'string' && envValue.length > 0) {
      return envValue;
    }
  }
  throw new Error(`--${key}=... is required or ${envKeys.join('/')} must be set in --env-file`);
}

async function promptForConfigValue(label) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return null;
  }
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
  try {
    const answer = await rl.question(`${label}: `);
    const trimmed = answer.trim();
    return trimmed.length > 0 ? trimmed : null;
  } finally {
    rl.close();
  }
}

async function promptForConfigChoice(label, choices, defaultChoice) {
  const normalizedChoices = new Set(choices);
  while (true) {
    const answer = await promptForConfigValue(`${label} [${choices.join('/')}] default ${defaultChoice}`);
    const choice = answer === null ? defaultChoice : answer.toLowerCase();
    if (normalizedChoices.has(choice)) {
      return choice;
    }
    console.error(`Expected one of: ${choices.join(', ')}`);
  }
}

async function promptForConfigBoolean(label, defaultValue) {
  const defaultChoice = defaultValue ? 'yes' : 'no';
  const promptSuffix = defaultValue ? '[Y/n]' : '[y/N]';
  while (true) {
    const answer = await promptForConfigValue(`${label} ${promptSuffix} default ${defaultChoice}`);
    if (answer === null) {
      return defaultValue;
    }
    const normalized = answer.toLowerCase();
    if (normalized === 'yes' || normalized === 'y') {
      return true;
    }
    if (normalized === 'no' || normalized === 'n') {
      return false;
    }
    console.error('Expected yes or no.');
  }
}

async function promptForConfigInteger(label, defaultValue) {
  while (true) {
    const answer = await promptForConfigValue(`${label} [${defaultValue}]`);
    if (answer === null) {
      return defaultValue;
    }
    const parsed = Number.parseInt(answer, 10);
    if (Number.isInteger(parsed) && parsed >= MIN_PORT && parsed <= MAX_PORT) {
      return parsed;
    }
    console.error(`${label} must be an integer from ${MIN_PORT} to ${MAX_PORT}.`);
  }
}

async function waitForEnter(label) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return;
  }
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
  try {
    await rl.question(label);
  } finally {
    rl.close();
  }
}

async function requireConfigValueInteractive(parsed, envValues, key, envKeys, promptLabel) {
  try {
    return requireConfigValue(parsed, envValues, key, envKeys);
  } catch (error) {
    const promptedValue = await promptForConfigValue(promptLabel);
    if (promptedValue !== null) {
      return promptedValue;
    }
    throw error;
  }
}

function optionalConfigValue(parsed, envValues, key, envKeys, defaultValue = null) {
  const argValue = optionalValue(parsed, key, null);
  if (argValue !== null && argValue !== '') {
    return argValue;
  }
  for (const envKey of envKeys) {
    const envValue = envValues.get(envKey);
    if (typeof envValue === 'string' && envValue.length > 0) {
      return envValue;
    }
  }
  return defaultValue;
}

async function optionalConfigValueInteractive(parsed, envValues, key, envKeys, promptLabel, defaultValue = null) {
  const value = optionalConfigValue(parsed, envValues, key, envKeys, null);
  if (value !== null && value !== '') {
    return value;
  }
  const promptedValue = await promptForConfigValue(promptLabel);
  return promptedValue === null ? defaultValue : promptedValue;
}

function optionalPublicIp(parsed, envValues) {
  const value = optionalConfigValue(parsed, envValues, 'public-ip', ['PUBLIC_IPV4', 'SELFHOST_PUBLIC_IPV4']);
  if (value === null || value === '') {
    return null;
  }
  if (!IPV4_PATTERN.test(value)) {
    throw new Error('--public-ip must be an IPv4 address when provided.');
  }
  return value;
}


async function buildGuidedConfig(parsed, paths, saved) {
  const envFile = await readOptionalEnvFile(parsed);
  const suppliedEnvValues = envFile.values;
  envFile.values = new Map([...(saved?.values ?? []), ...suppliedEnvValues]);
  const ddnsProvider = inferDdnsProvider(parsed, envFile.values);
  const domain = normalizeDomain(
    await requireConfigValueInteractive(
      parsed,
      envFile.values,
      'domain',
      domainEnvKeysForProvider(ddnsProvider),
      'Public domain for this Speakeasy server'
    )
  );
  const email = await requireConfigValueInteractive(
    parsed,
    envFile.values,
    'email',
    emailEnvKeysForProvider(ddnsProvider),
    'ACME/admin email address'
  );
  const ddnsToken = await optionalConfigValueInteractive(
    parsed,
    envFile.values,
    'ddns-token',
    tokenEnvKeysForProvider(ddnsProvider),
    `${ddnsProvider} DDNS token`
  );
  const ddnsTokenEnvName = tokenEnvNameForProvider(ddnsProvider);
  const resolvedSecret = resolveGuidedBetterAuthSecret(suppliedEnvValues, saved);
  const betterAuthSecret = resolvedSecret.value;
  const configuredPublicIpv4 = optionalPublicIp(parsed, envFile.values);
  const savedPort = (key) => saved?.values.get(key) ? parsePort(saved.values.get(key), key) : null;
  const explicitLocalHttpsPort = explicitPort(parsed, 'https-port') ?? savedPort('FASTIFY_LISTEN_PORT');
  const explicitPublicHttpsPort = explicitPort(parsed, 'public-https-port') ?? savedPort('SELFHOST_PUBLIC_HTTPS_PORT');
  const explicitMediaPort = explicitPort(parsed, 'webrtc-port') ?? savedPort('MEDIASOUP_WEBRTC_PORT');
  const localHttpsPort = explicitLocalHttpsPort !== null && explicitLocalHttpsPort === savedPort('FASTIFY_LISTEN_PORT') ? explicitLocalHttpsPort : await selectTcpPort({
    explicit: explicitLocalHttpsPort,
    candidates: SELF_HOST_CONTRACT.portPreferences.localHttpsCandidates,
    label: 'local HTTPS port'
  });
  const publicHttpsPort = explicitPublicHttpsPort ?? localHttpsPort;
  const mediasoupWorkerCount = resolveMediasoupWorkerCount(Object.fromEntries(envFile.values));
  const mediaPort = explicitMediaPort !== null && explicitMediaPort === savedPort('MEDIASOUP_WEBRTC_PORT') ? explicitMediaPort : await selectMediaPort(explicitMediaPort, mediasoupWorkerCount);
  const tlsChallengeType = parseTlsChallengeType(optionalValue(parsed, 'tls-challenge-type', envFile.values.get('SELFHOST_TLS_CHALLENGE_TYPE') ?? 'dns-01'));
  const explicitHttpPort = explicitPort(parsed, 'http-challenge-port') ?? savedPort('SELFHOST_HTTP_CHALLENGE_PORT');
  const acmeHttpChallengePort = explicitHttpPort !== null && explicitHttpPort === savedPort('SELFHOST_HTTP_CHALLENGE_PORT') ? explicitHttpPort : await selectTcpPort({
    explicit: explicitHttpPort,
    candidates: SELF_HOST_CONTRACT.portPreferences.httpChallengeCandidates,
    label: 'ACME HTTP challenge port'
  });
  const certPath = optionalValue(
    parsed,
    'cert-path',
    path.join(paths.certRoot, 'live', domain, 'fullchain.pem')
  );
  const keyPath = optionalValue(
    parsed,
    'key-path',
    path.join(paths.certRoot, 'live', domain, 'privkey.pem')
  );
  const publicOrigin = httpsOrigin(domain, publicHttpsPort);
  const runtimePaths = getSelfHostedRuntimePaths({
    env: { SPEAKEASY_SELF_HOST: 'true', SPEAKEASY_HOME: paths.dataRoot },
    platform: 'linux'
  });
  const env = {
    SPEAKEASY_SELF_HOST: 'true',
    SPEAKEASY_HOME: paths.dataRoot,
    NODE_ENV: 'production',
    ENVIRONMENT: 'Production',
    DOMAIN: domain,
    BETTER_AUTH_SECRET: betterAuthSecret,
    BETTER_AUTH_URL: publicOrigin,
    CLIENT_ORIGIN: publicOrigin,
    EMAIL_FROM: `"Speakeasy.im" <noreply@${domain}>`,
    ADMIN_USER: email,
    ADMIN_CREDENTIALS_FILE: path.join(paths.dataRoot, 'first-admin.txt'),
    REQUIRE_EMAIL_VERIFICATION: 'false',
    FASTIFY_LISTEN_PORT: localHttpsPort,
    SELFHOST_PUBLIC_HTTPS_PORT: publicHttpsPort,
    SELFHOST_TLS_CHALLENGE_TYPE: tlsChallengeType,
    SELFHOST_INCLUDE_ACME_HTTP_ROLE: tlsChallengeType === 'http-01' ? 'true' : 'false',
    SELFHOST_AUTO_MAP_PORTS: 'true',
    CERTBOT_EMAIL: email,
    DDNS_MODE: 'managed-provider',
    DDNS_PROVIDER: ddnsProvider,
    DDNS_HOSTNAME: domain,
    USE_INTERNAL_TLS: 'true',
    HEALTHCHECK_SCHEME: 'https',
    HTTPS_CERT_FULLCHAIN: runtimePaths.tlsCertPath,
    HTTPS_CERT_PRIVKEY: runtimePaths.tlsKeyPath,
    DB_TYPE: 'sqlite',
    SQLITE_PATH: paths.sqlitePath,
    MEDIASOUP_LISTEN_IP: '0.0.0.0',
    MEDIASOUP_ANNOUNCED_IP: domain,
    MEDIASOUP_WEBRTC_PORT: mediaPort,
    MEDIASOUP_NUM_WORKERS: mediasoupWorkerCount
  };

  if (tlsChallengeType === 'http-01') {
    env.SELFHOST_HTTP_CHALLENGE_PORT = acmeHttpChallengePort;
  }

  if (ddnsTokenEnvName !== null && ddnsToken !== null) {
    env[ddnsTokenEnvName] = ddnsToken;
  }

  if (ddnsProvider === 'desec') {
    env.DESEC_DOMAIN = domain;
  }

  return {
    mode: 'guided',
    domain,
    email,
    ddnsProvider,
    ddnsCredentialConfigured: ddnsTokenEnvName !== null && ddnsToken !== null,
    ddnsToken,
    ddnsTokenEnvName,
    betterAuthSecretSource: resolvedSecret.source,
    configuredPublicIpv4,
    manualForwardConfirmed: parsed.flags.has('att-manual-forward-confirmed'),
    envFilePaths: envFile.paths,
    publicOrigin,
    localHttpsPort,
    publicHttpsPort,
    mediaPort,
    candidates: {
      localHttpsPorts: candidatePorts(saved === null ? explicitLocalHttpsPort : localHttpsPort, SELF_HOST_CONTRACT.portPreferences.localHttpsCandidates),
      publicHttpsPorts: candidatePorts(saved === null ? explicitPublicHttpsPort : publicHttpsPort, SELF_HOST_CONTRACT.portPreferences.publicHttpsCandidates),
      mediaPorts: candidatePorts(saved === null ? explicitMediaPort : mediaPort, SELF_HOST_CONTRACT.portPreferences.mediaCandidates)
    },
    tlsChallengeType,
    acmeHttpChallengePort,
    certPath,
    keyPath,
    env
  };
}

async function readCloudInputs(parsed, saved) {
  const options = ['mode', 'domain', 'email', 'public-ip', 'screen-share-bitrate-cap', 'env-file', 'tls-challenge', 'dns-provider', 'do-dns-token-file', 'install-root', 'data-root', 'tool-root'];
  for (const key of parsed.values.keys()) {
    if (!options.includes(key)) throw new Error(`--${key} is not a cloud setup option`);
  }
  for (const key of parsed.flags) {
    if (!['dry-run', 'skip-dns-check'].includes(key)) throw new Error(`--${key} is not a cloud setup flag`);
  }

  const input = (await readOptionalEnvFile(parsed, ['DOMAIN', 'CERTBOT_EMAIL', 'DATABASE_URL', 'SCREEN_SHARE_MAX_BITRATE_BPS', 'DO_DNS_TOKEN', 'TLS_CHALLENGE', 'PG_SSLROOTCERT'])).values;
  const values = new Map([...(saved?.values ?? []), ...input]);
  const domain = requireConfigValue(parsed, values, 'domain', ['DOMAIN']).toLowerCase();
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
  if (domain.length > 253 || !domain.includes('.') || net.isIP(domain) || !domain.split('.').every(part => label.test(part))) {
    throw new Error('--domain must be a fully qualified DNS hostname');
  }
  const email = requireConfigValue(parsed, values, 'email', ['CERTBOT_EMAIL']);
  if (email.startsWith('-') || email.includes("'")) throw new Error("--email cannot start with '-' or contain a single quote");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(email)) throw new Error('--email must be an email address');
  const publicIp = optionalValue(parsed, 'public-ip', null);
  if (publicIp !== null && !net.isIPv4(publicIp)) throw new Error('--public-ip must be an IPv4 address');
  const databaseUrl = values.get('DATABASE_URL');
  if (databaseUrl !== undefined) {
    if (databaseUrl.includes("'")) throw new Error('Percent-encode single quotes as %27 in DATABASE_URL');
    if (!URL.canParse(databaseUrl)) throw new Error('DATABASE_URL must be a PostgreSQL connection URL');
    const url = new URL(databaseUrl);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.pathname.length < 2) {
      throw new Error('DATABASE_URL must name a PostgreSQL host and database');
    }
  }
  if (saved && databaseUrl !== saved.values.get('DATABASE_URL')) {
    throw new Error('Setup cannot switch the database of a configured server. Migrate or restore the database before changing server.env.');
  }
  const cap = parseScreenShareMaxBitrateBps(optionalValue(parsed, 'screen-share-bitrate-cap', values.get('SCREEN_SHARE_MAX_BITRATE_BPS')));
  const rootCert = input.get('PG_SSLROOTCERT') ?? values.get('PGSSLROOTCERT');
  if (rootCert !== undefined) {
    if (!databaseUrl || !path.isAbsolute(rootCert)) throw new Error('PG_SSLROOTCERT requires DATABASE_URL and an absolute CA certificate path.');
    await fs.access(rootCert, fs.constants.R_OK).catch(error => {
      throw new Error(`Cannot read PG_SSLROOTCERT file "${rootCert}" (${error.code}). Install the managed database CA and retry.`);
    });
  }
  const previousChallenge = saved?.bootstrapState.challengeType ?? 'http-01';
  const challengeType = parseTlsChallengeType(optionalValue(parsed, 'tls-challenge', input.get('TLS_CHALLENGE') ?? previousChallenge), '--tls-challenge');
  const provider = optionalValue(parsed, 'dns-provider', 'digitalocean');
  if (provider !== 'digitalocean') throw new Error('Cloud DNS automation requires --dns-provider=digitalocean.');
  const tokenFile = optionalValue(parsed, 'do-dns-token-file', null);
  const token = tokenFile === null ? (input.get('DO_DNS_TOKEN') ?? process.env.DO_DNS_TOKEN) : await fs.readFile(tokenFile, 'utf8');
  delete process.env.DO_DNS_TOKEN;
  if (token !== undefined && !token.trim()) throw new Error('The supplied DigitalOcean DNS token is empty.');
  return { input, values, domain, email, publicIp, databaseUrl, cap, rootCert, challengeType, previousChallenge, token: token?.trim() };
}

async function issueCloudCertificate({ paths, domain, email, liveDir, challengeType, changeChallenge, credentialPath }) {
  const args = [...certbotBaseArgs({ domain, email }, paths, { type: 'host' }), '--cert-name', domain];
  const env = { ...process.env };
  if (challengeType === 'dns-01') {
    env.SPEAKEASY_ACME_NODE = process.execPath;
    env.SPEAKEASY_ACME_HOOK = paths.dnsHookPaths.digitalocean;
    const installedHook = path.join(paths.appRoot, 'scripts', 'self-host', dnsHookFileForProvider('digitalocean'));
    const runHook = 'exec "${SPEAKEASY_ACME_NODE:-$0}" "${SPEAKEASY_ACME_HOOK:-$1}" "$2"';
    const command = `env DDNS_TOKEN_FILE=${shellQuote(credentialPath)} /bin/sh -c ${shellQuote(runHook)} ${shellQuote(paths.nodePath)} ${shellQuote(installedHook)}`;
    args.push('--manual', '--preferred-challenges', 'dns', '--manual-auth-hook', `${command} certbot-auth`,
      '--manual-cleanup-hook', `${command} certbot-cleanup`);
  } else {
    args.push('--standalone', '--preferred-challenges', 'http', '--http-01-port', '80');
  }
  args.push(changeChallenge ? '--force-renewal' : '--keep-until-expiring');
  await ensureDir(paths.controlRoot);
  const issued = await execFileCapture('certbot', args, { env, timeoutMs: 600_000 });
  if (issued.error) throw new Error(`Certificate issuance failed: ${issued.stderr || issued.error}`);
  const deployed = await execFileCapture('bash', [path.join(paths.selfHostToolRoot, 'deploy-cloud-certificate.sh'), '--install'], {
    env: { ...process.env, SPEAKEASY_TLS_DIRECTORY: liveDir, RENEWED_LINEAGE: path.join(paths.certRoot, 'live', domain) }
  });
  if (deployed.error) throw new Error(`Certificate deployment failed: ${deployed.stderr || deployed.error}`);
}

export async function verifyCloudDns(domain, publicIp, challengeType = 'http-01') {
  const expected = publicIp ? [publicIp] : Object.values(os.networkInterfaces()).flat()
    .filter(address => address.family === 'IPv4' && !address.internal).map(address => address.address);
  if (challengeType === 'http-01') {
    const ipv6 = await dns.resolve6(domain).catch(error => {
      if (['ENODATA', 'ENOTFOUND'].includes(error.code)) return [];
      throw new Error(`Cannot check AAAA records for ${domain} (${error.code}). Check DNS and retry.`);
    });
    if (ipv6.length) throw new Error(`Remove stale AAAA records for ${domain} (${ipv6.join(', ')}). Let's Encrypt prefers IPv6 for HTTP-01. Wait for propagation and retry.`);
  }
  const records = await dns.resolve4(domain).catch(error => {
    throw new Error(`Cannot resolve the DNS A record for ${domain} (${error.code}). Point it at this host and retry.`);
  });
  if (!records.length || records.some(record => !expected.includes(record))) {
    throw new Error(`Point every A record for ${domain} at this host (${expected.join(', ')}) and retry.`);
  }
}

async function waitForCloudDns(domain, publicIp, challengeType, waitMs) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try { return await verifyCloudDns(domain, publicIp, challengeType); }
    catch (error) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(DNS_PROOF_INTERVAL_MS, remaining)));
    }
  }
}

async function runCloudSetup(parsed, paths, saved, dryRun) {
  if (dryRun) return setupCloud(parsed, paths, saved, true);
  await ensureDir(paths.installRoot);
  const directory = await fs.open(paths.installRoot, 'r');
  try {
    const lock = childProcess.spawnSync('flock', ['--exclusive', '3'], { stdio: ['ignore', 'inherit', 'inherit', directory.fd] });
    if (lock.status !== 0) throw new Error(`Could not lock ${paths.installRoot} for setup: ${lock.error?.message ?? lock.status}`);
    const current = await readSavedLinuxInstall({ installRoot: paths.installRoot, parsed });
    if (current && (current.dataRoot !== paths.dataRoot || current.bootstrapState.mode !== 'cloud')) {
      throw new Error('The installation changed during setup. Check the saved mode and data directory and retry.');
    }
    return await setupCloud(parsed, paths, current, false);
  } finally {
    await directory.close();
  }
}

async function setupCloud(parsed, paths, saved, dryRun) {
  const { input, values, domain, email, publicIp, databaseUrl, cap, rootCert, challengeType, previousChallenge, token } = await readCloudInputs(parsed, saved);
  const credentialPath = path.join(paths.controlRoot, 'digitalocean-dns.token');
  if (challengeType === 'dns-01' && !token && !(await readSavedFile(credentialPath))?.trim()) {
    throw new Error('DigitalOcean DNS-01 requires DO_DNS_TOKEN or --do-dns-token-file for certificate renewal.');
  }
  if (token && !publicIp) throw new Error('Supply --public-ip for automatic DigitalOcean DNS setup.');

  const workerCount = resolveMediasoupWorkerCount({});
  const mediaPort = SELF_HOST_CONTRACT.portPreferences.defaultMedia;
  const liveDir = path.join(paths.controlRoot, 'served-tls');
  const dbType = databaseUrl === undefined ? 'sqlite' : 'postgres';
  const sqlitePath = values.get('SQLITE_PATH') ?? paths.sqlitePath;
  if (saved && saved.values.get('DB_TYPE') !== dbType) throw new Error('Saved database settings are incomplete. Restore server.env before rerunning setup.');
  const state = {
    mode: 'cloud', domain, publicOrigin: httpsOrigin(domain, 443),
    database: dbType === 'sqlite' ? { type: dbType, path: sqlitePath } : { type: dbType, source: 'DATABASE_URL' },
    selected: { localHttpsPort: 443, publicHttpsPort: 443, mediasoupWebRtcPort: mediaPort, acmeHttpChallengePort: challengeType === 'http-01' ? 80 : null },
    workerCount, challengeType, autoMapRequested: false
  };
  if (dryRun) return state;

  const serverEnv = buildLinuxServerEnv({
    paths, domain, adminEmail: email, dbType, sqlitePath, databaseUrl, workerCount,
    betterAuthSecret: resolveGuidedBetterAuthSecret(input, saved).value,
    rotatedSecrets: saved?.values.get('BETTER_AUTH_SECRETS'),
    localHttpsPort: 443, publicHttpsPort: 443, webRtcPort: mediaPort,
    tlsFullchainPath: path.join(liveDir, 'current', 'fullchain.pem'),
    tlsPrivateKeyPath: path.join(liveDir, 'current', 'privkey.pem'),
    mediasoupAnnouncedIp: publicIp ?? domain
  });
  Object.assign(serverEnv, {
    SPEAKEASY_SELF_HOST: 'true', SPEAKEASY_HOME: paths.dataRoot, SELFHOST_SETUP_MODE: 'cloud', SELFHOST_ENV_FILE: paths.envPath,
    RUNTIME_TLS_PATH_ALLOWLIST: liveDir, SELFHOST_TLS_CHALLENGE_TYPE: challengeType,
    SELFHOST_INCLUDE_ACME_HTTP_ROLE: 'false', SELFHOST_AUTO_MAP_PORTS: 'false',
    DDNS_MODE: 'bring-your-own-domain', CERTBOT_EMAIL: email
  });
  if (dbType === 'postgres') serverEnv.MIGRATION_SNAPSHOT_DIR = values.get('MIGRATION_SNAPSHOT_DIR') ?? path.join(paths.dataRoot, 'migration-snapshots');
  if (cap !== undefined) serverEnv.SCREEN_SHARE_MAX_BITRATE_BPS = cap;

  if (rootCert !== undefined) serverEnv.PGSSLROOTCERT = rootCert;
  if (token) {
    await syncDigitalOceanDnsRecord({ domain, ipv4: publicIp, token, removeStaleAaaa: true });
  }
  if (!parsed.flags.has('skip-dns-check')) await waitForCloudDns(domain, publicIp, challengeType, token ? DNS_PROOF_TIMEOUT_MS : 0);
  if (token && challengeType === 'dns-01') {
    await ensureDir(paths.controlRoot);
    writeSecretFile(credentialPath, token);
  }
  await issueCloudCertificate({ paths, domain, email, liveDir, challengeType, changeChallenge: saved && challengeType !== previousChallenge, credentialPath });
  if (challengeType === 'http-01') await fs.rm(credentialPath, { force: true });

  if (serverEnv.BETTER_AUTH_SECRET === undefined) delete serverEnv.BETTER_AUTH_SECRET;
  const preserved = saved?.entries.filter(({ key }) => key !== 'DO_DNS_TOKEN' && !Object.hasOwn(serverEnv, key)).map(({ raw }) => raw) ?? [];
  await ensureDir(paths.configRoot);
  await ensureDir(paths.dataRoot);
  await writeJson(paths.bootstrapStatePath, state);
  await writeEnv(paths.envPath, serverEnv, preserved);
  return state;
}

function buildAdvancedConfig(parsed) {
  const configPath = optionalValue(parsed, 'config', null);
  return {
    mode: 'advanced',
    configPath: configPath === '' ? null : configPath,
    configMode: optionalValue(parsed, 'advanced-config-mode', null),
    outputPath: optionalValue(parsed, 'advanced-config-output', null)
  };
}

async function loadAdvancedConfig(configPath) {
  const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
  const expectedKeys = ['serverEnv', 'bootstrapState', 'ddnsState', 'tlsState', 'portState'];
  const actualKeys = Object.keys(config).sort();
  if (JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys.sort())) {
    throw new Error(`advanced config must contain exactly: ${expectedKeys.join(', ')}`);
  }
  requireSecureBetterAuthSecret(config.serverEnv);
  return config;
}

function advancedConfigOutputPath(paths, configuredPath) {
  return path.resolve(configuredPath || path.join(paths.dataRoot, 'advanced-config.json'));
}

function advancedSysctlState(overrides = {}) {
  return {
    status: 'manual-host-step-required',
    filePath: SELF_HOST_CONTRACT.sysctlTuning.filePath,
    values: SELF_HOST_CONTRACT.sysctlTuning.values,
    note: 'Advanced mode does not apply host UDP/WebRTC sysctl tuning automatically.',
    ...overrides
  };
}

function parseHostSysctlContext(parsed) {
  const configuredContext = optionalValue(parsed, 'host-sysctl-context', process.env.SNAP ? 'snap' : 'host');
  if (!['host', 'docker-container', 'snap'].includes(configuredContext)) {
    throw new Error('--host-sysctl-context must be host, docker-container, or snap.');
  }
  return configuredContext;
}

function hostSysctlCanApplyFromContext(hostSysctlContext) {
  return hostSysctlContext === 'host';
}

function advancedSysctlApplyCommand(paths, { dryRun }) {
  const scriptPath = path.join(paths.toolRoot, 'scripts', 'self-host', 'apply-linux-sysctl-tuning.mjs');
  const args = [scriptPath];
  if (dryRun) {
    args.push('--dry-run', `--target=${path.join(paths.dataRoot, 'sysctl.d', '99-webrtc-tuning.conf')}`);
  }
  return {
    executable: process.execPath,
    args,
    scriptPath
  };
}

async function applyAdvancedHostSysctl(paths, { dryRun }) {
  const command = advancedSysctlApplyCommand(paths, { dryRun });
  const result = childProcess.spawnSync(command.executable, command.args, {
    stdio: 'inherit'
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`host WebRTC sysctl tuning helper exited with ${result.status}`);
  }

  return advancedSysctlState({
    status: dryRun ? 'rendered-dry-run' : 'applied',
    targetPath: dryRun
      ? path.join(paths.dataRoot, 'sysctl.d', '99-webrtc-tuning.conf')
      : SELF_HOST_CONTRACT.sysctlTuning.filePath,
    helper: command.scriptPath,
    note: dryRun
      ? 'Advanced setup dry-run rendered host UDP/WebRTC sysctl tuning.'
      : 'Advanced setup applied host UDP/WebRTC sysctl tuning.'
  });
}

function buildLinuxServerEnv({
  paths,
  domain,
  adminEmail,
  betterAuthSecret,
  localHttpsPort,
  publicHttpsPort,
  webRtcPort,
  tlsFullchainPath,
  tlsPrivateKeyPath,
  dbType,
  sqlitePath,
  databaseUrl,
  mediasoupAnnouncedIp,
  workerCount,
  rotatedSecrets
}) {
  const publicOrigin = httpsOrigin(domain, publicHttpsPort);
  const validatedBetterAuthSecret = requireSecureBetterAuthSecret({
    BETTER_AUTH_SECRET: betterAuthSecret, BETTER_AUTH_SECRETS: rotatedSecrets
  });
  const serverEnv = {
    NODE_ENV: 'production',
    ENVIRONMENT: 'Production',
    DOMAIN: domain,
    BETTER_AUTH_SECRET: validatedBetterAuthSecret,
    BETTER_AUTH_URL: publicOrigin,
    CLIENT_ORIGIN: publicOrigin,
    EMAIL_FROM: `"Speakeasy.im" <noreply@${domain}>`,
    ADMIN_USER: adminEmail,
    ADMIN_CREDENTIALS_FILE: path.join(paths.dataRoot, 'first-admin.txt'),
    REQUIRE_EMAIL_VERIFICATION: 'false',
    FASTIFY_LISTEN_PORT: String(localHttpsPort),
    SELFHOST_PUBLIC_HTTPS_PORT: String(publicHttpsPort),
    USE_INTERNAL_TLS: 'true',
    HEALTHCHECK_SCHEME: 'https',
    HTTPS_CERT_FULLCHAIN: tlsFullchainPath,
    HTTPS_CERT_PRIVKEY: tlsPrivateKeyPath,
    RUNTIME_TLS_PATH_ALLOWLIST: paths.controlRoot,
    DB_TYPE: dbType,
    MEDIASOUP_LISTEN_IP: '0.0.0.0',
    MEDIASOUP_ANNOUNCED_IP: mediasoupAnnouncedIp,
    MEDIASOUP_WEBRTC_PORT: String(webRtcPort),
    MEDIASOUP_NUM_WORKERS: String(workerCount)
  };

  if (dbType === 'sqlite') {
    serverEnv.SQLITE_PATH = sqlitePath;
  } else {
    serverEnv.DATABASE_URL = databaseUrl;
  }

  return serverEnv;
}

function buildAdvancedConfigObject(options) {
  const { localHttpsPort, publicHttpsPort, webRtcPort, tlsFullchainPath, tlsPrivateKeyPath, dbType, sqlitePath } = options;
  const serverEnv = buildLinuxServerEnv({ ...options, workerCount: 1 });
  const publicOrigin = serverEnv.BETTER_AUTH_URL;
  return {
    serverEnv,
    bootstrapState: {
      mode: 'advanced',
      generatedAt: new Date().toISOString(),
      database: dbType === 'sqlite'
        ? {
            type: 'sqlite',
            path: sqlitePath
          }
        : {
            type: 'postgres',
            source: 'DATABASE_URL'
          },
      hostNetworkTuning: advancedSysctlState()
    },
    ddnsState: {
      mode: 'advanced',
      status: 'external',
      note: 'Advanced mode expects DNS to be managed outside the installer.'
    },
    tlsState: {
      mode: 'advanced',
      status: 'external',
      serviceStartAllowed: true,
      certPath: tlsFullchainPath,
      keyPath: tlsPrivateKeyPath,
      publicOrigin
    },
    portState: {
      mode: 'advanced',
      selected: {
        localHttpsPort,
        publicHttpsPort,
        mediasoupWebRtcPort: webRtcPort
      },
      autoMapRequested: false,
      hostNetworkTuning: advancedSysctlState()
    }
  };
}

function buildEditableAdvancedConfigTemplate(paths, saved) {
  const domain = 'speakeasy.example.com';
  const publicHttpsPort = SELF_HOST_CONTRACT.portPreferences.defaultPublicHttps;
  const localHttpsPort = SELF_HOST_CONTRACT.portPreferences.defaultLocalHttps;
  const config = buildAdvancedConfigObject({
    paths,
    domain,
    adminEmail: 'admin@example.com',
    betterAuthSecret: advancedBetterAuthSecretDefault(saved),
    localHttpsPort,
    publicHttpsPort,
    webRtcPort: SELF_HOST_CONTRACT.portPreferences.defaultMedia,
    tlsFullchainPath: path.join(paths.certRoot, 'live', domain, 'fullchain.pem'),
    tlsPrivateKeyPath: path.join(paths.certRoot, 'live', domain, 'privkey.pem'),
    dbType: 'sqlite',
    sqlitePath: paths.sqlitePath,
    databaseUrl: 'postgres://speakeasy:REPLACE_ME@db.example.com:5432/speakeasy',
    mediasoupAnnouncedIp: domain
  });
  if (saved !== null) config.serverEnv = Object.fromEntries(saved.values);
  return config;
}

async function buildAdvancedConfigWalkthrough(paths, { hostSysctlContext, saved }) {
  const domain = normalizeDomain(await promptForConfigValue('Public domain, for example speakeasy.example.com') || 'speakeasy.example.com');
  const adminEmail = await promptForConfigValue('Admin email address') || `admin@${domain}`;
  const publicHttpsPort = await promptForConfigInteger('Public HTTPS port clients use', SELF_HOST_CONTRACT.portPreferences.defaultPublicHttps);
  const localHttpsPort = await promptForConfigInteger('Local Fastify HTTPS listener port', publicHttpsPort);
  const webRtcPort = await promptForConfigInteger('Mediasoup TCP/UDP WebRTC port', SELF_HOST_CONTRACT.portPreferences.defaultMedia);
  const betterAuthSecret = await promptForConfigValue(saved === null ? 'BETTER_AUTH_SECRET, leave blank to generate' : 'BETTER_AUTH_SECRET, leave blank to keep the current secret') || advancedBetterAuthSecretDefault(saved);
  const tlsFullchainPath = await promptForConfigValue('TLS fullchain path') || path.join(paths.certRoot, 'live', domain, 'fullchain.pem');
  const tlsPrivateKeyPath = await promptForConfigValue('TLS private key path') || path.join(paths.certRoot, 'live', domain, 'privkey.pem');
  const dbType = await promptForConfigChoice('Database type', ['sqlite', 'postgres'], 'sqlite');
  const sqlitePath = dbType === 'sqlite'
    ? await promptForConfigValue('SQLite database path') || paths.sqlitePath
    : null;
  const databaseUrl = dbType === 'postgres'
    ? await promptForConfigValue('Postgres DATABASE_URL') || null
    : null;
  if (dbType === 'postgres' && !databaseUrl) {
    throw new Error('DATABASE_URL is required when advanced database type is postgres.');
  }
  const mediasoupAnnouncedIp = await promptForConfigValue('Mediasoup announced IP/host') || domain;

  const applyHostSysctlRequested = hostSysctlCanApplyFromContext(hostSysctlContext)
    ? await promptForConfigBoolean('Apply host WebRTC UDP sysctl tuning now', false)
    : false;

  return {
    config: buildAdvancedConfigObject({
      paths,
      domain,
      adminEmail,
      betterAuthSecret,
      localHttpsPort,
      publicHttpsPort,
      webRtcPort,
      tlsFullchainPath,
      tlsPrivateKeyPath,
      dbType,
      sqlitePath,
      databaseUrl,
      mediasoupAnnouncedIp
    }),
    applyHostSysctlRequested
  };
}

async function launchEditorForConfig(configPath) {
  const editorCommand = process.env.VISUAL || process.env.EDITOR;
  if (editorCommand) {
    const result = childProcess.spawnSync('sh', ['-lc', 'exec $SPEAKEASY_EDITOR "$SPEAKEASY_CONFIG_PATH"'], {
      env: {
        ...process.env,
        SPEAKEASY_EDITOR: editorCommand,
        SPEAKEASY_CONFIG_PATH: configPath
      },
      stdio: 'inherit'
    });
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      throw new Error(`advanced config editor exited with ${result.status}`);
    }
    return;
  }

  console.error(`Edit advanced config JSON at ${configPath}, then return here.`);
  await waitForEnter('Press Enter after saving the advanced config.');
}

function printAdvancedSysctlNotice({ hostSysctlContext }) {
  const rendered = renderSysctlTuning(SELF_HOST_CONTRACT.sysctlTuning.values).trim();
  const openingLine = {
    host: 'Advanced mode did not apply host UDP/WebRTC kernel tuning.',
    'docker-container': 'Docker container bootstrap cannot apply host UDP/WebRTC kernel tuning.',
    snap: 'Strict Snap cannot apply host UDP/WebRTC kernel tuning.'
  }[hostSysctlContext];
  const helperLine = hostSysctlContext === 'docker-container'
    ? 'Use the Docker installer host prompt, or run this helper on the Docker host/VM:'
    : 'From this checkout/package, the helper command is:';
  console.error([
    openingLine,
    `For live media, apply ${SELF_HOST_CONTRACT.sysctlTuning.filePath} on the host with:`,
    rendered,
    helperLine,
    'sudo node scripts/self-host/apply-linux-sysctl-tuning.mjs'
  ].join('\n'));
}

async function resolveAdvancedConfig(configRef, paths, { hostSysctlContext, saved }) {
  if (configRef.configPath) {
    return {
      configPath: path.resolve(configRef.configPath),
      config: await loadAdvancedConfig(configRef.configPath),
      generated: false,
      applyHostSysctlRequested: false
    };
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('--config=... is required for noninteractive advanced mode. Advanced config supplies serverEnv and state files exactly; use DB_TYPE=postgres with DATABASE_URL for Postgres, or guided mode for local SQLite.');
  }

  const outputPath = advancedConfigOutputPath(paths, configRef.outputPath);
  const configuredMode = configRef.configMode;
  const mode = configuredMode === null || configuredMode === ''
    ? await promptForConfigChoice('Advanced config input mode', ['edit', 'walkthrough'], 'walkthrough')
    : configuredMode;
  if (mode !== 'edit' && mode !== 'walkthrough') {
    throw new Error('--advanced-config-mode must be edit or walkthrough.');
  }

  await ensureDir(path.dirname(outputPath));
  const generatedConfig = mode === 'walkthrough'
    ? await buildAdvancedConfigWalkthrough(paths, { hostSysctlContext, saved })
    : {
        config: buildEditableAdvancedConfigTemplate(paths, saved),
        applyHostSysctlRequested: false
      };
  const { config } = generatedConfig;
  await writeJson(outputPath, config);

  if (mode === 'edit') {
    await launchEditorForConfig(outputPath);
  }
  const applyHostSysctlRequested = mode === 'edit' && hostSysctlCanApplyFromContext(hostSysctlContext)
    ? await promptForConfigBoolean('Apply host WebRTC UDP sysctl tuning now', false)
    : generatedConfig.applyHostSysctlRequested;

  return {
    configPath: outputPath,
    config: await loadAdvancedConfig(outputPath),
    generated: true,
    generatedMode: mode,
    applyHostSysctlRequested
  };
}

function parsePositiveInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

async function wait(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function requireFetch() {
  if (typeof fetch !== 'function') {
    throw new Error('fetch is required for guided self-host DNS automation.');
  }
  return fetch;
}

async function readResponseText(response) {
  const text = await response.text();
  return text.trim();
}

async function fetchText(url, options = {}) {
  const fetchImpl = options.fetchImpl || requireFetch();
  const response = await fetchImpl(url, {
    method: options.method || 'GET',
    headers: options.headers || {},
    body: options.body || null,
    signal: options.signal
  });
  const text = await readResponseText(response);
  if (!response.ok) {
    throw new Error(`${options.label || 'HTTP request'} failed with ${response.status}: ${text}`);
  }
  return text;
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

async function execFileCapture(command, args, options = {}) {
  return await new Promise((resolve) => {
    childProcess.execFile(command, args, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeoutMs || 0,
      maxBuffer: 1024 * 1024 * 16
    }, (error, stdout, stderr) => {
      resolve({
        command,
        args,
        exitCode: error?.code ?? 0,
        signal: error?.signal ?? null,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: error ? String(error.message || error) : null
      });
    });
  });
}

async function commandExists(command) {
  const result = await execFileCapture('sh', ['-lc', `command -v ${command}`]);
  return result.exitCode === 0;
}

function parseCertbotRunner(parsed) {
  const runner = optionalValue(parsed, 'certbot-runner', 'host');
  if (runner !== 'host' && runner !== 'docker' && runner !== 'snap') {
    throw new Error('--certbot-runner must be host, docker, or snap');
  }
  return runner;
}

function snapDnsHookPathForProvider(provider, snapToolRoot) {
  const hookFile = dnsHookFileForProvider(provider);
  return hookFile === null ? null : path.join(snapToolRoot, 'scripts', 'self-host', hookFile);
}

function certbotCliConfigFromArgs(args) {
  const configIndex = args.indexOf('--config');
  if (configIndex === -1 || typeof args[configIndex + 1] !== 'string' || args[configIndex + 1].length === 0) {
    return null;
  }
  return args[configIndex + 1];
}

function createCertbotRunner(parsed) {
  const type = parseCertbotRunner(parsed);
  if (type === 'host') {
    return {
      type,
      commandForState: 'certbot',
      nodePath: process.execPath,
      hookPathForProvider(provider, paths) {
        return dnsHookPathForProvider(provider, paths);
      },
      async available() {
        return await commandExists('certbot');
      },
      async run(args, { env, timeoutMs }) {
        return await execFileCapture('certbot', args, {
          env,
          timeoutMs
        });
      }
    };
  }

  if (type === 'snap') {
    const snapRoot = optionalValue(parsed, 'snap-root', process.env.SNAP || null);
    if (!snapRoot) {
      throw new Error('--snap-root=... is required for --certbot-runner=snap outside a snap environment');
    }
    const snapInstallRoot = optionalValue(parsed, 'snap-install-root', path.join(snapRoot, 'opt', 'speakeasy-self-host'));
    const snapToolRoot = optionalValue(parsed, 'snap-tool-root', path.join(snapInstallRoot, 'app'));
    const snapNode = optionalValue(parsed, 'snap-node', path.join(snapInstallRoot, 'node', 'bin', 'node'));
    const snapCertbot = optionalValue(parsed, 'snap-certbot', path.join(snapRoot, 'usr', 'bin', 'certbot'));
    const snapCertbotLauncher = `
import sys
from certbot._internal import constants
constants.CLI_DEFAULTS['config_files'] = [sys.argv[1]]
from certbot.main import main
raise SystemExit(main(sys.argv[2:]) or 0)
`;
    return {
      type,
      commandForState: snapCertbot,
      nodePath: snapNode,
      hookPathForProvider(provider) {
        return snapDnsHookPathForProvider(provider, snapToolRoot);
      },
      async available() {
        return await pathExists(snapCertbot) && await commandExists('python3');
      },
      async run(args, { env, timeoutMs }) {
        const configFile = certbotCliConfigFromArgs(args);
        if (!configFile) {
          throw new Error('Snap Certbot runner requires --config so default /etc/letsencrypt config files are not read.');
        }
        return await execFileCapture('python3', ['-c', snapCertbotLauncher, configFile, ...args], {
          env,
          timeoutMs
        });
      }
    };
  }

  const composeFile = requireValue(parsed, 'docker-compose-file');
  const service = optionalValue(parsed, 'docker-certbot-service', 'speakeasy-certbot');
  const containerToolRoot = optionalValue(parsed, 'container-tool-root', '/app');
  const containerNode = optionalValue(parsed, 'container-node', '/usr/local/bin/node');
  return {
    type,
    commandForState: `docker compose -f ${composeFile} run --rm ${service}`,
    nodePath: containerNode,
    hookPathForProvider(provider) {
      return containerDnsHookPathForProvider(provider, containerToolRoot);
    },
    async available() {
      return await commandExists('docker');
    },
    async run(args, { env, timeoutMs }) {
      const envNames = Object.keys(env || {})
        .filter((key) => Object.prototype.hasOwnProperty.call(env, key))
        .filter((key) => [
          'DOMAIN',
          'DDNS_HOSTNAME',
          'DDNS_TOKEN',
          'DESEC_DOMAIN',
          'DESEC_TOKEN',
          'SELFHOST_CERTBOT_STAGING',
          'SELFHOST_DUCKDNS_DNS_PROPAGATION_TIMEOUT_MS',
          'SELFHOST_DUCKDNS_DNS_PROPAGATION_INTERVAL_MS',
          'SELFHOST_DESEC_DNS_PROPAGATION_TIMEOUT_MS',
          'SELFHOST_DESEC_DNS_PROPAGATION_INTERVAL_MS'
        ].includes(key));
      const composeArgs = [
        'compose',
        '-f',
        composeFile,
        'run',
        '--rm',
        ...envNames.flatMap((key) => ['-e', key]),
        service,
        ...args
      ];
      return await execFileCapture('docker', composeArgs, {
        env,
        timeoutMs
      });
    }
  };
}

async function certFilesExist(config) {
  return (await pathExists(config.certPath)) && (await pathExists(config.keyPath));
}

async function bootstrapCertificateIsCurrent(config) {
  return (await certFilesExist(config))
    && readTlsCertificateNotAfter(config.certPath) - Date.now() > TLS_RENEWAL_WINDOW_MS;
}

function createDnsRecordState({ provider, domain }) {
  return {
    apexA: {
      hostname: domain,
      type: 'A',
      values: [],
      status: 'pending',
      proof: null
    },
    apexAAAA: {
      hostname: domain,
      type: 'AAAA',
      values: [],
      status: provider === 'desec' ? 'pending-removal' : 'unsupported',
      proof: null
    },
    wwwAlias: {
      hostname: `www.${domain}`,
      type: 'CNAME',
      values: [],
      status: provider === 'desec' ? 'pending' : 'unsupported',
      proof: null
    },
    acmeTxt: {
      hostname: `_acme-challenge.${domain}`,
      type: 'TXT',
      values: [],
      status: 'managed-by-certbot-hook',
      proof: null
    }
  };
}

async function resolvePublicIpv4(config) {
  if (config.configuredPublicIpv4) {
    return {
      address: config.configuredPublicIpv4,
      source: 'configured'
    };
  }

  const errors = [];
  for (const source of PUBLIC_IPV4_SOURCES) {
    try {
      const payload = await fetchText(source.url, {
        label: `public IPv4 lookup via ${source.name}`
      });
      const address = String(source.parse(payload) || '').trim();
      if (!IPV4_PATTERN.test(address)) {
        throw new Error(`${source.name} returned a non-IPv4 value: ${address}`);
      }
      return {
        address,
        source: source.name
      };
    } catch (error) {
      errors.push(String(error.message || error));
    }
  }

  throw new Error(`Unable to determine public IPv4 address: ${errors.join('; ')}`);
}

function duckDnsSubdomain(domain) {
  const normalized = normalizeDomain(domain);
  if (!normalized.endsWith('.duckdns.org')) {
    throw new Error('DuckDNS guided mode requires a domain ending in .duckdns.org.');
  }
  return normalized.slice(0, -'.duckdns.org'.length);
}

async function updateDuckDnsARecord({ domain, token, publicIpv4 }) {
  const params = new URLSearchParams({
    domains: duckDnsSubdomain(domain),
    token,
    ip: publicIpv4,
    verbose: 'true'
  });
  const text = await fetchText(`${DUCKDNS_UPDATE_URL}?${params.toString()}`, {
    label: 'DuckDNS A update'
  });
  const firstLine = text.split(/\r?\n/u)[0];
  if (firstLine !== 'OK') {
    throw new Error(`DuckDNS A update failed: ${firstLine}`);
  }
  return text;
}

async function desecApiRequest({ apiPath, method = 'GET', token, body = null }) {
  const headers = {
    accept: 'application/json',
    authorization: `Token ${token}`
  };
  if (body !== null) {
    headers['content-type'] = 'application/json';
  }
  const response = await requireFetch()(`${DESEC_API_BASE}${apiPath}`, {
    method,
    headers,
    body: body === null ? null : JSON.stringify(body)
  });
  const payload = await readJsonResponse(response);
  if (!response.ok) {
    const details = typeof payload === 'string' ? payload : JSON.stringify(payload);
    throw new Error(`deSEC API ${method} ${apiPath} failed with HTTP ${response.status}: ${details}`);
  }
  return payload;
}

async function findDesecResponsibleDomain(recordName, token, configuredDomain) {
  const normalizedConfigured = normalizeDomain(configuredDomain);
  if (recordName === normalizedConfigured || recordName.endsWith(`.${normalizedConfigured}`)) {
    return normalizedConfigured;
  }

  const domains = await desecApiRequest({
    apiPath: `/domains/?owns_qname=${encodeURIComponent(recordName)}`,
    token
  });
  if (!Array.isArray(domains) || domains.length === 0) {
    throw new Error(`deSEC has no responsible domain for ${recordName}.`);
  }
  return normalizeDomain(domains[0].name);
}

function desecSubname(recordName, responsibleDomain) {
  if (recordName === responsibleDomain) {
    return '';
  }
  const suffix = `.${responsibleDomain}`;
  if (!recordName.endsWith(suffix)) {
    throw new Error(`${recordName} is outside deSEC domain ${responsibleDomain}.`);
  }
  return recordName.slice(0, -suffix.length);
}

async function updateDesecDynDnsARecord({ domain, token, publicIpv4 }) {
  const url = new URL(DESEC_DYNDNS_URL);
  url.searchParams.set('hostname', domain);
  url.searchParams.set('myipv4', publicIpv4);
  url.searchParams.set('myipv6', '');
  const text = await fetchText(url.toString(), {
    headers: {
      authorization: `Token ${token}`
    },
    label: 'deSEC dynDNS A/AAAA update'
  });
  if (!/^good\b/u.test(text)) {
    throw new Error(`deSEC dynDNS update failed: ${text}`);
  }
  return text;
}

async function upsertDesecCname({ domain, token }) {
  const alias = `www.${domain}`;
  const responsibleDomain = await findDesecResponsibleDomain(alias, token, domain);
  const subname = desecSubname(alias, responsibleDomain);
  const target = `${domain}.`;
  await desecApiRequest({
    apiPath: `/domains/${encodeURIComponent(responsibleDomain)}/rrsets/`,
    method: 'PUT',
    token,
    body: [{
      subname,
      type: 'CNAME',
      ttl: 3600,
      records: [target]
    }]
  });
  return {
    alias,
    responsibleDomain,
    subname,
    target
  };
}

async function resolveNsAddresses(domain, fallbackHostnames = []) {
  let hostnames = [];
  try {
    hostnames = await dns.resolveNs(domain);
  } catch {
    hostnames = [...fallbackHostnames];
  }
  if (hostnames.length === 0) {
    hostnames = [...fallbackHostnames];
  }

  const addresses = [];
  for (const hostname of hostnames) {
    try {
      addresses.push(...await dns.resolve4(hostname));
    } catch {
      // IPv4 nameserver addresses are optional.
    }
    try {
      addresses.push(...await dns.resolve6(hostname));
    } catch {
      // IPv6 nameserver addresses are optional.
    }
  }
  return Array.from(new Set(addresses));
}

async function queryDnsRecord({ hostname, type, servers = [] }) {
  const resolver = new dns.Resolver();
  if (servers.length > 0) {
    resolver.setServers(servers);
  }
  if (type === 'A') {
    return await resolver.resolve4(hostname);
  }
  if (type === 'AAAA') {
    return await resolver.resolve6(hostname);
  }
  if (type === 'CNAME') {
    return await resolver.resolveCname(hostname);
  }
  if (type === 'TXT') {
    const values = await resolver.resolveTxt(hostname);
    return values.map((entry) => entry.join(''));
  }
  throw new Error(`Unsupported DNS proof type: ${type}`);
}

function dnsValuesMatch(type, actualValues, expectedValues) {
  if (expectedValues.length === 0) {
    return actualValues.length === 0;
  }
  const normalizedActual = actualValues.map((value) => String(value).replace(/\.$/u, '').toLowerCase());
  const normalizedExpected = expectedValues.map((value) => String(value).replace(/\.$/u, '').toLowerCase());
  return normalizedExpected.every((expected) => normalizedActual.includes(expected));
}

async function waitForDnsProof({ hostname, type, expectedValues, servers, timeoutMs, intervalMs }) {
  const startedAt = Date.now();
  let lastError = null;
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const values = await queryDnsRecord({ hostname, type, servers });
      if (dnsValuesMatch(type, values, expectedValues)) {
        return {
          status: 'verified',
          hostname,
          type,
          expectedValues,
          observedValues: values,
          servers,
          verifiedAt: new Date().toISOString()
        };
      }
      lastError = `observed ${JSON.stringify(values)}`;
    } catch (error) {
      if (expectedValues.length === 0 && ['ENODATA', 'ENOTFOUND'].includes(String(error?.code || ''))) {
        return {
          status: 'verified',
          hostname,
          type,
          expectedValues,
          observedValues: [],
          servers,
          verifiedAt: new Date().toISOString()
        };
      }
      lastError = String(error.message || error);
    }
    await wait(intervalMs);
  }

  return {
    status: 'failed',
    hostname,
    type,
    expectedValues,
    observedValues: [],
    servers,
    error: lastError,
    verifiedAt: new Date().toISOString()
  };
}

async function runGuidedDdnsAutomation(config, { dryRun, blockers }) {
  const credentialSource = config.ddnsCredentialConfigured ? `server.env:${config.ddnsTokenEnvName}` : null;
  const state = {
    mode: 'guided',
    provider: config.ddnsProvider,
    domain: config.domain,
    canonicalHostname: config.domain,
    aliasHostname: config.ddnsProvider === 'desec' ? `www.${config.domain}` : null,
    credentialSource,
    publicIp: {
      family: 'ipv4',
      address: config.configuredPublicIpv4,
      source: config.configuredPublicIpv4 ? 'configured' : null
    },
    records: createDnsRecordState({
      provider: config.ddnsProvider,
      domain: config.domain
    }),
    status: 'pending',
    errors: []
  };

  if (dryRun) {
    state.status = 'skipped-dry-run';
    state.records.apexA.status = 'skipped-dry-run';
    state.records.apexAAAA.status = config.ddnsProvider === 'desec' ? 'skipped-dry-run' : 'unsupported';
    state.records.wwwAlias.status = config.ddnsProvider === 'desec' ? 'skipped-dry-run' : 'unsupported';
    return state;
  }

  if (!config.ddnsCredentialConfigured || !config.ddnsToken) {
    const blocker = `${config.ddnsTokenEnvName || 'DDNS_TOKEN'} is required for guided ${config.ddnsProvider} DDNS automation.`;
    blockers.push(blocker);
    state.status = 'blocked';
    state.errors.push(blocker);
    return state;
  }

  try {
    const publicIpv4 = await resolvePublicIpv4(config);
    state.publicIp.address = publicIpv4.address;
    state.publicIp.source = publicIpv4.source;
    state.records.apexA.values = [publicIpv4.address];

    if (config.ddnsProvider === 'duckdns') {
      const rawResponse = await updateDuckDnsARecord({
        domain: config.domain,
        token: config.ddnsToken,
        publicIpv4: publicIpv4.address
      });
      const proof = await waitForDnsProof({
        hostname: config.domain,
        type: 'A',
        expectedValues: [publicIpv4.address],
        servers: ['1.1.1.1', '8.8.8.8'],
        timeoutMs: parsePositiveInteger(process.env.SELFHOST_DDNS_PROOF_TIMEOUT_MS, DNS_PROOF_TIMEOUT_MS),
        intervalMs: parsePositiveInteger(process.env.SELFHOST_DDNS_PROOF_INTERVAL_MS, DNS_PROOF_INTERVAL_MS)
      });
      state.records.apexA.status = proof.status === 'verified' ? 'updated' : 'proof-failed';
      state.records.apexA.proof = proof;
      state.records.apexA.rawResponse = rawResponse;
      state.status = proof.status === 'verified' ? 'verified' : 'blocked';
      if (proof.status !== 'verified') {
        blockers.push('duckdns-a-record-proof-failed');
      }
      return state;
    }

    const dynDnsResponse = await updateDesecDynDnsARecord({
      domain: config.domain,
      token: config.ddnsToken,
      publicIpv4: publicIpv4.address
    });
    const cname = await upsertDesecCname({
      domain: config.domain,
      token: config.ddnsToken
    });
    state.records.apexA.rawResponse = dynDnsResponse;
    state.records.apexAAAA.values = [];
    state.records.wwwAlias.values = [cname.target];
    state.records.wwwAlias.responsibleDomain = cname.responsibleDomain;

    const servers = await resolveNsAddresses(cname.responsibleDomain, DESEC_FALLBACK_NS_HOSTNAMES);
    const timeoutMs = parsePositiveInteger(process.env.SELFHOST_DDNS_PROOF_TIMEOUT_MS, DNS_PROOF_TIMEOUT_MS);
    const intervalMs = parsePositiveInteger(process.env.SELFHOST_DDNS_PROOF_INTERVAL_MS, DNS_PROOF_INTERVAL_MS);
    const [aProof, aaaaProof, cnameProof] = await Promise.all([
      waitForDnsProof({
        hostname: config.domain,
        type: 'A',
        expectedValues: [publicIpv4.address],
        servers,
        timeoutMs,
        intervalMs
      }),
      waitForDnsProof({
        hostname: config.domain,
        type: 'AAAA',
        expectedValues: [],
        servers,
        timeoutMs,
        intervalMs
      }),
      waitForDnsProof({
        hostname: `www.${config.domain}`,
        type: 'CNAME',
        expectedValues: [config.domain],
        servers,
        timeoutMs,
        intervalMs
      })
    ]);
    state.records.apexA.status = aProof.status === 'verified' ? 'updated' : 'proof-failed';
    state.records.apexA.proof = aProof;
    state.records.apexAAAA.status = aaaaProof.status === 'verified' ? 'removed' : 'proof-failed';
    state.records.apexAAAA.proof = aaaaProof;
    state.records.wwwAlias.status = cnameProof.status === 'verified' ? 'updated' : 'proof-failed';
    state.records.wwwAlias.proof = cnameProof;
    const verified = [aProof, aaaaProof, cnameProof].every((proof) => proof.status === 'verified');
    state.status = verified ? 'verified' : 'blocked';
    if (!verified) {
      blockers.push('desec-dns-proof-failed');
    }
  } catch (error) {
    const message = String(error.message || error);
    state.status = 'blocked';
    state.errors.push(message);
    blockers.push(`ddns-automation-failed: ${message}`);
  }

  return state;
}

function certbotDomainArgs(config) {
  const domains = [config.domain];
  if (config.ddnsProvider === 'desec') {
    domains.push(`www.${config.domain}`);
  }
  return domains.flatMap((domain) => ['-d', domain]);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/gu, "'\\''")}'`;
}

async function writeCertbotHookWrapper(paths, provider, hookPath, action, certbotRunner) {
  const wrapperPath = path.join(paths.certbotWorkRoot, `${provider}-${action}.sh`);
  const mode = certbotRunner.type === 'docker' ? 0o755 : 0o750;
  const script = `#!/usr/bin/env bash
set -euo pipefail
exec ${shellQuote(certbotRunner.nodePath)} ${shellQuote(hookPath)} ${action} "$@"
`;
  await fs.writeFile(wrapperPath, script, { mode });
  await fs.chmod(wrapperPath, mode);
  return wrapperPath;
}

function certbotBaseArgs(config, paths, certbotRunner) {
  const args = [
    ...(certbotRunner.type === 'snap' ? ['--config', paths.certbotCliConfigPath] : []),
    'certonly',
    '--non-interactive',
    '--agree-tos',
    '--email',
    config.email,
    '--config-dir',
    paths.certRoot,
    '--work-dir',
    paths.certbotWorkRoot,
    '--logs-dir',
    paths.certbotLogsRoot,
    ...certbotDomainArgs(config)
  ];
  if (process.env.SELFHOST_CERTBOT_STAGING === '1') {
    args.push('--staging');
  }
  return args;
}

async function certbotDnsArgs(config, paths, certbotRunner) {
  const hookPath = certbotRunner.hookPathForProvider(config.ddnsProvider, paths);
  if (!hookPath) {
    throw new Error(`No DNS-01 hook is available for ${config.ddnsProvider}.`);
  }
  const authHookPath = await writeCertbotHookWrapper(paths, config.ddnsProvider, hookPath, 'certbot-auth', certbotRunner);
  const cleanupHookPath = await writeCertbotHookWrapper(paths, config.ddnsProvider, hookPath, 'certbot-cleanup', certbotRunner);
  return [
    ...certbotBaseArgs(config, paths, certbotRunner),
    '--manual',
    '--preferred-challenges',
    'dns',
    '--manual-auth-hook',
    authHookPath,
    '--manual-cleanup-hook',
    cleanupHookPath
  ];
}

function certbotHttpArgs(config, paths, certbotRunner) {
  return [
    ...certbotBaseArgs(config, paths, certbotRunner),
    '--webroot',
    '--webroot-path',
    paths.webroot
  ];
}

async function ensureGuidedCertificate(config, paths, { dryRun, blockers, certbotRunner }) {
  const state = {
    mode: 'guided',
    provider: 'certbot',
    challengeType: config.tlsChallengeType,
    domain: config.domain,
    domains: certbotDomainArgs(config)
      .filter((value, index) => index % 2 === 1),
    email: config.email,
    webroot: config.tlsChallengeType === 'http-01' ? paths.webroot : null,
    dnsHookPath: config.tlsChallengeType === 'dns-01' ? certbotRunner.hookPathForProvider(config.ddnsProvider, paths) : null,
    dnsProvider: config.tlsChallengeType === 'dns-01' ? config.ddnsProvider : null,
    certPath: config.certPath,
    keyPath: config.keyPath,
    internalFastifyTls: true,
    publicOrigin: config.publicOrigin,
    certbotCommand: null,
    certbotResult: null,
    http01Preflight: null,
    status: 'pending',
    serviceStartAllowed: false
  };

  if (dryRun) {
    state.status = 'skipped-dry-run';
    state.serviceStartAllowed = true;
    return state;
  }

  if (blockers.length > 0) {
    state.status = 'blocked-prerequisites';
    state.certbotResult = {
      error: 'TLS automation skipped because earlier guided prerequisites failed.'
    };
    return state;
  }

  if (await bootstrapCertificateIsCurrent(config)) {
    state.status = 'existing-certificate';
    state.serviceStartAllowed = true;
    return state;
  }

  if (!(await certbotRunner.available())) {
    const blocker = certbotRunner.type === 'docker'
      ? 'docker compose is required for guided Docker TLS automation.'
      : 'certbot is required for guided TLS automation.';
    blockers.push(blocker);
    state.status = 'blocked';
    state.certbotResult = {
      error: blocker
    };
    return state;
  }

  if (config.tlsChallengeType === 'http-01') {
    state.http01Preflight = await runHttp01Preflight(config, paths);
    if (state.http01Preflight.status !== 'verified') {
      const blocker = 'HTTP-01 challenge port mapping or public token verification failed.';
      blockers.push(blocker);
      state.status = 'blocked';
      state.certbotResult = { error: blocker };
      return state;
    }
  }

  await ensureDir(paths.certbotWorkRoot);
  await ensureDir(paths.certbotLogsRoot);
  if (certbotRunner.type === 'snap') {
    await fs.writeFile(paths.certbotCliConfigPath, '', { flag: 'a', mode: 0o640 });
  }

  const args = config.tlsChallengeType === 'dns-01'
    ? await certbotDnsArgs(config, paths, certbotRunner)
    : certbotHttpArgs(config, paths, certbotRunner);
  state.certbotCommand = {
    command: certbotRunner.commandForState,
    args
  };
  const result = await certbotRunner.run(args, {
    env: {
      ...process.env,
      DOMAIN: config.domain,
      DDNS_HOSTNAME: config.domain,
      DESEC_DOMAIN: config.domain,
      ...(config.ddnsTokenEnvName ? { [config.ddnsTokenEnvName]: config.ddnsToken } : {})
    },
    timeoutMs: parsePositiveInteger(process.env.SELFHOST_CERTBOT_TIMEOUT_MS, 600_000)
  });
  state.certbotResult = result;

  if (result.exitCode !== 0) {
    const message = `certbot failed with exit ${result.exitCode}`;
    blockers.push(message);
    state.status = 'blocked';
    return state;
  }

  if (!(await certFilesExist(config))) {
    const message = `certbot completed but expected certificate files were not found at ${config.certPath} and ${config.keyPath}`;
    blockers.push(message);
    state.status = 'blocked';
    return state;
  }

  state.status = 'issued';
  state.serviceStartAllowed = true;
  return state;
}

async function runHttp01Preflight(config, paths, dependencies = {}) {
  const controller = new AbortController();
  const routerMappingRuntime = (dependencies.createSelfHostedRouterMappingRuntime || createSelfHostedRouterMappingRuntime)({
    signal: AbortSignal.any([lifecycleAbort.signal, controller.signal]),
    discoveryTimeoutMs: Number.parseInt(process.env.SELFHOST_ROUTER_DISCOVERY_TIMEOUT_MS || '4000', 10)
  });
  const createServer = dependencies.createServer || http.createServer;
  const listen = dependencies.listenServer || listenServer;
  const resolvePortRoles = dependencies.getPortRoles || getRequiredSelfHostedPortRoles;
  const mapRouter = dependencies.runRouterMapping || runLiveSelfHostedRouterMapping;
  const fetchToken = dependencies.fetchToken || fetch;
  const unlinkToken = dependencies.unlinkToken || fs.unlink;
  const closeTokenServer = dependencies.closeServer || closeServer;
  const challengeRoot = path.join(paths.webroot, '.well-known', 'acme-challenge');
  await ensureDir(challengeRoot);
  const token = crypto.randomBytes(24).toString('base64url');
  const tokenPath = path.join(challengeRoot, token);
  const tokenValue = crypto.randomBytes(32).toString('base64url');
  await fs.writeFile(tokenPath, tokenValue, { flag: 'wx', mode: 0o640 });
  const server = createServer(async (request, response) => {
    if (request.url !== `/.well-known/acme-challenge/${token}`) {
      response.writeHead(404);
      response.end();
      return;
    }
    try {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(await fs.readFile(tokenPath, 'utf8'));
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  try {
    await listen(server, config.acmeHttpChallengePort);
    const portRoles = resolvePortRoles({
      env: config.env,
      fastifyListenPort: config.localHttpsPort,
      publicHttpsPort: config.publicHttpsPort,
      mediasoupWebRtcPort: config.mediaPort,
      includeAcmeHttpRole: true,
      acmeHttpLocalPort: config.acmeHttpChallengePort,
      acmeHttpPublicPort: 80,
      includeTransportPortRanges: false
    }).filter((role) => role.id === SELF_HOST_PORT_ROLE_ID.ACME_HTTP);
    const mapping = await mapRouter({
      portRoles,
      publicAddress: config.domain,
      signal: controller.signal,
      routerMappingRuntime,
      discoveryTimeoutMs: Number.parseInt(process.env.SELFHOST_ROUTER_DISCOVERY_TIMEOUT_MS || '4000', 10)
    });
    if (mapping.summary?.manualInterventionRequired === true) {
      return { status: 'mapping-failed', portRoles, mapping: mapping.summary };
    }
    const response = await fetchToken(`http://${config.domain}/.well-known/acme-challenge/${token}`, {
      signal: AbortSignal.timeout(Number.parseInt(process.env.SELFHOST_REACHABILITY_TIMEOUT_MS || '60000', 10))
    });
    const body = await response.text();
    if (response.status !== 200 || body !== tokenValue) {
      return { status: 'verification-failed', portRoles, statusCode: response.status };
    }
    return { status: 'verified', portRoles };
  } catch (error) {
    return { status: 'error', error: String(error.message || error) };
  } finally {
    controller.abort();
    const cleanupResults = await Promise.allSettled([
      routerMappingRuntime.stop(),
      unlinkToken(tokenPath),
      closeTokenServer(server)
    ]);
    const cleanupErrors = cleanupResults
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason);
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, 'HTTP-01 preflight cleanup failed');
    }
  }
}

async function fetchGatewayPage(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), parsePositiveInteger(
    process.env.SELFHOST_GATEWAY_PROBE_TIMEOUT_MS,
    3000
  ));
  try {
    return await fetchText(url, {
      signal: controller.signal,
      label: `gateway probe ${url}`
    });
  } finally {
    clearTimeout(timer);
  }
}

function stripHtml(text) {
  return String(text || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function extractGatewayField(text, label) {
  const pattern = new RegExp(`${label}\\s*[:\\-]?\\s*([^:|]{1,80}?)(?=\\s{2,}|\\s[A-Z][A-Za-z ]{2,}:|$)`, 'iu');
  const match = stripHtml(text).match(pattern);
  return match ? match[1].trim() : null;
}

function detectAttText(sysinfoText, firewallText) {
  const combined = `${sysinfoText}\n${firewallText}`;
  return /\b(AT&T|BGW\d+|COMMSCOPE|ARRIS|Pace Plc|NAT\/Gaming|IP Passthrough)\b/iu.test(combined);
}

async function detectAttGateway({ dryRun }) {
  const state = {
    status: dryRun ? 'skipped-dry-run' : 'not-detected',
    gatewayAddress: null,
    interfaceName: null,
    localAddress: null,
    adminUrl: null,
    sysinfoUrl: null,
    firewallUrl: null,
    evidence: {},
    errors: []
  };

  if (dryRun) {
    return state;
  }

  const network = await resolveSelfHostedLocalNetworkContext();
  state.gatewayAddress = network.gatewayAddress || null;
  state.interfaceName = network.interfaceName || null;
  state.localAddress = network.localAddress || null;
  if (!network.gatewayAddress) {
    state.errors.push('No default IPv4 gateway was discovered.');
    return state;
  }

  state.adminUrl = `http://${network.gatewayAddress}/`;
  state.sysinfoUrl = `http://${network.gatewayAddress}/cgi-bin/sysinfo.ha`;
  state.firewallUrl = `http://${network.gatewayAddress}/cgi-bin/firewall.ha`;

  let sysinfoText = '';
  let firewallText = '';
  try {
    sysinfoText = await fetchGatewayPage(state.sysinfoUrl);
  } catch (error) {
    state.errors.push(String(error.message || error));
  }
  try {
    firewallText = await fetchGatewayPage(state.firewallUrl);
  } catch (error) {
    state.errors.push(String(error.message || error));
  }

  state.evidence = {
    manufacturer: extractGatewayField(sysinfoText, 'Manufacturer'),
    modelNumber: extractGatewayField(sysinfoText, 'Model Number'),
    softwareVersion: extractGatewayField(sysinfoText, 'Software Version'),
    packetFilter: extractGatewayField(firewallText, 'Packet Filter'),
    ipPassthrough: extractGatewayField(firewallText, 'IP Passthrough'),
    natDefaultServer: extractGatewayField(firewallText, 'NAT Default Server'),
    firewallAdvanced: extractGatewayField(firewallText, 'Firewall Advanced')
  };

  if (detectAttText(sysinfoText, firewallText)) {
    state.status = 'detected';
  }

  return state;
}

function buildAttManualForwardRules(candidate) {
  return [
    {
      name: 'Speakeasy HTTPS',
      menu: 'Firewall > NAT/Gaming > Custom Services',
      globalPortRange: `${candidate.publicHttpsPort}-${candidate.publicHttpsPort}`,
      baseHostPort: candidate.localHttpsPort,
      protocol: 'TCP'
    },
    {
      name: 'Speakeasy WebRTC TCP',
      menu: 'Firewall > NAT/Gaming > Custom Services',
      globalPortRange: `${candidate.mediaPort}-${candidate.mediaPort}`,
      baseHostPort: candidate.mediaPort,
      protocol: 'TCP'
    },
    {
      name: 'Speakeasy WebRTC UDP',
      menu: 'Firewall > NAT/Gaming > Custom Services',
      globalPortRange: `${candidate.mediaPort}-${candidate.mediaPort}`,
      baseHostPort: candidate.mediaPort,
      protocol: 'UDP'
    }
  ];
}

function printAttManualForwardInstructions({ detection, rules }) {
  console.error('');
  console.error('AT&T gateway detected. Automatic UPnP/NAT-PMP/PCP mapping is not the expected path on this gateway.');
  console.error(`Open ${detection.adminUrl || 'the AT&T gateway admin page'} and create these Firewall > NAT/Gaming rules:`);
  for (const rule of rules) {
    console.error(`- ${rule.name}: Global Port Range ${rule.globalPortRange}, Base Host Port ${rule.baseHostPort}, Protocol ${rule.protocol}`);
  }
  console.error('Then return to NAT/Gaming, assign each custom service to this Speakeasy host, save, and return here.');
  console.error('Use IP Passthrough only if you run a separate downstream router/firewall.');
  console.error('');
}

async function confirmManualForwarding(config) {
  if (config.manualForwardConfirmed) {
    return true;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return false;
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });
  try {
    const answer = await rl.question('After saving the AT&T NAT/Gaming rules, type "ready" to verify: ');
    return answer.trim().toLowerCase() === 'ready';
  } finally {
    rl.close();
  }
}

function firstPortAutomationCandidate(config, portAutomation) {
  const attemptedCandidate = (portAutomation?.attempts || [])
    .find((attempt) => attempt?.status !== 'error')?.candidate;
  return attemptedCandidate || {
    localHttpsPort: config.localHttpsPort,
    publicHttpsPort: config.publicHttpsPort,
    mediaPort: config.mediaPort
  };
}

async function verifyManualForwarding(config, candidate) {
  const portRoles = buildPortRoles(config, candidate);
  let closeProbes = null;
  try {
    closeProbes = await openProbeServers(config, candidate);
    const probeClient = createCheckHostProbeClient({
      baseUrl: process.env.SELFHOST_CHECK_HOST_BASE_URL,
      maxNodes: process.env.SELFHOST_REACHABILITY_MAX_NODES || 3
    });
    const verifier = createReachabilityVerifier(probeClient);
    const verification = await verifier.verify({
      portRoles,
      publicHost: config.domain,
      httpsHealthCheckPath: '/health',
      timeoutMs: Number.parseInt(process.env.SELFHOST_REACHABILITY_TIMEOUT_MS || '60000', 10),
      pollIntervalMs: Number.parseInt(process.env.SELFHOST_REACHABILITY_POLL_INTERVAL_MS || '5000', 10)
    });
    return {
      candidate,
      portRoles,
      verification: {
        summary: verification.summary,
        results: verification.results || []
      },
      status: verification.summary?.manualInterventionRequired === true ? 'verification-failed' : 'verified'
    };
  } finally {
    if (closeProbes) {
      await closeProbes();
    }
  }
}

async function runAttManualForwardFlow(config, { dryRun, detection, portAutomation }) {
  const candidate = firstPortAutomationCandidate(config, portAutomation);
  const rules = buildAttManualForwardRules(candidate);
  const state = {
    status: dryRun ? 'skipped-dry-run' : 'pending',
    gateway: detection,
    candidate,
    rules,
    verification: null
  };

  if (
    dryRun ||
    detection?.status !== 'detected' ||
    portAutomation?.status === 'verified' ||
    portAutomation?.status === 'blocked-prerequisites'
  ) {
    return state;
  }

  printAttManualForwardInstructions({ detection, rules });
  const confirmed = await confirmManualForwarding(config);
  if (!confirmed) {
    state.status = 'blocked-user-confirmation';
    return state;
  }

  const manualVerification = await verifyManualForwarding(config, candidate);
  state.verification = manualVerification.verification;
  state.status = manualVerification.status === 'verified' ? 'verified' : 'blocked';
  if (state.status === 'verified') {
    return {
      ...state,
      selected: candidate,
      portRoles: manualVerification.portRoles
    };
  }
  return state;
}

function buildPortRoles(config, candidate) {
  return getRequiredSelfHostedPortRoles({
    env: config.env,
    fastifyListenPort: candidate.localHttpsPort,
    publicHttpsPort: candidate.publicHttpsPort,
    mediasoupWebRtcPort: candidate.mediaPort,
    includeAcmeHttpRole: false,
    acmeHttpLocalPort: config.acmeHttpChallengePort,
    acmeHttpPublicPort: 80,
    includeTransportPortRanges: false
  });
}

async function listenServer(server, port, host = '0.0.0.0') {
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function closeServer(server) {
  if (!server) {
    return;
  }
  await new Promise((resolve, reject) => {
    try {
      server.close((error) => error ? reject(error) : resolve());
    } catch (error) {
      reject(error);
    }
  });
}

export async function acquireProbeListenerStage(acquisitions, owned) {
  const results = await Promise.allSettled(acquisitions.map((acquire) => acquire()));
  for (const result of results) {
    if (result.status === 'fulfilled') {
      owned.add(result.value);
    }
  }
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) {
    throw failure.reason;
  }
}

export async function closeOwnedProbeServers(owned, closeOwnedServer = closeServer) {
  const results = await Promise.allSettled([...owned].map((server) => closeOwnedServer(server)));
  const errors = results
    .filter((result) => result.status === 'rejected')
    .map((result) => result.reason);
  if (errors.length > 0) {
    throw new AggregateError(errors, 'Failed to close one or more self-host probe listeners');
  }
}

async function openProbeServers(config, candidate) {
  const [cert, key] = await Promise.all([
    fs.readFile(config.certPath),
    fs.readFile(config.keyPath)
  ]);
  const httpsServer = https.createServer({ cert, key }, (request, response) => {
    if (request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('not found');
  });
  const portRoles = buildPortRoles(config, candidate);
  const tcpBindings = portRoles
    .find((role) => role.id === SELF_HOST_PORT_ROLE_ID.MEDIASOUP_WEBRTC_TCP)
    .bindings;
  const udpBindings = portRoles
    .find((role) => role.id === SELF_HOST_PORT_ROLE_ID.MEDIASOUP_WEBRTC_UDP)
    .bindings;
  const tcpServers = tcpBindings
    .map(() => net.createServer((socket) => socket.end()));
  const udpSockets = udpBindings
    .map(() => dgram.createSocket('udp4'));
  const owned = new Set();
  let cleanupPromise = null;
  const cleanup = async () => {
    cleanupPromise ??= closeOwnedProbeServers(owned);
    return await cleanupPromise;
  };
  try {
    await acquireProbeListenerStage([async () => {
      await listenServer(httpsServer, candidate.localHttpsPort);
      return httpsServer;
    }], owned);
    await acquireProbeListenerStage(tcpServers.map((server, index) => async () => {
      await listenServer(server, tcpBindings[index].localPort);
      return server;
    }), owned);
    await acquireProbeListenerStage(udpSockets.map((socket, index) => () => new Promise((resolve, reject) => {
      const onError = (error) => {
        socket.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        socket.off('error', onError);
        resolve(socket);
      };
      socket.once('error', onError);
      socket.once('listening', onListening);
      socket.bind(udpBindings[index].localPort, '0.0.0.0');
    })), owned);
    return cleanup;
  } catch (acquisitionError) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError(
        [acquisitionError, cleanupError],
        'Probe listener acquisition and rollback both failed'
      );
    }
    throw acquisitionError;
  }
}

function createCandidateSets(config) {
  const candidates = [];
  const length = Math.max(
    config.candidates.publicHttpsPorts.length,
    config.candidates.localHttpsPorts.length,
    config.candidates.mediaPorts.length
  );

  for (let index = 0; index < length; index += 1) {
    candidates.push({
      publicHttpsPort: config.candidates.publicHttpsPorts[index] ?? config.candidates.publicHttpsPorts.at(-1),
      localHttpsPort: config.candidates.localHttpsPorts[index] ?? config.candidates.localHttpsPorts.at(-1),
      mediaPort: config.candidates.mediaPorts[index] ?? config.candidates.mediaPorts.at(-1)
    });
  }
  return candidates;
}

function hasNoGatewayAdapters(mappingResult) {
  return Object.values(mappingResult?.discoveryErrors || {}).length > 0 &&
    (mappingResult?.results || []).every((result) => result.status === 'unsupported');
}

async function runGuidedPortAutomation(config, { dryRun, blockers, signal }) {
  if (dryRun) {
    return {
      status: 'skipped-dry-run',
      selected: {
        localHttpsPort: config.localHttpsPort,
        publicHttpsPort: config.publicHttpsPort,
        mediaPort: config.mediaPort
      },
      attempts: [],
      blocker: null
    };
  }

  if (blockers.length > 0) {
    return {
      status: 'blocked-prerequisites',
      selected: null,
      attempts: [],
      blocker: 'port-automation-prerequisites-missing'
    };
  }

  const attempts = [];
  const probeClient = createCheckHostProbeClient({
    baseUrl: process.env.SELFHOST_CHECK_HOST_BASE_URL,
    maxNodes: process.env.SELFHOST_REACHABILITY_MAX_NODES || 3
  });
  const verifier = createReachabilityVerifier(probeClient);
  const routerMappingRuntime = createSelfHostedRouterMappingRuntime({
    signal,
    discoveryTimeoutMs: Number.parseInt(process.env.SELFHOST_ROUTER_DISCOVERY_TIMEOUT_MS || '4000', 10)
  });

  try {
  for (const candidate of createCandidateSets(config)) {
    let closeProbes = null;
    const portRoles = buildPortRoles(config, candidate);
    const attempt = {
      candidate,
      portRoles,
      mapping: null,
      verification: null,
      status: 'pending'
    };

    try {
      closeProbes = await openProbeServers(config, candidate);
      const mapping = await runLiveSelfHostedRouterMapping({
        portRoles,
        publicAddress: config.domain,
        signal,
        routerMappingRuntime,
        discoveryTimeoutMs: Number.parseInt(process.env.SELFHOST_ROUTER_DISCOVERY_TIMEOUT_MS || '4000', 10)
      });
      attempt.mapping = {
        localAddress: mapping.localAddress || null,
        gatewayAddress: mapping.gatewayAddress || null,
        interfaceName: mapping.interfaceName || null,
        discoveryErrors: mapping.discoveryErrors || {},
        summary: mapping.summary,
        results: mapping.results || []
      };

      if (mapping.summary?.manualInterventionRequired === true) {
        attempt.status = 'mapping-failed';
        attempts.push(attempt);
        if (hasNoGatewayAdapters(mapping)) {
          break;
        }
        continue;
      }

      const verification = await verifier.verify({
        portRoles,
        publicHost: config.domain,
        httpsHealthCheckPath: '/health',
        timeoutMs: Number.parseInt(process.env.SELFHOST_REACHABILITY_TIMEOUT_MS || '60000', 10),
        pollIntervalMs: Number.parseInt(process.env.SELFHOST_REACHABILITY_POLL_INTERVAL_MS || '5000', 10)
      });
      attempt.verification = {
        summary: verification.summary,
        results: verification.results || []
      };

      if (verification.summary?.manualInterventionRequired === true) {
        attempt.status = 'verification-failed';
        attempts.push(attempt);
        continue;
      }

      attempt.status = 'verified';
      attempts.push(attempt);
      return {
        status: 'verified',
        selected: candidate,
        attempts,
        portRoles,
        blocker: null
      };
    } catch (error) {
      attempt.status = 'error';
      attempt.error = String(error.message || error);
      attempts.push(attempt);
    } finally {
      if (closeProbes) {
        await closeProbes();
      }
    }
  }

  return {
    status: 'blocked',
    selected: null,
    attempts,
    blocker: 'public-port-verification-failed'
  };
  } finally {
    await routerMappingRuntime.stop();
  }
}

function applyVerifiedPorts(config, selected) {
  if (!selected) {
    return;
  }
  config.localHttpsPort = selected.localHttpsPort;
  config.publicHttpsPort = selected.publicHttpsPort;
  config.mediaPort = selected.mediaPort;
  config.publicOrigin = httpsOrigin(config.domain, selected.publicHttpsPort);
  config.env.BETTER_AUTH_URL = config.publicOrigin;
  config.env.CLIENT_ORIGIN = config.publicOrigin;
  config.env.FASTIFY_LISTEN_PORT = selected.localHttpsPort;
  config.env.SELFHOST_PUBLIC_HTTPS_PORT = selected.publicHttpsPort;
  config.env.MEDIASOUP_WEBRTC_PORT = selected.mediaPort;
}

function portAutomationIsFinal(portAutomation) {
  return ['verified', 'verified-manual-forward', 'skipped-dry-run'].includes(portAutomation?.status);
}

function reachabilityStatus(portAutomation) {
  if (portAutomation?.status === 'verified' || portAutomation?.status === 'verified-manual-forward') {
    return 'verified';
  }
  if (portAutomation?.status === 'blocked') {
    return 'blocked';
  }
  return 'pending-verification';
}

function mergeManualForwardIntoPortAutomation(portAutomation, manualForward) {
  if (manualForward?.status !== 'verified') {
    return portAutomation;
  }

  return {
    ...portAutomation,
    status: 'verified-manual-forward',
    selected: manualForward.selected,
    portRoles: manualForward.portRoles,
    blocker: null,
    attempts: [
      ...(portAutomation?.attempts || []),
      {
        candidate: manualForward.selected,
        portRoles: manualForward.portRoles,
        mapping: {
          method: 'manual',
          gateway: manualForward.gateway,
          rules: manualForward.rules
        },
        verification: manualForward.verification,
        status: 'verified-manual-forward'
      }
    ]
  };
}

function guidedStates(config, paths, blockers, portAutomation, ddnsState, tlsState, attGatewayState, manualForwardState) {
  const selectedPorts = {
    localHttpsPort: config.localHttpsPort,
    publicHttpsPort: config.publicHttpsPort,
    mediasoupWebRtcPort: config.mediaPort,
    acmeHttpChallengePort: config.tlsChallengeType === 'http-01' ? config.acmeHttpChallengePort : null
  };
  const portsAreFinal = portAutomationIsFinal(portAutomation);
  const serviceStartAllowed = blockers.length === 0 && portsAreFinal && tlsState?.serviceStartAllowed === true;

  return {
    bootstrapState: {
      mode: 'guided',
      nodeVersion: SELF_HOST_CONTRACT.nodeVersion,
      installRoot: paths.installRoot,
      dataRoot: paths.dataRoot,
      database: {
        type: 'sqlite',
        path: paths.sqlitePath
      },
      security: {
        betterAuthSecret: {
          source: config.betterAuthSecretSource
        }
      },
      generatedAt: new Date().toISOString()
    },
    ddnsState,
    tlsState: {
      ...tlsState,
      publicOrigin: config.publicOrigin,
      serviceStartAllowed
    },
    portState: {
      mode: 'guided',
      selected: portsAreFinal ? selectedPorts : null,
      tentativeSelected: selectedPorts,
      preferences: SELF_HOST_CONTRACT.portPreferences,
      autoMapRequested: true,
      automationStatus: portAutomation?.status || 'pending',
      serverEnvWritten: serviceStartAllowed,
      portRoles: portAutomation?.portRoles || null,
      attempts: portAutomation?.attempts || [],
      attGateway: attGatewayState,
      manualForward: manualForwardState,
      externalReachability: {
        status: reachabilityStatus(portAutomation),
        note: 'Guided mode supports custom public HTTPS ports because residential ISPs often block 80 and 443.'
      },
      optionalMediasoupRange: null
    }
  };
}

async function main() {
  const parsed = parseKeyValueArgs(process.argv.slice(2));
  for (const key of ['ddns-token', 'better-auth-secret', 'better-auth-secrets']) {
    if (parsed.flags.has(key) || parsed.values.has(key)) {
      throw new Error(`--${key} is not accepted; provide secrets through an environment file`);
    }
  }
  const dryRun = parsed.flags.has('dry-run');
  const installRoot = optionalValue(parsed, 'install-root', SELF_HOST_CONTRACT.installRoot);
  const saved = await readSavedLinuxInstall({ installRoot, parsed });
  const dataRoot = saved === null ? optionalValue(parsed, 'data-root', SELF_HOST_CONTRACT.dataRoot) : saved.dataRoot;
  const mode = parseMode(optionalValue(parsed, 'mode', saved === null ? 'guided' : saved.bootstrapState.mode));
  if (saved !== null && mode !== saved.bootstrapState.mode) throw selfHostSavedStateInvalid(saved.bootstrapStatePath, `this server was set up in ${saved.bootstrapState.mode} mode`);
  const toolRoot = optionalValue(parsed, 'tool-root', null);
  const paths = canonicalPaths({ installRoot, dataRoot, toolRoot });
  if (mode === 'cloud') {
    const state = await runCloudSetup(parsed, paths, saved, dryRun);
    console.log(JSON.stringify({ ok: true, dryRun, ...state }, null, 2));
    return;
  }
  const certbotRunner = createCertbotRunner(parsed);
  const hostSysctlContext = parseHostSysctlContext(parsed);
  const blockers = [];
  let portAutomation = null;
  let ddnsState = null;
  let tlsState = null;
  let attGatewayState = null;
  let manualForwardState = null;
  let advancedConfig = null;
  let hostNetworkTuningState = mode === 'advanced' ? advancedSysctlState() : null;

  await ensureDir(paths.dataRoot);
  await ensureDir(paths.controlRoot);
  await ensureDir(paths.configRoot);
  await ensureDir(paths.certRoot);
  await ensureDir(paths.webroot);
  await ensureDir(paths.certbotWorkRoot);
  await ensureDir(paths.certbotLogsRoot);

  if (mode === 'guided') {
    const config = await buildGuidedConfig(parsed, paths, saved);
    attGatewayState = await detectAttGateway({ dryRun });
    ddnsState = await runGuidedDdnsAutomation(config, { dryRun, blockers });
    tlsState = await ensureGuidedCertificate(config, paths, { dryRun, blockers, certbotRunner });
    if (!dryRun && tlsState.serviceStartAllowed !== true) {
      await assertExistingFile(config.certPath, 'TLS certificate', blockers);
      await assertExistingFile(config.keyPath, 'TLS private key', blockers);
    }
    config.reuseSavedPortState = saved !== null
      && portAutomationIsFinal({ status: saved.portState?.automationStatus })
      && saved.portState.selected?.localHttpsPort === config.localHttpsPort
      && saved.portState.selected?.publicHttpsPort === config.publicHttpsPort
      && saved.portState.selected?.mediasoupWebRtcPort === config.mediaPort
      && saved.portState.selected?.acmeHttpChallengePort === (config.tlsChallengeType === 'http-01' ? config.acmeHttpChallengePort : null)
      && saved.values.get('DOMAIN') === config.domain;
    if (config.reuseSavedPortState) {
      portAutomation = { status: saved.portState.automationStatus, selected: { localHttpsPort: config.localHttpsPort, publicHttpsPort: config.publicHttpsPort, mediaPort: config.mediaPort }, portRoles: saved.portState.portRoles, attempts: saved.portState.attempts, blocker: null };
    } else {
      portAutomation = await runGuidedPortAutomation(config, {
        dryRun,
        blockers,
        signal: lifecycleAbort.signal
      });
      manualForwardState = await runAttManualForwardFlow(config, {
        dryRun,
        detection: attGatewayState,
        portAutomation
      });
      portAutomation = mergeManualForwardIntoPortAutomation(portAutomation, manualForwardState);
    }
    if (portAutomation.selected && portAutomationIsFinal(portAutomation)) {
      applyVerifiedPorts(config, portAutomation.selected);
    }
    if (portAutomation.blocker) {
      blockers.push(portAutomation.blocker);
    }
    const states = guidedStates(
      config,
      paths,
      blockers,
      portAutomation,
      ddnsState,
      tlsState,
      attGatewayState,
      manualForwardState
    );
    const preservedLines = saved === null ? [] : saved.entries.filter(({ key }) => !Object.hasOwn(config.env, key)).map(({ raw }) => raw);
    if (states.portState.serverEnvWritten) {
      await writeJson(paths.bootstrapStatePath, states.bootstrapState);
      await writeJson(paths.ddnsStatePath, states.ddnsState);
      await writeJson(paths.tlsStatePath, states.tlsState);
      if (!config.reuseSavedPortState) await writeJson(paths.portStatePath, states.portState);
      await writeEnv(paths.envPath, config.env, preservedLines);
    } else if (saved === null) {
      await writeJson(paths.bootstrapStatePath, states.bootstrapState);
      await writeJson(paths.ddnsStatePath, states.ddnsState);
      await writeJson(paths.tlsStatePath, states.tlsState);
      await writeJson(paths.portStatePath, states.portState);
    }
  } else {
    const configRef = buildAdvancedConfig(parsed);
    advancedConfig = await resolveAdvancedConfig(configRef, paths, { hostSysctlContext, saved });
    const { config } = advancedConfig;
    assertSavedSecret(saved, config.serverEnv.BETTER_AUTH_SECRET);
    if (advancedConfig.applyHostSysctlRequested) {
      hostNetworkTuningState = await applyAdvancedHostSysctl(paths, { dryRun });
      config.bootstrapState.hostNetworkTuning = hostNetworkTuningState;
      config.portState.hostNetworkTuning = hostNetworkTuningState;
      if (advancedConfig.generated) {
        await writeJson(advancedConfig.configPath, config);
      }
    } else {
      printAdvancedSysctlNotice({ hostSysctlContext });
    }
    await writeJson(paths.bootstrapStatePath, config.bootstrapState);
    await writeJson(paths.ddnsStatePath, config.ddnsState);
    await writeJson(paths.tlsStatePath, config.tlsState);
    await writeJson(paths.portStatePath, config.portState);
    await writeEnv(paths.envPath, config.serverEnv);
  }

  const result = {
    ok: blockers.length === 0,
    mode,
    dryRun,
    paths,
    ddnsState,
    tlsState,
    portAutomation,
    attGatewayState,
    manualForwardState,
    advancedConfig: advancedConfig === null
      ? null
      : {
          configPath: advancedConfig.configPath,
          generated: advancedConfig.generated,
          generatedMode: advancedConfig.generatedMode || null
        },
    hostNetworkTuning: hostNetworkTuningState,
    blockers
  };
  console.log(JSON.stringify(result, null, 2));
  if (blockers.length > 0 && !dryRun) {
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().finally(() => {
    lifecycleAbort.abort();
  }).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

export { openProbeServers, runHttp01Preflight };
