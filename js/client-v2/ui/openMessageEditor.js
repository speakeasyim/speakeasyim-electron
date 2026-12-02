import { describeConversationRefusal } from '../shared/commandResultCopy.js';
import { workerLossLogLevel } from '../shared/preconditionErrorCodes.js';

export function openMessageEditor(button, originalText, editMessage) {
    const content = button.closest('.message-content');
    const existing = content.querySelector('.message-edit-input');
    if (existing) {
        existing.focus();
        return;
    }

    const doc = button.ownerDocument;
    const form = doc.createElement('form');
    form.className = 'message-edit-form';
    form.setAttribute('aria-label', 'Edit message');
    const input = doc.createElement('textarea');
    input.className = 'message-edit-input';
    input.setAttribute('aria-label', 'Edit message');
    input.value = originalText;
    const actions = doc.createElement('div');
    actions.className = 'message-edit-actions';
    const save = doc.createElement('button');
    save.className = 'edit-save-btn';
    save.type = 'submit';
    save.textContent = 'Save';
    const cancel = doc.createElement('button');
    cancel.className = 'edit-cancel-btn';
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    const status = doc.createElement('div');
    status.setAttribute('role', 'status');
    actions.append(save, cancel);
    form.append(input, actions, status);
    content.querySelector('.message-text').after(form);
    input.focus();
    if (typeof input.setSelectionRange === 'function') {
        input.setSelectionRange(input.value.length, input.value.length);
    }

    function close() {
        const restoreFocus = form.contains(doc.activeElement) || doc.activeElement === doc.body;
        form.remove();
        if (restoreFocus && button?.isConnected) button.focus();
    }
    cancel.addEventListener('click', close);
    form.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !cancel.disabled) {
            event.preventDefault();
            close();
        } else if (event.target === input && event.key === 'Enter' && !event.shiftKey
            && !event.metaKey && !event.ctrlKey && !event.isComposing) {
            event.preventDefault();
            form.requestSubmit();
        }
    });
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (save.disabled || !form.isConnected) return;
        if (button.disabled || button.hidden) {
            status.textContent = 'Editing is unavailable in this conversation.';
            return;
        }
        const text = input.value.trim();
        if (!text) {
            status.textContent = 'Enter a message before saving.';
            input.focus();
            return;
        }
        if (text === originalText.trim()) {
            close();
            return;
        }
        input.readOnly = true;
        save.disabled = true;
        cancel.disabled = true;
        status.textContent = 'Saving…';
        try {
            const result = await editMessage(text);
            if (result.outcome === 'refused') {
                status.textContent = result.message ?? describeConversationRefusal(result).text;
            } else if (result.outcome === 'unavailable') {
                status.textContent = 'This conversation is unavailable for editing.';
            } else {
                close();
            }
        } catch (error) {
            console[workerLossLogLevel(error)]('[ClientV2] Message edit failed', error);
            status.textContent = 'Couldn’t save your edit. Try again.';
        } finally {
            input.readOnly = false;
            save.disabled = false;
            cancel.disabled = false;
            if (form.isConnected && !form.contains(doc.activeElement)) input.focus();
        }
    });
}
