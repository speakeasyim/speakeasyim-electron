/**
 * DiagnosticsPanel - Comprehensive diagnostic overlay for screen share monitoring
 *
 * Shows real-time metrics including:
 * - Health score (0-100) with threshold-based scoring
 * - Capture metrics: Fragment rate, TSFN queue, encoder latency
 * - Decoder metrics: Queue depth, frames decoded
 * - RTP/WebRTC stats: Bitrate, packet loss, RTT, jitter
 * - Network quality indicators
 * - Tier 2 deep diagnostics controls
 *
 * Toggle via Ctrl+Shift+D
 */

function resolveAverageEncodeMs(metrics) {
    if (metrics.metrics?.avgFrameCaptureMs) {
        return metrics.metrics.avgFrameCaptureMs;
    }
    if (metrics.metrics?.avgEncodingMs) {
        return metrics.metrics.avgEncodingMs;
    }
    return 0;
}

export class DiagnosticsPanel {
    constructor(options = {}) {
        if (!options || typeof options !== 'object') {
            throw new Error('DiagnosticsPanel requires an options object');
        }
        if (typeof options.getElectronBridge !== 'function') {
            throw new Error('DiagnosticsPanel requires function option: getElectronBridge');
        }
        if (typeof options.getDiagnosticsOwner !== 'function') {
            throw new Error('DiagnosticsPanel requires function option: getDiagnosticsOwner');
        }
        if (typeof options.getActiveVoiceSession !== 'function') {
            throw new Error('DiagnosticsPanel requires function option: getActiveVoiceSession');
        }
        if (typeof options.sendSocketRequest !== 'function') {
            throw new Error('DiagnosticsPanel requires function option: sendSocketRequest');
        }
        if (typeof options.addEventListener !== 'function') {
            throw new Error('DiagnosticsPanel requires function option: addEventListener');
        }
        if (typeof options.removeEventListener !== 'function') {
            throw new Error('DiagnosticsPanel requires function option: removeEventListener');
        }
        const webSocketOpenState = Number(options.webSocketOpenState);
        if (!Number.isFinite(webSocketOpenState)) {
            throw new Error('DiagnosticsPanel requires numeric option: webSocketOpenState');
        }

        this.getElectronBridge = options.getElectronBridge;
        this.getDiagnosticsOwner = options.getDiagnosticsOwner;
        this.getActiveVoiceSession = options.getActiveVoiceSession;
        this.sendSocketRequest = options.sendSocketRequest;
        this.addEventListener = options.addEventListener;
        this.removeEventListener = options.removeEventListener;
        this.webSocketOpenState = webSocketOpenState;

        this.isVisible = false;
        this.container = null;
        this.cleanupFunctions = [];
        this.latestMetrics = {};
        this.latestRtpStats = {};
        this.latestServerStats = null;
        this.latestServerDiagnostics = null;
        this.updateInterval = null;
        this.activeTab = 'capture'; // capture | network | server

        // Performance: batch DOM updates
        this.pendingUpdate = false;

        // Event history for the log
        this.eventHistory = [];
        this.maxEventHistory = 50;

        this._lastDiagnosticsEventSequence = 0;

        this._serverDiagnosticsGeneration = 0;
        this._serverDiagnosticsDesiredLease = Object.freeze({
            generation: this._serverDiagnosticsGeneration,
            exactVoiceSession: null
        });
        this._serverDiagnosticsLease = null;
        this._serverDiagnosticsRoomClient = null;
        this._serverDiagnosticsReconcilePromise = null;
        this._uiInitialized = false;
        this._listenersInitialized = false;
        this._rtpStatsInterval = null;
        this._keyboardToggleHandler = null;
        this._destroyed = false;
        this._boundOnServerDiagnostics = this._handleServerDiagnostics.bind(this);
        this._boundOnActiveVoiceSessionChanged = this._handleActiveVoiceSessionChanged.bind(this);

        this.addEventListener('active-voice-session-changed', this._boundOnActiveVoiceSessionChanged);
        this._setupKeyboardToggle();
    }

    _ensureInitialized() {
        if (!this._uiInitialized) {
            this._createPanel();
            this._uiInitialized = true;
        }

        if (!this._listenersInitialized) {
            this._setupListeners();
            this._listenersInitialized = true;
        }
    }

    _createElement(tagName, options = {}, children = []) {
        const {
            className = '',
            text = undefined,
            attrs = {},
            style = ''
        } = options;
        const element = document.createElement(tagName);

        if (className) {
            element.className = className;
        }

        if (text !== undefined) {
            element.textContent = text;
        }

        if (style) {
            element.style.cssText = style;
        }

        Object.entries(attrs).forEach(([key, value]) => {
            if (value === null || value === undefined || value === false) {
                return;
            }
            if (value === true) {
                element.setAttribute(key, '');
                return;
            }
            element.setAttribute(key, String(value));
        });

        const childList = Array.isArray(children) ? children : [children];
        childList.forEach((child) => {
            if (child) {
                element.appendChild(child);
            }
        });

        return element;
    }

    _createMetricCard({ label, valueId, valueText = '--', valueClass = '', unit = '', wide = false }) {
        return this._createElement('div', { className: `metric-card${wide ? ' wide' : ''}` }, [
            this._createElement('div', { className: 'metric-label', text: label }),
            this._createElement('div', {
                className: `metric-value${valueClass ? ` ${valueClass}` : ''}`,
                text: valueText,
                attrs: valueId ? { id: valueId } : {}
            }),
            this._createElement('div', { className: 'metric-unit', text: unit })
        ]);
    }

    _createScoreCard({ label, barId, valueId }) {
        return this._createElement('div', { className: 'metric-card wide' }, [
            this._createElement('div', { className: 'metric-label', text: label }),
            this._createElement('div', { className: 'score-bar-container' }, [
                this._createElement('div', {
                    className: 'score-bar',
                    attrs: { id: barId },
                    style: 'width: 0%'
                })
            ]),
            this._createElement('div', {
                className: 'metric-value small',
                text: '-- / 10',
                attrs: { id: valueId }
            })
        ]);
    }

    /**
     * Create the panel DOM structure
     */
    _createPanel() {
        // Check if panel already exists
        if (document.getElementById('diagnosticsPanelOverlay')) {
            this.container = document.getElementById('diagnosticsPanelOverlay');
            return;
        }

        // Create overlay container
        this.container = document.createElement('div');
        this.container.id = 'diagnosticsPanelOverlay';
        this.container.className = 'diagnostics-panel-overlay';
        const qualityBar = this._createElement('div', { className: 'network-quality-bar' }, [
            this._createElement('div', { className: 'quality-segment', attrs: { id: 'qualityBar1' } }),
            this._createElement('div', { className: 'quality-segment', attrs: { id: 'qualityBar2' } }),
            this._createElement('div', { className: 'quality-segment', attrs: { id: 'qualityBar3' } }),
            this._createElement('div', { className: 'quality-segment', attrs: { id: 'qualityBar4' } }),
            this._createElement('div', { className: 'quality-segment', attrs: { id: 'qualityBar5' } })
        ]);

        const tier2Toggle = this._createElement('button', {
            className: 'tier2-toggle',
            attrs: { id: 'diagTier2Toggle', type: 'button', title: 'Toggle deep diagnostics' }
        }, [
            this._createElement('span', { className: 'tier2-indicator' })
        ]);
        tier2Toggle.appendChild(document.createTextNode('Tier 2'));
        const tier2Status = this._createElement('div', { attrs: { id: 'diagTier2Status', hidden: '' } }, [
            this._createElement('span', { text: 'Capture statistics could not be collected. This is usually temporary.' }),
            this._createElement('button', { text: 'Retry', attrs: { id: 'diagTier2Retry', type: 'button' } })
        ]);

        const healthSection = this._createElement('div', { className: 'diagnostics-health-section' }, [
            this._createElement('div', { className: 'health-score-container' }, [
                this._createElement('div', {
                    className: 'health-score-value',
                    text: '--',
                    attrs: { id: 'diagHealthScore' }
                }),
                this._createElement('div', { className: 'health-score-label', text: 'Health' })
            ]),
            this._createElement('div', { className: 'health-status-section' }, [
                this._createElement('div', {
                    className: 'health-status',
                    text: 'Not Sharing',
                    attrs: { id: 'diagStatus' }
                }),
                tier2Toggle,
                tier2Status
            ])
        ]);

        const captureTab = this._createElement('div', {
            className: 'tab-content active',
            attrs: { id: 'tabCapture' }
        }, [
            this._createElement('div', { className: 'diagnostics-metrics-grid' }, [
                this._createMetricCard({ label: 'Fragment Rate', valueId: 'diagFragmentRate', unit: 'fps' }),
                this._createMetricCard({ label: 'TSFN Queue', valueId: 'diagTsfnQueue', unit: '/ 512' }),
                this._createMetricCard({ label: 'Fragment Age', valueId: 'diagFragmentAge', unit: 'ms' }),
                this._createMetricCard({ label: 'Encoder Time', valueId: 'diagEncodeTime', unit: 'ms' }),
                this._createMetricCard({ label: 'Decoder Queue', valueId: 'diagDecoderQueue', unit: 'frames' }),
                this._createMetricCard({ label: 'Frames Decoded', valueId: 'diagFramesDecoded', unit: 'total' })
            ])
        ]);

        const networkTab = this._createElement('div', {
            className: 'tab-content',
            attrs: { id: 'tabNetwork' }
        }, [
            this._createElement('div', { className: 'diagnostics-metrics-grid' }, [
                this._createElement('div', { className: 'metric-card wide' }, [
                    this._createElement('div', { className: 'metric-label', text: 'Network Quality' }),
                    qualityBar,
                    this._createElement('div', {
                        className: 'metric-value small',
                        text: '--',
                        attrs: { id: 'diagNetQuality' }
                    })
                ]),
                this._createMetricCard({ label: 'Bitrate Out', valueId: 'diagBitrate', unit: 'Mbps' }),
                this._createMetricCard({ label: 'Packet Loss', valueId: 'diagPacketLoss', unit: '%' }),
                this._createMetricCard({ label: 'RTT', valueId: 'diagRtt', unit: 'ms' }),
                this._createMetricCard({ label: 'Jitter', valueId: 'diagJitter', unit: 'ms' }),
                this._createMetricCard({ label: 'Frame Rate', valueId: 'diagFrameRate', unit: 'fps' }),
                this._createMetricCard({
                    label: 'Quality Limit',
                    valueId: 'diagQualityLimit',
                    valueClass: 'small',
                    unit: 'reason'
                })
            ])
        ]);

        const serverTab = this._createElement('div', {
            className: 'tab-content',
            attrs: { id: 'tabServer' }
        }, [
            this._createElement('div', { className: 'diagnostics-metrics-grid' }, [
                this._createScoreCard({ label: 'Producer Score', barId: 'diagProducerScoreBar', valueId: 'diagProducerScore' }),
                this._createScoreCard({ label: 'Consumer Score', barId: 'diagConsumerScoreBar', valueId: 'diagConsumerScore' }),
                this._createMetricCard({ label: 'Avg Bitrate', valueId: 'diagServerBitrate', unit: 'Mbps' }),
                this._createMetricCard({ label: 'PLI Count', valueId: 'diagPliCount', unit: 'requests' }),
                this._createMetricCard({ label: 'Screen Shares', valueId: 'diagSpatialLayer', unit: 'active' }),
                this._createMetricCard({ label: 'Event Loop Lag', valueId: 'diagTemporalLayer', unit: 'server' }),
                this._createMetricCard({ label: 'Sampler', valueId: 'diagServerSampler', unit: 'state' })
            ])
        ]);

        const panel = this._createElement('div', { className: 'diagnostics-panel' }, [
            this._createElement('div', { className: 'diagnostics-header' }, [
                this._createElement('h3', { text: 'Stream Diagnostics' }),
                this._createElement('div', { className: 'diagnostics-actions' }, [
                    this._createElement('button', {
                        className: 'diagnostics-action',
                        text: 'WebRTC',
                        attrs: { id: 'diagOpenWebRtc', type: 'button', title: 'Open chrome://webrtc-internals' }
                    }),
                    this._createElement('button', {
                        className: 'diagnostics-action',
                        text: 'Media',
                        attrs: { id: 'diagOpenMedia', type: 'button', title: 'Open chrome://media-internals' }
                    }),
                    this._createElement('button', {
                        className: 'diagnostics-action',
                        text: 'GPU',
                        attrs: { id: 'diagOpenGpu', type: 'button', title: 'Open chrome://gpu diagnostics' }
                    }),
                    this._createElement('button', {
                        className: 'diagnostics-action',
                        text: 'PIDs',
                        attrs: { id: 'diagOpenProcesses', type: 'button', title: 'Open Electron process metrics' }
                    }),
                    this._createElement('button', {
                        className: 'diagnostics-close',
                        text: '×',
                        attrs: { type: 'button', title: 'Close (Ctrl+Shift+D)' }
                    })
                ])
            ]),
            this._createElement('div', { className: 'diagnostics-content' }, [
                healthSection,
                this._createElement('div', { className: 'diagnostics-tabs' }, [
                    this._createElement('button', {
                        className: 'tab-btn active',
                        text: 'Capture',
                        attrs: { type: 'button', 'data-tab': 'capture' }
                    }),
                    this._createElement('button', {
                        className: 'tab-btn',
                        text: 'Network',
                        attrs: { type: 'button', 'data-tab': 'network' }
                    }),
                    this._createElement('button', {
                        className: 'tab-btn',
                        text: 'Server',
                        attrs: { type: 'button', 'data-tab': 'server' }
                    })
                ]),
                captureTab,
                networkTab,
                serverTab,
                this._createElement('div', { className: 'diagnostics-events-section' }, [
                    this._createElement('h4', { text: 'Recent Events' }),
                    this._createElement('div', { className: 'events-list', attrs: { id: 'diagEventsList' } }, [
                        this._createElement('div', { className: 'event-placeholder', text: 'No events yet' })
                    ])
                ])
            ])
        ]);

        this.container.appendChild(panel);

        // Add styles
        this._injectStyles();

        // Append to body
        document.body.appendChild(this.container);

        // Setup close button
        const closeBtn = this.container.querySelector('.diagnostics-close');
        if (closeBtn) {
            closeBtn.addEventListener('click', () => this.hide());
        }

        const gpuBtn = this.container.querySelector('#diagOpenGpu');
        if (gpuBtn) {
            gpuBtn.addEventListener('click', async () => {
                const electronBridge = this.getElectronBridge();
                if (!electronBridge?.openGpuDiagnostics) {
                    console.warn('[DiagnosticsPanel] GPU diagnostics not available in this build');
                    return;
                }

                try {
                    await electronBridge.openGpuDiagnostics();
                } catch (err) {
                    console.warn('[DiagnosticsPanel] Failed to open chrome://gpu:', err.message || err);
                }
            });
        }

        const webrtcBtn = this.container.querySelector('#diagOpenWebRtc');
        if (webrtcBtn) {
            webrtcBtn.addEventListener('click', async () => {
                const electronBridge = this.getElectronBridge();
                if (!electronBridge?.openWebRtcInternals) {
                    console.warn('[DiagnosticsPanel] WebRTC internals not available in this build');
                    return;
                }

                try {
                    await electronBridge.openWebRtcInternals();
                } catch (err) {
                    console.warn('[DiagnosticsPanel] Failed to open chrome://webrtc-internals:', err.message || err);
                }
            });
        }

        const mediaBtn = this.container.querySelector('#diagOpenMedia');
        if (mediaBtn) {
            mediaBtn.addEventListener('click', async () => {
                const electronBridge = this.getElectronBridge();
                if (!electronBridge?.openMediaInternals) {
                    console.warn('[DiagnosticsPanel] Media internals not available in this build');
                    return;
                }

                try {
                    await electronBridge.openMediaInternals();
                } catch (err) {
                    console.warn('[DiagnosticsPanel] Failed to open chrome://media-internals:', err.message || err);
                }
            });
        }

        const processesBtn = this.container.querySelector('#diagOpenProcesses');
        if (processesBtn) {
            processesBtn.addEventListener('click', async () => {
                const electronBridge = this.getElectronBridge();
                if (!electronBridge?.openProcessMetrics) {
                    console.warn('[DiagnosticsPanel] Process metrics not available in this build');
                    return;
                }

                try {
                    await electronBridge.openProcessMetrics();
                } catch (err) {
                    console.warn('[DiagnosticsPanel] Failed to open process metrics:', err.message || err);
                }
            });
        }

        // Setup tab buttons
        const tabBtns = this.container.querySelectorAll('.tab-btn');
        tabBtns.forEach(btn => {
            btn.addEventListener('click', (e) => this._switchTab(e.target.dataset.tab));
        });

        this._bindTier2Controls();
    }

    _bindTier2Controls() {
        const tier2Retry = this.container.querySelector('#diagTier2Retry');
        if (tier2Retry) tier2Retry.addEventListener('click', () => {
            return this.getDiagnosticsOwner().retryTier2Collection().catch((error) => {
                this.getDiagnosticsOwner().recordError(error);
                console.error('[DiagnosticsPanel] Tier 2 retry failed', error);
            });
        });
        const tier2Btn = this.container.querySelector('#diagTier2Toggle');
        if (tier2Btn) {
            tier2Btn.addEventListener('click', () => this._toggleTier2());
        }
    }

    _switchTab(tabName) {
        this.activeTab = tabName;

        // Update tab buttons
        const tabBtns = this.container.querySelectorAll('.tab-btn');
        tabBtns.forEach(btn => {
            btn.classList.toggle('active', btn.dataset.tab === tabName);
        });

        // Update tab content
        const tabContents = this.container.querySelectorAll('.tab-content');
        tabContents.forEach(content => {
            const contentTab = content.id.replace('tab', '').toLowerCase();
            content.classList.toggle('active', contentTab === tabName);
        });
    }

    /**
     * Toggle Tier 2 deep diagnostics
     */
    _toggleTier2() {
        const diagnosticsOwner = this.getDiagnosticsOwner();
        if (!diagnosticsOwner
            || typeof diagnosticsOwner.getState !== 'function'
            || typeof diagnosticsOwner.activateTier2 !== 'function'
            || typeof diagnosticsOwner.deactivateTier2 !== 'function') {
            throw new Error('[DiagnosticsPanel] Canonical diagnostics owner is not available');
        }

        if (diagnosticsOwner.getState().tier2Active) {
            diagnosticsOwner.deactivateTier2('manual');
        } else {
            diagnosticsOwner.activateTier2('manual_trigger');
        }
    }

    /**
     * Update Tier 2 button state
     */
    _updateTier2Button(tier2Active = this.getDiagnosticsOwner().getState().tier2Active) {
        const btn = this.container?.querySelector('#diagTier2Toggle');
        if (btn) {
            btn.classList.toggle('active', tier2Active === true);
        }
    }

    /**
     * Inject CSS styles for the panel
     */
    _injectStyles() {
        if (document.getElementById('diagnosticsPanelStyles')) return;

        const style = document.createElement('style');
        style.id = 'diagnosticsPanelStyles';
        style.textContent = `
            .diagnostics-panel-overlay {
                position: fixed;
                top: 0;
                right: 0;
                bottom: 0;
                width: 320px;
                background: linear-gradient(var(--bg-primary), var(--bg-primary)), var(--accent-gradient);
                border-left: 2px solid transparent;
                background-origin: border-box;
                background-clip: padding-box, border-box;
                z-index: 10000;
                transform: translateX(100%);
                transition: transform 0.3s ease;
                font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
                color: var(--text-color);
                overflow-y: auto;
                box-shadow: -12px 0 28px color-mix(in srgb, var(--video-bg) 36%, transparent);
            }

            .diagnostics-panel-overlay.visible {
                transform: translateX(0);
            }

            .diagnostics-panel {
                padding: 16px;
            }

            .diagnostics-header {
                display: flex;
                justify-content: space-between;
                align-items: center;
                margin-bottom: 16px;
                padding-bottom: 12px;
                border-bottom: 1px solid var(--border-color);
            }

            .diagnostics-header h3 {
                margin: 0;
                font-size: 16px;
                font-weight: 600;
            }

            .diagnostics-actions {
                display: flex;
                align-items: center;
                gap: 8px;
            }

            .diagnostics-action {
                background: var(--bg-tertiary);
                border: 1px solid var(--border-color);
                border-radius: 6px;
                color: var(--text-color);
                padding: 6px 10px;
                font-size: 12px;
                cursor: pointer;
                transition: background 0.2s ease, border-color 0.2s ease;
            }

            .diagnostics-action:hover {
                background: var(--hover-bg);
                border-color: var(--accent-gradient-end);
            }

            .diagnostics-action:active {
                transform: translateY(1px);
            }

            .diagnostics-close {
                background: none;
                border: none;
                color: var(--text-muted);
                font-size: 24px;
                cursor: pointer;
                padding: 0;
                line-height: 1;
            }

            .diagnostics-close:hover {
                color: var(--text-color);
            }

            .diagnostics-health-section {
                display: flex;
                align-items: center;
                gap: 16px;
                margin-bottom: 20px;
                padding: 12px;
                background: var(--accent-weak-bg);
                border: 1px solid color-mix(in srgb, var(--primary-color) 28%, var(--border-color));
                border-radius: 8px;
            }

            .health-score-container {
                text-align: center;
            }

            .health-score-value {
                font-size: 36px;
                font-weight: bold;
                color: var(--success-color);
            }

            .health-score-value.warning {
                color: var(--warning-color);
            }

            .health-score-value.critical {
                color: var(--error-color);
            }

            .health-score-label {
                font-size: 12px;
                color: var(--text-muted);
                text-transform: uppercase;
            }

            .health-status {
                flex: 1;
                font-size: 14px;
                color: var(--text-muted);
            }

            .health-status.ok {
                color: var(--success-color);
            }

            .health-status.gap {
                color: var(--warning-color);
            }

            .health-status.stall {
                color: var(--error-color);
            }

            .diagnostics-metrics-grid {
                display: grid;
                grid-template-columns: 1fr 1fr;
                gap: 12px;
                margin-bottom: 20px;
            }

            .metric-card {
                background: var(--bg-tertiary);
                border: 1px solid var(--border-color);
                border-radius: 8px;
                padding: 12px;
                text-align: center;
            }

            .metric-label {
                font-size: 11px;
                color: var(--text-muted);
                text-transform: uppercase;
                margin-bottom: 4px;
            }

            .metric-value {
                font-size: 24px;
                font-weight: bold;
                color: var(--text-color);
            }

            .metric-value.warning {
                color: var(--warning-color);
            }

            .metric-value.critical {
                color: var(--error-color);
            }

            .metric-unit {
                font-size: 11px;
                color: var(--text-muted);
            }

            .diagnostics-events-section h4 {
                margin: 0 0 12px 0;
                font-size: 14px;
                font-weight: 600;
                color: var(--text-muted);
            }

            .events-list {
                background: color-mix(in srgb, var(--video-bg) 32%, var(--bg-tertiary));
                border: 1px solid var(--border-color);
                border-radius: 8px;
                padding: 8px;
                max-height: 200px;
                overflow-y: auto;
            }

            .event-placeholder {
                color: var(--text-muted);
                font-size: 12px;
                text-align: center;
                padding: 16px;
            }

            .event-item {
                padding: 6px 8px;
                font-size: 12px;
                border-bottom: 1px solid color-mix(in srgb, var(--border-color) 72%, transparent);
            }

            .event-item:last-child {
                border-bottom: none;
            }

            .event-item.warning {
                border-left: 3px solid var(--warning-color);
            }

            .event-item.critical {
                border-left: 3px solid var(--error-color);
            }

            .event-time {
                color: var(--text-muted);
                margin-right: 8px;
            }

            .event-message {
                color: var(--text-color);
            }

            /* Health status section */
            .health-status-section {
                flex: 1;
                display: flex;
                flex-direction: column;
                gap: 8px;
            }

            /* Tier 2 Toggle Button */
            .tier2-toggle {
                display: flex;
                align-items: center;
                gap: 6px;
                padding: 6px 10px;
                background: var(--bg-tertiary);
                border: 1px solid var(--border-color);
                border-radius: 4px;
                color: var(--text-muted);
                font-size: 11px;
                cursor: pointer;
                transition: all 0.2s;
            }

            .tier2-toggle:hover {
                background: var(--hover-bg);
                border-color: var(--accent-gradient-end);
            }

            .tier2-toggle.active {
                background: var(--success-weak-bg);
                border-color: color-mix(in srgb, var(--success-color) 38%, var(--border-color));
                color: var(--success-color);
            }

            .tier2-indicator {
                width: 8px;
                height: 8px;
                border-radius: 50%;
                background: var(--text-muted);
            }

            .tier2-toggle.active .tier2-indicator {
                background: var(--success-color);
                box-shadow: 0 0 6px color-mix(in srgb, var(--success-color) 72%, transparent);
            }

            /* Tabs */
            .diagnostics-tabs {
                display: flex;
                gap: 4px;
                margin-bottom: 12px;
                border-bottom: 1px solid var(--border-color);
                padding-bottom: 8px;
            }

            .tab-btn {
                flex: 1;
                padding: 8px 12px;
                background: var(--bg-tertiary);
                border: none;
                border-radius: 4px 4px 0 0;
                color: var(--text-muted);
                font-size: 12px;
                cursor: pointer;
                transition: all 0.2s;
            }

            .tab-btn:hover {
                background: var(--hover-bg);
                color: var(--text-color);
            }

            .tab-btn.active {
                background: var(--accent-weak-bg);
                color: var(--primary-color);
                box-shadow: inset 0 -2px 0 var(--accent-gradient-end);
            }

            .tab-content {
                display: none;
            }

            .tab-content.active {
                display: block;
            }

            /* Wide metric card */
            .metric-card.wide {
                grid-column: span 2;
            }

            .metric-value.small {
                font-size: 14px;
            }

            /* Network Quality Bar */
            .network-quality-bar {
                display: flex;
                gap: 4px;
                margin: 8px 0;
            }

            .quality-segment {
                flex: 1;
                height: 8px;
                background: color-mix(in srgb, var(--border-color) 72%, transparent);
                border-radius: 2px;
                transition: background 0.3s;
            }

            .quality-segment.active {
                background: var(--success-color);
            }

            .quality-segment.active.warning {
                background: var(--warning-color);
            }

            .quality-segment.active.critical {
                background: var(--error-color);
            }

            /* Score Bar */
            .score-bar-container {
                width: 100%;
                height: 8px;
                background: color-mix(in srgb, var(--border-color) 72%, transparent);
                border-radius: 4px;
                overflow: hidden;
                margin: 8px 0;
            }

            .score-bar {
                height: 100%;
                background: linear-gradient(90deg, var(--error-color) 0%, var(--warning-color) 50%, var(--success-color) 100%);
                border-radius: 4px;
                transition: width 0.3s;
            }
        `;

        document.head.appendChild(style);
    }

    /**
     * Setup keyboard shortcut (Ctrl+Shift+D)
     */
    _setupKeyboardToggle() {
        this._keyboardToggleHandler = (e) => {
            if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'd') {
                e.preventDefault();
                this.toggle();
            }
        };

        document.addEventListener('keydown', this._keyboardToggleHandler);
        this.cleanupFunctions.push(() => {
            if (this._keyboardToggleHandler) {
                document.removeEventListener('keydown', this._keyboardToggleHandler);
                this._keyboardToggleHandler = null;
            }
        });
    }

    /**
     * Setup IPC listeners for diagnostic events
     */
    _setupListeners() {
        const diagnosticsOwner = this.getDiagnosticsOwner();
        if (!diagnosticsOwner || typeof diagnosticsOwner.subscribe !== 'function') {
            throw new Error('[DiagnosticsPanel] Canonical diagnostics owner must support subscribe()');
        }

        const cleanup = diagnosticsOwner.subscribe((state) => {
            if (state.latestMetrics) {
                this.latestMetrics = state.latestMetrics;
            }
            this._updateTier2Button(state.tier2Active);
            const tier2Status = this.container.querySelector('#diagTier2Status');
            if (tier2Status) tier2Status.hidden = state.tier2Collection?.status !== 'failed';

            const event = state.latestEvent;
            if (event && event.sequence > this._lastDiagnosticsEventSequence) {
                this._lastDiagnosticsEventSequence = event.sequence;
                if (event.type === 'gap') {
                    this._addEvent('warning', `Fragment gap: ${event.data?.lastFragmentAge}ms`);
                } else if (event.type === 'stall') {
                    this._addEvent('critical', `Stall detected: ${event.data?.lastFragmentAge}ms`);
                } else if (event.type === 'threshold-violation') {
                    for (const issue of event.data?.issues || []) {
                        const severity = issue.status === 'critical' ? 'critical' : 'warning';
                        this._addEvent(severity, `${issue.metric}: ${issue.value} (${issue.status})`);
                    }
                }
            }

            this._scheduleUpdate();
        });
        this.cleanupFunctions.push(cleanup);
    }

    /**
     * Start polling RTP stats from VoiceSession
     */
    _startRtpStatsPolling() {
        if (this._rtpStatsInterval) {
            return;
        }

        const pollRtpStats = () => {
            if (!this.isVisible) return;

            // Try to get VoiceSession stats
            const roomClient = this.getActiveVoiceSession();
            if (roomClient && typeof roomClient.getScreenShareStats === 'function') {
                try {
                    const stats = roomClient.getScreenShareStats();
                    if (stats) {
                        this.latestRtpStats = stats;
                        this._scheduleUpdate();
                    }
                } catch (err) {
                    // Silent fail
                }
            }
        };

        pollRtpStats();

        // Poll every 2 seconds while visible
        this._rtpStatsInterval = setInterval(() => {
            pollRtpStats();
        }, 2000);
    }

    _stopRtpStatsPolling() {
        if (!this._rtpStatsInterval) {
            return;
        }

        clearInterval(this._rtpStatsInterval);
        this._rtpStatsInterval = null;
    }

    /**
     * Update server stats from WebSocket notification
     */
    updateServerStats(stats) {
        if (stats?.snapshot) {
            this.latestServerDiagnostics = stats;
        } else {
            this.latestServerStats = stats;
        }
        this._scheduleUpdate();
    }

    _handleServerDiagnostics(feed) {
        this.latestServerDiagnostics = feed;
        this._scheduleUpdate();
    }

    /**
     * Schedule a DOM update (batched via requestAnimationFrame)
     */
    _scheduleUpdate() {
        if (this.pendingUpdate || !this.isVisible) return;

        this.pendingUpdate = true;
        requestAnimationFrame(() => {
            this._updateUI();
            this.pendingUpdate = false;
        });
    }

    /**
     * Update the UI with latest metrics
     */
    _updateUI() {
        const metrics = this.latestMetrics;
        if (metrics) {
            // Health score
            const healthScore = this._calculateHealthScore(metrics);
            const healthEl = document.getElementById('diagHealthScore');
            if (healthEl) {
                healthEl.textContent = healthScore;
                healthEl.className = 'health-score-value';
                if (healthScore < 50) {
                    healthEl.classList.add('critical');
                } else if (healthScore < 80) {
                    healthEl.classList.add('warning');
                }
            }

            // Status
            const statusEl = document.getElementById('diagStatus');
            if (statusEl) {
                const status = metrics.status || 'ok';
                statusEl.className = `health-status ${status}`;
                if (metrics.metrics?.isCapturing) {
                    statusEl.textContent = status === 'ok' ? 'Sharing - Healthy' :
                                           status === 'gap' ? 'Sharing - Gap Detected' :
                                           'Sharing - Stall!';
                } else {
                    statusEl.textContent = 'Not Sharing';
                }
            }

            // Fragment rate
            const rateEl = document.getElementById('diagFragmentRate');
            if (rateEl) {
                const rate = metrics.metrics?.fragmentRate || 0;
                rateEl.textContent = rate.toFixed(1);
            }

            // TSFN Queue
            const queueEl = document.getElementById('diagTsfnQueue');
            if (queueEl) {
                const depth = metrics.metrics?.tsfnQueueDepth || 0;
                queueEl.textContent = depth;
                queueEl.className = 'metric-value';
                if (depth > 480) {
                    queueEl.classList.add('critical');
                } else if (depth > 384) {
                    queueEl.classList.add('warning');
                }
            }

            // Fragment age
            const ageEl = document.getElementById('diagFragmentAge');
            if (ageEl) {
                const age = metrics.lastFragmentAge || 0;
                ageEl.textContent = age;
                ageEl.className = 'metric-value';
                if (age > 500) {
                    ageEl.classList.add('critical');
                } else if (age > 250) {
                    ageEl.classList.add('warning');
                }
            }

            // Encode time
            const encodeEl = document.getElementById('diagEncodeTime');
            if (encodeEl) {
                const encodeMs = resolveAverageEncodeMs(metrics);
                encodeEl.textContent = encodeMs.toFixed(1);
            }

        }

        // Update network tab
        this._updateNetworkMetrics();

        // Update server tab
        this._updateServerMetrics();
    }

    /**
     * Update network/RTP metrics
     */
    _updateNetworkMetrics() {
        const stats = this.latestRtpStats;
        if (!stats) return;

        // Bitrate (convert from bps to Mbps)
        const bitrateEl = document.getElementById('diagBitrate');
        if (bitrateEl && stats.bitrate !== undefined) {
            const mbps = (stats.bitrate / 1000000).toFixed(2);
            bitrateEl.textContent = mbps;
        }

        // Packet loss
        const lossEl = document.getElementById('diagPacketLoss');
        if (lossEl && stats.packetLossPercent !== undefined) {
            lossEl.textContent = stats.packetLossPercent.toFixed(2);
            lossEl.className = 'metric-value';
            if (stats.packetLossPercent > 5) {
                lossEl.classList.add('critical');
            } else if (stats.packetLossPercent > 1) {
                lossEl.classList.add('warning');
            }
        }

        // RTT
        const rttEl = document.getElementById('diagRtt');
        if (rttEl && stats.rttMs !== undefined) {
            rttEl.textContent = Math.round(stats.rttMs);
            rttEl.className = 'metric-value';
            if (stats.rttMs > 300) {
                rttEl.classList.add('critical');
            } else if (stats.rttMs > 150) {
                rttEl.classList.add('warning');
            }
        }

        // Jitter
        const jitterEl = document.getElementById('diagJitter');
        if (jitterEl && stats.jitter !== undefined) {
            jitterEl.textContent = (stats.jitter * 1000).toFixed(1);
        }

        // Frame rate
        const fpsEl = document.getElementById('diagFrameRate');
        if (fpsEl && stats.frameRate !== undefined) {
            fpsEl.textContent = stats.frameRate.toFixed(1);
        }

        // Quality limitation
        const limitEl = document.getElementById('diagQualityLimit');
        if (limitEl && stats.qualityLimitationReason !== undefined) {
            limitEl.textContent = stats.qualityLimitationReason || 'none';
            limitEl.className = 'metric-value small';
            if (stats.qualityLimitationReason && stats.qualityLimitationReason !== 'none') {
                limitEl.classList.add('warning');
            }
        }

        // Network quality indicator (calculate from stats)
        this._updateNetworkQualityBar(stats);
    }

    /**
     * Update network quality visual indicator
     */
    _updateNetworkQualityBar(stats) {
        // Calculate quality score (0-5)
        let quality = 5;

        // Deduct for packet loss
        if (stats.packetLossPercent > 5) quality -= 2;
        else if (stats.packetLossPercent > 2) quality -= 1;

        // Deduct for high RTT
        if (stats.rttMs > 300) quality -= 2;
        else if (stats.rttMs > 150) quality -= 1;

        // Deduct for quality limitations
        if (stats.qualityLimitationReason === 'bandwidth') quality -= 1;

        quality = Math.max(0, quality);

        // Update quality label
        const qualityLabel = document.getElementById('diagNetQuality');
        if (qualityLabel) {
            const labels = ['Poor', 'Bad', 'Fair', 'Good', 'Great', 'Excellent'];
            qualityLabel.textContent = labels[quality] || 'Unknown';
        }

        // Update segments
        for (let i = 1; i <= 5; i++) {
            const seg = document.getElementById(`qualityBar${i}`);
            if (seg) {
                seg.className = 'quality-segment';
                if (i <= quality) {
                    seg.classList.add('active');
                    if (quality <= 2) seg.classList.add('critical');
                    else if (quality <= 3) seg.classList.add('warning');
                }
            }
        }
    }

    /**
     * Update server-side metrics
     */
    _updateServerMetrics() {
        if (this.latestServerDiagnostics?.snapshot) {
            this._updateServerDiagnosticsMetrics(this.latestServerDiagnostics);
        }

        const stats = this.latestServerStats;
        if (!stats) return;

        if (stats.producers || stats.aggregates) {
            this._updateServerMediaStats(stats);
            return;
        }

          const prodScoreEl = document.getElementById('diagProducerScore');
        const prodBarEl = document.getElementById('diagProducerScoreBar');
        if (stats.producerScore !== undefined) {
            const score = Array.isArray(stats.producerScore) ?
                stats.producerScore[0]?.score || 0 :
                stats.producerScore;

            if (prodScoreEl) prodScoreEl.textContent = `${score} / 10`;
            if (prodBarEl) prodBarEl.style.width = `${(score / 10) * 100}%`;
        }

        // Consumer score
        const consScoreEl = document.getElementById('diagConsumerScore');
        const consBarEl = document.getElementById('diagConsumerScoreBar');
        if (stats.consumerScore !== undefined) {
            const score = typeof stats.consumerScore === 'object' ?
                stats.consumerScore.score || 0 :
                stats.consumerScore;

            if (consScoreEl) consScoreEl.textContent = `${score} / 10`;
            if (consBarEl) consBarEl.style.width = `${(score / 10) * 100}%`;
        }

        // Server bitrate
        const srvBitrateEl = document.getElementById('diagServerBitrate');
        if (srvBitrateEl && stats.bitrate !== undefined) {
            const mbps = (stats.bitrate / 1000000).toFixed(2);
            srvBitrateEl.textContent = mbps;
        }

        // PLI count
        const pliEl = document.getElementById('diagPliCount');
        if (pliEl && stats.pliCount !== undefined) {
            pliEl.textContent = stats.pliCount;
        }

        // Spatial layer
        const spatialEl = document.getElementById('diagSpatialLayer');
        if (spatialEl && stats.currentLayers !== undefined) {
            const spatial = stats.currentLayers?.spatialLayer ?? '--';
            spatialEl.textContent = spatial;
        }

        // Temporal layer
        const temporalEl = document.getElementById('diagTemporalLayer');
        if (temporalEl && stats.currentLayers !== undefined) {
            const temporal = stats.currentLayers?.temporalLayer ?? '--';
            temporalEl.textContent = temporal;
        }
    }

    /**
     * Update server metrics from authenticated server diagnostics snapshots
     */
    _updateServerDiagnosticsMetrics(feed) {
        const snapshot = feed?.snapshot;
        if (!snapshot) {
            return;
        }

        const media = snapshot.media || {};
        const rooms = snapshot.rooms || {};
        const system = snapshot.system || {};

        const producerScore = Number.isFinite(media.avgProducerScore) ? media.avgProducerScore : null;
        const producerScoreEl = document.getElementById('diagProducerScore');
        const producerBarEl = document.getElementById('diagProducerScoreBar');
        if (producerScoreEl) producerScoreEl.textContent = producerScore === null ? '--' : `${producerScore.toFixed(1)} / 10`;
        if (producerBarEl) producerBarEl.style.width = producerScore === null ? '0%' : `${Math.max(0, Math.min(100, producerScore * 10))}%`;

        const consumerScore = Number.isFinite(media.avgConsumerScore) ? media.avgConsumerScore : null;
        const consumerScoreEl = document.getElementById('diagConsumerScore');
        const consumerBarEl = document.getElementById('diagConsumerScoreBar');
        if (consumerScoreEl) consumerScoreEl.textContent = consumerScore === null ? '--' : `${consumerScore.toFixed(1)} / 10`;
        if (consumerBarEl) consumerBarEl.style.width = consumerScore === null ? '0%' : `${Math.max(0, Math.min(100, consumerScore * 10))}%`;

        const bitrateEl = document.getElementById('diagServerBitrate');
        if (bitrateEl) {
            bitrateEl.textContent = ((Number(media.totalProducerBitrateBps) || 0) / 1000000).toFixed(2);
        }

        const pliEl = document.getElementById('diagPliCount');
        if (pliEl) {
            pliEl.textContent = `${media.totalPliCount ?? 0}`;
        }

        const screenSharesEl = document.getElementById('diagSpatialLayer');
        if (screenSharesEl) {
            screenSharesEl.textContent = `${rooms.activeScreenShares ?? 0}`;
        }

        const eventLoopLagEl = document.getElementById('diagTemporalLayer');
        if (eventLoopLagEl) {
            const eventLoopLagMs = Number(system.eventLoopLagMs);
            eventLoopLagEl.textContent = Number.isFinite(eventLoopLagMs)
                ? `${eventLoopLagMs.toFixed(1)}ms`
                : '--';
        }
        const samplerEl = document.getElementById('diagServerSampler');
        if (samplerEl) {
            const schedule = feed?.sampler?.schedule;
            const collection = feed?.sampler?.collection;
            const hasSnapshot = Boolean(feed?.snapshot);
            let samplerLabel = 'Unavailable';
            if (collection === 'failed' && hasSnapshot) samplerLabel = 'Stale';
            if (collection === 'pending') samplerLabel = 'Starting';
            if (collection === 'healthy' && schedule === 'disabled') samplerLabel = 'On demand';
            if (collection === 'healthy' && schedule === 'running') samplerLabel = 'Current';
            samplerEl.textContent = samplerLabel;
            samplerEl.classList.toggle('critical', collection === 'failed' && !hasSnapshot);
            samplerEl.classList.toggle('warning', collection === 'failed' && hasSnapshot);
        }
    }

    /**
     * Update server metrics from the serverMediaStats stream.
     */
    _updateServerMediaStats(stats) {
        // Find screen share producers for scoring (most relevant for hitching diagnosis)
        const screenProducers = (stats.producers || []).filter(p =>
            p.kind === 'video' && p.isScreenShare
        );

        // Producer score - use average score from screen share producers
        const prodScoreEl = document.getElementById('diagProducerScore');
        const prodBarEl = document.getElementById('diagProducerScoreBar');
        if (screenProducers.length > 0) {
            const avgScore = screenProducers.reduce((sum, p) => sum + (p.score || 0), 0) / screenProducers.length;
            if (prodScoreEl) prodScoreEl.textContent = `${avgScore.toFixed(1)} / 10`;
            if (prodBarEl) prodBarEl.style.width = `${(avgScore / 10) * 100}%`;
        } else if (stats.aggregates?.totalProducers > 0) {
            // Fallback: show total producer count
            if (prodScoreEl) prodScoreEl.textContent = `${stats.aggregates.totalProducers} active`;
            if (prodBarEl) prodBarEl.style.width = '100%';
        }

        // Consumer score - use average from consumers
        const consScoreEl = document.getElementById('diagConsumerScore');
        const consBarEl = document.getElementById('diagConsumerScoreBar');
        const consumers = stats.consumers || [];
        if (consumers.length > 0) {
            const avgScore = consumers.reduce((sum, c) => sum + (c.score || 0), 0) / consumers.length;
            if (consScoreEl) consScoreEl.textContent = `${avgScore.toFixed(1)} / 10`;
            if (consBarEl) consBarEl.style.width = `${(avgScore / 10) * 100}%`;
        } else if (stats.aggregates?.totalConsumers !== undefined) {
            if (consScoreEl) consScoreEl.textContent = `${stats.aggregates.totalConsumers} active`;
            if (consBarEl) consBarEl.style.width = '100%';
        }

        // Server bitrate - use average from aggregates
        const srvBitrateEl = document.getElementById('diagServerBitrate');
        if (srvBitrateEl && stats.aggregates?.avgProducerBitrate !== undefined) {
            const mbps = (stats.aggregates.avgProducerBitrate / 1000000).toFixed(2);
            srvBitrateEl.textContent = mbps;
        }

        // PLI count - aggregate from screen producers
        const pliEl = document.getElementById('diagPliCount');
        if (pliEl) {
            const totalPli = screenProducers.reduce((sum, p) => sum + (p.pliCount || 0), 0);
            pliEl.textContent = totalPli;
        }

        // Spatial/Temporal - show active screen shares count
        const spatialEl = document.getElementById('diagSpatialLayer');
        if (spatialEl) {
            spatialEl.textContent = stats.aggregates?.activeScreenShares ?? '--';
        }

        const temporalEl = document.getElementById('diagTemporalLayer');
        if (temporalEl && stats.systemHealth) {
            // Show event loop lag for hitching diagnosis
            const lag = stats.systemHealth.eventLoopLag?.toFixed(1) || '--';
            temporalEl.textContent = `${lag}ms`;
        }

        // Add events for notable stats
        if (stats.aggregates?.totalPacketsLost > 100) {
            this._addEvent('warning', `Server packet loss: ${stats.aggregates.totalPacketsLost}`);
        }
        if (stats.systemHealth?.eventLoopLag > 50) {
            this._addEvent('warning', `Server event loop lag: ${stats.systemHealth.eventLoopLag.toFixed(1)}ms`);
        }
    }

    /**
     * Add an event to the history
     */
    _addEvent(severity, message) {
        const now = new Date();
        const time = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}:${now.getSeconds().toString().padStart(2, '0')}`;

        this.eventHistory.unshift({ severity, message, time });

        // Keep only last N events
        if (this.eventHistory.length > this.maxEventHistory) {
            this.eventHistory.pop();
        }

        this._updateEventsList();
    }

    /**
     * Update the events list UI
     */
    _updateEventsList() {
        const listEl = document.getElementById('diagEventsList');
        if (!listEl) return;

        listEl.textContent = '';

        if (this.eventHistory.length === 0) {
            const placeholder = document.createElement('div');
            placeholder.className = 'event-placeholder';
            placeholder.textContent = 'No events yet';
            listEl.appendChild(placeholder);
            return;
        }

        const fragment = document.createDocumentFragment();
        this.eventHistory.forEach((event) => {
            const eventItem = document.createElement('div');
            eventItem.className = `event-item ${event.severity}`;

            const eventTime = document.createElement('span');
            eventTime.className = 'event-time';
            eventTime.textContent = event.time;

            const eventMessage = document.createElement('span');
            eventMessage.className = 'event-message';
            eventMessage.textContent = event.message;

            eventItem.appendChild(eventTime);
            eventItem.appendChild(eventMessage);
            fragment.appendChild(eventItem);
        });

        listEl.appendChild(fragment);
    }

    /**
     * Calculate health score from metrics
     */
    _calculateHealthScore(metrics) {
        let score = 100;

        if (metrics.status === 'stall') score -= 40;
        else if (metrics.status === 'gap') score -= 20;

        const tsfnDepth = metrics.metrics?.tsfnQueueDepth || 0;
        if (tsfnDepth > 480) score -= 30;
        else if (tsfnDepth > 384) score -= 15;

        const fragmentAge = metrics.lastFragmentAge || 0;
        if (fragmentAge > 500) score -= 20;
        else if (fragmentAge > 250) score -= 10;

        return Math.max(0, score);
    }

    /**
     * Show the panel
     */
    show() {
        this._ensureInitialized();
        this.isVisible = true;
        this.container.classList.add('visible');
        this._startRtpStatsPolling();
        this._scheduleUpdate();
        this._setServerDiagnosticsDesiredState();
    }

    _handleActiveVoiceSessionChanged() {
        this._setServerDiagnosticsDesiredState();
    }

    _setServerDiagnosticsDesiredState() {
        const exactVoiceSession = this.isVisible && !this._destroyed
            ? this.getActiveVoiceSession()
            : null;
        const desiredLease = Object.freeze({
            generation: ++this._serverDiagnosticsGeneration,
            exactVoiceSession
        });
        this._serverDiagnosticsDesiredLease = desiredLease;

        if (this._serverDiagnosticsRoomClient !== exactVoiceSession) {
            this._detachServerDiagnosticsListener();
            this._attachServerDiagnosticsListener(exactVoiceSession);
        }

        this._requestServerDiagnosticsReconcile();
    }

    /**
     * Attach to the authenticated server diagnostics stream on an exact VoiceSession.
     */
    _attachServerDiagnosticsListener(exactVoiceSession) {
        if (!exactVoiceSession || typeof exactVoiceSession.on !== 'function') {
            return;
        }

        exactVoiceSession.on('serverDiagnostics', this._boundOnServerDiagnostics);
        this._serverDiagnosticsRoomClient = exactVoiceSession;
    }

    _detachServerDiagnosticsListener() {
        if (!this._serverDiagnosticsRoomClient) {
            return;
        }

        if (typeof this._serverDiagnosticsRoomClient.off === 'function') {
            this._serverDiagnosticsRoomClient.off('serverDiagnostics', this._boundOnServerDiagnostics);
        } else if (typeof this._serverDiagnosticsRoomClient.removeListener === 'function') {
            this._serverDiagnosticsRoomClient.removeListener('serverDiagnostics', this._boundOnServerDiagnostics);
        }

        this._serverDiagnosticsRoomClient = null;
    }

    async _sendServerStatsRequest(exactVoiceSession, event, data = {}, timeout = 5000) {
        if (exactVoiceSession && typeof exactVoiceSession.sendRequest === 'function') {
            return await exactVoiceSession.sendRequest(event, data, timeout);
        }

        const socket = exactVoiceSession?.socket;
        if (!socket || socket.readyState !== this.webSocketOpenState) {
            return null;
        }

        return await this.sendSocketRequest(socket, { event, data });
    }

    _requestServerDiagnosticsReconcile() {
        if (this._serverDiagnosticsReconcilePromise) {
            return this._serverDiagnosticsReconcilePromise;
        }

        const reconcilePromise = this._runServerDiagnosticsReconciler()
            .catch((error) => {
                console.warn('[DiagnosticsPanel] Failed to reconcile server diagnostics:', error.message);
            })
            .finally(() => {
                if (this._serverDiagnosticsReconcilePromise === reconcilePromise) {
                    this._serverDiagnosticsReconcilePromise = null;
                }
            });
        this._serverDiagnosticsReconcilePromise = reconcilePromise;
        return reconcilePromise;
    }

    async _runServerDiagnosticsReconciler() {
        let reconciledGeneration = -1;

        while (reconciledGeneration !== this._serverDiagnosticsDesiredLease.generation) {
            const desiredLease = this._serverDiagnosticsDesiredLease;
            reconciledGeneration = desiredLease.generation;
            await this._reconcileServerDiagnosticsLease(desiredLease);
        }
    }

    _isServerDiagnosticsLeaseCurrent(lease) {
        return Boolean(
            !this._destroyed
            && this.isVisible
            && this._serverDiagnosticsDesiredLease === lease
            && lease.exactVoiceSession
            && this.getActiveVoiceSession() === lease.exactVoiceSession
        );
    }

    async _reconcileServerDiagnosticsLease(desiredLease) {
        const currentLease = this._serverDiagnosticsLease;
        if (
            currentLease
            && currentLease.exactVoiceSession !== desiredLease.exactVoiceSession
        ) {
            this._serverDiagnosticsLease = null;
            await this._unsubscribeFromServerDiagnostics(currentLease.exactVoiceSession);
        }

        const exactVoiceSession = desiredLease.exactVoiceSession;
        if (!exactVoiceSession || !this._isServerDiagnosticsLeaseCurrent(desiredLease)) {
            return;
        }

        if (this._serverDiagnosticsLease?.exactVoiceSession === exactVoiceSession) {
            this._serverDiagnosticsLease = desiredLease;
            return;
        }

        let response;
        try {
            response = await this._sendServerStatsRequest(
                exactVoiceSession,
                'serverDiagnosticsSubscribe',
                { historyLimit: 36 },
                5000
            );
        } catch (error) {
            console.warn('[DiagnosticsPanel] Failed to subscribe to server diagnostics:', error.message);
            return;
        }

        if (!response) {
            console.debug('[DiagnosticsPanel] Request path unavailable for server diagnostics subscription');
            return;
        }

        if (!this._isServerDiagnosticsLeaseCurrent(desiredLease)) {
            await this._unsubscribeFromServerDiagnostics(exactVoiceSession);
            return;
        }

        this._serverDiagnosticsLease = desiredLease;
        if (response.data) {
            this.latestServerDiagnostics = response.data;
            this._scheduleUpdate();
        }
    }

    async _unsubscribeFromServerDiagnostics(exactVoiceSession) {
        try {
            await this._sendServerStatsRequest(
                exactVoiceSession,
                'serverDiagnosticsUnsubscribe',
                {},
                5000
            );
        } catch (err) {
            console.warn('[DiagnosticsPanel] Failed to unsubscribe from server diagnostics:', err.message);
        }
    }

    /**
     * Hide the panel
     */
    hide() {
        this.isVisible = false;
        this._stopRtpStatsPolling();
        if (this.container) {
            this.container.classList.remove('visible');
        }
        this._detachServerDiagnosticsListener();
        this._setServerDiagnosticsDesiredState();
    }

    /**
     * Toggle panel visibility
     */
    toggle() {
        if (this.isVisible) {
            this.hide();
        } else {
            this.show();
        }
    }

    /**
     * Clean up resources
     */
    destroy() {
        if (this._destroyed) {
            return;
        }
        this._destroyed = true;
        this.hide();
        this.removeEventListener(
            'active-voice-session-changed',
            this._boundOnActiveVoiceSessionChanged
        );
        this.cleanupFunctions.forEach(cleanup => {
            if (typeof cleanup === 'function') cleanup();
        });
        this.cleanupFunctions = [];

        if (this.container && this.container.parentNode) {
            this.container.parentNode.removeChild(this.container);
        }
    }
}

export default DiagnosticsPanel;
