import http from 'http';
import fs from 'fs';
import path from 'path';
import { getSelfHostedRuntimePaths } from '../selfHostedRuntimePaths.js';
import { normalizeAcmeChallengeToken } from './acmeChallengeStore.js';
import { buildCanonicalRedirectLocation } from './httpsPortRedirectServer.js';
import { normalizeConfiguredWebOrigin } from '../clientOrigin.js';
import Logger from '../Logger.js';
import { sanitizeData } from '../dataSanitizer.js';

const logger = new Logger('SelfHostedAcmeHttpServer');

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });
  response.end(`${JSON.stringify(payload)}\n`);
}

function sendText(response, statusCode, payload) {
  response.writeHead(statusCode, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store'
  });
  response.end(String(payload));
}

async function readAcmeChallenge(runtimePaths, safeToken) {
  const candidates = [
    path.join(runtimePaths.acmeChallengesDir, safeToken),
    path.join(runtimePaths.acmeChallengesDir, '.well-known', 'acme-challenge', safeToken)
  ];
  for (const candidate of candidates) {
    try {
      return await fs.promises.readFile(candidate);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        continue;
      }
      throw error;
    }
  }
  return null;
}

function parseRequestTarget(request, canonicalOrigin) {
  if (typeof request.url !== 'string') {
    return null;
  }
  try {
    return new URL(request.url, canonicalOrigin);
  } catch {
    return null;
  }
}

async function handleSelfHostedAcmeRequest(request, response, state) {
  const requestUrl = parseRequestTarget(request, state.canonicalOrigin);
  if (!requestUrl) {
    sendText(response, 400, 'invalid request target');
    return;
  }

  if (requestUrl.pathname === '/health') {
    sendJson(response, 200, {
      status: 'ok',
      mode: 'self-host-acme-http',
      publicHost: state.publicHost
    });
    return;
  }

  if (requestUrl.pathname.startsWith('/.well-known/acme-challenge/')) {
    const token = requestUrl.pathname.slice('/.well-known/acme-challenge/'.length);
    let safeToken;
    try {
      safeToken = normalizeAcmeChallengeToken(token);
    } catch {
      sendText(response, 400, 'invalid challenge token');
      return;
    }
    const content = await readAcmeChallenge(state.runtimePaths, safeToken);
    if (content === null) {
      sendText(response, 404, 'challenge token not found');
      return;
    }
    response.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store'
    });
    response.end(content);
    return;
  }

  const redirectLocation = buildCanonicalRedirectLocation(state.canonicalOrigin, request.url);
  response.writeHead(301, {
    location: redirectLocation,
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store'
  });
  response.end(`<!doctype html><title>Moved</title><p>Moved to <a href="${escapeHtml(redirectLocation)}">${escapeHtml(redirectLocation)}</a></p>`);
}

function terminateRequest(response, error) {
  logger.error('Self-hosted ACME request failed', sanitizeData({ error: error?.message || String(error) }));
  try {
    if (!response.headersSent) {
      sendText(response, 500, 'challenge server error');
    } else {
      response.destroy(error);
    }
  } catch (terminationError) {
    logger.error('Self-hosted ACME response termination failed', sanitizeData({
      error: terminationError?.message || String(terminationError)
    }));
    try {
      response.destroy(terminationError);
    } catch (destroyError) {
      logger.error('Self-hosted ACME response destroy failed', sanitizeData({
        error: destroyError?.message || String(destroyError)
      }));
    }
  }
}

export function createSelfHostedAcmeHttpServer(options = {}) {
  const runtimePaths = getSelfHostedRuntimePaths(options);
  const canonicalOrigin = normalizeConfiguredWebOrigin(options.env.BETTER_AUTH_URL, 'BETTER_AUTH_URL');
  const publicHost = new URL(canonicalOrigin).hostname;
  const state = { runtimePaths, publicHost, canonicalOrigin };
  return http.createServer((request, response) => {
    void handleSelfHostedAcmeRequest(request, response, state).catch((error) => {
      terminateRequest(response, error);
    });
  });
}

export function listenSelfHostedAcmeHttpServer(options = {}) {
  const server = createSelfHostedAcmeHttpServer(options);
  const parsedPort = Number.parseInt(String(options.port ?? 80), 10);
  const listenPort = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 80;
  const listenHost = String(options.host || '0.0.0.0');

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, listenHost, () => {
      server.off('error', reject);
      server.on('error', (error) => {
        logger.error('Self-hosted ACME challenge server error', sanitizeData({
          error: error?.message || String(error)
        }));
      });
      const address = server.address();
      resolve({
        server,
        address
      });
    });
  });
}
