import { createOwnerScope } from '../../shared/createOwnerScope.js';
import { registerMediaSinkTarget } from '../../../audio/MediaSinkRouter.js';
import { reportOwnerFailure } from '../../../mediasoup/voiceOwnerResults.js';

export class MediaPlaybackController {
  constructor({ logger } = {}) {
    this.logger = logger || console;
    this.activeBlobUrls = new Map();
    this._owner = createOwnerScope({ name: 'attachment-playback', onLateDisposal: event => {
      if (event.failure) reportOwnerFailure({ client: this.logger }, event.failure);
    } });
    this._elementOwners = new Map();
    this._retirements = new Set();
    this._observedElements = new Map();
    this._removalObserver = null;
    this._domReadyListenerBound = false;
    this._boundOnDomReady = () => {
      this._domReadyListenerBound = false;
      this._ensureRemovalObserver();
      this._checkObservedElements();
    };

    this.supportedMedia = {
      audio: new Set([
        'audio/mpeg',
        'audio/mp3',
        'audio/wav',
        'audio/ogg',
        'audio/webm',
        'audio/aac',
        'audio/mp4',
        'audio/x-m4a'
      ]),
      video: new Set([
        'video/mp4',
        'video/webm',
        'video/ogg',
        'video/quicktime'
      ])
    };
  }

  getSupportedCategory(mimeType = '') {
    const normalized = String(mimeType || '').toLowerCase();
    if (this.supportedMedia.audio.has(normalized)) return 'audio';
    if (this.supportedMedia.video.has(normalized)) return 'video';
    return null;
  }

  isSupportedMimeType(mimeType) {
    return this.getSupportedCategory(mimeType) !== null;
  }

  createMediaBlob(base64Data, mimeType) {
    try {
      if (!base64Data || typeof base64Data !== 'string') {
        throw new Error('Invalid media data');
      }

      if (!mimeType || typeof mimeType !== 'string') {
        throw new Error('Invalid MIME type');
      }

      const normalizedMime = mimeType.toLowerCase();
      if (!this.isSupportedMimeType(normalizedMime)) {
        throw new Error(`Unsupported media type: ${normalizedMime}`);
      }

      const sanitized = base64Data.replace(/\s/g, '');
      const base64Pattern = /^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
      if (!base64Pattern.test(sanitized)) {
        throw new Error('Media payload is not valid base64');
      }

      const byteString = atob(sanitized);
      const bytes = new Uint8Array(byteString.length);
      for (let i = 0; i < byteString.length; i += 1) {
        bytes[i] = byteString.charCodeAt(i);
      }

      return new Blob([bytes], { type: normalizedMime });
    } catch (error) {
      this.logger?.error?.('[MediaPlaybackController] Failed to create Blob from base64', error);
      throw error;
    }
  }

  generateBlobUrl(blob) {
    if (!(blob instanceof Blob)) {
      throw new Error('generateBlobUrl requires a Blob instance');
    }

    const url = URL.createObjectURL(blob);
    this.activeBlobUrls.set(url, {
      blob,
      elements: new Set()
    });

    return url;
  }

  createMediaElement(blobUrl, type = 'audio', options = {}) {
    if (!blobUrl || typeof blobUrl !== 'string') {
      throw new Error('createMediaElement requires a blob URL string');
    }

    const kind = type === 'video' ? 'video' : 'audio';
    const element = document.createElement(kind);
    const owner = this._owner.scope.child('attachment', { stop: () => {
      const failures = [];
      for (const stop of [() => element.pause(), () => element.removeAttribute('src'), () => element.load()]) {
        try { stop(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, 'Attachment media stop failed');
    } });
    owner.scope.bindMedia({ resource: element, logger: { client: this.logger }, report: failure => reportOwnerFailure({ client: this.logger }, failure) });
    registerMediaSinkTarget(element, owner.scope);
    this._elementOwners.set(element, owner);

    element.src = blobUrl;
    element.controls = options.controls !== false;
    element.preload = options.preload || 'metadata';
    element.crossOrigin = 'anonymous';
    element.referrerPolicy = 'no-referrer';
    element.dataset.blobUrl = blobUrl;

    if (kind === 'video') {
      element.playsInline = true;
      element.setAttribute('playsinline', 'playsinline');
      element.disablePictureInPicture = true;
      element.controlsList = 'nodownload';
      element.muted = options.muted === true;
      if (options.poster) {
        element.poster = options.poster;
      }
    } else {
      element.controlsList = 'nodownload';
    }

    if (options.loop) {
      element.loop = true;
    }
    if (options.autoplay) {
      element.autoplay = true;
      element.muted = true;
    }

    element.addEventListener('error', (evt) => {
      const mediaError = evt?.target?.error;
      this.logger?.warn?.('[MediaPlaybackController] Media element error', {
        code: mediaError?.code,
        message: mediaError?.message,
        src: blobUrl
      });
    });

    this._autoRevokeOnRemoval(element, blobUrl);

    return element;
  }

  _autoRevokeOnRemoval(element, blobUrl) {
    const entry = this.activeBlobUrls.get(blobUrl);
    if (entry) entry.elements.add(element);
    this._observedElements.set(element, blobUrl);

    if (document.body) {
      this._ensureRemovalObserver();
    } else if (!this._domReadyListenerBound) {
      document.addEventListener('DOMContentLoaded', this._boundOnDomReady, { once: true });
      this._domReadyListenerBound = true;
    }
  }

  _ensureRemovalObserver() {
    if (this._removalObserver || typeof MutationObserver === 'undefined' || !document.body) {
      return;
    }

    this._removalObserver = new MutationObserver(() => {
      this._checkObservedElements();
    });
    this._removalObserver.observe(document.body, { childList: true, subtree: true });
  }

  _checkObservedElements() {
    if (!document.body || this._observedElements.size === 0) {
      return;
    }

    Array.from(this._observedElements.entries()).forEach(([element, blobUrl]) => {
      if (!document.body.contains(element)) {
        this._retireElement(element);
        this.revokeUrl(blobUrl);
      }
    });
  }

  _teardownRemovalObserver() {
    if (this._observedElements.size === 0 && this._removalObserver) {
      this._removalObserver.disconnect();
      this._removalObserver = null;
    }
    if (this._observedElements.size === 0 && this._domReadyListenerBound) {
      document.removeEventListener('DOMContentLoaded', this._boundOnDomReady);
      this._domReadyListenerBound = false;
    }
  }

  _retireElement(element) {
    this._observedElements.delete(element);
    const owner = this._elementOwners.get(element);
    if (owner) {
      const retirement = owner.retire('attachment-url-revoked');
      this._retirements.add(retirement);
      retirement.then(outcome => {
        for (const failure of [...outcome.bodyFailures, ...outcome.disposerFailures]) reportOwnerFailure({ client: this.logger }, failure);
      });
      this._elementOwners.delete(element);
    }
    this._teardownRemovalObserver();
  }

  revokeUrl(blobUrl) {
    const entry = this.activeBlobUrls.get(blobUrl);
    if (!entry) return;

    entry.elements.forEach((element) => {
      this._observedElements.delete(element);
      this._retireElement(element);
    });
    this.activeBlobUrls.delete(blobUrl);
    this._teardownRemovalObserver();
    try {
      URL.revokeObjectURL(blobUrl);
    } catch (error) {
      this.logger?.warn?.('[MediaPlaybackController] Failed to revoke blob URL', { blobUrl, error });
    }
  }

  revokeAllUrls() {
    for (const element of this._elementOwners.keys()) this._retireElement(element);
    for (const url of this.activeBlobUrls.keys()) {
      this.revokeUrl(url);
    }
    return Promise.all(this._retirements);
  }

  getActiveUrlCount() {
    return this.activeBlobUrls.size;
  }
}
