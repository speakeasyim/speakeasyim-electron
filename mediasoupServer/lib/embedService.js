import { URL } from 'url';
import { unfurl } from 'unfurl.js';
import { parseDocument } from 'htmlparser2';
import Logger from './Logger.js';
import { createSecureFetch, DEFAULT_OUTBOUND_DNS_TIMEOUT_MS, toLoggableOutboundUrl } from './outboundUrlPolicy.js';
import { getRuntimeConfigSnapshot, subscribeRuntimeConfigChanges } from './runtimeConfig.js';
import { coerceIntegerWithinRange } from './utils/coercion.js';
import { db } from './kyselyDb.js';

const DEFAULT_EMBED_FETCH_TIMEOUT_MS = 8000;
const MIN_EMBED_FETCH_TIMEOUT_MS = 1000;
const MAX_EMBED_FETCH_TIMEOUT_MS = 60000;
const DEFAULT_EMBED_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_EMBED_CACHE_TTL_MS = 60 * 1000;
const MAX_EMBED_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_EMBED_MAX_TITLE_LENGTH = 160;
const MIN_EMBED_MAX_TITLE_LENGTH = 32;
const MAX_EMBED_MAX_TITLE_LENGTH = 512;
const DEFAULT_EMBED_MAX_DESCRIPTION_LENGTH = 320;
const MIN_EMBED_MAX_DESCRIPTION_LENGTH = 64;
const MAX_EMBED_MAX_DESCRIPTION_LENGTH = 2000;
const DEFAULT_EMBED_MAX_SITE_NAME_LENGTH = 80;
const MIN_EMBED_MAX_SITE_NAME_LENGTH = 16;
const MAX_EMBED_MAX_SITE_NAME_LENGTH = 256;
const DEFAULT_EMBED_FETCH_USER_AGENT = 'SpeakeasyEmbedFetcher/1.0 (+https://speakeasy.im)';
const EMBED_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_EMBED_CACHE_ENTRIES = 500;
const EMBED_RUNTIME_CONFIG_KEYS = new Set([
  'chat.embed.fetchTimeoutMs',
  'chat.embed.cacheTtlMs',
  'chat.embed.maxTitleLength',
  'chat.embed.maxDescriptionLength',
  'chat.embed.maxSiteNameLength',
  'chat.embed.fetchUserAgent'
]);

// Security sandbox for embedded content
const EMBED_SANDBOX = 'allow-scripts allow-same-origin allow-presentation';
const ALLOWED_REMOTE_PROTOCOLS = new Set(['https:']);


const PROVIDER_HINTS = new Map([
  ['youtube.com', { siteName: 'YouTube', type: 'video' }],
  ['youtu.be', { siteName: 'YouTube', type: 'video' }],
  ['vimeo.com', { siteName: 'Vimeo', type: 'video' }],
  ['player.vimeo.com', { siteName: 'Vimeo', type: 'video' }],
  ['spotify.com', { siteName: 'Spotify', type: 'audio' }],
  ['open.spotify.com', { siteName: 'Spotify', type: 'audio' }],
  ['soundcloud.com', { siteName: 'SoundCloud', type: 'audio' }],
  ['w.soundcloud.com', { siteName: 'SoundCloud', type: 'audio' }],
  ['x.com', { siteName: 'X', type: 'article' }],
  ['twitter.com', { siteName: 'X', type: 'article' }],
  ['tiktok.com', { siteName: 'TikTok', type: 'video' }],
  ['embed.tiktok.com', { siteName: 'TikTok', type: 'video' }],
  ['instagram.com', { siteName: 'Instagram', type: 'image' }],
  ['reddit.com', { siteName: 'Reddit', type: 'article' }],
  ['github.com', { siteName: 'GitHub', type: 'article' }]
]);

const ALLOWED_EMBED_HOSTS = [
  'www.youtube.com',
  'youtube.com',
  'www.youtube-nocookie.com',
  'youtube-nocookie.com',
  'youtu.be',
  'player.vimeo.com',
  'vimeo.com',
  'open.spotify.com',
  'soundcloud.com',
  'w.soundcloud.com',
  'x.com',
  'twitter.com',
  'twitframe.com',
  'www.tiktok.com',
  'tiktok.com',
  'embed.tiktok.com',
  'www.instagram.com',
  'instagram.com'
];

function escapeAttribute(value) {
  if (value === undefined || value === null) return '';
  const source = String(value);
  let escaped = '';

  for (const char of source) {
    if (char === '&') {
      escaped += '&amp;';
      continue;
    }
    if (char === '"') {
      escaped += '&quot;';
      continue;
    }
    if (char === '\'') {
      escaped += '&#39;';
      continue;
    }
    if (char === '<') {
      escaped += '&lt;';
      continue;
    }
    if (char === '>') {
      escaped += '&gt;';
      continue;
    }
    escaped += char;
  }

  return escaped;
}

function coerceNumber(value, fallback = null) {
  if (value === undefined || value === null) return fallback;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function normalizeUserAgent(value) {
  if (value === undefined || value === null) {
    return null;
  }
  const normalized = String(value).trim();
  return normalized.length > 0 ? normalized : null;
}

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

function stripLeadingWww(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) return '';
  return normalized.startsWith('www.') ? normalized.slice(4) : normalized;
}

function sanitizeText(value, maxLength) {
  if (value === undefined || value === null) return null;
  const normalized = normalizeWhitespace(value);
  if (!normalized) return null;
  if (!Number.isFinite(maxLength) || maxLength <= 0 || normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(maxLength - 3, 1))}...`;
}

function selectSanitizedText(candidates, maxLength) {
  for (const candidate of candidates) {
    const sanitized = sanitizeText(candidate, maxLength);
    if (sanitized !== null) {
      return sanitized;
    }
  }
  return null;
}

function findFirstElement(rootNode, tagName) {
  if (!rootNode || !tagName) return null;
  const stack = Array.isArray(rootNode.children) ? [...rootNode.children] : [];

  while (stack.length > 0) {
    const current = stack.shift();
    if (!current) continue;
    if (current.type === 'tag' && current.name === tagName) {
      return current;
    }
    if (Array.isArray(current.children) && current.children.length > 0) {
      stack.unshift(...current.children);
    }
  }

  return null;
}

function getElementAttribute(node, name) {
  if (!node || !node.attribs || typeof name !== 'string') return null;
  const value = node.attribs[name];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function parsePositiveIntegerAttribute(node, attrName) {
  if (!node || !['width', 'height'].includes(attrName)) return null;
  const rawValue = getElementAttribute(node, attrName);
  if (!rawValue || rawValue.length > 5) return null;

  for (const char of rawValue) {
    if (char < '0' || char > '9') {
      return null;
    }
  }

  const parsed = Number.parseInt(rawValue, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function inspectOEmbedHtml(html) {
  if (!html || typeof html !== 'string') {
    return {
      iframeNode: null
    };
  }

  const document = parseDocument(html, {
    decodeEntities: true,
    lowerCaseAttributeNames: true,
    lowerCaseTags: true,
    recognizeSelfClosing: true
  });

  return {
    iframeNode: findFirstElement(document, 'iframe')
  };
}

class EmbedService {
  constructor() {
    this.logger = new Logger('EmbedService');
    this.cache = new Map();
    this.cacheTtl = coerceIntegerWithinRange(
      process.env.EMBED_CACHE_TTL,
      DEFAULT_EMBED_CACHE_TTL_MS,
      MIN_EMBED_CACHE_TTL_MS,
      MAX_EMBED_CACHE_TTL_MS
    );
    this.timeout = coerceIntegerWithinRange(
      process.env.EMBED_FETCH_TIMEOUT,
      DEFAULT_EMBED_FETCH_TIMEOUT_MS,
      MIN_EMBED_FETCH_TIMEOUT_MS,
      MAX_EMBED_FETCH_TIMEOUT_MS
    );
    this.userAgent = normalizeUserAgent(process.env.EMBED_FETCH_USER_AGENT) || DEFAULT_EMBED_FETCH_USER_AGENT;
    this.textLimits = {
      title: coerceIntegerWithinRange(
        process.env.EMBED_MAX_TITLE_LENGTH,
        DEFAULT_EMBED_MAX_TITLE_LENGTH,
        MIN_EMBED_MAX_TITLE_LENGTH,
        MAX_EMBED_MAX_TITLE_LENGTH
      ),
      description: coerceIntegerWithinRange(
        process.env.EMBED_MAX_DESCRIPTION_LENGTH,
        DEFAULT_EMBED_MAX_DESCRIPTION_LENGTH,
        MIN_EMBED_MAX_DESCRIPTION_LENGTH,
        MAX_EMBED_MAX_DESCRIPTION_LENGTH
      ),
      siteName: coerceIntegerWithinRange(
        process.env.EMBED_MAX_SITE_NAME_LENGTH,
        DEFAULT_EMBED_MAX_SITE_NAME_LENGTH,
        MIN_EMBED_MAX_SITE_NAME_LENGTH,
        MAX_EMBED_MAX_SITE_NAME_LENGTH
      )
    };
    this._runtimeConfigRefreshPromise = null;
    this._runtimeConfigUnsubscribe = null;

    this.refreshRuntimeConfigValues('startup').catch((error) => {
      this.logger.warn('Failed to apply startup runtime embed config', { error: error?.message || String(error) });
    });

    try {
      this._runtimeConfigUnsubscribe = subscribeRuntimeConfigChanges(({ changedKeys = [] } = {}) => {
        if (!Array.isArray(changedKeys) || changedKeys.length === 0) {
          return;
        }
        const relevant = changedKeys.some((key) => EMBED_RUNTIME_CONFIG_KEYS.has(String(key)));
        if (!relevant) {
          return;
        }
        this.refreshRuntimeConfigValues('change').catch((error) => {
          this.logger.warn('Failed to refresh runtime embed config', { error: error?.message || String(error) });
        });
      });
    } catch (error) {
      this.logger.warn('Runtime config subscription unavailable for embed service', { error: error?.message || String(error) });
    }
  }

  applyRuntimeConfigSnapshot(snapshot) {
    const values = snapshot?.values || {};
    this.timeout = coerceIntegerWithinRange(
      values['chat.embed.fetchTimeoutMs'],
      this.timeout,
      MIN_EMBED_FETCH_TIMEOUT_MS,
      MAX_EMBED_FETCH_TIMEOUT_MS
    );
    this.cacheTtl = coerceIntegerWithinRange(
      values['chat.embed.cacheTtlMs'],
      this.cacheTtl,
      MIN_EMBED_CACHE_TTL_MS,
      MAX_EMBED_CACHE_TTL_MS
    );
    this.textLimits = {
      title: coerceIntegerWithinRange(
        values['chat.embed.maxTitleLength'],
        this.textLimits.title,
        MIN_EMBED_MAX_TITLE_LENGTH,
        MAX_EMBED_MAX_TITLE_LENGTH
      ),
      description: coerceIntegerWithinRange(
        values['chat.embed.maxDescriptionLength'],
        this.textLimits.description,
        MIN_EMBED_MAX_DESCRIPTION_LENGTH,
        MAX_EMBED_MAX_DESCRIPTION_LENGTH
      ),
      siteName: coerceIntegerWithinRange(
        values['chat.embed.maxSiteNameLength'],
        this.textLimits.siteName,
        MIN_EMBED_MAX_SITE_NAME_LENGTH,
        MAX_EMBED_MAX_SITE_NAME_LENGTH
      )
    };
    this.userAgent = normalizeUserAgent(values['chat.embed.fetchUserAgent']) || this.userAgent;
  }

  async refreshRuntimeConfigValues(reason = 'manual') {
    if (this._runtimeConfigRefreshPromise) {
      return this._runtimeConfigRefreshPromise;
    }

    this._runtimeConfigRefreshPromise = (async () => {
      try {
        // Runtime config reads are unavailable until DB initialization completes.
        db();
        const snapshot = await getRuntimeConfigSnapshot();
        this.applyRuntimeConfigSnapshot(snapshot);
      } catch (error) {
        this.logger.debug(`Runtime embed config refresh failed (${reason})`, { error: error?.message || String(error) });
      }
    })();

    try {
      await this._runtimeConfigRefreshPromise;
    } finally {
      this._runtimeConfigRefreshPromise = null;
    }
  }

  async fetchEmbedMetadata(url, {
    blockedDomains = new Set(),
    dnsTimeoutMs = DEFAULT_OUTBOUND_DNS_TIMEOUT_MS,
    signal = null
  } = {}) {
    try {
      const secureFetch = createSecureFetch({
        blockedDomains,
        dnsTimeoutMs,
        requestTimeoutMs: this.timeout,
        requireHttps: true,
        maxResponseBytes: EMBED_MAX_RESPONSE_BYTES,
        headers: {
          'User-Agent': this.userAgent,
          Accept: 'text/html, application/xhtml+xml'
        }
      });

      const result = await unfurl(url, {
        oembed: true,
        follow: 0,
        timeout: this.timeout,
        fetch: (targetUrl) => secureFetch(targetUrl, { signal }),
        headers: {
          'User-Agent': this.userAgent,
          Accept: 'text/html, application/xhtml+xml'
        }
      });
      return result;
    } catch (error) {
      // An unreachable or non-unfurlable pasted link is an expected flow.
      this.logger.debug(`unfurl failed for ${toLoggableOutboundUrl(url)}`, { error: error.message });
      throw error;
    }
  }

  createPreviewFromUnfurl(url, unfurlData) {
    const preview = {
      url,
      title: null,
      description: null,
      image: null,
      siteName: null,
      favicon: null,
      type: 'website',
      domain: null
    };

    if (!unfurlData || typeof unfurlData !== 'object') {
      return preview;
    }

    const og = unfurlData.open_graph || {};
    const twitter = unfurlData.twitter_card || {};
    const oembed = unfurlData.oEmbed || {};

    // External provider metadata is normalized once into the canonical preview DTO.
    preview.title = selectSanitizedText(
      [og.title, twitter.title, unfurlData.title, oembed.title],
      this.textLimits.title
    );

    // Extract description
    preview.description = selectSanitizedText(
      [og.description, twitter.description, unfurlData.description],
      this.textLimits.description
    );

    // Extract image (priority: OG > Twitter > oEmbed thumbnail)
    const imageCandidates = [
      og.images && og.images.length ? og.images[0]?.url : null,
      twitter.images && twitter.images.length ? twitter.images[0]?.url : null,
      oembed.thumbnail_url || null
    ].filter(Boolean);
    preview.image = this.resolveFirstAbsoluteUrl(url, imageCandidates);

    // Extract site name
    preview.siteName = selectSanitizedText(
      [og.site_name, twitter.site, oembed.provider_name],
      this.textLimits.siteName
    );

    // Extract favicon
    preview.favicon = this.resolveFirstAbsoluteUrl(url, [
      unfurlData.icon,
      unfurlData.favicon
    ]);

    // Extract type
    const selectedType = selectSanitizedText([og.type, oembed.type, preview.type], 40);
    if (selectedType) {
      preview.type = selectedType.toLowerCase();
    }

    // Extract domain and fallback favicon
    try {
      const urlObj = new URL(url);
      preview.domain = stripLeadingWww(urlObj.hostname);
      this.applyProviderHints(preview, preview.domain);
      if (!preview.favicon) {
        preview.favicon = `${urlObj.protocol}//${urlObj.host}/favicon.ico`;
      }
    } catch (_) {
      preview.domain = null;
    }

    preview.favicon = this.makeAbsolute(url, preview.favicon);
    preview.image = this.makeAbsolute(url, preview.image);

    return preview;
  }

  applyProviderHints(preview, hostname) {
    if (!hostname) return;
    const normalizedHost = stripLeadingWww(hostname);
    const matchedHint = PROVIDER_HINTS.get(normalizedHost) || null;
    if (!matchedHint) return;
    if (!preview.siteName) {
      preview.siteName = matchedHint.siteName;
    }
    if (!preview.type || preview.type === 'website') {
      preview.type = matchedHint.type;
    }
  }

  makeAbsolute(baseUrl, value) {
    if (!value) return null;
    try {
      const parsed = new URL(value, baseUrl);
      if (!ALLOWED_REMOTE_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
        return null;
      }
      return parsed.toString();
    } catch (_) {
      return null;
    }
  }

  resolveFirstAbsoluteUrl(baseUrl, candidates) {
    for (const candidate of candidates) {
      const absoluteUrl = this.makeAbsolute(baseUrl, candidate);
      if (absoluteUrl) {
        return absoluteUrl;
      }
    }
    return null;
  }

  createGenericOEmbedResult(url, oembedData, preview) {
    if (!oembedData || !oembedData.html) {
      return null;
    }

    const htmlInfo = inspectOEmbedHtml(oembedData.html);

    const provider = selectSanitizedText([oembedData.provider_name, preview.siteName, preview.domain, 'embed'], 60);
    if (!provider) {
      return null;
    }
    const selectedOEmbedType = selectSanitizedText([oembedData.type, preview.type, 'rich'], 40);
    const type = selectedOEmbedType ? selectedOEmbedType.toLowerCase() : 'rich';
    const width = coerceNumber(oembedData.width, parsePositiveIntegerAttribute(htmlInfo.iframeNode, 'width'));
    const height = coerceNumber(oembedData.height, parsePositiveIntegerAttribute(htmlInfo.iframeNode, 'height'));

    // Calculate aspect ratio if dimensions available
    const aspectRatio =
      Number.isFinite(width) && Number.isFinite(height) && height > 0
        ? Number((width / height).toFixed(4))
        : null;

    // Extract the embed URL from the parsed iframe node.
    const embedUrl = this.extractEmbedUrl(htmlInfo);

    // Rebuild provider markup into a controlled snippet instead of trusting provider HTML.
    const safeHtml = this.sanitizeOEmbedHtml(htmlInfo);
    if (!safeHtml) {
      return null;
    }

    return {
      provider: provider.toLowerCase(),
      type,
      url: embedUrl,
      embedUrl,
      originalUrl: url,
      title: selectSanitizedText([oembedData.title, preview.title, `${provider} embed`], this.textLimits.title),
      thumbnail: this.resolveFirstAbsoluteUrl(url, [oembedData.thumbnail_url, preview.image]),
      width,
      height,
      aspectRatio,
      html: safeHtml,
      // oEmbed raw data for debugging
      oembedType: sanitizeText(oembedData.type, 40),
      authorName: sanitizeText(oembedData.author_name, 120),
      authorUrl: this.makeAbsolute(url, oembedData.author_url)
    };
  }

  extractEmbedUrl(htmlOrInfo) {
    const htmlInfo = (htmlOrInfo && typeof htmlOrInfo === 'object' && 'iframeNode' in htmlOrInfo)
      ? htmlOrInfo
      : inspectOEmbedHtml(htmlOrInfo);

    const iframeSrc = getElementAttribute(htmlInfo.iframeNode, 'src');
    if (!iframeSrc) {
      return null;
    }

    try {
      const parsed = new URL(iframeSrc);
      if (!ALLOWED_REMOTE_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
        return null;
      }
      if (!this.isAllowedEmbedUrl(parsed)) {
        return null;
      }
      return parsed.toString();
    } catch (_) {
      return null;
    }
  }

  isAllowedEmbedUrl(parsedUrl) {
    if (!parsedUrl) return false;
    return ALLOWED_EMBED_HOSTS.includes(parsedUrl.hostname);
  }

  sanitizeOEmbedHtml(htmlOrInfo) {
    const htmlInfo = (htmlOrInfo && typeof htmlOrInfo === 'object' && 'iframeNode' in htmlOrInfo)
      ? htmlOrInfo
      : inspectOEmbedHtml(htmlOrInfo);

    const embedUrl = this.extractEmbedUrl(htmlInfo);
    if (!embedUrl) {
      return null;
    }

    const width = coerceNumber(parsePositiveIntegerAttribute(htmlInfo.iframeNode, 'width'), null);
    const height = coerceNumber(parsePositiveIntegerAttribute(htmlInfo.iframeNode, 'height'), null);
    const sizeAttrs = [
      width ? ` width="${escapeAttribute(width)}"` : '',
      height ? ` height="${escapeAttribute(height)}"` : ''
    ].join('');

    return `<iframe src="${escapeAttribute(embedUrl)}"${sizeAttrs} loading="lazy" referrerpolicy="no-referrer" sandbox="${escapeAttribute(EMBED_SANDBOX)}" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; fullscreen; picture-in-picture" allowfullscreen></iframe>`;
  }

  async fetchPreview(url, options = {}) {
    const cached = this.cache.get(url);
    if (cached) {
      if (Date.now() - cached.timestamp < this.cacheTtl) {
        return cached.value;
      }
      this.cache.delete(url);
    }

    // Fetch metadata using unfurl.js
    const unfurlData = await this.fetchEmbedMetadata(url, options);
    const preview = this.createPreviewFromUnfurl(url, unfurlData);

    // Create rich embed if oEmbed data is available
    // This works automatically for ANY site supporting oEmbed standard
    let embed = null;
    if (unfurlData?.oEmbed?.html) {
      embed = this.createGenericOEmbedResult(url, unfurlData.oEmbed, preview);
      if (!embed) {
        this.logger.debug(`oEmbed HTML present but embed creation failed for ${url}`);
      }
    }

    const result = {
      metadata: preview,
      embed,
      fetchMethod: 'unfurl'
    };

    // Cache the result
    this.cache.set(url, {
      timestamp: Date.now(),
      value: result
    });
    this.pruneCache();

    return result;
  }

  pruneCache(now = Date.now()) {
    for (const [cacheKey, entry] of this.cache.entries()) {
      if (now - entry.timestamp >= this.cacheTtl) {
        this.cache.delete(cacheKey);
      }
    }

    while (this.cache.size > MAX_EMBED_CACHE_ENTRIES) {
      const oldestCacheKey = this.cache.keys().next().value;
      if (oldestCacheKey === undefined) {
        return;
      }
      this.cache.delete(oldestCacheKey);
    }
  }

  clearCache() {
    this.cache.clear();
  }

  getCacheStats() {
    return {
      size: this.cache.size,
      ttlMs: this.cacheTtl,
      timeoutMs: this.timeout
    };
  }
}

const embedService = new EmbedService();
export default embedService;
