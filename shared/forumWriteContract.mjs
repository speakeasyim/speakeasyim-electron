import { inspectChatDtoStructure } from './chatDtoContract.mjs';

export const FORUM_WRITE_LIMITS = Object.freeze({
    boardNameCharacters: 120,
    boardDescriptionCharacters: 2000,
    threadTitleCharacters: 200,
    messageCharacters: 4000,
    pollQuestionCharacters: 500,
    pollOptionsCharacters: 2000,
    pollOptionCountMin: 2,
    pollOptionCountMax: 10,
    metadataBytes: 65536,
    metadataDepth: 16,
    metadataNodes: 2048
});

function normalizeRequiredText(value, label, maxCharacters) {
    const normalized = String(value ?? '').trim();
    if (!normalized) {
        throw new Error(`${label} is required`);
    }
    if (normalized.length > maxCharacters) {
        throw new Error(`${label} exceeds ${maxCharacters} characters`);
    }
    return normalized;
}

function normalizeOptionalText(value, label, maxCharacters) {
    if (value === null || value === undefined) {
        return null;
    }
    const normalized = String(value).trim();
    if (!normalized) {
        return null;
    }
    if (normalized.length > maxCharacters) {
        throw new Error(`${label} exceeds ${maxCharacters} characters`);
    }
    return normalized;
}

export function normalizeForumBoardName(value) {
    return normalizeRequiredText(value, 'forum board name', FORUM_WRITE_LIMITS.boardNameCharacters);
}

export function normalizeForumBoardDescription(value) {
    return normalizeOptionalText(value, 'forum board description', FORUM_WRITE_LIMITS.boardDescriptionCharacters);
}

export function normalizeForumThreadTitle(value) {
    return normalizeRequiredText(value, 'forum thread title', FORUM_WRITE_LIMITS.threadTitleCharacters);
}

export function normalizeForumMessage(value) {
    return normalizeRequiredText(value, 'forum message', FORUM_WRITE_LIMITS.messageCharacters);
}

export function normalizeForumPollQuestion(value) {
    return normalizeRequiredText(value, 'forum poll question', FORUM_WRITE_LIMITS.pollQuestionCharacters);
}

export function normalizeForumPollOptions(value) {
    if (!Array.isArray(value)) {
        throw new Error('forum poll options must be an array');
    }
    const options = value.map((option, index) => normalizeRequiredText(
        option,
        `forum poll option ${index}`,
        FORUM_WRITE_LIMITS.pollOptionsCharacters
    ));
    if (
        options.length < FORUM_WRITE_LIMITS.pollOptionCountMin
        || options.length > FORUM_WRITE_LIMITS.pollOptionCountMax
    ) {
        throw new Error(`forum poll requires ${FORUM_WRITE_LIMITS.pollOptionCountMin}-${FORUM_WRITE_LIMITS.pollOptionCountMax} options`);
    }
    if (options.join('\n').length > FORUM_WRITE_LIMITS.pollOptionsCharacters) {
        throw new Error(`forum poll options exceed ${FORUM_WRITE_LIMITS.pollOptionsCharacters} characters`);
    }
    return options;
}

export function normalizeForumMetadata(value) {
    if (value === null || value === undefined) {
        return null;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('forum metadata must be an object or null');
    }
    const inspection = inspectChatDtoStructure(value, {
        maxDepth: FORUM_WRITE_LIMITS.metadataDepth,
        maxNodes: FORUM_WRITE_LIMITS.metadataNodes
    });
    if (!inspection.accepted) {
        throw new Error(`forum metadata violates structural limit: ${inspection.reason}`);
    }
    const serialized = JSON.stringify(value);
    if (new TextEncoder().encode(serialized).byteLength > FORUM_WRITE_LIMITS.metadataBytes) {
        throw new Error(`forum metadata exceeds ${FORUM_WRITE_LIMITS.metadataBytes} bytes`);
    }
    return value;
}
