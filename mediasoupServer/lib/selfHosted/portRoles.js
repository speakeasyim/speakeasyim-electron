import {
  MEDIASOUP_DEFAULT_WEBRTC_PORT,
  resolveMediasoupWebRtcPort,
  resolveMediasoupWorkerCount
} from '../mediasoupPortPlan.js';
import { SELF_HOST_PUBLIC_HTTPS_DEFAULT_PORT } from '../../../shared/selfHostPortContract.mjs';

const MIN_PORT = 1;
const MAX_PORT = 65535;

export const SELF_HOST_PORT_PROTOCOL = Object.freeze({
  TCP: 'tcp',
  UDP: 'udp'
});

export const SELF_HOST_PORT_TARGET_KIND = Object.freeze({
  SINGLE: 'single',
  RANGE: 'range'
});

export const SELF_HOST_PORT_MAPPING_STRATEGY = Object.freeze({
  SINGLE_PORT: 'single-port',
  PER_BINDING: 'per-binding',
  RANGE: 'range'
});

export const SELF_HOST_REACHABILITY_STRATEGY = Object.freeze({
  HTTP_REQUEST: 'http-request',
  HTTPS_REQUEST: 'https-request',
  TCP_CONNECT: 'tcp-connect',
  UDP_PROBE: 'udp-probe',
  TCP_RANGE_SAMPLE: 'tcp-range-sample',
  UDP_RANGE_SAMPLE: 'udp-range-sample'
});

export const SELF_HOST_PORT_ROLE_ID = Object.freeze({
  ACME_HTTP: 'acme-http',
  PUBLIC_HTTPS: 'public-https',
  MEDIASOUP_WEBRTC_UDP: 'mediasoup-webrtc-udp',
  MEDIASOUP_WEBRTC_TCP: 'mediasoup-webrtc-tcp',
  MEDIASOUP_TRANSPORT_UDP: 'mediasoup-transport-udp',
  MEDIASOUP_TRANSPORT_TCP: 'mediasoup-transport-tcp'
});

export const DEFAULT_SELF_HOST_PORT_ROLE_OPTIONS = Object.freeze({
  acmeHttpPublicPort: 80,
  acmeHttpLocalPort: 80,
  fastifyListenPort: SELF_HOST_PUBLIC_HTTPS_DEFAULT_PORT,
  mediasoupWebRtcPort: MEDIASOUP_DEFAULT_WEBRTC_PORT,
  mediasoupMinPort: 40000,
  mediasoupMaxPort: 49999,
  includeTransportPortRanges: false,
  includeAcmeHttpRole: false
});

function parseInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseBoolean(value, fallback) {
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

function normalizePort(value, fallback, label) {
  const port = parseInteger(value, fallback);

  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    throw new RangeError(`${label} must be an integer between ${MIN_PORT} and ${MAX_PORT}.`);
  }

  return port;
}

function normalizeWorkerCount(value) {
  const workerCount = parseInteger(value, null);

  if (!Number.isInteger(workerCount) || workerCount < 1 || workerCount > 128) {
    throw new RangeError('mediasoupWorkerCount must be an integer between 1 and 128.');
  }

  return workerCount;
}

function normalizePortRange(minValue, maxValue, labels) {
  const minPort = normalizePort(minValue, DEFAULT_SELF_HOST_PORT_ROLE_OPTIONS.mediasoupMinPort, labels.minLabel);
  const maxPort = normalizePort(maxValue, DEFAULT_SELF_HOST_PORT_ROLE_OPTIONS.mediasoupMaxPort, labels.maxLabel);

  if (minPort > maxPort) {
    throw new RangeError(`${labels.minLabel} must be less than or equal to ${labels.maxLabel}.`);
  }

  return { minPort, maxPort };
}

function createBinding({
  roleId,
  protocol,
  localPort,
  publicPort,
  workerIndex = null,
  description
}) {
  const normalizedProtocol = String(protocol || '').toLowerCase();
  if (normalizedProtocol !== SELF_HOST_PORT_PROTOCOL.TCP && normalizedProtocol !== SELF_HOST_PORT_PROTOCOL.UDP) {
    throw new TypeError(`Unsupported protocol "${protocol}" for role "${roleId}".`);
  }

  return {
    id: `${roleId}:${normalizedProtocol}:${publicPort}`,
    roleId,
    protocol: normalizedProtocol,
    localPort,
    publicPort,
    workerIndex,
    description
  };
}

function createPortListBindings({
  roleId,
  protocol,
  startPort,
  count,
  description
}) {
  const endPort = startPort + count - 1;
  if (endPort > MAX_PORT) {
    throw new RangeError(
      `${roleId} requires ports ${startPort}-${endPort} for ${count} workers, which exceeds ${MAX_PORT}.`
    );
  }

  return Array.from({ length: count }, (_, index) => {
    const port = startPort + index;
    const suffix = count > 1 ? ` (worker ${index + 1})` : '';

    return createBinding({
      roleId,
      protocol,
      localPort: port,
      publicPort: port,
      workerIndex: count > 1 ? index : null,
      description: `${description}${suffix}`
    });
  });
}

function createSingleRole({
  id,
  label,
  service,
  protocol,
  autoMapStrategy,
  reachabilityStrategy,
  bindings,
  notes = []
}) {
  return {
    id,
    label,
    service,
    protocol,
    required: true,
    kind: SELF_HOST_PORT_TARGET_KIND.SINGLE,
    autoMapStrategy,
    reachabilityStrategy,
    bindings,
    notes
  };
}

function createRangeRole({
  id,
  label,
  service,
  protocol,
  startPort,
  endPort,
  autoMapStrategy,
  reachabilityStrategy,
  notes = []
}) {
  return {
    id,
    label,
    service,
    protocol,
    required: true,
    kind: SELF_HOST_PORT_TARGET_KIND.RANGE,
    autoMapStrategy,
    reachabilityStrategy,
    range: {
      id: `${id}:${protocol}:range`,
      roleId: id,
      protocol,
      localStartPort: startPort,
      localEndPort: endPort,
      publicStartPort: startPort,
      publicEndPort: endPort
    },
    notes
  };
}

function normalizeRoleOptions(options = {}) {
  const env = options.env || process.env;
  const mediasoupWorkerCount = normalizeWorkerCount(
    options.mediasoupWorkerCount ?? resolveMediasoupWorkerCount(env)
  );
  const fastifyListenPort = normalizePort(
    options.fastifyListenPort ?? env.FASTIFY_LISTEN_PORT,
    DEFAULT_SELF_HOST_PORT_ROLE_OPTIONS.fastifyListenPort,
    'fastifyListenPort'
  );
  const acmeHttpPort = normalizePort(
    options.acmeHttpPublicPort ?? options.acmeHttpPort,
    DEFAULT_SELF_HOST_PORT_ROLE_OPTIONS.acmeHttpPublicPort,
    'acmeHttpPublicPort'
  );
  const acmeHttpLocalPort = normalizePort(
    options.acmeHttpLocalPort ?? env.SELFHOST_HTTP_CHALLENGE_PORT ?? acmeHttpPort,
    DEFAULT_SELF_HOST_PORT_ROLE_OPTIONS.acmeHttpLocalPort,
    'acmeHttpLocalPort'
  );
  const publicHttpsPort = normalizePort(
    options.publicHttpsPort ?? env.SELFHOST_PUBLIC_HTTPS_PORT ?? fastifyListenPort,
    fastifyListenPort,
    'publicHttpsPort'
  );
  const mediasoupWebRtcPort = normalizePort(
    options.mediasoupWebRtcPort ?? resolveMediasoupWebRtcPort(env),
    DEFAULT_SELF_HOST_PORT_ROLE_OPTIONS.mediasoupWebRtcPort,
    'mediasoupWebRtcPort'
  );
  const transportRange = normalizePortRange(
    options.mediasoupMinPort ?? env.MEDIASOUP_MIN_PORT,
    options.mediasoupMaxPort ?? env.MEDIASOUP_MAX_PORT,
    {
      minLabel: 'mediasoupMinPort',
      maxLabel: 'mediasoupMaxPort'
    }
  );

  return {
    fastifyListenPort,
    acmeHttpPublicPort: acmeHttpPort,
    acmeHttpLocalPort,
    publicHttpsPort,
    mediasoupWebRtcPort,
    mediasoupWorkerCount,
    includeAcmeHttpRole: parseBoolean(
      options.includeAcmeHttpRole ?? env.SELFHOST_INCLUDE_ACME_HTTP_ROLE,
      DEFAULT_SELF_HOST_PORT_ROLE_OPTIONS.includeAcmeHttpRole
    ),
    includeTransportPortRanges: parseBoolean(
      options.includeTransportPortRanges ?? env.SELFHOST_INCLUDE_TRANSPORT_PORT_RANGES,
      DEFAULT_SELF_HOST_PORT_ROLE_OPTIONS.includeTransportPortRanges
    ),
    mediasoupMinPort: transportRange.minPort,
    mediasoupMaxPort: transportRange.maxPort
  };
}

export function getRequiredSelfHostedPortRoles(options = {}) {
  const resolved = normalizeRoleOptions(options);
  const webrtcUdpBindings = createPortListBindings({
    roleId: SELF_HOST_PORT_ROLE_ID.MEDIASOUP_WEBRTC_UDP,
    protocol: SELF_HOST_PORT_PROTOCOL.UDP,
    startPort: resolved.mediasoupWebRtcPort,
    count: resolved.mediasoupWorkerCount,
    description: 'Mediasoup WebRTC server UDP port'
  });
  const webrtcTcpBindings = createPortListBindings({
    roleId: SELF_HOST_PORT_ROLE_ID.MEDIASOUP_WEBRTC_TCP,
    protocol: SELF_HOST_PORT_PROTOCOL.TCP,
    startPort: resolved.mediasoupWebRtcPort,
    count: resolved.mediasoupWorkerCount,
    description: 'Mediasoup WebRTC server TCP port'
  });

  const roles = [];

  if (resolved.includeAcmeHttpRole) {
    roles.push(createSingleRole({
      id: SELF_HOST_PORT_ROLE_ID.ACME_HTTP,
      label: 'ACME HTTP challenge',
      service: 'edge-http',
      protocol: SELF_HOST_PORT_PROTOCOL.TCP,
      autoMapStrategy: SELF_HOST_PORT_MAPPING_STRATEGY.SINGLE_PORT,
      reachabilityStrategy: SELF_HOST_REACHABILITY_STRATEGY.HTTP_REQUEST,
      bindings: [
        createBinding({
          roleId: SELF_HOST_PORT_ROLE_ID.ACME_HTTP,
          protocol: SELF_HOST_PORT_PROTOCOL.TCP,
          localPort: resolved.acmeHttpLocalPort,
          publicPort: resolved.acmeHttpPublicPort,
          description: 'ACME HTTP challenge listener'
        })
      ]
    }));
  }

  roles.push(
    createSingleRole({
      id: SELF_HOST_PORT_ROLE_ID.PUBLIC_HTTPS,
      label: 'Public HTTPS',
      service: 'edge-https',
      protocol: SELF_HOST_PORT_PROTOCOL.TCP,
      autoMapStrategy: SELF_HOST_PORT_MAPPING_STRATEGY.SINGLE_PORT,
      reachabilityStrategy: SELF_HOST_REACHABILITY_STRATEGY.HTTPS_REQUEST,
      bindings: [
        createBinding({
          roleId: SELF_HOST_PORT_ROLE_ID.PUBLIC_HTTPS,
          protocol: SELF_HOST_PORT_PROTOCOL.TCP,
          localPort: resolved.fastifyListenPort,
          publicPort: resolved.publicHttpsPort,
          description: 'Public HTTPS listener for app/API/WebSocket traffic'
        })
      ]
    }),
    createSingleRole({
      id: SELF_HOST_PORT_ROLE_ID.MEDIASOUP_WEBRTC_UDP,
      label: 'Mediasoup WebRTC UDP',
      service: 'mediasoup-webrtc',
      protocol: SELF_HOST_PORT_PROTOCOL.UDP,
      autoMapStrategy: SELF_HOST_PORT_MAPPING_STRATEGY.PER_BINDING,
      reachabilityStrategy: SELF_HOST_REACHABILITY_STRATEGY.UDP_PROBE,
      bindings: webrtcUdpBindings
    }),
    createSingleRole({
      id: SELF_HOST_PORT_ROLE_ID.MEDIASOUP_WEBRTC_TCP,
      label: 'Mediasoup WebRTC TCP',
      service: 'mediasoup-webrtc',
      protocol: SELF_HOST_PORT_PROTOCOL.TCP,
      autoMapStrategy: SELF_HOST_PORT_MAPPING_STRATEGY.PER_BINDING,
      reachabilityStrategy: SELF_HOST_REACHABILITY_STRATEGY.TCP_CONNECT,
      bindings: webrtcTcpBindings
    })
  );

  if (resolved.includeTransportPortRanges) {
    roles.push(createRangeRole({
      id: SELF_HOST_PORT_ROLE_ID.MEDIASOUP_TRANSPORT_UDP,
      label: 'Mediasoup transport UDP range',
      service: 'mediasoup-transport',
      protocol: SELF_HOST_PORT_PROTOCOL.UDP,
      startPort: resolved.mediasoupMinPort,
      endPort: resolved.mediasoupMaxPort,
      autoMapStrategy: SELF_HOST_PORT_MAPPING_STRATEGY.RANGE,
      reachabilityStrategy: SELF_HOST_REACHABILITY_STRATEGY.UDP_RANGE_SAMPLE,
      notes: [
        'Large UDP ranges may not be fully supported by consumer router automatic mapping APIs.'
      ]
    }));
    roles.push(createRangeRole({
      id: SELF_HOST_PORT_ROLE_ID.MEDIASOUP_TRANSPORT_TCP,
      label: 'Mediasoup transport TCP range',
      service: 'mediasoup-transport',
      protocol: SELF_HOST_PORT_PROTOCOL.TCP,
      startPort: resolved.mediasoupMinPort,
      endPort: resolved.mediasoupMaxPort,
      autoMapStrategy: SELF_HOST_PORT_MAPPING_STRATEGY.RANGE,
      reachabilityStrategy: SELF_HOST_REACHABILITY_STRATEGY.TCP_RANGE_SAMPLE,
      notes: [
        'Large TCP ranges may not be fully supported by consumer router automatic mapping APIs.'
      ]
    }));
  }

  return roles;
}

export function flattenSelfHostedPortBindings(portRoles = []) {
  return portRoles.flatMap((role) => {
    if (!role || role.kind !== SELF_HOST_PORT_TARGET_KIND.SINGLE || !Array.isArray(role.bindings)) {
      return [];
    }

    return role.bindings.map((binding) => ({
      ...binding,
      roleLabel: role.label,
      service: role.service,
      required: role.required,
      autoMapStrategy: role.autoMapStrategy,
      reachabilityStrategy: role.reachabilityStrategy
    }));
  });
}

export function listSelfHostedPortRanges(portRoles = []) {
  return portRoles.flatMap((role) => {
    if (!role || role.kind !== SELF_HOST_PORT_TARGET_KIND.RANGE || !role.range) {
      return [];
    }

    return [{
      ...role.range,
      roleLabel: role.label,
      service: role.service,
      required: role.required,
      autoMapStrategy: role.autoMapStrategy,
      reachabilityStrategy: role.reachabilityStrategy,
      notes: Array.isArray(role.notes) ? [...role.notes] : []
    }];
  });
}

export function getSelfHostedPortRole(portRoles = [], roleId) {
  return portRoles.find((role) => role && role.id === roleId) || null;
}
