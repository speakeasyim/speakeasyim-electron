import net from 'node:net';
import { normalizeConfiguredWebOrigin } from '../clientOrigin.js';

const DEFAULT_PEEK_TIMEOUT_MS = 5000;
const MAX_HTTP_REQUEST_LINE_BYTES = 8192;
const HTTP_METHODS = Object.freeze([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'TRACE'
]);

function isDisabledValue(value) {
  return ['0', 'false', 'no', 'off'].includes(String(value || '').trim().toLowerCase());
}

export function isHttpsPortHttpRedirectEnabled(env = process.env) {
  return !isDisabledValue(env.SELFHOST_ENABLE_HTTPS_PORT_HTTP_REDIRECT);
}

function parseHttpRequestLine(chunk) {
  const text = chunk.toString('latin1', 0, Math.min(chunk.length, MAX_HTTP_REQUEST_LINE_BYTES));
  const endIndex = text.indexOf('\n');
  const requestLine = (endIndex === -1 ? text : text.slice(0, endIndex)).trimEnd();
  const match = requestLine.match(/^([A-Z]+)\s+(\S+)\s+HTTP\/\d(?:\.\d)?$/u);
  if (!match || !HTTP_METHODS.includes(match[1])) {
    return null;
  }
  return {
    method: match[1],
    target: match[2]
  };
}

function normalizeRedirectPath(requestTarget) {
  if (typeof requestTarget !== 'string' || requestTarget.length === 0) {
    return '/';
  }

  if (requestTarget.startsWith('/')) {
    if (requestTarget.startsWith('//')) {
      return `/${requestTarget.replace(/^\/+/u, '')}`;
    }
    return requestTarget;
  }

  try {
    const parsedTarget = new URL(requestTarget);
    return `${parsedTarget.pathname}${parsedTarget.search}`;
  } catch {
    return '/';
  }
}

export function buildCanonicalRedirectLocation(canonicalServerOrigin, requestTarget) {
  const path = normalizeRedirectPath(requestTarget);
  const redirectUrl = new URL(path, canonicalServerOrigin);
  if (redirectUrl.origin !== canonicalServerOrigin) {
    return new URL('/', canonicalServerOrigin).toString();
  }
  return redirectUrl.toString();
}

function writeRedirect(socket, location) {
  const body = `Redirecting to ${location}\n`;
  const response = [
    'HTTP/1.1 308 Permanent Redirect',
    `Location: ${location}`,
    'Connection: close',
    'Cache-Control: no-store',
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    '',
    body
  ].join('\r\n');
  socket.end(response);
}

export function createHttpsPortRedirectServer({
  tlsServer,
  canonicalServerOrigin,
  peekTimeoutMs = DEFAULT_PEEK_TIMEOUT_MS
}) {
  if (!tlsServer || typeof tlsServer.emit !== 'function') {
    throw new TypeError('tlsServer must be a Node TLS/HTTPS server.');
  }
  let normalizedCanonicalOrigin;
  try {
    normalizedCanonicalOrigin = normalizeConfiguredWebOrigin(canonicalServerOrigin, 'canonicalServerOrigin');
  } catch {
    throw new TypeError('canonicalServerOrigin is required.');
  }
  if (normalizedCanonicalOrigin !== canonicalServerOrigin) {
    throw new TypeError('canonicalServerOrigin must be an exact canonical origin.');
  }

  const methodMarkers = HTTP_METHODS.map((method) => `${method} `);

  return net.createServer({ pauseOnConnect: true }, (socket) => {
    let accumulated = Buffer.alloc(0);
    let httpOwned = false;
    let terminal = false;
    let timer;

    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
    };
    const destroy = (error) => {
      if (terminal) {
        return;
      }
      terminal = true;
      cleanup();
      socket.destroy(error);
    };
    const handoff = () => {
      if (terminal) {
        return;
      }
      terminal = true;
      cleanup();
      socket.pause();
      socket.unshift(accumulated);
      tlsServer.emit('connection', socket);
    };
    const redirect = (requestLine) => {
      if (terminal) {
        return;
      }
      terminal = true;
      cleanup();
      writeRedirect(socket, buildCanonicalRedirectLocation(normalizedCanonicalOrigin, requestLine.target));
    };
    const onError = (error) => {
      destroy(error);
    };
    const onData = (chunk) => {
      accumulated = Buffer.concat([accumulated, chunk]);
      const prefix = accumulated.toString('latin1');
      if (!httpOwned) {
        httpOwned = methodMarkers.some((marker) => prefix.startsWith(marker));
        if (!httpOwned && !methodMarkers.some((marker) => marker.startsWith(prefix))) {
          handoff();
          return;
        }
      }

      const newlineIndex = accumulated.indexOf(0x0a);
      if (newlineIndex !== -1) {
        const lineByteLength = newlineIndex + 1;
        if (lineByteLength > MAX_HTTP_REQUEST_LINE_BYTES) {
          destroy();
          return;
        }
        const requestLine = parseHttpRequestLine(accumulated.subarray(0, lineByteLength));
        if (!requestLine) {
          destroy();
          return;
        }
        redirect(requestLine);
        return;
      }
      if (httpOwned && accumulated.length > MAX_HTTP_REQUEST_LINE_BYTES) {
        destroy();
      }
    };

    timer = setTimeout(() => destroy(), peekTimeoutMs);
    socket.on('data', onData);
    socket.on('error', onError);
    socket.resume();
  });
}
