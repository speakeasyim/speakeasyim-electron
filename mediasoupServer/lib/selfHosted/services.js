import fs from 'fs';
import { X509Certificate } from 'node:crypto';
import runtime, { STARTUP_DRAINED, startupDrainOutcome } from '../../serverRuntime.js';
import { getSelfHostedRuntimePaths, isSelfHostedMode } from '../selfHostedRuntimePaths.js';
import { acquireAcmeChallengeListener } from './acmeChallengeListener.js';
import { runSelfHostedAutomation, syncDynamicDns } from './automation.js';
import { hasConfiguredDdnsToken } from './ddnsSecret.js';
import { readJsonState, updateJsonState } from './stateStore.js';
import { validateRuntimeTlsFile, readManagedTlsRecord, servedTlsSelectionOwner } from './tlsSelection.js';
import { readTlsPairStatus, resolveTlsReadPaths } from './tlsCertificateValidity.js';
import { resolveConfiguredTlsDomain } from './automation.js';
import { createSelfHostedRouterMappingRuntime } from './routerMappingRuntime.js';

const DEFAULT_AUTOMATION_INTERVAL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_DDNS_REFRESH_INTERVAL_MS = 15 * 60 * 1000;

function toErrorMessage(error) {
  return String(error?.message || error || 'unknown error');  
}

function toIsoString(value = Date.now()) {
  return new Date(value).toISOString();
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    if (!server) {
      resolve();
      return;
    }
    server.close(error => error ? reject(error) : resolve());
  });
}

function parseIntervalMs(rawValue, fallback = null) {
  if (rawValue == null || String(rawValue).trim() === '') {
    return fallback;
  }

  const parsed = Number.parseInt(String(rawValue), 10);
  if (Number.isInteger(parsed) && parsed > 0) {
    return parsed;
  }

  return null;
}

function parseAutomationIntervalMs(env) {
  return parseIntervalMs(env.SELFHOST_AUTOMATION_INTERVAL_MS, DEFAULT_AUTOMATION_INTERVAL_MS);
}

function parseDdnsRefreshIntervalMs(env) {
  return parseIntervalMs(env.SELFHOST_DDNS_REFRESH_INTERVAL_MS, DEFAULT_DDNS_REFRESH_INTERVAL_MS);
}

function createCoalescedRunner(run) {
  let running = null;
  let queued = null;

  const start = (args) => {
    const pending = Promise.resolve()
      .then(() => run(...args))
      .finally(() => {
        if (running === pending) {
          running = null;
        }
        if (queued) {
          const next = queued;
          queued = null;
          next.resolve(start(next.args));
        }
      });

    running = pending;
    return pending;
  };

  const trigger = (...args) => {
    if (!running) {
      return start(args);
    }

    if (queued) {
      queued.args = args;
      return queued.promise;
    }

    let resolveQueued;
    const promise = new Promise((resolve) => {
      resolveQueued = resolve;
    });
    queued = { args, promise, resolve: resolveQueued };
    return promise;
  };

  const whenIdle = async () => {
    while (running || queued) {
      await Promise.allSettled([running, queued?.promise]);
    }
  };

  return { trigger, whenIdle };
}

function shouldScheduleDdnsRefresh(env) {
  const mode = String(env.DDNS_MODE || 'managed-provider').trim().toLowerCase();
  const provider = String(env.DDNS_PROVIDER || '').trim().toLowerCase();
  const hostname = String(env.DDNS_HOSTNAME || env.DOMAIN || '').trim();  

  if (!hostname || !provider || provider === 'pending' || !hasConfiguredDdnsToken(env)) {
    return false;
  }

  return mode !== 'bring-your-own-domain';
}

export async function reloadServedTlsPair({ listeningServer, runtimePaths, env, platform, signal, nowMs = Date.now() }) {
  if (signal?.aborted) return { reloaded: false, skipped: true };
  const owner = servedTlsSelectionOwner.capture();
  const selection = owner?.selection;
  const stored = readManagedTlsRecord(runtimePaths);
  if (selection?.kind !== 'custom' && (stored.status === 'malformed' || stored.status === 'unreadable')) return { reloaded: false, refusal: `tls-state-${stored.status}`, detail: stored.detail };
  const tlsState = stored.state ?? {};
  const bootstrapState = readJsonState(runtimePaths.bootstrapConfigPath, {});
  const domain = resolveConfiguredTlsDomain(bootstrapState, env, tlsState);
  const { certificatePath, privateKeyPath } = selection?.kind === 'custom' ? selection : resolveTlsReadPaths(tlsState, env, runtimePaths);
  let cert;
  let key;
  try {
    [cert, key] = await Promise.all([fs.promises.readFile(certificatePath), fs.promises.readFile(privateKeyPath)]);
  } catch (error) {
    return { reloaded: false, refusal: 'unreadable', detail: error.message };
  }
  const status = readTlsPairStatus(cert, key, domain, nowMs);
  if (!status.ok) return { reloaded: false, ...status };
  await Promise.all([validateRuntimeTlsFile(certificatePath, 'TLS certificate', { env, platform }), validateRuntimeTlsFile(privateKeyPath, 'TLS private key', { env, platform })]);
  if (signal?.aborted) return { reloaded: false, skipped: true };
  return servedTlsSelectionOwner.reload(owner, { listeningServer, cert, key, certificatePath, privateKeyPath, nowMs });
}

function getBootstrapStateDefaultValue() {
  return {
    schemaVersion: 1,
    contractId: 'speakeasy-self-host-bootstrap',
    sharedRuntimeContractId: 'speakeasy-self-host-packaged-runtime',
    bootstrapStatus: 'pending',
    lastCompletedStep: null,
    pendingBlockers: []
  };
}

function hasOwn(value, key) {
  return Boolean(value) && Object.prototype.hasOwnProperty.call(value, key);
}

function mergeBootstrapDdnsSummary(runtimePaths, currentValue, nextFields) {
  const currentSummary = {
    ...(currentValue?.ddns || {}),
    ...(nextFields?.ddns || {})
  };
  const ddnsState = readJsonState(runtimePaths.ddnsStatePath, null);

  if (!ddnsState) {
    return currentSummary;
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
      currentSummary[key] = ddnsState[key];
    }
  }

  return currentSummary;
}

function mergeBootstrapTlsSummary(runtimePaths, currentValue, nextFields) {
  const currentSummary = {
    ...(currentValue?.tls || {}),
    ...(nextFields?.tls || {})
  };
  const stored = readManagedTlsRecord(runtimePaths);
  if (stored.status !== 'available') {
    return { ...currentSummary, status: `state-${stored.status}`, error: stored.detail };
  }
  const tlsState = stored.state;

  if (hasOwn(tlsState, 'mode')) {
    currentSummary.provider = tlsState.mode;
  }
  if (hasOwn(tlsState, 'challengeType')) {
    currentSummary.challengeType = tlsState.challengeType;
  }
  if (hasOwn(tlsState, 'hostname')) {
    currentSummary.hostname = tlsState.hostname;
  }
  if (hasOwn(tlsState, 'status')) {
    currentSummary.status = tlsState.status;
  }
  if (hasOwn(tlsState, 'certificatePath')) {
    currentSummary.fullchainPath = tlsState.certificatePath;
  }
  if (hasOwn(tlsState, 'privateKeyPath')) {
    currentSummary.privateKeyPath = tlsState.privateKeyPath;
  }
  if (hasOwn(tlsState, 'lastProvisionedAt')) {
    currentSummary.lastProvisionedAt = tlsState.lastProvisionedAt;
  }
  if (hasOwn(tlsState, 'lastRenewalAttemptAt')) {
    currentSummary.lastRenewalAttemptAt = tlsState.lastRenewalAttemptAt;
  }
  if (hasOwn(tlsState, 'updatedAt')) {
    currentSummary.updatedAt = tlsState.updatedAt;
  }
  if (hasOwn(tlsState, 'blocker')) {
    currentSummary.blocker = tlsState.blocker;
  }
  if (hasOwn(tlsState, 'error')) {
    currentSummary.error = tlsState.error;
  }

  return currentSummary;
}

function mergeBootstrapNetworkSummary(runtimePaths, currentValue, nextFields) {
  const currentSummary = {
    ...(currentValue?.network || {}),
    ...(nextFields?.network || {})
  };
  const portState = readJsonState(runtimePaths.portStatePath, null);

  if (!portState) {
    return currentSummary;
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
      currentSummary[key] = portState[key];
    }
  }

  return currentSummary;
}

function updateBootstrapRuntimeState(runtimePaths, nextFields = {}) {
  const defaultValue = getBootstrapStateDefaultValue();

  return updateJsonState(
    runtimePaths.bootstrapConfigPath,
    (currentValue) => {
      const mergedValue = {
        ...defaultValue,
        ...currentValue,
        ...nextFields
      };

      if (nextFields.runtimeAutomation || currentValue?.runtimeAutomation) {
        mergedValue.runtimeAutomation = {
          ...(currentValue?.runtimeAutomation || {}),
          ...(nextFields.runtimeAutomation || {})
        };
      }

      if (nextFields.runtimeDdns || currentValue?.runtimeDdns) {
        mergedValue.runtimeDdns = {
          ...(currentValue?.runtimeDdns || {}),
          ...(nextFields.runtimeDdns || {})
        };
      }

      mergedValue.ddns = mergeBootstrapDdnsSummary(runtimePaths, currentValue, nextFields);
      mergedValue.tls = mergeBootstrapTlsSummary(runtimePaths, currentValue, nextFields);
      mergedValue.network = mergeBootstrapNetworkSummary(runtimePaths, currentValue, nextFields);

      if (!Array.isArray(mergedValue.pendingBlockers)) {
        mergedValue.pendingBlockers = [];
      }

      return mergedValue;
    },
    readJsonState(runtimePaths.bootstrapConfigPath, defaultValue)
  );
}

async function recordBootstrapRuntimeStateBestEffort(runtimePaths, fields, context) {
  try {
    await updateBootstrapRuntimeState(runtimePaths, fields);
  } catch (error) {
    console.error('⚠️ Self-host status write failed', { context, code: error?.code, message: toErrorMessage(error) });
  }
}

function logSelfHostRunnerFailure(error) {
  console.error('⚠️ Self-host runner failed', { code: error?.code, message: toErrorMessage(error) });
  return { enabled: true, ok: false, error: toErrorMessage(error) };
}

export async function startSelfHostedServices(options = {}) {
  const env = options.env || process.env;
  const fastify = options.fastify;
  const listeningServer = fastify?.server;

  if (!listeningServer) {
    throw new Error('startSelfHostedServices requires a fastify instance with a listening server.');
  }

  if (!isSelfHostedMode(env) || env.SELFHOST_SETUP_MODE === 'cloud') {
    return {
      enabled: false,
      runtimePaths: null,
      httpChallenge: null,
      automationPromise: null,
      stop: async () => {}
    };
  }

  const runtimePaths = options.runtimePaths || getSelfHostedRuntimePaths({ env });
  const automationIntervalMs = parseAutomationIntervalMs(env);
  const ddnsRefreshIntervalMs = shouldScheduleDdnsRefresh(env)
    ? parseDdnsRefreshIntervalMs(env)
    : null;
  const deferAutomation = options.deferAutomation === true;
  const platform = options.platform || process.platform;
  const lifecycleAbort = new AbortController();
  const routerMappingRuntime = createSelfHostedRouterMappingRuntime({
    ...options,
    signal: lifecycleAbort.signal,
    discoveryTimeoutMs: options.routerDiscoveryTimeoutMs
  });
  let httpChallenge = { ok: false, error: 'not-yet-acquired' };
  let challengeServer = null;
  runtime.selfHostedDdnsRefreshTimer = null;
  let startupDisposal = null;
  const disposeStartup = () => {
    startupDisposal ??= (async () => {
      lifecycleAbort.abort();
      clearInterval(runtime.selfHostedAutomationTimer);
      clearInterval(runtime.selfHostedDdnsRefreshTimer);
      runtime.selfHostedAutomationTimer = null;
      runtime.selfHostedDdnsRefreshTimer = null;
      const outcomes = await Promise.allSettled([routerMappingRuntime.stop(), closeServer(challengeServer)]);
      const failures = outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason);
      if (failures.length) throw new AggregateError(failures, 'Self-hosted startup retirement failed');
      challengeServer = null;
      runtime.selfHostedHttpServer = null;
    })();
    return startupDisposal;
  };

  const ensureHttpChallengeServer = async () => {
    if (lifecycleAbort.signal.aborted || startupDrainOutcome()) return STARTUP_DRAINED;
    if (challengeServer?.listening === true) {
      return httpChallenge;
    }

    httpChallenge = await acquireAcmeChallengeListener({
      env,
      runtimePaths,
      platform,
      listenSelfHostedAcmeHttpServer: options.listenSelfHostedAcmeHttpServer
    });
    challengeServer = httpChallenge.server || null;
    runtime.selfHostedHttpServer = challengeServer;

    if (lifecycleAbort.signal.aborted || startupDrainOutcome()) return STARTUP_DRAINED;
    return httpChallenge;
  };

  try {
  await updateBootstrapRuntimeState(runtimePaths, {
    bootstrapStatus: 'service-starting',
    runtimeAutomation: {
      status: 'starting',
      currentStep: 'start-http-challenge-server',
      trigger: 'service-start',
      updatedAt: toIsoString(),
      error: null
    }
  });

  const automationRunner = createCoalescedRunner(async (trigger) => {
    if (lifecycleAbort.signal.aborted || runtime.servingRuntimeDraining || runtime.servingRuntimeStopping) {
      return { enabled: true, skipped: true, reason: 'shutting-down' };
    }

    try {
      await updateBootstrapRuntimeState(runtimePaths, {
        bootstrapStatus: 'automation-running',
        runtimeAutomation: {
          status: 'running',
          currentStep: 'run-self-host-automation',
          trigger,
          updatedAt: toIsoString(),
          error: null
        }
      });

      const challenge = await ensureHttpChallengeServer();
      if (challenge === STARTUP_DRAINED) return { enabled: true, skipped: true, reason: 'shutting-down' };
      if (lifecycleAbort.signal.aborted || runtime.servingRuntimeDraining || runtime.servingRuntimeStopping) return { enabled: true, skipped: true, reason: 'shutting-down' };
      const runAutomation = options.runSelfHostedAutomation || runSelfHostedAutomation;
      const result = await runAutomation({
        ...options,
        env,
        runtimePaths,
        httpChallengeReady: challenge.ok === true,
        routerMappingRuntime,
        signal: lifecycleAbort.signal
      });
      if (lifecycleAbort.signal.aborted) return { enabled: true, skipped: true, reason: 'shutting-down' };
      if (result?.tlsResult?.ok === false && runtime.servedTlsCertificate) {
        const expiry = new Date(new X509Certificate(runtime.servedTlsCertificate).validTo).toISOString();
        console.warn(`Self-host TLS: certificate renewal did not succeed (${result.tlsResult.blocker}: ${result.tlsResult.state?.error ?? 'unknown error'}). The current certificate stays in use until ${expiry}.`);
      }
      const tlsReload = await reloadServedTlsPair({
        runtimePaths,
        listeningServer,
        env,
        platform,
        signal: lifecycleAbort.signal
      });
      if (lifecycleAbort.signal.aborted) return { enabled: true, skipped: true, reason: 'shutting-down', tlsReload };
      const pendingBlockers = Array.isArray(result?.bootstrapState?.pendingBlockers)
        ? result.bootstrapState.pendingBlockers
        : [];

      await updateBootstrapRuntimeState(runtimePaths, {
        bootstrapStatus: result?.bootstrapState?.bootstrapStatus || 'ready-for-service-start',
        lastCompletedStep: result?.bootstrapState?.lastCompletedStep || null,
        lastAutomationRunAt: result?.bootstrapState?.lastAutomationRunAt || toIsoString(),
        pendingBlockers,
        runtimeAutomation: {
          status: pendingBlockers.length > 0 ? 'blocked' : 'completed',
          currentStep: result?.bootstrapState?.lastCompletedStep || 'run-self-host-automation',
          trigger,
          updatedAt: toIsoString(),
          error: null,
          tlsCertificateReloaded: tlsReload.reloaded,
          tlsCertificateReloadRefusal: tlsReload.refusal ?? null,
          tlsCertificateReloadedAt: tlsReload.reloadedAt || null
        }
      });

      return { ...result, tlsReload };
    } catch (error) {
      if (lifecycleAbort.signal.aborted && error === lifecycleAbort.signal.reason) return { enabled: true, ok: false, skipped: true, reason: 'shutting-down' };
      const errorMessage = toErrorMessage(error);
      console.error(`⚠️ Self-host automation failed: ${errorMessage}`);
      await recordBootstrapRuntimeStateBestEffort(runtimePaths, {
        bootstrapStatus: 'partial-foundation',
        runtimeAutomation: {
          status: 'error',
          currentStep: 'run-self-host-automation',
          trigger,
          updatedAt: toIsoString(),
          error: errorMessage
        }
      }, 'automation');
      return {
        enabled: true,
        ok: false,
        error: errorMessage
      };
    }
  });
  const triggerAutomation = (trigger = 'fastify-ready') => automationRunner.trigger(trigger);
  routerMappingRuntime.on('mapping-lost', () => { void triggerAutomation('router-mapping-lost'); });
  const ddnsRunner = createCoalescedRunner(async (trigger) => {
    if (lifecycleAbort.signal.aborted || runtime.servingRuntimeDraining || runtime.servingRuntimeStopping) {
      return { ok: false, skipped: true, reason: 'shutting-down' };
    }

    try {
      const previousState = readJsonState(runtimePaths.ddnsStatePath, {
        mode: String(env.DDNS_MODE || 'managed-provider').trim(),
        provider: String(env.DDNS_PROVIDER || 'pending').trim(),
        hostname: String(env.DDNS_HOSTNAME || env.DOMAIN || '').trim() || null,  
        status: 'pending',
        lastKnownPublicIp: null,
        lastSuccessfulUpdateAt: null
      });

      await updateBootstrapRuntimeState(runtimePaths, {
        runtimeDdns: {
          status: 'running',
          trigger,
          updatedAt: toIsoString(),
          error: null
        }
      });
      if (lifecycleAbort.signal.aborted || runtime.servingRuntimeDraining || runtime.servingRuntimeStopping) return { ok: false, skipped: true, reason: 'shutting-down' };

      const syncDns = options.syncDynamicDns || syncDynamicDns;
      const result = await syncDns({
        ...options,
        env,
        runtimePaths,
        signal: lifecycleAbort.signal,
        skipWhenIpUnchanged: trigger === 'scheduled-refresh'
      });
      if (lifecycleAbort.signal.aborted) return { ok: false, skipped: true, reason: 'shutting-down' };
      const nextState = result?.state || readJsonState(runtimePaths.ddnsStatePath, previousState);
      const previousIp = String(previousState?.lastKnownPublicIp || '').trim() || null;
      const nextIp = String(nextState?.lastKnownPublicIp || '').trim() || null;
      const meaningfulChange = result?.providerResult?.changed === true ||
        (previousIp && nextIp && previousIp !== nextIp) ||
        (result?.ok === true && !['updated', 'unchanged'].includes(String(previousState?.status || '').toLowerCase()));  

      await updateBootstrapRuntimeState(runtimePaths, {
        runtimeDdns: {
          status: String(nextState?.status || (result?.ok === true ? 'updated' : result?.skipped === true ? 'skipped' : 'error')).trim(),
          trigger,
          updatedAt: toIsoString(),
          lastKnownPublicIp: nextIp,
          error: result?.ok === true || result?.skipped === true
            ? null
            : String(nextState?.error || 'unknown error').trim()
        }
      });

      if (meaningfulChange) {
        return {
          ...result,
          automationTriggered: true,
          automationResult: await triggerAutomation('ddns-change')
        };
      }

      return {
        ...result,
        automationTriggered: false
      };
    } catch (error) {
      if (lifecycleAbort.signal.aborted && error === lifecycleAbort.signal.reason) return { enabled: true, ok: false, skipped: true, reason: 'shutting-down' };
      const errorMessage = toErrorMessage(error);
      console.error(`⚠️ Self-host dynamic DNS refresh failed: ${errorMessage}`);
      await recordBootstrapRuntimeStateBestEffort(runtimePaths, {
        runtimeDdns: {
          status: 'error',
          trigger,
          updatedAt: toIsoString(),
          error: errorMessage
        }
      }, 'ddns');
      return {
        ok: false,
        error: errorMessage
      };
    }
  });
  const triggerDdnsRefresh = (trigger = 'timer') => ddnsRunner.trigger(trigger);

  const challenge = await ensureHttpChallengeServer();
  if (challenge === STARTUP_DRAINED) {
    await disposeStartup();
    console.debug('Self-hosted service startup drained');
    return STARTUP_DRAINED;
  }

  await updateBootstrapRuntimeState(runtimePaths, {
    bootstrapStatus: 'service-starting',
    runtimeAutomation: {
      status: 'waiting-for-server-readiness',
      currentStep: 'wait-for-fastify-ready',
      trigger: 'service-start',
      updatedAt: toIsoString(),
      httpChallengeReady: httpChallenge.ok === true,
      error: httpChallenge.ok === true ? null : httpChallenge.error
    }
  });

  if (startupDrainOutcome()) {
    await disposeStartup();
    console.debug('Self-hosted service startup drained');
    return STARTUP_DRAINED;
  }

  const automationTimer = automationIntervalMs == null || runtime.servingRuntimeDraining || runtime.servingRuntimeStopping
    ? null
    : setInterval(() => {
      triggerAutomation('scheduled-automation').catch(logSelfHostRunnerFailure);
    }, automationIntervalMs);
  if (typeof automationTimer?.unref === 'function') {
    automationTimer.unref();
  }
  runtime.selfHostedAutomationTimer = automationTimer;

  const ddnsRefreshTimer = ddnsRefreshIntervalMs == null || runtime.servingRuntimeDraining || runtime.servingRuntimeStopping
    ? null
    : setInterval(() => {
      triggerDdnsRefresh('scheduled-refresh').catch(logSelfHostRunnerFailure);
    }, ddnsRefreshIntervalMs);
  if (typeof ddnsRefreshTimer?.unref === 'function') {
    ddnsRefreshTimer.unref();
  }
  runtime.selfHostedDdnsRefreshTimer = ddnsRefreshTimer;

  let stopPromise = null;
  const stop = () => {
    if (!stopPromise) {
      stopPromise = (async () => {
        lifecycleAbort.abort();
        clearInterval(automationTimer);
        clearInterval(ddnsRefreshTimer);
        runtime.selfHostedAutomationTimer = null;
        runtime.selfHostedDdnsRefreshTimer = null;
        const settled = await Promise.allSettled([automationRunner.whenIdle(), ddnsRunner.whenIdle(), routerMappingRuntime.stop()]);
        const failures = settled.filter(result => result.status === 'rejected').map(result => result.reason);
        try {
          await closeServer(challengeServer);
          challengeServer = null;
          runtime.selfHostedHttpServer = null;
        } catch (error) {
          failures.push(error);
        }
        if (failures.length) throw new AggregateError(failures, 'Self-hosted service shutdown failed');
      })();
    }

    return stopPromise;
  };

  const automationPromise = deferAutomation ? null : triggerAutomation('service-start').catch(logSelfHostRunnerFailure);

  return {
    enabled: true,
    runtimePaths,
    tlsStateStatus: readManagedTlsRecord(runtimePaths).status,
    httpChallenge,
    triggerAutomation,
    triggerDdnsRefresh,
    stop,
    automationPromise,
    automationIntervalMs,
    ddnsRefreshIntervalMs
  };
  } catch (error) {
    try {
      await disposeStartup();
    } catch (closeError) {
      throw new AggregateError([error, closeError], 'Self-hosted startup and shutdown failed', { cause: error });
    }
    throw error;
  }
}
