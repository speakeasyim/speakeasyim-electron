export const WATCH_RETIREMENT_REASONS = Object.freeze([
    'user-stop', 'watch-replaced', 'connection-retired', 'room-retired', 'access-revoked', 'target-unavailable'
]);

export function isWatchRetirementReason(reason) {
    return WATCH_RETIREMENT_REASONS.includes(reason);
}

const WATCH_RETIREMENT_CLEANUP = Object.freeze({ disposed: 'complete', 'disposal-pending': 'pending' });

export function watchRetirementCleanup(disposition) {
    if (!Object.hasOwn(WATCH_RETIREMENT_CLEANUP, disposition)) throw new Error('Watch retirement requires settled cleanup');
    return WATCH_RETIREMENT_CLEANUP[disposition];
}
