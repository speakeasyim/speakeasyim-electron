function createExternalLinkOpener({ shell, dialog, clipboard, getMainWindow, log, productName }) {
    if (!shell || typeof shell.openExternal !== 'function') {
        throw new Error('[createExternalLinkOpener] missing dependency: shell');
    }
    if (!dialog || typeof dialog.showMessageBox !== 'function') {
        throw new Error('[createExternalLinkOpener] missing dependency: dialog');
    }
    if (!clipboard || typeof clipboard.writeText !== 'function') {
        throw new Error('[createExternalLinkOpener] missing dependency: clipboard');
    }
    if (typeof getMainWindow !== 'function') {
        throw new Error('[createExternalLinkOpener] missing dependency: getMainWindow');
    }
    if (!log || typeof log.debug !== 'function' || typeof log.warn !== 'function') {
        throw new Error('[createExternalLinkOpener] missing dependency: log');
    }
    if (typeof productName !== 'string' || productName.length === 0) {
        throw new Error('[createExternalLinkOpener] missing dependency: productName');
    }

    async function openExternalUrl(normalizedUrl) {
        try {
            await shell.openExternal(normalizedUrl);
            log.debug('[ExternalLinks] Opened link in system browser');
            return { success: true, error: null };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            log.warn('[ExternalLinks] System browser did not open link:', message);
            return { success: false, error: message };
        }
    }

    async function openExternalUrlForWindowOpen(normalizedUrl) {
        const result = await openExternalUrl(normalizedUrl);
        if (!result.success) {
            const options = {
                type: 'error',
                title: "Couldn't open link",
                message: "Your browser couldn't be opened",
                detail: `${normalizedUrl}\n\nSet a default web browser in your system settings, or copy the link and open it yourself.`,
                buttons: ['Copy link', 'Close'],
                defaultId: 0,
                cancelId: 1,
                noLink: true
            };
            const mainWindow = getMainWindow();
            const { response } = await (mainWindow && !mainWindow.isDestroyed()
                ? dialog.showMessageBox(mainWindow, options)
                : dialog.showMessageBox(options));
            if (response === 0) clipboard.writeText(normalizedUrl);
        }
        return result;
    }

    return Object.freeze({ openExternalUrl, openExternalUrlForWindowOpen });
}

module.exports = { createExternalLinkOpener };
