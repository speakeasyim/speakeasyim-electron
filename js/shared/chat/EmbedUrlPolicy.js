const ALLOWED_EMBED_HOSTS = Object.freeze([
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
  'twitframe.com',
  'www.tiktok.com',
  'tiktok.com',
  'embed.tiktok.com',
  'www.instagram.com',
  'instagram.com'
]);

const allowedHostSet = new Set(ALLOWED_EMBED_HOSTS);

function parseAllowedEmbedUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return null;
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return null;
  }

  if (parsed.protocol !== 'https:') {
    return null;
  }

  if (!parsed.hostname || parsed.username || parsed.password) {
    return null;
  }

  if (!allowedHostSet.has(parsed.hostname)) {
    return null;
  }

  return parsed;
}

function normalizeAllowedEmbedUrl(rawUrl) {
  const parsed = parseAllowedEmbedUrl(rawUrl);
  return parsed ? parsed.toString() : null;
}

function isAllowedEmbedUrl(rawUrl) {
  return normalizeAllowedEmbedUrl(rawUrl) !== null;
}

export const ChatEmbedUrlPolicy = Object.freeze({
  ALLOWED_EMBED_HOSTS,
  isAllowedEmbedUrl,
  normalizeAllowedEmbedUrl,
  parseAllowedEmbedUrl
});
