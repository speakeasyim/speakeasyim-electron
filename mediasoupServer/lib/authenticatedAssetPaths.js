const AUTHENTICATED_ASSET_KINDS = Object.freeze({
  LINK_PREVIEW_ASSET: 'linkPreviewAsset',
  USER_AVATAR: 'userAvatar',
  CUSTOM_EMOJI: 'customEmoji',
  SERVER_ICON: 'serverIcon',
  FILE_DOWNLOAD: 'fileDownload',
  E2EE_FILE_DOWNLOAD: 'e2eeFileDownload'
});

const ALL_AUTHENTICATED_ASSET_KINDS = Object.freeze([
  AUTHENTICATED_ASSET_KINDS.LINK_PREVIEW_ASSET,
  AUTHENTICATED_ASSET_KINDS.USER_AVATAR,
  AUTHENTICATED_ASSET_KINDS.CUSTOM_EMOJI,
  AUTHENTICATED_ASSET_KINDS.SERVER_ICON,
  AUTHENTICATED_ASSET_KINDS.FILE_DOWNLOAD,
  AUTHENTICATED_ASSET_KINDS.E2EE_FILE_DOWNLOAD
]);

function normalizeAllowedKinds(allowedKinds) {
  if (!Array.isArray(allowedKinds) || allowedKinds.length === 0) {
    return ALL_AUTHENTICATED_ASSET_KINDS;
  }

  return allowedKinds
    .filter((kind) => typeof kind === 'string' && ALL_AUTHENTICATED_ASSET_KINDS.includes(kind));
}

function isDigitsOnly(value) {
  if (typeof value !== 'string' || value.length === 0) {
    return false;
  }

  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 48 || code > 57) {
      return false;
    }
  }

  return true;
}

function hasNonEmptySegment(value) {
  return typeof value === 'string' && value.length > 0;
}

function isUuidSegment(value) {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function splitPathSegments(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) {
    return [];
  }

  return pathname.split('/').filter(Boolean);
}

function isAllowedAuthenticatedAssetPath(pathname, allowedKinds = ALL_AUTHENTICATED_ASSET_KINDS) {
  const segments = splitPathSegments(pathname);
  if (segments.length === 0) {
    return false;
  }

  for (const kind of normalizeAllowedKinds(allowedKinds)) {
    if (kind === AUTHENTICATED_ASSET_KINDS.LINK_PREVIEW_ASSET && segments.length === 4 &&
        segments[0] === 'api' && segments[1] === 'link-previews' && segments[2] === 'assets' &&
        ['image', 'favicon', 'thumbnail'].includes(segments[3])) return true;

    if (
      kind === AUTHENTICATED_ASSET_KINDS.USER_AVATAR &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'users' &&
      hasNonEmptySegment(segments[2]) &&
      segments[3] === 'avatar'
    ) {
      return true;
    }

    if (
      kind === AUTHENTICATED_ASSET_KINDS.CUSTOM_EMOJI &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'custom-emojis' &&
      isDigitsOnly(segments[2]) &&
      segments[3] === 'content'
    ) {
      return true;
    }

    if (
      kind === AUTHENTICATED_ASSET_KINDS.SERVER_ICON &&
      segments.length === 4 &&
      segments[0] === 'api' &&
      segments[1] === 'server' &&
      segments[2] === 'icon' &&
      segments[3] === 'content'
    ) {
      return true;
    }

    if (
      kind === AUTHENTICATED_ASSET_KINDS.FILE_DOWNLOAD &&
      segments.length === 5 &&
      segments[0] === 'api' &&
      segments[1] === 'files' &&
      isDigitsOnly(segments[2]) &&
      segments[3] === 'download' &&
      hasNonEmptySegment(segments[4])
    ) {
      return true;
    }

    if (
      kind === AUTHENTICATED_ASSET_KINDS.E2EE_FILE_DOWNLOAD &&
      segments.length === 5 &&
      segments[0] === 'api' &&
      segments[1] === 'e2ee' &&
      segments[2] === 'files' &&
      isUuidSegment(segments[3]) &&
      segments[4] === 'download'
    ) {
      return true;
    }
  }

  return false;
}

export function normalizeAuthenticatedAssetPath(value, { allowedKinds = ALL_AUTHENTICATED_ASSET_KINDS } = {}) {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(trimmed, 'https://authenticated-assets.invalid');
  } catch (_) {
    return null;
  }

  if (parsed.origin !== 'https://authenticated-assets.invalid' || parsed.hash) {
    return null;
  }

  if (!isAllowedAuthenticatedAssetPath(parsed.pathname, allowedKinds)) {
    return null;
  }

  if (parsed.pathname.startsWith('/api/link-previews/assets/')) {
    const keys = Array.from(parsed.searchParams.keys()).sort();
    if (keys.join(',') !== 'hash,messageId,position' ||
        !/^[1-9][0-9]*$/.test(parsed.searchParams.get('messageId')) ||
        !/^[0-9]+$/.test(parsed.searchParams.get('position')) ||
        !/^[0-9a-f]{64}$/.test(parsed.searchParams.get('hash'))) return null;
  }
  return `${parsed.pathname}${parsed.search}`;
}

export function normalizeUserAvatarAssetPath(value) {
  return normalizeAuthenticatedAssetPath(value, {
    allowedKinds: [AUTHENTICATED_ASSET_KINDS.USER_AVATAR]
  });
}

export function normalizeCustomEmojiAssetPath(value) {
  return normalizeAuthenticatedAssetPath(value, {
    allowedKinds: [AUTHENTICATED_ASSET_KINDS.CUSTOM_EMOJI]
  });
}

export function normalizeServerIconAssetPath(value) {
  return normalizeAuthenticatedAssetPath(value, {
    allowedKinds: [AUTHENTICATED_ASSET_KINDS.SERVER_ICON]
  });
}

export function normalizeFileDownloadAssetPath(value) {
  return normalizeAuthenticatedAssetPath(value, {
    allowedKinds: [
      AUTHENTICATED_ASSET_KINDS.FILE_DOWNLOAD,
      AUTHENTICATED_ASSET_KINDS.E2EE_FILE_DOWNLOAD
    ]
  });
}

export function buildFileDownloadPath(fileId, fileName) {
  const normalizedFileId = Number.parseInt(String(fileId), 10);
  const normalizedFileName = String(fileName || '').trim();
  if (!Number.isInteger(normalizedFileId) || normalizedFileId <= 0 || !normalizedFileName) {
    throw new Error('Valid file id and file name are required');
  }

  return `/api/files/${normalizedFileId}/download/${encodeURIComponent(normalizedFileName)}`;
}

export function buildE2eeFileDownloadPath(attachmentId) {
  const normalizedAttachmentId = (attachmentId || '');
  if (!isUuidSegment(normalizedAttachmentId)) {
    throw new Error('Valid encrypted attachment id is required');
  }
  return `/api/e2ee/files/${normalizedAttachmentId}/download`;
}

export {
  AUTHENTICATED_ASSET_KINDS,
  ALL_AUTHENTICATED_ASSET_KINDS,
  isAllowedAuthenticatedAssetPath
};

export function buildLinkPreviewAssetPath({ kind, messageId, position, contentHash }) {
  if (!['image', 'favicon', 'thumbnail'].includes(kind) || !/^[1-9][0-9]*$/.test(messageId) ||
      !Number.isSafeInteger(position) || position < 0 || !/^[0-9a-f]{64}$/.test(contentHash)) {
    throw new TypeError('Invalid link preview asset capability');
  }
  return `/api/link-previews/assets/${kind}?messageId=${messageId}&position=${position}&hash=${contentHash}`;
}
