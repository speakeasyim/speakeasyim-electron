import { assertExactScreenShareVideoLayers } from '../../shared/ghostConsumerDtoContract.mjs';
import { STREAM_QUALITY_RECEIVE_QUALITIES } from '../client-v2/shared/streamQualityPreferences.js';

export function parseScalabilityMode(scalabilityMode = '') {
    if (typeof scalabilityMode !== 'string') {
        return { spatialLayers: 1, temporalLayers: 1 };
    }

    const match = scalabilityMode.trim().match(/[LS](\d+)T(\d+)/i);
    if (!match) {
        return { spatialLayers: 1, temporalLayers: 1 };
    }

    return {
        spatialLayers: Math.max(1, Number.parseInt(match[1], 10) || 1),
        temporalLayers: Math.max(1, Number.parseInt(match[2], 10) || 1)
    };
}

export function normalizeAvailableVideoLayers(layers) {
    if (!layers || typeof layers !== 'object') {
        return null;
    }

    const spatialLayers = Number(layers.spatialLayers);
    const temporalLayers = Number(layers.temporalLayers);
    const temporalLayerCounts = Array.isArray(layers.temporalLayerCounts)
        ? layers.temporalLayerCounts.map((value) => Number(value))
        : [];
    if (!Number.isInteger(spatialLayers) || spatialLayers < 1) {
        return null;
    }
    if (!Number.isInteger(temporalLayers) || temporalLayers < 1) {
        return null;
    }
    if (
        temporalLayerCounts.length !== spatialLayers
        || temporalLayerCounts.some((count) => !Number.isInteger(count) || count < 1 || count > temporalLayers)  
    ) {
        return null;
    }

    assertExactScreenShareVideoLayers(layers);
    return { spatialLayers, temporalLayers, temporalLayerCounts,
        configuredMaxFpsBySpatialLayer: [...layers.configuredMaxFpsBySpatialLayer] };
}

export function resolveQualitySpatialLayer(quality, spatialLayerCount) {
    const count = Math.max(1, Number(spatialLayerCount) || 1);
    if (quality === 'low') {
        return 0;
    }
    if (quality === 'medium') {
        return count >= 3 ? 1 : 0;
    }
    if (quality === 'high') {
        return Math.max(0, count - 1);
    }
    throw new Error(`[screenShareLayerControls] Invalid screen-share quality value: ${String(quality)}`);
}

export function getTemporalLayerCountForQuality(availableLayers, quality) {
    const normalizedAvailableLayers = normalizeAvailableVideoLayers(availableLayers);
    if (!normalizedAvailableLayers) {
        return 1;
    }
    const spatialLayer = resolveQualitySpatialLayer(
        quality,
        normalizedAvailableLayers.spatialLayers
    );
    return normalizedAvailableLayers.temporalLayerCounts[spatialLayer] || 1;
}

export function isScreenShareFpsAvailableForTemporalCount(fps, temporalLayerCount) {
    const count = Math.max(1, Number(temporalLayerCount) || 1);
    if (fps === 'low') return true;
    if (fps === 'high') return count >= 2;
    if (fps === 'medium') return count >= 3;
    throw new Error(`[screenShareLayerControls] Invalid screen-share FPS value: ${String(fps)}`);
}

export function getHighestAvailableScreenShareFps(temporalLayerCount) {
    const count = Math.max(1, Number(temporalLayerCount) || 1);
    if (count >= 2) return 'high';
    return 'low';
}

export function syncFpsSelectForAvailableLayers(qualitySelect, fpsSelect, availableLayers) {
    if (!qualitySelect || !fpsSelect || !availableLayers) {
        return;
    }

    const temporalLayerCount = getTemporalLayerCountForQuality(
        availableLayers,
        qualitySelect.value
    );
    for (const option of Array.from(fpsSelect.options)) {
        option.disabled = !isScreenShareFpsAvailableForTemporalCount(
            option.value,
            temporalLayerCount
        );
    }
    if (!isScreenShareFpsAvailableForTemporalCount(fpsSelect.value, temporalLayerCount)) {
        fpsSelect.value = getHighestAvailableScreenShareFps(temporalLayerCount);
    }
    fpsSelect.disabled = temporalLayerCount <= 1;
}

export function getMultiRoomManager(deps) {
    const multiRoomManager = deps.getMultiRoomManager();
    if (!multiRoomManager) {
        throw new Error('[screenShareLayerControls] MultiRoomManager is required for screen-share controls');
    }
    return multiRoomManager;
}

export function getScreenShareWatchState(deps, producerId) {
    if (!producerId) {
        return null;
    }

    const multiRoomManager = getMultiRoomManager(deps);
    if (typeof multiRoomManager.getWatchedProducerState !== 'function') {
        throw new Error('[screenShareLayerControls] MultiRoomManager.getWatchedProducerState is required for screen-share controls');
    }
    return multiRoomManager.getWatchedProducerState(producerId);
}

export function getAvailableScreenShareLayers(producerId, watchedState = null) {
    const normalizedWatchedLayers = normalizeAvailableVideoLayers(watchedState?.availableVideoLayers);
    if (normalizedWatchedLayers) {
        return normalizedWatchedLayers;
    }
    throw new Error(`[screenShareLayerControls] Missing producer-declared videoLayerCapabilities for screen share menu producerId=${producerId}`);
}

export function buildLayerSelect(controlType, optionDefinitions, options = {}) {
    const doc = options.doc || document;
    const className = options.className || 'context-menu-control-select';
    const select = doc.createElement('select');
    select.className = className;
    select.dataset.layerControl = controlType;

    for (const optionDefinition of optionDefinitions) {
        const option = doc.createElement('option');
        option.value = optionDefinition.value;
        option.textContent = optionDefinition.label;
        option.disabled = optionDefinition.disabled === true;
        select.appendChild(option);
    }

    return select;
}

export function getScreenShareReceivePreferenceValues(deps) {
    const quality = deps.getScreenShareReceiveQuality();
    const fps = deps.getScreenShareReceiveFps();
    if (!STREAM_QUALITY_RECEIVE_QUALITIES.includes(quality)) {
        throw new Error(`[screenShareLayerControls] Invalid screen-share receive quality preference: ${String(quality)}`);
    }
    if (!STREAM_QUALITY_RECEIVE_QUALITIES.includes(fps)) {
        throw new Error(`[screenShareLayerControls] Invalid screen-share receive FPS preference: ${String(fps)}`);
    }
    return { quality, fps };
}

export function buildScreenShareLayerControls(deps, producerId, options = {}) {
    const doc = options.doc || document;
    const containerClass = options.containerClass || 'context-menu-controls';
    const rowClass = options.rowClass || 'context-menu-control-row';
    const labelClass = options.labelClass || 'context-menu-control-label';
    const selectClass = options.selectClass || 'context-menu-control-select';
    const watchedState = getScreenShareWatchState(deps, producerId);
    const availableLayers = getAvailableScreenShareLayers(producerId, watchedState);
    if (!availableLayers) {
        return null;
    }
    const selectedReceivePreference = getScreenShareReceivePreferenceValues(deps);

    const controls = doc.createElement('div');
    controls.className = containerClass;
    controls.dataset.producerId = producerId;

    const qualityRow = doc.createElement('label');
    qualityRow.className = rowClass;

    const qualityLabel = doc.createElement('span');
    qualityLabel.className = labelClass;
    qualityLabel.textContent = 'Quality';

    const qualitySelect = buildLayerSelect('quality', [
        { value: 'high', label: 'high', disabled: availableLayers.spatialLayers < 2 },
        { value: 'medium', label: 'medium', disabled: availableLayers.spatialLayers < 3 },
        { value: 'low', label: 'low', disabled: false }
    ], { doc, className: selectClass });
    qualitySelect.value = selectedReceivePreference.quality;

    const fpsRow = doc.createElement('label');
    fpsRow.className = rowClass;

    const fpsLabel = doc.createElement('span');
    fpsLabel.className = labelClass;
    fpsLabel.textContent = 'FPS';

    const selectedTemporalLayerCount = getTemporalLayerCountForQuality(
        availableLayers,
        selectedReceivePreference.quality
    );
    const fpsSelect = buildLayerSelect('fps', [
        { value: 'high', label: 'high', disabled: !isScreenShareFpsAvailableForTemporalCount('high', selectedTemporalLayerCount) },
        { value: 'medium', label: 'medium', disabled: !isScreenShareFpsAvailableForTemporalCount('medium', selectedTemporalLayerCount) },
        { value: 'low', label: 'low', disabled: false }
    ], { doc, className: selectClass });
    fpsSelect.value = selectedReceivePreference.fps;
    if (!isScreenShareFpsAvailableForTemporalCount(fpsSelect.value, selectedTemporalLayerCount)) {
        fpsSelect.value = getHighestAvailableScreenShareFps(selectedTemporalLayerCount);
    }

    const disableQualitySelect = availableLayers.spatialLayers <= 1;
    const disableFpsSelect = selectedTemporalLayerCount <= 1;
    qualitySelect.disabled = disableQualitySelect;
    fpsSelect.disabled = disableFpsSelect;

    qualityRow.appendChild(qualityLabel);
    qualityRow.appendChild(qualitySelect);
    fpsRow.appendChild(fpsLabel);
    fpsRow.appendChild(fpsSelect);

    controls.appendChild(qualityRow);
    controls.appendChild(fpsRow);

    return controls;
}

export function syncStandaloneScreenShareMenuSelects(deps, producerId, qualitySelect, fpsSelect) {
    if (!qualitySelect || !fpsSelect) {
        return;
    }

    const watchedState = getScreenShareWatchState(deps, producerId);
    const availableLayers = getAvailableScreenShareLayers(producerId, watchedState);
    if (!availableLayers) {
        qualitySelect.disabled = true;
        fpsSelect.disabled = true;
        return;
    }

    const selectedReceivePreference = getScreenShareReceivePreferenceValues(deps);

    const qualityOptions = new Map(Array.from(qualitySelect.options).map((option) => [option.value, option]));

    if (qualityOptions.has('high')) {
        qualityOptions.get('high').disabled = availableLayers.spatialLayers < 2;
    }
    if (qualityOptions.has('medium')) {
        qualityOptions.get('medium').disabled = availableLayers.spatialLayers < 3;
    }
    if (qualityOptions.has('low')) {
        qualityOptions.get('low').disabled = false;
    }

    qualitySelect.value = selectedReceivePreference.quality;
    fpsSelect.value = selectedReceivePreference.fps;
    syncFpsSelectForAvailableLayers(qualitySelect, fpsSelect, availableLayers);
    qualitySelect.disabled = availableLayers.spatialLayers <= 1;
}

export async function applyScreenShareLayerChange(deps, producerId, qualitySelect, fpsSelect, onComplete = null) {
    if (!producerId || !qualitySelect || !fpsSelect) {
        return;
    }

    const watchedState = getScreenShareWatchState(deps, producerId);
    const availableLayers = getAvailableScreenShareLayers(producerId, watchedState);
    syncFpsSelectForAvailableLayers(qualitySelect, fpsSelect, availableLayers);

    qualitySelect.disabled = true;
    fpsSelect.disabled = true;
    deps.setMenuControlInteractionState(false);

    let result = null;
    try {
        result = await deps.setScreenShareReceivePreference({
            quality: qualitySelect.value,
            fps: fpsSelect.value,
            applyToProducerId: producerId
        });
    } finally {
        await onComplete?.(result);
    }
}

export function applyScreenShareVolume(deps, producerId, _unused, volume) {
    deps.logger?.client.debug('[screenShareLayerControls] Screen share volume change:', { producerId, volume });

    const clampedVolume = Math.min(Math.max(volume, 0), 1.0);

    const audioEl = deps.getScreenWatchRenderer()?.getAudioElement?.(producerId) || null;
    if (audioEl) {
        audioEl.volume = clampedVolume;
        audioEl.muted = clampedVolume === 0;
        return;
    }

    const video = deps.getScreenWatchRenderer()?.getVideoElement?.(producerId) || null;
    if (video) {
        video.volume = clampedVolume;
    }
}
