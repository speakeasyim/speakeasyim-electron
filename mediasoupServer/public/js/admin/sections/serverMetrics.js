// Server metrics section: live media stats over WebSocket.
import { state } from '../core/state.js';
import {
    replaceDomChildren,
    createDomElement,
    createActionButton,
    createCard,
    createStatDisplayCard
} from '../core/dom.js';

let serverMetricsAttemptGeneration = 0;

export async function load() {
    const content = document.getElementById('serverMetricsContent');
    const topStats = createDomElement('div', { className: 'stats mb-150' });
    topStats.appendChild(createStatDisplayCard('-', 'Active Producers', { id: 'smProducerCount' }));
    topStats.appendChild(createStatDisplayCard('-', 'Active Consumers', { id: 'smConsumerCount' }));
    topStats.appendChild(createStatDisplayCard('-', 'Screen Shares', { id: 'smScreenShares' }));
    topStats.appendChild(createStatDisplayCard('-', 'Event Loop Lag (ms)', { id: 'smEventLoopLag' }));

    const secondaryStats = createDomElement('div', { className: 'stats mb-150' });
    secondaryStats.appendChild(createStatDisplayCard('-', 'Avg Producer Bitrate (Mbps)', { id: 'smAvgBitrate' }));
    secondaryStats.appendChild(createStatDisplayCard('-', 'Total Packets Lost', { id: 'smPacketsLost' }));
    secondaryStats.appendChild(createStatDisplayCard('-', 'Memory Used (MB)', { id: 'smMemoryUsed' }));
    secondaryStats.appendChild(createStatDisplayCard('-', 'Server Uptime', { id: 'smUptime' }));

    const connectionRow = createDomElement('div', { className: 'row' });
    connectionRow.appendChild(createDomElement('span', {
        className: 'conn-dot',
        attrs: { id: 'smConnectionDot' }
    }));
    connectionRow.appendChild(createDomElement('span', {
        attrs: { id: 'smConnectionStatus' },
        text: 'Disconnected',
        className: 'muted'
    }));
    connectionRow.appendChild(createActionButton('Connect', 'connect-server-metrics', {}, {
        className: 'btn btn-primary',
        style: 'margin-left: 1rem;'
    }));
    connectionRow.appendChild(createActionButton('Disconnect', 'disconnect-server-metrics', {}, {
        className: 'btn btn-secondary'
    }));

    const roomsCard = createCard('Active Rooms', createDomElement('div', {
        attrs: { id: 'smRoomsList' },
        text: 'No data yet. Connect to start receiving metrics.',
        className: 'muted'
    }), {
        className: 'mb-150'
    });
    const producersCard = createCard('Screen Share Producers', createDomElement('div', {
        attrs: { id: 'smProducersList' },
        text: 'No screen share producers active.',
        className: 'muted'
    }));

    replaceDomChildren(content,
        topStats,
        secondaryStats,
        createCard('Connection Status', connectionRow, { className: 'mb-150' }),
        roomsCard,
        producersCard
    );

    // Auto-connect if not already connected
    if (!state.serverMetricsConnected) {
        connectServerMetrics();
    }
}

export async function connectServerMetrics() {
    if (state.serverMetricsSocket && state.serverMetricsSocket.readyState === WebSocket.OPEN) {
        console.log('[ServerMetrics] Already connected');
        return;
    }
    if (state.serverMetricsSocket && state.serverMetricsSocket.readyState === WebSocket.CONNECTING) {
        console.log('[ServerMetrics] Connection already in progress');
        return;
    }

    const attemptGeneration = ++serverMetricsAttemptGeneration;

    updateServerMetricsConnectionStatus('connecting');

    // The app websocket endpoint lives at /ws (see server.js websocket route).
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;

    try {
        const ticketResponse = await fetch('/api/ws-admission-ticket', {
            method: 'POST',
            credentials: 'same-origin'
        });
        if (!ticketResponse.ok) {
            throw new Error(`WebSocket admission failed with HTTP ${ticketResponse.status}`);
        }
        const admission = await ticketResponse.json();
        if (!admission || Object.keys(admission).sort().join(',') !== 'expiresAt,ticket' || !/^[A-Za-z0-9_-]{43}$/u.test(admission.ticket)) {
            throw new Error('WebSocket admission response is invalid');
        }
        if (attemptGeneration !== serverMetricsAttemptGeneration) {
            return;
        }
        const socket = new WebSocket(wsUrl, [`speakeasy-ticket.${admission.ticket}`]);
        const previousSocket = state.serverMetricsSocket;
        if (previousSocket && previousSocket !== socket) {
            previousSocket.close();
        }
        state.serverMetricsSocket = socket;

        socket.onopen = () => {
            if (attemptGeneration !== serverMetricsAttemptGeneration || state.serverMetricsSocket !== socket) {
                socket.close();
                return;
            }
            console.log('[ServerMetrics] WebSocket connected, authenticating');
            socket.send(JSON.stringify({
                id: '1',
                clientInfo: {
                    clientType: 'web',
                    platform: String(navigator.platform || ''),
                    userAgent: String(navigator.userAgent || ''),
                    hints: {
                        isMobile: false,
                        viewportWidth: window.innerWidth,
                        viewportHeight: window.innerHeight,
                        effectiveConnectionType: navigator.connection?.effectiveType || null,
                        saveData: navigator.connection?.saveData === true
                    },
                    capabilities: {
                        canPublishScreenShare: false,
                        canWatchScreenShare: false,
                        supportsElectronBridge: false
                    }
                }
            }));
        };

        socket.onmessage = (event) => {
            if (attemptGeneration !== serverMetricsAttemptGeneration || state.serverMetricsSocket !== socket) {
                return;
            }
            try {
                const msg = JSON.parse(event.data);
                if (msg.event === 'welcome') {
                    console.log('[ServerMetrics] Authenticated, subscribing');
                    socket.send(JSON.stringify({
                        event: 'serverMediaStatsSubscribe',
                        id: 'transaction-' + crypto.randomUUID(),
                        data: {}
                    }));
                    return;
                }
                if (msg.event === 'serverMediaStatsSubscribed') {
                    if (msg.data?.disabled === true) {
                        console.warn('[ServerMetrics] Server media stats are disabled (DISABLE_SERVER_MEDIA_STATS)');
                        state.serverMetricsStatsDisabled = true;
                        socket.close();
                        return;
                    }
                    state.serverMetricsConnected = true;
                    updateServerMetricsConnectionStatus('connected');
                    return;
                }
                if (msg.event === 'serverMediaStats') {
                    updateServerMetricsDisplay(msg.data);
                }
            } catch (err) {
                console.error('[ServerMetrics] Failed to parse message:', err);
            }
        };

        socket.onerror = (error) => {
            if (attemptGeneration !== serverMetricsAttemptGeneration || state.serverMetricsSocket !== socket) {
                return;
            }
            // Optional diagnostics stream: connection failures (e.g. websocket
            // handshake rate limiting) surface in the status row, not as errors.
            console.warn('[ServerMetrics] WebSocket error:', error);
            updateServerMetricsConnectionStatus('error');
        };

        socket.onclose = () => {
            console.log('[ServerMetrics] WebSocket closed');
            if (attemptGeneration !== serverMetricsAttemptGeneration || state.serverMetricsSocket !== socket) {
                return;
            }
            state.serverMetricsSocket = null;
            state.serverMetricsConnected = false;
            if (state.serverMetricsStatsDisabled) {
                updateServerMetricsConnectionStatus('stats-disabled');
                return;
            }
            updateServerMetricsConnectionStatus('disconnected');
        };

    } catch (err) {
        if (attemptGeneration !== serverMetricsAttemptGeneration) {
            return;
        }
        console.error('[ServerMetrics] Failed to connect:', err);
        updateServerMetricsConnectionStatus('error');
    }
}

export function disconnectServerMetrics() {
    serverMetricsAttemptGeneration += 1;
    if (state.serverMetricsSocket) {
        state.serverMetricsSocket.close();
        state.serverMetricsSocket = null;
    }
    state.serverMetricsConnected = false;
    updateServerMetricsConnectionStatus('disconnected');
}

function updateServerMetricsConnectionStatus(status) {
    const dot = document.getElementById('smConnectionDot');
    const statusText = document.getElementById('smConnectionStatus');

    if (!dot || !statusText) return;

    dot.classList.remove('conn-ok', 'conn-warn');
    switch (status) {
        case 'connected':
            dot.classList.add('conn-ok');
            statusText.textContent = 'Connected - Receiving stats every 2s';
            break;
        case 'connecting':
            dot.classList.add('conn-warn');
            statusText.textContent = 'Connecting...';
            break;
        case 'error':
            statusText.textContent = 'Connection error';
            break;
        case 'stats-disabled':
            statusText.textContent = 'Server media stats are disabled (DISABLE_SERVER_MEDIA_STATS=1 in server env)';
            break;
        case 'disconnected':
        default:
            statusText.textContent = 'Disconnected';
            break;
    }
}

function updateServerMetricsDisplay(stats) {
    // Update aggregate stats
    const aggregates = stats.aggregates || {};
    const systemHealth = stats.systemHealth || {};

    updateElementText('smProducerCount', aggregates.totalProducers ?? '-');
    updateElementText('smConsumerCount', aggregates.totalConsumers ?? '-');
    updateElementText('smScreenShares', aggregates.activeScreenShares ?? '-');
    updateElementText('smEventLoopLag', systemHealth.eventLoopLag?.toFixed(1) ?? '-');
    updateElementText('smAvgBitrate', aggregates.avgProducerBitrate
        ? (aggregates.avgProducerBitrate / 1000000).toFixed(2)
        : '-');
    updateElementText('smPacketsLost', aggregates.totalPacketsLost ?? '-');

    // Memory
    if (systemHealth.nodeMemory) {
        const memMB = (systemHealth.nodeMemory.heapUsed / 1024 / 1024).toFixed(1);
        updateElementText('smMemoryUsed', memMB);
    }

    // Uptime
    if (systemHealth.uptime) {
        const hours = Math.floor(systemHealth.uptime / 3600);
        const mins = Math.floor((systemHealth.uptime % 3600) / 60);
        updateElementText('smUptime', `${hours}h ${mins}m`);
    }

    // Room summaries
    const roomsList = document.getElementById('smRoomsList');
    if (roomsList && stats.roomSummaries) {
        if (stats.roomSummaries.length === 0) {
            replaceDomChildren(roomsList, createDomElement('p', {
                text: 'No active rooms with media.',
                className: 'muted'
            }));
        } else {
            const table = createDomElement('table', { className: 'table' });
            const thead = createDomElement('thead');
            const headerRow = createDomElement('tr');
            [
                ['Room', 'left'],
                ['Peers', 'center'],
                ['Producers', 'center'],
                ['Consumers', 'center'],
                ['Screen Shares', 'center']
            ].forEach(([label, align]) => {
                headerRow.appendChild(createDomElement('th', {
                    text: label,
                    style: `text-align: ${align}; padding: 0.5rem;`
                }));
            });
            thead.appendChild(headerRow);
            table.appendChild(thead);
            const tbody = createDomElement('tbody');
            stats.roomSummaries.forEach((room) => {
                const row = createDomElement('tr');
                row.appendChild(createDomElement('td', {
                    text: room.roomName || room.roomId,
                    style: 'padding: 0.5rem;'
                }));
                [
                    room.peerCount,
                    room.producerCount,
                    room.consumerCount
                ].forEach((value) => {
                    row.appendChild(createDomElement('td', {
                        text: value,
                        className: 'muted',
                        style: 'text-align: center; padding: 0.5rem;'
                    }));
                });
                row.appendChild(createDomElement('td', {
                    text: room.screenShareCount,
                    className: room.screenShareCount > 0 ? 'text-success' : 'muted',
                    style: 'text-align: center; padding: 0.5rem;'
                }));
                tbody.appendChild(row);
            });
            table.appendChild(tbody);
            replaceDomChildren(roomsList, table);
        }
    }

    // Screen share producers (detailed)
    const producersList = document.getElementById('smProducersList');
    if (producersList && stats.producers) {
        const screenProducers = stats.producers.filter(p => p.kind === 'video' && p.isScreenShare);

        if (screenProducers.length === 0) {
            replaceDomChildren(producersList, createDomElement('p', {
                text: 'No screen share producers active.',
                className: 'muted'
            }));
        } else {
            const table = createDomElement('table', { className: 'table' });
            const thead = createDomElement('thead');
            const headerRow = createDomElement('tr');
            [
                ['Room', 'left'],
                ['Score', 'center'],
                ['Bitrate', 'center'],
                ['Packets Lost', 'center'],
                ['PLI Count', 'center'],
                ['Jitter', 'center']
            ].forEach(([label, align]) => {
                headerRow.appendChild(createDomElement('th', {
                    text: label,
                    style: `text-align: ${align}; padding: 0.5rem;`
                }));
            });
            thead.appendChild(headerRow);
            table.appendChild(thead);
            const tbody = createDomElement('tbody');
            screenProducers.forEach((producer) => {
                const row = createDomElement('tr');
                row.appendChild(createDomElement('td', {
                    text: producer.roomId || '-',
                    style: 'padding: 0.5rem;'
                }));
                row.appendChild(createDomElement('td', {
                    text: `${producer.score ?? '-'}/10`,
                    className: getScoreClass(producer.score),
                    style: 'text-align: center; padding: 0.5rem;'
                }));
                row.appendChild(createDomElement('td', {
                    text: producer.bitrate ? `${(producer.bitrate / 1000000).toFixed(2)} Mbps` : '-',
                    className: 'muted',
                    style: 'text-align: center; padding: 0.5rem;'
                }));
                row.appendChild(createDomElement('td', {
                    text: producer.packetsLost ?? '-',
                    className: producer.packetsLost > 100 ? 'text-error' : 'muted',
                    style: 'text-align: center; padding: 0.5rem;'
                }));
                row.appendChild(createDomElement('td', {
                    text: producer.pliCount ?? '-',
                    className: 'muted',
                    style: 'text-align: center; padding: 0.5rem;'
                }));
                row.appendChild(createDomElement('td', {
                    text: producer.jitter?.toFixed(3) ?? '-',
                    className: 'muted',
                    style: 'text-align: center; padding: 0.5rem;'
                }));
                tbody.appendChild(row);
            });
            table.appendChild(tbody);
            replaceDomChildren(producersList, table);
        }
    }
}

function updateElementText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
}

function getScoreClass(score) {
    if (score === undefined || score === null) return 'muted';
    if (score >= 8) return 'text-success';
    if (score >= 5) return 'text-warning';
    return 'text-error';
}

export const actions = {
    click: {
        'connect-server-metrics': () => {
            connectServerMetrics();
        },
        'disconnect-server-metrics': () => {
            disconnectServerMetrics();
        }
    }
};
