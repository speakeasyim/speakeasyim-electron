const CLIENT_V2_HTML_DIALOG_HOST_ID = 'client-v2-html-dialog-host';
const CLIENT_V2_HTML_DIALOG_ALERT_TIMEOUT_MS = 12000;

function assignClientV2HtmlDialogStyles(element, styles) {
    for (const [propertyName, value] of Object.entries(styles)) {
        element.style[propertyName] = value;
    }
}

export function createClientV2HtmlDialogRuntime(runtimeObject, timers) {
    const documentObject = runtimeObject.document;
    if (!documentObject || typeof documentObject.createElement !== 'function') {
        throw new Error('[ClientV2] HTML dialog runtime requires document.createElement()');
    }
    if (!timers || typeof timers.setTimeoutFn !== 'function' || typeof timers.clearTimeoutFn !== 'function') {
        throw new Error('[ClientV2] HTML dialog runtime requires timer functions');
    }
    const activeDialogs = new Set();

    const ensureHost = () => {
        let host = documentObject.getElementById?.(CLIENT_V2_HTML_DIALOG_HOST_ID) || null;
        if (host) {
            return host;
        }

        host = documentObject.createElement('div');
        host.id = CLIENT_V2_HTML_DIALOG_HOST_ID;
        host.setAttribute('aria-live', 'polite');
        host.dataset.clientV2Owner = 'html-dialog-runtime';
        assignClientV2HtmlDialogStyles(host, {
            position: 'fixed',
            top: '16px',
            right: '16px',
            zIndex: '2147483647',
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
            width: 'min(420px, calc(100vw - 32px))',
            maxWidth: 'calc(100vw - 32px)',
            pointerEvents: 'none'
        });

        const parent = documentObject.body || documentObject.documentElement;
        if (!parent || typeof parent.appendChild !== 'function') {
            throw new Error('[ClientV2] HTML dialog runtime requires a document body or documentElement');
        }
        parent.appendChild(host);
        return host;
    };

    const createModalHost = () => {
        const host = documentObject.createElement('div');
        host.className = 'client-v2-html-dialog-modal-host';
        host.dataset.clientV2Owner = 'html-dialog-runtime';
        host.setAttribute('role', 'presentation');
        assignClientV2HtmlDialogStyles(host, {
            position: 'fixed',
            inset: '0',
            zIndex: '2147483647',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '24px',
            background: 'rgba(0, 0, 0, 0.56)',
            boxSizing: 'border-box'
        });

        const parent = documentObject.body || documentObject.documentElement;
        if (!parent || typeof parent.appendChild !== 'function') {
            throw new Error('[ClientV2] HTML dialog runtime requires a document body or documentElement');
        }
        parent.appendChild(host);
        return host;
    };

    const removeNode = (node) => {
        if (node?.parentNode && typeof node.parentNode.removeChild === 'function') {
            node.parentNode.removeChild(node);
        }
    };

    const normalizeDialogMessage = (message) => {
        const text = String(message ?? '').trim();
        return text || 'Action failed.';
    };

    const createActionButton = (label, primary) => {
        const button = documentObject.createElement('button');
        button.type = 'button';
        button.textContent = label;
        assignClientV2HtmlDialogStyles(button, {
            border: primary ? '1px solid #2f80ed' : '1px solid #5f6368',
            borderRadius: '6px',
            background: primary ? '#2f80ed' : '#2f3338',
            color: '#ffffff',
            cursor: 'pointer',
            fontSize: '13px',
            fontWeight: primary ? '700' : '600',
            lineHeight: '18px',
            minHeight: '32px',
            padding: '6px 12px',
            whiteSpace: 'nowrap'
        });
        return button;
    };

    const showDialog = (options) => {
        const title = normalizeDialogMessage(options?.title || 'Speakeasy');
        const message = normalizeDialogMessage(options?.message);
        const actions = Array.isArray(options?.actions) && options.actions.length > 0
            ? options.actions
            : [{ label: 'OK', value: true, primary: true }];
        const isModal = options?.modal === true;
        const host = isModal ? createModalHost() : ensureHost();
        const panel = documentObject.createElement('section');
        panel.className = `client-v2-html-dialog client-v2-html-dialog-${options?.kind || 'alert'}`;
        panel.dataset.clientV2DialogKind = options?.kind || 'alert';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-modal', isModal ? 'true' : 'false');
        panel.setAttribute('aria-label', title);
        panel.tabIndex = -1;
        assignClientV2HtmlDialogStyles(panel, {
            background: '#202124',
            border: '1px solid #5f6368',
            borderLeft: '4px solid #2f80ed',
            borderRadius: '8px',
            boxShadow: '0 16px 42px rgba(0, 0, 0, 0.32)',
            color: '#f8f9fa',
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
            fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
            maxWidth: isModal ? 'min(460px, 100%)' : '100%',
            overflowWrap: 'anywhere',
            padding: '14px',
            pointerEvents: 'auto'
        });
        if (isModal) {
            panel.style.width = 'min(460px, 100%)';
        }

        const heading = documentObject.createElement('div');
        heading.textContent = title;
        assignClientV2HtmlDialogStyles(heading, {
            color: '#ffffff',
            fontSize: '14px',
            fontWeight: '700',
            lineHeight: '20px'
        });

        const body = documentObject.createElement('div');
        body.textContent = message;
        assignClientV2HtmlDialogStyles(body, {
            color: '#e8eaed',
            fontSize: '13px',
            lineHeight: '18px'
        });

        const actionRow = documentObject.createElement('div');
        assignClientV2HtmlDialogStyles(actionRow, {
            display: 'flex',
            flexWrap: 'wrap',
            gap: '8px',
            justifyContent: 'flex-end'
        });

        let closed = false;
        let timeoutHandle = null;
        const close = (value) => {
            if (closed) {
                return;
            }
            closed = true;
            activeDialogs.delete(close);
            if (timeoutHandle !== null) {
                timers.clearTimeoutFn(timeoutHandle);
                timeoutHandle = null;
            }
            panel.removeEventListener('keydown', keydownHandler);
            removeNode(isModal ? host : panel);
            if (typeof options?.onClose === 'function') {
                options.onClose(value);
            }
        };
        const keydownHandler = (event) => {
            if (event?.key === 'Escape') {
                close(false);
            }
        };
        panel.addEventListener('keydown', keydownHandler);

        for (const action of actions) {
            const button = createActionButton(String(action.label || 'OK'), action.primary === true);
            button.addEventListener('click', () => close(action.value));
            actionRow.appendChild(button);
        }

        panel.appendChild(heading);
        panel.appendChild(body);
        panel.appendChild(actionRow);
        host.appendChild(panel);
        if (isModal) {
            panel.focus?.();
        }

        const autoCloseMs = Number(options?.autoCloseMs);
        if (!isModal && Number.isFinite(autoCloseMs) && autoCloseMs > 0) {
            timeoutHandle = timers.setTimeoutFn(() => close(false), autoCloseMs);
        }
        activeDialogs.add(close);

        return Object.freeze({
            close
        });
    };

    const showAlert = (message, options = {}) => showDialog({
        kind: 'alert',
        title: options.title || 'Speakeasy',
        message,
        actions: [{ label: 'OK', value: true, primary: true }],
        autoCloseMs: Number.isFinite(Number(options.timeoutMs))
            ? Number(options.timeoutMs)
            : CLIENT_V2_HTML_DIALOG_ALERT_TIMEOUT_MS
    });

    const showModalAlert = (message, options = {}) => showDialog({
        kind: options.kind || 'alert',
        modal: true,
        title: options.title || 'Speakeasy',
        message,
        actions: [{ label: options.acceptLabel || 'OK', value: true, primary: true }],
        onClose: options.onClose
    });

    const confirmAsync = (message, options = {}) => {
        const signal = options.signal || null;
        if (signal?.aborted === true) {
            return Promise.resolve(false);
        }
        return new Promise((resolve) => {
            let dialog = null;
            const handleAbort = () => dialog?.close(false);
            signal?.addEventListener?.('abort', handleAbort, { once: true });
            dialog = showDialog({
                kind: 'confirm',
                modal: true,
                title: options.title || 'Confirm action',
                message,
                actions: [
                    { label: options.cancelLabel || 'Cancel', value: false, primary: false },
                    { label: options.acceptLabel || 'OK', value: true, primary: true }
                ],
                onClose: (value) => {
                    signal?.removeEventListener?.('abort', handleAbort);
                    resolve(value === true);
                }
            });
            if (signal?.aborted === true) {
                dialog.close(false);
            }
        });
    };

    const confirm = (message) => {
        void confirmAsync(message);
        return false;
    };
    const cancelAllDialogs = () => {
        for (const close of Array.from(activeDialogs)) {
            close(false);
        }
    };

    return Object.freeze({
        showAlert,
        showModalAlert,
        confirm,
        confirmAsync,
        cancelAllDialogs
    });
}

export function createClientV2BrowserRuntime(runtimeObject) {
    if (!runtimeObject || typeof runtimeObject !== 'object') {
        throw new Error('[ClientV2] browser runtime requires a runtime object');
    }

    const requireRuntimeFunction = (functionName) => {
        const fn = runtimeObject[functionName];
        if (typeof fn !== 'function') {
            throw new Error(`[ClientV2] browser runtime requires ${functionName}()`);
        }
        return fn.bind(runtimeObject);
    };

    const setTimeoutFn = requireRuntimeFunction('setTimeout');
    const clearTimeoutFn = requireRuntimeFunction('clearTimeout');
    const performanceObject = runtimeObject.performance;
    if (typeof performanceObject?.now !== 'function') {
        throw new Error('[ClientV2] browser runtime requires performance.now()');
    }
    const requestIdleCallbackFn = typeof runtimeObject.requestIdleCallback === 'function'
        ? runtimeObject.requestIdleCallback.bind(runtimeObject)
        : null;
    const cancelIdleCallbackFn = typeof runtimeObject.cancelIdleCallback === 'function'
        ? runtimeObject.cancelIdleCallback.bind(runtimeObject)
        : null;
    const requestAnimationFrameFn = typeof runtimeObject.requestAnimationFrame === 'function'
        ? runtimeObject.requestAnimationFrame.bind(runtimeObject)
        : null;
    const cancelAnimationFrameFn = typeof runtimeObject.cancelAnimationFrame === 'function'
        ? runtimeObject.cancelAnimationFrame.bind(runtimeObject)
        : null;
    const webSocketClass = runtimeObject.WebSocket;
    if (!webSocketClass || typeof webSocketClass.OPEN !== 'number') {
        throw new Error('[ClientV2] browser runtime requires WebSocket constructor');
    }
    const navigatorObject = runtimeObject.navigator || null;
    const customEventClass = runtimeObject.CustomEvent;
    if (typeof customEventClass !== 'function') {
        throw new Error('[ClientV2] browser runtime requires CustomEvent constructor');
    }
    const localStorageObject = runtimeObject.localStorage;
    if (
        !localStorageObject
        || typeof localStorageObject.getItem !== 'function'
        || typeof localStorageObject.setItem !== 'function'
        || typeof localStorageObject.removeItem !== 'function'
    ) {
        throw new Error('[ClientV2] browser runtime requires localStorage getItem/setItem/removeItem');
    }
    const sessionStorageObject = runtimeObject.sessionStorage;
    if (!sessionStorageObject || typeof sessionStorageObject.getItem !== 'function') {
        throw new Error('[ClientV2] browser runtime requires sessionStorage.getItem()');
    }
    const indexedDBObject = runtimeObject.indexedDB;
    if (
        !indexedDBObject
        || typeof indexedDBObject.open !== 'function'
        || typeof indexedDBObject.databases !== 'function'
    ) {
        throw new Error('[ClientV2] browser runtime requires indexedDB open/databases');
    }
    const electronBridgeObject = runtimeObject.electron;
    if (!electronBridgeObject || typeof electronBridgeObject !== 'object') {
        throw new Error('[ClientV2] browser runtime requires Electron bridge object');
    }
    const notificationApi = runtimeObject.Notification || null;
    const formDataClass = runtimeObject.FormData;
    if (typeof formDataClass !== 'function') {
        throw new Error('[ClientV2] browser runtime requires FormData constructor');
    }
    const audioContextClass = runtimeObject.AudioContext;
    if (typeof audioContextClass !== 'function') {
        throw new Error('[ClientV2] browser runtime requires AudioContext constructor');
    }
    const abortControllerClass = runtimeObject.AbortController;
    if (typeof abortControllerClass !== 'function') {
        throw new Error('[ClientV2] browser runtime requires AbortController constructor');
    }
    const htmlDialogRuntime = createClientV2HtmlDialogRuntime(runtimeObject, {
        setTimeoutFn,
        clearTimeoutFn
    });
    runtimeObject.clientV2ShowAlert = htmlDialogRuntime.showAlert;
    runtimeObject.clientV2Confirm = htmlDialogRuntime.confirm;
    runtimeObject.clientV2ConfirmAsync = htmlDialogRuntime.confirmAsync;

    return Object.freeze({
        source: 'client-v2-browser-runtime',
        getElectronBridge() {
            return electronBridgeObject;
        },
        getWebSocketClass() {
            return webSocketClass;
        },
        createWebSocket(url, protocols) {
            if (typeof url !== 'string' || !url.trim()) {
                throw new Error('[ClientV2] browser runtime WebSocket creation requires a non-empty URL');
            }
            if (!Array.isArray(protocols) || protocols.length !== 1 || typeof protocols[0] !== 'string' || !protocols[0]) {
                throw new Error('[ClientV2] browser runtime WebSocket creation requires one protocol');
            }
            return new webSocketClass(url, protocols);
        },
        getNavigatorInfo() {
            return navigatorObject;
        },
        getLocation() {
            return runtimeObject.location || null;
        },
        fetch(input, init) {
            return requireRuntimeFunction('fetch')(input, init);
        },
        addEventListener(eventName, handler, optionsArg) {
            return requireRuntimeFunction('addEventListener')(eventName, handler, optionsArg);
        },
        removeEventListener(eventName, handler, optionsArg) {
            return requireRuntimeFunction('removeEventListener')(eventName, handler, optionsArg);
        },
        dispatchEvent(event) {
            return requireRuntimeFunction('dispatchEvent')(event);
        },
        openWindow(url, target, features) {
            return requireRuntimeFunction('open')(url, target, features);
        },
        getSelection() {
            return typeof runtimeObject.getSelection === 'function'
                ? runtimeObject.getSelection()
                : null;
        },
        getDiagnosticsPanel() {
            return runtimeObject.diagnosticsPanel || null;
        },
        getViewportSize() {
            return {
                width: Number.isFinite(runtimeObject.innerWidth) ? runtimeObject.innerWidth : null,
                height: Number.isFinite(runtimeObject.innerHeight) ? runtimeObject.innerHeight : null
            };
        },
        getRuntimeProperty(name) {
            if (typeof name !== 'string' || !name) {
                throw new Error('[ClientV2] browser runtime property read requires a non-empty string name');
            }
            return runtimeObject[name];
        },
        setRuntimeProperty(name, value) {
            if (typeof name !== 'string' || !name) {
                throw new Error('[ClientV2] browser runtime property write requires a non-empty string name');
            }
            runtimeObject[name] = value;
            return value;
        },
        deleteRuntimeProperty(name) {
            if (typeof name !== 'string' || !name) {
                throw new Error('[ClientV2] browser runtime property delete requires a non-empty string name');
            }
            delete runtimeObject[name];
        },
        isDocumentFocused() {
            const documentObject = runtimeObject.document;
            if (!documentObject || typeof documentObject.hasFocus !== 'function') {
                throw new Error('[ClientV2] browser runtime requires a document focus reader');
            }
            return documentObject.hasFocus();
        },
        getDocumentVisibilityState() {
            const documentObject = runtimeObject.document;
            if (!documentObject || typeof documentObject.visibilityState !== 'string') {
                throw new Error('[ClientV2] browser runtime requires document.visibilityState');
            }
            return documentObject.visibilityState;
        },
        getElementById(id) {
            if (typeof id !== 'string' || !id) {
                throw new Error('[ClientV2] browser runtime document lookup requires a non-empty string id');
            }
            const documentObject = runtimeObject.document;
            if (!documentObject || typeof documentObject.getElementById !== 'function') {
                throw new Error('[ClientV2] browser runtime requires document.getElementById()');
            }
            return documentObject.getElementById(id);
        },
        querySelector(selector) {
            if (typeof selector !== 'string' || !selector) {
                throw new Error('[ClientV2] browser runtime document lookup requires a non-empty string selector');
            }
            const documentObject = runtimeObject.document;
            if (!documentObject || typeof documentObject.querySelector !== 'function') {
                throw new Error('[ClientV2] browser runtime requires document.querySelector()');
            }
            return documentObject.querySelector(selector);
        },
        querySelectorAll(selector) {
            if (typeof selector !== 'string' || !selector) {
                throw new Error('[ClientV2] browser runtime document lookup requires a non-empty string selector');
            }
            const documentObject = runtimeObject.document;
            if (!documentObject || typeof documentObject.querySelectorAll !== 'function') {
                throw new Error('[ClientV2] browser runtime requires document.querySelectorAll()');
            }
            return documentObject.querySelectorAll(selector);
        },
        createElement(tagName) {
            if (typeof tagName !== 'string' || !tagName) {
                throw new Error('[ClientV2] browser runtime element creation requires a non-empty string tag');
            }
            const documentObject = runtimeObject.document;
            if (!documentObject || typeof documentObject.createElement !== 'function') {
                throw new Error('[ClientV2] browser runtime requires document.createElement()');
            }
            return documentObject.createElement(tagName);
        },
        appendDocumentHeadChild(childElement) {
            const documentObject = runtimeObject.document;
            if (!documentObject?.head || typeof documentObject.head.appendChild !== 'function') {
                throw new Error('[ClientV2] browser runtime requires document.head.appendChild()');
            }
            return documentObject.head.appendChild(childElement);
        },
        addDocumentEventListener(eventName, handler, optionsArg) {
            if (typeof eventName !== 'string' || !eventName) {
                throw new Error('[ClientV2] browser runtime document listener requires a non-empty string event name');
            }
            const documentObject = runtimeObject.document;
            if (!documentObject || typeof documentObject.addEventListener !== 'function') {
                throw new Error('[ClientV2] browser runtime requires document.addEventListener()');
            }
            documentObject.addEventListener(eventName, handler, optionsArg);
        },
        removeDocumentEventListener(eventName, handler, optionsArg) {
            if (typeof eventName !== 'string' || !eventName) {
                throw new Error('[ClientV2] browser runtime document listener requires a non-empty string event name');
            }
            const documentObject = runtimeObject.document;
            if (!documentObject || typeof documentObject.removeEventListener !== 'function') {
                throw new Error('[ClientV2] browser runtime requires document.removeEventListener()');
            }
            documentObject.removeEventListener(eventName, handler, optionsArg);
        },
        getComputedStyle(element) {
            return requireRuntimeFunction('getComputedStyle')(element);
        },
        escapeCssIdentifier(value) {
            const stringValue = String(value ?? '');
            if (typeof runtimeObject.CSS?.escape === 'function') {
                return runtimeObject.CSS.escape(stringValue);
            }
            return stringValue.replace(/["\\]/g, '\\$&');
        },
        getWorkerClass() {
            return typeof runtimeObject.Worker === 'function'
                ? runtimeObject.Worker
                : null;
        },
        getMediaStreamTrackProcessorClass() {
            return typeof runtimeObject.MediaStreamTrackProcessor === 'function'
                ? runtimeObject.MediaStreamTrackProcessor
                : null;
        },
        getHTMLCanvasElementClass() {
            return typeof runtimeObject.HTMLCanvasElement === 'function'
                ? runtimeObject.HTMLCanvasElement
                : null;
        },
        getOffscreenCanvasClass() {
            return typeof runtimeObject.OffscreenCanvas === 'function'
                ? runtimeObject.OffscreenCanvas
                : null;
        },
        getAudioElementClass() {
            return typeof runtimeObject.Audio === 'function'
                ? runtimeObject.Audio
                : null;
        },
        getAudioContextClass() {
            return audioContextClass;
        },
        getNotificationPermission() {
            if (!notificationApi) {
                return 'unsupported';
            }
            return notificationApi.permission || 'default';
        },
        createNotification(title, init) {
            if (typeof notificationApi !== 'function') {
                throw new Error('[ClientV2] browser runtime requires Notification constructor');
            }
            return new notificationApi(title, init);
        },
        focusApp() {
            return requireRuntimeFunction('focus')();
        },
        createFormData() {
            return new formDataClass();
        },
        createObjectUrl(blob) {
            if (!runtimeObject.URL || typeof runtimeObject.URL.createObjectURL !== 'function') {
                throw new Error('[ClientV2] browser runtime requires URL.createObjectURL()');
            }
            return runtimeObject.URL.createObjectURL(blob);
        },
        revokeObjectUrl(url) {
            if (!runtimeObject.URL || typeof runtimeObject.URL.revokeObjectURL !== 'function') {
                throw new Error('[ClientV2] browser runtime requires URL.revokeObjectURL()');
            }
            runtimeObject.URL.revokeObjectURL(url);
        },
        showAlert(message) {
            return htmlDialogRuntime.showAlert(message);
        },
        showModalAlert(message, options) {
            return htmlDialogRuntime.showModalAlert(message, options);
        },
        confirm(message) {
            return htmlDialogRuntime.confirm(message);
        },
        confirmAsync(message, options) {
            return htmlDialogRuntime.confirmAsync(message, options);
        },
        cancelAllDialogs() {
            htmlDialogRuntime.cancelAllDialogs();
        },
        createAbortController() {
            return new abortControllerClass();
        },
        setLocalStorageItem(key, value) {
            if (typeof key !== 'string' || !key) {
                throw new Error('[ClientV2] browser runtime localStorage setter requires a non-empty string key');
            }
            if (typeof value !== 'string') {
                throw new Error('[ClientV2] browser runtime localStorage setter requires a string value');
            }
            localStorageObject.setItem(key, value);
        },
        getLocalStorageItem(key) {
            if (typeof key !== 'string' || !key) {
                throw new Error('[ClientV2] browser runtime localStorage reader requires a non-empty string key');
            }
            try {
                return localStorageObject.getItem(key);
            } catch (error) {
                throw new Error(`[ClientV2] browser runtime failed to read localStorage key "${key}": ${error?.message || error}`);
            }
        },
        removeLocalStorageItem(key) {
            if (typeof key !== 'string' || !key) {
                throw new Error('[ClientV2] browser runtime localStorage remover requires a non-empty string key');
            }
            try {
                localStorageObject.removeItem(key);
            } catch (error) {
                throw new Error(`[ClientV2] browser runtime failed to remove localStorage key "${key}": ${error?.message || error}`);
            }
        },
        getLockManager() {
            if (!navigatorObject?.locks) {
                throw new Error('[ClientV2] browser runtime Web Locks are required');
            }
            return navigatorObject.locks;
        },
        getIndexedDB() {
            return indexedDBObject;
        },
        getSessionStorageItem(key) {
            if (typeof key !== 'string' || !key) {
                throw new Error('[ClientV2] browser runtime sessionStorage reader requires a non-empty string key');
            }
            try {
                return sessionStorageObject.getItem(key);
            } catch (error) {
                throw new Error(`[ClientV2] browser runtime failed to read sessionStorage key "${key}": ${error?.message || error}`);
            }
        },
        createCustomEvent(eventName, init) {
            if (typeof eventName !== 'string' || !eventName) {
                throw new Error('[ClientV2] browser runtime CustomEvent requires a non-empty string event name');
            }
            return new customEventClass(eventName, init);
        },
        createEvent(eventName, init) {
            if (typeof eventName !== 'string' || !eventName) {
                throw new Error('[ClientV2] browser runtime Event requires a non-empty string event name');
            }
            return new Event(eventName, init);
        },
        requestIdleCallback(callback) {
            if (requestIdleCallbackFn) {
                return {
                    type: 'idle',
                    handle: requestIdleCallbackFn(callback)
                };
            }
            return {
                type: 'timeout',
                handle: setTimeoutFn(callback, 0)
            };
        },
        cancelIdleCallback(scheduleHandle) {
            if (!scheduleHandle || typeof scheduleHandle !== 'object') {
                return;
            }
            if (scheduleHandle.type === 'idle' && cancelIdleCallbackFn) {
                cancelIdleCallbackFn(scheduleHandle.handle);
                return;
            }
            if (scheduleHandle.type === 'timeout') {
                clearTimeoutFn(scheduleHandle.handle);
            }
        },
        requestAnimationFrame(callback) {
            if (requestAnimationFrameFn) {
                return {
                    type: 'animation-frame',
                    handle: requestAnimationFrameFn(callback)
                };
            }
            return {
                type: 'timeout',
                handle: setTimeoutFn(() => callback(Date.now()), 16)
            };
        },
        waitForNextFrame(timeoutMs = 50) {
            return new Promise((resolve) => {
                let settled = false;
                let frameHandle = null;
                let timeoutHandle = null;
                const finish = () => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    if (frameHandle) {
                        this.cancelAnimationFrame(frameHandle);
                    }
                    if (timeoutHandle) {
                        clearTimeoutFn(timeoutHandle);
                    }
                    resolve();
                };
                frameHandle = this.requestAnimationFrame(finish);
                timeoutHandle = setTimeoutFn(finish, Number(timeoutMs || 50));
            });
        },
        cancelAnimationFrame(scheduleHandle) {
            if (!scheduleHandle || typeof scheduleHandle !== 'object') {
                return;
            }
            if (scheduleHandle.type === 'animation-frame' && cancelAnimationFrameFn) {
                cancelAnimationFrameFn(scheduleHandle.handle);
                return;
            }
            if (scheduleHandle.type === 'timeout') {
                clearTimeoutFn(scheduleHandle.handle);
            }
        },
        readMonotonicTimeMs() {
            return performanceObject.now();
        },
        scheduleTimeout(callback, delayMs) {
            return setTimeoutFn(callback, delayMs);
        },
        clearScheduledTimeout(handle) {
            clearTimeoutFn(handle);
        }
    });
}
