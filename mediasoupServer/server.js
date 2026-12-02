import { servedTlsSelectionOwner } from './lib/selfHosted/tlsSelection.js';
import { sweepUnlinkedBlobs } from './lib/fileBlobStore.js';
import { MULTIPART_REGISTRATION_LIMITS } from './lib/uploads/multipartUpload.js';
//server.js

import Logger from './lib/Logger.js';
import { handleHttpRouteError } from './lib/httpErrorHandler.js';
import { CANONICAL_CLIENT_IP_HEADER, resolveHttpClientIp } from './lib/httpClientIp.js';
import config from "./config.js";
import { readFile } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const logger = new Logger();
const serverShutdownErrors = new Set();
function terminateAfterFatalServerEvent(kind, reason) {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  serverShutdownErrors.add(error);
  try {
    console.error(`[server] Fatal ${kind}:`, error.message, error.stack || '');
    recordServerDiagnosticsError('process');
    logger.error(`Fatal ${kind}`, { message: error.message, stack: error.stack || null });
  } finally {
    void shutdownServerResources(kind).then(
      () => process.exit(1),
      cleanupError => {
        console.error('Fatal server shutdown failed:', cleanupError);
        process.exit(1);
      }
    );
  }
}

process.on('unhandledRejection', (reason) => {
  terminateAfterFatalServerEvent('unhandled rejection', reason);
});

process.on('uncaughtException', (err) => {
  terminateAfterFatalServerEvent('uncaught exception', err);
});
import * as workerLib from './lib/mediasoup/workers.js';
import { closeWorkers } from './lib/mediasoup/workers.js';
import runtime, { STARTUP_DRAINED, startupDrainOutcome } from './serverRuntime.js';
import { redactLoggedRequestUrl } from './lib/dataSanitizer.js';
import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { SOCKET_MAX_PAYLOAD_BYTES } from '../shared/socketEnvelopeContract.mjs';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import fastifyMultipart from '@fastify/multipart';
import Room from './lib/mediasoup/room.js';
import { allRooms } from './lib/mediasoup/roomManager.js';
import roomsDb from './lib/roomsDb.js';

import fastifyCors from '@fastify/cors';
import { auth, getConfiguredSocialProviderMetadata, isSocialProvidersRuntimeEnabled, setupAuth } from './auth.js';
import routes from './routes/index.js';
import { runMigrations } from './scripts/runMigrations.js';
import { initializeMigrationDatabase } from './lib/sqliteFirstInstall.js';
import { seedRoomsAndAdmin } from './scripts/seedData.js';
import { seedRecoveryReferenceData } from './lib/e2eeRecoveryReferenceData.js';
import { purgeExpiredAttachmentDownloadTickets, purgeExpiredEncryptedHistory, purgeExpiredEncryptedRoomProtocolControlEvents, purgeSettledHistoryTransferRequests } from './lib/e2eeDelivery/retentionJobs.js';
import { purgeExpiredPrivateRoomReservations } from './lib/privateRoomMembership/reservationRetention.js';
import { assertRecoveryPolicyReferenceDataReady } from './lib/e2eeRecovery/policyReferenceData.js';
import { settleExpiredRecoveryOpaqueSessions } from './lib/e2eeRecovery/opaqueOperations.js';
import { closeZombiePeerSockets } from './lib/usersPurgeDb.js';
import { initializeAuthorityTransitionsForRuntime, startAuthorityTransitionExpiry, stopAuthorityTransitionExpiry, cancelConnectionAuthorityTransitions, assertRoomAuthorityRuntime, isRoomAuthorityRuntimeUninitialized, inspectRoomAuthorityRetirementInTransaction } from './lib/e2eeRoomAuthorityTransitions.js';
import { runAuthorityWriteTransaction } from './lib/e2eeDelivery/transactionInfra.js';
import { ACCOUNT_DELETION_RECONCILIATION_BATCH_SIZE, createPendingAccountDeletionReconciler } from './lib/accountDeletionService.js';
import { closeSocketsWithRevokedSessions } from './lib/socketSessionRevalidation.js';
import { sweepStaleConversationCalls } from './lib/socketHandlers/call/index.js';
import { rbacPlugin } from './lib/rbac.js';
import { handleWsConnection, closeSocketForServerShutdown, joinAuthenticatedSocketFinalizations } from './lib/wsConnectionHandler.js';
import { initHandlerSystem } from './lib/socketFuncs.js';
import linkPreviewService, { LINK_PREVIEW_MAINTENANCE_SWEEP } from './lib/linkPreviewService.js';
import { publishForumLinkPreview } from './lib/socketHandlers/forum/ForumHandlers.js';
import { applyPostgresPoolMax, closeDatabase, getActualDbType, getDb } from './lib/kyselyDb.js';
import { assertInstanceIdentityBeforeDatabase, reconcileInstanceIdentityAfterMigrations } from './lib/instanceIdentity.js';
import { getServerProfileId } from './lib/e2eeServerProfileDb.js';
import { acquireServingRuntimeGuard } from './lib/servingRuntimeGuard.js';
import { closePurgedRoomRuntime, detachPurgedRoomRuntime } from './lib/roomLifecycleService.js';
import { broadcastRoomsChanged } from './lib/socketMessageUtils.js';
import { resolveAccountAccess } from './lib/accountAccess.js';
import {
  consumeWebSocketAdmissionTicket,
  issueWebSocketAdmissionTicket,
  parseWebSocketAdmissionProtocol
} from './lib/websocketAdmissionTickets.js';
import { shapeAuthenticatedUser } from './lib/userAvatarService.js';
import { applyRefreshedSessionCookies, enforceResolvedAccountAccess, resolveRequestAuthContext } from './lib/authMiddleware.js';
import { getAppFeature } from './lib/appFeatures.js';
import {
  getRuntimeConfigValue,
  getRuntimeConfigSnapshot,
  resolveValidatedTlsPathForStartup,
  subscribeRuntimeConfigChanges
} from './lib/runtimeConfig.js';
import {
    assertSecureDeploymentSecrets,
    isProductionDeploymentEnvironment,
    getBetterAuthSecretFormatNotice,
    requireSecureBetterAuthSecret
} from './lib/deploymentSecrets.js';
import {
  getCanonicalHostRedirectLocation,
  getCanonicalClientOrigin,
  getCanonicalServerOrigin,
  hasCanonicalServerHost
} from './lib/serverOrigin.js';
import {
  createHttpsPortRedirectServer,
  isHttpsPortHttpRedirectEnabled
} from './lib/selfHosted/httpsPortRedirectServer.js';
import { reloadServedTlsPair, startSelfHostedServices } from './lib/selfHosted/services.js';
import { getSelfHostedRuntimePaths, isSelfHostedMode } from './lib/selfHostedRuntimePaths.js';
import { readJsonState } from './lib/selfHosted/stateStore.js';
import { resolveConfiguredTlsDomain } from './lib/selfHosted/automation.js';
import { readTlsPairStatus, TlsPairRefusedError } from './lib/selfHosted/tlsCertificateValidity.js';
import { ensureSelfHostedTlsStartupPreflight } from './lib/selfHosted/tlsStartupPreflight.js';
import { sweepOrphanedSelfHostWorkers } from './lib/selfHosted/mediasoupWorkerOrphanPreflight.js';
import {
  ensureServerDiagnosticsSampler,
  startCorrelationSampler,
  stopCorrelationSampler,
  stopServerDiagnosticsSampler,
  recordServerDiagnosticsError,
  recordServerDiagnosticsHttpResponse
} from './lib/serverDiagnostics.js';
import { RATE_LIMIT_POLICY_IDS, classifyBetterAuthRateLimitPolicy } from './lib/rateLimitPolicies.js';
import { sweepUploadStaging } from './lib/uploads/uploadStorageAdmission.js';
import { startPeriodicSweep, stopPeriodicSweeps } from './lib/periodicSweep.js';
import { cleanOldLogs } from './lib/auditDb.js';
import { createHttpRateLimitPreHandler } from './lib/rateLimitService.js';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.join(__dirname, '..');
const publicRoot = path.join(__dirname, 'public');
const clientJsRoot = path.join(projectRoot, 'js');
const clientCssRoot = path.join(projectRoot, 'stylesheets');
const assetsRoot = path.join(projectRoot, 'assets');
const vendorRoot = path.join(projectRoot, 'vendor');
const sharedRoot = path.join(projectRoot, 'shared');
const rootIndexPath = path.join(projectRoot, 'index.html');
const rendererPath = path.join(projectRoot, 'renderer.js');
const audioMonitoringProcessorPath = path.join(projectRoot, 'js', 'audio', 'audio-monitoring-processor.js');
const POSTGRES_POOL_MAX_CONFIG_KEY = 'database.postgres.poolMax';
let runtimeConfigUnsubscribe = null;

function applyDatabaseRuntimeConfigValues(values = {}) {
    if (!Object.prototype.hasOwnProperty.call(values, POSTGRES_POOL_MAX_CONFIG_KEY)) {
        return;
    }
    const result = applyPostgresPoolMax(values[POSTGRES_POOL_MAX_CONFIG_KEY]);
    if (result.applied) {
        console.log(`🔧 PostgreSQL pool max set to ${result.max}`);
    }
}

function ensureRuntimeConfigAppliers(runtimeConfigSnapshot) {
    applyDatabaseRuntimeConfigValues(runtimeConfigSnapshot?.values || {});
    linkPreviewService.policy.applyRuntimeConfigSnapshot(runtimeConfigSnapshot);
    if (runtimeConfigUnsubscribe) {
        return;
    }
    runtimeConfigUnsubscribe = subscribeRuntimeConfigChanges(({ changedKeys = [], values = {} } = {}) => {
        if (changedKeys.includes(POSTGRES_POOL_MAX_CONFIG_KEY)) {
            applyDatabaseRuntimeConfigValues(values);
        }
    });
}

async function ensureSelfHostedTlsBeforeFastifyStartup() {
    const result = await ensureSelfHostedTlsStartupPreflight(process.env);
    servedTlsSelectionOwner.start(result.served);
    if (result.ran) {
        console.log('✅ Self-host TLS certificate files are readable before Fastify creation');
    }
    return result;
}

    const LOG_LEVEL_BY_ENVIRONMENT = {
    development: 'info',
    production: 'info',
    test: 'error'
};

function buildServerLoggerOptions(environment) {
    return {
        level: LOG_LEVEL_BY_ENVIRONMENT[environment] || 'info',
        serializers: {
            req(request) {
                return {
                    method: request.method,
                    url: redactLoggedRequestUrl(request.url),
                    host: request.host,
                    remoteAddress: request.ip,
                    remotePort: request.socket?.remotePort
                };
            }
        }
    };
}

//setup mediasoup workers

let mediasoupWorkers = runtime.mediasoupWorkers;
let defaultRooms = [];

async function loadRoomsFromDb() {
    console.log('📋 Loading rooms from database...');
    try {
        let rows = await roomsDb.getAllRooms();
        console.log(`✅ Loaded ${rows.length} rooms from database`);
        // Map rooms to mediasoup-compatible format, including room type and chat channel
        return rows.map(r => ({
            roomId: r.id,
            roomName: r.name,
            roomType: r.room_type,
            maxParticipants: r.max_participants,
            maxFileSize: r.max_file_size,
            isPrivate: r.is_private,
            mediasoupWorker: null,
            created: false
        }));
    } catch (error) {
        console.error('❌ Error loading rooms from database:', error);
        throw error;
    }
}

async function defaultRoomsSetup(){
    console.log('🏠 Starting default rooms setup...');
    try {
        defaultRooms = await loadRoomsFromDb();
        console.log(`📊 Processing ${defaultRooms.length} default rooms...`);

        for (let i = 0; i < defaultRooms.length; i++){
            const roomInfo = defaultRooms[i];
            console.log(`🔄 Processing room ${i + 1}/${defaultRooms.length}: ${roomInfo.roomName} (${roomInfo.roomId}) - Type: ${roomInfo.roomType}`);
            let room = allRooms.get(roomInfo.roomId)
            if (!room){
                if (roomInfo.roomType === 'text' || roomInfo.roomType === 'forum') {
                    // Text and forum rooms use WebSocket-based content, no MediaSoup required.
                    console.log(`  💬 ${roomInfo.roomType} room detected: ${roomInfo.roomName} - skipping MediaSoup initialization`);

                    // Create a minimal room object for text rooms
                    room = {
                        _roomId: roomInfo.roomId,
                        _roomName: roomInfo.roomName,
                        _roomType: roomInfo.roomType,
                        _maxParticipants: Number(roomInfo.maxParticipants),
                        _maxFileSize: roomInfo.maxFileSize,
                        _isTextOnly: true,
                        _getJoinedPeers: () => new Map(), // Empty peers for text rooms
                        close: () => {}, // No-op close for text rooms
                        on: () => {} // No-op event listener for text rooms
                    };

                    roomInfo.created = true
                    allRooms.set(room._roomId, room)
                    console.log(`  ✅ ${roomInfo.roomType} room registered: ${roomInfo.roomName}`);
                } else {
                    // Voice rooms need full MediaSoup infrastructure
                    console.log(`  📦 Creating MediaSoup room for voice: ${roomInfo.roomName} (Type: ${roomInfo.roomType})`);
                    roomInfo.mediasoupWorker = mediasoupWorkers[i % mediasoupWorkers.length]
                    console.log(`  🔧 Assigned worker ${i % mediasoupWorkers.length} to room`);

                    try {
                        room = await Room.createRoom({
                            mediasoupWorker: roomInfo.mediasoupWorker,
                            roomId: roomInfo.roomId,
                            roomName: roomInfo.roomName,
                            roomType: roomInfo.roomType,
                            isCallRoom: false,
                            maxParticipants: Number(roomInfo.maxParticipants),
                            maxFileSize: roomInfo.maxFileSize
                        })
                        console.log(`  ✅ MediaSoup room created successfully: ${roomInfo.roomName}`);

                        // Store room type for later reference
                        room._roomType = roomInfo.roomType;
                        roomInfo.created = true
                        allRooms.set(room._roomId, room)
                        room.on('close', () => allRooms.delete(roomInfo.roomId));
                    } catch (roomError) {
                        console.error(`  ❌ Error creating MediaSoup room ${roomInfo.roomName}:`, roomError);
                        throw roomError;
                    }
                }
            } else {
                console.log(`  ℹ️ Room already exists: ${roomInfo.roomName}`);
            }
        }
        console.log('✅ Default rooms setup completed');
    } catch (error) {
        console.error('❌ Error in defaultRoomsSetup:', error);
        throw error;
    }
}


function logDatabaseStatus() {
    const dbType = getActualDbType();

    if (dbType === 'sqlite') {
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log('📦 Using SQLite Database (configured)');
        console.log('💾 Database location: ' + (process.env.SQLITE_PATH || './data/database.sqlite'));
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        return;
    }

    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('🐘 Using PostgreSQL Database');
    console.log('✅ Connection successful');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
}

function transformWebClientHtml(html) {
    let transformedHtml = html
      .replaceAll('href="stylesheets/', 'href="/client-css/')
      .replaceAll('src="js/', 'src="/client-js/')
      .replaceAll('src="renderer.js"', 'src="/client-js/renderer.js"');
    transformedHtml = transformedHtml.replace('<head>', '<head>\n    <script src="/webclient/shims.js"></script>');
    return transformedHtml;
}

let shutdownPromise = null;
const pendingStartupOperations = new Set();
let ownershipLossDatabaseStop = null;

function assertAcceptingOperations() {
    if (runtime.servingRuntimeDraining || runtime.servingRuntimeStopping) {
        throw Object.assign(new Error('Serving runtime is draining'), { code: 'SERVING_RUNTIME_DRAINING', statusCode: 503 });
    }
}

async function runStartupOperation(operation) {
    if (startupDrainOutcome()) return STARTUP_DRAINED;
    const pending = Promise.resolve().then(() => {
        if (startupDrainOutcome()) return STARTUP_DRAINED;
        return operation();
    });
    pendingStartupOperations.add(pending);
    const result = await pending;
    pendingStartupOperations.delete(pending);
    if (result === STARTUP_DRAINED || startupDrainOutcome()) return STARTUP_DRAINED;
    return { status: 'completed', value: result };
}

function assertServingRuntime() {
    if (runtime.servingRuntimeStopping) throw new Error('Serving runtime is stopping');
    runtime.servingRuntimeGuard.assertCurrent();
}

async function inspectShutdownAuthority() {
    assertRoomAuthorityRuntime();
    return runAuthorityWriteTransaction(async trx => {
        const roomIds = new Set();
        for (const row of await trx.selectFrom('e2ee_room_authority_scopes').select('room_id').distinct().execute()) {
            if (row.room_id) roomIds.add(String(row.room_id));
        }
        const unresolved = [];
        for (const roomId of [...roomIds].sort()) {
            const result = await inspectRoomAuthorityRetirementInTransaction(trx, { roomId });
            unresolved.push(...result.unresolved);
        }
        return unresolved;
    });
}

async function shutdownServerResources(reason) {
    runtime.servingRuntimeDraining = true;
    if (runtime.servingRuntimeOwnershipLost) {
        runtime.servingRuntimeStopping = true;
        ownershipLossDatabaseStop ??= closeDatabase({ abortActive: true });
        void ownershipLossDatabaseStop.catch(() => {});
    }
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
        const errors = serverShutdownErrors;
        let unresolved = null;
        const collect = async tasks => {
            const results = await Promise.allSettled(tasks.map(task => Promise.resolve().then(task)));
            for (const result of results) if (result.status === 'rejected') errors.add(result.reason);
        };
        clearInterval(runtime.webSocketHeartbeat);
        runtime.webSocketHeartbeat = null;
        await collect([
            stopPeriodicSweeps, stopAuthorityTransitionExpiry, ...[...pendingStartupOperations].map(pending => () => pending),
            ...(runtime.servingRuntimeOwnershipLost ? [closeWorkers] : [])
        ]);
        const sockets = [...(runtime.fastify?.websocketServer?.clients ?? [])];
        await collect([
            ...sockets.map(socket => () => closeSocketForServerShutdown(socket)),
            () => runtime.selfHostedServices?.stop(),
            () => runtime.fastify?.close()
        ]);
        await collect([joinAuthenticatedSocketFinalizations]);
        if (!runtime.servingRuntimeOwnershipLost && isRoomAuthorityRuntimeUninitialized()) {
            unresolved = [];
        } else if (!runtime.servingRuntimeOwnershipLost) {
            await collect([async () => {
                assertRoomAuthorityRuntime();
                const turns = await getDb().selectFrom('e2ee_room_authority_transitions')
                    .select(['initiator_connection_id', 'executor_connection_id'])
                    .where('state', 'in', ['queued', 'held', 'prepared', 'sealed']).execute();
                const connectionIds = new Set(turns.flatMap(row => [row.initiator_connection_id, row.executor_connection_id]).filter(Boolean));
                for (const connectionId of connectionIds) await cancelConnectionAuthorityTransitions({ connectionId, deviceId: null, reason: 'server_shutdown' });
            }]);
            await collect([async () => { unresolved = await inspectShutdownAuthority(); }]);
        }
        runtime.servingRuntimeStopping = true;
        await collect([closeWorkers]);
        if (ownershipLossDatabaseStop) await collect([() => ownershipLossDatabaseStop]);
        await collect([() => closeDatabase({ abortActive: runtime.servingRuntimeOwnershipLost })]);
        await collect([() => runtime.servingRuntimeGuard?.release()]);
        if (runtime.servingRuntimeOwnershipLost) unresolved = null;
        if (unresolved === null || unresolved.length) {
            errors.add(Object.assign(new Error('Room authority cleanup is unresolved'), { code: 'E2EE_ROOM_AUTHORITY_CLEANUP_PENDING' }));
        }
        if (errors.size) throw new AggregateError([...errors], 'Serving runtime shutdown failed');
    })();
    return shutdownPromise;
}

function requestGracefulShutdown(signal) {
    void shutdownServerResources(signal).then(
        () => process.exit(serverShutdownErrors.size ? 1 : 0),
        error => {
            console.error('Server shutdown failed:', error);
            process.exit(1);
        }
    );
}

if (process.env.SELFHOST_SETUP_MODE === 'cloud') {
    process.on('SIGHUP', () => {
        if (!runtime.fastify || startupDrainOutcome()) return;
        void reloadServedTlsPair({
            listeningServer: runtime.fastify.server, runtimePaths: getSelfHostedRuntimePaths(),
            env: process.env, platform: process.platform
        }).then(result => {
            if (result.refusal) console.error('TLS reload refused:', result.refusal, result.detail);
        }).catch(error => console.error('TLS reload failed:', error));
    });
} else {
    process.on('SIGHUP', () => requestGracefulShutdown('SIGHUP'));
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGQUIT']) {
    process.on(signal, () => requestGracefulShutdown(signal));
}
process.on('message', message => {
    if (message === 'shutdown') requestGracefulShutdown('message');
});

async function initializeServerState() {
    console.log('🚀 Starting server initialization...');
    if (startupDrainOutcome()) return STARTUP_DRAINED;

    requireSecureBetterAuthSecret(process.env);
    const secretFormatNotice = getBetterAuthSecretFormatNotice(process.env);
    if (secretFormatNotice) console.warn(secretFormatNotice);
    if (isProductionDeploymentEnvironment()) {
        assertSecureDeploymentSecrets(process.env);
    }

    assertInstanceIdentityBeforeDatabase({ env: process.env });
    console.log('🔌 Initializing database connection...');
    await initializeMigrationDatabase();
    if (startupDrainOutcome()) return STARTUP_DRAINED;
    runtime.servingRuntimeGuard = await acquireServingRuntimeGuard({
        dialect: getActualDbType(),
        databaseUrl: process.env.DATABASE_URL,
        sqlitePath: process.env.SQLITE_PATH || './data/database.sqlite',
        onLockLost: error => {
            runtime.servingRuntimeOwnershipLost = true;
            runtime.servingRuntimeStopping = true;
            terminateAfterFatalServerEvent('serving runtime ownership loss', error);
        }
    });
    assertServingRuntime();
    if (startupDrainOutcome()) return STARTUP_DRAINED;
    console.log('✅ Database connection initialized');

    logDatabaseStatus();

    console.log('🗄️ Running database migrations...');
    await runMigrations();
    assertServingRuntime();
    if (startupDrainOutcome()) return STARTUP_DRAINED;
    console.log('✅ Database migrations completed');

    reconcileInstanceIdentityAfterMigrations({
        env: process.env,
        serverProfileId: await getServerProfileId(),
        dialect: getActualDbType()
    });
    assertServingRuntime();
    if (startupDrainOutcome()) return STARTUP_DRAINED;

    console.log('🌱 Seeding E2EE recovery reference data...');
    await seedRecoveryReferenceData();
    assertServingRuntime();
    if (startupDrainOutcome()) return STARTUP_DRAINED;
    console.log('✅ E2EE recovery reference data seeded');

    console.log('🔒 Validating E2EE recovery policy reference data...');
    await assertRecoveryPolicyReferenceDataReady();
    assertServingRuntime();
    if (startupDrainOutcome()) return STARTUP_DRAINED;
    console.log('✅ E2EE recovery policy reference data validated');
}

async function startServer() {
    assertServingRuntime();
    if (startupDrainOutcome()) return STARTUP_DRAINED;
    await sweepOrphanedSelfHostWorkers({ stage: 'server-startup' });
    if (startupDrainOutcome()) return STARTUP_DRAINED;
    console.log('🔐 Initializing authentication system...');
    const authSetupPromise = setupAuth().then(() => {
        console.log('✅ Authentication system initialized');
    });

    console.log('🔧 Creating mediasoup workers...');
    const workersPromise = workerLib.createWorkers(terminateAfterFatalServerEvent).then((workers) => {
        if (workers === STARTUP_DRAINED) return STARTUP_DRAINED;
        mediasoupWorkers = workers;
        runtime.mediasoupWorkers = workers;
        console.log(`✅ Created ${workers.length} mediasoup workers`);
        return workers;
    });

    const started = await Promise.allSettled([authSetupPromise, workersPromise]);
    const failures = started.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, 'Server resource startup failed');
    if (started.some(result => result.value === STARTUP_DRAINED)) return STARTUP_DRAINED;
    assertServingRuntime();
    if (startupDrainOutcome()) return STARTUP_DRAINED;

    console.log('🌱 Seeding database with default data...');
    await seedRoomsAndAdmin();
    assertServingRuntime();
    if (startupDrainOutcome()) return STARTUP_DRAINED;
    console.log('✅ Database seeding completed');

      const { endOrphanedActiveSessions } = await import('./lib/telemetryDb.js');
    if (startupDrainOutcome()) return STARTUP_DRAINED;
    const sweptSessions = await endOrphanedActiveSessions();
    if (startupDrainOutcome()) return STARTUP_DRAINED;
    if (sweptSessions > 0) {
        console.log(`🧹 Marked ${sweptSessions} orphaned telemetry sessions as timed out`);
    }

    // Report worker I/O configuration when tracing is enabled.
    if (process.env.ENABLE_FREEZE_TRACE_EVENTS === '1') {
        for (const worker of mediasoupWorkers) {
            try {
                const dump = await worker.dump();
                console.log(`[WorkerDump] pid=${worker.pid} liburing=${JSON.stringify(dump.liburing || 'not available')} routers=${dump.routerIds?.length || 0}`);
            } catch (e) {
                console.warn(`[WorkerDump] pid=${worker.pid} failed: ${e.message}`);
            }
        }
    }

    if (startupDrainOutcome()) return STARTUP_DRAINED;
    console.log('🏠 Setting up default rooms...');
    await defaultRoomsSetup();
    if (startupDrainOutcome()) return STARTUP_DRAINED;
    console.log('✅ Server initialization completed successfully');
}

export async function createFastifyServer() {
    console.log('🌐 Creating Fastify server...');
    const betterAuthSecret = requireSecureBetterAuthSecret(process.env);

    const runtimeConfigSnapshot = await getRuntimeConfigSnapshot();
    if (startupDrainOutcome()) return STARTUP_DRAINED;
    ensureRuntimeConfigAppliers(runtimeConfigSnapshot);
    const runtimeClientOrigin = await getCanonicalClientOrigin();
    if (startupDrainOutcome()) return STARTUP_DRAINED;
    const canonicalServerOrigin = getCanonicalServerOrigin();

    const useInternalTls = String(process.env.USE_INTERNAL_TLS ?? 'true').toLowerCase() === 'true';
    console.log(`🔒 Internal TLS enabled: ${useInternalTls}`);

    let httpsOptions;
    if (useInternalTls) {
      const runtimeTlsCertPath = isSelfHostedMode(process.env) ? runtime.servedTlsSelection.certificatePath : runtimeConfigSnapshot.values['server.tls.certPath'] || config.https.tls.cert;
      const runtimeTlsKeyPath = isSelfHostedMode(process.env) ? runtime.servedTlsSelection.privateKeyPath : runtimeConfigSnapshot.values['server.tls.keyPath'] || config.https.tls.key;
      const [validatedTlsCertPath, validatedTlsKeyPath] = await Promise.all([
        resolveValidatedTlsPathForStartup(runtimeTlsCertPath, 'server.tls.certPath'),
        resolveValidatedTlsPathForStartup(runtimeTlsKeyPath, 'server.tls.keyPath')
      ]);
      console.log(`🔧 Runtime TLS cert path: ${validatedTlsCertPath}`);
      console.log(`🔧 Runtime TLS key path: ${validatedTlsKeyPath}`);
      const [key, cert] = await Promise.all([
        readFile(validatedTlsKeyPath),
        readFile(validatedTlsCertPath)
      ]);
      if (isSelfHostedMode(process.env)) {
        const runtimePaths = getSelfHostedRuntimePaths({ env: process.env });
        const hostname = resolveConfiguredTlsDomain(
          readJsonState(runtimePaths.bootstrapConfigPath, {}), process.env, readJsonState(runtimePaths.tlsStatePath, {})
        );
        const status = readTlsPairStatus(cert, key, hostname);
        if (!status.ok) throw new TlsPairRefusedError(status);
      }
      httpsOptions = { key, cert };
      runtime.servedTlsCertificate = cert;
      runtime.servedTlsPrivateKey = key;
    }
    console.log(`🔧 Canonical server origin: ${canonicalServerOrigin}`);
    console.log(`🔧 Runtime client origin: ${runtimeClientOrigin}`);

    if (startupDrainOutcome()) return STARTUP_DRAINED;
    const fastify = Fastify({
        logger: buildServerLoggerOptions(config.environment),
        ...(httpsOptions ? { https: httpsOptions } : {})
    });
    runtime.fastify = fastify;
    fastify.addHook('onRequest', async () => { assertAcceptingOperations(); assertServingRuntime(); });
    fastify.addHook('onSend', async (_request, _reply, payload) => {
        assertServingRuntime();
        return payload;
    });
    ensureServerDiagnosticsSampler();
    startCorrelationSampler();
    fastify.addHook('onClose', async () => {
        stopServerDiagnosticsSampler();
        await stopCorrelationSampler();
    });
    console.log('✅ Fastify instance created');

    fastify.addHook('onRequest', async (request, reply) => {
        const redirectLocation = getCanonicalHostRedirectLocation(request, canonicalServerOrigin);
        if (!redirectLocation) {
            return;
        }

        return reply
            .code(308)
            .header('location', redirectLocation)
            .send(`Redirecting to ${redirectLocation}\n`);
    });

    console.log('🍪 Registering cookie plugin...');
    fastify.register(fastifyCookie, {
        secret: betterAuthSecret,
        parseOptions: {}
    });
    console.log('✅ Cookie plugin registered');

    console.log('🔌 Registering websocket plugin...');
    fastify.register(fastifyWebsocket, {
        options: {
            clientTracking: true,
            maxPayload: SOCKET_MAX_PAYLOAD_BYTES,
            handleProtocols: (protocols) => protocols.values().next().value
        }
    });
    console.log('✅ Websocket plugin registered');

    console.log('📤 Registering multipart plugin...');
    fastify.register(fastifyMultipart, { limits: MULTIPART_REGISTRATION_LIMITS, throwFileSizeLimit: true });
    console.log('✅ Multipart plugin registered');

    console.log('🔒 Registering CORS plugin...');
    fastify.register(fastifyCors, {
        origin: [
            runtimeClientOrigin,
            canonicalServerOrigin,
            'app://-'
        ],
        methods: ['GET','POST','PUT','PATCH','DELETE','OPTIONS'],
        allowedHeaders: [
            'Content-Type',
            'Authorization',
            'X-Requested-With',
            'Cookie',
            'X-Room-Id',
            'X-E2EE-Download-Ticket',
            'X-E2EE-Requester-Device-Id',
            'X-E2EE-Download-Proof'
        ],
        credentials: true,
        maxAge: 86400
    });
    console.log('✅ CORS plugin registered');

    console.log('📁 Registering static file plugin...');
    fastify.register(fastifyStatic, {
        root: publicRoot,
        prefix: '/',
    });
    console.log('✅ Static file plugin registered');

    try {
        fastify.register(fastifyStatic, {
            root: clientJsRoot,
            prefix: '/client-js/',
            decorateReply: false
        });
        console.log('✅ Client JS static mount at /client-js/');
    } catch (e) {
        console.warn('⚠️ Failed to mount /client-js/', e.message);
    }

    fastify.get('/client-js/renderer.js', async (request, reply) => {
        try {
            const code = await readFile(rendererPath, 'utf8');
            reply.type('text/javascript').send(code);
        } catch (err) {
            console.error('Failed to serve renderer.js:', err);
            reply.code(404).send('Not found');
        }
    });

    try {
        fastify.register(fastifyStatic, {
            root: clientCssRoot,
            prefix: '/client-css/',
            decorateReply: false
        });
        console.log('✅ Client CSS static mount at /client-css/');
    } catch (e) {
        console.warn('⚠️ Failed to mount /client-css/', e.message);
    }

    try {
        fastify.register(fastifyStatic, {
            root: clientCssRoot,
            prefix: '/stylesheets/',
            decorateReply: false
        });
        console.log('✅ Stylesheets static mount at /stylesheets/');
    } catch (e) {
        console.warn('⚠️ Failed to mount /stylesheets/', e.message);
    }

    try {
        fastify.register(fastifyStatic, {
            root: assetsRoot,
            prefix: '/assets/',
            decorateReply: false
        });
        console.log('✅ Assets static mount at /assets/');
    } catch (e) {
        console.warn('⚠️ Failed to mount /assets/', e.message);
    }


    try {
        fastify.register(fastifyStatic, {
            root: vendorRoot,
            prefix: '/vendor/',
            decorateReply: false
        });
        console.log('✅ Vendor static mount at /vendor/');
    } catch (e) {
        console.warn('⚠️ Failed to mount /vendor/', e.message);
    }

    try {
        fastify.register(fastifyStatic, {
            root: sharedRoot,
            prefix: '/shared/',
            decorateReply: false
        });
        console.log('✅ Shared static mount at /shared/');
    } catch (e) {
        console.warn('⚠️ Failed to mount /shared/', e.message);
    }

    const renderWebClient = async (request, reply) => {
        try {
            const html = await readFile(rootIndexPath, 'utf8');
            reply.type('text/html').send(transformWebClientHtml(html));
        } catch (err) {
            console.error('Failed to serve web client:', err);
            reply.code(500).send('Failed to render web client');
        }
    };
    fastify.get('/webclient', renderWebClient);
    fastify.get('/webclient/full', async (req, rep) => rep.redirect('/webclient'));

    fastify.get('/js/audio/audio-monitoring-processor.js', async (request, reply) => {
        try {
            const code = await readFile(audioMonitoringProcessorPath, 'utf8');
            reply.type('text/javascript').send(code);
        } catch (err) {
            console.error('Failed to serve audio-monitoring-processor.js:', err);
            reply.code(404).send('Not found');
        }
    });

    console.log('🛡️ Registering RBAC plugin...');
    fastify.register(rbacPlugin);
    console.log('✅ RBAC plugin registered');

    // Attach user to request for subsequent RBAC checks
    console.log('🎯 Adding preHandler hook...');
    fastify.addHook('preHandler', async (request, reply) => {
        // Skip authentication for WebSocket upgrade requests - they handle auth in message protocol
        if (request.url === '/ws' && (request.headers.upgrade?.toLowerCase() === 'websocket' || request.headers.connection?.toLowerCase().includes('upgrade'))) {
            console.log('🔌 Skipping preHandler auth for WebSocket connection');
            return;
        }

        const authContext = await resolveRequestAuthContext(request);
        applyRefreshedSessionCookies(reply, authContext);

        enforceResolvedAccountAccess(request, reply, authContext);
    });
    console.log('✅ PreHandler hook added (excludes WebSocket /ws endpoint)');

    fastify.addHook('onResponse', async (request, reply) => {
        recordServerDiagnosticsHttpResponse(reply.statusCode);
    });

    const authFlowRateLimitPreHandler = createHttpRateLimitPreHandler(
        RATE_LIMIT_POLICY_IDS.HTTP_AUTH_FLOWS
    );
    const websocketHandshakeRateLimitPreHandler = createHttpRateLimitPreHandler(
        RATE_LIMIT_POLICY_IDS.HTTP_WEBSOCKET_HANDSHAKE
    );
    const websocketAdmissionRateLimitPreHandler = createHttpRateLimitPreHandler(
        RATE_LIMIT_POLICY_IDS.HTTP_WEBSOCKET_ADMISSION
    );
    const authCredentialRateLimitPreHandler = createHttpRateLimitPreHandler(
        RATE_LIMIT_POLICY_IDS.HTTP_AUTH_CREDENTIAL
    );
    const authDeliveryRateLimitPreHandler = createHttpRateLimitPreHandler(
        RATE_LIMIT_POLICY_IDS.HTTP_AUTH_DELIVERY
    );

    fastify.post('/api/ws-admission-ticket', {
        preHandler: [authFlowRateLimitPreHandler, async (request, reply) => {
            if (!request.user?.id || !request.session?.id) {
                return reply.code(401).send({ error: 'Not authenticated' });
            }
        }, websocketAdmissionRateLimitPreHandler]
    }, async (request, reply) => {
        if (request.body !== undefined && (typeof request.body !== 'object' || request.body === null || Object.keys(request.body).length !== 0)) {
            return reply.code(400).send({ error: 'WebSocket admission request body must be empty' });
        }
        const accountAccess = await resolveAccountAccess(request.user.id);
        if (accountAccess.mode === 'denied' || accountAccess.mode === 'password_change_required') {
            return reply.code(403).send({ error: 'Account is not eligible for WebSocket admission' });
        }
        return reply.send(await issueWebSocketAdmissionTicket({
            sessionId: request.session.id,
            userId: request.user.id
        }));
    });

    // Initialize the WebSocket handler system (dynamic import to break circular deps)
    await initHandlerSystem();

    console.log('🔗 Registering WebSocket connection handler...');
    fastify.register(async (fastify) => {
        fastify.get('/ws', {
            websocket: true,
            preHandler: [websocketHandshakeRateLimitPreHandler, async (request, reply) => {
                const ticket = parseWebSocketAdmissionProtocol(request.headers['sec-websocket-protocol']);
                const admission = await consumeWebSocketAdmissionTicket(ticket);
                const accountAccess = await resolveAccountAccess(admission.userId);
                if (accountAccess.mode === 'denied' || accountAccess.mode === 'password_change_required') {
                    return reply.code(403).send({ error: 'Account is not eligible for WebSocket admission' });
                }
                const userRow = await getDb().selectFrom('user').selectAll().where('id', '=', admission.userId).executeTakeFirstOrThrow();
                request.wsAdmissionContext = Object.freeze({
                    sessionId: admission.sessionId,
                    user: shapeAuthenticatedUser(userRow)
                });
            }]
        }, handleWsConnection);
    });
    console.log('✅ WebSocket connection handler registered');

    // Handle errors
    console.log('⚠️ Setting error handler...');
    fastify.setErrorHandler(handleHttpRouteError);
    console.log('✅ Error handler set');



    // Register authentication endpoint with wildcard route as per Better Auth docs
    console.log('🔐 Registering Better Auth handler...');
    fastify.route({
        method: ['GET', 'POST'],
        url: '/api/auth/*',
        async handler(request, reply) {
            try {
                if (!hasCanonicalServerHost(request, canonicalServerOrigin)) {
                    return reply.status(421).send({
                        error: 'Request host does not match the configured server origin.',
                        code: 'AUTH_HOST_MISMATCH'
                    });
                }

                // Construct request URL
                const url = new URL(request.url, canonicalServerOrigin);
                const specificAuthPolicyId = classifyBetterAuthRateLimitPolicy(url.pathname, request.method);
                if (request.method === 'POST' && !specificAuthPolicyId) {
                    await authFlowRateLimitPreHandler(request, reply);
                    if (reply.sent) {
                        return;
                    }
                }
                if (specificAuthPolicyId) {
                    const specificPreHandler = specificAuthPolicyId === RATE_LIMIT_POLICY_IDS.HTTP_AUTH_DELIVERY
                        ? authDeliveryRateLimitPreHandler
                        : authCredentialRateLimitPreHandler;
                    await specificPreHandler(request, reply);
                    if (reply.sent) {
                        return;
                    }
                }
                if (url.pathname === '/api/auth/sign-in/social' || url.pathname.startsWith('/api/auth/callback/')) {
                    const configuredSocialProviders = getConfiguredSocialProviderMetadata();
                    if (configuredSocialProviders.length === 0) {
                        return reply.status(503).send({
                            error: 'Social login providers are not configured on this server.',
                            code: 'SOCIAL_LOGIN_NOT_CONFIGURED'
                        });
                    }
                    const socialLoginEnabled = await getAppFeature('features.socialLogin') === true;
                    if (!socialLoginEnabled) {
                        return reply.status(403).send({
                            error: 'Social login is currently disabled.',
                            code: 'SOCIAL_LOGIN_DISABLED'
                        });
                    }
                    if (!isSocialProvidersRuntimeEnabled()) {
                        return reply.status(503).send({
                            error: 'Social login providers are not active. Configure provider credentials in the admin panel.',
                            code: 'SOCIAL_LOGIN_NOT_ACTIVE'
                        });
                    }
                }

                // Convert Fastify headers to standard Headers object.
                // Client-controlled forwarding headers are dropped here: the auth
                // layer reads the client IP exclusively from
                // CANONICAL_CLIENT_IP_HEADER, which this adapter is the sole writer of.
                const droppedClientHeaders = new Set([
                    'host',
                    'x-forwarded-host',
                    'x-forwarded-proto',
                    'x-forwarded-for',
                    'x-real-ip',
                    CANONICAL_CLIENT_IP_HEADER
                ]);
                const headers = new Headers();
                Object.entries(request.headers).forEach(([key, value]) => {
                    if (!value) {
                        return;
                    }

                    if (droppedClientHeaders.has(key.toLowerCase())) {
                        return;
                    }

                    headers.append(key, value.toString());
                });
                headers.set('host', url.host);
                headers.set('x-forwarded-host', url.host);
                headers.set('x-forwarded-proto', url.protocol.replace(/:$/, ''));
                headers.set(CANONICAL_CLIENT_IP_HEADER, await resolveHttpClientIp(request));

                // Create Fetch API-compatible request
                const req = new Request(url.toString(), {
                    method: request.method,
                    headers,
                    body: request.body ? JSON.stringify(request.body) : undefined,
                });

                // Process authentication request
                const response = await auth.handler(req);

                // Forward response to client
                reply.status(response.status);
                response.headers.forEach((value, key) => reply.header(key, value));
                reply.send(response.body ? await response.text() : null);

            } catch (error) {
                fastify.log.error({ err: error }, 'Authentication Error');
                reply.status(500).send({
                    error: 'Internal authentication error',
                    code: 'AUTH_FAILURE'
                });
            }
        }
    });
    console.log('✅ Better Auth handler registered');

    // Register all other routes
    console.log('🛣️ Registering application routes...');
    fastify.register(routes);
    console.log('✅ Application routes registered');

    return { fastify, useInternalTls };
}

async function listenFastify(fastify, useInternalTls) {
    assertServingRuntime();
    if (startupDrainOutcome()) return STARTUP_DRAINED;
    console.log(`🚀 Starting Fastify server on port ${config.https.listenPort} using ${useInternalTls ? 'HTTPS' : 'HTTP'}...`);

    if (useInternalTls && isHttpsPortHttpRedirectEnabled()) {
        return listenFastifyWithHttpsPortRedirect(fastify);
    }

    return new Promise((resolve, reject) => {
        fastify.listen({ port: config.https.listenPort, host: config.https.listenIp }, (err, address) => {
            if (err) {
                return reject(err);
            }

            console.log(`✅ Fastify server successfully listening on ${address}`);
            logger.info(`Fastify server listening on ${address}`);
            resolve(address);
        });
    });
}

async function listenFastifyWithHttpsPortRedirect(fastify) {
    const edgeServer = createHttpsPortRedirectServer({
        tlsServer: fastify.server,
        canonicalServerOrigin: getCanonicalServerOrigin()
    });
    let edgeListenerStarted = false;

    fastify.addHook('onClose', async () => {
        if (!edgeListenerStarted) return;
        await new Promise((resolve, reject) => {
            edgeServer.close(error => error ? reject(error) : resolve());
        });
    });

    await fastify.ready();
    if (startupDrainOutcome()) return STARTUP_DRAINED;

    return new Promise((resolve, reject) => {
        edgeServer.once('error', reject);
        edgeServer.listen({ port: config.https.listenPort, host: config.https.listenIp }, () => {
            edgeListenerStarted = true;
            edgeServer.off('error', reject);
            const address = `https://${config.https.listenIp}:${config.https.listenPort}`;
            console.log(`✅ Fastify server successfully listening on ${address} with HTTPS-port HTTP redirects`);
            logger.info(`Fastify server listening on ${address}`);
            resolve(address);
        });
    });
}

const WEBSOCKET_HEARTBEAT_INTERVAL_MS = 15 * 1000;
const RUNTIME_AUTHORITY_RECONCILIATION_SWEEP_INTERVAL_MS = 15 * 1000;
const PURGED_ROOM_RUNTIME_SWEEP_INTERVAL_MS = 15 * 1000;

// Half-open sockets (client vanished without TCP FIN: sleep/resume, NAT
// timeout, hard kill) otherwise linger as live peers indefinitely — their
// stale room membership breaks joins/broadcasts for everyone else. A socket
// that misses one full ping interval is terminated; terminate() fires the
// normal 'close' cleanup path.
function startWebSocketHeartbeat(fastify) {
    const handle = setInterval(() => {
        const clients = fastify.websocketServer?.clients;
        if (!clients) {
            return;
        }
        for (const socket of clients) {
            if (socket.isAlive === false) {
                console.warn(`💔 Terminating unresponsive WebSocket (peerId: ${socket.peerId || 'unauthenticated'})`);
                socket.terminate();
                continue;
            }
            socket.isAlive = false;
            if (socket.readyState === 1) {
                socket.ping();
            }
        }
    }, WEBSOCKET_HEARTBEAT_INTERVAL_MS);
    handle.unref();
    return handle;
}

    function startRuntimeAuthorityReconciliationSweep() {
    return startPeriodicSweep({
        name: 'runtimeAuthorityReconciliation',
        intervalMs: RUNTIME_AUTHORITY_RECONCILIATION_SWEEP_INTERVAL_MS,
        summarizeTrace: (result) => `closedSockets=${result.socketResult.closedSocketCount}`,
        runPass: async () => {
            const socketResult = await closeZombiePeerSockets();
            if (socketResult.closedUserCount > 0) {
                console.log(`🧟 Closed ${socketResult.closedSocketCount} zombie socket(s) for ${socketResult.closedUserCount} deleted user(s)`);
            }
            return { socketResult };
        }
    });
}

function startPurgedRoomRuntimeSweep() {
    return startPeriodicSweep({
        name: 'purgedRoomRuntime',
        intervalMs: PURGED_ROOM_RUNTIME_SWEEP_INTERVAL_MS,
        runPass: async () => {
            const liveRoomIds = Array.from(allRooms.entries())
                .filter(([, room]) => room?._isCallRoom !== true)
                .map(([roomId]) => String(roomId));
            if (liveRoomIds.length === 0) {
                return null;
            }
            const rows = await getDb().selectFrom('rooms').select('id').where('id', 'in', liveRoomIds).execute();
            const existingIds = new Set(rows.map((row) => String(row.id)));
            const purgedIds = liveRoomIds.filter((roomId) => !existingIds.has(roomId));
            if (purgedIds.length === 0) {
                return null;
            }
            const detachedRooms = purgedIds.map((roomId) => detachPurgedRoomRuntime(roomId));
            await Promise.all(detachedRooms.map((detached) => closePurgedRoomRuntime(detached)));
            await broadcastRoomsChanged({});
            return { purgedRoomCount: purgedIds.length };
        }
    });
}

const SOCKET_SESSION_REVALIDATION_SWEEP_INTERVAL_MS = 60 * 1000;

function startSocketSessionRevalidationSweep() {
    return startPeriodicSweep({
        name: 'socketSessionRevalidation',
        intervalMs: SOCKET_SESSION_REVALIDATION_SWEEP_INTERVAL_MS,
        runPass: async () => {
            const result = await closeSocketsWithRevokedSessions();
            if (result.closedPeerCount > 0) {
                console.warn(`🔐 Closed ${result.closedPeerCount} socket(s) whose session was revoked or ended`);
            }
            return result;
        }
    });
}

const RECOVERY_OPAQUE_SESSION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const ACCOUNT_DELETION_SWEEP_INTERVAL_MS = 15 * 1000;

function startRecoveryOpaqueSessionSweep() {
    return startPeriodicSweep({
        name: 'recoveryOpaqueSession',
        intervalMs: RECOVERY_OPAQUE_SESSION_SWEEP_INTERVAL_MS,
        runPass: async () => {
            const result = await settleExpiredRecoveryOpaqueSessions();
            if (result.deletedRegistrationCount > 0 || result.settledLoginCount > 0) {
                console.log(`🧹 Settled expired E2EE recovery ceremonies: registrations=${result.deletedRegistrationCount} logins=${result.settledLoginCount}`);
            }
            return result;
        }
    });
}

function startPendingAccountDeletionSweep() {
  const reconciler = createPendingAccountDeletionReconciler({ batchSize: ACCOUNT_DELETION_RECONCILIATION_BATCH_SIZE });
  return startPeriodicSweep({
    name: 'pendingAccountDeletion',
    intervalMs: ACCOUNT_DELETION_SWEEP_INTERVAL_MS,
    initialPass: 'scheduled',
    summarizeTrace: (result) => `checkedJobs=${result.checkedCount} completedJobs=${result.completedCount} hasMore=${result.hasMore}`,
    runPass: async () => {
      const result = await reconciler.runPass();
      if (result.completedCount > 0) {
        console.log(`🧹 Completed ${result.completedCount} secure account deletion job(s)`);
      }
      return result;
    }
  });
}

const ENCRYPTED_HISTORY_RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

function startEncryptedHistoryRetentionSweep() {
    return startPeriodicSweep({
        name: 'encryptedHistoryRetention',
        intervalMs: ENCRYPTED_HISTORY_RETENTION_SWEEP_INTERVAL_MS,
        runPass: async () => {
            const result = await purgeExpiredEncryptedHistory();
            if (result.deletedRows > 0) {
                console.log(`🧹 Purged ${result.deletedRows} E2EE history event(s) past retention`);
            }
            return result;
        }
    });
}

function startProtocolControlRetentionSweep() {
    return startPeriodicSweep({
        name: 'protocolControlRetention',
        intervalMs: ENCRYPTED_HISTORY_RETENTION_SWEEP_INTERVAL_MS,
        runPass: async () => {
            const result = await purgeExpiredEncryptedRoomProtocolControlEvents();
            if (result.deletedRows > 0) {
                console.log(`🧹 Purged ${result.deletedRows} E2EE protocol-control event(s) past retention`);
            }
            return result;
        }
    });
}

function startHistoryTransferSettlementSweep() {
    return startPeriodicSweep({
        name: 'historyTransferSettlement',
        intervalMs: ENCRYPTED_HISTORY_RETENTION_SWEEP_INTERVAL_MS,
        runPass: async () => {
            const result = await purgeSettledHistoryTransferRequests();
            if (result.settledRows > 0 || result.failedRows > 0 || result.deletedRows > 0) {
                console.log(`🧹 Settled E2EE history-transfer requests: expired=${result.settledRows} failed=${result.failedRows} deleted=${result.deletedRows}`);
            }
            return result;
        }
    });
}

function startAttachmentDownloadTicketRetentionSweep() {
    return startPeriodicSweep({
        name: 'attachmentDownloadTicketRetention',
        intervalMs: ENCRYPTED_HISTORY_RETENTION_SWEEP_INTERVAL_MS,
        runPass: async () => {
            const result = await purgeExpiredAttachmentDownloadTickets();
            if (result.deletedRows > 0) {
                console.log(`🧹 Purged ${result.deletedRows} expired E2EE attachment download ticket(s)`);
            }
            return result;
        }
    });
}

const PRIVATE_ROOM_RESERVATION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

// private-room create reservations carry a hard deadline. The consume-time gate
// refuses an expired one but cannot retire it (its throw rolls back its own transaction),
// so this sweep is the only authority that abandons the dead reservation, takes its room
// out of `pending`, and releases the DM pair key it was holding.
function startPrivateRoomReservationRetentionSweep() {
    return startPeriodicSweep({
        name: 'privateRoomReservationRetention',
        intervalMs: PRIVATE_ROOM_RESERVATION_SWEEP_INTERVAL_MS,
        runPass: async () => {
            const result = await purgeExpiredPrivateRoomReservations();
            if (result.abandonedOperationIds.length > 0) {
                console.log(`🧹 Abandoned ${result.abandonedOperationIds.length} expired private-room create reservation(s)`);
            }
            if (result.purgedOperationIds.length > 0) {
                console.log(
                    `🧹 Purged ${result.purgedOperationIds.length} retained private-room reservation(s) and `
                    + `${result.deletedAuditRowCount} audit row(s)`
                );
            }
            return result;
        }
    });
}

const STALE_CONVERSATION_CALL_SWEEP_INTERVAL_MS = 60 * 1000;
const TELEMETRY_RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

    function startStaleConversationCallSweep() {
    return startPeriodicSweep({
        name: 'staleConversationCall',
        intervalMs: STALE_CONVERSATION_CALL_SWEEP_INTERVAL_MS,
        runPass: async () => {
            const result = await sweepStaleConversationCalls();
            if (result.endedCount > 0) {
                console.log(`🧹 Ended ${result.endedCount} aged conversation call(s) with no joined peers`);
            }
            return result;
        }
    });
}

function startTelemetryRetentionSweep() {
    return startPeriodicSweep({
        name: 'telemetryRetention',
        intervalMs: TELEMETRY_RETENTION_SWEEP_INTERVAL_MS,
        runPass: async () => {
            const daysToKeep = await getRuntimeConfigValue('telemetry.retentionDays');
            const telemetryDb = await import('./lib/telemetryDb.js');
            const options = telemetryDb.normalizeTelemetryCleanupBody({ daysToKeep });
            const { deleted, hasMore } = await telemetryDb.cleanOldTelemetry({ ...options, actorId: null });
            logger.debug('Telemetry retention sweep completed', { daysToKeep, deleted });
            return { deleted, hasMore };
        }
    });
}

const AUDIT_LOG_RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

function startLinkPreviewMaintenanceSweep() {
    return startPeriodicSweep({
        name: LINK_PREVIEW_MAINTENANCE_SWEEP,
        intervalMs: 60000,
        runPass: async ({ signal }) => {
            const result = await linkPreviewService.runMaintenancePass({ signal, publishLinkPreview: publishForumLinkPreview });
            if (result.deletedRows || result.generated) logger.debug('Link preview maintenance completed', result);
            return result;
        }
    });
}

function startAuditLogRetentionSweep() {
    return startPeriodicSweep({
        name: 'auditLogRetention',
        intervalMs: AUDIT_LOG_RETENTION_SWEEP_INTERVAL_MS,
        summarizeTrace: (result) => `deletedRows=${result.deletedRows} hasMore=${result.hasMore}`,
        runPass: async () => {
            const daysToKeep = await getRuntimeConfigValue('audit.retentionDays');
            const result = await cleanOldLogs(daysToKeep);
            if (result.deletedRows > 0) {
                console.log(`🧹 Purged ${result.deletedRows} audit log row(s) past retention`);
            }
            return result;
        }
    });
}

export async function bootstrapServer() {
    console.log('🚀 Main server startup sequence beginning...');

    try {
        let fastify;
        let useInternalTls;
        const operations = [
            initializeServerState,
            ensureSelfHostedTlsBeforeFastifyStartup,
            async () => {
                const server = await createFastifyServer();
                if (server === STARTUP_DRAINED) return STARTUP_DRAINED;
                ({ fastify, useInternalTls } = server);
                return server;
            },
            startServer,
            () => initializeAuthorityTransitionsForRuntime({ runtimeId: runtime.servingRuntimeGuard.runtimeId, assertCurrent: assertServingRuntime }),
            startAuthorityTransitionExpiry,
            () => listenFastify(fastify, useInternalTls),
            async () => {
                const services = await startSelfHostedServices({ fastify });
                if (services === STARTUP_DRAINED) return STARTUP_DRAINED;
                runtime.selfHostedServices = services;
                return services;
            },
            () => { runtime.webSocketHeartbeat = startWebSocketHeartbeat(fastify); },
            startPendingAccountDeletionSweep,
            startRecoveryOpaqueSessionSweep,
            startEncryptedHistoryRetentionSweep,
            startProtocolControlRetentionSweep,
            startHistoryTransferSettlementSweep,
            startAttachmentDownloadTicketRetentionSweep,
            startPrivateRoomReservationRetentionSweep,
            () => startPeriodicSweep({ name: 'uploadStorage', intervalMs: 600000, initialPass: 'scheduled', runPass: async () => { await sweepUploadStaging(); await sweepUnlinkedBlobs({ olderThanMs: 3600000 }); } }),
            startRuntimeAuthorityReconciliationSweep,
            startPurgedRoomRuntimeSweep,
            startSocketSessionRevalidationSweep,
            startStaleConversationCallSweep,
            startTelemetryRetentionSweep,
            startAuditLogRetentionSweep,
            startLinkPreviewMaintenanceSweep
        ];
        for (const operation of operations) {
            const settlement = await runStartupOperation(operation);
            if (settlement === STARTUP_DRAINED) {
                await shutdownServerResources('startup-drained');
                logger.debug('Server startup drained');
                return STARTUP_DRAINED;
            }
        }
        return fastify;
    } catch (error) {
        let startupError = error;
        try {
            await shutdownServerResources('startup-failure');
        } catch (cleanupError) {
            startupError = new AggregateError([error, cleanupError], 'Server startup and teardown failed', { cause: error });
        }
        console.error('❌ Failed to start server:', startupError);
        console.error('Stack trace:', startupError.stack);
        throw startupError;
    }
}

function isServerEntrypoint() {
    const argvEntrypoint = process.argv[1] ? path.resolve(process.argv[1]) : null;
    if (argvEntrypoint === __filename) {
        return true;
    }

    const pm2Entrypoint = process.env.pm_exec_path ? path.resolve(process.env.pm_exec_path) : null;
    return pm2Entrypoint === __filename;
}

if (isServerEntrypoint()) {
    bootstrapServer().then(
        result => { if (result === STARTUP_DRAINED) process.exit(serverShutdownErrors.size ? 1 : 0); },
        () => process.exit(1)
    );
}
