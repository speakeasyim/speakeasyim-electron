import { buildAdminAuthHeaders } from './api.js';
import {
    normalizeCustomEmojiAssetPath,
    normalizeServerIconAssetPath
} from '/client-js/utils/AuthenticatedAssetPath.js';

const customEmojiPreviewBlobUrls = new Map();
const serverIconPreviewBlobUrls = new Map();

export function revokeCustomEmojiPreviews() {
    for (const blobUrl of customEmojiPreviewBlobUrls.values()) {
        try {
            URL.revokeObjectURL(blobUrl);
        } catch (_) {}
    }
    customEmojiPreviewBlobUrls.clear();
}

export function revokeServerIconPreviews() {
    for (const blobUrl of serverIconPreviewBlobUrls.values()) {
        try {
            URL.revokeObjectURL(blobUrl);
        } catch (_) {}
    }
    serverIconPreviewBlobUrls.clear();
}

async function hydratePreviews({ rootElement, selector, normalizePath, blobUrlCache, warnLabel }) {
    if (!rootElement) {
        return;
    }

    const previewImages = rootElement.querySelectorAll(selector);
    if (previewImages.length === 0) {
        return;
    }

    const pendingLoads = [];
    for (const img of previewImages) {
        const sourcePath = normalizePath(img.dataset.authSrc);
        if (!sourcePath) {
            continue;
        }

        const cachedBlobUrl = blobUrlCache.get(sourcePath);
        if (cachedBlobUrl) {
            img.src = cachedBlobUrl;
            img.dataset.loaded = 'true';
            continue;
        }

        pendingLoads.push((async () => {
            try {
                const response = await fetch(sourcePath, {
                    method: 'GET',
                    credentials: 'include',
                    cache: 'no-cache',
                    headers: buildAdminAuthHeaders(img.dataset.mimeType || 'image/*')
                });
                if (!response.ok) {
                    throw new Error(`HTTP ${response.status}`);
                }
                const blob = await response.blob();
                const blobUrl = URL.createObjectURL(blob);
                blobUrlCache.set(sourcePath, blobUrl);
                if (img.isConnected) {
                    img.src = blobUrl;
                    img.dataset.loaded = 'true';
                }
            } catch (error) {
                console.warn(`Failed to load authenticated ${warnLabel} preview:`, error);
            }
        })());
    }

    if (pendingLoads.length > 0) {
        await Promise.allSettled(pendingLoads);
    }
}

export async function hydrateCustomEmojiPreviews(rootElement) {
    await hydratePreviews({
        rootElement,
        selector: 'img.custom-emoji-preview[data-auth-src]',
        normalizePath: normalizeCustomEmojiAssetPath,
        blobUrlCache: customEmojiPreviewBlobUrls,
        warnLabel: 'custom emoji'
    });
}

export async function hydrateServerIconPreviews(rootElement) {
    await hydratePreviews({
        rootElement,
        selector: 'img.server-icon-preview[data-auth-src]',
        normalizePath: normalizeServerIconAssetPath,
        blobUrlCache: serverIconPreviewBlobUrls,
        warnLabel: 'server icon'
    });
}
