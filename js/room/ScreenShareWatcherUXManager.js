function normalizeWatcherDisplayName(payload) {
    const watcherDisplayName = String(payload?.watcherDisplayName ?? '').trim();
    if (watcherDisplayName) {
        return watcherDisplayName;
    }

    const watcherUserId = (payload?.watcherUserId ?? '');
    if (watcherUserId) {
        return watcherUserId;
    }

    return 'Someone';
}

export class ScreenShareWatcherUXManager {
    constructor(dependencies = {}) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('ScreenShareWatcherUXManager requires a dependencies object');
        }
        if (typeof dependencies.addGlobalEventListener !== 'function') {
            throw new Error('ScreenShareWatcherUXManager requires function dependency: addGlobalEventListener');
        }
        if (typeof dependencies.removeGlobalEventListener !== 'function') {
            throw new Error('ScreenShareWatcherUXManager requires function dependency: removeGlobalEventListener');
        }
        if (typeof dependencies.getActiveVoiceSession !== 'function') {
            throw new Error('ScreenShareWatcherUXManager requires function dependency: getActiveVoiceSession');
        }
        if (typeof dependencies.getCaptureProviderLifecycleOwner !== 'function') {
            throw new Error('ScreenShareWatcherUXManager requires function dependency: getCaptureProviderLifecycleOwner');
        }

        this.logger = dependencies.logger || null;
        this.addGlobalEventListener = dependencies.addGlobalEventListener;
        this.removeGlobalEventListener = dependencies.removeGlobalEventListener;
        this.getActiveVoiceSession = dependencies.getActiveVoiceSession;
        this.getCaptureProviderLifecycleOwner = dependencies.getCaptureProviderLifecycleOwner;
        this.toastDurationMs = Number.isFinite(Number(dependencies.toastDurationMs))
            ? Math.max(1500, Number(dependencies.toastDurationMs))
            : 4200;
        this.maxVisibleNames = Number.isFinite(Number(dependencies.maxVisibleNames))
            ? Math.max(1, Number(dependencies.maxVisibleNames))
            : 3;

        const elements = dependencies.elements || {};
        this.shareButtonEl = elements.shareButton || document.getElementById('btn_shareScreen');
        this.shareStatusEl = elements.shareStatus || document.getElementById('share_screen_status');
        this.sidebarHeaderEl = elements.sidebarHeader;
        if (!this.sidebarHeaderEl) {
            this.sidebarHeaderEl = this.shareButtonEl?.closest('.sidebar-header');
        }
        if (!this.sidebarHeaderEl) {
            this.sidebarHeaderEl = document.querySelector('.sidebar-header');
        }

        this.summaryEl = elements.summary || document.getElementById('screenShareWatcherSummary');
        this.toastContainerEl = elements.toastContainer || document.getElementById('screenShareWatcherToasts');

        this.activeVoiceSession = null;
        this.currentProducerId = null;
        this.currentWatchers = [];

        this._boundRosterListener = null;
        this._boundDeltaListener = null;
        this._boundLifecycleListener = null;
        this._captureProviderLifecycleOwner = null;
        this._captureLifecycleUnsubscribe = null;
        this._destroyed = false;
        this._boundActiveVoiceSessionChanged = this._handleActiveVoiceSessionChanged.bind(this);
        this.addGlobalEventListener('active-voice-session-changed', this._boundActiveVoiceSessionChanged);

        const initialActiveVoiceSession = this.getActiveVoiceSession();
        if (initialActiveVoiceSession) {
            this.attachActiveVoiceSession(initialActiveVoiceSession);
        }
    }

    attachActiveVoiceSession(activeVoiceSession) {
        if (this.activeVoiceSession === activeVoiceSession) {
            this._refreshSummaryFromActiveVoiceSession();
            return;
        }

        this.detachActiveVoiceSession();

        if (!activeVoiceSession || typeof activeVoiceSession.watcherRoster?.on !== 'function') {
            return;
        }

        this.activeVoiceSession = activeVoiceSession;
        this._boundRosterListener = (payload) => this._handleRosterEvent(payload);
        this._boundDeltaListener = (payload) => this._handleDeltaEvent(payload);
        this._boundLifecycleListener = (payload) => this._handleLifecycleEvent(payload);

        this.activeVoiceSession.watcherRoster.on('screenShareWatcherRoster', this._boundRosterListener);
        this.activeVoiceSession.watcherRoster.on('screenShareWatcherDelta', this._boundDeltaListener);
        this.activeVoiceSession.watcherRoster.on('screenShareWatcherLifecycle', this._boundLifecycleListener);


        this._refreshSummaryFromActiveVoiceSession();
    }

    detachActiveVoiceSession() {
        if (!this.activeVoiceSession) {
            this._clearWatcherState();
            return;
        }

        try {
            if (this._boundRosterListener && typeof this.activeVoiceSession.watcherRoster.off === 'function') {
                this.activeVoiceSession.watcherRoster.off('screenShareWatcherRoster', this._boundRosterListener);
            }
            if (this._boundDeltaListener && typeof this.activeVoiceSession.watcherRoster.off === 'function') {
                this.activeVoiceSession.watcherRoster.off('screenShareWatcherDelta', this._boundDeltaListener);
            }
            if (this._boundLifecycleListener && typeof this.activeVoiceSession.watcherRoster.off === 'function') {
                this.activeVoiceSession.watcherRoster.off('screenShareWatcherLifecycle', this._boundLifecycleListener);
            }
        } catch (error) {
            this.logger?.client?.warn?.('[ScreenShareWatcherUXManager] Failed to unbind room client listeners', error);
        }


        this.activeVoiceSession = null;
        this._boundRosterListener = null;
        this._boundDeltaListener = null;
        this._boundLifecycleListener = null;
        this._clearWatcherState();
    }

    destroy() {
        if (this._destroyed) {
            return;
        }
        this._destroyed = true;
        if (this._captureLifecycleUnsubscribe) {
            this._captureLifecycleUnsubscribe();
            this._captureLifecycleUnsubscribe = null;
        }
        this._captureProviderLifecycleOwner = null;
        this.detachActiveVoiceSession();
        this.removeGlobalEventListener('active-voice-session-changed', this._boundActiveVoiceSessionChanged);
        this._boundActiveVoiceSessionChanged = null;
    }

    _handleActiveVoiceSessionChanged(event) {
        const activeVoiceSession = event?.detail?.activeVoiceSession || null;
        if (!activeVoiceSession) {
            this.detachActiveVoiceSession();
            return;
        }

        this.attachActiveVoiceSession(activeVoiceSession);
    }

    _handleRosterEvent(payload) {
        const producerId = (payload?.producerId || '');
        if (!producerId) return;

        const lifecycleSnapshot = this._getCaptureLifecycleSnapshot();
        const isTerminalRoster =
            payload?.reason === 'producer-closed' &&
            Array.isArray(payload.watchers) &&
            payload.watchers.length === 0;
        if (!this._isLocalProducer(producerId, {
            allowTerminalRoster: isTerminalRoster,
            lifecycleSnapshot
        })) {
            return;
        }

        this.currentProducerId = producerId;
        this.currentWatchers = this._normalizeWatchers(payload.watchers);
        this._renderSummary(lifecycleSnapshot);
        if (isTerminalRoster) {
            this.currentProducerId = null;
        }
    }

    _handleDeltaEvent(payload) {
        const producerId = (payload?.producerId || '');
        const lifecycleSnapshot = this._getCaptureLifecycleSnapshot();
        if (!producerId || !this._isLocalProducer(producerId, { lifecycleSnapshot })) {
            return;
        }

        const snapshot = this.activeVoiceSession?.watcherRoster?.getRoster(producerId);
        if (!snapshot || !Array.isArray(snapshot.watchers)) {
            return;
        }

        this.currentProducerId = producerId;
        this.currentWatchers = this._normalizeWatchers(snapshot.watchers);
        this._renderSummary(lifecycleSnapshot);
    }

    _handleLifecycleEvent(payload) {
        const producerId = (payload?.producerId || '');
        const lifecycleSnapshot = this._getCaptureLifecycleSnapshot();
        if (!producerId || !this._isLocalProducer(producerId, { lifecycleSnapshot })) {
            return;
        }

        if (payload?.eventType !== 'watcher-joined' && payload?.eventType !== 'watcher-left') {
            return;
        }

        const displayName = normalizeWatcherDisplayName(payload);
        const actionText = payload.eventType === 'watcher-joined'
            ? 'started watching your screen.'
            : 'stopped watching your screen.';
        const message = `${displayName} ${actionText}`;

        this._showToast(message, payload.eventType === 'watcher-joined' ? 'join' : 'leave');
    }

    _ensureCaptureProviderLifecycleOwner() {
        if (this._destroyed) {
            return null;
        }
        if (this._captureProviderLifecycleOwner) {
            return this._captureProviderLifecycleOwner;
        }

        const owner = this.getCaptureProviderLifecycleOwner();
        if (!owner) {
            return null;
        }
        for (const methodName of ['getLifecycleSnapshot', 'subscribeLifecycle']) {
            if (typeof owner[methodName] !== 'function') {
                throw new Error(
                    `ScreenShareWatcherUXManager requires CaptureProviderLifecycleOwner.${methodName}()`
                );
            }
        }

        this._captureProviderLifecycleOwner = owner;
        const unsubscribe = owner.subscribeLifecycle((snapshot) => {
            if (snapshot?.isCurrentlySharing === true) {
                this._refreshSummaryFromActiveVoiceSession();
                return;
            }
            this._clearWatcherState({ preserveProducerId: true, lifecycleSnapshot: snapshot });
        });
        if (typeof unsubscribe !== 'function') {
            this._captureProviderLifecycleOwner = null;
            throw new Error('CaptureProviderLifecycleOwner.subscribeLifecycle must return an unsubscribe function');
        }
        this._captureLifecycleUnsubscribe = unsubscribe;
        return owner;
    }

    _getCaptureLifecycleSnapshot() {
        return this._ensureCaptureProviderLifecycleOwner()?.getLifecycleSnapshot() || null;
    }

    _refreshSummaryFromActiveVoiceSession() {
        const lifecycleSnapshot = this._getCaptureLifecycleSnapshot();
        const producerId = this._resolveLocalProducerId(lifecycleSnapshot);
        if (lifecycleSnapshot?.isCurrentlySharing !== true || !producerId) {
            this._clearWatcherState({ preserveProducerId: true });
            return;
        }

        const snapshot = this.activeVoiceSession?.watcherRoster?.getRoster(producerId);
        this.currentProducerId = producerId;
        this.currentWatchers = this._normalizeWatchers(snapshot?.watchers);
        this._renderSummary(lifecycleSnapshot);
    }

    _resolveLocalProducerId(lifecycleSnapshot = this._getCaptureLifecycleSnapshot()) {
        const videoProducerId = (lifecycleSnapshot?.producerId ?? '');
        if (videoProducerId) return videoProducerId;
        const audioProducerId = (lifecycleSnapshot?.audioProducerId ?? '');
        if (audioProducerId) return audioProducerId;
        return null;
    }

    _getLocalProducerIds(lifecycleSnapshot = this._getCaptureLifecycleSnapshot()) {
        const ids = new Set();
        const videoProducerId = (lifecycleSnapshot?.producerId ?? '');
        const audioProducerId = (lifecycleSnapshot?.audioProducerId ?? '');
        if (videoProducerId) ids.add(videoProducerId);
        if (audioProducerId) ids.add(audioProducerId);
        return ids;
    }

    _isLocalProducer(
        producerId,
        {
            allowTerminalRoster = false,
            lifecycleSnapshot = this._getCaptureLifecycleSnapshot()
        } = {}
    ) {
        const normalizedId = (producerId || '');
        if (!normalizedId) return false;

        const localProducerIds = this._getLocalProducerIds(lifecycleSnapshot);
        if (
            lifecycleSnapshot?.isCurrentlySharing === true &&
            localProducerIds.has(normalizedId)
        ) {
            return true;
        }

        return (
            allowTerminalRoster &&
            localProducerIds.size === 0 &&
            this.currentProducerId === normalizedId
        );
    }

    _normalizeWatchers(watchers) {
        if (!Array.isArray(watchers)) return [];

        const normalized = [];
        for (const watcher of watchers) {
            if (!watcher || !watcher.userId) continue;
            normalized.push({
                userId: String(watcher.userId),
                displayName: String(watcher.displayName || watcher.userId),
                peerId: watcher.peerId ? String(watcher.peerId) : null,
                joinedAt: watcher.joinedAt || null
            });
        }
        return normalized;
    }

    _ensureSummaryElement() {
        if (this.summaryEl && this.summaryEl.isConnected) {
            return this.summaryEl;
        }

        const summaryEl = document.createElement('div');
        summaryEl.id = 'screenShareWatcherSummary';
        summaryEl.className = 'screen-share-watcher-summary';
        summaryEl.hidden = true;
        summaryEl.setAttribute('aria-live', 'polite');

        if (this.sidebarHeaderEl && this.sidebarHeaderEl.isConnected) {
            this.sidebarHeaderEl.appendChild(summaryEl);
        } else if (this.shareButtonEl?.parentElement) {
            this.shareButtonEl.parentElement.appendChild(summaryEl);
        } else {
            document.body.appendChild(summaryEl);
        }

        this.summaryEl = summaryEl;
        return this.summaryEl;
    }

    _renderSummary(lifecycleSnapshot = this._getCaptureLifecycleSnapshot()) {
        const summaryEl = this._ensureSummaryElement();
        const isScreenSharing =
            Boolean(this.activeVoiceSession) &&
            lifecycleSnapshot?.isCurrentlySharing === true;
        const watcherCount = this.currentWatchers.length;

        if (!isScreenSharing) {
            summaryEl.hidden = true;
            summaryEl.textContent = '';
            summaryEl.removeAttribute('title');
            if (this.shareButtonEl) {
                delete this.shareButtonEl.dataset.viewerCount;
            }
            return;
        }

        if (watcherCount === 0) {
            summaryEl.hidden = false;
            summaryEl.textContent = 'Viewers: none';
            summaryEl.removeAttribute('title');
        } else {
            const names = this.currentWatchers.map((watcher) => watcher.displayName || watcher.userId);
            const visibleNames = names.slice(0, this.maxVisibleNames);
            const hiddenCount = Math.max(0, names.length - visibleNames.length);
            const extraText = hiddenCount > 0 ? ` +${hiddenCount} more` : '';
            summaryEl.hidden = false;
            summaryEl.textContent = `Viewers (${watcherCount}): ${visibleNames.join(', ')}${extraText}`;
            summaryEl.title = names.join(', ');
        }

        if (this.shareButtonEl) {
            this.shareButtonEl.dataset.viewerCount = String(watcherCount);
        }
    }

    _clearWatcherState({ preserveProducerId = false, lifecycleSnapshot } = {}) {
        if (!preserveProducerId) {
            this.currentProducerId = null;
        }
        this.currentWatchers = [];
        this._renderSummary(
            lifecycleSnapshot === undefined ? this._getCaptureLifecycleSnapshot() : lifecycleSnapshot
        );
    }

    _ensureToastContainer() {
        if (this.toastContainerEl && this.toastContainerEl.isConnected) {
            return this.toastContainerEl;
        }

        const container = document.createElement('div');
        container.id = 'screenShareWatcherToasts';
        container.className = 'screen-share-watcher-toast-container';
        document.body.appendChild(container);
        this.toastContainerEl = container;
        return this.toastContainerEl;
    }

    _showToast(message, type = 'info') {
        const normalizedMessage = String(message || '').trim();
        if (!normalizedMessage) return;

        const container = this._ensureToastContainer();
        const toast = document.createElement('div');
        toast.className = `screen-share-watcher-toast ${type}`;
        toast.textContent = normalizedMessage;
        container.appendChild(toast);

        const cleanup = () => {
            if (toast.parentElement) {
                toast.parentElement.removeChild(toast);
            }
        };

        setTimeout(cleanup, this.toastDurationMs);
    }
}
