export function resolveTimestampValue() {
  return new Date();
}

export function coerceVersion(rawVersion) {
  const version = Number(rawVersion);
  return Number.isInteger(version) && version > 0 ? version : null;
}

export function coerceFileSize(rawFileSize) {
  const fileSize = Number(rawFileSize);
  return Number.isInteger(fileSize) && fileSize > 0 ? fileSize : null;
}
