// Telemetry section.
import { parseAdminErrorResponse } from '../core/api.js';
import {
    replaceDomChildren,
    createDomElement,
    createActionButton,
    createCard,
    createCodeNode,
    createStatDisplayCard,
    createModalContentShell
} from '../core/dom.js';
import { showError, showSuccess, showModal } from '../core/notify.js';

export async function load() {
    replaceDomChildren(document.getElementById('telemetryContent'), createDomElement('div', {
        className: 'loading',
        text: 'Loading telemetry data...'
    }));

    try {
        // Load stats and sessions in parallel
        const [statsRes, sessionsRes, activeRes] = await Promise.all([
            fetch('/api/telemetry/stats', { credentials: 'include' }),
            fetch('/api/telemetry/sessions?limit=20', { credentials: 'include' }),
            fetch('/api/telemetry/sessions/active', { credentials: 'include' })
        ]);

        if (!statsRes.ok || !sessionsRes.ok || !activeRes.ok) {
            throw new Error('Failed to load telemetry data');
        }

        const stats = await statsRes.json();
        const sessionsData = await sessionsRes.json();
        const activeData = await activeRes.json();

        renderTelemetry(stats, sessionsData.sessions, activeData.sessions);

    } catch (error) {
        console.error('Failed to load telemetry:', error);
        replaceDomChildren(document.getElementById('telemetryContent'), createDomElement('div', {
            className: 'error',
            text: `Failed to load telemetry: ${error.message}`
        }));
    }
}

function renderTelemetry(stats, sessions, activeSessions) {
    const { database, aggregate } = stats;
    const content = [];

    const overviewStats = createDomElement('div', { className: 'stats mb-150' });
    overviewStats.appendChild(createStatDisplayCard(activeSessions.length, 'Active Streams'));
    overviewStats.appendChild(createStatDisplayCard(aggregate.sessions?.total || 0, 'Total Sessions'));
    overviewStats.appendChild(createStatDisplayCard(aggregate.hitches?.total || 0, 'Total Hitches'));
    overviewStats.appendChild(createStatDisplayCard((aggregate.performance?.avgFrameRate || 0).toFixed(1), 'Avg Frame Rate'));
    content.push(overviewStats);

    const databaseCard = createCard('Database Statistics', createDomElement('div', {
        className: 'stats',
        style: 'margin-bottom: 0;'
    }, [
        createStatDisplayCard(database.sessions || 0, 'Sessions', { valueStyle: 'font-size: 1.5rem;' }),
        createStatDisplayCard(database.snapshots || 0, 'Snapshots', { valueStyle: 'font-size: 1.5rem;' }),
        createStatDisplayCard(database.events || 0, 'Events', { valueStyle: 'font-size: 1.5rem;' }),
        createStatDisplayCard(database.summaries || 0, 'Summaries', { valueStyle: 'font-size: 1.5rem;' })
    ]), {
        className: 'mb-150'
    });
    content.push(databaseCard);

    if (activeSessions.length > 0) {
        const activeCard = createCard('Active Streaming Sessions', renderSessionsTable(activeSessions, true), {
            className: 'mb-150'
        });
        content.push(activeCard);
    }

    const eventBreakdownEntries = Object.entries(aggregate.eventBreakdown || {});
    if (eventBreakdownEntries.length > 0) {
        const table = createDomElement('table');
        const thead = createDomElement('thead');
        const headerRow = createDomElement('tr');
        ['Event Type', 'Count'].forEach((label) => {
            headerRow.appendChild(createDomElement('th', { text: label }));
        });
        thead.appendChild(headerRow);
        table.appendChild(thead);
        const tbody = createDomElement('tbody');
        eventBreakdownEntries.forEach(([type, count]) => {
            const row = createDomElement('tr');
            const typeCell = createDomElement('td');
            typeCell.appendChild(createCodeNode(type));
            row.appendChild(typeCell);
            row.appendChild(createDomElement('td', { text: count }));
            tbody.appendChild(row);
        });
        table.appendChild(tbody);
        content.push(createCard('Event Type Breakdown', createDomElement('div', { className: 'table-container' }, table), {
            className: 'mb-150'
        }));
    }

    content.push(createCard('Recent Sessions', sessions.length > 0
        ? renderSessionsTable(sessions, false)
        : createDomElement('p', { text: 'No sessions recorded yet', className: 'muted' }), {
        className: 'mb-150'
    }));

    const retentionControls = createDomElement('div', { className: 'row' });
    retentionControls.appendChild(createDomElement('input', {
        className: 'admin-input',
        style: 'width: 100px;',
        attrs: {
            type: 'number',
            id: 'cleanupDays',
            value: 30,
            min: 1,
            max: 365
        }
    }));
    retentionControls.appendChild(createDomElement('span', { text: 'days', className: 'muted' }));
    retentionControls.appendChild(createActionButton('Cleanup Old Data', 'cleanup-telemetry', {}, {
        className: 'btn btn-secondary'
    }));
    content.push(createCard('Data Retention', [
        createDomElement('p', {
            text: 'Clean up telemetry data older than specified days to manage database size.',
            className: 'muted mb-100'
        }),
        retentionControls
    ]));

    replaceDomChildren(document.getElementById('telemetryContent'), content);
}

function renderSessionsTable(sessions, isActive) {
    const container = createDomElement('div', { className: 'table-container' });
    const table = createDomElement('table');
    const thead = createDomElement('thead');
    const headerRow = createDomElement('tr');
    ['User', 'Room', 'Started', !isActive ? 'Duration' : null, 'Hitches', 'Avg FPS', 'Status', 'Actions']
        .filter(Boolean)
        .forEach((label) => {
            headerRow.appendChild(createDomElement('th', { text: label }));
        });
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = createDomElement('tbody');
    sessions.forEach((session) => {
        const row = createDomElement('tr');
        row.appendChild(createDomElement('td', { text: session.user_name || 'Unknown' }));
        row.appendChild(createDomElement('td', { text: session.room_name || 'Unknown' }));
        row.appendChild(createDomElement('td', { text: formatDate(session.started_at) }));
        if (!isActive) {
            row.appendChild(createDomElement('td', { text: formatDuration(session.duration_seconds) }));
        }
        row.appendChild(createDomElement('td', { text: session.total_hitches || 0 }));
        row.appendChild(createDomElement('td', { text: (session.avg_frame_rate || 0).toFixed(1) }));
        const statusCell = createDomElement('td');
        statusCell.appendChild(renderStatusBadge(session.status));
        row.appendChild(statusCell);
        const actionCell = createDomElement('td');
        actionCell.appendChild(createActionButton('View', 'view-session-details', {
            sessionId: session.id
        }, { className: 'btn btn-sm' }));
        row.appendChild(actionCell);
        tbody.appendChild(row);
    });
    table.appendChild(tbody);
    container.appendChild(table);
    return container;
}

function renderStatusBadge(status) {
    const classes = {
        'active': 'type-badge type-badge-success',
        'ended': 'type-badge type-badge-neutral',
        'crashed': 'type-badge type-badge-error',
        'timeout': 'type-badge type-badge-warning'
    };
    return createDomElement('span', {
        text: status || 'unknown',
        className: classes[status] || 'type-badge type-badge-neutral'
    });
}

function formatDuration(seconds) {
    if (!seconds) return '-';
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    const hours = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    return `${hours}h ${mins}m`;
}

function formatDate(dateStr) {
    if (!dateStr) return '-';
    const date = new Date(dateStr);
    return date.toLocaleString();
}

async function viewSessionDetails(sessionId) {
    try {
        const response = await fetch(`/api/telemetry/sessions/${sessionId}`, { credentials: 'include' });
        if (!response.ok) throw new Error('Failed to load session');

        const data = await response.json();
        showSessionModal(data);

    } catch (error) {
        console.error('Failed to load session details:', error);
        showError('Failed to load session details: ' + error.message);
    }
}

function showSessionModal(data) {
    const { session, events, snapshots } = data;
    const content = createModalContentShell('Session Details', {
        maxWidth: '900px',
        style: 'max-height: 90vh; overflow-y: auto;',
        headerClose: true
    });
    const body = createDomElement('div', { className: 'modal-body' });

    const sessionGrid = createDomElement('div', {
        className: 'mb-150',
        style: 'display: grid; grid-template-columns: repeat(2, 1fr); gap: 1rem;'
    });
    [
        ['User:', session.user_name || 'Unknown'],
        ['Room:', session.room_name || 'Unknown'],
        ['Duration:', formatDuration(session.duration_seconds)],
        ['Resolution:', session.capture_resolution || 'Unknown'],
        ['Target FPS:', String(session.capture_fps || 'Unknown')],
        ['Encoder:', session.encoder_type || 'Unknown'],
        ['Total Hitches:', String(session.total_hitches || 0)],
        ['Max Hitch:', `${session.max_hitch_duration_ms || 0}ms`],
        ['Avg Frame Rate:', `${(session.avg_frame_rate || 0).toFixed(1)} fps`]
    ].forEach(([label, value], index) => {
        const item = createDomElement('div');
        item.appendChild(createDomElement('strong', { text: label, className: 'muted' }));
        item.appendChild(document.createTextNode(` ${value}`));
        if (index === 1) {
            const statusItem = createDomElement('div');
            statusItem.appendChild(createDomElement('strong', { text: 'Status:', className: 'muted' }));
            statusItem.appendChild(document.createTextNode(' '));
            statusItem.appendChild(renderStatusBadge(session.status));
            sessionGrid.appendChild(statusItem);
        }
        sessionGrid.appendChild(item);
    });
    body.appendChild(sessionGrid);

    body.appendChild(createDomElement('h4', {
        text: 'Client Environment',
        className: 'mb-050'
    }));
    const clientInfo = createDomElement('div', {
        className: 'info-tile mb-150',
        style: 'padding: 1rem;'
    });
    [
        ['OS:', `${session.os_platform || 'Unknown'} ${session.os_version || ''}`.trim()],
        ['Browser:', `${session.browser_name || 'Unknown'} ${session.browser_version || ''}`.trim()],
        ['GPU:', session.gpu_renderer || 'Unknown']
    ].forEach(([label, value]) => {
        const row = createDomElement('div');
        row.appendChild(createDomElement('strong', { text: label, className: 'muted' }));
        row.appendChild(document.createTextNode(` ${value}`));
        clientInfo.appendChild(row);
    });
    body.appendChild(clientInfo);

    body.appendChild(createDomElement('h4', {
        text: `Events (${events.length})`,
        className: 'mb-050'
    }));
    if (events.length > 0) {
        const eventContainer = createDomElement('div', {
            className: 'table-container mb-150',
            style: 'max-height: 200px; overflow-y: auto;'
        });
        const table = createDomElement('table');
        const thead = createDomElement('thead');
        const headerRow = createDomElement('tr');
        ['Type', 'Severity', 'Component', 'Duration', 'Time'].forEach((label) => {
            headerRow.appendChild(createDomElement('th', { text: label }));
        });
        thead.appendChild(headerRow);
        table.appendChild(thead);
        const tbody = createDomElement('tbody');
        events.slice(0, 50).forEach((event) => {
            const row = createDomElement('tr');
            const typeCell = createDomElement('td');
            typeCell.appendChild(createCodeNode(event.event_type));
            row.appendChild(typeCell);
            const severityCell = createDomElement('td');
            severityCell.appendChild(renderSeverityBadge(event.severity));
            row.appendChild(severityCell);
            row.appendChild(createDomElement('td', { text: event.component || '-' }));
            row.appendChild(createDomElement('td', { text: event.duration_ms ? `${event.duration_ms}ms` : '-' }));
            row.appendChild(createDomElement('td', { text: formatDate(event.created_at) }));
            tbody.appendChild(row);
        });
        table.appendChild(tbody);
        eventContainer.appendChild(table);
        body.appendChild(eventContainer);
    } else {
        body.appendChild(createDomElement('p', {
            text: 'No events recorded',
            className: 'muted mb-150'
        }));
    }

    body.appendChild(createDomElement('h4', {
        text: `Health Snapshots (${snapshots.length})`,
        className: 'mb-050'
    }));
    body.appendChild(snapshots.length > 0
        ? renderSnapshotsSummary(snapshots)
        : createDomElement('p', { text: 'No snapshots recorded', className: 'muted' }));
    content.appendChild(body);
    showModal(content);
}

function renderSeverityBadge(severity) {
    const classes = {
        'critical': 'type-badge type-badge-error',
        'warning': 'type-badge type-badge-warning',
        'info': 'type-badge type-badge-primary'
    };
    return createDomElement('span', {
        text: severity || 'unknown',
        className: classes[severity] || 'type-badge type-badge-neutral'
    });
}

function renderSnapshotsSummary(snapshots) {
    // Calculate averages
    const avgHealthScore = snapshots.reduce((sum, s) => sum + (s.health_score || 0), 0) / snapshots.length;
    const avgFrameRate = snapshots.reduce((sum, s) => sum + (s.frame_rate || 0), 0) / snapshots.length;
    const avgCpu = snapshots.reduce((sum, s) => sum + (s.cpu_percent || 0), 0) / snapshots.length;
    const avgRtt = snapshots.reduce((sum, s) => sum + (s.rtt_ms || 0), 0) / snapshots.length;
    const avgPacketLoss = snapshots.reduce((sum, s) => sum + (s.packet_loss_percent || 0), 0) / snapshots.length;

    const container = createDomElement('div', {
        style: 'display: grid; grid-template-columns: repeat(3, 1fr); gap: 1rem;'
    });
    [
        [avgHealthScore.toFixed(0), 'Avg Health Score', avgHealthScore >= 70 ? 'text-success' : avgHealthScore >= 40 ? 'text-warning' : 'text-error'],
        [avgFrameRate.toFixed(1), 'Avg Frame Rate', 'text-strong'],
        [`${avgCpu.toFixed(1)}%`, 'Avg CPU', 'text-strong'],
        [`${avgRtt.toFixed(0)}ms`, 'Avg RTT', 'text-strong'],
        [`${avgPacketLoss.toFixed(2)}%`, 'Avg Packet Loss', avgPacketLoss > 5 ? 'text-error' : avgPacketLoss > 1 ? 'text-warning' : 'text-success'],
        [snapshots.length, 'Total Samples', 'text-strong']
    ].forEach(([value, label, valueClass]) => {
        const card = createDomElement('div', {
            className: 'info-tile',
            style: 'padding: 1rem; text-align: center;'
        });
        card.appendChild(createDomElement('div', {
            text: value,
            className: valueClass,
            style: 'font-size: 1.5rem;'
        }));
        card.appendChild(createDomElement('div', {
            text: label,
            className: 'muted',
            style: 'font-size: 0.875rem;'
        }));
        container.appendChild(card);
    });
    return container;
}

async function cleanupTelemetry() {
    const days = document.getElementById('cleanupDays').valueAsNumber;
    if (!Number.isSafeInteger(days) || days < 1 || days > 365) {
        showError('Retention days must be a whole number from 1 through 365.');
        return;
    }

    if (!confirm(`Are you sure you want to delete telemetry data older than ${days} days? This cannot be undone.`)) {
        return;
    }

    try {
        const response = await fetch('/api/telemetry/cleanup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ daysToKeep: days })
        });

        if (!response.ok) {
            throw new Error(await parseAdminErrorResponse(response, 'Cleanup failed'));
        }

        const result = await response.json();
        showSuccess(`Cleanup complete! Deleted: ${result.deleted.sessions} sessions, ${result.deleted.events} events, ${result.deleted.snapshots} snapshots`);

        // Reload telemetry view
        load();

    } catch (error) {
        console.error('Failed to cleanup telemetry:', error);
        showError('Failed to cleanup: ' + error.message);
    }
}

export const actions = {
    click: {
        'cleanup-telemetry': () => {
            cleanupTelemetry();
        },
        'view-session-details': (el) => {
            viewSessionDetails(el.dataset.sessionId);
        }
    }
};
