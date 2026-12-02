const APPLY_REFUSAL_PRESENTATIONS = Object.freeze({
    'update-awaiting-restart': Object.freeze({ status: 'Restart needed', guidance: 'An earlier update is waiting for Speakeasy to restart. Quit and reopen Speakeasy, then select Install.' }),
    'service-disposed': Object.freeze({ status: 'Restart needed', guidance: 'The updater has stopped. Quit and reopen Speakeasy, then select Install.' }),
    'update-authority-changed': Object.freeze({ status: 'Update changed', guidance: 'The update changed while it was being installed. Quit and reopen Speakeasy, then install the current update.' }),
    'update-installer-unavailable': Object.freeze({ status: 'Installer not found', guidance: 'The downloaded installer could not be found. Quit and reopen Speakeasy to check the download.' }),
    'updater-missing-install-verified-update': Object.freeze({ status: 'Install not supported', guidance: 'This copy of Speakeasy cannot install updates itself. Install the new version manually.' }),
    'updater-not-configured': Object.freeze({ status: 'Updates are not configured', guidance: 'Speakeasy has no update settings loaded. Quit and reopen Speakeasy, then select Install.' }),
    'update-not-downloaded': Object.freeze({ status: 'Download needed', guidance: 'The update download is no longer held. Quit and reopen Speakeasy, then download the update again.' })
});
const UNVERIFIED_APPLY_REFUSAL = Object.freeze({ status: 'Update not installed', guidance: 'Speakeasy could not verify the downloaded update. Quit and reopen Speakeasy to check it again.' });
const APPLY_FAILURE_DOWNLOAD_KEPT = Object.freeze({ status: 'Install did not start', guidance: 'Speakeasy could not start the update. The download is kept. In Settings, under App Updates, select Install to try again.' });

export const windowsSignatureGuidance = Object.freeze({
    publishers: 'Installation blocked. The update has invalid publisher names. Contact the release publisher for a corrected update.',
    path: 'Installation blocked. The installer path is missing. Download the update again.',
    systemDirectory: 'Installation blocked. Windows could not locate its system directory. Check the SystemRoot setting and retry the update.',
    missingPowerShell: 'Installation blocked. Windows PowerShell is unavailable. Restore Windows PowerShell and retry the update.',
    timeout: 'Installation blocked. Windows PowerShell timed out checking the installer signature. Retry the update.',
    command: 'Installation blocked. Windows PowerShell failed to check the installer signature. Repair Windows PowerShell and retry the update.',
    stderr: 'Installation blocked. Windows PowerShell reported an error checking the installer signature. Check Windows PowerShell and retry the update.',
    output: 'Installation blocked. Windows PowerShell returned an unreadable signature result. Check Windows PowerShell and retry the update.',
    signature: 'Installation blocked. The installer has no valid Windows signature. Contact the release publisher for a signed update.',
    verifiedPath: 'Installation blocked. Windows did not verify the downloaded installer path. Download the update again.',
    publisher: 'Installation blocked. The installer signature does not match the expected publisher. Contact the release publisher for a signed update.',
});

const knownSignatureGuidance = new Set(Object.values(windowsSignatureGuidance));

export function applyRefusalNotice(reason) {
    return Object.hasOwn(APPLY_REFUSAL_PRESENTATIONS, reason)
        ? APPLY_REFUSAL_PRESENTATIONS[reason]
        : UNVERIFIED_APPLY_REFUSAL;
}

export function updateFailureNotice(event, reason) {
    if (knownSignatureGuidance.has(reason)) return { status: 'Update blocked', guidance: reason };
    switch (event) {
        case 'apply-refused':
            return applyRefusalNotice(reason);
        case 'release-key-pin-damaged':
            return { status: 'Updates paused', guidance: 'The saved update trust settings are damaged. Select Check Now in Settings, then choose Reset update trust to use the signing key included with Speakeasy.' };
        case 'release-key-pin-reset-failed':
            return { status: 'Updates paused', guidance: 'Speakeasy could not save your update trust settings. Quit and reopen Speakeasy, then select Check Now to try again.' };
        case 'feed-url-missing':
        case 'authenticity-unavailable':
        case 'updater-unavailable':
        case 'updater-configure-failed':
            return { status: 'Updates unavailable', guidance: 'This copy of Speakeasy could not set up automatic updates. Reopen Speakeasy or install the latest version manually.' };
        case 'offer-authenticity-failed':
        case 'download-authenticity-failed':
            return { status: 'Update could not be verified', guidance: 'Speakeasy could not confirm this update is safe to install. In Settings, under App Updates, select Check Now and try downloading again.' };
        case 'older-download-refused':
            return { status: 'Newer download saved', guidance: 'The offered update is older than your saved download. Keep using Speakeasy and check for updates again later.' };
        case 'download-changed':
            return { status: 'Update changed', guidance: 'The available update changed. In Settings, select Check Now to get the current version.' };
        case 'download-failed':
            return { status: 'Download interrupted', guidance: 'Speakeasy could not finish downloading the update. Check your connection, then select Check Now in Settings and try downloading again.' };
        case 'windows-signature-failed':
        case 'apply-windows-signature-failed':
            return { status: 'Update blocked', guidance: 'Windows could not verify the publisher of the installer. Retry the update. If it still fails, contact the release publisher.' };
        case 'apply-handoff-failed':
            return APPLY_FAILURE_DOWNLOAD_KEPT;
        case 'apply-authenticity-failed':
        case 'verified-update-discarded':
            return { status: 'Download needed', guidance: 'Speakeasy could not verify the saved installer. In Settings, select Check Now, then download the update again.' };
        case 'install-failed':
            return { status: 'Install did not start', guidance: 'Speakeasy could not start the installation. Quit and reopen Speakeasy, then try installing again.' };
        case 'preference-failed':
            return { status: 'Setting could not be saved', guidance: 'Speakeasy could not save your automatic update setting. Reopen Settings and try again.' };
        case 'state-unavailable':
            return { status: 'Update status unavailable', guidance: 'Speakeasy could not load the update status. Reopen Settings to try again.' };
        default:
            return { status: 'Update check failed', guidance: 'Speakeasy could not check for updates. Check your connection, then select Check Now in Settings under App Updates.' };
    }
}
