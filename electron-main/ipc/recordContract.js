const registry = new Map();

class ValidationRefusal extends Error {
    constructor(reason, message) {
        super(message);
        this.name = 'ValidationRefusal';
        this.reason = reason;
        this.code = 'profile_record_invalid';
    }
}

function defineRecordKind({ store, kind, version, validate, migrate }) {
    if (typeof store !== 'string' || typeof kind !== 'string' || !Number.isSafeInteger(version)
        || typeof validate !== 'function' || (migrate !== undefined && typeof migrate !== 'function')) {
        throw new TypeError('Invalid record kind definition');
    }
    const identity = `${store}:${kind}`;
    if (registry.has(identity)) throw new TypeError(`Duplicate record kind: ${identity}`);
    const definition = Object.freeze({ store, kind, version, validate, migrate });
    registry.set(identity, definition);
    return definition;
}

function readRecord(kind, raw) {
    if (registry.get(`${kind.store}:${kind.kind}`) !== kind) throw new TypeError('Unregistered record kind');
    try {
        const record = kind.validate(raw);
        return { status: 'active', record };
    } catch (refusal) {
        if (!(refusal instanceof ValidationRefusal)) throw refusal;
        return { status: 'refused', refusal };
    }
}

module.exports = { defineRecordKind, readRecord, ValidationRefusal };
