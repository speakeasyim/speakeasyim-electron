import { ChatEmbedUrlPolicy } from './EmbedUrlPolicy.js';

const MAX_CLIENT_SIDE_MEDIA_PREVIEWS = 1;
const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/gi;
const TRACKING_QUERY_PARAMS = new Set([
  'fbclid',
  'gclid',
  'igshid',
  'mc_cid',
  'mc_eid',
  'mkt_tok',
  'si'
]);

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
  'youtu.be'
]);

const SPOTIFY_TYPES = new Set([
  'album',
  'artist',
  'episode',
  'playlist',
  'show',
  'track'
]);

function stripLeadingWww(hostname) {
  const normalized = String(hostname || '').trim().toLowerCase();
  return normalized.startsWith('www.') ? normalized.slice(4) : normalized;
}

function trimUrlToken(value) {
  let token = String(value || '').trim();
  while (token.length > 0 && '.,;:!?)]}'.includes(token[token.length - 1])) {
    token = token.slice(0, -1);
  }
  return token;
}

function normalizePreviewUrl(rawUrl) {
  const token = trimUrlToken(rawUrl);
  if (!token) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(token);
  } catch (_) {
    return null;
  }

  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return null;
  }

  parsed.hash = '';
  parsed.hostname = parsed.hostname.toLowerCase();
  if (parsed.port === '443') {
    parsed.port = '';
  }

  const retainedParams = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    const normalizedKey = String(key || '').trim().toLowerCase();
    if (normalizedKey.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(normalizedKey)) {
      continue;
    }
    retainedParams.push([key, value]);
  }
  parsed.search = '';
  for (const [key, value] of retainedParams) {
    parsed.searchParams.append(key, value);
  }

  return parsed.toString();
}

function getPathSegments(parsedUrl) {
  return parsedUrl.pathname
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch (_) {
        return segment;
      }
    });
}

function isYouTubeVideoId(value) {
  return /^[A-Za-z0-9_-]{11}$/.test(String(value || ''));
}

function getYouTubeVideoId(parsedUrl) {
  const segments = getPathSegments(parsedUrl);
  const host = parsedUrl.hostname.toLowerCase();

  if (host === 'youtu.be') {
    const id = segments[0] || null;
    return isYouTubeVideoId(id) ? id : null;
  }

  if (segments[0] === 'watch') {
    const id = parsedUrl.searchParams.get('v');
    return isYouTubeVideoId(id) ? id : null;
  }

  if (['embed', 'shorts', 'live'].includes(segments[0])) {
    const id = segments[1] || null;
    return isYouTubeVideoId(id) ? id : null;
  }

  return null;
}

function getVimeoVideoId(parsedUrl) {
  const segments = getPathSegments(parsedUrl);
  if (parsedUrl.hostname.toLowerCase() === 'player.vimeo.com' && segments[0] === 'video') {
    return /^\d{4,20}$/.test(segments[1] || '') ? segments[1] : null;
  }

  return /^\d{4,20}$/.test(segments[0] || '') ? segments[0] : null;
}

function getSpotifyEmbedParts(parsedUrl) {
  const segments = getPathSegments(parsedUrl);
  const offset = segments[0]?.startsWith('intl-') ? 1 : 0;
  const type = segments[offset] || null;
  const id = segments[offset + 1] || null;
  if (!SPOTIFY_TYPES.has(type) || !/^[A-Za-z0-9]{8,64}$/.test(id || '')) {
    return null;
  }
  return { type, id };
}

function getTikTokVideoId(parsedUrl) {
  const segments = getPathSegments(parsedUrl);
  const videoIndex = segments.indexOf('video');
  if (videoIndex < 0) {
    return null;
  }
  const id = segments[videoIndex + 1] || null;
  return /^\d{8,32}$/.test(id) ? id : null;
}

function getInstagramEmbedPath(parsedUrl) {
  const segments = getPathSegments(parsedUrl);
  const contentType = segments[0] || null;
  const shortcode = segments[1] || null;
  if (!['p', 'reel', 'tv'].includes(contentType) || !/^[A-Za-z0-9_-]{4,80}$/.test(shortcode || '')) {
    return null;
  }
  return `/${contentType}/${shortcode}/embed`;
}

function buildPreview({
  originalUrl,
  embedUrl,
  provider,
  siteName,
  type,
  title,
  width = 560,
  height = 315
}) {
  const normalizedEmbedUrl = ChatEmbedUrlPolicy.normalizeAllowedEmbedUrl(embedUrl);
  if (!normalizedEmbedUrl) {
    return null;
  }

  const parsedOriginal = new URL(originalUrl);
  const numericWidth = Number(width);
  const numericHeight = Number(height);
  const aspectRatio = Number.isFinite(numericWidth) && Number.isFinite(numericHeight) && numericHeight > 0
    ? Number((numericWidth / numericHeight).toFixed(4))
    : null;

  return {
    url: originalUrl,
    title,
    description: null,
    image: null,
    domain: stripLeadingWww(parsedOriginal.hostname),
    favicon: null,
    type,
    siteName,
    embed: {
      provider,
      type,
      url: normalizedEmbedUrl,
      embedUrl: normalizedEmbedUrl,
      originalUrl,
      title,
      thumbnail: null,
      width: numericWidth,
      height: numericHeight,
      aspectRatio,
      html: ''
    }
  };
}

function buildYouTubePreview(url, parsedUrl) {
  const videoId = getYouTubeVideoId(parsedUrl);
  if (!videoId) {
    return null;
  }
  return buildPreview({
    originalUrl: url,
    embedUrl: `https://www.youtube-nocookie.com/embed/${videoId}`,
    provider: 'youtube',
    siteName: 'YouTube',
    type: 'video',
    title: 'YouTube video'
  });
}

function buildVimeoPreview(url, parsedUrl) {
  const videoId = getVimeoVideoId(parsedUrl);
  if (!videoId) {
    return null;
  }
  return buildPreview({
    originalUrl: url,
    embedUrl: `https://player.vimeo.com/video/${videoId}`,
    provider: 'vimeo',
    siteName: 'Vimeo',
    type: 'video',
    title: 'Vimeo video'
  });
}

function buildSpotifyPreview(url, parsedUrl) {
  const parts = getSpotifyEmbedParts(parsedUrl);
  if (!parts) {
    return null;
  }
  return buildPreview({
    originalUrl: url,
    embedUrl: `https://open.spotify.com/embed/${parts.type}/${parts.id}`,
    provider: 'spotify',
    siteName: 'Spotify',
    type: 'audio',
    title: 'Spotify',
    width: 560,
    height: 232
  });
}

function buildSoundCloudPreview(url, parsedUrl) {
  const segments = getPathSegments(parsedUrl);
  if (segments.length < 2) {
    return null;
  }
  const embedUrl = new URL('https://w.soundcloud.com/player/');
  embedUrl.searchParams.set('url', url);
  return buildPreview({
    originalUrl: url,
    embedUrl: embedUrl.toString(),
    provider: 'soundcloud',
    siteName: 'SoundCloud',
    type: 'audio',
    title: 'SoundCloud',
    width: 560,
    height: 166
  });
}

function buildTikTokPreview(url, parsedUrl) {
  const videoId = getTikTokVideoId(parsedUrl);
  if (!videoId) {
    return null;
  }
  return buildPreview({
    originalUrl: url,
    embedUrl: `https://www.tiktok.com/embed/v2/${videoId}`,
    provider: 'tiktok',
    siteName: 'TikTok',
    type: 'video',
    title: 'TikTok video'
  });
}

function buildInstagramPreview(url, parsedUrl) {
  const embedPath = getInstagramEmbedPath(parsedUrl);
  if (!embedPath) {
    return null;
  }
  return buildPreview({
    originalUrl: url,
    embedUrl: `https://www.instagram.com${embedPath}`,
    provider: 'instagram',
    siteName: 'Instagram',
    type: 'image',
    title: 'Instagram post'
  });
}

export function createClientSideMediaLinkPreview(rawUrl) {
  const normalizedUrl = normalizePreviewUrl(rawUrl);
  if (!normalizedUrl) {
    return null;
  }

  const parsedUrl = new URL(normalizedUrl);
  const host = parsedUrl.hostname.toLowerCase();
  const strippedHost = stripLeadingWww(host);

  if (YOUTUBE_HOSTS.has(host)) {
    return buildYouTubePreview(normalizedUrl, parsedUrl);
  }
  if (host === 'player.vimeo.com' || strippedHost === 'vimeo.com') {
    return buildVimeoPreview(normalizedUrl, parsedUrl);
  }
  if (host === 'open.spotify.com') {
    return buildSpotifyPreview(normalizedUrl, parsedUrl);
  }
  if (strippedHost === 'soundcloud.com') {
    return buildSoundCloudPreview(normalizedUrl, parsedUrl);
  }
  if (host === 'www.tiktok.com' || strippedHost === 'tiktok.com') {
    return buildTikTokPreview(normalizedUrl, parsedUrl);
  }
  if (host === 'www.instagram.com' || strippedHost === 'instagram.com') {
    return buildInstagramPreview(normalizedUrl, parsedUrl);
  }

  return null;
}

export function createClientSideMediaLinkPreviews(messageText) {
  if (typeof messageText !== 'string' || !messageText.trim()) {
    return [];
  }

  const previews = [];
  const seenUrls = new Set();
  URL_PATTERN.lastIndex = 0;

  let match;
  while ((match = URL_PATTERN.exec(messageText)) !== null) {
    const preview = createClientSideMediaLinkPreview(match[0]);
    if (!preview || seenUrls.has(preview.url)) {
      continue;
    }
    seenUrls.add(preview.url);
    previews.push(preview);
    if (previews.length >= MAX_CLIENT_SIDE_MEDIA_PREVIEWS) {
      break;
    }
  }

  URL_PATTERN.lastIndex = 0;
  return previews;
}

export function assertCanonicalClientSideMediaLinkPreviews(messageText, linkPreviews, context = 'client-side media previews') {
  const expected = createClientSideMediaLinkPreviews(messageText);
  if (!Array.isArray(linkPreviews)) {
    throw new Error(`[${context}] linkPreviews must be an array`);
  }
  if (linkPreviews.length !== expected.length) {
    throw new Error(`[${context}] linkPreviews length mismatch: expected ${expected.length}, got ${linkPreviews.length}`);
  }

  for (let index = 0; index < expected.length; index += 1) {
    const actual = linkPreviews[index];
    const wanted = expected[index];
    const actualUrl = String(actual?.url || '');
    const wantedUrl = String(wanted?.url || '');
    const actualEmbedUrl = String(actual?.embed?.embedUrl || '');
    const wantedEmbedUrl = String(wanted?.embed?.embedUrl || '');
    if (actualUrl !== wantedUrl || actualEmbedUrl !== wantedEmbedUrl) {
      throw new Error(
        `[${context}] linkPreview[${index}] mismatch for encrypted media embed: ` +
        `expected url=${wantedUrl} embedUrl=${wantedEmbedUrl}, got url=${actualUrl} embedUrl=${actualEmbedUrl}`
      );
    }
  }

  return true;
}

export default createClientSideMediaLinkPreviews;
