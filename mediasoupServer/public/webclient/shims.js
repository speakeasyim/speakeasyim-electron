(function() {
  'use strict';

  const STORAGE_PREFIX = 'speakeasy.webclient.v1.';
  const AUTH_KEY = `${STORAGE_PREFIX}auth`;
  const SESSION_CHECK_TIMEOUT_MS = 15000;
  const SESSION_USER_ID_RE = /^[A-Za-z0-9]{32}$/;
  const PREFERENCES_KEY = `${STORAGE_PREFIX}preferences`;
  const NOTIFICATIONS_KEY = `${STORAGE_PREFIX}notifications`;
  const USER_VOLUMES_KEY = `${STORAGE_PREFIX}userVolumes`;
  const E2EE_MASTER_KEY = `${STORAGE_PREFIX}e2ee.masterKey`;
  const E2EE_SEAL_PREFIX = `${STORAGE_PREFIX}e2ee.seal.`;
  const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

  function createBridgeError(code, message) {
    const error = new Error(message);
    error.name = 'WebClientBridgeError';
    error.code = code;
    error.boundary = 'webclient-electron-shim';
    return error;
  }

  function isSessionResponseUser(user) {
    return isPlainObject(user) && typeof user.id === 'string' && SESSION_USER_ID_RE.test(user.id)
      && typeof user.name === 'string' && user.name.trim() !== '';
  }

  function isPlainObject(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
  }

  function assertExactObjectFields(value, label, expectedFields, errorCode) {
    if (!isPlainObject(value)) {
      throw createBridgeError(errorCode, `${label} must be an object`);
    }
    const actualFields = Object.keys(value).sort();
    const normalizedExpectedFields = [...expectedFields].sort();
    if (
      actualFields.length !== normalizedExpectedFields.length
      || actualFields.some((field, index) => field !== normalizedExpectedFields[index])
    ) {
      throw createBridgeError(errorCode, `${label} has unexpected fields`);
    }
    return value;
  }

  function readJson(key, fallback) {
    const raw = localStorage.getItem(key);
    if (raw === null) {
      return fallback;
    }
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed) && !Array.isArray(parsed)) {
      throw createBridgeError('ERR_WEBCLIENT_STORAGE_INVALID', `Stored ${key} payload is malformed`);
    }
    return parsed;
  }

  function writeJson(key, value) {
    localStorage.setItem(key, JSON.stringify(value));
  }

  function removeStorageKey(key) {
    localStorage.removeItem(key);
  }

  let e2eeDatabasePromise;

  function e2eeDatabase() {
    if (!e2eeDatabasePromise) {
      e2eeDatabasePromise = new Promise((resolve, reject) => {
        const request = indexedDB.open('speakeasy-webclient-e2ee-v1', 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore('seals', { keyPath: 'handle' });
          request.result.createObjectStore('wraps', { keyPath: 'scopeKey' });
          request.result.createObjectStore('retainedWraps', { keyPath: 'retainedId' });
        };
        request.onerror = () => {
          e2eeDatabasePromise = undefined;
          reject(request.error);
        };
        request.onsuccess = () => resolve(request.result);
      });
    }
    return e2eeDatabasePromise;
  }

  async function idbStrict(storeNames, work, signal) {
    const database = await e2eeDatabase();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(storeNames, 'readwrite', { durability: 'strict' });
      let result;
      let failure;
      const cancel = () => { failure = signal.reason; transaction.abort(); };
      const detach = () => signal?.removeEventListener('abort', cancel);
      transaction.oncomplete = () => { detach(); resolve(result); };
      transaction.onabort = () => { detach(); reject(failure || transaction.error); };
      if (signal?.aborted) { cancel(); return; }
      signal?.addEventListener('abort', cancel, { once: true });
      const fail = (error) => {
        failure = error;
        transaction.abort();
      };
      try {
        work(transaction, (value) => { result = value; }, fail);
      } catch (error) {
        fail(error);
      }
    });
  }

  async function insertWrappedMasterKey(lease, wrap) {
    await idbStrict(['wraps'], (transaction, done) => {
      lease.assertActive();
      const request = transaction.objectStore('wraps').add({ scopeKey: lease.scopeKey, payload: JSON.stringify(wrap) });
      request.onerror = (event) => {
        if (request.error?.name === 'ConstraintError') {
          event.preventDefault();
          done(null);
        }
      };
      request.onsuccess = () => done(true);
    }, lease.signal).then((inserted) => {
      if (!inserted) {
        throw createBridgeError('ERR_WEBCLIENT_E2EE_WRAP_EXISTS', 'An encryption key wrap already exists for this scope');
      }
    });
    lease.assertActive();
  }

  async function migrateE2eePayload(storeName, key, legacyKey, lease) {
    const legacyPayload = localStorage.getItem(legacyKey);
    const isWrap = storeName === 'wraps';
    const retainedStoreName = isWrap ? 'retainedWraps' : 'seals';
    const keyField = isWrap ? 'scopeKey' : 'handle';
    const result = await idbStrict(isWrap ? ['wraps', 'retainedWraps'] : ['seals'], (transaction, done, fail) => {
      const store = transaction.objectStore(storeName);
      const request = store.get(key);
      request.onsuccess = () => {
        try {
          lease.assertActive();
          const active = request.result;
          const retainedStore = transaction.objectStore(retainedStoreName);
          const retainedRequest = retainedStore.getAll();
          retainedRequest.onsuccess = () => {
            try {
              lease.assertActive();
              const retained = retainedRequest.result.filter((record) => isWrap
                ? record.scopeKey === key
                : record.handle.startsWith(`retained:${key}:`));
              let activePayload = active?.payload ?? null;
              if (legacyPayload !== null && activePayload === null) {
                store.add({ [keyField]: key, payload: legacyPayload });
                activePayload = legacyPayload;
              } else if (legacyPayload !== null && legacyPayload !== activePayload
                && !retained.some((record) => record.payload === legacyPayload)) {
                const retainedRecord = isWrap
                  ? { retainedId: crypto.randomUUID(), scopeKey: key, payload: legacyPayload }
                  : { handle: `retained:${key}:${crypto.randomUUID()}`, payload: legacyPayload };
                retainedStore.add(retainedRecord);
                retained.push(retainedRecord);
              }
              done({ activePayload, retained });
            } catch (error) {
              fail(error);
            }
          };
        } catch (error) {
          fail(error);
        }
      };
    }, lease.signal);
    if (legacyPayload !== null && localStorage.getItem(legacyKey) === legacyPayload) {
      localStorage.removeItem(legacyKey);
    }
    lease.assertActive();
    return result;
  }

  function currentServerProfile() {
    const host = location.hostname;
    const port = location.port || '443';
    if (!host || !/^\d+$/.test(port)) {
      throw createBridgeError('ERR_WEBCLIENT_ORIGIN_INVALID', 'Web client requires a current-origin host and port');
    }
    return Object.freeze({
      id: `web:${host}:${port}`,
      name: host,
      host,
      port,
      storedEmail: '',
      iconUrl: null,
      iconVersion: null,
      iconHash: null,
      iconUpdatedAt: null,
      lastUsedAt: Date.now(),
      order: 0
    });
  }

  function sameOriginServerUrl() {
    const profile = currentServerProfile();
    const url = new URL(location.origin);
    url.protocol = 'https:';
    url.hostname = profile.host;
    url.port = profile.port === '443' ? '' : profile.port;
    url.pathname = '/';
    url.search = '';
    url.hash = '';
    return url.origin;
  }

  function normalizeAuthScope(authScope, label) {
    if (!isPlainObject(authScope)) {
      throw createBridgeError('ERR_WEBCLIENT_AUTH_SCOPE_INVALID', `${label} requires authScope`);
    }
    const profile = currentServerProfile();
    const serverProfileId = (authScope.serverProfileId || '');
    const serverUrl = normalizeServerUrl(authScope.serverUrl, `${label}.authScope.serverUrl`);
    if (serverProfileId !== profile.id || serverUrl !== sameOriginServerUrl()) {
      throw createBridgeError('ERR_WEBCLIENT_AUTH_SCOPE_INVALID', `${label} only supports the hosted current-origin server profile`);
    }
    return { serverProfileId, serverUrl };
  }

  function normalizeServerUrl(value, label) {
    if (typeof value !== 'string' || !value.trim()) {
      throw createBridgeError('ERR_WEBCLIENT_SERVER_URL_INVALID', `${label} must be a non-empty string`);
    }
    let parsed;
    try {
      parsed = new URL(value.trim());
    } catch (error) {
      throw createBridgeError('ERR_WEBCLIENT_SERVER_URL_INVALID', `${label} must be a valid URL`);
    }
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      (parsed.pathname || '/') !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      throw createBridgeError('ERR_WEBCLIENT_SERVER_URL_INVALID', `${label} must be an origin-only http(s) URL`);
    }
    return parsed.origin;
  }

  function normalizeBaseUrlPayload(payload) {
    if (!isPlainObject(payload)) {
      throw createBridgeError('ERR_WEBCLIENT_AUTH_SCOPE_INVALID', 'auth.setBaseUrl requires an object payload');
    }
    const authScope = normalizeAuthScope(payload.authScope, 'auth.setBaseUrl');
    const serverUrl = normalizeServerUrl(payload.url, 'auth.setBaseUrl.url');
    if (serverUrl !== authScope.serverUrl) {
      throw createBridgeError('ERR_WEBCLIENT_AUTH_SCOPE_INVALID', 'auth.setBaseUrl.url must match authScope.serverUrl');
    }
    return { serverUrl, authScope };
  }

  function normalizeCredentialsPayload(payload, label) {
    if (!isPlainObject(payload)) {
      throw createBridgeError('ERR_WEBCLIENT_AUTH_PAYLOAD_INVALID', `${label} requires an object payload`);
    }
    normalizeAuthScope(payload.authScope, label);
    const email = String(payload.email || '').trim();
    const password = String(payload.password || '');
    if (!email || !password) {
      throw createBridgeError('ERR_WEBCLIENT_AUTH_PAYLOAD_INVALID', `${label} requires email and password`);
    }
    return payload;
  }

  function normalizeAuthUser(user, label) {
    if (!isPlainObject(user)) {
      throw createBridgeError('ERR_WEBCLIENT_AUTH_RESPONSE_INVALID', `${label} response is missing user`);
    }
    const id = (user.id || '');
    const name = String(user.name || '').trim();
    if (!id || !name) {
      throw createBridgeError('ERR_WEBCLIENT_AUTH_RESPONSE_INVALID', `${label} response user requires id and name`);
    }
    return {
      id,
      email: typeof user.email === 'string' ? user.email : null,
      name,
      displayName: typeof user.displayName === 'string' ? user.displayName : null,
      avatarUrl: typeof user.avatarUrl === 'string' ? user.avatarUrl : null,
      avatarVersion: user.avatarVersion ?? null,
      avatarHash: typeof user.avatarHash === 'string' ? user.avatarHash : null,
      avatarMimeType: typeof user.avatarMimeType === 'string' ? user.avatarMimeType : null,
      avatarFileSize: user.avatarFileSize ?? null,
      avatarUpdatedAt: user.avatarUpdatedAt ?? null
    };
  }

  function normalizeAuthResult(data, label) {
    if (!isPlainObject(data)) {
      throw createBridgeError('ERR_WEBCLIENT_AUTH_RESPONSE_INVALID', `${label} response must be an object`);
    }
    const token = typeof data.token === 'string' ? data.token.trim() : '';
    if (!token) {
      throw createBridgeError('ERR_WEBCLIENT_AUTH_RESPONSE_INVALID', `${label} response is missing Better Auth bearer token`);
    }
    return {
      token,
      user: normalizeAuthUser(data.user, label)
    };
  }

  function normalizeInactiveAuthResult(data, label) {
    if (!isPlainObject(data) || data.code !== 'ACCOUNT_INACTIVE') {
      return null;
    }
    const status = typeof data.status === 'string' ? data.status : 'UNKNOWN';
    const message = typeof data.message === 'string' && data.message.trim()
      ? data.message.trim()
      : 'Your account is not active.';
    return {
      success: false,
      code: data.code,
      status,
      message,
      token: null,
      user: isPlainObject(data.user) ? normalizeAuthUser(data.user, label) : null
    };
  }

  function normalizeTwoFactorRequiredResult(data) {
    if (!isPlainObject(data) || data.twoFactorRedirect !== true) {
      return null;
    }
    return {
      success: false,
      twoFactorRequired: true,
      twoFactorMethods: Array.isArray(data.twoFactorMethods) ? data.twoFactorMethods : []
    };
  }

  function setRuntimeAuthState(token, user) {
    window.bearerToken = token || null;
    window.currentAuthToken = token || null;
    window.currentAuthenticatedUser = user || null;
  }

  function readAuthState() {
    const stored = readJson(AUTH_KEY, null);
    if (!stored) {
      return { token: null, user: null };
    }
    const token = typeof stored.token === 'string' && stored.token.trim() ? stored.token.trim() : null;
    const user = isPlainObject(stored.user) ? stored.user : null;
    return { token, user };
  }

  function readAuthPersistenceStatus(payload) {
    assertExactObjectFields(payload, 'auth.persistence', ['authScope'], 'ERR_WEBCLIENT_AUTH_PAYLOAD_INVALID');
    const authScope = normalizeAuthScope(payload.authScope, 'auth.persistence');
    const { token, user } = readAuthState();
    return { authScope, status: token && user ? 'saved' : 'retired', code: null };
  }

  function writeAuthState(token, user) {
    const previousUserId = String(readAuthState().user?.id || '');
    const nextUserId = String(user?.id || '');
    if (!token || !user || previousUserId !== nextUserId) {
      invalidateE2eeLifecycle();
    }
    if (!token || !user) {
      removeStorageKey(AUTH_KEY);
      setRuntimeAuthState(null, null);
      return;
    }
    writeJson(AUTH_KEY, { token, user });
    setRuntimeAuthState(token, user);
  }

  async function parseJsonResponse(response, label) {
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      if (isPlainObject(data) && data.code === 'ACCOUNT_INACTIVE') {
        return data;
      }
      const message = isPlainObject(data) && typeof data.message === 'string'
        ? data.message
        : `${label} failed with HTTP ${response.status}`;
      throw createBridgeError('ERR_WEBCLIENT_AUTH_REQUEST_FAILED', message);
    }
    return data;
  }

  async function authFetch(path, init = {}) {
    const url = new URL(path, sameOriginServerUrl()).href;
    return await fetch(url, {
      ...init,
      credentials: 'include',
      headers: {
        ...(init.headers || {})
      }
    });
  }

  function normalizePreferencesPayload(value) {
    if (!isPlainObject(value)) {
      throw createBridgeError('ERR_WEBCLIENT_PREFERENCES_INVALID', 'Preferences payload must be an object');
    }
    return { ...value };
  }

  function currentOriginMultiServerProfiles() {
    const profile = currentServerProfile();
    return {
      version: 1,
      activeServerId: profile.id,
      servers: [profile],
      updatedAt: new Date().toISOString()
    };
  }

  function readPreferences() {
    return {
      echoCancellation: 'true',
      noiseSuppression: 'true',
      autoGainControl: 'true',
      audioSampleRate: '48000',
      ...(readJson(PREFERENCES_KEY, {})),
      multiServerProfiles: currentOriginMultiServerProfiles()
    };
  }

  function normalizeNotificationRows(value) {
    if (!Array.isArray(value)) {
      throw createBridgeError('ERR_WEBCLIENT_NOTIFICATION_PREFS_INVALID', 'Notification preferences rows must be an array');
    }
    return value.map((row, index) => {
      if (!isPlainObject(row)) {
        throw createBridgeError('ERR_WEBCLIENT_NOTIFICATION_PREFS_INVALID', `Notification preference row ${index} must be an object`);
      }
      const normalized = {
        serverProfileId: String(row.serverProfileId || ''),
        roomId: String(row.roomId || ''),
        eventName: String(row.eventName || ''),
        enabled: row.enabled === true,
        volume: Number.isFinite(Number(row.volume)) ? Number(row.volume) : 1
      };
      if (!normalized.serverProfileId || !normalized.roomId || !normalized.eventName) {
        throw createBridgeError('ERR_WEBCLIENT_NOTIFICATION_PREFS_INVALID', `Notification preference row ${index} is incomplete`);
      }
      return normalized;
    });
  }

  function readNotificationRows() {
    return normalizeNotificationRows(readJson(NOTIFICATIONS_KEY, []));
  }

  function writeNotificationRows(rows) {
    writeJson(NOTIFICATIONS_KEY, normalizeNotificationRows(rows));
  }

  function normalizeUserVolumeRows(value) {
    if (!Array.isArray(value)) {
      return [];
    }
    return value.map((row) => ({
      serverProfileId: String(row.serverProfileId || ''),
      userId: String(row.userId || ''),
      scopedUserId: String(row.scopedUserId || ''),
      volumeLevel: Number.isFinite(Number(row.volumeLevel)) ? Number(row.volumeLevel) : 1,
      isMuted: row.isMuted === true
    })).filter((row) => (
      row.serverProfileId
      && row.userId
      && row.scopedUserId === JSON.stringify([row.serverProfileId, row.userId])
    ));
  }

  function readUserVolumeRows() {
    return normalizeUserVolumeRows(readJson(USER_VOLUMES_KEY, []));
  }

  function writeUserVolumeRows(rows) {
    writeJson(USER_VOLUMES_KEY, normalizeUserVolumeRows(rows));
  }

  function bytesToBase64Url(bytes) {
    let binary = '';
    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function base64UrlToBytes(value, label) {
    if (typeof value !== 'string' || !BASE64URL_RE.test(value)) {
      throw createBridgeError('ERR_WEBCLIENT_E2EE_SEAL_INVALID', `${label} must be unpadded base64url`);
    }
    const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }

  function randomBase64Url(byteLength) {
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    return bytesToBase64Url(bytes);
  }

  const E2EE_WRAP_KEY = `${STORAGE_PREFIX}e2ee.wrap`;
  const E2EE_WRAP_PREFIX = `${STORAGE_PREFIX}e2ee.wrap.`;
  const E2EE_WRAP_SCHEMA_VERSION = 2;
  const E2EE_WRAP_METHOD_WEBAUTHN = 'webauthn-prf';
  const E2EE_WRAP_METHOD_PASSWORD = 'password-argon2id';
  const E2EE_WRAP_SECRET_SOURCE_ACCOUNT = 'account-password';
  const E2EE_WRAP_SECRET_SOURCE_PASSPHRASE = 'passphrase';
  const E2EE_WRAP_HKDF_INFO = 'speakeasy-webclient-e2ee-master-key-wrap-v1';
  const E2EE_WASM_GLUE_URL = '/client-js/e2ee/wasm/speakeasy_e2ee_mls.js';
  const E2EE_WASM_BINARY_URL = '/client-js/e2ee/wasm/speakeasy_e2ee_mls_bg.wasm';
  const E2EE_PASSPHRASE_MIN_LENGTH = 8;

  let escrowWasmPromise = null;
  const e2eeLifecycle = {
    generation: 0,
    activeScopeKey: null,
    cacheRecord: null,
    boundPasswordRecord: null,
    pendingTwoFactorPasswordRecord: null,
    activeCeremony: null
  };

  function invalidateE2eeLifecycle() {
    e2eeLifecycle.generation += 1;
    e2eeLifecycle.activeScopeKey = null;
    e2eeLifecycle.cacheRecord = null;
    e2eeLifecycle.boundPasswordRecord = null;
    e2eeLifecycle.pendingTwoFactorPasswordRecord = null;
    const ceremony = e2eeLifecycle.activeCeremony;
    e2eeLifecycle.activeCeremony = null;
    ceremony?.cancel();
    discardLegacyPlaintextMasterKey();
  }

  function bindAccountPassword(userId, password) {
    e2eeLifecycle.boundPasswordRecord = {
      userId: String(userId),
      password: String(password)
    };
  }

  function setPendingTwoFactorPassword(identity, password) {
    e2eeLifecycle.pendingTwoFactorPasswordRecord = {
      identity: String(identity).trim().toLowerCase(),
      password: String(password)
    };
  }

  function scopeStorageKey(scopeKey) {
    return `${E2EE_WRAP_PREFIX}${scopeKey}`;
  }

  function discardLegacyPlaintextMasterKey() {
      localStorage.removeItem(E2EE_MASTER_KEY);
    localStorage.removeItem(E2EE_WRAP_KEY);
  }

  function beginE2eeOperation(payload, label, expectedFields, signal) {
    const scope = requireE2eeStorageKeyScope(payload, label, expectedFields);
    const authState = readAuthState();
    const authToken = String(authState.token || '');
    const authUserId = String(authState.user?.id || '');
    if (!authToken || !authUserId || authUserId !== scope.userId) {
      throw createBridgeError('ERR_WEBCLIENT_E2EE_SCOPE_INVALID', `${label} requires the currently authenticated user`);
    }
    const scopeKey = JSON.stringify([scope.serverProfileId, scope.userId]);
    if (e2eeLifecycle.activeScopeKey !== scopeKey) {
      e2eeLifecycle.generation += 1;
      e2eeLifecycle.cacheRecord = null;
      const ceremony = e2eeLifecycle.activeCeremony;
      e2eeLifecycle.activeCeremony = null;
      ceremony?.cancel();
      e2eeLifecycle.activeScopeKey = scopeKey;
    }
    const generation = e2eeLifecycle.generation;
    const pending = new Set();
    signal?.throwIfAborted();
    const cancel = () => {
      if (e2eeLifecycle.activeScopeKey !== scopeKey || e2eeLifecycle.generation !== generation) return;
      e2eeLifecycle.generation += 1;
      e2eeLifecycle.cacheRecord = null;
      const ceremony = e2eeLifecycle.activeCeremony;
      e2eeLifecycle.activeCeremony = null;
      ceremony?.cancel(signal.reason);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    return Object.freeze({
      signal,
      async run(work) {
        const operation = work();
        pending.add(operation);
        try { return await operation; }
        finally { pending.delete(operation); }
      },
      async settle() {
        const results = await Promise.allSettled([...pending]);
        for (const result of results) {
          if (result.status === 'rejected' && result.reason !== signal?.reason) throw result.reason;
        }
      },
      dispose() { signal?.removeEventListener('abort', cancel); },
      scope,
      scopeKey,
      generation,
      assertActive() {
        signal?.throwIfAborted();
        const currentAuthState = readAuthState();
        const currentToken = String(currentAuthState.token || '');
        const currentUserId = String(currentAuthState.user?.id || '');
        if (
          !currentToken
          || currentUserId !== scope.userId
          || e2eeLifecycle.activeScopeKey !== scopeKey
          || e2eeLifecycle.generation !== generation
        ) {
          throw createBridgeError('ERR_WEBCLIENT_E2EE_SCOPE_INVALID', `${label} authentication scope changed`);
        }
      }
    });
  }

  function registerE2eeCeremony(lease, backdrop, reject, onCancel = () => {}) {
    let settled = false;
    const record = {
      scopeKey: lease.scopeKey,
      generation: lease.generation,
      cancel(reason) {
        if (settled) {
          return;
        }
        settled = true;
        onCancel();
        backdrop.remove();
        reject(reason ?? createBridgeError('ERR_WEBCLIENT_E2EE_UNAVAILABLE', 'E2EE key ceremony was cancelled because authentication changed'));
      }
    };
    e2eeLifecycle.activeCeremony = record;
    const assertActive = () => {
      lease.assertActive();
      if (settled || e2eeLifecycle.activeCeremony !== record) {
        throw createBridgeError('ERR_WEBCLIENT_E2EE_SCOPE_INVALID', 'E2EE key ceremony is no longer active');
      }
    };
    return {
      assertActive,
      finish(callback) {
        assertActive();
        settled = true;
        e2eeLifecycle.activeCeremony = null;
        backdrop.remove();
        callback();
      },
      cancel(error) {
        if (settled) {
          return;
        }
        settled = true;
        onCancel();
        if (e2eeLifecycle.activeCeremony === record) {
          e2eeLifecycle.activeCeremony = null;
        }
        backdrop.remove();
        reject(error);
      }
    };
  }

  window.addEventListener('storage', (event) => {
    if (event.key !== AUTH_KEY) {
      return;
    }
    const readUserId = (serialized) => {
      if (!serialized) {
        return '';
      }
      try {
        return String(JSON.parse(serialized)?.user?.id || '');
      } catch {
        return '';
      }
    };
    if (readUserId(event.oldValue) !== readUserId(event.newValue)) {
      invalidateE2eeLifecycle();
      const { token, user } = readAuthState();
      setRuntimeAuthState(token, user);
    }
  });

  async function escrowWasm() {
    if (!escrowWasmPromise) {
      escrowWasmPromise = (async () => {
        const module = await import(E2EE_WASM_GLUE_URL);
        await module.default({ module_or_path: new URL(E2EE_WASM_BINARY_URL, location.origin) });
        return module;
      })().catch((error) => {
        // A failed load must not poison later attempts ("Try again" has to be able to succeed).
        escrowWasmPromise = null;
        throw error;
      });
    }
    return escrowWasmPromise;
  }

  async function sealPasswordEnvelope(secret, masterKeyBytes) {
    const wasm = await escrowWasm();
    const sealed = wasm.sealWebclientMasterKey({
      secret,
      masterKeyB64: bytesToBase64Url(masterKeyBytes)
    });
    return sealed.sealedMasterKey;
  }

  async function openPasswordEnvelope(secret, wrap) {
    const wasm = await escrowWasm();
    const opened = wasm.openWebclientMasterKey({ secret, sealedMasterKey: wrap.envelope });
    return base64UrlToBytes(opened.masterKeyB64, 'unwrapped E2EE master key');
  }

  function isWrongWrapSecretError(error) {
    return Boolean(error) && error.code === 'webclient_master_key_open_failed';
  }

  async function webauthnWrapKey(prfSecret, hkdfSaltBytes) {
    const hkdfKey = await crypto.subtle.importKey('raw', prfSecret, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: hkdfSaltBytes,
        info: new TextEncoder().encode(E2EE_WRAP_HKDF_INFO)
      },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  function enrollmentUserName() {
    try {
      const { user } = readAuthState();
      return (user && typeof user.email === 'string' && user.email) || 'webclient';
    } catch (error) {
      return 'webclient';
    }
  }

  function buildE2eeModal(id, titleText) {
    const backdrop = document.createElement('div');
    backdrop.id = id;
    backdrop.setAttribute('role', 'dialog');
    backdrop.style.cssText = [
      'position:fixed',
      'inset:0',
      'z-index:10001',
      'background:rgba(12,12,16,0.72)',
      'display:flex',
      'align-items:center',
      'justify-content:center'
    ].join(';');
    const panel = document.createElement('div');
    panel.style.cssText = [
      'max-width:440px',
      'width:calc(100% - 48px)',
      'background:#2b2b33',
      'color:#f0f0f4',
      'border:1px solid #6c6c80',
      'border-radius:8px',
      'padding:18px 20px',
      'font-size:13px',
      'line-height:1.5',
      'box-shadow:0 4px 16px rgba(0,0,0,0.4)'
    ].join(';');
    const title = document.createElement('div');
    title.textContent = titleText;
    title.style.cssText = 'font-size:15px;font-weight:600;margin-bottom:10px';
    panel.appendChild(title);
    backdrop.appendChild(panel);
    document.body.appendChild(backdrop);
    return { backdrop, panel };
  }

  function e2eeModalButton(labelText, primary) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = labelText;
    button.style.cssText = [
      'flex:none',
      `background:${primary ? '#4a6cd4' : '#4a4a5a'}`,
      'color:#fff',
      'border:0',
      'border-radius:6px',
      'padding:6px 12px',
      'cursor:pointer',
      'font-size:13px'
    ].join(';');
    return button;
  }

  function e2eeModalInput(type, placeholder) {
    const input = document.createElement('input');
    input.type = type;
    input.placeholder = placeholder;
    input.autocomplete = 'off';
    input.style.cssText = [
      'display:block',
      'width:100%',
      'box-sizing:border-box',
      'margin:6px 0',
      'background:#1e1e26',
      'color:#f0f0f4',
      'border:1px solid #6c6c80',
      'border-radius:6px',
      'padding:7px 10px',
      'font-size:13px'
    ].join(';');
    return input;
  }

  function e2eeModalText(content) {
    const text = document.createElement('div');
    text.textContent = content;
    text.style.cssText = 'margin-bottom:10px;color:#c9c9d4';
    return text;
  }

  function e2eeModalError() {
    const line = document.createElement('div');
    line.style.cssText = 'min-height:18px;margin:8px 0;color:#ff8f8f';
    return line;
  }

  async function enrollWrappedMasterKey(lease) {
    if (typeof document === 'undefined' || !document.body) {
      throw createBridgeError('ERR_WEBCLIENT_E2EE_UNAVAILABLE', 'Browser E2EE key enrollment requires a visible page');
    }
    const masterKeyBytes = new Uint8Array(32);
    crypto.getRandomValues(masterKeyBytes);
    await new Promise((resolve, reject) => {
      const { backdrop, panel } = buildE2eeModal('webclientE2eeWrapEnrollModal', 'Protect your encryption keys');
      const secretInputs = [];
      const clearEnrollmentSecrets = () => {
        masterKeyBytes.fill(0);
        secretInputs.forEach((input) => {
          input.value = '';
        });
      };
      const ceremony = registerE2eeCeremony(lease, backdrop, reject, clearEnrollmentSecrets);
      const finish = () => ceremony.finish(resolve);
      const abandon = () => {
        ceremony.cancel(createBridgeError('ERR_WEBCLIENT_E2EE_UNAVAILABLE', 'E2EE key protection setup was not completed'));
      };
      panel.appendChild(e2eeModalText('Your encrypted-messaging keys are stored in this browser. Choose how to protect them at rest — this is required to use encrypted chat here.'));
      const errorLine = e2eeModalError();
      const supportsWebauthn = typeof window.PublicKeyCredential !== 'undefined' && Boolean(navigator.credentials?.create);
      if (supportsWebauthn) {
        const passkeyButton = e2eeModalButton('Use a passkey (recommended)', true);
        passkeyButton.style.marginBottom = '12px';
        passkeyButton.addEventListener('click', () => lease.run(async () => {
          errorLine.textContent = '';
          try {
            const created = await navigator.credentials.create({
              signal: lease.signal,
              publicKey: {
                challenge: crypto.getRandomValues(new Uint8Array(32)),
                rp: { name: 'Speakeasy IM', id: location.hostname },
                user: {
                  id: crypto.getRandomValues(new Uint8Array(32)),
                  name: enrollmentUserName(),
                  displayName: enrollmentUserName()
                },
                pubKeyCredParams: [
                  { type: 'public-key', alg: -7 },
                  { type: 'public-key', alg: -257 }
                ],
                authenticatorSelection: { userVerification: 'required' },
                extensions: { prf: {} }
              }
            });
            ceremony.assertActive();
            if (created?.getClientExtensionResults?.().prf?.enabled !== true) {
              errorLine.textContent = 'This passkey does not support key derivation (PRF). Use password protection instead.';
              return;
            }
            const prfSalt = crypto.getRandomValues(new Uint8Array(32));
            const assertion = await navigator.credentials.get({
              signal: lease.signal,
              publicKey: {
                challenge: crypto.getRandomValues(new Uint8Array(32)),
                allowCredentials: [{ id: created.rawId, type: 'public-key' }],
                userVerification: 'required',
                extensions: { prf: { eval: { first: prfSalt } } }
              }
            });
            ceremony.assertActive();
            const prfSecret = assertion?.getClientExtensionResults?.().prf?.results?.first;
            if (!prfSecret) {
              errorLine.textContent = 'The passkey did not return key material. Use password protection instead.';
              return;
            }
            const hkdfSalt = crypto.getRandomValues(new Uint8Array(32));
            const wrapKey = await webauthnWrapKey(prfSecret, hkdfSalt);
            ceremony.assertActive();
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrapKey, masterKeyBytes));
            ceremony.assertActive();
            await insertWrappedMasterKey(lease, {
              schemaVersion: E2EE_WRAP_SCHEMA_VERSION,
              serverProfileId: lease.scope.serverProfileId,
              userId: lease.scope.userId,
              method: E2EE_WRAP_METHOD_WEBAUTHN,
              credentialIdB64: bytesToBase64Url(new Uint8Array(created.rawId)),
              prfSaltB64: bytesToBase64Url(prfSalt),
              hkdfSaltB64: bytesToBase64Url(hkdfSalt),
              envelope: {
                ivB64: bytesToBase64Url(iv),
                ciphertextB64: bytesToBase64Url(ciphertext)
              }
            });
            finish();
          } catch (error) {
          if (lease.signal?.aborted && error === lease.signal.reason) return;
            if (error?.code === 'ERR_WEBCLIENT_E2EE_WRAP_EXISTS') {
              ceremony.cancel(error);
              return;
            }
            if (error?.code === 'ERR_WEBCLIENT_E2EE_SCOPE_INVALID') {
              return;
            }
            errorLine.textContent = 'Passkey setup was not completed. Try again or use password protection.';
          }
        }));
        panel.appendChild(passkeyButton);
      }
      panel.appendChild(e2eeModalText('Password protection derives the wrapping key from a secret you choose:'));
      const sourceAccountLabel = document.createElement('label');
      sourceAccountLabel.style.cssText = 'display:block;margin:4px 0;cursor:pointer';
      const sourceAccountRadio = document.createElement('input');
      sourceAccountRadio.type = 'radio';
      sourceAccountRadio.name = 'webclientE2eeWrapSecretSource';
      sourceAccountRadio.style.marginRight = '8px';
      sourceAccountLabel.appendChild(sourceAccountRadio);
      sourceAccountLabel.appendChild(document.createTextNode('Use my account password'));
      const sourcePassphraseLabel = document.createElement('label');
      sourcePassphraseLabel.style.cssText = 'display:block;margin:4px 0;cursor:pointer';
      const sourcePassphraseRadio = document.createElement('input');
      sourcePassphraseRadio.type = 'radio';
      sourcePassphraseRadio.name = 'webclientE2eeWrapSecretSource';
      sourcePassphraseRadio.style.marginRight = '8px';
      sourcePassphraseLabel.appendChild(sourcePassphraseRadio);
      sourcePassphraseLabel.appendChild(document.createTextNode('Use a separate passphrase'));
      const boundPassword = e2eeLifecycle.boundPasswordRecord?.userId === lease.scope.userId
        ? e2eeLifecycle.boundPasswordRecord.password
        : null;
      if (boundPassword) {
        sourceAccountRadio.checked = true;
      } else {
        sourcePassphraseRadio.checked = true;
      }
      const accountHint = e2eeModalText('Unlocking always uses the password as it was when set here; changing your account password later does not update this until you re-enroll.');
      accountHint.style.cssText = 'margin:4px 0 8px 24px;font-size:12px;color:#a5a5b4';
      const accountInput = e2eeModalInput('password', 'Account password');
      accountInput.autocomplete = 'current-password';
      if (boundPassword) {
        accountInput.value = boundPassword;
      }
      const passphraseInput = e2eeModalInput('password', `Passphrase (minimum ${E2EE_PASSPHRASE_MIN_LENGTH} characters)`);
      passphraseInput.autocomplete = 'new-password';
      const passphraseConfirmInput = e2eeModalInput('password', 'Confirm passphrase');
      secretInputs.push(accountInput, passphraseInput, passphraseConfirmInput);
      passphraseConfirmInput.autocomplete = 'new-password';
      const syncSourceVisibility = () => {
        const usingAccount = sourceAccountRadio.checked;
        accountHint.style.display = usingAccount ? '' : 'none';
        accountInput.style.display = usingAccount ? '' : 'none';
        passphraseInput.style.display = usingAccount ? 'none' : '';
        passphraseConfirmInput.style.display = usingAccount ? 'none' : '';
      };
      sourceAccountRadio.addEventListener('change', syncSourceVisibility);
      sourcePassphraseRadio.addEventListener('change', syncSourceVisibility);
      panel.appendChild(sourceAccountLabel);
      panel.appendChild(accountHint);
      panel.appendChild(accountInput);
      panel.appendChild(sourcePassphraseLabel);
      panel.appendChild(passphraseInput);
      panel.appendChild(passphraseConfirmInput);
      syncSourceVisibility();
      panel.appendChild(errorLine);
      const actionRow = document.createElement('div');
      actionRow.style.cssText = 'display:flex;gap:10px;justify-content:flex-end;margin-top:6px';
      const cancelButton = e2eeModalButton('Not now', false);
      cancelButton.addEventListener('click', abandon);
      const confirmButton = e2eeModalButton('Set up password protection', true);
      confirmButton.addEventListener('click', () => lease.run(async () => {
        errorLine.textContent = '';
        let secretSource = null;
        let secret = null;
        if (sourceAccountRadio.checked) {
          secretSource = E2EE_WRAP_SECRET_SOURCE_ACCOUNT;
          secret = accountInput.value;
          if (!secret) {
            errorLine.textContent = 'Enter your account password.';
            return;
          }
        } else {
          secretSource = E2EE_WRAP_SECRET_SOURCE_PASSPHRASE;
          secret = passphraseInput.value;
          if (secret.length < E2EE_PASSPHRASE_MIN_LENGTH) {
            errorLine.textContent = `The passphrase must be at least ${E2EE_PASSPHRASE_MIN_LENGTH} characters.`;
            return;
          }
          if (secret !== passphraseConfirmInput.value) {
            errorLine.textContent = 'The passphrases do not match.';
            return;
          }
        }
        confirmButton.disabled = true;
        try {
          const envelope = await sealPasswordEnvelope(secret, masterKeyBytes);
          ceremony.assertActive();
          await insertWrappedMasterKey(lease, {
            schemaVersion: E2EE_WRAP_SCHEMA_VERSION,
            serverProfileId: lease.scope.serverProfileId,
            userId: lease.scope.userId,
            method: E2EE_WRAP_METHOD_PASSWORD,
            secretSource,
            envelope
          });
          secretInputs.forEach((input) => {
            input.value = '';
          });
          finish();
        } catch (error) {
          if (lease.signal?.aborted && error === lease.signal.reason) return;
          if (error?.code === 'ERR_WEBCLIENT_E2EE_WRAP_EXISTS') {
            ceremony.cancel(error);
            return;
          }
          if (error?.code === 'ERR_WEBCLIENT_E2EE_SCOPE_INVALID') {
            return;
          }
          confirmButton.disabled = false;
          errorLine.textContent = 'Password protection setup failed. Try again.';
          console.error('[WebClient] E2EE master-key password wrap setup failed', error);
        }
      }));
      actionRow.appendChild(cancelButton);
      actionRow.appendChild(confirmButton);
      panel.appendChild(actionRow);
    });
    return masterKeyBytes;
  }

  async function unlockWebauthnWrappedMasterKey(lease, wrap, canTryAnother) {
    const credentialId = base64UrlToBytes(wrap.credentialIdB64, 'E2EE wrap credentialIdB64');
    const prfSalt = base64UrlToBytes(wrap.prfSaltB64, 'E2EE wrap prfSaltB64');
    const hkdfSalt = base64UrlToBytes(wrap.hkdfSaltB64, 'E2EE wrap hkdfSaltB64');
    const iv = base64UrlToBytes(wrap.envelope?.ivB64, 'E2EE wrap envelope.ivB64');
    const ciphertext = base64UrlToBytes(wrap.envelope?.ciphertextB64, 'E2EE wrap envelope.ciphertextB64');
    let prfSecret = null;
    try {
      const assertion = await navigator.credentials.get({
        signal: lease.signal,
        publicKey: {
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          allowCredentials: [{ id: credentialId, type: 'public-key' }],
          userVerification: 'required',
          extensions: { prf: { eval: { first: prfSalt } } }
        }
      });
      lease.assertActive();
      prfSecret = assertion?.getClientExtensionResults?.().prf?.results?.first || null;
    } catch (error) {
      lease.assertActive();
      if (error?.name !== 'NotAllowedError') throw error;
      prfSecret = null;
    }
    if (!prfSecret) {
      if (canTryAnother) {
        await promptNextSavedKey(lease);
        return null;
      }
      throw createBridgeError('ERR_WEBCLIENT_E2EE_UNAVAILABLE', 'Passkey unlock of the E2EE key wrap was not completed');
    }
    const wrapKey = await webauthnWrapKey(prfSecret, hkdfSalt);
    lease.assertActive();
    try {
      const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, wrapKey, ciphertext);
      const masterKeyBytes = new Uint8Array(plaintext);
      try {
        lease.assertActive();
        return masterKeyBytes;
      } catch (error) {
        masterKeyBytes.fill(0);
        throw error;
      }
    } catch (error) {
      lease.assertActive();
      if (error?.code === 'ERR_WEBCLIENT_E2EE_SCOPE_INVALID') {
        throw error;
      }
      throw createBridgeError('ERR_WEBCLIENT_E2EE_SEAL_INVALID', 'E2EE_SEALED_STORAGE_KEY_UNREADABLE: wrapped E2EE master key cannot be read with this passkey');
    }
  }

  async function promptNextSavedKey(lease) {
    if (typeof document === 'undefined' || !document.body) {
      throw createBridgeError('ERR_WEBCLIENT_E2EE_UNAVAILABLE', 'Browser E2EE key selection requires a visible page');
    }
    await new Promise((resolve, reject) => {
      const { backdrop, panel } = buildE2eeModal('webclientE2eeSavedKeyModal', 'Unlock encrypted messaging');
      const ceremony = registerE2eeCeremony(lease, backdrop, reject);
      panel.appendChild(e2eeModalText('This passkey could not unlock your encrypted messaging keys. Another saved key is available in this browser.'));
      const cancelButton = e2eeModalButton('Cancel', false);
      cancelButton.addEventListener('click', () => {
        ceremony.cancel(createBridgeError('ERR_WEBCLIENT_E2EE_UNAVAILABLE', 'E2EE key unlock was cancelled'));
      });
      const nextButton = e2eeModalButton('Try another saved key', true);
      nextButton.addEventListener('click', () => ceremony.finish(resolve));
      panel.appendChild(cancelButton);
      panel.appendChild(nextButton);
    });
  }

  async function promptPasswordUnlock(lease, wrap, canTryAnother) {
    if (typeof document === 'undefined' || !document.body) {
      throw createBridgeError('ERR_WEBCLIENT_E2EE_UNAVAILABLE', 'Browser E2EE key unlock requires a visible page');
    }
    const usingAccountPassword = wrap.secretSource === E2EE_WRAP_SECRET_SOURCE_ACCOUNT;
    return new Promise((resolve, reject) => {
      const { backdrop, panel } = buildE2eeModal('webclientE2eeUnlockModal', 'Unlock encrypted messaging');
      let secretInput = null;
      const ceremony = registerE2eeCeremony(lease, backdrop, reject, () => {
        if (secretInput) {
          secretInput.value = '';
        }
      });
      panel.appendChild(e2eeModalText(usingAccountPassword
        ? 'Enter your account password to unlock your encrypted-messaging keys in this browser.'
        : 'Enter your encryption passphrase to unlock your encrypted-messaging keys in this browser.'));
      secretInput = e2eeModalInput('password', usingAccountPassword ? 'Account password' : 'Encryption passphrase');
      secretInput.autocomplete = 'current-password';
      panel.appendChild(secretInput);
      const errorLine = e2eeModalError();
      panel.appendChild(errorLine);
      const actionRow = document.createElement('div');
      actionRow.style.cssText = 'display:flex;gap:10px;justify-content:flex-end;margin-top:6px';
      const cancelButton = e2eeModalButton('Cancel', false);
      cancelButton.addEventListener('click', () => {
        ceremony.cancel(createBridgeError('ERR_WEBCLIENT_E2EE_UNAVAILABLE', 'E2EE key unlock was cancelled'));
      });
      const unlockButton = e2eeModalButton('Unlock', true);
      const attemptUnlock = () => lease.run(async () => {
        ceremony.assertActive();
        errorLine.textContent = '';
        if (!secretInput.value) {
          errorLine.textContent = usingAccountPassword ? 'Enter your account password.' : 'Enter your encryption passphrase.';
          return;
        }
        unlockButton.disabled = true;
        try {
          const masterKeyBytes = await openPasswordEnvelope(secretInput.value, wrap);
          try {
            ceremony.assertActive();
          } catch (error) {
            masterKeyBytes.fill(0);
            throw error;
          }
          secretInput.value = '';
          ceremony.finish(() => resolve(masterKeyBytes));
        } catch (error) {
          if (lease.signal?.aborted && error === lease.signal.reason) return;
          if (error?.code === 'ERR_WEBCLIENT_E2EE_SCOPE_INVALID') {
            ceremony.cancel(error);
            return;
          }
          unlockButton.disabled = false;
          if (isWrongWrapSecretError(error)) {
            errorLine.textContent = usingAccountPassword ? 'That account password is incorrect.' : 'That passphrase is incorrect.';
            return;
          }
          ceremony.cancel(error);
        }
      });
      unlockButton.addEventListener('click', attemptUnlock);
      secretInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          attemptUnlock();
        }
      });
      if (canTryAnother) {
        const nextButton = e2eeModalButton('Try another saved key', false);
        nextButton.addEventListener('click', () => {
          ceremony.assertActive();
          secretInput.value = '';
          ceremony.finish(() => resolve(null));
        });
        actionRow.appendChild(nextButton);
      }
      actionRow.appendChild(cancelButton);
      actionRow.appendChild(unlockButton);
      panel.appendChild(actionRow);
      secretInput.focus();
    });
  }

  async function unlockWrappedMasterKey(lease, wrap, canTryAnother) {
    if (wrap.method === E2EE_WRAP_METHOD_WEBAUTHN) {
      return unlockWebauthnWrappedMasterKey(lease, wrap, canTryAnother);
    }
    if (wrap.method === E2EE_WRAP_METHOD_PASSWORD) {
      const boundPassword = e2eeLifecycle.boundPasswordRecord?.userId === lease.scope.userId
        ? e2eeLifecycle.boundPasswordRecord.password
        : null;
      if (wrap.secretSource === E2EE_WRAP_SECRET_SOURCE_ACCOUNT && boundPassword) {
        try {
          const masterKeyBytes = await openPasswordEnvelope(boundPassword, wrap);
          try {
            lease.assertActive();
          } catch (error) {
            masterKeyBytes.fill(0);
            throw error;
          }
          return masterKeyBytes;
        } catch (error) {
          lease.assertActive();
          if (error?.code === 'ERR_WEBCLIENT_E2EE_SCOPE_INVALID') {
            throw error;
          }
          if (!isWrongWrapSecretError(error)) {
            throw createBridgeError('ERR_WEBCLIENT_E2EE_SEAL_INVALID', 'E2EE_SEALED_STORAGE_KEY_UNREADABLE: wrapped E2EE master key cannot be read');
          }
        }
      }
      return promptPasswordUnlock(lease, wrap, canTryAnother);
    }
    throw createBridgeError('ERR_WEBCLIENT_E2EE_SEAL_INVALID', 'Stored E2EE key wrap method is not supported');
  }

  function assertExactStoredWrap(wrap, lease) {
    const commonFields = ['schemaVersion', 'serverProfileId', 'userId', 'method'];
    if (wrap?.method === E2EE_WRAP_METHOD_WEBAUTHN) {
      assertExactObjectFields(wrap, 'Stored WebAuthn E2EE wrap', [
        ...commonFields,
        'credentialIdB64',
        'prfSaltB64',
        'hkdfSaltB64',
        'envelope'
      ], 'ERR_WEBCLIENT_E2EE_SEAL_INVALID');
      assertExactObjectFields(wrap.envelope, 'Stored WebAuthn E2EE wrap envelope', ['ivB64', 'ciphertextB64'], 'ERR_WEBCLIENT_E2EE_SEAL_INVALID');
    } else if (wrap?.method === E2EE_WRAP_METHOD_PASSWORD) {
      assertExactObjectFields(wrap, 'Stored password E2EE wrap', [
        ...commonFields,
        'secretSource',
        'envelope'
      ], 'ERR_WEBCLIENT_E2EE_SEAL_INVALID');
      assertExactObjectFields(wrap.envelope, 'Stored password E2EE wrap envelope', [
        'kind',
        'kdfProfile',
        'salt',
        'nonce',
        'ciphertext'
      ], 'ERR_WEBCLIENT_E2EE_SEAL_INVALID');
      if (
        wrap.secretSource !== E2EE_WRAP_SECRET_SOURCE_ACCOUNT
        && wrap.secretSource !== E2EE_WRAP_SECRET_SOURCE_PASSPHRASE
      ) {
        throw createBridgeError('ERR_WEBCLIENT_E2EE_SEAL_INVALID', 'Stored password E2EE wrap secret source is not supported');
      }
    } else {
      throw createBridgeError('ERR_WEBCLIENT_E2EE_SEAL_INVALID', 'Stored E2EE key wrap method is not supported');
    }
    if (
      wrap.schemaVersion !== E2EE_WRAP_SCHEMA_VERSION
      || wrap.serverProfileId !== lease.scope.serverProfileId
      || wrap.userId !== lease.scope.userId
    ) {
      throw createBridgeError('ERR_WEBCLIENT_E2EE_SEAL_INVALID', 'Stored E2EE key wrap payload is not supported');
    }
    return wrap;
  }

  async function resolveWrappedMasterKeyBytes(lease, wrapPayload, canTryAnother) {
    const wrap = wrapPayload === null ? null : JSON.parse(wrapPayload);
    if (wrap !== null) {
      assertExactStoredWrap(wrap, lease);
      return unlockWrappedMasterKey(lease, wrap, canTryAnother);
    }
    return enrollWrappedMasterKey(lease);
  }

  async function getE2eeMasterKey(lease, wrapPayload, canTryAnother = false) {
    if (!crypto?.subtle) {
      throw createBridgeError('ERR_WEBCLIENT_E2EE_UNAVAILABLE', 'Web Crypto is required for browser E2EE storage sealing');
    }
    discardLegacyPlaintextMasterKey();
    const currentRecord = e2eeLifecycle.cacheRecord;
    if (currentRecord?.scopeKey === lease.scopeKey && currentRecord.generation === lease.generation
      && currentRecord.wrapPayload === wrapPayload) {
      return currentRecord.promise;
    }
    let record;
    const promise = (async () => {
      const masterKeyBytes = await resolveWrappedMasterKeyBytes(lease, wrapPayload, canTryAnother);
      if (masterKeyBytes === null) {
        if (e2eeLifecycle.cacheRecord === record) e2eeLifecycle.cacheRecord = null;
        return null;
      }
      try {
        lease.assertActive();
        if (masterKeyBytes.byteLength !== 32) {
          throw createBridgeError('ERR_WEBCLIENT_E2EE_SEAL_INVALID', 'Unwrapped E2EE master key is malformed');
        }
        const key = await crypto.subtle.importKey('raw', masterKeyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
        lease.assertActive();
        return key;
      } finally {
        masterKeyBytes.fill(0);
      }
    })().catch((error) => {
      if (e2eeLifecycle.cacheRecord === record) {
        e2eeLifecycle.cacheRecord = null;
      }
      throw error;
    });
    record = { scopeKey: lease.scopeKey, generation: lease.generation, wrapPayload, promise };
    e2eeLifecycle.cacheRecord = record;
    return promise;
  }

  // Mirrors the Electron sealed payload v2 contract: the sealed payload
  // embeds its owning (serverProfileId, userId) scope and open verifies it.
  const E2EE_SEALED_STORAGE_KEY_SCHEMA_VERSION = 2;

  function requireE2eeStorageKeyScope(payload, label, expectedFields) {
    assertExactObjectFields(payload, label, expectedFields, 'ERR_WEBCLIENT_E2EE_SEAL_INVALID');
    const serverProfileId = payload.serverProfileId;
    const userId = payload.userId;
    if (typeof serverProfileId !== 'string' || serverProfileId.trim().length === 0) {
      throw createBridgeError('ERR_WEBCLIENT_E2EE_SEAL_INVALID', `${label} requires serverProfileId`);
    }
    if (typeof userId !== 'string' || userId.trim().length === 0) {
      throw createBridgeError('ERR_WEBCLIENT_E2EE_SEAL_INVALID', `${label} requires userId`);
    }
    return { serverProfileId: serverProfileId, userId: userId };
  }

  async function e2eeCreateProfileStorageKey(payload, { signal } = {}) {
    const lease = beginE2eeOperation(
      payload,
      'e2eeCreateProfileStorageKey',
      ['serverProfileId', 'userId'],
      signal
    );
    try {
      const { scope } = lease;
      const storageKey = randomBase64Url(32);
      const sealedStorageKey = randomBase64Url(32);
      const iv = new Uint8Array(12);
      crypto.getRandomValues(iv);
      const { activePayload, retained } = await migrateE2eePayload('wraps', lease.scopeKey, scopeStorageKey(lease.scopeKey), lease);
      if (activePayload === null && retained.length > 0) {
        throw createBridgeError('ERR_WEBCLIENT_E2EE_SEAL_INVALID', 'Stored E2EE master key has no active wrap');
      }
      const key = await getE2eeMasterKey(lease, activePayload);
      lease.assertActive();
      const plaintext = new TextEncoder().encode(JSON.stringify({
        schemaVersion: E2EE_SEALED_STORAGE_KEY_SCHEMA_VERSION,
        serverProfileId: scope.serverProfileId,
        userId: scope.userId,
        storageKey
      }));
      try {
        const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext));
        lease.assertActive();
        await idbStrict(['seals'], (transaction) => {
          lease.assertActive();
          transaction.objectStore('seals').add({
            handle: sealedStorageKey,
            payload: JSON.stringify({
              schemaVersion: E2EE_SEALED_STORAGE_KEY_SCHEMA_VERSION,
              iv: bytesToBase64Url(iv),
              ciphertext: bytesToBase64Url(ciphertext)
            })
          });
        }, lease.signal);
        lease.assertActive();
      } finally {
        plaintext.fill(0);
      }
      return { status: 'Opened', storageKey, sealedStorageKey };
    } finally {
      try { await lease.settle(); } finally { lease.dispose(); }
    }
  }

  async function e2eeOpenProfileStorageKey(payload, { signal } = {}) {
    const lease = beginE2eeOperation(
      payload,
      'e2eeOpenProfileStorageKey',
      ['serverProfileId', 'userId', 'sealedStorageKey'],
      signal
    );
    try {
      const { scope } = lease;
      const sealedStorageKey = String(payload.sealedStorageKey || '');
      base64UrlToBytes(sealedStorageKey, 'sealedStorageKey');
      const { activePayload, retained } = await migrateE2eePayload('seals', sealedStorageKey, `${E2EE_SEAL_PREFIX}${sealedStorageKey}`, lease);
      const wraps = await migrateE2eePayload('wraps', lease.scopeKey, scopeStorageKey(lease.scopeKey), lease);
      const wrapCandidates = [wraps.activePayload, ...wraps.retained.map((record) => record.payload)].filter(payload => payload !== null);
      for (const [index, wrapPayload] of wrapCandidates.entries()) {
        let key;
        try {
          key = await getE2eeMasterKey(lease, wrapPayload, index + 1 < wrapCandidates.length);
          lease.assertActive();
          if (key === null) continue;
        } catch (error) {
          lease.assertActive();
          if (error?.name !== 'SyntaxError' && error?.code !== 'ERR_WEBCLIENT_E2EE_SEAL_INVALID') throw error;
          continue;
        }
        for (const rawPayload of [activePayload, ...retained.map((record) => record.payload)]) {
          if (rawPayload === null) continue;
          let plaintextBytes = null;
          try {
            const sealedPayload = JSON.parse(rawPayload);
            if (!isPlainObject(sealedPayload) || sealedPayload.schemaVersion !== E2EE_SEALED_STORAGE_KEY_SCHEMA_VERSION) {
              throw createBridgeError('ERR_WEBCLIENT_E2EE_SEAL_INVALID', 'Sealed E2EE storage key payload is not supported');
            }
            const iv = base64UrlToBytes(sealedPayload.iv, 'sealedStorageKey.iv');
            const ciphertext = base64UrlToBytes(sealedPayload.ciphertext, 'sealedStorageKey.ciphertext');
            if (iv.byteLength !== 12) {
              throw createBridgeError('ERR_WEBCLIENT_E2EE_SEAL_INVALID', 'Sealed E2EE storage key IV is malformed');
            }
            const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
            plaintextBytes = new Uint8Array(plaintext);
            lease.assertActive();
            const opened = JSON.parse(new TextDecoder().decode(plaintextBytes));
            if (!isPlainObject(opened) || opened.schemaVersion !== E2EE_SEALED_STORAGE_KEY_SCHEMA_VERSION) {
              throw createBridgeError('ERR_WEBCLIENT_E2EE_SEAL_INVALID', 'Opened E2EE storage key schema is not supported');
            }
            if (opened.serverProfileId !== scope.serverProfileId || opened.userId !== scope.userId) {
              throw createBridgeError('ERR_WEBCLIENT_E2EE_SEAL_INVALID', 'Opened E2EE storage key does not belong to the requested scope');
            }
            base64UrlToBytes(opened.storageKey, 'storageKey');
            return { status: 'Opened', storageKey: opened.storageKey, sealedStorageKey };
          } catch (error) {
            lease.assertActive();
            if (error?.name !== 'OperationError' && error?.name !== 'SyntaxError' && error?.code !== 'ERR_WEBCLIENT_E2EE_SEAL_INVALID') {
              throw error;
            }
          } finally {
            plaintextBytes?.fill(0);
          }
        }
      }
      throw createBridgeError('ERR_WEBCLIENT_E2EE_SEAL_INVALID', 'E2EE_SEALED_STORAGE_KEY_UNREADABLE: sealed E2EE storage key cannot be read');
    } finally {
      try { await lease.settle(); } finally { lease.dispose(); }
    }
  }

  function unavailable(feature) {
    return {
      success: false,
      available: false,
      error: `${feature} is unavailable in the hosted browser client`
    };
  }

  if (!window.appLogger) {
    window.appLogger = {
      client: console,
      server: console,
      configure: function() {}
    };
  }

  if (!window.electron) {
    window.electron = {};
  }

  // Bridge event channels the web runtime can genuinely source (contract):
  // Electron's powerMonitor suspend/resume map to the Page Lifecycle freeze/resume
  // document events. Other preload channels (capture-stopped, auto-update-status)
  // have no web source and are rejected like preload's own allowlist does.
  const BRIDGE_EVENT_CHANNELS = new Map([
    ['system-suspend', 'freeze'],
    ['system-resume', 'resume']
  ]);

  Object.assign(window.electron, {
    async awaitBrowserDownloadOutcome(payload) {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)
        || Object.keys(payload).join(',') !== 'url,filename'
        || typeof payload.url !== 'string' || !payload.url.startsWith('blob:')
        || typeof payload.filename !== 'string' || !payload.filename) {
        throw new TypeError('Browser download outcome requires a blob URL and filename');
      }
      const anchor = document.createElement('a');
      anchor.href = payload.url;
      anchor.download = payload.filename;
      anchor.rel = 'noopener';
      document.body.appendChild(anchor);
      try { anchor.click(); } finally { anchor.remove(); }
      await new Promise(resolve => setTimeout(resolve, 1000));
      return { state: 'browser-owned' };
    },
    platform: 'web',
    isWebClient: true,
    getPlatform: () => 'web',

    setActiveMediaState(payload) {
      // Contract parity with preload's tray mirroring; web has no tray surface.
      void payload;
    },

    setAppCloseDrainHandler(handler) {
      if (handler !== null && typeof handler !== 'function') {
        throw new Error('setAppCloseDrainHandler requires a function or null');
      }
    },

    on(channel, callback) {
      const lifecycleEventType = BRIDGE_EVENT_CHANNELS.get(channel);
      if (!lifecycleEventType) {
        console.warn(`[WebClient] Blocked subscription to disallowed bridge channel: ${channel}`);
        return () => {};
      }
      const wrapper = () => callback(undefined);
      document.addEventListener(lifecycleEventType, wrapper);
      return () => document.removeEventListener(lifecycleEventType, wrapper);
    },

    async getClientV2BootstrapSnapshot() {
      const profile = currentServerProfile();
      const preferences = readPreferences();
      const notificationRows = readNotificationRows();
      const userVolumeRows = readUserVolumeRows();
      return {
        schemaVersion: 1,
        capturedAt: new Date().toISOString(),
        platform: 'web',
        source: 'webclient:current-origin-bootstrap',
        preferences,
        serverProfiles: {
          profiles: [profile],
          activeProfileId: profile.id,
          source: 'webclient:current-origin-server-profile',
          version: 1,
          updatedAt: new Date().toISOString()
        },
        notifications: {
          rows: notificationRows,
          loaded: true,
          source: 'webclient:localStorage:notification_prefs',
          taxonomy: 'serverProfileId:roomId:event;events:new_message|mention|voice_join|voice_leave|screen_share_start',
        },
        userVolumes: {
          rows: userVolumeRows,
          byScopedUserId: Object.fromEntries(userVolumeRows.map((row) => [
            row.scopedUserId,
            {
              serverProfileId: row.serverProfileId,
              userId: row.userId,
              volumeLevel: row.volumeLevel,
              isMuted: row.isMuted
            }
          ])),
          loaded: true,
          source: 'webclient:localStorage:user_volume_settings',
          keyStrategy: 'json-array:[serverProfileId,userId]',
        },
        localStateSetAside: { settings: 0 }
      };
    },

    clipboardWriteText: (text) => navigator.clipboard.writeText(text).then(() => true),
    auth: {
      async getLocalSeal(payload) {
        assertExactObjectFields(payload, 'auth.getLocalSeal', [], 'ERR_WEBCLIENT_AUTH_PAYLOAD_INVALID');
        return { protection: 'keyring', state: 'ready' };
      },
      async createLocalSealPassphrase(payload) {
        assertExactObjectFields(payload, 'auth.createLocalSealPassphrase', ['passphrase'], 'ERR_WEBCLIENT_AUTH_PAYLOAD_INVALID');
        if (typeof payload.passphrase !== 'string') {
          throw createBridgeError('ERR_WEBCLIENT_AUTH_PAYLOAD_INVALID', 'auth.createLocalSealPassphrase requires a passphrase string');
        }
        return { status: 'not-offered' };
      },
      async unlockLocalSeal(payload) {
        assertExactObjectFields(payload, 'auth.unlockLocalSeal', ['passphrase'], 'ERR_WEBCLIENT_AUTH_PAYLOAD_INVALID');
        if (typeof payload.passphrase !== 'string') {
          throw createBridgeError('ERR_WEBCLIENT_AUTH_PAYLOAD_INVALID', 'auth.unlockLocalSeal requires a passphrase string');
        }
        return { status: 'not-locked' };
      },
      awaitPersistence: async payload => readAuthPersistenceStatus(payload),
      retryPersistence: async payload => readAuthPersistenceStatus(payload),
      async initialize(payload = {}) {
        const authScope = normalizeAuthScope(payload.authScope, 'auth.initialize');
        const { token, user } = readAuthState();
        setRuntimeAuthState(token, user);
        return { authScope, isAuthenticated: Boolean(token && user), user, token, storedSessionOutcome: null };
      },
      async setBaseUrl(payload = {}) {
        normalizeBaseUrlPayload(payload);
        return true;
      },
      async getState(payload = {}) {
        const authScope = normalizeAuthScope(payload.authScope, 'auth.getState');
        const { token, user } = readAuthState();
        setRuntimeAuthState(token, user);
        return { authScope, isAuthenticated: Boolean(token && user), user, token };
      },
      async login(payload = {}) {
        const authScope = normalizeAuthScope(payload.authScope, 'auth.login');
        const credentials = normalizeCredentialsPayload(payload, 'auth.login');
        e2eeLifecycle.pendingTwoFactorPasswordRecord = null;
        let response;
        try { response = await authFetch('/api/auth/sign-in/email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: String(credentials.email).trim(),
            password: String(credentials.password)
          })
        });
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
          return { success: false, error: { code: 'AUTH_SERVER_UNREACHABLE', message: 'Sign-in server cannot be reached' } };
        }
        let loginPayload;
        try { loginPayload = JSON.parse(await response.text()); } catch (cause) {
          if (cause instanceof TypeError) {
            return { success: false, error: { code: response.status === 429 ? 'AUTH_RATE_LIMITED' : 'AUTH_SERVER_UNREACHABLE', message: 'Sign-in server cannot be reached' } };
          }
          if (!(cause instanceof SyntaxError)) throw cause;
          return { success: false, error: { code: response.status === 429 ? 'AUTH_RATE_LIMITED' : 'AUTH_SERVER_UNAVAILABLE', message: 'Sign-in server is unavailable' } };
        }
        if (!response.ok) {
          const code = response.status === 429 ? 'AUTH_RATE_LIMITED' : response.status >= 500 ? 'AUTH_SERVER_UNAVAILABLE' : loginPayload.code === 'ACCOUNT_INACTIVE' ? 'ACCOUNT_INACTIVE' : 'AUTH_CREDENTIALS_REJECTED';
          return { success: false, error: { code, message: typeof loginPayload.message === 'string' && loginPayload.message.trim() ? loginPayload.message : 'Sign-in failed' } };
        }
        const twoFactorRequired = normalizeTwoFactorRequiredResult(loginPayload);
        if (twoFactorRequired) {
          setPendingTwoFactorPassword(String(credentials.email).trim(), String(credentials.password));
          return twoFactorRequired;
        }
        const inactiveLogin = normalizeInactiveAuthResult(loginPayload, 'Login');
        if (inactiveLogin) {
          writeAuthState(null, null);
          return { success: false, error: { code: 'ACCOUNT_INACTIVE', message: inactiveLogin.message } };
        }
        const { token, user } = normalizeAuthResult(loginPayload, 'Login');
        writeAuthState(token, user);
        bindAccountPassword(user.id, credentials.password);
        return { success: true, user, token, authScope };
      },
      async register(payload = {}) {
        const authScope = normalizeAuthScope(payload.authScope, 'auth.register');
        const credentials = normalizeCredentialsPayload(payload, 'auth.register');
        const body = {
          email: String(credentials.email).trim(),
          password: String(credentials.password),
          name: String(credentials.name || '').trim()
        };
        if (!body.name) {
          throw createBridgeError('ERR_WEBCLIENT_AUTH_PAYLOAD_INVALID', 'auth.register requires name');
        }
        if (credentials.inviteCode) {
          body.inviteCode = String(credentials.inviteCode);
        }
        const response = await authFetch('/api/auth/sign-up/email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        const registrationPayload = await parseJsonResponse(response, 'Registration');
        const inactiveRegistration = normalizeInactiveAuthResult(registrationPayload, 'Registration');
        if (inactiveRegistration) {
          writeAuthState(null, null);
          return {
            ...inactiveRegistration,
            success: true
          };
        }
        const { token, user } = normalizeAuthResult(registrationPayload, 'Registration');
        writeAuthState(token, user);
        bindAccountPassword(user.id, credentials.password);
        return { success: true, user, token, authScope };
      },
      async verifyTwoFactor(payload = {}) {
        const authScope = normalizeAuthScope(payload.authScope, 'auth.verifyTwoFactor');
        const code = String(payload.code || '').trim();
        const method = String(payload.method || 'totp');
        if (!code) {
          throw createBridgeError('ERR_WEBCLIENT_AUTH_PAYLOAD_INVALID', 'auth.verifyTwoFactor requires code');
        }
        const endpoint = method === 'otp' ? 'verify-otp' : method === 'backupCode' ? 'verify-backup-code' : 'verify-totp';
        const response = await authFetch(`/api/auth/two-factor/${endpoint}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code, trustDevice: payload.trustDevice === true })
        });
        const verifyPayload = await parseJsonResponse(response, 'Two-factor verification');
        const { token, user } = normalizeAuthResult(verifyPayload, 'Two-factor verification');
        const pendingPasswordRecord = e2eeLifecycle.pendingTwoFactorPasswordRecord;
        const verifiedIdentity = String(user.email || '').trim().toLowerCase();
        const pendingPassword = pendingPasswordRecord?.identity === verifiedIdentity
          ? pendingPasswordRecord.password
          : null;
        writeAuthState(token, user);
        e2eeLifecycle.pendingTwoFactorPasswordRecord = null;
        if (pendingPassword) {
          bindAccountPassword(user.id, pendingPassword);
        }
        return { success: true, user, token, authScope };
      },
      async sendTwoFactorOtp(payload = {}) {
        normalizeAuthScope(payload.authScope, 'auth.sendTwoFactorOtp');
        const response = await authFetch('/api/auth/two-factor/send-otp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({})
        });
        await parseJsonResponse(response, 'Two-factor OTP send');
        return { success: true };
      },
      async enrollTwoFactor(payload = {}) {
        normalizeAuthScope(payload.authScope, 'auth.enrollTwoFactor');
        const password = String(payload.password || '');
        if (!password) {
          throw createBridgeError('ERR_WEBCLIENT_AUTH_PAYLOAD_INVALID', 'auth.enrollTwoFactor requires password');
        }
        const { token } = readAuthState();
        const response = await authFetch('/api/auth/two-factor/enable', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {})
          },
          body: JSON.stringify({ password })
        });
        const enrollPayload = await parseJsonResponse(response, 'Two-factor enrollment');
        if (typeof enrollPayload?.totpURI !== 'string' || !enrollPayload.totpURI || !Array.isArray(enrollPayload?.backupCodes)) {
          throw createBridgeError('ERR_WEBCLIENT_AUTH_RESULT_INVALID', 'Two-factor enrollment response is missing totpURI or backupCodes');
        }
        return { success: true, totpURI: enrollPayload.totpURI, backupCodes: enrollPayload.backupCodes };
      },
      async confirmTwoFactorEnrollment(payload = {}) {
        normalizeAuthScope(payload.authScope, 'auth.confirmTwoFactorEnrollment');
        const code = String(payload.code || '').trim();
        if (!code) {
          throw createBridgeError('ERR_WEBCLIENT_AUTH_PAYLOAD_INVALID', 'auth.confirmTwoFactorEnrollment requires code');
        }
        const { token } = readAuthState();
        const response = await authFetch('/api/auth/two-factor/verify-totp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {})
          },
          body: JSON.stringify({ code })
        });
        const confirmPayload = await parseJsonResponse(response, 'Two-factor enrollment confirmation');
        const normalized = normalizeAuthResult(confirmPayload, 'Two-factor enrollment confirmation');
        const rotatedUser = { ...normalized.user, twoFactorEnabled: true };
        writeAuthState(normalized.token, rotatedUser);
        return { success: true, user: rotatedUser, token: normalized.token };
      },
      async disableTwoFactor(payload = {}) {
        normalizeAuthScope(payload.authScope, 'auth.disableTwoFactor');
        const password = String(payload.password || '');
        if (!password) {
          throw createBridgeError('ERR_WEBCLIENT_AUTH_PAYLOAD_INVALID', 'auth.disableTwoFactor requires password');
        }
        const { token } = readAuthState();
        const response = await authFetch('/api/auth/two-factor/disable', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {})
          },
          body: JSON.stringify({ password })
        });
        const disablePayload = await parseJsonResponse(response, 'Two-factor disable');
        const normalized = normalizeAuthResult(disablePayload, 'Two-factor disable');
        const rotatedUser = { ...normalized.user, twoFactorEnabled: false };
        writeAuthState(normalized.token, rotatedUser);
        return { success: true, user: rotatedUser, token: normalized.token };
      },
      async logout(payload = {}) {
        normalizeAuthScope(payload.authScope, 'auth.logout');
        const { token } = readAuthState();
        const headers = token ? { Authorization: `Bearer ${token}` } : {};
        writeAuthState(null, null);
        try {
          const response = await authFetch('/api/auth/sign-out', {
            method: 'POST',
            headers
          });
          if (response.ok) {
            const signOutResult = await response.json().catch(() => null);
            assertExactObjectFields(signOutResult, 'Logout response', ['success'], 'ERR_WEBCLIENT_AUTH_RESULT_INVALID');
            if (signOutResult.success !== true) {
              throw createBridgeError('ERR_WEBCLIENT_AUTH_RESULT_INVALID', 'Logout response did not confirm the sign-out request');
            }
          } else if (response.status !== 401) {
            const data = await response.json().catch(() => null);
            return {
              outcome: 'local-only-failure',
              error: {
                code: 'ERR_WEBCLIENT_AUTH_REQUEST_FAILED',
                message: isPlainObject(data) && typeof data.message === 'string'
                  ? data.message
                  : `Logout failed with HTTP ${response.status}`
              }
            };
          }
          const verificationResponse = await authFetch('/api/auth/get-session', {
            method: 'GET',
            headers
          });
          if (!verificationResponse.ok) {
            return {
              outcome: 'local-only-failure',
              error: {
                code: 'ERR_WEBCLIENT_AUTH_REVOCATION_UNCONFIRMED',
                message: `Logout revocation check failed with HTTP ${verificationResponse.status}`
              }
            };
          }
          const remainingSession = await verificationResponse.json().catch(() => undefined);
          if (remainingSession !== null) {
            return {
              outcome: 'local-only-failure',
              error: {
                code: 'ERR_WEBCLIENT_AUTH_REVOCATION_UNCONFIRMED',
                message: 'Logout revocation could not be confirmed'
              }
            };
          }
          return { outcome: 'confirmed-revoked' };
        } catch (error) {
          return {
            outcome: 'local-only-failure',
            error: {
              code: typeof error?.code === 'string' ? error.code : 'ERR_WEBCLIENT_AUTH_REQUEST_FAILED',
              message: error?.message || 'Logout request failed'
            }
          };
        }
      },
      async clearSessionState(payload = {}) {
        normalizeAuthScope(payload.authScope, 'auth.clearSessionState');
        writeAuthState(null, null);
        return true;
      },
      async restoreSession(payload = {}) {
        const authScope = normalizeAuthScope(payload.authScope, 'auth.restoreSession');
        if (!isPlainObject(payload.user) || typeof payload.token !== 'string' || !payload.token.trim()) {
          return { authScope, success: false, user: null, token: null };
        }
        const user = normalizeAuthUser(payload.user, 'restoreSession');
        const token = payload.token.trim();
        writeAuthState(token, user);
        return { authScope, success: true, user, token };
      },
      async checkSession(payload = {}) {
        const authScope = normalizeAuthScope(payload.authScope, 'auth.checkSession');
        const { token } = readAuthState();
        if (!token) return { authScope, status: 'invalid', user: null, token: null };
        let response;
        let data;
        try {
          response = await authFetch('/api/auth/get-session', {
            method: 'GET', headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(SESSION_CHECK_TIMEOUT_MS)
          });
        } catch {
          return { authScope, status: 'unavailable', user: null, token: null };
        }
        if (response.status === 401) {
          writeAuthState(null, null);
          return { authScope, status: 'invalid', user: null, token: null };
        }
        if (!response.ok) return { authScope, status: 'unavailable', user: null, token: null };
        try {
          data = await response.json();
        } catch {
          return { authScope, status: 'unavailable', user: null, token: null };
        }
        if (data === null || (isPlainObject(data) && (data.user === undefined || data.user === null))) {
          writeAuthState(null, null);
          return { authScope, status: 'invalid', user: null, token: null };
        }
        if (!isPlainObject(data) || !isSessionResponseUser(data.user)) {
          throw createBridgeError('AUTH_SESSION_RESPONSE_INVALID', 'checkSession: session response user is malformed');
        }
        const user = normalizeAuthUser(data.user, 'checkSession');
        writeAuthState(token, user);
        return { authScope, status: 'valid', user, token };
      },
      async autoReLogin(payload = {}) {
        const authScope = normalizeAuthScope(payload.authScope, 'auth.autoReLogin');
        return { authScope, success: false, user: null, token: null };
      },
      async getStoredEmail(payload = {}) {
        normalizeAuthScope(payload.authScope, 'auth.getStoredEmail');
        const user = readAuthState().user;
        return { email: typeof user?.email === 'string' ? user.email : '' };
      },
      async clearCredentials(payload = {}) {
        normalizeAuthScope(payload.authScope, 'auth.clearCredentials');
        return true;
      },
      async purgeScopedData(payload = {}) {
        normalizeAuthScope(payload.authScope, 'auth.purgeScopedData');
        // server-profile removal is desktop-only; the hosted webclient
        // has no removable server profiles, so this path must fail closed.
        throw createBridgeError('ERR_WEBCLIENT_AUTH_UNSUPPORTED', 'auth.purgeScopedData is not supported in the hosted webclient');
      }
    },

    async getAllPreferences() {
      return normalizePreferencesPayload(readPreferences());
    },
    async setPreference(key, value) {
      if (typeof key !== 'string' || !key.trim()) {
        throw createBridgeError('ERR_WEBCLIENT_PREFERENCES_INVALID', 'Preference key must be a non-empty string');
      }
      const preferences = readPreferences();
      preferences[key] = value;
      writeJson(PREFERENCES_KEY, normalizePreferencesPayload(preferences));
      return true;
    },
    async getAllNotificationPrefs() {
      return {
        rows: readNotificationRows(),
        source: 'webclient:localStorage:notification_prefs',
        taxonomy: 'serverProfileId:roomId:event;events:new_message|mention|voice_join|voice_leave|screen_share_start',
      };
    },
    async getNotificationPrefs({ serverProfileId, roomId } = {}) {
      const normalizedServerProfileId = String(serverProfileId || '');
      const normalizedRoomId = String(roomId || '');
      if (!normalizedServerProfileId || !normalizedRoomId) {
        throw createBridgeError('ERR_WEBCLIENT_NOTIFICATION_PREFS_INVALID', 'getNotificationPrefs requires serverProfileId and roomId');
      }
      return {
        serverProfileId: normalizedServerProfileId,
        roomId: normalizedRoomId,
        prefs: readNotificationRows()
          .filter((row) => (
            row.serverProfileId === normalizedServerProfileId
            && row.roomId === normalizedRoomId
          ))
          .map((row) => ({
            eventName: row.eventName,
            enabled: row.enabled,
            volume: row.volume
          }))
      };
    },
    async setNotificationPref({ serverProfileId, roomId, eventName, enabled, volume } = {}) {
      const row = normalizeNotificationRows([{
        serverProfileId,
        roomId,
        eventName,
        enabled,
        volume
      }])[0];
      const rows = readNotificationRows().filter((existing) => !(
        existing.serverProfileId === row.serverProfileId &&
        existing.roomId === row.roomId &&
        existing.eventName === row.eventName
      ));
      rows.push(row);
      writeNotificationRows(rows);
      return true;
    },
    async getAllUserVolumes() {
      return Object.fromEntries(readUserVolumeRows().map((row) => [
        row.scopedUserId,
        {
          serverProfileId: row.serverProfileId,
          userId: row.userId,
          volumeLevel: row.volumeLevel,
          isMuted: row.isMuted
        }
      ]));
    },
    async setUserVolume({ serverProfileId, userId, volumeLevel, isMuted } = {}) {
      const row = normalizeUserVolumeRows([{
        serverProfileId,
        userId,
        scopedUserId: JSON.stringify([serverProfileId, userId]),
        volumeLevel,
        isMuted
      }])[0];
      if (!row) {
        throw createBridgeError('ERR_WEBCLIENT_USER_VOLUME_INVALID', 'setUserVolume requires serverProfileId and userId');
      }
      const rows = readUserVolumeRows().filter((existing) => existing.scopedUserId !== row.scopedUserId);
      rows.push(row);
      writeUserVolumeRows(rows);
      return { success: true };
    },
    async addTrustedUrl(url) {
      normalizeServerUrl(url, 'addTrustedUrl');
      return { success: true };
    },

    async writeClipboardText(text) {
      if (!navigator.clipboard?.writeText) {
        return unavailable('Clipboard write');
      }
      await navigator.clipboard.writeText(String(text ?? ''));
      return { success: true };
    },
    async clipboardPaste(focusTarget) {
      if (!navigator.clipboard?.readText) {
        return { success: false, code: 'CLIPBOARD_PASTE_UNAVAILABLE', error: 'Clipboard paste is unavailable in the hosted browser client' };
      }
      let text;
      try {
        text = await navigator.clipboard.readText();
      } catch (error) {
        if (error?.name !== 'NotAllowedError') throw error;
        return { success: false, code: 'CLIPBOARD_PASTE_PERMISSION_DENIED', error: 'Clipboard permission was denied. Allow clipboard access in your browser or use the keyboard paste shortcut.' };
      }
      if (!text) {
        return { success: false, code: 'CLIPBOARD_PASTE_NO_TEXT', error: 'The clipboard contains no text to paste' };
      }
      if (focusTarget() !== true) {
        return { success: false, code: 'CLIPBOARD_PASTE_TARGET_GONE', error: 'The paste target is no longer available' };
      }
      if (!document.execCommand('insertText', false, text)) {
        return { success: false, code: 'CLIPBOARD_PASTE_INSERT_FAILED', error: 'The browser could not insert the clipboard text' };
      }
      return { success: true, code: null, error: null };
    },
    async openExternalUrl(url) {
      const parsed = new URL(String(url || ''));
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw createBridgeError('ERR_WEBCLIENT_EXTERNAL_URL_INVALID', 'External URLs must be http(s)');
      }
      window.open(parsed.href, '_blank', 'noopener,noreferrer');
      return { success: true };
    },

    e2eeCreateProfileStorageKey,
    e2eeOpenProfileStorageKey,

    onDiagnosticsStall() { return function cleanupDiagnosticsStallListener() {}; },
    onWorkerLog() { return function cleanupWorkerLogListener() {}; },
    onWorkerReady() { return function cleanupWorkerReadyListener() {}; },
    onAppCommand() { return function cleanupAppCommandListener() {}; },
    onAutoUpdateStatus() { return function cleanupAutoUpdateStatusListener() {}; },
    onKeyEvent() { return function cleanupKeyEventListener() {}; },
    onPttWorkerReady() { return function cleanupPttWorkerReadyListener() {}; },
    onPttWorkerUnavailable() { return function cleanupPttWorkerUnavailableListener() {}; },
    onUtilityProcessReady() { return function cleanupUtilityProcessReadyListener() {}; },
    onCaptureData() { return function cleanupCaptureDataListener() {}; },
    removeCaptureDataListeners() { return true; },

    async getDesktopSourcesWithThumbnails() { return unavailable('Desktop source enumeration'); },
    async getDesktopSourceThumbnails() { return unavailable('Desktop source previews'); },
    async listWindows() { return unavailable('Window enumeration'); },
    async listMonitors() { return unavailable('Monitor enumeration'); },
    async getAudioProcesses() { return []; },
    async prepareScreenShareSources() { return unavailable('Desktop source preloading'); },
    async getInitializationSegment() { return unavailable('Native capture diagnostics'); },
    async getCaptureStats() { return unavailable('Native capture diagnostics'); },
    async checkForAppUpdates() { return unavailable('App updates'); },
    async downloadAppUpdate() { return unavailable('App updates'); },
    async applyAppUpdate() { return unavailable('App updates'); },
    async completeAppBootstrap() { return { success: true }; },
    async getAutoUpdateState() { return unavailable('App updates'); },
    async requestAppRestart() { return unavailable('App restart'); },
    async getDefaultLogPath() { return { success: false, path: '', error: 'Log files are unavailable in the hosted browser client' }; },
    async selectDirectory() { return unavailable('Directory selection'); },
    async setLogConfig() { return { success: true }; },
    async setSecurityLogLevel() { return { success: true }; },
    async setPushToTalkKey(keyConfig) {
      if (keyConfig === null) {
        return { success: true, bindingState: 'applied', binding: null, code: null, error: null };
      }
      return {
        success: false,
        bindingState: 'unknown',
        binding: null,
        code: 'PTT_UNSUPPORTED_PLATFORM',
        error: 'Global push-to-talk is unavailable in the hosted browser client'
      };
    }
  });
})();
