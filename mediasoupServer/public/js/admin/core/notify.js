import { ATTACHMENT_UPLOAD_REFUSAL_CODES } from '../../../../../shared/e2eeDeliveryContract.mjs';
// Notification + modal utilities.
import { replaceDomChildren } from './dom.js';

let cancelConsequenceConfirmation = null;

export function showError(message) {
    showNotification(message?.code === ATTACHMENT_UPLOAD_REFUSAL_CODES.storageFull ? 'The server is out of upload space. Ask an admin to free space or raise the upload quota.' : message, 'error');
}

export function showSuccess(message) {
    showNotification(message, 'success');
}

export function showNotification(message, type) {
    const notification = document.createElement('div');
    notification.className = type;
    notification.textContent = message;
    notification.style.position = 'fixed';
    notification.style.top = '20px';
    notification.style.right = '20px';
    notification.style.zIndex = '1001';
    notification.style.padding = '1rem';
    notification.style.borderRadius = '0.375rem';
    notification.style.maxWidth = '400px';

    document.body.appendChild(notification);

    setTimeout(() => {
        notification.remove();
    }, 3000);
}

export function showModal(content) {
    if (cancelConsequenceConfirmation) cancelConsequenceConfirmation();
    let modal = document.getElementById('adminModal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'adminModal';
        modal.className = 'modal';
        document.body.appendChild(modal);
    }

    if (modal.dataset.backdropBound !== 'true') {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) {
                closeModal();
            }
        });
        modal.dataset.backdropBound = 'true';
    }

    replaceDomChildren(modal, content);
    modal.style.display = 'flex';  // Make sure it's visible
}

export function closeModal() {
    if (cancelConsequenceConfirmation) cancelConsequenceConfirmation();
    const modal = document.getElementById('adminModal');
    if (modal) {
        modal.style.display = 'none';
        replaceDomChildren(modal);
    }
}

export function showConsequenceConfirm(title, summary, onConfirm) {
    return new Promise((resolve) => {
        const content = document.createElement('div');
        content.className = 'modal-content';
        const heading = document.createElement('h3');
        heading.textContent = title;
        const details = document.createElement('div');
        details.style.whiteSpace = 'pre-wrap';
        details.textContent = summary;
        const confirm = document.createElement('button');
        confirm.type = 'button';
        confirm.className = 'btn btn-danger';
        confirm.textContent = 'Confirm';
        confirm.dataset.adminConsequenceConfirm = '';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'btn btn-secondary';
        cancel.textContent = 'Cancel';
        cancel.dataset.adminConsequenceCancel = '';
        content.append(heading, details, confirm, cancel);
        showModal(content);
        const modal = document.getElementById('adminModal');
        let settled = false;
        const finish = (accepted) => {
            if (settled) return;
            settled = true;
            cancelConsequenceConfirmation = null;
            modal.removeEventListener('click', backdrop);
            closeModal();
            resolve(accepted);
        };
        const backdrop = (event) => { if (event.target === modal) finish(false); };
        cancelConsequenceConfirmation = () => finish(false);
        modal.addEventListener('click', backdrop);
        cancel.addEventListener('click', () => finish(false));
        confirm.addEventListener('click', () => {
            finish(true);
        });
    }).then((accepted) => accepted && onConfirm ? onConfirm() : accepted);
}

function accessImpactSummary(preview) {
    const lines = preview.lostRooms.map((room) => `${room.name}: ${room.users.map((user) => user.label).join(', ')}`);
    if (preview.endsCalls) lines.push('Their calls in these rooms end.');
    if (preview.sessionsRevoked) lines.push('Every device is signed out. Calls end.');
    return lines.join('\n');
}

export async function commitAccessChange(url, method, body, proposal, title) {
    const response = await fetch('/api/admin/access-impact', { method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proposal }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    let preview = result;
    for (;;) {
        if ((preview.affectedUserCount > 0 || preview.sessionsRevoked) && !await showConsequenceConfirm(title, accessImpactSummary(preview))) return null;
        const saved = await fetch(url, { method, credentials: 'include', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...body, expectedImpactDigest: preview.impactDigest }) });
        if (saved.status !== 409) return saved;
        const error = await saved.clone().json();
        if (error.code !== 'ADMIN_ACCESS_IMPACT_CHANGED') return saved;
        preview = error.preview;
    }
}

export async function confirmAccountDeletion(userIds, labels) {
    const response = await fetch(`/api/admin/account-deletion-preview?userIds=${encodeURIComponent(userIds.join(','))}`, { credentials: 'include' });
    const preview = await response.json();
    if (!response.ok) throw new Error(preview.error);
    const lines = ['These accounts are deleted permanently. Every device is signed out and calls end.'];
    for (const user of preview.users) {
        lines.push(`Account: ${labels.get(user.userId)}`);
        for (const room of user.ownedGroupsTransferred) lines.push(`${room.name}: ownership transfers to ${room.successorLabel}.`);
        for (const room of user.conversationsDeleted) lines.push(`${room.name}: conversation is deleted.`);
        lines.push(`Removed from ${user.removedFrom} other conversations.`);
        if (user.recoveryBackupDestroyed) lines.push('The recovery backup is destroyed.');
    }
    return showConsequenceConfirm('Delete accounts', lines.join('\n'));
}
