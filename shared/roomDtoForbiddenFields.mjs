export const FORBIDDEN_ROOM_DTO_FIELDS = Object.freeze([
    'id',
    'conversationId',
    'channelId',
    'chatChannelId',
    'channelType',
    'channel_id',
    'chat_channel_id',
    'chat_channel_type',
    'channelPermissions',
    'roomPermissions'
]);

const FORBIDDEN_ROOM_DTO_FIELD_SET = new Set(FORBIDDEN_ROOM_DTO_FIELDS);

function isObject(value) {
    return value && typeof value === 'object';
}

function formatPath(path, key) {
    return path ? `${path}.${key}` : key;
}

export function getForbiddenRoomDTOFields() {
    return [...FORBIDDEN_ROOM_DTO_FIELDS];
}

export function createForbiddenRoomDTOFieldSet() {
    return new Set(FORBIDDEN_ROOM_DTO_FIELDS);
}

export function findForbiddenRoomDTOFields(value, options = {}) {
    const {
        path = '',
        recursive = true
    } = options;

    if (!isObject(value)) {
        return [];
    }
    if (Array.isArray(value)) {
        if (!recursive) {
            return [];
        }
        return value.flatMap((entry, index) => findForbiddenRoomDTOFields(entry, {
            path: `${path}[${index}]`,
            recursive
        }));
    }

    const hits = [];
    for (const [key, entry] of Object.entries(value)) {
        const nextPath = formatPath(path, key);
        if (FORBIDDEN_ROOM_DTO_FIELD_SET.has(key)) {
            hits.push(nextPath);
        }
        if (recursive && isObject(entry)) {
            hits.push(...findForbiddenRoomDTOFields(entry, {
                path: nextPath,
                recursive
            }));
        }
    }
    return hits;
}

export function assertNoForbiddenRoomDTOFields(value, label, options = {}) {
    const hits = findForbiddenRoomDTOFields(value, options);
    if (hits.length > 0) {
        throw new Error(`${label} must not include forbidden room DTO field(s): ${hits.join(', ')}`);
    }
}
