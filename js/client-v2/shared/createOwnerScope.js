import { createOwnerMedia } from './createOwnerMedia.js';

const cancellations = new WeakMap();
const reportedFailures = new WeakSet();

function requireFunction(value, label) {
    if (typeof value !== 'function') throw new TypeError(`Owner scope ${label} must be a function`);
    return value;
}

function within(node, ancestor) {
    for (let current = node; current; current = current.parent) if (current === ancestor) return true;
    return false;
}

function retiredBy(node) {
    for (let current = node; current; current = current.parent) if (current.retirement) return current;
    return null;
}

function mint(node, stage) {
    const { origin, reason } = retiredBy(node).retirement;
    const error = new Error(`Owner ${node.name} retired during ${stage}`);
    error.name = 'OwnerRetired';
    error.owner = node.name;
    error.stage = stage;
    error.reason = reason;
    Object.assign(error, node.describe(stage));
    cancellations.set(error, { minter: node, origin });
    return error;
}

function fence(node, stage) {
    if (retiredBy(node)) throw mint(node, stage);
}

function busy(node) {
    return (node.stop === null ? 0 : 1) + node.runs.size + node.waits.size + node.adoptions.length + node.children.size + node.lateDisposals.size + node.media.pendingCount > 0;
}

function held(node) {
    return busy(node) || (node.retirement !== null && !node.retirement.sealed);
}

function track(node) {
    for (let current = node; current.parent; current = current.parent) {
        if (current.parent.children.has(current)) return;
        current.parent.children.add(current);
    }
}

function untrack(node) {
    for (let current = node; current.parent && !held(current); current = current.parent) {
        current.parent.children.delete(current);
    }
}

function dispose(acquisition, resource, disposer) {
    let settled;
    try { settled = Promise.resolve(disposer(resource)); } catch (error) { settled = Promise.reject(error); }
    return settled.then(() => null, error => Object.freeze({ ...acquisition, kind: 'disposal', error }));
}

function coveringRecord(node) {
    for (let current = node; current; current = current.parent) if (current.retirement && !current.retirement.sealed) return current.retirement;
    return null;
}

function joinLateDisposal(record, disposal) {
    record.work.push(disposal.then(failure => { if (failure) record.disposerFailures.push(failure); }));
}

function joinDisposal(node, record, acquisition, disposal) {
    record.work.push(disposal.then(failure => {
        if (failure) record.disposerFailures.push(failure);
        if (!record.observed) node.onLateDisposal(Object.freeze({ acquisition, failure }));
    }));
}

function openRetirement(node, origin, reason, observed) {
    let complete;
    const outcome = new Promise(resolve => { complete = resolve; });
    node.retirement = { origin, reason, observed, outcome, complete, sealed: false, stage: 'stopping', work: [], joined: [], disposerFailures: [], bodyFailures: [] };
}

function materialize(node) {
    if (node.retirement) return node.retirement;
    const above = materialize(node.parent);
    const covering = coveringRecord(node.parent);
    openRetirement(node, above.origin, above.reason, covering !== null && covering.observed);
    if (covering) covering.work.push(node.retirement.outcome.then(outcome => { covering.joined.push(outcome); }));
    track(node);
    drain(node);
    return node.retirement;
}

function disposeRetired(node, acquisition, resource, disposer) {
    const record = materialize(node);
    const disposal = dispose(acquisition, resource, disposer);
    node.lateDisposals.set(disposal, acquisition);
    if (!record.sealed) {
        disposal.then(() => { node.lateDisposals.delete(disposal); });
        return joinDisposal(node, record, acquisition, disposal);
    }
    track(node);
    const covering = coveringRecord(node.parent);
    if (covering) joinLateDisposal(covering, disposal);
    disposal.then(failure => {
        node.lateDisposals.delete(disposal);
        untrack(node);
        node.onLateDisposal(Object.freeze({ acquisition, failure }));
    });
}

function joinSubtree(record, node) {
    for (const child of node.children) {
        if (!child.retirement.sealed) {
            record.work.push(child.retirement.outcome.then(outcome => { record.joined.push(outcome); }));
            continue;
        }
        for (const disposal of child.lateDisposals.keys()) joinLateDisposal(record, disposal);
        joinSubtree(record, child);
    }
}

function outstanding(node) {
    return [...node.waits].flatMap(wait => (wait.acquisition ? [wait.acquisition] : [])).concat([...node.lateDisposals.values()], [...node.children].flatMap(outstanding));
}

function seal(node) {
    const record = node.retirement;
    record.sealed = true;
    record.stage = 'sealed';
    const disposerFailures = [...record.disposerFailures, ...record.joined.flatMap(outcome => outcome.disposerFailures)];
    const allBodyFailures = [...node.mediaBodyFailures, ...record.bodyFailures, ...record.joined.flatMap(outcome => outcome.bodyFailures)];
    const bodyFailures = allBodyFailures.filter((failure, index) => !node.mediaBodyFailures.some(entry => entry.error === failure.error)
        || allBodyFailures.findIndex(entry => entry.error === failure.error) === index);
    node.media.seal(disposerFailures);
    const pendingAcquisitions = outstanding(node);
    untrack(node);
    record.complete(Object.freeze({
        disposition: disposerFailures.length ? 'disposal-failed' : pendingAcquisitions.length || mediaDispositions(node).some(entry => entry.pendingOperationIds.length) ? 'disposal-pending' : 'disposed',
        disposerFailures: Object.freeze(disposerFailures),
        bodyFailures: Object.freeze(bodyFailures),
        pendingAcquisitions: Object.freeze(pendingAcquisitions),
        get mediaDispositions() { return mediaDispositions(node); }
    }));
}

function drain(node) {
    const record = node.retirement;
    const count = record.work.length;
    Promise.allSettled(record.work).then(() => (record.work.length > count ? drain(node) : seal(node)));
}

function joinRuns(node) {
    const record = node.retirement;
    for (const [run, stage] of node.runs) {
        record.work.push(run.then(() => {}, error => {
            const minted = cancellations.get(error);
            if ((!minted || !within(minted.minter, node) || !within(node, minted.origin)) && !record.bodyFailures.some(failure => failure.error === error)) {
                record.bodyFailures.push(Object.freeze({ owner: node.name, stage, kind: 'body', error }));
            }
        }));
    }
    node.media.join(record.work);
    joinSubtree(record, node);
}

function retire(node, reason) {
    if (retiredBy(node)) return materialize(node).outcome;
    const fenced = [];
    const visit = current => {
        if (current.retirement) return;
        openRetirement(current, node, reason, true);
        fenced.push(current);
        for (const child of current.children) visit(child);
    };
    visit(node);
    for (const current of fenced.filter(entry => entry.stop !== null)) {
        const stop = current.stop;
        current.stop = null;
        try {
            const stopped = stop(reason);
            if (typeof stopped?.then === 'function') {
                const misuse = new TypeError('Owner stop must stop synchronously');
                stopped.then(undefined, rejection => { misuse.cause = rejection; });
                throw misuse;
            }
        } catch (error) {
            current.retirement.disposerFailures.push(Object.freeze({ owner: current.name, stage: 'stop', kind: 'disposal', error }));
        }
    }
    for (const current of fenced) for (const wait of [...current.waits]) wait.cancel();
    for (const current of fenced) current.retirement.stage = 'joining';
    for (const current of [...fenced].reverse()) {
        for (const { acquisition, resource, disposer } of current.adoptions.splice(0).reverse()) joinDisposal(current, current.retirement, acquisition, dispose(acquisition, resource, disposer));
    }
    for (const current of fenced) joinRuns(current);
    for (const current of [...fenced].reverse()) drain(current);
    return node.retirement.outcome;
}

function mediaDispositions(node) {
    const children = new Set([...node.children, ...node.mediaChildren]);
    return Object.freeze([node.media.snapshot(), ...[...children].flatMap(mediaDispositions)].sort((a, b) => a.ownerId - b.ownerId));
}

function retainMedia(node) {
    for (let current = node; current.parent; current = current.parent) current.parent.mediaChildren.add(current);
}

function open(name, parent, onLateDisposal, describe, stop) {
    const node = { name, parent, onLateDisposal, describe, stop, retirement: null, children: new Set(), mediaChildren: new Set(),
        mediaBodyFailures: [], runs: new Map(), waits: new Set(), adoptions: [], lateDisposals: new Map() };
    node.media = createOwnerMedia(node, { fence, mint, retiredBy, track, untrack, retainMedia });
    if (stop !== null) track(node);

    const scope = Object.freeze({
        get retired() { return retiredBy(node) !== null; },
        bindMedia(options) { return node.media.bind(options); },
        waitMedia(options) { return node.media.wait(options); },
        canPublishMedia(resource) { return node.media.allowed(resource); },
        run(stage, body) {
            fence(node, stage);
            const result = (async () => {
                await null;
                try { fence(node, stage); return await body(scope); } finally { node.runs.delete(result); untrack(node); }
            })();
            node.runs.set(result, stage);
            track(node);
            return result;
        },
        wait(stage, start, disposer = null) {
            fence(node, stage);
            if (disposer !== null) requireFunction(disposer, 'wait disposer');
            const acquisition = disposer ? Object.freeze({ owner: node.name, stage }) : null;
            return new Promise((resolve, reject) => {
                const pending = { acquisition, cancel: () => reject(mint(node, stage)) };
                node.waits.add(pending);
                track(node);
                let started;
                try { started = Promise.resolve(start()); } catch (error) { started = Promise.reject(error); }
                started.then(value => {
                    node.waits.delete(pending);
                    if (!retiredBy(node)) {
                        if (disposer) node.adoptions.push({ acquisition, resource: value, disposer });
                        resolve(value);
                    } else if (disposer) disposeRetired(node, acquisition, value, disposer);
                    untrack(node);
                }, error => {
                    node.waits.delete(pending);
                    if (!retiredBy(node)) reject(error);
                    else {
                        const record = materialize(node);
                        const minted = cancellations.get(error);
                        let failure = null;
                        if (!minted || !within(minted.minter, node) || !within(node, minted.origin)) {
                            failure = Object.freeze({ owner: node.name, stage, kind: 'body', error });
                            const covering = coveringRecord(node);
                            if (covering && !covering.bodyFailures.some(entry => entry.error === error)) covering.bodyFailures.push(failure);
                        }
                        if (record.sealed || failure) node.onLateDisposal(Object.freeze({ acquisition: acquisition ?? Object.freeze({ owner: node.name, stage }), failure }));
                    }
                    untrack(node);
                });
            });
        },
        adopt(stage, resource, disposer) {
            requireFunction(disposer, 'adoption disposer');
            const acquisition = Object.freeze({ owner: node.name, stage });
            if (retiredBy(node)) {
                disposeRetired(node, acquisition, resource, disposer);
                throw mint(node, stage);
            }
            node.adoptions.push({ acquisition, resource, disposer });
            track(node);
            return resource;
        },
        commit(stage, publish) {
            fence(node, stage);
            const value = publish();
            if (typeof value?.then === 'function') throw new TypeError('Owner commit must publish synchronously');
            return value;
        },
        child(childName, options = {}) {
            fence(node, `child ${childName}`);
            return open(`${node.name}/${childName}`, node, requireFunction(options.onLateDisposal ?? node.onLateDisposal, 'onLateDisposal'),
                requireFunction(options.describe ?? node.describe, 'describe'), options.stop === undefined ? null : requireFunction(options.stop, 'stop'));
        },
        snapshot() {
            return Object.freeze({ retired: retiredBy(node) !== null, pendingAcquisitions: Object.freeze(outstanding(node)),
                get mediaDispositions() { return mediaDispositions(node); } });
        },
        isCancellation(error) {
            const record = cancellations.get(error);
            return !!record && within(record.minter, node) && within(node, record.origin);
        }
    });

    return Object.freeze({ scope, retire: reason => retire(node, reason) });
}

export function claimOwnerFailureReport(failure) {
    if (reportedFailures.has(failure)) return false;
    reportedFailures.add(failure);
    return true;
}

export function createOwnerScope({ name, onLateDisposal, describe = () => ({}) }) {
    if (typeof name !== 'string' || !name) throw new TypeError('Owner scope requires a name');
    return open(name, null, requireFunction(onLateDisposal, 'onLateDisposal'), requireFunction(describe, 'describe'), null);
}
