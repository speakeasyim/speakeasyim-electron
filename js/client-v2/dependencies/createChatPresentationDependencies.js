import { AttachmentBlobCache } from '../chat/support/AttachmentBlobCache.js';
import { EmojiPickerController } from '../../shared/chat/EmojiPickerController.js';
import { InputController } from '../../shared/chat/InputController.js';
import { ReactionsController } from '../../shared/chat/ReactionsController.js';
import { EmbedController } from '../chat/support/EmbedController.js';
import { FileAttachmentController } from '../chat/support/FileAttachmentController.js';
import { MediaPlaybackController } from '../chat/support/MediaPlaybackController.js';
import { MessageRenderer } from '../../shared/chat/MessageRenderer.js';
import { ExternalUrlPolicy } from '../../utils/ExternalUrlPolicy.js';
import { createMarkdownRenderer } from '../chat/support/Markdown.js';
import { AuthenticatedAssetPath } from '../../utils/AuthenticatedAssetPath.js';

const CHAT_VENDOR_SCRIPTS = Object.freeze([
    Object.freeze({
        src: 'vendor/marked.min.js',
        name: 'marked',
        validate: (runtimeObject) => (
            runtimeObject.marked
            && typeof runtimeObject.marked.parse === 'function'
            && typeof runtimeObject.marked.setOptions === 'function'
        )
    }),
    Object.freeze({
        src: 'vendor/purify.min.js',
        name: 'DOMPurify',
        validate: (runtimeObject) => (
            runtimeObject.DOMPurify
            && typeof runtimeObject.DOMPurify.sanitize === 'function'
            && typeof runtimeObject.DOMPurify.addHook === 'function'
        )
    }),
    Object.freeze({
        src: 'vendor/highlight.min.js',
        name: 'hljs',
        validate: (runtimeObject) => (
            runtimeObject.hljs
            && typeof runtimeObject.hljs.highlightAuto === 'function'
            && typeof runtimeObject.hljs.getLanguage === 'function'
        )
    }),
    Object.freeze({
        src: 'vendor/overtype.js',
        name: 'OverType',
        validate: (runtimeObject) => (
            runtimeObject.OverType
            && typeof runtimeObject.OverType === 'function'
        )
    })
]);

const vendorScriptPromises = new Map();

function requireRuntimeObject(runtimeObject) {
    if (!runtimeObject || typeof runtimeObject !== 'object') {
        throw new Error('[ClientV2] createChatPresentationDependencies requires runtimeObject');
    }
    return runtimeObject;
}

function requireBrowserRuntime(browserRuntime) {
    if (!browserRuntime || typeof browserRuntime !== 'object') {
        throw new Error('[ClientV2] createChatPresentationDependencies requires browserRuntime');
    }
    for (const methodName of ['createElement', 'appendDocumentHeadChild']) {
        if (typeof browserRuntime[methodName] !== 'function') {
            throw new Error(`[ClientV2] createChatPresentationDependencies browserRuntime requires ${methodName}()`);
        }
    }
    return browserRuntime;
}

function requireLoadedDependency(runtimeObject, entry) {
    if (entry.validate(runtimeObject) !== true) {
        throw new Error(`[ClientV2] Chat vendor dependency did not publish ${entry.name}`);
    }
}

async function loadVendorScript({ runtimeObject, browserRuntime, entry }) {
    if (entry.validate(runtimeObject) === true) {
        return;
    }

    const existingPromise = vendorScriptPromises.get(entry.src);
    if (existingPromise) {
        await existingPromise;
        requireLoadedDependency(runtimeObject, entry);
        return;
    }

    const loadPromise = new Promise((resolve, reject) => {
        const scriptElement = browserRuntime.createElement('script');
        scriptElement.type = 'text/javascript';
        scriptElement.async = false;
        scriptElement.src = entry.src;
        scriptElement.dataset.clientV2ExplicitDependency = entry.name;

        scriptElement.addEventListener('load', () => {
            try {
                requireLoadedDependency(runtimeObject, entry);
                resolve();
            } catch (error) {
                reject(error);
            }
        }, { once: true });

        scriptElement.addEventListener('error', () => {
            reject(new Error(`[ClientV2] Failed to load chat vendor dependency: ${entry.src}`));
        }, { once: true });

        browserRuntime.appendDocumentHeadChild(scriptElement);
    });

    vendorScriptPromises.set(entry.src, loadPromise);
    try {
        await loadPromise;
    } catch (error) {
        vendorScriptPromises.delete(entry.src);
        throw error;
    }
}

async function loadChatVendorDependencies({ runtimeObject, browserRuntime }) {
    for (const entry of CHAT_VENDOR_SCRIPTS) {
        await loadVendorScript({ runtimeObject, browserRuntime, entry });
    }
}

function requireToolbarButtons(runtimeObject) {
    const toolbarButtons = runtimeObject.toolbarButtons;
    if (!toolbarButtons || typeof toolbarButtons !== 'object') {
        throw new Error('[ClientV2] OverType toolbarButtons dependency is required');
    }
    return toolbarButtons;
}

export async function createChatPresentationDependencies(options = {}) {
    if (!options || typeof options !== 'object') {
        throw new Error('[ClientV2] createChatPresentationDependencies requires options object');
    }

    const runtimeObject = requireRuntimeObject(options.runtimeObject);
    const browserRuntime = requireBrowserRuntime(options.browserRuntime);
    await loadChatVendorDependencies({ runtimeObject, browserRuntime });

    const markdownRenderer = createMarkdownRenderer({
        marked: runtimeObject.marked,
        domPurify: runtimeObject.DOMPurify,
        syntaxHighlighter: runtimeObject.hljs
    });
    const toolbarButtons = requireToolbarButtons(runtimeObject);

    return Object.freeze({
        source: 'client-v2-chat-presentation-dependencies',
        AttachmentBlobCacheClass: AttachmentBlobCache,
        EmojiPickerControllerClass: EmojiPickerController,
        EmbedControllerClass: EmbedController,
        FileAttachmentControllerClass: FileAttachmentController,
        MediaPlaybackControllerClass: MediaPlaybackController,
        InputControllerClass: InputController,
        ReactionsControllerClass: ReactionsController,
        messageRenderer: MessageRenderer,
        authenticatedAssetPath: AuthenticatedAssetPath,
        externalUrlPolicy: ExternalUrlPolicy,
        renderMarkdown: markdownRenderer.renderMarkdown,
        getSyntaxHighlighter: () => runtimeObject.hljs,
        getToolbarButtons: () => toolbarButtons,
        getOverType: () => runtimeObject.OverType
    });
}
