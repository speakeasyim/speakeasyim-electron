import { ADD_SERVER_DEFAULT_PORT, createAddServerForm, readTypedHostPort, submitAddServerForm } from './addServerForm.js';
import { HTTPS_DEFAULT_PORT } from '../utils.js';
/**
 * ServerSidebarManager - Server sidebar UI controller.
 * Manages the collapsible server sidebar: icon strip, expanded details, server selection.
 */

const STALE_SERVER_METADATA_ERRORS = new WeakSet();

function createStaleServerMetadataError(message) {
    const error = new Error(message);
    error.code = 'SERVER_PROFILE_METADATA_STALE';
    STALE_SERVER_METADATA_ERRORS.add(error);
    return error;
}

function isStaleServerMetadataError(error) {
    return Boolean(error && typeof error === 'object' && STALE_SERVER_METADATA_ERRORS.has(error));
}

function resolveIconStrip(sidebar) {

    const headerIconStrip = document.querySelector('.app-header-bar .server-icon-strip');
    if (headerIconStrip) {
        return headerIconStrip;
    }
    const sidebarIconStrip = sidebar?.querySelector('.server-icon-strip');
    if (sidebarIconStrip) {
        return sidebarIconStrip;
    }
    return document.querySelector('.server-icon-strip');
}

function resolveServerLabel(server, fallback = '') {
    if (server?.name) {
        return server.name;
    }
    if (server?.host) {
        return server.host;
    }
    return fallback;
}

function resolveServerId(explicitServerId, selectedServerId, store) {
    if (explicitServerId) {
        return explicitServerId;
    }
    if (selectedServerId) {
        return selectedServerId;
    }
    return store?.getActiveServer?.()?.id;
}

function hasServerIconChanged(previousIconUrl, normalizedIconUrl, previousVersion, normalizedVersion, previousHash, normalizedHash) {
    if (previousIconUrl !== normalizedIconUrl) {
        return true;
    }
    if (previousVersion !== normalizedVersion) {
        return true;
    }
    return previousHash !== normalizedHash;
}

function syncSettingsPanelDomState() {
    const panel = document.getElementById('settingsPanel');
    if (!panel) {
        return;
    }
    const open = panel.classList.contains('open');
    panel.style.setProperty('transform', open ? 'translateX(0)' : 'translateX(-100%)', 'important');
    panel.dataset.settingsPanelTransformState = open ? 'open' : 'closed';
    const backdrop = document.getElementById('settingsPanelBackdrop');
    if (backdrop) {
        backdrop.classList.toggle('visible', open);
    }
}

export class ServerSidebarManager {
    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('ServerSidebarManager requires a dependencies object');
        }
        const requiredFunctions = [
            'getSettingsPanelManager',
            'isConnectionSocketOpen',
            'isConnectedOrConnecting',
            'reconnectToActiveServer',
            'disconnectActiveServer',
            'switchServerProfile',
            'signOutServerProfile',
            'clearServerProfileSignIn',
            'isAuthenticated',
            'isSignOutInFlight',
            'getServerMetadataUrl',
            'readServerCompatibility',
            'getAuthToken',
            'fetchAuthenticatedBlob',
            'getAuthenticatedAssetPath'
        ];
        for (const fnName of requiredFunctions) {
            if (typeof dependencies[fnName] !== 'function') {
                throw new Error(`ServerSidebarManager requires function dependency: ${fnName}`);
            }
        }

        this.readServerCompatibility = dependencies.readServerCompatibility;
        this._compatibilityReads = new Map();
        this.logger = dependencies.logger;
        this.store = dependencies.store; // ServerListStore
        this.getSettingsPanelManager = dependencies.getSettingsPanelManager;
        this.isConnectionSocketOpen = dependencies.isConnectionSocketOpen;
        this.isConnectedOrConnecting = dependencies.isConnectedOrConnecting;
        this.reconnectToActiveServer = dependencies.reconnectToActiveServer;
        this.disconnectActiveServer = dependencies.disconnectActiveServer;
        this.switchServerProfile = dependencies.switchServerProfile;
        this.signOutServerProfile = dependencies.signOutServerProfile;
        this.clearServerProfileSignIn = dependencies.clearServerProfileSignIn;
        this.isAuthenticated = dependencies.isAuthenticated;
        this.isSignOutInFlight = dependencies.isSignOutInFlight;
        this.getServerMetadataUrl = dependencies.getServerMetadataUrl;
        this.getAuthToken = dependencies.getAuthToken;
        this.fetchAuthenticatedBlob = dependencies.fetchAuthenticatedBlob;
        this.getAuthenticatedAssetPath = dependencies.getAuthenticatedAssetPath;
        this.hostedWebClient = dependencies.hostedWebClient === true;
        this.multiServerProfilesEnabled = !this.hostedWebClient && this.store?.featureEnabled !== false;

        this.sidebar = document.getElementById('serverSidebar');
        this.iconStrip = resolveIconStrip(this.sidebar);
        this.expandedPanel = this.sidebar?.querySelector('.server-sidebar-expanded');
        this.channelSidebarTitle = document.getElementById('channelSidebarTitle');
        this.expanded = false;
        this.selectedServerId = null;
        this._selectionEpoch = 0;
        this._serverIconElements = new Map();
        this._serverIconObjectUrls = new Map();
        this._selectedIconElement = null;
        this._expandedDetailRefs = null;
        this._postLoginCollapseTimer = null;
        this._removalDialog = null;
        this._activeRemoval = null;
        this._domBindings = [];
        this._destroyed = false;

        // Connection statuses per server: { serverId: 'disconnected' | 'connecting' | 'connected' }
        this.connectionStatuses = {};
    }

    async initialize() {
        const pendingRemoval = this.store.getPendingServerRemoval();
        if (!pendingRemoval) {
            return false;
        }

        const purgeResult = await this._clearServerRemovalSignIn(pendingRemoval, 'startup recovery');

        const finalized = await this.store.finishServerRemoval(pendingRemoval.profile.id);
        if (!finalized) {
            throw new Error(
                `[ServerSidebarManager] Pending server profile removal could not be finalized for ${pendingRemoval.profile.id}`
            );
        }
        delete this.connectionStatuses[pendingRemoval.profile.id];
        this.logger?.client?.info?.('[ServerSidebarManager] Recovered pending server profile removal', {
            serverId: pendingRemoval.profile.id,
            ...purgeResult
        });
        return true;
    }

    _createElement(tagName, options = {}, children = []) {
        const { className = '', text = undefined, attrs = {} } = options;
        const element = document.createElement(tagName);

        if (className) {
            element.className = className;
        }

        if (text !== undefined) {
            element.textContent = text;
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

    _createInputGroup({ labelText, inputId, type = 'text', placeholder = '', value = '' }) {
        const label = this._createElement('label', { text: labelText, attrs: { for: inputId } });
        const input = this._createElement('input', {
            attrs: {
                type,
                id: inputId,
                placeholder,
                value
            }
        });
        return {
            group: this._createElement('div', { className: 'input-group' }, [label, input]),
            input
        };
    }

    setupEventHandlers() {
        const bindClick = (element, handler) => {
            if (!element) {
                return;
            }
            element.addEventListener('click', handler);
            this._domBindings.push({ element, handler });
        };

        const gearBtn = this.iconStrip?.querySelector('.server-gear-btn');
        bindClick(gearBtn, (event) => {
            event.stopPropagation();
            const settingsPanelManager = this.getSettingsPanelManager();
            if (settingsPanelManager?.toggle) {
                settingsPanelManager.toggle();
                syncSettingsPanelDomState();
            }
        });

        const addBtn = this.iconStrip?.querySelector('.server-add-btn');
        if (addBtn && !this.multiServerProfilesEnabled && this.store.getServers().length > 0) {
            addBtn.style.display = 'none';
        }
        bindClick(addBtn, (event) => {
            event.stopPropagation();
            this.showAddServerForm();
        });

        bindClick(this.iconStrip, (event) => {
            const iconEl = event.target?.closest?.('.server-icon-item');
            if (!iconEl || !this.iconStrip.contains(iconEl)) {
                return;
            }
            void this.selectServer(iconEl.dataset.serverId, true);
        });
        bindClick(this.expandedPanel, () => {});

        this.renderServerList();
        const active = this.store.getActiveServer();
        if (active) {
            void this.selectServer(active.id, false);
        } else {
            this._updateChannelSidebarTitle(null);
        }
    }

    renderServerList() {
        if (!this.iconStrip) return;

        const servers = this.store.getServers();
        const addBtn = this.iconStrip.querySelector('.server-add-btn');
        const activeServerIds = new Set(servers.map((server) => server.id));

        for (const [serverId, iconEl] of this._serverIconElements.entries()) {
            if (activeServerIds.has(serverId)) {
                continue;
            }
            iconEl.remove();
            this._serverIconElements.delete(serverId);
            this._revokeServerIconObjectUrl(serverId);
            if (this._selectedIconElement === iconEl) {
                this._selectedIconElement = null;
            }
        }

        let referenceNode = addBtn || null;
        for (let index = servers.length - 1; index >= 0; index -= 1) {
            const server = servers[index];
            const iconEl = this._getOrCreateServerIconElement(server);
            this._updateServerIconElement(iconEl, server);

            if (iconEl.parentNode !== this.iconStrip || iconEl.nextSibling !== referenceNode) {
                this.iconStrip.insertBefore(iconEl, referenceNode);
            }
            referenceNode = iconEl;
        }

        this._selectedIconElement = this.selectedServerId
            ? this._serverIconElements.get(this.selectedServerId) || null
            : null;

        if (addBtn) {
            addBtn.style.display = (this.hostedWebClient || (!this.multiServerProfilesEnabled && servers.length > 0)) ? 'none' : '';
        }
    }

    async selectServer(serverId, toggleExpand = true, options = {}) {
        const { forceContextRefresh = false } = options;
        const selectionEpoch = ++this._selectionEpoch;
        const server = await this.store.getUsableServer(serverId);
        if (!server) return;

        const previousServerId = this.selectedServerId;
        const isSameSelection = previousServerId === serverId;
        await this._handleServerSelectionContextChange(previousServerId, serverId, server, forceContextRefresh);
        if (selectionEpoch !== this._selectionEpoch) {
            return;
        }

        this.selectedServerId = serverId;
        if (!this.isAuthenticated()) void this._readServerCompatibility(serverId);
        this._updateChannelSidebarTitle(server);

        const nextSelectedIcon = this._serverIconElements.get(serverId) || null;
        if (this._selectedIconElement && this._selectedIconElement !== nextSelectedIcon) {
            this._selectedIconElement.classList.remove('selected');
        }
        if (nextSelectedIcon) {
            nextSelectedIcon.classList.add('selected');
        }
        this._selectedIconElement = nextSelectedIcon;

        // If we should expand, show the expanded panel with server details
        if (toggleExpand) {
            if (this.expanded && isSameSelection && !forceContextRefresh) {
                // Clicking same server again - collapse
                this.collapse();
            } else {
                this.expand();
                this.renderExpandedContent(serverId);
            }
        }

        // Sync status from current connection (covers case where connection
        // was established before this server entry existed in the sidebar)
        if (this.isConnectionSocketOpen()) {
            this.updateConnectionStatus('connected', serverId);
        }
    }

    syncSelectionFromStore() {
        this.renderServerList();

        const activeServer = this.store?.getActiveServer?.() || null;
        if (!activeServer?.id) {
            if (this._selectedIconElement) {
                this._selectedIconElement.classList.remove('selected');
            }
            this.selectedServerId = null;
            this._selectedIconElement = null;
            this._updateChannelSidebarTitle(null);
            return null;
        }

        const previousSelectedIcon = this._selectedIconElement;
        const nextSelectedIcon = this._serverIconElements.get(activeServer.id) || null;
        this.selectedServerId = activeServer.id;
        if (previousSelectedIcon && previousSelectedIcon !== nextSelectedIcon) {
            previousSelectedIcon.classList.remove('selected');
        }
        if (nextSelectedIcon) {
            this._applyServerIconState(nextSelectedIcon, activeServer.id);
            nextSelectedIcon.classList.add('selected');
        }
        this._selectedIconElement = nextSelectedIcon;

        this._updateChannelSidebarTitle(activeServer);

        if (this.isConnectionSocketOpen()) {
            this.updateConnectionStatus('connected', activeServer.id);
        } else {
            const currentStatus = this._normalizeStatus(this.connectionStatuses[activeServer.id] || 'disconnected');
            this.connectionStatuses[activeServer.id] = currentStatus;
            if (nextSelectedIcon) {
                this._applyServerIconState(nextSelectedIcon, activeServer.id);
            }
        }

        if (this.expanded || this.expandedPanel?.dataset?.serverId) {
            this.renderExpandedContent(activeServer.id);
        }

        return activeServer;
    }

    expand() {
        this.expanded = true;
        this.sidebar?.classList.add('expanded');
    }

    collapse() {
        this.expanded = false;
        this.sidebar?.classList.remove('expanded');
    }

    toggleExpand() {
        if (this.expanded) {
            this.collapse();
        } else {
            this.expand();
            if (this.selectedServerId) {
                this.renderExpandedContent(this.selectedServerId);
            }
        }
    }

    showSignInPanel() {
        const server = this.store.getActiveServer();
        if (!server) {
            throw new Error('ServerSidebarManager.showSignInPanel requires an active server');
        }
        this.expand();
        const showing = this.expandedPanel.dataset.serverId === server.id
            && document.getElementById('sidebarAuthArea')?.contains(document.getElementById('fs_auth'));
        if (!showing) this.renderExpandedContent(server.id);
    }

    renderExpandedContent(serverId) {
        if (!this.expandedPanel) return;

        const server = this.store.getServer(serverId);
        if (!server) return;
        const canRemove = this.multiServerProfilesEnabled && this.store.getServers().length > 1;

        const status = this._normalizeStatus(this.connectionStatuses[serverId]);

        this._parkAuthForms();

        const refs = this._ensureExpandedDetailView();
        this.expandedPanel.dataset.serverId = serverId;
        refs.name.textContent = resolveServerLabel(server);
        refs.host.textContent = `${server.host || ''}:${server.port || ''}`;
        refs.status.className = `expanded-server-status status-${status}`;
        refs.statusLabel.textContent = this._statusLabel(status);
        const incompatible = status === 'server-older' || status === 'client-older';
        refs.compatibility.style.display = incompatible ? '' : 'none';
        refs.compatibility.textContent = status === 'server-older'
            ? 'This server runs an older version of Speakeasy. Ask its admin to update it, then choose Check again.'
            : 'This server runs a newer version of Speakeasy. Update this app to connect.';
        refs.update.style.display = status === 'client-older' ? '' : 'none';
        refs.reconnect.textContent = incompatible ? 'Check again' : 'Reconnect';
        refs.reconnect.style.display = status === 'disconnected' || incompatible ? 'block' : 'none';
        refs.disconnect.style.display = status === 'connected' ? 'block' : 'none';
        refs.edit.style.display = this.hostedWebClient ? 'none' : '';
        refs.remove.style.display = canRemove ? '' : 'none';
        refs.remove.dataset.confirmPending = 'false';
        refs.remove.disabled = false;
        refs.remove.textContent = 'Remove Server';
        refs.remove.classList.remove('confirming');

        // Move auth forms into sidebar expanded area
        if (this.isAuthenticated() || (status !== 'server-older' && status !== 'client-older')) this._moveAuthFormsToSidebar();
    }

    _getOrCreateServerIconElement(server) {
        let iconEl = this._serverIconElements.get(server.id);
        if (iconEl) {
            return iconEl;
        }

        iconEl = document.createElement('div');
        iconEl.dataset.serverId = server.id;
        this._serverIconElements.set(server.id, iconEl);
        return iconEl;
    }

    _updateServerIconElement(iconEl, server) {
        if (!iconEl || !server) {
            return;
        }

        iconEl.dataset.serverId = server.id;
        iconEl.title = server.name || server.host;
        this._applyServerIconState(iconEl, server.id);

        let imageEl = iconEl.querySelector('.server-icon-image');
        let letterEl = iconEl.querySelector('.server-icon-letter');
        let dotEl = iconEl.querySelector('.server-status-dot');

        if (!letterEl) {
            letterEl = document.createElement('span');
            letterEl.className = 'server-icon-letter';
        }
        if (!dotEl) {
            dotEl = document.createElement('span');
            dotEl.className = 'server-status-dot';
        }

        const iconObjectUrl = this._serverIconObjectUrls.get(server.id) || '';
        if (iconObjectUrl) {
            if (!imageEl) {
                imageEl = document.createElement('img');
                imageEl.className = 'server-icon-image';
                imageEl.addEventListener('error', () => {
                    imageEl.remove();
                    letterEl.style.display = '';
                }, { once: true });
            }
            imageEl.alt = `${resolveServerLabel(server, 'Server')} icon`;
            if (imageEl.getAttribute('src') !== iconObjectUrl) {
                imageEl.src = iconObjectUrl;
            }
            if (imageEl.parentNode !== iconEl) {
                iconEl.appendChild(imageEl);
            }
            letterEl.style.display = 'none';
        } else if (imageEl) {
            imageEl.remove();
            imageEl = null;
            letterEl.style.display = '';
        }

        const initial = resolveServerLabel(server, '?').charAt(0).toUpperCase();
        letterEl.textContent = initial;
        if (letterEl.parentNode !== iconEl) {
            iconEl.appendChild(letterEl);
        }
        if (dotEl.parentNode !== iconEl) {
            iconEl.appendChild(dotEl);
        }
    }

    _applyServerIconState(iconEl, serverId) {
        if (!iconEl) {
            return;
        }
        const status = this._normalizeStatus(this.connectionStatuses[serverId] || 'disconnected');
        iconEl.className = 'server-icon-item';
        iconEl.classList.add(`status-${status}`);
        if (this.selectedServerId === serverId) {
            iconEl.classList.add('selected');
        }
    }

    _ensureExpandedDetailView() {
        if (
            this._expandedDetailRefs &&
            this.expandedPanel?.contains(this._expandedDetailRefs.name)
        ) {
            return this._expandedDetailRefs;
        }

        const name = this._createElement('h3', { className: 'expanded-server-name' });
        const host = this._createElement('span', { className: 'expanded-server-host' });
        const closeBtn = this._createElement('button', {
            className: 'server-close-btn',
            text: '×',
            attrs: { type: 'button', title: 'Close panel' }
        });
        const statusDot = this._createElement('span', { className: 'server-status-dot' });
        const statusLabel = this._createElement('span', { className: 'expanded-server-status-label' });
        const compatibility = this._createElement('p', { className: 'expanded-server-compatibility' });
        const update = this._createElement('button', { className: 'server-update-btn', text: 'Check for updates', attrs: { type: 'button' } });
        const reconnect = this._createElement('button', {
            className: 'server-reconnect-btn',
            text: 'Reconnect',
            attrs: { type: 'button' }
        });
        const disconnect = this._createElement('button', {
            className: 'server-disconnect-btn',
            text: 'Disconnect',
            attrs: { type: 'button' }
        });
        const authArea = this._createElement('div', {
            className: 'expanded-auth-area',
            attrs: { id: 'sidebarAuthArea' }
        });
        const edit = this._createElement('button', {
            className: 'server-edit-btn',
            text: 'Edit Server',
            attrs: { type: 'button' }
        });
        const remove = this._createElement('button', {
            className: 'server-remove-btn',
            text: 'Remove Server',
            attrs: { type: 'button' }
        });

        this.expandedPanel.replaceChildren(
            this._createElement('div', { className: 'expanded-server-header' }, [name, host, closeBtn]),
            this._createElement('div', { className: 'expanded-server-status' }, [statusDot, statusLabel]),
            compatibility,
            update,
            reconnect,
            disconnect,
            authArea,
            this._createElement('div', { className: 'expanded-panel-footer' }, [edit, remove])
        );

        const refs = {
            name,
            host,
            status: this.expandedPanel.querySelector('.expanded-server-status'),
            statusLabel,
            compatibility,
            update,
            reconnect,
            disconnect,
            remove,
            edit
        };

        closeBtn.addEventListener('click', () => {
            this.collapse();
        });
        refs.reconnect?.addEventListener('click', () => {
            if (this.isAuthenticated()) void this.reconnectToActiveServer({ autoSwitchToChat: false });
            else void this._readServerCompatibility(this.expandedPanel.dataset.serverId);
        });
        refs.update.addEventListener('click', () => {
            this.getSettingsPanelManager().open();
            syncSettingsPanelDomState();
        });
        refs.disconnect?.addEventListener('click', () => {
            this.disconnectActiveServer({ manual: true });
        });
        refs.remove?.addEventListener('click', () => {
            const serverId = this.expandedPanel?.dataset?.serverId;
            if (serverId) this._showServerRemovalDialog(serverId);
        });
        refs.edit?.addEventListener('click', () => {
            const serverId = this.expandedPanel?.dataset?.serverId;
            if (serverId) {
                this.showEditServerForm(serverId);
            }
        });

        this._expandedDetailRefs = refs;
        return refs;
    }

    _moveAuthFormsToSidebar() {
        const sidebarAuthArea = document.getElementById('sidebarAuthArea');
        if (!sidebarAuthArea) {
            throw new Error('ServerSidebarManager expected #sidebarAuthArea during server detail render');
        }

        // Move the auth fieldset content into the sidebar and make it visible
        const fsAuth = document.getElementById('fs_auth');
        if (!fsAuth) {
            throw new Error('ServerSidebarManager expected #fs_auth during server detail render');
        }

        sidebarAuthArea.appendChild(fsAuth);
        fsAuth.style.display = 'block';
    }

    _parkAuthForms() {
        const fsAuth = document.getElementById('fs_auth');
        if (!fsAuth) {
            throw new Error('ServerSidebarManager expected #fs_auth before replacing expanded sidebar content');
        }

        document.body.appendChild(fsAuth);
        fsAuth.style.display = 'none';
    }

    showAddServerForm() {
        if (!this.multiServerProfilesEnabled && this.store.getServers().length > 0) {
            return;
        }

        this.expand();
        if (!this.expandedPanel) return;
        this._parkAuthForms();
        this._expandedDetailRefs = null;

        const form = createAddServerForm(document, { heading: 'Add Server', showCancel: true });
        this.expandedPanel.replaceChildren(...form.elements);
        form.submitButton.addEventListener('click', () => {
            void this.handleAddServer(form);
        });
        form.cancelButton.addEventListener('click', () => {
            this.collapse();
        });
        form.nameInput.focus();
    }

    async handleAddServer(form) {
        const server = await submitAddServerForm(form, this.store);
        if (!server) return;
        this.renderServerList();
        await this.selectServer(server.id, true, { forceContextRefresh: true });
    }

    showEditServerForm(serverId) {
        const server = this.store.getServer(serverId);
        if (!server || !this.expandedPanel) return;

        this.expand();
        this._parkAuthForms();
        this._expandedDetailRefs = null;

        const { group: nameGroup } = this._createInputGroup({
            labelText: 'Name:',
            inputId: 'editServerName',
            placeholder: 'My Server',
            value: server.name || ''
        });
        const { group: hostGroup, input: hostInput } = this._createInputGroup({
            labelText: 'Host:',
            inputId: 'editServerHost',
            placeholder: 'hostname or IP',
            value: server.host || ''
        });
        const { group: portGroup } = this._createInputGroup({
            labelText: 'Port:',
            inputId: 'editServerPort',
            type: 'number',
            placeholder: ADD_SERVER_DEFAULT_PORT,
            value: server.port || HTTPS_DEFAULT_PORT
        });
        const submitBtn = this._createElement('button', {
            text: 'Save Changes',
            attrs: { type: 'button', id: 'editServerSubmit' }
        });
        const cancelBtn = this._createElement('button', {
            className: 'secondary',
            text: 'Cancel',
            attrs: { type: 'button', id: 'editServerCancel' }
        });
        const status = this._createElement('div', {
            className: 'status-text',
            attrs: { id: 'editServerStatus' }
        });

        this.expandedPanel.replaceChildren(
            this._createElement('div', { className: 'expanded-server-header' }, [
                this._createElement('h3', { className: 'expanded-server-name', text: 'Edit Server' })
            ]),
            this._createElement('div', { className: 'add-server-form' }, [
                nameGroup,
                hostGroup,
                portGroup,
                this._createElement('div', { className: 'button-group' }, [submitBtn, cancelBtn]),
                status
            ])
        );

        submitBtn.addEventListener('click', () => {
            void this.handleEditServer(serverId);
        });
        cancelBtn.addEventListener('click', () => {
            this.renderExpandedContent(serverId);
        });

        hostInput?.focus();
    }

    async handleEditServer(serverId) {
        const before = this.store.getServer(serverId);
        if (!before) return;

        const name = document.getElementById('editServerName')?.value?.trim();
        const host = document.getElementById('editServerHost')?.value?.trim();
        const port = readTypedHostPort(host) ?? (document.getElementById('editServerPort')?.value?.trim() || ADD_SERVER_DEFAULT_PORT);
        this._setInlineStatus('editServerStatus', '');

        if (!host) {
            this._setInlineStatus('editServerStatus', 'Host is required.', 'error');
            document.getElementById('editServerHost')?.focus();
            return;
        }

        const beforeHost = before.host;
        const beforePort = String(before.port || '');
        const updated = await this.store.updateServer(serverId, { name, host, port });
        if (!updated) {
            const errorCode = this.store.getLastOperationError?.();
            if (errorCode === 'duplicate') {
                this._setInlineStatus('editServerStatus', 'A server with that host and port already exists.', 'error');
            } else {
                this._setInlineStatus('editServerStatus', 'Unable to save server profile.', 'error');
            }
            return;
        }

        this.renderServerList();

        const endpointChanged = beforeHost !== updated.host || beforePort !== String(updated.port || '');
        await this.selectServer(serverId, true, { forceContextRefresh: endpointChanged });
    }

    _showServerRemovalDialog(serverId) {
        if (this._removalDialog || this._destroyed) return;
        const profile = this.store.getServer(serverId);
        if (!profile) return;
        const cancel = this._createElement('button', { text: 'Cancel', attrs: { type: 'button', autofocus: '', 'data-server-removal-cancel': '' } });
        const confirm = this._createElement('button', { text: 'Remove server', attrs: { type: 'button', 'data-server-removal-confirm': '' } });
        const status = this._createElement('p', { attrs: { role: 'alert' } });
        const dialog = this._createElement('dialog', { attrs: { id: 'removeServerDialog', 'aria-labelledby': 'removeServerDialogTitle' } }, [
            this._createElement('h3', { text: `Remove ${profile.name}?`, attrs: { id: 'removeServerDialogTitle' } }),
            this._createElement('p', { text: 'This removes the server from your list and clears its saved sign-in. Your encryption identity and message history stay on this device. Add this server again and sign in to the same account to get them back.' }),
            cancel, confirm, status
        ]);
        const close = () => {
            dialog.close();
            dialog.remove();
            if (this._removalDialog === dialog) this._removalDialog = null;
        };
        cancel.addEventListener('click', close);
        dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
        confirm.disabled = this._activeRemoval !== null;
        confirm.addEventListener('click', () => {
            confirm.disabled = true;
            this.handleRemoveServer(serverId).then(close, error => {
                status.textContent = error.message;
                confirm.disabled = false;
                this.logger?.client?.error?.('[ServerSidebarManager] Server profile removal failed', error);
            });
        });
        this._removalDialog = dialog;
        document.body.appendChild(dialog);
        dialog.showModal();
        cancel.focus();
    }

    handleRemoveServer(serverId) {
        if (this._activeRemoval && this._activeRemoval.serverId === serverId) {
            return this._activeRemoval.promise;
        }
        const promise = this._runServerRemoval(serverId).finally(() => {
            if (this._activeRemoval?.promise === promise) {
                this._activeRemoval = null;
            }
        });
        this._activeRemoval = { serverId, promise };
        return promise;
    }

    async _runServerRemoval(serverId) {
        if (!this.multiServerProfilesEnabled) return;

        const profile = this.store.getServer(serverId);
        if (!profile) return;
        if (this.store.getServers().length <= 1) return;

        const removingSelected = this.selectedServerId === serverId;

        if (removingSelected && this.isAuthenticated()) {
            await this.signOutServerProfile(profile);
            this.updateConnectionStatus('disconnected', serverId);
        } else if (removingSelected && this.isConnectedOrConnecting()) {
            await Promise.resolve(this.disconnectActiveServer({ manual: true }));
            this.updateConnectionStatus('disconnected', serverId);
        }

        const pendingRemoval = await this.store.beginServerRemoval(serverId);
        if (!pendingRemoval) {
            throw new Error(`[ServerSidebarManager] Server profile removal intent failed for ${serverId}`);
        }

        const purgeResult = await this._clearServerRemovalSignIn(pendingRemoval, 'removal');

        this.logger?.client?.info?.('[ServerSidebarManager] Cleared removed server profile sign-in', {
            serverId,
            ...purgeResult
        });

        const finalized = await this.store.finishServerRemoval(serverId);
        if (!finalized) {
            throw new Error(`[ServerSidebarManager] Server profile removal failed after sign-in clear for ${serverId}`);
        }
        this._retireCompatibilityRead(serverId);
        delete this.connectionStatuses[serverId];

        this.renderServerList();
        this.collapse();

        // Select first available server
        const active = this.store.getActiveServer();
        if (active) {
            await this.selectServer(active.id, false, { forceContextRefresh: removingSelected });
        } else {
            this.selectedServerId = null;
            this._updateChannelSidebarTitle(null);
        }
    }

    async _clearServerRemovalSignIn(pendingRemoval, reason) {
        const profile = pendingRemoval?.profile;
        if (!profile?.id) {
            throw new Error(`[ServerSidebarManager] ${reason} requires a pending server removal snapshot`);
        }
        const result = await this.clearServerProfileSignIn(profile);
        if (result.status !== 'cleared') {
            throw new Error('[ServerSidebarManager] server profile sign-in clear returned an invalid status');
        }
        return result;
    }


    _updateChannelSidebarTitle(server) {
        if (!this.channelSidebarTitle) {
            return;
        }
        const label = resolveServerLabel(server, 'Server');
        this.channelSidebarTitle.textContent = label;
        this.channelSidebarTitle.title = label;
    }

    updateConnectionStatus(status, serverIdOverride = null) {
        const serverId = resolveServerId(serverIdOverride, this.selectedServerId, this.store);
        if (!serverId) return;
        this._retireCompatibilityRead(serverId);
        this._publishConnectionStatus(status, serverId);
    }

    _publishConnectionStatus(status, serverId) {
        // Map runtime connection states to sidebar states.
        const statusMap = {
            'server-older': 'server-older',
            'client-older': 'client-older',
            'connecting': 'connecting',
            'connected': 'connected',
            'disconnected': 'disconnected',
            'reconnecting': 'connecting',
            'error': 'disconnected',
            'auth-failed': 'disconnected',
            'bad-request': 'disconnected'
        };
        const previousStatus = this.connectionStatuses[serverId];
        this.connectionStatuses[serverId] = this._normalizeStatus(statusMap[status] || status);

        // Update icon dot
        const icon = this._serverIconElements.get(serverId) || null;
        if (icon) {
            this._applyServerIconState(icon, serverId);
        }

        const normalizedStatus = this.connectionStatuses[serverId];
        const incompatible = value => value === 'server-older' || value === 'client-older';
        if (incompatible(normalizedStatus) && !incompatible(previousStatus) && serverId === this.store.getActiveServer()?.id) {
            this.expand();
            this.renderExpandedContent(serverId);
            return;
        }
        if (this.expandedPanel?.dataset.serverId !== serverId) return;
        if (incompatible(previousStatus) || incompatible(normalizedStatus)) {
            this.renderExpandedContent(serverId);
            return;
        }
        const refs = this._ensureExpandedDetailView();
        refs.status.className = `expanded-server-status status-${normalizedStatus}`;
        refs.statusLabel.textContent = this._statusLabel(normalizedStatus);
        refs.reconnect.style.display = normalizedStatus === 'disconnected' ? 'block' : 'none';
        refs.disconnect.style.display = normalizedStatus === 'connected' ? 'block' : 'none';
    }

    _statusLabel(status) {
        return { connected: 'Connected', connecting: 'Connecting', disconnected: 'Disconnected', 'server-older': 'Server is older', 'client-older': 'Update required' }[status];
    }

    _retireCompatibilityRead(serverId) {
        this._compatibilityReads.get(serverId)?.abort();
        this._compatibilityReads.delete(serverId);
    }

    async _readServerCompatibility(serverId) {
        const server = this.store.getServer(serverId);
        if (!server || this._destroyed) return;
        this._retireCompatibilityRead(serverId);
        const controller = new AbortController();
        this._compatibilityReads.set(serverId, controller);
        const ownsPublication = () => this._compatibilityReads.get(serverId) === controller;
        try {
            const result = await this.readServerCompatibility(server, controller.signal);
            if (!ownsPublication() || !this.store.getServer(serverId)) return;
            if (result.outcome === 'server-older' || result.outcome === 'client-older') {
                this._publishConnectionStatus(result.outcome, serverId);
            } else if (result.outcome === 'compatible' && ['server-older', 'client-older'].includes(this.connectionStatuses[serverId])) {
                this._publishConnectionStatus('disconnected', serverId);
            }
        } catch (error) {
            if (ownsPublication()) this.logger.client.debug('[ServerSidebarManager] Server health unavailable', error);
        } finally {
            if (ownsPublication()) this._compatibilityReads.delete(serverId);
        }
    }

    _normalizeStatus(status) {
        if (['connecting', 'connected', 'server-older', 'client-older'].includes(status)) {
            return status;
        }
        return 'disconnected';
    }

    _setInlineStatus(elementId, message, type = 'error') {
        const statusEl = document.getElementById(elementId);
        if (!statusEl) return;
        statusEl.textContent = message || '';
        statusEl.className = message ? `status-text ${type}` : 'status-text';
    }

    async _handleServerSelectionContextChange(previousServerId, nextServerId, nextServer, forceContextRefresh = false) {
        const isServerChanged = previousServerId !== null && previousServerId !== nextServerId;
        const shouldRefreshContext = forceContextRefresh || isServerChanged;

        if (!shouldRefreshContext) {
            return;
        }

        if (previousServerId) {
            this.updateConnectionStatus('disconnected', previousServerId);
        }

        // The active teardown owns cleanup until it settles.
        await this.switchServerProfile(nextServer, { forceRefresh: forceContextRefresh });
    }

    onLoginSuccess() {
        // Update the sidebar to show connected state
        this.updateConnectionStatus('connected');
        void this.refreshActiveServerMetadata();
        // Collapse sidebar after successful login + auto-connect
        if (this._postLoginCollapseTimer) {
            clearTimeout(this._postLoginCollapseTimer);
        }
        this._postLoginCollapseTimer = setTimeout(() => {
            this._postLoginCollapseTimer = null;
            // A sign-out can land inside this deferred window; collapsing
            // then would yank the just-shown login form out from under the user.
            if (this.isSignOutInFlight() || !this.isAuthenticated()) {
                return;
            }
            this.collapse();
        }, 300);
    }

         _assertNoPendingRemoval(serverId) {
        if (!this.store.getPendingRemovalProfileId()) return;
        throw createStaleServerMetadataError(
            `[ServerSidebarManager] Server metadata work fenced: a profile removal is pending while applying metadata for ${serverId}`
        );
    }

    _createActiveProfileLease(serverId) {
        const selectionEpoch = this._selectionEpoch;
        return () => {
            const activeServerId = this.store?.getActiveServer?.()?.id ?? null;
            if (
                this._destroyed
                || selectionEpoch !== this._selectionEpoch
                || activeServerId !== serverId
                || this.store.getPendingRemovalProfileId()
            ) {
                throw createStaleServerMetadataError(
                    `[ServerSidebarManager] Server metadata work fenced: profile ${serverId} is no longer the active, removal-free profile`
                );
            }
        };
    }

    async refreshActiveServerMetadata() {
        const activeServer = this.store?.getActiveServer?.();
        if (!activeServer) return;

        if (!this.isAuthenticated()) return;

        const metadataUrl = this.getServerMetadataUrl();
        if (!metadataUrl) return;

        const assertOperationLease = this._createActiveProfileLease(activeServer.id);
        try {
            const response = await fetch(metadataUrl, {
                method: 'GET',
                credentials: 'omit',
                cache: 'no-store',
                headers: this._buildAuthHeaders('application/json')
            });
            assertOperationLease();
            if (!response.ok) {
                // the response body is remote, unvalidated text — reflecting it
                // into an Error message puts attacker-chosen content in durable logs.
                throw new Error(`Server metadata request failed: HTTP ${response.status}`);
            }
            const payload = await response.json();
            assertOperationLease();
            await this.applyServerMetadata(payload?.server || null, {
                serverId: activeServer.id,
                assertOperationLease
            });
        } catch (error) {
            if (isStaleServerMetadataError(error)) {
                this.logger?.client?.debug('[ServerSidebarManager] Server metadata refresh fenced', {
                    serverId: activeServer.id,
                    code: error.code
                });
                return;
            }
            this.logger?.client?.warn('[ServerSidebarManager] Failed to refresh server metadata', error);
        }
    }

    async applyServerMetadata(serverMetadata, options = {}) {
        if (typeof options.assertOperationLease !== 'function') {
            throw new Error('[ServerSidebarManager] applyServerMetadata requires options.assertOperationLease');
        }
        const assertOperationLease = options.assertOperationLease;
        assertOperationLease();
        const serverId = resolveServerId(options.serverId, this.selectedServerId, this.store);
        if (!serverId) return;
        const server = this.store?.getServer?.(serverId);
        if (!server) return;

        // a removal freezes the whole store, not just the profile being
        // removed, so a metadata push for ANY profile that lands mid-removal
        // would throw SERVER_PROFILE_REMOVAL_PENDING out of updateServer. That is
        // an expected precondition here, not a store contract violation — fence
        // it as stale metadata work so callers can drop it at debug level.
        this._assertNoPendingRemoval(serverId);

        const normalizedIconUrl = this._normalizeServerIconUrl(serverMetadata);
        const normalizedVersion = this._normalizeServerIconVersion(serverMetadata);
        const normalizedHash = this._normalizeServerIconHash(serverMetadata);
        const normalizedUpdatedAt = this._normalizeServerIconUpdatedAt(serverMetadata);
        const previousIconUrl = typeof server.iconUrl === 'string' ? server.iconUrl : null;
        const previousVersion = Number.isFinite(Number(server.iconVersion)) ? Number(server.iconVersion) : null;
        const previousHash = typeof server.iconHash === 'string' ? server.iconHash : null;
        const iconChanged = hasServerIconChanged(
            previousIconUrl,
            normalizedIconUrl,
            previousVersion,
            normalizedVersion,
            previousHash,
            normalizedHash
        );
        if (!normalizedIconUrl || iconChanged) {
            this._revokeServerIconObjectUrl(serverId);
        }

        const updated = await this.store.updateServer(serverId, {
            iconUrl: normalizedIconUrl,
            iconVersion: normalizedVersion,
            iconHash: normalizedHash,
            iconUpdatedAt: normalizedUpdatedAt
        });
        assertOperationLease();
        if (!updated) return;

        if (!normalizedIconUrl) {
            this.renderServerList();
            return;
        }

        await this._hydrateServerIconForServer(
            serverId,
            normalizedIconUrl,
            normalizedVersion,
            assertOperationLease
        );
        assertOperationLease();
        this.renderServerList();
    }

    async _hydrateServerIconForServer(serverId, iconUrl, iconVersion, assertOperationLease) {
        if (typeof assertOperationLease !== 'function') {
            throw new Error('[ServerSidebarManager] _hydrateServerIconForServer requires assertOperationLease');
        }
        const server = this.store?.getServer?.(serverId);
        if (!server || !iconUrl) return;
        if (!this.isAuthenticated()) {
            return;
        }
        if (this.isSignOutInFlight() || !this.getAuthToken()) {
            // Sign-out can revoke the token server-side before the local
            // session clears; hydrating anyway guarantees an
            // authenticated-asset 401 plus a Chromium resource-error console
            // line no try/catch can suppress.
            this.logger?.client?.debug('[ServerSidebarManager] Skipping server icon hydrate: sign-out in flight or no auth token', {
                serverId,
                iconUrl
            });
            return;
        }

        const currentVersion = Number.isFinite(Number(server.iconVersion)) ? Number(server.iconVersion) : null;
        if (
            this._serverIconObjectUrls.has(serverId) &&
            currentVersion !== null &&
            iconVersion !== null &&
            currentVersion === iconVersion
        ) {
            return;
        }

        let blob;
        try {
            blob = await this.fetchAuthenticatedBlob(iconUrl, 'image/*');
        } catch (error) {
            this.logger?.client?.warn('[ServerSidebarManager] Failed to hydrate server icon', {
                serverId,
                iconUrl,
                error: error?.message || String(error)
            });
            return;
        }
        assertOperationLease();
        this._revokeServerIconObjectUrl(serverId);
        const objectUrl = URL.createObjectURL(blob);
        this._serverIconObjectUrls.set(serverId, objectUrl);
    }

    _revokeServerIconObjectUrl(serverId) {
        const currentUrl = this._serverIconObjectUrls.get(serverId);
        if (!currentUrl) {
            return;
        }
        this._serverIconObjectUrls.delete(serverId);
        try {
            URL.revokeObjectURL(currentUrl);
        } catch (_) {
            // Best-effort cleanup.
        }
    }

    _buildAuthHeaders(accept = 'application/json') {
        const bearerToken = this.getAuthToken();
        if (!bearerToken) {
            throw new Error('Server metadata request requires bearer token');
        }
        return { Accept: accept, Authorization: `Bearer ${bearerToken}` };
    }

    _normalizeServerIconUrl(metadata) {
        return this.getAuthenticatedAssetPath().normalizeServerIconAssetPath(metadata?.iconUrl || null);
    }

    _normalizeServerIconVersion(metadata) {
        const raw = metadata?.iconVersion ?? null;
        if (raw === null || raw === undefined || raw === '') return null;
        const parsed = Number(raw);
        if (!Number.isFinite(parsed)) return null;
        const rounded = Math.round(parsed);
        return rounded >= 0 ? rounded : null;
    }

    _normalizeServerIconHash(metadata) {
        const raw = metadata?.iconHash ?? null;
        if (raw === null || raw === undefined) return null;
        const trimmed = String(raw).trim().toLowerCase();
        return trimmed || null;
    }

    _normalizeServerIconUpdatedAt(metadata) {
        const raw = metadata?.iconUpdatedAt ?? null;
        if (raw === null || raw === undefined) return null;
        const asString = String(raw).trim();
        if (!asString) return null;
        const parsed = Date.parse(asString);
        if (!Number.isFinite(parsed)) return null;
        return new Date(parsed).toISOString();
    }

    destroy() {
        this._destroyed = true;
        for (const serverId of [...this._compatibilityReads.keys()]) this._retireCompatibilityRead(serverId);
        this._selectionEpoch += 1;
        for (const { element, handler } of this._domBindings) {
            element.removeEventListener('click', handler);
        }
        this._domBindings = [];
        this._removalDialog?.remove();
        this._removalDialog = null;
        this._activeRemoval = null;
        clearTimeout(this._postLoginCollapseTimer);
        this._postLoginCollapseTimer = null;
        for (const serverId of [...this._serverIconObjectUrls.keys()]) {
            this._revokeServerIconObjectUrl(serverId);
        }
        this._serverIconElements.clear();
        this._selectedIconElement = null;
        this._expandedDetailRefs = null;
    }

}
