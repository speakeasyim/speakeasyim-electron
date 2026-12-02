import { filterRoomTelemetryRows } from './conversationAccessService.js';
import { cpus, loadavg } from 'os';
import { monitorEventLoopDelay } from 'perf_hooks';
import runtime from '../serverRuntime.js';
import { countRoomMedia, isActiveMonitoringRoom } from './monitoringRoomStats.js';
import { allRooms } from './mediasoup/roomManager.js';
import { peerConnections } from './mediasoup/peerManager.js';
import { getWorkerStats, getWorkers, getWorkerResourceUsageWithTiming } from './mediasoup/workers.js';
import { getActualDbType, getRawConnection } from './kyselyDb.js';
import * as telemetryDb from './telemetryDb.js';
import { reduceMediaScoreToNumber } from './mediasoup/reduceMediaScore.js';
import Logger from './Logger.js';
import { sanitizeData } from './dataSanitizer.js';
import {
    assertServerDiagnosticsCorrelation,
    assertServerDiagnosticsFeed
} from '../../shared/serverDiagnosticsContract.mjs';

export const SERVER_DIAGNOSTICS_SAMPLE_INTERVAL_MS = 5000;
export const SERVER_DIAGNOSTICS_MAX_HISTORY_SAMPLES = 180;
export const SERVER_DIAGNOSTICS_DEFAULT_HISTORY_LIMIT = 36;

const TELEMETRY_CACHE_TTL_MS = 30000;
const VALID_ERROR_TYPES = new Set(['http5xx', 'websocket', 'process']);
const DIAGNOSTICS_TRACE_ENABLED = process.env.SERVER_DIAGNOSTICS_TRACE === '1';
const logger = new Logger('ServerDiagnostics');

const eventLoopDelayHistogram = monitorEventLoopDelay({ resolution: 20 });
eventLoopDelayHistogram.enable();

let samplerHandle = null;
let latestSnapshot = null;
let activeCollectionPromise = null;
let samplerGeneration = 0;
let samplerState = Object.freeze({
    schedule: 'stopped',
    collection: 'pending',
    lastSuccessAt: null,
    lastFailureAt: null
});
let rawConnectionCache = null;
let telemetryCache = {
    fetchedAt: 0,
    value: { rooms: [], status: 'ok' }
};
let history = [];
let lastCpuSample = {
    usage: process.cpuUsage(),
    time: process.hrtime.bigint()
};
let errorCounters = {
    http5xx: 0,
    websocket: 0,
    process: 0
};
let lastErrorRateBaseline = {
    time: Date.now(),
    counts: { ...errorCounters }
};

function updateSamplerState(current, updates) {
    return Object.freeze({ ...current, ...updates });
}

function reportCollectionFailure(message, error, details = {}) {
    logger.error(message, sanitizeData({
        ...details,
        error: error?.message || String(error)
    }));
}

function toFiniteNumber(value, fallback = 0) {
    const numericValue = Number(value);
    return Number.isFinite(numericValue) ? numericValue : fallback;
}

function roundTo(value, places = 1) {
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) {
        return 0;
    }

    return Number(numericValue.toFixed(places));
}

function bytesToMb(value) {
    return roundTo(toFiniteNumber(value) / 1024 / 1024, 1);
}

function toCount(value) {
    return Math.max(0, Math.round(toFiniteNumber(value)));
}

function getCpuCoreCount() {
    return Math.max(1, cpus()?.length || 1);
}

function sampleNodeCpuPercent() {
    const currentUsage = process.cpuUsage();
    const currentTime = process.hrtime.bigint();
    const elapsedMicros = Number(currentTime - lastCpuSample.time) / 1000;
    const cpuMicros =
        (currentUsage.user - lastCpuSample.usage.user) +
        (currentUsage.system - lastCpuSample.usage.system);

    lastCpuSample = {
        usage: currentUsage,
        time: currentTime
    };

    if (!Number.isFinite(elapsedMicros) || elapsedMicros <= 0) {
        return 0;
    }

    return roundTo((cpuMicros / (elapsedMicros * getCpuCoreCount())) * 100, 1);
}

function readEventLoopDelayWindow() {
    const toMs = (value) => roundTo(value / 1e6, 1);
    const sampleCount = eventLoopDelayHistogram.count;
    const window = sampleCount > 0
        ? {
            sampleCount,
            minMs: toMs(eventLoopDelayHistogram.min),
            meanMs: toMs(eventLoopDelayHistogram.mean),
            maxMs: toMs(eventLoopDelayHistogram.max),
            p50Ms: toMs(eventLoopDelayHistogram.percentile(50)),
            p99Ms: toMs(eventLoopDelayHistogram.percentile(99))
        }
        : { sampleCount: 0, minMs: 0, meanMs: 0, maxMs: 0, p50Ms: 0, p99Ms: 0 };
    eventLoopDelayHistogram.reset();
    return window;
}

function isScreenShareProducer(producer) {
    return producer?.appData?.share === true;
}

async function collectRoomSamples() {
    return Promise.all(Array.from(allRooms, async ([roomId, room]) => {
        const producers = Array.from(room._producers?.values() ?? []);
        const summary = {
            roomId,
            roomName: room._roomName || roomId,
            peerCount: room._peers?.size ?? 0,
            producerCount: producers.length,
            consumerCount: room._consumers?.size ?? 0,
            screenShareCount: producers.filter(isScreenShareProducer).length
        };
        const [producerAggregate, consumerAggregate] = await Promise.all([
            collectProducerMediaAggregate(room),
            collectConsumerMediaAggregate(room)
        ]);
        return { summary, conversationRoomId: room._isCallRoom ? room._conversationRoomId : null, producerAggregate, consumerAggregate };
    }));
}

async function collectProducerMediaAggregate(room) {
    if (!room?._producers || !room?._mediaProducer) {
        return {
            producerBitrateBps: 0,
            producerScoreSum: 0,
            producerScoreCount: 0,
            totalPacketsLost: 0,
            totalPliCount: 0
        };
    }

    const entries = Array.from(room._producers.entries());
    const stats = await Promise.all(entries.map(async ([producerId]) => {
        const result = await room._mediaProducer.getProducerStats(producerId);
        if (result.outcome === 'refused') return null;
        const inbound = result.stats.filter((stat) => stat.type === 'inbound-rtp');
        return {
            producerBitrateBps: inbound.reduce((sum, stat) => sum + toFiniteNumber(stat.bitrate), 0),
            producerScore: reduceMediaScoreToNumber(result.score),
            totalPacketsLost: inbound.reduce((sum, stat) => sum + toCount(stat.packetsLost), 0),
            totalPliCount: inbound.reduce((sum, stat) => sum + toCount(stat.pliCount), 0)
        };
    }));

    return stats.filter(Boolean).reduce((aggregate, entry) => {
        aggregate.producerBitrateBps += entry.producerBitrateBps;
        aggregate.totalPacketsLost += entry.totalPacketsLost;
        aggregate.totalPliCount += entry.totalPliCount;

        if (entry.producerScore !== null) {
            aggregate.producerScoreSum += entry.producerScore;
            aggregate.producerScoreCount += 1;
        }

        return aggregate;
    }, {
        producerBitrateBps: 0,
        producerScoreSum: 0,
        producerScoreCount: 0,
        totalPacketsLost: 0,
        totalPliCount: 0
    });
}

async function collectConsumerMediaAggregate(room) {
    if (!room?._consumers || !room?._mediaConsumer) {
        return {
            consumerBitrateBps: 0,
            consumerScoreSum: 0,
            consumerScoreCount: 0,
            totalPacketsLost: 0
        };
    }

    const entries = Array.from(room._consumers.entries());
    const stats = await Promise.all(entries.map(async ([consumerId]) => {
        const result = await room._mediaConsumer.getConsumerStats(consumerId);
        if (result.outcome === 'refused') return null;
        const outbound = result.stats.find((stat) => stat.type === 'outbound-rtp');
        return {
            consumerBitrateBps: toFiniteNumber(outbound?.bitrate),
            consumerScore: reduceMediaScoreToNumber(result.score),
            totalPacketsLost: toCount(outbound?.packetsLost)
        };
    }));

    return stats.filter(Boolean).reduce((aggregate, entry) => {
        aggregate.consumerBitrateBps += entry.consumerBitrateBps;
        aggregate.totalPacketsLost += entry.totalPacketsLost;

        if (entry.consumerScore !== null) {
            aggregate.consumerScoreSum += entry.consumerScore;
            aggregate.consumerScoreCount += 1;
        }

        return aggregate;
    }, {
        consumerBitrateBps: 0,
        consumerScoreSum: 0,
        consumerScoreCount: 0,
        totalPacketsLost: 0
    });
}

function sumMediaSamples(mediaAggregates) {
    const totals = {
        producerBitrateBps: 0,
        consumerBitrateBps: 0,
        producerScoreSum: 0,
        producerScoreCount: 0,
        consumerScoreSum: 0,
        consumerScoreCount: 0,
        totalPacketsLost: 0,
        totalPliCount: 0
    };

    for (const aggregate of mediaAggregates) {
        const producerAggregate = aggregate.producerAggregate;
        const consumerAggregate = aggregate.consumerAggregate;

        totals.producerBitrateBps += producerAggregate.producerBitrateBps;
        totals.consumerBitrateBps += consumerAggregate.consumerBitrateBps;
        totals.producerScoreSum += producerAggregate.producerScoreSum;
        totals.producerScoreCount += producerAggregate.producerScoreCount;
        totals.consumerScoreSum += consumerAggregate.consumerScoreSum;
        totals.consumerScoreCount += consumerAggregate.consumerScoreCount;
        totals.totalPacketsLost += producerAggregate.totalPacketsLost + consumerAggregate.totalPacketsLost;
        totals.totalPliCount += producerAggregate.totalPliCount;
    }

    return totals;
}

async function getDatabaseSummary() {
    const dbType = getActualDbType() || 'unknown';

    if (!rawConnectionCache) {
        try {
            rawConnectionCache = await getRawConnection();
        } catch {
            rawConnectionCache = null;
        }
    }

    if (dbType !== 'postgres' || !rawConnectionCache) {
        return {
            type: dbType,
            totalConnections: dbType === 'sqlite' ? 1 : 0,
            idleConnections: dbType === 'postgres' ? 0 : null,
            waitingClients: 0,
            maxConnections: dbType === 'postgres'
                ? null
                : (dbType === 'sqlite' ? 1 : null)
        };
    }

    return {
        type: 'postgres',
        totalConnections: toCount(rawConnectionCache.totalCount),
        idleConnections: toCount(rawConnectionCache.idleCount),
        waitingClients: toCount(rawConnectionCache.waitingCount),
        maxConnections: rawConnectionCache.options?.max
            ? toCount(rawConnectionCache.options.max)
            : null
    };
}

async function getTelemetrySummary(nowMs = Date.now()) {
    if ((nowMs - telemetryCache.fetchedAt) < TELEMETRY_CACHE_TTL_MS) {
        return telemetryCache.value;
    }

    try {
        telemetryCache = { fetchedAt: nowMs, value: { rooms: await telemetryDb.getTelemetryRoomStats(), status: 'ok' } };
    } catch (error) {
        reportCollectionFailure('Telemetry summary unavailable', error);
        telemetryCache = { fetchedAt: nowMs, value: { rooms: [], status: 'unavailable' } };
    }

    return telemetryCache.value;
}

function snapshotErrorRates(nowMs = Date.now()) {
    const elapsedMs = Math.max(1, nowMs - lastErrorRateBaseline.time);
    const recentBreakdown = {};
    let recentTotal = 0;
    let total = 0;

    for (const errorType of VALID_ERROR_TYPES) {
        const currentCount = toCount(errorCounters[errorType]);
        const previousCount = toCount(lastErrorRateBaseline.counts[errorType]);
        const delta = Math.max(0, currentCount - previousCount);

        recentBreakdown[errorType] = delta;
        recentTotal += delta;
        total += currentCount;
    }

    lastErrorRateBaseline = {
        time: nowMs,
        counts: { ...errorCounters }
    };

    return {
        total,
        recentCount: recentTotal,
        perMinute: roundTo((recentTotal * 60000) / elapsedMs, 2),
        breakdown: { ...errorCounters },
        recentBreakdown
    };
}

function collectHistorySample(snapshot) {
    return {
        timestamp: snapshot.timestamp,
        nodeCpuPercent: snapshot.system.nodeCpuPercent,
        totalMemoryMb: snapshot.system.totalMemoryMb,
        socketRoomIds: snapshot.connections.filter(peer => peer.websocket).map(peer => peer.roomIds),
        rooms: snapshot.roomSamples.filter(row => isActiveMonitoringRoom(row.summary)).map(row => ({
            roomId: row.summary.roomId, conversationRoomId: row.conversationRoomId, producerBitrateBps: row.producerAggregate.producerBitrateBps
        })),
        errorRatePerMinute: snapshot.errors.perMinute,
        eventLoopLagMs: snapshot.system.eventLoopLagMs,
        eventLoopDelayMaxMs: snapshot.system.eventLoopDelay.maxMs,
        eventLoopDelayP99Ms: snapshot.system.eventLoopDelay.p99Ms
    };
}

export function determineMediaHealth({ eventLoopLagMs, avgProducerScore, avgConsumerScore, totalPacketsLost, producerCount, consumerCount }) {
    const producerDegraded = Number.isFinite(avgProducerScore) && avgProducerScore < 5;
    const consumerDegraded = Number.isFinite(avgConsumerScore) && avgConsumerScore < 5;
    if (eventLoopLagMs >= 75 || totalPacketsLost >= 500 || producerDegraded || consumerDegraded) {
        return 'degraded';
    }

    const producerWarning = Number.isFinite(avgProducerScore) && avgProducerScore < 8;
    const consumerWarning = Number.isFinite(avgConsumerScore) && avgConsumerScore < 8;
    if (eventLoopLagMs >= 40 || totalPacketsLost >= 100 || producerWarning || consumerWarning) {
        return 'warning';
    }

    if ((producerCount > 0 && avgProducerScore === null) || (consumerCount > 0 && avgConsumerScore === null)) return 'unknown';
    return 'healthy';
}

async function collectServerDiagnosticsSnapshot() {
    const nowMs = Date.now();
    const [workerStats, database, telemetry] = await Promise.all([
        getWorkerStats().catch(() => []),
        getDatabaseSummary(),
        getTelemetrySummary(nowMs)
    ]);
    const eventLoopDelay = readEventLoopDelayWindow();
    const eventLoopLagMs = eventLoopDelay.meanMs;

    const roomSamples = await collectRoomSamples();
    const nodeMemory = process.memoryUsage();
    const workerMemoryMb = roundTo(
        workerStats.reduce((sum, worker) => sum + (toFiniteNumber(worker.memoryRss) / 1024 / 1024), 0),
        1
    );
    const totalMemoryMb = roundTo(bytesToMb(nodeMemory.rss) + workerMemoryMb, 1);
    const avgWorkerCpuPercent = workerStats.length > 0
        ? roundTo(workerStats.reduce((sum, worker) => sum + toFiniteNumber(worker.cpuPercent), 0) / workerStats.length, 1)
        : 0;
    const maxWorkerCpuPercent = workerStats.length > 0
        ? roundTo(Math.max(...workerStats.map((worker) => toFiniteNumber(worker.cpuPercent))), 1)
        : 0;
    const clients = runtime.fastify?.websocketServer?.clients;
    const connections = Array.from(peerConnections.values(), peer => ({
        userId: peer.user?.id,
        roomIds: [...new Set([peer.roomId, ...peer.mediaPeers.values()].filter(Boolean))],
        websocket: clients ? clients.has(peer.socket) : true
    }));
    const errors = snapshotErrorRates(nowMs);

    return {
        timestamp: nowMs,
        intervalMs: SERVER_DIAGNOSTICS_SAMPLE_INTERVAL_MS,
        uptimeSeconds: roundTo(process.uptime(), 1),
        system: {
            nodeCpuPercent: sampleNodeCpuPercent(),
            workerAvgCpuPercent: avgWorkerCpuPercent,
            workerMaxCpuPercent: maxWorkerCpuPercent,
            workerCount: workerStats.length,
            eventLoopLagMs,
            eventLoopDelay,
            totalMemoryMb,
            workerMemoryMb,
            loadAverage: loadavg().map((value) => roundTo(value, 2)),
            nodeMemory: {
                rssMb: bytesToMb(nodeMemory.rss),
                heapUsedMb: bytesToMb(nodeMemory.heapUsed),
                heapTotalMb: bytesToMb(nodeMemory.heapTotal),
                externalMb: bytesToMb(nodeMemory.external)
            }
        },
        connections,
        roomSamples,
        database,
        telemetry,
        errors
    };
}

export function collectAndStoreSnapshot() {
    if (activeCollectionPromise) {
        return activeCollectionPromise;
    }

    const generation = samplerGeneration;
    samplerState = updateSamplerState(samplerState, { collection: 'pending' });
    const collectionPromise = (async () => {
        try {
            const snapshot = await collectServerDiagnosticsSnapshot();
            if (DIAGNOSTICS_TRACE_ENABLED) {
                const delay = snapshot.system.eventLoopDelay;
                console.log(`[ServerDiagnostics] eventLoopDelay p50Ms=${delay.p50Ms} p99Ms=${delay.p99Ms} maxMs=${delay.maxMs} sampleCount=${delay.sampleCount}`);
            }
            if (generation === samplerGeneration) {
                latestSnapshot = snapshot;
                history.push(collectHistorySample(snapshot));
                if (history.length > SERVER_DIAGNOSTICS_MAX_HISTORY_SAMPLES) {
                    history = history.slice(-SERVER_DIAGNOSTICS_MAX_HISTORY_SAMPLES);
                }
                samplerState = updateSamplerState(samplerState, {
                    collection: 'healthy',
                    lastSuccessAt: Date.now()
                });
            }
            return snapshot;
        } catch (error) {
            if (generation === samplerGeneration) {
                samplerState = updateSamplerState(samplerState, {
                    collection: 'failed',
                    lastFailureAt: Date.now()
                });
            }
            throw error;
        }
    })();
    activeCollectionPromise = collectionPromise;
    void collectionPromise.catch((error) => {
        reportCollectionFailure('Server diagnostics collection failed', error);
    });

    const clearOwner = () => {
        if (activeCollectionPromise === collectionPromise) {
            activeCollectionPromise = null;
        }
    };
    void collectionPromise.then(clearOwner, clearOwner);
    return collectionPromise;
}

function normalizeHistoryLimit(limit = SERVER_DIAGNOSTICS_DEFAULT_HISTORY_LIMIT) {
    const parsed = Number.parseInt(limit, 10);

    if (!Number.isFinite(parsed)) {
        return SERVER_DIAGNOSTICS_DEFAULT_HISTORY_LIMIT;
    }

    return Math.max(1, Math.min(SERVER_DIAGNOSTICS_MAX_HISTORY_SAMPLES, parsed));
}

export function ensureServerDiagnosticsSampler() {
    if (samplerHandle) {
        return;
    }

    if (process.env.DISABLE_SERVER_DIAGNOSTICS_SAMPLER === '1') {
        samplerState = updateSamplerState(samplerState, { schedule: 'disabled' });
        return;
    }

    samplerGeneration += 1;
    samplerState = updateSamplerState(samplerState, { schedule: 'running' });
    samplerHandle = setInterval(() => {
        collectAndStoreSnapshot();
    }, SERVER_DIAGNOSTICS_SAMPLE_INTERVAL_MS);

    samplerHandle.unref?.();
    collectAndStoreSnapshot();
}

export function stopServerDiagnosticsSampler() {
    samplerGeneration += 1;
    if (samplerHandle) {
        clearInterval(samplerHandle);
    }
    samplerHandle = null;
    samplerState = updateSamplerState(samplerState, { schedule: 'stopped' });
}

export async function getServerDiagnosticsSamples(options = {}) {
    const {
        historyLimit = SERVER_DIAGNOSTICS_DEFAULT_HISTORY_LIMIT
    } = options;

    ensureServerDiagnosticsSampler();

    if (!latestSnapshot) {
        await collectAndStoreSnapshot();
    }

    const normalizedHistoryLimit = normalizeHistoryLimit(historyLimit);

    return {
        intervalMs: SERVER_DIAGNOSTICS_SAMPLE_INTERVAL_MS,
        snapshot: latestSnapshot,
        history: history.slice(-normalizedHistoryLimit),
        sampler: Object.freeze({ ...samplerState })
    };
}

export function recordServerDiagnosticsError(type = 'process') {
    if (!VALID_ERROR_TYPES.has(type)) {
        return;
    }

    errorCounters[type] = toCount(errorCounters[type]) + 1;
}

export function recordServerDiagnosticsHttpResponse(statusCode) {
    if (toCount(statusCode) >= 500) {
        recordServerDiagnosticsError('http5xx');
    }
}

// ---------------------------------------------------------------------------
// High-resolution worker correlation sampler
// Gated by ENABLE_SERVER_DIAGNOSTICS_CORRELATION=1
// ---------------------------------------------------------------------------

const CORRELATION_ENABLED = process.env.ENABLE_SERVER_DIAGNOSTICS_CORRELATION === '1';
const CORRELATION_INTERVAL_MS = Math.max(100, Math.min(
    parseInt(process.env.SERVER_DIAGNOSTICS_CORRELATION_INTERVAL_MS, 10) || 250,
    2000
));
const CORRELATION_BUFFER_SIZE = Math.ceil(60 / (CORRELATION_INTERVAL_MS / 1000));
const CORRELATION_WORKER_TIMEOUT_MS = Math.max(1000, CORRELATION_INTERVAL_MS * 2);

let correlationBuffer = [];
let correlationSamplerHandle = null;
let correlationPrevSamples = new Map();
let activeCorrelationPromise = null;
let correlationGeneration = 0;
const pendingCorrelationWorkerRequests = new Map();
let correlationSamplerState = Object.freeze({
    schedule: 'stopped',
    collection: 'pending',
    lastSuccessAt: null,
    lastFailureAt: null
});

const correlationEventLoopDelayHistogram = monitorEventLoopDelay({ resolution: 20 });
correlationEventLoopDelayHistogram.enable();

function readCorrelationEventLoopLagMs() {
    const maxMs = correlationEventLoopDelayHistogram.count > 0
        ? correlationEventLoopDelayHistogram.max / 1e6
        : 0;
    correlationEventLoopDelayHistogram.reset();
    return maxMs;
}

function getCorrelationWorkerRequest(worker) {
    const pending = pendingCorrelationWorkerRequests.get(worker);
    if (pending) {
        return pending;
    }
    const request = Promise.resolve().then(() => getWorkerResourceUsageWithTiming(worker));
    pendingCorrelationWorkerRequests.set(worker, request);
    void request.then(
        () => {
            if (pendingCorrelationWorkerRequests.get(worker) === request) {
                pendingCorrelationWorkerRequests.delete(worker);
            }
        },
        () => {
            if (pendingCorrelationWorkerRequests.get(worker) === request) {
                pendingCorrelationWorkerRequests.delete(worker);
            }
        }
    );
    return request;
}

function withCorrelationWorkerTimeout(request) {
    let timeoutHandle;
    const timeout = new Promise((resolve, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error('Correlation worker resource request timed out')), CORRELATION_WORKER_TIMEOUT_MS);
    });
    return Promise.race([request, timeout]).finally(() => clearTimeout(timeoutHandle));
}

export function collectCorrelationSample() {
    if (activeCorrelationPromise) {
        return activeCorrelationPromise;
    }
    const generation = correlationGeneration;
    correlationSamplerState = updateSamplerState(correlationSamplerState, { collection: 'pending' });
    const collectionPromise = collectCorrelationSampleForGeneration(generation);
    activeCorrelationPromise = collectionPromise;
    void collectionPromise.catch((error) => {
        reportCollectionFailure('Server diagnostics correlation collection failed', error);
    });
    const clearOwner = () => {
        if (activeCorrelationPromise === collectionPromise) {
            activeCorrelationPromise = null;
        }
    };
    void collectionPromise.then(clearOwner, clearOwner);
    return collectionPromise;
}

async function collectCorrelationSampleForGeneration(generation) {
    const ts = Date.now();
    const nodeEventLoopLagMs = readCorrelationEventLoopLagMs();
    const workers = getWorkers();
    const results = await Promise.allSettled(workers.map((worker) => {
        return withCorrelationWorkerTimeout(getCorrelationWorkerRequest(worker));
    }));
    const workerEntries = [];
    const nextPrevSamples = new Map(correlationPrevSamples);
    let failureCount = 0;

    for (let index = 0; index < results.length; index += 1) {
        const result = results[index];
        const worker = workers[index];
        if (result.status === 'rejected') {
            failureCount += 1;
            reportCollectionFailure('Server diagnostics correlation worker collection failed', result.reason, {
                workerPid: worker?.pid ?? null
            });
            continue;
        }
        const { usage, roundTripMs } = result.value;
        const cpuTotalMs = (usage.ru_utime || 0) + (usage.ru_stime || 0);
        const rssKb = usage.ru_maxrss || 0;
        const prev = correlationPrevSamples.get(worker);
        let cpuDeltaMs = 0;
        let cpuPercent = 0;
        if (prev) {
            const wallElapsedMs = ts - prev.ts;
            cpuDeltaMs = cpuTotalMs - prev.cpuTotalMs;
            if (wallElapsedMs > 0) {
                cpuPercent = Math.min(100, Math.max(0, (cpuDeltaMs / wallElapsedMs) * 100));
            }
        }
        nextPrevSamples.set(worker, { cpuTotalMs, ts });
        workerEntries.push({
            pid: worker.pid,
            cpuDeltaMs: roundTo(cpuDeltaMs, 2),
            cpuPercent: roundTo(cpuPercent, 1),
            rssKb,
            controlChannelRoundTripMs: roundTo(roundTripMs, 2)
        });
    }

    if (workers.length > 0 && failureCount === workers.length) {
        if (generation === correlationGeneration) {
            correlationSamplerState = updateSamplerState(correlationSamplerState, {
                collection: 'failed',
                lastFailureAt: Date.now()
            });
        }
        throw new Error('Every correlation worker resource request failed');
    }
    const entry = {
        ts,
        nodeEventLoopLagMs: roundTo(nodeEventLoopLagMs, 2),
        workers: workerEntries
    };

    if (generation === correlationGeneration) {
        correlationPrevSamples = nextPrevSamples;
        correlationBuffer = [...correlationBuffer, entry].slice(-CORRELATION_BUFFER_SIZE);
        correlationSamplerState = updateSamplerState(correlationSamplerState, {
            collection: failureCount > 0 ? 'partial' : 'healthy',
            lastSuccessAt: Date.now(),
            ...(failureCount > 0 ? { lastFailureAt: Date.now() } : {})
        });
    }
    return entry;
}

export function startCorrelationSampler() {
    if (correlationSamplerHandle) {
        return;
    }

    if (!CORRELATION_ENABLED) {
        correlationSamplerState = updateSamplerState(correlationSamplerState, { schedule: 'disabled' });
        return;
    }

    correlationGeneration += 1;
    correlationSamplerState = updateSamplerState(correlationSamplerState, { schedule: 'running' });
    correlationSamplerHandle = setInterval(() => {
        collectCorrelationSample();
    }, CORRELATION_INTERVAL_MS);

    correlationSamplerHandle.unref?.();
    collectCorrelationSample();
}

export async function stopCorrelationSampler() {
    correlationGeneration += 1;
    if (correlationSamplerHandle) {
        clearInterval(correlationSamplerHandle);
    }
    correlationSamplerHandle = null;
    correlationSamplerState = updateSamplerState(correlationSamplerState, { schedule: 'stopped' });
    if (activeCorrelationPromise) {
        await activeCorrelationPromise.then(() => undefined, () => undefined);
    }
}

export function getCorrelationSnapshot() {
    return assertServerDiagnosticsCorrelation({
        enabled: CORRELATION_ENABLED,
        sampleCount: correlationBuffer.length,
        samples: correlationBuffer.slice(),
        sampler: Object.freeze({ ...correlationSamplerState })
    });
}

function projectDiagnosticsSnapshot(snapshot, visibleIds) {
    const { roomSamples, telemetry, connections, ...systemSnapshot } = snapshot;
    const visibleRooms = roomSamples.filter(row => visibleIds.has(row.summary.roomId));
    const summaries = visibleRooms.map(row => row.summary).filter(isActiveMonitoringRoom);
    const counts = countRoomMedia(summaries);
    const mediaTotals = sumMediaSamples(visibleRooms);
    const eventLoopLagMs = snapshot.system.eventLoopLagMs;
    const avgProducerScore = mediaTotals.producerScoreCount > 0
        ? roundTo(mediaTotals.producerScoreSum / mediaTotals.producerScoreCount, 1)
        : null;
    const avgConsumerScore = mediaTotals.consumerScoreCount > 0
        ? roundTo(mediaTotals.consumerScoreSum / mediaTotals.consumerScoreCount, 1)
        : null;
    const visibleConnections = connections.filter(peer => peer.roomIds.some(id => visibleIds.has(id)));
    const stream = telemetryDb.sumTelemetryRoomStats(telemetry.rooms.filter(room => visibleIds.has(room.room_id)));
    return {
        ...systemSnapshot,
        connections: {
            websocketClients: visibleConnections.filter(peer => peer.websocket).length,
            authenticatedPeers: visibleConnections.length,
            connectedUsers: new Set(visibleConnections.map(peer => peer.userId).filter(Boolean)).size
        },
        rooms: {
            total: visibleRooms.length,
            active: summaries.length,
            ...counts,
            activeScreenShares: summaries.reduce((sum, room) => sum + room.screenShareCount, 0),
            summaries
        },
        media: {
            totalProducerBitrateBps: mediaTotals.producerBitrateBps,
            totalConsumerBitrateBps: mediaTotals.consumerBitrateBps,
            avgProducerScore,
            avgConsumerScore,
            totalPacketsLost: mediaTotals.totalPacketsLost,
            totalPliCount: mediaTotals.totalPliCount,
            health: determineMediaHealth({
                eventLoopLagMs,
                avgProducerScore,
                avgConsumerScore,
                totalPacketsLost: mediaTotals.totalPacketsLost,
                producerCount: counts.totalProducers,
                consumerCount: counts.totalConsumers
            })
        },
        telemetry: {
            activeSessions: stream.activeSessions,
            storedSessions: stream.sessions,
            storedSnapshots: stream.snapshots,
            storedEvents: stream.events,
            avgFrameRate: stream.frameRateCount ? roundTo(stream.frameRateSum / stream.frameRateCount, 1) : 0,
            totalHitches: stream.totalHitches,
            totalStreamSeconds: stream.totalStreamSeconds,
            status: telemetry.status
        }
    };
}

export async function filterServerDiagnosticsFeedForViewer(userId, feed) {
    if (feed.snapshot === null) return { ...feed, history: [] };
    const ids = new Set();
    const callConversations = new Map();
    function addSampleRoom(roomId, conversationRoomId) {
        ids.add(roomId);
        if (conversationRoomId !== null) callConversations.set(roomId, conversationRoomId);
    }
    for (const room of feed.snapshot.roomSamples) addSampleRoom(room.summary.roomId, room.conversationRoomId);
    for (const peer of feed.snapshot.connections) {
        for (const roomId of peer.roomIds) ids.add(roomId);
    }
    for (const room of feed.snapshot.telemetry.rooms) ids.add(room.room_id);
    for (const sample of feed.history) {
        for (const room of sample.rooms) addSampleRoom(room.roomId, room.conversationRoomId);
        for (const roomIds of sample.socketRoomIds) {
            for (const roomId of roomIds) ids.add(roomId);
        }
    }
    const visible = await filterRoomTelemetryRows(userId, Array.from(ids, roomId => ({ roomId })), 'roomId', callConversations);
    const visibleIds = new Set(visible.map(row => row.roomId));
    const history = feed.history.map(({ rooms, socketRoomIds, ...sample }) => {
        const active = rooms.filter(room => visibleIds.has(room.roomId));
        return {
            ...sample,
            websocketClients: socketRoomIds.filter(ids => ids.some(id => visibleIds.has(id))).length,
            activeRooms: active.length,
            totalProducerBitrateMbps: roundTo(active.reduce((sum, room) => sum + room.producerBitrateBps, 0) / 1000000, 2)
        };
    });
    return assertServerDiagnosticsFeed({ ...feed, snapshot: projectDiagnosticsSnapshot(feed.snapshot, visibleIds), history });
}

export async function getServerDiagnosticsFeed(userId, options) {
    return filterServerDiagnosticsFeedForViewer(userId, await getServerDiagnosticsSamples(options));
}
