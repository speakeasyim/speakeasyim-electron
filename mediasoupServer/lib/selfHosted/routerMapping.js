import {
  SELF_HOST_PORT_MAPPING_METHOD,
  SELF_HOST_PORT_MAPPING_STATUS,
  createPortMappingAttemptResult,
  getBlockingPortMappingAttempts,
  summarizePortMappingAttemptResults
} from './portMappingContracts.js';
import {
  SELF_HOST_PORT_TARGET_KIND,
  flattenSelfHostedPortBindings,
  listSelfHostedPortRanges
} from './portRoles.js';

function toErrorMessage(error) {
  if (!error) {
    return null;
  }

  return String(error.message || error);
}

function normalizeTimeoutMs(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

async function withGatewayTimeout(operation, context = {}) {
  const timeoutMs = normalizeTimeoutMs(
    context.timeoutMs ?? process.env.SELFHOST_ROUTER_MAPPING_REQUEST_TIMEOUT_MS,
    8_000
  );
  let timeout = null;
  const signal = context.signal;
  signal?.throwIfAborted();
  let onAbort = null;

  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          context.gateway?.mappingWaiterTimedOut?.();
          const error = new Error(`Router mapping ${context.method || 'gateway'} request timed out after ${timeoutMs}ms.`);
          error.code = 'MAPPING_PENDING';
          reject(error);
        }, timeoutMs);
        onAbort = () => reject(signal.reason);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      })
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

function toAsyncIterable(value) {
  if (!value) {
    return [];
  }

  if (typeof value[Symbol.asyncIterator] === 'function' || typeof value[Symbol.iterator] === 'function') {
    return value;
  }

  return [value];
}

function extractNumericPort(...values) {
  for (const value of values) {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
      return parsed;
    }
  }

  return null;
}

async function collectAsyncValues(value, signal) {
  const items = [];

  for await (const item of toAsyncIterable(value)) {
    signal?.throwIfAborted();
    items.push(item);
  }

  return items;
}

function flattenGatewayValues(values = []) {
  return values.flatMap((value) => Array.isArray(value) ? value : [value]).filter(Boolean);
}

function normalizeMappingMethod(value) {
  const normalized = String(value ?? '').toLowerCase();

  if (Object.values(SELF_HOST_PORT_MAPPING_METHOD).includes(normalized)) {
    return normalized;
  }

  return null;
}

function chooseTextValue(values, fallback = null) {
  for (const value of values) {
    const normalized = (value ?? '');
    if (normalized) {
      return normalized;
    }
  }

  return fallback;
}

function getPreferredAddress(primaryAddress, gateway) {
  if (primaryAddress) {
    return primaryAddress;
  }

  return getGatewayExternalAddress(gateway);
}

function getLocalAddress(input, options) {
  return chooseTextValue([
    input.localAddress,
    options.localAddress
  ], '');
}

function getPublicAddress(input, options) {
  return chooseTextValue([
    input.publicAddress,
    input.publicHost,
    options.publicAddress
  ]);
}

async function collectGatewaysFromClient(client, options = {}) {
  options.signal?.throwIfAborted();
  if (!client) {
    return [];
  }

  let source = client;

  if (typeof source === 'function') {
    source = source(options);
  }

  if (source && typeof source.discoverGateways === 'function') {
    source = source.discoverGateways(options);
  } else if (source && typeof source.findGateways === 'function') {
    source = source.findGateways(options);
  } else if (source && typeof source.getGateways === 'function') {
    source = source.getGateways(options);
  } else if (source && Array.isArray(source.gateways)) {
    source = source.gateways;
  } else if (source && Array.isArray(source)) {
    source = source;
  } else {
    return [];
  }

  if (source && typeof source.then === 'function') {
    source = await source;
  }

  options.signal?.throwIfAborted();
  return flattenGatewayValues(await collectAsyncValues(source, options.signal));
}

function getGatewayMethod(gateway, fallbackMethod) {
  const gatewayMethod = normalizeMappingMethod(gateway?.method);

  if (gatewayMethod) {
    return gatewayMethod;
  }

  const normalizedFallback = normalizeMappingMethod(fallbackMethod);
  if (normalizedFallback) {
    return normalizedFallback;
  }

  return SELF_HOST_PORT_MAPPING_METHOD.UNKNOWN;
}

function getGatewayId(gateway, clientMethod, index) {
  const explicitId = chooseTextValue([
    gateway?.gatewayId,
    gateway?.id,
    gateway?.name
  ]);

  if (explicitId) {
    return explicitId;
  }

  return `${getGatewayMethod(gateway, clientMethod)}:${index}`;
}

function getGatewayExternalAddress(gateway) {
  return chooseTextValue([
    gateway?.externalAddress,
    gateway?.externalIp,
    gateway?.externalHost
  ]);
}

function getGatewayInvoker(gateway, kind) {
  if (!gateway) {
    return null;
  }

  if (kind === SELF_HOST_PORT_TARGET_KIND.RANGE) {
    if (typeof gateway.mapRange === 'function') {
      return gateway.mapRange;
    }

    if (typeof gateway.mapPortRange === 'function') {
      return gateway.mapPortRange;
    }

    if (typeof gateway.mapRangePort === 'function') {
      return gateway.mapRangePort;
    }

    return typeof gateway.mapAllRange === 'function' ? gateway.mapAllRange : null;
  }

  if (typeof gateway.map === 'function') {
    return gateway.map;
  }

  if (typeof gateway.mapPort === 'function') {
    return gateway.mapPort;
  }

  if (typeof gateway.mapBinding === 'function') {
    return gateway.mapBinding;
  }

  return typeof gateway.mapAll === 'function' ? gateway.mapAll : null;
}

function getClientSingleMapper(client) {
  if (!client) {
    return null;
  }

  return typeof client.mapPort === 'function'
    ? client.mapPort
    : typeof client.map === 'function'
      ? client.map
      : null;
}

function getClientRangeMapper(client) {
  if (!client) {
    return null;
  }

  return typeof client.mapRange === 'function'
    ? client.mapRange
    : typeof client.mapPortRange === 'function'
      ? client.mapPortRange
      : null;
}

function buildSamplePorts(rangeTarget) {
  const ports = [rangeTarget.publicStartPort, rangeTarget.publicEndPort];

  if (
    Number.isInteger(rangeTarget.publicStartPort) &&
    Number.isInteger(rangeTarget.publicEndPort) &&
    rangeTarget.publicEndPort > rangeTarget.publicStartPort
  ) {
    const midpoint = Math.floor((rangeTarget.publicStartPort + rangeTarget.publicEndPort) / 2);
    ports.push(midpoint);
  }

  return Array.from(new Set(ports.filter((port) => Number.isInteger(port))));
}

function normalizeGatewayResponse({
  roleId,
  targetId,
  targetKind,
  protocol,
  method,
  gatewayId,
  request,
  response,
  error,
  fallbackStatus = SELF_HOST_PORT_MAPPING_STATUS.MAPPED,
  fallbackDetails = {}
}) {
  if (error) {
    const errorMessage = toErrorMessage(error);
    const normalizedStatus = /unsupported|not supported|not implemented/i.test(errorMessage || '') || /unsupported|not supported|not implemented/i.test(String(error?.code || ''))
      ? SELF_HOST_PORT_MAPPING_STATUS.UNSUPPORTED
      : SELF_HOST_PORT_MAPPING_STATUS.FAILED;

    return createPortMappingAttemptResult({
      roleId,
      targetId,
      targetKind,
      protocol,
      method,
      gatewayId,
      status: normalizedStatus,
      externalAddress: getGatewayExternalAddress(request?.gateway),
      errorCode: error?.code ? String(error.code) : null,
      errorMessage,
      details: {
        ...fallbackDetails,
        response: response ?? null
      },
      publicPort: request.publicPort ?? null,
      publicStartPort: request.publicStartPort ?? null,
      publicEndPort: request.publicEndPort ?? null,
      localPort: request.localPort ?? null,
      localStartPort: request.localStartPort ?? null,
      localEndPort: request.localEndPort ?? null
    });
  }

  const normalizedResponse = response && typeof response === 'object' ? response : {};
  const status = chooseTextValue([
    normalizedResponse.status,
    normalizedResponse.result
  ], fallbackStatus).toLowerCase();
  const resolvedStatus = Object.values(SELF_HOST_PORT_MAPPING_STATUS).includes(status)
    ? status
    : SELF_HOST_PORT_MAPPING_STATUS.FAILED;
  const responseExternalAddress = chooseTextValue([
    normalizedResponse.externalAddress,
    normalizedResponse.externalIp,
    normalizedResponse.externalHost
  ]);
  const leaseDurationSeconds = normalizedResponse.leaseDurationSeconds ?? null;
  const resolvedPublicPort = extractNumericPort(
    normalizedResponse.externalPort,
    normalizedResponse.publicPort,
    normalizedResponse.details?.externalPort,
    normalizedResponse.details?.publicPort
  );
  const resolvedLocalPort = extractNumericPort(
    normalizedResponse.internalPort,
    normalizedResponse.localPort,
    normalizedResponse.privatePort,
    normalizedResponse.details?.internalPort,
    normalizedResponse.details?.localPort,
    normalizedResponse.details?.privatePort
  );

  if (targetKind === SELF_HOST_PORT_TARGET_KIND.SINGLE) {
    const requestedPublicPort = extractNumericPort(request.publicPort);
    const requestedLocalPort = extractNumericPort(request.localPort);

    if (requestedPublicPort != null && resolvedPublicPort != null && requestedPublicPort !== resolvedPublicPort) {
      return createPortMappingAttemptResult({
        roleId,
        targetId,
        targetKind,
        protocol,
        method,
        gatewayId,
        status: SELF_HOST_PORT_MAPPING_STATUS.BLOCKED,
        externalAddress: getPreferredAddress(responseExternalAddress, request?.gateway),
        leaseDurationSeconds,
        errorMessage: `Gateway mapped required public port ${requestedPublicPort} to ${resolvedPublicPort} instead.`,
        details: {
          ...fallbackDetails,
          ...normalizedResponse.details,
          response: normalizedResponse,
          requestedPublicPort,
          resolvedPublicPort
        },
        publicPort: request.publicPort ?? null,
        localPort: request.localPort ?? null,
        requiresManualIntervention: true
      });
    }

    if (requestedLocalPort != null && resolvedLocalPort != null && requestedLocalPort !== resolvedLocalPort) {
      return createPortMappingAttemptResult({
        roleId,
        targetId,
        targetKind,
        protocol,
        method,
        gatewayId,
        status: SELF_HOST_PORT_MAPPING_STATUS.BLOCKED,
        externalAddress: getPreferredAddress(responseExternalAddress, request?.gateway),
        leaseDurationSeconds,
        errorMessage: `Gateway mapped local port ${resolvedLocalPort} instead of required local port ${requestedLocalPort}.`,
        details: {
          ...fallbackDetails,
          ...normalizedResponse.details,
          response: normalizedResponse,
          requestedLocalPort,
          resolvedLocalPort
        },
        publicPort: request.publicPort ?? null,
        localPort: request.localPort ?? null,
        requiresManualIntervention: true
      });
    }
  }

  return createPortMappingAttemptResult({
    roleId,
    targetId,
    targetKind,
    protocol,
    method,
    gatewayId,
    status: resolvedStatus,
    externalAddress: getPreferredAddress(responseExternalAddress, request?.gateway),
    leaseDurationSeconds,
    errorCode: normalizedResponse.errorCode || null,
    errorMessage: normalizedResponse.errorMessage || null,
    details: {
      ...fallbackDetails,
      ...normalizedResponse.details,
      response: normalizedResponse
    },
    publicPort: request.publicPort ?? null,
    publicStartPort: request.publicStartPort ?? null,
    publicEndPort: request.publicEndPort ?? null,
    localPort: request.localPort ?? null,
    localStartPort: request.localStartPort ?? null,
    localEndPort: request.localEndPort ?? null,
    requiresManualIntervention:
      normalizedResponse.requiresManualIntervention == null
        ? undefined
        : Boolean(normalizedResponse.requiresManualIntervention)
  });
}

async function mapSingleBindingThroughGateway({
  role,
  binding,
  client,
  gateway,
  clientMethod,
  localAddress,
  publicAddress,
  requestId,
  signal
}) {
  signal?.throwIfAborted();
  const gatewayId = getGatewayId(gateway, clientMethod, requestId);
  const method = getGatewayMethod(gateway, clientMethod);
  const invoke = getClientSingleMapper(client) || getGatewayInvoker(gateway, SELF_HOST_PORT_TARGET_KIND.SINGLE);

  if (!invoke) {
    return createPortMappingAttemptResult({
      roleId: role.id,
      targetId: binding.id,
      targetKind: SELF_HOST_PORT_TARGET_KIND.SINGLE,
      protocol: binding.protocol,
      method,
      gatewayId,
      status: SELF_HOST_PORT_MAPPING_STATUS.UNSUPPORTED,
      publicPort: binding.publicPort,
      localPort: binding.localPort,
      externalAddress: getGatewayExternalAddress(gateway),
      errorMessage: 'Gateway adapter does not expose a single-port mapping method.',
      details: {
        publicAddress,
        localAddress,
        binding
      }
    });
  }

  const request = {
    gateway,
    role,
    binding,
    publicPort: binding.publicPort,
    localPort: binding.localPort
  };

  try {
    const response = await withGatewayTimeout(invoke.call(gateway, binding.localPort, localAddress, {
      protocol: binding.protocol,
      externalPort: binding.publicPort,
      publicAddress,
      description: binding.description,
      ttl: binding.leaseDurationSeconds == null ? undefined : binding.leaseDurationSeconds * 1000,
      signal
    }), { method, signal, gateway });
    signal?.throwIfAborted();

    return normalizeGatewayResponse({
      roleId: role.id,
      targetId: binding.id,
      targetKind: SELF_HOST_PORT_TARGET_KIND.SINGLE,
      protocol: binding.protocol,
      method,
      gatewayId,
      request,
      response,
      fallbackDetails: {
        publicAddress,
        localAddress,
        binding
      }
    });
  } catch (error) {
    if (signal?.aborted && error === signal.reason) throw error;
    return normalizeGatewayResponse({
      roleId: role.id,
      targetId: binding.id,
      targetKind: SELF_HOST_PORT_TARGET_KIND.SINGLE,
      protocol: binding.protocol,
      method,
      gatewayId,
      request,
      error,
      fallbackDetails: {
        publicAddress,
        localAddress,
        binding
      }
    });
  }
}

async function mapRangeThroughGateway({
  role,
  range,
  client,
  gateway,
  clientMethod,
  localAddress,
  publicAddress,
  requestId,
  signal
}) {
  signal?.throwIfAborted();
  const gatewayId = getGatewayId(gateway, clientMethod, requestId);
  const method = getGatewayMethod(gateway, clientMethod);
  const invoke = getClientRangeMapper(client) || getGatewayInvoker(gateway, SELF_HOST_PORT_TARGET_KIND.RANGE);

  if (!invoke) {
    return createPortMappingAttemptResult({
      roleId: role.id,
      targetId: range.id,
      targetKind: SELF_HOST_PORT_TARGET_KIND.RANGE,
      protocol: range.protocol,
      method,
      gatewayId,
      status: SELF_HOST_PORT_MAPPING_STATUS.UNSUPPORTED,
      publicStartPort: range.publicStartPort,
      publicEndPort: range.publicEndPort,
      localStartPort: range.localStartPort,
      localEndPort: range.localEndPort,
      externalAddress: getGatewayExternalAddress(gateway),
      errorMessage: 'Gateway adapter does not expose a range mapping method.',
      details: {
        publicAddress,
        localAddress,
        range
      }
    });
  }

  const request = {
    gateway,
    role,
    range,
    publicStartPort: range.publicStartPort,
    publicEndPort: range.publicEndPort,
    localStartPort: range.localStartPort,
    localEndPort: range.localEndPort
  };

  try {
    const response = await withGatewayTimeout(invoke.call(gateway, range.localStartPort, localAddress, {
      protocol: range.protocol,
      publicStartPort: range.publicStartPort,
      publicEndPort: range.publicEndPort,
      localStartPort: range.localStartPort,
      localEndPort: range.localEndPort,
      publicAddress,
      description: `${range.roleLabel || role.label} range`,
      signal
    }), { method, signal, gateway });
    signal?.throwIfAborted();

    return normalizeGatewayResponse({
      roleId: role.id,
      targetId: range.id,
      targetKind: SELF_HOST_PORT_TARGET_KIND.RANGE,
      protocol: range.protocol,
      method,
      gatewayId,
      request,
      response,
      fallbackDetails: {
        publicAddress,
        localAddress,
        range
      }
    });
  } catch (error) {
    if (signal?.aborted && error === signal.reason) throw error;
    return normalizeGatewayResponse({
      roleId: role.id,
      targetId: range.id,
      targetKind: SELF_HOST_PORT_TARGET_KIND.RANGE,
      protocol: range.protocol,
      method,
      gatewayId,
      request,
      error,
      fallbackDetails: {
        publicAddress,
        localAddress,
        range
      }
    });
  }
}

export function buildRouterMappingTargets(portRoles = []) {
  const singleBindings = flattenSelfHostedPortBindings(portRoles).map((binding) => ({
    roleId: binding.roleId,
    targetId: binding.id,
    targetKind: SELF_HOST_PORT_TARGET_KIND.SINGLE,
    protocol: binding.protocol,
    localPort: binding.localPort,
    publicPort: binding.publicPort,
    description: binding.description,
    autoMapStrategy: binding.autoMapStrategy,
    roleLabel: binding.roleLabel,
    service: binding.service,
    required: binding.required,
    binding
  }));

  const rangeTargets = listSelfHostedPortRanges(portRoles).map((range) => ({
    roleId: range.roleId,
    targetId: range.id,
    targetKind: SELF_HOST_PORT_TARGET_KIND.RANGE,
    protocol: range.protocol,
    localStartPort: range.localStartPort,
    localEndPort: range.localEndPort,
    publicStartPort: range.publicStartPort,
    publicEndPort: range.publicEndPort,
    description: range.roleLabel,
    autoMapStrategy: range.autoMapStrategy,
    roleLabel: range.roleLabel,
    service: range.service,
    required: range.required,
    range,
    samplePorts: buildSamplePorts(range)
  }));

  return {
    singleBindings,
    rangeTargets
  };
}

export function createRouterMappingExecutor(options = {}) {
  const clients = options.clients || {};

  async function collectGatewayAdapters(method, client, clientOptions) {
    const gateways = await collectGatewaysFromClient(client, clientOptions);
    const clientSingleMapper = typeof client?.mapPort === 'function' ? client.mapPort : typeof client?.map === 'function' ? client.map : null;
    const clientRangeMapper = typeof client?.mapRange === 'function'
      ? client.mapRange
      : typeof client?.mapPortRange === 'function'
        ? client.mapPortRange
        : null;

    return gateways.map((gateway, index) => {
      if (gateway && typeof gateway === 'object') {
        if (gateway.method == null) {
          gateway.method = getGatewayMethod(gateway, method);
        }

        if (gateway.map == null && clientSingleMapper) {
          gateway.map = clientSingleMapper;
        }

        if (gateway.mapPort == null && clientSingleMapper) {
          gateway.mapPort = clientSingleMapper;
        }

        if (gateway.mapRange == null && clientRangeMapper) {
          gateway.mapRange = clientRangeMapper;
        }

        if (gateway.mapPortRange == null && clientRangeMapper) {
          gateway.mapPortRange = clientRangeMapper;
        }

        if (gateway.gatewayId == null) {
          gateway.gatewayId = getGatewayId(gateway, method, index);
        }

        return gateway;
      }

      return {
        value: gateway,
        method: getGatewayMethod(gateway, method),
        gatewayId: getGatewayId(gateway, method, index)
      };
    });
  }

  async function mapPortRoles(input = {}) {
    const signal = input.signal;
    signal?.throwIfAborted();
    const portRoles = Array.isArray(input.portRoles) ? input.portRoles : [];
    const localAddress = getLocalAddress(input, options);
    const publicAddress = getPublicAddress(input, options);
    const autoFallbackToSamples = input.autoFallbackToSamples ?? true;
    const includeRangeTargets = input.includeRangeTargets ?? true;

    if (!localAddress) {
      const targets = buildRouterMappingTargets(portRoles);
      const blockedResults = [
        ...targets.singleBindings.map((binding) => createPortMappingAttemptResult({
          roleId: binding.roleId,
          targetId: binding.targetId,
          targetKind: SELF_HOST_PORT_TARGET_KIND.SINGLE,
          protocol: binding.protocol,
          method: SELF_HOST_PORT_MAPPING_METHOD.UNKNOWN,
          status: SELF_HOST_PORT_MAPPING_STATUS.BLOCKED,
          publicPort: binding.publicPort,
          localPort: binding.localPort,
          errorMessage: 'localAddress is required for router mapping.',
          details: {
            publicAddress,
            binding
          }
        })),
        ...(includeRangeTargets
          ? targets.rangeTargets.map((range) => createPortMappingAttemptResult({
            roleId: range.roleId,
            targetId: range.targetId,
            targetKind: SELF_HOST_PORT_TARGET_KIND.RANGE,
            protocol: range.protocol,
            method: SELF_HOST_PORT_MAPPING_METHOD.UNKNOWN,
            status: SELF_HOST_PORT_MAPPING_STATUS.BLOCKED,
            publicStartPort: range.publicStartPort,
            publicEndPort: range.publicEndPort,
            localStartPort: range.localStartPort,
            localEndPort: range.localEndPort,
            errorMessage: 'localAddress is required for router mapping.',
            details: {
              publicAddress,
              range
            }
          }))
          : [])
      ];

      return {
        enabled: true,
        localAddress: null,
        publicAddress,
        results: blockedResults,
        summary: summarizePortMappingAttemptResults(blockedResults),
        blocked: true
      };
    }

    const portTargets = buildRouterMappingTargets(portRoles);
    const results = [];
    const finish = () => {
      signal?.throwIfAborted();
      return {
        enabled: true,
        localAddress,
        publicAddress,
        portRoles,
        targets: portTargets,
        results,
        summary: summarizePortMappingAttemptResults(results),
        blockers: getBlockingPortMappingAttempts(results)
      };
    };
    const clientsByMethod = {
      [SELF_HOST_PORT_MAPPING_METHOD.UPNP]: clients.upnp || null,
      [SELF_HOST_PORT_MAPPING_METHOD.PCP]: clients.pcp || null,
      [SELF_HOST_PORT_MAPPING_METHOD.NAT_PMP]: clients.natPmp || null
    };
    const gatewayGroups = {
      [SELF_HOST_PORT_MAPPING_METHOD.UPNP]: await collectGatewayAdapters(SELF_HOST_PORT_MAPPING_METHOD.UPNP, clients.upnp, {
        localAddress,
        publicAddress,
        portRoles,
        signal
      }),
      [SELF_HOST_PORT_MAPPING_METHOD.PCP]: await collectGatewayAdapters(SELF_HOST_PORT_MAPPING_METHOD.PCP, clients.pcp, {
        localAddress,
        publicAddress,
        portRoles,
        signal
      }),
      [SELF_HOST_PORT_MAPPING_METHOD.NAT_PMP]: await collectGatewayAdapters(SELF_HOST_PORT_MAPPING_METHOD.NAT_PMP, clients.natPmp, {
        localAddress,
        publicAddress,
        portRoles,
        signal
      })
    };
    const targetMethods = [
      SELF_HOST_PORT_MAPPING_METHOD.UPNP,
      SELF_HOST_PORT_MAPPING_METHOD.PCP,
      SELF_HOST_PORT_MAPPING_METHOD.NAT_PMP
    ];

    for (const binding of portTargets.singleBindings) {
      signal?.throwIfAborted();
      let mapped = false;

      for (const method of targetMethods) {
        const gateways = gatewayGroups[method] || [];

        if (gateways.length === 0) {
          continue;
        }

        for (const gateway of gateways) {
          const attempt = await mapSingleBindingThroughGateway({
            role: {
              id: binding.roleId,
              label: binding.roleLabel || binding.roleId
            },
            binding: {
              ...binding.binding,
              publicPort: binding.publicPort,
              localPort: binding.localPort
            },
            client: clientsByMethod[method],
            gateway,
            clientMethod: method,
            localAddress,
            publicAddress,
            requestId: results.length,
            signal
          });

          results.push(attempt);
          if (attempt.errorCode === 'MAPPING_PENDING') return finish();

          if (attempt.success) {
            mapped = true;
            break;
          }
        }

        if (mapped) {
          break;
        }
      }

      if (!mapped && targetMethods.every((method) => (gatewayGroups[method] || []).length === 0)) {
        results.push(createPortMappingAttemptResult({
          roleId: binding.roleId,
          targetId: binding.targetId,
          targetKind: SELF_HOST_PORT_TARGET_KIND.SINGLE,
          protocol: binding.protocol,
          method: SELF_HOST_PORT_MAPPING_METHOD.UNKNOWN,
          status: SELF_HOST_PORT_MAPPING_STATUS.UNSUPPORTED,
          publicPort: binding.publicPort,
          localPort: binding.localPort,
          errorMessage: 'No UPnP, PCP, or NAT-PMP gateway adapters were discovered.',
          details: {
            publicAddress,
            localAddress,
            binding
          }
        }));
      }
    }

    if (includeRangeTargets) {
      for (const range of portTargets.rangeTargets) {
        signal?.throwIfAborted();
        const role = {
          id: range.roleId,
          label: range.roleLabel || range.roleId
        };
        let primaryAttempt = null;

        for (const method of targetMethods) {
          const gateways = gatewayGroups[method] || [];

          if (gateways.length === 0) {
            continue;
          }

          for (const gateway of gateways) {
            primaryAttempt = await mapRangeThroughGateway({
              role,
              range: range.range,
              client: clientsByMethod[method],
              gateway,
              clientMethod: method,
              localAddress,
              publicAddress,
              requestId: results.length,
              signal
            });

            results.push(primaryAttempt);
            if (primaryAttempt.errorCode === 'MAPPING_PENDING') return finish();

            if (primaryAttempt.success) {
              break;
            }
          }

          if (primaryAttempt?.success) {
            break;
          }
        }

        if (primaryAttempt?.success || !autoFallbackToSamples) {
          continue;
        }

        const fallbackTargets = range.samplePorts.map((port) => ({
          roleId: range.roleId,
          targetId: `${range.targetId}:sample:${port}`,
          targetKind: SELF_HOST_PORT_TARGET_KIND.SINGLE,
          protocol: range.protocol,
          publicPort: port,
          localPort: port,
          description: `${chooseTextValue([range.description, range.roleLabel, range.roleId])} sample ${port}`,
          binding: {
            id: `${range.targetId}:sample:${port}`,
            roleId: range.roleId,
            protocol: range.protocol,
            publicPort: port,
            localPort: port,
            description: `${chooseTextValue([range.description, range.roleLabel, range.roleId])} sample ${port}`
          }
        }));

        for (const sample of fallbackTargets) {
          signal?.throwIfAborted();
          let mapped = false;

          for (const method of targetMethods) {
            const gateways = gatewayGroups[method] || [];

            if (gateways.length === 0) {
              continue;
            }

            for (const gateway of gateways) {
              const attempt = await mapSingleBindingThroughGateway({
                role,
                binding: sample.binding,
                client: clientsByMethod[method],
                gateway,
                clientMethod: method,
                localAddress,
                publicAddress,
                requestId: results.length,
                signal
              });

              results.push({
                ...attempt,
                targetId: sample.targetId,
                targetKind: SELF_HOST_PORT_TARGET_KIND.SINGLE,
                details: {
                  ...(attempt.details || {}),
                  fallbackOf: range.targetId,
                  fallbackSamplePort: sample.publicPort
                }
              });
              if (attempt.errorCode === 'MAPPING_PENDING') return finish();

              if (attempt.success) {
                mapped = true;
                break;
              }
            }

            if (mapped) {
              break;
            }
          }

          if (!mapped && targetMethods.every((method) => (gatewayGroups[method] || []).length === 0)) {
            results.push(createPortMappingAttemptResult({
              roleId: range.roleId,
              targetId: sample.targetId,
              targetKind: SELF_HOST_PORT_TARGET_KIND.SINGLE,
              protocol: range.protocol,
              method: SELF_HOST_PORT_MAPPING_METHOD.UNKNOWN,
              status: SELF_HOST_PORT_MAPPING_STATUS.UNSUPPORTED,
              publicPort: sample.publicPort,
              localPort: sample.localPort,
              errorMessage: 'No UPnP, PCP, or NAT-PMP gateway adapters were discovered.',
              details: {
                publicAddress,
                localAddress,
                fallbackOf: range.targetId
              }
            }));
          }
        }
      }
    }

    return finish();
  }

  return {
    mapPortRoles
  };
}

export async function runSelfHostedRouterMapping(options = {}) {
  return createRouterMappingExecutor(options).mapPortRoles(options);
}
