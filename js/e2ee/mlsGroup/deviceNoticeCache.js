export function createLocalDeviceNoticeCache() {
    const byEventId = new Map();
    const byMetadataKey = new Map();
    const byClientEventKey = new Map();
    return Object.freeze({
        getByEventId(key) { return byEventId.get(key); },
        getByMetadataKey(key) { return byMetadataKey.get(key); },
        getByClientEventKey(key) { return byClientEventKey.get(key); },
        setByEventId(key, value) { byEventId.set(key, value); },
        setByMetadataKey(key, value) { byMetadataKey.set(key, value); },
        setByClientEventKey(key, value) { byClientEventKey.set(key, value); },
        metadataSize() { return byMetadataKey.size; },
        eventIdSize() { return byEventId.size; },
        clear() {
            byEventId.clear();
            byMetadataKey.clear();
            byClientEventKey.clear();
        },
        clearRoom(roomId) {
            for (const [key, record] of [...byMetadataKey.entries()]) {
                if (record.roomId === roomId) {
                    byMetadataKey.delete(key);
                }
            }
            for (const [key, record] of [...byClientEventKey.entries()]) {
                if (record.roomId === roomId) {
                    byClientEventKey.delete(key);
                }
            }
            for (const [key, record] of [...byEventId.entries()]) {
                if (record.roomId === roomId) {
                    byEventId.delete(key);
                }
            }
        }
    });
}
