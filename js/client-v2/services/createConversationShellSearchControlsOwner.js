function parseSearchRegex(query) {
    let pattern = String(query || '');
    let flags = 'i';
    if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 0) {
        const lastSlash = pattern.lastIndexOf('/');
        const body = pattern.slice(1, lastSlash);
        const userFlags = pattern.slice(lastSlash + 1).replace(/[^gimsuy]/g, '');
        pattern = body;
        flags = userFlags || 'i';
    }
    return new RegExp(pattern, flags);
}

const EMPTY_SEARCH = Object.freeze({ query: '', regex: false });

function normalizeId(value) {
    return value ?? null;
}

export function createConversationShellSearchControlsOwner(options = {}) {
    const browserRuntime = options.browserRuntime;
    if (!browserRuntime || typeof browserRuntime.getElementById !== 'function') {
        throw new Error('[ClientV2] createConversationShellSearchControlsOwner requires browserRuntime.getElementById()');
    }
    const { getState, subscribe } = options;
    for (const name of ['getState', 'subscribe']) {
        if (typeof options[name] !== 'function') throw new TypeError(`[ClientV2] createConversationShellSearchControlsOwner requires ${name}`);
    }
    const dispatch = typeof options.dispatch === 'function' ? options.dispatch : null;
    if (!dispatch) {
        throw new Error('[ClientV2] createConversationShellSearchControlsOwner requires dispatch');
    }
    const recordAction = typeof options.recordAction === 'function' ? options.recordAction : null;
    if (!recordAction) {
        throw new Error('[ClientV2] createConversationShellSearchControlsOwner requires recordAction');
    }
    const normalizeError = typeof options.normalizeError === 'function' ? options.normalizeError : null;
    if (!normalizeError) {
        throw new Error('[ClientV2] createConversationShellSearchControlsOwner requires normalizeError');
    }
    const renderOwner = String(options.renderOwner || '').trim();
    if (!renderOwner) {
        throw new Error('[ClientV2] createConversationShellSearchControlsOwner requires renderOwner');
    }

    let renderedRoomId = null;
    let renderedSearch = EMPTY_SEARCH;
    let unsubscribeStore = null;
    let inputTarget = null;
    let clearTarget = null;
    let regexTarget = null;

    function syncSearchState({ query = null, regex = null, method = 'messageSearch' } = {}) {
        const roomId = normalizeId(getState().conversations?.activeRoomId);
        if (!roomId) return EMPTY_SEARCH;
        const input = browserRuntime.getElementById('messageSearch') || null;
        const regexToggle = browserRuntime.getElementById('messageSearchRegex') || null;
        const clearBtn = browserRuntime.getElementById('btn_clearSearch') || null;
        const nextQuery = query == null ? String(input?.value || '') : String(query || '');
        const nextRegex = regex == null ? regexToggle?.checked === true : regex === true;
        let error = null;
        if (nextQuery.trim() && nextRegex) {
            try {
                parseSearchRegex(nextQuery.trim());
            } catch (regexError) {
                error = normalizeError(regexError);
            }
        }
        if (input) {
            input.value = nextQuery;
            input.dataset.clientV2Owner = renderOwner;
            input.dataset.renderOwner = renderOwner;
        }
        if (regexToggle) {
            regexToggle.checked = nextRegex;
            regexToggle.dataset.clientV2Owner = renderOwner;
            regexToggle.dataset.renderOwner = renderOwner;
        }
        if (clearBtn) {
            clearBtn.dataset.clientV2Owner = renderOwner;
            clearBtn.dataset.renderOwner = renderOwner;
            clearBtn.style.display = nextQuery.trim() ? 'block' : 'none';
        }
        dispatch({
            type: 'chatShell/searchUpdated',
            payload: {
                roomId,
                query: nextQuery.trim(),
                regex: nextRegex,
                error,
                source: renderOwner,
                owner: renderOwner
            }
        });
        recordAction(method, 'client-v2-shell-state', { query: nextQuery.trim(), regex: nextRegex }, { error }, error);
        return {
            query: nextQuery.trim(),
            regex: nextRegex,
            error,
            source: renderOwner
        };
    }

    function handleSearchEvent(event, method, readState) {
        event?.stopImmediatePropagation?.();
        if (method === 'clearMessageSearch') {
            event?.preventDefault?.();
        }
        return readState();
    }

    function handleInput(event) {
        return handleSearchEvent(event, 'messageSearch', () => syncSearchState({ method: 'messageSearch' }));
    }

    function handleInputKeydown(event) {
        if (event.key !== 'Escape') {
            return;
        }
        return handleSearchEvent(event, 'clearMessageSearch', () => syncSearchState({
            query: '',
            method: 'clearMessageSearch'
        }));
    }

    function handleClearClick(event) {
        return handleSearchEvent(event, 'clearMessageSearch', () => syncSearchState({
            query: '',
            method: 'clearMessageSearch'
        }));
    }

    function handleRegexChange(event) {
        return handleSearchEvent(event, 'messageSearchRegex', () => syncSearchState({
            method: 'messageSearchRegex'
        }));
    }

    function replaceInputTarget(nextTarget) {
        if (inputTarget === nextTarget) {
            return;
        }
        if (inputTarget) {
            inputTarget.removeEventListener('input', handleInput, true);
            inputTarget.removeEventListener('keydown', handleInputKeydown, true);
        }
        inputTarget = nextTarget;
        if (inputTarget) {
            inputTarget.dataset.clientV2Owner = renderOwner;
            inputTarget.dataset.renderOwner = renderOwner;
            inputTarget.addEventListener('input', handleInput, true);
            inputTarget.addEventListener('keydown', handleInputKeydown, true);
        }
    }

    function replaceClearTarget(nextTarget) {
        if (clearTarget === nextTarget) {
            return;
        }
        if (clearTarget) {
            clearTarget.removeEventListener('click', handleClearClick, true);
        }
        clearTarget = nextTarget;
        if (clearTarget) {
            clearTarget.dataset.clientV2Owner = renderOwner;
            clearTarget.dataset.renderOwner = renderOwner;
            clearTarget.addEventListener('click', handleClearClick, true);
        }
    }

    function replaceRegexTarget(nextTarget) {
        if (regexTarget === nextTarget) {
            return;
        }
        if (regexTarget) {
            regexTarget.removeEventListener('change', handleRegexChange, true);
        }
        regexTarget = nextTarget;
        if (regexTarget) {
            regexTarget.dataset.clientV2Owner = renderOwner;
            regexTarget.dataset.renderOwner = renderOwner;
            regexTarget.addEventListener('change', handleRegexChange, true);
        }
    }

    function renderRoomSearch(roomId) {
        const search = getState().ui?.chatShell?.searchByRoomId?.[roomId] ?? EMPTY_SEARCH;
        const input = browserRuntime.getElementById('messageSearch');
        const toggle = browserRuntime.getElementById('messageSearchRegex');
        const clear = browserRuntime.getElementById('btn_clearSearch');
        if (input) {
            const unchanged = roomId === renderedRoomId && search !== EMPTY_SEARCH && input.value.trim() === search.query;
            if (!unchanged) input.value = search.query;
        }
        if (toggle) toggle.checked = search.regex;
        if (clear) clear.style.display = search.query.trim() ? 'block' : 'none';
        renderedRoomId = roomId;
        renderedSearch = search;
    }

    function stop() {
        unsubscribeStore?.();
        unsubscribeStore = null;
        renderedRoomId = null;
        renderedSearch = EMPTY_SEARCH;
        replaceInputTarget(null);
        replaceClearTarget(null);
        replaceRegexTarget(null);
    }

    function install() {
        const input = browserRuntime.getElementById('messageSearch') || null;
        if (!input) {
            stop();
            return false;
        }
        replaceInputTarget(input);
        replaceClearTarget(browserRuntime.getElementById('btn_clearSearch') || null);
        replaceRegexTarget(browserRuntime.getElementById('messageSearchRegex') || null);
        renderRoomSearch(normalizeId(getState().conversations?.activeRoomId));
        if (!unsubscribeStore) unsubscribeStore = subscribe(() => {
            const roomId = normalizeId(getState().conversations?.activeRoomId);
            const search = getState().ui?.chatShell?.searchByRoomId?.[roomId] ?? EMPTY_SEARCH;
            if (roomId !== renderedRoomId || search !== renderedSearch) renderRoomSearch(roomId);
        });
        return true;
    }

    function getDiagnostics() {
        const labels = [];
        const input = browserRuntime.getElementById('messageSearch') || null;
        const clear = browserRuntime.getElementById('btn_clearSearch') || null;
        const regex = browserRuntime.getElementById('messageSearchRegex') || null;
        if (input?.dataset?.clientV2Owner === renderOwner) labels.push('dom.messageSearch');
        if (clear?.dataset?.clientV2Owner === renderOwner) labels.push('dom.btn_clearSearch');
        if (regex?.dataset?.clientV2Owner === renderOwner) labels.push('dom.messageSearchRegex');
        return {
            ready: input !== null,
            installedTargets: labels
        };
    }

    return Object.freeze({
        install,
        stop,
        getDiagnostics
    });
}
