const targetScopes = new WeakMap();

export function registerMediaSinkTarget(element, scope) {
    scope.commit('sink-target-registration', () => targetScopes.set(element, scope));
}

export function getMediaSinkTarget(element, label) {
    const scope = targetScopes.get(element);
    return scope ? { element, scope, label } : null;
}

export class MediaSinkRoutingError extends AggregateError {
    constructor(message, failures = []) {
        super(failures.map(failure => failure.error), message);
        this.name = 'MediaSinkRoutingError';
        this.failures = failures;
        if (failures.length === 1 && failures[0]?.error) {
            this.cause = failures[0].error;
        }
    }
}

export function normalizeAudioOutputDeviceId(deviceId) {
    if (deviceId == null || deviceId === 'default') {
        return '';
    }
    return String(deviceId);
}

export function hasMediaElementAudioTrack(element) {
    if (!element) {
        return false;
    }
    const tagName = String(element.tagName || '').toLowerCase();
    if (tagName === 'audio') {
        return true;
    }
    const srcObject = element.srcObject || null;
    if (srcObject && typeof srcObject.getAudioTracks === 'function') {
        return srcObject.getAudioTracks().length > 0;
    }
    if (tagName === 'video') {
        return Boolean(element.currentSrc || element.src);
    }
    return false;
}

export async function routeMediaElementSink(element, deviceId, options) {
    const scope = options.scope;
    return scope.run('sink-routing', async scope => {
        scope.commit('sink-admission', () => {});
        const normalizedDeviceId = normalizeAudioOutputDeviceId(deviceId);
        const label = options.label || 'media element';

        if (!element) {
            return {
                applied: false,
                skipped: true,
                reason: 'missing-element',
                label
            };
        }

        if (typeof element.setSinkId !== 'function') {
            return {
                applied: false,
                skipped: true,
                reason: 'setSinkId-unsupported',
                label
            };
        }

        if (!hasMediaElementAudioTrack(element)) {
            return {
                applied: false,
                skipped: true,
                reason: 'no-audio-track',
                label
            };
        }

        await scope.waitMedia({ site: 'playback-set-sink', operation: 'setSinkId', resource: element,
            start: () => element.setSinkId(normalizedDeviceId) });
        return scope.commit('sink-result', () => ({
            applied: true,
            skipped: false,
            deviceId: normalizedDeviceId,
            label
        }));
    });
}

export async function routeMediaSinks(targets, deviceId, options) {
    const scope = options.scope;
    const normalizedDeviceId = normalizeAudioOutputDeviceId(deviceId);
    const failures = [];
    const results = [];
    for (const target of targets) {
        scope.commit('sink-target-admission', () => {});
        const { element, scope: targetScope, label } = target;
        try {
            const result = await scope.run('sink-target-routing', () =>
                routeMediaElementSink(element, normalizedDeviceId, { scope: targetScope, label }));
            scope.commit('sink-target-result', () => results.push(result));
        } catch (error) {
            if (scope.isCancellation(error)) throw error;
            if (targetScope.isCancellation(error)) {
                scope.commit('sink-target-retired', () => results.push({ applied: false, skipped: true, reason: 'owner-retired', label }));
                continue;
            }
            scope.commit('sink-target-failure', () => failures.push({ label, elementTagName: String(element?.tagName || '').toLowerCase() || null, error }));
        }
    }
    return scope.commit('sink-command-result', () => {
        if (failures.length) throw new MediaSinkRoutingError(`Failed to route ${failures.length} media sink${failures.length === 1 ? '' : 's'}`, failures);
        return { deviceId: normalizedDeviceId, results };
    });
}
