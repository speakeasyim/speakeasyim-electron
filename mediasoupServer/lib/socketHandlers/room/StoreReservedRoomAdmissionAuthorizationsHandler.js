import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { storeReservedRoomAdmissionAuthorizations } from '../../privateRoomMembership/roomReservation.js';
import { assertExactSocketData } from '../roomDtoValidation.js';

const STORE_RESERVED_ROOM_ADMISSION_AUTHORIZATIONS_FIELDS = Object.freeze([
    'roomId',
    'reserveOperationId',
    'authorizationOperationId',
    'ownerDeviceId',
    'signedRoomAdmissionAuthorizations'
]);
const SIGNED_ROOM_ADMISSION_AUTHORIZATION_FIELDS = Object.freeze([
    'authorization',
    'signature',
    'signerCertificateChain'
]);
const STORED_RESERVED_ROOM_ADMISSION_AUTHORIZATIONS_FIELDS = Object.freeze([
    'roomId',
    'reserveOperationId',
    'authorizationOperationId',
    'authorizations'
]);
const STORED_ROOM_ADMISSION_AUTHORIZATION_FIELDS = Object.freeze([
    'authorizationId',
    'roomId',
    'targetUserId',
    'targetMembershipGeneration',
    'canonicalHash',
    'status'
]);

function normalizeRequiredText(value, label) {
    const normalized = (value ?? '');
    if (!normalized) {
        throw new Error(`${label} is required`);
    }
    return normalized;
}

function normalizePositiveInteger(value, label) {
    const normalized = Number(value);
    if (!Number.isSafeInteger(normalized) || normalized <= 0) {
        throw new Error(`${label} must be a positive safe integer`);
    }
    return normalized;
}

function assertExactObject(value, label, allowedFields) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${label} must be an object`);
    }
    const allowed = new Set(allowedFields);
    const unexpected = Object.keys(value).filter((fieldName) => !allowed.has(fieldName));
    const missing = allowedFields.filter((fieldName) => !Object.prototype.hasOwnProperty.call(value, fieldName));
    if (unexpected.length > 0 || missing.length > 0) {
        throw new Error(
            `${label} shape is invalid; missing=${missing.join(',') || '(none)'} ` +
            `unexpected=${unexpected.join(',') || '(none)'}`
        );
    }
    return value;
}

function normalizeSignedRoomAdmissionAuthorizations(value) {
    if (!Array.isArray(value) || value.length === 0) {
        throw new Error('storeReservedRoomAdmissionAuthorizations signedRoomAdmissionAuthorizations must be a non-empty array');
    }
    return value.map((entry, index) => {
        const label = `signedRoomAdmissionAuthorizations[${index}]`;
        assertExactObject(entry, label, SIGNED_ROOM_ADMISSION_AUTHORIZATION_FIELDS);
        if (!entry.authorization || typeof entry.authorization !== 'object' || Array.isArray(entry.authorization)) {
            throw new Error(`${label}.authorization must be an object`);
        }
        normalizeRequiredText(entry.signature, `${label}.signature`);
        if (!Array.isArray(entry.signerCertificateChain) || entry.signerCertificateChain.length === 0) {
            throw new Error(`${label}.signerCertificateChain must be a non-empty array`);
        }
        return entry;
    });
}

function assertStoredAuthorization(value, label) {
    assertExactObject(value, label, STORED_ROOM_ADMISSION_AUTHORIZATION_FIELDS);
    normalizeRequiredText(value.authorizationId, `${label}.authorizationId`);
    normalizeRequiredText(value.roomId, `${label}.roomId`);
    normalizeRequiredText(value.targetUserId, `${label}.targetUserId`);
    normalizePositiveInteger(value.targetMembershipGeneration, `${label}.targetMembershipGeneration`);
    normalizeRequiredText(value.canonicalHash, `${label}.canonicalHash`);
    normalizeRequiredText(value.status, `${label}.status`);
    return value;
}

function assertStoredAuthorizationSet(value) {
    assertExactObject(
        value,
        'StoredReservedRoomAdmissionAuthorizationsDTO',
        STORED_RESERVED_ROOM_ADMISSION_AUTHORIZATIONS_FIELDS
    );
    normalizeRequiredText(value.roomId, 'StoredReservedRoomAdmissionAuthorizationsDTO.roomId');
    normalizeRequiredText(value.reserveOperationId, 'StoredReservedRoomAdmissionAuthorizationsDTO.reserveOperationId');
    normalizeRequiredText(value.authorizationOperationId, 'StoredReservedRoomAdmissionAuthorizationsDTO.authorizationOperationId');
    if (!Array.isArray(value.authorizations) || value.authorizations.length === 0) {
        throw new Error('StoredReservedRoomAdmissionAuthorizationsDTO.authorizations must be a non-empty array');
    }
    value.authorizations.forEach((authorization, index) => {
        assertStoredAuthorization(authorization, `StoredReservedRoomAdmissionAuthorizationsDTO.authorizations[${index}]`);
    });
    return value;
}

export class StoreReservedRoomAdmissionAuthorizationsHandler extends BaseHandler {
    constructor() {
        super();
        this.handlerName = 'StoreReservedRoomAdmissionAuthorizationsHandler';
        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_ROOM_CONTROL;
        this.requiredPermissions = [];
        this.requireAuth = true;
        this.auditLog = true;
    }

    getMetadata() {
        return {
            event: 'storeReservedRoomAdmissionAuthorizations',
            category: 'room',
            description: 'Store owner-signed room-admission authorizations for a reserved private room',
            requiresAuth: true
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);
        const data = assertExactSocketData(
            message,
            'storeReservedRoomAdmissionAuthorizations',
            STORE_RESERVED_ROOM_ADMISSION_AUTHORIZATIONS_FIELDS
        );
        normalizeRequiredText(data.roomId, 'storeReservedRoomAdmissionAuthorizations data.roomId');
        normalizeRequiredText(data.reserveOperationId, 'storeReservedRoomAdmissionAuthorizations data.reserveOperationId');
        normalizeRequiredText(data.authorizationOperationId, 'storeReservedRoomAdmissionAuthorizations data.authorizationOperationId');
        normalizeRequiredText(data.ownerDeviceId, 'storeReservedRoomAdmissionAuthorizations data.ownerDeviceId');
        normalizeSignedRoomAdmissionAuthorizations(data.signedRoomAdmissionAuthorizations);
    }

    async execute(socket, message, context) {
        const ownerUserId = normalizeRequiredText(context.user?.id, 'authenticated user id');
        const roomId = normalizeRequiredText(message.data.roomId, 'storeReservedRoomAdmissionAuthorizations data.roomId');
        const reserveOperationId = normalizeRequiredText(
            message.data.reserveOperationId,
            'storeReservedRoomAdmissionAuthorizations data.reserveOperationId'
        );
        const authorizationOperationId = normalizeRequiredText(
            message.data.authorizationOperationId,
            'storeReservedRoomAdmissionAuthorizations data.authorizationOperationId'
        );
        const ownerDeviceId = normalizeRequiredText(
            message.data.ownerDeviceId,
            'storeReservedRoomAdmissionAuthorizations data.ownerDeviceId'
        );
        const signedRoomAdmissionAuthorizations = normalizeSignedRoomAdmissionAuthorizations(
            message.data.signedRoomAdmissionAuthorizations
        );
        const stored = await storeReservedRoomAdmissionAuthorizations({
            operationId: authorizationOperationId,
            roomId,
            reserveOperationId,
            ownerUserId,
            ownerDeviceId,
            signedRoomAdmissionAuthorizations
        });
        const data = assertStoredAuthorizationSet(stored);
        await this.sendSuccess(socket, {
            event: 'reservedRoomAdmissionAuthorizationsStored',
            data,
            id: message.id
        });
        return data;
    }
}

export default StoreReservedRoomAdmissionAuthorizationsHandler;
