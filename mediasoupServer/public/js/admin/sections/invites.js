// Invites section.
import { parseAdminErrorResponse } from '../core/api.js';
import {
    replaceDomChildren,
    createDomElement,
    createActionButton,
    createCard
} from '../core/dom.js';
import { showError, showSuccess } from '../core/notify.js';

export function isInactiveInvite(invite, now) {
    if (invite.expires_at !== null && new Date(invite.expires_at) <= now) {
        return true;
    }
    if (invite.status !== 'ACTIVE') {
        return true;
    }
    if (invite.usage_limit !== null && Number(invite.usage_count || 0) >= Number(invite.usage_limit)) {
        return true;
    }
    return false;
}

export async function load() {
    replaceDomChildren(document.getElementById('invitesContent'), createDomElement('div', {
        className: 'loading',
        text: 'Loading invites...'
    }));

    try {
        const response = await fetch('/api/invites', {
            credentials: 'include'
        });

        if (!response.ok) {
            throw new Error('Failed to load invites');
        }

        const data = await response.json();
        renderInvitesContent(data.invites);

    } catch (error) {
        console.error('Failed to load invites:', error);
        replaceDomChildren(document.getElementById('invitesContent'), createDomElement('div', {
            className: 'error',
            text: `Failed to load invites: ${error.message}`
        }));
    }
}

function renderInvitesContent(invites) {
    const now = new Date();

    const activeInvites = invites.filter((invite) => !isInactiveInvite(invite, now));

    const expiredInvites = invites.filter(i => {
        return isInactiveInvite(i, now);
    });

    const createCardElement = createDomElement('div', { className: 'card' });
    const createHeader = createDomElement('div', { className: 'card-header' });
    createHeader.appendChild(createDomElement('h3', { text: 'Create New Invite Code' }));
    createCardElement.appendChild(createHeader);

    const form = createDomElement('form', {
        style: 'display: grid; gap: 1rem;',
        dataset: { adminSubmit: 'create-invite' }
    });
    const rowOne = createDomElement('div', { style: 'display: grid; grid-template-columns: 1fr 1fr; gap: 1rem;' });
    const rowTwo = createDomElement('div', { style: 'display: grid; grid-template-columns: 1fr 1fr; gap: 1rem;' });

    const adminTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const fieldConfigs = [
        {
            label: 'Custom Code (optional)',
            id: 'inviteCode',
            type: 'text',
            placeholder: 'Leave blank for auto-generated',
            pattern: '[A-Za-z0-9_\\-]+',
            title: 'Only letters, numbers, underscores, and hyphens allowed'
        },
        {
            label: 'Usage Limit (optional)',
            id: 'inviteUsageLimit',
            type: 'number',
            placeholder: 'Unlimited',
            min: '1'
        },
        {
            label: `Expires At (optional, ${adminTimeZone} time)`,
            id: 'inviteExpiresAt',
            type: 'datetime-local'
        },
        {
            label: 'Restricted Email (optional)',
            id: 'inviteRestrictedEmail',
            type: 'email',
            placeholder: 'Any email'
        }
    ];

    fieldConfigs.forEach((field, index) => {
        const wrapper = createDomElement('div');
        wrapper.appendChild(createDomElement('label', {
            text: field.label,
            className: 'muted',
            style: 'display: block; margin-bottom: 0.5rem;'
        }));
        wrapper.appendChild(createDomElement('input', {
            className: 'admin-input',
            attrs: {
                id: field.id,
                type: field.type,
                placeholder: field.placeholder,
                pattern: field.pattern,
                title: field.title,
                min: field.min
            }
        }));
        if (index < 2) {
            rowOne.appendChild(wrapper);
        } else {
            rowTwo.appendChild(wrapper);
        }
    });

    form.appendChild(rowOne);
    form.appendChild(rowTwo);
    form.appendChild(createDomElement('button', { className: 'btn btn-primary', text: 'Create Invite Code', attrs: { type: 'submit' } }));
    createCardElement.appendChild(form);

    const activeCard = createCard(`Active Invite Codes (${activeInvites.length})`, [
        activeInvites.length > 0
            ? renderInvitesTable(activeInvites, true)
            : createDomElement('p', { text: 'No active invite codes', className: 'muted' })
    ]);

    const content = [createCardElement, activeCard];
    if (expiredInvites.length > 0) {
        content.push(createCard(`Expired/Revoked Invite Codes (${expiredInvites.length})`, [
            renderInvitesTable(expiredInvites, false)
        ]));
    }

    replaceDomChildren(document.getElementById('invitesContent'), content);
}

function renderInvitesTable(invites, showActions) {
    const now = new Date();
    const table = createDomElement('table', { className: 'table' });
    const thead = createDomElement('thead');
    const headerRow = createDomElement('tr');
    ['Code', 'Status', 'Usage', 'Expires', 'Restricted To', 'Created', 'Actions'].forEach((label) => {
        headerRow.appendChild(createDomElement('th', { text: label }));
    });
    thead.appendChild(headerRow);

    const tbody = createDomElement('tbody');

    invites.forEach((invite) => {
        const createdDate = new Date(invite.created_at).toLocaleDateString();
        const expiresDate = invite.expires_at ? new Date(invite.expires_at).toLocaleDateString() : 'Never';
        const usageInfo = invite.usage_limit !== null ? `${invite.usage_count} / ${invite.usage_limit}` : `${invite.usage_count} / ∞`;
        let statusClass = 'badge badge-success';
        let statusText = 'Active';
        if (invite.status === 'REVOKED') {
            statusClass = 'badge badge-danger';
            statusText = 'Revoked';
        } else if (invite.status === 'DEPLETED') {
            statusClass = 'badge badge-warning';
            statusText = 'Depleted';
        } else if (invite.expires_at !== null && new Date(invite.expires_at) <= now) {
            statusClass = 'badge badge-warning';
            statusText = 'Expired';
        }

        const row = createDomElement('tr');
        row.appendChild(createDomElement('td', { text: invite.code || '', style: 'font-family: monospace;' }));
        row.appendChild(createDomElement('td', {}, [
            createDomElement('span', { className: statusClass, text: statusText })
        ]));
        row.appendChild(createDomElement('td', { text: usageInfo }));
        row.appendChild(createDomElement('td', { text: expiresDate }));
        row.appendChild(createDomElement('td', { text: invite.restricted_email || 'Any' }));
        row.appendChild(createDomElement('td', { text: createdDate }));

        const actionsCell = createDomElement('td');
        if (showActions && invite.status === 'ACTIVE') {
            actionsCell.appendChild(createActionButton('Revoke', 'revoke-invite', { inviteId: invite.id }, { className: 'btn btn-danger' }));
        } else {
            actionsCell.textContent = '-';
        }
        row.appendChild(actionsCell);
        tbody.appendChild(row);
    });

    table.appendChild(thead);
    table.appendChild(tbody);
    return table;
}

async function createInvite(event) {
    event.preventDefault();

    const code = document.getElementById('inviteCode').value || null;
    const usageLimit = parseInt(document.getElementById('inviteUsageLimit').value) || null;
    const expiresAtLocal = document.getElementById('inviteExpiresAt').value;
    const expiresAt = expiresAtLocal ? new Date(expiresAtLocal).toISOString() : null;
    const restrictedEmail = document.getElementById('inviteRestrictedEmail').value.trim() || null;

    try {
        const response = await fetch('/api/invites', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            credentials: 'include',
            body: JSON.stringify({ code, usageLimit, expiresAt, restrictedEmail })
        });

        if (!response.ok) {
            throw new Error(await parseAdminErrorResponse(response, 'Failed to create invite'));
        }

        showSuccess('Invite code created successfully');
        // Clear form
        document.getElementById('inviteCode').value = '';
        document.getElementById('inviteUsageLimit').value = '';
        document.getElementById('inviteExpiresAt').value = '';
        document.getElementById('inviteRestrictedEmail').value = '';
        load(); // Reload the invites list

    } catch (error) {
        console.error('Failed to create invite:', error);
        showError('Failed to create invite: ' + error.message);
    }
}

async function revokeInvite(inviteId) {
    if (!confirm('Are you sure you want to revoke this invite code?')) {
        return;
    }

    try {
        const response = await fetch(`/api/invites/${inviteId}`, {
            method: 'DELETE',
            credentials: 'include'
        });

        if (!response.ok) {
            throw new Error(await parseAdminErrorResponse(response, 'Failed to revoke invite'));
        }

        showSuccess('Invite code revoked successfully');
        load(); // Reload the invites list

    } catch (error) {
        console.error('Failed to revoke invite:', error);
        showError('Failed to revoke invite: ' + error.message);
    }
}

export const actions = {
    click: {
        'revoke-invite': (el) => {
            revokeInvite(el.dataset.inviteId);
        }
    },
    submit: {
        'create-invite': (form, event) => {
            createInvite(event);
        }
    }
};
