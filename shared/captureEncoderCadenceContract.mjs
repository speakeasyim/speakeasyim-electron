const NANOSECONDS_PER_SECOND = 1_000_000_000n;

function requireSnapshot(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be an object`);
    }
    if (!Number.isSafeInteger(value.captureGeneration) || value.captureGeneration < 1) {
        throw new TypeError(`${label}.captureGeneration must be a positive integer`);
    }
    if (typeof value.sourceIdentity !== 'string' || value.sourceIdentity.length === 0) {
        throw new TypeError(`${label}.sourceIdentity must be a nonempty string`);
    }
    if (typeof value.capturedAtMonoNs !== 'string' || !/^[1-9]\d*$/u.test(value.capturedAtMonoNs)) {
        throw new TypeError(`${label}.capturedAtMonoNs must be a positive integer string`);
    }
    if (!Array.isArray(value.branches) || value.branches.length === 0) {
        throw new TypeError(`${label}.branches must be a nonempty array`);
    }

    const branches = value.branches.map((branch, index) => {
        if (!branch || typeof branch !== 'object' || Array.isArray(branch)) {
            throw new TypeError(`${label}.branches[${index}] must be an object`);
        }
        if (!Number.isSafeInteger(branch.branchIndex) || branch.branchIndex < 0) {
            throw new TypeError(`${label}.branches[${index}].branchIndex must be a nonnegative integer`);
        }
        if (!Number.isSafeInteger(branch.configuredFps) || branch.configuredFps < 1 || branch.configuredFps > 240) {
            throw new TypeError(`${label}.branches[${index}].configuredFps must be an integer from 1 to 240`);
        }
        if (!Number.isSafeInteger(branch.mfEncoderOutputFrames) || branch.mfEncoderOutputFrames < 0) {
            throw new TypeError(`${label}.branches[${index}].mfEncoderOutputFrames must be nonnegative`);
        }
        if (!Number.isSafeInteger(branch.inputSamples) || branch.inputSamples < 0) {
            throw new TypeError(`${label}.branches[${index}].inputSamples must be nonnegative`);
        }
        if (!Number.isSafeInteger(branch.droppedSamples) || branch.droppedSamples < 0) {
            throw new TypeError(`${label}.branches[${index}].droppedSamples must be nonnegative`);
        }
        return {
            branchIndex: branch.branchIndex,
            configuredFps: branch.configuredFps,
            inputSamples: branch.inputSamples,
            droppedSamples: branch.droppedSamples,
            mfEncoderOutputFrames: branch.mfEncoderOutputFrames,
            counterOrigin: branch.counterOrigin
        };
    });
    const branchIndexes = new Set(branches.map((branch) => branch.branchIndex));
    if (branchIndexes.size !== branches.length) {
        throw new TypeError(`${label}.branches contains duplicate branch indexes`);
    }

    return {
        captureGeneration: value.captureGeneration,
        captureIdentity: value.captureIdentity,
        topologyEpoch: value.topologyEpoch,
        sourceIdentity: value.sourceIdentity,
        capturedAtMonoNs: BigInt(value.capturedAtMonoNs),
        branches
    };
}

export function validateCaptureEncoderCadence(startValue, stopValue) {
    if (!Number.isSafeInteger(startValue?.captureIdentity) || startValue.captureIdentity < 1 ||
        !Number.isSafeInteger(startValue.topologyEpoch) || startValue.topologyEpoch < 1) throw new TypeError('Invalid cadence epoch authority');
    for (const branch of startValue.branches) {
        requireExactFields(branch.counterOrigin, ['inputSamples', 'droppedSamples', 'mfEncoderOutputFrames'], 'counterOrigin');
        if (Object.values(branch.counterOrigin).some(value => !Number.isSafeInteger(value) || value < 0)) throw new TypeError('Invalid cadence counter origin');
    }
    const start = requireSnapshot(startValue, 'capture cadence start snapshot');
    const stop = requireSnapshot(stopValue, 'capture cadence stop snapshot');
    if (
        start.captureGeneration !== stop.captureGeneration ||
        start.sourceIdentity !== stop.sourceIdentity ||
        start.captureIdentity !== stop.captureIdentity || start.topologyEpoch !== stop.topologyEpoch
    ) {
        throw new Error('capture encoder cadence authority changed');
    }
    const elapsedNs = stop.capturedAtMonoNs - start.capturedAtMonoNs;
    if (elapsedNs <= 0n) {
        throw new Error('capture encoder cadence interval must advance');
    }
    const startByBranch = new Map(start.branches.map((branch) => [branch.branchIndex, branch]));
    if (startByBranch.size !== stop.branches.length) {
        throw new Error('capture encoder cadence branch count changed');
    }

    const branches = stop.branches.map((stopBranch) => {
        const startBranch = startByBranch.get(stopBranch.branchIndex);
        if (!startBranch || startBranch.configuredFps !== stopBranch.configuredFps) {
            throw new Error(`capture encoder cadence branch ${stopBranch.branchIndex} changed configuration`);
        }
        const outputFrameDelta = stopBranch.mfEncoderOutputFrames - startBranch.counterOrigin.mfEncoderOutputFrames;
        const inputSampleDelta = stopBranch.inputSamples - startBranch.counterOrigin.inputSamples;
        const droppedSampleDelta = stopBranch.droppedSamples - startBranch.counterOrigin.droppedSamples;
        if (outputFrameDelta < 0) {
            throw new Error(`capture encoder cadence branch ${stopBranch.branchIndex} frame count regressed`);
        }
        if (inputSampleDelta < 0 || droppedSampleDelta < 0) {
            throw new Error(`capture encoder cadence branch ${stopBranch.branchIndex} input counters regressed`);
        }
        const maximumOutputFrames = Number(
            (elapsedNs * BigInt(stopBranch.configuredFps)) / NANOSECONDS_PER_SECOND
        ) + 1;
        const observedFps = Number(
            (BigInt(outputFrameDelta) * NANOSECONDS_PER_SECOND * 1000n) / elapsedNs
        ) / 1000;
        const evidence = {
            branchIndex: stopBranch.branchIndex,
            configuredFps: stopBranch.configuredFps,
            inputSampleDelta,
            droppedSampleDelta,
            outputFrameDelta,
            maximumOutputFrames,
            observedFps
        };
        if (inputSampleDelta > maximumOutputFrames) {
            const error = new Error(
                `capture encoder input cadence exceeded on branch ${stopBranch.branchIndex}: ` +
                `${inputSampleDelta} samples > ${maximumOutputFrames}`
            );
            error.code = 'CAPTURE_ENCODER_INPUT_CADENCE_EXCEEDED';
            error.evidence = evidence;
            throw error;
        }
        if (outputFrameDelta > inputSampleDelta + 1) {
            const error = new Error(
                `capture encoder output exceeded admitted input on branch ${stopBranch.branchIndex}: ` +
                `${outputFrameDelta} frames > ${inputSampleDelta + 1}`
            );
            error.code = 'CAPTURE_ENCODER_OUTPUT_EXCEEDS_INPUT';
            error.evidence = evidence;
            throw error;
        }
        return Object.freeze(evidence);
    });

    return Object.freeze({
        schemaVersion: 1,
        captureGeneration: stop.captureGeneration,
        captureIdentity: stop.captureIdentity,
        topologyEpoch: stop.topologyEpoch,
        sourceIdentity: stop.sourceIdentity,
        elapsedNs: elapsedNs.toString(),
        branches: Object.freeze(branches)
    });
}

function requireExactFields(value, fields, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Reflect.ownKeys(value).length !== fields.length || fields.some(field => !Object.hasOwn(value, field))) {
        throw new TypeError(`${label} has invalid fields`);
    }
}

function freezeReceipt(value) {
    if (value && typeof value === 'object') {
        for (const child of Object.values(value)) freezeReceipt(child);
        Object.freeze(value);
    }
    return value;
}

export class NativeCaptureSourceEvidenceError extends TypeError {
    constructor(field, receipt) {
        super(`Native capture source evidence is invalid: ${field}`);
        this.name = 'NativeCaptureSourceEvidenceError';
        this.code = 'NATIVE_CAPTURE_SOURCE_EVIDENCE_INVALID';
        this.field = field;
        this.receipt = freezeReceipt(structuredClone({
            attemptId: receipt?.attemptId ?? null,
            captureEncoderError: receipt?.captureEncoderError ?? null,
            captureEncoderStart: receipt?.captureEncoderStart ?? null
        }));
    }
}

export function validateCaptureEncoderStart(value, receipt = { captureEncoderStart: value }) {
    const fail = field => { throw new NativeCaptureSourceEvidenceError(field, receipt); };
    const exact = (object, fields, field) => {
        if (!object || typeof object !== 'object' || Array.isArray(object) ||
            Reflect.ownKeys(object).length !== fields.length || fields.some(key => !Object.hasOwn(object, key))) fail(field);
    };
    const positive = (number, field) => {
        if (!Number.isSafeInteger(number) || number < 1) fail(field);
    };
    const text = (string, field) => {
        if (typeof string !== 'string' || !string) fail(field);
    };
    const path = 'captureEncoderStart';
    exact(value, ['disposition', 'captureGeneration', 'captureIdentity', 'sourceIdentity', 'source', 'topologyEpoch', 'snapshot'], path);
    if (!['not-started', 'awaiting-valid-source', 'started', 'rebuilding'].includes(value.disposition)) fail(`${path}.disposition`);
    positive(value.captureGeneration, `${path}.captureGeneration`);
    if (!Number.isSafeInteger(value.topologyEpoch) || value.topologyEpoch < 0 ||
        (value.disposition === 'started' && value.topologyEpoch < 1) ||
        (value.disposition === 'rebuilding' && value.topologyEpoch < 2)) fail(`${path}.topologyEpoch`);
    positive(value.captureIdentity, `${path}.captureIdentity`);
    text(value.sourceIdentity, `${path}.sourceIdentity`);
    exact(value.source, ['width', 'height', 'reason'], `${path}.source`);
    for (const field of ['width', 'height']) {
        if (!Number.isSafeInteger(value.source[field]) || value.source[field] < 0) fail(`${path}.source.${field}`);
    }
    if (!['not-started', 'valid', 'window-minimized', 'empty-item-size', 'placeholder-dimensions'].includes(value.source.reason)) fail(`${path}.source.reason`);
    if (value.disposition === 'awaiting-valid-source' && ['not-started', 'valid'].includes(value.source.reason)) fail(`${path}.source.reason`);
    if (value.disposition === 'started') {
        const snapshot = value.snapshot;
        const label = `${path}.snapshot`;
        exact(snapshot, ['captureGeneration', 'captureIdentity', 'sourceIdentity', 'topologyEpoch', 'capturedAtMonoNs', 'branches'], label);
        for (const field of ['captureGeneration', 'captureIdentity', 'sourceIdentity', 'topologyEpoch']) {
            if (snapshot[field] !== value[field]) fail(`${label}.${field}`);
        }
        if (typeof snapshot.capturedAtMonoNs !== 'string' || !/^[1-9]\d*$/u.test(snapshot.capturedAtMonoNs)) fail(`${label}.capturedAtMonoNs`);
        if (!Array.isArray(snapshot.branches) || snapshot.branches.length === 0) fail(`${label}.branches`);
        const indexes = new Set();
        for (const [index, branch] of snapshot.branches.entries()) {
            const branchPath = `${label}.branches[${index}]`;
            exact(branch, ['branchIndex', 'configuredFps', 'inputSamples', 'droppedSamples', 'mfEncoderOutputFrames', 'counterOrigin'], branchPath);
            if (!Number.isSafeInteger(branch.branchIndex) || branch.branchIndex < 0 || indexes.has(branch.branchIndex)) fail(`${branchPath}.branchIndex`);
            indexes.add(branch.branchIndex);
            if (!Number.isSafeInteger(branch.configuredFps) || branch.configuredFps < 1 || branch.configuredFps > 240) fail(`${branchPath}.configuredFps`);
            for (const field of ['inputSamples', 'droppedSamples', 'mfEncoderOutputFrames']) {
                if (branch[field] !== 0) fail(`${branchPath}.${field}`);
            }
            exact(branch.counterOrigin, ['inputSamples', 'droppedSamples', 'mfEncoderOutputFrames'], `${branchPath}.counterOrigin`);
            for (const field of ['inputSamples', 'droppedSamples', 'mfEncoderOutputFrames']) {
                if (!Number.isSafeInteger(branch.counterOrigin[field]) || branch.counterOrigin[field] < 0) fail(`${branchPath}.counterOrigin.${field}`);
            }
        }
    } else if (value.snapshot !== null) fail(`${path}.snapshot`);
    return value;
}

export function normalizeNativeCaptureEncoderStart(native, generation) {
    const receipt = { captureEncoderStart: native };
    const fail = field => { throw new NativeCaptureSourceEvidenceError(field, receipt); };
    const fields = ['disposition', 'captureIdentity', 'sourceIdentity', 'source', 'topologyEpoch', 'snapshot'];
    if (!native || typeof native !== 'object' || Array.isArray(native) ||
        Reflect.ownKeys(native).length !== fields.length || fields.some(field => !Object.hasOwn(native, field))) fail('captureEncoderStart');
    if (native.snapshot !== null && (!native.snapshot || typeof native.snapshot !== 'object' || Array.isArray(native.snapshot) ||
        Reflect.ownKeys(native.snapshot).length !== 3 ||
        ['capturedAtMonoNs', 'branches', 'topologyEpoch'].some(field => !Object.hasOwn(native.snapshot, field)))) fail('captureEncoderStart.snapshot');
    return validateCaptureEncoderStart({ ...native, captureGeneration: generation,
        snapshot: native.snapshot === null ? null : { ...native.snapshot, captureGeneration: generation,
            captureIdentity: native.captureIdentity, sourceIdentity: native.sourceIdentity } }, receipt);
}

export function validateCaptureEncoderTransition(previous, next) {
    validateCaptureEncoderStart(next);
    if (!previous) return next;
    validateCaptureEncoderStart(previous);
    for (const field of ['captureGeneration', 'captureIdentity', 'sourceIdentity']) {
        if (previous[field] !== next[field]) throw new NativeCaptureSourceEvidenceError(`captureEncoderStart.${field}`, { captureEncoderStart: next });
    }
    if (next.topologyEpoch < previous.topologyEpoch ||
        (previous.disposition === 'started' && next.disposition !== 'started' && next.topologyEpoch === previous.topologyEpoch) ||
        (['started', 'rebuilding'].includes(previous.disposition) && ['not-started', 'awaiting-valid-source'].includes(next.disposition)) ||
        (next.disposition === 'rebuilding' && !['started', 'rebuilding'].includes(previous.disposition) &&
            next.topologyEpoch <= previous.topologyEpoch) ||
        (previous.disposition === 'started' && next.disposition === 'started' && next.topologyEpoch === previous.topologyEpoch &&
            JSON.stringify(previous.snapshot) !== JSON.stringify(next.snapshot))) {
        throw new NativeCaptureSourceEvidenceError('captureEncoderStart.topologyEpoch', { captureEncoderStart: next });
    }
    return next;
}

export function validateCaptureEncoderRetirement(start, stop) {
    const terminal = validateCaptureEncoderTransition(start, stop.captureEncoderStart);
    for (const field of ['captureGeneration', 'captureIdentity', 'sourceIdentity', 'topologyEpoch']) {
        if (stop[field] !== terminal[field]) throw new TypeError('Capture encoder retirement identity mismatch');
    }
    if (terminal.disposition === 'rebuilding') {
        const isBridgeBranchSettled = branch => Number.isSafeInteger(branch.bridgeOfferedSequence) &&
            branch.bridgeOfferedSequence >= 0 && branch.bridgeOfferedSequence === branch.bridgeCompletedSequence &&
            branch.bridgePendingFrames === 0 && branch.bridgePendingAccessUnitPayloadBytes === 0;
        const hasTerminalStopEvidence = stop.captureBoundaryEvidence?.stopped === true &&
            stop.captureBoundaryEvidence.captureEpoch === terminal.captureIdentity &&
            Number.isSafeInteger(stop.bridgeOfferedSequence) && stop.bridgeOfferedSequence >= 0 &&
            stop.bridgeOfferedSequence === stop.bridgeCompletedSequence && Array.isArray(stop.branches) &&
            Array.isArray(stop.bridgeBranches) && !stop.bridgeBranches.some(branch => !isBridgeBranchSettled(branch));
        if (!hasTerminalStopEvidence) {
            throw new TypeError('Interrupted topology retirement is not terminal');
        }
        return Object.freeze({ disposition: 'not-applicable', reason: 'topology-rebuild-interrupted',
            captureGeneration: terminal.captureGeneration, captureIdentity: terminal.captureIdentity,
            sourceIdentity: terminal.sourceIdentity, topologyEpoch: terminal.topologyEpoch });
    }
    if (terminal.disposition === 'started') return validateCaptureEncoderCadence(terminal.snapshot, stop);
    if (stop.branches.length !== 0 || stop.bridgeOfferedSequence !== 0 || stop.bridgeCompletedSequence !== 0) {
        throw new TypeError('Pending capture retirement has encoder input');
    }
    return Object.freeze({ disposition: 'not-started', captureGeneration: terminal.captureGeneration,
        captureIdentity: terminal.captureIdentity, sourceIdentity: terminal.sourceIdentity });
}
