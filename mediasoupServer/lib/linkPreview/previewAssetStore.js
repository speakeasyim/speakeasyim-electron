import crypto from 'crypto';
import Logger from '../Logger.js';
import { decodeIco } from 'icojs';
import sharp from 'sharp';
import { createSecureFetch, toLoggableOutboundUrl } from '../outboundUrlPolicy.js';
import { db } from '../kyselyDb.js';
import { resolveTimestampValue } from '../utils/imageAssetUtils.js';

const logger = new Logger('PreviewAssetStore');
export const PREVIEW_ASSET_KINDS = Object.freeze({
  IMAGE: 'image',
  FAVICON: 'favicon',
  THUMBNAIL: 'thumbnail'
});
const PREVIEW_ASSET_MAX_REDIRECTS = 3;
const PREVIEW_ASSET_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const PREVIEW_ICO_MAX_VARIANTS = 32;
const PREVIEW_ICO_MAX_AGGREGATE_PAYLOAD_BYTES = PREVIEW_ASSET_MAX_RESPONSE_BYTES;
const PREVIEW_CANONICAL_ASSET_MIME_TYPE = 'image/webp';
const PREVIEW_CANONICAL_IMAGE_MAX_DIMENSION = 1600;
const PREVIEW_CANONICAL_FAVICON_MAX_DIMENSION = 128;
const PREVIEW_CANONICAL_MAX_INPUT_PIXELS = 4096 * 4096;
const PREVIEW_CANONICAL_ALLOWED_RASTER_FORMATS = new Set([
  'png',
  'jpeg',
  'jpg',
  'gif',
  'webp',
  'tiff',
  'heif',
  'avif',
  'bmp'
]);

export class PreviewAssetStore {
  constructor({ policy, sanitizeUrlField, normalizeStoredPreviewMetadata, normalizePreviewAssetSourceUrl }) {
    if (!policy) throw new Error('PreviewAssetStore requires policy');
    if (typeof sanitizeUrlField !== 'function') throw new Error('PreviewAssetStore requires sanitizeUrlField');
    if (typeof normalizeStoredPreviewMetadata !== 'function') throw new Error('PreviewAssetStore requires normalizeStoredPreviewMetadata');
    if (typeof normalizePreviewAssetSourceUrl !== 'function') throw new Error('PreviewAssetStore requires normalizePreviewAssetSourceUrl');
    this._policy = policy;
    this._sanitizeUrlField = sanitizeUrlField;
    this._normalizeStoredPreviewMetadata = normalizeStoredPreviewMetadata;
    this._normalizePreviewAssetSourceUrl = normalizePreviewAssetSourceUrl;
  }

  normalizePreviewAssetKind(kind) {
    const normalized = String(kind || '').trim().toLowerCase();
    if (Object.values(PREVIEW_ASSET_KINDS).includes(normalized)) {
      return normalized;
    }
    return null;
  }

  resolvePreviewAssetUrlFromMetadata(metadata, kind) {
    const normalizedKind = this.normalizePreviewAssetKind(kind);
    if (!metadata || !normalizedKind) {
      return null;
    }

    if (normalizedKind === PREVIEW_ASSET_KINDS.IMAGE) {
      return this._sanitizeUrlField(metadata.image, metadata.url);
    }
    if (normalizedKind === PREVIEW_ASSET_KINDS.FAVICON) {
      return this._sanitizeUrlField(metadata.favicon, metadata.url);
    }
    if (normalizedKind === PREVIEW_ASSET_KINDS.THUMBNAIL) {
      return this._sanitizeUrlField(metadata.embed?.thumbnail, metadata.url);
    }

    return null;
  }

  isIcoBuffer(buffer) {
    return Buffer.isBuffer(buffer) &&
      buffer.length >= 4 &&
      buffer[0] === 0x00 &&
      buffer[1] === 0x00 &&
      buffer[2] === 0x01 &&
      buffer[3] === 0x00;
  }

  validateIcoDecodeBudget(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 6) {
      throw new Error('ICO header is invalid');
    }
    if (buffer.readUInt16LE(0) !== 0 || buffer.readUInt16LE(2) !== 1) {
      throw new Error('ICO header is invalid');
    }

    const count = buffer.readUInt16LE(4);
    if (count < 1 || count > PREVIEW_ICO_MAX_VARIANTS) {
      throw new Error('ICO variant count exceeded limit');
    }

    const directoryEnd = 6 + count * 16;
    if (directoryEnd > buffer.length) {
      throw new Error('ICO directory is truncated');
    }

    let totalPayloadBytes = 0;
    let totalPixels = 0;
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    for (let index = 0; index < count; index += 1) {
      const entryOffset = 6 + index * 16;
      const size = buffer.readUInt32LE(entryOffset + 8);
      const offset = buffer.readUInt32LE(entryOffset + 12);
      if (size === 0 || offset < directoryEnd || offset > buffer.length - size) {
        throw new Error('ICO variant payload is invalid');
      }
      if (size > PREVIEW_ICO_MAX_AGGREGATE_PAYLOAD_BYTES - totalPayloadBytes) {
        throw new Error('ICO encoded payload budget exceeded');
      }
      totalPayloadBytes += size;

      const isPng = size >= pngSignature.length
        && buffer.subarray(offset, offset + pngSignature.length).equals(pngSignature);
      let width;
      let height;
      if (isPng) {
        if (size < 26) {
          throw new Error('ICO PNG header is invalid');
        }
        width = buffer.readUInt32BE(offset + 16);
        height = buffer.readUInt32BE(offset + 20);
      } else {
        if (size < 36) {
          throw new Error('ICO DIB header is invalid');
        }
        const headerSize = buffer.readUInt32LE(offset);
        const storedWidth = buffer.readUInt32LE(offset + 4);
        const storedHeight = buffer.readUInt32LE(offset + 8);
        if (headerSize < 36 || headerSize > size || storedWidth > 0x7fffffff || storedHeight > 0x7fffffff) {
          throw new Error('ICO DIB header is invalid');
        }
        if (storedHeight === 0 || storedHeight % 2 !== 0) {
          throw new Error('ICO DIB dimensions are invalid');
        }
        width = storedWidth;
        height = storedHeight / 2;
      }

      if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
        throw new Error('ICO variant dimensions are invalid');
      }
      if (width > Math.floor(PREVIEW_CANONICAL_MAX_INPUT_PIXELS / height)) {
        throw new Error('ICO decoded pixel budget exceeded');
      }
      const variantPixels = width * height;
      if (variantPixels > PREVIEW_CANONICAL_MAX_INPUT_PIXELS - totalPixels) {
        throw new Error('ICO decoded pixel budget exceeded');
      }
      totalPixels += variantPixels;
    }
  }

  selectBestIcoVariant(images) {
    if (!Array.isArray(images) || images.length === 0) {
      return null;
    }

    return images
      .filter((image) => image?.buffer)
      .sort((left, right) => {
        const leftArea = Number(left?.width || 0) * Number(left?.height || 0);
        const rightArea = Number(right?.width || 0) * Number(right?.height || 0);
        if (leftArea !== rightArea) {
          return rightArea - leftArea;
        }

        const leftDepth = Number(left?.bpp || 0);
        const rightDepth = Number(right?.bpp || 0);
        if (leftDepth !== rightDepth) {
          return rightDepth - leftDepth;
        }

        return Number(right?.buffer?.byteLength || 0) - Number(left?.buffer?.byteLength || 0);
      })[0] || null;
  }

  async canonicalizePreviewAssetBuffer(sourceBuffer, kind, { signal }) {
    signal.throwIfAborted();
    let decodeBuffer = sourceBuffer;

    if (this.isIcoBuffer(decodeBuffer)) {
      this.validateIcoDecodeBudget(decodeBuffer);
      const decodedImages = await decodeIco(decodeBuffer, 'image/png');
      signal.throwIfAborted();
      const bestVariant = this.selectBestIcoVariant(decodedImages);
      if (!bestVariant?.buffer) {
        throw new Error('ICO decode produced no raster image variants');
      }
      decodeBuffer = Buffer.from(bestVariant.buffer);
    }

    let metadata;
    try {
      metadata = await sharp(decodeBuffer, {
        animated: false,
        limitInputPixels: PREVIEW_CANONICAL_MAX_INPUT_PIXELS
      }).metadata();
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`Unsupported preview asset image data: ${error?.message || String(error)}`);
    }
    signal.throwIfAborted();

    const format = String(metadata?.format || '').trim().toLowerCase();
    if (!PREVIEW_CANONICAL_ALLOWED_RASTER_FORMATS.has(format)) {
      throw new Error(`Unsupported preview asset raster format: ${format || 'unknown'}`);
    }

    const maxDimension = kind === PREVIEW_ASSET_KINDS.FAVICON
      ? PREVIEW_CANONICAL_FAVICON_MAX_DIMENSION
      : PREVIEW_CANONICAL_IMAGE_MAX_DIMENSION;

    const canonicalBuffer = await sharp(decodeBuffer, {
      animated: false,
      limitInputPixels: PREVIEW_CANONICAL_MAX_INPUT_PIXELS
    })
      .rotate()
      .resize({
        width: maxDimension,
        height: maxDimension,
        fit: 'inside',
        withoutEnlargement: true
      })
      .webp({
        quality: kind === PREVIEW_ASSET_KINDS.FAVICON ? 100 : 82,
        alphaQuality: 100,
        effort: 4,
        lossless: kind === PREVIEW_ASSET_KINDS.FAVICON
      })
      .toBuffer();
    signal.throwIfAborted();

    if (canonicalBuffer.length === 0) {
      throw new Error('Canonical preview asset output was empty');
    }
    if (canonicalBuffer.length > PREVIEW_ASSET_MAX_RESPONSE_BYTES) {
      throw new Error('Canonical preview asset exceeded size limit');
    }

    return {
      kind,
      mimeType: PREVIEW_CANONICAL_ASSET_MIME_TYPE,
      bodyBuffer: canonicalBuffer,
      fileSize: canonicalBuffer.length,
      contentHash: crypto.createHash('sha256').update(canonicalBuffer).digest('hex')
    };
  }

  async fetchAndCanonicalizePreviewAsset(assetUrl, kind, { signal }) {
    signal.throwIfAborted();
    const response = await this.fetchPreviewAssetResponse(assetUrl, { signal });
    signal.throwIfAborted();
    const bodyBuffer = Buffer.from(await response.arrayBuffer());
    signal.throwIfAborted();
    if (bodyBuffer.length === 0) {
      throw new Error('Preview asset response was empty');
    }
    if (bodyBuffer.length > PREVIEW_ASSET_MAX_RESPONSE_BYTES) {
      throw new Error('Preview asset response exceeded size limit');
    }

    const canonicalAsset = await this.canonicalizePreviewAssetBuffer(bodyBuffer, kind, { signal });
    signal.throwIfAborted();
    return canonicalAsset;
  }

  async canonicalizeAssets(previewUrl, metadata, { signal } ) {
    const normalizedMetadata = this._normalizeStoredPreviewMetadata(metadata, {
      includeError: Boolean(metadata?.error)
    });
    if (!normalizedMetadata) {
      return new Map();
    }

    const candidates = [
      {
        kind: PREVIEW_ASSET_KINDS.IMAGE,
        sourceUrl: this.resolvePreviewAssetUrlFromMetadata(normalizedMetadata, PREVIEW_ASSET_KINDS.IMAGE)
      },
      {
        kind: PREVIEW_ASSET_KINDS.FAVICON,
        sourceUrl: this.resolvePreviewAssetUrlFromMetadata(normalizedMetadata, PREVIEW_ASSET_KINDS.FAVICON)
      },
      {
        kind: PREVIEW_ASSET_KINDS.THUMBNAIL,
        sourceUrl: this.resolvePreviewAssetUrlFromMetadata(normalizedMetadata, PREVIEW_ASSET_KINDS.THUMBNAIL)
      }
    ];

    signal.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const totalRequestMs = this._policy.timeouts.totalRequest;
    const timeoutId = setTimeout(() => {
      controller.abort(new Error(`Preview asset canonicalization timed out after ${totalRequestMs}ms`));
    }, totalRequestMs);

    const storedAssets = new Map();
    try {
      for (const candidate of candidates) {
        if (controller.signal.aborted) {
          break;
        }
        if (!candidate.sourceUrl) {
          continue;
        }

        try {
          const canonicalAsset = await this.fetchAndCanonicalizePreviewAsset(candidate.sourceUrl, candidate.kind, {
            signal: controller.signal
          });
          controller.signal.throwIfAborted();
          storedAssets.set(candidate.kind, canonicalAsset);
        } catch (error) {
          if (controller.signal.aborted && error === controller.signal.reason) {
            logger.debug('Preview asset canonicalization deadline expired', {
              previewUrl: toLoggableOutboundUrl(normalizedMetadata.url || previewUrl),
              kind: candidate.kind
            });
            break;
          }
          logger.debug('Failed to canonicalize preview asset', {
            previewUrl: toLoggableOutboundUrl(normalizedMetadata.url || previewUrl),
            kind: candidate.kind,
            assetUrl: toLoggableOutboundUrl(candidate.sourceUrl),
            error: error?.message || String(error)
          });
        }
      }

      signal.throwIfAborted();
      return storedAssets;
    } finally {
      clearTimeout(timeoutId);
      signal.removeEventListener('abort', abort);
      controller.abort();
    }
  }

  async listAssetDescriptors(cacheKeys) {
    if (!cacheKeys.length) return [];
    return db().selectFrom('link_preview_assets').select(['preview_url', 'kind', 'content_hash'])
      .where('preview_url', 'in', cacheKeys).execute();
  }

  async getStoredAssetForReference({ cacheKey, kind, contentHash }) {
    const row = await db().selectFrom('link_preview_assets').selectAll()
      .where('preview_url', '=', cacheKey).where('kind', '=', kind)
      .where('content_hash', '=', contentHash).executeTakeFirst();
    if (!row) return null;
    const bodyBuffer = Buffer.from(row.image_data);
    if (!bodyBuffer.length) return null;
    return { bodyBuffer, contentHash: row.content_hash };
  }

  async fetchPreviewAssetResponse(assetUrl, { signal }) {
    signal.throwIfAborted();
    const secureFetch = createSecureFetch({
      blockedDomains: this._policy.messagePolicy.blockedDomains,
      dnsTimeoutMs: this._policy.timeouts.dns,
      requestTimeoutMs: this._policy.timeouts.totalRequest,
      maxResponseBytes: PREVIEW_ASSET_MAX_RESPONSE_BYTES,
      requireHttps: true,
      headers: {
        Accept: 'image/*'
      }
    });

    let currentUrl = assetUrl;
    for (let redirectCount = 0; redirectCount <= PREVIEW_ASSET_MAX_REDIRECTS; redirectCount += 1) {
      signal.throwIfAborted();
      const response = await secureFetch(currentUrl, { signal });
      signal.throwIfAborted();
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) {
          throw new Error('Preview asset redirect missing location header');
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }

      if (response.status !== 200) {
        throw new Error(`Preview asset fetch failed with HTTP ${response.status}`);
      }

      return response;
    }

    throw new Error('Preview asset redirect limit exceeded');
  }

  async deleteAssets(trx, url) {
    await trx
      .deleteFrom('link_preview_assets')
      .where('preview_url', '=', url)
      .execute();
  }

  async persistAssets(trx, url, storedAssets) {
    if (!(storedAssets instanceof Map) || storedAssets.size === 0) {
      return;
    }
    const nowValue = resolveTimestampValue();
    await trx
      .insertInto('link_preview_assets')
      .values(Array.from(storedAssets.values()).map((asset) => ({
        preview_url: url,
        kind: asset.kind,
        mime_type: asset.mimeType,
        file_size: asset.fileSize,
        content_hash: asset.contentHash,
        image_data: asset.bodyBuffer,
        created_at: nowValue,
        updated_at: nowValue
      })))
      .execute();
  }
}
