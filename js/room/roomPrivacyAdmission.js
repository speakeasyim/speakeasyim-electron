import { ROOM_CLASSIFICATION_UNAVAILABLE_CODE } from '../client-v2/shared/plaintextForumWriteAdmission.js';

export const STATES = Object.freeze({
    sources: Object.freeze(['pins', 'intents', 'inventories', 'setAside', 'localInventory']),
    evidence: Object.freeze(['unread', 'read', 'failed']),
    record: Object.freeze(['missing', 'intact', 'damaged', 'rebuilt']),
    unidentified: Object.freeze(['clear', 'blocked'])
});

export const EVENTS = Object.freeze({
    START: 'start', SOURCE_UNREAD: 'source-unread', SOURCE_READ: 'source-read', SOURCE_FAILED: 'source-failed',
    RECORD_OBSERVED: 'record-observed', RECORD_WRITTEN: 'record-written', UNIDENTIFIED: 'unidentified', READ_FINISHED: 'read-finished'
});

const freezeSource = source => Object.freeze({ ...source, positives: Object.freeze(source.positives),
    snapshot: Array.isArray(source.snapshot) ? Object.freeze(source.snapshot.map(row => Object.freeze({ ...row }))) : null });

export function next(state, event) {
    if (event.type === EVENTS.START) {
        return Object.freeze({ profileId: event.profileId, roomId: null,
            sources: Object.freeze(Object.fromEntries(STATES.sources.map(source => [source,
                freezeSource({ kind: 'unread', positives: [], cause: null, complete: false, setAsideCount: 0 })]))),
            record: Object.freeze({ kind: 'missing', setAsideCount: 0, unresolved: Object.freeze([]) }),
            unidentified: Object.freeze({ kind: 'clear', count: 0, cause: null }) });
    }
    if (!state || event.profileId !== state.profileId) throw new TypeError('Room privacy event requires its profile');
    if ([EVENTS.SOURCE_UNREAD, EVENTS.SOURCE_READ, EVENTS.SOURCE_FAILED].includes(event.type)) {
        if (!STATES.sources.includes(event.source)) throw new TypeError('Unknown room privacy source');
        const previous = state.sources[event.source];
        const positives = new Map(previous.positives.map(row => [row.roomId, row]));
        for (const row of event.positives ?? []) {
            if (row.serverProfileId !== undefined && row.serverProfileId !== state.profileId) throw new TypeError('Room privacy positive requires its profile');
            positives.set(row.roomId, Object.freeze({ ...row }));
        }
        const kind = { [EVENTS.SOURCE_UNREAD]: 'unread', [EVENTS.SOURCE_READ]: 'read', [EVENTS.SOURCE_FAILED]: 'failed' }[event.type];
        const source = freezeSource({ ...previous, ...event, kind, positives: [...positives.values()], cause: event.cause ?? null });
        return Object.freeze({ ...state, sources: Object.freeze({ ...state.sources, [event.source]: source }) });
    }
    if (event.type === EVENTS.READ_FINISHED) {
        const inventory = state.sources.inventories;
        const known = Object.values(state.sources).flatMap(source => source.positives);
        const complete = inventory.kind === 'read' && inventory.snapshot !== null && inventory.snapshot !== undefined
            && known.every(row => inventory.snapshot.some(entry => entry.roomId === row.roomId));
        const local = state.sources.localInventory;
        if (complete && local.kind !== 'failed' && state.unidentified.kind === 'clear') {
            return next(state, { type: EVENTS.SOURCE_READ, profileId: state.profileId, source: 'localInventory',
                positives: inventory.snapshot, complete: true,
                origin: local.origin === 'local' && local.kind === 'read' && local.complete ? 'local' : 'durable-inventory' });
        }
        if (local.origin === 'durable-inventory' && local.kind !== 'failed') return next(state, { type: EVENTS.SOURCE_UNREAD,
            profileId: state.profileId, source: 'localInventory', complete: false });
        return state;
    }
    if (event.type === EVENTS.RECORD_OBSERVED) {
        if (!STATES.record.includes(event.kind)) throw new TypeError('Unknown room privacy record state');
        const kind = state.record.kind === 'rebuilt' && event.kind === 'intact' ? 'rebuilt' : event.kind;
        return Object.freeze({ ...state, record: Object.freeze({ kind, setAsideCount: event.setAsideCount, unresolved: Object.freeze([...(event.unresolved ?? [])]) }) });
    }
    if (event.type === EVENTS.RECORD_WRITTEN) {
        const unresolved = state.record.unresolved.filter(key => !event.repairedKeys?.includes(key));
        const kind = unresolved.length > 0 ? 'damaged' : event.replaced || state.record.kind === 'rebuilt' ? 'rebuilt' : 'intact';
        return Object.freeze({ ...state, record: Object.freeze({ ...state.record, kind, unresolved: Object.freeze(unresolved) }) });
    }
    if (event.type === EVENTS.UNIDENTIFIED) {
        return Object.freeze({ ...state, unidentified: Object.freeze({ kind: event.count > 0 ? 'blocked' : 'clear',
            count: event.count, cause: event.count > 0 ? 'Saved privacy rows have no identifiable server profile' : null }) });
    }
    throw new TypeError('Unknown room privacy event');
}

export function decide(state) {
    const sources = STATES.sources.map(source => ({ source, ...state.sources[source] }));
    const positive = sources.flatMap(source => source.positives).find(row => row.roomId === state.roomId);
    const incomplete = sources.find(source => source.kind === 'failed')
        ?? sources.find(source => source.kind === 'unread')
        ?? sources.find(source => source.source === 'localInventory' && !source.complete);
    const unidentified = state.unidentified.kind === 'blocked' && state.sources.localInventory.origin !== 'local';
    const damaged = state.record.kind === 'damaged' && state.sources.localInventory.origin !== 'local';
    const source = incomplete?.source ?? (unidentified ? 'unidentified' : damaged ? 'durable-record' : null);
    const cause = incomplete?.cause ?? (unidentified ? state.unidentified.cause : damaged ? 'Saved privacy rows for this server are damaged' : null);
    const setAsideCount = state.record.setAsideCount + state.unidentified.count + state.sources.localInventory.setAsideCount;
    const status = Object.freeze({
        state: source === null ? 'complete' : incomplete?.kind === 'failed' ? 'unavailable'
            : setAsideCount > 0 ? 'incomplete-damaged' : 'rebuilding',
        setAsideCount, rebuilt: state.record.kind === 'rebuilt' && source === null, cause
    });
    if (positive) return Object.freeze({ kind: 'refuse-positive', positive, status });
    if (source !== null) return Object.freeze({ kind: 'pause-incomplete', source,
        cause: cause ?? `Room privacy source ${source} is ${incomplete?.kind ?? 'unidentified'}`, status });
    return Object.freeze({ kind: 'permit', status });
}

export function createRoomPrivacyAdmission({ readEvidence, readPin }) {
    async function read(profileId) {
        const snapshot = await readEvidence(profileId);
        const reader = roomId => {
            const pin = readPin(profileId, roomId);
            const decision = decide({ ...snapshot, roomId, sources: { ...snapshot.sources,
                pins: { ...snapshot.sources.pins, positives: pin ? [{ roomId, ...pin }] : snapshot.sources.pins.positives } } });
            if (decision.kind === 'refuse-positive') return Object.freeze({
                roomType: decision.positive.roomType, encryptionMode: decision.positive.encryptionMode });
            if (decision.kind === 'pause-incomplete') return Object.freeze({ outcome: 'refused',
                code: ROOM_CLASSIFICATION_UNAVAILABLE_CODE, roomId, cause: decision.cause });
            return null;
        };
        reader.status = decide(snapshot).status;
        return reader;
    }

    function admitListing(profileId, listedRooms, previousRefusals, replacesListing) {
        const refusals = new Map(replacesListing ? [] : previousRefusals);
        const admittedRooms = [];
        for (const room of listedRooms) {
            const pin = readPin(profileId, room.roomId);
            if (pin !== null && (room.roomType !== pin.roomType || room.encryptionMode !== pin.encryptionMode)) {
                refusals.set(room.roomId, Object.freeze({
                    roomId: room.roomId, name: room.name, pinned: pin,
                    listed: Object.freeze({ roomType: room.roomType, encryptionMode: room.encryptionMode })
                }));
                continue;
            }
            refusals.delete(room.roomId);
            admittedRooms.push(room);
        }
        return { admittedRooms, refusals };
    }

    async function refreshListing(onReadFailure) {
        try { await readEvidence(); }
        catch (error) { onReadFailure(error); }
        return admitListing;
    }

    return Object.freeze({ read, admitListing, refreshListing });
}
