export class ReactionsController {
  constructor(gateway, view, dependencies) {
    if (!dependencies || typeof dependencies !== 'object') {
      throw new Error('ReactionsController requires a dependencies object');
    }
    if (typeof dependencies.getChatUI !== 'function') {
      throw new Error('ReactionsController requires function dependency: getChatUI');
    }
    if (typeof dependencies.getAuthenticatedAssetPath !== 'function') {
      throw new Error('ReactionsController requires function dependency: getAuthenticatedAssetPath');
    }
    if (typeof dependencies.getAppLogger !== 'function') {
      throw new Error('ReactionsController requires function dependency: getAppLogger');
    }

    this.gateway = gateway;
    this.view = view;
    this.getChatUI = dependencies.getChatUI;
    this.getAuthenticatedAssetPath = dependencies.getAuthenticatedAssetPath;
    this.getAppLogger = dependencies.getAppLogger;
    this.getCurrentRoomId = typeof dependencies.getCurrentRoomId === 'function'
      ? dependencies.getCurrentRoomId
      : () => this.getChatUI()?.currentRoomId;
    this.documentObject = dependencies.documentObject || document;
    this.getMessageListElement = typeof dependencies.getMessageListElement === 'function'
      ? dependencies.getMessageListElement
      : () => this.documentObject.getElementById('messagesList');
    this.common = ['👍','👎','❤️','😂','😮','😢','😡','🎉','🔥','💯'];
    this.custom = [];
    this.maxCustomInPicker = 12;
    this._messageListEl = null;
    this._pickerEl = null;
    this._pickerOutsideBound = false;
    this._pickerAnchorEl = null;
    this._activePickerMessageId = null;
    this._activePickerRoomId = null;
    this._pickerReactionsKey = '';
    this._pickerGeneration = 0;
    this._pickerElementGeneration = 0;
    this._destroyed = false;
    this._contextGeneration = 0;
    this._reactionOperations = new Map();
    this._handleAggregatedReactionChips = dependencies.handleAggregatedReactionChips !== false;
    this._boundOnDocumentClick = (ev) => {
      if (!this._pickerEl || this._pickerEl.style.display === 'none') {
        return;
      }
      if (!this._pickerEl.contains(ev.target)) {
        this._hidePicker();
      }
    };
    this._boundOnMessageListClick = (event) => {
      this._handleMessageListClick(event).catch((error) => {
        this._reportReactionFailure('message list reaction action', error);
      });
    };
    this._bind();
  }

  _reportReactionFailure(operation, error) {
    const detail = {
      roomId: String(this._getCurrentRoomId() || ''),
      error: error?.message || String(error),
      code: error?.code || null
    };
    this.getAppLogger()?.client?.error?.(`[ReactionsController] ${operation} failed`, detail);
    const status = this.documentObject.getElementById('messageComposerStatus');
    if (status) {
      status.textContent = `Reaction failed: ${error?.message || String(error)}`;
      status.dataset.state = 'error';
    }
  }

  setCustomEmojiCatalog(emojis) {
    const normalized = [];
    const helper = this.getAuthenticatedAssetPath();
    if (Array.isArray(emojis)) {
      emojis.filter(emoji => emoji.retired === false).forEach((emoji) => {
        const shortcode = String(emoji?.shortcode || '').trim().toLowerCase();
        const contentUrl = helper.normalizeCustomEmojiAssetPath(emoji?.contentUrl);
        if (!/^[a-z0-9_]{2,32}$/.test(shortcode) || !contentUrl) {
          return;
        }
        normalized.push({
          shortcode,
          token: `:${shortcode}:`,
          contentUrl
        });
      });
    }
    this.custom = normalized.slice(0, this.maxCustomInPicker);
    this._pickerReactionsKey = '';
  }

  _getCurrentRoomId() {
    return (this.getCurrentRoomId() || '');
  }

  _getElementRoomId(element) {
    const roomElement = element?.closest?.('[data-room-id]');
    return (roomElement?.dataset?.roomId || '');
  }

  _bind() {
    const list = this.getMessageListElement();
    if (!list) return;
    list.addEventListener('click', this._boundOnMessageListClick, true);
    this._messageListEl = list;
  }

  async _handleMessageListClick(e) {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;

    const btn = target.closest('.add-reaction-btn');
    if (btn) {
      e.preventDefault();
      e.stopPropagation();
      const msgEl = btn.closest('[data-message-id]');
      if (!msgEl) return;
      await this._showPicker(msgEl.dataset.messageId, btn, this._getElementRoomId(msgEl));
      return;
    }

    // Toggle reaction on aggregated chip click
    const reactionChip = target.closest('.reaction.aggregated');
    if (reactionChip && this._handleAggregatedReactionChips) {
      await this._toggleReactionChip(reactionChip, e);
    }
  }

  async _toggleReactionChip(reactionChip, event = null) {
    event?.preventDefault?.();
    event?.stopPropagation?.();

      const msgEl = reactionChip.closest('[data-message-id]');
      if (!msgEl) return;
      const messageId = msgEl.dataset.messageId;
      const emoji = reactionChip.dataset.reaction;
      if (!emoji) return;
      const roomId = this._getElementRoomId(msgEl) || this._getCurrentRoomId();
      if (!roomId) {
        throw new Error('[ReactionsController] reaction toggle requires roomId');
      }
      const isReacted = reactionChip.classList.contains('user-reacted');
      await this._runReactionOperation({
        operation: isReacted ? 'remove' : 'add',
        roomId,
        messageId,
        reaction: emoji
      });
  }

  resetContext() {
    this._contextGeneration += 1;
    this._hidePicker();
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.resetContext();
    if (this._messageListEl) {
      this._messageListEl.removeEventListener('click', this._boundOnMessageListClick, true);
      this._messageListEl = null;
    }
    if (this._pickerOutsideBound) {
      this.documentObject.removeEventListener('click', this._boundOnDocumentClick);
      this._pickerOutsideBound = false;
    }
    this._pickerEl?.remove();
    this._pickerEl = null;
  }

  _buildReactions() {
    const reactions = [];
    const seen = new Set();
    this.common.forEach((emoji) => {
      if (!seen.has(emoji)) {
        seen.add(emoji);
        reactions.push({ token: emoji, custom: false });
      }
    });
    this.custom.forEach((entry) => {
      if (!seen.has(entry.token)) {
        seen.add(entry.token);
        reactions.push({ token: entry.token, custom: true, contentUrl: entry.contentUrl });
      }
    });
    return reactions;
  }

  _ensurePicker() {
    if (this._pickerEl?.isConnected) {
      return this._pickerEl;
    }

    const picker = this.documentObject.createElement('div');
    picker.className = 'reaction-picker';
    picker.style.display = 'none';
    const dismissPicker = () => {
      const request = {
        generation: this._pickerElementGeneration,
        roomId: this._activePickerRoomId,
        messageId: this._activePickerMessageId,
        anchorEl: this._pickerAnchorEl
      };
      this._rebindPickerAnchor(request);
      const current = this._isPickerRequestCurrent(request);
      this._hidePicker();
      if (!current) return null;
      request.anchorEl.focus();
      return request;
    };
    picker.addEventListener('keydown', event => {
      if (event.key === 'Escape' && this._pickerAnchorEl) {
        event.preventDefault();
        dismissPicker();
      }
    });

    picker.addEventListener('click', (e) => {
      const option = e.target.closest('.reaction-picker-emoji');
      if (!option) {
        return;
      }

      e.preventDefault();
      e.stopPropagation();

      try {
        const reactionToken = String(option.dataset.reactionToken || '').trim();
        const request = dismissPicker();
        if (!request) return;
        const { roomId, messageId } = request;
        if (!reactionToken || !messageId || !roomId) {
          throw new Error('[ReactionsController] picker add reaction requires roomId, messageId, and reaction');
        }

        void this._runReactionOperation({
          operation: 'add',
          roomId,
          messageId,
          reaction: reactionToken
        });
      } catch (error) {
        this._reportReactionFailure('add reaction', error);
      }
    });

    this.documentObject.body.appendChild(picker);
    this._pickerEl = picker;
    return picker;
  }

  _renderPickerOptions(reactions) {
    const picker = this._ensurePicker();
    const nextKey = reactions
      .map((reactionEntry) => `${reactionEntry.token}@${reactionEntry.contentUrl || ''}`)
      .join('|');

    if (this._pickerReactionsKey === nextKey && picker.childElementCount === reactions.length) {
      return picker;
    }

    picker.textContent = '';
    const fragment = this.documentObject.createDocumentFragment();
    reactions.forEach((reactionEntry) => {
      const button = this.documentObject.createElement('button');
      button.className = 'reaction-option reaction-picker-emoji';
      button.type = 'button';
      button.style.display = 'inline-flex';
      button.style.alignItems = 'center';
      button.style.justifyContent = 'center';
      button.title = reactionEntry.token;
      button.dataset.reactionToken = reactionEntry.token;

      if (reactionEntry.custom && reactionEntry.contentUrl) {
        const img = this.documentObject.createElement('img');
        img.className = 'inline-image custom-emoji';
        img.dataset.authSrc = reactionEntry.contentUrl;
        img.alt = reactionEntry.token;
        img.style.pointerEvents = 'none';
        button.appendChild(img);
      } else {
        button.textContent = reactionEntry.token;
      }

      fragment.appendChild(button);
    });

    picker.appendChild(fragment);
    this._pickerReactionsKey = nextKey;
    return picker;
  }

  _positionPicker(anchorEl) {
    const picker = this._ensurePicker();
    const rect = anchorEl.getBoundingClientRect();
    const viewport = this.documentObject.documentElement;
    const left = Math.min(rect.left, viewport.clientWidth - picker.offsetWidth - 8);
    const top = rect.bottom + 5 + picker.offsetHeight <= viewport.clientHeight
      ? rect.bottom + 5 : rect.top - picker.offsetHeight - 5;
    picker.style.left = `${Math.max(8, left)}px`;
    picker.style.top = `${Math.max(8, top)}px`;
  }

  _hidePicker() {
    this._pickerGeneration += 1;
    if (this._pickerEl) {
      this._pickerEl.style.display = 'none';
    }
    this._pickerAnchorEl = null;
    this._activePickerMessageId = null;
    this._activePickerRoomId = null;
    this._pickerElementGeneration = 0;
  }

  _isPickerRequestCurrent({ generation, roomId, messageId, anchorEl }) {
    return !this._destroyed
      && this._pickerGeneration === generation
      && this._getCurrentRoomId() === roomId
      && String(messageId || '').trim() !== ''
      && anchorEl?.isConnected === true;
  }

  _rebindPickerAnchor(request) {
    if (request.anchorEl?.isConnected === true) {
      return;
    }
    const list = this.getMessageListElement();
    if (!list) {
      return;
    }
    const messageEl = Array.from(list.querySelectorAll('[data-message-id]'))
      .find((candidate) => candidate.dataset.messageId === request.messageId);
    const replacement = messageEl?.querySelector('.add-reaction-btn') || null;
    if (replacement) {
      request.anchorEl = replacement;
    }
  }

  _clearPickerPresentation(generation) {
    if (this._pickerElementGeneration !== generation) {
      return;
    }
    if (this._pickerEl) {
      this._pickerEl.style.display = 'none';
    }
    this._pickerAnchorEl = null;
    this._activePickerMessageId = null;
    this._activePickerRoomId = null;
    this._pickerElementGeneration = 0;
  }

  _runReactionOperation({ operation, roomId, messageId, reaction }) {
    const normalizedOperation = String(operation || '').trim();
    const normalizedRoomId = (roomId || '');
    const normalizedMessageId = (messageId || '');
    const normalizedReaction = String(reaction || '').trim();
    if (!['add', 'remove'].includes(normalizedOperation)) {
      throw new Error('[ReactionsController] reaction operation must be add or remove');
    }
    if (!normalizedRoomId || !normalizedMessageId || !normalizedReaction) {
      throw new Error('[ReactionsController] reaction operation requires roomId, messageId, and reaction');
    }
    const contextGeneration = this._contextGeneration;
    const operationKey = JSON.stringify([
      contextGeneration,
      normalizedOperation,
      normalizedRoomId,
      normalizedMessageId,
      normalizedReaction
    ]);
    const existingOperation = this._reactionOperations.get(operationKey);
    if (existingOperation) {
      return existingOperation;
    }
    const gatewayMethod = normalizedOperation === 'add' ? 'addReaction' : 'removeReaction';
    const operationPromise = Promise.resolve()
      .then(async () => {
        if (this._destroyed || this._contextGeneration !== contextGeneration) {
          return false;
        }
        if (this._getCurrentRoomId() !== normalizedRoomId) {
          return false;
        }
        await this.gateway[gatewayMethod]({
          roomId: normalizedRoomId,
          messageId: normalizedMessageId,
          reaction: normalizedReaction
        });
        return true;
      })
      .catch((error) => {
        if (
          this._contextGeneration !== contextGeneration &&
          error?.code === 'E2EE_STALE_SESSION_OPERATION'
        ) {
          return false;
        }
        this._reportReactionFailure(`${normalizedOperation} reaction`, error);
        return false;
      })
      .finally(() => {
        if (this._reactionOperations.get(operationKey) === operationPromise) {
          this._reactionOperations.delete(operationKey);
        }
      });
    this._reactionOperations.set(operationKey, operationPromise);
    return operationPromise;
  }

  async _showPicker(messageId, anchorEl, roomId = '') {
    if (this._pickerEl?.style.display !== 'none' && this._pickerAnchorEl === anchorEl && this._activePickerMessageId === messageId) {
      this._hidePicker();
      return;
    }

    const normalizedMessageId = (messageId || '');
    const normalizedRoomId = (roomId) || this._getCurrentRoomId();
    const generation = ++this._pickerGeneration;
    const request = {
      generation,
      roomId: normalizedRoomId,
      messageId: normalizedMessageId,
      anchorEl
    };
    if (!this._isPickerRequestCurrent(request)) {
      return;
    }

    const chatUI = this.getChatUI();
    if (!chatUI || typeof chatUI !== 'object') {
      throw new Error('[ReactionsController] ChatUI dependency is required for custom emoji refresh');
    }
    this.setCustomEmojiCatalog(chatUI.customEmojiCatalog);
    const reactions = this._buildReactions();
    const picker = this._renderPickerOptions(reactions);

    this._pickerAnchorEl = request.anchorEl;
    this._activePickerMessageId = normalizedMessageId;
    this._activePickerRoomId = normalizedRoomId;
    this._pickerElementGeneration = generation;
    picker.style.display = 'none';

    if (typeof chatUI.loadAuthenticatedImagesWithin !== 'function') {
      throw new Error('[ReactionsController] ChatUI loadAuthenticatedImagesWithin is required');
    }
    try {
      await chatUI.loadAuthenticatedImagesWithin(picker);
    } catch (error) {
      this._clearPickerPresentation(generation);
      throw error;
    }
    this._rebindPickerAnchor(request);
    if (!this._isPickerRequestCurrent(request)) {
      this._clearPickerPresentation(generation);
      return;
    }
    this._pickerAnchorEl = request.anchorEl;
    picker.style.display = 'flex';
    this._positionPicker(request.anchorEl);
    picker.querySelector('button').focus();
    const refresh = async (force = false) => {
      const outcome = await chatUI.requestCustomEmojiCatalogRefresh({ force });
      if (!this._isPickerRequestCurrent(request) || this._pickerElementGeneration !== generation) return;
      if (outcome.disposition === 'applied') {
        this.setCustomEmojiCatalog(chatUI.customEmojiCatalog);
        const focusedToken = this.documentObject.activeElement?.dataset?.reactionToken;
        this._renderPickerOptions(this._buildReactions());
        if (focusedToken) {
          const buttons = Array.from(picker.querySelectorAll('.reaction-picker-emoji'));
          (buttons.find(button => button.dataset.reactionToken === focusedToken) ?? buttons[0]).focus();
        }
        this._positionPicker(request.anchorEl);
        await chatUI.loadAuthenticatedImagesWithin(picker);
      }
      if (outcome.disposition === 'failed' || chatUI.customEmojiCatalogStatus?.state === 'failed') {
        const status = this.documentObject.createElement('div');
        status.textContent = "Custom emoji couldn't load.";
        const retry = this.documentObject.createElement('button');
        retry.type = 'button';
        retry.textContent = 'Retry';
        retry.addEventListener('click', () => {
          status.remove();
          void refresh(true).catch(error => this._reportReactionFailure('picker', error));
        });
        status.appendChild(retry);
        picker.appendChild(status);
        this._positionPicker(request.anchorEl);
      }
    };
    void refresh().catch(error => this._reportReactionFailure('picker', error));


    if (!this._pickerOutsideBound) {
      this.documentObject.addEventListener('click', this._boundOnDocumentClick);
      this._pickerOutsideBound = true;
    }
  }
}
