function createRendererRecoveryPrompt({ dialog, app, log, productName }) {
    if (!dialog || typeof dialog.showMessageBox !== 'function') {
        throw new Error('[createRendererRecoveryPrompt] missing dependency: dialog');
    }
    if (!app || typeof app.quit !== 'function') {
        throw new Error('[createRendererRecoveryPrompt] missing dependency: app');
    }
    if (!log || typeof log.debug !== 'function') {
        throw new Error('[createRendererRecoveryPrompt] missing dependency: log');
    }
    if (typeof productName !== 'string' || productName.length === 0) {
        throw new Error('[createRendererRecoveryPrompt] missing dependency: productName');
    }
    const states = new WeakMap();

    function stateFor(window) {
        if (!states.has(window)) states.set(window, { prompt: null, forcedCrash: null });
        return states.get(window);
    }

    function clearForcedCrash(window, state) {
        if (!state.forcedCrash) return;
        window.webContents.removeListener('did-stop-loading', state.forcedCrash);
        state.forcedCrash = null;
    }

    function abortPrompt(state, kind) {
        if (state.prompt && (kind === undefined || state.prompt.kind === kind)) {
            const prompt = state.prompt;
            state.prompt = null;
            prompt.controller.abort();
        }
    }

    async function showPrompt(window, state, kind, options, onResponse) {
        if (window.isDestroyed()) return 'window-gone';
        const prompt = { kind, controller: new AbortController() };
        state.prompt = prompt;
        try {
            const { response } = await dialog.showMessageBox(window, { ...options, signal: prompt.controller.signal });
            if (window.isDestroyed()) return 'window-gone';
            if (prompt.controller.signal.aborted) return 'aborted';
            return onResponse(response);
        } finally {
            if (state.prompt === prompt) state.prompt = null;
        }
    }

    async function offerReloadAfterRendererGone(window, reason) {
        if (reason === 'clean-exit') return 'ignored-clean-exit';
        const state = stateFor(window);
        if (state.forcedCrash) {
            clearForcedCrash(window, state);
            return 'reload-in-progress';
        }
        abortPrompt(state, 'unresponsive');
        if (state.prompt?.kind === 'gone') return 'prompt-open';
        return showPrompt(window, state, 'gone', {
            type: 'error',
            title: `${productName} stopped working`,
            message: `${productName} stopped unexpectedly`,
            detail: 'Calls and screen shares on this device have ended. Reload to reconnect.',
            buttons: ['Reload', 'Quit'],
            defaultId: 0,
            cancelId: 0,
            noLink: true
        }, (response) => {
            if (response === 0) {
                if (!window.webContents.isCrashed()) return 'healthy';
                window.webContents.reload();
                return 'reloaded';
            }
            app.quit();
            return 'quit';
        });
    }

    async function offerReloadWhileUnresponsive(window) {
        const state = stateFor(window);
        if (state.prompt) return 'prompt-open';
        return showPrompt(window, state, 'unresponsive', {
            type: 'warning',
            title: `${productName} is not responding`,
            message: `${productName} is not responding`,
            detail: 'You can wait for it to recover, or reload it. Reloading ends calls and screen shares on this device.',
            buttons: ['Wait', 'Reload'],
            defaultId: 0,
            cancelId: 0,
            noLink: true
        }, (response) => {
            if (response !== 1) return 'wait';
            if (window.webContents.isCrashed()) return 'crashed';
            state.forcedCrash = () => clearForcedCrash(window, state);
            window.webContents.once('did-stop-loading', state.forcedCrash);
            try {
                window.webContents.forcefullyCrashRenderer();
                window.webContents.reload();
            } catch (error) {
                clearForcedCrash(window, state);
                throw error;
            }
            return 'reloaded';
        });
    }

    function dismissUnresponsivePrompt(window) {
        const state = states.get(window);
        if (state) abortPrompt(state, 'unresponsive');
    }

    function reloadCrashedWindow(window, reason) {
        if (!window.webContents.isCrashed()) return 'healthy';
        const state = states.get(window);
        if (state) abortPrompt(state, 'gone');
        window.webContents.reload();
        log.debug(`[RendererRecovery] Reloaded crashed renderer (${reason})`);
        return 'reloaded';
    }

    function retireWindow(window) {
        const state = states.get(window);
        if (state) {
            abortPrompt(state);
            clearForcedCrash(window, state);
        }
        states.delete(window);
    }

    return Object.freeze({ offerReloadAfterRendererGone, offerReloadWhileUnresponsive, dismissUnresponsivePrompt, reloadCrashedWindow, retireWindow });
}

module.exports = { createRendererRecoveryPrompt };
