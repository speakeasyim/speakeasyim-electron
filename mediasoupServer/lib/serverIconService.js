import { isoTimestamp } from './serverDateTime.js';
import crypto from 'crypto';
import { db } from './kyselyDb.js';
import { getAppFeature } from './appFeatures.js';
import { resolveTimestampValue, coerceVersion, coerceFileSize } from './utils/imageAssetUtils.js';

export const SERVER_ICON_FEATURE_FLAG = 'features.serverIcons';
export const SERVER_ICON_MAX_SIZE_BYTES = 2 * 1024 * 1024;
export const SERVER_ICON_ASSET_ID = 'default';
export const SERVER_ICON_ALLOWED_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp'
]);

export class ServerIconValidationError extends Error {
  constructor(message, { code = 'SERVER_ICON_VALIDATION_ERROR', statusCode = 400, details = null } = {}) {
    super(message);
    this.name = 'ServerIconValidationError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

function isMissingServerIconTableError(error) {
  const message = String(error?.message || '').toLowerCase();
  return (
    (message.includes('no such table') && message.includes('server_icon_assets')) ||
    (message.includes('relation') && message.includes('server_icon_assets') && message.includes('does not exist'))
  );
}

function toBinaryBuffer(imageData) {
  if (Buffer.isBuffer(imageData)) {
    return imageData;
  }
  if (imageData instanceof Uint8Array) {
    return Buffer.from(imageData);
  }
  throw new ServerIconValidationError('server icon file must be binary data', {
    code: 'SERVER_ICON_BINARY_INVALID'
  });
}

function mapServerIconRow(row) {
  if (!row) {
    return null;
  }

  return {
    id: String(row.id || SERVER_ICON_ASSET_ID),
    mimeType: String(row.mime_type || ''),
    fileSize: Number(row.file_size || 0),
    contentHash: String(row.content_hash || ''),
    version: Number(row.version || 0),
    imageData: row.image_data ?? null,
    createdAt: isoTimestamp(row.created_at, 'serverIcon.createdAt'),
    updatedAt: isoTimestamp(row.updated_at, 'serverIcon.updatedAt')
  };
}

export function normalizeServerIconMimeType(rawMimeType) {
  const mimeType = String(rawMimeType || '').trim().toLowerCase();
  if (!SERVER_ICON_ALLOWED_MIME_TYPES.has(mimeType)) {
    throw new ServerIconValidationError(`mime type "${mimeType || 'unknown'}" is not allowed for server icons`, {
      code: 'SERVER_ICON_MIME_NOT_ALLOWED'
    });
  }
  return mimeType;
}

export function isValidServerIconBinary(mimeType, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    return false;
  }

  if (mimeType === 'image/png') {
    return buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a;
  }

  if (mimeType === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }

  if (mimeType === 'image/gif') {
    const signature = buffer.subarray(0, 6).toString('ascii');
    return signature === 'GIF87a' || signature === 'GIF89a';
  }

  if (mimeType === 'image/webp') {
    return buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  }

  return false;
}

export function buildServerIconContentUrl({ version, contentHash } = {}) {
  const numericVersion = coerceVersion(version);
  const hash = String(contentHash || '').trim().toLowerCase();
  const queryParts = [];
  if (numericVersion) {
    queryParts.push(`v=${numericVersion}`);
  }
  if (hash) {
    queryParts.push(`h=${encodeURIComponent(hash.slice(0, 24))}`);
  }
  const versionSuffix = queryParts.length > 0 ? `?${queryParts.join('&')}` : '';
  return `/api/server/icon/content${versionSuffix}`;
}

export function toServerIconMetadata(iconAsset) {
  if (!iconAsset) {
    return {
      iconUrl: null,
      iconVersion: null,
      iconHash: null,
      iconMimeType: null,
      iconFileSize: null,
      iconUpdatedAt: null
    };
  }

  const normalized = {
    contentHash: String(iconAsset.contentHash || ''),
    version: Number(iconAsset.version || 0),
    mimeType: String(iconAsset.mimeType || ''),
    fileSize: Number(iconAsset.fileSize || 0),
    updatedAt: iconAsset.updatedAt || null
  };

  const iconUrl = buildServerIconContentUrl({
    version: normalized.version,
    contentHash: normalized.contentHash
  });

  return {
    iconUrl,
    iconVersion: normalized.version,
    iconHash: normalized.contentHash,
    iconMimeType: normalized.mimeType,
    iconFileSize: normalized.fileSize,
    iconUpdatedAt: normalized.updatedAt
  };
}

export async function isServerIconFeatureEnabled() {
  return getAppFeature(SERVER_ICON_FEATURE_FLAG);
}

export async function getServerIcon({ includeData = false } = {}) {
  let query = db()
    .selectFrom('server_icon_assets')
    .select([
      'id',
      'mime_type',
      'file_size',
      'content_hash',
      'version',
      'created_at',
      'updated_at'
    ])
    .where('id', '=', SERVER_ICON_ASSET_ID);

  if (includeData) {
    query = query.select('image_data');
  }

  try {
    const row = await query.executeTakeFirst();
    return mapServerIconRow(row);
  } catch (error) {
    if (isMissingServerIconTableError(error)) {
      return null;
    }
    throw error;
  }
}

export async function upsertServerIcon({ mimeType, imageData, fileSize = null, writeAudit }) {
  if (typeof writeAudit !== 'function') throw new TypeError('upsertServerIcon requires writeAudit');
  const normalizedMimeType = normalizeServerIconMimeType(mimeType);
  const binaryData = toBinaryBuffer(imageData);
  const declaredSize = fileSize === null || fileSize === undefined ? binaryData.length : Number(fileSize);

  if (!Number.isInteger(declaredSize) || declaredSize <= 0) {
    throw new ServerIconValidationError('server icon file size is invalid', {
      code: 'SERVER_ICON_SIZE_INVALID'
    });
  }
  if (declaredSize !== binaryData.length) {
    throw new ServerIconValidationError('server icon file size does not match uploaded data length', {
      code: 'SERVER_ICON_SIZE_MISMATCH'
    });
  }
  if (declaredSize > SERVER_ICON_MAX_SIZE_BYTES) {
    throw new ServerIconValidationError(`server icon file exceeds ${SERVER_ICON_MAX_SIZE_BYTES} bytes`, {
      code: 'SERVER_ICON_TOO_LARGE',
      statusCode: 413,
      details: { maxSizeBytes: SERVER_ICON_MAX_SIZE_BYTES, fileSize: declaredSize }
    });
  }
  if (!isValidServerIconBinary(normalizedMimeType, binaryData)) {
    throw new ServerIconValidationError('server icon content does not match declared image type', {
      code: 'SERVER_ICON_MIME_MISMATCH'
    });
  }

  const contentHash = crypto.createHash('sha256').update(binaryData).digest('hex');
  const nowValue = resolveTimestampValue();

  const icon = await db().transaction().execute(async (trx) => {
    let row = await trx
      .insertInto('server_icon_assets')
      .values({
        id: SERVER_ICON_ASSET_ID,
        mime_type: normalizedMimeType,
        file_size: declaredSize,
        content_hash: contentHash,
        version: 1,
        image_data: binaryData,
        created_at: nowValue,
        updated_at: nowValue
      })
      .onConflict((oc) => oc
        .column('id')
        .doUpdateSet((eb) => ({
          mime_type: normalizedMimeType,
          file_size: declaredSize,
          content_hash: contentHash,
          image_data: binaryData,
          version: eb('server_icon_assets.version', '+', 1),
          updated_at: nowValue
        })))
      .returning([
        'id',
        'mime_type',
        'file_size',
        'content_hash',
        'version',
        'created_at',
        'updated_at'
      ])
      .executeTakeFirst();

    if (!row) {
      row = await trx
        .selectFrom('server_icon_assets')
        .select([
          'id',
          'mime_type',
          'file_size',
          'content_hash',
          'version',
          'created_at',
          'updated_at'
        ])
        .where('id', '=', SERVER_ICON_ASSET_ID)
        .executeTakeFirst();
    }

    const mapped = mapServerIconRow(row);
    if (!mapped) {
      throw new Error('Failed to persist server icon metadata');
    }

    await writeAudit(trx, mapped);
    return mapped;
  });

  return {
    ...icon,
    ...toServerIconMetadata(icon)
  };
}

export async function removeServerIcon(writeAudit) {
  if (typeof writeAudit !== 'function') throw new TypeError('removeServerIcon requires writeAudit');
  try {
    return await db().transaction().execute(async (trx) => {
      const removed = await trx.deleteFrom('server_icon_assets')
        .where('id', '=', SERVER_ICON_ASSET_ID)
        .executeTakeFirst();
      const changed = Number(removed.numDeletedRows) > 0;
      if (changed) await writeAudit(trx, changed);
      return changed;
    });
  } catch (error) {
    if (isMissingServerIconTableError(error)) {
      return false;
    }
    throw error;
  }
}

export function serverIconMetadataFromRow(row) {
  const version = coerceVersion(row?.iconVersion);
  const fileSize = coerceFileSize(row?.iconFileSize);
  const contentHash = String(row?.iconHash ?? '').trim().toLowerCase();
  const mimeType = String(row?.iconMimeType ?? '').trim().toLowerCase();
  const updatedAt = row?.iconUpdatedAt ?? null;

  if (!version || !fileSize || !contentHash || !mimeType) {
    return null;
  }

  const iconUrl = buildServerIconContentUrl({ version, contentHash });
  return {
    iconUrl,
    iconVersion: version,
    iconHash: contentHash,
    iconMimeType: mimeType,
    iconFileSize: fileSize,
    iconUpdatedAt: updatedAt
  };
}

export default {
  SERVER_ICON_FEATURE_FLAG,
  SERVER_ICON_MAX_SIZE_BYTES,
  SERVER_ICON_ASSET_ID,
  SERVER_ICON_ALLOWED_MIME_TYPES,
  ServerIconValidationError,
  normalizeServerIconMimeType,
  isValidServerIconBinary,
  buildServerIconContentUrl,
  toServerIconMetadata,
  serverIconMetadataFromRow,
  isServerIconFeatureEnabled,
  getServerIcon,
  upsertServerIcon,
  removeServerIcon
};
