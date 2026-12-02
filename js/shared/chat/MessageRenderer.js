import { ROOM_AUTHORITY_SEND_WAIT_CODE } from '../../e2ee/conversationCrypto/sendPipeline.js';

const SEND_WAITING_REVEAL_DELAY_MS = 3000;
import { ROOM_CHAT_REFUSAL_CODES, SYSTEM_NOTICE_METADATA_KEYS } from '../../../shared/chatDtoContract.mjs';
import { ATTACHMENT_UPLOAD_REFUSAL_CODES, MEMBERSHIP_COMMIT_REFUSAL_CODES, TERMINAL_MUTATION_REFUSAL_CODES, ROOM_MUTATION_NOT_AUTHOR_CODE, MESSAGE_DELETE_PERMISSION_DENIED_CODE, MESSAGE_EDIT_PERMISSION_DENIED_CODE } from '../../../shared/e2eeDeliveryContract.mjs';
import { describeAttachmentDownloadFailure, describeAttachmentDownloadOutcome, describeAttachmentPreviewOutcome } from '../../client-v2/shared/commandResultCopy.js';
import { isExpectedPreconditionError } from '../../client-v2/shared/preconditionErrorCodes.js';
const LONG_MESSAGE_PLAIN_TEXT_LENGTH = 10000;
const ATTACHMENT_NOTICE_LIMIT = 512;

function resolveLinkPreviewSiteName(linkPreview) {
  if (linkPreview.siteName) {
    return linkPreview.siteName;
  }
  if (linkPreview.domain) {
    return linkPreview.domain;
  }
  return '';
}

function resolvePollQuestion(metadata, message) {
  if (metadata.question) {
    return metadata.question;
  }
  if (message.message) {
    return message.message;
  }
  return '';
}

export class MessageRenderer {
  static configure(dependencies) {
    if (!dependencies || typeof dependencies !== 'object') {
      throw new Error('MessageRenderer requires a dependencies object');
    }

    const requiredFunctions = [
      'getCurrentUserId',
      'renderMarkdownToHtml',
      'sanitizeUrl',
      'getChatUI',
      'getEmbedController',
      'openExternalUrl',
      'scheduleTask',
      'getAuthenticatedAssetPath',
      'getUnverifiedUserRootClaim'
    ];

    for (const dependencyName of requiredFunctions) {
      if (typeof dependencies[dependencyName] !== 'function') {
        throw new Error(`MessageRenderer requires function dependency: ${dependencyName}`);
      }
    }

    MessageRenderer._dependencies = dependencies;
  }

  static _requireFunctionDependency(name) {
    const dependencies = MessageRenderer._dependencies;
    if (!dependencies || typeof dependencies[name] !== 'function') {
      throw new Error(`MessageRenderer missing dependency: ${name}`);
    }
    return dependencies[name];
  }

  static _getAuthenticatedAssetPath() {
    return MessageRenderer._requireFunctionDependency('getAuthenticatedAssetPath')();
  }

  static _createIconElement(className) {
    const icon = document.createElement('i');
    icon.className = className;
    icon.setAttribute('aria-hidden', 'true');
    return icon;
  }

  static get MESSAGE_REPLY_ICON_SVG() {
    return '<svg class="pixel-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M17 5L19 5L19 7L17 7L17 5ZM7 5L9 5L9 7L7 7L7 5ZM15 7L17 7L17 9L15 9L15 7ZM5 7L7 7L7 9L5 9L5 7ZM13 9L15 9L15 11L19 11L19 13L15 13L15 17L13 17L13 9ZM3 9L5 9L5 11L9 11L9 13L5 13L5 17L3 17L3 9ZM19 13L21 13L21 17L19 17L19 13ZM9 13L11 13L11 17L9 17L9 13ZM15 17L19 17L19 19L15 19L15 17ZM5 17L9 17L9 19L5 19L5 17Z" fill="currentColor"/></svg>';
  }

  static get MESSAGE_REACTION_ICON_SVG() {
    return '<svg class="pixel-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M18 22H6V20H18V22ZM6 20H4V18H6V20ZM20 20H18V18H20V20ZM4 18H2V6H4V18ZM22 18H20V6H22V18ZM15 17H9V15H15V17ZM9 15H7V13H9V15ZM17 15H15V13H17V15ZM10 10H8V8H10V10ZM16 10H14V8H16V10ZM6 6H4V4H6V6ZM20 6H18V4H20V6ZM18 4H6V2H18V4Z" fill="currentColor"/></svg>';
  }

  static setCustomEmojiCatalog(emojis) {
    const nextCatalog = new Map();
    const helper = MessageRenderer._getAuthenticatedAssetPath();
    if (Array.isArray(emojis)) {
      emojis.forEach((emoji) => {
        const shortcode = String(emoji?.shortcode || '').trim().toLowerCase();
        const contentUrl = helper.normalizeCustomEmojiAssetPath(emoji?.contentUrl);
        if (!/^[a-z0-9_]{2,32}$/.test(shortcode) || !contentUrl) {
          return;
        }
        for (const boundShortcode of emoji.shortcodes) {
          nextCatalog.set(boundShortcode, { contentUrl, token: `:${boundShortcode}:` });
        }
      });
    }
    MessageRenderer._customEmojiCatalog = nextCatalog;
  }

  static clearCustomEmojiCatalog() {
    MessageRenderer._customEmojiCatalog = new Map();
  }

  static clearAttachmentNotices({ hydratePreviews = true } = {}) {
    MessageRenderer._attachmentNotices = new Map();
    const observing = MessageRenderer._attachmentRowObserver !== null;
    if (MessageRenderer._attachmentRowObserver) {
      MessageRenderer._releaseRemovedAttachmentRows(MessageRenderer._attachmentRowObserver.takeRecords());
      MessageRenderer._attachmentRowObserver.disconnect();
      MessageRenderer._attachmentRowObserver = null;
    }
    for (const attempt of MessageRenderer._attachmentAttempts.values()) {
      const control = attempt.control.deref();
      if (control) control.disabled = false;
      attempt.slot = null;
    }
    MessageRenderer._attachmentAttempts.clear();
    const bindings = [];
    const images = [];
    const previews = [];
    for (const slot of MessageRenderer._attachmentRowDocument?.querySelectorAll('.attachment-action-slot') ?? []) {
      const owner = MessageRenderer._attachmentRows.get(slot);
      for (const binding of owner?.listeners ?? []) {
        if (binding.event !== 'load' && !(owner.preview && binding.target.textContent === 'Retry')) bindings.push({ slot, ...binding });
      }
      if (owner?.preview) previews.push({ slot, ...owner.preview });
      MessageRenderer._releaseAttachmentRow(slot);
      for (const notice of slot.querySelectorAll('.attachment-action-notice')) notice.remove();
      for (const control of slot.querySelectorAll('button')) {
        control.disabled = false;
        if (control.textContent === 'Retry') {
          control.hidden = true;
          if (owner?.preview) control.remove();
        }
      }
      for (const image of slot.querySelectorAll('img')) {
        image.removeAttribute('src');
        delete image.dataset.loaded;
        images.push({ slot, image });
      }
    }
    MessageRenderer._attachmentRows = new WeakMap();
    MessageRenderer._attachmentRowDocument = null;
    for (const { slot, target, event, listener, options } of bindings) {
      MessageRenderer._listenAttachmentRow(slot, target, event, listener, options);
    }
    for (const { slot, image } of images) MessageRenderer._prepareAttachmentImage(slot, image);
    for (const { slot, imageRef, attachment, messageId, url } of previews) {
      const owner = MessageRenderer._attachmentRows.get(slot);
      owner.preview = { imageRef, attachment, messageId, url };
      const image = imageRef.deref();
      if (image && MessageRenderer._requireFunctionDependency('getCurrentUserId')()) {
        MessageRenderer._scheduleAttachmentPreview(slot, image, attachment, messageId, url, hydratePreviews);
      }
    }
    if (observing && bindings.length > 0) MessageRenderer._observeAttachmentRows();
  }

  static _formatTime(ts) {
    try {
      const d = new Date(ts);
      // Full date + time in user's locale/timezone
      return d.toLocaleString([], {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit'
      });
    } catch { return ''; }
  }

  // Check each message field independently.
  static _isVerifiedSystemNotice(message) {
    const metadata = message?.metadata;
    if (!metadata || typeof metadata !== 'object') return false;
    for (const key of SYSTEM_NOTICE_METADATA_KEYS) {
      if (metadata[key]) return true;
    }
    return false;
  }

  // a verified notice renders as 'system'; a payload merely claiming
  // 'system' is demoted to 'text' so it cannot borrow the reserved presentation.
  static _resolvePresentationType(message, declaredType) {
    if (MessageRenderer._isVerifiedSystemNotice(message)) return 'system';
    return declaredType === 'system' ? 'text' : declaredType;
  }

  static _isOwn(message) {
    const uid = MessageRenderer._requireFunctionDependency('getCurrentUserId')();
    if ('isOwn' in (message || {})) return !!message.isOwn;
    const authorId = MessageRenderer._resolveAuthorId(message);
    return Boolean(message && authorId && uid && String(authorId) === String(uid));
  }

  static _resolveAvatarUrl(message) {
    const helper = MessageRenderer._getAuthenticatedAssetPath();
    return helper.normalizeUserAvatarAssetPath(message?.avatarUrl) || null;
  }

  static _resolveMessageId(message) {
    return (message?.id ?? '');
  }

  static _resolveAuthorId(message) {
    return (message?.userId ?? '');
  }

  static _resolveAuthorDisplayName(message) {
    return String(message?.userDisplayName ?? 'User').trim() || 'User';
  }

  static _resolveMessageText(message) {
    if (message?.metadata?.type === 'attachment' && message.attachments?.length === 0) return 'Attachment waiting to send';
    return String(message?.message ?? '');
  }

  static _resolveLinkPreviewAssetPath(value) {
    const helper = MessageRenderer._getAuthenticatedAssetPath();
    return helper.normalizeLinkPreviewAssetPath(value) || null;
  }

  static _extractCustomEmojiShortcode(value) {
    if (typeof value !== 'string') return null;
    const match = value.trim().match(/^:([a-z0-9_]{2,32}):$/i);
    return match ? match[1].toLowerCase() : null;
  }

  static _createCustomEmojiImage(shortcode, contentUrl) {
    const img = document.createElement('img');
    img.className = 'inline-image custom-emoji';
    img.alt = `:${shortcode}:`;
    img.title = `:${shortcode}:`;
    img.dataset.authSrc = contentUrl;
    img.draggable = false;
    return img;
  }

  static _transformInlineSegments(segments, matcher, buildReplacement) {
    let changed = false;
    const nextSegments = [];

    for (const segment of segments) {
      if (typeof segment !== 'string') {
        nextSegments.push(segment);
        continue;
      }

      if (!segment) {
        continue;
      }

      matcher.lastIndex = 0;
      let lastIndex = 0;
      let hasReplacement = false;
      let match;

      while ((match = matcher.exec(segment)) !== null) {
        const replacement = buildReplacement(match);
        if (!replacement) {
          continue;
        }

        hasReplacement = true;
        changed = true;

        if (match.index > lastIndex) {
          nextSegments.push(segment.slice(lastIndex, match.index));
        }

        if (Array.isArray(replacement)) {
          nextSegments.push(...replacement);
        } else {
          nextSegments.push(replacement);
        }

        lastIndex = match.index + match[0].length;
      }

      matcher.lastIndex = 0;

      if (!hasReplacement) {
        nextSegments.push(segment);
        continue;
      }

      if (lastIndex < segment.length) {
        nextSegments.push(segment.slice(lastIndex));
      }
    }

    return { changed, segments: nextSegments };
  }

  static _bindSafeExternalAnchor(anchor, safeUrl) {
    if (!anchor || !safeUrl) {
      return anchor;
    }

    anchor.href = safeUrl;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.dataset.safeExternalUrl = safeUrl;

    if (anchor.dataset.safeExternalBound === 'true') {
      return anchor;
    }

    anchor.addEventListener('click', (event) => {
      event.preventDefault();
      const currentUrl = String(anchor.dataset.safeExternalUrl || '').trim();
      if (!currentUrl) {
        return;
      }

      MessageRenderer._requireFunctionDependency('openExternalUrl')(currentUrl, '_blank');
    });
    anchor.dataset.safeExternalBound = 'true';
    return anchor;
  }

  static createExternalLinkNode(text, rawUrl, className = '') {
    const sanitizeUrl = MessageRenderer._requireFunctionDependency('sanitizeUrl');
    const safeUrl = sanitizeUrl(rawUrl);
    const node = document.createElement(safeUrl ? 'a' : 'span');
    if (className) {
      node.className = className;
    }
    node.textContent = text;

    if (!safeUrl) {
      return node;
    }

    return MessageRenderer._bindSafeExternalAnchor(node, safeUrl);
  }

  static secureExternalLinks(rootEl) {
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') {
      return;
    }

    const sanitizeUrl = MessageRenderer._requireFunctionDependency('sanitizeUrl');
    rootEl.querySelectorAll('a[href]').forEach((anchor) => {
      const rawHref = anchor.getAttribute('href') || '';
      const safeUrl = sanitizeUrl(rawHref);
      if (!safeUrl) {
        const replacement = document.createElement('span');
        replacement.className = anchor.className;
        replacement.textContent = anchor.textContent || rawHref;
        anchor.replaceWith(replacement);
        return;
      }

      MessageRenderer._bindSafeExternalAnchor(anchor, safeUrl);
    });
  }

  static _buildInlineSegments(text, options) {
    const {
      replaceCustomEmoji = true,
      autoLink = true,
      highlightMentions = true,
      allowMention = true,
      isSelfMentioned = false,
      sanitizeUrl = null
    } = options || {};

    let changed = false;
    let segments = [text];

    const catalog = MessageRenderer._customEmojiCatalog;
    if (replaceCustomEmoji) {
      MessageRenderer._notifyMissingCustomEmojiTokens(text, catalog);
    }
    if (replaceCustomEmoji && catalog instanceof Map && catalog.size > 0 && text.includes(':')) {
      const emojiResult = MessageRenderer._transformInlineSegments(
        segments,
        MessageRenderer._customEmojiTokenRegex,
        (match) => {
          const shortcode = match[1].toLowerCase();
          const emoji = catalog.get(shortcode);
          if (!emoji?.contentUrl) {
            return null;
          }
          return MessageRenderer._createCustomEmojiImage(shortcode, emoji.contentUrl);
        }
      );
      segments = emojiResult.segments;
      changed = changed || emojiResult.changed;
    }

    MessageRenderer._autoLinkRegex.lastIndex = 0;
    if (
      autoLink
      && typeof sanitizeUrl === 'function'
      && MessageRenderer._autoLinkRegex.test(text)
    ) {
      MessageRenderer._autoLinkRegex.lastIndex = 0;
      const autoLinkResult = MessageRenderer._transformInlineSegments(
        segments,
        MessageRenderer._autoLinkRegex,
        (match) => {
          const url = match[0];
          const safeUrl = sanitizeUrl(url);
          if (!safeUrl) {
            return url;
          }

          return MessageRenderer.createExternalLinkNode(url, safeUrl, 'auto-link');
        }
      );
      segments = autoLinkResult.segments;
      changed = changed || autoLinkResult.changed;
    }
    MessageRenderer._autoLinkRegex.lastIndex = 0;

    if (highlightMentions && allowMention && text.includes('@')) {
      const mentionResult = MessageRenderer._transformInlineSegments(
        segments,
        MessageRenderer._mentionRegex,
        (match) => {
          const span = document.createElement('span');
          span.className = 'mention';
          span.textContent = match[0];
          if (isSelfMentioned) {
            span.classList.add('mention-self');
          }
          return span;
        }
      );
      segments = mentionResult.segments;
      changed = changed || mentionResult.changed;
    }

    return { changed, segments };
  }

  static _notifyMissingCustomEmojiTokens(text, catalog) {
    if (typeof text !== 'string' || !text.includes(':')) {
      return;
    }

    const missingShortcodes = [];
    MessageRenderer._customEmojiTokenRegex.lastIndex = 0;
    let match;
    while ((match = MessageRenderer._customEmojiTokenRegex.exec(text)) !== null) {
      const shortcode = match[1].toLowerCase();
      if (!(catalog instanceof Map) || !catalog.has(shortcode)) {
        missingShortcodes.push(shortcode);
      }
    }
    MessageRenderer._customEmojiTokenRegex.lastIndex = 0;

    if (missingShortcodes.length === 0) {
      return;
    }

    const uniqueShortcodes = Array.from(new Set(missingShortcodes));
    const runtimeObject = typeof window !== 'undefined' ? window : null;
    if (!runtimeObject || typeof runtimeObject.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') {
      return;
    }

    runtimeObject.dispatchEvent(new CustomEvent('custom-emoji-token-missed', {
      detail: {
        shortcodes: uniqueShortcodes,
        source: 'MessageRenderer'
      }
    }));
  }

  static _transformInlineText(rootEl, message, options) {
    if (!rootEl) return;

    const {
      replaceCustomEmoji = true,
      autoLink = true,
      highlightMentions = true
    } = options || {};

    if (!replaceCustomEmoji && !autoLink && !highlightMentions) {
      return;
    }

    const sanitizeUrl = autoLink
      ? MessageRenderer._requireFunctionDependency('sanitizeUrl')
      : null;
    const mentionIds = highlightMentions && Array.isArray(message?.mentions)
      ? message.mentions
      : [];
    const isSelfMentioned = highlightMentions && MessageRenderer._isSelfMentioned(mentionIds);
    const textNodes = [];
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
    let current;

    while ((current = walker.nextNode())) {
      const parent = current.parentNode;
      if (!parent || !parent.tagName) continue;

      const tagName = parent.tagName.toUpperCase();
      if (MessageRenderer._inlineSkipTags.has(tagName)) continue;

      textNodes.push({
        node: current,
        allowMention: tagName !== 'SPAN'
          && !(parent.classList && parent.classList.contains('mention'))
      });
    }

    textNodes.forEach(({ node, allowMention }) => {
      const text = node.nodeValue;
      if (!text) return;

      const result = MessageRenderer._buildInlineSegments(text, {
        replaceCustomEmoji,
        autoLink,
        highlightMentions,
        allowMention,
        isSelfMentioned,
        sanitizeUrl
      });

      if (!result.changed || !node.parentNode) {
        return;
      }

      const fragment = document.createDocumentFragment();
      result.segments.forEach((segment) => {
        if (typeof segment === 'string') {
          if (segment) {
            fragment.appendChild(document.createTextNode(segment));
          }
          return;
        }
        fragment.appendChild(segment);
      });

      if (fragment.childNodes.length > 0) {
        node.parentNode.replaceChild(fragment, node);
      }
    });
  }

  static _replaceCustomEmojiTokens(rootEl) {
    MessageRenderer._transformInlineText(rootEl, null, {
      replaceCustomEmoji: true,
      autoLink: false,
      highlightMentions: false
    });
  }

  static hydrateCustomEmojiTokens(rootEl) {
    const catalog = MessageRenderer._customEmojiCatalog;
    if (!rootEl || !(catalog instanceof Map) || catalog.size === 0) {
      return;
    }

    const textTargets = MessageRenderer._collectCustomEmojiTextTargets(rootEl);
    textTargets.forEach((target) => MessageRenderer._replaceCustomEmojiTokens(target));

    if (typeof rootEl.querySelectorAll === 'function') {
      rootEl.querySelectorAll('.reaction[data-reaction]').forEach((chip) => {
        MessageRenderer._hydrateCustomEmojiReactionChip(chip);
      });
    }
  }

  static _collectCustomEmojiTextTargets(rootEl) {
    const targets = [];
    const selector = MessageRenderer._customEmojiTextTargetSelector;

    if (typeof rootEl.matches === 'function' && rootEl.matches(selector)) {
      targets.push(rootEl);
    }

    if (typeof rootEl.querySelectorAll === 'function') {
      rootEl.querySelectorAll(selector).forEach((element) => targets.push(element));
    }

    return targets;
  }

  static _hydrateCustomEmojiReactionChip(chip) {
    const reaction = chip?.dataset?.reaction;
    const shortcode = MessageRenderer._extractCustomEmojiShortcode(reaction);
    if (!shortcode) {
      return;
    }

    const count = Number.parseInt(chip.dataset?.reactionCount || '1', 10);
    const safeCount = Number.isSafeInteger(count) && count > 0 ? count : 1;
    MessageRenderer._renderReactionValue(chip, reaction, safeCount);
  }

  static _renderReactionValue(chip, reaction, count = 1) {
    const shortcode = MessageRenderer._extractCustomEmojiShortcode(reaction);
    if (!shortcode) {
      chip.textContent = count > 1 ? `${reaction} ${count}` : reaction;
      return;
    }

    const emoji = MessageRenderer._customEmojiCatalog?.get(shortcode);
    if (!emoji?.contentUrl) {
      chip.textContent = count > 1 ? `${reaction} ${count}` : reaction;
      return;
    }

    chip.textContent = '';
    chip.appendChild(MessageRenderer._createCustomEmojiImage(shortcode, emoji.contentUrl));
    if (count > 1) {
      const countSpan = document.createElement('span');
      countSpan.className = 'custom-emoji-count';
      countSpan.textContent = String(count);
      chip.appendChild(countSpan);
    }
  }

  static _renderMessageReactions(content, message, msgId) {
    if (!content) {
      return null;
    }

    const reactions = Array.isArray(message?.reactions) ? message.reactions : [];
    const existing = content.querySelector('.message-reactions');
    if (reactions.length === 0) {
      existing?.remove();
      return null;
    }

    const rc = existing || document.createElement('div');
    rc.className = 'message-reactions';
    rc.replaceChildren();
    reactions.forEach(r => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'reaction aggregated';
      chip.dataset.reaction = r.emoji;
      chip.dataset.messageId = msgId;
      chip.dataset.reactionCount = String(r.count || 1);
      if (r.userReacted) {
        chip.classList.add('user-reacted');
      }
      if (Array.isArray(r.users) && r.users.length > 0) {
        chip.title = r.users.join(', ');
      }
      MessageRenderer._renderReactionValue(chip, r.emoji, r.count);
      rc.appendChild(chip);
    });

    if (!existing) {
      content.appendChild(rc);
    }
    return rc;
  }

  static updateMessageReactions(messageElement, message) {
    if (!messageElement) {
      return;
    }
    const content = messageElement.querySelector?.('.message-content') || null;
    if (!content) {
      return;
    }
    const msgId = MessageRenderer._resolveMessageId(message) ||
      messageElement.dataset?.messageId;
    const reactionContainer = MessageRenderer._renderMessageReactions(content, message, msgId);
    if (reactionContainer) {
      MessageRenderer.hydrateCustomEmojiTokens(reactionContainer);
    }
  }

  static _findDirectChild(parent, classNames) {
    return Array.from(parent.children).find((child) => classNames.some((name) => child.classList.contains(name))) || null;
  }

  static _isUrlOnlyText(text) {
    return /^(https?:\/\/[^\s<>"]+)(\s+(https?:\/\/[^\s<>"]+))*$/i.test(text.trim());
  }

  static updateMessageLinkPreviews(messageElement, message) {
    const content = MessageRenderer._findDirectChild(messageElement, ['message-content']);
    if (!content) {
      throw new Error('[MessageRenderer] updateMessageLinkPreviews requires a rendered .message-content');
    }
    const embedController = MessageRenderer._requireFunctionDependency('getEmbedController')();
    for (const preview of Array.from(content.children).filter((child) => child.classList.contains('message-link-preview'))) {
      if (embedController) {
        preview.querySelectorAll('.link-preview-embed').forEach((embed) => embedController.cleanupEmbed(embed));
      }
      preview.remove();
    }
    const anchor = MessageRenderer._findDirectChild(content, ['message-attachments', 'message-reactions']);
    const linkPreviews = Array.isArray(message.linkPreviews) ? message.linkPreviews : [];
    for (const linkPreview of linkPreviews) {
      const container = MessageRenderer._renderLinkPreview(content, linkPreview);
      if (container) {
        content.insertBefore(container, anchor);
        MessageRenderer.hydrateCustomEmojiTokens(container);
      }
    }
    const textEl = MessageRenderer._findDirectChild(content, ['message-text']);
    textEl?.classList.toggle('url-only', linkPreviews.length > 0 && MessageRenderer._isUrlOnlyText(MessageRenderer._resolveMessageText(message)));
  }

  static _renderAttachments(container, attachments, messageId) {
    if (!attachments || !attachments.length) return;
    const getChatUI = MessageRenderer._requireFunctionDependency('getChatUI');
    const scheduleTask = MessageRenderer._requireFunctionDependency('scheduleTask');
    const helper = MessageRenderer._getAuthenticatedAssetPath();
    let cont = container.querySelector('.message-attachments');
    if (!cont) {
      cont = document.createElement('div');
      cont.className = 'message-attachments';
      container.appendChild(cont);
    }
    attachments.forEach((att) => {
      const filename = att.filename || 'file';
      const size = att.size || 0;
      const url = helper.normalizeFileDownloadAssetPath(att.downloadUrl || null) || '#';
      const chatUI = getChatUI();
      if (chatUI?.isMediaAttachment?.(att) && url && url !== '#') {
        const mediaContainer = document.createElement('div');
        const normalizedMimeType = String(att.mimeType || '').toLowerCase();
        const mediaKind = normalizedMimeType.startsWith('video/')
          ? 'video'
          : (normalizedMimeType.startsWith('audio/') ? 'audio' : 'media');
        mediaContainer.className = 'media-attachment media-attachment-loading';
        mediaContainer.dataset.mediaKind = mediaKind;
        const placeholder = document.createElement('div');
        placeholder.className = 'media-attachment-unloaded';
        placeholder.textContent = filename;
        mediaContainer.appendChild(placeholder);
        cont.appendChild(mediaContainer);
        scheduleTask(() => {
          if (!mediaContainer.isConnected) {
            return;
          }
          const scheduledChatUI = getChatUI();
          if (!scheduledChatUI || typeof scheduledChatUI.renderMediaAttachment !== 'function') {
            console.error('[MessageRenderer] Attachment media hydration helper is unavailable');
            return;
          }
          scheduledChatUI.renderMediaAttachment(mediaContainer, att).catch((error) => {
            console.error('[MessageRenderer] Failed to hydrate attachment media', error);
          });
        }, 0);
        return;
      }

      const fileDiv = document.createElement('div');
      fileDiv.className = 'file-attachment';
      const contentDiv = document.createElement('div');
      contentDiv.className = 'file-attachment-content';
      const infoDiv = document.createElement('div');
      infoDiv.className = 'file-attachment-info';
      const nameDiv = document.createElement('div');
      nameDiv.className = 'file-attachment-name';
      nameDiv.textContent = filename;
      const detailsDiv = document.createElement('div');
      detailsDiv.className = 'file-attachment-details';
      detailsDiv.textContent = size ? `${(size/1024).toFixed(2)} KB` : '';
      infoDiv.appendChild(nameDiv);
      infoDiv.appendChild(detailsDiv);
      const actions = document.createElement('div');
      actions.className = 'file-attachment-actions attachment-action-slot';
      if (url && url !== '#') {
        actions.dataset.attachmentUrl = url;
        const btn = document.createElement('button');
        btn.className = 'file-download-btn';
        btn.appendChild(MessageRenderer._createIconElement('fas fa-download'));
        btn.appendChild(document.createTextNode(' Download'));
        MessageRenderer._listenAttachmentRow(actions, btn, 'click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          void MessageRenderer._runAttachmentDownload(btn, () => getChatUI().downloadAttachment(url, filename, att));
        });
        actions.appendChild(btn);
        MessageRenderer._restoreAttachmentNotices(actions, messageId, url);
      }
      contentDiv.appendChild(infoDiv);
      contentDiv.appendChild(actions);
      fileDiv.appendChild(contentDiv);
      cont.appendChild(fileDiv);
    });
  }

  static async _runAttachmentDownload(button, download) {
    button.disabled = true;
    const buttonRef = new WeakRef(button);
    let slot = button.parentElement;
    MessageRenderer._clearAttachmentNotice(slot, 'download');
    const attempt = MessageRenderer._beginAttachmentAttempt(slot, 'download', true, button);
    button = null;
    slot = null;
    let result;
    try {
      const pending = download();
      download = null;
      result = await pending;
    } catch (error) {
      try {
        const copy = error?.code === 'ATTACHMENT_HTTP_STATUS' && error.status === 413
          ? { text: 'This file is too large to download. Ask the sender to share a smaller file.' }
          : describeAttachmentDownloadFailure(error);
        MessageRenderer._presentAttachmentDownloadOutcome(attempt, copy);
        const level = isExpectedPreconditionError(error) || error instanceof TypeError ? 'debug' : 'error';
        const logger = console;
        logger[level]('[MessageRenderer] Attachment action failed', error);
        return false;
      } finally {
        MessageRenderer._releaseAttachmentAttempt(attempt);
      }
    } finally {
      const current = buttonRef.deref();
      if (current && MessageRenderer._isAttachmentScopeCurrent(attempt)) current.disabled = false;
    }
    try {
      if (result.downloaded === true) {
        MessageRenderer._presentAttachmentDownloadOutcome(attempt, {
          outcome: 'saved',
          text: 'Saved. Select Download to save again from the cached copy. If it is no longer cached, the file will download again.'
        });
        return true;
      }
      if (result.reason === 'browser-owned') {
        MessageRenderer._presentAttachmentDownloadOutcome(attempt, {
          outcome: 'browser-owned',
          text: 'Download started in your browser. Check your browser downloads for progress. Select Download to start another download.'
        });
        return false;
      }
      if (result.reason === 'save-unconfirmed') {
        MessageRenderer._presentAttachmentDownloadOutcome(attempt, {
          outcome: 'save-unconfirmed',
          text: "Couldn't confirm whether the file was saved. Check your downloads before selecting Download to try again."
        });
        return false;
      }
      MessageRenderer._presentAttachmentDownloadOutcome(attempt, describeAttachmentDownloadOutcome(result.reason));
      console.debug('[MessageRenderer] Attachment download ended without saving', result.reason);
      return false;
    } finally {
      MessageRenderer._releaseAttachmentAttempt(attempt);
    }
  }

  static _presentAttachmentDownloadOutcome(attempt, copy) {
    const slot = attempt.slot;
    if (!MessageRenderer._settleAttachmentAttempt(attempt, copy)) {
      console.debug('[MessageRenderer] Attachment outcome superseded by a newer attempt', 'download');
      return;
    }
    MessageRenderer._showAttachmentNotice(MessageRenderer._currentAttachmentSlot({ ...attempt, slot }), 'download', copy);
  }

  static _scheduleAttachmentPreview(wrap, img, attachment, messageId, url, hydrateAutomatically = true) {
    const slotRef = new WeakRef(wrap);
    const imageRef = new WeakRef(img);
    MessageRenderer._attachmentRows.get(wrap).preview = { imageRef, attachment, messageId, url };
    const scope = MessageRenderer._attachmentScope();
    const table = MessageRenderer._attachmentNotices;
    wrap = null;
    img = null;
    MessageRenderer._requireFunctionDependency('scheduleTask')(() => {
      const slot = slotRef.deref();
      const image = imageRef.deref();
      if (!slot?.isConnected || !image || !MessageRenderer._attachmentRows.has(slot)
        || !MessageRenderer._isAttachmentScopeCurrent({ scope, table })) return;
      const chatUI = MessageRenderer._requireFunctionDependency('getChatUI')();
      if (!chatUI || typeof chatUI.loadAttachmentImage !== 'function') {
        console.error('[MessageRenderer] Attachment image hydration helper is unavailable');
        return;
      }
      const retry = document.createElement('button');
      retry.textContent = 'Retry';
      retry.hidden = hydrateAutomatically && MessageRenderer._recordedAttachmentNotice(messageId, url, 'preview') === null;
      slot.appendChild(retry);
      const hydrate = dismissNotice => MessageRenderer._runAttachmentPreview(retry, image, dismissNotice, () => chatUI.loadAttachmentImage(image, attachment, { downloadUrl: url }));
      MessageRenderer._listenAttachmentRow(slot, retry, 'click', () => hydrate(true));
      if (hydrateAutomatically) void hydrate(false);
    }, 0);
  }

  static async _runAttachmentPreview(retry, img, dismissNotice, load) {
    retry.disabled = true;
    const retryRef = new WeakRef(retry);
    const imageRef = new WeakRef(img);
    let wrap = retry.parentElement;
    if (dismissNotice) MessageRenderer._clearAttachmentNotice(wrap, 'preview');
    const attempt = MessageRenderer._beginAttachmentAttempt(wrap, 'preview', dismissNotice, retry);
    retry = null;
    img = null;
    wrap = null;
    let result;
    try {
      const pending = load();
      load = null;
      result = await pending;
    } catch (error) {
      try {
        MessageRenderer._showAttachmentPreviewFailure(retryRef.deref(), imageRef.deref(), attempt, describeAttachmentDownloadFailure(error));
        const level = isExpectedPreconditionError(error) || error instanceof TypeError ? 'debug' : 'error';
        const logger = console;
        logger[level]('[MessageRenderer] Attachment preview failed', error);
        return;
      } finally {
        MessageRenderer._releaseAttachmentAttempt(attempt);
      }
    } finally {
      const current = retryRef.deref();
      if (current && MessageRenderer._isAttachmentScopeCurrent(attempt)) current.disabled = false;
    }
    try {
      if (result.loaded === true) {
        const disposition = MessageRenderer._settleAttachmentAttempt(attempt, null);
        const current = retryRef.deref();
        if (disposition && current?.isConnected) {
          MessageRenderer._clearAttachmentNotice(current.parentElement, 'preview');
          current.hidden = true;
        }
        return;
      }
      MessageRenderer._showAttachmentPreviewFailure(retryRef.deref(), imageRef.deref(), attempt, describeAttachmentPreviewOutcome(result.reason));
      console.debug('[MessageRenderer] Attachment preview ended without loading', result.reason);
    } finally {
      MessageRenderer._releaseAttachmentAttempt(attempt);
    }
  }

  static _showAttachmentPreviewFailure(retry, img, attempt, copy) {
    if (!MessageRenderer._settleAttachmentAttempt(attempt, copy)) return;
    if (!img?.isConnected || !retry?.isConnected) return;
    retry.hidden = false;
    MessageRenderer._showAttachmentNotice(retry.parentElement, 'preview', copy);
  }

  static _attachmentNoticeKey(messageId, url, action) {
    if (!messageId) return null;
    const userId = MessageRenderer._requireFunctionDependency('getCurrentUserId')();
    if (!userId) return null;
    return JSON.stringify([String(userId), String(messageId), url, action]);
  }

  static _prepareAttachmentImage(slot, img) {
    img.style.width = '240px';
    img.style.height = '180px';
    img.style.objectFit = 'cover';
    img.style.backgroundColor = 'var(--border-color)';
    MessageRenderer._listenAttachmentRow(slot, img, 'load', () => {
      img.style.width = '';
      img.style.height = '';
      img.style.objectFit = '';
      img.style.backgroundColor = '';
    }, { once: true });
  }

  static _attachmentScope() {
    const chatUI = MessageRenderer._requireFunctionDependency('getChatUI')();
    return { owner: new WeakRef(chatUI), identity: chatUI.getAttachmentOutcomeScope() };
  }

  static _isAttachmentScopeCurrent({ scope, table }) {
    const current = MessageRenderer._attachmentScope();
    return table === MessageRenderer._attachmentNotices
      && scope.owner.deref() === current.owner.deref() && scope.identity === current.identity;
  }

  static _listenAttachmentRow(slot, target, event, listener, options) {
    MessageRenderer._attachmentRowDocument = document;
    let owner = MessageRenderer._attachmentRows.get(slot);
    if (!owner) {
      owner = { listeners: [], attempts: new Set(), retired: false, table: MessageRenderer._attachmentRows, scope: MessageRenderer._attachmentScope(), noticeTable: MessageRenderer._attachmentNotices };
      MessageRenderer._attachmentRows.set(slot, owner);
    }
    const handler = (...args) => {
      if (owner.retired || owner.table !== MessageRenderer._attachmentRows || !slot.isConnected
        || !MessageRenderer._isAttachmentScopeCurrent({ scope: owner.scope, table: owner.noticeTable })) {
        MessageRenderer._releaseAttachmentRow(slot, owner);
        return;
      }
      if (options?.once) {
        target.removeEventListener(event, handler, options);
        owner.listeners.splice(owner.listeners.indexOf(binding), 1);
      }
      listener(...args);
    };
    const binding = { target, event, handler, listener, options };
    owner.listeners.push(binding);
    target.addEventListener(event, handler, options);
  }

  static _releaseAttachmentRow(slot, owner = MessageRenderer._attachmentRows.get(slot)) {
    if (!owner) return;
    owner.retired = true;
    for (const { target, event, handler, options } of owner.listeners) {
      target.removeEventListener(event, handler, options);
    }
    owner.listeners.length = 0;
    for (const attempt of owner.attempts) attempt.slot = null;
    owner.attempts.clear();
    if (MessageRenderer._attachmentRows.get(slot) === owner) MessageRenderer._attachmentRows.delete(slot);
  }

  static _observeAttachmentRows() {
    if (MessageRenderer._attachmentRowObserver) return;
    MessageRenderer._attachmentRowObserver = new MutationObserver(records => MessageRenderer._releaseRemovedAttachmentRows(records));
    MessageRenderer._attachmentRowObserver.observe(MessageRenderer._attachmentRowDocument, { childList: true, subtree: true });
  }

  static _releaseRemovedAttachmentRows(records) {
    for (const record of records) {
      for (const node of record.removedNodes) {
        if (node.isConnected) continue;
        if (node.matches?.('.attachment-action-slot')) MessageRenderer._releaseAttachmentRow(node);
        for (const slot of node.querySelectorAll?.('.attachment-action-slot') ?? []) {
          MessageRenderer._releaseAttachmentRow(slot);
        }
      }
    }
  }

  static attachmentNoticeResources() {
    return {
      outcomes: MessageRenderer._attachmentNotices.size,
      limit: ATTACHMENT_NOTICE_LIMIT,
      attempts: MessageRenderer._attachmentAttempts.size,
      retainedSlots: [...MessageRenderer._attachmentNotices.values(), ...MessageRenderer._attachmentAttempts.values()].filter(value => value.slot).length,
      rowListeners: Array.from(document.querySelectorAll('.attachment-action-slot')).reduce((count, slot) => count + (MessageRenderer._attachmentRows.get(slot)?.listeners.length ?? 0), 0)
    };
  }

  static _beginAttachmentAttempt(slot, action, dismissNotice, control) {
    const messageId = slot.closest('.message-item')?.dataset.messageId;
    const url = slot.dataset.attachmentUrl;
    const key = MessageRenderer._attachmentNoticeKey(messageId, url, action);
    const table = MessageRenderer._attachmentNotices;
    const attempt = { slot, messageId, url, table, key, action, scope: MessageRenderer._attachmentScope(), control: new WeakRef(control) };
    const owner = MessageRenderer._attachmentRows.get(slot);
    if (owner) owner.attempts.add(attempt);
    if (owner) MessageRenderer._observeAttachmentRows();
    if (key !== null) {
      MessageRenderer._attachmentAttempts.set(key, attempt);
      if (dismissNotice) table.delete(key);
    }
    return attempt;
  }

  static _releaseAttachmentAttempt(attempt) {
    if (attempt.slot) MessageRenderer._attachmentRows.get(attempt.slot)?.attempts.delete(attempt);
    attempt.slot = null;
    if (MessageRenderer._attachmentAttempts.get(attempt.key) === attempt) MessageRenderer._attachmentAttempts.delete(attempt.key);
  }

  static _settleAttachmentAttempt(attempt, copy) {
    const current = MessageRenderer._isAttachmentScopeCurrent(attempt)
      && (attempt.key === null || MessageRenderer._attachmentAttempts.get(attempt.key) === attempt);
    MessageRenderer._releaseAttachmentAttempt(attempt);
    if (!current) return false;
    if (attempt.key === null) return true;
    attempt.table.delete(attempt.key);
    if (copy !== null) {
      attempt.table.set(attempt.key, {
        key: attempt.key,
        kind: attempt.action,
        text: copy.text,
        outcome: copy.outcome ?? 'failed',
        settledAt: Date.now()
      });
      while (attempt.table.size > ATTACHMENT_NOTICE_LIMIT) {
        const oldestKey = attempt.table.keys().next().value;
        attempt.table.delete(oldestKey);
        const [userId, messageId, url, action] = JSON.parse(oldestKey);
        if (String(MessageRenderer._requireFunctionDependency('getCurrentUserId')()) !== userId) continue;
        const slot = MessageRenderer._currentAttachmentSlot({ slot: null, messageId, url });
        if (slot) MessageRenderer._clearAttachmentNotice(slot, action);
      }
    }
    return true;
  }

  static _recordedAttachmentNotice(messageId, url, action) {
    const key = MessageRenderer._attachmentNoticeKey(messageId, url, action);
    if (key === null) return null;
    return MessageRenderer._attachmentNotices.get(key) ?? null;
  }

  static _restoreAttachmentNotices(slot, messageId, url) {
    for (const action of ['download', 'preview']) {
      const copy = MessageRenderer._recordedAttachmentNotice(messageId, url, action);
      if (copy !== null) MessageRenderer._showAttachmentNotice(slot, action, copy);
    }
  }

  static _currentAttachmentSlot({ slot, messageId, url }) {
    if (slot?.isConnected) return slot;
    if (!messageId) return null;
    const row = Array.from(document.querySelectorAll('.message-item')).find((candidate) => candidate.dataset.messageId === messageId);
    if (!row) return null;
    return Array.from(row.querySelectorAll('.attachment-action-slot')).find((candidate) => candidate.dataset.attachmentUrl === url) ?? null;
  }

  static _clearAttachmentNotice(slot, action) {
    for (const notice of slot.querySelectorAll('.attachment-action-notice')) {
      if (notice.dataset.attachmentAction === action) notice.remove();
    }
  }

  static _showAttachmentNotice(slot, action, copy) {
    if (!slot) {
      console.debug('[MessageRenderer] Attachment outcome has no rendered row', action);
      return;
    }
    MessageRenderer._clearAttachmentNotice(slot, action);
    const notice = document.createElement('p');
    const status = copy.outcome === 'saved' || copy.outcome === 'browser-owned';
    notice.className = `attachment-action-notice ${status ? 'attachment-action-success' : 'attachment-action-error'}`;
    notice.dataset.attachmentAction = action;
    notice.setAttribute('role', status ? 'status' : 'alert');
    notice.textContent = copy.text;
    slot.appendChild(notice);
  }

  static _autoLinkText(rootEl) {
    MessageRenderer._transformInlineText(rootEl, null, {
      replaceCustomEmoji: false,
      autoLink: true,
      highlightMentions: false
    });
  }

  static _highlightMentions(rootEl, message) {
    MessageRenderer._transformInlineText(rootEl, message, {
      replaceCustomEmoji: false,
      autoLink: false,
      highlightMentions: true
    });
  }

  static _isSelfMentioned(mentionIds) {
    if (!Array.isArray(mentionIds) || mentionIds.length === 0) return false;
    const myId = MessageRenderer._requireFunctionDependency('getCurrentUserId')();
    if (!myId) return false;
    return mentionIds.map(String).includes(String(myId));
  }

  static _renderLinkPreview(container, linkPreview) {
    if (!linkPreview?.url) {
      return null;
    }
    const getEmbedController = MessageRenderer._requireFunctionDependency('getEmbedController');
    const embedController = getEmbedController();
    const titleText = linkPreview.title || linkPreview.url;
    // Retain a preview for each link in the message.
    const cont = document.createElement('div');
    cont.className = 'message-link-preview';
    container.appendChild(cont);
    const hasEmbed = linkPreview.embed && embedController;
    cont.classList.toggle('has-embed', Boolean(hasEmbed));

    if (hasEmbed) {
      // Embed previews: clickable title + embed player
      const titleLink = MessageRenderer.createExternalLinkNode(
        titleText,
        linkPreview.url,
        'link-preview-title'
      );
      cont.appendChild(titleLink);

      const embedContainer = document.createElement('div');
      embedContainer.className = 'link-preview-embed';
      cont.appendChild(embedContainer);
      try {
        embedController.renderEmbed(embedContainer, linkPreview.embed, linkPreview);
      } catch (error) {
        console.warn('[MessageRenderer] Failed to render embed preview', error);
        embedContainer.replaceChildren();
        const errorElement = document.createElement('div');
        errorElement.className = 'chat-embed-error';
        errorElement.textContent = 'Failed to load embed';
        embedContainer.appendChild(errorElement);
      }
    } else {
      // Rich link preview card with opengraph data
      const body = document.createElement('div');
      body.className = 'link-preview-body';

      const imageAssetPath = MessageRenderer._resolveLinkPreviewAssetPath(linkPreview.image);
      if (imageAssetPath) {
        const imageWrap = document.createElement('div');
        imageWrap.className = 'link-preview-image';

        const image = document.createElement('img');
        image.alt = '';
        image.loading = 'lazy';
        image.dataset.authSrc = imageAssetPath;
        imageWrap.appendChild(image);
        body.appendChild(imageWrap);
      }

      const text = document.createElement('div');
      text.className = 'link-preview-text';

      const faviconAssetPath = MessageRenderer._resolveLinkPreviewAssetPath(linkPreview.favicon);
      if (faviconAssetPath || linkPreview.siteName || linkPreview.domain) {
        const siteInfo = document.createElement('div');
        siteInfo.className = 'link-preview-site-info';

        if (faviconAssetPath) {
          const favicon = document.createElement('img');
          favicon.className = 'link-preview-favicon';
          favicon.alt = '';
          favicon.loading = 'lazy';
          favicon.dataset.authSrc = faviconAssetPath;
          siteInfo.appendChild(favicon);
        }

        const site = document.createElement('div');
        site.className = 'link-preview-site link-preview-site-name';
        site.textContent = resolveLinkPreviewSiteName(linkPreview);
        siteInfo.appendChild(site);
        text.appendChild(siteInfo);
      }

      // Title as clickable link
      const titleLink = MessageRenderer.createExternalLinkNode(
        titleText,
        linkPreview.url,
        'link-preview-title'
      );
      text.appendChild(titleLink);

      // Description
      if (linkPreview.description) {
        const desc = document.createElement('div');
        desc.className = 'link-preview-description';
        desc.textContent = linkPreview.description;
        text.appendChild(desc);
      }

      body.appendChild(text);
      cont.appendChild(body);
    }
    return cont;
  }

  static _renderQuoteBlock(replyTo) {
    if (!replyTo || !replyTo.id) return null;
    const block = document.createElement('div');
    block.className = 'quote-reply-block';
    block.dataset.quoteMessageId = String(replyTo.id);

    const author = document.createElement('span');
    author.className = 'quote-reply-author';
    author.textContent = replyTo.userDisplayName || 'User';
    block.appendChild(author);

    const text = document.createElement('span');
    text.className = 'quote-reply-text';
    // Truncate long quotes to 150 chars
    const rawText = replyTo.text || '';
    text.textContent = rawText.length > 150 ? rawText.slice(0, 147) + '...' : (rawText || '(no content)');
    if (!rawText) text.style.fontStyle = 'italic';
    block.appendChild(text);

    return block;
  }

  static _renderIdentityRootVerification(content, message) {
    const notice = message?.metadata?.e2eeRoomSecurityNotice || null;
    if (!notice) {
      return;
    }
    const claim = MessageRenderer._requireFunctionDependency('getUnverifiedUserRootClaim')(notice);
    if (!claim || !claim.claimedRootPublicKey || !claim.claimedRootFingerprint) {
      return;
    }
    const row = document.createElement('div');
    row.className = 'message-identity-root-verification';
    const fingerprint = document.createElement('span');
    fingerprint.className = 'message-identity-root-fingerprint';
    fingerprint.textContent = `New identity key ${claim.claimedRootFingerprint} (generation ${claim.claimedRootGeneration})`;
    row.appendChild(fingerprint);
    const acceptBtn = document.createElement('button');
    acceptBtn.className = 'message-identity-root-accept-btn';
    acceptBtn.type = 'button';
    acceptBtn.textContent = 'Verify and accept new identity';
    acceptBtn.dataset.identityRootAction = 'accept';
    acceptBtn.dataset.serverProfileId = String(claim.serverProfileId);
    acceptBtn.dataset.affectedUserId = String(claim.userId);
    acceptBtn.dataset.rootPublicKey = String(claim.claimedRootPublicKey);
    acceptBtn.dataset.rootGeneration = String(claim.claimedRootGeneration);
    row.appendChild(acceptBtn);
    const declineBtn = document.createElement('button');
    declineBtn.className = 'message-identity-root-decline-btn';
    declineBtn.type = 'button';
    declineBtn.textContent = 'Not now';
    declineBtn.dataset.identityRootAction = 'decline';
    declineBtn.dataset.affectedUserId = String(claim.userId);
    row.appendChild(declineBtn);
    content.appendChild(row);
  }

  static _renderPollWidget(message) {
    const metadata = message.pollMetadata;
    if (!metadata || !Array.isArray(metadata.options)) {
      return null;
    }

    const results = message.pollResults && typeof message.pollResults === 'object'
      ? message.pollResults
      : null;
    const resultOptions = Array.isArray(results?.options) ? results.options : null;
    const optionList = resultOptions && resultOptions.length === metadata.options.length
      ? resultOptions
      : metadata.options;
      const question = resolvePollQuestion(metadata, {
        ...message,
        message: MessageRenderer._resolveMessageText(message)
      });
    const multiChoice = metadata.multiChoice === true;
    const expiresAt = metadata.expiresAt || null;
    const expiresAtMs = expiresAt ? Date.parse(expiresAt) : NaN;
    const expired = Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now();
    const explicitClosed = metadata.closed === true || results?.closed === true;
    const closed = explicitClosed || expired;
    const userVotes = Array.isArray(results?.userVotes) ? results.userVotes : [];
    const totalVotes = Number(results?.totalVotes || 0);

    const widget = document.createElement('div');
    widget.className = 'poll-widget' + (closed ? ' poll-closed' : '');
    widget.dataset.multiChoice = multiChoice ? 'true' : 'false';

    // Question
    const questionEl = document.createElement('div');
    questionEl.className = 'poll-question';
    questionEl.textContent = question;
    widget.appendChild(questionEl);

    // Options
    const optionsContainer = document.createElement('div');
    optionsContainer.className = 'poll-options';

    for (let i = 0; i < optionList.length; i++) {
      const optText = typeof optionList[i] === 'string' ? optionList[i] : (optionList[i]?.text || '');
      const optVotes = (typeof optionList[i] === 'object' && optionList[i] !== null)
        ? (optionList[i].votes || 0)
        : 0;
      const isVoted = userVotes.includes(i);
      const percentage = totalVotes > 0 ? Math.round((optVotes / totalVotes) * 100) : 0;

      const optionEl = document.createElement('button');
      optionEl.className = 'poll-option' + (isVoted ? ' voted' : '');
      optionEl.type = 'button';
      optionEl.dataset.optionIndex = String(i);
      optionEl.dataset.messageId = MessageRenderer._resolveMessageId(message);
      if (message?.roomId !== undefined && message?.roomId !== null) {
        optionEl.dataset.roomId = (message.roomId);
      }
      if (message?.roomId !== undefined && message?.roomId !== null) {
        optionEl.dataset.roomId = (message.roomId);
      }
      if (message?.threadId !== undefined && message?.threadId !== null) {
        optionEl.dataset.threadId = (message.threadId);
      }
      optionEl.setAttribute('aria-disabled', closed ? 'true' : 'false');
      optionEl.disabled = closed;

      // Checkbox/radio indicator
      const indicator = document.createElement('span');
      indicator.className = 'poll-option-indicator';
      indicator.textContent = multiChoice
        ? (isVoted ? '\u2611' : '\u2610')
        : (isVoted ? '\u25C9' : '\u25CB');

      const textSpan = document.createElement('span');
      textSpan.className = 'poll-option-text';
      textSpan.textContent = optText;

      const barWrap = document.createElement('div');
      barWrap.className = 'poll-option-bar-wrap';
      barWrap.style.flex = '1';
      barWrap.style.position = 'relative';
      barWrap.style.height = '4px';
      barWrap.style.background = 'var(--border-color)';

      const bar = document.createElement('div');
      bar.className = 'poll-option-bar';
      bar.style.width = percentage + '%';
      barWrap.appendChild(bar);

      const countSpan = document.createElement('span');
      countSpan.className = 'poll-option-count';
      countSpan.textContent = optVotes + ' (' + percentage + '%)';

      optionEl.appendChild(indicator);
      optionEl.appendChild(textSpan);
      optionEl.appendChild(barWrap);
      optionEl.appendChild(countSpan);

      if (!closed) {
        optionEl.style.cursor = 'pointer';
      }

      optionsContainer.appendChild(optionEl);
    }
    widget.appendChild(optionsContainer);

    // Footer: total votes + status
    const footer = document.createElement('div');
    footer.className = 'poll-footer';

    const votesLabel = document.createElement('span');
    votesLabel.textContent = totalVotes + ' vote' + (totalVotes !== 1 ? 's' : '');
    footer.appendChild(votesLabel);

    const statusLabel = document.createElement('span');
    if (explicitClosed) {
      statusLabel.textContent = 'Closed';
      statusLabel.className = 'poll-status-closed';
    } else if (expired) {
      statusLabel.textContent = 'Expired';
      statusLabel.className = 'poll-status-closed';
    } else if (expiresAt) {
      const expiryDate = new Date(expiresAt);
      const now = new Date();
      const diffMs = expiryDate - now;
      const diffHours = Math.floor(diffMs / 3600_000);
      const diffMins = Math.floor((diffMs % 3600_000) / 60_000);
      if (diffHours > 24) {
        const diffDays = Math.floor(diffHours / 24);
        statusLabel.textContent = diffDays + 'd remaining';
      } else if (diffHours > 0) {
        statusLabel.textContent = diffHours + 'h ' + diffMins + 'm remaining';
      } else {
        statusLabel.textContent = diffMins + 'm remaining';
      }
    }
    footer.appendChild(statusLabel);
    widget.appendChild(footer);

    return widget;
  }

  static _outboxRefusalText(code) {
    if (code === 'E2EE_DM_INVITATION_ENDED') return 'This invitation ended. Your message is saved on this device.';
    if (code === ROOM_CHAT_REFUSAL_CODES.reactionsDisabled) return 'Reactions are turned off in this room. Your change is saved on this device.';
    if (code === ROOM_CHAT_REFUSAL_CODES.editsDisabled) return 'Editing is turned off in this room. Your change is saved on this device.';
    if (code === ROOM_CHAT_REFUSAL_CODES.editWindowClosed) return 'This message can no longer be edited. Your change is saved on this device.';
    if (code === ROOM_MUTATION_NOT_AUTHOR_CODE) return 'Only the person who sent this message can edit it or add files to it. Your change is saved on this device.';
    if (code === MESSAGE_DELETE_PERMISSION_DENIED_CODE) return 'You don’t have permission to delete this message for everyone. Your change is saved on this device.';
    if (code === MESSAGE_EDIT_PERMISSION_DENIED_CODE) return 'You don’t have permission to edit messages here. Your change is saved on this device.';
    if (TERMINAL_MUTATION_REFUSAL_CODES.includes(code)) return 'This message is no longer available, so your change can’t be sent. Your change is saved on this device.';
    if (code === ATTACHMENT_UPLOAD_REFUSAL_CODES.disabled) return 'File uploads are turned off in this room. Your attachment is saved on this device.';
    if (code === ATTACHMENT_UPLOAD_REFUSAL_CODES.storageQuota) return 'This account or conversation has reached its upload quota. Your attachment is saved on this device. Ask an admin to raise the quota or free space.';
    if (code === ATTACHMENT_UPLOAD_REFUSAL_CODES.storageFull) return 'The server is out of upload space. Your attachment is saved on this device. Ask an admin to free space or raise the upload quota.';
    if (code === ATTACHMENT_UPLOAD_REFUSAL_CODES.tooLarge) return 'This file exceeds the server’s size limit. Your attachment is saved on this device. Choose a smaller file or ask an admin to raise the limit.';
    if (MEMBERSHIP_COMMIT_REFUSAL_CODES.includes(code)) {
      return 'You no longer have access to this conversation. Your message is saved on this device.';
    }
    return 'Could not send. Your message is saved on this device.';
  }

  static _renderSenderRemovedPlaceholder(wrapper, message, msgId) {
    wrapper.classList.add('unavailable-message');
    wrapper.dataset.unavailableMessage = message.e2ee.decryptionState;
    const content = document.createElement('div');
    content.className = 'message-content';
    const header = document.createElement('div');
    header.className = 'message-header';
    const time = document.createElement('span');
    time.className = 'message-time';
    time.textContent = MessageRenderer._formatTime(message.createdAt);
    header.appendChild(time);
    const text = document.createElement('div');
    text.className = 'message-text unavailable-message-placeholder';
    const label = document.createElement('span');
    label.textContent = 'Unavailable';
    text.appendChild(label);
    const info = document.createElement('button');
    info.type = 'button';
    info.className = 'unavailable-message-info';
    info.dataset.unavailableMessageInfo = message.e2ee.decryptionState;
    if (msgId) info.dataset.messageId = String(msgId);
    info.setAttribute('aria-haspopup', 'dialog');
    info.setAttribute('aria-label', 'Why is this message unavailable?');
    info.title = 'Why is this message unavailable?';
    info.textContent = 'Why?';
    text.appendChild(info);
    content.appendChild(header);
    content.appendChild(text);
    wrapper.appendChild(content);
  }

  static createMessageElement(message, onEdit) {
    const renderMarkdownToHtml = MessageRenderer._requireFunctionDependency('renderMarkdownToHtml');
    const getChatUI = MessageRenderer._requireFunctionDependency('getChatUI');

    const wrapper = document.createElement('div');
    const own = MessageRenderer._isOwn(message);
    // 'system' is RESERVED — it may only come from verified notice metadata,
    // never from a sender-controlled payload. Every other type ('poll', …) is
    // ordinary presentation and must be preserved.
    const declaredType = String(message?.type || 'text');
    const messageType = MessageRenderer._resolvePresentationType(message, declaredType);
    wrapper.className = `message-item${own ? ' own-message' : ''}${messageType === 'system' ? ' system-message' : ''}`;
    const msgId = MessageRenderer._resolveMessageId(message);
    if (msgId) wrapper.dataset.messageId = msgId;
    // Expose author identity on the element for grouping
    try {
      const uid = MessageRenderer._resolveAuthorId(message);
      const unverifiedSender = ['sender-removed', 'sender-mismatch'].includes(message?.e2ee?.decryptionState);
      if (uid && !unverifiedSender) wrapper.dataset.userId = String(uid);
    } catch (_) { /* noop */ }

    // Deleted-for-everyone tombstone: a placeholder row with no author,
    // content, attachments, reactions, or action affordances.
    if (message.deletedAt) {
      wrapper.classList.add('deleted-message');
      wrapper.dataset.deletedMessage = '1';
      const tombstoneContent = document.createElement('div');
      tombstoneContent.className = 'message-content';
      const tombstoneHeader = document.createElement('div');
      tombstoneHeader.className = 'message-header';
      const tombstoneTime = document.createElement('span');
      tombstoneTime.className = 'message-time';
      tombstoneTime.textContent = MessageRenderer._formatTime(message.createdAt);
      tombstoneHeader.appendChild(tombstoneTime);
      const tombstoneText = document.createElement('div');
      tombstoneText.className = 'message-text deleted-message-placeholder';
      tombstoneText.textContent = 'Message deleted';
      tombstoneContent.appendChild(tombstoneHeader);
      tombstoneContent.appendChild(tombstoneText);
      wrapper.appendChild(tombstoneContent);
      return wrapper;
    }

    if (message?.e2ee?.decryptionState === 'sender-removed' || message?.e2ee?.decryptionState === 'sender-mismatch') {
      MessageRenderer._renderSenderRemovedPlaceholder(wrapper, message, msgId);
      return wrapper;
    }

    const content = document.createElement('div');
    content.className = 'message-content';

    const header = document.createElement('div');
    header.className = 'message-header';
    const author = document.createElement('span');
    author.className = 'message-author';
    author.textContent = MessageRenderer._resolveAuthorDisplayName(message);
    const time = document.createElement('span');
    time.className = 'message-time';
    const ts = message.createdAt;
    time.textContent = MessageRenderer._formatTime(ts);
    header.appendChild(author);
    header.appendChild(time);

    const textEl = document.createElement('div');
    textEl.className = 'message-text';
    const text = MessageRenderer._resolveMessageText(message);
    if (messageType === 'system') {
      textEl.textContent = text;
    } else if (text.length > LONG_MESSAGE_PLAIN_TEXT_LENGTH) {
      textEl.textContent = text;
      textEl.classList.add('message-text-long');
    } else {
      textEl.innerHTML = renderMarkdownToHtml(text);
      try {
        MessageRenderer._transformInlineText(textEl, message, {
          replaceCustomEmoji: true,
          autoLink: true,
          highlightMentions: true
        });
      } catch (error) {
        console.error('[MessageRenderer] Inline text transform failed', error);
      }
    }
    // Link sanitization must run unconditionally: it is the only place hrefs
    // are sanitized and rel="noopener noreferrer" is applied, so a transform
    // failure above must never skip it.
    MessageRenderer.secureExternalLinks(textEl);

    content.appendChild(header);

    // Quote reply block (if this message is a reply)
    if (message.replyTo) {
      const quoteBlock = MessageRenderer._renderQuoteBlock(message.replyTo);
      if (quoteBlock) {
        content.appendChild(quoteBlock);
      }
    }

    // Poll messages get a special widget instead of normal text
    const msgType = messageType;
    if (msgType === 'poll') {
      const pollWidget = MessageRenderer._renderPollWidget(message);
      if (pollWidget) {
        content.appendChild(pollWidget);
      } else {
        content.appendChild(textEl);
      }
    } else {
      content.appendChild(textEl);
    }
    if (textEl.classList.contains('message-text-long')) {
      const toggle = document.createElement('button');
      toggle.className = 'message-long-toggle';
      toggle.type = 'button';
      const label = `Show full message (${text.length.toLocaleString('en-US')} characters)`;
      toggle.textContent = label;
      toggle.addEventListener('click', () => {
        const expanded = textEl.classList.toggle('expanded');
        toggle.textContent = expanded ? 'Show less' : label;
      });
      content.appendChild(toggle);
    }
    if (message?.e2ee?.decryptionState === 'set-aside') {
      const note = document.createElement('div');
      note.className = 'message-set-aside-note';
      note.textContent = "Part of this message couldn't be shown.";
      content.appendChild(note);
    }

    if (messageType === 'system') {
      MessageRenderer._renderIdentityRootVerification(content, message);
    }

    // Link previews are normalized onto the canonical linkPreviews array.
    const linkPreviews = Array.isArray(message.linkPreviews) ? message.linkPreviews : [];
    if (linkPreviews.length > 0) {
      linkPreviews.forEach((preview) => MessageRenderer._renderLinkPreview(content, preview));
    }

    // If message text is just URL(s) and we have link preview(s), collapse the raw text
    if (linkPreviews.length > 0 && MessageRenderer._isUrlOnlyText(text)) textEl.classList.add('url-only');

    // Attachments
    {
      const atts = Array.isArray(message.attachments) ? message.attachments : [];
      // Inline display image attachments if present
      const imgAtts = atts.filter((attachment) => attachment.mimeType?.startsWith('image/'));
      const otherAtts = atts.filter((attachment) => !attachment.mimeType?.startsWith('image/'));
      if (imgAtts.length > 0) {
        let cont = content.querySelector('.message-attachments');
        if (!cont) { cont = document.createElement('div'); cont.className = 'message-attachments'; content.appendChild(cont); }
        imgAtts.forEach((att) => {
          const url = MessageRenderer._getAuthenticatedAssetPath().normalizeFileDownloadAssetPath(att.downloadUrl || null) || '#';
          const filename = att.filename || 'image';
          if (url && url !== '#') {
            const wrap = document.createElement('div');
            wrap.className = 'image-attachment-wrap attachment-action-slot';
            wrap.dataset.attachmentUrl = url;
            const img = document.createElement('img');
            img.className = 'inline-image';
            img.alt = filename;
            MessageRenderer._prepareAttachmentImage(wrap, img);
            wrap.appendChild(img);
            MessageRenderer._scheduleAttachmentPreview(wrap, img, att, msgId, url);
            const dlBtn = document.createElement('button');
            dlBtn.className = 'image-download-btn';
            dlBtn.appendChild(MessageRenderer._createIconElement('fas fa-download'));
            dlBtn.title = `Download ${filename}`;
            MessageRenderer._listenAttachmentRow(wrap, dlBtn, 'click', (e) => {
              e.preventDefault();
              e.stopPropagation();
              void MessageRenderer._runAttachmentDownload(dlBtn, () => getChatUI().downloadAttachment(url, filename, att));
            });
            wrap.appendChild(dlBtn);
            MessageRenderer._restoreAttachmentNotices(wrap, msgId, url);
            cont.appendChild(wrap);
          }
        });
      }
      // Non-image attachments render as chips/cards with download button
      MessageRenderer._renderAttachments(content, otherAtts, msgId);

      if (atts.length > 0 && msgType === 'attachment') {
        textEl.classList.add('attachment-chip-text');
      }
    }

    MessageRenderer._renderMessageReactions(content, message, msgId);

    const acceptsReplyAndReaction = !message?.sendStatus && messageType !== 'system';
    if (acceptsReplyAndReaction) {
      const controls = document.createElement('div');
      controls.className = 'message-reaction-controls';
      const replyBtn = document.createElement('button');
      replyBtn.className = 'reply-btn';
      replyBtn.type = 'button';
      replyBtn.title = 'Reply';
      replyBtn.setAttribute('aria-label', 'Reply');
      replyBtn.innerHTML = MessageRenderer.MESSAGE_REPLY_ICON_SVG;
      replyBtn.dataset.messageId = msgId;
      controls.appendChild(replyBtn);
      const addBtn = document.createElement('button');
      addBtn.className = 'add-reaction-btn';
      addBtn.type = 'button';
      addBtn.title = 'Add reaction';
      addBtn.setAttribute('aria-label', 'Add reaction');
      addBtn.innerHTML = MessageRenderer.MESSAGE_REACTION_ICON_SVG;
      controls.appendChild(addBtn);
      const editableText = own && messageType === 'text' && message.message
        && message?.metadata?.type !== 'attachment' && message.e2ee?.decryptionState !== 'set-aside';
      if (editableText && onEdit) {
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.dataset.action = 'edit';
        edit.title = 'Edit message';
        edit.setAttribute('aria-label', 'Edit message');
        edit.innerHTML = '<svg class="pixel-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="m3 17 12-12 4 4L7 21H3zm14-14 2-2 4 4-2 2z"/></svg>';
        edit.addEventListener('click', () => onEdit(edit));
        controls.appendChild(edit);
      }
      header.appendChild(controls);
    }

    const avatar = document.createElement('div');
    avatar.className = 'message-avatar';
    const displayName = MessageRenderer._resolveAuthorDisplayName(message);
    const fallbackEl = document.createElement('span');
    fallbackEl.className = 'message-avatar-fallback';
    fallbackEl.textContent = displayName.charAt(0).toUpperCase();
    avatar.appendChild(fallbackEl);

    const avatarUrl = MessageRenderer._resolveAvatarUrl(message);
    if (avatarUrl) {
      const avatarImage = document.createElement('img');
      avatarImage.className = 'message-avatar-image';
      avatarImage.alt = `${displayName} avatar`;
      avatarImage.dataset.authSrc = avatarUrl;
      avatarImage.addEventListener('load', () => {
        fallbackEl.style.display = 'none';
      });
      avatarImage.addEventListener('error', () => {
        avatarImage.remove();
        fallbackEl.style.display = '';
      }, { once: true });
      avatar.appendChild(avatarImage);
    }
    wrapper.appendChild(avatar);
    wrapper.appendChild(content);

    // Optimistic send states for pending (not yet server-acked) messages.
    const sendStatus = String(message?.sendStatus || '');
    if (sendStatus === 'sending') {
      wrapper.classList.add('message-sending');
      const sendingIndicator = document.createElement('span');
      sendingIndicator.className = 'message-send-status message-send-status-sending';
      sendingIndicator.appendChild(MessageRenderer._createIconElement('far fa-clock'));
      sendingIndicator.title = 'Sending…';
      time.appendChild(sendingIndicator);
      if (message.outboxOperation === true) {
        content.appendChild(MessageRenderer._createSendWaitingRow(message));
      }
    } else if (sendStatus === 'failed' || sendStatus === 'indeterminate') {
      wrapper.classList.add('message-failed');
      const failureRow = document.createElement('div');
      failureRow.className = 'message-send-failure';
      if (message.outboxFailure) failureRow.dataset.outboxFailureCode = message.outboxFailure.code;
      const failureText = document.createElement('span');
      failureText.className = 'message-send-failure-text';
      failureText.textContent = message.outboxFailure?.kind === 'awaiting'
        ? 'Waiting for your friend to accept. Saved on this device.'
        : message.outboxFailure?.kind === 'unresolvable'
          ? 'This can no longer be sent. It may already have been delivered, so check the conversation before sending it again.'
        : ['refused', 'policy'].includes(message.outboxFailure?.kind)
          ? MessageRenderer._outboxRefusalText(message.outboxFailure.code)
          : message.outboxFailure?.code === ROOM_AUTHORITY_SEND_WAIT_CODE
            ? 'Waiting for this room’s encryption to update. Your message is saved and will send automatically.'
          : sendStatus === 'indeterminate'
            ? 'Delivery unconfirmed. Your message is saved. Retry to check delivery.'
            : 'Could not send. Your message is saved.';
      failureRow.appendChild(failureText);
      const retryBtn = document.createElement('button');
      retryBtn.className = 'message-send-retry-btn';
      retryBtn.type = 'button';
      retryBtn.textContent = 'Retry';
      retryBtn.dataset.pendingMessageAction = 'retry';
      retryBtn.dataset.clientEventId = String(message?.clientEventId || '');
      retryBtn.dataset.roomId = String(message?.roomId || '');
      if (message.outboxFailure?.kind !== 'unresolvable' && message.outboxFailure?.kind !== 'awaiting' && message.outboxFailure?.code !== 'E2EE_DM_INVITATION_ENDED' && !TERMINAL_MUTATION_REFUSAL_CODES.includes(message.outboxFailure?.code)) failureRow.appendChild(retryBtn);
      if (message.outboxDiscardable === true) {
        const discardBtn = document.createElement('button');
        discardBtn.className = 'message-send-discard-btn';
        discardBtn.type = 'button';
        discardBtn.textContent = 'Discard';
        discardBtn.dataset.pendingMessageAction = 'discard';
        discardBtn.dataset.clientEventId = String(message?.clientEventId || '');
        discardBtn.dataset.roomId = String(message?.roomId || '');
        failureRow.appendChild(discardBtn);
      }
      content.appendChild(failureRow);
    }

    MessageRenderer.hydrateCustomEmojiTokens(wrapper);
    return wrapper;
  }

  static _createSendWaitingRow(message) {
    const row = document.createElement('div');
    row.className = 'message-send-waiting';
    const createdAtMs = Date.parse(String(message?.createdAt || ''));
    const elapsedMs = Number.isFinite(createdAtMs) ? Date.now() - createdAtMs : 0;
    row.style.animationDelay = `${Math.max(0, SEND_WAITING_REVEAL_DELAY_MS - elapsedMs)}ms`;
    const text = document.createElement('span');
    text.className = 'message-send-waiting-text';
    text.textContent = 'Saved on this device. Waiting to send.';
    row.appendChild(text);
    const actions = message.outboxDiscardable === true ? ['retry', 'discard'] : ['retry'];
    for (const action of actions) {
      const button = document.createElement('button');
      button.className = action === 'retry' ? 'message-send-retry-btn' : 'message-send-discard-btn';
      button.type = 'button';
      button.textContent = action === 'retry' ? 'Retry' : 'Discard';
      button.dataset.pendingMessageAction = action;
      button.dataset.clientEventId = String(message?.clientEventId || '');
      button.dataset.roomId = String(message?.roomId || '');
      row.appendChild(button);
    }
    return row;
  }

  static createNewMessagesDivider() {
    const divider = document.createElement('div');
    divider.className = 'new-messages-divider';
    const line = document.createElement('span');
    line.className = 'new-messages-divider-line';
    const label = document.createElement('span');
    label.className = 'new-messages-divider-label';
    label.textContent = 'New Messages';
    divider.appendChild(line);
    divider.appendChild(label);
    divider.appendChild(line.cloneNode(true));
    return divider;
  }
}

MessageRenderer._customEmojiCatalog = new Map();
MessageRenderer._attachmentNotices = new Map();
MessageRenderer._dependencies = null;
MessageRenderer._autoLinkRegex = /(https?:\/\/[^\s<>"]+)/gi;
MessageRenderer._customEmojiTokenRegex = /:([a-z0-9_]{2,32}):/gi;
MessageRenderer._customEmojiTextTargetSelector = '.message-text, .quote-reply-text, .poll-question, .poll-option-text';
MessageRenderer._inlineSkipTags = new Set(['A', 'SCRIPT', 'STYLE', 'CODE', 'PRE']);
MessageRenderer._mentionRegex = /@([A-Za-z0-9_\-\.]+)/g;

MessageRenderer._attachmentAttempts = new Map();
MessageRenderer._attachmentRows = new WeakMap();
MessageRenderer._attachmentRowObserver = null;
MessageRenderer._attachmentRowDocument = null;
