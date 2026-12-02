import {
    DEFAULT_SETTINGS,
    SOURCE,
    formatDuration,
    getSoundDisplayName,
    getStateSounds,
    normalizeNumber,
    normalizeSettings,
    normalizeString
} from './createSoundboardService.js';
import { SOUNDBOARD_LIMITS, assertSoundboardMaxFileSizeBytes, assertSoundboardMaxDurationMs } from '../../../shared/soundboardContract.mjs';
import { parseSequenceId, parseSequenceIdText } from '../../../shared/idFamilyContract.mjs';

function parseSettingInput(value, units, assertValue) {
    const scaledValue = Number(value) * units;
    const integerValue = Math.round(scaledValue);
    const roundingError = Math.abs(scaledValue - integerValue);
    const tolerance = Number.EPSILON * Math.abs(scaledValue);
    return assertValue(roundingError <= tolerance ? integerValue : scaledValue);
}

function validateStore(store) {
    if (
        !store
        || typeof store.getState !== 'function'
        || typeof store.subscribe !== 'function'
    ) {
        throw new Error('[ClientV2] createSoundboardPanel requires store');
    }
}

function validateBrowserRuntime(browserRuntime) {
    const requiredMethods = [
        'getElementById',
        'createElement',
        'scheduleTimeout',
        'clearScheduledTimeout',
        'showAlert',
        'confirmAsync',
        'createAbortController'
    ];
    if (!browserRuntime || typeof browserRuntime !== 'object') {
        throw new Error('[ClientV2] createSoundboardPanel requires browserRuntime');
    }
    for (const methodName of requiredMethods) {
        if (typeof browserRuntime[methodName] !== 'function') {
            throw new Error(`[ClientV2] createSoundboardPanel browserRuntime requires ${methodName}()`);
        }
    }
}

export function createSoundboardPanel({
    store,
    browserRuntime,
    runCommand,
    isConnected,
    getCurrentRoomId,
    recordAction
}) {
    validateStore(store);
    validateBrowserRuntime(browserRuntime);
    if (typeof runCommand !== 'function') {
        throw new Error('[ClientV2] createSoundboardPanel requires runCommand');
    }
    if (typeof isConnected !== 'function') {
        throw new Error('[ClientV2] createSoundboardPanel requires isConnected');
    }
    if (typeof getCurrentRoomId !== 'function') {
        throw new Error('[ClientV2] createSoundboardPanel requires getCurrentRoomId');
    }
    if (typeof recordAction !== 'function') {
        throw new Error('[ClientV2] createSoundboardPanel requires recordAction');
    }

    let panelInstalled = false;
    let settingsVisible = false;
    let settingsSavePending = false;
    const settingsDraft = { base: null, dirty: new Set() };
    const soundCooldowns = new Map();
    const soundCooldownTimers = new Map();
    const disposers = [];
    let unsubscribeStore = null;
    let confirmationGeneration = 0;
    let pendingConfirmationController = null;
    let pendingUploadRoomId = null;
    let pendingSettingsRoomId = null;
    let roomIntentGeneration = 0;
    const panelTimers = new Set();

    function schedulePanelTimeout(callback, delayMs) {
        let timer = null;
        timer = browserRuntime.scheduleTimeout(() => {
            panelTimers.delete(timer);
            callback();
        }, delayMs);
        if (timer) {
            panelTimers.add(timer);
        }
        return timer;
    }

    function clearPanelTimers() {
        for (const timer of panelTimers) {
            browserRuntime.clearScheduledTimeout(timer);
        }
        panelTimers.clear();
    }

    function isCurrentRoomIntent(generation, roomId) {
        return generation === roomIntentGeneration
            && normalizeString(getCurrentRoomId()) === normalizeString(roomId);
    }

    function invalidatePendingConfirmation() {
        confirmationGeneration += 1;
        pendingConfirmationController?.abort();
        pendingConfirmationController = null;
    }

    const elements = {
        panel: null,
        grid: null,
        toggleBtn: null,
        uploadBtn: null,
        fileInput: null,
        emptyState: null,
        settingsBtn: null,
        settingsPanel: null,
        settingsEnabled: null,
        settingsMaxSounds: null,
        settingsMaxFileSize: null,
        settingsMaxDuration: null,
        settingsCooldown: null,
        settingsSaveBtn: null,
        actionStatus: null,
        settingsStatus: null
    };

    function getSoundboardState() {
        return store.getState().soundboard || {};
    }

    function setSettingsStatus(message = '', isError = false) {
        if (!elements.settingsStatus) return;
        elements.settingsStatus.textContent = message;
        elements.settingsStatus.style.color = isError ? 'var(--error-color)' : '';
    }

    let actionMessage = '';
    let actionIsError = false;

    function renderActionStatus() {
        if (!elements.actionStatus) return;
        const disabledNotice = getSoundboardState().settings?.enabled === false ? 'The soundboard is turned off in this room.' : '';
        elements.actionStatus.textContent = [disabledNotice, actionMessage].filter(Boolean).join(' ');
        elements.actionStatus.style.color = actionIsError ? 'var(--error-color)' : '';
    }

    function setActionStatus(message = '', isError = false) {
        actionMessage = message;
        actionIsError = isError;
        renderActionStatus();
    }

    const SETTINGS_FIELDS = {
        enabled: { control: 'settingsEnabled', label: 'Enabled', units: 1, parse: element => element.checked },
        maxSounds: { control: 'settingsMaxSounds', label: 'Max sounds', units: 1, parse: element => Number(element.value) },
        maxFileSizeBytes: { control: 'settingsMaxFileSize', label: 'Max file size', units: 1024, parse: element => parseSettingInput(element.value, 1024, assertSoundboardMaxFileSizeBytes) },
        maxDurationMs: { control: 'settingsMaxDuration', label: 'Max duration', units: 1000, parse: element => parseSettingInput(element.value, 1000, assertSoundboardMaxDurationMs) },
        cooldownMs: { control: 'settingsCooldown', label: 'Cooldown', units: 1, parse: element => Number(element.value) }
    };

    function writeSetting(field, value) {
        const descriptor = SETTINGS_FIELDS[field];
        const control = elements[descriptor.control];
        if (!control) return;
        if (field === 'enabled') control.checked = value;
        else control.value = value / descriptor.units;
    }

    function refreshUntouchedSettings() {
        const settings = getSoundboardState().settings;
        for (const [field, descriptor] of Object.entries(SETTINGS_FIELDS)) {
            if (!settingsDraft.dirty.has(field)) {
                writeSetting(field, settings[field]);
                settingsDraft.base[field] = settings[field];
            } else if (settings[field] !== settingsDraft.base[field]) {
                setSettingsStatus(`Another admin changed ${descriptor.label}. Saving will replace it.`);
            }
        }
    }

    function setOwnedElement(element, role) {
        if (!element?.dataset) return;
        element.dataset.clientV2Owner = SOURCE;
        element.dataset.renderOwner = SOURCE;
        element.dataset.clientV2SoundboardRole = role;
    }

    function resolveElements() {
        elements.panel = browserRuntime.getElementById('soundboardPanel');
        elements.grid = browserRuntime.getElementById('soundboardGrid');
        elements.toggleBtn = browserRuntime.getElementById('btn_soundboard');
        elements.uploadBtn = browserRuntime.getElementById('soundboardUploadBtn');
        elements.fileInput = browserRuntime.getElementById('soundboardFileInput');
        elements.emptyState = browserRuntime.getElementById('soundboardEmptyState');
        elements.settingsBtn = browserRuntime.getElementById('soundboardSettingsBtn');
        elements.settingsPanel = browserRuntime.getElementById('soundboardSettingsPanel');
        elements.settingsEnabled = browserRuntime.getElementById('soundboardEnabled');
        elements.settingsMaxSounds = browserRuntime.getElementById('soundboardMaxSounds');
        elements.settingsMaxFileSize = browserRuntime.getElementById('soundboardMaxFileSize');
        elements.settingsMaxDuration = browserRuntime.getElementById('soundboardMaxDuration');
        elements.settingsCooldown = browserRuntime.getElementById('soundboardCooldown');
        elements.settingsSaveBtn = browserRuntime.getElementById('soundboardSaveSettings');
        elements.actionStatus = browserRuntime.getElementById('soundboardActionStatus');
        elements.settingsStatus = browserRuntime.getElementById('soundboardSettingsStatus');

        if (elements.settingsMaxFileSize) {
            elements.settingsMaxFileSize.min = String(SOUNDBOARD_LIMITS.minFileSizeBytes / 1024);
            elements.settingsMaxFileSize.max = String(SOUNDBOARD_LIMITS.maxFileSizeBytes / 1024);
            elements.settingsMaxFileSize.step = String(1 / 1024);
        }
        if (elements.settingsMaxDuration) {
            elements.settingsMaxDuration.min = String(SOUNDBOARD_LIMITS.minDurationMs / 1000);
            elements.settingsMaxDuration.max = String(SOUNDBOARD_LIMITS.maxDurationMs / 1000);
            elements.settingsMaxDuration.step = String(1 / 1000);
        }

        for (const [role, element] of Object.entries(elements)) {
            setOwnedElement(element, role);
        }
    }

    function renderPanelVisibility() {
        const visible = getSoundboardState().panelVisible === true;
        if (elements.panel) {
            elements.panel.style.display = visible ? 'flex' : 'none';
            elements.panel.dataset.clientV2Visible = visible ? 'true' : 'false';
        }
        if (elements.toggleBtn) {
            elements.toggleBtn.classList.toggle('active', visible);
            elements.toggleBtn.dataset.clientV2Visible = visible ? 'true' : 'false';
            elements.toggleBtn.disabled = !isConnected();
        }
    }

    function hasCurrentRoomSettings() {
        const soundboard = getSoundboardState();
        const liveRoomId = normalizeString(getCurrentRoomId());
        return Boolean(
            liveRoomId
            && soundboard.loaded === true
            && normalizeString(soundboard.currentRoomId) === liveRoomId
            && soundboard.settings
        );
    }

    function populateSettings() {
        if (!hasCurrentRoomSettings()) {
            return false;
        }
        const settings = getSoundboardState().settings;
        settingsDraft.base = { ...settings };
        settingsDraft.dirty.clear();
        for (const field of Object.keys(SETTINGS_FIELDS)) writeSetting(field, settings[field]);
        setSettingsStatus('');
        return true;
    }

    function markButtonPlaying(button, soundId) {
        if (!button) return;
        button.classList.add('playing');
        schedulePanelTimeout(() => {
            if (button.dataset?.soundId === String(soundId)) {
                button.classList.remove('playing');
            }
        }, 300);
    }

    function clearCooldownTimer(soundId) {
        const timer = soundCooldownTimers.get(soundId);
        if (timer) {
            browserRuntime.clearScheduledTimeout(timer);
            soundCooldownTimers.delete(soundId);
        }
    }

    function scheduleCooldownRender(soundId, until) {
        clearCooldownTimer(soundId);
        const remainingMs = Math.max(0, until - Date.now());
        if (remainingMs <= 0) {
            soundCooldowns.delete(soundId);
            return;
        }

        const timer = browserRuntime.scheduleTimeout(() => {
            soundCooldownTimers.delete(soundId);
            if (Number(soundCooldowns.get(soundId) || 0) <= Date.now()) {
                soundCooldowns.delete(soundId);
            }
            render();
        }, remainingMs);
        if (timer) {
            soundCooldownTimers.set(soundId, timer);
        }
    }

    function startButtonCooldown(button, soundId, cooldownMs) {
        const normalizedSoundId = parseSequenceId(soundId, 'soundboard cooldown soundId');
        const durationMs = normalizeNumber(cooldownMs, 0);
        if (!normalizedSoundId || durationMs <= 0) {
            return;
        }

        const until = Date.now() + durationMs;
        soundCooldowns.set(normalizedSoundId, until);
        if (button) {
            button.disabled = true;
            button.dataset.cooldownUntil = String(until);
        }
        scheduleCooldownRender(normalizedSoundId, until);
    }

    function renderSounds() {
        if (!elements.grid) return;
        const soundboard = getSoundboardState();
        const sounds = getStateSounds(soundboard);
        const settings = soundboard.settings || normalizeSettings(DEFAULT_SETTINGS);
        const currentRoomId = normalizeString(getCurrentRoomId());
        if (elements.fileInput) elements.fileInput.accept = settings.allowedFormats;
        renderActionStatus();

        elements.grid.textContent = '';
        if (!isConnected() || !currentRoomId) {
            if (elements.emptyState) elements.emptyState.style.display = 'block';
            if (elements.uploadBtn) elements.uploadBtn.style.display = 'none';
            return;
        }

        if (sounds.length === 0) {
            if (elements.emptyState) elements.emptyState.style.display = 'block';
            if (elements.uploadBtn) elements.uploadBtn.style.display = '';
            return;
        }

        if (elements.emptyState) elements.emptyState.style.display = 'none';

        for (const sound of sounds) {
            const button = browserRuntime.createElement('button');
            button.className = 'soundboard-sound-btn';
            button.type = 'button';
            button.dataset.soundId = String(sound.soundId);
            button.dataset.canDelete = 'true';
            setOwnedElement(button, 'soundButton');
            button.title = getSoundDisplayName(sound);
            const cooldownUntil = Number(soundCooldowns.get(sound.soundId) || 0);
            if (cooldownUntil > Date.now()) {
                button.disabled = true;
                button.dataset.cooldownUntil = String(cooldownUntil);
                scheduleCooldownRender(sound.soundId, cooldownUntil);
            }

            if (settings.enabled === false) {
                button.disabled = true;
                button.title = 'Soundboard is turned off in this room';
            }
            const nameSpan = browserRuntime.createElement('span');
            nameSpan.className = 'sound-name';
            nameSpan.textContent = getSoundDisplayName(sound);
            button.appendChild(nameSpan);

            if (sound.durationMs) {
                const durationSpan = browserRuntime.createElement('span');
                durationSpan.className = 'sound-duration';
                durationSpan.textContent = formatDuration(sound.durationMs);
                button.appendChild(durationSpan);
            }

            elements.grid.appendChild(button);
        }

        if (elements.uploadBtn) {
            elements.uploadBtn.style.display = sounds.length < (settings.maxSounds || DEFAULT_SETTINGS.maxSounds) ? '' : 'none';
        }
    }

    function render() {
        renderPanelVisibility();
        renderSounds();
        const settingsReady = hasCurrentRoomSettings();
        const uploadsDisabled = !settingsReady || !getSoundboardState().settings.enabled;
        if (elements.uploadBtn) elements.uploadBtn.disabled = uploadsDisabled;
        if (elements.fileInput) elements.fileInput.disabled = uploadsDisabled;
        if (elements.settingsBtn) {
            elements.settingsBtn.disabled = !settingsReady;
        }
        if (elements.settingsSaveBtn) {
            elements.settingsSaveBtn.disabled = settingsSavePending || !settingsReady;
        }
        if (!settingsReady && settingsVisible) {
            settingsVisible = false;
            pendingSettingsRoomId = null;
            if (elements.settingsPanel) elements.settingsPanel.style.display = 'none';
            elements.settingsBtn?.classList?.remove?.('active');
        } else if (settingsVisible) {
            refreshUntouchedSettings();
        }
    }

    async function handleFileSelect(event) {
        const roomId = pendingUploadRoomId;
        pendingUploadRoomId = null;
        const generation = roomIntentGeneration;
        const file = event?.target?.files?.[0] || null;
        if (elements.fileInput) elements.fileInput.value = '';
        if (!file || !roomId || elements.fileInput.disabled || !isCurrentRoomIntent(generation, roomId)) return;
        const name = String(file.name || 'sound').replace(/\.[^.]+$/, '') || 'sound';

        try {
            const result = await runCommand('uploadSoundboardSound', { file, name, roomId });
            if (result?.disposition === 'cancelled') return;
            if (result?.disposition === 'committed') {
                setActionStatus(normalizeString(getCurrentRoomId()) === roomId ? '' : `Uploaded "${name}"`);
            }
        } catch (error) {
            recordAction('uploadSoundboardSound', { roomId, fileName: file.name || null }, error);
            browserRuntime.showAlert(`Upload failed: ${error?.message || String(error)}`);
        }
    }

    function installPanel() {
        if (panelInstalled) return;
        resolveElements();

        if (elements.toggleBtn) {
            const handler = () => {
                const visible = getSoundboardState().panelVisible !== true;
                void runCommand('setSoundboardPanelVisible', { visible });
            };
            elements.toggleBtn.addEventListener('click', handler);
            disposers.push(() => elements.toggleBtn?.removeEventListener?.('click', handler));
        }

        if (elements.uploadBtn) {
            const handler = () => {
                if (elements.uploadBtn.disabled) return;
                pendingUploadRoomId = normalizeString(getCurrentRoomId());
                if (!pendingUploadRoomId) return;
                elements.fileInput?.click?.();
            };
            elements.uploadBtn.addEventListener('click', handler);
            disposers.push(() => elements.uploadBtn?.removeEventListener?.('click', handler));
        }

        if (elements.fileInput) {
            elements.fileInput.addEventListener('change', handleFileSelect);
            disposers.push(() => elements.fileInput?.removeEventListener?.('change', handleFileSelect));
        }

        if (elements.settingsBtn) {
            const handler = () => {
                const roomId = normalizeString(getCurrentRoomId());
                if (!hasCurrentRoomSettings() || !roomId) return;
                settingsVisible = !settingsVisible;
                pendingSettingsRoomId = settingsVisible ? roomId : null;
                if (elements.settingsPanel) {
                    elements.settingsPanel.style.display = settingsVisible ? 'block' : 'none';
                }
                elements.settingsBtn.classList.toggle('active', settingsVisible);
                if (settingsVisible) {
                    populateSettings();
                }
            };
            elements.settingsBtn.addEventListener('click', handler);
            disposers.push(() => elements.settingsBtn?.removeEventListener?.('click', handler));
        }

        for (const [field, descriptor] of Object.entries(SETTINGS_FIELDS)) {
            const control = elements[descriptor.control];
            if (!control) continue;
            const handler = () => settingsDraft.dirty.add(field);
            for (const event of ['input', 'change']) {
                control.addEventListener(event, handler);
                disposers.push(() => control.removeEventListener(event, handler));
            }
        }

        if (elements.settingsSaveBtn) {
            const handler = async () => {
                if (settingsSavePending) return;
                const roomId = normalizeString(pendingSettingsRoomId);
                const generation = roomIntentGeneration;
                if (!roomId || !hasCurrentRoomSettings() || !isCurrentRoomIntent(generation, roomId)) {
                    return;
                }
                setSettingsStatus('Saving...');
                try {
                    const patch = {};
                    const submittedInputs = new Map();
                    for (const field of settingsDraft.dirty) {
                        const descriptor = SETTINGS_FIELDS[field];
                        const control = elements[descriptor.control];
                        patch[field] = descriptor.parse(control);
                        submittedInputs.set(field, field === 'enabled' ? control.checked : control.value);
                    }
                    if (Object.keys(patch).length === 0) {
                        setSettingsStatus('No changes');
                        return;
                    }
                    settingsSavePending = true;
                    elements.settingsSaveBtn.disabled = true;
                    const updated = await runCommand('updateSoundboardSettings', { roomId, settings: patch });
                    if (!isCurrentRoomIntent(generation, roomId)) return;
                    settingsDraft.base = { ...updated };
                    for (const [field, submittedInput] of submittedInputs) {
                        const control = elements[SETTINGS_FIELDS[field].control];
                        if ((field === 'enabled' ? control.checked : control.value) === submittedInput) {
                            settingsDraft.dirty.delete(field);
                        }
                    }
                    setSettingsStatus(settingsDraft.dirty.size > 0 ? 'Saved submitted changes. Unsaved changes remain.' : 'Saved');
                    schedulePanelTimeout(() => {
                        if (
                            isCurrentRoomIntent(generation, roomId)
                            && elements.settingsStatus?.textContent === 'Saved'
                        ) {
                            setSettingsStatus('');
                        }
                    }, 3000);
                } catch (error) {
                    if (!isCurrentRoomIntent(generation, roomId)) return;
                    const message = String(error?.message || error);
                    setSettingsStatus(message.includes('403') || message.toLowerCase().includes('permission')
                        ? 'Admin permission required'
                        : `Save failed: ${message}`, true);
                } finally {
                    settingsSavePending = false;
                    if (elements.settingsSaveBtn) elements.settingsSaveBtn.disabled = !hasCurrentRoomSettings();
                }
            };
            elements.settingsSaveBtn.addEventListener('click', handler);
            disposers.push(() => elements.settingsSaveBtn?.removeEventListener?.('click', handler));
        }

        if (elements.grid) {
            const clickHandler = (event) => {
                const button = event.target?.closest?.('.soundboard-sound-btn');
                if (!button || !elements.grid.contains(button)) return;
                if (button.disabled) return;
                const soundId = Number(parseSequenceIdText(button.dataset?.soundId, 'soundboard button soundId'));
                const roomId = getCurrentRoomId();
                if (!roomId) {
                    recordAction('triggerSoundboardSound', { soundId, skipped: 'no-active-voice-room' });
                    setActionStatus('Join a voice room to play sounds', true);
                    render();
                    return;
                }
                const cooldownMs = normalizeNumber(getSoundboardState().settings?.cooldownMs, DEFAULT_SETTINGS.cooldownMs);
                startButtonCooldown(button, soundId, cooldownMs);
                markButtonPlaying(button, soundId);
                const generation = roomIntentGeneration;
                void runCommand('triggerSoundboardSound', { roomId, soundId }).then(() => {
                    if (isCurrentRoomIntent(generation, roomId)) setActionStatus('');
                }).catch((error) => {
                    if (!isCurrentRoomIntent(generation, roomId)) return;
                    recordAction('triggerSoundboardSound', { roomId, soundId }, error);
                    setActionStatus(error?.message || 'Sound unavailable', true);
                });
            };
            const contextHandler = (event) => {
                const button = event.target?.closest?.('.soundboard-sound-btn');
                if (!button || !elements.grid.contains(button)) return;
                event.preventDefault();
                const soundId = Number(parseSequenceIdText(button.dataset?.soundId, 'soundboard button soundId'));
                const sound = getSoundboardState().soundsById?.[soundId];
                const roomId = normalizeString(getCurrentRoomId());
                if (!sound || !roomId) return;
                invalidatePendingConfirmation();
                const controller = browserRuntime.createAbortController();
                pendingConfirmationController = controller;
                const confirmationIntentGeneration = confirmationGeneration;
                const roomGeneration = roomIntentGeneration;
                const name = getSoundDisplayName(sound, sound.soundId);
                void browserRuntime.confirmAsync(`Delete sound "${name}"?`, {
                    title: 'Delete sound',
                    acceptLabel: 'Delete',
                    signal: controller.signal
                }).then((confirmed) => {
                    if (pendingConfirmationController === controller) {
                        pendingConfirmationController = null;
                    }
                    if (
                        confirmed !== true
                        || controller.signal.aborted
                        || confirmationIntentGeneration !== confirmationGeneration
                        || normalizeString(getCurrentRoomId()) !== roomId
                    ) {
                        return;
                    }
                    return runCommand('deleteSoundboardSound', { roomId, soundId }).then(() => {
                        if (isCurrentRoomIntent(roomGeneration, roomId)) setActionStatus('');
                    }).catch((error) => {
                        if (!isCurrentRoomIntent(roomGeneration, roomId)) return;
                        recordAction('deleteSoundboardSound', { roomId, soundId }, error);
                        setActionStatus(error?.message || 'Delete failed', true);
                    });
                }).catch((error) => {
                    if (!isCurrentRoomIntent(roomGeneration, roomId)) return;
                    recordAction('deleteSoundboardSound', { roomId, soundId, stage: 'confirmation' }, error);
                    setActionStatus(error?.message || 'Delete failed', true);
                });
            };
            elements.grid.addEventListener('click', clickHandler);
            elements.grid.addEventListener('contextmenu', contextHandler);
            disposers.push(() => {
                elements.grid?.removeEventListener?.('click', clickHandler);
                elements.grid?.removeEventListener?.('contextmenu', contextHandler);
            });
        }

        panelInstalled = true;
        render();
    }

    function start() {
        installPanel();
        unsubscribeStore = store.subscribe(() => render());
    }

    function destroy() {
        invalidatePendingConfirmation();
        roomIntentGeneration += 1;
        pendingUploadRoomId = null;
        pendingSettingsRoomId = null;
        clearPanelTimers();
        unsubscribeStore?.();
        unsubscribeStore = null;
        for (const soundId of Array.from(soundCooldownTimers.keys())) {
            clearCooldownTimer(soundId);
        }
        soundCooldowns.clear();
        while (disposers.length > 0) {
            try {
                disposers.pop()?.();
            } catch (error) {
                console.error('[ClientV2] Soundboard panel disposer failed:', error);
            }
        }
        panelInstalled = false;
    }

    function onRoomChanged() {
        invalidatePendingConfirmation();
        roomIntentGeneration += 1;
        pendingUploadRoomId = null;
        pendingSettingsRoomId = null;
        clearPanelTimers();
        for (const soundId of Array.from(soundCooldownTimers.keys())) {
            clearCooldownTimer(soundId);
        }
        soundCooldowns.clear();
        settingsVisible = false;
        if (elements.fileInput) elements.fileInput.value = '';
        if (elements.settingsPanel) elements.settingsPanel.style.display = 'none';
        elements.settingsBtn?.classList?.remove?.('active');
        setSettingsStatus('');
        setActionStatus('');
    }

    function getPanelDiagnostics() {
        return { panelInstalled };
    }

    return Object.freeze({ start, destroy, onRoomChanged, getPanelDiagnostics });
}
