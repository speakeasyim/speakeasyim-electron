// Audit log section.
import { state } from '../core/state.js';
import {
    replaceDomChildren,
    createDomElement,
    createActionButton,
    createModalActions
} from '../core/dom.js';
import { showModal } from '../core/notify.js';

export function resolveAuditActorLabel(log) {
    if (log.actor_name) return log.actor_name;
    if (log.actor_email) return log.actor_email;
    if (log.actor_kind === 'account') return 'Deleted account';
    if (log.actor_kind === 'none') return 'System';
    return 'System or deleted account';
}

export async function load() {
    replaceDomChildren(document.getElementById('auditContent'), createDomElement('div', {
        className: 'loading',
        text: 'Loading audit logs...'
    }));

    state.auditLogData.currentPage = 1;
    await loadAuditLogPage();
}

async function loadAuditLogPage() {
    if (state.auditLogData.loading) return;

    state.auditLogData.loading = true;

    try {
        const offset = (state.auditLogData.currentPage - 1) * state.auditLogData.pageSize;
        const response = await fetch(`/api/audit?limit=${state.auditLogData.pageSize}&offset=${offset}`, {
            credentials: 'include'
        });

        if (!response.ok) {
            throw new Error('Failed to load audit logs');
        }

        const data = await response.json();
        state.auditLogData.logs = data.logs;
        state.auditLogData.total = data.total || data.logs.length;

        renderAuditLogContent(data.excludedInvalidDataCount);

    } catch (error) {
        console.error('Failed to load audit logs:', error);
        replaceDomChildren(document.getElementById('auditContent'), createDomElement('div', {
            className: 'error',
            text: `Failed to load audit logs: ${error.message}`
        }));
    } finally {
        state.auditLogData.loading = false;
    }
}

function renderAuditLogContent(excludedInvalidDataCount) {
    const totalPages = Math.ceil(state.auditLogData.total / state.auditLogData.pageSize);

    const buildPaginationControls = () => {
        if (totalPages <= 1) {
            return null;
        }

        const controls = createDomElement('div', { className: 'card-header' });
        controls.appendChild(createDomElement('div', {
            text: `Page ${state.auditLogData.currentPage} of ${totalPages} (${state.auditLogData.total} total entries)`,
            className: 'muted'
        }));

        const actions = createDomElement('div', { className: 'row' });
        actions.appendChild(createActionButton('← Previous', 'navigate-audit-page', { direction: -1 }, {
            className: 'btn btn-secondary',
            disabled: state.auditLogData.currentPage <= 1
        }));
        actions.appendChild(createActionButton('Next →', 'navigate-audit-page', { direction: 1 }, {
            className: 'btn btn-secondary',
            disabled: state.auditLogData.currentPage >= totalPages
        }));
        controls.appendChild(actions);
        return controls;
    };

    const headerCard = createDomElement('div', { className: 'card' });
    const headerRow = createDomElement('div', { className: 'card-header' });
    headerRow.appendChild(createDomElement('h3', { text: 'System Audit Log' }));
    headerRow.appendChild(createActionButton('🔄 Refresh', 'refresh-audit-log', {}, { className: 'btn btn-secondary' }));
    headerCard.appendChild(headerRow);
    headerCard.appendChild(createDomElement('p', {
        text: 'Chronological record of all system actions and changes. Most recent entries shown first.',
        className: 'muted'
    }));

    if (excludedInvalidDataCount > 0) {
        headerCard.appendChild(createDomElement('p', {
            className: 'error',
            text: `${excludedInvalidDataCount} audit entries have unreadable details and were set aside. Contact the server administrator to repair them; the stored entries are preserved.`
        }));
    }
    const tableCard = createDomElement('div', { className: 'card' });
    const topControls = buildPaginationControls();
    const bottomControls = buildPaginationControls();
    if (topControls) {
        tableCard.appendChild(topControls);
    }
    tableCard.appendChild(
        state.auditLogData.logs.length > 0
            ? renderAuditLogTable()
            : createDomElement('p', { text: 'No audit logs found', className: 'muted' })
    );
    if (bottomControls) {
        tableCard.appendChild(bottomControls);
    }

    replaceDomChildren(document.getElementById('auditContent'), headerCard, tableCard);
}

function renderAuditLogTable() {
    const table = createDomElement('table', { className: 'table' });
    const thead = createDomElement('thead');
    const headerRow = createDomElement('tr');
    ['Timestamp', 'Actor', 'Action', 'Target', 'Details'].forEach((label) => {
        headerRow.appendChild(createDomElement('th', { text: label }));
    });
    thead.appendChild(headerRow);

    const tbody = createDomElement('tbody');

    state.auditLogData.logs.forEach((log) => {
        const timestamp = new Date(log.created_at).toLocaleString();
        const actor = resolveAuditActorLabel(log);
        const actorClass = log.actor_kind === 'account' ? 'text-primary' : 'muted';
        const actorStyle = log.actor_kind === 'account' ? '' : 'font-style: italic;';

        let actionBadgeClass = 'badge badge-neutral';
        let actionBadgeText = 'OTHER';
        const action = log.action.toLowerCase();
        if (action.includes('create') || action.includes('seed')) {
            actionBadgeClass = 'badge badge-success';
            actionBadgeText = 'CREATE';
        } else if (action.includes('update') || action.includes('toggle')) {
            actionBadgeText = 'UPDATE';
            actionBadgeClass = 'badge badge-info';
        } else if (action.includes('delete') || action.includes('revoke')) {
            actionBadgeClass = 'badge badge-danger';
            actionBadgeText = 'DELETE';
        } else if (action.includes('login') || action.includes('auth')) {
            actionBadgeText = 'AUTH';
            actionBadgeClass = 'badge badge-success';
        }

        const targetId = log.target_id ? (log.target_id.length > 20 ? log.target_id.substring(0, 20) + '...' : log.target_id) : '';
        const targetText = log.target_type && log.target_id
            ? `${log.target_type}: ${targetId}`
            : (log.target_type || '-');

        const row = createDomElement('tr');
        row.appendChild(createDomElement('td', { text: timestamp, style: 'font-size: 0.875rem;' }));
        row.appendChild(createDomElement('td', {}, [
            createDomElement('span', { text: actor, className: actorClass, style: actorStyle })
        ]));

        const actionCell = createDomElement('td');
        const actionRow = createDomElement('div', { className: 'row' });
        actionRow.appendChild(createDomElement('span', {
            text: actionBadgeText,
            className: actionBadgeClass
        }));
        actionRow.appendChild(createDomElement('span', {
            text: log.action,
            style: 'font-family: monospace; font-size: 0.875rem;'
        }));
        actionCell.appendChild(actionRow);
        row.appendChild(actionCell);

        row.appendChild(createDomElement('td', { text: targetText, style: 'font-size: 0.875rem;' }));

        const detailsCell = createDomElement('td');
        if (log.data) {
            detailsCell.appendChild(createActionButton('View Details', 'show-audit-details', {
                logId: log.id
            }, {
                className: 'btn btn-secondary',
                style: 'font-size: 0.75rem; padding: 0.25rem 0.5rem;'
            }));
        } else {
            detailsCell.textContent = '-';
        }
        row.appendChild(detailsCell);
        tbody.appendChild(row);
    });

    table.appendChild(thead);
    table.appendChild(tbody);
    return table;
}

async function navigateAuditPage(direction) {
    const newPage = state.auditLogData.currentPage + direction;
    const maxPage = Math.ceil(state.auditLogData.total / state.auditLogData.pageSize);

    if (newPage < 1 || newPage > maxPage) return;

    state.auditLogData.currentPage = newPage;
    await loadAuditLogPage();
}

function showAuditDetails(logId) {
    const log = state.auditLogData.logs.find(l => l.id === logId);
    if (!log || !log.data) return;

    const content = createDomElement('div', {
        className: 'modal-content',
        style: 'max-width: 600px; max-height: 80vh; overflow-y: auto;'
    });
    const header = createDomElement('div', { className: 'card-header' });
    header.appendChild(createDomElement('h3', { text: 'Audit Log Details' }));
    header.appendChild(createActionButton('×', 'close-modal', {}, { className: 'modal-close' }));
    content.appendChild(header);

    const detailRows = [
        ['Action', log.action, 'font-family: monospace;'],
        ['Timestamp', new Date(log.created_at).toLocaleString(), ''],
        ['Actor', resolveAuditActorLabel(log), '']
    ];

    if (log.target_type) {
        detailRows.push(['Target', `${log.target_type}: ${log.target_id || 'N/A'}`, '']);
    }

    detailRows.forEach(([label, value, extraStyle]) => {
        const row = createDomElement('div', { className: 'mb-100' });
        row.appendChild(createDomElement('strong', { text: `${label}:`, className: 'text-strong' }));
        row.appendChild(document.createTextNode(' '));
        row.appendChild(createDomElement('span', {
            text: value,
            style: extraStyle
        }));
        content.appendChild(row);
    });

    const dataSection = createDomElement('div', { className: 'mb-100' });
    dataSection.appendChild(createDomElement('strong', { text: 'Additional Data:', className: 'text-strong' }));
    dataSection.appendChild(createDomElement('pre', {
        text: JSON.stringify(log.data, null, 2),
        className: 'info-tile',
        style: 'padding: 1rem; margin-top: 0.5rem; overflow-x: auto; font-size: 0.875rem;'
    }));
    content.appendChild(dataSection);

    const actions = createModalActions([
        createActionButton('Close', 'close-modal', {}, { className: 'btn btn-secondary' })
    ], 'text-align: right;');
    content.appendChild(actions);

    showModal(content);
}

export const actions = {
    click: {
        'navigate-audit-page': (el) => {
            navigateAuditPage(Number(el.dataset.direction));
        },
        'refresh-audit-log': () => {
            load();
        },
        'show-audit-details': (el) => {
            showAuditDetails(el.dataset.logId);
        }
    }
};
