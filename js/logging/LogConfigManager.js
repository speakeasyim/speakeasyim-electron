export class LogConfigManager {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('LogConfigManager requires a dependencies object');
        }
        if (typeof dependencies.setLocalStorageItem !== 'function') {
            throw new Error('LogConfigManager requires function dependency: setLocalStorageItem');
        }
        this.electron = dependencies.electron;
        this.logger = dependencies.logger;
        this.elements = dependencies.elements;
        this.setLocalStorageItem = dependencies.setLocalStorageItem;
        this._clientLogLevelChangeHandler = null;
        this._webrtcLogLevelChangeHandler = null;
        this._workerLogDisposer = null;
        this._workerReadyDisposer = null;
        this._webrtcStatusTimer = null;
        this._initialized = false;
    }

    initialize() {
        if (this._initialized) {
            throw new Error('LogConfigManager is already initialized');
        }
        try {
            this.setupEventListeners();
            this.setupWorkerHandlers();
            this.initializeLogger();
            this._initialized = true;
        } catch (initializationError) {
            try {
                this.destroy();
            } catch (cleanupError) {
                throw new AggregateError(
                    [initializationError, cleanupError],
                    'LogConfigManager initialization and cleanup both failed'
                );
            }
            throw initializationError;
        }
    }

    setMediasoupLogLevel(level) {
        let debugString = '';
        switch (level) {
            case 'error':
                debugString = 'mediasoup-client:ERROR*';
                break;
            case 'warn':
                debugString = 'mediasoup-client:WARN* mediasoup-client:ERROR*';
                break;
            case 'debug':
                debugString = 'mediasoup-client:*';
                break;
            case 'none':
            default:
                debugString = 'mediasoup-client:NONE';
                break;
        }
        this.setLocalStorageItem('debug', debugString);
    }

    configureLogs() {
        if (this.logger) {
            this.logger.configure({
                client: this.elements.clientLogLevelSelect.value,
                capture: 'debug', // Worker JS logs are always sent; main process writes to file.
            });
        }
    }

    setupEventListeners() {
        this._clientLogLevelChangeHandler = () => {
            this.configureLogs();
        };
        this.elements.clientLogLevelSelect.addEventListener('change', this._clientLogLevelChangeHandler);

        this._webrtcLogLevelChangeHandler = () => {
            const level = this.elements.webrtcLogLevelSelect.value;
            this.setMediasoupLogLevel(level);
            const statusEl = document.getElementById('webrtcLogLevelStatus');
            if (statusEl) {
                statusEl.textContent = 'Reconnect to apply';
                clearTimeout(this._webrtcStatusTimer);
                this._webrtcStatusTimer = setTimeout(() => {
                    this._webrtcStatusTimer = null;
                    statusEl.textContent = '';
                }, 3000);
            }
        };
        this.elements.webrtcLogLevelSelect.addEventListener('change', this._webrtcLogLevelChangeHandler);
    }

    setupWorkerHandlers() {
        if (!this.electron) {
            return;
        }
        if (typeof this.electron.onWorkerLog !== 'function' || typeof this.electron.onWorkerReady !== 'function') {
            throw new Error('LogConfigManager requires worker log and ready subscription functions');
        }
        const workerLogDisposer = this.electron.onWorkerLog((payload) => {
                const { level, message } = payload;
                if (this.logger && this.logger.capture[level]) {
                    this.logger.capture[level](...message);
                }
        });
        if (typeof workerLogDisposer !== 'function') {
            throw new Error('LogConfigManager worker log subscription must return a cleanup function');
        }
        this._workerLogDisposer = workerLogDisposer;
        const workerReadyDisposer = this.electron.onWorkerReady(() => {
            this.logger.client.debug('Capture worker is ready.');
        });
        if (typeof workerReadyDisposer !== 'function') {
            throw new Error('LogConfigManager worker ready subscription must return a cleanup function');
        }
        this._workerReadyDisposer = workerReadyDisposer;
    }

    initializeLogger() {
        // Configure client logger as soon as it's available
        if (this.logger) {
            // We don't have stored prefs yet, so start with a default
            // The prefs block will re-configure it later
            this.logger.configure({ client: 'debug' });
        }
    }

    destroy() {
        const errors = [];
        if (this._clientLogLevelChangeHandler) {
            try {
                this.elements.clientLogLevelSelect.removeEventListener('change', this._clientLogLevelChangeHandler);
                this._clientLogLevelChangeHandler = null;
            } catch (error) {
                errors.push(error);
            }
        }
        if (this._webrtcLogLevelChangeHandler) {
            try {
                this.elements.webrtcLogLevelSelect.removeEventListener('change', this._webrtcLogLevelChangeHandler);
                this._webrtcLogLevelChangeHandler = null;
            } catch (error) {
                errors.push(error);
            }
        }
        if (this._workerLogDisposer) {
            try {
                this._workerLogDisposer();
                this._workerLogDisposer = null;
            } catch (error) {
                errors.push(error);
            }
        }
        if (this._workerReadyDisposer) {
            try {
                this._workerReadyDisposer();
                this._workerReadyDisposer = null;
            } catch (error) {
                errors.push(error);
            }
        }
        if (this._webrtcStatusTimer !== null) {
            clearTimeout(this._webrtcStatusTimer);
            this._webrtcStatusTimer = null;
        }
        if (errors.length > 0) {
            throw new AggregateError(errors, 'LogConfigManager cleanup failed');
        }
        this._initialized = false;
    }
}

export default LogConfigManager;
