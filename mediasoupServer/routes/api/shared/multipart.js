// Shared multipart field-value normalizer for /api route modules.
export const parseMultipartFieldValue = (field) => {
    if (field === undefined || field === null) {
        return '';
    }
    if (Array.isArray(field)) {
        return parseMultipartFieldValue(field[0]);
    }
    if (typeof field === 'string') {
        return field;
    }
    if (typeof field === 'object' && field !== null && Object.prototype.hasOwnProperty.call(field, 'value')) {
        return String(field.value ?? '');
    }
    return String(field);
};
