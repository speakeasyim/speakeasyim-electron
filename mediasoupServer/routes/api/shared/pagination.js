// Shared pagination-parameter normalizers for /api route modules.
export const normalizePositiveInteger = (value, fallback, max = 200) => {
    const numericValue = Number.parseInt(String(value ?? ''), 10);
    if (!Number.isInteger(numericValue) || numericValue < 1) {
        return fallback;
    }
    return Math.min(numericValue, max);
};

export const normalizeOffsetInteger = (value) => {
    const numericValue = Number.parseInt(String(value ?? ''), 10);
    return Number.isInteger(numericValue) && numericValue > 0 ? numericValue : 0;
};
