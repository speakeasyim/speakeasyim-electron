'use strict';

function validateRuntimeRequired(runtimeRequired) {
    if (!runtimeRequired || typeof runtimeRequired !== 'object' || Array.isArray(runtimeRequired)) {
        throw new Error('Linux media runtime dependency manifest is required');
    }
    if (!Array.isArray(runtimeRequired.apt) || !Array.isArray(runtimeRequired.rpm)) {
        throw new Error('Linux media runtime dependency manifest must define apt and rpm arrays');
    }
}

function createLinuxMediaDependencyContract({ runtimeRequired, commandExists }) {
    validateRuntimeRequired(runtimeRequired);
    if (typeof commandExists !== 'function') {
        throw new Error('Linux media dependency contract requires commandExists');
    }

    function detectPackageManager() {
        if (commandExists('apt')) return 'apt';
        if (commandExists('dnf')) return 'dnf';
        return null;
    }

    function createInstallCommand(packageManager) {
        if (packageManager === null) return null;
        if (packageManager === 'apt') {
            return `sudo apt install ${runtimeRequired.apt.join(' ')}`;
        }
        if (packageManager === 'dnf') {
            return `sudo dnf install ${runtimeRequired.rpm.join(' ')}`;
        }
        throw new Error(`Unsupported Linux package manager: ${String(packageManager)}`);
    }

    function createInstallGuidance(packageManager) {
        const installCommand = createInstallCommand(packageManager);
        if (installCommand) return `Install host media dependencies with: ${installCommand}`;
        return 'Install the required host media dependencies with an available apt or dnf frontend.';
    }

    return Object.freeze({
        createInstallCommand,
        createInstallGuidance,
        detectPackageManager
    });
}

module.exports = { createLinuxMediaDependencyContract };
