import { STATES, EVENTS, next } from './roomPrivacyAdmission.js';

export const ROOM_CLASSIFICATION_PIN_DB_NAME = 'speakeasy-room-classification-pins-v1';
export const ROOM_CLASSIFICATION_PIN_DB_VERSION = 4;
const PIN_RECORD_VERSION = 'speakeasy-room-classification-pin-v1';
const PIN_RECORD_FIELDS = Object.freeze(['encryptionMode', 'pinKey', 'pinnedAt', 'recordVersion', 'roomId', 'roomType', 'serverProfileId']);
const PINNABLE_ENCRYPTION_MODE_BY_ROOM_TYPE = Object.freeze({ text: 'mls_v2', voice: 'media_mls_v1' });
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0;
const pinnable = value => value !== null && typeof value === 'object'
    && Object.hasOwn(PINNABLE_ENCRYPTION_MODE_BY_ROOM_TYPE, value.roomType)
    && value.encryptionMode === PINNABLE_ENCRYPTION_MODE_BY_ROOM_TYPE[value.roomType];

export function createRoomClassificationPinStore({ indexedDB, now }) {
    if (typeof indexedDB?.open !== 'function' || typeof now !== 'function') {
        throw new TypeError('[RoomClassificationPinStore] requires indexedDB and now');
    }
    const recordsByProfile = new Map();
    const profiles = new Map();
    let operationTail = Promise.resolve();

    function openDatabase() {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open(ROOM_CLASSIFICATION_PIN_DB_NAME, ROOM_CLASSIFICATION_PIN_DB_VERSION);
            let database = null;
            let abandoned = false;
            const fail = error => { abandoned = true; database?.close(); reject(error); };
            const capture = () => {
                database = request.result;
                database.onversionchange = () => database.close();
                return database;
            };
            request.onupgradeneeded = () => {
                capture();
                for (const name of ['pins', 'intents', 'inventories', 'setAside']) {
                    if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name, { keyPath: 'pinKey' });
                }
            };
            request.onsuccess = () => {
                capture();
                if (abandoned) database.close();
                else resolve(database);
            };
            request.onerror = () => fail(request.error);
            request.onblocked = () => fail(new Error('[RoomClassificationPinStore] database open blocked'));
        });
    }
    async function transaction(mode, records, storeName = 'pins') {
        const database = await openDatabase();
        try {
            return await new Promise((resolve, reject) => {
                const tx = mode === 'readwrite'
                    ? database.transaction([storeName, 'setAside'], mode, { durability: 'strict' })
                    : database.transaction(storeName, mode);
                let rows;
                const replacements = [];
                tx.oncomplete = () => resolve({ rows, replacements });
                tx.onerror = () => reject(tx.error ?? new Error('[RoomClassificationPinStore] transaction failed'));
                tx.onabort = () => reject(tx.error ?? new Error('[RoomClassificationPinStore] transaction aborted'));
                const store = tx.objectStore(storeName);
                if (mode === 'readonly') {
                    const request = store.getAll();
                    request.onsuccess = () => { rows = request.result; };
                } else {
                    rows = [];
                    for (const record of records) {
                        const request = store.get(record.pinKey);
                        request.onsuccess = () => {
                            try {
                                const original = request.result;
                                let selected = record;
                                let damaged = false;
                                if (original !== undefined) {
                                    try {
                                        if (storeName === 'inventories') {
                                            requireInventory(original);
                                            const entries = new Map(original.entries.map(entry => [entry.pinKey, entry]));
                                            for (const entry of record.entries) if (!entries.has(entry.pinKey)) entries.set(entry.pinKey, entry);
                                            selected = { ...record, entries: [...entries.values()] };
                                        } else selected = requireStoredPin(original);
                                    } catch {
                                        damaged = true;
                                    }
                                }
                                const verify = (target, expected, done) => {
                                    target.put(expected);
                                    const read = target.get(expected.pinKey);
                                    read.onsuccess = () => {
                                        if (JSON.stringify(read.result) !== JSON.stringify(expected)) {
                                            reject(new Error('[RoomClassificationPinStore] durable write readback mismatch'));
                                            tx.abort();
                                        } else done(read.result);
                                    };
                                };
                                const write = () => verify(store, selected, row => {
                                    rows.push(row);
                                    if (JSON.stringify(original) !== JSON.stringify(row)) replacements.push(row);
                                });
                                if (damaged) {
                                    const retained = { pinKey: JSON.stringify([storeName, record.pinKey, original]), storeName, original };
                                    verify(tx.objectStore('setAside'), retained, write);
                                } else write();
                            } catch (error) {
                                reject(error);
                                tx.abort();
                            }
                        };
                    }
                }
            });
        } finally { database.close(); }
    }
    function requireStoredPin(row) {
        if (!pinnable(row) || Array.isArray(row)
            || Object.keys(row).sort().join(',') !== PIN_RECORD_FIELDS.join(',')
            || row.recordVersion !== PIN_RECORD_VERSION || !nonEmpty(row.serverProfileId)
            || !nonEmpty(row.roomId) || !nonEmpty(row.pinnedAt)
            || !Number.isFinite(Date.parse(row.pinnedAt))
            || new Date(row.pinnedAt).toISOString() !== row.pinnedAt
            || row.pinKey !== JSON.stringify([row.serverProfileId, row.roomId])) {
            throw new Error('[RoomClassificationPinStore] stored pin is invalid');
        }
        return row;
    }
    function requireInventory(row) {
        if (!row || Object.keys(row).sort().join(',') !== 'entries,pinKey,recordVersion'
            || row.recordVersion !== 'speakeasy-room-privacy-inventory-v1' || !nonEmpty(row.pinKey)
            || !Array.isArray(row.entries)) throw new Error('Saved room privacy inventory is invalid');
        const entries = row.entries.map(requireStoredPin);
        if (entries.some(entry => entry.serverProfileId !== row.pinKey)) throw new Error('Saved room privacy inventory has a different profile');
        return row;
    }
    function evidence(profileId) {
        if (!profiles.has(profileId)) profiles.set(profileId, next(undefined, { type: EVENTS.START, profileId }));
        return profiles.get(profileId);
    }
    function send(profileId, event) {
        profiles.set(profileId, next(evidence(profileId), { ...event, profileId }));
    }
    function remember(row) {
        evidence(row.serverProfileId);
        if (!recordsByProfile.has(row.serverProfileId)) recordsByProfile.set(row.serverProfileId, new Map());
        recordsByProfile.get(row.serverProfileId).set(row.roomId, row);
    }
    function identity(row, storeName) {
        if (storeName === 'inventories') return nonEmpty(row?.pinKey) ? [row.pinKey, null] : null;
        try {
            const key = JSON.parse(row?.pinKey);
            if (Array.isArray(key) && key.length === 2 && key.every(nonEmpty)) return key;
        } catch {}
        return nonEmpty(row?.serverProfileId) ? [row.serverProfileId, nonEmpty(row.roomId) ? row.roomId : null] : null;
    }
    function record(profileId, entry) {
        return requireStoredPin({ ...entry, serverProfileId: profileId,
            pinKey: JSON.stringify([profileId, entry.roomId]), recordVersion: PIN_RECORD_VERSION, pinnedAt: now() });
    }
    function enqueue(operation) {
        const result = operationTail.then(operation);
        operationTail = result.then(() => undefined, () => undefined);
        return result;
    }
    async function refresh(profileId) {
        if (profileId !== undefined) evidence(profileId);
        const inputs = new Map();
        const damage = new Map();
        const unknown = new Set();
        const unresolved = new Map();
        const validInventories = new Map();
        const stored = new Map();
        const addDamage = (row, name, retained = false) => {
            const id = identity(row, name);
            const key = JSON.stringify([name, row?.pinKey, row]);
            if (!id) { unknown.add(key); return; }
            const [owner, roomId] = id;
            evidence(owner);
            if (!damage.has(owner)) damage.set(owner, new Set());
            damage.get(owner).add(key);
            if (!retained) {
                if (!unresolved.has(owner)) unresolved.set(owner, new Set());
                unresolved.get(owner).add(JSON.stringify([name, row?.pinKey]));
            }
            if (roomId && !recordsByProfile.get(owner)?.has(roomId)) remember(record(owner,
                { roomId, roomType: 'text', encryptionMode: 'mls_v2' }));
            if (!retained && name === 'inventories') validInventories.delete(owner);
        };
        for (const name of STATES.sources.filter(source => source !== 'localInventory')) {
            try {
                const { rows } = await transaction('readonly', undefined, name);
                const positives = new Map();
                for (const row of rows) {
                    if (name === 'setAside') {
                        addDamage(row.original, row.storeName, true);
                        const id = identity(row.original, row.storeName);
                        const entries = row.storeName === 'inventories' && Array.isArray(row.original?.entries)
                            ? row.original.entries : id?.[1] ? [recordsByProfile.get(id[0])?.get(id[1])] : [];
                        for (const entry of entries) {
                            try {
                                requireStoredPin(entry);
                                if (!positives.has(entry.serverProfileId)) positives.set(entry.serverProfileId, []);
                                positives.get(entry.serverProfileId).push(entry);
                                if (!recordsByProfile.get(entry.serverProfileId)?.has(entry.roomId)) remember(entry);
                            } catch { addDamage(entry, 'inventory-entry', true); }
                        }
                        continue;
                    }
                    if (name === 'inventories' && Array.isArray(row?.entries)) {
                        for (const entry of row.entries) {
                            try { requireStoredPin(entry); remember(entry); }
                            catch { addDamage(entry, 'inventory-entry'); }
                        }
                    }
                    try {
                        const entries = name === 'inventories' ? requireInventory(row).entries : [requireStoredPin(row)];
                        if (name === 'inventories') { evidence(row.pinKey); validInventories.set(row.pinKey, row); }
                        for (const entry of entries) {
                            if (!positives.has(entry.serverProfileId)) positives.set(entry.serverProfileId, []);
                            positives.get(entry.serverProfileId).push(entry);
                            if (name !== 'inventories' || !recordsByProfile.get(entry.serverProfileId)?.has(entry.roomId)) remember(entry);
                            if (!stored.has(name)) stored.set(name, new Map());
                            stored.get(name).set(entry.pinKey, entry);
                        }
                    } catch { addDamage(row, name); }
                }
                inputs.set(name, { kind: 'read', positives });
            } catch (cause) { inputs.set(name, { kind: 'failed', cause }); }
        }
        for (const owner of profiles.keys()) {
            for (const [source, input] of inputs) send(owner, {
                type: input.kind === 'read' ? EVENTS.SOURCE_READ : EVENTS.SOURCE_FAILED,
                source, positives: input.positives?.get(owner) ?? [], cause: input.cause,
                snapshot: source === 'inventories' ? validInventories.get(owner)?.entries ?? null : null
            });
            send(owner, { type: EVENTS.UNIDENTIFIED, count: unknown.size });
            const inventory = validInventories.get(owner);
            send(owner, { type: EVENTS.RECORD_OBSERVED, kind: unresolved.has(owner) ? 'damaged' : inventory ? 'intact' : 'missing',
                setAsideCount: damage.get(owner)?.size ?? 0, unresolved: [...unresolved.get(owner) ?? []] });
            send(owner, { type: EVENTS.READ_FINISHED });
        }
        for (const [owner, records] of recordsByProfile) {
            const rows = [...records.values()];
            for (const name of ['intents', 'pins']) {
                const missing = rows.filter(row => !stored.get(name)?.has(row.pinKey));
                if (!missing.length) continue;
                try {
                    const written = await transaction('readwrite', missing, name);
                    for (const row of written.rows) remember(requireStoredPin(row));
                    if (written.replacements.length && evidence(owner).sources.localInventory.complete) {
                        send(owner, { type: EVENTS.RECORD_WRITTEN, replaced: true,
                            repairedKeys: written.replacements.map(row => JSON.stringify([name, row.pinKey])) });
                    }
                } catch (cause) { send(owner, { type: EVENTS.SOURCE_FAILED, source: name, cause }); }
            }
        }
        for (const owner of profiles.keys()) {
            const local = evidence(owner).sources.localInventory;
            if (local.kind !== 'read' || !local.complete) continue;
            const rows = [...recordsByProfile.get(owner)?.values() ?? []];
            const original = validInventories.get(owner);
            if (original && rows.every(row => original.entries.some(entry => entry.pinKey === row.pinKey))) continue;
            try {
                const written = await transaction('readwrite', [{ pinKey: owner, recordVersion: 'speakeasy-room-privacy-inventory-v1', entries: rows }], 'inventories');
                requireInventory(written.rows[0]);
                send(owner, { type: EVENTS.RECORD_WRITTEN, replaced: written.replacements.length > 0
                    && [original !== undefined, damage.has(owner), rows.length > 0].some(Boolean),
                    repairedKeys: written.replacements.map(row => JSON.stringify(['inventories', row.pinKey])) });
            } catch (cause) { send(owner, { type: EVENTS.SOURCE_FAILED, source: 'inventories', cause }); }
        }
        return profileId === undefined ? undefined : evidence(profileId);
    }
    function load(profileId) {
        return enqueue(() => refresh(profileId));
    }
    function pinOf(profileId, roomId) {
        const row = recordsByProfile.get(profileId)?.get(roomId);
        return row ? Object.freeze({ roomType: row.roomType, encryptionMode: row.encryptionMode }) : null;
    }
    function pin(profileId, entries) {
        if (!nonEmpty(profileId) || !Array.isArray(entries) || entries.some(entry =>
            !(pinnable(entry) && nonEmpty(entry.roomId)
            && Object.keys(entry).sort().join(',') === 'encryptionMode,roomId,roomType'))) {
            throw new TypeError('[RoomClassificationPinStore] pin requires a profile and encrypted room entries');
        }
        evidence(profileId);
        for (const entry of entries) {
            if (!recordsByProfile.get(profileId)?.has(entry.roomId)) remember(record(profileId, entry));
        }
        send(profileId, { type: EVENTS.SOURCE_UNREAD, source: 'pins', positives: [...recordsByProfile.get(profileId)?.values() ?? []] });
        return enqueue(async () => {
            const state = await refresh(profileId);
            const failure = Object.values(state.sources).find(source => source.kind === 'failed' && source.source !== 'localInventory');
            if (failure) throw failure.cause;
        });
    }
    async function admitEncryptionState(profileId, inventory) {
        if (!inventory || Object.keys(inventory).sort().join(',') !== 'rooms,unavailableRecordCount'
            || !Number.isSafeInteger(inventory.unavailableRecordCount) || inventory.unavailableRecordCount < 0) {
            throw new TypeError('[RoomClassificationPinStore] requires a finished encryption inventory');
        }
        const writing = pin(profileId, inventory.rooms);
        send(profileId, { type: EVENTS.SOURCE_READ, source: 'localInventory', origin: 'local',
            positives: inventory.rooms, complete: inventory.unavailableRecordCount === 0, setAsideCount: inventory.unavailableRecordCount });
        return await writing.then(() => evidence(profileId), () => evidence(profileId));
    }
    function inventoryUnavailable(profileId, cause) {
        send(profileId, { type: EVENTS.SOURCE_FAILED, source: 'localInventory', cause, complete: false });
    }
    return Object.freeze({ load, pinOf, pin, admitEncryptionState, inventoryUnavailable, evidence });
}
