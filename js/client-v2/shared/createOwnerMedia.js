import { redactLoggerString } from '../../logging/LoggerFactory.js';

const bindings = new WeakMap();
const resourceIds = new WeakMap();
let nextOwnerId = 0;
let nextResourceId = 0;

export const MEDIA_WAIT_OPERATIONS = Object.freeze({
    'playback-context-resume': 'resume',
    'playback-set-sink': 'setSinkId',
    'playback-decode-play': 'play',
    'playback-element-play': 'play',
    'webcam-play': 'play'
});

export function mediaResult(disposition, reason = null, value = null, failure = null) {
    return Object.freeze({ disposition, reason, value, failure });
}

function serialize(payload) {
    const strings = (_key, value) => typeof value === 'string' ? redactLoggerString(value) : value;
    return JSON.stringify(payload, strings).replace(/"(?:\\.|[^"\\])*"/g, value => value
        .replaceAll('[', '\\u005b').replaceAll(']', '\\u005d').replaceAll('=', '\\u003d').replaceAll(':', '\\u003a'));
}

function projectError(error) {
    return error === null ? null : { name: error.name, code: error.code ?? null, message: error.message, stack: error.stack ?? null };
}

function copyRows(rows) {
    return Object.freeze(rows.map(row => Object.freeze({ ...row })));
}

export function createOwnerMedia(node, { fence, mint, retiredBy, track, untrack, retainMedia }) {
    node.ownerId = ++nextOwnerId;
    const operations = [];
    const observations = new Set();
    const retiredLateOutcomes = [];
    const owned = new Map();
    const applied = mediaResult('applied', null, null, null);
    const retirement = () => {
        const ancestor = retiredBy(node);
        if (!ancestor) return null;
        const record = ancestor.retirement;
        return { originOwnerId: record.origin.ownerId, reason: record.reason, stage: record.stage };
    };
    const requireBinding = resource => {
        const binding = owned.get(resource);
        if (!binding || bindings.get(resource) !== binding) throw new TypeError('Media resource is not bound to this owner');
        return binding;
    };
    const release = binding => {
        if (binding.disposed && !operations.some(row => row.resourceId === binding.resourceId && row.raw === 'pending')) {
            if (bindings.get(binding.resource) === binding) bindings.delete(binding.resource);
        }
    };
    const fail = (binding, stage, error, kind) => {
        const failure = Object.freeze({ owner: node.name, stage, kind, error });
        const failures = node.mediaBodyFailures;
        if (!failures.some(entry => entry.error === error)) failures.push(failure);
        try { binding.report(failure); } catch (reportError) {
            if (!failures.some(entry => entry.error === reportError)) failures.push(Object.freeze({ owner: node.name, stage: 'media-report', kind: 'body', error: reportError }));
        }
    };
    const admit = (resources, stage) => {
        fence(node, stage);
        for (const resource of Array.isArray(resources) ? resources : [resources]) requireBinding(resource);
    };
    return Object.freeze({
        get pendingCount() { return operations.filter(row => row.raw === 'pending').length; },
        join(work) { for (const observation of observations) work.push(observation); },
        snapshot() {
            const state = retirement();
            return Object.freeze({ ownerId: node.ownerId, owner: node.name, retirement: state && Object.freeze(state),
                pendingOperationIds: Object.freeze(operations.filter(row => row.raw === 'pending').map(row => row.operationId)),
                operations: copyRows(operations), retiredLateOutcomes: copyRows(retiredLateOutcomes) });
        },
        bind({ resource, logger, report }) {
            fence(node, 'media-bind');
            if (!resource || typeof resource !== 'object') throw new TypeError('Media binding requires a resource object');
            if (owned.has(resource)) throw new TypeError('Media resource was already bound to this owner');
            if (bindings.has(resource)) throw new TypeError('Media resource has an outstanding owner binding');
            if (typeof logger?.client?.debug !== 'function' || typeof report !== 'function') throw new TypeError('Media binding requires logging and failure reporting');
            if (!resourceIds.has(resource)) resourceIds.set(resource, ++nextResourceId);
            const binding = { resource, resourceId: resourceIds.get(resource), logger, report, disposed: false };
            owned.set(resource, binding);
            bindings.set(resource, binding);
            retainMedia(node);
            return resource;
        },
        allowed(resource) {
            const binding = owned.get(resource);
            return !retiredBy(node) && !!binding && bindings.get(resource) === binding;
        },
        seal(disposerFailures) {
            if (disposerFailures.length) return;
            for (const binding of owned.values()) { binding.disposed = true; release(binding); }
        },
        wait({ site, operation, resource, start }) {
            fence(node, site);
            const binding = owned.get(resource);
            if (!binding) throw new TypeError('Media resource is not bound to this owner');
            if (!Object.hasOwn(MEDIA_WAIT_OPERATIONS, site) || MEDIA_WAIT_OPERATIONS[site] !== operation) throw new TypeError('Unknown owned media operation');
            admit(resource, site);
            const row = { operationId: operations.length + 1, resourceId: binding.resourceId, site, operation, wait: 'pending', raw: 'pending', observedAt: null, error: null };
            operations.push(row);
            let resolve;
            let reject;
            const result = new Promise((yes, no) => { resolve = yes; reject = no; });
            const finishWait = (disposition, value, error) => {
                if (row.wait !== 'pending') return;
                row.wait = disposition;
                node.waits.delete(pending);
                if (error) reject(error); else resolve(value);
            };
            const pending = { acquisition: null, cancel: () => finishWait('owner-retired', null, mint(node, site)) };
            node.waits.add(pending);
            track(node);
            const observe = (outcome, error) => {
                const state = retirement();
                row.raw = outcome;
                row.observedAt = state?.stage ?? 'live';
                row.error = error;
                if (state) {
                    retiredLateOutcomes.push({ operationId: row.operationId, resourceId: row.resourceId, site, operation, outcome, retirementStage: state.stage, error });
                    binding.logger.client.debug('[VoiceSession] Retired media outcome', serialize({ ownerId: node.ownerId, owner: node.name,
                        originOwnerId: state.originOwnerId, retirementStage: state.stage, retirementReason: state.reason,
                        operationId: row.operationId, resourceId: row.resourceId, site, operation, outcome, error: projectError(error) }));
                } else if (error) {
                    finishWait('failed', null, error);
                    fail(binding, site, error, 'body');
                } else {
                    finishWait('applied', applied, null);
                }
                release(binding);
                untrack(node);
                if (state) node.onLateDisposal(Object.freeze({ acquisition: Object.freeze({ owner: node.name, stage: site }), failure: null }));
            };
            let complete;
            const completion = new Promise(resolve => { complete = resolve; });
            observations.add(completion);
            const finish = () => { observations.delete(completion); complete(); };
            const observeSafely = (outcome, error) => {
                try { observe(outcome, error); }
                catch (observerError) {
                    finishWait('failed', null, observerError);
                    fail(binding, 'media-observer', observerError, 'body');
                } finally { finish(); }
            };
            let raw;
            try { raw = start(); } catch (error) { observeSafely('rejected', error); return result; }
            try { Promise.prototype.then.call(raw, () => observeSafely('fulfilled', null), error => observeSafely('rejected', error)); }
            catch (error) { observeSafely('rejected', error); }
            return result;
        }
    });
}
