import { isoTimestamp } from './serverDateTime.js';
import crypto from 'crypto';
import { db, isSqlite } from './kyselyDb.js';
import { getAppFeature } from './appFeatures.js';
import { DEFAULT_CUSTOM_EMOJI_POLICY, getRuntimeConfigSnapshot } from './runtimeConfig.js';

export const CUSTOM_EMOJI_FEATURE_FLAG = 'features.customEmoji';
export const CUSTOM_EMOJI_SHORTCODE_REGEX = /^[a-z0-9_]{2,32}$/;
export const CUSTOM_EMOJI_TOKEN_REGEX = /^:([a-z0-9_]{2,32}):$/i;
export const CUSTOM_EMOJI_ALLOWED_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp'
]);

const POLICY_KEYS = Object.freeze({
  maxCount: 'chat.customEmoji.maxCount',
  maxAssetSizeBytes: 'chat.customEmoji.maxAssetSizeBytes'
});

const POLICY_DEFAULTS = DEFAULT_CUSTOM_EMOJI_POLICY;

let sqliteQuotaMutationQueue = Promise.resolve();

async function runWithSqliteQuotaLock(work) {
  const previous = sqliteQuotaMutationQueue;
  let releaseCurrent = () => {};
  sqliteQuotaMutationQueue = new Promise((resolve) => {
    releaseCurrent = resolve;
  });

  await previous;
  try {
    return await work();
  } finally {
    releaseCurrent();
  }
}

export class CustomEmojiValidationError extends Error {
  constructor(message, { code = 'CUSTOM_EMOJI_VALIDATION_ERROR', statusCode = 400, details = null } = {}) {
    super(message);
    this.name = 'CustomEmojiValidationError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

function isMissingCustomEmojiTableError(error) {
  const message = String(error?.message || '').toLowerCase();
  return (
    (message.includes('no such table') && message.includes('custom_emojis')) ||
    (message.includes('relation') && message.includes('custom_emojis') && message.includes('does not exist'))
  );
}

function isUniqueConstraintError(error) {
  const message = String(error?.message || '').toLowerCase();
  if (error?.code === '23505') {
    return true;
  }
  if (message.includes('unique constraint')) {
    return true;
  }
  if (message.includes('unique failed')) {
    return true;
  }
  return message.includes('duplicate key');
}

function isSerializationFailure(error) {
  const message = String(error?.message || '').toLowerCase();
  if (error?.code === '40001') {
    return true;
  }
  if (message.includes('serialization')) {
    return true;
  }
  return message.includes('could not serialize access');
}

export function isValidCustomEmojiBinary(mimeType, buffer) {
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

export async function isCustomEmojiFeatureEnabled() {
  return getAppFeature(CUSTOM_EMOJI_FEATURE_FLAG);
}

export async function getCustomEmojiPolicy() {
  const runtimeConfigSnapshot = await getRuntimeConfigSnapshot();
  const runtimeValues = runtimeConfigSnapshot?.values || {};
  const maxCountRaw = runtimeValues[POLICY_KEYS.maxCount] ?? POLICY_DEFAULTS.maxCount;
  const maxAssetSizeBytesRaw = runtimeValues[POLICY_KEYS.maxAssetSizeBytes] ?? POLICY_DEFAULTS.maxAssetSizeBytes;

  const maxCount = Number(maxCountRaw);
  const maxAssetSizeBytes = Number(maxAssetSizeBytesRaw);

  return {
    maxCount: Number.isInteger(maxCount) && maxCount > 0 ? maxCount : POLICY_DEFAULTS.maxCount,
    maxAssetSizeBytes: Number.isInteger(maxAssetSizeBytes) && maxAssetSizeBytes > 0
      ? maxAssetSizeBytes
      : POLICY_DEFAULTS.maxAssetSizeBytes
  };
}

export function normalizeCustomEmojiShortcode(rawShortcode) {
  if (typeof rawShortcode !== 'string') {
    throw new CustomEmojiValidationError('shortcode must be a string', {
      code: 'EMOJI_SHORTCODE_INVALID'
    });
  }

  const trimmed = rawShortcode.trim().toLowerCase();
  const withoutColons = trimmed.replace(/^:/, '').replace(/:$/, '');
  if (!CUSTOM_EMOJI_SHORTCODE_REGEX.test(withoutColons)) {
    throw new CustomEmojiValidationError(
      'shortcode must be 2-32 characters using lowercase letters, numbers, or underscore',
      { code: 'EMOJI_SHORTCODE_INVALID' }
    );
  }
  return withoutColons;
}

export function normalizeCustomEmojiToken(rawValue) {
  if (typeof rawValue !== 'string') {
    return null;
  }
  const trimmed = rawValue.trim();
  const match = trimmed.match(CUSTOM_EMOJI_TOKEN_REGEX);
  if (!match) {
    return null;
  }
  return match[1].toLowerCase();
}

export function normalizeCustomEmojiId(rawValue) {
  const numeric = Number.parseInt(String(rawValue), 10);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    return null;
  }
  return numeric;
}

export function normalizeCustomEmojiMimeType(rawMimeType) {
  const normalized = String(rawMimeType || '').trim().toLowerCase();
  if (!CUSTOM_EMOJI_ALLOWED_MIME_TYPES.has(normalized)) {
    throw new CustomEmojiValidationError(
      `mime type "${normalized || 'unknown'}" is not allowed for custom emoji`,
      { code: 'EMOJI_MIME_NOT_ALLOWED' }
    );
  }
  return normalized;
}

function mapCustomEmojiRow(row) {
  if (!row) {
    return null;
  }

  return {
    id: Number(row.id),
    shortcode: String(row.shortcode || '').toLowerCase(),
    originalFileName: row.original_file_name,
    mimeType: row.mime_type,
    fileSize: Number(row.file_size || 0),
    contentHash: row.content_hash,
    imageData: row.image_data,
    createdBy: row.created_by,
    createdAt: isoTimestamp(row.created_at, 'customEmoji.createdAt'),
    retired: row.retired_at !== null,
    updatedAt: isoTimestamp(row.updated_at, 'customEmoji.updatedAt')
  };
}

export function toCustomEmojiResponse(emoji) {
  if (!emoji) return null;
  return {
    id: Number(emoji.id),
    shortcode: emoji.shortcode,
    shortcodes: emoji.shortcodes,
    retired: emoji.retired,
    token: `:${emoji.shortcode}:`,
    mimeType: emoji.mimeType,
    fileSize: Number(emoji.fileSize),
    contentHash: emoji.contentHash,
    contentUrl: `/api/custom-emojis/${emoji.id}/content`,
    createdAt: emoji.createdAt,
    updatedAt: emoji.updatedAt
  };
}

async function attachShortcodes(emoji) {
  if (!emoji) return null;
  const rows = await db().selectFrom('custom_emoji_shortcodes').select('shortcode')
    .where('emoji_id', '=', emoji.id).orderBy('shortcode').execute();
  return { ...emoji, shortcodes: rows.map(row => row.shortcode) };
}

export async function listCustomEmojis({ includeData = false } = {}) {
  let query = db()
    .selectFrom('custom_emojis')
    .select([
      'id',
      'shortcode',
      'original_file_name',
      'mime_type',
      'file_size',
      'content_hash',
      'created_by',
      'created_at',
      'updated_at',
      'retired_at'
    ]);

  if (includeData) {
    query = query.select('image_data');
  }

  try {
    const rows = await query
      .orderBy('shortcode', 'asc')
      .execute();

    if (rows.length === 0) return [];
    const bindings = await db().selectFrom('custom_emoji_shortcodes').select(['emoji_id', 'shortcode'])
      .where('emoji_id', 'in', rows.map(row => row.id)).orderBy('shortcode').execute();
    const shortcodesById = new Map(rows.map(row => [Number(row.id), []]));
    for (const binding of bindings) shortcodesById.get(Number(binding.emoji_id)).push(binding.shortcode);
    return rows.map(row => ({ ...mapCustomEmojiRow(row), shortcodes: shortcodesById.get(Number(row.id)) }));
  } catch (error) {
    if (isMissingCustomEmojiTableError(error)) {
      return [];
    }
    throw error;
  }
}

export async function countCustomEmojis() {
  try {
    const row = await db()
      .selectFrom('custom_emojis')
      .select((eb) => eb.fn.count('id').as('count'))
      .where('retired_at', 'is', null)
      .executeTakeFirst();

    return Number(row?.count || 0);
  } catch (error) {
    if (isMissingCustomEmojiTableError(error)) {
      return 0;
    }
    throw error;
  }
}

export async function getCustomEmojiById(emojiId, { includeData = false } = {}) {
  let query = db()
    .selectFrom('custom_emojis')
    .select([
      'id',
      'shortcode',
      'original_file_name',
      'mime_type',
      'file_size',
      'content_hash',
      'created_by',
      'created_at',
      'updated_at',
      'retired_at'
    ])
    .where('id', '=', emojiId);

  if (includeData) {
    query = query.select('image_data');
  }

  try {
    const row = await query.executeTakeFirst();
    return attachShortcodes(mapCustomEmojiRow(row));
  } catch (error) {
    if (isMissingCustomEmojiTableError(error)) {
      return null;
    }
    throw error;
  }
}

export async function getCustomEmojiByShortcode(shortcode, { includeData = false } = {}) {
  const binding = await db().selectFrom('custom_emoji_shortcodes').select('emoji_id')
    .where('shortcode', '=', normalizeCustomEmojiShortcode(shortcode)).executeTakeFirst();
  return binding ? getCustomEmojiById(binding.emoji_id, { includeData }) : null;
}

function reservedShortcodeError(shortcode) {
  return new CustomEmojiValidationError(`:${shortcode}: was used by an earlier emoji and stays reserved so old messages keep their image`, {
    code: 'EMOJI_SHORTCODE_RESERVED', statusCode: 409
  });
}

export async function updateCustomEmojiShortcode(emojiId, shortcode) {
  const normalizedShortcode = normalizeCustomEmojiShortcode(shortcode);
  try {
    await db().transaction().execute(async trx => {
      const existing = await trx.selectFrom('custom_emojis').select('id').where('id', '=', emojiId).executeTakeFirst();
      if (!existing) return;
      const binding = await trx.selectFrom('custom_emoji_shortcodes').select('emoji_id')
        .where('shortcode', '=', normalizedShortcode).executeTakeFirst();
      if (binding && Number(binding.emoji_id) !== Number(emojiId)) throw reservedShortcodeError(normalizedShortcode);
      if (!binding) await trx.insertInto('custom_emoji_shortcodes')
        .values({ shortcode: normalizedShortcode, emoji_id: emojiId }).execute();
      await trx.updateTable('custom_emojis').set({ shortcode: normalizedShortcode, updated_at: new Date() })
        .where('id', '=', emojiId).execute();
    });
  } catch (error) {
    if (isUniqueConstraintError(error)) throw reservedShortcodeError(normalizedShortcode);
    throw error;
  }
  return getCustomEmojiById(emojiId);
}

export async function createCustomEmojiWithQuota({
  policy,
  shortcode,
  originalFileName,
  mimeType,
  fileSize,
  imageData,
  createdBy
}) {
  const normalizedShortcode = normalizeCustomEmojiShortcode(shortcode);
  const normalizedMimeType = normalizeCustomEmojiMimeType(mimeType);
  const numericSize = Number(fileSize);
  if (!Number.isFinite(numericSize) || numericSize <= 0) {
    throw new CustomEmojiValidationError('file size must be a positive integer', {
      code: 'EMOJI_FILE_SIZE_INVALID'
    });
  }
  if (!Buffer.isBuffer(imageData) || imageData.length === 0) {
    throw new CustomEmojiValidationError('emoji image payload is empty or invalid', {
      code: 'EMOJI_FILE_INVALID'
    });
  }
  if (numericSize !== imageData.length) {
    throw new CustomEmojiValidationError('file size does not match payload length', {
      code: 'EMOJI_FILE_SIZE_MISMATCH'
    });
  }

  const payloadHash = crypto.createHash('sha256').update(imageData).digest('hex');
  const nowValue = new Date();
  const maxCount = Number(policy?.maxCount || POLICY_DEFAULTS.maxCount);

  try {
    const createWithinTransaction = async () => {
      const transactionBuilder = db().transaction();
      let isolatedTransaction = transactionBuilder;
      if (!isSqlite()) {
        if (typeof transactionBuilder.setIsolationLevel !== 'function') {
          throw new CustomEmojiValidationError('Serializable transaction support is unavailable for quota enforcement', {
            code: 'EMOJI_STORAGE_NOT_READY',
            statusCode: 503
          });
        }
        isolatedTransaction = transactionBuilder.setIsolationLevel('serializable');
      }

      return isolatedTransaction.execute(async (trx) => {
        const countRow = await trx
          .selectFrom('custom_emojis')
          .select((eb) => eb.fn.count('id').as('count'))
      .where('retired_at', 'is', null)
          .executeTakeFirst();
        const existingCount = Number(countRow?.count || 0);
        if (existingCount >= maxCount) {
          throw new CustomEmojiValidationError('Custom emoji quota reached', {
            code: 'EMOJI_QUOTA_EXCEEDED',
            statusCode: 409,
            details: {
              currentCount: existingCount,
              maxCount
            }
          });
        }

        const duplicate = await trx
          .selectFrom('custom_emoji_shortcodes')
          .select('emoji_id')
          .where('shortcode', '=', normalizedShortcode)
          .executeTakeFirst();
        if (duplicate) {
          throw reservedShortcodeError(normalizedShortcode);
        }

        const values = {
          shortcode: normalizedShortcode,
          original_file_name: String(originalFileName || 'emoji'),
          mime_type: normalizedMimeType,
          file_size: numericSize,
          content_hash: payloadHash,
          image_data: imageData,
          created_by: createdBy,
          created_at: nowValue,
          updated_at: nowValue
        };

        const inserted = await trx.insertInto('custom_emojis').values(values).returningAll().executeTakeFirstOrThrow();
        await trx.insertInto('custom_emoji_shortcodes').values({ shortcode: normalizedShortcode, emoji_id: inserted.id }).execute();
        return { ...mapCustomEmojiRow(inserted), shortcodes: [normalizedShortcode] };
      });
    };

    if (isSqlite()) {
      return runWithSqliteQuotaLock(createWithinTransaction);
    }

    return await createWithinTransaction();
  } catch (error) {
    if (isMissingCustomEmojiTableError(error)) {
      throw new CustomEmojiValidationError('Custom emoji storage is not initialized', {
        code: 'EMOJI_STORAGE_NOT_READY',
        statusCode: 503
      });
    }
    if (isSerializationFailure(error)) {
      throw new CustomEmojiValidationError('Custom emoji quota check conflicted with another request. Please retry.', {
        code: 'EMOJI_QUOTA_RETRY_REQUIRED',
        statusCode: 409
      });
    }
    if (isUniqueConstraintError(error)) {
      throw reservedShortcodeError(normalizedShortcode);
    }
    throw error;
  }
}

export async function deleteCustomEmoji(emojiId) {
  const result = await db().updateTable('custom_emojis').set({ retired_at: new Date(), updated_at: new Date() })
    .where('id', '=', emojiId).where('retired_at', 'is', null).executeTakeFirst();
  return Number(result.numUpdatedRows) > 0;
}

export async function restoreCustomEmoji(emojiId, policy) {
  const work = async () => {
    let transaction = db().transaction();
    if (!isSqlite()) transaction = transaction.setIsolationLevel('serializable');
    await transaction.execute(async trx => {
      const emoji = await trx.selectFrom('custom_emojis').selectAll().where('id', '=', emojiId).executeTakeFirst();
      if (!emoji) return;
      if (emoji.retired_at === null) return;
      const count = await trx.selectFrom('custom_emojis').select(eb => eb.fn.count('id').as('count'))
        .where('retired_at', 'is', null).executeTakeFirst();
      if (Number(count.count) >= policy.maxCount) throw new CustomEmojiValidationError('Custom emoji quota reached', { code: 'EMOJI_QUOTA_EXCEEDED', statusCode: 409 });
      await trx.updateTable('custom_emojis').set({ retired_at: null, updated_at: new Date() }).where('id', '=', emojiId).execute();
    });
    return getCustomEmojiById(emojiId);
  };
  return isSqlite() ? runWithSqliteQuotaLock(work) : work();
}
