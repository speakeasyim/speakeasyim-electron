import { ChatEmbedUrlPolicy } from '../../../shared/chat/EmbedUrlPolicy.js';

if (!ChatEmbedUrlPolicy || typeof ChatEmbedUrlPolicy.normalizeAllowedEmbedUrl !== 'function') {
  throw new Error('ChatEmbedUrlPolicy is not available');
}

export class EmbedController {
  constructor(options = {}) {
    if (typeof options.getAuthenticatedAssetPath !== 'function') {
      throw new Error('EmbedController requires function option: getAuthenticatedAssetPath');
    }

    this.logger = options.logger || console;
    this.getAuthenticatedAssetPath = options.getAuthenticatedAssetPath;
    this.embeds = new Map(); // container -> metadata
    this.observer = null;
    this.activeLimit = Number.isSafeInteger(options.maxActiveIframes) && options.maxActiveIframes > 0
      ? options.maxActiveIframes
      : 6;
    this.preloadMarginPx = Number.isFinite(options.preloadMarginPx)
      ? Math.max(0, options.preloadMarginPx)
      : 0;
    this._pendingActivationContainers = new Set();
    this._activationFlushTimer = null;
    this._autoActivationDelayMs = Number.isFinite(options.autoActivationDelayMs)
      ? Math.max(0, options.autoActivationDelayMs)
      : 150;
    this._iframeLoadTimeoutMs = Number.isFinite(options.iframeLoadTimeoutMs)
      ? Math.max(1000, options.iframeLoadTimeoutMs)
      : 15000;
    this.clickToLoadEnabled = options.clickToLoadEnabled === true;
  }

  _ensureObserver() {
    if (this.observer) return;
    if (typeof IntersectionObserver === 'undefined') {
      throw new Error('EmbedController requires IntersectionObserver');
    }
    this.observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        const meta = this.embeds.get(entry.target);
        if (!meta) return;
        meta.visible = entry.isIntersecting;
        if (entry.isIntersecting && !this.clickToLoadEnabled && meta.state === 'placeholder') {
          this._queueActivation(entry.target, { immediate: false });
        }
      });
    }, {
      root: null,
      rootMargin: `${this._getPreloadMarginPx()}px 0px`,
      threshold: 0
    });
  }

  _ensureEmbedInfrastructure() {
    this._ensureObserver();
    if (!this._windowBlurHandler) {
      this._windowBlurHandler = () => {
        for (const meta of this.embeds.values()) {
          if (meta.iframe && document.activeElement === meta.iframe) meta.engaged = true;
        }
      };
      window.addEventListener('blur', this._windowBlurHandler);
    }
  }

  renderEmbed(container, embedData, preview = {}) {
    if (!container || !embedData) return;

    this._ensureEmbedInfrastructure();

    if (this.embeds.has(container)) {
      this.cleanupEmbed(container);
    }

    container.classList.add('chat-embed');
    container.replaceChildren();

    const metadata = {
      data: embedData,
      preview,
      container,
      state: 'placeholder',
      iframe: null,
      placeholder: null,
      visible: false,
      userRequestedActivation: false,
      engaged: false,
      deferred: false,
      activationReadyAt: 0,
      iframeLifecycleCleanup: null,
      iframeLoadTimer: null
    };

    const placeholder = this._createPlaceholder(embedData, preview);
    container.appendChild(placeholder);
    metadata.placeholder = placeholder;

    this.embeds.set(container, metadata);
    if (this.observer) {
      this.observer.observe(container);
    }
    this._wirePlaceholderActivation(container, placeholder);
    if (!this.clickToLoadEnabled) {
      this.activateVisibleEmbeds();
    }
  }

  activateVisibleEmbeds() {
    if (this.clickToLoadEnabled) {
      return;
    }
    for (const [container, meta] of this.embeds) {
      if (meta.state === 'placeholder' && (meta.visible || this._isContainerWithinPreloadRange(container))) {
        this._pendingActivationContainers.delete(container);
        meta.activationReadyAt = 0;
        this._activateEmbed(container);
      }
    }
  }

  cleanupEmbed(container) {
    const meta = this.embeds.get(container);
    if (!meta) return;
    if (this.observer) {
      try { this.observer.unobserve(container); } catch (_) {}
    }
    if (meta.iframe) {
        this._clearIframeLifecycle(meta);
        try {
          meta.iframe.remove();
        } catch (_) {}
    }
    try {
      meta.container.replaceChildren();
    } catch (_) {}
    meta.placeholder = null;
    this._pendingActivationContainers.delete(container);
    this.embeds.delete(container);
    this._resumeDeferredEmbeds();
  }

  cleanupAll() {
    try {
      for (const container of Array.from(this.embeds.keys())) {
        this.cleanupEmbed(container);
      }
    } finally {
      if (this.observer) {
        this.observer.disconnect();
      }
      if (this._windowBlurHandler) {
        window.removeEventListener('blur', this._windowBlurHandler);
        this._windowBlurHandler = null;
      }
      this.observer = null;
      this.embeds.clear();
      this._pendingActivationContainers.clear();
      if (this._activationFlushTimer) {
        clearTimeout(this._activationFlushTimer);
        this._activationFlushTimer = null;
      }
    }
  }

  setClickToLoadEnabled(enabled) {
    const nextEnabled = enabled === true;
    if (this.clickToLoadEnabled === nextEnabled) {
      return;
    }

    this.clickToLoadEnabled = nextEnabled;
    if (nextEnabled) {
      for (const meta of this.embeds.values()) {
        if (meta.state === 'loaded' || meta.state === 'loading') {
          this._downgradeEmbed(meta);
        }
        this._pendingActivationContainers.delete(meta.container);
        meta.userRequestedActivation = false;
        meta.engaged = false;
        this._setPlaceholderLabel(meta, 'Click to load');
      }
      return;
    }

    for (const [container, meta] of this.embeds) {
      if (meta.state === 'placeholder' && (meta.visible || this._isContainerWithinPreloadRange(container))) {
        this._queueActivation(container, { immediate: false });
      }
    }
  }

  _wirePlaceholderActivation(container, placeholder) {
    placeholder.addEventListener('click', () => {
      const meta = this.embeds.get(container);
      if (meta) {
        meta.userRequestedActivation = true;
        meta.engaged = true;
      }
      this._queueActivation(container, { immediate: true });
    });
  }

  _queueActivation(container, options = {}) {
    const meta = this.embeds.get(container);
    if (!meta || meta.state !== 'placeholder') {
      return;
    }

    const alreadyPending = this._pendingActivationContainers.has(container);
    this._pendingActivationContainers.add(container);
    this._setPlaceholderLabel(meta, 'Loading');
    if (options.immediate === true || !alreadyPending) {
      meta.activationReadyAt = options.immediate === true ? 0 : Date.now() + this._autoActivationDelayMs;
    }
    if (options.immediate === true) {
      this._flushPendingActivations();
      return;
    }
    this._scheduleActivationFlush({ reset: true });
  }

  _scheduleActivationFlush(options = {}) {
    if (this._activationFlushTimer && options.reset === true) {
      clearTimeout(this._activationFlushTimer);
      this._activationFlushTimer = null;
    }
    if (this._activationFlushTimer || this._pendingActivationContainers.size === 0) {
      return;
    }

    const delayMs = Number.isFinite(options.delayMs)
      ? Math.max(0, options.delayMs)
      : this._autoActivationDelayMs;
    this._activationFlushTimer = setTimeout(() => {
      this._activationFlushTimer = null;
      this._flushPendingActivations();
    }, delayMs);
  }

  _flushPendingActivations() {
    if (this._activationFlushTimer) {
      clearTimeout(this._activationFlushTimer);
      this._activationFlushTimer = null;
    }

    const now = Date.now();
    let nextDelayMs = null;
    for (const container of Array.from(this._pendingActivationContainers)) {
      const meta = this.embeds.get(container);
      if (!meta || meta.state !== 'placeholder' || !container.isConnected) {
        this._pendingActivationContainers.delete(container);
        if (meta) this._setPlaceholderLabel(meta, 'Click to load');
        continue;
      }
      if (
        !this.clickToLoadEnabled &&
        !meta.userRequestedActivation &&
        meta.activationReadyAt !== 0 &&
        !this._isContainerWithinPreloadRange(container)
      ) {
        meta.visible = false;
        this._pendingActivationContainers.delete(container);
        if (meta) this._setPlaceholderLabel(meta, 'Click to load');
        continue;
      }
      if (!this.clickToLoadEnabled && !meta.userRequestedActivation && meta.activationReadyAt > now) {
        const delayMs = meta.activationReadyAt - now;
        nextDelayMs = nextDelayMs === null ? delayMs : Math.min(nextDelayMs, delayMs);
        continue;
      }
      if (this.clickToLoadEnabled && !meta.userRequestedActivation) {
        this._pendingActivationContainers.delete(container);
        if (meta) this._setPlaceholderLabel(meta, 'Click to load');
        continue;
      }
      this._pendingActivationContainers.delete(container);
      this._activateEmbed(container);
    }
    if (nextDelayMs !== null) {
      this._scheduleActivationFlush({ delayMs: nextDelayMs });
    }
  }

  _getPreloadMarginPx() {
    const viewportHeight = window.innerHeight || document.documentElement?.clientHeight || 0;  
    return Math.max(this.preloadMarginPx, viewportHeight);
  }

  _isContainerWithinPreloadRange(container) {
    if (!container?.isConnected || typeof container.getBoundingClientRect !== 'function') {
      return false;
    }
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return false;
    }
    const viewportWidth = window.innerWidth || document.documentElement?.clientWidth || 0;  
    const viewportHeight = window.innerHeight || document.documentElement?.clientHeight || 0;  
    if (viewportWidth <= 0 || viewportHeight <= 0) {
      return false;
    }
    const preloadMarginPx = this._getPreloadMarginPx();
    return (
      rect.right >= 0 &&
      rect.left <= viewportWidth &&
      rect.bottom >= -preloadMarginPx &&
      rect.top <= viewportHeight + preloadMarginPx
    );
  }

  _activateEmbed(container) {
    const meta = this.embeds.get(container);
    if (!meta || meta.state === 'loaded' || meta.state === 'loading') return;

    if (!this._reserveActiveSlot(meta)) {
      meta.deferred = true;
      this._pendingActivationContainers.delete(container);
      this._setPlaceholderLabel(meta, 'Click to load');
      return;
    }
    meta.deferred = false;

    const iframe = this._createIframe(meta.data);
    if (!iframe) {
      this.logger?.warn?.('[EmbedController] Failed to create iframe for embed', meta.data);
      this._showEmbedError(container, meta.data);
      return;
    }

    const onLoad = () => {
      if (this.embeds.get(container) !== meta || meta.iframe !== iframe) {
        return;
      }
      this._clearIframeLifecycle(meta);
      meta.state = 'loaded';
      this._enforceActiveLimit();
    };
    const onFailure = () => {
      if (this.embeds.get(container) !== meta || meta.iframe !== iframe) {
        return;
      }
      this._clearIframeLifecycle(meta);
      try { iframe.remove(); } catch (_) {}
      meta.iframe = null;
      this._showEmbedError(container, meta.data);
    };
    iframe.addEventListener('load', onLoad, { once: true });
    iframe.addEventListener('error', onFailure, { once: true });
    meta.iframeLifecycleCleanup = () => {
      iframe.removeEventListener('load', onLoad);
      iframe.removeEventListener('error', onFailure);
    };
    meta.iframeLoadTimer = setTimeout(onFailure, this._iframeLoadTimeoutMs);

    container.replaceChildren();
    container.appendChild(iframe);
    meta.iframe = iframe;
    meta.placeholder = null;
    meta.state = 'loading';
    meta.userRequestedActivation = false;
    this._enforceActiveLimit();
  }

  _showEmbedError(container, embedData) {
    const meta = this.embeds.get(container);
    this._clearIframeLifecycle(meta);
    container.replaceChildren();
    const errorDiv = document.createElement('div');
    errorDiv.className = 'chat-embed-error';
    errorDiv.textContent = 'Failed to load embed';
    const retryBtn = document.createElement('button');
    retryBtn.className = 'chat-embed-retry-btn';
    retryBtn.textContent = 'Retry';
    retryBtn.addEventListener('click', () => {
      if (meta) {
        meta.state = 'placeholder';
        meta.iframe = null;
        meta.engaged = true;
        meta.userRequestedActivation = true;
      }
      this._activateEmbed(container);
    });
    errorDiv.appendChild(retryBtn);
    container.appendChild(errorDiv);
    if (meta) meta.state = 'error';
    this._resumeDeferredEmbeds();
  }

  _downgradeEmbed(meta) {
    if (!meta?.container) {
      return;
    }
    if (meta.iframe) {
      this._clearIframeLifecycle(meta);
      try {
        meta.iframe.remove();
      } catch (_) {}
    }

    const placeholder = this._createPlaceholder(meta.data, meta.preview);
    this._wirePlaceholderActivation(meta.container, placeholder);
    meta.container.replaceChildren(placeholder);
    meta.placeholder = placeholder;
    meta.iframe = null;
    meta.state = 'placeholder';
    this._pendingActivationContainers.delete(meta.container);
    if (this.clickToLoadEnabled) meta.engaged = false;
    this._resumeDeferredEmbeds();
  }

  _activeEmbeds() {
    return Array.from(this.embeds.values()).filter(meta => meta.state === 'loaded' || meta.state === 'loading');
  }

  _enforceActiveLimit() {
    const active = this._activeEmbeds();
    const candidates = active.filter(meta => !meta.engaged).sort((a, b) => Number(a.visible) - Number(b.visible));
    let count = active.length;
    for (const meta of candidates) {
      if (count <= this.activeLimit) break;
      this._downgradeEmbed(meta);
      count -= 1;
    }
  }

  _reserveActiveSlot(nextMeta) {
    const active = this._activeEmbeds().filter(meta => meta !== nextMeta);
    if (active.length < this.activeLimit) return true;
    const candidates = active.filter(meta => !meta.engaged && (nextMeta.userRequestedActivation || !meta.visible))
      .sort((a, b) => Number(a.visible) - Number(b.visible));
    let count = active.length;
    for (const meta of candidates) {
      if (count < this.activeLimit) break;
      this._downgradeEmbed(meta);
      count -= 1;
    }
    return count < this.activeLimit || nextMeta.userRequestedActivation;
  }

  _resumeDeferredEmbeds() {
    if (this.clickToLoadEnabled || this._activeEmbeds().length >= this.activeLimit) return;
    for (const [container, meta] of this.embeds) {
      if (meta.deferred && meta.state === 'placeholder' && this._isContainerWithinPreloadRange(container)) {
        meta.deferred = false;
        this._queueActivation(container);
      }
    }
  }

  _setPlaceholderLabel(meta, text) {
    const label = meta.placeholder?.querySelector('.chat-embed-button');
    if (label) label.textContent = text;
  }

  _clearIframeLifecycle(meta) {
    if (!meta) {
      return;
    }
    if (meta.iframeLoadTimer) {
      clearTimeout(meta.iframeLoadTimer);
      meta.iframeLoadTimer = null;
    }
    if (typeof meta.iframeLifecycleCleanup === 'function') {
      meta.iframeLifecycleCleanup();
      meta.iframeLifecycleCleanup = null;
    }
  }

  _resolveLinkPreviewAssetPath(value) {
    const helper = this.getAuthenticatedAssetPath();
    if (!helper || typeof helper.normalizeLinkPreviewAssetPath !== 'function') {
      return null;
    }

    return helper.normalizeLinkPreviewAssetPath(value) || null;
  }

  _createPlaceholder(embedData, preview) {
    const placeholder = document.createElement('div');
    placeholder.className = 'chat-embed-placeholder';
    placeholder.style.aspectRatio = '16 / 9';
    placeholder.style.width = '100%';

    const thumbnailPath = this._resolveLinkPreviewAssetPath(embedData.thumbnail || preview.image);
    if (thumbnailPath) {
      const thumbnail = document.createElement('img');
      thumbnail.className = 'chat-embed-thumb';
      thumbnail.alt = '';
      thumbnail.loading = 'eager';
      thumbnail.decoding = 'async';
      if ('fetchPriority' in thumbnail) {
        thumbnail.fetchPriority = 'high';
      }
      thumbnail.dataset.authSrc = thumbnailPath;
      placeholder.appendChild(thumbnail);
    } else {
      const stub = document.createElement('div');
      stub.className = 'chat-embed-thumb stub';
      stub.textContent = (embedData.provider || 'Embed').toUpperCase();
      placeholder.appendChild(stub);
    }

    const overlay = document.createElement('div');
    overlay.className = 'chat-embed-overlay';

    const action = document.createElement('div');
    action.className = 'chat-embed-action';

    const provider = document.createElement('span');
    provider.className = 'chat-embed-provider';
    provider.textContent = (embedData.provider || '').toUpperCase();
    action.appendChild(provider);

    const buttonLabel = document.createElement('span');
    buttonLabel.className = 'chat-embed-button';
    buttonLabel.textContent = 'Click to load';
    action.appendChild(buttonLabel);

    overlay.appendChild(action);
    placeholder.appendChild(overlay);

    return placeholder;
  }

  _createProviderEmbedUrl(rawEmbedUrl) {
    const normalizedEmbedUrl = ChatEmbedUrlPolicy.normalizeAllowedEmbedUrl(rawEmbedUrl);
    if (!normalizedEmbedUrl) {
      return null;
    }

    const parsedEmbedUrl = new URL(normalizedEmbedUrl);
    [
      'autoplay',
      'auto_play',
      'background',
      'mute',
      'muted'
    ].forEach((paramName) => parsedEmbedUrl.searchParams.delete(paramName));
    return parsedEmbedUrl.toString();
  }

  _createIframe(embedData) {
    try {
      const embedUrl = this._createProviderEmbedUrl(embedData.embedUrl);
      if (!embedUrl) {
        this.logger?.warn?.('[EmbedController] Embed URL does not match the exact HTTPS allowlist', embedData);
        return null;
      }

      this.logger?.debug?.('[EmbedController] Loading direct provider embed:', embedData.provider);

      const iframe = document.createElement('iframe');
      iframe.className = 'media-embed-frame';
      iframe.src = embedUrl;
      iframe.title = embedData.title || `${embedData.provider || 'Embedded'} media`;
      iframe.setAttribute('frameborder', '0');
      iframe.referrerPolicy = 'no-referrer';

      const allowList = [
        'accelerometer',
        'autoplay',
        'clipboard-write',
        'encrypted-media',
        'gyroscope',
        'fullscreen',
        'picture-in-picture'
      ];
      iframe.setAttribute('allow', allowList.join('; '));

      // Responsive sizing: CSS sets width:100%, use aspect-ratio from embed data
      const w = parseInt(embedData.width, 10);
      const h = parseInt(embedData.height, 10);
      if (w > 0 && h > 0) {
        iframe.style.aspectRatio = `${w} / ${h}`;
      } else {
        iframe.style.aspectRatio = '16 / 9';
      }

      return iframe;
    } catch (error) {
      this.logger?.warn?.('[EmbedController] Failed to create iframe element', error);
      return null;
    }
  }

  destroy() {
    this.cleanupAll();
  }
}
