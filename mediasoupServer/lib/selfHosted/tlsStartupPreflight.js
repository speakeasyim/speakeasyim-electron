import fs from 'fs';
import path from 'path';
import {
  applySelfHostedRuntimeDefaults,
  getSelfHostedRuntimePaths,
  isSelfHostedMode,
  normalizePlatform
} from '../selfHostedRuntimePaths.js';
import { validateRuntimeTlsFile, resolveStartupTlsSelection, describeTlsStartupRefusal } from './tlsSelection.js';
import {
  acquireAcmeChallengeListener,
  releaseAcmeChallengeListener
} from './acmeChallengeListener.js';
import { readTlsPairFiles, resolveTlsReadPaths, TlsPairRefusedError } from './tlsCertificateValidity.js';
import { getTlsProviderEligibility, resolveConfiguredTlsDomain, resolveTlsChallengeType } from './automation.js';
import { createSelfHostedRouterMappingRuntime } from './routerMappingRuntime.js';

function isTrueValue(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

function isFalseValue(value) {
  return ['0', 'false', 'no', 'off'].includes(String(value ?? '').trim().toLowerCase());
}

function toIsoString(value) {
  return value instanceof Date ? value.toISOString() : new Date().toISOString();
}

function readJsonFile(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJsonFile(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  return value;
}

function buildBlockerList(existingBlockers, nextBlocker) {
  const blockers = new Set(Array.isArray(existingBlockers) ? existingBlockers : []);
  if (nextBlocker) {
    blockers.add(nextBlocker);
  }
  return Array.from(blockers).sort();
}

function getTlsFailureDetails(result) {
  const tlsResult = result?.tlsResult;
  const blocker = tlsResult?.blocker || result?.bootstrapState?.pendingBlockers?.join(', ');
  const error = tlsResult?.state?.error;
  return [
    blocker ? `blocker=${blocker}` : null,
    error ? `error=${error}` : null
  ].filter(Boolean).join('; ');
}

function writePreflightFailureState(runtimePaths, env, error, result, options = {}) {
  const now = toIsoString(options.now);
  const tlsState = readJsonFile(runtimePaths.tlsStatePath, {});
  const bootstrapState = readJsonFile(runtimePaths.bootstrapConfigPath, {
    schemaVersion: 1,
    contractId: 'speakeasy-self-host-bootstrap',
    sharedRuntimeContractId: 'speakeasy-self-host-packaged-runtime',
    pendingBlockers: []
  });

  writeJsonFile(runtimePaths.tlsStatePath, {
    ...tlsState,
    ...result?.tlsResult?.state,
    status: 'blocked',
    updatedAt: now,
    certificatePath: env.HTTPS_CERT_FULLCHAIN,
    privateKeyPath: env.HTTPS_CERT_PRIVKEY,
    blocker: 'tls-startup-validation-failed',
    refusal: error instanceof TlsPairRefusedError ? error.refusal : null,
    error: error.message,
    automationBlocker: result?.tlsResult?.blocker || null
  });

  writeJsonFile(runtimePaths.bootstrapConfigPath, {
    ...bootstrapState,
    bootstrapStatus: 'partial-foundation',
    updatedAt: now,
    lastCompletedStep: bootstrapState.lastCompletedStep || 'persist-runtime-env',
    pendingBlockers: buildBlockerList(bootstrapState.pendingBlockers, 'tls-startup-validation-failed'),
    tlsStartupValidation: {
      status: 'blocked',
      checkedAt: now,
      certificatePath: env.HTTPS_CERT_FULLCHAIN,
      privateKeyPath: env.HTTPS_CERT_PRIVKEY,
      error: error.message
    }
  });
}

function writePreflightSuccessState(runtimePaths, env, validation, result, options = {}) {
  const now = toIsoString(options.now);
  const tlsState = readJsonFile(runtimePaths.tlsStatePath, {});
  const bootstrapState = readJsonFile(runtimePaths.bootstrapConfigPath, {
    schemaVersion: 1,
    contractId: 'speakeasy-self-host-bootstrap',
    sharedRuntimeContractId: 'speakeasy-self-host-packaged-runtime',
    pendingBlockers: []
  });
  const pendingBlockers = (Array.isArray(bootstrapState.pendingBlockers) ? bootstrapState.pendingBlockers : [])
    .filter((blocker) => blocker !== 'tls-startup-validation-failed');

  if (validation.kind !== 'custom') writeJsonFile(runtimePaths.tlsStatePath, {
    ...tlsState,
    status: tlsState.status === 'issued' || result?.tlsResult?.ok === true ? 'issued' : 'validated',
    updatedAt: now,
    certificatePath: validation.certPath,
    privateKeyPath: validation.keyPath,
    blocker: null,
    error: null,
    startupValidation: {
      status: 'passed',
      checkedAt: now
    }
  });

  writeJsonFile(runtimePaths.bootstrapConfigPath, {
    ...bootstrapState,
    bootstrapStatus: pendingBlockers.length > 0 ? bootstrapState.bootstrapStatus : 'ready-for-service-start',
    updatedAt: now,
    pendingBlockers,
    tlsStartupValidation: {
      status: 'passed',
      kind: validation.kind ?? 'managed',
      checkedAt: now,
      certificatePath: validation.certPath,
      privateKeyPath: validation.keyPath
    }
  });
}

export function shouldRunTlsAutomationBeforeServerStart(env, runtimePaths) {
  if (!isSelfHostedMode(env)) {
    return false;
  }
  if (env.SELFHOST_SETUP_MODE === 'cloud' || isFalseValue(env.USE_INTERNAL_TLS)) {
    return false;
  }

  const bootstrapState = readJsonFile(runtimePaths.bootstrapConfigPath, {});
  const tlsState = readJsonFile(runtimePaths.tlsStatePath, {});
  const domain = resolveConfiguredTlsDomain(bootstrapState, env, tlsState);
  if (!domain) return true;
  const { certificatePath, privateKeyPath } = resolveTlsReadPaths(tlsState, env, runtimePaths);
  return !readTlsPairFiles(certificatePath, privateKeyPath, domain, Date.now()).ok;
}

export async function ensureSelfHostedTlsStartupPreflight(env, options = {}) {
  if (!isTrueValue(env.SPEAKEASY_SELF_HOST) || isFalseValue(env.USE_INTERNAL_TLS)) {
    return {
      ran: false,
      skipped: true,
      reason: 'not-self-host-internal-tls',
      served: null
    };
  }

  const platform = normalizePlatform(options.platform || process.platform);
  const runtimePaths = options.runtimePaths || applySelfHostedRuntimeDefaults(env, { platform });
  let { certificatePath: certPath, privateKeyPath: keyPath } = resolveTlsReadPaths(readJsonFile(runtimePaths.tlsStatePath, {}), env, runtimePaths);
  env.HTTPS_CERT_FULLCHAIN = certPath;
  env.HTTPS_CERT_PRIVKEY = keyPath;

  const hostname = resolveConfiguredTlsDomain(readJsonFile(runtimePaths.bootstrapConfigPath, {}), env, readJsonFile(runtimePaths.tlsStatePath, {}));
  const selected = await resolveStartupTlsSelection({ runtimePaths, env, platform, hostname, nowMs: options.now == null ? Date.now() : new Date(options.now).getTime() });
  if (selected.kind === 'custom') {
    const validation = { kind: 'custom', certPath: selected.certificatePath, keyPath: selected.privateKeyPath };
    writePreflightSuccessState(runtimePaths, env, validation, null, options);
    return { ran: false, skipped: true, result: null, validation, served: selected };
  }
  const customRefusal = selected.customRefusal;
  if (customRefusal) console.warn(`Self-host TLS: ${customRefusal.message} Using the managed certificate instead.`);

  let automationResult = null;
  let challenge = null;
  let primaryError = null;
  let controller = null;
  let routerMappingRuntime = null;
  const shouldRunAutomation = shouldRunTlsAutomationBeforeServerStart(env, runtimePaths);

  try {
    if (shouldRunAutomation) {
      const bootstrapState = readJsonFile(runtimePaths.bootstrapConfigPath, {});
      const eligibilityFailure = getTlsProviderEligibility(bootstrapState, env);
      if (eligibilityFailure) {
        const tlsProvider = bootstrapState?.tls?.provider || (platform === 'win32' ? 'win-acme' : 'certbot');
        const tlsState = readJsonFile(runtimePaths.tlsStatePath, {
          certificatePath: certPath,
          privateKeyPath: keyPath,
          lastProvisionedAt: null,
          lastRenewalAttemptAt: null
        });
        automationResult = {
          tlsResult: {
            ...eligibilityFailure,
            state: {
              ...tlsState,
              mode: tlsProvider,
              challengeType: 'dns-01',
              hostname: bootstrapState.publicHostname || env.DOMAIN,
              status: 'blocked',
              updatedAt: toIsoString(options.now),
              blocker: eligibilityFailure.blocker,
              error: eligibilityFailure.error
            }
          }
        };
        throw new Error(eligibilityFailure.error);
      }
    }
    controller = new AbortController();
    routerMappingRuntime = createSelfHostedRouterMappingRuntime({
      ...options,
      signal: controller.signal,
      discoveryTimeoutMs: options.routerDiscoveryTimeoutMs
    });
    if (shouldRunAutomation) {
      const runSelfHostedAutomation = options.runSelfHostedAutomation || (
        await import('./automation.js')
      ).runSelfHostedAutomation;
      challenge = await acquireAcmeChallengeListener({
        env,
        runtimePaths,
        platform,
        listenSelfHostedAcmeHttpServer: options.listenSelfHostedAcmeHttpServer
      });
      if (challenge.ok !== true) {
        throw new Error(`ACME HTTP challenge listener could not be started: ${challenge.error}`);
      }
      automationResult = await runSelfHostedAutomation({
        ...options,
        env,
        runtimePaths,
        platform,
        signal: controller.signal,
        routerMappingRuntime,
        httpChallengeReady: challenge.skipped !== true,
        reachabilityScope: challenge.skipped === true ? 'all-services' : 'acme-http'
      });
    }

    ({ certificatePath: certPath, privateKeyPath: keyPath } = resolveTlsReadPaths(readJsonFile(runtimePaths.tlsStatePath, {}), env, runtimePaths));
    env.HTTPS_CERT_FULLCHAIN = certPath;
    env.HTTPS_CERT_PRIVKEY = keyPath;
    const validation = {
      certPath: await validateRuntimeTlsFile(certPath, 'TLS certificate', { env, platform }),
      keyPath: await validateRuntimeTlsFile(keyPath, 'TLS private key', { env, platform })
    };
    const bootstrapState = readJsonFile(runtimePaths.bootstrapConfigPath, {});
    const tlsState = readJsonFile(runtimePaths.tlsStatePath, {});
    const status = readTlsPairFiles(certPath, keyPath, resolveConfiguredTlsDomain(bootstrapState, env, tlsState), Date.now());
    if (!status.ok) throw new TlsPairRefusedError(status);
    writePreflightSuccessState(runtimePaths, env, { certPath, keyPath }, automationResult, options);

    return {
      ran: shouldRunAutomation,
      skipped: !shouldRunAutomation,
      result: automationResult,
      validation,
      served: { kind: 'managed', certificatePath: certPath, privateKeyPath: keyPath, notAfterMs: status.notAfterMs, customRefusal, hostname }
    };
  } catch (error) {
    writePreflightFailureState(runtimePaths, env, error, automationResult, options);
    const details = getTlsFailureDetails(automationResult);
    primaryError = new Error(
      `${describeTlsStartupRefusal({ hostname, challengeType: resolveTlsChallengeType(readJsonFile(runtimePaths.bootstrapConfigPath, {}), env), blocker: automationResult?.tlsResult?.blocker ?? (challenge?.ok === false ? 'http-challenge-server-unavailable' : 'tls-startup-validation-failed'), refusal: error.refusal ?? null, detail: error.message, customRefusal })} Details: cert=${certPath || '<unset>'} key=${keyPath || '<unset>'}: ${error.message}${details ? ` (${details})` : ''}`,
      { cause: error }
    );
    throw primaryError;
  } finally {
    controller?.abort();
    const outcomes = await Promise.allSettled([
      routerMappingRuntime?.stop(),
      Promise.resolve().then(() => releaseAcmeChallengeListener(challenge?.server))
    ]);
    const failures = outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason);
    if (failures.length) {
      if (primaryError) failures.unshift(primaryError);
      throw new AggregateError(failures, failures.map(error => error.message).join('; '), { cause: primaryError ?? failures[0] });
    }
  }
}

export function getSelfHostedTlsStartupPreflightPaths(env = process.env, options = {}) {
  return getSelfHostedRuntimePaths({
    env,
    platform: options.platform || process.platform
  });
}
