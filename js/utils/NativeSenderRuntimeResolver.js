'use strict';

const path = require('path');

const SENDER_EXECUTABLE_MISSING = 'SENDER_EXECUTABLE_MISSING';
const BUNDLED_NODE_MISSING = 'BUNDLED_NODE_MISSING';
const SYSTEM_NODE_MISSING = 'SYSTEM_NODE_MISSING';
const UTILITY_SCRIPT_MISSING = 'UTILITY_SCRIPT_MISSING';

const WINDOWS_SENDER_EXECUTABLE_NAME = 'speakeasy-native-sender.exe';
const DEV_WINDOWS_SENDER_EXECUTABLE_RELATIVE_PATH = path.join(
    'build',
    'native-sender-sea',
    WINDOWS_SENDER_EXECUTABLE_NAME
);
const SENDER_UTILITY_SCRIPT_NAME = 'mediasoup-sender-utility-process.js';

function createLaunchFailure(code, message, details = {}) {
    return {
        ok: false,
        code,
        message,
        ...details
    };
}

function createLaunchSuccess(command, args, source) {
    return {
        ok: true,
        command,
        args,
        source
    };
}

/**
 * Windows launches the dedicated self-contained sender executable. It embeds
 * the sender runtime, so it must never depend on a host-installed node.exe.
 */
function resolveWindowsNativeSenderLaunch({
    isPackaged,
    resourcesPath,
    appRoot,
    fs
}) {
    const executablePath = isPackaged
        ? path.join(resourcesPath || '', WINDOWS_SENDER_EXECUTABLE_NAME)
        : path.join(appRoot || '', DEV_WINDOWS_SENDER_EXECUTABLE_RELATIVE_PATH);

    if (!fs.existsSync(executablePath)) {
        const remediation = isPackaged
            ? 'The packaged client is missing a release artifact.'
            : 'Build it with `npm run native:sender:win`.';
        return createLaunchFailure(
            SENDER_EXECUTABLE_MISSING,
            `native sender executable missing: ${executablePath}. ${remediation}`,
            { executablePath }
        );
    }

    return createLaunchSuccess(
        executablePath,
        [],
        isPackaged ? 'packaged-sender-executable' : 'dev-sender-executable'
    );
}

function resolvePackagedPosixNativeSenderLaunch({
    resourcesPath,
    fs
}) {
    const nodePath = path.join(resourcesPath || '', 'runtime', 'node', 'bin', 'node');
    if (!resourcesPath || !fs.existsSync(nodePath)) {
        return createLaunchFailure(
            BUNDLED_NODE_MISSING,
            `bundled Node runtime missing: ${nodePath}`,
            { nodePath }
        );
    }

    const utilityScript = path.join(resourcesPath, SENDER_UTILITY_SCRIPT_NAME);
    if (!fs.existsSync(utilityScript)) {
        return createLaunchFailure(
            UTILITY_SCRIPT_MISSING,
            `native sender utility script missing: ${utilityScript}`,
            { utilityScript }
        );
    }

    return createLaunchSuccess(nodePath, [utilityScript], 'bundled-node');
}

function resolveDevPosixNativeSenderLaunch({
    appRoot,
    env,
    fs,
    execSync
}) {
    const utilityScript = path.join(appRoot || '', SENDER_UTILITY_SCRIPT_NAME);
    if (!fs.existsSync(utilityScript)) {
        return createLaunchFailure(
            UTILITY_SCRIPT_MISSING,
            `native sender utility script missing: ${utilityScript}`,
            { utilityScript }
        );
    }

    try {
        const nodePath = execSync('command -v node', { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
        if (nodePath && fs.existsSync(nodePath)) {
            return createLaunchSuccess(nodePath, [utilityScript], 'system-node');
        }
    } catch (error) {
        void error;
    }

    const possiblePaths = [
        '/usr/bin/node',
        '/usr/local/bin/node',
        env.NODE_PATH
    ].filter((candidate) => typeof candidate === 'string' && candidate.trim());

    for (const candidatePath of possiblePaths) {
        if (fs.existsSync(candidatePath)) {
            return createLaunchSuccess(candidatePath, [utilityScript], 'system-node-fallback');
        }
    }

    return createLaunchFailure(
        SYSTEM_NODE_MISSING,
        'system Node.js runtime missing'
    );
}

/**
 * Resolve how to launch the native sender process.
 *
 * Returns `{ ok: true, command, args, source }` on success. The caller spawns
 * `command` with `args`, and appends `--probe-native-sender` for availability
 * probes.
 */
function resolveNativeSenderLaunch({
    isPackaged,
    platform,
    resourcesPath,
    appRoot,
    env,
    fs,
    execSync
}) {
    if (platform === 'win32') {
        return resolveWindowsNativeSenderLaunch({ isPackaged, resourcesPath, appRoot, fs });
    }
    if (isPackaged) {
        return resolvePackagedPosixNativeSenderLaunch({ resourcesPath, fs });
    }

    return resolveDevPosixNativeSenderLaunch({ appRoot, env, fs, execSync });
}

module.exports = {
    BUNDLED_NODE_MISSING,
    DEV_WINDOWS_SENDER_EXECUTABLE_RELATIVE_PATH,
    SENDER_EXECUTABLE_MISSING,
    SENDER_UTILITY_SCRIPT_NAME,
    SYSTEM_NODE_MISSING,
    UTILITY_SCRIPT_MISSING,
    WINDOWS_SENDER_EXECUTABLE_NAME,
    resolveDevPosixNativeSenderLaunch,
    resolveNativeSenderLaunch,
    resolvePackagedPosixNativeSenderLaunch,
    resolveWindowsNativeSenderLaunch
};
