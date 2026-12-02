import { SocketClientError } from '../SocketClientError.js';
import Logger from '../Logger.js';
const logger = new Logger();
let droppedRequestFieldCount = 0;
export function getDroppedRequestFieldCount() { return droppedRequestFieldCount; }
import {
    assertNoForbiddenRoomDTOFields
} from '../../../shared/roomDtoForbiddenFields.mjs';
import { assertExactRoomPeerDTO, assertExactRoomPeerRosterDTO } from '../../../shared/roomDtoContract.mjs';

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

function requireNonEmptyString(value, label) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`${label} must be a non-empty string`);
    }
}

function requireBoolean(value, label) {
    if (typeof value !== 'boolean') {
        throw new Error(`${label} must be boolean`);
    }
}

export function assertExactSocketData(message, label, allowedFields, options = {}) {
    const {
        requiredFields = allowedFields
    } = options;
    const data = message?.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error(`${label} requires message.data`);
    }

    assertNoForbiddenRoomDTOFields(data, `${label} data`, { recursive: false });

    const allowed = new Set(allowedFields);
    const unexpected = Object.keys(data).filter((fieldName) => !allowed.has(fieldName));
    if (unexpected.length > 0) {
        droppedRequestFieldCount += unexpected.length;
        logger.debug('Unknown request fields dropped', { label, fields: unexpected });
    }

    for (const fieldName of requiredFields) {
        if (!Object.prototype.hasOwnProperty.call(data, fieldName)) {
            const reason = `${label} data.${fieldName} is required`;
            if (options.missingFieldCode) throw new SocketClientError(options.missingFieldCode, reason);
            throw new Error(reason);
        }
    }

    return Object.fromEntries(Object.entries(data).filter(([field]) => allowed.has(field)));
}

const JOINED_TEXT_ROOM_DTO_FIELDS = Object.freeze(['roomId', 'roomName', 'roomType', 'joined', 'peers', 'message']);
const JOINED_VOICE_ROOM_DTO_FIELDS = Object.freeze(['roomId', 'roomName', 'roomType', 'peers', 'rosterRevision']);
const ROOM_RENAMED_DTO_FIELDS = Object.freeze(['roomId', 'newName']);
const ADMIN_ROOM_RENAMED_DTO_FIELDS = Object.freeze(['roomId', 'newName', 'oldName']);
const ROOM_DELETED_DTO_FIELDS = Object.freeze(['roomId']);

export function assertJoinedRoomDTO(data, label = 'JoinedRoomDTO') {
    assertNoForbiddenRoomDTOFields(data, label, { recursive: false });
    const isTextRoomJoin = data?.joined === true;
    assertExactObject(
        data,
        label,
        isTextRoomJoin ? JOINED_TEXT_ROOM_DTO_FIELDS : JOINED_VOICE_ROOM_DTO_FIELDS
    );
    requireNonEmptyString(data.roomId, `${label}.roomId`);
    requireNonEmptyString(data.roomName, `${label}.roomName`);
    requireNonEmptyString(data.roomType, `${label}.roomType`);
    if (!Array.isArray(data.peers)) {
        throw new Error(`${label}.peers must be an array`);
    }
    data.peers.forEach((peer, index) => {
        assertExactRoomPeerDTO(peer, `${label}.peers[${index}]`);
    });
    if (isTextRoomJoin) {
        requireBoolean(data.joined, `${label}.joined`);
        requireNonEmptyString(data.message, `${label}.message`);
    } else {
        assertExactRoomPeerRosterDTO({
            roomId: data.roomId,
            rosterRevision: data.rosterRevision,
            peers: data.peers
        }, `${label}.mediaRoster`);
    }
    return data;
}

export function assertRoomRenamedDTO(data, label = 'RoomRenamedDTO') {
    assertNoForbiddenRoomDTOFields(data, label, { recursive: false });
    assertExactObject(data, label, ROOM_RENAMED_DTO_FIELDS);
    requireNonEmptyString(data.roomId, `${label}.roomId`);
    requireNonEmptyString(data.newName, `${label}.newName`);
    return data;
}

export function assertAdminRoomRenamedDTO(data, label = 'AdminRoomRenamedDTO') {
    assertNoForbiddenRoomDTOFields(data, label, { recursive: false });
    assertExactObject(data, label, ADMIN_ROOM_RENAMED_DTO_FIELDS);
    requireNonEmptyString(data.roomId, `${label}.roomId`);
    requireNonEmptyString(data.newName, `${label}.newName`);
    requireNonEmptyString(data.oldName, `${label}.oldName`);
    return data;
}

export function assertRoomDeletedDTO(data, label = 'RoomDeletedDTO') {
    assertNoForbiddenRoomDTOFields(data, label, { recursive: false });
    assertExactObject(data, label, ROOM_DELETED_DTO_FIELDS);
    requireNonEmptyString(data.roomId, `${label}.roomId`);
    return data;
}

export function assertAdminRoomDeletedDTO(data, label = 'AdminRoomDeletedDTO') {
    return assertRoomDeletedDTO(data, label);
}
