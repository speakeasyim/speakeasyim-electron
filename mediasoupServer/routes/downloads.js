import { UPLOAD_DESTINATIONS, executableDownloadsDir, isExecutableDownloadName } from '../lib/uploads/uploadStorageAdmission.js';
import { stageMultipartUpload, sendUploadRefusal } from '../lib/uploads/multipartUpload.js';
import path from 'path';
import { promises as fs } from 'fs';
import { createReadStream } from 'fs';
import { requireAuth, requireAuthWithRedirect } from '../lib/authMiddleware.js';
import { createPermissionChecker } from '../lib/rbac.js';
import { logEvent } from '../lib/auditDb.js';

export default async function downloadRoutes(fastify, options) {
    // Create permission checker instance
    const permChecker = createPermissionChecker({ cacheMode: 'shared' });

    // Define the downloads directory path
    const DOWNLOADS_DIR = executableDownloadsDir();
    const DOWNLOADS_CATALOG_CACHE_TTL_MS = 1000;

    let cachedDownloadsCatalog = null;
    let cachedDownloadsCatalogExpiresAt = 0;
    let downloadsCatalogPromise = null;

    const invalidateDownloadsCatalog = () => {
        cachedDownloadsCatalog = null;
        cachedDownloadsCatalogExpiresAt = 0;
    };

    const buildDownloadsCatalog = async () => {
        const files = await fs.readdir(DOWNLOADS_DIR);
        const exeFiles = files.filter(isExecutableDownloadName);
        const downloads = await Promise.all(exeFiles.map(async (file) => {
            const filePath = path.join(DOWNLOADS_DIR, file);
            const stats = await fs.stat(filePath);

            return {
                name: file,
                filePath,
                size: stats.size,
                sizeFormatted: formatBytes(stats.size),
                modified: stats.mtime,
                version: extractVersion(file)
            };
        }));

        downloads.sort((a, b) => b.modified - a.modified);

        const speakeasyDownloads = downloads.filter((file) =>
            file.name.toLowerCase().startsWith('speakeasy-im-') && file.name.toLowerCase().endsWith('.exe')
        );
        const latestDownload = speakeasyDownloads.length > 0
            ? [...speakeasyDownloads].sort((a, b) => compareVersions(b.version, a.version))[0]
            : downloads[0] || null;

        return {
            downloads,
            latestDownload
        };
    };

    const getDownloadsCatalog = async ({ force = false } = {}) => {
        const now = Date.now();
        if (!force && cachedDownloadsCatalog && now < cachedDownloadsCatalogExpiresAt) {
            return cachedDownloadsCatalog;
        }

        if (!force && downloadsCatalogPromise) {
            return downloadsCatalogPromise;
        }

        downloadsCatalogPromise = buildDownloadsCatalog()
            .then((catalog) => {
                cachedDownloadsCatalog = catalog;
                cachedDownloadsCatalogExpiresAt = Date.now() + DOWNLOADS_CATALOG_CACHE_TTL_MS;
                return catalog;
            })
            .finally(() => {
                downloadsCatalogPromise = null;
            });

        return downloadsCatalogPromise;
    };

    // Ensure downloads directory exists
    try {
        await fs.mkdir(DOWNLOADS_DIR, { recursive: true });
        console.log('[Downloads] Downloads directory ready at:', DOWNLOADS_DIR);
    } catch (error) {
        console.error('[Downloads] Error creating downloads directory:', error);
    }

    // Protected download route for latest executable
    // Uses requireAuthWithRedirect so browser users get redirected to login instead of 401 JSON
    fastify.get('/members/downloads/latest', {
        preHandler: requireAuthWithRedirect
    }, async (request, reply) => {
        try {
            // Validate user exists
            if (!request.user || !request.user.id) {
                console.error('[Downloads] No user found in request');
                return reply.code(401).send({ error: 'Authentication required' });
            }

            // Log the download attempt (with error handling)
            try {
                await logEvent({
                    actorId: request.user.id,
                    action: 'download.latest',
                    targetType: 'executable',
                    data: {
                        timestamp: new Date().toISOString()
                    }
                });
            } catch (logError) {
                console.error('[Downloads] Error logging event:', logError);
                // Continue even if logging fails
            }

            const { latestDownload } = await getDownloadsCatalog();
            if (!latestDownload) {
                reply.code(404).send({
                    error: 'No executable found',
                    message: 'Please contact the administrator to upload the latest version.'
                });
                return;
            }

            const latestFile = latestDownload.name;
            const filePath = latestDownload.filePath;

            // Check if file exists
            try {
                await fs.access(filePath);
            } catch (error) {
                reply.code(404).send({
                    error: 'File not found',
                    message: 'The executable file could not be located on the server.'
                });
                return;
            }

            // Log before starting download
            console.log('[Downloads] Starting authenticated executable download', {
                filename: latestFile,
                size: latestDownload.size
            });

            // Set appropriate headers for file download
            reply.header('Content-Type', 'application/octet-stream');
            reply.header('Content-Disposition', `attachment; filename="${latestFile}"`);
            reply.header('Content-Length', latestDownload.size);
            reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');

            // Create a read stream for the file (doesn't load entire file into memory)
            // Use a larger buffer for better performance with large files
            const fileStream = createReadStream(filePath, {
                highWaterMark: 64 * 1024 // 64KB chunks (default is 16KB)
            });

            // Handle stream errors
            fileStream.on('error', (streamError) => {
                console.error('[Downloads] Stream error:', streamError);
                if (!reply.sent) {
                    reply.code(500).send({
                        error: 'Stream failed',
                        message: 'Error occurred while streaming the file.'
                    });
                }
            });

            // Log when download completes
            fileStream.on('end', () => {
                console.log('[Downloads] Completed authenticated executable download', {
                    filename: latestFile
                });
            });

            // Log stream close event (helps debug incomplete downloads)
            fileStream.on('close', () => {
                console.log(`[Downloads] Stream closed for ${latestFile}`);
            });

            // Set a longer timeout for large file downloads (10 minutes)
            reply.raw.setTimeout(600000); // 600 seconds = 10 minutes

            // Send the stream (Fastify handles piping automatically)
            return reply.send(fileStream);

        } catch (error) {
            console.error('[Downloads] Error serving executable:', error);
            reply.code(500).send({
                error: 'Download failed',
                message: 'An error occurred while preparing the download.'
            });
        }
    });

    // Protected route to list available downloads (useful for admin)
    fastify.get('/members/downloads', {
        preHandler: requireAuth
    }, async (request, reply) => {
        // Validate user exists
        if (!request.user || !request.user.id) {
            console.error('[Downloads] No user found in request');
            return reply.code(401).send({ error: 'Authentication required' });
        }

        // Check admin permission with error handling
        try {
            const allowed = await permChecker.can(request.user.id, 'system.view_admin_panel');
            if (!allowed) {
                return reply.code(403).send({ error: 'Forbidden: Admin access required' });
            }
        } catch (permError) {
            console.error('[Downloads] Error checking permissions:', permError);
            return reply.code(500).send({ error: 'Permission check failed' });
        }
        try {
            const { downloads } = await getDownloadsCatalog();

            return {
                downloads: downloads.map(({ filePath, ...download }) => download),
                directory: DOWNLOADS_DIR
            };
        } catch (error) {
            console.error('[Downloads] Error listing files:', error);
            reply.code(500).send({
                error: 'Failed to list downloads',
                message: 'Could not retrieve the list of available downloads.'
            });
        }
    });

    // Admin route to upload new executable
    fastify.post('/members/downloads/upload', {
        preHandler: requireAuth
    }, async (request, reply) => {
        // Validate user exists
        if (!request.user || !request.user.id) {
            console.error('[Downloads] No user found in request');
            return reply.code(401).send({ error: 'Authentication required' });
        }

        // Check admin permission with error handling
        try {
            const allowed = await permChecker.can(request.user.id, 'system.manage_settings');
            if (!allowed) {
                return reply.code(403).send({ error: 'Forbidden: Admin access required' });
            }
        } catch (permError) {
            console.error('[Downloads] Error checking permissions:', permError);
            return reply.code(500).send({ error: 'Permission check failed' });
        }
        let staged;
        try {
            // Get the file from multipart upload
            staged = await stageMultipartUpload(request, { fileField: 'file', maxFileBytes: 500 * 1024 * 1024, destination: UPLOAD_DESTINATIONS.executable });
            const data = staged;

            if (!data) {
                reply.code(400).send({ error: 'No file uploaded' });
                return;
            }

            // Sanitize filename to prevent path traversal
            if (!data.filename || typeof data.filename !== 'string') {
                reply.code(400).send({ error: 'Invalid or missing filename' });
                return;
            }
            const filename = path.basename(data.filename);

            // Validate file is an exe
            if (!filename.toLowerCase().endsWith('.exe')) {
                reply.code(400).send({ error: 'Only .exe files are allowed' });
                return;
            }

            // Save the file — verify resolved path stays inside DOWNLOADS_DIR
            const filePath = path.resolve(DOWNLOADS_DIR, filename);
            if (!filePath.startsWith(DOWNLOADS_DIR + path.sep) && filePath !== DOWNLOADS_DIR) {
                reply.code(400).send({ error: 'Invalid filename' });
                return;
            }
            try {
                await fs.rename(data.path, filePath);
            } catch (renameError) {
                if (renameError?.code !== 'EEXIST' && renameError?.code !== 'EPERM') throw renameError;
                await fs.rm(filePath, { force: true });
                await fs.rename(data.path, filePath);
            }
            const writtenFileStats = await fs.stat(filePath);
            invalidateDownloadsCatalog();

            // Log the upload
            await logEvent({
                actorId: request.user.id,
                action: 'upload.executable',
                targetType: 'executable',
                data: {
                    filename,
                    size: writtenFileStats.size
                }
            });

            console.log('[Downloads] Executable uploaded', {
                filename,
                size: writtenFileStats.size
            });

            return {
                success: true,
                filename,
                size: writtenFileStats.size,
                sizeFormatted: formatBytes(writtenFileStats.size)
            };
        } catch (error) {
            if (sendUploadRefusal(reply, error)) return;
            console.error('[Downloads] Error uploading file:', error);
            reply.code(500).send({
                error: 'Upload failed',
                message: 'Failed to save the uploaded file.'
            });
        } finally {
            await staged?.dispose();
        }
    });
}

// Helper function to extract version from filename
function extractVersion(filename) {
    // Try to extract version from pattern like "speakeasy-im-1.0.2 Setup.exe"
    const match = filename.match(/(\d+)\.(\d+)\.(\d+)/);
    if (match) {
        return {
            major: parseInt(match[1]),
            minor: parseInt(match[2]),
            patch: parseInt(match[3]),
            string: `${match[1]}.${match[2]}.${match[3]}`
        };
    }
    return null;
}

// Helper function to compare version objects
function compareVersions(a, b) {
    if (!a && !b) return 0;
    if (!a) return -1;
    if (!b) return 1;

    if (a.major !== b.major) return a.major - b.major;
    if (a.minor !== b.minor) return a.minor - b.minor;
    return a.patch - b.patch;
}

// Helper function to format bytes to human readable
function formatBytes(bytes, decimals = 2) {
    if (bytes === 0) return '0 Bytes';

    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB'];

    const i = Math.floor(Math.log(bytes) / Math.log(k));

    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}
