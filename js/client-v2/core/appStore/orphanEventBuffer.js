import { clone, normalizeId } from './internal.js';

export const MESSAGE_MUTATION_EVENTS = new Set([
    'chatMessageEdited',
    'chatMessageDeleted',
    'chatMessageDeletedForMe',
    'chatMessageHidden',
    'reactionAdded',
    'reactionRemoved',
    'fileUploaded',
    'messageFileAttached',
    'messageAttachments',
    'fileAttachmentDeleted',
    'linkPreview',
    'linkPreviewResponse',
    'pollVoteUpdate',
    'pollVoteResult',
    'pollResults',
    'pollClosed'
]);

export const FORUM_THREAD_MUTATION_EVENTS = new Set(['forumThreadUpdated', 'forumThreadDeleted']);

const COLLECTION_MUTATION_FIELDS = {
    reactionAdded: 'reactions',
    reactionRemoved: 'reactions',
    fileUploaded: 'attachments',
    messageFileAttached: 'attachments',
    fileAttachmentDeleted: 'attachments',
    linkPreview: 'linkPreviews',
    linkPreviewResponse: 'linkPreviews'
};

const COLLECTION_FIELDS = new Set(['reactions', 'attachments', 'linkPreviews']);

function emptyProtection() {
    return { patch: {}, disposition: null, collectionMutations: [], fieldOrders: {}, fieldVersions: {}, collectionBases: {} };
}

function mutationClassRank(eventName) {
    return ['chatMessageDeleted', 'chatMessageDeletedForMe', 'chatMessageHidden', 'forumThreadDeleted'].includes(eventName) ? 2 : 1;
}

function withMutationEntry(index, roomId, messageId, entry, scope = 'message') {
    const previous = index[roomId]?.[messageId] || {};
    return {
        ...index,
        [roomId]: {
            ...(index[roomId] || {}),
            [messageId]: scope === 'message' ? { ...previous, ...entry } : { ...previous, [scope]: entry }
        }
    };
}

export function admitMessageMutation(index, roomId, messageId, eventName, dto, admissionRevision, domain) {
    if (domain !== 'chat' && domain !== 'forum') {
        throw new Error('[ClientV2] Message mutation admission requires a chat or forum domain');
    }
    const scope = domain === 'chat' ? 'message' : 'forumMessage';
    return admitMutation(index, roomId, messageId, eventName, dto, admissionRevision, scope, MESSAGE_MUTATION_EVENTS);
}

export function admitForumThreadMutation(index, roomId, threadId, eventName, dto, admissionRevision) {
    return admitMutation(index, roomId, threadId, eventName, dto, admissionRevision, 'forumThread', FORUM_THREAD_MUTATION_EVENTS);
}

function admitMutation(index, roomId, messageId, eventName, dto, admissionRevision, scope, events) {
    const normalizedRoomId = normalizeId(roomId);
    const normalizedMessageId = normalizeId(messageId);
    if (!normalizedRoomId || !normalizedMessageId || !events.has(eventName)) {
        throw new Error('[ClientV2] Message mutation admission requires canonical roomId, messageId and eventName');
    }
    const cell = index[normalizedRoomId]?.[normalizedMessageId];
    const previous = scope === 'message' ? (cell?.order ? cell : null) : cell?.[scope];
    if (eventName === 'chatMessageHidden' &&
        (previous?.protectedFields.disposition === 'hidden' ||
        previous?.pending.some(mutation => mutation.eventName === 'chatMessageHidden'))) {
        return index;
    }
    const order = { classRank: mutationClassRank(eventName), admissionRevision };
    if (previous?.order.classRank === 2 && order.classRank < 2) {
        return index;
    }
    return withMutationEntry(index, normalizedRoomId, normalizedMessageId, {
        order,
        pending: [...(previous?.pending || []), { order, eventName, dto: clone(dto) }],
        protectedFields: previous?.protectedFields || emptyProtection()
    }, scope);
}

function compareMutationOrders(left, right) {
    return left.classRank - right.classRank || left.admissionRevision - right.admissionRevision;
}

function protectEffect(protectedFields, effect, mutation, versionField) {
    const incrementalField = COLLECTION_MUTATION_FIELDS[mutation.eventName];
    const versionPatch = mutation.protectedFields ? mutation.protectedFields.patch : effect.patch;
    const version = versionPatch[mutation.order.classRank === 2 && versionField === 'editedAt' ? 'deletedAt' : versionField];
    const acceptedPatch = Object.fromEntries(Object.entries(effect.patch).filter(([field]) =>
        !protectedFields.fieldOrders[field] ||
        compareMutationOrders(mutation.order, protectedFields.fieldOrders[field]) >= 0));
    const replacedFields = new Set(Object.keys(acceptedPatch).filter((field) =>
        COLLECTION_FIELDS.has(field) && field !== incrementalField));
    const collectionMutations = protectedFields.collectionMutations.filter((operation) =>
        !replacedFields.has(COLLECTION_MUTATION_FIELDS[operation.eventName]) ||
        compareMutationOrders(operation.order, mutation.order) > 0);
    if (incrementalField && Object.hasOwn(acceptedPatch, incrementalField)) {
        collectionMutations.push(clone(mutation));
    }
    return {
        ...protectedFields,
        patch: { ...protectedFields.patch, ...clone(acceptedPatch) },
        disposition: effect.disposition || protectedFields.disposition,
        fieldOrders: {
            ...protectedFields.fieldOrders,
            ...Object.fromEntries(Object.keys(acceptedPatch).map((field) => [field, mutation.order]))
        },
        fieldVersions: {
            ...protectedFields.fieldVersions,
            ...Object.fromEntries(Object.keys(acceptedPatch)
                .filter(() => version != null && Number.isFinite(new Date(version).getTime()))
                .map((field) => [field, version]))
        },
        collectionBases: {
            ...protectedFields.collectionBases,
            ...Object.fromEntries(Array.from(replacedFields, (field) =>
                [field, { order: mutation.order, value: clone(acceptedPatch[field]) }]))
        },
        collectionMutations
    };
}

function incomingVersionSupersedes(protectedVersionTime, incomingVersionTime, protectedPatch, field) {
    if (!Number.isFinite(protectedVersionTime)) {
        return true;
    }
    if (incomingVersionTime > protectedVersionTime) {
        return true;
    }
    return incomingVersionTime === protectedVersionTime && !Object.hasOwn(protectedPatch, field);
}

export function materializeMessageMutations(index, roomId, messageId, message, incomingProtection, applyMutation, reconcileCollections, scope = 'message') {
    const versionField = scope === 'forumThread' ? 'updatedAt' : 'editedAt';
    const normalizedRoomId = normalizeId(roomId);
    const normalizedMessageId = normalizeId(messageId);
    const cell = index[normalizedRoomId]?.[normalizedMessageId];
    const previous = scope === 'message' ? (cell?.order ? cell : null) : cell?.[scope];
    let entry = previous || (incomingProtection && { ...incomingProtection, pending: [] });
    if (!entry) {
        return { message, mutationIndexByRoomId: index };
    }
    let protectedFields = previous?.protectedFields || emptyProtection();
    const reconciledFields = new Set(reconcileCollections && !protectedFields.disposition
        ? protectedFields.collectionMutations.map((mutation) => COLLECTION_MUTATION_FIELDS[mutation.eventName])
        : []);
    const projectionPatch = Object.fromEntries(Object.entries(protectedFields.patch)
        .filter(([field]) => !reconciledFields.has(field)));
    let materialized = protectedFields.disposition === 'hidden'
        ? null
        : { ...message, ...clone(projectionPatch) };
    if (reconciledFields.size > 0) {
        for (const field of reconciledFields) {
            const baseline = protectedFields.collectionBases[field];
            if (baseline) {
                materialized = { ...materialized, [field]: clone(baseline.value) };
            }
        }
        for (const mutation of [...protectedFields.collectionMutations].sort((left, right) =>
            compareMutationOrders(left.order, right.order))) {
            const baseline = protectedFields.collectionBases[COLLECTION_MUTATION_FIELDS[mutation.eventName]];
            if (!baseline || compareMutationOrders(mutation.order, baseline.order) > 0) {
                materialized = applyMutation(materialized, mutation.eventName, mutation.dto).message;
            }
        }
        protectedFields = {
            ...protectedFields,
            patch: {
                ...protectedFields.patch,
                ...Object.fromEntries(Array.from(reconciledFields, (field) => [field, clone(materialized[field])]))
            }
        };
    }
    for (const pending of [...entry.pending].sort((left, right) => compareMutationOrders(left.order, right.order))) {
        if (protectedFields.disposition === 'hidden' ||
            (protectedFields.disposition === 'deleted' && pending.order.classRank < 2)) {
            continue;
        }
        const effect = applyMutation(materialized, pending.eventName, pending.dto);
        protectedFields = protectEffect(protectedFields, effect, pending, versionField);
        materialized = effect.message === null ? null : { ...materialized, ...clone(protectedFields.patch) };
    }
    if (incomingProtection && protectedFields.disposition !== 'hidden') {
        const incomingVersionField = incomingProtection.order.classRank === 2 && scope !== 'forumThread' ? 'deletedAt' : versionField;
        const incomingVersionTime = new Date(incomingProtection.protectedFields.patch[incomingVersionField]).getTime();
        const acceptedPatch = Object.fromEntries(Object.entries(incomingProtection.protectedFields.patch)
            .filter(([field]) => {
                const fieldOrder = protectedFields.fieldOrders[field];
                if (protectedFields.disposition === 'deleted' && incomingProtection.order.classRank < 2) {
                    return false;
                }
                if (fieldOrder && incomingProtection.order.classRank > fieldOrder.classRank) {
                    return true;
                }
                if (fieldOrder && compareMutationOrders(incomingProtection.order, fieldOrder) < 0) {
                    return false;
                }
                const protectedVersionTime = new Date(protectedFields.fieldVersions[field] ?? protectedFields.patch[incomingVersionField]).getTime();
                return incomingVersionSupersedes(protectedVersionTime, incomingVersionTime, protectedFields.patch, field);
            }));
        if (Object.keys(acceptedPatch).length > 0) {
            entry = {
                ...entry,
                order: compareMutationOrders(entry.order, incomingProtection.order) > 0
                    ? entry.order : incomingProtection.order
            };
            protectedFields = protectEffect(protectedFields, {
                ...incomingProtection.protectedFields, patch: acceptedPatch
            }, incomingProtection, versionField);
            materialized = { ...materialized, ...clone(protectedFields.patch) };
        }
    }
    if (reconciledFields.size > 0 && !protectedFields.disposition) {
        protectedFields = {
            ...protectedFields,
            patch: {
                ...protectedFields.patch,
                ...Object.fromEntries(Array.from(reconciledFields, (field) => [field, clone(materialized[field])]))
            }
        };
    }
    return {
        message: materialized,
        mutationIndexByRoomId: entry === previous && entry.pending.length === 0 && protectedFields === previous.protectedFields
            ? index
            : withMutationEntry(index, normalizedRoomId, normalizedMessageId, {
                ...entry,
                pending: [],
                protectedFields
            }, scope)
    };
}
