/**
 * SettingsPanelManager - Settings slide-out panel controller.
 * Manages the settings panel that slides out from the left, containing Preferences + Logging tabs.
 */
export class SettingsPanelManager {
    constructor(dependencies) {
        this.logger = dependencies.logger;
        this.getLoopbackManager = dependencies.getLoopbackManager || null;

        this.panel = document.getElementById('settingsPanel');
        this.backdrop = document.getElementById('settingsPanelBackdrop');
        this.isOpen = false;

        this._activeTab = 'prefs'; // 'prefs' | 'logging'
        this._classObserver = null;
        this._domBindings = [];
        this._eventsBound = false;
        this._destroyed = false;
    }

    _isDomOpen() {
        return this.panel?.classList?.contains('open') === true;
    }

    _syncPanelTransform() {
        if (!this.panel) return;
        const open = this._isDomOpen();
        this.isOpen = open;
        this.panel.style.setProperty('transform', open ? 'translateX(0)' : 'translateX(-100%)', 'important');
        this.panel.dataset.settingsPanelTransformState = open ? 'open' : 'closed';
        if (this.backdrop) {
            this.backdrop.classList.toggle('visible', open);
        }
    }

    setupEventHandlers() {
        if (this._destroyed || this._eventsBound) {
            throw new Error('[SettingsPanelManager] event handlers can be set up exactly once');
        }
        this._eventsBound = true;
        const bind = (target, eventName, handler) => {
            if (!target) return;
            target.addEventListener(eventName, handler);
            this._domBindings.push({ target, eventName, handler });
        };
        if (this.panel && !this._classObserver && typeof MutationObserver === 'function') {
            this._classObserver = new MutationObserver(() => this._syncPanelTransform());
            this._classObserver.observe(this.panel, {
                attributes: true,
                attributeFilter: ['class']
            });
        }
        this._syncPanelTransform();

        // Close button
        const closeBtn = this.panel?.querySelector('.settings-panel-close');
        if (closeBtn) {
            bind(closeBtn, 'click', () => this.close());
        }

        // Backdrop click
        if (this.backdrop) {
            bind(this.backdrop, 'click', () => this.close());
        }

        // Tab switching within settings panel
        const tabContainer = this.panel?.querySelector('.settings-panel-tabs');
        if (tabContainer) {
            bind(tabContainer, 'click', (event) => {
                const btn = event.target?.closest?.('.settings-tab-btn');
                if (btn && tabContainer.contains(btn)) {
                    this.switchTab(btn.dataset.settingsTab);
                }
            });
        }

        // Escape key
        this._escapeHandler = (e) => {
            if (e.key === 'Escape' && this.isOpen) {
                this.close();
            }
        };
        bind(document, 'keydown', this._escapeHandler);
    }

    open() {
        if (!this.panel) return;
        this.panel.classList.add('open');
        this._syncPanelTransform();
        window.dispatchEvent(new CustomEvent('settings-panel-opened', {
            detail: { activeTab: this._activeTab }
        }));
    }

    close() {
        if (!this.panel) return;
        this.panel.classList.remove('open');
        this._syncPanelTransform();

        // Stop all audio testing when panel closes
        try {
            const loopbackManager = typeof this.getLoopbackManager === 'function' ? this.getLoopbackManager() : null;
            if (loopbackManager?.stopAllAudioTesting) {
                loopbackManager.stopAllAudioTesting().catch(e =>
                    this.logger?.client?.warn?.('[SettingsPanelManager] Audio cleanup error:', e));
            }
        } catch (e) {
            this.logger?.client?.warn?.('[SettingsPanelManager] Error stopping audio testing on close:', e);
        }
    }

    toggle() {
        if (this._isDomOpen()) {
            this.close();
        } else {
            this.open();
        }
    }

    switchTab(tabName) {
        if (!this.panel) return;
        this._activeTab = tabName;

        // Update tab button active states
        const tabBtns = this.panel.querySelectorAll('.settings-tab-btn');
        tabBtns.forEach(btn => {
            btn.classList.toggle('active', btn.dataset.settingsTab === tabName);
        });

        // Show/hide tab content
        const contentByTab = {
            prefs: document.getElementById('settingsPrefsContent'),
            updates: document.getElementById('settingsUpdatesContent'),
            logging: document.getElementById('settingsLoggingContent'),
            security: document.getElementById('settingsSecurityContent'),
            'history-transfer': document.getElementById('settingsHistoryTransferContent')
        };

        for (const [name, content] of Object.entries(contentByTab)) {
            if (content) {
                content.style.display = (tabName === name) ? 'block' : 'none';
            }
        }
        window.dispatchEvent(new CustomEvent('settings-tab-selected', { detail: { activeTab: tabName } }));
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        this._classObserver?.disconnect();
        this._classObserver = null;
        for (const { target, eventName, handler } of this._domBindings) {
            target.removeEventListener(eventName, handler);
        }
        this._domBindings = [];
        this._eventsBound = false;
        this._escapeHandler = null;
    }
}

export default SettingsPanelManager;
