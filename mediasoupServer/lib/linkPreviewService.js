import Logger from './Logger.js';
import embedService from './embedService.js';
import { toLoggableOutboundUrl } from './outboundUrlPolicy.js';
import { db, isSqlite } from './kyselyDb.js';
import { isoTimestamp, normalizeDate } from './serverDateTime.js';
import { LinkPreviewPolicyStore } from './linkPreview/linkPreviewPolicyStore.js';
import { PreviewAssetStore, PREVIEW_ASSET_KINDS } from './linkPreview/previewAssetStore.js';
import { URL } from 'url';
import { setTimeout as delay } from 'node:timers/promises';
import { buildLinkPreviewAssetPath } from './authenticatedAssetPaths.js';
import { wakePeriodicSweep } from './periodicSweep.js';
import * as references from './linkPreview/linkPreviewReferenceStore.js';

export const LINK_PREVIEW_MAINTENANCE_SWEEP = 'linkPreviewMaintenance';

const logger = new Logger('LinkPreviewService');
const TEXT_FIELD_LIMITS = {
  title: 160,
  description: 320,
  siteName: 80,
  error: 240
};
const PREVIEW_FILE_EXTENSION_BLOCKLIST = Object.freeze([
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.zip',
  '.rar',
  '.tar',
  '.gz',
  '.exe',
  '.dmg',
  '.apk'
]);
const STORED_LINK_PREVIEW_TYPES = new Set(['website', 'video', 'image', 'article', 'profile']);


function normalizeWhitespace(value) {
  const source = String(value);
  let normalized = '';
  let previousWasSpace = false;

  for (const char of source) {
    const isWhitespace = isHtmlWhitespaceCharacter(char);

    if (isWhitespace) {
      if (!previousWasSpace) {
        normalized += ' ';
        previousWasSpace = true;
      }
      continue;
    }

    normalized += char;
    previousWasSpace = false;
  }

  return normalized.trim();
}

function isHtmlWhitespaceCharacter(char) {
  const code = char.charCodeAt(0);
  if (code >= 0 && code <= 32) {
    return true;
  }
  if (code === 127) {
    return true;
  }
  return char.trim().length === 0;
}

function sanitizeText(value, maxLength = 160) {
  if (value === undefined || value === null) return null;
  const normalized = normalizeWhitespace(value);
  if (!normalized) return null;
  if (!Number.isFinite(maxLength) || normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(maxLength - 3, 1))}...`;
}

function normalizeStoredLinkPreviewType(value) {
  const candidate = value === undefined || value === null || String(value).trim() === ''
    ? 'website'
    : value;
  const sanitized = sanitizeText(candidate, 40);
  const normalized = sanitized ? sanitized.toLowerCase() : 'website';
  if (STORED_LINK_PREVIEW_TYPES.has(normalized)) {
    return normalized;
  }
  if (normalized === 'photo') {
    return 'image';
  }
  if (normalized === 'rich') {
    return 'article';
  }
  const [family] = normalized.split('.');
  if (STORED_LINK_PREVIEW_TYPES.has(family)) {
    return family;
  }
  return 'website';
}

function stripLeadingWww(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  return normalized.startsWith('www.') ? normalized.slice(4) : normalized;
}

function countCharacter(value, expected) {
  let count = 0;
  for (const char of String(value || '')) {
    if (char === expected) {
      count += 1;
    }
  }
  return count;
}

function isUrlDelimiter(char) {
  if (!char) {
    return true;
  }

  const code = char.charCodeAt(0);
  if (code <= 32 || code === 127) {
    return true;
  }

  return ['<', '>', '"', '{', '}', '|', '\\', '^', '`', '[', ']'].includes(char);
}

function findNextUrlStart(text, startIndex) {
  const source = String(text || '');

  for (let index = Math.max(0, startIndex); index < source.length; index += 1) {
    if (source[index]?.toLowerCase() !== 'h') {
      continue;
    }

    const httpPrefix = source.slice(index, index + 7).toLowerCase();
    const httpsPrefix = source.slice(index, index + 8).toLowerCase();
    if (httpPrefix === 'http://' || httpsPrefix === 'https://') {
      return index;
    }
  }

  return -1;
}

function extractCandidateUrls(text) {
  const source = String(text || '');
  const matches = [];
  let index = 0;

  while (index < source.length) {
    const start = findNextUrlStart(source, index);
    if (start === -1) {
      break;
    }

    let end = start;
    while (end < source.length && !isUrlDelimiter(source[end])) {
      end += 1;
    }

    matches.push(source.slice(start, end));
    index = end;
  }

  return matches;
}

class LinkPreviewService {
  constructor() {
    this.policy = new LinkPreviewPolicyStore();
    this.assets = new PreviewAssetStore({
      policy: this.policy,
      sanitizeUrlField: this.sanitizeUrlField.bind(this),
      normalizeStoredPreviewMetadata: this.normalizeStoredPreviewMetadata.bind(this),
      normalizePreviewAssetSourceUrl: this.normalizePreviewAssetSourceUrl.bind(this)
    });
  }

  normalizeDomain(value) {
    if (!value) return null;
    return stripLeadingWww(value);
  }

  sanitizeUrlField(value, baseUrl = null) {
    if (!value) return null;
    try {
      const parsed = baseUrl ? new URL(value, baseUrl) : new URL(value);
      if (parsed.protocol !== 'https:') {
        return null;
      }
      if (parsed.username || parsed.password) {
        return null;
      }
      parsed.hash = '';
      parsed.hostname = parsed.hostname.toLowerCase();
      if (parsed.port === '443') {
        parsed.port = '';
      }
      return parsed.toString();
    } catch (_) {
      return null;
    }
  }

  normalizePreviewAssetSourceUrl(previewUrl) {
    const sanitizedUrl = this.sanitizeUrlField(previewUrl);
    if (!sanitizedUrl) {
      return null;
    }
    return sanitizedUrl;
  }

  normalizeStoredEmbedPayload(embed, baseUrl) {
    if (!embed || typeof embed !== 'object') return null;
    const rawHtml = typeof embed.html === 'string' ? embed.html.trim() : null;

    const sanitized = {
      provider: sanitizeText(embed.provider, 60)?.toLowerCase() || null,
      type: sanitizeText(embed.type, 40)?.toLowerCase() || null,
      url: this.sanitizeUrlField(embed.url, baseUrl),
      embedUrl: this.sanitizeUrlField(embed.embedUrl, baseUrl),
      originalUrl: this.sanitizeUrlField(embed.originalUrl || baseUrl, baseUrl),
      title: sanitizeText(embed.title, TEXT_FIELD_LIMITS.title),
      thumbnail: this.sanitizeUrlField(embed.thumbnail, baseUrl),
      width: Number.isFinite(Number(embed.width)) && Number(embed.width) > 0 ? Number(embed.width) : null,
      height: Number.isFinite(Number(embed.height)) && Number(embed.height) > 0 ? Number(embed.height) : null,
      aspectRatio: Number.isFinite(Number(embed.aspectRatio)) && Number(embed.aspectRatio) > 0
        ? Number(embed.aspectRatio)
        : null,
      html: rawHtml && rawHtml.length <= 4000 ? rawHtml : null,
      oembedType: sanitizeText(embed.oembedType, 40),
      authorName: sanitizeText(embed.authorName, 120),
      authorUrl: this.sanitizeUrlField(embed.authorUrl, baseUrl)
    };

    if (!sanitized.embedUrl || !sanitized.html) {
      return null;
    }

    return sanitized;
  }

  normalizeStoredPreviewMetadata(metadata, { includeError = false } = {}) {
    if (!metadata || typeof metadata !== 'object') return null;

    const sanitizedUrl = this.sanitizeUrlField(metadata.url);
    const domainFromUrl = (() => {
      if (!sanitizedUrl) return null;
      try {
        return this.normalizeDomain(new URL(sanitizedUrl).hostname);
      } catch (_) {
        return null;
      }
    })();

    const sanitized = {
      url: sanitizedUrl,
      title: sanitizeText(metadata.title, TEXT_FIELD_LIMITS.title),
      description: sanitizeText(metadata.description, TEXT_FIELD_LIMITS.description),
      image: this.sanitizeUrlField(metadata.image, sanitizedUrl),
      domain: this.normalizeDomain(metadata.domain) || domainFromUrl,
      favicon: this.sanitizeUrlField(metadata.favicon, sanitizedUrl),
      siteName: sanitizeText(metadata.siteName, TEXT_FIELD_LIMITS.siteName),
      type: normalizeStoredLinkPreviewType(metadata.type),
      embed: this.normalizeStoredEmbedPayload(metadata.embed, sanitizedUrl),
      fetchMethod: 'unfurl'
    };

    if (!sanitized.title) {
      try {
        sanitized.title = sanitized.url ? new URL(sanitized.url).hostname : null;
      } catch (_) {
        sanitized.title = sanitized.url || null;
      }
    }

    if (includeError) {
      sanitized.error = sanitizeText(metadata.error, TEXT_FIELD_LIMITS.error);
    }

    return sanitized;
  }

  toClientPreviewMetadata(metadata, { messageId, position, assets, url }) {
    const stored = this.normalizeStoredPreviewMetadata(metadata);
    const path = kind => {
      const asset = assets.find(candidate => candidate.kind === kind);
      return asset ? buildLinkPreviewAssetPath({ kind, messageId: String(messageId), position, contentHash: asset.content_hash }) : null;
    };
    return {
      url, title: stored.title, description: stored.description,
      domain: stored.domain, type: stored.type, siteName: stored.siteName,
      image: path('image'), favicon: path('favicon'),
      embed: stored.embed ? { ...stored.embed, thumbnail: path('thumbnail') } : null
    };
  }

  cleanExtractedUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    let trimmed = rawUrl.trim();
    if (!trimmed) return null;

    let changed = true;
    while (changed && trimmed.length > 0) {
      changed = false;
      const lastChar = trimmed[trimmed.length - 1];

      if (['.', ',', ';', '!', '?'].includes(lastChar)) {
        trimmed = trimmed.slice(0, -1);
        changed = true;
        continue;
      }

      if (lastChar === ')') {
        const openCount = countCharacter(trimmed, '(');
        const closeCount = countCharacter(trimmed, ')');
        if (closeCount > openCount) {
          trimmed = trimmed.slice(0, -1);
          changed = true;
        }
      }
    }

    if (!trimmed || trimmed.length > this.policy.messagePolicy.maxUrlLength) {
      return null;
    }
    return trimmed;
  }

  isBlockedPreviewExtension(urlString) {
    try {
      const pathname = new URL(urlString).pathname.toLowerCase();
      return PREVIEW_FILE_EXTENSION_BLOCKLIST.some((extension) => pathname.endsWith(extension));
    } catch (_) {
      return true;
    }
  }

  extractMessageReferences(messageText) {
    const accepted = [];
    const seen = new Set();
    for (const rawUrl of extractCandidateUrls(messageText)) {
      if (accepted.length >= this.policy.messagePolicy.maxUrlsPerMessage) break;
      const cleaned = this.cleanExtractedUrl(rawUrl);
      if (!cleaned) continue;
      let parsed;
      try { parsed = new URL(cleaned); } catch { continue; }
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || this.isBlockedPreviewExtension(parsed.href)) continue;
      const url = parsed.href;
      parsed.hash = '';
      const cacheKey = parsed.href;
      if (seen.has(cacheKey)) continue;
      seen.add(cacheKey);
      accepted.push({ position: accepted.length, url, cacheKey });
    }
    return accepted;
  }

  isRetryableFetchError(error) {
    return [429, 502, 503, 504].includes(error.info?.httpStatus) ||
      ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'OUTBOUND_DNS_TIMEOUT', 'OUTBOUND_REQUEST_TIMEOUT'].includes(error.code);
  }

  async storeGeneration(url, outcome, signal) {
    signal.throwIfAborted();
    const storedAssets = outcome.success ? await this.assets.canonicalizeAssets(url, outcome.metadata, { signal }) : new Map();
    signal.throwIfAborted();
    const metadata = outcome.success ? this.prunePreviewMetadataForStoredAssets({ ...outcome.metadata, url }, storedAssets) : null;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + (outcome.success ? this.policy.cachePolicy.successTtlMs : this.policy.cachePolicy.failureTtlMs));
    return db().transaction().execute(async trx => {
      signal.throwIfAborted();
      const previous = await trx.selectFrom('link_previews').selectAll().where('url', '=', url).executeTakeFirst();
      if (!outcome.success && previous?.status === 'success') {
        await trx.updateTable('link_previews').set({ expires_at: expiresAt, refresh_requested_at: null }).where('url', '=', url).execute();
        signal.throwIfAborted();
        return false;
      }
      const values = {
        title: metadata?.title ?? null, description: metadata?.description ?? null,
        image_url: metadata?.image ?? null, domain: metadata?.domain ?? null,
        favicon: metadata?.favicon ?? null, site_name: metadata?.siteName ?? null,
        type: metadata?.type ?? 'website', status: outcome.success ? 'success' : 'failed',
        error_message: outcome.success ? null : sanitizeText(outcome.error.code ?? outcome.error.name, TEXT_FIELD_LIMITS.error),
        fetch_method: 'unfurl', embed_data: metadata?.embed ? (isSqlite() ? JSON.stringify(metadata.embed) : metadata.embed) : null,
        expires_at: expiresAt, refresh_requested_at: null
      };
      const oldAssets = await trx.selectFrom('link_preview_assets').select(['kind', 'content_hash']).where('preview_url', '=', url).orderBy('kind').execute();
      const oldContent = previous?.status === 'success' ? JSON.stringify(this.toClientPreviewMetadata(
        this.getStoredPreviewMetadataFromCacheRow(previous), { messageId: '1', position: 0, url, assets: oldAssets }
      )) : null;
      await trx.insertInto('link_previews').values({ url, ...values, access_count: 1 })
        .onConflict(oc => oc.column('url').doUpdateSet({ ...values, updated_at: now,
          access_count: eb => eb('link_previews.access_count', '+', 1)
        })).execute();
      if (outcome.success) {
        await this.assets.deleteAssets(trx, url);
        await this.assets.persistAssets(trx, url, storedAssets);
      }
      signal.throwIfAborted();
      const next = await trx.selectFrom('link_previews').selectAll().where('url', '=', url).executeTakeFirstOrThrow();
      const nextAssets = [...storedAssets.values()].map(asset => ({ kind: asset.kind, content_hash: asset.contentHash })).sort((a, b) => a.kind.localeCompare(b.kind));
      return outcome.success && oldContent !== JSON.stringify(this.toClientPreviewMetadata(
        this.getStoredPreviewMetadataFromCacheRow(next), { messageId: '1', position: 0, url, assets: nextAssets }
      ));
    });
  }

  parseEmbedData(raw) {
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    try {
      return JSON.parse(raw);
    } catch (error) {
      throw new TypeError('Stored preview embed is invalid', { cause: error });
    }
  }

  getStoredPreviewMetadataFromCacheRow(cached) {
    if (!cached || typeof cached !== 'object') {
      return null;
    }

    return this.normalizeStoredPreviewMetadata({
      url: cached.url,
      title: cached.title,
      description: cached.description,
      image: cached.image_url,
      domain: cached.domain,
      favicon: cached.favicon,
      siteName: cached.site_name,
      type: cached.type,
      embed: this.parseEmbedData(cached.embed_data),
      error: cached.error_message || null,
      fetchMethod: cached.fetch_method
    }, {
      includeError: true
    });
  }

  prunePreviewMetadataForStoredAssets(metadata, previewAssets = new Map()) {
    const assetKinds = previewAssets instanceof Map ? previewAssets : new Map();

    return this.normalizeStoredPreviewMetadata({
      ...metadata,
      image: assetKinds.has(PREVIEW_ASSET_KINDS.IMAGE) ? metadata?.image || null : null,
      favicon: assetKinds.has(PREVIEW_ASSET_KINDS.FAVICON) ? metadata?.favicon || null : null,
      embed: metadata?.embed
        ? {
          ...metadata.embed,
          thumbnail: assetKinds.has(PREVIEW_ASSET_KINDS.THUMBNAIL) ? metadata.embed.thumbnail || null : null
        }
        : null
    }, {
      includeError: Boolean(metadata?.error)
    });
  }


  async loadMessageLinkPreviews(messageIds) {
    const rows = await references.loadMessageReferences(messageIds);
    const descriptors = await this.assets.listAssetDescriptors([...new Set(rows.map(row => row.cache_key))]);
    const result = new Map(messageIds.map(id => [String(id), []]));
    const due = new Set();
    const now = new Date();
    for (const row of rows) {
      if (!row.expires_at || normalizeDate(row.expires_at, 'linkPreview.expiresAt') <= now) due.add(row.cache_key);
      if (row.status !== 'success') continue;
      result.get(String(row.message_id)).push(this.toClientPreviewMetadata(this.getStoredPreviewMetadataFromCacheRow(row), {
        messageId: row.message_id, position: row.position, url: row.posted_url,
        assets: descriptors.filter(asset => asset.preview_url === row.cache_key)
      }));
    }
    if (due.size) {
      await references.requestRefresh([...due], now);
      wakePeriodicSweep(LINK_PREVIEW_MAINTENANCE_SWEEP);
    }
    return result;
  }

  async generateCacheKey(previewUrl, signal) {
    const maxAttempts = this.policy.retryPolicy.attempts;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      signal.throwIfAborted();
      const controller = new AbortController();
      const abortAttempt = () => controller.abort(signal.reason);
      signal.addEventListener('abort', abortAttempt, { once: true });
      const attemptTimeoutMs = this.policy.timeouts.totalRequest;
      const deadline = new Error(`Preview fetch (attempt ${attempt}/${maxAttempts}) timed out after ${attemptTimeoutMs}ms`);
      const timeoutId = setTimeout(() => controller.abort(deadline), attemptTimeoutMs);
      let embedResult;
      let attemptError = null;
      try {
        embedResult = await embedService.fetchPreview(previewUrl, {
          blockedDomains: this.policy.messagePolicy.blockedDomains,
          dnsTimeoutMs: this.policy.timeouts.dns,
          signal: controller.signal
        });
        controller.signal.throwIfAborted();
      } catch (fetchError) {
        attemptError = fetchError;
      } finally {
        clearTimeout(timeoutId);
        signal.removeEventListener('abort', abortAttempt);
        controller.abort();
      }
      signal.throwIfAborted();
      if (attemptError === null) {
        const metadata = this.normalizeStoredPreviewMetadata({ ...embedResult.metadata, url: previewUrl, embed: embedResult.embed });
        return { success: true, metadata };
      }
      const canRetry = attempt < maxAttempts && (attemptError === deadline || this.isRetryableFetchError(attemptError));
      if (!canRetry) {
        logger.debug(`Preview fetch failed for ${toLoggableOutboundUrl(previewUrl)}`, { code: attemptError.code, name: attemptError.name });
        return { success: false, error: attemptError };
      }
      const delayMs = this.policy.retryPolicy.delayMs * attempt;
      logger.debug(`Retrying preview fetch for ${toLoggableOutboundUrl(previewUrl)} in ${delayMs}ms`, { attempt, maxAttempts });
      if (delayMs > 0) await delay(delayMs, undefined, { signal }).catch(error => { signal.throwIfAborted(); throw error; });
    }
    throw new Error('Preview generation did not settle');
  }

  async runMaintenancePass({ signal, publishLinkPreview }) {
    signal.throwIfAborted();
    const pruned = await references.pruneUnreferencedPreviews({ limit: 100 });
    const keys = await references.selectDueCacheKeys({ now: new Date(), limit: 4 });
    const results = await Promise.allSettled(keys.map(async cacheKey => {
      try {
        const outcome = await this.generateCacheKey(cacheKey, signal);
        signal.throwIfAborted();
        const changed = await this.storeGeneration(cacheKey, outcome, signal);
        if (!changed) return;
        const targets = await references.listLivePublishTargets(cacheKey);
        const previews = await this.loadMessageLinkPreviews(targets.map(target => String(target.message_id)));
        for (const target of targets) {
          signal.throwIfAborted();
          const preview = previews.get(String(target.message_id)).find(candidate => candidate.url === target.url);
          if (preview) await publishLinkPreview({ messageId: String(target.message_id), roomId: target.room_id,
            url: target.url, preview, requestedAt: isoTimestamp(target.created_at, 'linkPreview.requestedAt') });
        }
      } catch (error) {
        if (signal.aborted && error === signal.reason) return;
        logger.error('Preview maintenance failed:', error);
        throw error;
      }
    }));
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Preview maintenance pass failed');
    return { deletedRows: pruned.deletedRows, generated: keys.length, hasMore: pruned.hasMore || keys.length === 4 };
  }

}

export default new LinkPreviewService();
