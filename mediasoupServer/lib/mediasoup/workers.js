import utils from "../utils.js";
import mediasoup from 'mediasoup';
import Logger from '../Logger.js';
import config from '../../config.js';
import { STARTUP_DRAINED, startupDrainOutcome } from '../../serverRuntime.js';
import { EventEmitter } from 'events';
import { createWorkerStatsCollectionOwner } from './createWorkerStatsCollectionOwner.js';
import mediasoupWorkerBuildAuthority from './mediasoupWorkerBuildAuthority.cjs';

const logger = new Logger('workers');
const { readValidatedMediasoupWorkerReceipt } = mediasoupWorkerBuildAuthority;

let mediasoupWorkers = [];

// Worker monitoring configuration
const WORKER_STATS_INTERVAL = 30000; // 30 seconds
const CPU_WARNING_THRESHOLD = 70;
const CPU_CRITICAL_THRESHOLD = 90;

// Event emitter for worker stats
const workerMonitor = new EventEmitter();
let monitoringInterval = null;
let workerStats = new Map();
let workerGeneration = 0;

const MONITOR_EVENT_NAMES = ['workerStats', 'aggregateStats', 'alert'];

const hasWorkerMonitorSubscribers = () => {
    return MONITOR_EVENT_NAMES.some((eventName) => workerMonitor.listenerCount(eventName) > 0);
};

workerMonitor.on('newListener', (eventName) => {
    if (!MONITOR_EVENT_NAMES.includes(eventName)) {
        return;
    }

    queueMicrotask(() => {
        if (hasWorkerMonitorSubscribers()) {
            startWorkerMonitoring({ collectImmediately: false });
        }
    });
});

workerMonitor.on('removeListener', (eventName) => {
    if (MONITOR_EVENT_NAMES.includes(eventName) && !hasWorkerMonitorSubscribers()) {
        stopWorkerMonitoring();
    }
});

/**
 * Start worker resource monitoring
 */
const startWorkerMonitoring = ({ collectImmediately = true } = {}) => {
    if (mediasoupWorkers.length === 0) {
        return;
    }

    if (monitoringInterval) {
        return;
    }

    logger.info('Starting worker resource monitoring');

    monitoringInterval = setInterval(() => {
        void collectWorkerStats().catch((error) => {
            logger.error('Worker resource monitoring collection failed', error);
        });
    }, WORKER_STATS_INTERVAL);

    if (collectImmediately) {
        void collectWorkerStats().catch((error) => {
            logger.error('Initial worker resource monitoring collection failed', error);
        });
    }
};

/**
 * Stop worker resource monitoring
 */
const stopWorkerMonitoring = () => {
    if (monitoringInterval) {
        clearInterval(monitoringInterval);
        monitoringInterval = null;
        logger.info('Worker resource monitoring stopped');
    }
};

/**
 * Collect stats from all workers
 */
const collectWorkerStatsSnapshot = async ({ generation, workers, baseline, isCurrent }) => {
    const timestamp = Date.now();
    const allStats = [];

    for (const worker of workers) {
        try {
            const usage = await worker.getResourceUsage();
            if (!isCurrent()) {
                return [];
            }
            const routerCount = worker.appData.routers?.size || 0;
            const cpuUser = usage.ru_utime || 0;
            const cpuSystem = usage.ru_stime || 0;
            const cpuTotal = cpuUser + cpuSystem;
            const prevStats = baseline.get(worker.pid);
            let cpuPercent = 0;

            if (prevStats) {
                const timeDelta = (timestamp - prevStats.timestamp) / 1000;
                const cpuDelta = cpuTotal - prevStats.cpuTotal;
                cpuPercent = timeDelta > 0 ? (cpuDelta / (timeDelta * 1000)) * 100 : 0;
            }

            const stats = {
                timestamp,
                pid: worker.pid,
                cpuPercent: Math.min(100, Math.max(0, cpuPercent)),
                cpuTotal,
                memoryRss: usage.ru_maxrss || 0,
                routerCount,
                resourceUsage: usage
            };
            allStats.push(stats);
        } catch (error) {
            if (isCurrent()) {
                logger.error(`Failed to get stats for worker ${worker.pid}:`, error);
            }
        }
    }

    if (!isCurrent()) {
        return [];
    }
    return allStats;
};

const commitWorkerStatsSnapshot = (allStats) => {
    const nextWorkerStats = new Map();
    for (const stats of allStats) {
        nextWorkerStats.set(stats.pid, {
            timestamp: stats.timestamp,
            cpuTotal: stats.cpuTotal
        });
        if (stats.cpuPercent >= CPU_CRITICAL_THRESHOLD) {
            logger.error(`Worker ${stats.pid} CPU CRITICAL: ${stats.cpuPercent.toFixed(1)}%`);
            workerMonitor.emit('alert', {
                type: 'cpu_critical',
                pid: stats.pid,
                value: stats.cpuPercent,
                threshold: CPU_CRITICAL_THRESHOLD
            });
        } else if (stats.cpuPercent >= CPU_WARNING_THRESHOLD) {
            logger.warn(`Worker ${stats.pid} CPU WARNING: ${stats.cpuPercent.toFixed(1)}%`);
            workerMonitor.emit('alert', {
                type: 'cpu_warning',
                pid: stats.pid,
                value: stats.cpuPercent,
                threshold: CPU_WARNING_THRESHOLD
            });
        }
        workerMonitor.emit('workerStats', stats);
    }
    workerStats = nextWorkerStats;
    if (allStats.length > 0) {
        const aggregate = {
            timestamp: allStats[0].timestamp,
            workerCount: allStats.length,
            avgCpuPercent: allStats.reduce((sum, s) => sum + s.cpuPercent, 0) / allStats.length,
            maxCpuPercent: Math.max(...allStats.map(s => s.cpuPercent)),
            totalMemoryRss: allStats.reduce((sum, s) => sum + s.memoryRss, 0),
            totalRouters: allStats.reduce((sum, s) => sum + s.routerCount, 0),
            workers: allStats
        };

        workerMonitor.emit('aggregateStats', aggregate);
    }
};

const workerStatsCollectionOwner = createWorkerStatsCollectionOwner({
    getGeneration: () => workerGeneration,
    getWorkers: () => mediasoupWorkers,
    getBaseline: () => workerStats,
    collectSnapshot: collectWorkerStatsSnapshot,
    commitSnapshot: commitWorkerStatsSnapshot
});

const collectWorkerStats = () => workerStatsCollectionOwner.collect();

/**
 * Get current worker stats
 */
const getWorkerStats = async () => {
    return collectWorkerStats();
};

/**
 * Get worker monitor event emitter for external subscriptions
 */
const getWorkerMonitor = () => {
    return workerMonitor;
};

function assertWorkerStartupAdmission() {
    const outcome = startupDrainOutcome();
    if (outcome) logger.debug('Mediasoup worker startup drained');
    return outcome;
}

const createWorkers = async (onFatal) => {
    if (typeof onFatal !== 'function') throw new TypeError('Mediasoup worker creation requires a fatal process callback');
    try {
        if (assertWorkerStartupAdmission()) return STARTUP_DRAINED;
        workerGeneration += 1;
        workerStats = new Map();
        workerStatsCollectionOwner.invalidate();
        logger.info('Starting mediasoup workers creation...');

        const numWorkers = config.mediasoup.numWorkers;
        logger.info(`Running ${numWorkers} mediasoup Workers...`);
        const workerAuthority = readValidatedMediasoupWorkerReceipt();

        for (let i = 0; i < numWorkers; ++i) {
            if (assertWorkerStartupAdmission()) return STARTUP_DRAINED;
            logger.debug(`Creating worker ${i + 1}/${numWorkers}...`);
            const workerOptions = {
                dtlsCertificateFile: config.mediasoup.workerSettings.dtlsCertificateFile,
                dtlsPrivateKeyFile: config.mediasoup.workerSettings.dtlsPrivateKeyFile,
                logLevel: config.mediasoup.workerSettings.logLevel,
                logTags: config.mediasoup.workerSettings.logTags,
                rtcMinPort: Number(config.mediasoup.workerSettings.rtcMinPort),
                rtcMaxPort: Number(config.mediasoup.workerSettings.rtcMaxPort),
                workerBin: workerAuthority.workerPath
            };
            if (config.mediasoup.workerSettings.libwebrtcFieldTrials) {
                workerOptions.libwebrtcFieldTrials = config.mediasoup.workerSettings.libwebrtcFieldTrials;
            }
            const worker = await mediasoup.createWorker(workerOptions);
            logger.info(`Mediasoup Worker created [pid:${worker.pid}]`);

            worker.on('died', error => {
                onFatal('mediasoup worker death', error);
            });

            mediasoupWorkers.push(worker);
            if (assertWorkerStartupAdmission()) return STARTUP_DRAINED;

            const webRtcServerOptions = utils.clone(config.mediasoup.webRtcServerOptions);
            const portIncrement = mediasoupWorkers.length - 1;

            for (const listenInfo of webRtcServerOptions.listenInfos) {
                if (listenInfo.port === undefined || listenInfo.port === null) {
                    logger.error('Port is not defined in webRtcServerOptions.listenInfos!');
                    throw new Error('WebRTC Server port is not configured. Please set the port in config.js');
                }
                listenInfo.port += portIncrement;
            }

            try {
                const webRtcServer = await worker.createWebRtcServer(webRtcServerOptions);
                worker.appData.webRtcServer = webRtcServer;
                if (assertWorkerStartupAdmission()) return STARTUP_DRAINED;
                logger.info(`WebRTC Server created [pid:${worker.pid}]`);
            } catch (webRtcError) {
                logger.error('Failed to create WebRTC Server:', webRtcError);
                throw webRtcError;
            }

        }
        logger.info('Mediasoup Workers created successfully');

        return mediasoupWorkers;
    } catch (error) {
        logger.error('Error creating mediasoup workers:', error);
        throw error;
    }
};

const WORKER_SUBPROCESS_CLOSE_TIMEOUT_MS = 5000;
const workerCloseRetirements = new WeakMap();

const retireWorker = (worker) => {
    if (workerCloseRetirements.has(worker)) return workerCloseRetirements.get(worker);
    const retirement = Promise.resolve().then(async () => {
        if (worker.subprocessClosed) return;
        await new Promise((resolve, reject) => {
            let settled = false;
            let closeReturned = false;
            let subprocessClosed = false;
            let timer;
            const settle = (error) => {
                if (settled) return;
                settled = true;
                worker.removeListener('subprocessclose', onSubprocessClose);
                clearTimeout(timer);
                if (error) reject(error);
                else resolve();
            };
            const onSubprocessClose = () => {
                subprocessClosed = true;
                if (closeReturned) settle();
            };
            worker.once('subprocessclose', onSubprocessClose);
            timer = setTimeout(() => settle(Object.assign(
                new Error(`Mediasoup worker subprocess close timed out [pid:${worker.pid}]`),
                { code: 'MEDIASOUP_WORKER_CLOSE_TIMEOUT', workerPid: worker.pid }
            )), WORKER_SUBPROCESS_CLOSE_TIMEOUT_MS);
            try {
                worker.close();
                closeReturned = true;
                if (subprocessClosed || worker.subprocessClosed) settle();
            } catch (error) {
                settle(error);
            }
        });
    });
    workerCloseRetirements.set(worker, retirement);
    return retirement;
};

const closeWorkers = async () => {
    logger.info('Closing mediasoup workers...');
    workerGeneration += 1;
    workerStats = new Map();
    workerStatsCollectionOwner.invalidate();

    // Stop resource monitoring first
    stopWorkerMonitoring();

    if (mediasoupWorkers.length === 0) {
        logger.info('No mediasoup workers to close');
        return;
    }

    const workers = [...mediasoupWorkers];
    const closePromises = workers.map(async (worker, index) => {
        try {
            logger.debug(`Closing worker ${index + 1}/${workers.length} [pid:${worker.pid}]...`);
            await retireWorker(worker);
            logger.info(`Worker closed [pid:${worker.pid}]`);
        } catch (error) {
            logger.error(`Error closing worker [pid:${worker.pid}]:`, error);
            throw error;
        }
    });

    const outcomes = await Promise.allSettled(closePromises);
    const failures = outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason);
    const closedWorkers = new Set(workers.filter((_worker, index) => outcomes[index].status === 'fulfilled'));
    mediasoupWorkers = mediasoupWorkers.filter(worker => !closedWorkers.has(worker));
    if (failures.length) throw new AggregateError(failures, 'Mediasoup worker shutdown failed');
    logger.info('All mediasoup workers closed');
};

// Get current workers (for external access)
const getWorkers = () => {
    return mediasoupWorkers;
};

/**
 * Get resource usage for a single worker with high-resolution round-trip timing.
 * Used by the correlation sampler to measure control-channel latency per worker.
 *
 * @param {import('mediasoup').Worker} worker
 * @returns {Promise<{ usage: object, roundTripMs: number }>}
 */
const getWorkerResourceUsageWithTiming = async (worker) => {
    const start = process.hrtime.bigint();
    const usage = await worker.getResourceUsage();
    const roundTripMs = Number(process.hrtime.bigint() - start) / 1e6;
    return { usage, roundTripMs };
};

export {
    createWorkers,
    closeWorkers,
    getWorkers,
    getWorkerResourceUsageWithTiming,
    startWorkerMonitoring,
    stopWorkerMonitoring,
    getWorkerStats,
    getWorkerMonitor
}
