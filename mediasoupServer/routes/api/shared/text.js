// Shared optional-text normalizer for /api route modules.
export const normalizeOptionalText = (value) => {
    if (typeof value !== 'string') {
        return null;
    }

    const trimmed = value.trim();
    return trimmed ? trimmed : null;
};
