const REJECTION = Symbol('staleLeaseRejection');
const KINDS = new Set(['superseded', 'identity']);

export function createStaleSessionOperationError(stage, { kind, sessionGeneration, roomId, roomGeneration }, cause) {
    if (!KINDS.has(kind)) throw new TypeError('Stale lease rejection kind is invalid');
    const error = new Error(`[ConversationCryptoManager] stale session operation rejected at ${stage}`, { cause });
    error.code = 'E2EE_STALE_SESSION_OPERATION';
    Object.defineProperty(error, REJECTION, { value: Object.freeze({ kind, sessionGeneration, roomId, roomGeneration }) });
    return error;
}

export function staleLeaseRejection(error) {
    return error?.[REJECTION] ?? null;
}
