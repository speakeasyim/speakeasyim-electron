import {
    assertFileWithinUploadLimit,
    requireCanonicalMaxFileSize
} from '../../shared/fileUploadBounds.js';
import { COMPOSER_FILE_TARGET_NOTICE, resolveComposerFileTarget } from './composerFileRouting.js';
import { workerLossLogLevel } from '../../shared/preconditionErrorCodes.js';

// FileUploadHandler.js
// Client-side file upload functionality with drag/drop, paste, and security validation

const DEFAULT_ATTACHMENT_MIME_TYPE = 'application/octet-stream';

function normalizeFileMimeType(file) {
    const mimeType = typeof file?.type === 'string' ? file.type.trim() : '';
    return mimeType || DEFAULT_ATTACHMENT_MIME_TYPE;
}

function isPreviewableImageFile(file) {
    return normalizeFileMimeType(file).startsWith('image/');
}

function createUploadAbortError(reason = 'File upload cancelled') {
    const error = reason instanceof Error ? reason : new Error(String(reason));
    if (!error.name || error.name === 'Error') {
        error.name = 'AbortError';
    }
    return error;
}

function throwIfUploadAborted(signal) {
    if (signal?.aborted) {
        throw createUploadAbortError(signal.reason);
    }
}

export class FileUploadHandler {
    constructor(webSocketChatClient, options = {}) {
        this.webSocketChatClient = webSocketChatClient;
        this.logger = options.logger || console;
        this.maxFileSize = null;
        if (options.maxFileSize !== undefined) {
            this.maxFileSize = requireCanonicalMaxFileSize(
                options.maxFileSize,
                'FileUploadHandler maxFileSize'
            );
        }
        this.pendingUploads = new Map();
        this._currentRoomId = null;
        this._contextGeneration = 0;
        this._uiInitialized = false;
        this._listenersInitialized = false;
        this._documentListenersInitialized = false;
        this._dragCounter = 0;
        this._lastProcessedFiles = null;
        this._lastProcessedFilesAt = 0;
        this._errorElement = null;
        this._errorAnimation = null;
        this._messageInput = null;
        this._messageInputContainer = null;
        this._messageInputWrapper = null;
        this.fileInput = null;
        this.dragOverlay = null;
        this.uploadProgressContainer = null;
        this.currentPreview = null;

        this._boundOnFileInputChange = (e) => {
            this.handleFiles(e.target.files);
            this.fileInput.value = '';
        };
        this._boundOnDocumentDragEnter = (e) => {
            e.preventDefault();
            this._dragCounter += 1;
            if (this.isDraggedFilesSupported(e) && resolveComposerFileTarget(document, e.target).kind === 'chat') {
                this.showDragOverlay();
            }
        };
        this._boundOnDocumentDragOver = (e) => {
            e.preventDefault();
            if (this.isDraggedFilesSupported(e) && resolveComposerFileTarget(document, e.target).kind === 'chat') {
                e.dataTransfer.dropEffect = 'copy';
            }
        };
        this._boundOnDocumentDragLeave = (e) => {
            e.preventDefault();
            this._dragCounter -= 1;
            if (this._dragCounter <= 0) {
                this.hideDragOverlay();
                this._dragCounter = 0;
            }
        };
        this._boundOnDocumentDrop = (e) => {
            e.preventDefault();
            this._dragCounter = 0;
            this.hideDragOverlay();
            if (!this.isDraggedFilesSupported(e) || e.dataTransfer.files.length === 0) {
                return;
            }
            const target = resolveComposerFileTarget(document, e.target);
            if (target.kind === 'chat') {
                this.handleFiles(e.dataTransfer.files);
                return;
            }
            if (target.kind === 'none') {
                this.showError(COMPOSER_FILE_TARGET_NOTICE);
            }
        };

        this.setupDocumentEventListeners();
        this.logger?.debug?.('FileUploadHandler initialized');
    }

    get currentRoomId() {
        return this._currentRoomId;
    }

    set currentRoomId(value) {
        this._currentRoomId = value ? String(value) : null;
        if (this._currentRoomId) {
            this._ensureUploadRuntime();
        }
    }

    setUploadContext(context = {}) {
        if (!context || typeof context !== 'object' || Array.isArray(context)) {
            throw new Error('FileUploadHandler upload context must be an object');
        }
        const roomId = (context.roomId ?? '');
        const maxFileSize = requireCanonicalMaxFileSize(
            context.maxFileSize,
            'FileUploadHandler upload context maxFileSize'
        );
        if (!roomId) {
            throw new Error('FileUploadHandler upload context requires roomId');
        }
        if (roomId !== this._currentRoomId || maxFileSize !== this.maxFileSize) {
            this._invalidateUploadContext('File upload context changed');
        }
        this.currentRoomId = roomId;
        this.maxFileSize = maxFileSize;
    }

    clearUploadContext() {
        this._invalidateUploadContext('File upload context cleared');
        this._currentRoomId = null;
        this.maxFileSize = null;
    }

    _invalidateUploadContext() {
        this._contextGeneration += 1;
        this.clearImagePreview();
    }

    _requireUploadContext() {
        const roomId = this._getActiveRoomId();
        if (!roomId) {
            throw new Error('Please select a room first');
        }
        const maxFileSize = Number(this.maxFileSize);
        if (!Number.isSafeInteger(maxFileSize) || maxFileSize <= 0) {
            throw new Error('File upload settings are not loaded for this room');
        }
        return {
            roomId,
            maxFileSize,
            generation: this._contextGeneration
        };
    }

    _ensureUploadRuntime() {
        this.initializeFileUploadUI();
        this.setupEventListeners();
    }

    _resolveComposerRefs() {
        if (!this._messageInput?.isConnected) {
            this._messageInput = document.querySelector('#messageEditor .overtype-input');
        }

        if (!this._messageInputContainer?.isConnected) {
            this._messageInputContainer = document.getElementById('messageInputContainer');
        }

        if (!this._messageInputWrapper?.isConnected) {
            this._messageInputWrapper = this._messageInputContainer?.querySelector('.message-input-wrapper') || null;
        }

        return {
            messageInput: this._messageInput,
            messageInputContainer: this._messageInputContainer,
            messageInputWrapper: this._messageInputWrapper
        };
    }

    _getActiveRoomId() {
        return this.currentRoomId;
    }

    _isContextCurrent(roomId, generation) {
        return this._currentRoomId === roomId && this._contextGeneration === generation;
    }

    _scheduleUploadCompletionRemoval(uploadId) {
        const upload = this.pendingUploads.get(uploadId);
        if (!upload?.element) return;

        if (upload.completionAnimation) {
            upload.completionAnimation.cancel();
            upload.completionAnimation = null;
        }

        if (typeof upload.element.animate !== 'function') {
            this.removeUploadProgress(uploadId);
            return;
        }

        upload.completionAnimation = upload.element.animate(
            [
                { opacity: 1, transform: 'translateY(0)' },
                { opacity: 1, transform: 'translateY(0)', offset: 0.8 },
                { opacity: 0, transform: 'translateY(8px)' }
            ],
            {
                duration: 2000,
                easing: 'ease',
                fill: 'forwards'
            }
        );

        upload.completionAnimation.onfinish = () => {
            const currentUpload = this.pendingUploads.get(uploadId);
            if (!currentUpload || currentUpload.completionAnimation !== upload.completionAnimation) {
                return;
            }
            this.removeUploadProgress(uploadId);
        };
    }

    _getOrCreateErrorElement() {
        if (this._errorElement?.isConnected) {
            return this._errorElement;
        }

        const errorElement = document.createElement('div');
        errorElement.className = 'file-upload-error';
        errorElement.addEventListener('click', () => {
            if (this._errorAnimation) {
                this._errorAnimation.cancel();
                this._errorAnimation = null;
            }
            errorElement.remove();
            if (this._errorElement === errorElement) {
                this._errorElement = null;
            }
        });

        document.body.appendChild(errorElement);
        this._errorElement = errorElement;
        return errorElement;
    }

    initializeFileUploadUI() {
        if (this._uiInitialized) {
            return;
        }

        // Create file input element
        this.fileInput = document.createElement('input');
        this.fileInput.type = 'file';
        this.fileInput.multiple = true;
        this.fileInput.style.display = 'none';
        document.body.appendChild(this.fileInput);

        // Create drag overlay
        this.dragOverlay = document.createElement('div');
        this.dragOverlay.className = 'file-drag-overlay';
        const dragLabel = document.createElement('div');
        dragLabel.textContent = 'Drop files here to upload';
        this.dragOverlay.appendChild(dragLabel);
        document.body.appendChild(this.dragOverlay);

        // Create upload progress container
        this.uploadProgressContainer = document.createElement('div');
        this.uploadProgressContainer.className = 'upload-progress-container';
        document.body.appendChild(this.uploadProgressContainer);
        this._uiInitialized = true;
    }

    setupDocumentEventListeners() {
        if (this._documentListenersInitialized) {
            return;
        }

        document.addEventListener('dragenter', this._boundOnDocumentDragEnter);
        document.addEventListener('dragover', this._boundOnDocumentDragOver);
        document.addEventListener('dragleave', this._boundOnDocumentDragLeave);
        document.addEventListener('drop', this._boundOnDocumentDrop);
        this._documentListenersInitialized = true;
    }

    setupEventListeners() {
        if (this._listenersInitialized) {
            return;
        }

        this.initializeFileUploadUI();

        this.fileInput.addEventListener('change', this._boundOnFileInputChange);
        this.setupDocumentEventListeners();
        this._listenersInitialized = true;

        // Note: Paste event handling is managed by the Client V2 runtime.
    }

    // Handle paste event delegated from global paste handler
    handlePasteEvent(e) {
        if (!e.clipboardData) return;

        // Check for files first (direct file paste)
        if (e.clipboardData.files.length > 0) {
            this.handleFiles(e.clipboardData.files);
            return;
        }

        // Check for clipboard items (screenshot paste, etc.)
        const items = e.clipboardData.items;
        const files = [];

        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.kind === 'file') {
                const file = item.getAsFile();
                if (file) {
                    files.push(file);
                }
            }
        }

        if (files.length > 0) {
            this.handleFiles(files);
        }
    }


    openFileDialog() {
        // Only allow file upload if we have an active room
        try {
            this._requireUploadContext();
        } catch (error) {
            this.showError(error.message);
            return;
        }

        this._ensureUploadRuntime();
        this.fileInput.click();
    }

    isDraggedFilesSupported(e) {
        return e.dataTransfer && e.dataTransfer.types.includes('Files');
    }

    showDragOverlay() {
        if (this.dragOverlay) {
            this.dragOverlay.style.display = 'flex';
        }
    }

    hideDragOverlay() {
        if (this.dragOverlay) {
            this.dragOverlay.style.display = 'none';
        }
    }

    async handleFiles(files) {
        if (!files || files.length === 0) {
            return;
        }

        const fileIdentifier = Array.from(files).map(f => `${f.name}-${f.size}-${f.lastModified}`).join('|');
        const now = Date.now();
        if (this._lastProcessedFiles === fileIdentifier && (now - this._lastProcessedFilesAt) < 1000) {
            this.logger?.debug?.('[FileUploadHandler] Skipping duplicate file processing');
            return;
        }
        this._lastProcessedFiles = fileIdentifier;
        this._lastProcessedFilesAt = now;

        let uploadContext;
        try {
            uploadContext = this._requireUploadContext();
        } catch (error) {
            this.showError(error.message);
            return;
        }
        const { roomId, maxFileSize, generation } = uploadContext;
        const validFiles = [];
        for (const file of Array.from(files)) {
            try {
                assertFileWithinUploadLimit({
                    file,
                    maxFileSize,
                    label: file?.name || 'File upload'
                });
                validFiles.push(file);
            } catch (error) {
                this.showError(error.code === 'FILE_UPLOAD_SIZE_EXCEEDED'
                    ? `${file.name}: File size exceeds ${Math.round(maxFileSize / 1024 / 1024)}MB limit`
                    : error.message);
            }
        }

        this.logger?.debug?.('[FileUploadHandler] Processing files with server-side type validation:', validFiles.length);
        for (const file of validFiles) {
            if (!this._isContextCurrent(roomId, generation)) {
                return;
            }
            if (isPreviewableImageFile(file)) {
                await this.showImagePreview(file, roomId, generation);
            } else {
                await this.uploadFile(file, roomId, generation);
            }
            if (!this._isContextCurrent(roomId, generation)) {
                return;
            }
        }
    }

    validateFile(file) {
        try {
            assertFileWithinUploadLimit({
                file,
                maxFileSize: this.maxFileSize,
                label: file?.name || 'File upload'
            });
            return { valid: true };
        } catch (error) {
            return {
                valid: false,
                error: error.code === 'FILE_UPLOAD_SIZE_EXCEEDED'
                    ? `File size exceeds ${Math.round(Number(this.maxFileSize) / 1024 / 1024)}MB limit`
                    : error.message
            };
        }
    }

    async uploadFile(file, roomId, generation = this._contextGeneration) {
        const uploadId = `upload_${Date.now()}_${crypto.randomUUID().replace(/-/g, '').slice(0, 9)}`;
        const operation = {
            id: uploadId,
            roomId,
            generation,
            state: 'preparing',
            abortController: new AbortController(),
            messageId: null,
            parentCompensated: false
        };
        this.createUploadProgress(uploadId, file.name, file.size, operation);

        try {
            this._assertOperationActive(operation);
            operation.state = 'transferring';
            this.updateUploadProgress(uploadId, 50, 'Uploading...');
            const result = await this.webSocketChatClient.uploadFileAttachment({
                roomId,
                messageId: operation.messageId,
                operationId: operation.id,
                filename: file.name,
                mimeType: normalizeFileMimeType(file),
                size: file.size,
                file,
                signal: operation.abortController.signal,
                onCommitStart: () => {
                    throwIfUploadAborted(operation.abortController.signal);
                    operation.state = 'committing';
                    this._setUploadCommittingState(operation);
                }
            });
            if (result?.outcome === 'refused') {
                operation.state = 'failed';
                this.showError(result.message);
                this.removeUploadProgress(uploadId);
                return false;
            }
            if (result?.status === 'queued') {
                operation.state = 'succeeded';
                this.removeUploadProgress(uploadId);
                return true;
            }
            if (!result?.success) {
                throw new Error(result?.error || 'Upload failed');
            }

            operation.state = 'succeeded';
            this.updateUploadProgress(uploadId, 100, 'Upload complete!');
            this._setUploadCancelDisabled(operation);
            this._scheduleUploadCompletionRemoval(uploadId);
            this.logger?.info?.('File uploaded successfully', { size: file.size });
            return true;
        } catch (error) {
            let terminalError = error;
            const cancelled = operation.abortController.signal.aborted && !(terminalError instanceof AggregateError);
            operation.state = cancelled ? 'cancelled' : 'failed';
            if (!cancelled && !error?.moderationHandled) {
                this.logger?.[workerLossLogLevel(terminalError)]?.('File upload error:', terminalError);
                this.showError(`Failed to upload ${file.name}: ${terminalError.message}`);
            }
            this.removeUploadProgress(uploadId);
            return false;
        }
    }

    _assertOperationActive(operation) {
        throwIfUploadAborted(operation.abortController.signal);
        if (operation.state !== 'committing' && !this._isContextCurrent(operation.roomId, operation.generation)) {
            throw createUploadAbortError('File upload context changed');
        }
    }



    createUploadProgress(uploadId, filename, size, operation) {
        this.initializeFileUploadUI();

        const progressElement = document.createElement('div');
        progressElement.setAttribute('data-upload-id', uploadId);
        progressElement.className = 'upload-progress-item';
        const uploadInfo = document.createElement('div');
        uploadInfo.className = 'upload-info';

        const uploadFilename = document.createElement('div');
        uploadFilename.className = 'upload-filename';
        uploadFilename.textContent = filename;

        const uploadFilesize = document.createElement('div');
        uploadFilesize.className = 'upload-filesize';
        uploadFilesize.textContent = this.formatFileSize(size);

        const progressBar = document.createElement('div');
        progressBar.className = 'upload-progress-bar';
        const progressFill = document.createElement('div');
        progressFill.className = 'upload-progress-fill';
        const statusElement = document.createElement('div');
        statusElement.className = 'upload-status';
        statusElement.textContent = 'Preparing upload...';

        const cancelButton = document.createElement('button');
        cancelButton.className = 'upload-cancel';
        cancelButton.type = 'button';
        cancelButton.textContent = '✕';
        cancelButton.setAttribute('aria-label', `Cancel upload of ${filename}`);
        cancelButton.addEventListener('click', () => {
            this.cancelUpload(uploadId);
        });

        uploadInfo.appendChild(uploadFilename);
        uploadInfo.appendChild(uploadFilesize);
        progressBar.appendChild(progressFill);
        progressElement.appendChild(uploadInfo);
        progressElement.appendChild(progressBar);
        progressElement.appendChild(statusElement);
        progressElement.appendChild(cancelButton);
        this.uploadProgressContainer.appendChild(progressElement);
        this.uploadProgressContainer.style.display = 'block';

        Object.assign(operation, {
            filename,
            size,
            element: progressElement,
            progressFill,
            statusElement,
            cancelButton
        });
        this.pendingUploads.set(uploadId, operation);
    }

    updateUploadProgress(uploadId, percentage, status) {
        const upload = this.pendingUploads.get(uploadId);
        if (!upload) return;

        if (upload.progressFill) {
            upload.progressFill.style.width = `${percentage}%`;
            upload.progressFill.classList.toggle('is-complete', percentage >= 100);
        }
        if (upload.statusElement) {
            upload.statusElement.textContent = status;
        }
    }

    removeUploadProgress(uploadId) {
        const upload = this.pendingUploads.get(uploadId);
        if (!upload) return;
        if (upload.completionAnimation) {
            upload.completionAnimation.cancel();
            upload.completionAnimation = null;
        }
        upload.element?.remove();
        this.pendingUploads.delete(uploadId);
        if (this.pendingUploads.size === 0 && this.uploadProgressContainer) {
            this.uploadProgressContainer.style.display = 'none';
        }
    }

    cancelUpload(uploadId) {
        const upload = this.pendingUploads.get(uploadId);
        if (!upload || upload.state === 'committing' || upload.state === 'succeeded' || upload.state === 'failed' || upload.state === 'cancelled') {
            return false;
        }
        upload.state = 'cancelling';
        upload.abortController.abort(createUploadAbortError());
        this._setUploadCancellationState(upload);
        return true;
    }

    _setUploadCancellationState(upload) {
        if (upload.statusElement) {
            upload.statusElement.textContent = 'Cancelling...';
        }
        this._setUploadCancelDisabled(upload);
    }

    _setUploadCommittingState(upload) {
        if (upload.statusElement) {
            upload.statusElement.textContent = 'Committing...';
        }
        this._setUploadCancelDisabled(upload);
    }

    _setUploadCancelDisabled(upload) {
        if (upload.cancelButton) {
            upload.cancelButton.disabled = true;
            upload.cancelButton.setAttribute('aria-disabled', 'true');
        }
    }

    formatFileSize(bytes) {
        if (bytes === 0) return '0 Bytes';
        const k = 1024;
        const sizes = ['Bytes', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }


    // Show image preview with confirmation dialog
    async showImagePreview(file, roomId, generation = this._contextGeneration) {
        try {
            const { messageInput } = this._resolveComposerRefs();
            if (!messageInput) {
                this.logger?.error?.('[FileUploadHandler] Message input not found');
                return await this.uploadFile(file, roomId, generation);
            }
            const imageData = {
                type: 'image',
                previewUrl: URL.createObjectURL(file),
                mimeType: normalizeFileMimeType(file),
                filename: file.name || 'pasted-image.png',
                size: file.size,
                file,
                roomId,
                generation
            };
            return await this.displayImagePreview(imageData);
        } catch (error) {
            this.logger?.error?.('[FileUploadHandler] Failed to process image for preview:', error);
            this.showError('Failed to process image');
            return false;
        }
    }

    // Display image preview in the message input area
    displayImagePreview(imageData) {
        const { messageInputContainer, messageInputWrapper } = this._resolveComposerRefs();
        if (!messageInputContainer || !messageInputWrapper) {
            URL.revokeObjectURL(imageData.previewUrl);
            throw new Error('[FileUploadHandler] Required preview elements are unavailable');
        }
        this.clearImagePreview();

        const previewContainer = document.createElement('div');
        previewContainer.className = 'image-preview-container';
        const imgPreview = document.createElement('img');
        imgPreview.src = imageData.previewUrl;
        imgPreview.alt = imageData.filename;
        const filenameInfo = document.createElement('div');
        filenameInfo.className = 'image-preview-info';
        filenameInfo.textContent = `${imageData.filename} (${this.formatFileSize(imageData.size)})`;
        const buttonContainer = document.createElement('div');
        buttonContainer.className = 'image-preview-actions';
        const sendButton = document.createElement('button');
        sendButton.textContent = 'Send Image';
        sendButton.className = 'image-preview-send';
        const cancelButton = document.createElement('button');
        cancelButton.textContent = 'Cancel';
        cancelButton.className = 'image-preview-cancel';

        buttonContainer.appendChild(sendButton);
        buttonContainer.appendChild(cancelButton);
        previewContainer.appendChild(imgPreview);
        previewContainer.appendChild(filenameInfo);
        previewContainer.appendChild(buttonContainer);
        messageInputContainer.insertBefore(previewContainer, messageInputWrapper);

        return new Promise((resolve) => {
            let settled = false;
            const settle = (result) => {
                if (settled) return;
                settled = true;
                resolve(result);
            };
            this.currentPreview = {
                element: previewContainer,
                previewUrl: imageData.previewUrl,
                generation: imageData.generation,
                settle
            };
            sendButton.onclick = async () => {
                sendButton.disabled = true;
                cancelButton.disabled = true;
                const result = await this.uploadFile(imageData.file, imageData.roomId, imageData.generation);
                if (result === false) {
                    sendButton.disabled = false;
                    cancelButton.disabled = false;
                    return;
                }
                settle(result);
                this.clearImagePreview({ settle: false });
            };
            cancelButton.onclick = () => {
                settle(false);
                this.clearImagePreview({ settle: false });
            };
            this.logger?.debug?.('[FileUploadHandler] Image preview displayed successfully');
        });
    }

    // Send image from preview

    // Clear image preview
    clearImagePreview({ settle = true } = {}) {
        const preview = this.currentPreview;
        if (!preview) return;
        this.currentPreview = null;
        if (settle) {
            preview.settle(false);
        }
        URL.revokeObjectURL(preview.previewUrl);
        preview.element.remove();
    }

    showError(message) {
        const errorElement = this._getOrCreateErrorElement();
        errorElement.textContent = message;
        errorElement.style.opacity = '1';
        errorElement.style.transform = 'translateY(0)';

        if (this._errorAnimation) {
            this._errorAnimation.cancel();
            this._errorAnimation = null;
        }

        if (typeof errorElement.animate === 'function') {
            this._errorAnimation = errorElement.animate(
                [
                    { opacity: 1, transform: 'translateY(0)' },
                    { opacity: 1, transform: 'translateY(0)', offset: 0.8 },
                    { opacity: 0, transform: 'translateY(-8px)' }
                ],
                {
                    duration: 5000,
                    easing: 'ease',
                    fill: 'forwards'
                }
            );
            this._errorAnimation.onfinish = () => {
                if (this._errorAnimation) {
                    this._errorAnimation = null;
                }
                if (errorElement.parentNode) {
                    errorElement.remove();
                }
                if (this._errorElement === errorElement) {
                    this._errorElement = null;
                }
            };
        }

        this.logger?.debug?.('File upload notice shown', message);
    }

    // Public API methods

    /**
     * Manually trigger file upload dialog
     */
    triggerUpload() {
        this.openFileDialog();
    }
}
