const LICENSE_DOCUMENT_FILES = Object.freeze({
    license: 'LICENSE',
    'third-party-notices': 'THIRD_PARTY_NOTICES.md'
});

function createLicenseDocumentsIpc({ ipcMain, validateSender, createIpcSenderRejectedResult, shell, path, resourcesRoot }) {
    for (const [name, value] of Object.entries({ validateSender, createIpcSenderRejectedResult })) {
        if (typeof value !== 'function') {
            throw new Error(`[createLicenseDocumentsIpc] missing dependency: ${name}`);
        }
    }
    if (!ipcMain || typeof ipcMain.handle !== 'function') {
        throw new Error('[createLicenseDocumentsIpc] missing dependency: ipcMain');
    }
    if (!shell || typeof shell.openPath !== 'function') {
        throw new Error('[createLicenseDocumentsIpc] missing dependency: shell.openPath');
    }
    if (!path || typeof path.join !== 'function') {
        throw new Error('[createLicenseDocumentsIpc] missing dependency: path');
    }
    if (typeof resourcesRoot !== 'string' || !path.isAbsolute(resourcesRoot)) {
        throw new Error('[createLicenseDocumentsIpc] resourcesRoot must be an absolute path');
    }

    ipcMain.handle('open-license-document', async (event, documentId) => {
        if (!validateSender(event.senderFrame, 'open-license-document')) {
            return createIpcSenderRejectedResult('open-license-document');
        }
        if (typeof documentId !== 'string' || !Object.hasOwn(LICENSE_DOCUMENT_FILES, documentId)) {
            return { success: false, code: 'LICENSE_DOCUMENT_UNKNOWN', error: 'Unknown license document' };
        }
        const failure = await shell.openPath(path.join(resourcesRoot, LICENSE_DOCUMENT_FILES[documentId]));
        if (failure) {
            return { success: false, code: 'LICENSE_DOCUMENT_OPEN_FAILED', error: failure };
        }
        return { success: true, code: null, error: null };
    });
}

module.exports = { createLicenseDocumentsIpc, LICENSE_DOCUMENT_FILES };
