import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { MEDIASOUP_DEFAULT_WEBRTC_PORT } from '../../mediasoupServer/lib/mediasoupPortPlan.js';
import { SELF_HOST_PUBLIC_HTTPS_DEFAULT_PORT } from '../../shared/selfHostPortContract.mjs';
import { getSelfHostDdnsProvider, listSelfHostDnsChallengeProviders } from '../../mediasoupServer/lib/selfHosted/ddns.js';

export const SELF_HOST_CONTRACT = Object.freeze({
  nodeVersion: '24.22.3',
  installRoot: '/opt/speakeasy-self-host',
  dataRoot: '/var/lib/speakeasy-self-host',
  serviceName: 'speakeasy-self-host',
  portPreferences: Object.freeze({
    preferredPublicHttps: SELF_HOST_PUBLIC_HTTPS_DEFAULT_PORT,
    defaultLocalHttps: SELF_HOST_PUBLIC_HTTPS_DEFAULT_PORT,
    defaultPublicHttps: SELF_HOST_PUBLIC_HTTPS_DEFAULT_PORT,
    defaultMedia: MEDIASOUP_DEFAULT_WEBRTC_PORT,
    httpChallenge: 80,
    httpChallengeCandidates: Object.freeze([
      80,
      8080,
      8081,
      8082,
      8083,
      8084,
      8085,
      8086,
      8087,
      8088,
      8089,
      18080,
      18081,
      18082,
      18083,
      18084,
      18085,
      18086,
      18087,
      18088,
      18089
    ]),
    publicHttpsCandidates: Object.freeze([
      8443,
      9443,
      10443,
      11443,
      12443,
      13443,
      14443,
      15443,
      16443,
      17443,
      18443,
      19443,
      20443,
      21443,
      22443,
      23443,
      24443,
      25443,
      26443,
      27443,
      28443,
      29443,
      443,
      4443
    ]),
    localHttpsCandidates: Object.freeze([
      8443,
      9443,
      10443,
      11443,
      12443,
      13443,
      14443,
      15443,
      16443,
      17443,
      18443,
      19443,
      20443,
      21443,
      22443,
      23443,
      24443,
      25443,
      26443,
      27443,
      28443,
      29443,
      443,
      4443
    ]),
    mediaCandidates: Object.freeze([
      MEDIASOUP_DEFAULT_WEBRTC_PORT,
      45454,
      46464,
      47474,
      48484,
      49494,
      50444,
      51444,
      52444,
      53444
    ])
  }),
  stateFiles: Object.freeze({
    env: 'server.env',
    bootstrap: 'bootstrap-state.json',
    ddns: 'ddns-state.json',
    tls: 'tls-state.json',
    port: 'port-state.json'
  }),
  sysctlTuning: Object.freeze({
    filePath: '/etc/sysctl.d/99-webrtc-tuning.conf',
    values: Object.freeze({
      'net.core.rmem_max': 33554432,
      'net.core.wmem_max': 33554432,
      'net.core.netdev_max_backlog': 5000,
      'net.ipv4.udp_rmem_min': 131072,
      'net.ipv4.udp_wmem_min': 131072
    })
  })
});

export function parseKeyValueArgs(argv) {
  const parsed = {
    flags: new Set(),
    values: new Map()
  };

  for (const arg of argv) {
    if (!arg.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    if (eq === -1) {
      parsed.flags.add(body);
      continue;
    }
    parsed.values.set(body.slice(0, eq), body.slice(eq + 1));
  }

  return parsed;
}

export function requireValue(parsed, key) {
  const value = parsed.values.get(key);
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`--${key}=... is required`);
  }
  return value;
}

export function optionalValue(parsed, key, defaultValue) {
  const value = parsed.values.get(key);
  return value === undefined ? defaultValue : value;
}

export async function ensureDir(dirPath) {
  await fs.mkdir(dirPath, { recursive: true, mode: 0o750 });
}

export async function writeJson(filePath, value) {
  await writeAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export async function writeEnv(filePath, entries, preservedLines = []) {
  for (const key of Object.keys(entries)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) {
      throw new Error(`Invalid environment key: ${key}`);
    }
  }
  const lines = Object.entries(entries).map(([key, value]) => `${key}=${quoteEnvValue(key, value)}`);
  await writeAtomic(filePath, `${[...lines, ...preservedLines].join('\n')}\n`);
}

async function writeAtomic(filePath, contents) {
  const parentPath = path.dirname(filePath);
  await assertTrustedParentPath(parentPath);
  const tempPath = path.join(
    parentPath,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(16).toString('hex')}.tmp`
  );
  let handle;
  try {
    handle = await fs.open(
      tempPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
      0o640
    );
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tempPath, filePath);
    const parentHandle = await fs.open(parentPath, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
    try {
      await parentHandle.sync();
    } finally {
      await parentHandle.close();
    }
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

async function assertTrustedParentPath(parentPath) {
  const resolved = path.resolve(parentPath);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const component of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Atomic write parent is not a trusted directory: ${current}`);
    }
    if ((stat.mode & 0o002) !== 0 && current !== '/tmp') {
      throw new Error(`Atomic write parent is world-writable: ${current}`);
    }
  }
}

function quoteEnvValue(key, value) {
  const stringValue = String(value);
  if (/^[A-Za-z0-9_./:@,+=-]*$/u.test(stringValue)) {
    return stringValue;
  }
  if (/['\r\n]/u.test(stringValue)) {
    throw Object.assign(new Error(`${key} contains a single quote or a line break, which server.env cannot store`), {
      code: 'SELF_HOST_ENV_VALUE_UNREPRESENTABLE'
    });
  }
  return `'${stringValue}'`;
}

export function canonicalPaths({ installRoot, dataRoot, toolRoot = null }) {
  const resolvedInstallRoot = path.resolve(installRoot);
  const resolvedDataRoot = path.resolve(dataRoot);
  if (
    resolvedInstallRoot === resolvedDataRoot
    || resolvedInstallRoot.startsWith(`${resolvedDataRoot}${path.sep}`)
    || resolvedDataRoot.startsWith(`${resolvedInstallRoot}${path.sep}`)
  ) {
    throw new Error('installRoot and dataRoot must be disjoint paths');
  }
  const appRoot = path.join(installRoot, 'app');
  const controlRoot = path.join(installRoot, 'control');
  const configRoot = path.join(installRoot, 'config');
  const resolvedToolRoot = toolRoot || appRoot;
  const selfHostToolRoot = path.join(resolvedToolRoot, 'scripts', 'self-host');

  return {
    installRoot,
    dataRoot,
    appRoot,
    controlRoot,
    configRoot,
    selfHostToolRoot,
    toolRoot: resolvedToolRoot,
    nodePath: path.join(installRoot, 'node', 'bin', 'node'),
    envPath: path.join(configRoot, SELF_HOST_CONTRACT.stateFiles.env),
    bootstrapStatePath: path.join(dataRoot, SELF_HOST_CONTRACT.stateFiles.bootstrap),
    ddnsStatePath: path.join(dataRoot, SELF_HOST_CONTRACT.stateFiles.ddns),
    tlsStatePath: path.join(dataRoot, SELF_HOST_CONTRACT.stateFiles.tls),
    portStatePath: path.join(dataRoot, SELF_HOST_CONTRACT.stateFiles.port),
    sqlitePath: path.join(dataRoot, 'speakeasy.sqlite'),
    certRoot: path.join(controlRoot, 'certs'),
    certbotCliConfigPath: path.join(controlRoot, 'certbot-cli.ini'),
    webroot: path.join(controlRoot, 'certbot-webroot'),
    certbotWorkRoot: path.join(controlRoot, 'certbot-work'),
    certbotLogsRoot: path.join(controlRoot, 'certbot-logs'),
    dnsHookPaths: Object.freeze(Object.fromEntries(listSelfHostDnsChallengeProviders().map((provider) => [
      provider,
      path.join(selfHostToolRoot, `${getSelfHostDdnsProvider(provider).dnsHook}.mjs`)
    ])))
  };
}

export async function assertExistingFile(filePath, label, blockers) {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      blockers.push(`${label} exists but is not a file: ${filePath}`);
    }
  } catch {
    blockers.push(`${label} is required before service start: ${filePath}`);
  }
}

export async function partitionSysctlTuningValues(values, procSysRoot) {
  const applicable = {};
  const skipped = [];
  for (const [key, value] of Object.entries(values)) {
    const stat = await fs.stat(path.join(procSysRoot, ...key.split('.')))
      .catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
    if (stat === null) {
      skipped.push({ key, reason: 'absent' });
    } else if ((stat.mode & 0o200) === 0) {
      skipped.push({ key, reason: 'read-only' });
    } else {
      applicable[key] = value;
    }
  }
  return { applicable, skipped };
}

export function renderSysctlTuning(values) {
  const lines = [
    '# Speakeasy WebRTC host network tuning',
    '# Applied by the Linux self-host installer for high-throughput UDP media.',
    ...Object.entries(values).map(([key, value]) => `${key} = ${value}`)
  ];
  return `${lines.join('\n')}\n`;
}
