import { HTTPS_DEFAULT_PORT, ServerOriginUtils } from '../utils.js';
import { SELF_HOST_PUBLIC_HTTPS_DEFAULT_PORT } from '../../shared/selfHostPortContract.mjs';
import {
    normalizeServerProfileE2eeScope,
    normalizeServerProfileE2eeScopes
} from '../client-v2/shared/sessionProfileContract.js';

function resolveActiveServer(servers, activeServerId) {
    if (!activeServerId) {
        return servers[0] ?? null;
    }

    const activeServer = servers.find((server) => server.id === activeServerId);
    if (activeServer) {
        return activeServer;
    }

    return servers[0] ?? null;
}

function cloneServerProfile(server) {
    return {
        ...server,
        e2eeScopes: server.e2eeScopes.map((scope) => ({ ...scope }))
    };
}

/**
 * ServerListStore - persisted server profile model.
 * Stores the canonical server profile model in Electron preferences.
 */
export class ServerListStore {
    constructor(options = {}) {
        if (!options || typeof options !== 'object') {
            throw new Error('ServerListStore requires an options object');
        }
        if (!Object.prototype.hasOwnProperty.call(options, 'electron')) {
            throw new Error('ServerListStore requires options.electron (explicit null is allowed)');
        }
        if (options.electron !== null && options.electron !== undefined && typeof options.electron !== 'object') {
            throw new Error('ServerListStore requires options.electron to be an object or null');
        }

        this.PREFERENCE_KEY = 'multiServerProfiles';
        this.ADD_SERVER_DEFAULT_PORT = String(SELF_HOST_PUBLIC_HTTPS_DEFAULT_PORT);
        this.UNSPECIFIED_PORT = HTTPS_DEFAULT_PORT;
        this.servers = [];
        this.activeServerId = null;
        this.pendingRemovalProfileId = null;
        this.lastOperationError = null;
        this.lastPersistenceError = null;
        this._mutationTail = Promise.resolve();
        this.electron = options.electron || null;
        this.featureEnabled = options.featureEnabled !== false;
        this.serverOriginUtils = ServerOriginUtils;

        const preferences = (options.preferences && typeof options.preferences === 'object')
            ? options.preferences
            : {};
        this.load(preferences);
    }

    load(preferences = {}) {
        this.servers = [];
        this.activeServerId = null;
        this.pendingRemovalProfileId = null;
        this.lastOperationError = null;
        this.lastPersistenceError = null;

        if (this.featureEnabled) {
            const loadedFromProfiles = this._loadFromPreferencePayload(preferences[this.PREFERENCE_KEY]);
            if (loadedFromProfiles) {
                return;
            }

            throw new Error('ServerListStore requires canonical multiServerProfiles preferences');
        }

        throw new Error('ServerListStore single-server preference mode is unsupported');
    }

    addServer(name, host, port) {
        return this._runPersistedMutation((draft) => {
            this.lastOperationError = null;
            this._assertNoPendingRemoval(draft, 'addServer');
            const embeddedPort = this._extractPortFromHost(host);
            const normalizedHost = this._normalizeHost(host);
            if (!normalizedHost) {
                this.lastOperationError = 'invalid-host';
                return { changed: false, value: null };
            }
            const normalizedPort = this._resolvePortInput(embeddedPort, port, this.ADD_SERVER_DEFAULT_PORT);
            if (normalizedPort === null) {
                this.lastOperationError = 'invalid-port';
                return { changed: false, value: null };
            }
            const duplicate = draft.servers.find((server) =>
                String(server.host || '').toLowerCase() === normalizedHost.toLowerCase() &&
                String(server.port || this.UNSPECIFIED_PORT) === normalizedPort
            );
            if (duplicate) {
                this.lastOperationError = 'duplicate';
                return { changed: false, value: null };
            }

            const server = this._createServer({
                name,
                host: normalizedHost,
                port: normalizedPort,
                order: draft.servers.length
            });
            while (draft.servers.some(existing => existing.id === server.id)) {
                server.id = this._generateId();
            }

            draft.servers.push(server);
            draft.activeServerId = server.id;
            return { changed: true, value: cloneServerProfile(server) };
        });
    }

    beginServerRemoval(id) {
        return this._runPersistedMutation((draft) => {
            this.lastOperationError = null;
            const normalizedId = (id || '');
            if (draft.pendingRemovalProfileId) {
                if (draft.pendingRemovalProfileId === normalizedId) {
                    return {
                        changed: false,
                        value: this._createPendingRemovalSnapshot(draft)
                    };
                }
                throw this._createPendingRemovalError('beginServerRemoval', draft.pendingRemovalProfileId);
            }

            const profile = draft.servers.find((server) => server.id === normalizedId);
            if (!profile) {
                this.lastOperationError = 'not-found';
                return { changed: false, value: null };
            }
            if (draft.servers.length <= 1) {
                this.lastOperationError = 'last-profile';
                return { changed: false, value: null };
            }

            const scopes = this._collectUnsharedE2eeScopes(draft.servers, normalizedId);
            draft.pendingRemovalProfileId = normalizedId;
            return {
                changed: true,
                value: {
                    profile: cloneServerProfile(profile),
                    scopes
                }
            };
        });
    }

    finishServerRemoval(id) {
        return this._runPersistedMutation((draft) => {
            this.lastOperationError = null;
            const normalizedId = (id || '');
            if (!draft.pendingRemovalProfileId) {
                const alreadyRemoved = !draft.servers.some((server) => server.id === normalizedId);
                if (alreadyRemoved) {
                    return { changed: false, value: false };
                }
                throw new Error('ServerListStore.finishServerRemoval requires a durable removal intent');
            }
            if (draft.pendingRemovalProfileId !== normalizedId) {
                throw this._createPendingRemovalError('finishServerRemoval', draft.pendingRemovalProfileId);
            }
            if (draft.servers.length <= 1) {
                throw new Error('ServerListStore cannot finalize removal of the last server profile');
            }

            draft.servers = draft.servers.filter((server) => server.id !== normalizedId);
            if (draft.activeServerId === normalizedId) {
                draft.activeServerId = draft.servers[0]?.id || null;
            }
            draft.pendingRemovalProfileId = null;
            return { changed: true, value: true };
        });
    }

    /**
     * Atomically pins the server-derived E2EE profile for one authenticated
     * user under a client server profile. The first mapping is trusted on first
     * use; the same mapping is idempotent and any later substitution fails
     * before storage is mutated.
     */
    recordE2eeScope(serverId, scope) {
        return this._runPersistedMutation((draft) => {
            this.lastOperationError = null;
            this._assertNoPendingRemoval(draft, 'recordE2eeScope');
            const server = draft.servers.find((entry) => entry.id === serverId);
            if (!server) {
                throw new Error(`ServerListStore.recordE2eeScope: unknown server profile ${serverId}`);
            }
            const normalizedScope = this._normalizeE2eeScope(scope, 'recordE2eeScope scope');
            const pinnedScope = server.e2eeScopes.find((entry) =>
                entry.userId === normalizedScope.userId
            );
            if (pinnedScope) {
                if (pinnedScope.serverProfileId === normalizedScope.serverProfileId) {
                    return { changed: false, value: false };
                }
                const error = new Error(
                    `ServerListStore.recordE2eeScope: E2EE server profile changed for authenticated user ${normalizedScope.userId}`
                );
                error.code = 'E2EE_SCOPE_TOFU_CONFLICT';
                throw error;
            }
            server.e2eeScopes.push(normalizedScope);
            return { changed: true, value: true };
        });
    }


    getServers() {
        return [...this.servers].sort((a, b) => a.order - b.order);
    }

    getServer(id) {
        return this.servers.find(s => s.id === id) || null;
    }

    getActiveServer() {
        return resolveActiveServer(this.servers, this.activeServerId);
    }

    getPendingRemovalProfileId() {
        return this.pendingRemovalProfileId;
    }

    getPendingServerRemoval() {
        if (!this.pendingRemovalProfileId) {
            return null;
        }
        return this._createPendingRemovalSnapshot({
            servers: this.servers,
            activeServerId: this.activeServerId,
            pendingRemovalProfileId: this.pendingRemovalProfileId
        });
    }

    getUsableServer(id) {
        return this._runSerializedOperation(() => {
            this._assertNoPendingRemoval(this, 'getUsableServer');
            const server = this.servers.find((entry) => entry.id === id);
            return server ? cloneServerProfile(server) : null;
        });
    }

    setActiveServer(id) {
        return this._runPersistedMutation((draft) => {
            this.lastOperationError = null;
            this._assertNoPendingRemoval(draft, 'setActiveServer');
            const server = draft.servers.find((entry) => entry.id === id);
            if (!server) {
                this.lastOperationError = 'not-found';
                return { changed: false, value: false };
            }

            draft.activeServerId = id;
            server.lastUsedAt = Date.now();
            return { changed: true, value: true };
        });
    }

    updateServer(id, updates = {}) {
        return this._runPersistedMutation((draft) => {
            this.lastOperationError = null;
            this._assertNoPendingRemoval(draft, 'updateServer');
            const server = draft.servers.find((entry) => entry.id === id);
            if (!server) {
                this.lastOperationError = 'not-found';
                return { changed: false, value: null };
            }

            let nextHost = server.host;
            let nextPort = server.port;
            let nextName = server.name;

            if (typeof updates.name === 'string') {
                nextName = updates.name.trim();
            }
            if (typeof updates.host === 'string') {
                const embeddedPort = this._extractPortFromHost(updates.host);
                const normalizedHost = this._normalizeHost(updates.host);
                if (!normalizedHost) {
                    this.lastOperationError = 'invalid-host';
                    return { changed: false, value: null };
                }
                nextHost = normalizedHost;
                nextPort = this._resolvePortInput(embeddedPort, updates.port, server.port);
                if (nextPort === null) {
                    this.lastOperationError = 'invalid-port';
                    return { changed: false, value: null };
                }
            } else if (updates.port !== undefined) {
                nextPort = this._resolvePortInput(null, updates.port, server.port);
                if (nextPort === null) {
                    this.lastOperationError = 'invalid-port';
                    return { changed: false, value: null };
                }
            }

            const originChanged =
                String(nextHost || '').toLowerCase() !== String(server.host || '').toLowerCase()
                || String(nextPort || this.UNSPECIFIED_PORT) !== String(server.port || this.UNSPECIFIED_PORT);
            if (originChanged) {
                const duplicate = draft.servers.find((entry) =>
                    entry.id !== id &&
                    String(entry.host || '').toLowerCase() === String(nextHost || '').toLowerCase() &&
                    String(entry.port || this.UNSPECIFIED_PORT) === String(nextPort || this.UNSPECIFIED_PORT)
                );
                if (duplicate) {
                    this.lastOperationError = 'duplicate';
                    return { changed: false, value: null };
                }
            }

            server.host = nextHost;
            server.port = nextPort;
            server.name = nextName || nextHost;

            if (typeof updates.storedEmail === 'string') {
                server.storedEmail = this._normalizeStoredEmail(updates.storedEmail);
            }
            if (updates.iconUrl !== undefined) {
                server.iconUrl = this._normalizeOptionalUrl(updates.iconUrl, 2048);
            }
            if (updates.iconVersion !== undefined) {
                server.iconVersion = this._normalizeNonNegativeInteger(updates.iconVersion);
            }
            if (updates.iconHash !== undefined) {
                server.iconHash = this._normalizeOptionalText(updates.iconHash, 128);
            }
            if (updates.iconUpdatedAt !== undefined) {
                server.iconUpdatedAt = this._normalizeIsoDate(updates.iconUpdatedAt);
            }
            server.lastUsedAt = Date.now();
            return { changed: true, value: cloneServerProfile(server) };
        });
    }

    getLastOperationError() {
        return this.lastOperationError;
    }

    _runPersistedMutation(mutator) {
        return this._runSerializedOperation(async () => {
            const draft = this._createStateDraft();
            const outcome = mutator(draft);
            if (!outcome || typeof outcome !== 'object' || typeof outcome.changed !== 'boolean') {
                throw new Error('ServerListStore persisted mutation returned an invalid outcome');
            }
            if (!outcome.changed) {
                return outcome.value;
            }

            this._normalizeOrders(draft);
            const payload = this._toPayload(draft);
            await this._persistPayload(payload);
            this.servers = draft.servers;
            this.activeServerId = payload.activeServerId;
            this.pendingRemovalProfileId = draft.pendingRemovalProfileId;
            return outcome.value;
        });
    }

    _runSerializedOperation(operationFn) {
        const operation = this._mutationTail.then(operationFn);
        this._mutationTail = operation.catch(() => undefined);
        return operation;
    }

    _createStateDraft() {
        return {
            servers: this.servers.map(cloneServerProfile),
            activeServerId: this.activeServerId,
            pendingRemovalProfileId: this.pendingRemovalProfileId
        };
    }

    async _persistPayload(payload) {
        let cause = null;
        try {
            if (!this.electron || typeof this.electron.setPreference !== 'function') {
                throw new Error('Electron preference persistence is unavailable');
            }
            const persisted = await this.electron.setPreference(this.PREFERENCE_KEY, payload);
            if (persisted !== true) {
                throw new Error('main process did not acknowledge preference persistence');
            }
            this.lastPersistenceError = null;
            return true;
        } catch (error) {
            cause = error instanceof Error ? error : new Error(String(error));
        }

        const persistenceError = new Error(
            `ServerListStore could not persist ${this.PREFERENCE_KEY}: ${cause.message}`,
            { cause }
        );
        persistenceError.code = 'SERVER_PROFILE_PERSISTENCE_FAILED';
        this.lastOperationError = 'persist-failed';
        this.lastPersistenceError = {
            key: this.PREFERENCE_KEY,
            message: cause.message,
            at: new Date().toISOString()
        };
        console.warn(`[ServerListStore] Failed to save preference key: ${this.PREFERENCE_KEY}`, cause);
        throw persistenceError;
    }

    _assertNoPendingRemoval(state, operation) {
        if (state.pendingRemovalProfileId) {
            throw this._createPendingRemovalError(operation, state.pendingRemovalProfileId);
        }
    }

    _createPendingRemovalError(operation, pendingRemovalProfileId) {
        const error = new Error(
            `ServerListStore.${operation}: server profile removal is pending for ${pendingRemovalProfileId}`
        );
        error.code = 'SERVER_PROFILE_REMOVAL_PENDING';
        error.pendingRemovalProfileId = pendingRemovalProfileId;
        return error;
    }

    _createPendingRemovalSnapshot(state) {
        const profile = state.servers.find((server) => server.id === state.pendingRemovalProfileId);
        if (!profile) {
            throw new Error('ServerListStore pending removal profile is missing');
        }
        return {
            profile: cloneServerProfile(profile),
            scopes: this._collectUnsharedE2eeScopes(state.servers, profile.id)
        };
    }

    /**
     * E2EE scopes recorded for this profile that no OTHER profile also claims.
     * Two client profiles can reach the same server (e.g. by IP and by DNS
     * name) and then share a server-derived scope; purging a shared scope on
     * removal would destroy the surviving profile's identity.
     */
    _collectUnsharedE2eeScopes(servers, serverId) {
        const server = servers.find((entry) => entry.id === serverId);
        if (!server) {
            throw new Error(`ServerListStore pending removal references unknown server profile ${serverId}`);
        }
        const claimedByOthers = new Set();
        for (const other of servers) {
            if (other.id === serverId) continue;
            for (const scope of other.e2eeScopes) {
                claimedByOthers.add(`${scope.serverProfileId}::${scope.userId}`);
            }
        }
        return server.e2eeScopes
            .filter((scope) => !claimedByOthers.has(`${scope.serverProfileId}::${scope.userId}`))
            .map((scope) => ({ ...scope }));
    }


    _loadFromPreferencePayload(rawPayload) {
        if (!rawPayload) return false;

        let payload = rawPayload;
        if (typeof payload === 'string') {
            try {
                payload = JSON.parse(payload);
            } catch (error) {
                throw new Error(`ServerListStore failed parsing canonical multiServerProfiles: ${error.message}`);
            }
        }

        if (!payload || typeof payload !== 'object' || !Array.isArray(payload.servers)) {
            throw new Error('ServerListStore requires canonical multiServerProfiles.servers');
        }

        const normalized = payload.servers.map((server, index) => {
            const profile = this._createServer({
                ...server,
                order: Number.isFinite(Number(server?.order)) ? Number(server.order) : index
            });
            if (!profile) {
                throw new Error(`ServerListStore found invalid canonical server profile at index ${index}`);
            }
            return profile;
        });
        if (normalized.length === 0) {
            if (payload.activeServerId !== null || (payload.pendingRemovalProfileId !== null && payload.pendingRemovalProfileId !== undefined)) {
                throw new Error('ServerListStore first-run multiServerProfiles requires null activeServerId and pendingRemovalProfileId');
            }
            this.servers = [];
            this.activeServerId = null;
            this.pendingRemovalProfileId = null;
            return true;
        }
        const activeServerId = typeof payload.activeServerId === 'string' ? payload.activeServerId : '';
        if (!normalized.some((server) => server.id === activeServerId)) {
            throw new Error('ServerListStore activeServerId must match a canonical server profile');
        }
        const pendingRemovalProfileId = payload.pendingRemovalProfileId === null
            || payload.pendingRemovalProfileId === undefined
            ? null
            : (typeof payload.pendingRemovalProfileId === 'string'
                ? payload.pendingRemovalProfileId
                : '');
        if (
            pendingRemovalProfileId !== null
            && (
                !pendingRemovalProfileId
                || normalized.length <= 1
                || !normalized.some((server) => server.id === pendingRemovalProfileId)
            )
        ) {
            throw new Error('ServerListStore pendingRemovalProfileId must match a removable canonical server profile');
        }

        const state = {
            servers: normalized,
            activeServerId,
            pendingRemovalProfileId
        };
        this._dedupeServerIds(state);
        this._normalizeOrders(state);
        this.servers = state.servers;
        this.activeServerId = activeServerId;
        this.pendingRemovalProfileId = pendingRemovalProfileId;
        return true;
    }



    _resolveActiveServerId(preferredId, servers = this.servers) {
        if (preferredId && servers.some(server => server.id === preferredId)) {
            return preferredId;
        }
        return servers[0]?.id || null;
    }

    _normalizeOrders(state = this) {
        const sorted = [...state.servers].sort((a, b) => a.order - b.order);
        sorted.forEach((server, index) => {
            server.order = index;
        });
        state.servers = sorted;
    }

    _toPayload(state = {
        servers: this.servers,
        activeServerId: this.activeServerId,
        pendingRemovalProfileId: this.pendingRemovalProfileId
    }) {
        const normalizedServers = [...state.servers]
            .sort((a, b) => a.order - b.order)
            .map((server, index) => ({
                id: server.id,
                name: server.name,
                host: server.host,
                port: this._normalizePort(server.port),
                order: index,
                // Do not persist per-profile email hints to disk.
                storedEmail: '',
                iconUrl: this._normalizeOptionalUrl(server.iconUrl, 2048),
                iconVersion: this._normalizeNonNegativeInteger(server.iconVersion),
                iconHash: this._normalizeOptionalText(server.iconHash, 128),
                iconUpdatedAt: this._normalizeIsoDate(server.iconUpdatedAt),
                lastUsedAt: Number.isFinite(Number(server.lastUsedAt)) ? Number(server.lastUsedAt) : Date.now(),
                e2eeScopes: server.e2eeScopes.map((scope) => ({ ...scope }))
            }));

        const activeServerId = this._resolveActiveServerId(state.activeServerId, normalizedServers);

        return {
            version: 1,
            activeServerId,
            pendingRemovalProfileId: state.pendingRemovalProfileId,
            servers: normalizedServers,
            updatedAt: new Date().toISOString()
        };
    }

    _createServer(raw = {}) {
        const embeddedPort = this._extractPortFromHost(raw.host);
        const host = this._normalizeHost(raw.host);
        if (!host) return null;

        const id = (typeof raw.id === 'string' && raw.id) ? raw.id : this._generateId();
        const name = (typeof raw.name === 'string' && raw.name.trim()) ? raw.name.trim() : host;
        return {
            id,
            name,
            host,
            port: this._normalizePort(embeddedPort || raw.port),
            order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : 0,
            storedEmail: '',
            iconUrl: this._normalizeOptionalUrl(raw.iconUrl, 2048),
            iconVersion: this._normalizeNonNegativeInteger(raw.iconVersion),
            iconHash: this._normalizeOptionalText(raw.iconHash, 128),
            iconUpdatedAt: this._normalizeIsoDate(raw.iconUpdatedAt),
            lastUsedAt: Number.isFinite(Number(raw.lastUsedAt)) ? Number(raw.lastUsedAt) : Date.now(),
            e2eeScopes: this._normalizeE2eeScopes(raw.e2eeScopes)
        };
    }

    _normalizeE2eeScopes(value) {
        return normalizeServerProfileE2eeScopes(value, 'ServerListStore server profile');
    }

    _normalizeE2eeScope(scope, context) {
        return normalizeServerProfileE2eeScope(scope, `ServerListStore ${context}`);
    }

    _dedupeServerIds(state = this) {
        const seen = new Set();
        state.servers.forEach((server) => {
            while (seen.has(server.id)) {
                server.id = this._generateId();
            }
            seen.add(server.id);
        });
    }

    _normalizeHost(value) {
        return this._parseServerAddressInput(value)?.hostname || '';
    }

    _extractPortFromHost(value) {
        return this._parseServerAddressInput(value)?.port || null;
    }

    _parseServerAddressInput(value) {
        return this.serverOriginUtils.parseServerOriginInput(value);
    }

    _normalizeStoredEmail(value) {
        if (typeof value !== 'string') return '';
        const trimmed = value.trim().toLowerCase();
        if (!trimmed) return '';
        return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ? trimmed : '';
    }

    _normalizeOptionalText(value, maxLength = 256) {
        if (value === null || value === undefined) return null;
        const trimmed = String(value).trim();
        if (!trimmed) return null;
        return trimmed.slice(0, maxLength);
    }

    _normalizeOptionalUrl(value, maxLength = 2048) {
        if (value === null || value === undefined) return null;
        const trimmed = String(value).trim();
        if (!trimmed) return null;
        if (trimmed.length > maxLength) return null;
        if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('/')) {
            return trimmed;
        }
        return null;
    }

    _normalizeNonNegativeInteger(value) {
        if (value === null || value === undefined || value === '') return null;
        const parsed = Number(value);
        if (!Number.isFinite(parsed)) return null;
        const rounded = Math.round(parsed);
        return rounded >= 0 ? rounded : null;
    }

    _normalizeIsoDate(value) {
        if (value === null || value === undefined) return null;
        const asString = String(value).trim();
        if (!asString) return null;
        const parsed = Date.parse(asString);
        if (!Number.isFinite(parsed)) return null;
        return new Date(parsed).toISOString();
    }

    _normalizePort(value) {
        return this.serverOriginUtils.normalizePortValue(value);
    }

    _resolvePortInput(embeddedPort, explicitPort, fallbackPort) {
        const hasExplicitPort = explicitPort !== undefined
            && explicitPort !== null
            && !(typeof explicitPort === 'string' && explicitPort.trim() === '');
        const normalizedExplicitPort = this._normalizePort(explicitPort);
        if (hasExplicitPort && normalizedExplicitPort === null) {
            return null;
        }
        if (embeddedPort) {
            return this._normalizePort(embeddedPort);
        }
        return normalizedExplicitPort ?? this._normalizePort(fallbackPort);
    }

    _generateId() {
        return `srv_${Date.now().toString(36)}${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
    }
}
