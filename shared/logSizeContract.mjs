export const LOG_SIZE_MIN_MB = 1;
export const LOG_SIZE_MAX_MB = 1024;
export const LOG_SIZE_DEFAULT_MB = 100;

export function parseLogSizeMegabytes(value, field) {
    const megabytes = Number(value);
    if (!Number.isInteger(megabytes) || megabytes < LOG_SIZE_MIN_MB || megabytes > LOG_SIZE_MAX_MB) {
        throw new Error(`${field} must be an integer between ${LOG_SIZE_MIN_MB} and ${LOG_SIZE_MAX_MB} MB`);
    }
    return megabytes;
}

export function normalizeLogSizeInput(raw) {
    const numeric = Number(raw);
    if (!Number.isFinite(numeric) || String(raw).trim() === '') return LOG_SIZE_DEFAULT_MB;
    return Math.min(LOG_SIZE_MAX_MB, Math.max(LOG_SIZE_MIN_MB, Math.round(numeric)));
}
