const MENTION_TOKEN_REGEX = /(^|[^A-Za-z0-9_\-.])@([A-Za-z0-9_\-.]{1,64})/g;

function normalizeMentionLabel(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed || null;
}

function normalizeMentionId(value) {
  if (value === null || value === undefined) return null;
  const normalized = (value);
  return normalized || null;
}

export function sanitizeMentionIds(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  const seen = new Set();

  for (const value of input) {
    const normalized = normalizeMentionId(value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }

  return out;
}

export function sanitizeMentionMetadata(metadata, mentions = []) {
  const normalizedMentions = sanitizeMentionIds(mentions);
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return normalizedMentions.length > 0 ? { mentions: normalizedMentions } : null;
  }

  const sanitized = { ...metadata };

  if (normalizedMentions.length > 0) {
    sanitized.mentions = normalizedMentions;
  } else {
    delete sanitized.mentions;
  }

  return Object.keys(sanitized).length > 0 ? sanitized : null;
}

export function extractMentionTokens(content) {
  if (typeof content !== 'string' || !content.includes('@')) {
    return [];
  }

  const out = [];
  const seen = new Set();
  let match;

  MENTION_TOKEN_REGEX.lastIndex = 0;
  while ((match = MENTION_TOKEN_REGEX.exec(content)) !== null) {
    const token = normalizeMentionLabel(match[2]);
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }

  return out;
}

function buildLabelIndex(roomMembers) {
  const index = new Map();

  for (const member of Array.isArray(roomMembers) ? roomMembers : []) {
    const memberId = normalizeMentionId(member?.user_id);
    if (!memberId) continue;

    const labels = [
      member?.display_name,
      member?.displayName,
      member?.user_name,
      member?.userName,
      member?.name
    ];

    for (const label of labels) {
      const normalizedLabel = normalizeMentionLabel(label);
      if (!normalizedLabel) continue;

      if (!index.has(normalizedLabel)) {
        index.set(normalizedLabel, new Set([memberId]));
      } else {
        index.get(normalizedLabel).add(memberId);
      }
    }
  }

  return index;
}

export function resolveMentionIds({
  content,
  requestedMentionIds = [],
  roomMembers = [],
  senderUserId = null
} = {}) {
  const senderId = normalizeMentionId(senderUserId);
  const validMemberIds = new Set();

  for (const member of Array.isArray(roomMembers) ? roomMembers : []) {
    const memberId = normalizeMentionId(member?.user_id);
    if (memberId) {
      validMemberIds.add(memberId);
    }
  }

  const resolved = [];
  const seen = new Set();
  const pushResolved = (candidateId) => {
    const mentionId = normalizeMentionId(candidateId);
    if (!mentionId || seen.has(mentionId)) return;
    if (!validMemberIds.has(mentionId)) return;
    if (senderId && mentionId === senderId) return;
    seen.add(mentionId);
    resolved.push(mentionId);
  };

  for (const requestedId of sanitizeMentionIds(requestedMentionIds)) {
    pushResolved(requestedId);
  }

  const labelIndex = buildLabelIndex(roomMembers);
  for (const token of extractMentionTokens(content)) {
    const candidates = labelIndex.get(token);
    if (!candidates || candidates.size !== 1) {
      continue;
    }

    const [candidateId] = Array.from(candidates);
    pushResolved(candidateId);
  }

  return resolved;
}
