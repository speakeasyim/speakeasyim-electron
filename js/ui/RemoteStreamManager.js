import { claimOwnerFailureReport } from '../client-v2/shared/createOwnerScope.js';

function firstNonZeroNumber(values, fallback = 0) {
    for (const value of values) {
        const numericValue = Number(value);
        if (Number.isFinite(numericValue) && numericValue !== 0) {
            return numericValue;
        }
    }

    return fallback;
}

function resolveAutoExpandProducerId(preference, lastAutoExpandProducerId) {
    if (preference.activeProducerId) {
        return preference.activeProducerId;
    }
    if (lastAutoExpandProducerId) {
        return lastAutoExpandProducerId;
    }
    return null;
}

export class RemoteStreamManager {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('RemoteStreamManager requires a dependencies object');
        }
        const requiredFunctions = [
            'addGlobalEventListener',
            'removeGlobalEventListener',
            'setCreateRemoteStreamElement',
            'getActiveVoiceSession',
            'makeDraggableAndResizable',
            'teardownDraggableAndResizable',
            'openWindow',
            'createCustomEvent',
            'dispatchGlobalEvent',
            'getScreenWatchRenderer',
            'getScreenWatchManager'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`RemoteStreamManager requires function dependency: ${fnName}`);
            }
        }

        this.logger = dependencies.logger;
        this.dragDropManager = dependencies.dragDropManager; // Will be injected when available
        this.addGlobalEventListener = dependencies.addGlobalEventListener;
        this.removeGlobalEventListener = dependencies.removeGlobalEventListener;
        this.setCreateRemoteStreamElement = dependencies.setCreateRemoteStreamElement;
        this.getActiveVoiceSession = dependencies.getActiveVoiceSession;
        this.makeDraggableAndResizable = dependencies.makeDraggableAndResizable;
        this.teardownDraggableAndResizable = dependencies.teardownDraggableAndResizable;
        this.openWindow = dependencies.openWindow;
        this.createCustomEvent = dependencies.createCustomEvent;
        this.dispatchGlobalEvent = dependencies.dispatchGlobalEvent;
        this.getScreenWatchRenderer = dependencies.getScreenWatchRenderer;
        this.getScreenWatchManager = dependencies.getScreenWatchManager;
        if (typeof dependencies.getScreenSharePopoutMenuController !== 'function') {
            throw new Error('RemoteStreamManager requires function dependency: getScreenSharePopoutMenuController');
        }
        this.getScreenSharePopoutMenuController = dependencies.getScreenSharePopoutMenuController;
        
        // Stream positioning state
        this.lastStreamPosition = { top: 10, left: 10 };
        this.STREAM_OFFSET = 30; // For cascading new windows
        this.popOutWindows = new Map(); // Track detached windows keyed by stream
        this._retired = false;
        this.rootWindow = dependencies.rootWindow || globalThis;
        this.tempIdCounter = 0;
        this.remoteGridElement = null;
        this.streamWrappersByKey = new Map();
        this.streamWrappersByProducerId = new Map();
        this.highestZIndexByDocument = new WeakMap();
        this._autoExpandedStreamKey = null;
        this._manualLayoutOverrideActive = false;
        this._manualLayoutStreamKey = null;
        this._lastAutoExpandProducerId = null;
        this._gridObserver = new this.rootWindow.ResizeObserver(() => this._fitStreamsToGrid());
        this._onScreenShareAutoExpandPreference = this._handleScreenShareAutoExpandPreference.bind(this);
        this._onManualLayoutOverride = this._handleManualLayoutOverride.bind(this);
        this._onPagehide = this._retire.bind(this);
        this.addGlobalEventListener('screenShareAutoExpandPreference', this._onScreenShareAutoExpandPreference);
        this.addGlobalEventListener('remoteStreamLayoutManualOverride', this._onManualLayoutOverride);
        this.addGlobalEventListener('pagehide', this._onPagehide);
        
        this.registerStreamElementFactory();
    }

    registerStreamElementFactory() {
        this.setCreateRemoteStreamElement((label, producerId) => {
            return this.createRemoteStreamElement(label, producerId);
        });
    }

    _getRemoteGrid() {
        if (this.remoteGridElement?.isConnected) {
            return this.remoteGridElement;
        }

        this._gridObserver.disconnect();
        this.remoteGridElement = document.getElementById('remoteGrid');
        if (this.remoteGridElement && !this._retired) this._gridObserver.observe(this.remoteGridElement);
        return this.remoteGridElement;
    }

    _registerWrapper(wrapper) {
        if (!wrapper) {
            return;
        }

        const streamKey = wrapper.dataset.streamKey || wrapper.dataset.producerId;
        if (streamKey) {
            this.streamWrappersByKey.set(streamKey, wrapper);
        }

        const producerId = wrapper.dataset.producerId;
        if (producerId) {
            this.streamWrappersByProducerId.set(producerId, wrapper);
        }

        const doc = wrapper.ownerDocument || document;
        const currentHighest = this.highestZIndexByDocument.get(doc);
        const wrapperZIndex = parseFloat(wrapper.style.zIndex) || 0;
        if (!Number.isFinite(currentHighest) || wrapperZIndex > currentHighest) {
            this.highestZIndexByDocument.set(doc, wrapperZIndex);
        }
    }

    _unregisterWrapper(wrapper) {
        if (!wrapper) {
            return;
        }

        const streamKey = wrapper.dataset.streamKey || wrapper.dataset.producerId;
        if (streamKey && this.streamWrappersByKey.get(streamKey) === wrapper) {
            this.streamWrappersByKey.delete(streamKey);
        }

        const producerId = wrapper.dataset.producerId;
        if (producerId && this.streamWrappersByProducerId.get(producerId) === wrapper) {
            this.streamWrappersByProducerId.delete(producerId);
        }
    }

    _getWrapperByStreamKey(streamKey) {
        if (!streamKey) {
            return null;
        }
        return this.streamWrappersByKey.get(streamKey) || null;
    }

    _getWrapperByProducerId(producerId) {
        if (!producerId) {
            return null;
        }
        return this.streamWrappersByProducerId.get(producerId) || null;
    }

    _getAllWrappers() {
        return Array.from(this.streamWrappersByKey.values());
    }

    _getVisibleEmbeddedWrappers(excludedWrapper = null) {
        return this._getAllWrappers().filter((wrapper) => (
            wrapper &&
            wrapper !== excludedWrapper &&
            wrapper.isConnected &&
            wrapper.dataset.popout !== 'true'
        ));
    }

    _getNextZIndex(doc = document, wrapper = null) {
        let highestZIndex = this.highestZIndexByDocument.get(doc);
        if (!Number.isFinite(highestZIndex)) {
            highestZIndex = this.getHighestZIndex(doc);
        }

        const wrapperZIndex = parseFloat(wrapper?.style?.zIndex) || 0;
        const nextZIndex = Math.max(highestZIndex, wrapperZIndex) + 1;
        this.highestZIndexByDocument.set(doc, nextZIndex);
        return nextZIndex;
    }

    _applyDragAndResize(wrapper) {
        if (this.dragDropManager) {
            this.dragDropManager.makeDraggableAndResizable(wrapper);
            return;
        }
        this.makeDraggableAndResizable(wrapper);
    }

    _teardownDragAndResize(wrapper) {
        if (this.dragDropManager?.teardownDraggable) {
            this.dragDropManager.teardownDraggable(wrapper);
            return;
        }
        this.teardownDraggableAndResizable(wrapper);
    }

    _getScreenWatchRenderer() {
        return this.getScreenWatchRenderer();
    }

    _getScreenWatchManager() {
        return this.getScreenWatchManager();
    }

    _refreshAfterReparent(wrapper, reason) {
        const producerId = wrapper?.dataset?.producerId;
        if (!producerId) {
            return;
        }

        const renderer = this._getScreenWatchRenderer();
        const presentation = renderer && typeof renderer.reattach === 'function' ? renderer.reattach(producerId, reason) : false;
        if (presentation !== false) {
            Promise.resolve(presentation).catch((error) => {
                this.logger?.client?.warn?.('[RemoteStreamManager] Failed to refresh screen watch media after reparent', {
                    producerId,
                    reason,
                    error: error?.message || error
                });
            });
            return;
        }
        void this.getActiveVoiceSession()?.videoConsumer?.reattachWebcamPresentation(producerId);
    }

    generateTempId() {
        this.tempIdCounter += 1;
        return `remote-stream-${Date.now()}-${this.tempIdCounter}`;
    }

    getStreamKey(wrapper, producerId) {
        if (producerId) {
            return producerId;
        }

        if (!wrapper.dataset.streamKey) {
            wrapper.dataset.streamKey = this.generateTempId();
        }

        return wrapper.dataset.streamKey;
    }

    getNextStreamPosition(container, width = 320, height = 180, excludedWrapper = null) {
        const containerWidth = Math.max(0, firstNonZeroNumber([
            container?.clientWidth,
            container?.getBoundingClientRect?.().width
        ]));
        const containerHeight = Math.max(0, firstNonZeroNumber([
            container?.clientHeight,
            container?.getBoundingClientRect?.().height
        ]));
        const padding = 12;
        const maxLeft = Math.max(padding, containerWidth - width - padding);
        const maxTop = Math.max(padding, containerHeight - height - padding);
        const step = 24;
        const occupiedRects = this._getVisibleEmbeddedWrappers(excludedWrapper).map((wrapper) => this._getWrapperBounds(wrapper));
        const overlapsExistingStream = (candidateLeft, candidateTop) => occupiedRects.some((rect) => (
            rect &&
            candidateLeft < rect.left + rect.width &&
            candidateLeft + width > rect.left &&
            candidateTop < rect.top + rect.height &&
            candidateTop + height > rect.top
        ));

        for (let top = padding; top <= maxTop; top += step) {
            for (let left = maxLeft; left >= padding; left -= step) {
                if (!overlapsExistingStream(left, top)) {
                    this.lastStreamPosition = { top, left };
                    return this.lastStreamPosition;
                }
            }
        }

        const cascadeIndex = this._getVisibleEmbeddedWrappers(excludedWrapper).length;
        const fallbackLeft = Math.max(padding, maxLeft - (cascadeIndex * this.STREAM_OFFSET));
        const fallbackTop = Math.min(maxTop, padding + (cascadeIndex * this.STREAM_OFFSET));
        this.lastStreamPosition = { top: fallbackTop, left: fallbackLeft };
        return this.lastStreamPosition;
    }

    _getWrapperBounds(wrapper) {
        if (!wrapper) {
            return null;
        }

        const width = firstNonZeroNumber([Number.parseFloat(wrapper.style.width), wrapper.offsetWidth]);
        const height = firstNonZeroNumber([Number.parseFloat(wrapper.style.height), wrapper.offsetHeight]);
        const left = firstNonZeroNumber([Number.parseFloat(wrapper.style.left), wrapper.offsetLeft]);
        const top = firstNonZeroNumber([Number.parseFloat(wrapper.style.top), wrapper.offsetTop]);

        return {
            left,
            top,
            width,
            height
        };
    }

    _setWrapperBounds(wrapper, bounds) {
        if (!wrapper) {
            return;
        }

        wrapper.classList.add('remote-item-floating');
        wrapper.style.setProperty('position', 'absolute', 'important');
        wrapper.style.setProperty('left', `${Math.round(bounds.left)}px`, 'important');
        wrapper.style.setProperty('top', `${Math.round(bounds.top)}px`, 'important');
        wrapper.style.setProperty('width', `${Math.round(bounds.width)}px`, 'important');
        wrapper.style.setProperty('height', `${Math.round(bounds.height)}px`, 'important');
        wrapper.style.setProperty('z-index', String(bounds.zIndex), 'important');
    }

    getHighestZIndex(doc = document) {
        return Math.max(
            0,
            ...Array.from(doc.querySelectorAll('.remote-item'))
                .map(el => parseFloat(el.style.zIndex) || 0)
        );
    }

    _getDefaultStreamSize(container) {
        const containerWidth = Math.max(320, container?.clientWidth || 960);
        const width = Math.min(360, Math.max(280, Math.round(containerWidth * 0.32)));
        return {
            width,
            height: Math.round((width * 9) / 16)
        };
    }

    _positionNewWrapper(wrapper) {
        const container = wrapper?.parentElement || this._getRemoteGrid();
        if (!wrapper || !container) {
            return;
        }

        const otherWrappers = this._getVisibleEmbeddedWrappers(wrapper);
        if (otherWrappers.length === 0) {
            this._autoExpandWrapper(wrapper);
            return;
        }

        const defaultSize = this._getDefaultStreamSize(container);
        const position = this.getNextStreamPosition(container, defaultSize.width, defaultSize.height, wrapper);
        this._setWrapperBounds(wrapper, {
            left: position.left,
            top: position.top,
            width: defaultSize.width,
            height: defaultSize.height,
            zIndex: this._getNextZIndex(wrapper.ownerDocument || document, wrapper)
        });
        wrapper.classList.remove('remote-item-auto-expanded');
        wrapper.classList.remove('remote-item-manual-layout');
        delete wrapper.dataset.autoExpanded;
        delete wrapper.dataset.manualLayout;
    }

    createRemoteStreamElement(label, producerId) {
        const wrapper = document.createElement('div');
        wrapper.className = 'remote-item';
        const streamKey = this.getStreamKey(wrapper, producerId);
        wrapper.dataset.producerId = producerId || streamKey;
        wrapper.dataset.streamKey = streamKey;
        this._registerWrapper(wrapper);

        // Preserve original remove to ensure we clean up pop-out windows first
        const originalRemove = wrapper.remove.bind(wrapper);
        wrapper.remove = (...args) => {
            if (this._autoExpandedStreamKey === streamKey) {
                this._clearAutoExpandedStream();
            }
            if (this._manualLayoutStreamKey === streamKey) {
                this._clearManualFloatingLayout();
            }
            this.closePopOutWindow(streamKey);
            const result = originalRemove(...args);
            this._unregisterWrapper(wrapper);
            this._updateGridClass();
            return result;
        };

        // Create close button
        const closeBtn = document.createElement('button');
        closeBtn.textContent = '✕';
        closeBtn.className = 'close-button';
        closeBtn.title = 'Close Stream';
        closeBtn.onclick = () => {
            if (this._manualLayoutStreamKey === streamKey) {
                this._clearManualFloatingLayout();
            }
            this.closePopOutWindow(streamKey);

            const screenWatchManager = this._getScreenWatchManager();
            if (screenWatchManager?.isWatching?.(producerId)) {
                void screenWatchManager.stopWatchingScreenShare(producerId).catch((error) => {
                    if (claimOwnerFailureReport(error)) this.logger?.client?.error?.('Error stopping watched screen share:', error);
                });
                return;
            }


            const videoConsumer = this.getActiveVoiceSession()?.videoConsumer;
            if (videoConsumer?.closeWebcamConsumerByProducerId) {
                videoConsumer.closeWebcamConsumerByProducerId(producerId).catch((error) => {
                    this.logger?.client?.warn('Error closing remote webcam consumer:', error);
                });
            }

            const ev = this.createCustomEvent('unsubscribe-share', { detail: { producerId } });
            this.dispatchGlobalEvent(ev);
            originalRemove();
            this._unregisterWrapper(wrapper);
            this._updateGridClass();
        };

        // Create snap-to-grid button. The action is global even though it lives on each tile.
        const snapGridBtn = document.createElement('button');
        snapGridBtn.textContent = 'Grid';
        snapGridBtn.className = 'snap-grid-button';
        snapGridBtn.title = 'Snap all streams to grid';
        snapGridBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            this.snapToGrid();
        });

        // Create pop-out button
        const popOutBtn = document.createElement('button');
        popOutBtn.textContent = 'Pop';
        popOutBtn.className = 'popout-button';
        popOutBtn.title = 'Pop out stream';
        popOutBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            this.handlePopOutToggle({
                streamKey,
                wrapper,
                label,
                producerId,
                toggleBtn: popOutBtn
            });
        });

        wrapper.appendChild(snapGridBtn);
        wrapper.appendChild(popOutBtn);
        wrapper.appendChild(closeBtn);

        // Create stream info
        const info = document.createElement('div');
        info.className = 'stream-info';
        info.textContent = label || 'Remote Stream';
        wrapper.appendChild(info);

        // Create video element (no controls - live streams can't be paused)
        const video = document.createElement('video');
        video.autoplay = true;
        video.playsInline = true;
        video.controls = false;
        wrapper.appendChild(video);

        // Add to container
        const container = this._getRemoteGrid();
        if (!container) {
            this.logger?.client.error('[RemoteStreamManager] remoteGrid container not found');
            return video;
        }

        container.appendChild(wrapper);
        this._positionNewWrapper(wrapper);
        this._applyDragAndResize(wrapper);
        this._updateGridClass();

        if (this.logger) {
            this.logger.client.debug('[RemoteStreamManager] Created remote stream element:', { producerId });
        }

        return video; // Return the video element for the caller
    }

    handlePopOutToggle({ streamKey, wrapper, label, producerId, toggleBtn }) {
        wrapper.querySelector('.popout-limit-notice')?.remove();
        if (this._retired) return;
        const state = this.popOutWindows.get(streamKey);
        if (state) {
            this.restoreStream(streamKey);
            return;
        }

        this.openPopOutWindow({
            streamKey,
            wrapper,
            label,
            producerId,
            toggleBtn
        });
    }

    _showPopOutLimitNotice(wrapper) {
        wrapper.querySelector('.popout-limit-notice')?.remove();
        const notice = wrapper.ownerDocument.createElement('div');
        notice.className = 'popout-limit-notice';
        notice.style.cssText = 'position: absolute; bottom: 12px; left: 12px; right: 12px; padding: 10px; background: #202124; color: #fff; z-index: 10;';
        notice.setAttribute('role', 'status');
        notice.textContent = 'Too many streams are popped out. Dock one to pop this one out.';
        wrapper.appendChild(notice);
    }

    openPopOutWindow({ streamKey, wrapper, label, producerId, toggleBtn }) {
        if (this._retired) return;
        if (this.popOutWindows.has(streamKey)) {
            const existing = this.popOutWindows.get(streamKey);
            if (existing.retiring) {
                this._reconcilePopOutClosure(streamKey, existing);
                if (this.popOutWindows.has(streamKey)) return;
            } else {
                try {
                    existing?.windowRef?.focus();
                } catch (_) { /* ignore */ }
                return;
            }
        }

        const parent = wrapper.parentElement;
        if (!parent) {
            this.logger?.client.warn('[RemoteStreamManager] Cannot pop out stream without parent container', { streamKey });
            return;
        }

        // Acquire the child window before mutating any tile state, so a failed
        // acquisition leaves the embedded tile completely untouched.
        let popWindow = null;
        try {
            popWindow = this.openWindow('about:blank', '_blank', 'width=900,height=600,menubar=no,toolbar=no,location=no,resizable=yes');
        } catch (error) {
            this.logger?.client.error('[RemoteStreamManager] Failed to open pop-out window', { streamKey, error });
            return;
        }

        if (!popWindow) {
            this.logger?.client.debug('[RemoteStreamManager] Pop-out refused by the open pop-out limit', { streamKey });
            this._showPopOutLimitNotice(wrapper);
            return;
        }

        this._markManualLayoutOverride(streamKey, 'popout');

        const placeholder = document.createElement('div');
        placeholder.className = 'remote-popout-placeholder';
        placeholder.dataset.streamKey = streamKey;
        placeholder.style.display = 'none';
        parent.insertBefore(placeholder, wrapper.nextSibling);

        const originalStyle = wrapper.getAttribute('style') || '';

        this._teardownDragAndResize(wrapper);

        wrapper.classList.add('remote-item-popout');
        wrapper.dataset.popout = 'true';
        wrapper.style.position = 'relative';
        wrapper.style.left = '0';
        wrapper.style.top = '0';
        wrapper.style.width = '100%';
        wrapper.style.height = '100%';
        wrapper.style.margin = '0';
        wrapper.style.zIndex = '1';

        // Prepare the pop-out document
        const popDoc = popWindow.document;
        popDoc.open();
        popDoc.write('<!DOCTYPE html><html><head><meta charset="utf-8"></head><body></body></html>');
        popDoc.close();
        popDoc.title = label || 'Remote Stream';
        this.applyPopoutStyles(popDoc);

        popDoc.body.appendChild(wrapper);
        this._refreshAfterReparent(wrapper, 'popout');

        // Delegate right-click screen-share menus to the popout menu controller.
        popDoc.addEventListener('contextmenu', (e) => {
            const popoutMenuController = this.getScreenSharePopoutMenuController?.() || null;
            if (!popoutMenuController?.showScreenShareContextMenuInDocument) {
                return;
            }

            const screenShareElement = e.target.closest('.remote-item[data-producer-id]');
            if (!screenShareElement) {
                popoutMenuController.dismissScreenShareContextMenuInDocument?.(popDoc);
                return;
            }

            e.preventDefault();
            popoutMenuController.showScreenShareContextMenuInDocument({
                doc: popDoc,
                clientX: e.clientX,
                clientY: e.clientY,
                producerId
            });
        });

        const handleBeforeUnload = () => {
            this.restoreStream(streamKey);
        };
        popWindow.addEventListener('beforeunload', handleBeforeUnload);

        toggleBtn.textContent = 'Dock';
        toggleBtn.title = 'Return stream to app';
        toggleBtn.dataset.state = 'popped';

        this.popOutWindows.set(streamKey, {
            streamKey,
            windowRef: popWindow,
            wrapper,
            placeholder,
            originalStyle,
            toggleBtn,
            handleBeforeUnload,
            producerId,
            label
        });

        // Update grid class since a stream left the grid
        this._updateGridClass();

        try {
            popWindow.focus();
        } catch (_) { /* ignore focus errors */ }

        if (this.logger) {
            this.logger.client.debug('[RemoteStreamManager] Popped out remote stream window', { streamKey, producerId });
        }
    }

    applyPopoutStyles(popDoc) {
        if (!popDoc) return;
        const rootStyle = getComputedStyle(document.documentElement);
        const getVar = (name, fallback) => rootStyle.getPropertyValue(name).trim() || fallback;
        const theme = {
            videoBg: getVar('--video-bg', '#000000'),
            fieldsetBg: getVar('--fieldset-bg', '#1e1e2e'),
            inputBg: getVar('--input-bg', '#1a1a2e'),
            textColor: getVar('--text-color', '#ffffff'),
            borderColor: getVar('--border-color', 'rgba(255,255,255,0.22)'),
            primaryColor: getVar('--primary-color', '#7289da'),
            primaryHover: getVar('--primary-hover', '#5b6abf')
        };
        const style = popDoc.createElement('style');
        style.textContent = `
            :root { color-scheme: dark; }
            body {
                margin: 0;
                background-color: ${theme.videoBg};
                display: flex;
                height: 100vh;
                justify-content: stretch;
                align-items: stretch;
                overflow: hidden;
                font-family: "Segoe UI", sans-serif;
            }
            .remote-item {
                position: relative !important;
                flex: 1 1 auto;
                width: 100% !important;
                height: 100% !important;
                border: none !important;
                background: ${theme.videoBg} !important;
            }
            .remote-item video {
                width: 100%;
                height: 100%;
                background: ${theme.videoBg};
                object-fit: contain;
            }
            .remote-item .stream-info {
                position: absolute;
                top: 8px;
                left: 12px;
                background: color-mix(in srgb, ${theme.videoBg} 78%, transparent);
                padding: 4px 8px;
                border-radius: 4px;
                font-size: 0.85em;
                color: ${theme.textColor};
                z-index: 2;
            }
            .remote-item .close-button,
            .remote-item .popout-button,
            .remote-item .snap-grid-button {
                position: absolute;
                top: 8px;
                background: color-mix(in srgb, ${theme.fieldsetBg} 88%, transparent);
                color: ${theme.textColor};
                border: 1px solid ${theme.borderColor};
                border-radius: 4px;
                height: 28px;
                font-size: 12px;
                line-height: 12px;
                padding: 0 10px;
                cursor: pointer;
                z-index: 3;
            }
            .remote-item .close-button {
                right: 8px;
                width: 28px;
            }
            .remote-item .popout-button {
                right: 44px;
            }
            .remote-item .snap-grid-button {
                right: 96px;
            }
            .remote-item .close-button:hover,
            .remote-item .popout-button:hover,
            .remote-item .snap-grid-button:hover {
                background: color-mix(in srgb, ${theme.primaryColor} 18%, ${theme.fieldsetBg});
                border-color: ${theme.primaryHover};
            }
            #popout-context-menu {
                position: fixed;
                background: color-mix(in srgb, ${theme.fieldsetBg} 92%, transparent);
                border: 1px solid ${theme.borderColor};
                border-radius: 6px;
                padding: 8px 12px;
                min-width: 220px;
                display: flex;
                flex-direction: column;
                gap: 10px;
                z-index: 9999;
                backdrop-filter: blur(6px);
            }
            .popout-context-header {
                color: ${theme.textColor};
                font-size: 13px;
                font-weight: 600;
            }
            .popout-context-row {
                display: flex;
                align-items: center;
                gap: 8px;
            }
            .popout-context-label {
                color: ${theme.textColor};
                font-size: 12px;
                min-width: 52px;
            }
            .popout-context-value {
                color: ${theme.textColor};
                font-size: 12px;
                min-width: 42px;
                text-align: right;
            }
            .popout-vol-slider {
                flex: 1 1 auto;
                cursor: pointer;
                accent-color: ${theme.primaryColor};
            }
            .popout-context-separator {
                height: 1px;
                background: ${theme.borderColor};
            }
            .popout-context-select {
                flex: 1 1 auto;
                min-width: 0;
                height: 28px;
                border-radius: 4px;
                border: 1px solid ${theme.borderColor};
                background: ${theme.inputBg};
                color: ${theme.textColor};
                padding: 0 8px;
            }
        `;
        popDoc.head.appendChild(style);
    }

    restoreStream(streamKey) {
        this._retirePopOutWindow(streamKey, { dock: true });
    }

    _reconcilePopOutClosure(streamKey, state) {
        if (state.windowRef.closed && this.popOutWindows.get(streamKey) === state) {
            state.closeDisposition = 'closed';
            this.popOutWindows.delete(streamKey);
        }
    }

    _retirePopOutWindow(streamKey, { dock = false } = {}) {
        const state = this.popOutWindows.get(streamKey);
        if (!state) return;
        if (state.retiring) {
            this._requestPopOutClosure(streamKey, state);
            return;
        }
        state.retiring = true;
        state.closeDisposition = 'pending-close';

        const { windowRef, wrapper, placeholder, originalStyle, toggleBtn, handleBeforeUnload } = state;
        try {
            windowRef.removeEventListener('beforeunload', handleBeforeUnload);
        } catch (error) {
            state.retirementError = error;
            this.logger?.client.error('[RemoteStreamManager] Failed removing pop-out unload listener', { streamKey, error });
        }

        try {
            if (dock) {
                if (placeholder?.isConnected) {
                    placeholder.replaceWith(wrapper);
                } else {
                    const fallbackContainer = this._getRemoteGrid();
                    fallbackContainer?.appendChild(wrapper);
                }
                if (!this._retired) this._refreshAfterReparent(wrapper, 'restore');

                if (originalStyle) {
                    wrapper.setAttribute('style', originalStyle);
                } else {
                    wrapper.removeAttribute('style');
                }

                wrapper.classList.remove('remote-item-popout');
                delete wrapper.dataset.popout;
                if (!this._retired) this._applyDragAndResize(wrapper);
                if (!this._retired && (!wrapper.style.width || !wrapper.style.height)) {
                    this._positionNewWrapper(wrapper);
                }
            } else if (placeholder?.isConnected) {
                placeholder.remove();
            }

            if (toggleBtn) {
                toggleBtn.textContent = 'Pop';
                toggleBtn.title = 'Pop out stream';
                delete toggleBtn.dataset.state;
            }

            if (!this._retired) {
                if (dock) this.snapToGrid();
                this._updateGridClass();
            }
        } catch (error) {
            state.retirementError = error;
            this.logger?.client.error('[RemoteStreamManager] Failed restoring pop-out wrapper', { streamKey, error });
        }
        this._requestPopOutClosure(streamKey, state);
    }

    _requestPopOutClosure(streamKey, state) {
        const { windowRef } = state;
        try {
            if (!state.closeRequested && !windowRef.closed) {
                state.closeRequested = true;
                windowRef.close();
            }
        } catch (error) {
            state.closeDisposition = 'failed-close';
            state.closeError = error;
            this.logger?.client.error('[RemoteStreamManager] Failed closing pop-out window', { streamKey, error });
        }
        this._reconcilePopOutClosure(streamKey, state);
    }

    closePopOutWindow(streamKey) {
        this._retirePopOutWindow(streamKey);
    }

    _updateGridClass() {
        const container = this._getRemoteGrid();
        if (!container) return;

        const count = this._getVisibleEmbeddedWrappers().length;
        const emptyState = document.getElementById('remoteStreamsEmpty');
        if (emptyState) {
            emptyState.style.display = count === 0 ? '' : 'none';
        }
    }

    _handleScreenShareAutoExpandPreference(event) {
        const preference = event?.detail || {};
        if (!preference.featureEnabled) {
            this._manualLayoutOverrideActive = false;
            this._manualLayoutStreamKey = null;
            this._lastAutoExpandProducerId = null;
            this._clearManualFloatingLayout();
            this._clearAutoExpandedStream();
            return;
        }

        if (!preference.shouldAutoExpand) {
            this._lastAutoExpandProducerId = resolveAutoExpandProducerId(preference, this._lastAutoExpandProducerId);
            return;
        }

        if (
            preference.activeProducerId &&
            this._lastAutoExpandProducerId &&
            preference.activeProducerId !== this._lastAutoExpandProducerId
        ) {
            this._manualLayoutOverrideActive = false;
        }

        this._lastAutoExpandProducerId = preference.activeProducerId || null;

        if (this._manualLayoutOverrideActive) {
            this._clearAutoExpandedStream();
            return;
        }

        const wrapper = this._findTargetWrapper(preference);
        if (!wrapper) {
            return;
        }

        this._autoExpandWrapper(wrapper);
    }

    _handleManualLayoutOverride(event) {
        const streamKey = event?.detail?.streamKey || null;
        const preserveAutoExpanded = Boolean(streamKey && this._autoExpandedStreamKey === streamKey);
        this._markManualLayoutOverride(
            streamKey,
            event?.detail?.source || 'manual-layout',
            { preserveAutoExpanded }
        );
    }

    _markManualLayoutOverride(streamKey = null, source = 'manual-layout', options = {}) {
        this._manualLayoutOverrideActive = true;
        if (streamKey) {
            this._manualLayoutStreamKey = streamKey;
        }
        if (this.logger?.client?.debug) {
            this.logger.client.debug('[RemoteStreamManager] Manual layout override detected', { streamKey, source });
        }
        if (options?.preserveAutoExpanded) {
            this._preserveAutoExpandedAsManualLayout(streamKey);
            return;
        }

        this._clearAutoExpandedStream();
    }

    _findTargetWrapper(preference) {
        const wrappers = this._getAllWrappers();
        if (!wrappers.length) {
            return null;
        }

        if (preference.activeProducerId) {
            const byProducerId = this._getWrapperByProducerId(preference.activeProducerId);
            if (byProducerId) {
                return byProducerId;
            }
        }

        if (preference.activeRoomId) {
            const byRoomId = wrappers.find((wrapper) => wrapper.dataset.ghostRoom === preference.activeRoomId);
            if (byRoomId) {
                return byRoomId;
            }
        }

        return null;
    }

    _autoExpandWrapper(wrapper) {
        if (!wrapper || !wrapper.isConnected) {
            return;
        }

        const streamKey = wrapper.dataset.streamKey || wrapper.dataset.producerId;
        if (!streamKey) {
            return;
        }

        if (wrapper.dataset.popout === 'true') {
            this._markManualLayoutOverride(streamKey, 'popout-state');
            return;
        }

        if (this._autoExpandedStreamKey && this._autoExpandedStreamKey !== streamKey) {
            this._clearAutoExpandedStream();
        }

        if (!wrapper.dataset.autoExpandOriginalStyle) {
            wrapper.dataset.autoExpandOriginalStyle = wrapper.getAttribute('style') || '';
        }

        wrapper.classList.add('remote-item-floating');
        wrapper.classList.add('remote-item-auto-expanded');
        wrapper.classList.remove('remote-item-manual-layout');
        wrapper.dataset.autoExpanded = 'true';
        delete wrapper.dataset.manualLayout;
        for (const property of ['left', 'top', 'width', 'height']) {
            wrapper.style.removeProperty(property);
        }
        wrapper.style.setProperty('z-index', String(this._getNextZIndex(wrapper.ownerDocument || document, wrapper)), 'important');

        this._autoExpandedStreamKey = streamKey;
    }

    _clearAutoExpandedStream() {
        if (!this._autoExpandedStreamKey) {
            return;
        }

        const wrapper = this._getWrapperByStreamKey(this._autoExpandedStreamKey);

        this._autoExpandedStreamKey = null;
        if (!wrapper) {
            return;
        }

        const originalStyle = wrapper.dataset.autoExpandOriginalStyle;
        if (originalStyle) {
            wrapper.setAttribute('style', originalStyle);
        } else {
            wrapper.removeAttribute('style');
        }

        wrapper.classList.remove('remote-item-floating');
        wrapper.classList.remove('remote-item-auto-expanded');
        delete wrapper.dataset.autoExpanded;
        delete wrapper.dataset.autoExpandOriginalStyle;
        delete wrapper.dataset.manualLayout;
    }

    _preserveAutoExpandedAsManualLayout(streamKey) {
        if (!streamKey || this._autoExpandedStreamKey !== streamKey) {
            return;
        }

        const wrapper = this._getWrapperByStreamKey(streamKey);
        this._autoExpandedStreamKey = null;
        if (!wrapper) {
            return;
        }

        const bounds = this._getWrapperBounds(wrapper);
        wrapper.classList.add('remote-item-floating');
        wrapper.classList.remove('remote-item-auto-expanded');
        wrapper.classList.add('remote-item-manual-layout');
        delete wrapper.dataset.autoExpanded;
        wrapper.dataset.manualLayout = 'true';
        this._setWrapperBounds(wrapper, {
            left: bounds.left,
            top: bounds.top,
            width: bounds.width,
            height: bounds.height,
            zIndex: this._getNextZIndex(wrapper.ownerDocument || document, wrapper)
        });
        delete wrapper.dataset.autoExpandOriginalStyle;
    }

    _clearManualFloatingLayout() {
        if (!this._manualLayoutStreamKey) {
            return;
        }

        const wrapper = this._getWrapperByStreamKey(this._manualLayoutStreamKey);
        this._manualLayoutStreamKey = null;
        if (!wrapper) {
            return;
        }

        wrapper.classList.remove('remote-item-floating');
        wrapper.classList.remove('remote-item-manual-layout');
        delete wrapper.dataset.manualLayout;
        wrapper.removeAttribute('style');
    }

    snapToGrid() {
        const container = this._getRemoteGrid();
        const wrappers = this._getVisibleEmbeddedWrappers();
        if (!container || wrappers.length === 0) {
            return;
        }

        this._manualLayoutOverrideActive = wrappers.length > 1;
        this._manualLayoutStreamKey = null;
        this._clearAutoExpandedStream();

        if (wrappers.length === 1) {
            this._manualLayoutOverrideActive = false;
            this._autoExpandWrapper(wrappers[0]);
            return;
        }

        const gap = 12;
        const padding = 12;
        const usableWidth = container.clientWidth - padding * 2;
        const usableHeight = container.clientHeight - padding * 2;
        if (usableWidth <= 0 || usableHeight <= 0) return;
        const maxColumns = Math.max(1, Math.floor((usableWidth + gap) / (180 + gap)));
        const columns = Math.min(maxColumns, Math.ceil(Math.sqrt(wrappers.length)));
        const rows = Math.ceil(wrappers.length / columns);
        const tileWidth = Math.floor((usableWidth - ((columns - 1) * gap)) / columns);
        const tileHeight = Math.max(100, Math.floor((usableHeight - ((rows - 1) * gap)) / rows));

        wrappers.forEach((wrapper, index) => {
            const column = index % columns;
            const row = Math.floor(index / columns);
            wrapper.classList.add('remote-item-floating');
            wrapper.classList.remove('remote-item-auto-expanded');
            wrapper.classList.add('remote-item-manual-layout');
            delete wrapper.dataset.autoExpanded;
            wrapper.dataset.manualLayout = 'true';
            this._setWrapperBounds(wrapper, {
                left: padding + (column * (tileWidth + gap)),
                top: padding + (row * (tileHeight + gap)),
                width: tileWidth,
                height: tileHeight,
                zIndex: this._getNextZIndex(wrapper.ownerDocument || document, wrapper)
            });
        });
    }

    refreshEmbeddedLayout(reason = 'remote-streams-visible') {
        const container = this._getRemoteGrid();
        const wrappers = this._getVisibleEmbeddedWrappers();
        this._updateGridClass();

        if (!container || wrappers.length === 0) {
            return {
                reason,
                refreshed: false,
                wrapperCount: wrappers.length,
                containerWidth: Number(container?.clientWidth || 0),
                containerHeight: Number(container?.clientHeight || 0)
            };
        }

        const containerWidth = Number(container.clientWidth || 0);
        const containerHeight = Number(container.clientHeight || 0);
        if (containerWidth <= 0 || containerHeight <= 0) {
            return {
                reason,
                refreshed: false,
                wrapperCount: wrappers.length,
                containerWidth,
                containerHeight
            };
        }

        const hasCollapsedWrapper = wrappers.some((wrapper) => {
            const rect = wrapper.getBoundingClientRect();
            return rect.width <= 0 || rect.height <= 0;
        });

        if (wrappers.length === 1) {
            this._manualLayoutOverrideActive = false;
            this._manualLayoutStreamKey = null;
            this._autoExpandWrapper(wrappers[0]);
            return {
                reason,
                refreshed: true,
                mode: 'single-auto-expand',
                wrapperCount: wrappers.length,
                containerWidth,
                containerHeight,
                hadCollapsedWrapper: hasCollapsedWrapper
            };
        }

        if (!this._manualLayoutOverrideActive || hasCollapsedWrapper) {
            this.snapToGrid();
            return {
                reason,
                refreshed: true,
                mode: 'grid',
                wrapperCount: wrappers.length,
                containerWidth,
                containerHeight,
                hadCollapsedWrapper: hasCollapsedWrapper
            };
        }

        return {
            reason,
            refreshed: false,
            mode: 'manual-layout-preserved',
            wrapperCount: wrappers.length,
            containerWidth,
            containerHeight,
            hadCollapsedWrapper: hasCollapsedWrapper
        };
    }

    _fitStreamsToGrid() {
        const grid = this.remoteGridElement;
        if (this._retired || !grid?.clientWidth || !grid.clientHeight) return;

        const wrappers = this._getVisibleEmbeddedWrappers();
        if (wrappers.length > 1 && this._manualLayoutOverrideActive && !this._manualLayoutStreamKey) {
            this.snapToGrid();
            return;
        }

        const floating = wrappers.filter(wrapper => wrapper.dataset.autoExpanded !== 'true');
        const bounds = floating.map(wrapper => this._getWrapperBounds(wrapper));
        const width = Math.max(grid.clientWidth, ...bounds.map(tile => tile.left + tile.width));
        const height = Math.max(grid.clientHeight, ...bounds.map(tile => tile.top + tile.height));
        const scale = Math.min(grid.clientWidth / width, grid.clientHeight / height);
        if (scale >= 1) return;

        floating.forEach((wrapper, index) => {
            const tile = bounds[index];
            const left = Math.round(tile.left * scale);
            const top = Math.round(tile.top * scale);
            this._setWrapperBounds(wrapper, {
                left, top,
                width: Math.round((tile.left + tile.width) * scale) - left,
                height: Math.round((tile.top + tile.height) * scale) - top,
                zIndex: wrapper.style.zIndex
            });
        });
    }

    destroy() {
        this._retire();
    }

    _retire() {
        if (this._retired) {
            for (const [streamKey, state] of this.popOutWindows) {
                this._reconcilePopOutClosure(streamKey, state);
            }
            return;
        }
        this._retired = true;
        this.removeGlobalEventListener('pagehide', this._onPagehide);
        this.removeGlobalEventListener('screenShareAutoExpandPreference', this._onScreenShareAutoExpandPreference);
        this.removeGlobalEventListener('remoteStreamLayoutManualOverride', this._onManualLayoutOverride);
        this._gridObserver.disconnect();
        for (const streamKey of Array.from(this.popOutWindows.keys())) {
            try {
                this.restoreStream(streamKey);
            } catch (error) {
                this.logger?.client.error('[RemoteStreamManager] Failed retiring pop-out child', { streamKey, error });
            }
        }
        this._clearAutoExpandedStream();
        this._clearManualFloatingLayout();
        this.streamWrappersByKey.clear();
        this.streamWrappersByProducerId.clear();
        this.remoteGridElement = null;
        this._manualLayoutOverrideActive = false;
        this._manualLayoutStreamKey = null;
        this._lastAutoExpandProducerId = null;
    }
}

export default RemoteStreamManager;
