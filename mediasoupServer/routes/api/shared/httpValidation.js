// Shared exact-shape HTTP validators for /api route modules. Body and query
// validators also reject forbidden room DTO fields at the HTTP boundary.
import { findForbiddenRoomDTOFields } from '../../../../shared/roomDtoForbiddenFields.mjs';
import { assertDeclaredIdFields } from '../../../../shared/idFamilyContract.mjs';

export function httpIdValidation(fields) {
    return async request => {
        try {
            assertDeclaredIdFields(request, fields, 'HTTP request');
        } catch (error) {
            error.statusCode = 400;
            throw error;
        }
    };
}

export function assertExactHttpBody(request, label, allowedFields, options = {}) {
    const { requiredFields = allowedFields } = options;
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new TypeError(`${label} body must be an object`);
    }
    const forbiddenFields = findForbiddenRoomDTOFields(body, { recursive: false });
    if (forbiddenFields.length > 0) {
        throw new TypeError(`${label} body contains forbidden room DTO field(s): ${forbiddenFields.join(', ')}`);
    }

    const allowed = new Set(allowedFields);
    const unexpected = Object.keys(body).filter((fieldName) => !allowed.has(fieldName));
    if (unexpected.length > 0) {
        throw new TypeError(`${label} body contains unsupported field(s): ${unexpected.join(', ')}`);
    }

    for (const fieldName of requiredFields) {
        if (!Object.prototype.hasOwnProperty.call(body, fieldName)) {
            throw new TypeError(`${label} body.${fieldName} is required`);
        }
    }
    return body;
}

export function assertExactHttpQuery(request, label, allowedFields) {
    const query = request.query || {};
    if (typeof query !== 'object' || Array.isArray(query)) {
        throw new TypeError(`${label} query must be an object`);
    }
    const forbiddenFields = findForbiddenRoomDTOFields(query, { recursive: false });
    if (forbiddenFields.length > 0) {
        throw new TypeError(`${label} query contains forbidden room DTO field(s): ${forbiddenFields.join(', ')}`);
    }

    const allowed = new Set(allowedFields);
    const unexpected = Object.keys(query).filter((fieldName) => !allowed.has(fieldName));
    if (unexpected.length > 0) {
        throw new TypeError(`${label} query contains unsupported field(s): ${unexpected.join(', ')}`);
    }
    return query;
}

export function assertExactObjectFields(value, label, allowedFields, requiredFields = allowedFields) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be an object`);
    }

    const allowed = new Set(allowedFields);
    const unexpected = Object.keys(value).filter((fieldName) => !allowed.has(fieldName));
    if (unexpected.length > 0) {
        throw new TypeError(`${label} contains unsupported field(s): ${unexpected.join(', ')}`);
    }

    for (const fieldName of requiredFields) {
        if (!Object.prototype.hasOwnProperty.call(value, fieldName)) {
            throw new TypeError(`${label}.${fieldName} is required`);
        }
    }
    return value;
}
