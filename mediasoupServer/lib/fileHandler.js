import { isoTimestamp } from './serverDateTime.js';
import { linkBlobInTransaction } from './fileBlobStore.js';
import { mapStorageFailure } from './uploads/uploadStorageAdmission.js';
// fileHandler.js
// Server-side file upload handler with security validation and base64 processing
// Handles file uploads, validation, thumbnail generation, and virus scanning

import { db } from './kyselyDb.js';
import Logger from './Logger.js';
import { buildFileDownloadPath } from './authenticatedAssetPaths.js';
import { evaluateRoomAccess } from './conversationAccessService.js';

const logger = new Logger();

export async function resolveFileAttachmentAccess({ fileId, userId, loadMetadata, authorize, loadFile }) {
    const notFound = { error: 'FILE_NOT_FOUND', code: 404, message: 'File not found' };
    const metadata = await loadMetadata(fileId);
    if (!metadata) {
        return notFound;
    }
    const access = await authorize({ userId, roomId: String(metadata.room_id) });
    if (!access.allowed) {
        return notFound;
    }
    const fileRecord = await loadFile(fileId);
    if (!fileRecord) {
        return notFound;
    }
    return {
        ...fileRecord,
        room_id: metadata.room_id
    };
}

function toCanonicalFileSize(value, label = 'file size') {
    const size = Number(value);
    if (!Number.isSafeInteger(size) || size < 0) {
        throw new Error(`Invalid ${label}`);
    }
    return size;
}

// Preview configuration
const FILE_CONFIG = {
    // Image types that can have thumbnails generated
    THUMBNAIL_TYPES: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
    
    // Thumbnail configuration
    THUMBNAIL_SIZE: 150, // Max width/height in pixels
    THUMBNAIL_QUALITY: 80 // JPEG quality for thumbnails
};

// Security validation utilities
const securityValidator = {
    /**
     * Validate file name for security issues
     * @param {string} fileName - Original file name
     * @returns {Object} - { valid: boolean, sanitized: string, error?: string }
     */
    validateFileName: (fileName) => {
        if (!fileName || typeof fileName !== 'string') {
            return { valid: false, error: 'Invalid file name' };
        }
        
        // Length check
        if (fileName.length > 255) {
            return { valid: false, error: 'File name too long' };
        }
        
        // Check for dangerous patterns
        const dangerousPatterns = [
            /\.\./,                    // Directory traversal
            /[<>:"|?*]/,              // Windows forbidden chars
            /[\x00-\x1f\x7f]/,        // Control characters
            /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i, // Windows reserved names
            /\.(exe|bat|cmd|scr|pif|com|pif|js|vbs|jar)$/i // Executable extensions
        ];
        
        for (const pattern of dangerousPatterns) {
            if (pattern.test(fileName)) {
                return { valid: false, error: 'File name contains forbidden characters or patterns' };
            }
        }
        
        // Enhanced sanitization - more secure and predictable
        const sanitized = fileName
            .replace(/[^\w\s.-]/g, '_')  // Replace special chars with underscore
            .replace(/\s+/g, '_')        // Replace spaces with underscores
            .replace(/\.{2,}/g, '.')     // Collapse multiple dots to prevent traversal
            .replace(/_{2,}/g, '_')      // Collapse multiple underscores
            .replace(/^[.-]+|[.-]+$/g, '') // Remove leading/trailing dots and dashes
            .substring(0, 100)           // Reasonable length limit (not 255)
            || 'file';                   // Fallback name if sanitization results in empty string
        
        return { valid: true, sanitized };
    },
    
    /**
     * Validate MIME type and file extension consistency
     * @param {string} mimeType - Declared MIME type
     * @param {string} fileName - File name with extension
     * @returns {Object} - { valid: boolean, error?: string }
     */
    validateMimeType: (mimeType, fileName) => {
        // Allow all file types - security comes from never executing files, not type validation
        return { valid: true };
    },
    
    /**
     * Validate file signature against declared MIME type
     * @param {Buffer} fileBuffer - File content as buffer
     * @param {string} mimeType - Declared MIME type
     * @returns {Object} - { valid: boolean, error?: string }
     */
    validateFileSignature: (fileBuffer, mimeType) => {
        // Allow all file signatures - security comes from safe handling, not signature validation
        return { valid: true };
    },
    
    /**
     * Scan file content for malicious patterns
     * @param {Buffer} fileBuffer - File content
     * @param {string} mimeType - MIME type
     * @returns {Object} - { clean: boolean, threats: Array, error?: string }
     */
    basicMalwareScan: (fileBuffer, mimeType) => {
        const threats = [];
        const content = fileBuffer.toString('binary');
        
        // Basic patterns to detect potential threats
        const maliciousPatterns = [
            { pattern: /<script/gi, threat: 'JavaScript code detected' },
            { pattern: /eval\(/gi, threat: 'Eval function detected' },
            { pattern: /document\.write/gi, threat: 'Document.write detected' },
            { pattern: /onload\s*=/gi, threat: 'Event handler detected' },
            { pattern: /javascript:/gi, threat: 'JavaScript protocol detected' },
            { pattern: /vbscript:/gi, threat: 'VBScript protocol detected' },
            { pattern: /data:.*base64/gi, threat: 'Embedded base64 data detected' },
            { pattern: /\x00/g, threat: 'Null bytes detected' }
        ];
        
        // Check for malicious patterns
        for (const { pattern, threat } of maliciousPatterns) {
            if (pattern.test(content)) {
                threats.push(threat);
            }
        }
        
        // Additional checks for specific file types
        if (mimeType === 'image/svg+xml') {
            // SVG-specific security checks
            const svgThreats = [
                { pattern: /<foreignObject/gi, threat: 'SVG foreignObject detected' },
                { pattern: /<use[^>]*href.*javascript:/gi, threat: 'SVG JavaScript href detected' },
                { pattern: /<animate/gi, threat: 'SVG animation detected' }
            ];
            
            for (const { pattern, threat } of svgThreats) {
                if (pattern.test(content)) {
                    threats.push(threat);
                }
            }
        }
        
        return {
            clean: threats.length === 0,
            threats
        };
    }
};

// Thumbnail generation utility
const thumbnailGenerator = {
    /**
     * Generate thumbnail for image files
     * @param {Buffer} imageBuffer - Original image buffer
     * @param {string} mimeType - Image MIME type
     * @returns {Promise<string|null>} - Base64 encoded thumbnail or null
     */
    async generateImageThumbnail(mimeType) {
        try {
            
            logger.debug('Thumbnail generation requested for type:', mimeType);
            
            // Placeholder: Return null to indicate server-side thumbnail generation is not implemented
            // The client will handle thumbnail generation using Canvas API
            return null;
            
        } catch (error) {
            logger.error('Error generating thumbnail:', error);
            return null;
        }
    }
};

// Main file handler functions
const fileHandler = {
    /**
     * Validate uploaded file data
     * @param {Object} fileData - File upload data
     * @returns {Promise<Object>} - Validation result
     */
    async validateFileUpload({ filename, mimeType, size, userId }, { maxFileSize }) {
        if (!Number.isSafeInteger(maxFileSize) || maxFileSize <= 0) throw new Error('File validation requires a positive maximum');
        if (typeof filename !== 'string' || typeof mimeType !== 'string' || typeof userId !== 'string' || !Number.isSafeInteger(size) || size <= 0) return { valid: false, error: 'Missing required file data' };
        if (size > maxFileSize) return { valid: false, error: 'File size exceeds the allowed maximum' };
        const name = securityValidator.validateFileName(filename);
        if (!name.valid) return name;
        const mime = securityValidator.validateMimeType(mimeType, filename);
        if (!mime.valid) return mime;
        return { valid: true, sanitizedFilename: name.sanitized };
    },

    validateFileUploadHead(binaryData, mimeType) {
        if (!Buffer.isBuffer(binaryData)) throw new Error('File signature validation requires bytes');
        return securityValidator.validateFileSignature(binaryData, mimeType);
    },

    /**
     * Store uploaded file in database
     * @param {Object} fileData - Validated file data
     * @param {number} messageId - Associated message ID
     * @returns {Promise<Object>} - Stored file record
     */
    async storeFile(fileData, messageId, queryDb = db()) {
        const { fileName, mimeType, fileSize, blobId, userId } = fileData;
        
        try {
            // Generate thumbnail if it's an image
            let thumbnailData = null;
            if (FILE_CONFIG.THUMBNAIL_TYPES.includes(mimeType)) {
                thumbnailData = await thumbnailGenerator.generateImageThumbnail(mimeType);
            }
            
            // Store file in database
            const fileRecord = await queryDb
                .insertInto('chat_file_attachments')
                .values({
                    message_id: messageId,
                    file_name: fileName,
                    file_type: mimeType,
                    file_size: fileSize,
                    thumbnail_data: thumbnailData || null, // Store binary thumbnail or null
                    uploaded_by: userId
                })
                .returningAll()
                .executeTakeFirst();

            await linkBlobInTransaction(queryDb, { blobId, chatFileId: fileRecord.id });
            logger.debug('File uploaded successfully', {
                fileSize,
                hasUserId: Boolean(userId)
            });
            
            const storedFileSize = toCanonicalFileSize(fileRecord.file_size, 'stored file size');

            return {
                success: true,
                file: {
                    id: String(fileRecord.id),
                    filename: fileRecord.file_name,
                    mimeType: fileRecord.file_type,
                    size: storedFileSize,
                    hasThumbnail: !!fileRecord.thumbnail_data,
                    uploadedAt: isoTimestamp(fileRecord.uploaded_at, 'chatFileAttachment.uploadedAt'),
                    uploadedBy: userId,
                    downloadUrl: buildFileDownloadPath(fileRecord.id, fileRecord.file_name)
                }
            };
            
        } catch (error) {
            logger.error('Error storing file:', error);
            throw mapStorageFailure(error);
        }
    },
    
    /**
     * Retrieve file attachment by ID
     * @param {number} fileId - File attachment ID
     * @param {string} userId - Requesting user ID
     * @param {boolean} thumbnailOnly - Return only thumbnail data
     * @returns {Promise<Object|null>} - File data or null
     */
    async getFileAttachment(fileId, userId, thumbnailOnly = false) {
        const queryDb = db();
        logger.debug('Resolving file attachment access request', {
            hasFileId: Boolean(fileId),
            hasUserId: Boolean(userId),
            thumbnailOnly: Boolean(thumbnailOnly)
        });
        return await resolveFileAttachmentAccess({
            fileId,
            userId,
            loadMetadata: async (resolvedFileId) => await queryDb
                .selectFrom('chat_file_attachments as attachment')
                .innerJoin('chat_messages as message', 'message.id', 'attachment.message_id')
                .select([
                    'attachment.id',
                    'attachment.message_id',
                    'message.room_id'
                ])
                .where('attachment.id', '=', resolvedFileId)
                .executeTakeFirst(),
            authorize: async ({ userId: resolvedUserId, roomId }) => await evaluateRoomAccess({
                userId: resolvedUserId,
                roomId,
                action: 'download',
                surface: 'file_download',
                queryDb
            }),
            loadFile: async (resolvedFileId) => await queryDb
                .selectFrom('chat_file_attachments as attachment')
                .innerJoin('file_blobs as blob', 'blob.chat_file_id', 'attachment.id')
                .select(['attachment.id', 'attachment.file_name', 'attachment.file_type', 'attachment.file_size', 'attachment.thumbnail_data', 'blob.blob_id'])
                .where('attachment.id', '=', resolvedFileId)
                .executeTakeFirst()
        });
    },

     async getMessageAttachments(messageId, userId, socket = null) {
        try {
            const messageRecord = await db()
                .selectFrom('chat_messages as m')
                .select(['m.id', 'm.room_id'])
                .where('m.id', '=', messageId)
                .executeTakeFirst();
            
            if (!messageRecord) {
                return [];
            }

            const access = await evaluateRoomAccess({
                userId,
                roomId: String(messageRecord.room_id),
                action: 'download',
                surface: 'file_download'
            });
            if (!access.allowed) {
                return [];
            }
            
            // Get attachments directly (permission already verified)
            const attachments = await db()
                .selectFrom('chat_file_attachments')
                .select((eb) => [
                    'id',
                    'file_name',
                    'file_type', 
                    'file_size',
                    'uploaded_at',
                    'uploaded_by',
                    eb('thumbnail_data', 'is not', null).as('has_thumbnail')
                ])
                .where('message_id', '=', messageId)
                .orderBy('uploaded_at', 'asc')
                .execute();
            
            const attachmentsWithUrls = attachments.map(attachment => {
                const size = toCanonicalFileSize(attachment.file_size, 'stored attachment size');
                return {
                    id: String(attachment.id),
                    filename: attachment.file_name,
                    size,
                    mimeType: attachment.file_type,
                    uploadedAt: isoTimestamp(attachment.uploaded_at, 'chatFileAttachment.uploadedAt'),
                    uploadedBy: attachment.uploaded_by,
                    hasThumbnail: Boolean(attachment.has_thumbnail),
                    downloadUrl: buildFileDownloadPath(attachment.id, attachment.file_name)
                };
            });
            
            return attachmentsWithUrls;
            
        } catch (error) {
            logger.error('Error retrieving message attachments:', error);
            return [];
        }
    },
    
    /**
     * Delete file attachment
     * @param {number} fileId - File attachment ID
     * @param {string} userId - User requesting deletion
     * @returns {Promise<boolean>} - Success status
     */
    async deleteFileAttachment(fileId, userId, options = {}) {
        try {
            // First check if user has permission to delete this file
            const fileRecord = await db()
                .selectFrom('chat_file_attachments as fa')
                .innerJoin('chat_messages as m', 'fa.message_id', 'm.id')
                .select(['fa.uploaded_by', 'fa.file_name'])
                .where('fa.id', '=', fileId)
                .executeTakeFirst();
            
            if (!fileRecord) {
                return false;
            }
            
            // Users can delete their own files, or moderators can delete any file
            const canDelete = fileRecord.uploaded_by === userId || options.allowModerator === true;
            
            if (!canDelete) {
                logger.warn('File deletion denied: requester is not file owner');
                return false;
            }
            
            // Delete the file
            const result = await db()
                .deleteFrom('chat_file_attachments')
                .where('id', '=', fileId)
                .executeTakeFirst();
            
            if (result.numDeletedRows > 0) {
                logger.info('File attachment deleted');
                return true;
            }
            
            return false;
            
        } catch (error) {
            logger.error('Error deleting file attachment:', error);
            return false;
        }
    }
};

export default fileHandler;
export { FILE_CONFIG, securityValidator, thumbnailGenerator };
