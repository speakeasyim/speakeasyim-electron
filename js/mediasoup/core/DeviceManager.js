const MEDIASOUP_CLIENT_BUNDLE_URL = new URL('../mediasoupclient.js', import.meta.url).href;
let mediasoupClientBundleLoadPromise = null;

async function loadMediasoupClientBundle() {
    if (!mediasoupClientBundleLoadPromise) {
        mediasoupClientBundleLoadPromise = import(MEDIASOUP_CLIENT_BUNDLE_URL).then(() => {
            const client = globalThis.mediasoupClient;
            if (!client || typeof client.Device !== 'function') {
                throw new Error('mediasoup client bundle did not expose globalThis.mediasoupClient.Device');
            }
            return client;
        });
    }

    return await mediasoupClientBundleLoadPromise;
}

export class DeviceManager {
    constructor(dependencies) {
        this.logger = dependencies.logger;
        this.handlerName = dependencies.handlerName;
        this.useSharedDevice = dependencies.useSharedDevice !== false;
        
        // MediaSoup device instance
        this._device = null;
        this._routerRtpCapabilities = null;
        this._routerRtpCapabilitiesKey = null;
        this._loaded = false;
    }

    // Public device getters
    get device() { return this._device; }
    get routerRtpCapabilities() { return this._routerRtpCapabilities; }
    get loaded() { return this._loaded; }

    async initialize(routerRtpCapabilities, scope) {
        return scope.run('device-load', async operation => {
            const device = await operation.run('device-acquisition', current => this.useSharedDevice
                ? DeviceManager._getOrCreateSharedDevice({ routerRtpCapabilities, handlerName: this.handlerName, logger: this.logger, scope: current })
                : DeviceManager._createDevice({ routerRtpCapabilities, handlerName: this.handlerName, logger: this.logger, scope: current }));
            return operation.commit('device-publication', () => {
                this._device = device;
                this._routerRtpCapabilities = routerRtpCapabilities;
                this._routerRtpCapabilitiesKey = DeviceManager._buildSharedDeviceKey(routerRtpCapabilities, this.handlerName);
                this._loaded = true;
                return device;
            });
        });
    }

    static async prewarm({ routerRtpCapabilities, handlerName = null, logger = null, scope }) {
        return scope.run('device-prewarm', current => DeviceManager._getOrCreateSharedDevice({
            routerRtpCapabilities, handlerName, logger, scope: current
        }));
    }

    static async preloadBundle() {
        return await loadMediasoupClientBundle();
    }

    static _buildSharedDeviceKey(routerRtpCapabilities, handlerName = null) {
        return JSON.stringify({
            handlerName: handlerName || null,
            routerRtpCapabilities: routerRtpCapabilities || null
        });
    }

    static async _getOrCreateSharedDevice({ routerRtpCapabilities, handlerName = null, logger = null, scope }) {
        const key = DeviceManager._buildSharedDeviceKey(routerRtpCapabilities, handlerName);
        const cached = DeviceManager._sharedDeviceCache;
        if (cached?.key === key && !cached.scope.retired) return cached.device;
        const pending = DeviceManager._sharedInitPromise;
        if (pending?.key === key && !pending.scope.retired) {
            const observed = await scope.wait('shared-device-observation', () => pending.promise.then(
                device => ({ device, error: null }), error => ({ device: null, error })
            ));
            if (observed.error !== null) throw observed.error;
            return scope.commit('shared-device-observed', () => observed.device);
        }
        const record = { key, scope, promise: null, device: null };
        scope.adopt('shared-device-cache', record, resource => {
            if (DeviceManager._sharedDeviceCache === resource) DeviceManager._sharedDeviceCache = null;
            if (DeviceManager._sharedInitPromise === resource) DeviceManager._sharedInitPromise = null;
            resource.device = null;
            resource.promise = null;
        });
        record.promise = scope.run('shared-device-load', async current => {
            const device = await current.run('shared-device-construction', operation => DeviceManager._createDevice({
                routerRtpCapabilities, handlerName, logger, scope: operation
            }));
            return current.commit('shared-device-publication', () => {
                record.device = device;
                DeviceManager._sharedDeviceCache = record;
                if (DeviceManager._sharedInitPromise === record) DeviceManager._sharedInitPromise = null;
                return device;
            });
        }).catch(error => {
            if (!scope.retired) scope.commit('shared-device-load-failed', () => {
                if (DeviceManager._sharedInitPromise === record) DeviceManager._sharedInitPromise = null;
                record.promise = null;
                record.device = null;
            });
            throw error;
        });
        scope.commit('shared-device-admission', () => { DeviceManager._sharedInitPromise = record; });
        const device = await scope.run('shared-device-result', () => record.promise);
        return scope.commit('shared-device-result-publication', () => device);
    }

    static async _createDevice({ routerRtpCapabilities, handlerName = null, logger = null, scope }) {
        logger?.client?.debug?.('[DeviceManager] Loading MediaSoup device', routerRtpCapabilities);
        const client = await scope.wait('device-bundle', () => import(MEDIASOUP_CLIENT_BUNDLE_URL).then(() => globalThis.mediasoupClient));
        const device = scope.commit('device-construction', () => new client.Device({ handlerName }));
        await scope.wait('device-library-load', () => device.load({ routerRtpCapabilities }));
        return scope.commit('device-loaded', () => device);
    }

    canProduce(kind) {
        if (!this._device || !this._loaded) {
            this.logger.client.warn(`DeviceManager.canProduce(${kind}) called before initialization`);
            return false;
        }
        return this._device.canProduce(kind);
    }

    canConsume(kind) {
        if (!this._device || !this._loaded) {
            this.logger.client.warn(`DeviceManager.canConsume(${kind}) called before initialization`);
            return false;
        }
        // MediaSoup device doesn't have canConsume, but if it's loaded it can consume
        return this._loaded;
    }

    getRtpCapabilities() {
        if (!this._device || !this._loaded) {
            this.logger.client.warn('DeviceManager.getRtpCapabilities() called before initialization');
            return null;
        }
        return this._device.rtpCapabilities;
    }

    matchesRouterRtpCapabilities(routerRtpCapabilities) {
        if (!this._loaded || !this._routerRtpCapabilitiesKey) {
            return false;
        }

        const routerRtpCapabilitiesKey = DeviceManager._buildSharedDeviceKey(
            routerRtpCapabilities,
            this.handlerName
        );
        return this._routerRtpCapabilitiesKey === routerRtpCapabilitiesKey;
    }

    getHandlerName() {
        if (!this._device || !this._loaded) {
            return this.handlerName || 'unknown';
        }
        return this._device.handlerName;
    }

    isLoaded() {
        return this._loaded && this._device && this._device.loaded;
    }

    getCapabilities() {
        if (!this.isLoaded()) {
            return {
                canProduceAudio: false,
                canProduceVideo: false,
                handlerName: 'not-loaded',
                rtpCapabilities: null
            };
        }

        return {
            canProduceAudio: this._device.canProduce('audio'),
            canProduceVideo: this._device.canProduce('video'),
            handlerName: this._device.handlerName,
            rtpCapabilities: this._device.rtpCapabilities
        };
    }

    // Codec selection helpers
    findCodec(mimeType) {
        if (!this.isLoaded()) {
            this.logger.client.warn(`DeviceManager.findCodec(${mimeType}) called before initialization`);
            return null;
        }

        const codec = this._device.rtpCapabilities.codecs
            .find((c) => c.mimeType.toLowerCase() === mimeType.toLowerCase());
            
        if (!codec) {
            this.logger.client.warn(`Codec ${mimeType} not found in device capabilities`);
        }
        
        return codec;
    }

    // Reset the device (for reconnection scenarios)
    reset() {
        this.logger.client.debug('DeviceManager.reset()');
        
        this._device = null;
        this._routerRtpCapabilities = null;
        this._routerRtpCapabilitiesKey = null;
        this._loaded = false;
    }

    // Get debug information
    getDebugInfo() {
        return {
            loaded: this._loaded,
            handlerName: this.getHandlerName(),
            capabilities: this.getCapabilities(),
            hasDevice: !!this._device,
            hasRtpCapabilities: !!this._routerRtpCapabilities
        };
    }
}

DeviceManager._sharedDeviceCache = null;
DeviceManager._sharedInitPromise = null;
