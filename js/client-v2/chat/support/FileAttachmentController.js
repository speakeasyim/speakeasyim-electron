export class FileAttachmentController {
  constructor(gateway, dependencies) {
    if (!dependencies || typeof dependencies !== 'object') {
      throw new Error('FileAttachmentController requires a dependencies object');
    }

    const requiredFunctions = [
      'getMediaPlaybackControllerClass',
      'getFileUploadHandlerClass',
      'getLogger'
    ];
    for (const dependencyName of requiredFunctions) {
      if (typeof dependencies[dependencyName] !== 'function') {
        throw new Error(`FileAttachmentController requires function dependency: ${dependencyName}`);
      }
    }

    this.gateway = gateway;
    this.getMediaPlaybackControllerClass = dependencies.getMediaPlaybackControllerClass;
    this.getFileUploadHandlerClass = dependencies.getFileUploadHandlerClass;
    this.getLogger = dependencies.getLogger;
    this.currentRoomId = null;
    this.uploadContext = null;
    this.mediaController = null;
    this._ensureMediaController();
    this._ensureHandler();
  }

  _createUploadClient() {
    return {
      uploadFileAttachment: async uploadData => {
        if (typeof this.gateway?.uploadFileAttachment !== 'function') {
          throw new Error('FileAttachmentController requires ChatGateway.uploadFileAttachment');
        }
        return await this.gateway.uploadFileAttachment(uploadData);
      }
    };
  }

  _ensureHandler() {
    if (!this.handler) {
      const FileUploadHandlerClass = this.getFileUploadHandlerClass();
      if (typeof FileUploadHandlerClass !== 'function') {
        throw new Error('FileAttachmentController dependency error: FileUploadHandler class is unavailable');
      }
      this.handler = new FileUploadHandlerClass(this._createUploadClient(), {
        logger: this.getLogger()
      });
    }
    // Keep the underlying client and room in sync
    this.handler.webSocketChatClient = this._createUploadClient();
    if (this.uploadContext) {
      if (typeof this.handler?.setUploadContext !== 'function') {
        throw new Error('FileAttachmentController requires FileUploadHandler.setUploadContext');
      }
      this.handler.setUploadContext(this.uploadContext);
    }
    if (this.mediaController) {
      this.handler.mediaPlaybackController = this.mediaController;
    }
  }

  _ensureMediaController() {
    const MediaPlaybackControllerClass = this.getMediaPlaybackControllerClass();
    if (typeof MediaPlaybackControllerClass !== 'function') {
      throw new Error('FileAttachmentController dependency error: MediaPlaybackController class is unavailable');
    }
    if (!this.mediaController) {
      this.mediaController = new MediaPlaybackControllerClass({ logger: this.getLogger() });
    }
    return this.mediaController;
  }

  _normalizeConversation(conversation) {
    if (!conversation || typeof conversation !== 'object' || Array.isArray(conversation)) {
      throw new Error('FileAttachmentController requires a canonical conversation DTO');
    }
    const roomId = (conversation.roomId ?? '');
    const maxFileSize = Number(conversation.maxFileSize);
    if (!roomId) {
      throw new Error('FileAttachmentController conversation DTO requires roomId');
    }
    if (!Number.isSafeInteger(maxFileSize) || maxFileSize <= 0) {
      throw new Error('FileAttachmentController conversation DTO requires positive integer maxFileSize');
    }
    return {
      roomId,
      maxFileSize
    };
  }

  setConversation(conversation) {
    this.uploadContext = this._normalizeConversation(conversation);
    this.currentRoomId = this.uploadContext.roomId;
    this._ensureHandler();
  }

  clearConversation() {
    this.uploadContext = null;
    this.currentRoomId = null;
    this._ensureHandler();
    if (typeof this.handler?.clearUploadContext !== 'function') {
      throw new Error('FileAttachmentController requires FileUploadHandler.clearUploadContext');
    }
    this.handler.clearUploadContext();
  }

  triggerUpload() {
    this._ensureHandler();
    if (typeof this.handler?.openFileDialog !== 'function') {
      throw new Error('FileAttachmentController requires FileUploadHandler.openFileDialog');
    }
    this.handler.openFileDialog();
  }

  handlePasteEvent(e) {
    this._ensureHandler();
    if (this.handler?.handlePasteEvent) this.handler.handlePasteEvent(e);
  }

  getMediaController() {
    return this.mediaController || this._ensureMediaController();
  }
}
