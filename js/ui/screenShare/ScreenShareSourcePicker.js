import { isExpectedPreconditionError } from '../../client-v2/shared/preconditionErrorCodes.js';

function resolveProcessLabel(process) {
    if (process.title) {
        return process.title;
    }
    if (process.name) {
        return process.name;
    }
    return '';
}

    function resolveProcessIdentity(process) {
    return `${process.pid}|${resolveProcessLabel(process)}`;
}

export class ScreenShareSourcePicker {
    constructor({
        logger,
        electronBridge,
        modal,
        isBrowserWeb,
        getPlatform,
        onSourceSelected,
        onBrowserPickerClicked
    }) {
        if (typeof isBrowserWeb !== 'function' || typeof getPlatform !== 'function') {
            throw new Error('ScreenShareSourcePicker requires platform resolver functions');
        }
        if (typeof onSourceSelected !== 'function' || typeof onBrowserPickerClicked !== 'function') {
            throw new Error('ScreenShareSourcePicker requires source selection callbacks');
        }
        this.logger = logger;
        this.electronBridge = electronBridge;
        this.modal = modal;
        this.isBrowserWeb = isBrowserWeb;
        this.getPlatform = getPlatform;
        this.onSourceSelected = onSourceSelected;
        this.onBrowserPickerClicked = onBrowserPickerClicked;
        this._sourceCacheTtlMs = 5000;
        this._sourceBuckets = {
            window: { sources: [], fetchedAt: 0, loadingPromise: null, requestSeq: 0, thumbnailPromise: null, thumbnailsById: new Map() },
            screen: { sources: [], fetchedAt: 0, loadingPromise: null, requestSeq: 0, thumbnailPromise: null, thumbnailsById: new Map() }
        };
        this.windowsList = null;
        this.monitorsList = null;
        this.monitorAudioOptions = null;
        this.monitorProcessSelector = null;
        this.monitorProcessList = null;
        this.windowsTab = null;
        this.monitorsTab = null;
        this._windowsClickHandler = null;
        this._monitorsClickHandler = null;
        this._refreshButtons = [];
        this._audioProcessLoadPromise = null;
        this._audioProcessRequestSeq = 0;
        this._operationGeneration = 0;
        this._destroyed = false;
    }

    initDom() {
        this.windowsList = document.getElementById('windowsList');
        this.monitorsList = document.getElementById('monitorsList');
        this.monitorAudioOptions = document.getElementById('monitorAudioOptions');
        this.monitorProcessSelector = document.getElementById('monitorProcessSelector');
        this.monitorProcessList = document.getElementById('monitorProcessList');
        this.windowsTab = document.getElementById('windowsTab');
        this.monitorsTab = document.getElementById('monitorsTab');

        if (this.isBrowserWeb()) {
            this.modal?.classList.add('browser-screen-share');
            this.modal?.querySelectorAll('.screenshare-tab-btn').forEach((button) => {
                if (button.dataset.tab === 'monitors') {
                    button.style.display = 'none';
                }
            });
            this.monitorAudioOptions?.style.setProperty('display', 'none');
        }
        if (this.getPlatform() === 'linux' && this.monitorProcessSelector) {
            this.monitorProcessSelector.style.display = 'block';
        }
    }

    bindEvents() {
        for (const [id, type] of [['btn_refreshWindows', 'window'], ['btn_refreshMonitors', 'screen']]) {
            const button = document.getElementById(id);
            const handler = () => { void this.refreshSources({ types: [type], force: true }); };
            button?.addEventListener('click', handler);
            this._refreshButtons.push({ button, handler });
        }
        this._windowsClickHandler = (event) => {
            const retry = event.target.closest('.source-retry-action');
            if (retry) {
                void this.refreshSources({ types: [retry.dataset.sourceType], force: true });
                return;
            }
            const browserPickerButton = event.target.closest('.browser-picker-action');
            if (browserPickerButton) {
                void this.onBrowserPickerClicked();
                return;
            }
            const sourceItem = event.target.closest('.source-item');
            if (sourceItem) {
                void this.onSourceSelected(sourceItem);
            }
        };
        this.windowsList?.addEventListener('click', this._windowsClickHandler);
        this._monitorsClickHandler = (event) => {
            const retry = event.target.closest('.source-retry-action');
            if (retry) {
                void this.refreshSources({ types: [retry.dataset.sourceType], force: true });
                return;
            }
            const sourceItem = event.target.closest('.source-item');
            if (sourceItem) {
                void this.onSourceSelected(sourceItem);
            }
        };
        this.monitorsList?.addEventListener('click', this._monitorsClickHandler);
    }

    applyTabState(effectiveTabName, { audioMode }) {
        const isLinux = this.getPlatform() === 'linux';
        if (this.monitorAudioOptions) {
            const showAudioOptions = !this.isBrowserWeb()
                && (effectiveTabName === 'monitors' || (isLinux && effectiveTabName === 'windows'));
            this.monitorAudioOptions.style.display = showAudioOptions ? '' : 'none';
            const audioOptionsParent = isLinux && effectiveTabName === 'windows'
                ? this.windowsTab
                : this.monitorsTab;
            if (showAudioOptions && audioOptionsParent && this.monitorAudioOptions.parentElement !== audioOptionsParent) {
                audioOptionsParent.appendChild(this.monitorAudioOptions);
            }
        }
        if (!this.isBrowserWeb() && effectiveTabName === 'monitors') {
            void this.refreshSources({ types: ['screen'] });
        }
        if (!this.isBrowserWeb() && effectiveTabName === 'windows') {
            void this.refreshSources({ types: ['window'] });
        }
        if (!this.isBrowserWeb() && isLinux) {
            const isProcess = audioMode === 'process';
            if (this.monitorProcessSelector) {
                this.monitorProcessSelector.style.display = isProcess ? 'block' : 'none';
            }
            if (isProcess && (effectiveTabName === 'windows' || effectiveTabName === 'monitors')) {
                void this.loadAudioProcesses();
            }
        }
    }

    reloadAudioProcesses(audioMode) {
        const isProcess = audioMode === 'process';
        if (this.monitorProcessSelector) {
            this.monitorProcessSelector.style.display = isProcess ? 'block' : 'none';
        }
        if (isProcess) {
            return this.loadAudioProcesses();
        }
        return Promise.resolve();
    }

     async resolveSelection(sourceId) {
        if (typeof sourceId !== 'string' || sourceId.length === 0) {
            throw new Error('ScreenShareSourcePicker.resolveSelection requires a source id');
        }

        const type = sourceId.startsWith('screen:') ? 'screen' : 'window';
        const sources = await this._loadSourcesForType(type, { force: true, previews: false });
        const source = sources.find((candidate) => candidate?.id === sourceId);
        if (!source) {
            return null;
        }

        const rawHandle = Number(source.nativeHandle?.value);
        return Object.freeze({
            sourceId: source.id,
            type: type === 'screen' ? 'monitor' : 'window',
            name: typeof source.name === 'string' ? source.name : '',
            handle: Number.isSafeInteger(rawHandle) && rawHandle > 0 ? rawHandle : null,
            videoSettings: this._getSourceVideoSettings(source),
            metadata: this._buildSourceMetadata(source.nativeCaptureBackend, source)
        });
    }

    renderBrowserPickerAction() {
        return this._renderBrowserPickerAction();
    }

    getSelectedAudioProcessIds() {
        return this._collectAudioProcessIds();
    }

    _normalizeSourceTypes(types) {
        const requestedTypes = Array.isArray(types) && types.length > 0
            ? types
            : ['window', 'screen'];

        const normalizedTypes = Array.from(new Set(
            requestedTypes.filter((type) => type === 'window' || type === 'screen')
        ));

        return normalizedTypes.length > 0 ? normalizedTypes : ['window', 'screen'];
    }

    _getSourceBucket(type) {
        return this._sourceBuckets[type] || this._sourceBuckets.window;
    }

    _getListElementForType(type) {
        return type === 'screen' ? this.monitorsList : this.windowsList;
    }

    _getLoadingMessageForType(type) {
        return type === 'screen' ? 'Loading monitors...' : 'Loading windows...';
    }

    _getEmptyMessageForType(type) {
        return type === 'screen' ? 'No monitors available' : 'No windows available';
    }

    _isSourceTypeFresh(type) {
        const bucket = this._getSourceBucket(type);
        if (!bucket.fetchedAt) {
            return false;
        }

        return (Date.now() - bucket.fetchedAt) < this._sourceCacheTtlMs;
    }

    _filterSourcesByType(type, sources) {
        const prefix = type === 'screen' ? 'screen:' : 'window:';
        return Array.isArray(sources)
            ? sources.filter((source) => typeof source?.id === 'string' && source.id.startsWith(prefix))
            : [];
    }

    _normalizeSourceGeometry(rawGeometry) {
        if (!rawGeometry || typeof rawGeometry !== 'object') {
            return null;
        }

        const x = Math.trunc(Number(rawGeometry.x));
        const y = Math.trunc(Number(rawGeometry.y));
        const width = Math.trunc(Number(rawGeometry.width));
        const height = Math.trunc(Number(rawGeometry.height));
        if (
            !Number.isSafeInteger(x) ||
            !Number.isSafeInteger(y) ||
            !Number.isSafeInteger(width) ||
            !Number.isSafeInteger(height) ||
            width <= 0 ||
            height <= 0
        ) {
            return null;
        }

        return { x, y, width, height };
    }

    _buildSourceMetadata(sourceBackend, source) {
        const metadata = {
            backend: typeof sourceBackend === 'string' ? sourceBackend.trim().toLowerCase() : ''
        };
        const rawGeometry = source?.nativeHandle?.geometry;
        const geometry = this._normalizeSourceGeometry(rawGeometry);
        if (geometry) {
            metadata.geometry = geometry;
        }
        return metadata;
    }

    _renderSourcesForType(type, sources) {
        if (type === 'screen') {
            this.renderMonitorsList(sources);
            return;
        }

        this.renderWindowsList(sources);
    }

    _renderListMessage(listEl, className, message) {
        if (!listEl) return;

        const existingMessage = listEl.firstElementChild;
        if (
            listEl.childElementCount === 1 &&
            existingMessage &&
            existingMessage.classList.contains(className) &&
            existingMessage.textContent === message
        ) {
            return;
        }

        const messageEl = document.createElement('div');
        messageEl.className = className;
        messageEl.textContent = message;
        listEl.replaceChildren(messageEl);
    }

    _renderBrowserPickerAction() {
        if (!this.windowsList) return [];

        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'browser-picker-action';
        button.textContent = 'Choose screen or window';

        this.windowsList.replaceChildren(button);
        this._getSourceBucket('window').sources = [];
        this._getSourceBucket('screen').sources = [];
        this._setListBusyState(this.windowsList, false);
        return [];
    }

    _setListBusyState(listEl, isBusy) {
        if (!listEl) return;

        listEl.setAttribute('aria-busy', isBusy ? 'true' : 'false');
        listEl.style.pointerEvents = isBusy ? 'none' : '';
    }

    _showListLoadingState(listEl, message) {
        if (!listEl) return;
        this._setListBusyState(listEl, true);
        if (listEl.querySelector('.source-item, .process-item')) {
            return;
        }
        this._renderListMessage(listEl, 'source-loading', message);
    }

    _createSourceItemElement() {
        const item = document.createElement('div');
        item.className = 'source-item';
        return item;
    }

    _createSourceThumbnailElement(descriptor) {
        if (descriptor.thumbnail) {
            const thumbnail = document.createElement('img');
            thumbnail.className = 'source-thumbnail';
            thumbnail.src = descriptor.thumbnail;
            thumbnail.alt = descriptor.name;
            return thumbnail;
        }

        const placeholder = document.createElement('div');
        placeholder.className = 'source-thumbnail-placeholder';

        if (descriptor.placeholderText) {
            const text = document.createElement('span');
            text.className = 'source-thumbnail-placeholder-text';
            text.textContent = descriptor.placeholderText;
            text.title = descriptor.placeholderText;
            placeholder.appendChild(text);
        } else {
            const icon = document.createElement('i');
            icon.className = descriptor.type === 'window' ? 'fas fa-window-maximize' : 'fas fa-desktop';
            placeholder.appendChild(icon);
        }

        return placeholder;
    }

    _updateSourceItemElement(item, descriptor) {
        const renderKey = [
            descriptor.id,
            descriptor.type,
            descriptor.handle,
            descriptor.backend,
            descriptor.hasGeometry ? 'geometry' : 'no-geometry',
            descriptor.name,
            descriptor.thumbnail ? descriptor.thumbnail : '',
            descriptor.placeholderText ? descriptor.placeholderText : '',
            descriptor.minimized ? '1' : '0'
        ].join('|');

        if (item.dataset.renderKey === renderKey) {
            return;
        }

        item.className = 'source-item';
        item.dataset.id = descriptor.id;
        item.dataset.type = descriptor.type;
        item.dataset.handle = descriptor.handle;
        item.dataset.backend = descriptor.backend;
        item.dataset.hasGeometry = descriptor.hasGeometry ? 'true' : 'false';
        item.dataset.minimized = descriptor.minimized ? 'true' : 'false';
        item.dataset.name = descriptor.name;
        item.dataset.renderKey = renderKey;

        const children = [];

        if (descriptor.minimized) {
            const minimizedBadge = document.createElement('span');
            minimizedBadge.className = 'minimized-badge';
            minimizedBadge.textContent = 'Minimized';
            children.push(minimizedBadge);
        }

        children.push(this._createSourceThumbnailElement(descriptor));

        const nameSpan = document.createElement('span');
        nameSpan.className = 'source-name';
        nameSpan.title = descriptor.name;
        nameSpan.textContent = descriptor.name;
        children.push(nameSpan);

        item.replaceChildren(...children);
    }

    _syncSourceList(listEl, descriptors, emptyMessage) {
        if (!listEl) return;

        if (descriptors.length === 0) {
            this._renderListMessage(listEl, 'source-empty', emptyMessage);
            return;
        }

        for (const child of Array.from(listEl.children)) {
            if (!child.classList.contains('source-item')) {
                child.remove();
            }
        }

        const existingItems = new Map(
            Array.from(listEl.querySelectorAll('.source-item')).map((item) => [item.dataset.id, item])
        );

        let anchor = listEl.firstElementChild;
        for (const descriptor of descriptors) {
            const item = existingItems.get(descriptor.id) || this._createSourceItemElement();
            this._updateSourceItemElement(item, descriptor);
            if (item !== anchor) {
                listEl.insertBefore(item, anchor);
            }
            anchor = item.nextElementSibling;
            existingItems.delete(descriptor.id);
        }

        for (const staleItem of existingItems.values()) {
            staleItem.remove();
        }
    }

    _createProcessItemElement() {
        const item = document.createElement('label');
        item.className = 'process-item';
        return item;
    }

    _updateProcessItemElement(item, process) {
        const label = resolveProcessLabel(process);
        const normalizedProcessIds = Array.isArray(process.processIds)
            ? process.processIds
                .map((value) => Number(value))
                .filter((value) => Number.isInteger(value) && value > 0)
            : [];
        const renderKey = `${process.pid}|${label}|${normalizedProcessIds.join(',')}`;
        if (item.dataset.renderKey === renderKey) {
            return;
        }

        const existingCheckbox = item.querySelector('input[type="checkbox"]');
        const isChecked = existingCheckbox?.checked || false;

        item.className = 'process-item';
        item.dataset.pid = String(process.pid);
        item.dataset.processIdentity = resolveProcessIdentity(process);
        item.dataset.processIds = normalizedProcessIds.join(',');
        item.dataset.renderKey = renderKey;

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.value = String(process.pid);
        checkbox.dataset.processIds = normalizedProcessIds.join(',');
        checkbox.checked = isChecked;

        const nameSpan = document.createElement('span');
        nameSpan.textContent = label;

        item.replaceChildren(checkbox, nameSpan);
    }

    _syncProcessList(processes) {
        if (!this.monitorProcessList) return;

        if (!Array.isArray(processes) || processes.length === 0) {
            this._renderListMessage(this.monitorProcessList, 'source-empty', 'No audio processes found');
            return;
        }

        for (const child of Array.from(this.monitorProcessList.children)) {
            if (!child.classList.contains('process-item')) {
                child.remove();
            }
        }

        const existingItems = new Map(
            Array.from(this.monitorProcessList.querySelectorAll('.process-item'))
                .map((item) => [item.dataset.processIdentity, item])
        );

        let anchor = this.monitorProcessList.firstElementChild;
        for (const process of processes) {
            const identity = resolveProcessIdentity(process);
            const item = existingItems.get(identity) || this._createProcessItemElement();
            this._updateProcessItemElement(item, process);
            if (item !== anchor) {
                this.monitorProcessList.insertBefore(item, anchor);
            }
            anchor = item.nextElementSibling;
            existingItems.delete(identity);
        }

        for (const staleItem of existingItems.values()) {
            staleItem.remove();
        }
    }

    /**
     * Refresh sources from Electron's desktopCapturer with thumbnails
     */
    async refreshSources(options = {}) {
        if (this.isBrowserWeb()) {
            return this._renderBrowserPickerAction();
        }
        const requestedTypes = this._normalizeSourceTypes(options.types);
        const force = options.force === true;
        const settledGroups = await Promise.allSettled(
            requestedTypes.map((type) => this._loadSourcesForType(type, { force }))
        );

        const firstError = settledGroups.find((result) => result.status === 'rejected');
        if (firstError) {
            const level = isExpectedPreconditionError(firstError.reason) ? 'debug' : 'error';
            this.logger?.client?.[level]?.('[ScreenShareModal] Error loading sources:', firstError.reason);
        }

        if (this.logger) {
            const windows = this._getSourceBucket('window').sources.length;
            const monitors = this._getSourceBucket('screen').sources.length;
            this.logger.client.debug(`[ScreenShareModal] Loaded ${windows} windows, ${monitors} monitors`);
        }

        return settledGroups
            .filter((result) => result.status === 'fulfilled')
            .flatMap((result) => result.value);
    }

    async _loadSourcesForType(type, { force = false, previews = true } = {}) {
        const bucket = this._getSourceBucket(type);
        const listEl = this._getListElementForType(type);
        const generation = this._operationGeneration;

        if (!force && bucket.loadingPromise) {
            return await bucket.loadingPromise;
        }

        if (!force && this._isSourceTypeFresh(type)) {
            this._renderSourcesForType(type, bucket.sources);
            this._setListBusyState(listEl, false);
            return bucket.sources;
        }

        const requestSeq = ++bucket.requestSeq;
        this._showListLoadingState(listEl, this._getLoadingMessageForType(type));

        bucket.loadingPromise = (async () => {
            const enumerate = async () => {
                const result = await this.electronBridge.getDesktopSourcesWithThumbnails({
                    types: [type],
                    thumbnailSize: { width: 0, height: 0 }
                });
                if (result.success !== true) throw Object.assign(new Error(result.error), { code: result.code });
                return result;
            };
            const result = await enumerate().catch((error) => {
                if (!isExpectedPreconditionError(error) || this._destroyed
                    || generation !== this._operationGeneration || requestSeq !== bucket.requestSeq) throw error;
                return enumerate();
            });

            const sources = this._filterSourcesByType(type, result.sources);
            if (this._destroyed || generation !== this._operationGeneration || requestSeq !== bucket.requestSeq) {
                return sources;
            }
            bucket.sources = sources.map((source) => this._withKnownThumbnail(bucket, source));
            bucket.fetchedAt = Date.now();
            this._renderSourcesForType(type, bucket.sources);
            if (previews) {
                void this._loadThumbnailsForType(type);
            }
            return bucket.sources;
        })().catch((error) => {
            if (!this._destroyed && generation === this._operationGeneration && requestSeq === bucket.requestSeq) {
                this._renderListMessage(
                    listEl,
                    'source-error',
                    `Couldn't list your ${type === 'screen' ? 'monitors' : 'windows'}.`
                );
                const retry = document.createElement('button');
                retry.className = 'source-retry-action';
                retry.dataset.sourceType = type;
                retry.textContent = 'Try again';
                listEl?.appendChild(retry);
            }
            throw error;
        }).finally(() => {
            if (requestSeq !== bucket.requestSeq) {
                return;
            }
            bucket.loadingPromise = null;
            this._setListBusyState(listEl, false);
        });

        return await bucket.loadingPromise;
    }

    _withKnownThumbnail(bucket, source) {
        const thumbnail = bucket.thumbnailsById.get(source.id);
        return thumbnail && thumbnail !== source.thumbnail ? { ...source, thumbnail } : source;
    }

    _loadThumbnailsForType(type) {
        const bucket = this._getSourceBucket(type);
        if (bucket.thumbnailPromise) {
            return bucket.thumbnailPromise;
        }
        if (typeof this.electronBridge.getDesktopSourceThumbnails !== 'function') {
            return Promise.resolve();
        }
        const generation = this._operationGeneration;
        bucket.thumbnailPromise = this.electronBridge.getDesktopSourceThumbnails({
            types: [type],
            thumbnailSize: { width: 192, height: 108 }
        }).then((result) => {
            if (result.success !== true) {
                throw Object.assign(new Error(result.error), { code: result.code });
            }
            if (this._destroyed || generation !== this._operationGeneration) {
                return;
            }
            bucket.thumbnailsById = new Map(result.thumbnails.map(({ id, thumbnail }) => [id, thumbnail]));
            bucket.sources = bucket.sources.map((source) => this._withKnownThumbnail(bucket, source));
            this._renderSourcesForType(type, bucket.sources);
        }).catch((error) => {
            const level = isExpectedPreconditionError(error) ? 'debug' : 'warn';
            this.logger?.client?.[level]?.('[ScreenShareModal] Source previews unavailable:', error);
        }).finally(() => {
            bucket.thumbnailPromise = null;
        });
        return bucket.thumbnailPromise;
    }

    /**
     * Render the windows list with thumbnails
     */
    renderWindowsList(windows) {
        if (!this.windowsList) return;

        const windowDescriptors = windows.map((windowSource) => {
            const isWin32Window = windowSource.nativeCaptureBackend === 'win32';
            const name = windowSource.name ? windowSource.name : '';
            const thumbnail = windowSource.thumbnail ? windowSource.thumbnail : '';

            return {
                id: windowSource.id,
                type: 'window',
                handle: windowSource.nativeHandle?.value === undefined || windowSource.nativeHandle?.value === null
                    ? ''
                    : String(windowSource.nativeHandle.value),
                backend: windowSource.nativeCaptureBackend ? windowSource.nativeCaptureBackend : '',
                name,
                thumbnail,
                minimized: isWin32Window && windowSource.isMinimized === true,
                placeholderText: isWin32Window && !thumbnail ? name : ''
            };
        });

        this._syncSourceList(this.windowsList, windowDescriptors, this._getEmptyMessageForType('window'));
    }

    /**
     * Render the monitors list with thumbnails
     */
    renderMonitorsList(monitors) {
        if (!this.monitorsList) return;

        const monitorDescriptors = monitors.map((monitorSource, index) => ({
            id: monitorSource.id,
            type: 'monitor',
            handle: monitorSource.nativeHandle?.value === undefined || monitorSource.nativeHandle?.value === null
                ? ''
                : String(monitorSource.nativeHandle.value),
            backend: monitorSource.nativeCaptureBackend ? monitorSource.nativeCaptureBackend : '',
            hasGeometry: Boolean(monitorSource.nativeHandle?.geometry),
            name: monitorSource.name ? monitorSource.name : `Display ${index + 1}`,
            thumbnail: monitorSource.thumbnail ? monitorSource.thumbnail : '',
            minimized: false,
            placeholderText: ''
        }));

        this._syncSourceList(this.monitorsList, monitorDescriptors, this._getEmptyMessageForType('screen'));
    }

    /**
     * Capture resolution of a freshly enumerated source, or null when the
     * enumeration carried no usable dimensions.
     */
    _getSourceVideoSettings(source) {
        const width = Number(source?.width);
        const height = Number(source?.height);
        if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
            return null;
        }

        return {
            width: Math.round(width),
            height: Math.round(height)
        };
    }


    async loadAudioProcesses() {
        if (!this.monitorProcessList) return;

        // Single-flight: overlapping enumerations (tab switch + audio-mode
        // change) would otherwise commit whichever IPC resolved last.
        if (this._audioProcessLoadPromise) {
            return await this._audioProcessLoadPromise;
        }

        this._showListLoadingState(this.monitorProcessList, 'Loading processes...');

        const generation = this._operationGeneration;
        const requestSeq = ++this._audioProcessRequestSeq;
        this._audioProcessLoadPromise = (async () => {
            try {
                const processes = await this.electronBridge.getAudioProcesses();
                if (this._destroyed || generation !== this._operationGeneration || requestSeq !== this._audioProcessRequestSeq) {
                    return;
                }
                this._renderProcessList(processes);
            } catch (err) {
                this.logger?.client?.warn?.('[ScreenShareModal] Failed to load audio processes:', err);
                if (!this._destroyed && generation === this._operationGeneration && requestSeq === this._audioProcessRequestSeq) {
                    this._renderListMessage(this.monitorProcessList, 'source-error', 'Failed to load processes');
                }
            }
        })().finally(() => {
            if (requestSeq !== this._audioProcessRequestSeq) {
                return;
            }
            this._audioProcessLoadPromise = null;
            this._setListBusyState(this.monitorProcessList, false);
        });

        return await this._audioProcessLoadPromise;
    }

    /**
     * Render process checkboxes for audio capture selection
     */
    _renderProcessList(processes) {
        this._syncProcessList(processes);
    }

    /**
     * Collect selected audio process IDs from the process selector checkboxes
     */
    _collectAudioProcessIds() {
        if (!this.monitorProcessList) return [];
        const ids = new Set();
        const checkboxes = this.monitorProcessList.querySelectorAll('input[type="checkbox"]:checked');
        for (const cb of checkboxes) {
            const rawProcessIds = typeof cb.dataset.processIds === 'string' ? cb.dataset.processIds : '';
            const processIds = rawProcessIds
                .split(',')
                .map((value) => Number(value))
                .filter((value) => Number.isInteger(value) && value > 0);

            for (const pid of processIds) {
                ids.add(pid);
            }
        }
        return Array.from(ids);
    }

    destroy() {
        this._destroyed = true;
        for (const { button, handler } of this._refreshButtons) {
            button?.removeEventListener('click', handler);
        }
        this._refreshButtons = [];
        this._operationGeneration += 1;
        if (this._windowsClickHandler) {
            this.windowsList?.removeEventListener('click', this._windowsClickHandler);
            this._windowsClickHandler = null;
        }
        if (this._monitorsClickHandler) {
            this.monitorsList?.removeEventListener('click', this._monitorsClickHandler);
            this._monitorsClickHandler = null;
        }
        for (const bucket of Object.values(this._sourceBuckets)) {
            bucket.loadingPromise = null;
            bucket.thumbnailPromise = null;
            bucket.thumbnailsById = new Map();
            bucket.sources = [];
            bucket.fetchedAt = 0;
        }
        this._audioProcessLoadPromise = null;
    }

}
