import { isoTimestamp } from './serverDateTime.js';
import crypto from 'crypto';
import { db } from './kyselyDb.js';
import { normalizeUserAvatarAssetPath } from './authenticatedAssetPaths.js';
import { resolveTimestampValue, coerceVersion, coerceFileSize } from './utils/imageAssetUtils.js';

export const USER_AVATAR_MAX_SIZE_BYTES = 2 * 1024 * 1024;
export const USER_AVATAR_ALLOWED_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp'
]);

export class UserAvatarValidationError extends Error {
  constructor(message, { code = 'USER_AVATAR_VALIDATION_ERROR', statusCode = 400, details = null } = {}) {
    super(message);
    this.name = 'UserAvatarValidationError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

function normalizeUserId(rawUserId) {
  if (typeof rawUserId !== 'string') {
    throw new UserAvatarValidationError('userId must be a string', {
      code: 'USER_AVATAR_USER_ID_INVALID'
    });
  }

  const userId = rawUserId;
  if (!userId) {
    throw new UserAvatarValidationError('userId cannot be empty', {
      code: 'USER_AVATAR_USER_ID_INVALID'
    });
  }
  return userId;
}

function normalizeOptionalText(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  return trimmed || null;
}

function requireAuthenticatedUserText(userLike, fieldName) {
  const value = normalizeOptionalText(userLike?.[fieldName]);
  if (!value) {
    throw new Error(`Authenticated user is missing required ${fieldName}`);
  }
  return value;
}

function toBinaryBuffer(imageData) {
  if (Buffer.isBuffer(imageData)) {
    return imageData;
  }
  if (imageData instanceof Uint8Array) {
    return Buffer.from(imageData);
  }
  throw new UserAvatarValidationError('avatar file must be binary data', {
    code: 'USER_AVATAR_BINARY_INVALID'
  });
}

function mapUserAvatarRow(row) {
  if (!row) {
    return null;
  }

  return {
    userId: String(row.user_id ?? ''),
    mimeType: String(row.mime_type || ''),
    fileSize: Number(row.file_size || 0),
    contentHash: String(row.content_hash || ''),
    version: Number(row.version || 0),
    imageData: row.image_data ?? null,
    createdAt: isoTimestamp(row.created_at, 'userAvatar.createdAt'),
    updatedAt: isoTimestamp(row.updated_at, 'userAvatar.updatedAt')
  };
}

export function normalizeUserAvatarMimeType(rawMimeType) {
  const mimeType = String(rawMimeType || '').trim().toLowerCase();
  if (!USER_AVATAR_ALLOWED_MIME_TYPES.has(mimeType)) {
    throw new UserAvatarValidationError(`mime type "${mimeType || 'unknown'}" is not allowed for avatars`, {
      code: 'USER_AVATAR_MIME_NOT_ALLOWED'
    });
  }
  return mimeType;
}

export function isValidUserAvatarBinary(mimeType, buffer) {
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

export function buildUserAvatarContentUrl(userId, { version, contentHash } = {}) {
  const normalizedUserId = normalizeUserId(userId);
  const encodedUserId = encodeURIComponent(normalizedUserId);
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
  return `/api/users/${encodedUserId}/avatar${versionSuffix}`;
}

export function toUserAvatarMetadata(avatar) {
  if (!avatar) {
    return {
      avatarUrl: null,
      avatarVersion: null,
      avatarHash: null,
      avatarMimeType: null,
      avatarFileSize: null,
      avatarUpdatedAt: null
    };
  }

  const normalized = {
    userId: String(avatar.userId ?? ''),
    contentHash: String(avatar.contentHash || ''),
    version: Number(avatar.version || 0),
    mimeType: String(avatar.mimeType || ''),
    fileSize: Number(avatar.fileSize || 0),
    updatedAt: avatar.updatedAt || null
  };

  return {
    avatarUrl: buildUserAvatarContentUrl(normalized.userId, {
      version: normalized.version,
      contentHash: normalized.contentHash
    }),
    avatarVersion: normalized.version,
    avatarHash: normalized.contentHash,
    avatarMimeType: normalized.mimeType,
    avatarFileSize: normalized.fileSize,
    avatarUpdatedAt: normalized.updatedAt
  };
}

// Kysely join+select for the user_avatar_assets LEFT JOIN. Every query that wants
// avatarMetadataFromRow() below to resolve an avatar MUST route through this helper rather than
// hand-writing the alias list — a raw/renamed column here silently nulls every avatar
// (avatarMetadataFromRow returns null when ANY of the four required columns is missing).
export function joinUserAvatarColumns(qb, { userIdColumn } = {}) {
  if (!userIdColumn) {
    throw new TypeError('joinUserAvatarColumns requires { userIdColumn } (e.g. "u.id" or "m.user_id")');
  }
  return qb
    .leftJoin('user_avatar_assets as ua', 'ua.user_id', userIdColumn)
    .select([
      'ua.mime_type as avatarMimeType',
      'ua.file_size as avatarFileSize',
      'ua.content_hash as avatarHash',
      'ua.version as avatarVersion',
      'ua.updated_at as avatarUpdatedAt'
    ]);
}

// Row-shape contract produced by joinUserAvatarColumns() above — see its column list.
export function avatarMetadataFromRow(row, userId = null) {
  const resolvedUserId = (userId ?? '');
  const version = coerceVersion(row?.avatarVersion);
  const fileSize = coerceFileSize(row?.avatarFileSize);
  const contentHash = String(row?.avatarHash ?? '').trim().toLowerCase();
  const mimeType = String(row?.avatarMimeType ?? '').trim().toLowerCase();
  if (!resolvedUserId || !version || !contentHash || !mimeType || !fileSize) {
    return null;
  }

  return {
    avatarUrl: buildUserAvatarContentUrl(resolvedUserId, {
      version,
      contentHash
    }),
    avatarVersion: version,
    avatarHash: contentHash,
    avatarMimeType: mimeType,
    avatarFileSize: fileSize,
    avatarUpdatedAt: isoTimestamp(row.avatarUpdatedAt, 'userAvatar.updatedAt')
  };
}

function metadataFromCanonicalAvatarRecord(avatar, userId) {
  if (!avatar || typeof avatar !== 'object' || Array.isArray(avatar)) {
    throw new UserAvatarValidationError('avatar metadata record must be an object', {
      code: 'USER_AVATAR_RECORD_INVALID'
    });
  }

  const normalizedAvatar = {
    userId,
    mimeType: avatar.mimeType ?? null,
    fileSize: avatar.fileSize ?? null,
    contentHash: avatar.contentHash ?? null,
    version: avatar.version ?? null,
    updatedAt: avatar.updatedAt ?? null
  };

  if (!normalizedAvatar.mimeType || !normalizedAvatar.fileSize || !normalizedAvatar.contentHash || !normalizedAvatar.version) {
    throw new UserAvatarValidationError('avatar metadata record must use canonical fields', {
      code: 'USER_AVATAR_RECORD_INVALID'
    });
  }

  return toUserAvatarMetadata(normalizedAvatar);
}

function toCanonicalAvatarTarget(target) {
  const base = target && typeof target === 'object' ? target : {};

  return {
    ...base,
    avatarUrl: normalizeUserAvatarAssetPath(base.avatarUrl ?? null) || null
  };
}

function toCanonicalAuthenticatedUserTarget(userLike) {
  const { image: _image, ...base } = toCanonicalAvatarTarget(userLike);
  const name = requireAuthenticatedUserText(base, 'name');
  const displayName = normalizeOptionalText(base.displayName);

  return {
    ...base,
    id: requireAuthenticatedUserText(base, 'id'),
    email: normalizeOptionalText(base.email),
    name,
    displayName: displayName === null ? name : displayName
  };
}

export function applyAvatarMetadata(target, metadata) {
  const base = target && typeof target === 'object' ? target : {};
  const effectiveMetadata = metadata || null;
  const canonicalAvatar = normalizeUserAvatarAssetPath(effectiveMetadata?.avatarUrl ?? null);

  return {
    ...base,
    avatarUrl: canonicalAvatar,
    avatarVersion: effectiveMetadata?.avatarVersion ?? null,
    avatarHash: effectiveMetadata?.avatarHash ?? null,
    avatarMimeType: effectiveMetadata?.avatarMimeType ?? null,
    avatarFileSize: effectiveMetadata?.avatarFileSize ?? null,
    avatarUpdatedAt: effectiveMetadata?.avatarUpdatedAt ?? null
  };
}

export function shapeAuthenticatedUser(userLike) {
  return applyAvatarMetadata(toCanonicalAuthenticatedUserTarget(userLike), null);
}

export async function getUserAvatarByUserId(userId, { includeData = false } = {}) {
  const normalizedUserId = normalizeUserId(userId);
  let query = db()
    .selectFrom('user_avatar_assets')
    .select([
      'user_id',
      'mime_type',
      'file_size',
      'content_hash',
      'version',
      'created_at',
      'updated_at'
    ])
    .where('user_id', '=', normalizedUserId);

  if (includeData) {
    query = query.select('image_data');
  }

  const row = await query.executeTakeFirst();
  return mapUserAvatarRow(row);
}

export async function upsertUserAvatar({ userId, mimeType, imageData, fileSize = null, writeAudit }) {
  if (typeof writeAudit !== 'function') throw new TypeError('upsertUserAvatar requires writeAudit');
  const normalizedUserId = normalizeUserId(userId);
  const normalizedMimeType = normalizeUserAvatarMimeType(mimeType);
  const binaryData = toBinaryBuffer(imageData);
  const declaredSize = fileSize === null || fileSize === undefined ? binaryData.length : Number(fileSize);

  if (!Number.isInteger(declaredSize) || declaredSize <= 0) {
    throw new UserAvatarValidationError('avatar file size is invalid', {
      code: 'USER_AVATAR_SIZE_INVALID'
    });
  }
  if (declaredSize !== binaryData.length) {
    throw new UserAvatarValidationError('avatar file size does not match uploaded data length', {
      code: 'USER_AVATAR_SIZE_MISMATCH'
    });
  }
  if (declaredSize > USER_AVATAR_MAX_SIZE_BYTES) {
    throw new UserAvatarValidationError(`avatar file exceeds ${USER_AVATAR_MAX_SIZE_BYTES} bytes`, {
      code: 'USER_AVATAR_TOO_LARGE',
      statusCode: 413,
      details: { maxSizeBytes: USER_AVATAR_MAX_SIZE_BYTES, fileSize: declaredSize }
    });
  }
  if (!isValidUserAvatarBinary(normalizedMimeType, binaryData)) {
    throw new UserAvatarValidationError('avatar file content does not match declared image type', {
      code: 'USER_AVATAR_MIME_MISMATCH'
    });
  }

  const contentHash = crypto.createHash('sha256').update(binaryData).digest('hex');
  const nowValue = resolveTimestampValue();

  const avatar = await db().transaction().execute(async (trx) => {
    let row = await trx
      .insertInto('user_avatar_assets')
      .values({
        user_id: normalizedUserId,
        mime_type: normalizedMimeType,
        file_size: declaredSize,
        content_hash: contentHash,
        version: 1,
        image_data: binaryData,
        created_at: nowValue,
        updated_at: nowValue
      })
      .onConflict((oc) => oc
        .column('user_id')
        .doUpdateSet((eb) => ({
          mime_type: normalizedMimeType,
          file_size: declaredSize,
          content_hash: contentHash,
          image_data: binaryData,
          version: eb('user_avatar_assets.version', '+', 1),
          updated_at: nowValue
        })))
      .returning([
        'user_id',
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
        .selectFrom('user_avatar_assets')
        .select([
          'user_id',
          'mime_type',
          'file_size',
          'content_hash',
          'version',
          'created_at',
          'updated_at'
        ])
        .where('user_id', '=', normalizedUserId)
        .executeTakeFirst();
    }

    const mapped = mapUserAvatarRow(row);
    if (!mapped) {
      throw new Error('Failed to persist user avatar metadata');
    }
    await writeAudit(trx, mapped);
    return mapped;
  });

  return {
    ...avatar,
    ...toUserAvatarMetadata(avatar)
  };
}

export async function removeUserAvatar(userId, writeAudit) {
  if (typeof writeAudit !== 'function') throw new TypeError('removeUserAvatar requires writeAudit');
  const normalizedUserId = normalizeUserId(userId);
  return db().transaction().execute(async (trx) => {
    const removed = await trx.deleteFrom('user_avatar_assets')
      .where('user_id', '=', normalizedUserId)
      .executeTakeFirst();
    const changed = Number(removed.numDeletedRows) > 0;
    if (changed) await writeAudit(trx, changed);
    return changed;
  });
}

export async function attachAvatarMetadataToUser(userLike, { avatar = null } = {}) {
  const base = toCanonicalAuthenticatedUserTarget(userLike);
  const userId = base.id;

  let avatarMetadata = null;
  if (avatar !== null && avatar !== undefined) {
    avatarMetadata = metadataFromCanonicalAvatarRecord(avatar, userId);
  }
  if (!avatarMetadata) {
    const avatarRow = await getUserAvatarByUserId(userId);
    avatarMetadata = avatarRow ? toUserAvatarMetadata(avatarRow) : null;
  }

  return applyAvatarMetadata(base, avatarMetadata);
}

export default {
  USER_AVATAR_MAX_SIZE_BYTES,
  USER_AVATAR_ALLOWED_MIME_TYPES,
  UserAvatarValidationError,
  normalizeUserAvatarMimeType,
  isValidUserAvatarBinary,
  buildUserAvatarContentUrl,
  toUserAvatarMetadata,
  joinUserAvatarColumns,
  avatarMetadataFromRow,
  applyAvatarMetadata,
  shapeAuthenticatedUser,
  getUserAvatarByUserId,
  upsertUserAvatar,
  removeUserAvatar,
  attachAvatarMetadataToUser
};
