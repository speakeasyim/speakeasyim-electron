// Canonical capability-gate table for client surfaces that are conditionally
// unavailable (unsupported browser, web-publish-disabled, mobile-constrained
// profile). One table, one predicate function — no per-surface ad hoc checks
// at call sites (mirrors the log-level table convention in
// preconditionErrorCodes.js).

export const CAPABILITY_GATES = Object.freeze({
    'screen-share-publish-unsupported-web': {
        isGated: (snapshot) => !snapshot.canPublishScreenShare,
        message: 'Screen share publishing is not available from a web browser yet. Watching screen shares, voice, and chat remain available.'
    }
});

export function isCapabilityGated(gateId, snapshot) {
    const gate = CAPABILITY_GATES[gateId];
    if (!gate) {
        throw new Error(`[ClientCapabilityGates] Unknown capability gate id: ${gateId}`);
    }
    return gate.isGated(snapshot);
}

export function getCapabilityGateMessage(gateId) {
    const gate = CAPABILITY_GATES[gateId];
    if (!gate) {
        throw new Error(`[ClientCapabilityGates] Unknown capability gate id: ${gateId}`);
    }
    return gate.message;
}
