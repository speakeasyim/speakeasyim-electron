import { isWorkerLossError, WORKER_LOSS_MESSAGE } from './E2eeMlsWorkerClient.js';
import { deriveSetup, projectSetup, SETUP_ACTIONS } from './deviceIdentity/setupReconciler.js';
import { isExpectedPreconditionError, workerLossLogLevel } from '../client-v2/shared/preconditionErrorCodes.js';
import { isUnverifiedUserRootChangeError } from './conversationCrypto/errors.js';
import { PENDING_REVOCATION_ROOM_UNFINISHED_CODE } from './deviceIdentity/wireContracts.js';
import { ROOM_MLS_STATE_REFUSAL_CODES } from '../../shared/e2eeDeliveryContract.mjs';
import { ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING_CODE } from '../../shared/roomAuthorityTransitionContract.mjs';

const LINKING_ACTION_FAILED_TEXT = 'That action did not finish. Refresh and try again.';

function replacementResultText({ revokedDeviceIds }) {
    const count = revokedDeviceIds.length;
    const untrusted = count === 1 ? '1 other device is no longer trusted.' : `${count} other devices are no longer trusted.`;
    return `Your encrypted identity was replaced. ${untrusted} People in your rooms may be asked to confirm your new identity.`;
}
const SOURCE = 'client-v2-e2ee-device-linking-manager';
const STATE_EVENT = 'e2ee-device-linking-state-changed';
const PENDING_EVENT = 'e2eeDeviceLinkRequestPending';
const DECIDED_EVENT = 'e2eeDeviceLinkRequestDecided';
const USER_DEVICE_IDENTITY_CHANGED_EVENT = 'e2eeUserDeviceIdentityChanged';
const LINKING_STATE_FIELDS = Object.freeze([
    'source',
    'setup',
    'heldElsewhere',
    'identityFormatReset',
    'deviceCoreUnavailable',
    'setupDisposition',
    'serverProfileId',
    'userId',
    'deviceId',
    'pendingLinkRequest',
    'pendingLinkRequests',
    'trustedDevices',
    'pendingDeviceRevocations',
    'finishedDeviceRevocations',
    'activeUserIdentityRoot',
    'activeUserIdentityRootFingerprint',
    'hasUserRootKey',
    'sendReadiness',
    'recoveryRequired',
    'lastDecision',
    'lastError'
]);

function requireFunction(value, label) {
    if (typeof value !== 'function') {
        throw new Error(`[DeviceLinkingManager] ${label} is required`);
    }
    return value;
}

function text(value) {
    return (value ?? '');
}

function isProfileStorageUnavailableError(error) {
    return error?.code === 'profile_storage_unavailable' || isStorageScopeVerificationUnavailableError(error);
}

const ADMISSION_FAILURE_MESSAGE = 'Encrypted chat could not start on this device. Your encryption keys and history are kept. Try again, or open Encryption settings for details.';

function isAdmissionFailure(state) {
    return state.lastError?.outcome === 'failed' && !state.recoveryRequired && !state.deviceCoreUnavailable && !state.heldElsewhere
        && !state.pendingLinkRequest && !isWorkerLossError(state.lastError) && !isProfileStorageUnavailableError(state.lastError);
}

function isStorageScopeVerificationUnavailableError(error) {
    return error?.code === 'profile_storage_verification_unavailable';
}

function shortId(value) {
    const normalized = text(value);
    if (normalized.length <= 12) {
        return normalized || 'unknown';
    }
    return `${normalized.slice(0, 8)}...${normalized.slice(-4)}`;
}

function deviceDisplayName(label, deviceId) {
    return `${text(label) || 'Unnamed device'} (${shortId(deviceId)})`;
}

function approvalRequests(state) {
    return state.pendingLinkRequests.filter(request => text(request.requestingDeviceId)
        && text(request.requestingDeviceId) !== text(state.deviceId) && text(request.userId) === text(state.userId));
}

const [ROOM_ACCESS_DENIED_CODE, ROOM_AUTHORITY_RETIRED_CODE, ROOM_DEVICE_REVOKED_CODE] = ROOM_MLS_STATE_REFUSAL_CODES;
const PENDING_REVOCATION_REASON_TEXT = Object.freeze({
    [PENDING_REVOCATION_ROOM_UNFINISHED_CODE]: 'Some have not caught up yet; this finishes when your trusted devices next connect.',
    [ROOM_ACCESS_DENIED_CODE]: 'You can no longer open some of them; a member of each removes it when they are next online.',
    [ROOM_AUTHORITY_RETIRED_CODE]: 'Some are reconnecting; this finishes on its own when you reconnect.',
    [ROOM_DEVICE_REVOKED_CODE]: 'This device can no longer finish it; another of your trusted devices will.',
    [ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING_CODE]: 'Some are waiting for a device change to finish.'
});

function pendingRevocationReasonText(code) {
    if (!Object.hasOwn(PENDING_REVOCATION_REASON_TEXT, code)) {
        throw new TypeError(`[DeviceLinkingManager] pending revocation reason ${code} has no text`);
    }
    return PENDING_REVOCATION_REASON_TEXT[code];
}

function formatDate(value) {
    const normalized = text(value);
    if (!normalized) {
        return '';
    }
    const timestamp = Date.parse(normalized);
    if (!Number.isFinite(timestamp)) {
        return normalized;
    }
    return new Date(timestamp).toLocaleString();
}

function createInitialLinkingState() {
    return Object.freeze({
        ...projectSetup(deriveSetup({})),
        source: SOURCE,
        heldElsewhere: false,
        identityFormatReset: false,

        serverProfileId: null,
        userId: null,
        deviceId: null,
        pendingLinkRequest: null,
        pendingLinkRequests: Object.freeze([]),
        trustedDevices: Object.freeze([]),
        pendingDeviceRevocations: Object.freeze([]),
        finishedDeviceRevocations: Object.freeze([]),
        activeUserIdentityRoot: null,
        activeUserIdentityRootFingerprint: null,
        hasUserRootKey: false,
        sendReadiness: null,

        lastDecision: null,
        lastError: null
    });
}

function assertPlainObject(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`[DeviceLinkingManager] ${label} must be an object`);
    }
}

function assertExactObject(value, fields, label) {
    assertPlainObject(value, label);
    const expected = [...fields].sort();
    const actual = Object.keys(value).sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        throw new Error(`[DeviceLinkingManager] ${label} shape is invalid`);
    }
}

function normalizeLinkingState(value) {
    assertExactObject(value, LINKING_STATE_FIELDS, 'linking state');
    if (typeof value.deviceCoreUnavailable !== 'boolean') throw new Error('deviceCoreUnavailable must be boolean');
    if (!Array.isArray(value.pendingLinkRequests)) {
        throw new Error('[DeviceLinkingManager] linking state pendingLinkRequests must be an array');
    }
    if (!Array.isArray(value.finishedDeviceRevocations)) {
        throw new Error('[DeviceLinkingManager] linking state finishedDeviceRevocations must be an array');
    }
    if (!Array.isArray(value.trustedDevices)) {
        throw new Error('[DeviceLinkingManager] linking state trustedDevices must be an array');
    }
    if (value.pendingLinkRequest !== null && typeof value.pendingLinkRequest !== 'object') {
        throw new Error('[DeviceLinkingManager] linking state pendingLinkRequest must be an object or null');
    }
    if (value.recoveryRequired !== null && typeof value.recoveryRequired !== 'object') {
        throw new Error('[DeviceLinkingManager] linking state recoveryRequired must be an object or null');
    }
    if (value.sendReadiness !== null && typeof value.sendReadiness !== 'object') {
        throw new Error('[DeviceLinkingManager] linking state sendReadiness must be an object or null');
    }
    return Object.freeze({
        ...value,
        pendingLinkRequests: Object.freeze([...value.pendingLinkRequests]),
        trustedDevices: Object.freeze([...value.trustedDevices]),
        finishedDeviceRevocations: Object.freeze([...value.finishedDeviceRevocations])
    });
}

function linkRequestSnapshot(request) {
    if (!request) {
        return null;
    }
    return Object.freeze({
        requestId: text(request.requestId) || null,
        userId: text(request.userId) || null,
        requestingDeviceId: text(request.requestingDeviceId) || null,
        requestingDevice: request.requestingDevice
            ? Object.freeze({
                deviceId: text(request.requestingDevice.deviceId) || null,
                userId: text(request.requestingDevice.userId) || null,
                deviceLabel: text(request.requestingDevice.deviceLabel) || null,
                deviceFingerprint: text(request.requestingDevice.deviceFingerprint) || null
            })
            : null,
        verifierHash: text(request.verifierHash) || null,
        status: text(request.status) || null,
        approvedByDeviceId: request.approvedByDeviceId === null ? null : text(request.approvedByDeviceId) || null,
        expiresAt: text(request.expiresAt) || null,
        createdAt: text(request.createdAt) || null,
        decidedAt: request.decidedAt === null ? null : text(request.decidedAt) || null
    });
}

function trustedDeviceSnapshot(device) {
    if (!device) {
        return null;
    }
    return Object.freeze({
        deviceId: text(device.deviceId) || null,
        userId: text(device.userId) || null,
        deviceLabel: text(device.deviceLabel) || null,
        deviceFingerprint: text(device.deviceFingerprint) || null,
        trustState: text(device.trustState) || null,
        linkedByDeviceId: device.linkedByDeviceId === null ? null : text(device.linkedByDeviceId) || null,
        linkedAt: device.linkedAt === null ? null : text(device.linkedAt) || null,
        createdAt: text(device.createdAt) || null,
        lastSeenAt: device.lastSeenAt === null ? null : text(device.lastSeenAt) || null
    });
}

function replacementResultSnapshot(result) {
    assertPlainObject(result, 'identity replacement result');
    assertPlainObject(result.device, 'identity replacement result.device');
    const replacementId = text(result.replacementId);
    const replacementDeviceId = text(result.device.deviceId);
    const replacementIdentityGeneration = Number(result.device.userIdentityGeneration);
    if (!replacementId || !replacementDeviceId) {
        throw new Error('[DeviceLinkingManager] identity replacement result identifiers are required');
    }
    if (!Number.isSafeInteger(replacementIdentityGeneration) || replacementIdentityGeneration < 1) {
        throw new Error('[DeviceLinkingManager] identity replacement generation is required');
    }
    if (!Array.isArray(result.affectedRoomIds) || !Array.isArray(result.revokedDeviceIds)) {
        throw new Error('[DeviceLinkingManager] identity replacement result room and device arrays are required');
    }
    const affectedRoomIds = result.affectedRoomIds.map((roomId) => text(roomId));
    const revokedDeviceIds = result.revokedDeviceIds.map((deviceId) => text(deviceId));
    if (affectedRoomIds.some((roomId) => !roomId) || revokedDeviceIds.some((deviceId) => !deviceId)) {
        throw new Error('[DeviceLinkingManager] identity replacement result room and device identifiers are required');
    }
    return Object.freeze({
        replacementId,
        replacementDeviceId,
        replacementIdentityGeneration,
        affectedRoomIds: Object.freeze(affectedRoomIds),
        revokedDeviceIds: Object.freeze(revokedDeviceIds)
    });
}

function createDeviceLinkingLifecycleError(operation, generation, currentGeneration) {
    const error = new Error(
        `[DeviceLinkingManager] ${operation} rejected because the device linking lifecycle changed`
    );
    error.code = 'CLIENT_V2_OPERATION_CANCELLED';
    error.generation = generation;
    error.currentGeneration = currentGeneration;
    return error;
}

export class DeviceLinkingManager {
    constructor(dependencies = {}) {
        this.logger = dependencies.logger;
        this.getDeviceIdentityManager = requireFunction(
            dependencies.getDeviceIdentityManager,
            'getDeviceIdentityManager'
        );
        this.getSettingsPanelManager = requireFunction(
            dependencies.getSettingsPanelManager,
            'getSettingsPanelManager'
        );
        this.getConversationCryptoManager = typeof dependencies.getConversationCryptoManager === 'function'
            ? dependencies.getConversationCryptoManager
            : () => null;
        this.addGlobalEventListener = requireFunction(
            dependencies.addGlobalEventListener,
            'addGlobalEventListener'
        );
        this.removeGlobalEventListener = requireFunction(
            dependencies.removeGlobalEventListener,
            'removeGlobalEventListener'
        );
        this._state = createInitialLinkingState();
        this._content = null;
        this._replacementInProgress = false;
        this._lastReplacementStartedAt = null;
        this._lastReplacementResult = null;
        this._replacementAttempt = null;
        this._lifecycleGeneration = 0;
        this._destroyed = false;
        this._contactReplayController = new AbortController();
        this._contactReplayOperations = new Set();
        this._contactReplayManager = null;
        this._destroyPromise = null;
        this._destroyDetachOperations = null;
        this._linkExpiryTimer = null;
        this._expiryRefreshedRequestIds = new Set();
        this._renderedScopeKey = null;
        this._linkDecisionOutcome = null;
        this._linkRootConfirmation = null;
        this._pendingLinkDecisions = new Set();
        this._onContentClick = (event) => {
            const generation = this._lifecycleGeneration;
            this._handleClick(event).catch((error) => {
                const fenced = !this._isLifecycleGenerationCurrent(generation);
                const logFailure = this.logger?.client?.[fenced ? 'debug' : workerLossLogLevel(error)];
                logFailure?.call(this.logger?.client, '[DeviceLinkingManager] Device linking action failed', {
                    error: error.message
                });
                if (!fenced) this.renderError(error);
            });
        };
        this._onStateChanged = (event) => {
            this._applyLinkingState(event?.detail);
            const outcome = this.getDeviceIdentityManager().getLastSetupDisposition();
            if (outcome) this._renderSetupDisposition(outcome);
            this.render();
        };
        this._onServerPush = () => { this.refresh(); };
        this._onUserDeviceIdentityChanged = (event) => {
            if (this._destroyed) {
                return;
            }
            const detail = event?.detail || {};
            const changedUserId = text(detail.userId);
            const replacementDeviceId = text(detail.device?.deviceId);
            const localUser = detail.localUser === true;
            this.logger?.client?.debug?.('[DeviceLinkingManager] E2EE user device identity changed', {
                userId: changedUserId,
                deviceId: replacementDeviceId,
                localUser
            });
            if (localUser) {
                this.getDeviceIdentityManager().applyExternalIdentityReplacement(detail);
                return;
            }
            this._onServerPush();
            const operation = this._replayAffectedRoomsForIdentityChange(detail);
            this._contactReplayOperations.add(operation);
            operation.then(() => {
                this._contactReplayOperations.delete(operation);
            }, (error) => {
                this._contactReplayOperations.delete(operation);
                if (error === this._contactReplayController.signal.reason) {
                    return;
                }
                const logReplayFailure = isUnverifiedUserRootChangeError(error) || isExpectedPreconditionError(error)
                    ? this.logger?.client?.debug
                    : this.logger?.client?.error;
                logReplayFailure?.call(this.logger?.client, '[DeviceLinkingManager] Failed to replay encrypted room events after contact identity change', {
                    error: error?.message || String(error),
                    affectedRoomIds: Array.isArray(detail.affectedRoomIds) ? detail.affectedRoomIds : []
                });
            });
            return operation;
        };
    }

    async _replayAffectedRoomsForIdentityChange(detail) {
        const signal = this._contactReplayController.signal;
        if (signal.aborted) {
            throw signal.reason;
        }
        const manager = this.getConversationCryptoManager();
        if (!manager || typeof manager.replayDeliveredRoomEvents !== 'function') {
            throw new Error('[DeviceLinkingManager] ConversationCryptoManager replay API is unavailable');
        }
        this._contactReplayManager = manager;
        const affectedRoomIds = Array.isArray(detail?.affectedRoomIds)
            ? [...new Set(detail.affectedRoomIds.map((roomId) => text(roomId)).filter(Boolean))].sort()
            : [];
        let refusal = null;
        for (const roomId of affectedRoomIds) {
            if (signal.aborted) {
                throw signal.reason;
            }
            const result = await manager.replayDeliveredRoomEvents(roomId, {
                reason: 'device-linking-identity-change-delivered-room-replay',
                publish: true,
                signal
            });
            if (signal.aborted) {
                throw signal.reason;
            }
            if (result.outcome === 'cancelled') {
                return result;
            }
            if (result.outcome === 'refused') {
                refusal ??= result;
                this.logger?.client?.debug?.('[DeviceLinkingManager] Contact identity-change replay refused', {
                    roomId,
                    code: result.code
                });
            }
        }
        if (refusal) return refusal;
    }

    setupEventHandlers() {
        this._lifecycleGeneration += 1;
        this._installSettingsUi();
        this.addGlobalEventListener(STATE_EVENT, this._onStateChanged);
        this.addGlobalEventListener(PENDING_EVENT, this._onServerPush);
        this.addGlobalEventListener(DECIDED_EVENT, this._onServerPush);
        this.addGlobalEventListener(USER_DEVICE_IDENTITY_CHANGED_EVENT, this._onUserDeviceIdentityChanged);
        this._content?.addEventListener('click', this._onContentClick);
        this.refresh().catch((error) => {
            this.logger?.client?.debug?.('[DeviceLinkingManager] Initial refresh skipped', {
                error: error.message
            });
        });
    }

    _installSettingsUi() {
        const panel = document.getElementById('settingsPanel');
        const tabs = panel?.querySelector('.settings-panel-tabs');
        const body = panel?.querySelector('.settings-panel-body');
        if (!panel || !tabs || !body) {
            throw new Error('[DeviceLinkingManager] settings panel is required');
        }

        if (!tabs.querySelector('[data-settings-tab="security"]')) {
            const button = document.createElement('button');
            button.className = 'settings-tab-btn';
            button.dataset.settingsTab = 'security';
            button.type = 'button';
            button.textContent = 'Security';
            tabs.appendChild(button);
        }

        let content = document.getElementById('settingsSecurityContent');
        if (!content) {
            content = document.createElement('div');
            content.id = 'settingsSecurityContent';
            content.style.display = 'none';
            body.appendChild(content);
        }
        let deviceLinkingContent = document.getElementById('e2eeDeviceLinkingContent');
        if (!deviceLinkingContent) {
            deviceLinkingContent = document.createElement('div');
            deviceLinkingContent.id = 'e2eeDeviceLinkingContent';
            content.appendChild(deviceLinkingContent);
        }
        this._content = deviceLinkingContent;
        this.render();
    }

    _ensureAppBanner() {
        let banner = document.getElementById('e2eeIdentityBanner');
        if (banner) {
            return banner;
        }
        banner = document.createElement('div');
        banner.id = 'e2eeIdentityBanner';
        banner.className = 'e2ee-identity-banner';
        banner.hidden = true;
        const header = document.querySelector('.app-header-bar');
        if (header?.parentNode) {
            header.parentNode.insertBefore(banner, header.nextSibling);
        } else {
            document.body.prepend(banner);
        }
        return banner;
    }

    _ensureLinkRequestBanner() {
        let banner = document.getElementById('e2eeLinkRequestBanner');
        if (banner) { this._linkRequestBanner = banner; return banner; }
        banner = document.createElement('div');
        this._linkRequestBanner = banner;
        banner.id = 'e2eeLinkRequestBanner';
        banner.className = 'e2ee-identity-banner';
        const anchor = document.getElementById('e2eeIdentityBanner') ?? document.querySelector('.app-header-bar');
        if (anchor?.parentNode) anchor.parentNode.insertBefore(banner, anchor.nextSibling ?? null);
        else document.body.prepend(banner);
        return banner;
    }

    _renderLinkRequestBanner(state) {
        const banner = this._ensureLinkRequestBanner();
        const requests = approvalRequests(state).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
        banner.hidden = state.setupDisposition !== 'ready' || requests.length === 0;
        banner.replaceChildren();
        if (banner.hidden) return;
        const request = requests[0];
        const message = document.createElement('span');
        message.textContent = requests.length === 1
            ? `${deviceDisplayName(request.requestingDevice?.deviceLabel, request.requestingDeviceId)} is asking to link to your account. Approve it only if you started this.`
            : `${requests.length} devices are asking to link to your account. Approve only the ones you started.`;
        const review = document.createElement('button');
        review.className = 'primary small';
        review.textContent = 'Review';
        review.dataset.e2eeLinkRequestReview = request.requestId;
        review.addEventListener('click', () => {
            this._openSecuritySurface('link');
            this._content?.querySelector(`[data-e2ee-link-request-row="${request.requestId}"]`)?.scrollIntoView?.({ block: 'center' });
        });
        banner.append(message, review);
    }

    _scheduleLinkExpiryRefresh(state) {
        clearTimeout(this._linkExpiryTimer);
        this._linkExpiryTimer = null;
        const requests = approvalRequests(state);
        const listed = new Set(requests.map(request => request.requestId));
        for (const id of this._expiryRefreshedRequestIds) if (!listed.has(id)) this._expiryRefreshedRequestIds.delete(id);
        const remaining = requests.filter(request => !this._expiryRefreshedRequestIds.has(request.requestId) && Number.isFinite(Date.parse(request.expiresAt)));
        if (remaining.length === 0 || this._destroyed) return;
        const earliest = Math.min(...remaining.map(request => Date.parse(request.expiresAt)));
        this._linkExpiryTimer = setTimeout(() => {
            this._linkExpiryTimer = null;
            for (const request of remaining) if (Date.parse(request.expiresAt) === earliest) this._expiryRefreshedRequestIds.add(request.requestId);
            this.refresh().catch(error => {
                this.logger?.client?.debug?.('[DeviceLinkingManager] Link expiry refresh failed', { error: error.message });
            });
        }, Math.min(2147483647, Math.max(0, earliest - Date.now())));
    }

    _ensureComposerBanner() {
        let banner = document.getElementById('e2eeComposerReadinessBanner');
        if (banner) {
            return banner;
        }
        banner = document.createElement('div');
        banner.id = 'e2eeComposerReadinessBanner';
        banner.className = 'e2ee-composer-readiness-banner';
        banner.hidden = true;
        const editor = document.getElementById('messageEditor');
        if (editor?.parentNode) {
            editor.parentNode.insertBefore(banner, editor);
        }
        return banner;
    }

    _renderAppBanner(state) {
        const banner = this._ensureAppBanner();
        const localPending = state.pendingLinkRequest;
        if (!isWorkerLossError(state.lastError) && !isProfileStorageUnavailableError(state.lastError) && !state.deviceCoreUnavailable && !state.heldElsewhere && !localPending && !state.recoveryRequired && !isAdmissionFailure(state)) {
            banner.hidden = true;
            banner.replaceChildren();
            this._renderComposerBanner(state);
            return;
        }
        banner.hidden = false;
        const textNode = document.createElement('span');
        textNode.textContent = this._readinessBannerText(state);
        const actions = document.createElement('div');
        actions.className = 'e2ee-identity-banner-actions';
        if (isWorkerLossError(state.lastError)) actions.append(this._createRetryEncryptedChatButton());
        else if (isStorageScopeVerificationUnavailableError(state.lastError)) actions.hidden = true;
        else if (isProfileStorageUnavailableError(state.lastError)) actions.append(this._createReadinessActionButton('Open Encryption settings', 'link'));
        else if (state.heldElsewhere) actions.append(this._createUseHereButton());
        else if (isAdmissionFailure(state)) actions.append(this._createRetryEncryptedChatButton(), this._createReadinessActionButton('Open Encryption settings', 'link'));
        else {
            actions.append(this._createReadinessActionButton('Link', 'link'));
            if (state.setupDisposition === 'recovery-required') actions.append(
                this._createReadinessActionButton('Restore', 'restore'),
                this._createReadinessActionButton('Replace', 'replace')
            );
            else if (state.setupDisposition === 'storage-unreadable') actions.append(this._createReadinessActionButton('Restore', 'restore'));
        }
        banner.replaceChildren(textNode, actions);
        this._renderComposerBanner(state);
    }

    _renderComposerBanner(state) {
        const banner = this._ensureComposerBanner();
        if (!banner) {
            return;
        }
        if (!isWorkerLossError(state.lastError) && !isProfileStorageUnavailableError(state.lastError) && !state.deviceCoreUnavailable && !state.heldElsewhere && !state.pendingLinkRequest && !state.recoveryRequired && !isAdmissionFailure(state)) {
            banner.hidden = true;
            banner.replaceChildren();
            return;
        }
        banner.hidden = false;
        const textNode = document.createElement('span');
        textNode.textContent = this._readinessBannerText(state);
        const actions = document.createElement('div');
        actions.className = 'e2ee-composer-readiness-actions';
        if (isWorkerLossError(state.lastError)) actions.append(this._createRetryEncryptedChatButton());
        else if (isStorageScopeVerificationUnavailableError(state.lastError)) actions.hidden = true;
        else if (isProfileStorageUnavailableError(state.lastError)) actions.append(this._createReadinessActionButton('Open Encryption settings', 'link'));
        else if (state.heldElsewhere) actions.append(this._createUseHereButton());
        else if (isAdmissionFailure(state)) actions.append(this._createRetryEncryptedChatButton(), this._createReadinessActionButton('Open Encryption settings', 'link'));
        else {
            actions.append(this._createReadinessActionButton('Link', 'link'));
            if (state.setupDisposition === 'recovery-required') actions.append(
                this._createReadinessActionButton('Restore', 'restore'),
                this._createReadinessActionButton('Replace', 'replace')
            );
            else if (state.setupDisposition === 'storage-unreadable') actions.append(this._createReadinessActionButton('Restore', 'restore'));
        }
        banner.replaceChildren(textNode, actions);
    }

    _readinessBannerText(state) {
        if (isWorkerLossError(state.lastError)) return WORKER_LOSS_MESSAGE;
        if (isProfileStorageUnavailableError(state.lastError) && !isStorageScopeVerificationUnavailableError(state.lastError)) return "This device's encrypted data could not be read. The originals are kept on this device. Open Encryption settings for recovery options.";
        if (isStorageScopeVerificationUnavailableError(state.lastError)) return "Could not check this server's identity. Reconnect to try again. Your encrypted history is unchanged.";
        if (state.deviceCoreUnavailable) return "This device's encryption data could not be read. It has been kept. Open Encryption settings to link another device or restore a backup.";
        if (state.heldElsewhere) return 'Encrypted chat is open in another tab or window.';
        if (state.pendingLinkRequest) {
            return 'Encrypted chat is waiting for this device to be linked.';
        }
        if (isAdmissionFailure(state)) return ADMISSION_FAILURE_MESSAGE;
        const reason = text(state.recoveryRequired?.reason);
        if (reason === 'pending-link') {
            return 'Encrypted chat cannot send until this device is linked.';
        }
        if (reason === 'mismatched-generation' || reason === 'stale-local-device' || reason === 'revoked-local-device') {
            return 'Encrypted chat identity changed. Restore this device or replace the identity.';
        }
        if (reason === 'local-secure-storage-unreadable') {
            return 'Encrypted chat local secure storage cannot be unlocked. Restore this device or explicitly replace the identity.';
        }
        if (reason === 'missing-local-device-state' || reason === 'retained-local-state-empty-roster') return state.recoveryRequired.message;
        return 'Encrypted chat requires Recovery or explicit identity replacement.';
    }

    _createRetryEncryptedChatButton() {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'primary small';
        button.textContent = 'Try again';
        button.dataset.e2eeReadinessAction = 'retry-encrypted-chat';
        button.addEventListener('click', () => {
            this.getDeviceIdentityManager().retryEncryptedChat().then(outcome => this._renderSetupDisposition(outcome));
        });
        return button;
    }

    _createUseHereButton() {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'primary small';
        button.textContent = 'Use here';
        button.addEventListener('click', () => {
            this.getDeviceIdentityManager().takeOverScope().then(outcome => this._renderSetupDisposition(outcome));
        });
        return button;
    }

    _createReadinessActionButton(label, surface) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'secondary small';
        button.textContent = label;
        button.addEventListener('click', () => this._openSecuritySurface(surface));
        return button;
    }

    _openSecuritySurface(surface) {
        if (['restore', 'replace'].includes(surface) && !SETUP_ACTIONS[this._state.setup.kind].includes(surface)) return;
        const settingsPanelManager = this.getSettingsPanelManager();
        if (!settingsPanelManager || typeof settingsPanelManager.open !== 'function' || typeof settingsPanelManager.switchTab !== 'function') {
            throw new Error('[DeviceLinkingManager] settings panel manager is required');
        }
        settingsPanelManager.open();
        settingsPanelManager.switchTab('security');
        const targetId = surface === 'restore' ? 'e2eeRecoveryBackupContent' : 'e2eeDeviceLinkingContent';
        const target = document.getElementById(targetId);
        target?.scrollIntoView?.({ block: 'start' });
        if (surface === 'replace') {
            target?.querySelector?.('[data-e2ee-link-field="replacementPassword"]')?.focus?.();
        }
    }

    _isLifecycleGenerationCurrent(generation) {
        return !this._destroyed && generation === this._lifecycleGeneration;
    }

    _assertLifecycleGeneration(generation, operation) {
        if (this._isLifecycleGenerationCurrent(generation)) {
            return;
        }
        throw createDeviceLinkingLifecycleError(
            operation,
            generation,
            this._lifecycleGeneration
        );
    }

    async refresh() {
        const generation = this._lifecycleGeneration;
        if (!this._isLifecycleGenerationCurrent(generation)) return null;
        const manager = this.getDeviceIdentityManager();
        if (!manager || typeof manager.refreshDeviceLinkingState !== 'function') {
            throw new Error('[DeviceLinkingManager] DeviceIdentityManager is unavailable');
        }
        const nextState = await manager.refreshDeviceLinkingState();
        if (!this._isLifecycleGenerationCurrent(generation)) return null;
        if (nextState.disposition === 'retired') return null;
        this._applyLinkingState(manager.getDeviceLinkingState());
        this._renderSetupDisposition(nextState);
        this.render();
        return this._state;
    }

    _renderSetupDisposition(outcome) {
        if (outcome.disposition === 'retired') return;
        const error = outcome.refusal ?? (outcome.disposition === 'retry' && !isWorkerLossError(this._state.lastError)
            ? { code: null, message: 'Encrypted chat setup stopped. Try again.' } : null);
        if (error === null) return;
        this._state = normalizeLinkingState({ ...this._state, lastError: {
            code: error.code ?? null, message: error.message, outcome: outcome.refusal ? 'refused' : 'failed'
        } });
        this.renderError(error);
    }

    _applyLinkingState(value) {
        const nextState = normalizeLinkingState(value);
        if (
            text(this._state.serverProfileId) !== text(nextState.serverProfileId)
            || text(this._state.userId) !== text(nextState.userId)
        ) {
            this._resetReplacementLifecycle();
            this._linkDecisionOutcome = null;
            this._linkRootConfirmation = null;
            clearTimeout(this._linkExpiryTimer);
            this._linkExpiryTimer = null;
            this._expiryRefreshedRequestIds.clear();
        }
        this._state = nextState;
    }

    _resetReplacementLifecycle() {
        this._replacementInProgress = false;
        this._lastReplacementStartedAt = null;
        this._lastReplacementResult = null;
        this._replacementAttempt = null;
    }

    _nextReplacementStartedAt() {
        const startedAt = new Date().toISOString();
        if (startedAt !== this._lastReplacementStartedAt) {
            return startedAt;
        }
        return new Date(Date.parse(startedAt) + 1).toISOString();
    }

    async _handleClick(event) {
        const button = event.target?.closest?.('[data-e2ee-link-action]');
        if (!button) {
            return;
        }
        const action = button.dataset.e2eeLinkAction;
        if (action === 'dismiss-link-outcome') {
            this._linkDecisionOutcome = null;
            this.render();
            return;
        }
        if (action === 'refresh') {
            await this.refresh();
            return;
        }

        const manager = this.getDeviceIdentityManager();
        if (action === 'confirm-link-identity') {
            if (!SETUP_ACTIONS[this._state.setup.kind].includes('importApproval') || button.disabled) return;
            this._renderSetupDisposition(await manager.finishLinkWithConfirmedRoot({ rootPublicKey: text(button.dataset.rootPublicKey) }));
            await this.refresh();
            return;
        }
        if (action === 'request-again' || action === 'link-device') {
            this._renderSetupDisposition(await manager.requestDeviceLinkAgain());
            await this.refresh();
            return;
        }
        if (['approve', 'reject', 'revoke'].includes(action) && this._state.setupDisposition !== 'ready') return;
        if (action === 'lost-all') {
            await manager.attestLostAllDevices();
            await this.refresh();
            return;
        }
        if (action === 'abandon-rotation') {
            if (!SETUP_ACTIONS[this._state.setup.kind].includes('abandon') || this._replacementInProgress) return;
            if (!await this._confirmRotationCancellation()) return;
            this._replacementInProgress = true;
            this.render();
            try {
                this._renderSetupDisposition(await manager.abandonSetupCeremony());
                await this.refresh();
            } finally {
                this._replacementInProgress = false;
                this.render();
            }
            return;
        }
        if (action === 'replace-lost' || action === 'takeover-rotation') {
            if (!SETUP_ACTIONS[this._state.setup.kind].includes('replace')) return;
            const takeover = action === 'takeover-rotation';
            const confirmation = this._replacementConfirmation();
            if (takeover) {
                const intent = this._state.setup.intent;
                if (!intent) return;
                confirmation.takeoverReplacementId = intent.replacement.replacementId;
                if (!await this._confirmRotationTakeover()) return;
            }
            if (this._replacementInProgress) {
                return;
            }
            if (typeof manager.replaceLostDeviceIdentity !== 'function') {
                throw new Error('[DeviceLinkingManager] device replacement is unavailable');
            }
            const attempt = Object.freeze({
                serverProfileId: text(this._state.serverProfileId),
                userId: text(this._state.userId)
            });
            this._replacementAttempt = attempt;
            this._replacementInProgress = true;
            this._lastReplacementStartedAt = this._nextReplacementStartedAt();
            this._lastReplacementResult = null;
            this.render();
            try {
                const outcome = await manager.replaceLostDeviceIdentity(confirmation);
                if (outcome.disposition === 'retired') return;
                this._renderSetupDisposition(outcome);
                if (outcome.disposition === 'ready' && !outcome.refusal) this._lastReplacementResult = replacementResultSnapshot(outcome.result);
            } finally {
                if (this._replacementAttempt === attempt) {
                    this._replacementInProgress = false;
                    this._replacementAttempt = null;
                }
                this.render();
            }
            return;
        }
        if (action === 'revoke') {
            const deviceId = text(button.dataset.deviceId);
            if (!deviceId) {
                throw new Error('[DeviceLinkingManager] device id is required');
            }
            const device = this._state.trustedDevices.find((entry) => entry.deviceId === deviceId);
            if (!device) {
                this.renderError({ message: 'The selected device is no longer in the trusted roster' });
                return;
            }
            const generation = this._lifecycleGeneration;
            const confirmed = await this._confirmUntrust(device);
            this._assertLifecycleGeneration(generation, 'untrust confirmation');
            if (!confirmed) return;
            const outcome = await manager.revokeDevice(deviceId);
            this._renderSetupDisposition(outcome);
            return;
        }
        const requestId = text(button.dataset.requestId);
        if (!requestId) {
            throw new Error('[DeviceLinkingManager] link request id is required');
        }
        if (action === 'approve' || action === 'reject') {
            if (this._pendingLinkDecisions.has(requestId) || button.disabled) return;
            const request = this._state.pendingLinkRequests.find(entry => entry.requestId === requestId);
            if (!request) {
                this.renderError({ message: 'This link request is no longer waiting for approval.' });
                return;
            }
            const generation = this._lifecycleGeneration;
            const serverProfileId = this._state.serverProfileId;
            const userId = this._state.userId;
            this._pendingLinkDecisions.add(requestId);
            this._linkDecisionOutcome = null;
            this.render();
            try {
                if (action === 'approve') {
                    const confirmed = await this._confirmLinkApproval(request, button.dataset.comparisonCode);
                    this._assertLifecycleGeneration(generation, 'approval confirmation');
                    if (this._state.serverProfileId !== serverProfileId || this._state.userId !== userId) return;
                    if (!confirmed) {
                        this._recordLinkDecisionOutcome({ result: { outcome: 'cancelled' } }, request, 'cancelled');
                        return;
                    }
                }
                const result = action === 'approve'
                    ? await manager.approveLinkRequest({ requestId, comparisonCode: button.dataset.comparisonCode })
                    : await manager.rejectLinkRequest(requestId);
                if (result.disposition === 'retired') return;
                this._assertLifecycleGeneration(generation, 'link decision result');
                if (this._state.serverProfileId !== serverProfileId || this._state.userId !== userId) return;
                this._recordLinkDecisionOutcome(result, request, action === 'approve' ? 'approved' : 'declined');
            } finally {
                this._pendingLinkDecisions.delete(requestId);
                if (this._isLifecycleGenerationCurrent(generation)) this.render();
            }
            return;
        }
        throw new Error(`[DeviceLinkingManager] unsupported link action: ${action}`);
    }

    _recordLinkDecisionOutcome(result, request, decision) {
        this._renderSetupDisposition(result);
        this._linkDecisionOutcome = { request, decision, result };
        const { message, failed } = this._linkDecisionFeedback();
        this.render();
        if (failed) this.renderError({ message });
    }

    _linkDecisionFeedback() {
        const { request, decision, result } = this._linkDecisionOutcome;
        const device = deviceDisplayName(request?.requestingDevice?.deviceLabel, request?.requestingDeviceId);
        const outcome = result.result?.outcome ?? result.refusal?.code;
        const trusted = this._state.trustedDevices.some(entry => entry.deviceId === request?.requestingDeviceId);
        const pending = this._state.pendingLinkRequests.some(entry => entry.requestId === request?.requestId);
        const intent = decision === 'cancelled'
            ? `Link approval cancelled for ${device}. No approval was sent from this device.`
            : `You asked to ${decision === 'approved' ? 'approve' : 'decline'} the link request for ${device}.`;
        const again = 'Request linking again on the other device.';
        const approverId = result.result?.linkRequest?.approvedByDeviceId;
        const approver = this._state.trustedDevices.find(entry => entry.deviceId === approverId);
        const approval = approverId && approverId === this._state.deviceId
            ? 'This device already approved this request.'
            : approver ? `This request was already approved by ${deviceDisplayName(approver.deviceLabel, approver.deviceId)}.`
                : 'This request was already approved.';
        if (trusted) return { failed: false, message: outcome === 'approved' && decision === 'approved'
            ? `Link request approved for ${device}. The new device is trusted. To remove it, untrust it below.`
            : `${intent} ${outcome === 'approved' ? approval : 'The latest device list confirms its access.'} The new device is trusted. To remove it, untrust it below.` };
        if (outcome === 'approved' || outcome === 'authority-unavailable') return {
            failed: false, message: `${intent} This approval no longer gives the new device access. The new device is not trusted. ${again}`
        };
        if (outcome === 'rejected') return { failed: decision !== 'declined', message: decision === 'declined'
            ? `Link request declined for ${device}. The new device is not trusted. ${again}`
            : `${intent} Another of your devices declined this link request. The new device is not trusted. ${again}` };
        if (outcome === 'expired') return { failed: true, message: `${intent} This link request expired. The new device is not trusted. ${again}` };
        if (!pending && request) return { failed: false,
            message: `${intent} This link request is no longer available or pending. The new device is not trusted. ${again}` };
        if (decision === 'cancelled') return { failed: false, message: `${intent} The request is still waiting for approval.` };
        if (outcome === 'certificate-not-yet-valid') return { failed: true, message: `${intent} ${this._statusText(this._state, result.result.linkRequest)}` };
        return { failed: true, message: `${intent} ${result.refusal?.message ?? `Could not finish the link decision for ${device}. Check your connection and try again.`}` };
    }

    _confirmLinkApproval(request, comparisonCode) {
        return new Promise(resolve => {
            const dialog = document.createElement('dialog');
            dialog.dataset.e2eeLinkApprovalDialog = request.requestId;
            for (const text of [
                `Link ${deviceDisplayName(request.requestingDevice?.deviceLabel, request.requestingDeviceId)} to your account?`,
                `Code: ${comparisonCode}`,
                'Approve only if the device you are linking shows this same code. This device will be able to read your messages and act as you.'
            ]) {
                const paragraph = document.createElement('p');
                paragraph.textContent = text;
                dialog.append(paragraph);
            }
            const cancel = document.createElement('button');
            cancel.textContent = 'Cancel';
            cancel.autofocus = true;
            cancel.dataset.e2eeLinkApprovalChoice = 'cancel';
            const approve = document.createElement('button');
            approve.textContent = 'Approve';
            approve.dataset.e2eeLinkApprovalChoice = 'approve';
            const settle = confirmed => { this._pendingUntrustConfirmation = null; dialog.remove(); resolve(confirmed); };
            this._pendingUntrustConfirmation = settle;
            cancel.addEventListener('click', () => settle(false), { once: true });
            approve.addEventListener('click', () => settle(true), { once: true });
            dialog.addEventListener('cancel', () => settle(false), { once: true });
            dialog.append(cancel, approve);
            this._content.append(dialog);
            dialog.showModal();
        });
    }

    _confirmUntrust(device) {
        return new Promise((resolve) => {
            const dialog = document.createElement('dialog');
            const message = document.createElement('p');
            message.textContent = `Untrust ${deviceDisplayName(device.deviceLabel, device.deviceId)}? This device will stop receiving encrypted messages. Your other devices, including devices it linked, will stay trusted. This does not sign it out of your account. If this is your last device holding the identity key, keep a recovery backup or another trusted device to set up future devices.`;
            const cancel = document.createElement('button');
            cancel.textContent = 'Cancel';
            const untrust = document.createElement('button');
            untrust.textContent = 'Untrust device';
            const settle = (confirmed) => { this._pendingUntrustConfirmation = null; dialog.remove(); resolve(confirmed); };
            this._pendingUntrustConfirmation = settle;
            cancel.addEventListener('click', () => settle(false), { once: true });
            untrust.addEventListener('click', () => settle(true), { once: true });
            dialog.addEventListener('cancel', () => settle(false), { once: true });
            dialog.append(message, cancel, untrust);
            this._content.append(dialog);
            dialog.showModal();
        });
    }

    _rotationDevices() {
        const devices = new Map(this._state.trustedDevices.map(device => [device.deviceId, device]));
        const intent = this._state.setup.intent;
        if (intent) for (const deviceId of intent.replacement.oldDeviceIds) {
            if (!devices.has(deviceId)) devices.set(deviceId, { deviceId, deviceLabel: `Device ${shortId(deviceId)}` });
        }
        return [...devices.values()].sort((left, right) => left.deviceId.localeCompare(right.deviceId));
    }

    _confirmRotationCancellation() {
        return new Promise(resolve => {
            const dialog = document.createElement('dialog');
            const explanation = document.createElement('p');
            explanation.textContent = 'Cancel this rotation? The new key made on this device for it is revoked. Your other devices stay trusted, and you can start Replace again with your password.';
            const keep = document.createElement('button');
            keep.textContent = 'Keep it';
            const confirm = document.createElement('button');
            confirm.textContent = 'Cancel this rotation';
            const settle = confirmed => { this._pendingUntrustConfirmation = null; dialog.remove(); resolve(confirmed); };
            this._pendingUntrustConfirmation = settle;
            keep.addEventListener('click', () => settle(false), { once: true });
            confirm.addEventListener('click', () => settle(true), { once: true });
            dialog.addEventListener('cancel', () => settle(false), { once: true });
            dialog.append(explanation, keep, confirm);
            this._content.append(dialog);
            dialog.showModal();
        });
    }

    _confirmRotationTakeover() {
        return new Promise(resolve => {
            const dialog = document.createElement('dialog');
            const explanation = document.createElement('p');
            explanation.textContent = `Cancel the rotation started on ${this._state.setup.intent.device.deviceLabel} and start a new one. The combined list of devices to untrust is:`;
            dialog.append(explanation);
            for (const device of this._rotationDevices()) {
                const row = document.createElement('p');
                row.textContent = `${device.deviceLabel} (${shortId(device.deviceId)})`;
                dialog.append(row);
            }
            const cancel = document.createElement('button');
            cancel.textContent = 'Cancel';
            const confirm = document.createElement('button');
            confirm.textContent = `Untrust these ${this._rotationDevices().length} devices`;
            const settle = confirmed => { this._pendingUntrustConfirmation = null; dialog.remove(); resolve(confirmed); };
            this._pendingUntrustConfirmation = settle;
            cancel.addEventListener('click', () => settle(false), { once: true });
            confirm.addEventListener('click', () => settle(true), { once: true });
            dialog.addEventListener('cancel', () => settle(false), { once: true });
            dialog.append(cancel, confirm);
            this._content.append(dialog);
            dialog.showModal();
        });
    }

    _replacementConfirmation() {
        const password = this._content?.querySelector('[data-e2ee-link-field="replacementPassword"]')?.value;
        return {
            currentPassword: password,
            dangerConfirmation: 'replace-e2ee-identity',
            untrustDeviceIds: this._rotationDevices().map(device => device.deviceId).sort(),
            takeoverReplacementId: null
        };
    }

    renderError(error) {
        if (!this._content) {
            return;
        }
        const status = this._content.querySelector('[data-e2ee-link-status]');
        if (status) {
            status.textContent = error instanceof Error ? LINKING_ACTION_FAILED_TEXT : text(error?.message) || LINKING_ACTION_FAILED_TEXT;
            status.dataset.state = 'error';
        }
    }

    render() {
        this._pendingUntrustConfirmation?.(false);
        if (!this._content) {
            return;
        }
        const state = this._state;
        this._renderAppBanner(state);
        this._renderLinkRequestBanner(state);
        const scopeKey = `${text(state.serverProfileId)}:${text(state.userId)}`;
        const field = this._renderedScopeKey === scopeKey ? this._content.querySelector('[data-e2ee-link-field="replacementPassword"]') : null;
        const draft = field ? { value: field.value, focused: document.activeElement === field, selectionStart: field.selectionStart, selectionEnd: field.selectionEnd } : null;
        const currentDeviceId = text(state.deviceId);
        const trustedDevices = state.trustedDevices;
        const requests = approvalRequests(state);
        const localPending = state.pendingLinkRequest;

        const root = document.createDocumentFragment();
        const fieldset = document.createElement('fieldset');
        fieldset.className = 'control-group e2ee-linking-section';

        const legend = document.createElement('legend');
        legend.textContent = 'Trusted Devices';
        fieldset.appendChild(legend);

        const decisionFeedback = this._linkDecisionOutcome ? this._linkDecisionFeedback() : null;
        const status = document.createElement('div');
        status.className = 'e2ee-linking-status';
        status.dataset.e2eeLinkStatus = 'true';
        status.dataset.state = decisionFeedback?.failed || text(state.lastError?.message) ? 'error' : 'ready';
        status.textContent = this._replacementInProgress ? 'Replacing encrypted chat identity...' : this._statusText(state, localPending);
        if (decisionFeedback && decisionFeedback.message !== status.textContent) {
            const outcome = document.createElement('p');
            outcome.textContent = decisionFeedback.message;
            status.appendChild(outcome);
        }
        fieldset.appendChild(status);
        if (this._linkDecisionOutcome) {
            const dismiss = document.createElement('button');
            dismiss.type = 'button';
            dismiss.className = 'secondary small';
            dismiss.dataset.e2eeLinkAction = 'dismiss-link-outcome';
            dismiss.textContent = 'Dismiss';
            fieldset.appendChild(dismiss);
        }
        if (this._lastReplacementResult) {
            const result = document.createElement('div');
            result.className = 'settings-muted-text';
            result.dataset.e2eeReplacementResult = 'true';
            result.textContent = replacementResultText(this._lastReplacementResult);
            fieldset.appendChild(result);
        }
        fieldset.appendChild(this._renderReadinessSurface(state));

        const toolbar = document.createElement('div');
        toolbar.className = 'e2ee-linking-toolbar';
        const refresh = document.createElement('button');
        refresh.type = 'button';
        refresh.className = 'secondary small';
        refresh.dataset.e2eeLinkAction = 'refresh';
        refresh.textContent = 'Refresh';
        toolbar.appendChild(refresh);
        fieldset.appendChild(toolbar);

        if (['recoveryRequired', 'lostAll'].includes(state.setup.kind)) {
            fieldset.appendChild(this._renderRecoveryRequired(state.recoveryRequired ?? { reason: 'lost-all', message: 'Restore from your recovery backup, or create a new identity after confirming which devices to untrust.' }));
        }
        if (state.setup.kind === 'ceremony' && state.setup.refusal?.code === 'E2EE_IDENTITY_REPLACEMENT_UNRECOVERABLE') {
            const section = document.createElement('section');
            const cancel = document.createElement('button');
            cancel.type = 'button';
            cancel.dataset.e2eeLinkAction = 'abandon-rotation';
            cancel.textContent = 'Cancel this rotation';
            cancel.disabled = this._replacementInProgress;
            section.appendChild(cancel);
            fieldset.appendChild(section);
        }
        fieldset.appendChild(this._renderPendingApprovals(requests));
        fieldset.appendChild(this._renderLocalPending(localPending, state.setupDisposition === 'recovery-required' ? state.recoveryRequired : null));
        fieldset.appendChild(this._renderTrustedDevices(trustedDevices, currentDeviceId));
        fieldset.appendChild(this._renderPendingRevocations(state.pendingDeviceRevocations, state.finishedDeviceRevocations));
        root.appendChild(fieldset);

        this._content.replaceChildren(root);
        const replacement = this._content.querySelector('[data-e2ee-link-field="replacementPassword"]');
        if (draft && replacement) {
            replacement.value = draft.value;
            if (draft.focused) {
                replacement.focus();
                replacement.setSelectionRange(draft.selectionStart, draft.selectionEnd);
            }
        }
        this._renderedScopeKey = scopeKey;
        this._scheduleLinkExpiryRefresh(state);
    }

    _statusText(state, localPending) {
        if (isProfileStorageUnavailableError(state.lastError) || isWorkerLossError(state.lastError)) return this._readinessBannerText(state);
        if (state.lastError?.message) {
            return state.lastError.message;
        }
        if (state.setup.refusal?.message) return state.setup.refusal.message;
        if (localPending) {
            return `Link pending: ${shortId(localPending.requestId)}`;
        }
        if (['recovery-required', 'storage-unreadable'].includes(state.setupDisposition) && state.recoveryRequired) {
            return 'Recovery required before encrypted chat can unlock';
        }
        if (text(state.deviceId)) {
            return `This device: ${shortId(state.deviceId)}`;
        }
        return 'No trusted device is active';
    }

    _renderReadinessSurface(state) {
        const section = document.createElement('section');
        section.className = 'e2ee-readiness-surface';
        const title = document.createElement('h3');
        title.textContent = 'Encrypted Chat Readiness';
        const body = document.createElement('p');
        body.className = 'settings-muted-text';
        if (isWorkerLossError(state.lastError)) {
            body.textContent = this._readinessBannerText(state);
            section.dataset.state = 'worker-unavailable';
        } else if (state.heldElsewhere) {
            body.textContent = this._readinessBannerText(state);
            section.dataset.state = 'held-elsewhere';
        } else if (isAdmissionFailure(state)) {
            body.textContent = ADMISSION_FAILURE_MESSAGE;
            section.dataset.state = 'failed';
        } else if (['recovery-required', 'storage-unreadable'].includes(state.setupDisposition) && state.recoveryRequired) {
            body.textContent = this._readinessBannerText(state);
            section.dataset.state = 'recovery-required';
        } else if (state.pendingLinkRequest) {
            body.textContent = 'This device is not linked yet. Approve the link request from a trusted device.';
            section.dataset.state = 'pending-link';
        } else if (state.sendReadiness?.status === 'ready') {
            const generation = Number(state.activeUserIdentityRoot?.generation);
            body.textContent = Number.isSafeInteger(generation)
                ? `Ready on identity generation ${generation}.`
                : 'Ready for encrypted chat.';
            section.dataset.state = 'ready';
        } else {
            body.textContent = 'Waiting for encrypted chat identity readiness.';
            section.dataset.state = 'waiting';
        }
        const notice = state.identityFormatReset === true ? document.createElement('p') : null;
        if (notice) {
            notice.className = 'settings-muted-text';
            notice.dataset.e2eeIdentityFormatReset = 'true';
            notice.textContent = 'Encrypted chat has been set up again on this computer. Messages encrypted with the previous keys cannot be shown.';
        }
        const actions = document.createElement('div');
        actions.className = 'e2ee-linking-actions';
        if (isWorkerLossError(state.lastError)) actions.append(this._createRetryEncryptedChatButton());
        else if (isStorageScopeVerificationUnavailableError(state.lastError)) actions.hidden = true;
        else if (isProfileStorageUnavailableError(state.lastError)) actions.append(this._createReadinessActionButton('Open Encryption settings', 'link'));
        else if (state.heldElsewhere) actions.append(this._createUseHereButton());
        else if (isAdmissionFailure(state)) actions.append(this._createRetryEncryptedChatButton(), this._createReadinessActionButton('Open Encryption settings', 'link'));
        else if (state.setupDisposition === 'linkable') {
            const link = document.createElement('button');
            link.type = 'button';
            link.dataset.e2eeLinkAction = 'link-device';
            link.textContent = 'Link this device';
            const lostAll = document.createElement('button');
            lostAll.type = 'button';
            lostAll.dataset.e2eeLinkAction = 'lost-all';
            lostAll.textContent = 'I no longer have my other devices';
            actions.append(link, lostAll);
        } else if (state.setup.kind === 'coreUnavailable') {
            const link = document.createElement('button');
            link.type = 'button';
            link.dataset.e2eeLinkAction = 'link-device';
            link.textContent = 'Link this device';
            actions.append(link, this._createReadinessActionButton('Restore', 'restore'));
        } else if (state.setup.kind === 'storageUnreadable') {
            const link = document.createElement('button');
            link.type = 'button';
            link.dataset.e2eeLinkAction = 'link-device';
            link.textContent = 'Link this device';
            const lostAll = document.createElement('button');
            lostAll.type = 'button';
            lostAll.dataset.e2eeLinkAction = 'lost-all';
            lostAll.textContent = 'I no longer have my other devices';
            actions.append(link, this._createReadinessActionButton('Restore', 'restore'), lostAll);
        } else if (['recoveryRequired', 'lostAll'].includes(state.setup.kind)) actions.append(
            this._createReadinessActionButton('Restore', 'restore'),
            this._createReadinessActionButton('Replace', 'replace')
        );
        if (state.activeUserIdentityRootFingerprint) {
            const fingerprint = document.createElement('p');
            fingerprint.className = 'e2ee-identity-root-fingerprint';
            fingerprint.dataset.identityRootFingerprint = state.activeUserIdentityRootFingerprint;
            fingerprint.textContent = `Your identity key: ${state.activeUserIdentityRootFingerprint}`;
            section.append(title, body, fingerprint, actions);
            if (notice) body.after(notice);
            return section;
        }
        section.append(title, body, actions);
        if (notice) body.after(notice);
        return section;
    }

    _renderPendingApprovals(requests) {
        const section = document.createElement('section');
        section.className = 'e2ee-linking-list';
        const title = document.createElement('h3');
        title.textContent = 'Requests';
        section.appendChild(title);

        if (requests.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'settings-muted-text';
            empty.textContent = 'No pending requests';
            section.appendChild(empty);
            return section;
        }

        for (const request of requests) {
            const row = document.createElement('div');
            row.dataset.e2eeLinkRequestRow = request.requestId;
            row.className = 'e2ee-linking-row';
            const details = document.createElement('div');
            details.className = 'e2ee-linking-row-details';
            const label = document.createElement('strong');
            label.textContent = deviceDisplayName(request.requestingDevice?.deviceLabel, request.requestingDeviceId);
            const meta = document.createElement('span');
            meta.textContent = `Requested ${formatDate(request.createdAt)}`;
            details.append(label, meta);

            const actions = document.createElement('div');
            actions.className = 'e2ee-linking-actions';
            const approve = document.createElement('button');
            approve.type = 'button';
            approve.className = 'primary small';
            approve.dataset.e2eeLinkAction = 'approve';
            approve.dataset.requestId = request.requestId;
            approve.textContent = 'Approve';
            approve.ariaLabel = `Approve link request from ${label.textContent}`;
            approve.disabled = true;
            const comparison = document.createElement('p');
            const matchLabel = document.createElement('label');
            const match = document.createElement('input');
            match.type = 'checkbox';
            match.checked = false;
            match.ariaLabel = `The codes match on ${label.textContent} and this device`;
            matchLabel.append(match, document.createTextNode('The codes match'));
            const admission = document.createElement('p');
            const deciding = this._pendingLinkDecisions.has(request.requestId);
            match.disabled = deciding;
            admission.textContent = deciding
                ? 'A link decision is in progress on this device. Finish the confirmation or wait for the result.'
                : this._state.setupDisposition === 'ready'
                ? 'Compare the codes and tick The codes match to enable Approve.'
                : 'This device must finish encrypted chat setup before it can approve or decline requests.';
            details.append(comparison, matchLabel, admission);
            const generation = this._lifecycleGeneration;
            this.getDeviceIdentityManager().getLinkComparisonCode(request).then((code) => {
                this._assertLifecycleGeneration(generation, 'link comparison');
                comparison.textContent = `Compare this code on both devices before approving: ${code}`;
                approve.dataset.comparisonCode = code;
                match.addEventListener('change', () => {
                    approve.disabled = match.checked && this._state.setupDisposition === 'ready'
                        ? this._pendingLinkDecisions.has(request.requestId) : true;
                });
            }).catch((error) => {
                if (generation === this._lifecycleGeneration) comparison.textContent = error.message;
            });
            const reject = document.createElement('button');
            reject.type = 'button';
            reject.className = 'secondary small';
            reject.dataset.e2eeLinkAction = 'reject';
            reject.dataset.requestId = request.requestId;
            reject.textContent = 'Reject';
            reject.ariaLabel = `Reject link request from ${label.textContent}`;
            reject.disabled = deciding || this._state.setupDisposition !== 'ready';
            actions.append(approve, reject);
            row.append(details, actions);
            section.appendChild(row);
        }
        return section;
    }

    _renderLocalPending(request, recoveryRequired = null) {
        const section = document.createElement('section');
        section.className = 'e2ee-linking-list';
        const title = document.createElement('h3');
        title.textContent = 'Link Status';
        section.appendChild(title);

        const body = document.createElement('p');
        body.className = 'settings-muted-text';
        body.textContent = request?.status === 'approved' && this._state.setupDisposition === 'linkable'
            ? 'This approval no longer gives this device access. Request again from another trusted device.'
            : request?.status === 'expired'
            ? 'This link request expired. Request again when your other device is available.'
            : request?.status === 'rejected' ? 'This link request was declined.'
                : request?.status === 'pending' ? 'Waiting for approval on another trusted device.'
                    : this._state.setupDisposition === 'ready' ? 'Trusted'
                        : recoveryRequired ? 'Recovery required' : 'Waiting for encrypted chat identity readiness.';
        section.appendChild(body);
        const approvedCredential = request?.status === 'approved' && this._state.setupDisposition === 'linkable'
            ? this._state.setup.decision?.device?.publicCredential ?? null : null;
        if (this._linkRootConfirmation?.publicCredential !== approvedCredential) this._linkRootConfirmation = null;
        if (approvedCredential !== null) {
            if (this._linkRootConfirmation) this._appendLinkRootConfirmation(section, body, this._linkRootConfirmation);
            const generation = this._lifecycleGeneration;
            this.getDeviceIdentityManager().getLinkApprovalRootConfirmation().then((confirmation) => {
                this._assertLifecycleGeneration(generation, 'requester identity confirmation');
                if (this._state.setup.decision?.device?.publicCredential !== approvedCredential
                    || this._linkRootConfirmation?.rootPublicKey === confirmation?.rootPublicKey) return;
                this._linkRootConfirmation = confirmation
                    ? { publicCredential: approvedCredential, rootPublicKey: confirmation.rootPublicKey, fingerprint: confirmation.fingerprint, confirmed: false }
                    : null;
                this.render();
            }).catch((error) => { if (generation === this._lifecycleGeneration) body.textContent = error.message; });
        }
        if (request?.status === 'pending') {
            const comparison = document.createElement('p');
            section.append(comparison);
            const generation = this._lifecycleGeneration;
            this.getDeviceIdentityManager().getOwnLinkComparisonCode().then((code) => {
                this._assertLifecycleGeneration(generation, 'requester comparison');
                comparison.textContent = `Compare this code with the one shown on your other device: ${code}`;
            }).catch((error) => { if (generation === this._lifecycleGeneration) comparison.textContent = error.message; });
        }
        if (this._state.setupDisposition === 'linkable') {
            const action = document.createElement('button');
            action.type = 'button';
            action.dataset.e2eeLinkAction = request ? 'request-again' : 'link-device';
            action.textContent = request ? 'Request again' : 'Link this device';
            section.append(action);
        }
        return section;
    }

    _appendLinkRootConfirmation(section, body, held) {
        body.textContent = 'Your other device approved linking this device. Before this device uses your encrypted identity, open Settings > Security on your other device and check that it shows the same identity key.';
        const identityKey = document.createElement('p');
        identityKey.dataset.e2eeLinkIdentityKey = held.fingerprint;
        identityKey.textContent = `Identity key: ${held.fingerprint}`;
        const label = document.createElement('label');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = held.confirmed;
        label.append(checkbox, document.createTextNode('The identity keys match'));
        const finish = document.createElement('button');
        finish.type = 'button';
        finish.className = 'primary small';
        finish.dataset.e2eeLinkAction = 'confirm-link-identity';
        finish.dataset.rootPublicKey = held.rootPublicKey;
        finish.textContent = 'Finish linking';
        finish.disabled = !held.confirmed;
        checkbox.addEventListener('change', () => {
            if (this._linkRootConfirmation !== held) return;
            held.confirmed = checkbox.checked;
            finish.disabled = !checkbox.checked;
        });
        section.append(identityKey, label, finish);
    }

    _renderRecoveryRequired(recoveryRequired) {
        const section = document.createElement('section');
        section.className = 'e2ee-linking-list';
        const title = document.createElement('h3');
        title.textContent = 'Recovery Required';
        section.appendChild(title);

        const body = document.createElement('p');
        body.className = 'settings-muted-text';
        body.textContent = text(recoveryRequired.message) || (
            recoveryRequired.reason === 'local-secure-storage-unreadable'
                    ? 'Encrypted chat local secure storage cannot be unlocked. Restore from Recovery or explicitly replace this identity.'
                : 'Local encrypted storage is missing. Restore from Recovery or replace this identity.'
        );
        section.appendChild(body);

        const actions = document.createElement('div');
        actions.className = 'e2ee-linking-actions';
        actions.appendChild(this._renderReplacementPasswordField());
        actions.appendChild(this._renderReplacementConfirmationField());
        const replace = document.createElement('button');
        replace.type = 'button';
        replace.className = 'secondary small';
        replace.dataset.e2eeLinkAction = 'replace-lost';
        replace.disabled = this._replacementInProgress;
        replace.ariaDisabled = this._replacementInProgress ? 'true' : 'false';
        replace.textContent = this._replacementInProgress ? 'Replacing...' : `Untrust these ${this._rotationDevices().length} devices`;
        actions.appendChild(replace);
        const intent = this._state.setup.intent;
        if (intent && this._state.setup.kind !== 'ceremony') {
            const takeover = document.createElement('button');
            takeover.type = 'button';
            takeover.dataset.e2eeLinkAction = 'takeover-rotation';
            takeover.textContent = `Cancel the rotation started on ${intent.device.deviceLabel} and start a new one`;
            takeover.disabled = this._replacementInProgress;
            actions.append(takeover);
        }
        section.appendChild(actions);
        return section;
    }

    _renderReplacementPasswordField() {
        const label = document.createElement('label');
        label.className = 'e2ee-linking-field';
        const textNode = document.createElement('span');
        textNode.textContent = 'Password';
        const input = document.createElement('input');
        input.type = 'password';
        input.autocomplete = 'current-password';
        input.dataset.e2eeLinkField = 'replacementPassword';
        input.disabled = this._replacementInProgress;
        label.append(textNode, input);
        return label;
    }

    _renderReplacementConfirmationField() {
        const details = document.createElement('div');
        const message = document.createElement('p');
        message.textContent = 'Create a new encrypted identity? Contacts will be asked to verify it. This does not restore old messages.';
        details.append(message);
        for (const device of this._rotationDevices()) {
            const row = document.createElement('p');
            row.textContent = `${device.deviceLabel} (${shortId(device.deviceId)})`;
            details.append(row);
        }
        const keep = document.createElement('p');
        keep.textContent = 'To keep a device, link this computer from it instead.';
        details.append(keep);
        return details;
    }

    _renderTrustedDevices(devices, currentDeviceId) {
        const section = document.createElement('section');
        section.className = 'e2ee-linking-list';
        const title = document.createElement('h3');
        title.textContent = 'Devices';
        section.appendChild(title);

        if (devices.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'settings-muted-text';
            empty.textContent = 'No trusted devices';
            section.appendChild(empty);
            return section;
        }

        for (const device of devices) {
            const row = document.createElement('div');
            row.dataset.e2eeTrustedDeviceRow = device.deviceId;
            row.className = 'e2ee-linking-row';
            const details = document.createElement('div');
            details.className = 'e2ee-linking-row-details';
            const label = document.createElement('strong');
            label.textContent = `${deviceDisplayName(device.deviceLabel, device.deviceId)}${device.deviceId === currentDeviceId ? ' (this device)' : ''}`;
            const meta = document.createElement('span');
            meta.textContent = `Last seen ${formatDate(device.lastSeenAt) || 'never'} | Linked ${formatDate(device.linkedAt || device.createdAt)}`;
            details.append(label, meta);
            row.appendChild(details);
            if (device.deviceId !== currentDeviceId) {
                const actions = document.createElement('div');
                actions.className = 'e2ee-linking-actions';
                const revoke = document.createElement('button');
                revoke.type = 'button';
                revoke.className = 'secondary small';
                revoke.dataset.e2eeLinkAction = 'revoke';
                revoke.dataset.deviceId = device.deviceId;
                revoke.disabled = this._state.setupDisposition !== 'ready';
                revoke.textContent = 'Untrust device';
                revoke.ariaLabel = `Untrust device ${label.textContent}`;
                actions.appendChild(revoke);
                row.appendChild(actions);
            }
            section.appendChild(row);
        }
        return section;
    }

    _renderPendingRevocations(pending, finished) {
        if (pending.length === 0 && finished.length === 0) return document.createDocumentFragment();
        const section = document.createElement('section');
        section.className = 'e2ee-linking-list';
        section.dataset.e2eePendingRevocations = 'true';
        const title = document.createElement('h3');
        title.textContent = 'Finishing untrust';
        section.appendChild(title);
        for (const revocation of pending) {
            const codes = [...new Set(revocation.pendingRooms.map((room) => room.code))].sort();
            const count = revocation.pendingRooms.length;
            const notice = document.createElement('p');
            notice.className = 'settings-muted-text';
            notice.dataset.e2eePendingRevocation = revocation.deviceId;
            notice.dataset.reasonCodes = codes.join(',');
            notice.textContent = [
                `${shortId(revocation.deviceId)} is untrusted. Removing it from ${count} ${count === 1 ? 'conversation' : 'conversations'} is still in progress.`,
                ...codes.map(pendingRevocationReasonText)
            ].join(' ');
            section.appendChild(notice);
        }
        for (const deviceId of finished) {
            const notice = document.createElement('p');
            notice.className = 'settings-muted-text';
            notice.dataset.e2eeFinishedRevocation = deviceId;
            notice.textContent = `${shortId(deviceId)} is untrusted and has been removed from every conversation.`;
            section.appendChild(notice);
        }
        return section;
    }

    destroy() {
        this._pendingUntrustConfirmation?.(false);
        if (this._destroyPromise) {
            return this._destroyPromise;
        }
        let resolveDestroy;
        let rejectDestroy;
        const completion = new Promise((resolve, reject) => {
            resolveDestroy = resolve;
            rejectDestroy = reject;
        });
        this._destroyPromise = completion;
        if (!this._destroyed) {
            this._destroyed = true;
            this._lifecycleGeneration += 1;
            const cancellation = new Error('[DeviceLinkingManager] contact replay owner was destroyed');
            cancellation.code = 'CLIENT_V2_OPERATION_CANCELLED';
            this._contactReplayController.abort(cancellation);
            this._destroyDetachOperations = new Set([
                () => this.removeGlobalEventListener(STATE_EVENT, this._onStateChanged),
                () => this.removeGlobalEventListener(PENDING_EVENT, this._onServerPush),
                () => this.removeGlobalEventListener(DECIDED_EVENT, this._onServerPush),
                () => this.removeGlobalEventListener(USER_DEVICE_IDENTITY_CHANGED_EVENT, this._onUserDeviceIdentityChanged),
                () => {
                    this._content?.removeEventListener('click', this._onContentClick);
                    this._content = null;
                },
                () => this._resetReplacementLifecycle(),
                () => { this._linkDecisionOutcome = null; },
                () => { clearTimeout(this._linkExpiryTimer); this._linkExpiryTimer = null; },
                () => this._linkRequestBanner?.remove()
            ]);
        }
        const failures = new Set();
        const operations = Promise.allSettled(this._contactReplayOperations);
        let rawOperations;
        try {
            rawOperations = this._contactReplayManager
                ? this._contactReplayManager.drainDeliveredRoomReplays(this._contactReplayController.signal)
                : Promise.resolve([]);
        } catch (error) {
            rawOperations = Promise.reject(error);
        }
        for (const detach of this._destroyDetachOperations) {
            try {
                detach();
                this._destroyDetachOperations.delete(detach);
            } catch (error) {
                failures.add(error);
            }
        }
        const drain = (async () => {
            const outcomes = await Promise.allSettled([operations, rawOperations]);
            for (const outcome of outcomes) {
                const results = outcome.status === 'fulfilled' ? outcome.value : [outcome];
                for (const result of results) {
                    if (result.status === 'fulfilled' && result.value?.outcome === 'cancelled') {
                        this.logger?.client?.debug?.('[DeviceLinkingManager] Contact replay settled as an owned connection cancellation at destroy');
                    }
                    if (result.status === 'rejected'
                        && result.reason !== this._contactReplayController.signal.reason
                        && !isUnverifiedUserRootChangeError(result.reason)) {
                        failures.add(result.reason);
                    }
                }
            }
            if (failures.size > 0) {
                throw new AggregateError([...failures], '[DeviceLinkingManager] contact replay cleanup failed');
            }
        })();
        drain.then(resolveDestroy, (error) => {
            this._destroyPromise = null;
            rejectDestroy(error);
        });
        return completion;
    }

    getSnapshot() {
        const state = this._state;
        return Object.freeze({
            source: SOURCE,
            heldElsewhere: state.heldElsewhere,
            identityFormatReset: state.identityFormatReset === true,
            deviceCoreUnavailable: state.deviceCoreUnavailable,
            serverProfileId: text(state.serverProfileId) || null,
            userId: text(state.userId) || null,
            deviceId: text(state.deviceId) || null,
            pendingLinkRequest: linkRequestSnapshot(state.pendingLinkRequest),
            pendingLinkRequests: Object.freeze(state.pendingLinkRequests.map(linkRequestSnapshot)),
            trustedDevices: Object.freeze(state.trustedDevices.map(trustedDeviceSnapshot)),
            replacementInProgress: this._replacementInProgress,
            lastReplacementStartedAt: this._lastReplacementStartedAt,
            lastReplacementResult: this._lastReplacementResult,
            activeUserIdentityRoot: state.activeUserIdentityRoot === null ? null : Object.freeze({ ...state.activeUserIdentityRoot }),
            activeUserIdentityRootFingerprint: text(state.activeUserIdentityRootFingerprint) || null,
            sendReadiness: state.sendReadiness === null ? null : Object.freeze({ ...state.sendReadiness }),
            recoveryRequired: state.recoveryRequired === null ? null : Object.freeze({ ...state.recoveryRequired }),
            lastDecision: linkRequestSnapshot(state.lastDecision),
            lastError: state.lastError
                ? Object.freeze({
                    name: text(state.lastError.name) || null,
                    message: text(state.lastError.message) || null,
                    code: text(state.lastError.code) || null,
                    stage: text(state.lastError.stage) || null
                })
                : null
        });
    }
}

export default DeviceLinkingManager;
