 
import Logger from '../Logger.js';
import { ROOM_MESSAGE_TYPES, registerRoomHandlers } from './room/index.js';
import { MEDIA_MESSAGE_TYPES, registerMediaHandlers } from './media/index.js';
import { CHAT_MESSAGE_TYPES, registerChatHandlers } from './chat/index.js';
import { CONNECTION_MESSAGE_TYPES, registerConnectionHandlers } from './connection/index.js';
import { ADMIN_MESSAGE_TYPES, registerAdminHandlers } from './admin/index.js';
import { registerRecordingHandlers } from './recording/index.js';
import { FILE_MESSAGE_TYPES, registerFileHandlers } from './files/index.js';
import { SCREEN_SHARE_MESSAGE_TYPES, registerScreenShareHandlers } from './screenShare/index.js';
import { TELEMETRY_MESSAGE_TYPES, registerTelemetryHandlers } from './telemetry/index.js';
import { MONITORING_MESSAGE_TYPES, registerMonitoringHandlers } from './monitoring/index.js';
import { SOUNDBOARD_MESSAGE_TYPES, registerSoundboardHandlers } from './soundboard/index.js';
import { CALL_MESSAGE_TYPES, registerCallHandlers } from './call/index.js';
import { FORUM_MESSAGE_TYPES, registerForumHandlers } from './forum/index.js';
import { E2EE_MESSAGE_TYPES, registerE2eeHandlers } from './e2ee/index.js';

const logger = new Logger();

import { 
    HANDLER_FEATURE_FLAGS, 
    USE_NEW_HANDLERS 
} from '../handlerConfig.js';

function createRegistrationCountingRouter(router) {
    let registrations = 0;

    return {
        router: new Proxy(router, {
            get(target, prop, receiver) {
                if (prop === 'registerHandler') {
                    return (event, handler) => {
                        registrations += 1;
                        return target.registerHandler(event, handler);
                    };
                }

                const value = Reflect.get(target, prop, receiver);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        }),
        consumeCount() {
            const currentCount = registrations;
            registrations = 0;
            return currentCount;
        }
    };
}

function getRegisteredHandlerCount({
    enableLogging,
    router,
    initialHandlers,
    registrationCounter
}) {
    if (enableLogging) {
        return router.getAllHandlers().size - initialHandlers;
    }

    return registrationCounter.consumeCount();
}

function throwHandlerRegistrationError(category, error) {
    const cause = error instanceof Error ? error : new Error(String(error));
    const wrapped = new Error(`WebSocket handler registration failed for ${category}: ${cause.message}`);
    wrapped.code = 'WEBSOCKET_HANDLER_REGISTRATION_FAILED';
    wrapped.category = category;
    wrapped.cause = cause;
    throw wrapped;
}

/**
 * Setup and register all WebSocket message handlers with the provided router
 * 
 * @param {WebSocketMessageRouter} router - The message router instance
 * @param {Object} options - Configuration options
 * @param {boolean} options.enableLogging - Enable detailed logging (default: true)
 * @param {Object} options.featureFlags - Override default feature flags
 * @returns {Object} Registration summary and statistics
 */
export function setupAllHandlers(router, options = {}) {
    const startTime = Date.now();
    const {
        enableLogging = true,
        featureFlags = {}
    } = options;
    const registrationCounter = enableLogging ? null : createRegistrationCountingRouter(router);
    const targetRouter = registrationCounter ? registrationCounter.router : router;
    
    // Merge feature flags with defaults
    const effectiveFlags = {
        ...HANDLER_FEATURE_FLAGS,
        ...featureFlags
    };
    
    if (!USE_NEW_HANDLERS) {
        logger.warn('Socket handler dispatch is disabled via USE_NEW_HANDLERS environment variable');
        return {
            success: false,
            reason: 'NEW_HANDLERS_DISABLED',
            handlersRegistered: 0,
            categoriesEnabled: 0,
            setupTime: Date.now() - startTime
        };
    }
    
    const registrationResults = {
        room: { enabled: false, count: 0, handlers: [] },
        media: { enabled: false, count: 0, handlers: [] },
        chat: { enabled: false, count: 0, handlers: [] },
        connection: { enabled: false, count: 0, handlers: [] },
        admin: { enabled: false, count: 0, handlers: [] },
        recording: { enabled: false, count: 0, handlers: [] },
        files: { enabled: false, count: 0, handlers: [] },
        screenShare: { enabled: false, count: 0, handlers: [] },
        telemetry: { enabled: false, count: 0, handlers: [] },
        monitoring: { enabled: false, count: 0, handlers: [] },
        soundboard: { enabled: false, count: 0, handlers: [] },
        call: { enabled: false, count: 0, handlers: [] },
        forum: { enabled: false, count: 0, handlers: [] },
        e2ee: { enabled: false, count: 0, handlers: [] }
    };
    
    let totalHandlersRegistered = 0;
    let categoriesEnabled = 0;
    
    if (enableLogging) {
        logger.info('🚀 Starting WebSocket handler registration', {
            featureFlags: effectiveFlags,
            routerStats: router.getStats()
        });
    }
    
    // Register room handlers
    if (effectiveFlags.room) {
        try {
            if (enableLogging) logger.info('📡 Registering room handlers...');
            
            const initialHandlers = enableLogging ? router.getAllHandlers().size : 0;
            const roomRegistrationResult = registerRoomHandlers(targetRouter);
            const roomHandlersCount = getRegisteredHandlerCount({
                enableLogging,
                router,
                initialHandlers,
                registrationCounter
            });
            
            registrationResults.room = {
                enabled: true,
                count: roomHandlersCount,
                handlers: roomRegistrationResult.map(h => h.event)
            };
            totalHandlersRegistered += roomHandlersCount;
            categoriesEnabled++;
            
            if (enableLogging) {
                logger.info(`✅ Room handlers registered successfully`, {
                    count: roomHandlersCount,
                    handlers: registrationResults.room.handlers
                });
            }
        } catch (error) {
            logger.error('❌ Failed to register room handlers', {
                error: error.message,
                stack: error.stack
            });
            throwHandlerRegistrationError('room', error);
        }
    } else {
        if (enableLogging) logger.info('⏭️  Skipping room handlers (disabled)');
    }
    
    // Register media handlers
    if (effectiveFlags.media) {
        try {
            if (enableLogging) logger.info('📡 Registering media handlers...');
            
            const initialHandlers = enableLogging ? router.getAllHandlers().size : 0;
            const mediaRegistrationResult = registerMediaHandlers(targetRouter);
            const mediaHandlersCount = getRegisteredHandlerCount({
                enableLogging,
                router,
                initialHandlers,
                registrationCounter
            });
            
            registrationResults.media = {
                enabled: true,
                count: mediaHandlersCount,
                handlers: mediaRegistrationResult.map(h => h.event)
            };
            totalHandlersRegistered += mediaHandlersCount;
            categoriesEnabled++;
            
            if (enableLogging) {
                logger.info(`✅ Media handlers registered successfully`, {
                    count: mediaHandlersCount,
                    handlers: registrationResults.media.handlers
                });
            }
        } catch (error) {
            logger.error('❌ Failed to register media handlers', {
                error: error.message,
                stack: error.stack
            });
            throwHandlerRegistrationError('media', error);
        }
    } else {
        if (enableLogging) logger.info('⏭️  Skipping media handlers (disabled)');
    }
    
    // Register chat handlers
    if (effectiveFlags.chat) {
        try {
            if (enableLogging) logger.info('📡 Registering chat handlers...');
            
            const initialHandlers = enableLogging ? router.getAllHandlers().size : 0;
            const chatRegistrationResult = registerChatHandlers(targetRouter);
            const chatHandlersCount = getRegisteredHandlerCount({
                enableLogging,
                router,
                initialHandlers,
                registrationCounter
            });
            
            registrationResults.chat = {
                enabled: true,
                count: chatHandlersCount,
                handlers: chatRegistrationResult.map(h => h.event)
            };
            totalHandlersRegistered += chatHandlersCount;
            categoriesEnabled++;
            
            if (enableLogging) {
                logger.info(`✅ Chat handlers registered successfully`, {
                    count: chatHandlersCount,
                    handlers: registrationResults.chat.handlers
                });
            }
        } catch (error) {
            logger.error('❌ Failed to register chat handlers', {
                error: error.message,
                stack: error.stack
            });
            throwHandlerRegistrationError('chat', error);
        }
    } else {
        if (enableLogging) logger.info('⏭️  Skipping chat handlers (disabled)');
    }
    
    // Register connection handlers
    if (effectiveFlags.connection) {
        try {
            if (enableLogging) logger.info('📡 Registering connection handlers...');
            
            const initialHandlers = enableLogging ? router.getAllHandlers().size : 0;
            const connectionRegistrationResult = registerConnectionHandlers(targetRouter);
            const connectionHandlersCount = getRegisteredHandlerCount({
                enableLogging,
                router,
                initialHandlers,
                registrationCounter
            });
            
            registrationResults.connection = {
                enabled: true,
                count: connectionHandlersCount,
                handlers: connectionRegistrationResult.map(h => h.event)
            };
            totalHandlersRegistered += connectionHandlersCount;
            categoriesEnabled++;
            
            if (enableLogging) {
                logger.info(`✅ Connection handlers registered successfully`, {
                    count: connectionHandlersCount,
                    handlers: registrationResults.connection.handlers
                });
            }
        } catch (error) {
            logger.error('❌ Failed to register connection handlers', {
                error: error.message,
                stack: error.stack
            });
            throwHandlerRegistrationError('connection', error);
        }
    } else {
        if (enableLogging) logger.info('⏭️  Skipping connection handlers (disabled)');
    }
    
    // Register admin handlers
    if (effectiveFlags.admin) {
        try {
            if (enableLogging) logger.info('📡 Registering admin handlers...');
            
            const initialHandlers = enableLogging ? router.getAllHandlers().size : 0;
            const adminRegistrationResult = registerAdminHandlers(targetRouter);
            const adminHandlersCount = getRegisteredHandlerCount({
                enableLogging,
                router,
                initialHandlers,
                registrationCounter
            });
            
            registrationResults.admin = {
                enabled: true,
                count: adminHandlersCount,
                handlers: adminRegistrationResult.map(h => h.event)
            };
            totalHandlersRegistered += adminHandlersCount;
            categoriesEnabled++;
            
            if (enableLogging) {
                logger.info(`✅ Admin handlers registered successfully`, {
                    count: adminHandlersCount,
                    handlers: registrationResults.admin.handlers
                });
            }
        } catch (error) {
            logger.error('❌ Failed to register admin handlers', {
                error: error.message,
                stack: error.stack
            });
            throwHandlerRegistrationError('admin', error);
        }
    } else {
        if (enableLogging) logger.info('⏭️  Skipping admin handlers (disabled)');
    }
    
    // Register recording handlers
    if (effectiveFlags.recording) {
        try {
            if (enableLogging) logger.info('📡 Registering recording handlers...');
            
            const initialHandlers = enableLogging ? router.getAllHandlers().size : 0;
            const recordingRegistrationResult = registerRecordingHandlers(targetRouter);
            const recordingHandlersCount = getRegisteredHandlerCount({
                enableLogging,
                router,
                initialHandlers,
                registrationCounter
            });
            
            registrationResults.recording = {
                enabled: true,
                count: recordingHandlersCount,
                handlers: recordingRegistrationResult.map(h => h.event)
            };
            totalHandlersRegistered += recordingHandlersCount;
            categoriesEnabled++;
            
            if (enableLogging) {
                logger.info(`✅ Recording handlers registered successfully`, {
                    count: recordingHandlersCount,
                    handlers: registrationResults.recording.handlers
                });
            }
        } catch (error) {
            logger.error('❌ Failed to register recording handlers', {
                error: error.message,
                stack: error.stack
            });
            throwHandlerRegistrationError('recording', error);
        }
    } else {
        if (enableLogging) logger.info('⏭️  Skipping recording handlers (disabled)');
    }
    
    // Register file handlers
    if (effectiveFlags.files) {
        try {
            if (enableLogging) logger.info('📡 Registering file handlers...');
            
            const initialHandlers = enableLogging ? router.getAllHandlers().size : 0;
            const fileRegistrationResult = registerFileHandlers(targetRouter);
            const fileHandlersCount = getRegisteredHandlerCount({
                enableLogging,
                router,
                initialHandlers,
                registrationCounter
            });
            
            registrationResults.files = {
                enabled: true,
                count: fileHandlersCount,
                handlers: fileRegistrationResult.map(h => h.event)
            };
            totalHandlersRegistered += fileHandlersCount;
            categoriesEnabled++;
            
            if (enableLogging) {
                logger.info(`✅ File handlers registered successfully`, {
                    count: fileHandlersCount,
                    handlers: registrationResults.files.handlers
                });
            }
        } catch (error) {
            logger.error('❌ Failed to register file handlers', {
                error: error.message,
                stack: error.stack
            });
            throwHandlerRegistrationError('files', error);
        }
    } else {
        if (enableLogging) logger.info('⏭️  Skipping file handlers (disabled)');
    }
    
    // Register screen share handlers
    if (effectiveFlags.screenShare) {
        try {
            if (enableLogging) logger.info('📡 Registering screen share handlers...');
            
            const initialHandlers = enableLogging ? router.getAllHandlers().size : 0;
            const screenShareRegistrationResult = registerScreenShareHandlers(targetRouter);
            const screenShareHandlersCount = getRegisteredHandlerCount({
                enableLogging,
                router,
                initialHandlers,
                registrationCounter
            });
            
            registrationResults.screenShare = {
                enabled: true,
                count: screenShareHandlersCount,
                handlers: screenShareRegistrationResult.map(h => h.event)
            };
            totalHandlersRegistered += screenShareHandlersCount;
            categoriesEnabled++;
            
            if (enableLogging) {
                logger.info(`✅ Screen share handlers registered successfully`, {
                    count: screenShareHandlersCount,
                    handlers: registrationResults.screenShare.handlers
                });
            }
        } catch (error) {
            logger.error('❌ Failed to register screen share handlers', {
                error: error.message,
                stack: error.stack
            });
            throwHandlerRegistrationError('screenShare', error);
        }
    } else {
        if (enableLogging) logger.info('⏭️  Skipping screen share handlers (disabled)');
    }
    
    // Register telemetry handlers
    if (effectiveFlags.telemetry) {
        try {
            if (enableLogging) logger.info('📡 Registering telemetry handlers...');

            const initialHandlers = enableLogging ? router.getAllHandlers().size : 0;
            const telemetryRegistrationResult = registerTelemetryHandlers(targetRouter);
            const telemetryHandlersCount = getRegisteredHandlerCount({
                enableLogging,
                router,
                initialHandlers,
                registrationCounter
            });

            registrationResults.telemetry = {
                enabled: true,
                count: telemetryHandlersCount,
                handlers: telemetryRegistrationResult.map(h => h.event)
            };
            totalHandlersRegistered += telemetryHandlersCount;
            categoriesEnabled++;

            if (enableLogging) {
                logger.info(`✅ Telemetry handlers registered successfully`, {
                    count: telemetryHandlersCount,
                    handlers: registrationResults.telemetry.handlers
                });
            }
        } catch (error) {
            logger.error('❌ Failed to register telemetry handlers', {
                error: error.message,
                stack: error.stack
            });
            throwHandlerRegistrationError('telemetry', error);
        }
    } else {
        if (enableLogging) logger.info('⏭️  Skipping telemetry handlers (disabled)');
    }

    // Register monitoring handlers
    if (effectiveFlags.monitoring) {
        try {
            if (enableLogging) logger.info('📡 Registering monitoring handlers...');

            const initialHandlers = enableLogging ? router.getAllHandlers().size : 0;
            const monitoringRegistrationResult = registerMonitoringHandlers(targetRouter);
            const monitoringHandlersCount = getRegisteredHandlerCount({
                enableLogging,
                router,
                initialHandlers,
                registrationCounter
            });

            registrationResults.monitoring = {
                enabled: true,
                count: monitoringHandlersCount,
                handlers: monitoringRegistrationResult.map(h => h.event)
            };
            totalHandlersRegistered += monitoringHandlersCount;
            categoriesEnabled++;

            if (enableLogging) {
                logger.info(`✅ Monitoring handlers registered successfully`, {
                    count: monitoringHandlersCount,
                    handlers: registrationResults.monitoring.handlers
                });
            }
        } catch (error) {
            logger.error('❌ Failed to register monitoring handlers', {
                error: error.message,
                stack: error.stack
            });
            throwHandlerRegistrationError('monitoring', error);
        }
    } else {
        if (enableLogging) logger.info('⏭️  Skipping monitoring handlers (disabled)');
    }

    // Register soundboard handlers
    if (effectiveFlags.soundboard) {
        try {
            if (enableLogging) logger.info('📡 Registering soundboard handlers...');

            const initialHandlers = enableLogging ? router.getAllHandlers().size : 0;
            const soundboardRegistrationResult = registerSoundboardHandlers(targetRouter);
            const soundboardHandlersCount = getRegisteredHandlerCount({
                enableLogging,
                router,
                initialHandlers,
                registrationCounter
            });

            registrationResults.soundboard = {
                enabled: true,
                count: soundboardHandlersCount,
                handlers: soundboardRegistrationResult.map(h => h.event)
            };
            totalHandlersRegistered += soundboardHandlersCount;
            categoriesEnabled++;

            if (enableLogging) {
                logger.info(`✅ Soundboard handlers registered successfully`, {
                    count: soundboardHandlersCount,
                    handlers: registrationResults.soundboard.handlers
                });
            }
        } catch (error) {
            logger.error('❌ Failed to register soundboard handlers', {
                error: error.message,
                stack: error.stack
            });
            throwHandlerRegistrationError('soundboard', error);
        }
    } else {
        if (enableLogging) logger.info('⏭️  Skipping soundboard handlers (disabled)');
    }

    // Register call handlers
    if (effectiveFlags.call !== false) {
        try {
            if (enableLogging) logger.info('Registering call handlers...');

            const initialHandlers = enableLogging ? router.getAllHandlers().size : 0;
            const callRegistrationResult = registerCallHandlers(targetRouter);
            const callHandlersCount = getRegisteredHandlerCount({
                enableLogging,
                router,
                initialHandlers,
                registrationCounter
            });

            registrationResults.call = {
                enabled: true,
                count: callHandlersCount,
                handlers: callRegistrationResult.map(h => h.event)
            };
            totalHandlersRegistered += callHandlersCount;
            categoriesEnabled++;

            if (enableLogging) {
                logger.info(`Call handlers registered successfully`, {
                    count: callHandlersCount,
                    handlers: registrationResults.call.handlers
                });
            }
        } catch (error) {
            logger.error('Failed to register call handlers', {
                error: error.message,
                stack: error.stack
            });
            throwHandlerRegistrationError('call', error);
        }
    } else {
        if (enableLogging) logger.info('Skipping call handlers (disabled)');
    }

    if (effectiveFlags.forum) {
        try {
            if (enableLogging) logger.info('Registering forum handlers...');

            const initialHandlers = enableLogging ? router.getAllHandlers().size : 0;
            const forumRegistrationResult = registerForumHandlers(targetRouter);
            const forumHandlersCount = getRegisteredHandlerCount({
                enableLogging,
                router,
                initialHandlers,
                registrationCounter
            });

            registrationResults.forum = {
                enabled: true,
                count: forumHandlersCount,
                handlers: forumRegistrationResult.map(h => h.event)
            };
            totalHandlersRegistered += forumHandlersCount;
            categoriesEnabled++;

            if (enableLogging) {
                logger.info('Forum handlers registered successfully', {
                    count: forumHandlersCount,
                    handlers: registrationResults.forum.handlers
                });
            }
        } catch (error) {
            logger.error('Failed to register forum handlers', {
                error: error.message,
                stack: error.stack
            });
            throwHandlerRegistrationError('forum', error);
        }
    } else {
        if (enableLogging) logger.info('Skipping forum handlers (disabled)');
    }

    try {
        if (enableLogging) logger.info('Registering E2EE handlers...');

        const initialHandlers = enableLogging ? router.getAllHandlers().size : 0;
        const e2eeRegistrationResult = registerE2eeHandlers(targetRouter);
        const e2eeHandlersCount = getRegisteredHandlerCount({
            enableLogging,
            router,
            initialHandlers,
            registrationCounter
        });

        registrationResults.e2ee = {
            enabled: true,
            count: e2eeHandlersCount,
            handlers: e2eeRegistrationResult.map(h => h.event)
        };
        totalHandlersRegistered += e2eeHandlersCount;
        categoriesEnabled++;

        if (enableLogging) {
            logger.info('E2EE handlers registered successfully', {
                count: e2eeHandlersCount,
                handlers: registrationResults.e2ee.handlers
            });
        }
    } catch (error) {
        logger.error('Failed to register E2EE handlers', {
            error: error.message,
            stack: error.stack
        });
        throwHandlerRegistrationError('e2ee', error);
    }

    const setupTime = Date.now() - startTime;
    const finalStats = router.getStats();
    
    if (enableLogging) {
        logger.info('🎉 WebSocket handler registration completed', {
            totalHandlersRegistered,
            categoriesEnabled,
            setupTime: `${setupTime}ms`,
            routerStats: {
                totalHandlers: finalStats.registeredHandlers,
                messagesProcessed: finalStats.messagesProcessed,
                uptime: finalStats.uptime
            }
        });
    }
    
    return {
        success: true,
        totalHandlersRegistered,
        categoriesEnabled,
        setupTime,
        registrationResults,
        featureFlags: effectiveFlags,
        routerStats: finalStats
    };
}

export function getNewHandlerMessageTypes(featureFlags = HANDLER_FEATURE_FLAGS) {
    const messageTypes = new Set();
    
    if (featureFlags.room) {
        for (const messageType of ROOM_MESSAGE_TYPES) {
            messageTypes.add(messageType);
        }
    }
    
    if (featureFlags.media) {
        for (const messageType of MEDIA_MESSAGE_TYPES) {
            messageTypes.add(messageType);
        }
    }
    
    if (featureFlags.chat) {
        for (const messageType of CHAT_MESSAGE_TYPES) {
            messageTypes.add(messageType);
        }
    }
    
    if (featureFlags.connection) {
        for (const messageType of CONNECTION_MESSAGE_TYPES) {
            messageTypes.add(messageType);
        }
    }
    
    if (featureFlags.admin) {
        for (const messageType of ADMIN_MESSAGE_TYPES) {
            messageTypes.add(messageType);
        }
    }
    
    if (featureFlags.files) {
        for (const messageType of FILE_MESSAGE_TYPES) {
            messageTypes.add(messageType);
        }
    }
    
    if (featureFlags.screenShare) {
        for (const messageType of SCREEN_SHARE_MESSAGE_TYPES) {
            messageTypes.add(messageType);
        }
    }
    
    if (featureFlags.telemetry) {
        for (const messageType of TELEMETRY_MESSAGE_TYPES) {
            messageTypes.add(messageType);
        }
    }

    if (featureFlags.monitoring) {
        for (const messageType of MONITORING_MESSAGE_TYPES) {
            messageTypes.add(messageType);
        }
    }

    if (featureFlags.soundboard) {
        for (const messageType of SOUNDBOARD_MESSAGE_TYPES) {
            messageTypes.add(messageType);
        }
    }

    if (featureFlags.forum) {
        for (const messageType of FORUM_MESSAGE_TYPES) {
            messageTypes.add(messageType);
        }
    }

    if (featureFlags.call !== false) {
        for (const messageType of CALL_MESSAGE_TYPES) {
            messageTypes.add(messageType);
        }
    }

    for (const messageType of E2EE_MESSAGE_TYPES) {
        messageTypes.add(messageType);
    }

    return messageTypes;
}


/**
 * Validate handler registration setup
 * Performs health checks on the router after handler registration
 * 
 * @param {WebSocketMessageRouter} router - The message router instance
 * @returns {Object} Validation results
 */
export function validateHandlerSetup(router) {
    const health = router.healthCheck();
    router.getStats();
    const allHandlers = router.getAllHandlers();
    
    const validation = {
        isHealthy: health.status === 'healthy',
        handlerCount: allHandlers.size,
        expectedHandlers: getNewHandlerMessageTypes(),
        missingHandlers: [],
        unexpectedHandlers: [],
        validationPassed: true,
        issues: []
    };
    
    // Check for expected handlers
    for (const expectedType of validation.expectedHandlers) {
        if (!allHandlers.has(expectedType)) {
            validation.missingHandlers.push(expectedType);
            validation.validationPassed = false;
        }
    }
    
    // Check for unexpected handlers (could indicate registration issues)
    for (const [handlerType] of allHandlers) {
        if (!validation.expectedHandlers.has(handlerType)) {
            validation.unexpectedHandlers.push(handlerType);
        }
    }
    
    // Collect validation issues
    if (validation.missingHandlers.length > 0) {
        validation.issues.push(`Missing expected handlers: ${validation.missingHandlers.join(', ')}`);
    }
    
    if (!validation.isHealthy) {
        validation.issues.push('Router health check failed');
        validation.validationPassed = false;
    }
    
    if (validation.handlerCount === 0) {
        validation.issues.push('No handlers registered');
        validation.validationPassed = false;
    }
    
    return validation;
}

// Configuration constants are exported from handlerConfig.js
export { 
    HANDLER_FEATURE_FLAGS, 
    USE_NEW_HANDLERS 
} from '../handlerConfig.js';
