import { HISTORY_TRANSFER_STATE_CHANGED_EVENT, HISTORY_TRANSFER_LIMITS, HISTORY_TRANSFER_FINISHED_APPROVER_STATES } from './HistoryTransferManager.js';
import { isExpectedPreconditionError } from '../client-v2/shared/preconditionErrorCodes.js';

const OUTCOME_COPY = Object.freeze({
    waiting: () => 'Waiting for your other device. On it, open Settings > Message History and choose Send history.',
    'waiting-sender': () => 'Your other device is still sending this history.',
    'membership-changed': (room, approving) => approving ? `Your membership in ${room} changed after this request. Ask your other device to request history again.` : `Your membership in ${room} changed after this request. Request history again.`,
    sending: () => 'Sending…',
    sent: () => 'History sent.',
    importing: () => 'Receiving history…',
    imported: () => 'History received.',
    'too-large': (room, approving) => `${room} has more history than one transfer can carry (${HISTORY_TRANSFER_LIMITS.records.toLocaleString('en-US')} messages or ${HISTORY_TRANSFER_LIMITS.bytes / (1024 * 1024)} MB). It stays on ${approving ? 'this device' : 'your other device'}.`,
    'record-too-large': (room, approving) => `One message in ${room} is larger than one transfer can carry (${HISTORY_TRANSFER_LIMITS.recordBytes / 1024} KB). Nothing was sent; it stays on ${approving ? 'this device' : 'your other device'}.`,
    'retention-expired': () => 'The server removed this history before this device received it. Request it again.',
    'update-required': () => 'Update Speakeasy on this device, then try again.',
    'reapproval-required': (room, approving) => approving ? `History in ${room} changed while sending. Ask your other device to request it again.` : `Your other device needs to send ${room} again. Update it if it asks, then request again.`,
    'already-approved': () => 'Another of your devices is already sending this history.',
    'request-expired': () => 'This request expired before it was approved.',
    'integrity-failed': (room) => `The history received for ${room} did not match what was sent, so nothing was imported. Request it again.`,
    'recipient-unverified': (_room, _approving, deviceLabel) => `Could not verify ${deviceLabel}. Nothing was sent.`,
    'recipient-root-unverified': (_room, _approving, deviceLabel) => `This device could not confirm that ${deviceLabel} belongs to your account, so nothing was sent. If you did not add ${deviceLabel}, decline it.`,
    'not-available': (room) => `Not available in ${room} on this device.`,
    declined: (_room, approving) => approving ? 'Declined.' : 'Declined on your other device.',
    'sender-untrusted': () => 'This history came from a device you untrusted, so it was not imported. Request it again from a trusted device.',
    'retry-required': () => 'History transfer could not finish. Open Message History again to retry; your messages are kept.',
    error: (room) => `Transfer failed in ${room}.`
});
const WARNING_STATES = new Set(['too-large', 'record-too-large', 'retention-expired', 'update-required', 'reapproval-required', 'request-expired', 'integrity-failed', 'recipient-unverified', 'recipient-root-unverified', 'membership-changed', 'sender-untrusted', 'retry-required', 'error']);

function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className !== undefined) node.className = className;
    return node;
}

export class HistoryTransferPanel {
    constructor(dependencies) {
        for (const name of ['getHistoryTransferManager', 'getDeviceIdentityManager', 'addGlobalEventListener', 'removeGlobalEventListener']) {
            if (typeof dependencies[name] !== 'function') throw new Error(`[HistoryTransferPanel] ${name} is required`);
            this[name] = dependencies[name];
        }
        if (!dependencies.logger) throw new Error('[HistoryTransferPanel] logger is required');
        this.logger = dependencies.logger;
        this._bindings = [];
        this._content = null;
        this._button = null;
        this._destroyed = false;
    }

    setupEventHandlers() {
        if (this._content || this._destroyed) throw new Error('History transfer panel can be installed exactly once');
        const securityButton = document.querySelector('[data-settings-tab="security"]');
        const securityContent = document.getElementById('settingsSecurityContent');
        if (!securityButton || !securityContent) throw new Error('History transfer panel requires the Security tab');
        this._button = element('button', 'Message History', 'settings-tab-btn');
        this._button.type = 'button';
        this._button.dataset.settingsTab = 'history-transfer';
        securityButton.after(this._button);
        this._content = element('div');
        this._content.id = 'settingsHistoryTransferContent';
        this._content.style.display = 'none';
        securityContent.after(this._content);
        const bind = (target, name, callback) => {
            target.addEventListener(name, callback);
            this._bindings.push(() => target.removeEventListener(name, callback));
        };
        bind(this._content, 'click', (event) => {
            const action = event.target.closest('[data-e2ee-history-action]');
            if (!action || !this._content.contains(action) || action.disabled) return;
            const manager = this.getHistoryTransferManager();
            const methods = { request: () => manager.requestHistoryForThisDevice(), approve: () => manager.approveDevice(action.dataset.requesterDeviceId), decline: () => manager.declineDevice(action.dataset.requesterDeviceId) };
            const run = methods[action.dataset.e2eeHistoryAction];
            if (!run) throw new Error('Unknown history transfer action');
            Promise.resolve().then(run).catch((error) => this.logger.client[isExpectedPreconditionError(error) ? 'debug' : 'error']('[HistoryTransferPanel] History transfer action failed', error));
        });
        const render = () => this.render();
        this.addGlobalEventListener(HISTORY_TRANSFER_STATE_CHANGED_EVENT, render);
        this._bindings.push(() => this.removeGlobalEventListener(HISTORY_TRANSFER_STATE_CHANGED_EVENT, render));
        const opened = (event) => {
            if (event.detail.activeTab === 'history-transfer') Promise.resolve().then(() => this.getHistoryTransferManager().refreshApprovals()).catch((error) => this.logger.client[isExpectedPreconditionError(error) ? 'debug' : 'error']('[HistoryTransferPanel] History transfer refresh failed', error));
        };
        this.addGlobalEventListener('settings-tab-selected', opened);
        this._bindings.push(() => this.removeGlobalEventListener('settings-tab-selected', opened));
        this.render();
    }

    _action(parent, action, text, deviceId, disabled = false) {
        const button = element('button', text, action === 'decline' ? 'secondary small' : 'primary small');
        button.type = 'button';
        button.dataset.e2eeHistoryAction = action;
        if (deviceId !== undefined) button.dataset.requesterDeviceId = deviceId;
        button.disabled = disabled;
        parent.append(button);
    }

    _room(parent, room, approving, deviceLabel, requestUnavailable) {
        const copy = OUTCOME_COPY[room.state];
        if (!copy) throw new Error(`Unknown history transfer state: ${room.state}`);
        const row = element('p', copy(room.roomName, approving, deviceLabel), WARNING_STATES.has(room.state) ? 'settings-warning-text' : 'settings-muted-text');
        row.dataset.e2eeHistoryState = room.state;
        parent.append(row);
        if (['request-expired', 'reapproval-required', 'sender-untrusted', 'retention-expired'].includes(room.state) && !approving) this._action(parent, 'request', 'Request again', undefined, requestUnavailable);
    }

    render() {
        if (this._destroyed || !this._content) return;
        const snapshot = this.getHistoryTransferManager().getSnapshot();
        const identityReady = this.getDeviceIdentityManager().getDiagnostics().status === 'ready';
        const requestUnavailable = !identityReady || ['requesting', 'importing'].includes(snapshot.requester.phase);
        const requester = element('section', undefined, 'control-group');
        requester.append(element('h3', 'Get history on this device'));
        requester.append(element('p', 'Copy your encrypted message history from another of your signed-in devices. Keep that device open: it has 10 minutes to approve.', 'settings-help-text'));
        this._action(requester, 'request', 'Get my history on this device', undefined, requestUnavailable);
        for (const room of snapshot.requester.rooms) this._room(requester, room, false, 'your other device', requestUnavailable);
        const imported = snapshot.requester.rooms.filter((room) => room.state === 'imported');
        if (imported.length) requester.append(element('p', imported.every((room) => room.importedCount !== null) ? `History received: ${imported.reduce((total, room) => total + room.importedCount, 0)} messages in ${imported.length} rooms.` : `History received in ${imported.length} rooms.`, 'settings-muted-text'));
        const approvals = element('section', undefined, 'control-group');
        approvals.append(element('h3', 'Requests from your devices'));
        if (!snapshot.approvals.length) approvals.append(element('p', 'No requests', 'settings-muted-text'));
        for (const group of snapshot.approvals) {
            const row = element('div', undefined, 'control-group');
            row.append(element('h4', `${group.deviceLabel} wants your message history`));
            row.append(element('p', `${group.deviceFingerprint.slice(0, 16)} · ${new Date(group.createdAt).toLocaleString()} · ${group.rooms.length} rooms`, 'settings-help-text'));
            const sending = group.rooms.some((room) => room.state === 'sending');
            const finished = group.rooms.every((room) => HISTORY_TRANSFER_FINISHED_APPROVER_STATES.includes(room.state));
            this._action(row, 'approve', `Send history to ${group.deviceLabel}`, group.requesterDeviceId, !(identityReady && !sending && !finished));
            this._action(row, 'decline', `Decline history request from ${group.deviceLabel}`, group.requesterDeviceId, !(identityReady && !sending && group.rooms.some((room) => room.status === 'pending')));
            if (sending) row.append(element('p', `Sending… ${group.rooms.filter((room) => room.state === 'sent').length} of ${group.rooms.length} rooms`, 'settings-muted-text'));
            if (group.rooms.every((room) => room.state === 'sent')) row.append(element('p', `History sent to ${group.deviceLabel}.`, 'settings-muted-text'));
            for (const room of group.rooms) this._room(row, room, true, group.deviceLabel, requestUnavailable);
            approvals.append(row);
        }
        this._content.replaceChildren(requester, approvals);
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        for (const dispose of this._bindings.splice(0)) dispose();
        this._content?.remove();
        this._button?.remove();
        this._content = null;
        this._button = null;
    }
}

export default HistoryTransferPanel;
