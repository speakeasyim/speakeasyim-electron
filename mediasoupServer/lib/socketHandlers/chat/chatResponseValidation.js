const ONLINE_USERS_DTO_FIELDS = Object.freeze(['users', 'onlineOnly']);
const ONLINE_USER_DTO_FIELDS = Object.freeze([
    'id',
    'name',
    'displayName',
    'avatarUrl',
    'online'
]);
const ROOM_MEMBER_DTO_FIELDS = Object.freeze(['roomId', 'userId', 'role', 'userDisplayName']);
const ROOM_MEMBER_LIST_DTO_FIELDS = Object.freeze(['roomId', 'members']);
const CHAT_MESSAGE_DELETED_FOR_ME_DTO_FIELDS = Object.freeze(['messageId', 'roomId']);
const CHAT_PERMISSIONS_RESOLVED_DTO_FIELDS = Object.freeze(['roomId', 'canDeleteOwn', 'canDeleteAny', 'chatPolicyRevision', 'allowReactions', 'allowReplies', 'allowEdits', 'editTimeLimitMinutes', 'maxMessageLength']);
const ROOM_CHAT_POLICY_CHANGED_DTO_FIELDS = Object.freeze(['roomId', 'chatPolicyRevision', 'allowReactions', 'allowReplies', 'allowEdits', 'editTimeLimitMinutes', 'maxMessageLength']);
export {
    assertRoomPolicyMemberRemovedDTO
} from '../../../../shared/chatDtoContract.mjs';

function assertExactObject(value, label, allowedFields) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${label} must be an object`);
    }

    const allowed = new Set(allowedFields);
    const unexpected = Object.keys(value).filter((fieldName) => !allowed.has(fieldName));
    if (unexpected.length > 0) {
        throw new Error(`${label} contains unsupported field(s): ${unexpected.join(', ')}`);
    }
    return value;
}

function requireString(value, label) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`${label} must be a non-empty string`);
    }
}

function requireNullableString(value, label) {
    if (value !== null && typeof value !== 'string') {
        throw new Error(`${label} must be a string or null`);
    }
}

export function assertOnlineUserDTO(user, label = 'OnlineUserDTO') {
    assertExactObject(user, label, ONLINE_USER_DTO_FIELDS);
    requireString(user.id, `${label}.id`);
    requireString(user.name, `${label}.name`);
    requireNullableString(user.displayName, `${label}.displayName`);
    requireNullableString(user.avatarUrl, `${label}.avatarUrl`);
    if (typeof user.online !== 'boolean') {
        throw new Error(`${label}.online must be a boolean`);
    }
    return user;
}

export function assertOnlineUsersDTO(data, label = 'OnlineUsersDTO') {
    assertExactObject(data, label, ONLINE_USERS_DTO_FIELDS);
    if (!Array.isArray(data.users)) {
        throw new Error(`${label}.users must be an array`);
    }
    if (typeof data.onlineOnly !== 'boolean') {
        throw new Error(`${label}.onlineOnly must be a boolean`);
    }
    data.users.forEach((user, index) => assertOnlineUserDTO(user, `${label}.users[${index}]`));
    return data;
}

export function assertRoomMemberDTO(member, label = 'RoomMemberDTO') {
    assertExactObject(member, label, ROOM_MEMBER_DTO_FIELDS);
    requireString(member.roomId, `${label}.roomId`);
    requireString(member.userId, `${label}.userId`);
    requireString(member.role, `${label}.role`);
    requireString(member.userDisplayName, `${label}.userDisplayName`);
    return member;
}

export function assertRoomMemberListDTO(data, label = 'RoomMemberListDTO') {
    assertExactObject(data, label, ROOM_MEMBER_LIST_DTO_FIELDS);
    requireString(data.roomId, `${label}.roomId`);
    if (!Array.isArray(data.members)) {
        throw new Error(`${label}.members must be an array`);
    }
    data.members.forEach((member, index) => assertRoomMemberDTO(member, `${label}.members[${index}]`));
    return data;
}

export function assertChatMessageDeletedForMeDTO(data, label = 'ChatMessageDeletedForMeDTO') {
    assertExactObject(data, label, CHAT_MESSAGE_DELETED_FOR_ME_DTO_FIELDS);
    requireString(data.messageId, `${label}.messageId`);
    requireString(data.roomId, `${label}.roomId`);
    return data;
}

export function assertChatPermissionsResolvedDTO(data, label = 'ChatPermissionsResolvedDTO') {
    assertExactObject(data, label, CHAT_PERMISSIONS_RESOLVED_DTO_FIELDS);
    requireString(data.roomId, `${label}.roomId`);
    if (typeof data.canDeleteOwn !== 'boolean') {
        throw new Error(`${label}.canDeleteOwn must be a boolean`);
    }
    if (typeof data.canDeleteAny !== 'boolean') {
        throw new Error(`${label}.canDeleteAny must be a boolean`);
    }
    assertRoomChatPolicyFields(data, label);
    return data;
}

function assertRoomChatPolicyFields(data, label) {
    if (!Number.isSafeInteger(data.chatPolicyRevision) || data.chatPolicyRevision < 0) throw new Error(`${label}.chatPolicyRevision must be a non-negative integer`);
    for (const field of ['allowReactions', 'allowReplies', 'allowEdits']) {
        if (typeof data[field] !== 'boolean') throw new Error(`${label}.${field} must be a boolean`);
    }
    if (!Number.isSafeInteger(data.editTimeLimitMinutes) || data.editTimeLimitMinutes < 0) throw new Error(`${label}.editTimeLimitMinutes must be a non-negative integer`);
    if (!Number.isSafeInteger(data.maxMessageLength) || data.maxMessageLength < 1) throw new Error(`${label}.maxMessageLength must be a positive integer`);
    return data;
}

export function assertRoomChatPolicyChangedDTO(data, label = 'RoomChatPolicyChangedDTO') {
    assertExactObject(data, label, ROOM_CHAT_POLICY_CHANGED_DTO_FIELDS);
    requireString(data.roomId, `${label}.roomId`);
    return assertRoomChatPolicyFields(data, label);
}
