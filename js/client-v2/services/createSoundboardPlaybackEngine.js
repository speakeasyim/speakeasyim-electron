import { normalizeAudioOutputDeviceId } from '../../audio/MediaSinkRouter.js';
import { SOUNDBOARD_LIMITS } from '../../../shared/soundboardContract.mjs';
import { parseSequenceId } from '../../../shared/idFamilyContract.mjs';
import { createOwnerScope } from '../shared/createOwnerScope.js';
import { mediaResult } from '../shared/createOwnerMedia.js';
import { createAppLogger } from '../../logConf.js';

function validateBrowserRuntime(browserRuntime) {
    const requiredMethods = [
        'getAudioContextClass',
        'fetch',
        'createAbortController',
        'addEventListener',
        'removeEventListener'
    ];
    if (!browserRuntime || typeof browserRuntime !== 'object') {
        throw new Error('[ClientV2] createSoundboardPlaybackEngine requires browserRuntime');
    }
    for (const methodName of requiredMethods) {
        if (typeof browserRuntime[methodName] !== 'function') {
            throw new Error(`[ClientV2] createSoundboardPlaybackEngine browserRuntime requires ${methodName}()`);
        }
    }
}

function validateSelectedAudioOutputState(selectedAudioOutputState) {
    if (
        !selectedAudioOutputState
        || selectedAudioOutputState.source !== 'client-v2-selected-audio-output-state'
        || typeof selectedAudioOutputState.getDeviceId !== 'function'
    ) {
        throw new Error('[ClientV2] createSoundboardPlaybackEngine requires selected audio output state');
    }
}

export function createSoundboardPlaybackEngine({
    browserRuntime,
    selectedAudioOutputState,
    getServerUrl,
    getAuthToken
}) {
    validateBrowserRuntime(browserRuntime);
    validateSelectedAudioOutputState(selectedAudioOutputState);
    if (typeof getServerUrl !== 'function') {
        throw new Error('[ClientV2] createSoundboardPlaybackEngine requires getServerUrl');
    }
    if (typeof getAuthToken !== 'function') {
        throw new Error('[ClientV2] createSoundboardPlaybackEngine requires getAuthToken');
    }

    const AudioContextClass = browserRuntime.getAudioContextClass();
    if (typeof AudioContextClass !== 'function') {
        throw new Error('[ClientV2] createSoundboardPlaybackEngine requires browserRuntime.getAudioContextClass()');
    }

    let localPlaybackContext = null;
    const audioCache = new Map();
    const activeSources = new Set();
    const loadControllers = new Map();
    const failures = [];
    const retirements = [];
    const logger = createAppLogger({
        getOutputConfig: () => ({ client: 'terminal' }),
        getRestoreOriginalConsole: () => null,
        getElectronBridge: () => null
    });

    function reportFailure(failure) {
        if (failures.some(entry => entry.error === failure.error)) return;
        failures.push(failure);
        logger.client.error('[SoundboardPlaybackEngine] Owner failure', failure);
    }

    const root = createOwnerScope({
        name: 'soundboard-playback',
        onLateDisposal: ({ failure }) => { if (failure) reportFailure(failure); }
    });

    function disposeSource(record, stop) {
        if (!activeSources.delete(record)) return;
        record.source.onended = null;
        const errors = [];
        for (const operation of [
            () => { if (stop) record.source.stop(); },
            () => record.source.disconnect(),
            () => record.gainNode.disconnect()
        ]) {
            try { operation(); } catch (error) { errors.push(error); }
        }
        if (errors.length) throw new AggregateError(errors, 'Soundboard source disposal failed');
    }

    function stopAll() {
        const errors = [];
        for (const record of [...activeSources]) {
            try { disposeSource(record, true); } catch (error) { errors.push(error); }
        }
        if (errors.length) throw new AggregateError(errors, 'Soundboard source retirement failed');
    }

    function stopLifetime() {
        const errors = [];
        for (const disposeBody of loadControllers.values()) {
            try { disposeBody(); } catch (error) { errors.push(error); }
        }
        try { stopAll(); } catch (error) { errors.push(error); }
        audioCache.clear();
        localPlaybackContext = null;
        if (errors.length) throw new AggregateError(errors, 'Soundboard lifetime stop failed');
    }

    let lifetime = root.scope.child('lifetime', { stop: stopLifetime });
    let retirement = null;

    function retainRetirement(owner, reason) {
        const joined = owner.retire(reason).then(receipt => {
            for (const failure of [...receipt.disposerFailures, ...receipt.bodyFailures]) reportFailure(failure);
            return receipt;
        });
        retirements.push(joined);
        return joined;
    }

    function createContext(scope, options) {
        return scope.commit('context-create', () => {
            const context = new AudioContextClass(options);
            scope.adopt('context-close', context, resource => resource.close());
            scope.bindMedia({ resource: context, logger, report: reportFailure });
            return context;
        });
    }

    function assertCompressedByteLength(byteLength) {
        if (!Number.isSafeInteger(byteLength) || byteLength <= 0) throw new Error('Soundboard audio is empty');
        if (byteLength > SOUNDBOARD_LIMITS.maxFileSizeBytes) {
            throw new Error(`Soundboard audio exceeds ${SOUNDBOARD_LIMITS.maxFileSizeBytes} bytes`);
        }
    }

    function getValidatedDurationMs(audioBuffer) {
        const durationMs = Number(audioBuffer?.duration) * 1000;
        if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > SOUNDBOARD_LIMITS.maxDurationMs) {
            throw new Error(`Soundboard audio duration must be greater than 0 and at most ${SOUNDBOARD_LIMITS.maxDurationMs}ms`);
        }
        return Math.round(durationMs);
    }

    async function decodeDurationMs(file) {
        if (typeof file?.arrayBuffer !== 'function' || root.scope.retired) return 0;
        const measurement = root.scope.child('duration');
        const scope = measurement.scope;
        try {
            return await scope.run('duration-measurement', async (scope) => {
                const arrayBuffer = await scope.run('duration-file-read', () => file.arrayBuffer());
                scope.commit('duration-file-read', () => assertCompressedByteLength(arrayBuffer?.byteLength));
                const context = createContext(scope);
                const audioBuffer = await scope.run('duration-decode', () => context.decodeAudioData(arrayBuffer));
                return scope.commit('duration-publish', () => getValidatedDurationMs(audioBuffer));
            });
        } catch (error) {
            if (scope.isCancellation(error)) return 0;
            reportFailure({ owner: 'soundboard-duration', stage: 'duration-measurement', error });
            throw error;
        } finally {
            retainRetirement(measurement, 'measurement-complete');
        }
    }

    async function resumeContext(scope, context) {
        if (context.state !== 'suspended') return;
        await scope.waitMedia({ site: 'playback-context-resume', operation: 'resume', resource: context,
            start: () => context.resume() });
    }

    async function getOrFetchAudioBuffer(soundId, scope) {
        scope.commit('load-admission', () => {});
        if (audioCache.has(soundId)) return audioCache.get(soundId);
        const serverUrl = getServerUrl();
        const token = getAuthToken();
        if (!serverUrl || !token) return null;
        const controller = browserRuntime.createAbortController();
        let bodyConsumed = false;
        const disposeBody = () => {
            if (bodyConsumed || controller.signal.aborted) return;
            let reason;
            try { scope.commit('body-abort', () => {}); } catch (error) {
                if (!scope.isCancellation(error)) throw error;
                reason = error;
                logger.client.debug(`[SoundboardPlaybackEngine] load fetch aborted by owner retirement soundId=${soundId}`);
            }
            controller.abort(reason);
        };
        loadControllers.set(controller, disposeBody);
        try {
            const response = await scope.wait('soundboard-fetch', () => browserRuntime.fetch(
                `${serverUrl.replace(/\/+$/, '')}/api/soundboard/${encodeURIComponent(soundId)}/audio`, {
                    credentials: 'omit', cache: 'no-store',
                    headers: { Authorization: `Bearer ${token}` }, signal: controller.signal
                }), disposeBody);
            scope.commit('response-adoption', () => {});
            if (!response?.ok) throw new Error(`HTTP ${response?.status || 'unknown'}`);
            const declaredLength = Number(response.headers?.get?.('content-length'));
            if (Number.isFinite(declaredLength) && declaredLength > SOUNDBOARD_LIMITS.maxFileSizeBytes) {
                throw new Error(`Soundboard audio exceeds ${SOUNDBOARD_LIMITS.maxFileSizeBytes} bytes`);
            }
            const arrayBuffer = await scope.run('download-body-read', () => response.arrayBuffer());
            bodyConsumed = true;
            scope.commit('body-consumed', () => assertCompressedByteLength(arrayBuffer?.byteLength));
            if (!localPlaybackContext || localPlaybackContext.state === 'closed') {
                localPlaybackContext = createContext(scope, { sampleRate: 48000 });
            }
            const context = localPlaybackContext;
            await resumeContext(scope, context);
            scope.commit('decode-admission', () => {});
            const audioBuffer = await scope.run('playback-decode', () => context.decodeAudioData(arrayBuffer));
            return scope.commit('cache-publish', () => {
                getValidatedDurationMs(audioBuffer);
                audioCache.set(soundId, audioBuffer);
                return audioBuffer;
            });
        } finally {
            try { disposeBody(); } catch (error) { reportFailure({ owner: 'soundboard-load', stage: 'body-abort', error }); }
            loadControllers.delete(controller);
        }
    }

    async function playLocally(soundId, scope) {
        const audioBuffer = await getOrFetchAudioBuffer(soundId, scope);
        scope.commit('playback-ready', () => {});
        if (!audioBuffer) return mediaResult('target-gone', 'audio-unavailable');
        const context = localPlaybackContext;
        if (!context || context.state === 'closed') return mediaResult('target-gone', 'context-closed');
        await resumeContext(scope, context);
        const selectedOutput = normalizeAudioOutputDeviceId(selectedAudioOutputState.getDeviceId());
        if (typeof context.setSinkId === 'function') {
            await scope.waitMedia({ site: 'playback-set-sink', operation: 'setSinkId', resource: context,
                start: () => context.setSinkId(selectedOutput) });
        }
        return scope.commit('source-start', () => {
            const source = context.createBufferSource();
            const gainNode = context.createGain();
            const record = { source, gainNode };
            activeSources.add(record);
            source.onended = () => {
                try { disposeSource(record, false); } catch (error) { reportFailure({ owner: 'soundboard-source', stage: 'ended', error }); }
            };
            try {
                gainNode.gain.value = 1.0;
                source.buffer = audioBuffer;
                source.connect(gainNode);
                gainNode.connect(context.destination);
                source.start(0);
            } catch (error) {
                try { disposeSource(record, true); } catch (disposalError) { reportFailure({ owner: 'soundboard-source', stage: 'start-disposal', error: disposalError }); }
                throw error;
            }
            return mediaResult('applied');
        });
    }

    async function play(soundId) {
        const scope = lifetime.scope;
        try {
            const id = parseSequenceId(soundId, 'soundboard playback soundId');
            return await scope.run('playback', () => playLocally(id, scope));
        } catch (error) {
            if (scope.isCancellation(error)) return mediaResult('owner-retired', 'owner-retired');
            reportFailure({ owner: 'soundboard-playback', stage: 'playback', error });
            return mediaResult('failed', 'playback-failed', null, error);
        }
    }

    function invalidate(soundId) {
        audioCache.delete(parseSequenceId(soundId, 'soundboard cache soundId'));
    }

    function reset() {
        if (root.scope.retired) return;
        retainRetirement(lifetime, 'reset');
        lifetime = root.scope.child('lifetime', { stop: stopLifetime });
    }

    const pipelineHandler = () => {
        try { stopAll(); } catch (error) { reportFailure({ owner: 'soundboard-playback', stage: 'pipeline-stop', error }); }
    };
    browserRuntime.addEventListener('audio-pipeline-teardown', pipelineHandler);

    function destroy() {
        if (retirement) return;
        retirement = retainRetirement(root, 'destroy');
        try {
            browserRuntime.removeEventListener('audio-pipeline-teardown', pipelineHandler);
        } catch (error) { reportFailure({ owner: 'soundboard-playback', stage: 'listener-remove', error }); }
    }

    async function join() {
        if (!retirement) throw new Error('Soundboard retirement join requires destroy()');
        const receipts = await Promise.all(retirements);
        const disposerFailures = receipts.flatMap(receipt => receipt.disposerFailures);
        const bodyFailures = failures.filter(failure => !disposerFailures.some(entry => entry.error === failure.error));
        const pendingAcquisitions = root.scope.snapshot().pendingAcquisitions;
        const mediaDispositions = root.scope.snapshot().mediaDispositions;
        return Object.freeze({
            disposition: disposerFailures.length ? 'disposal-failed' : pendingAcquisitions.length
                || mediaDispositions.some(entry => entry.pendingOperationIds.length) ? 'disposal-pending' : 'disposed',
            disposerFailures: Object.freeze(disposerFailures), bodyFailures: Object.freeze(bodyFailures),
            pendingAcquisitions, mediaDispositions
        });
    }

    function getPlaybackDiagnostics() {
        return { playbackRetired: root.scope.retired, playbackCacheCount: audioCache.size, playbackLoadCount: loadControllers.size, playbackFailureCount: failures.length,
            playbackMediaDispositions: root.scope.snapshot().mediaDispositions };
    }

    return Object.freeze({ play, invalidate, reset, decodeDurationMs, destroy, join, getPlaybackDiagnostics });
}
