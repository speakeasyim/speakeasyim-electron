'use strict';

function validateNativeCaptureRetirementReceipt(receipt) {
    const fields = ['status', 'pending', 'code', 'hresult', 'captureIdentity'];
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) ||
        Object.keys(receipt).length !== fields.length || fields.some((field) => !Object.hasOwn(receipt, field)) ||
        !['retired', 'failed'].includes(receipt.status) || typeof receipt.pending !== 'boolean' ||
        typeof receipt.hresult !== 'string' || !/^0x[0-9A-F]{8}$/u.test(receipt.hresult) ||
        !Number.isSafeInteger(receipt.captureIdentity) || receipt.captureIdentity < 0 ||
        (receipt.status === 'retired' && (receipt.pending || receipt.code !== null || receipt.hresult !== '0x00000000')) ||
        (receipt.status === 'failed' && !['NATIVE_CAPTURE_STOP_DEADLINE', 'NATIVE_CAPTURE_RETIREMENT_FAILED', 'NATIVE_CAPTURE_DEVICE_LOST'].includes(receipt.code))) {
        throw new TypeError('Native capture retirement receipt is invalid');
    }
    return Object.freeze(receipt);
}

const retirementByAddon = new WeakMap();
const pendingRetirements = new Set();

function stopNativeCapture(addon) {
    const existing = retirementByAddon.get(addon);
    if (existing) return existing.publicPromise;
    const owner = { addon, pending: true, failure: null, rawFailure: null };
    pendingRetirements.add(owner);
    const receiptPromise = Promise.resolve().then(() => addon.stopCapture()).then(validateNativeCaptureRetirementReceipt);
    owner.rawPromise = receiptPromise.then(async (receipt) => {
        const raw = receipt.pending
            ? validateNativeCaptureRetirementReceipt(await addon.awaitCaptureRetirement())
            : receipt;
        if (raw.pending || raw.captureIdentity !== receipt.captureIdentity)
            throw new TypeError('Native capture raw settlement does not match its retirement owner');
        owner.pending = false;
        pendingRetirements.delete(owner);
        return raw;
    });
    owner.rawOutcome = owner.rawPromise.then(() => undefined, (error) => { owner.rawFailure = error; });
    owner.publicPromise = receiptPromise.then((receipt) => {
        if (receipt.status === 'retired') {
            retirementByAddon.delete(addon);
            return receipt;
        }
        const error = new Error(`Native capture retirement failed: ${receipt.code} (${receipt.hresult})`);
        error.code = receipt.code;
        error.nativeRetirement = receipt;
        owner.failure = error;
        throw error;
    });
    owner.publicOutcome = owner.publicPromise.then(() => undefined, () => undefined);
    retirementByAddon.set(addon, owner);
    return owner.publicPromise;
}

async function awaitNativeCaptureRetirement(addon) {
    const owner = retirementByAddon.get(addon);
    if (owner) await owner.rawPromise;
}

module.exports = { validateNativeCaptureRetirementReceipt, stopNativeCapture, awaitNativeCaptureRetirement };
