const DISPLAY_LABEL_MAX_LENGTH = 100;
const DISPLAY_LABEL_FORBIDDEN_PATTERN = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

function createDisplayLabelError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = code === 'USER_DISPLAY_NAME_TAKEN' ? 409 : 400;
  return error;
}

export function normalizeDisplayLabel(value, { nullable = false } = {}) {
  if (value === null && nullable) {
    return null;
  }
  if (typeof value !== 'string') {
    throw createDisplayLabelError('USER_DISPLAY_NAME_INVALID', 'Display name must be a string');
  }
  const normalized = value.trim();
  if (!normalized) {
    throw createDisplayLabelError('USER_DISPLAY_NAME_INVALID', 'Display name cannot be empty');
  }
  if (normalized.length > DISPLAY_LABEL_MAX_LENGTH) {
    throw createDisplayLabelError('USER_DISPLAY_NAME_INVALID', `Display name cannot exceed ${DISPLAY_LABEL_MAX_LENGTH} characters`);
  }
  if (DISPLAY_LABEL_FORBIDDEN_PATTERN.test(normalized)) {
    throw createDisplayLabelError('USER_DISPLAY_NAME_INVALID', 'Display name contains forbidden characters');
  }
  return normalized;
}

export function normalizeDisplayLabelKey(value) {
  return normalizeDisplayLabel(value).replace(/[A-Z]/g, (character) => character.toLowerCase());
}

export function translateDisplayLabelDatabaseError(error) {
  const message = String(error?.message || '');
  const constraint = String(error?.constraint || '');
  if (
    message.includes('USER_DISPLAY_LABEL_TAKEN')
    || constraint === 'user_display_labels_normalized_label_unique'
    || message.includes('user_display_labels.normalized_label')
  ) {
    return createDisplayLabelError('USER_DISPLAY_NAME_TAKEN', 'Display name is already taken. Choose another.');
  }
  if (message.includes('USER_DISPLAY_LABEL_INVALID')) {
    return createDisplayLabelError('USER_DISPLAY_NAME_INVALID', 'Display name is invalid');
  }
  return error;
}
