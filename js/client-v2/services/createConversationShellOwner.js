import { createConversationShellSearchControlsOwner } from './createConversationShellSearchControlsOwner.js';

const SOURCE = 'client-v2-conversation-shell-owner';
const OWNED_METHODS = Object.freeze([
    'setActiveRoom',
    'messageSearch',
    'clearMessageSearch',
    'messageSearchRegex',
    'applyUserAvatarUpdateToStore',
    'applyUserDisplayNameUpdateToStore'
]);

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function normalizeId(value) {
    const normalized = (value ?? '');
    return normalized || null;
}

function normalizeText(value) {
    const normalized = String(value ?? '').trim();
    return normalized || null;
}

function normalizeError(error) {
    return {
        name: error?.name || 'Error',
        message: error?.message || String(error),
        code: normalizeId(error?.code)
    };
}

function summarize(value) {
    if (value === null || value === undefined) {
        return value;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return value;
    }
    if (Array.isArray(value)) {
        return {
            type: 'array',
            length: value.length,
            sample: value.slice(0, 5).map(summarize)
        };
    }
    if (typeof value === 'object') {
        const keys = Object.keys(value);
        const properties = {};
        for (const key of keys.slice(0, 8)) {
            properties[key] = summarize(value[key]);
        }
        return {
            type: 'object',
            keys: keys.slice(0, 20),
            properties
        };
    }
    return String(value);
}

export function createConversationShellOwner(options = {}) {
    const store = options.store;
    if (!store || typeof store.getState !== 'function' || typeof store.dispatch !== 'function') {
        throw new Error('[ClientV2] createConversationShellOwner requires store getState/dispatch');
    }
    const runtimeObject = options.runtimeObject;
    if (!runtimeObject || typeof runtimeObject !== 'object') {
        throw new Error('[ClientV2] createConversationShellOwner requires runtimeObject');
    }
    const browserRuntime = options.browserRuntime;
    if (
        !browserRuntime ||
        typeof browserRuntime.getElementById !== 'function' ||
        typeof browserRuntime.scheduleTimeout !== 'function' ||
        typeof browserRuntime.clearScheduledTimeout !== 'function'
    ) {
        throw new Error('[ClientV2] createConversationShellOwner requires browserRuntime search/timer methods');
    }

    const diagnostics = {
        source: SOURCE,
        ready: false,
        installed: false,
        installCount: 0,
        ownedMethods: [...OWNED_METHODS],
        installedTargets: [],
        commandSource: 'client-v2-kernel-command',
        searchControlsReady: false,
        profileUpdateReady: true,
        lastAction: null,
        lastError: null,
        callCounts: Object.fromEntries(OWNED_METHODS.map((method) => [method, 0]))
    };
    let installTimer = null;

    function dispatch(action) {
        store.dispatch(action);
    }

    function recordAction(method, command, args, result = null, error = null) {
        diagnostics.callCounts[method] = Number(diagnostics.callCounts[method] || 0) + 1;
        diagnostics.lastAction = {
            source: SOURCE,
            method,
            command,
            commandSource: diagnostics.commandSource,
            at: new Date().toISOString(),
            args: summarize(args),
            result: summarize(result),
            error: error ? normalizeError(error) : null
        };
        diagnostics.lastError = error ? normalizeError(error) : null;
    }

    const searchControlsOwner = createConversationShellSearchControlsOwner({
        browserRuntime,
        getState: () => store.getState(),
        subscribe: listener => store.subscribe(listener),
        dispatch,
        recordAction,
        normalizeError,
        renderOwner: SOURCE
    });

    function updateShellDiagnostics() {
        dispatch({
            type: 'chatShell/diagnosticsUpdated',
            payload: {
                source: SOURCE,
                owner: SOURCE,
                installedTargets: [...diagnostics.installedTargets],
                lastAction: diagnostics.lastAction,
                searchControlsReady: diagnostics.searchControlsReady,
                profileUpdateReady: diagnostics.profileUpdateReady
            }
        });
    }

    function normalizeAvatarUrl(chatUI, payload) {
        try {
            return chatUI?.getAuthenticatedAssetPath?.().normalizeUserAvatarAssetPath?.(payload?.avatarUrl) || null;
        } catch (_error) {
            return normalizeText(payload?.avatarUrl);
        }
    }

    function applyUserAvatarUpdateToStore(chatUI, payload) {
        const userId = normalizeId(payload?.userId);
        if (!userId) {
            return null;
        }
        dispatch({
            type: 'messages/userProfileUpdated',
            payload: {
                userId,
                avatarUrl: normalizeAvatarUrl(chatUI, payload),
                avatarVersion: payload?.avatarVersion ?? null,
                avatarHash: payload?.avatarHash ?? null,
                avatarMimeType: payload?.avatarMimeType ?? null,
                avatarFileSize: payload?.avatarFileSize ?? null,
                avatarUpdatedAt: payload?.avatarUpdatedAt ?? null,
                source: SOURCE,
                owner: SOURCE
            }
        });
        recordAction('applyUserAvatarUpdateToStore', 'client-v2-shell-state', { userId }, { updated: true });
        return { userId, source: SOURCE };
    }

    function applyUserDisplayNameUpdateToStore(chatUI, payload) {
        const userId = normalizeId(payload?.userId);
        const displayName = normalizeText(payload?.displayName);
        if (!userId || !displayName) {
            return null;
        }
        dispatch({
            type: 'messages/userProfileUpdated',
            payload: {
                userId,
                displayName,
                source: SOURCE,
                owner: SOURCE
            }
        });
        recordAction('applyUserDisplayNameUpdateToStore', 'client-v2-shell-state', { userId, displayName }, { updated: true });
        return { userId, displayName, source: SOURCE };
    }

    function refreshInstalledTargets() {
        const searchDiagnostics = searchControlsOwner.getDiagnostics();
        diagnostics.installedTargets = Array.from(new Set([
            ...OWNED_METHODS.map((methodName) => `api.${methodName}`),
            ...searchDiagnostics.installedTargets
        ]));
        diagnostics.searchControlsReady = searchDiagnostics.ready;
        diagnostics.installed = diagnostics.installedTargets.length > 0;
        diagnostics.ready = [
            'dom.messageSearch',
            'dom.btn_clearSearch',
            'dom.messageSearchRegex'
        ].every((label) => diagnostics.installedTargets.includes(label));
        updateShellDiagnostics();
    }

    function install() {
        const bound = searchControlsOwner.install();
        if (!diagnostics.installed || bound) {
            diagnostics.installCount += 1;
        }
        refreshInstalledTargets();
        return diagnostics.ready;
    }

    function start() {
        install();
        if (installTimer === null) {
            const retryInstall = () => {
                installTimer = null;
                install();
                if (!diagnostics.ready) {
                    installTimer = browserRuntime.scheduleTimeout(retryInstall, 250);
                }
            };
            installTimer = browserRuntime.scheduleTimeout(retryInstall, 250);
        }
    }

    function stop() {
        searchControlsOwner.stop();
        if (installTimer !== null) {
            browserRuntime.clearScheduledTimeout(installTimer);
            installTimer = null;
        }
    }

    const api = Object.freeze({
        start,
        stop,
        install,
        applyUserAvatarUpdateToStore(payload) {
            return applyUserAvatarUpdateToStore(runtimeObject.chatServices || null, payload);
        },
        applyUserDisplayNameUpdateToStore(payload) {
            return applyUserDisplayNameUpdateToStore(runtimeObject.chatServices || null, payload);
        },
        getDiagnostics() {
            refreshInstalledTargets();
            return clone(diagnostics);
        }
    });

    start();
    return api;
}
