export const SETUP_ACTIONS = Object.freeze({
    checking: Object.freeze([]),
    resumable: Object.freeze(['registerFirst']),
    linkable: Object.freeze(['createLink', 'requestAgain', 'importApproval', 'attestLostAll']),
    lostAll: Object.freeze(['restore', 'replace']),
    ceremony: Object.freeze(['complete', 'abandon']),
    ready: Object.freeze(['approve', 'reject', 'untrust', 'enrolEscrow']),
    recoveryRequired: Object.freeze(['restore', 'replace']),
    coreUnavailable: Object.freeze(['createLink', 'restore']),
    storageUnavailable: Object.freeze([]),
    storageUnreadable: Object.freeze(['createLink', 'restore', 'attestLostAll']),
    adoptable: Object.freeze(['adopt']),
    heldElsewhere: Object.freeze([])
});

export function ownCustodyDeviceIds(custody) {
    return [custody.active, ...custody.retained].filter(item => item !== null && item.deviceId !== null).map(item => item.deviceId);
}

export function isRemedyPendingCustody(custody, scopeKey) {
    return custody.active !== null && custody.active.deviceId === null
        && custody.active.profileStorageId.startsWith(`${scopeKey}:fresh:`);
}

export function remedyStorageStage({ storedDevices, state }) {
    if (storedDevices.length === 0) return Object.freeze({ stage: 'offered' });
    if (state === null) return Object.freeze({ stage: 'unconfirmed' });
    const intent = state.pendingIdentityReplacement;
    if (intent !== null && storedDevices.some(device => device.deviceId === intent.device.deviceId)) {
        return Object.freeze({ stage: 'progressed', via: 'intent', deviceId: intent.device.deviceId, intent });
    }
    const root = state.activeUserIdentityRoot;
    const trustedIds = root === null ? [] : storedDevices
        .filter(device => device.credential.userIdentityPublicKey === root.rootPublicKey
            && state.trustedDevices.some(trusted => trusted.deviceId === device.deviceId))
        .map(device => device.deviceId).sort();
    if (trustedIds.length === 0) return Object.freeze({ stage: 'offered' });
    return Object.freeze({ stage: 'progressed', via: 'trusted', deviceId: trustedIds[0], trustedDeviceIds: Object.freeze(trustedIds) });
}

export function deriveSetup(snapshot) {
    const { deviceId = null, decision = null, intent = null, refusal = null, authorityRefusal = null } = snapshot;
    const record = kind => Object.freeze({ kind, deviceId, decision, intent, refusal: refusal ?? (kind === 'recoveryRequired' ? authorityRefusal : null) });
    if (snapshot.heldElsewhere) return record('heldElsewhere');
    if (snapshot.storage === 'unavailable') return record('storageUnavailable');
    if (snapshot.storage === 'unreadable') {
        if (!snapshot.state) return record('checking');
        if (snapshot.attestedLostAll) return record('lostAll');
        return record(snapshot.state.trustedDevices.some(device => !snapshot.ownDeviceIds.includes(device.deviceId)) ? 'storageUnreadable' : 'recoveryRequired');
    }
    if (snapshot.core === 'unavailable') return record('coreUnavailable');
    if (!snapshot.state) return record('checking');
    if (snapshot.remedy === 'adopt') return record('adoptable');
    const local = snapshot.localDevices.find(device => device.deviceId === deviceId);
    const trusted = snapshot.state.trustedDevices.find(device => device.deviceId === deviceId);
    if (trusted && decision?.outcome === 'approved' && !snapshot.authorityMatches) return record('linkable');
    if (intent && snapshot.localDevices.some(device => device.deviceId === intent.device.deviceId)) return record('ceremony');
    if (snapshot.authorityMatches) return record('ready');
    const root = snapshot.state.activeUserIdentityRoot;
    if (!snapshot.registrationRefused && local?.hasUserRootKey && (!root || local.credential.userIdentityPublicKey === root.rootPublicKey)
        && (snapshot.state.trustedDevices.length === 0 || trusted)) return record('resumable');
    if (snapshot.attestedLostAll) return record('lostAll');
    if (trusted) return record('recoveryRequired');
    if (snapshot.state.trustedDevices.some(device => device.deviceId !== deviceId)) return record('linkable');
    return record('recoveryRequired');
}

export function projectSetup(setup, readiness) {
    const names = { recoveryRequired: 'recovery-required', coreUnavailable: 'core-unavailable',
        storageUnavailable: 'storage-unavailable', storageUnreadable: 'storage-unreadable', heldElsewhere: 'held-elsewhere' };
    return Object.freeze({ setup, deviceCoreUnavailable: setup.kind === 'coreUnavailable', setupDisposition: names[setup.kind] ?? setup.kind,
        recoveryRequired: ['recoveryRequired', 'coreUnavailable', 'storageUnavailable', 'storageUnreadable'].includes(setup.kind)
            ? readiness?.recoveryRequired ?? setup.refusal : null });
}

export class SetupReconciler {
    constructor({ readSnapshot, publish, assertCurrent }) {
        for (const dependency of [readSnapshot, publish, assertCurrent]) {
            if (typeof dependency !== 'function') throw new Error('Setup reconciler dependencies are required');
        }
        this._readSnapshot = readSnapshot;
        this._publish = publish;
        this._assertCurrent = assertCurrent;
        this._retired = false;
        this._attestedLostAll = false;
        this.setup = deriveSetup({});
    }

    reconcile(trigger, { snapshot, refusal = null, attestLostAll = false, sendReadiness = null, turn } = {}) {
        const run = async () => {
            if (this._retired) return { status: 'retired' };
            this._assertCurrent();
            const observed = snapshot ?? await this._readSnapshot(trigger, turn);
            if (this._retired) return { status: 'retired' };
            this._assertCurrent();
            if (attestLostAll && ['linkable', 'storageUnreadable'].includes(this.setup.kind)) this._attestedLostAll = true;
            const derived = deriveSetup({ ...observed, refusal, attestedLostAll: this._attestedLostAll });
            if (derived.kind !== 'lostAll') this._attestedLostAll = false;
            this.setup = derived;
            this._publish(this.setup, observed, sendReadiness);
            return this.setup;
        };
        return run();
    }

    retire() {
        this._retired = true;
    }
}
