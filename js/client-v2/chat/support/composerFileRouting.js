const EDITABLE_TEXT_SELECTOR = 'textarea, input:not([type="file"]), [contenteditable="true"]';
const NO_FILE_TARGET = Object.freeze({ kind: 'none' });

export const COMPOSER_FILE_TARGET_NOTICE = 'Files can be added in a text room, or in a forum post or reply.';
export const CHAT_ROOM_REQUIRED_NOTICE = 'Open a text room first to attach files.';

function asElement(target) {
    return typeof target?.closest === 'function' ? target : null;
}

function isSubtabActive(documentObject, subtabId) {
    return documentObject.getElementById(subtabId)?.classList?.contains('active') === true;
}

function isChatSurfaceTarget(documentObject, target) {
    if (target === documentObject.body) {
        return true;
    }
    if (target === documentObject.documentElement) {
        return true;
    }
    return Boolean(asElement(target)?.closest('#chatView'));
}

function isEditableTextTarget(target) {
    return Boolean(asElement(target)?.closest(EDITABLE_TEXT_SELECTOR));
}

function collectClipboardFiles(clipboardData) {
    if (clipboardData.files?.length > 0) {
        return Array.from(clipboardData.files);
    }
    const files = [];
    for (const item of Array.from(clipboardData.items || [])) {
        if (item.kind !== 'file') {
            continue;
        }
        const file = item.getAsFile();
        if (file) {
            files.push(file);
        }
    }
    return files;
}

export function resolveComposerFileTarget(documentObject, target) {
    const element = asElement(target);
    if (isSubtabActive(documentObject, 'forumSubtab')) {
        if (element?.closest('#forumThreadForm')) {
            return { kind: 'forum', name: 'thread' };
        }
        if (element?.closest('#forumReplyForm')) {
            return { kind: 'forum', name: 'reply' };
        }
        return NO_FILE_TARGET;
    }
    if (isSubtabActive(documentObject, 'textChatSubtab') && isChatSurfaceTarget(documentObject, target)) {
        return { kind: 'chat' };
    }
    return NO_FILE_TARGET;
}

export function routeDocumentPaste(event, { documentObject, getChatServices, getForumView, showNotice }) {
    const clipboardData = event.clipboardData;
    if (!clipboardData) {
        return;
    }
    const files = collectClipboardFiles(clipboardData);
    if (files.length === 0) {
        return;
    }
    const editable = isEditableTextTarget(event.target);
    if (editable && clipboardData.getData('text/plain').trim()) {
        return;
    }
    const target = resolveComposerFileTarget(documentObject, event.target);
    if (target.kind === 'chat') {
        event.preventDefault();
        const chatServices = getChatServices();
        if (!chatServices || !chatServices.handlePasteEvent(event)) {
            showNotice(CHAT_ROOM_REQUIRED_NOTICE);
        }
        return;
    }
    if (target.kind === 'forum') {
        event.preventDefault();
        const forumView = getForumView();
        if (!forumView) {
            throw new Error('[ClientV2] Forum file paste requires the forum view');
        }
        forumView.addForumFiles(target.name, files);
        return;
    }
    if (editable) {
        return;
    }
    event.preventDefault();
    showNotice(COMPOSER_FILE_TARGET_NOTICE);
}
