import { ATTACHMENT_UPLOAD_REFUSAL_CODES } from '../../../shared/e2eeDeliveryContract.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mapStorageFailure, uploadStorageAdmission } from './uploadStorageAdmission.js';

export const MULTIPART_REGISTRATION_LIMITS = Object.freeze({
  files: 1, parts: 2, fields: 1, fieldNameSize: 64, fieldSize: 1024, headerPairs: 64, fileSize: 1
});
export const MULTIPART_ENVELOPE_MAX_BYTES = 65536;
const STAGING_WRITE_BYTES = 16384;

function refusal(code, statusCode, message, details = {}) {
  return Object.assign(new Error(message), { code, statusCode, details });
}

function mapMultipartFailure(error, maxBytes) {
  if (error?.code === 'FST_REQ_FILE_TOO_LARGE') return refusal('UPLOAD_TOO_LARGE', 413, 'Uploaded file is too large', { maxBytes });
  if (['FST_PARTS_LIMIT', 'FST_FILES_LIMIT', 'FST_FIELDS_LIMIT'].includes(error?.code)) return refusal('UPLOAD_FIELD_INVALID', 413, 'Too many upload fields or files');
  return mapStorageFailure(error);
}

export async function stageMultipartUpload(request, { fileField, textFields = [], maxFileBytes, destination, admission = uploadStorageAdmission }) {
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0) throw new TypeError('Upload requires a positive file limit');
  const contentLength = request.headers['content-length'];
  if (typeof contentLength !== 'string' || !/^[1-9][0-9]*$/u.test(contentLength) || !Number.isSafeInteger(Number(contentLength))) {
    throw refusal('UPLOAD_LENGTH_REQUIRED', 411, 'A valid upload content length is required');
  }
  const declaredBytes = Number(contentLength);
  if (declaredBytes > maxFileBytes + MULTIPART_ENVELOPE_MAX_BYTES) {
    throw Object.assign(refusal('UPLOAD_TOO_LARGE', 413, 'Uploaded file is too large', { maxBytes: maxFileBytes }), { closeConnection: true });
  }
  const parts = request.parts({ highWaterMark: STAGING_WRITE_BYTES, fileHwm: STAGING_WRITE_BYTES, limits: { ...MULTIPART_REGISTRATION_LIMITS, fileSize: maxFileBytes } });
  let reservation;
  try {
    reservation = await admission.reserve({ declaredBytes, destination });
  } catch (error) {
    try {
      for await (const part of parts) {
        if (part.file) for await (const bytes of part.file) { void bytes; }
      }
    } catch (drainError) {
      throw mapMultipartFailure(drainError, maxFileBytes);
    }
    throw mapStorageFailure(error);
  }
  if (!reservation.stagingDir) { reservation.release(); throw new TypeError('Upload destination has no staging directory'); }
  const filePath = path.join(reservation.stagingDir, randomUUID());
  reservation.stagingPath = filePath;
  let disposal;
  const dispose = () => {
    disposal ??= (async () => {
      try {
        await fs.rm(filePath, { force: true });
      } finally {
        reservation.release();
      }
    })();
    return disposal;
  };
  let filePart;
  let byteLength = 0;
  let failure;
  const fields = Object.create(null);
  try {
    await fs.mkdir(reservation.stagingDir, { recursive: true });
    for await (const part of parts) {
      if (failure) {
        if (part.file) for await (const _bytes of part.file) { void _bytes; }
        continue;
      }
      if (part.type !== 'file') {
        if (!textFields.includes(part.fieldname) || Object.hasOwn(fields, part.fieldname) || part.valueTruncated || part.fieldnameTruncated) {
          failure = refusal('UPLOAD_FIELD_INVALID', 400, 'Invalid upload field');
        } else fields[part.fieldname] = part.value;
        continue;
      }
      if (filePart || part.fieldname !== fileField || part.fieldnameTruncated) {
        failure = refusal('UPLOAD_FIELD_INVALID', 400, 'Invalid upload file field');
        for await (const _bytes of part.file) { void _bytes; }
        continue;
      }
      filePart = part;
      let lastChecked = 0;
      const handle = await fs.open(filePath, 'wx');
      try {
        for await (const chunk of part.file) {
          byteLength += chunk.length;
          if (failure) continue;
          if (byteLength > maxFileBytes || byteLength > declaredBytes) {
            failure = refusal('UPLOAD_TOO_LARGE', 413, 'Uploaded file is too large', { maxBytes: maxFileBytes });
            continue;
          }
          if (byteLength - lastChecked >= 1048576) {
            lastChecked = byteLength;
            try {
              await reservation.assertWithin(byteLength);
            } catch (error) {
              failure = mapStorageFailure(error);
              continue;
            }
          }
          try {
            for (let offset = 0; offset < chunk.length; offset += STAGING_WRITE_BYTES) {
              await handle.writeFile(chunk.subarray(offset, offset + STAGING_WRITE_BYTES));
            }
          } catch (error) {
            failure = mapStorageFailure(error);
          }
        }
      } finally {
        await handle.close();
      }
      if (part.file.truncated && !failure) failure = refusal('UPLOAD_TOO_LARGE', 413, 'Uploaded file is too large', { maxBytes: maxFileBytes });
    }
    if (failure) throw failure;
    if (!filePart || byteLength === 0) throw refusal('UPLOAD_FIELD_INVALID', 400, 'An upload file is required');
    await reservation.assertWithin(byteLength);
    return {
      path: filePath,
      byteLength,
      filename: filePart.filename,
      mimetype: filePart.mimetype,
      fields,
      async readHead(length) {
        const handle = await fs.open(filePath, 'r');
        try {
          const bytes = Buffer.alloc(Math.min(length, byteLength));
          const result = await handle.read(bytes, 0, bytes.length, 0);
          return bytes.subarray(0, result.bytesRead);
        } finally {
          await handle.close();
        }
      },
      readAll: () => fs.readFile(filePath),
      dispose
    };
  } catch (error) {
    await dispose();
    throw mapMultipartFailure(error, maxFileBytes);
  }
}

export function sendUploadRefusal(reply, error) {
  const mapped = mapStorageFailure(error);
  if (!['UPLOAD_LENGTH_REQUIRED', 'UPLOAD_TOO_LARGE', 'UPLOAD_FIELD_INVALID', ATTACHMENT_UPLOAD_REFUSAL_CODES.storageFull].includes(mapped?.code)) return false;
  if (mapped.closeConnection) reply.header('Connection', 'close');
  reply.code(mapped.statusCode).send({ code: mapped.code, error: mapped.message, details: mapped.details });
  return true;
}
