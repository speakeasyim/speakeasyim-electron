// serverRuntime.js
// A singleton object that modules can share to store runtime globals like
// mediasoupWorkers.  We avoid circular requires by having other modules import
// this shared object rather than requiring server.js directly.

export const STARTUP_DRAINED = Object.freeze({ status: 'drained' });

const runtime = {
    mediasoupWorkers: [],
    fastify: null,
    servingRuntimeGuard: null,
    servingRuntimeOwnershipLost: false,
    servingRuntimeDraining: false,
    serverStartEpochMs: Date.now() - Math.floor(process.uptime() * 1000),
    servingRuntimeStopping: false,
    webSocketHeartbeat: null,
    selfHostedServices: null,
    selfHostedHttpServer: null,
    servedTlsCertificate: null,
    servedTlsSelection: null,
    servedTlsPrivateKey: null,
    selfHostedAutomationTimer: null,
    selfHostedDdnsRefreshTimer: null
};

export function startupDrainOutcome() {
    if (runtime.servingRuntimeOwnershipLost) {
        throw Object.assign(new Error('Serving runtime ownership was lost'), { code: 'SERVING_RUNTIME_OWNERSHIP_LOST' });
    }
    return runtime.servingRuntimeDraining || runtime.servingRuntimeStopping ? STARTUP_DRAINED : null;
}

export default runtime;
