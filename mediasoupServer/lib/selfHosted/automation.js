import { removeAcmeChallengeToken, writeAcmeChallengeToken } from './acmeChallengeStore.js';
import { createCertbotHelper } from './certbotCommands.js';
import { createWindowsAcmeHelper } from './windowsAcmeClient.js';
import { createCheckHostProbeClient } from './checkHostProbe.js';
import { resolveDdnsTokenFromEnv } from './ddnsSecret.js';
import {
  SELF_HOST_PORT_ROLE_ID,
  getRequiredSelfHostedPortRoles,
  getSelfHostedPortRole
} from './portRoles.js';
import { resolvePublicIpv4 } from './publicIp.js';
import { createReachabilityVerifier } from './reachabilityVerifier.js';
import { runLiveSelfHostedRouterMapping } from './routerMappingRuntime.js';
import { getSelfHostDdnsProvider, listSelfHostDnsChallengeProviders, syncSelfHostedDdns } from './ddns.js';
import { readJsonState, updateJsonState, writeJsonState } from './stateStore.js';
import { getSelfHostedRuntimePaths, isSelfHostedMode } from '../selfHostedRuntimePaths.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  TLS_RENEWAL_WINDOW_MS,
  readTlsPairFiles,
  resolveTlsReadPaths
} from './tlsCertificateValidity.js';

export const SELF_HOST_REACHABILITY_SCOPE = Object.freeze({
  ACME_HTTP: 'acme-http',
  ALL_SERVICES: 'all-services'
});

export const TLS_ARTIFACT_RENEWAL_STATE = Object.freeze({
  MISSING: 'missing',
  RENEWABLE: 'renewable',
  CURRENT: 'current'
});

function toIsoString(value = Date.now()) {
  return new Date(value).toISOString();
}

function toErrorMessage(error) {
  if (!error) {
    return null;
  }

  return String(error.message || error);
}

function parseBoolean(value, fallback = false) {
  if (value == null || value === '') {
    return fallback;
  }

  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }

  return fallback;
}

function parsePositiveInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function tlsArtifactRenewalState(tlsState, runtimePaths, env, domain, nowMs = Date.now()) {
  const { certificatePath: certPath, privateKeyPath: keyPath } = resolveTlsReadPaths(tlsState, env, runtimePaths);

  if (!certPath || !keyPath || !fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
    return TLS_ARTIFACT_RENEWAL_STATE.MISSING;
  }

  const status = readTlsPairFiles(certPath, keyPath, domain, nowMs);
  if (!status.ok || !tlsState.lastProvisionedAt) return TLS_ARTIFACT_RENEWAL_STATE.MISSING;
  const { notAfterMs } = status;
  return notAfterMs - nowMs <= TLS_RENEWAL_WINDOW_MS
    ? TLS_ARTIFACT_RENEWAL_STATE.RENEWABLE
    : TLS_ARTIFACT_RENEWAL_STATE.CURRENT;
}

function describeTlsArtifactProblem(certPath, keyPath, domain, nowMs) {
  const status = readTlsPairFiles(certPath, keyPath, domain, nowMs);
  return status.ok ? null : status;
}

export function resolveConfiguredTlsDomain(bootstrapState, env, tlsState) {
  return String(bootstrapState.publicHostname || env.DOMAIN || tlsState.hostname || '').trim();  
}

function describeAcmeHttpReachability(result) {
  const verification = result?.state?.verification;
  if (!verification) return null;
  if (verification.blocker === 'ddns-update-failed') return 'Dynamic DNS did not update.';
  if (verification.blocker === 'router-port-mapping-failed') return 'Router port mapping did not complete.';
  if (verification.error) return `check-host.net could not be queried: ${verification.error}.`;
  const results = verification.results?.filter(row => row.roleId === SELF_HOST_PORT_ROLE_ID.ACME_HTTP) ?? [];
  if (!results.length) return null;
  const unreachable = results.filter(row => row.blocking).length;
  return unreachable > 0
    ? `check-host.net reported port 80 on ${verification.publicHost} unreachable from ${unreachable} of ${results.length} locations.`
    : `check-host.net reported port 80 on ${verification.publicHost} reachable.`;
}

function resolveTlsProvisionBlocker(provisionResult, artifactProblem) {
  if (provisionResult.promotionError) {
    return 'tls-artifact-promotion-failed';
  }
  if (provisionResult.ok !== true) {
    return 'tls-issue-failed';
  }

  return artifactProblem === null ? null : 'tls-artifact-promotion-failed';
}

export function resolveTlsChallengeType(bootstrapState, env = process.env) {
  const explicit = String(
    env.SELFHOST_TLS_CHALLENGE_TYPE ||
    bootstrapState?.tls?.challengeType ||
    ''  
  ).trim().toLowerCase();

  return explicit === 'dns-01' ? 'dns-01' : 'http-01';
}

function formatProviderList(providers) {
  return providers.length > 1
    ? `${providers.slice(0, -1).join(', ')} and ${providers.at(-1)}`
    : providers.join('');
}

export function getTlsProviderEligibility(bootstrapState, env) {
  const supportedProviders = listSelfHostDnsChallengeProviders();
  const configuredProvider = env.DDNS_PROVIDER || bootstrapState?.ddns?.provider;
  const provider = String(configuredProvider || '').trim().toLowerCase();
  if (resolveTlsChallengeType(bootstrapState, env) !== 'dns-01' || supportedProviders.includes(provider)) {
    return null;
  }

  return {
    ok: false,
    skipped: false,
    blocker: 'dns-challenge-provider-unsupported',
    error: `Automatic DNS validation supports ${formatProviderList(supportedProviders)}. Configure a supported provider with its credentials, or select HTTP validation and make public port 80 reachable.`
  };
}

function resolveSelfHostToolPath(relativeSegments = []) {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'scripts',
    'self-host',
    ...relativeSegments
  );
}

function quotePosixShellArgument(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function resolveDnsHookPaths(options = {}) {
  const env = options.env || process.env;
  const platform = normalizePlatform(options.platform || process.platform);
  const provider = String(options.provider ?? '').trim().toLowerCase();
  const dnsHook = getSelfHostDdnsProvider(provider)?.dnsHook;
  if (!dnsHook) {
    throw new Error(`DDNS provider "${provider}" has no DNS-01 hook.`);
  }
  const explicitBasePath = String(
    env[`SELFHOST_${provider.toUpperCase()}_HOOK_PATH`] || env.SELFHOST_DDNS_HOOK_PATH || ''  
  ).trim();

  if (platform === 'win32') {
    const hookScriptPath = explicitBasePath || resolveSelfHostToolPath([`${dnsHook}.cmd`]);
    return {
      winAcmeScriptPath: hookScriptPath,
      certbotAuthHookCommand: `${hookScriptPath} certbot-auth`,
      certbotCleanupHookCommand: `${hookScriptPath} certbot-cleanup`
    };
  }

  const hookCommand = explicitBasePath || `${quotePosixShellArgument(process.execPath)} ${quotePosixShellArgument(resolveSelfHostToolPath([`${dnsHook}.mjs`]))}`;
  return {
    winAcmeScriptPath: hookCommand,
    certbotAuthHookCommand: `${hookCommand} certbot-auth`,
    certbotCleanupHookCommand: `${hookCommand} certbot-cleanup`
  };
}

const DEFAULT_PUBLIC_IP_TIMEOUT_MS = 10_000;
const DEFAULT_DDNS_TIMEOUT_MS = 10_000;
const DEFAULT_DDNS_REASSERT_INTERVAL_MS = 6 * 60 * 60 * 1000;

function isDdnsRecordCurrent(state, { provider, hostname, ipAddress, nowMs, reassertIntervalMs }) {
  const sinceSuccessMs = nowMs - Date.parse(String(state?.lastSuccessfulUpdateAt ?? ''));
  return state?.status === 'updated'
    && !state.blocker
    && state.provider === provider
    && state.hostname === hostname
    && state.lastKnownPublicIp === ipAddress
    && sinceSuccessMs >= 0
    && sinceSuccessMs < reassertIntervalMs;
}

function normalizePlatform(platform = process.platform) {
  const normalized = String(platform || '').trim().toLowerCase();
  return normalized === 'windows' ? 'win32' : normalized;
}

function createDefaultTlsHelper(options = {}) {
  return normalizePlatform(options.platform || process.platform) === 'win32'
    ? createWindowsAcmeHelper(options.windowsAcmeDeps)
    : createCertbotHelper(options.certbotDeps);
}

function getBootstrapState(runtimePaths) {
  return readJsonState(runtimePaths.bootstrapConfigPath, {
    schemaVersion: 1,
    contractId: 'speakeasy-self-host-bootstrap',
    sharedRuntimeContractId: 'speakeasy-self-host-packaged-runtime',
    bootstrapStatus: 'pending',
    lastCompletedStep: null,
    pendingBlockers: []
  });
}

function buildBlockerSet(bootstrapState) {
  return new Set(Array.isArray(bootstrapState.pendingBlockers) ? bootstrapState.pendingBlockers : []);
}

function persistBootstrapState(runtimePaths, bootstrapState, nextFields) {
  return updateJsonState(
    runtimePaths.bootstrapConfigPath,
    (currentValue) => ({
      ...bootstrapState,
      ...currentValue,
      ...nextFields,
      pendingBlockers: Array.from(buildBlockerSet({
        ...bootstrapState,
        ...currentValue,
        ...nextFields
      })).sort()
    }),
    bootstrapState
  );
}

function hasOwn(value, key) {
  return Boolean(value) && Object.prototype.hasOwnProperty.call(value, key);
}

function buildBootstrapDdnsSummary(bootstrapState, ddnsState) {
  const summary = {
    ...(bootstrapState?.ddns || {})
  };

  if (!ddnsState) {
    return summary;
  }

  for (const key of [
    'mode',
    'provider',
    'hostname',
    'status',
    'lastKnownPublicIp',
    'lastSuccessfulUpdateAt',
    'updatedAt',
    'operation',
    'blocker',
    'error'
  ]) {
    if (hasOwn(ddnsState, key)) {
      summary[key] = ddnsState[key];
    }
  }

  return summary;
}

function buildBootstrapTlsSummary(bootstrapState, tlsState) {
  const summary = {
    ...(bootstrapState?.tls || {})
  };

  if (!tlsState) {
    return summary;
  }

  if (hasOwn(tlsState, 'mode')) {
    summary.provider = tlsState.mode;
  }
  if (hasOwn(tlsState, 'challengeType')) {
    summary.challengeType = tlsState.challengeType;
  }
  if (hasOwn(tlsState, 'hostname')) {
    summary.hostname = tlsState.hostname;
  }
  if (hasOwn(tlsState, 'status')) {
    summary.status = tlsState.status;
  }
  if (hasOwn(tlsState, 'certificatePath')) {
    summary.fullchainPath = tlsState.certificatePath;
  }
  if (hasOwn(tlsState, 'privateKeyPath')) {
    summary.privateKeyPath = tlsState.privateKeyPath;
  }
  if (hasOwn(tlsState, 'lastProvisionedAt')) {
    summary.lastProvisionedAt = tlsState.lastProvisionedAt;
  }
  summary.reachabilityDiagnostic = tlsState.reachabilityDiagnostic ?? null;
  summary.promotionRefusal = tlsState.promotionRefusal ?? null;
  if (hasOwn(tlsState, 'lastRenewalAttemptAt')) {
    summary.lastRenewalAttemptAt = tlsState.lastRenewalAttemptAt;
  }
  if (hasOwn(tlsState, 'updatedAt')) {
    summary.updatedAt = tlsState.updatedAt;
  }
  if (hasOwn(tlsState, 'blocker')) {
    summary.blocker = tlsState.blocker;
  }
  if (hasOwn(tlsState, 'error')) {
    summary.error = tlsState.error;
  }

  return summary;
}

function buildBootstrapNetworkSummary(bootstrapState, portState) {
  const summary = {
    ...(bootstrapState?.network || {})
  };

  if (!portState) {
    return summary;
  }

  for (const key of [
    'mappingStatus',
    'verificationStatus',
    'portRoles',
    'requiredPortBindings',
    'requiredPortRanges',
    'httpChallengeServer',
    'mapping',
    'verification'
  ]) {
    if (hasOwn(portState, key)) {
      summary[key] = portState[key];
    }
  }

  return summary;
}

function setBootstrapBlockers(bootstrapState, blockers, removals = []) {
  const nextBlockers = buildBlockerSet(bootstrapState);

  for (const blocker of removals) {
    nextBlockers.delete(blocker);
  }

  for (const blocker of blockers) {
    if (blocker) {
      nextBlockers.add(blocker);
    }
  }

  return {
    ...bootstrapState,
    pendingBlockers: Array.from(nextBlockers).sort()
  };
}

function readConfiguredTlsEmail(runtimePaths, env) {
  const bootstrapState = getBootstrapState(runtimePaths);
  return String(
    env.CERTBOT_EMAIL ||
    bootstrapState?.tls?.email ||
    ''  
  ).trim();
}

function getDefaultPortState(runtimePaths, bootstrapState, env) {
  const fallbackPortRoles = Array.isArray(bootstrapState?.network?.portRoles)
    ? bootstrapState.network.portRoles
    : getRequiredSelfHostedPortRoles({ env });

  return {
    version: 1,
    updatedAt: null,
    mappingStatus: 'pending',
    verificationStatus: 'pending',
    portRoles: fallbackPortRoles,
    requiredPortBindings: Array.isArray(bootstrapState?.network?.requiredPortBindings)
      ? bootstrapState.network.requiredPortBindings
      : [],
    requiredPortRanges: Array.isArray(bootstrapState?.network?.requiredPortRanges)
      ? bootstrapState.network.requiredPortRanges
      : []
  };
}

function readPortState(runtimePaths, bootstrapState, env) {
  return readJsonState(
    runtimePaths.portStatePath,
    getDefaultPortState(runtimePaths, bootstrapState, env)
  );
}

function resolvePortRoles(portState, bootstrapState, env) {
  if (Array.isArray(portState?.portRoles) && portState.portRoles.length > 0) {
    return portState.portRoles;
  }

  if (Array.isArray(bootstrapState?.network?.portRoles) && bootstrapState.network.portRoles.length > 0) {
    return bootstrapState.network.portRoles;
  }

  return getRequiredSelfHostedPortRoles({ env });
}

function normalizeReachabilityScope(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (
    normalized !== SELF_HOST_REACHABILITY_SCOPE.ACME_HTTP &&
    normalized !== SELF_HOST_REACHABILITY_SCOPE.ALL_SERVICES
  ) {
    throw new TypeError(
      `reachabilityScope must be "${SELF_HOST_REACHABILITY_SCOPE.ACME_HTTP}" or "${SELF_HOST_REACHABILITY_SCOPE.ALL_SERVICES}".`
    );
  }

  return normalized;
}

function resolveScopedPortRoles(scope, portState, bootstrapState, env) {
  if (scope === SELF_HOST_REACHABILITY_SCOPE.ALL_SERVICES) {
    return resolvePortRoles(portState, bootstrapState, env);
  }

  const acmeHttpRole = getSelfHostedPortRole(
    getRequiredSelfHostedPortRoles({ env, includeAcmeHttpRole: true }),
    SELF_HOST_PORT_ROLE_ID.ACME_HTTP
  );
  if (!acmeHttpRole) {
    throw new Error('The ACME HTTP port role is required for acme-http reachability verification.');
  }

  return [acmeHttpRole];
}

function updatePortState(runtimePaths, bootstrapState, env, nextFields) {
  return updateJsonState(
    runtimePaths.portStatePath,
    (currentValue) => ({
      ...getDefaultPortState(runtimePaths, bootstrapState, env),
      ...currentValue,
      ...nextFields,
      updatedAt: nextFields.updatedAt || currentValue?.updatedAt || new Date().toISOString()  
    }),
    getDefaultPortState(runtimePaths, bootstrapState, env)
  );
}

function resolvePublicHost(bootstrapState, env) {
  return String(
    env.DOMAIN ||
    env.DDNS_HOSTNAME ||
    bootstrapState?.publicHostname ||
    bootstrapState?.ddns?.hostname ||
    ''  
  ).trim();
}

function getMappingStatus(result) {
  if (!result || result.skipped) {
    return 'skipped';
  }

  const statuses = new Set((result.results || []).map((entry) => entry.status));

  if (result.summary?.blockerCount > 0) {
    return 'blocked';
  }
  if (result.summary?.succeeded > 0) {
    return 'mapped';
  }
  if (statuses.size === 1 && statuses.has('unsupported')) {
    return 'unsupported';
  }
  if (statuses.has('failed') || statuses.has('blocked')) {
    return 'blocked';
  }
  if (statuses.has('indeterminate')) {
    return 'indeterminate';
  }

  return 'pending';
}

function getVerificationStatus(result) {
  if (!result || result.skipped) {
    return 'skipped';
  }

  if (result.summary?.total > 0 && result.summary?.reachable === result.summary?.total) {
    return 'verified';
  }
  if (result.summary?.reachable > 0 && result.summary?.blockerCount > 0) {
    return 'partial';
  }
  if (result.summary?.blockerCount > 0) {
    return 'blocked';
  }

  return 'indeterminate';
}

function automationStopped() {
  return { enabled: true, ok: false, skipped: true, reason: 'shutting-down' };
}

async function syncRouterMappingState(options = {}) {
  if (options.signal?.aborted) return automationStopped();
  const runtimePaths = options.runtimePaths || getSelfHostedRuntimePaths(options);
  const env = options.env || process.env;
  const bootstrapState = options.bootstrapState || getBootstrapState(runtimePaths);
  const portState = readPortState(runtimePaths, bootstrapState, env);
  const portRoles = resolvePortRoles(portState, bootstrapState, env);
  const publicHost = resolvePublicHost(bootstrapState, env);
  const autoMapRequested = parseBoolean(
    bootstrapState?.network?.autoMapRequested ?? env.SELFHOST_AUTO_MAP_PORTS,
    true
  );
  const now = toIsoString(options.now);

  if (!autoMapRequested) {
    const nextState = updatePortState(runtimePaths, bootstrapState, env, {
      mappingStatus: 'skipped',
      mapping: {
        provider: 'self-host-router-mapper',
        status: 'skipped',
        updatedAt: now,
        reason: 'auto-map-disabled'
      }
    });

    return {
      ok: true,
      skipped: true,
      state: nextState,
      blocker: null
    };
  }

  try {
    const runMapping = options.runLiveSelfHostedRouterMapping || runLiveSelfHostedRouterMapping;
    const mappingResult = await runMapping({
      portRoles,
      publicAddress: publicHost,
      upnpNatImpl: options.upnpNatImpl,
      pmpNatImpl: options.pmpNatImpl,
      gateway4asyncImpl: options.gateway4asyncImpl,
      networkInterfacesImpl: options.networkInterfacesImpl,
      runRouterMappingImpl: options.runRouterMappingImpl,
      signal: options.signal,
      routerMappingRuntime: options.routerMappingRuntime,
      discoveryTimeoutMs: options.routerDiscoveryTimeoutMs
    });
    if (options.signal?.aborted) return automationStopped();
    const nextState = updatePortState(runtimePaths, bootstrapState, env, {
      mappingStatus: getMappingStatus(mappingResult),
      mapping: {
        provider: 'self-host-router-mapper',
        updatedAt: now,
        localAddress: mappingResult.localAddress || null,
        publicAddress: mappingResult.publicAddress || publicHost || null,  
        gatewayAddress: mappingResult.gatewayAddress || null,
        interfaceName: mappingResult.interfaceName || null,
        discoveryErrors: mappingResult.discoveryErrors || {},
        summary: mappingResult.summary,
        results: mappingResult.results || []
      }
    });

    return {
      ok: mappingResult.blocked !== true && mappingResult.summary?.manualInterventionRequired !== true,
      skipped: false,
      state: nextState,
      mappingResult,
      blocker:
        mappingResult.blocked === true
          ? 'router-mapping-context-missing'
          : mappingResult.summary?.manualInterventionRequired === true
            ? 'router-port-mapping-failed'
            : null
    };
  } catch (error) {
    if (options.signal?.aborted && error === options.signal.reason) return automationStopped();
    const nextState = updatePortState(runtimePaths, bootstrapState, env, {
      mappingStatus: 'error',
      mapping: {
        provider: 'self-host-router-mapper',
        status: 'error',
        updatedAt: now,
        error: toErrorMessage(error)
      }
    });

    return {
      ok: false,
      skipped: false,
      state: nextState,
      error,
      blocker: 'router-mapping-runtime-failed'
    };
  }
}

async function syncPublicReachabilityState(options = {}) {
  if (options.signal?.aborted) return automationStopped();
  const runtimePaths = options.runtimePaths || getSelfHostedRuntimePaths(options);
  const env = options.env || process.env;
  const bootstrapState = options.bootstrapState || getBootstrapState(runtimePaths);
  const portState = readPortState(runtimePaths, bootstrapState, env);
  const reachabilityScope = normalizeReachabilityScope(options.reachabilityScope);
  const portRoles = resolveScopedPortRoles(reachabilityScope, portState, bootstrapState, env);
  const publicHost = resolvePublicHost(bootstrapState, env);
  const probeToken = 'speakeasy-self-host-probe';
  const probePath = `/.well-known/acme-challenge/${probeToken}`;
  const timeoutMs = parsePositiveInteger(
    env.SELFHOST_REACHABILITY_TIMEOUT_MS ?? options.reachabilityTimeoutMs,
    60_000
  );
  const pollIntervalMs = parsePositiveInteger(
    env.SELFHOST_REACHABILITY_POLL_INTERVAL_MS ?? options.reachabilityPollIntervalMs,
    5_000
  );
  const now = toIsoString(options.now);

  if (options.publicHostnameReady === false) {
    const nextState = updatePortState(runtimePaths, bootstrapState, env, {
      verificationStatus: 'blocked',
      verification: {
        provider: 'check-host',
        updatedAt: now,
        publicHost,
        error: 'Dynamic DNS update did not complete successfully.',
        blocker: 'ddns-update-failed'
      }
    });

    return {
      ok: false,
      skipped: false,
      state: nextState,
      blocker: 'public-port-verification-failed'
    };
  }

  if (options.routerMappingReady === false) {
    const nextState = updatePortState(runtimePaths, bootstrapState, env, {
      verificationStatus: 'blocked',
      verification: {
        provider: 'check-host',
        updatedAt: now,
        publicHost,
        error: 'Router mapping did not preserve the required public ports.',
        blocker: 'router-port-mapping-failed'
      }
    });

    return {
      ok: false,
      skipped: false,
      state: nextState,
      blocker: 'public-port-verification-failed'
    };
  }

  if (!publicHost) {
    const nextState = updatePortState(runtimePaths, bootstrapState, env, {
      verificationStatus: 'blocked',
      verification: {
        provider: 'check-host',
        updatedAt: now,
        error: 'Public host is required for external reachability verification.'
      }
    });

    return {
      ok: false,
      skipped: false,
      state: nextState,
      blocker: 'public-hostname-missing'
    };
  }

  const probeClient = options.checkHostProbeClient || createCheckHostProbeClient({
    fetchImpl: options.fetch,
    baseUrl: env.SELFHOST_CHECK_HOST_BASE_URL,
    maxNodes: env.SELFHOST_REACHABILITY_MAX_NODES
  });
  const verifier = options.reachabilityVerifier || createReachabilityVerifier(probeClient);

  try {
    (options.writeAcmeChallengeToken || writeAcmeChallengeToken)(probeToken, `speakeasy-self-host:${publicHost}`, {
      env,
      selfHostedHome: runtimePaths.rootDir
    });

    if (options.signal?.aborted) return automationStopped();
    const verificationResult = await verifier.verify({
      portRoles,
      publicHost,
      acmeChallengePath: probePath,
      httpsHealthCheckPath: env.SELFHOST_HTTPS_HEALTH_PATH || '/health',
      timeoutMs,
      pollIntervalMs,
      signal: options.signal
    });
    if (options.signal?.aborted) return automationStopped();
    const nextState = updatePortState(runtimePaths, bootstrapState, env, {
      verificationStatus: getVerificationStatus(verificationResult),
      verification: {
        provider: 'check-host',
        updatedAt: now,
        publicHost,
        summary: verificationResult.summary,
        results: verificationResult.results || []
      }
    });

    return {
      ok: verificationResult.summary?.manualInterventionRequired !== true,
      skipped: false,
      state: nextState,
      verificationResult,
      blocker: verificationResult.summary?.manualInterventionRequired === true
        ? 'public-port-verification-failed'
        : null
    };
  } catch (error) {
    if (options.signal?.aborted && error === options.signal.reason) return automationStopped();
    const nextState = updatePortState(runtimePaths, bootstrapState, env, {
      verificationStatus: 'error',
      verification: {
        provider: 'check-host',
        updatedAt: now,
        publicHost,
        error: toErrorMessage(error)
      }
    });

    return {
      ok: false,
      skipped: false,
      state: nextState,
      error,
      blocker: 'external-port-verification-failed'
    };
  } finally {
    try {
      (options.removeAcmeChallengeToken || removeAcmeChallengeToken)(probeToken, {
        env,
        selfHostedHome: runtimePaths.rootDir
      });
    } catch (error) {
    if (options.signal?.aborted && error === options.signal.reason) return automationStopped();
      // Best effort cleanup only.
    }
  }
}

export async function syncDynamicDns(options = {}) {
  if (options.signal?.aborted) return automationStopped();
  const runtimePaths = options.runtimePaths || getSelfHostedRuntimePaths(options);
  const bootstrapState = getBootstrapState(runtimePaths);
  const ddnsState = readJsonState(runtimePaths.ddnsStatePath, {
    mode: bootstrapState?.ddns?.mode || 'managed-provider',
    provider: bootstrapState?.ddns?.provider || 'pending',
    hostname: bootstrapState?.ddns?.hostname || bootstrapState.publicHostname || null,  
    status: 'pending',
    lastKnownPublicIp: null,
    lastSuccessfulUpdateAt: null
  });
  const env = options.env || process.env;
  const ddnsConfig = bootstrapState.ddns || {};
  const mode = String(env.DDNS_MODE || ddnsConfig.mode || ddnsState.mode || 'managed-provider').trim();  
  const provider = String(env.DDNS_PROVIDER || ddnsConfig.provider || ddnsState.provider || 'pending').trim().toLowerCase();  
  const hostname = String(
    provider === 'desec'
      ? (env.DESEC_DOMAIN || env.DDNS_HOSTNAME || ddnsConfig.hostname || env.DOMAIN || ddnsState.hostname || '')  
      : (env.DDNS_HOSTNAME || ddnsConfig.hostname || env.DOMAIN || ddnsState.hostname || '')  
  ).trim();
  const now = toIsoString(options.now);
  const noopResult = {
    ok: false,
    skipped: true,
    state: ddnsState,
    blocker: null
  };
  let token = '';

  try {
    token = resolveDdnsTokenFromEnv(env, {
      provider,
      throwOnFileError: true
    });
  } catch (error) {
    if (options.signal?.aborted && error === options.signal.reason) return automationStopped();
    const nextState = writeJsonState(runtimePaths.ddnsStatePath, {
      ...ddnsState,
      mode,
      provider,
      hostname: hostname || ddnsState.hostname || null,  
      status: 'blocked',
      updatedAt: now,
      blocker: 'ddns-credentials-missing',
      error: toErrorMessage(error)
    });

    return {
      ...noopResult,
      state: nextState,
      blocker: 'ddns-credentials-missing',
      error
    };
  }

  if (mode === 'bring-your-own-domain') {
    const nextState = writeJsonState(runtimePaths.ddnsStatePath, {
      ...ddnsState,
      mode,
      provider: provider || 'bring-your-own-domain',
      hostname: hostname || ddnsState.hostname,
      status: 'external-domain',
      updatedAt: now
    });

    return {
      ...noopResult,
      skipped: true,
      state: nextState
    };
  }

  if (!hostname) {
    const nextState = writeJsonState(runtimePaths.ddnsStatePath, {
      ...ddnsState,
      mode,
      provider,
      hostname: null,
      status: 'blocked',
      updatedAt: now,
      blocker: 'ddns-hostname-missing'
    });

    return {
      ...noopResult,
      state: nextState,
      blocker: 'ddns-hostname-missing'
    };
  }

  if (!provider || provider === 'pending') {
    const nextState = writeJsonState(runtimePaths.ddnsStatePath, {
      ...ddnsState,
      mode,
      provider,
      hostname,
      status: 'blocked',
      updatedAt: now,
      blocker: 'ddns-provider-missing'
    });

    return {
      ...noopResult,
      state: nextState,
      blocker: 'ddns-provider-missing'
    };
  }

  if (!token) {
    const nextState = writeJsonState(runtimePaths.ddnsStatePath, {
      ...ddnsState,
      mode,
      provider,
      hostname,
      status: 'blocked',
      updatedAt: now,
      blocker: 'ddns-credentials-missing'
    });

    return {
      ...noopResult,
      state: nextState,
      blocker: 'ddns-credentials-missing'
    };
  }

  const resolvePublicIp = options.resolvePublicIpv4 || resolvePublicIpv4;
  const updateDynamicDns = options.updateDynamicDns || syncSelfHostedDdns;
  const publicIpTimeoutMs = parsePositiveInteger(
    env.SELFHOST_PUBLIC_IP_TIMEOUT_MS ?? options.publicIpTimeoutMs,
    DEFAULT_PUBLIC_IP_TIMEOUT_MS
  );
  const ddnsTimeoutMs = parsePositiveInteger(
    env.SELFHOST_DDNS_TIMEOUT_MS ?? options.ddnsTimeoutMs,
    DEFAULT_DDNS_TIMEOUT_MS
  );

  if (!resolvePublicIp || !updateDynamicDns) {
    const nextState = writeJsonState(runtimePaths.ddnsStatePath, {
      ...ddnsState,
      mode,
      provider,
      hostname,
      status: 'blocked',
      updatedAt: now,
      blocker: 'ddns-runtime-module-missing'
    });

    return {
      ...noopResult,
      state: nextState,
      blocker: 'ddns-runtime-module-missing'
    };
  }

  try {
    const ipResult = await resolvePublicIp({
      env,
      fetchImpl: options.fetch,
      endpoints: options.publicIpEndpoints,
      timeoutMs: publicIpTimeoutMs
    });
    if (options.signal?.aborted) return automationStopped();
    const ipAddress = String(ipResult?.ip || '').trim();

    if (!ipAddress) {
      throw new Error('Public IPv4 resolver did not return an IP address.');
    }

    const reassertIntervalMs = parsePositiveInteger(
      env.SELFHOST_DDNS_REASSERT_INTERVAL_MS ?? options.ddnsReassertIntervalMs,
      DEFAULT_DDNS_REASSERT_INTERVAL_MS
    );
    if (options.skipWhenIpUnchanged === true
      && isDdnsRecordCurrent(ddnsState, { provider, hostname, ipAddress, nowMs: Date.parse(now), reassertIntervalMs })) {
      const nextState = writeJsonState(runtimePaths.ddnsStatePath, {
        ...ddnsState,
        mode,
        lastCheckedAt: now
      });
      return {
        ok: true,
        skipped: false,
        state: nextState,
        providerResult: { status: 'unchanged', changed: false, operation: 'ip-unchanged' },
        blocker: null
      };
    }

    const providerResult = await updateDynamicDns({
      provider,
      hostname,
      token,
      email: String(env.DESEC_EMAIL || '').trim() || undefined,
      zoneId: String(env.DDNS_ZONE_ID || '').trim() || undefined,
      zoneName: String(env.DDNS_ZONE_NAME || '').trim() || undefined,
      proxied: false,
      ttl: Number.parseInt(String(env.DDNS_TTL || ''), 10) || undefined,
      publicIp: ipAddress,
      fetchImpl: options.fetch,
      timeoutMs: ddnsTimeoutMs,
      publicIpTimeoutMs
    });
    if (options.signal?.aborted) return automationStopped();
    const ddnsOk = providerResult.ok === true ||
      ['updated', 'created', 'unchanged'].includes(String(providerResult.status || '').toLowerCase());

    const nextState = writeJsonState(runtimePaths.ddnsStatePath, {
      ...ddnsState,
      mode,
      provider,
      hostname,
      status: ddnsOk ? 'updated' : 'error',
      updatedAt: now,
      lastCheckedAt: now,
      lastKnownPublicIp: ipAddress,
      lastSuccessfulUpdateAt: ddnsOk ? now : ddnsState.lastSuccessfulUpdateAt,
      operation: providerResult.operation || null,
      blocker: ddnsOk ? null : 'ddns-update-failed',
      error: ddnsOk ? null : toErrorMessage(providerResult.error || providerResult.reason),
      details: providerResult.details || {}
    });

    return {
      ok: ddnsOk,
      skipped: false,
      state: nextState,
      providerResult,
      blocker: ddnsOk ? null : 'ddns-update-failed'
    };
  } catch (error) {
    if (options.signal?.aborted && error === options.signal.reason) return automationStopped();
    const nextState = writeJsonState(runtimePaths.ddnsStatePath, {
      ...ddnsState,
      mode,
      provider,
      hostname,
      status: 'error',
      updatedAt: now,
      blocker: 'ddns-update-failed',
      error: toErrorMessage(error)
    });

    return {
      ok: false,
      skipped: false,
      state: nextState,
      error,
      blocker: 'ddns-update-failed'
    };
  }
}

async function syncCertbotState(options = {}) {
  if (options.signal?.aborted) return automationStopped();
  const runtimePaths = options.runtimePaths || getSelfHostedRuntimePaths(options);
  const env = options.env || process.env;
  const platform = normalizePlatform(options.platform || process.platform);
  const bootstrapState = getBootstrapState(runtimePaths);
  const tlsProvider = String(
    bootstrapState?.tls?.provider || (platform === 'win32' ? 'win-acme' : 'certbot')
  ).trim() || (platform === 'win32' ? 'win-acme' : 'certbot');
  const tlsState = readJsonState(runtimePaths.tlsStatePath, {
    mode: tlsProvider,
    challengeType: resolveTlsChallengeType(bootstrapState, env),
    hostname: bootstrapState.publicHostname || env.DOMAIN || null,  
    status: 'pending',
    certificatePath: env.HTTPS_CERT_FULLCHAIN || runtimePaths.tlsCertPath,
    privateKeyPath: env.HTTPS_CERT_PRIVKEY || runtimePaths.tlsKeyPath,
    lastProvisionedAt: null,
    lastRenewalAttemptAt: null
  });
  const domain = resolveConfiguredTlsDomain(bootstrapState, env, tlsState);
  const email = readConfiguredTlsEmail(runtimePaths, env);
  const challengeType = resolveTlsChallengeType(bootstrapState, env);
  const ddnsProvider = String(
    env.DDNS_PROVIDER ||
    bootstrapState?.ddns?.provider ||
    ''  
  ).trim().toLowerCase();
  const now = toIsoString(options.now);
  const certbotHelper = options.certbotHelper || createDefaultTlsHelper({
    platform,
    env,
    certbotDeps: options.certbotDeps,
    windowsAcmeDeps: options.windowsAcmeDeps
  });

  if (challengeType === 'http-01' && !options.httpChallengeReady) {
    const nextState = writeJsonState(runtimePaths.tlsStatePath, {
      ...tlsState,
      challengeType,
      hostname: domain || tlsState.hostname,
      status: 'blocked',
      updatedAt: now,
      blocker: 'http-challenge-server-unavailable'
    });

    return {
      ok: false,
      skipped: false,
      state: nextState,
      blocker: 'http-challenge-server-unavailable'
    };
  }

  if (!domain) {
    const nextState = writeJsonState(runtimePaths.tlsStatePath, {
      ...tlsState,
      challengeType,
      status: 'blocked',
      updatedAt: now,
      blocker: 'tls-domain-missing'
    });

    return {
      ok: false,
      skipped: false,
      state: nextState,
      blocker: 'tls-domain-missing'
    };
  }

  if (!email) {
    const nextState = writeJsonState(runtimePaths.tlsStatePath, {
      ...tlsState,
      challengeType,
      hostname: domain,
      status: 'blocked',
      updatedAt: now,
      blocker: 'tls-email-missing'
    });

    return {
      ok: false,
      skipped: false,
      state: nextState,
      blocker: 'tls-email-missing'
    };
  }

  const eligibilityFailure = getTlsProviderEligibility(bootstrapState, env);
  if (eligibilityFailure) {
    const nextState = writeJsonState(runtimePaths.tlsStatePath, {
      ...tlsState,
      mode: tlsProvider,
      challengeType,
      hostname: domain,
      status: 'blocked',
      updatedAt: now,
      blocker: eligibilityFailure.blocker,
      error: eligibilityFailure.error
    });

    return {
      ...eligibilityFailure,
      state: nextState
    };
  }

  let renewalState = null;
  try {
    renewalState = tlsArtifactRenewalState(tlsState, runtimePaths, env, domain, Date.parse(now));
  } catch (error) {
    if (options.signal?.aborted && error === options.signal.reason) return automationStopped();
    const nextState = writeJsonState(runtimePaths.tlsStatePath, {
      ...tlsState,
      mode: tlsProvider,
      challengeType,
      hostname: domain,
      status: 'error',
      updatedAt: now,
      blocker: 'tls-artifact-unreadable',
      error: toErrorMessage(error)
    });

    return {
      ok: false,
      skipped: false,
      state: nextState,
      error,
      blocker: 'tls-artifact-unreadable'
    };
  }

  if (renewalState === TLS_ARTIFACT_RENEWAL_STATE.CURRENT) {
    const nextState = writeJsonState(runtimePaths.tlsStatePath, {
      ...tlsState,
      mode: tlsProvider,
      challengeType,
      hostname: domain,
      status: 'issued',
      updatedAt: now,
      ...resolveTlsReadPaths(tlsState, env, runtimePaths),
      blocker: null,
      error: null
    });

    return {
      ok: true,
      skipped: true,
      state: nextState,
      blocker: null,
      existingCertificate: true
    };
  }



  const detection = await certbotHelper.detectBinary({
    binaryPath: platform === 'win32'
      ? (env.SELFHOST_WINDOWS_ACME_PATH || runtimePaths.winAcmeExecutablePath)
      : env.CERTBOT_BINARY,
    platform,
    env,
    runtimePaths,
    appRoot: env.SPEAKEASY_APP_ROOT || undefined
  });

  if (options.signal?.aborted) return automationStopped();
  if (detection.available !== true || !detection.command) {
    const nextState = writeJsonState(runtimePaths.tlsStatePath, {
      ...tlsState,
      hostname: domain,
      challengeType,
      status: 'blocked',
      updatedAt: now,
      blocker: 'tls-client-not-found',
      detection
    });

    return {
      ok: false,
      skipped: false,
      state: nextState,
      blocker: 'tls-client-not-found',
      detection
    };
  }

  const dnsHooks = challengeType === 'dns-01'
    ? resolveDnsHookPaths({
      env,
      platform,
      provider: ddnsProvider
    })
    : null;
  const dnsHookEnv = challengeType === 'dns-01'
    ? {
      ...env,
      DDNS_PROVIDER: ddnsProvider,
      DDNS_HOSTNAME: String(env.DDNS_HOSTNAME || domain).trim(),
      DESEC_DOMAIN: String(env.DESEC_DOMAIN || domain).trim()
    }
    : undefined;

  const { certificatePath: tlsCertPath, privateKeyPath: tlsKeyPath } = resolveTlsReadPaths(tlsState, env, runtimePaths);
  const commonProvisionOptions = platform === 'win32'
    ? {
      binaryPath: detection.command,
      domain,
      email,
      challengeType,
      certName: domain,
      webrootPath: runtimePaths.acmeChallengesDir,
      pemFilesPath: runtimePaths.certsDir,
      dnsScriptPath: dnsHooks?.winAcmeScriptPath,
      server: env.CERTBOT_SERVER,
      staging: String(env.CERTBOT_STAGING || '').toLowerCase() === 'true',
      dryRun: String(env.CERTBOT_DRY_RUN || '').toLowerCase() === 'true',
      platform,
      runtimePaths,
      appRoot: env.SPEAKEASY_APP_ROOT || undefined,
      spawnOptions: dnsHookEnv ? { env: dnsHookEnv } : undefined,
      signal: options.signal || null
    }
    : {
      binaryPath: detection.command,
      domain,
      email,
      challengeType,
      certName: domain,
      webrootPath: runtimePaths.acmeChallengesDir,
      configDir: runtimePaths.certbotConfigDir,
      workDir: runtimePaths.certbotWorkDir,
      logsDir: runtimePaths.certbotLogsDir,
      manualAuthHook: dnsHooks?.certbotAuthHookCommand,
      manualCleanupHook: dnsHooks?.certbotCleanupHookCommand,
      server: env.CERTBOT_SERVER,
      staging: String(env.CERTBOT_STAGING || '').toLowerCase() === 'true',
      dryRun: String(env.CERTBOT_DRY_RUN || '').toLowerCase() === 'true',
      platform,
      spawnOptions: dnsHookEnv ? { env: dnsHookEnv } : undefined,
      signal: options.signal || null
    };

  if (options.signal?.aborted) return automationStopped();
  const operation = renewalState === TLS_ARTIFACT_RENEWAL_STATE.RENEWABLE ? 'renew' : 'issue';
  const provisionResult = operation === 'renew'
    ? await certbotHelper.renew(commonProvisionOptions)
    : await certbotHelper.issue(commonProvisionOptions);

  if (options.signal?.aborted) return automationStopped();
  const outputPaths = provisionResult.ok === true ? provisionResult.outputPaths : { certificatePath: tlsCertPath, privateKeyPath: tlsKeyPath };
  const artifactProblem = provisionResult.ok === true
    ? describeTlsArtifactProblem(outputPaths.certificatePath, outputPaths.privateKeyPath, domain, Date.parse(now))
    : null;
  const blocker = resolveTlsProvisionBlocker(provisionResult, artifactProblem);
  const provisionError = artifactProblem === null ? provisionResult.error : artifactProblem.detail;

  const nextState = writeJsonState(runtimePaths.tlsStatePath, {
    ...tlsState,
    mode: tlsProvider,
    challengeType,
    hostname: domain,
    status: blocker === null ? 'issued' : 'error',
    updatedAt: now,
    certificatePath: blocker === null ? outputPaths.certificatePath : tlsCertPath,
    privateKeyPath: blocker === null ? outputPaths.privateKeyPath : tlsKeyPath,
    operation,
    lastProvisionedAt: blocker === null ? now : tlsState.lastProvisionedAt,
    lastRenewalAttemptAt: now,
    blocker,
    detection,
    lastCommand: {
      command: provisionResult.command,
      args: provisionResult.args
    },
    stdout: provisionResult.stdout || '',
    stderr: provisionResult.stderr || '',
    promotionRefusal: artifactProblem?.refusal ?? provisionResult.promotionRefusal ?? null,
    reachabilityDiagnostic: blocker !== null && challengeType === 'http-01' ? options.reachabilityDiagnostic : null,
    error: blocker === null ? null : provisionError
  });

  return {
    ok: blocker === null,
    skipped: false,
    state: nextState,
    blocker,
    detection,
    operation,
    issueResult: provisionResult
  };
}

export async function runSelfHostedAutomation(options = {}) {
  if (options.signal?.aborted) return automationStopped();
  const env = options.env || process.env;
  const reachabilityScope = normalizeReachabilityScope(
    options.reachabilityScope ?? SELF_HOST_REACHABILITY_SCOPE.ALL_SERVICES
  );

  if (!isSelfHostedMode(env)) {
    return {
      enabled: false,
      reason: 'not-self-host'
    };
  }

  const runtimePaths = options.runtimePaths || getSelfHostedRuntimePaths({ env });
  const bootstrapState = getBootstrapState(runtimePaths);

  let nextBootstrapState = { ...bootstrapState };

  const ddnsResult = await syncDynamicDns({
    ...options,
    env,
    runtimePaths
  });
  if (options.signal?.aborted) return automationStopped();
  nextBootstrapState = setBootstrapBlockers(
    nextBootstrapState,
    ddnsResult.blocker ? [ddnsResult.blocker] : [],
    [
      'ddns-provider-missing',
      'ddns-credentials-missing',
      'ddns-runtime-module-missing',
      'ddns-hostname-missing',
      'ddns-update-failed'
    ]
  );

  const routerMappingResult = await syncRouterMappingState({
    ...options,
    env,
    runtimePaths,
    bootstrapState: nextBootstrapState
  });
  if (options.signal?.aborted) return automationStopped();
  nextBootstrapState = setBootstrapBlockers(
    nextBootstrapState,
    routerMappingResult.blocker ? [routerMappingResult.blocker] : [],
    [
      'router-mapping-context-missing',
      'router-port-mapping-failed',
      'router-mapping-runtime-failed'
    ]
  );

  const reachabilityResult = await syncPublicReachabilityState({
    ...options,
    env,
    runtimePaths,
    bootstrapState: nextBootstrapState,
    reachabilityScope,
    publicHostnameReady: ddnsResult.ok === true || ddnsResult.skipped === true,
    routerMappingReady: routerMappingResult.ok === true || routerMappingResult.skipped === true
  });
  if (options.signal?.aborted) return automationStopped();
  nextBootstrapState = setBootstrapBlockers(
    nextBootstrapState,
    reachabilityResult.blocker ? [reachabilityResult.blocker] : [],
    [
      'public-hostname-missing',
      'public-port-verification-failed',
      'external-port-verification-failed'
    ]
  );

  const tlsResult = await syncCertbotState({
    ...options,
    env,
    runtimePaths,
    reachabilityDiagnostic: describeAcmeHttpReachability(reachabilityResult)
  });
  if (options.signal?.aborted) return automationStopped();
  nextBootstrapState = setBootstrapBlockers(
    nextBootstrapState,
    tlsResult.blocker ? [tlsResult.blocker] : [],
    [
      'http-challenge-server-unavailable',
      'tls-domain-missing',
      'tls-email-missing',
      'tls-client-not-found',
      'tls-issue-failed',
      'tls-artifact-promotion-failed',
      'tls-artifact-unreadable',
      'dns-challenge-provider-unsupported',
      'tls-automation-not-implemented',
      'certbot-not-found',
      'certbot-issue-failed',
      'certbot-automation-not-implemented'
    ]
  );

  let lastCompletedStep = 'persist-runtime-env';
  if (!ddnsResult.blocker) {
    lastCompletedStep = 'sync-dynamic-dns';
  }
  if (routerMappingResult.ok === true || routerMappingResult.skipped === true) {
    lastCompletedStep = 'configure-router-port-mapping';
  }
  if (reachabilityResult.ok === true) {
    lastCompletedStep = 'verify-public-port-reachability';
  }
  if (tlsResult.ok === true) {
    lastCompletedStep = 'provision-public-tls';
  }

  if (options.signal?.aborted) return automationStopped();
  nextBootstrapState = persistBootstrapState(runtimePaths, nextBootstrapState, {
    bootstrapStatus: nextBootstrapState.pendingBlockers.length > 0 ? 'partial-foundation' : 'ready-for-service-start',
    lastCompletedStep,
    lastAutomationRunAt: toIsoString(options.now),
    ddns: buildBootstrapDdnsSummary(nextBootstrapState, ddnsResult.state),
    tls: buildBootstrapTlsSummary(nextBootstrapState, tlsResult.state),
    network: buildBootstrapNetworkSummary(nextBootstrapState, reachabilityResult.state || routerMappingResult.state)
  });

  return {
    enabled: true,
    runtimePaths,
    bootstrapState: nextBootstrapState,
    ddnsResult,
    routerMappingResult,
    tlsResult,
    reachabilityResult
  };
}
