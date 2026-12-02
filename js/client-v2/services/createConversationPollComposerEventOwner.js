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
    const getState = options.getState;
    if (typeof getState !== 'function') {
        throw new Error('[ClientV2] createConversationPollComposerEventOwner requires getState');
    }
    const createPoll = typeof options.createPoll === 'function'
        ? options.createPoll
        : null;
    if (!createPoll) {
        throw new Error('[ClientV2] createConversationPollComposerEventOwner requires createPoll');
    }

    let started = false;
    let activeDraft = null;

    function getPollModalElements() {
        return {
            modal: browserRuntime.getElementById('chatPollModal'),
            question: browserRuntime.getElementById('chatPollQuestion'),
            options: browserRuntime.getElementById('chatPollOptions'),
            status: browserRuntime.getElementById('chatPollStatus'),
            submit: browserRuntime.getElementById('btn_createChatPoll')
        };
    }

    function isCurrentDraft(draft) {
        if (activeDraft !== draft) return false;
        const state = getState();
        return draft.roomId === state.conversations.activeRoomId
            && draft.profileId === state.serverProfiles.activeProfileId
            && draft.userId === state.session.currentUser?.id
            && draft.generation === state.bootstrap.remoteResetCount;
    }

    function discardIfContextChanged() {
        if (activeDraft && !isCurrentDraft(activeDraft)) discardDraft();
    }

    function setFormLocked(elements, locked) {
        if (elements.question) elements.question.readOnly = locked;
        if (elements.options) elements.options.readOnly = locked;
        if (elements.submit) elements.submit.disabled = locked;
    }

    function handlePollComposerKeydown(event) {
        if (activeDraft && event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            discardDraft();
        }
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
            discardDraft(elements);
            const state = getState();
            activeDraft = {
                roomId: state.conversations.activeRoomId,
                profileId: state.serverProfiles.activeProfileId,
                userId: state.session.currentUser?.id,
                generation: state.bootstrap.remoteResetCount
            };
            if (!activeDraft.roomId || !activeDraft.profileId || !activeDraft.userId) {
                setFormLocked(elements, true);
                if (elements.status) elements.status.textContent = 'Open a room before creating a poll.';
            }
            elements.modal.style.display = 'flex';
            elements.question?.focus?.();
            return;
        }
        if (closest('#btn_cancelChatPoll') || target?.id === 'chatPollModal') {
            event.preventDefault();
            event.stopPropagation();
            discardDraft();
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
        discardIfContextChanged();
        const draft = activeDraft;
        if (!draft || !elements.submit || elements.submit.disabled) return;
        const { roomId } = draft;
        const question = normalizeText(elements.question?.value);
        const options = String(elements.options?.value || '')
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
        if (!question || options.length < 2) {
            setStatus('A poll needs a question and at least two options.');
            return;
        }
        setFormLocked(elements, true);
        try {
            const result = await createPoll({ roomId, question, options });
            if (!isCurrentDraft(draft)) return;
            if (result.outcome === 'refused') {
                setStatus(describeConversationRefusal(result).text);
                return;
            }
            if (result.status === 'indeterminate') {
                setStatus('Not confirmed yet. Check the conversation before sending this poll again.');
                return;
            }
            if (result.status !== 'queued' && result.success !== true) throw new TypeError('Invalid poll command result');
            discardDraft(elements);
        } catch (error) {
            const normalized = normalizeError(error);
            console.debug('[ClientV2] Poll modal submit failed', {
                roomId,
                optionCount: options.length,
                error: normalized?.message || null,
                code: normalized?.code || null
            });
            if (isCurrentDraft(draft)) setStatus(normalized.message);
        } finally {
            if (isCurrentDraft(draft)) setFormLocked(elements, false);
        }
    }

    function discardDraft(elements = getPollModalElements()) {
        activeDraft = null;
        setFormLocked(elements, false);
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
        browserRuntime.addDocumentEventListener('keydown', handlePollComposerKeydown, true);
        started = true;
    }

    function stop() {
        if (!started) {
            return;
        }
        browserRuntime.removeDocumentEventListener('click', handlePollComposerClick, true);
        browserRuntime.removeDocumentEventListener('keydown', handlePollComposerKeydown, true);
        discardDraft();
        started = false;
    }

    const api = Object.freeze({
        start,
        stop,
        discardIfContextChanged,
        discardDraft
    });

    start();
    return api;
}
