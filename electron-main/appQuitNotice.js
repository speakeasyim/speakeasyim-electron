const QUIT_PARTS = Object.freeze(['native-sender', 'update-install', 'sign-in-save']);

function createAppQuitNotice({ dialog, app, log, productName, getMainWindow }) {
    if (!dialog || typeof dialog.showMessageBox !== 'function') {
        throw new Error('[createAppQuitNotice] missing dependency: dialog');
    }
    if (!app || typeof app.quit !== 'function') {
        throw new Error('[createAppQuitNotice] missing dependency: app');
    }
    if (!log || typeof log.error !== 'function') {
        throw new Error('[createAppQuitNotice] missing dependency: log');
    }
    if (typeof productName !== 'string' || productName.length === 0) {
        throw new Error('[createAppQuitNotice] missing dependency: productName');
    }
    if (typeof getMainWindow !== 'function') {
        throw new Error('[createAppQuitNotice] missing dependency: getMainWindow');
    }
    const labels = Object.freeze({ 'native-sender': 'Screen sharing', 'update-install': 'Update install', 'sign-in-save': 'Saving your sign-in' });
    const sentences = Object.freeze({
        'native-sender': Object.freeze({
            stopping: 'Screen sharing has not stopped yet. If you quit anyway, it may keep running until you restart your computer.',
            unconfirmed: 'Screen sharing stopped with an error. The details are in the log.'
        }),
        'update-install': Object.freeze({
            stopping: 'The update is still being handed to the installer. If you quit anyway, it may not be installed.',
            unconfirmed: `The update could not be confirmed as installed. Open ${productName} again to check for updates.`
        }),
        'sign-in-save': Object.freeze({
            stopping: 'Your sign-in is still being saved. If you quit anyway, you may need to sign in again next time.',
            unconfirmed: 'Your sign-in could not be saved. You may need to sign in again next time.'
        })
    });
    let prompt = null;
    let exitAdmitted = false;
    let retired = false;

    function abortOpenPrompt() {
        if (!prompt) return;
        const open = prompt;
        prompt = null;
        open.controller.abort();
    }

    function noticeFor(parts) {
        const unresolved = QUIT_PARTS.filter((part) => parts.has(part) && parts.get(part) !== 'stopped');
        if (unresolved.length === 0) throw new Error('[AppQuitNotice] no unresolved quit part');
        const unconfirmed = unresolved.filter((part) => parts.get(part) === 'unconfirmed');
        const detail = unresolved.map((part) => sentences[part][parts.get(part)]).join(' ');
        if (unconfirmed.length === 0) {
            return { phase: 'stopping', options: {
                type: 'info',
                title: `${productName} is still quitting`,
                message: `Waiting for: ${unresolved.map((part) => labels[part]).join(', ')}`,
                detail: `${productName} quits when this finishes. ${detail}`,
                buttons: ['Keep waiting', 'Quit anyway']
            } };
        }
        return { phase: 'unconfirmed', options: {
            type: 'warning',
            title: `${productName} could not finish quitting`,
            message: `Could not finish stopping: ${unconfirmed.map((part) => labels[part]).join(', ')}`,
            detail,
            buttons: [`Keep ${productName} open`, 'Quit anyway']
        } };
    }

    async function show(parts) {
        if (retired) return 'retired';
        if (exitAdmitted) return 'exit-admitted';
        let current = null;
        try {
            const { phase, options } = noticeFor(parts);
            if (prompt?.phase === phase) return 'prompt-open';
            abortOpenPrompt();
            current = { phase, controller: new AbortController() };
            prompt = current;
            const window = getMainWindow();
            const boxOptions = { ...options, defaultId: 0, cancelId: 0, noLink: true, signal: current.controller.signal };
            const { response } = window && !window.isDestroyed()
                ? await dialog.showMessageBox(window, boxOptions)
                : await dialog.showMessageBox(boxOptions);
            if (current.controller.signal.aborted) return 'aborted';
            if (response !== 1) return phase === 'stopping' ? 'kept-waiting' : 'kept-open';
            exitAdmitted = true;
            app.quit();
            return 'quit-anyway';
        } catch (error) {
            log.error('[AppQuitNotice] Quit notice failed:', error.message);
            return 'failed';
        } finally {
            if (current && prompt === current) prompt = null;
        }
    }

    function admitsExit() {
        return exitAdmitted;
    }

    function retire() {
        retired = true;
        abortOpenPrompt();
    }

    return Object.freeze({ show, admitsExit, retire });
}

module.exports = { createAppQuitNotice };
