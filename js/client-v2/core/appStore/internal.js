export function normalizeError(value) {
    if (!value) {
        return null;
    }

    if (value instanceof Error) {
        return {
            name: value.name,
            message: value.message,
            code: value.code || null,
            boundary: value.boundary || null
        };
    }

    if (typeof value === 'string') {
        return {
            name: 'Error',
            message: value
        };
    }

    if (typeof value === 'object') {
        return {
            name: String(value.name || 'Error'),
            message: String(value.message || 'Unknown error'),
            code: value.code || null,
            boundary: value.boundary || null
        };
    }

    return {
        name: 'Error',
        message: String(value)
    };
}

export function assertActionShape(action) {
    if (!action || typeof action !== 'object' || Array.isArray(action)) {
        throw new Error('[ClientV2] AppStore dispatch requires an action object');
    }

    if (typeof action.type !== 'string' || action.type.length === 0) {
        throw new Error('[ClientV2] AppStore actions require a non-empty string type');
    }
}

export function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

export function normalizeId(value) {
    const normalized = (value ?? '');
    if (normalized === '__proto__' || normalized === 'prototype' || normalized === 'constructor') {
        throw new Error(`[ClientV2] Reserved identifier is not allowed: ${normalized}`);
    }
    return normalized || null;
}

export function requireRoomBucketId(value, operation) {
    const roomId = normalizeId(value);
    if (!roomId || roomId === 'null' || roomId === 'undefined') {
        throw new Error(`[ClientV2] ${operation} requires canonical roomId bucket key`);
    }
    return roomId;
}

export function createUserByIdRecord(value = null) {
    const source = value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : {};
    return Object.assign(Object.create(null), source);
}

export function hasOwn(value, key) {
    return Object.prototype.hasOwnProperty.call(value || {}, key);
}

export function compareMessageIds(left, right) {
    const normalizedLeft = normalizeId(left);
    const normalizedRight = normalizeId(right);
    if (!normalizedLeft && !normalizedRight) {
        return 0;
    }
    if (!normalizedLeft) {
        return -1;
    }
    if (!normalizedRight) {
        return 1;
    }
    try {
        const leftBigInt = BigInt(normalizedLeft);
        const rightBigInt = BigInt(normalizedRight);
        return leftBigInt === rightBigInt ? 0 : (leftBigInt > rightBigInt ? 1 : -1);
    } catch (_error) {
        return normalizedLeft.localeCompare(normalizedRight, undefined, {
            numeric: true,
            sensitivity: 'base'
        });
    }
}

export function isGreaterMessageId(candidate, current) {
    return compareMessageIds(candidate, current) > 0;
}

export function getMessageSortTime(message) {
    const time = new Date(message?.createdAt || 0).getTime();
    return Number.isFinite(time) ? time : 0;
}

export function sortConversationRows(rows) {
    return (Array.isArray(rows) ? rows : []).slice().sort((left, right) => {
        const leftTime = getMessageSortTime(left);
        const rightTime = getMessageSortTime(right);
        if (leftTime !== rightTime) {
            return leftTime - rightTime;
        }
        return compareMessageIds(left?.id, right?.id);
    });
}

export function withoutRoomKeys(objectValue, roomIds) {
    if (!objectValue || typeof objectValue !== 'object' || Array.isArray(objectValue) || roomIds.length === 0) {
        return objectValue || {};
    }
    const next = { ...objectValue };
    for (const roomId of roomIds) {
        delete next[roomId];
    }
    return next;
}

export function normalizeUnreadCount(value) {
    const count = Number(value);
    return Number.isFinite(count) ? Math.max(0, count) : 0;
}
