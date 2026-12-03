import {
    applyScreenShareLayerChange,
    applyScreenShareVolume,
    buildScreenShareLayerControls,
    getScreenShareWatchState,
    syncStandaloneScreenShareMenuSelects
} from './screenShareLayerControls.js';

export class ScreenSharePopoutMenuController {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('ScreenSharePopoutMenuController requires a dependencies object');
        }
        const requiredFunctions = [
            'getScreenWatchRenderer',
            'getMultiRoomManager',
            'getScreenShareReceiveQuality',
            'getScreenShareReceiveFps',
            'setScreenShareReceivePreference',
            'closePrimaryMenu'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`ScreenSharePopoutMenuController requires function dependency: ${fnName}`);
            }
        }

        this.logger = dependencies.logger;
        this.getScreenWatchRenderer = dependencies.getScreenWatchRenderer;
        this.getMultiRoomManager = dependencies.getMultiRoomManager;
        this.getScreenShareReceiveQuality = dependencies.getScreenShareReceiveQuality;
        this.getScreenShareReceiveFps = dependencies.getScreenShareReceiveFps;
        this.setScreenShareReceivePreference = dependencies.setScreenShareReceivePreference;
        this.closePrimaryMenu = dependencies.closePrimaryMenu;

        this._externalScreenShareMenus = new WeakMap();
        this._activeExternalScreenShareMenuDocument = null;
    }

    _helperDeps() {
        return {
            getMultiRoomManager: this.getMultiRoomManager,
            getScreenShareReceiveQuality: this.getScreenShareReceiveQuality,
            getScreenShareReceiveFps: this.getScreenShareReceiveFps,
            setScreenShareReceivePreference: this.setScreenShareReceivePreference,
            getScreenWatchRenderer: this.getScreenWatchRenderer,
            logger: this.logger
        };
    }

    _dismissExternalScreenShareMenu(doc) {
        const menuState = this._externalScreenShareMenus.get(doc);
        if (!menuState) {
            return;
        }

        if (menuState.releaseTimer) {
            menuState.clearTimeout(menuState.releaseTimer);
            menuState.releaseTimer = null;
        }
        if (menuState.attachTimer) {
            menuState.clearTimeout(menuState.attachTimer);
            menuState.attachTimer = null;
        }
        if (menuState.animationFrame) {
            menuState.cancelAnimationFrame(menuState.animationFrame);
            menuState.animationFrame = null;
        }
        if (menuState.listenersAttached) {
            doc.removeEventListener('pointerdown', menuState.boundDismissHandler, true);
            doc.removeEventListener('keydown', menuState.boundDismissHandler, true);
            menuState.listenersAttached = false;
        }
        if (menuState.menuElement?.isConnected) {
            menuState.menuElement.remove();
        }

        this._externalScreenShareMenus.delete(doc);
        if (this._activeExternalScreenShareMenuDocument === doc) {
            this._activeExternalScreenShareMenuDocument = null;
        }
    }

    dismissScreenShareContextMenuInDocument(doc) {
        if (doc === document) {
            this.closePrimaryMenu();
            return;
        }

        this._dismissExternalScreenShareMenu(doc);
    }

    showScreenShareContextMenuInDocument({ doc = document, clientX = 0, clientY = 0, producerId }) {
        if (!doc || !producerId) {
            return;
        }

        this.closePrimaryMenu();
        if (this._activeExternalScreenShareMenuDocument && this._activeExternalScreenShareMenuDocument !== doc) {
            this._dismissExternalScreenShareMenu(this._activeExternalScreenShareMenuDocument);
        }
        this._dismissExternalScreenShareMenu(doc);

        const helperDeps = this._helperDeps();
        const audioEl = this.getScreenWatchRenderer()?.getAudioElement?.(producerId) || null;
        const currentVolume = audioEl ? audioEl.volume : 1.0;
        const isMuted = audioEl ? audioEl.muted : false;
        const volumePercent = isMuted ? 0 : Math.round(currentVolume * 100);

        const menuElement = doc.createElement('div');
        menuElement.id = 'popout-context-menu';

        const header = doc.createElement('div');
        header.className = 'popout-context-header';
        header.textContent = 'Screen Share';

        const volumeRow = doc.createElement('div');
        volumeRow.className = 'popout-context-row';

        const volumeLabel = doc.createElement('span');
        volumeLabel.className = 'popout-context-label';
        volumeLabel.textContent = 'Volume';

        const volumeSlider = doc.createElement('input');
        volumeSlider.type = 'range';
        volumeSlider.ariaLabel = `Volume for ${doc.title}`;
        volumeSlider.min = '0';
        volumeSlider.max = '100';
        volumeSlider.value = String(volumePercent);
        volumeSlider.className = 'popout-vol-slider';

        const volumeValue = doc.createElement('span');
        volumeValue.className = 'popout-context-value';
        volumeValue.textContent = volumePercent === 0 ? 'Muted' : `${volumePercent}%`;

        volumeSlider.addEventListener('input', (event) => {
            const value = parseInt(event.target.value, 10);
            if (!Number.isFinite(value)) {
                return;
            }

            volumeValue.textContent = value === 0 ? 'Muted' : `${value}%`;
            applyScreenShareVolume(helperDeps, producerId, null, value / 100);
        });

        volumeRow.appendChild(volumeLabel);
        volumeRow.appendChild(volumeSlider);
        volumeRow.appendChild(volumeValue);

        menuElement.appendChild(header);
        menuElement.appendChild(volumeRow);

        const controlsRoot = buildScreenShareLayerControls(helperDeps, producerId, {
            doc,
            containerClass: 'popout-context-controls',
            rowClass: 'popout-context-row',
            labelClass: 'popout-context-label',
            selectClass: 'popout-context-select'
        });

        let qualitySelect = null;
        let fpsSelect = null;
        const defaultView = doc.defaultView;
        const scheduleTimeout = defaultView?.setTimeout
            ? defaultView.setTimeout.bind(defaultView)
            : setTimeout;
        const cancelTimeout = defaultView?.clearTimeout
            ? defaultView.clearTimeout.bind(defaultView)
            : clearTimeout;
        const scheduleAnimationFrame = defaultView?.requestAnimationFrame
            ? defaultView.requestAnimationFrame.bind(defaultView)
            : requestAnimationFrame;
        const cancelAnimationFrame = defaultView?.cancelAnimationFrame
            ? defaultView.cancelAnimationFrame.bind(defaultView)
            : cancelAnimationFrame;
        const menuState = {
            menuElement,
            boundDismissHandler: null,
            releaseTimer: null,
            attachTimer: null,
            animationFrame: null,
            listenersAttached: false,
            layerChangeInFlight: false,
            clearTimeout: cancelTimeout,
            cancelAnimationFrame
        };
        let suppressOutsideCloseForControls = false;

        const setControlInteractionState = (active) => {
            if (menuState.releaseTimer) {
                cancelTimeout(menuState.releaseTimer);
                menuState.releaseTimer = null;
            }

            if (active) {
                suppressOutsideCloseForControls = true;
                return;
            }

            menuState.releaseTimer = scheduleTimeout(() => {
                suppressOutsideCloseForControls = false;
                menuState.releaseTimer = null;
            }, 0);
        };

        const attachControlGuards = (selectElement) => {
            if (!selectElement) {
                return;
            }

            selectElement.addEventListener('pointerdown', () => setControlInteractionState(true), true);
            selectElement.addEventListener('focusin', () => setControlInteractionState(true));
            selectElement.addEventListener('focusout', () => setControlInteractionState(false));
            selectElement.addEventListener('change', () => setControlInteractionState(false));
        };

        if (controlsRoot) {
            const separator = doc.createElement('div');
            separator.className = 'popout-context-separator';
            menuElement.appendChild(separator);
            menuElement.appendChild(controlsRoot);

            qualitySelect = controlsRoot.querySelector('select[data-layer-control="quality"]');
            fpsSelect = controlsRoot.querySelector('select[data-layer-control="fps"]');
            attachControlGuards(qualitySelect);
            attachControlGuards(fpsSelect);

            const handleLayerChange = () => {
                if (menuState.layerChangeInFlight) {
                    return;
                }
                menuState.layerChangeInFlight = true;
                Promise.resolve()
                    .then(() => applyScreenShareLayerChange(
                        {
                            ...this._helperDeps(),
                            setMenuControlInteractionState: setControlInteractionState
                        },
                        producerId,
                        qualitySelect,
                        fpsSelect,
                        async () => {
                            if (!qualitySelect?.isConnected || !fpsSelect?.isConnected) {
                                return;
                            }
                            if (!getScreenShareWatchState(helperDeps, producerId)) {
                                return;
                            }
                            syncStandaloneScreenShareMenuSelects(helperDeps, producerId, qualitySelect, fpsSelect);
                        }
                    ))
                    .catch((error) => {
                        this.logger?.client?.error?.('[ScreenSharePopoutMenuController] Layer preference update failed', error);
                        if (this._externalScreenShareMenus.get(doc) === menuState
                            && getScreenShareWatchState(helperDeps, producerId)) {
                            syncStandaloneScreenShareMenuSelects(helperDeps, producerId, qualitySelect, fpsSelect);
                        }
                    })
                    .finally(() => {
                        if (this._externalScreenShareMenus.get(doc) === menuState) {
                            menuState.layerChangeInFlight = false;
                        }
                    });
            };

            qualitySelect?.addEventListener('change', handleLayerChange);
            fpsSelect?.addEventListener('change', handleLayerChange);
        }

        const viewportWidth = doc.defaultView?.innerWidth || 800;
        const viewportHeight = doc.defaultView?.innerHeight || 600;
        menuElement.style.left = `${clientX}px`;
        menuElement.style.top = `${clientY}px`;
        doc.body.appendChild(menuElement);

        const boundDismissHandler = (event) => {
            if (suppressOutsideCloseForControls) {
                return;
            }
            if (event.type === 'keydown' && event.key !== 'Escape') {
                return;
            }
            if (event.type === 'pointerdown' && menuElement.contains(event.target)) {
                return;
            }
            this._dismissExternalScreenShareMenu(doc);
        };

        menuState.boundDismissHandler = boundDismissHandler;
        this._externalScreenShareMenus.set(doc, menuState);
        this._activeExternalScreenShareMenuDocument = doc;

        menuState.animationFrame = scheduleAnimationFrame(() => {
            menuState.animationFrame = null;
            if (this._externalScreenShareMenus.get(doc) !== menuState) {
                return;
            }
            const rect = menuElement.getBoundingClientRect();
            if (rect.right > viewportWidth) {
                menuElement.style.left = `${Math.max(10, viewportWidth - rect.width - 10)}px`;
            }
            if (rect.bottom > viewportHeight) {
                menuElement.style.top = `${Math.max(10, viewportHeight - rect.height - 10)}px`;
            }
            if (rect.left < 0) {
                menuElement.style.left = '10px';
            }
            if (rect.top < 0) {
                menuElement.style.top = '10px';
            }
        });
        menuState.attachTimer = scheduleTimeout(() => {
            menuState.attachTimer = null;
            if (this._externalScreenShareMenus.get(doc) !== menuState) {
                return;
            }
            doc.addEventListener('pointerdown', boundDismissHandler, true);
            doc.addEventListener('keydown', boundDismissHandler, true);
            menuState.listenersAttached = true;
        }, 0);
    }

    destroy() {
        if (this._activeExternalScreenShareMenuDocument) {
            this._dismissExternalScreenShareMenu(this._activeExternalScreenShareMenuDocument);
        }
    }
}

export default ScreenSharePopoutMenuController;
