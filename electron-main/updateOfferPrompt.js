'use strict';

const DOWNLOAD_AND_INSTALL_RESPONSE = 0;
const LATER_RESPONSE = 1;
const RESET_RELEASE_KEY_PIN_RESPONSE = 0;
const KEEP_UPDATES_PAUSED_RESPONSE = 1;

function createUpdateOfferPrompt({ dialog, getMainWindow, productName }) {
    if (!dialog || typeof dialog.showMessageBox !== 'function') {
        throw new Error('[createUpdateOfferPrompt] missing dependency: dialog');
    }
    if (typeof getMainWindow !== 'function') {
        throw new Error('[createUpdateOfferPrompt] missing dependency: getMainWindow');
    }
    if (typeof productName !== 'string' || productName.length === 0) {
        throw new Error('[createUpdateOfferPrompt] missing dependency: productName');
    }

    function showMessageBox(options) {
        const mainWindow = getMainWindow();
        if (mainWindow && !mainWindow.isDestroyed()) {
            return dialog.showMessageBox(mainWindow, options);
        }
        return dialog.showMessageBox(options);
    }

    async function confirmUpdateOffer(version) {
        const { response } = await showMessageBox({
            type: 'info',
            title: 'Update available',
            message: `${productName} ${version} is available`,
            detail: `${productName} restarts to finish installing the update.`,
            buttons: ['Download and install', 'Later'],
            defaultId: DOWNLOAD_AND_INSTALL_RESPONSE,
            cancelId: LATER_RESPONSE,
            noLink: true
        });
        return response === DOWNLOAD_AND_INSTALL_RESPONSE;
    }

    async function confirmUpdateDespiteServers(version, affectedServers) {
        const notReady = affectedServers.filter((server) => server.reason === 'not-ready').map((server) => server.name);
        const unchecked = affectedServers.filter((server) => server.reason === 'unchecked').map((server) => server.name);
        const list = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });
        const details = [];
        if (notReady.length > 0) {
            details.push(`${list.format(notReady)} ${notReady.length === 1 ? 'is' : 'are'} not ready for it yet. After this update, ${productName} cannot connect to ${notReady.length === 1 ? 'it until its admin updates it' : 'them until their admins update them'}.`);
        }
        if (unchecked.length > 0) {
            details.push(`${list.format(unchecked)} could not be checked, so ${productName} cannot tell whether ${unchecked.length === 1 ? 'it is' : 'they are'} ready.`);
        }
        details.push('Choose Later to keep using this version.');
        const { response } = await showMessageBox({
            type: 'warning',
            title: 'Update available',
            message: `${productName} ${version} is available`,
            detail: details.join(' '),
            buttons: ['Update anyway', 'Later'],
            defaultId: 1,
            cancelId: 1,
            noLink: true
        });
        return response === 0;
    }

    async function confirmReleaseKeyPinReset(version) {
        const { response } = await showMessageBox({
            type: 'warning',
            title: 'Updates paused',
            message: `${productName} paused automatic updates`,
            detail: `The saved record of which key signs ${productName} updates is damaged, so ${productName} cannot tell which updates to trust. The damaged record is kept. Reset update trust to the signing key built into this version (${version}) to accept its updates again. If you keep updates paused, only an update vouched for by the ${productName} recovery key can install.`,
            buttons: ['Reset update trust', 'Keep updates paused'],
            defaultId: KEEP_UPDATES_PAUSED_RESPONSE,
            cancelId: KEEP_UPDATES_PAUSED_RESPONSE,
            noLink: true
        });
        return response === RESET_RELEASE_KEY_PIN_RESPONSE;
    }

    async function showUpToDate(version) {
        await showMessageBox({
            type: 'info',
            title: 'No update available',
            message: `You're on the latest version (${version})`,
            buttons: ['OK'],
            noLink: true
        });
    }

    async function showInstallerStarting(version) {
        await showMessageBox({
            type: 'info',
            title: 'Installing update',
            message: `The ${productName} ${version} installer is starting`,
            detail: `Approve the Windows permission prompt to finish the update. ${productName} restarts when the installer completes.`,
            buttons: ['OK'],
            noLink: true
        });
    }

    async function showUpdateFailure(detail) {
        await showMessageBox({
            type: 'error',
            title: 'Update failed',
            message: `${productName} could not be updated`,
            detail,
            buttons: ['OK'],
            noLink: true
        });
    }

    return Object.freeze({ confirmUpdateOffer, confirmUpdateDespiteServers, confirmReleaseKeyPinReset, showUpToDate, showInstallerStarting, showUpdateFailure });
}

module.exports = { createUpdateOfferPrompt };
