const ENCODER_PANEL_ELEMENT_IDS = Object.freeze({
    toggleButton: 'toggleEncoderSettings',
    panel: 'encoderSettingsPanel',
    resetButton: 'resetEncoderSettings'
});

const ENCODER_SETTING_INPUT_IDS = Object.freeze({
    fps: 'encoderFps',
    bitrate: 'encoderBitrate',
    minBitrate: 'encoderMinBitrate',
    maxBitrate: 'encoderMaxBitrate',
    gopSize: 'encoderGopSize',
    cabac: 'encoderCABAC',
    lowLatency: 'encoderLowLatency',
});

export class CaptureControlManager {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('CaptureControlManager requires a dependencies object');
        }
        if (!dependencies.logger || typeof dependencies.logger !== 'object') {
            throw new Error('CaptureControlManager requires object dependency: logger');
        }
        if (!dependencies.elements || typeof dependencies.elements !== 'object') {
            throw new Error('CaptureControlManager requires object dependency: elements');
        }
        if (typeof dependencies.createCaptureProviderLifecycleOwner !== 'function') {
            throw new Error('CaptureControlManager requires function dependency: createCaptureProviderLifecycleOwner');
        }

        this.logger = dependencies.logger;
        this.elements = dependencies.elements;
        const { createCaptureProviderLifecycleOwner, ...providerDependencies } = dependencies;
        this._captureProviderLifecycleOwner = createCaptureProviderLifecycleOwner(providerDependencies);
        for (const methodName of ['togglePreview', 'getLifecycleSnapshot', 'subscribeLifecycle', 'destroy']) {
            if (typeof this._captureProviderLifecycleOwner?.[methodName] !== 'function') {
                throw new Error(`CaptureControlManager requires CaptureProviderLifecycleOwner.${methodName}()`);
            }
        }
        this._encoderPanelElements = null;
        this._encoderSettingInputs = null;
        this._domListenerCleanups = [];
        this._destroyed = false;

        this._onTogglePreviewClick = async () => {
            await this._captureProviderLifecycleOwner.togglePreview();
        };
        this._onToggleEncoderPanelClick = () => {
            const { panel } = this._getEncoderPanelElements();
            if (panel) {
                panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
            }
        };
        this._onResetEncoderClick = () => {
            this.resetEncoderSettings();
        };

        this.setupEventListeners();
    }

    getCaptureProviderLifecycleOwner() {
        return this._captureProviderLifecycleOwner;
    }

    _getEncoderPanelElements() {
        if (!this._encoderPanelElements) {
            this._encoderPanelElements = {};
        }

        for (const [key, id] of Object.entries(ENCODER_PANEL_ELEMENT_IDS)) {
            if (!this._encoderPanelElements[key]) {
                this._encoderPanelElements[key] = document.getElementById(id);
            }
        }

        return this._encoderPanelElements;
    }

    _getEncoderSettingInputs() {
        if (!this._encoderSettingInputs) {
            this._encoderSettingInputs = {};
        }

        for (const [key, id] of Object.entries(ENCODER_SETTING_INPUT_IDS)) {
            if (!this._encoderSettingInputs[key]) {
                this._encoderSettingInputs[key] = document.getElementById(id);
            }
        }

        return this._encoderSettingInputs;
    }

    setupEventListeners() {
        if (this.elements.togglePreviewBtn) {
            this.elements.togglePreviewBtn.addEventListener('click', this._onTogglePreviewClick);
            this._domListenerCleanups.push({
                el: this.elements.togglePreviewBtn,
                type: 'click',
                handler: this._onTogglePreviewClick
            });
        }

        const { toggleButton, resetButton } = this._getEncoderPanelElements();
        if (toggleButton) {
            toggleButton.addEventListener('click', this._onToggleEncoderPanelClick);
            this._domListenerCleanups.push({
                el: toggleButton,
                type: 'click',
                handler: this._onToggleEncoderPanelClick
            });
        }
        if (resetButton) {
            resetButton.addEventListener('click', this._onResetEncoderClick);
            this._domListenerCleanups.push({
                el: resetButton,
                type: 'click',
                handler: this._onResetEncoderClick
            });
        }
    }

    resetEncoderSettings() {
        const encoderSettings = this._getEncoderSettingInputs();
        for (const key of ['fps', 'bitrate', 'minBitrate', 'maxBitrate', 'gopSize']) {
            if (encoderSettings[key]) {
                encoderSettings[key].value = '';
            }
        }
        if (encoderSettings.cabac) encoderSettings.cabac.checked = true;
        if (encoderSettings.lowLatency) encoderSettings.lowLatency.checked = true;
        this.logger.client.debug('[CaptureControlManager] Encoder settings reset to defaults');
    }

    async destroy() {
        if (this._destroyed) {
            return;
        }
        this._destroyed = true;

        for (const { el, type, handler } of this._domListenerCleanups) {
            el.removeEventListener(type, handler);
        }
        this._domListenerCleanups = [];
        this._encoderPanelElements = null;
        this._encoderSettingInputs = null;

        await this._captureProviderLifecycleOwner.destroy();
    }
}
