import { isPlainObject } from './contracts.js';

export async function readConversationCacheEntries(worker, recordKeys) {
    const result = await worker.readEncryptedConversationCacheRecords({ recordKeys });
    if (!isPlainObject(result) || !Array.isArray(result.records) || result.records.length !== recordKeys.length) {
        throw new Error('Conversation cache read must return one entry per requested key');
    }
    for (const [index, entry] of result.records.entries()) {
        if (!isPlainObject(entry) || Object.keys(entry).length !== 3
            || !['recordKey', 'status', 'record'].every(key => Object.hasOwn(entry, key))
            || entry.recordKey !== recordKeys[index]
            || !['found', 'absent', 'set-aside'].includes(entry.status)
            || (entry.status === 'found' ? !isPlainObject(entry.record) : entry.record !== null)) {
            throw new Error('Conversation cache read returned an invalid entry');
        }
    }
    return result.records;
}

export function conversationCacheSetAsideError() {
    return Object.assign(new Error('Stored conversation data is set aside and has been kept.'), { code: 'profile_record_unavailable' });
}

export function availableConversationCacheRecord(entry) {
    if (entry.status === 'set-aside') throw conversationCacheSetAsideError();
    return entry.record;
}
