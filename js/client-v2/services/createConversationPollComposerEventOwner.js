import { describeConversationRefusal } from '../shared/commandResultCopy.js';
function normalizeId(value) {
    const normalized = (value ?? '');
    return normalized || null;
}

function normalizeText(value) {
    return String(value ?? '').trim();
}

function normalizeError(error) {
    return {
        name: error?.name || 'Error',
        message: error?.message || String(error),
        code: normalizeId(error?.code)
    };
}

export function createConversationPollComposerEventOwner(options = {}) {
    const browserRuntime = options.browserRuntime;
    if (!browserRuntime || typeof browserRuntime !== 'object') {
        throw new Error('[ClientV2] createConversationPollComposerEventOwner requires browserRuntime');
    }
    for (const methodName of [
        'getElementById',
        'addDocumentEventListener',
        'removeDocumentEventListener'
    ]) {
        if (typeof browserRuntime[methodName] !== 'function') {
            throw new Error(`[ClientV2] createConversationPollComposerEventOwner browserRuntime requires ${methodName}()`);
        }
    }
    const getActiveRoomId = typeof options.getActiveRoomId === 'function'
        ? options.getActiveRoomId
        : null;
    if (!getActiveRoomId) {
        throw new Error('[ClientV2] createConversationPollComposerEventOwner requires getActiveRoomId');
    }
    const createPoll = typeof options.createPoll === 'function'
        ? options.createPoll
        : null;
    if (!createPoll) {
        throw new Error('[ClientV2] createConversationPollComposerEventOwner requires createPoll');
    }

    let started = false;

    function getPollModalElements() {
        return {
            modal: browserRuntime.getElementById('chatPollModal'),
            question: browserRuntime.getElementById('chatPollQuestion'),
            options: browserRuntime.getElementById('chatPollOptions'),
            status: browserRuntime.getElementById('chatPollStatus')
        };
    }

    function handlePollComposerClick(event) {
        const target = event?.target || null;
        const closest = (selector) => (
            target && typeof target.closest === 'function' ? target.closest(selector) : null
        );
        if (closest('#btn_createPoll')) {
            event.preventDefault();
            event.stopPropagation();
            const elements = getPollModalElements();
            if (!elements.modal) {
                return;
            }
            if (elements.status) {
                elements.status.textContent = '';
            }
            elements.modal.style.display = 'flex';
            elements.question?.focus?.();
            return;
        }
        if (closest('#btn_cancelChatPoll')) {
            event.preventDefault();
            event.stopPropagation();
            const elements = getPollModalElements();
            if (elements.modal) {
                elements.modal.style.display = 'none';
            }
            return;
        }
        if (closest('#btn_createChatPoll')) {
            event.preventDefault();
            event.stopPropagation();
            void submitPollModal();
        }
    }

    async function submitPollModal() {
        const elements = getPollModalElements();
        const setStatus = (message) => {
            if (elements.status) {
                elements.status.textContent = message;
            }
        };
        const roomId = getActiveRoomId();
        if (!roomId) {
            setStatus('Open a room before creating a poll.');
            return;
        }
        const question = normalizeText(elements.question?.value);
        const options = String(elements.options?.value || '')
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
        if (!question || options.length < 2) {
            setStatus('A poll needs a question and at least two options.');
            return;
        }
        const button = browserRuntime.getElementById('btn_createChatPoll');
        if (button) button.disabled = true;
        try {
            const result = await createPoll({ roomId, question, options });
            if (result.outcome === 'refused') {
                setStatus(describeConversationRefusal(result).text);
                return;
            }
            if (result.status === 'indeterminate') {
                setStatus('Not confirmed yet. Check the conversation before sending this poll again.');
                return;
            }
            if (result.status !== 'queued' && result.success !== true) throw new TypeError('Invalid poll command result');
            if (elements.question) {
                elements.question.value = '';
            }
            if (elements.options) {
                elements.options.value = '';
            }
            if (elements.modal) {
                elements.modal.style.display = 'none';
            }
        } catch (error) {
            const normalized = normalizeError(error);
            console.debug('[ClientV2] Poll modal submit failed', {
                roomId,
                question,
                optionCount: options.length,
                error: normalized?.message || null,
                code: normalized?.code || null
            });
            setStatus(normalized?.message || 'Failed to create poll');
        } finally {
            if (button) button.disabled = false;
        }
    }

    function discardDraft() {
        const elements = getPollModalElements();
        if (elements.question) elements.question.value = '';
        if (elements.options) elements.options.value = '';
        if (elements.status) elements.status.textContent = '';
        if (elements.modal) elements.modal.style.display = 'none';
    }

    function start() {
        if (started) {
            return;
        }
        browserRuntime.addDocumentEventListener('click', handlePollComposerClick, true);
        started = true;
    }

    function stop() {
        if (!started) {
            return;
        }
        browserRuntime.removeDocumentEventListener('click', handlePollComposerClick, true);
        started = false;
    }

    const api = Object.freeze({
        start,
        stop,
        discardDraft
    });

    start();
    return api;
}
