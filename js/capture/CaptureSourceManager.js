export class CaptureSourceManager {
    constructor(dependencies) {
        this.electron = dependencies.electron;
        this.logger = dependencies.logger;
        this.elements = dependencies.elements;
        this._utilityReadyCleanup = null;
        this._destroyed = false;
        this._initialized = false;
        this._lifecycleGeneration = 0;
        this._refreshQueue = Promise.resolve();
        this._destroyInFlight = null;
        
        this.logger.client.debug('[CaptureSourceManager] Initialized, waiting for utility process');
    }

    async initialize() {
        if (this._destroyed) {
            throw new Error('[CaptureSourceManager] Cannot initialize a destroyed manager');
        }
        if (this._initialized) {
            return;
        }
        if (typeof this.electron.onUtilityProcessReady !== 'function') {
            throw new Error('[CaptureSourceManager] Utility-process readiness listener is unavailable');
        }
        const generation = ++this._lifecycleGeneration;
        const cleanup = this.electron.onUtilityProcessReady(() => {
            if (!this._isLifecycleCurrent(generation)) {
                return;
            }
            this.logger.client.debug('[CaptureSourceManager] Utility process ready, loading capture sources');
            void this.updateCaptureSources().catch((error) => {
                this.logger.client.error('[CaptureSourceManager] Capture source refresh failed:', error);
            });
        });
        if (typeof cleanup !== 'function') {
            throw new Error('[CaptureSourceManager] Utility-process listener must return a cleanup function');
        }
        this._utilityReadyCleanup = cleanup;
        this._initialized = true;
    }

    _isLifecycleCurrent(generation) {
        return !this._destroyed && this._lifecycleGeneration === generation;
    }

    async updateCaptureSources() {
        if (this._destroyed) {
            throw new Error('[CaptureSourceManager] Cannot refresh a destroyed manager');
        }
        const generation = this._lifecycleGeneration;
        const refresh = this._refreshQueue.then(async () => {
            if (!this._isLifecycleCurrent(generation)) {
                return;
            }
            this.logger.client.debug('Refreshing capture sources...');
            await Promise.all([
                this.loadWindows(generation),
                this.loadMonitors(generation)
            ]);
        });
        this._refreshQueue = refresh.catch(() => {});
        return await refresh;
    }

    _buildOptionDescriptors(items, getLabel) {
        return items.map((item) => ({
            value: String(item.handle),
            text: getLabel(item)
        }));
    }

    _hasMatchingOptions(selectElement, descriptors) {
        if (!selectElement) {
            return true;
        }

        if ((selectElement.options.length - 1) !== descriptors.length) {
            return false;
        }

        for (let index = 0; index < descriptors.length; index += 1) {
            const option = selectElement.options[index + 1];
            const descriptor = descriptors[index];
            if (!option || option.value !== descriptor.value || option.textContent !== descriptor.text) {
                return false;
            }
        }

        return true;
    }

    _syncSelectOptions(selectElement, descriptors) {
        if (!selectElement || this._hasMatchingOptions(selectElement, descriptors)) {
            return;
        }

        const selectedValue = selectElement.value;
        const reusableOptions = new Map();

        for (let index = 1; index < selectElement.options.length; index += 1) {
            const option = selectElement.options[index];
            reusableOptions.set(option.value, option);
        }

        while (selectElement.options.length > 1) {
            selectElement.remove(1);
        }

        const fragment = document.createDocumentFragment();
        descriptors.forEach((descriptor) => {
            const option = reusableOptions.get(descriptor.value) || document.createElement('option');
            option.value = descriptor.value;
            if (option.textContent !== descriptor.text) {
                option.textContent = descriptor.text;
            }
            fragment.appendChild(option);
        });

        selectElement.appendChild(fragment);

        if (selectedValue && descriptors.some((descriptor) => descriptor.value === selectedValue)) {
            selectElement.value = selectedValue;
        }
    }

    async loadWindows(generation = this._lifecycleGeneration) {
        if (!this.elements.windowSelect) {
            this.logger.client.debug('[CaptureSourceManager] windowSelect element not present, skipping dropdown population');
            return;
        }

        try {
            const result = await this.electron.listWindows();
            if (!result.success) {
                throw new Error(result.error || 'Failed to list windows');
            }
            if (!this._isLifecycleCurrent(generation)) {
                return;
            }

            const windows = result.windows || [];
            const descriptors = this._buildOptionDescriptors(windows, (windowInfo) => windowInfo.title);
            this._syncSelectOptions(this.elements.windowSelect, descriptors);

            this.logger.client.debug(`Loaded ${windows.length} windows`);
        } catch (err) {
            this.logger.client.error('Error listing windows:', err);
            throw err;
        }
    }

    async loadMonitors(generation = this._lifecycleGeneration) {
        if (!this.elements.monitorSelect) {
            this.logger.client.debug('[CaptureSourceManager] monitorSelect element not present, skipping dropdown population');
            return;
        }

        try {
            const result = await this.electron.listMonitors();
            if (!result.success) {
                throw new Error(result.error || 'Failed to list monitors');
            }
            if (!this._isLifecycleCurrent(generation)) {
                return;
            }

            const monitors = result.monitors || [];
            const descriptors = this._buildOptionDescriptors(monitors, (monitorInfo) => `Monitor ${monitorInfo.name}`);
            this._syncSelectOptions(this.elements.monitorSelect, descriptors);

            this.logger.client.debug(`Loaded ${monitors.length} monitors`);
        } catch (err) {
            this.logger.client.error('Error listing monitors:', err);
            throw err;
        }
    }

    // Public method to refresh sources (called by refresh button)
    async refresh() {
        await this.updateCaptureSources();
    }

    // Get currently selected capture source
    getSelectedSource() {
        const windowValue = this.elements.windowSelect?.value;
        const monitorValue = this.elements.monitorSelect?.value;

        if (windowValue) {
            return {
                type: 'window',
                handle: parseInt(windowValue),
                name: this.elements.windowSelect.options[this.elements.windowSelect.selectedIndex]?.text
            };
        } else if (monitorValue) {
            return {
                type: 'monitor', 
                handle: parseInt(monitorValue),
                name: this.elements.monitorSelect.options[this.elements.monitorSelect.selectedIndex]?.text
            };
        }
        
        return null;
    }

    async destroy() {
        if (this._destroyInFlight) {
            return await this._destroyInFlight;
        }
        if (!this._destroyed) {
            this._destroyed = true;
            this._initialized = false;
            this._lifecycleGeneration += 1;
        }
        this._destroyInFlight = (async () => {
            const errors = [];
            if (this._utilityReadyCleanup) {
                try {
                    this._utilityReadyCleanup();
                    this._utilityReadyCleanup = null;
                } catch (error) {
                    errors.push(error);
                }
            }
            try {
                await this._refreshQueue;
            } catch (error) {
                errors.push(error);
            }
            if (errors.length > 0) {
                throw new AggregateError(errors, '[CaptureSourceManager] Teardown cleanup failed');
            }
        })();
        try {
            return await this._destroyInFlight;
        } finally {
            this._destroyInFlight = null;
        }
    }
}

export default CaptureSourceManager;
