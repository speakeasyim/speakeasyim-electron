export function requireCanonicalMaxFileSize(value, label = 'maxFileSize') {
    const maxFileSize = Number(value);
    if (!Number.isSafeInteger(maxFileSize) || maxFileSize <= 0) {
        throw new Error(`${label} must be a positive safe integer`);
    }
    return maxFileSize;
}

function createFileSizeError(message, code, detail = {}) {
    const error = new Error(message);
    error.code = code;
    Object.assign(error, detail);
    return error;
}

export function assertFileWithinUploadLimit({
    file,
    declaredSize,
    maxFileSize,
    label = 'File upload'
} = {}) {
    if (!file || typeof file.arrayBuffer !== 'function') {
        throw createFileSizeError(`${label} requires a File or Blob`, 'FILE_UPLOAD_INVALID_FILE');
    }

    const actualSize = Number(file.size);
    if (!Number.isSafeInteger(actualSize) || actualSize <= 0) {
        throw createFileSizeError(
            `${label} file size must be a positive safe integer`,
            'FILE_UPLOAD_INVALID_SIZE',
            { actualSize: Number.isFinite(actualSize) ? actualSize : null }
        );
    }

    if (declaredSize !== undefined && declaredSize !== null) {
        const normalizedDeclaredSize = Number(declaredSize);
        if (!Number.isSafeInteger(normalizedDeclaredSize) || normalizedDeclaredSize <= 0) {
            throw createFileSizeError(
                `${label} declared size must be a positive safe integer`,
                'FILE_UPLOAD_INVALID_DECLARED_SIZE'
            );
        }
        if (normalizedDeclaredSize !== actualSize) {
            throw createFileSizeError(
                `${label} declared size does not match the File or Blob`,
                'FILE_UPLOAD_SIZE_MISMATCH',
                { actualSize, declaredSize: normalizedDeclaredSize }
            );
        }
    }

    const canonicalMaxFileSize = requireCanonicalMaxFileSize(maxFileSize, `${label} maxFileSize`);
    if (actualSize > canonicalMaxFileSize) {
        throw createFileSizeError(
            `${label} exceeds the room file-size limit`,
            'FILE_UPLOAD_SIZE_EXCEEDED',
            { actualSize, maxFileSize: canonicalMaxFileSize }
        );
    }

    return Object.freeze({ size: actualSize, maxFileSize: canonicalMaxFileSize });
}
