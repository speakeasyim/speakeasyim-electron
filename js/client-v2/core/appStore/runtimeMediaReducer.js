function isClientV2Owner(value) {
    return String(value || '').startsWith('client-v2-');
}

function resolveOwnerSourceMarker(record) {
    if (record.owner) {
        return record.owner;
    }
    if (record.source) {
        return record.source;
    }
    return '';
}

function isEngineTelemetryPayload(payload) {
    if (payload.engineTelemetry === true) {
        return true;
    }

    const source = String(payload.source || '');
    if (source === 'engine-telemetry') {
        return true;
    }

    return source.endsWith(':engine-telemetry');
}

export function isRuntimeSyncPayload(payload) {
    return String(payload?.source || '').startsWith('runtime-sync:');
}

function resolveOwnedSliceOwner(previous, incoming, defaultEngineSource) {
    if (previous.owner) {
        return previous.owner;
    }
    if (incoming.owner) {
        return incoming.owner;
    }
    return defaultEngineSource;
}

function resolveOwnedSliceSource(previous, incoming, defaultEngineSource) {
    if (previous.source) {
        return previous.source;
    }
    if (incoming.source) {
        return incoming.source;
    }
    return defaultEngineSource;
}

export function mergeOwnedSlice(previous = {}, payload = {}, defaultEngineSource = 'runtime-sync:engine-telemetry') {
    const incoming = payload && typeof payload === 'object' ? payload : {};
    const previousOwner = String(resolveOwnerSourceMarker(previous));
    const incomingOwner = String(resolveOwnerSourceMarker(incoming));
    const incomingIsClientV2 = isClientV2Owner(incomingOwner);
    const incomingIsEngineTelemetry = isEngineTelemetryPayload(incoming);

    if (isClientV2Owner(previousOwner) && !incomingIsClientV2) {
        if (!incomingIsEngineTelemetry) {
            return previous;
        }

        const { engineTelemetry: _engineTelemetry, owner: _owner, source: _source, ...telemetryFields } = incoming;
        return {
            ...previous,
            ...telemetryFields,
            owner: previous.owner,
            source: previous.source,
            engineTelemetry: {
                ...(previous.engineTelemetry || {}),
                ...telemetryFields,
                source: incoming.source || defaultEngineSource,
                observedAt: incoming.observedAt || new Date().toISOString()
            }
        };
    }

    return {
        ...previous,
        ...incoming,
        ...(incomingIsEngineTelemetry && !incomingIsClientV2
            ? {
                owner: resolveOwnedSliceOwner(previous, incoming, defaultEngineSource),
                source: resolveOwnedSliceSource(previous, incoming, defaultEngineSource),
                engineTelemetry: {
                    ...(previous.engineTelemetry || {}),
                    ...incoming,
                    source: incoming.source || defaultEngineSource,
                    observedAt: incoming.observedAt || new Date().toISOString()
                }
            }
            : {})
    };
}
