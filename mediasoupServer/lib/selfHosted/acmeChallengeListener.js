import { listenSelfHostedAcmeHttpServer } from './acmeHttpServer.js';
import { updateJsonState } from './stateStore.js';
import {
  flattenSelfHostedPortBindings,
  getRequiredSelfHostedPortRoles,
  listSelfHostedPortRanges
} from './index.js';

const DEFAULT_HTTP_CHALLENGE_PORT_CANDIDATES = Object.freeze([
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
]);

function toErrorMessage(error) {
  return String(error?.message || error || 'unknown error');  
}

function toIsoString(value = Date.now()) {
  return new Date(value).toISOString();
}

export function parseSelfHostedPort(value, fallback = null) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : fallback;
}

export function requiresHttpChallengeServer(env) {
  const challengeType = String(env.SELFHOST_TLS_CHALLENGE_TYPE || '').trim().toLowerCase();
  const includeRole = String(env.SELFHOST_INCLUDE_ACME_HTTP_ROLE || '').trim().toLowerCase();

  if (challengeType === 'dns-01') {
    return false;
  }

  if (includeRole) {
    return includeRole === 'true';
  }

  return true;
}

export function buildHttpChallengePortCandidates(env, preferredPort) {
  const configuredCandidates = String(env.SELFHOST_HTTP_CHALLENGE_PORT_CANDIDATES || '')
    .split(',')
    .map((value) => parseSelfHostedPort(value))
    .filter((value) => value != null);
  const initialPort = parseSelfHostedPort(preferredPort, 80);

  return Array.from(new Set([initialPort, ...configuredCandidates, ...DEFAULT_HTTP_CHALLENGE_PORT_CANDIDATES]));
}

function buildRuntimePortRoleState(env, httpChallengePort) {
  const portRoles = getRequiredSelfHostedPortRoles({
    env,
    acmeHttpLocalPort: httpChallengePort,
    includeAcmeHttpRole: requiresHttpChallengeServer(env)
  });

  return {
    portRoles,
    requiredPortBindings: flattenSelfHostedPortBindings(portRoles),
    requiredPortRanges: listSelfHostedPortRanges(portRoles)
  };
}

export function recordHttpChallengeStatus(runtimePaths, patch, env = process.env) {
  return updateJsonState(
    runtimePaths.portStatePath,
    (previousValue) => ({
      ...previousValue,
      ...(
        patch?.port != null
          ? buildRuntimePortRoleState(env, patch.port)
          : {}
      ),
      httpChallengeServer: {
        ...(previousValue?.httpChallengeServer || {}),
        ...patch
      }
    }),
    {
      version: 1,
      mappingStatus: 'pending',
      verificationStatus: 'pending'
    }
  );
}

export async function acquireAcmeChallengeListener(options = {}) {
  const env = options.env;
  const runtimePaths = options.runtimePaths;
  const configuredPort = parseSelfHostedPort(env.SELFHOST_HTTP_CHALLENGE_PORT, 80);
  const listenHost = String(env.SELFHOST_HTTP_LISTEN_IP || '0.0.0.0');

  if (!requiresHttpChallengeServer(env)) {
    await recordHttpChallengeStatus(runtimePaths, {
      status: 'not-required',
      host: null,
      port: null,
      configuredPort: null,
      fallbackApplied: false,
      updatedAt: toIsoString(),
      error: null
    }, env);

    return { ok: true, skipped: true, reason: 'challenge-type-does-not-require-http' };
  }

  const listen = options.listenSelfHostedAcmeHttpServer || listenSelfHostedAcmeHttpServer;
  let bound = null;
  let selectedPort = configuredPort;
  let lastError = null;

  for (const candidatePort of buildHttpChallengePortCandidates(env, configuredPort)) {
    try {
      bound = await listen({
        env,
        platform: options.platform,
        port: candidatePort,
        host: listenHost
      });
      selectedPort = candidatePort;
      break;
    } catch (error) {
      lastError = error;
    }
  }

  if (!bound) {
    const error = toErrorMessage(lastError || new Error('Failed to start the ACME HTTP challenge server.'));
    await recordHttpChallengeStatus(runtimePaths, {
      status: 'failed',
      host: listenHost,
      port: configuredPort,
      configuredPort,
      fallbackApplied: false,
      updatedAt: toIsoString(),
      error
    }, env);

    return { ok: false, skipped: false, error };
  }

  const boundPort = bound.address?.port ?? selectedPort;
  env.SELFHOST_HTTP_CHALLENGE_PORT = String(boundPort);

  try {
    await recordHttpChallengeStatus(runtimePaths, {
      status: 'listening',
      host: listenHost,
      port: boundPort,
      configuredPort,
      fallbackApplied: boundPort !== configuredPort,
      updatedAt: toIsoString(),
      error: null
    }, env);
  } catch (error) {
    try {
      await releaseAcmeChallengeListener(bound.server);
    } catch (releaseError) {
      throw new AggregateError(
        [error, releaseError],
        'ACME challenge listener state persistence and cleanup failed'
      );
    }
    throw error;
  }

  return { ok: true, skipped: false, server: bound.server, address: bound.address };
}

export function releaseAcmeChallengeListener(server) {
  return new Promise((resolve) => {
    if (!server) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}
