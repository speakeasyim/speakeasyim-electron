import { isExpectedPreconditionError } from '../client-v2/shared/preconditionErrorCodes.js';
import { parseBetterAuthId, nullableId } from '../../shared/idFamilyContract.mjs';

function requireFunction(dependencies, name) {
    if (typeof dependencies?.[name] !== 'function') {
        throw new Error(`AuthProfileOwner requires function dependency: ${name}`);
    }
    return dependencies[name];
}

function requireStateFunction(state, name) {
    if (typeof state?.[name] !== 'function') {
        throw new Error(`AuthProfileOwner authSessionState requires ${name}()`);
    }
    return state[name].bind(state);
}

function normalizeOptionalText(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function resolvePreferredDisplayName(user, context = 'Authenticated user') {
    const displayName = normalizeOptionalText(user?.displayName);
    if (displayName) return displayName;
    const accountName = normalizeOptionalText(user?.name);
    if (accountName) return accountName;
    throw new Error(`${context} requires displayName or name`);
}

function normalizeCanonicalAuthUser(userLike, {
    baseUser = null,
    requireId = false,
    context = 'Authenticated user'
} = {}) {
    const source = userLike && typeof userLike === 'object' && !Array.isArray(userLike)
        ? userLike
        : {};
    const base = baseUser && typeof baseUser === 'object' && !Array.isArray(baseUser)
        ? baseUser
        : {};
    const rawId = source.id ?? base.id;
    const id = rawId === null || rawId === undefined ? null : parseBetterAuthId(rawId);
    if (requireId && !id) {
        throw new Error(`${context} is missing required id`);
    }
    const email = normalizeOptionalText(source.email) ?? normalizeOptionalText(base.email);
    const accountName = normalizeOptionalText(source.name) ?? normalizeOptionalText(base.name);
    const displayName = normalizeOptionalText(source.displayName)
        ?? normalizeOptionalText(base.displayName)
        ?? accountName;
    if (!displayName) {
        throw new Error(`${context} is missing required displayName`);
    }

    return {
        ...base,
        ...source,
        id,
        email,
        name: accountName,
        displayName,
        avatarUrl: normalizeOptionalText(source.avatarUrl),
        avatarVersion: source.avatarVersion ?? null,
        avatarHash: normalizeOptionalText(source.avatarHash),
        avatarMimeType: normalizeOptionalText(source.avatarMimeType),
        avatarFileSize: source.avatarFileSize ?? null,
        avatarUpdatedAt: source.avatarUpdatedAt ?? null,
        twoFactorEnabled: source.twoFactorEnabled === true
    };
}

function requireCanonicalUserId(userLike, context) {
    const userId = parseBetterAuthId(userLike?.userId);
    if (!userId) {
        throw new Error(`${context} requires userId`);
    }
    return userId;
}

function requireCanonicalDisplayName(updatePayload, context) {
    const displayName = normalizeOptionalText(updatePayload?.displayName);
    if (!displayName) {
        throw new Error(`${context} requires displayName`);
    }
    return displayName;
}

function resolveErrorMessage(error, fallback) {
    return normalizeOptionalText(error?.message) ?? fallback;
}

function getInitials(name) {
    if (!name) return '?';
    return name.split(' ')
        .map((word) => word.charAt(0).toUpperCase())
        .slice(0, 2)
        .join('');
}

function isAbortError(error) {
    return error?.name === 'AbortError';
}

export class AuthProfileOwner {
    #deps;
    #state;

    constructor(dependencies) {
        if (!dependencies || typeof dependencies !== 'object') {
            throw new Error('AuthProfileOwner requires a dependencies object');
        }
        const authSessionState = dependencies.authSessionState;
        if (!authSessionState || typeof authSessionState !== 'object') {
            throw new Error('AuthProfileOwner requires authSessionState dependency');
        }

        this.#deps = Object.freeze({
            logger: dependencies.logger,
            getCurrentUser: requireStateFunction(authSessionState, 'getCurrentUser'),
            getAuthToken: requireStateFunction(authSessionState, 'getAuthToken'),
            setSession: requireStateFunction(authSessionState, 'setSession'),
            getDocument: requireFunction(dependencies, 'getDocument'),
            getServerAuthUrl: requireFunction(dependencies, 'getServerAuthUrl'),
            getAuthenticatedAssetPath: requireFunction(dependencies, 'getAuthenticatedAssetPath'),
            fetch: requireFunction(dependencies, 'fetch'),
            createAbortController: requireFunction(dependencies, 'createAbortController'),
            createFormData: requireFunction(dependencies, 'createFormData'),
            createObjectUrl: requireFunction(dependencies, 'createObjectUrl'),
            revokeObjectUrl: requireFunction(dependencies, 'revokeObjectUrl'),
            dispatchProfileEvent: requireFunction(dependencies, 'dispatchProfileEvent')
        });

        this.#state = {
            installed: false,
            destroyed: false,
            generation: 0,
            contextUserId: null,
            bindings: [],
            controllers: new Set(),
            inFlightKinds: new Set(),
            refresh: null,
            avatarBusy: false,
            ownedBlobUrl: null,
            lastStatus: null,
            lastError: null,
            handlers: {
                editDisplayName: this.#handleEditDisplayName.bind(this),
                cancelDisplayName: this.#handleCancelDisplayName.bind(this),
                saveDisplayName: this.#handleSaveDisplayName.bind(this),
                avatarClick: this.#handleAvatarClick.bind(this),
                avatarChange: this.#handleAvatarChange.bind(this),
                removeAvatar: this.#handleRemoveAvatar.bind(this)
            }
        };
    }

    #assertUsable() {
        if (this.#state.destroyed) {
            throw new Error('AuthProfileOwner is destroyed');
        }
    }

    #document() {
        const documentObject = this.#deps.getDocument();
        if (!documentObject || typeof documentObject.getElementById !== 'function') {
            throw new Error('AuthProfileOwner requires a document runtime');
        }
        return documentObject;
    }

    #element(id) {
        return this.#document().getElementById(id);
    }

    #bind(target, type, handler) {
        if (!target) return;
        if (typeof target.addEventListener !== 'function' || typeof target.removeEventListener !== 'function') {
            throw new Error(`AuthProfileOwner target for ${type} must support event listeners`);
        }
        target.addEventListener(type, handler);
        this.#state.bindings.push({ target, type, handler });
    }

    #unbindAll() {
        for (const binding of this.#state.bindings) {
            binding.target.removeEventListener(binding.type, binding.handler);
        }
        this.#state.bindings = [];
        this.#state.installed = false;
    }

    #abortRequests() {
        for (const controller of this.#state.controllers) {
            controller.abort();
        }
        this.#state.controllers.clear();
        this.#state.inFlightKinds.clear();
        this.#state.refresh = null;
    }

    #invalidate() {
        this.#state.generation += 1;
        this.#abortRequests();
        this.#setAvatarControlsDisabled(false);
        return this.#state.generation;
    }

    #ensureUserContext(user) {
        const userId = nullableId(parseBetterAuthId)(user?.id ?? null);
        if (!userId) {
            throw new Error('AuthProfileOwner requires a canonical current user');
        }
        if (this.#state.contextUserId !== userId) {
            this.#invalidate();
            this.#state.contextUserId = userId;
        }
        return {
            generation: this.#state.generation,
            userId
        };
    }

    #isCurrent(context) {
        return !this.#state.destroyed
            && this.#state.generation === context.generation
            && this.#state.contextUserId === context.userId
            && nullableId(parseBetterAuthId)(this.#deps.getCurrentUser()?.id ?? null) === context.userId;
    }

    #setCanonicalUser(user, context) {
        const currentUserId = nullableId(parseBetterAuthId)(this.#deps.getCurrentUser()?.id ?? null);
        const responseUserId = nullableId(parseBetterAuthId)(user?.id ?? null);
        if (!currentUserId || !responseUserId || responseUserId !== currentUserId) {
            throw new Error(`${context} must preserve the authenticated session user ID`);
        }
        const canonicalUser = normalizeCanonicalAuthUser(user, {
            baseUser: this.#deps.getCurrentUser(),
            requireId: true,
            context
        });
        this.#deps.setSession({
            user: canonicalUser,
            token: this.#deps.getAuthToken()
        });
        return this.#deps.getCurrentUser();
    }

    #buildAuthHeaders(accept = '*/*') {
        const token = normalizeOptionalText(this.#deps.getAuthToken());
        if (!token) {
            throw new Error('AuthProfileOwner authenticated request requires bearer token');
        }
        return { Accept: accept, Authorization: `Bearer ${token}` };
    }

    async #fetch(kind, input, init, context) {
        if (!this.#isCurrent(context)) {
            throw new Error('AuthProfileOwner request context is stale');
        }
        const controller = this.#deps.createAbortController();
        this.#state.controllers.add(controller);
        this.#state.inFlightKinds.add(kind);
        try {
            return await this.#deps.fetch(input, {
                ...init,
                signal: controller.signal
            });
        } finally {
            this.#state.controllers.delete(controller);
            this.#state.inFlightKinds.delete(kind);
        }
    }

    #resolveAvatarUrl(userLike) {
        const assetPath = this.#deps.getAuthenticatedAssetPath();
        if (!assetPath || typeof assetPath.normalizeUserAvatarAssetPath !== 'function') {
            throw new Error('AuthProfileOwner requires authenticated avatar path normalization');
        }
        return assetPath.normalizeUserAvatarAssetPath(userLike?.avatarUrl) || null;
    }

    #setStatus(message, type = '') {
        const status = this.#element('userProfileStatus');
        if (status) {
            status.textContent = message || '';
            status.className = type ? `status-text ${type}` : 'status-text';
        }
        this.#state.lastStatus = message ? type || 'info' : null;
    }

    #revokeOwnedBlobUrl() {
        if (!this.#state.ownedBlobUrl) return;
        this.#deps.revokeObjectUrl(this.#state.ownedBlobUrl);
        this.#state.ownedBlobUrl = null;
    }

    #clearAvatarElements() {
        this.#revokeOwnedBlobUrl();
        const initials = this.#element('userInitials');
        const image = this.#element('userAvatarImage');
        if (initials) {
            initials.style.display = '';
        }
        if (!image) return;
        image.style.display = 'none';
        image.removeAttribute('src');
        image.removeAttribute('data-auth-src');
        delete image.dataset.loaded;
        delete image.dataset.blobUrl;
    }

    #setAvatarControlsDisabled(disabled) {
        this.#state.avatarBusy = disabled === true;
        let documentObject;
        try {
            documentObject = this.#document();
        } catch (_) {
            return;
        }
        const uploadButton = documentObject.getElementById('btn_uploadAvatar');
        const removeButton = documentObject.getElementById('btn_removeAvatar');
        const uploadControl = documentObject.querySelector?.('#settingsProfileSection .avatar-upload-control') || null;
        if (uploadButton) uploadButton.disabled = disabled === true;
        if (uploadControl) uploadControl.classList.toggle('is-disabled', disabled === true);
        if (removeButton) {
            removeButton.disabled = disabled === true || !Boolean(this.#resolveAvatarUrl(this.#deps.getCurrentUser()));
        }
    }

    async #fetchAuthedBlob(resourcePathOrUrl, context) {
        const rawUrl = String(resourcePathOrUrl ?? '').trim();
        if (!rawUrl) throw new Error('Authenticated avatar URL is required');
        const assetPath = this.#deps.getAuthenticatedAssetPath();
        if (!assetPath || typeof assetPath.resolveAuthenticatedAssetUrl !== 'function') {
            throw new Error('AuthProfileOwner requires authenticated asset URL resolution');
        }
        const resourceUrl = assetPath.resolveAuthenticatedAssetUrl(
            rawUrl,
            (path) => this.#deps.getServerAuthUrl(path)
        );
        if (!resourceUrl) throw new Error('Failed to resolve authenticated avatar URL');
        const response = await this.#fetch('avatar-load', resourceUrl, {
            method: 'GET',
            credentials: 'omit',
            cache: 'no-store',
            headers: this.#buildAuthHeaders('image/*')
        }, context);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await response.blob();
    }

    async #renderAvatar(user, displayName, context) {
        const initials = this.#element('userInitials');
        const image = this.#element('userAvatarImage');
        if (!initials || !image || !this.#isCurrent(context)) return;

        const avatarUrl = this.#resolveAvatarUrl(user);
        if (!avatarUrl) {
            this.#clearAvatarElements();
            return;
        }
        if (image.dataset.authSrc !== avatarUrl) {
            this.#revokeOwnedBlobUrl();
            image.removeAttribute('src');
            delete image.dataset.loaded;
            delete image.dataset.blobUrl;
        }
        image.dataset.authSrc = avatarUrl;
        image.alt = `${displayName} avatar`;
        image.style.display = 'block';
        initials.style.display = '';

        try {
            const blob = await this.#fetchAuthedBlob(avatarUrl, context);
            if (!this.#isCurrent(context)) return;
            const blobUrl = this.#deps.createObjectUrl(blob);
            if (!this.#isCurrent(context)) {
                this.#deps.revokeObjectUrl(blobUrl);
                return;
            }
            this.#revokeOwnedBlobUrl();
            this.#state.ownedBlobUrl = blobUrl;
            image.dataset.blobUrl = blobUrl;
            image.src = blobUrl;
            initials.style.display = 'none';
        } catch (error) {
            if (isAbortError(error) || !this.#isCurrent(context)) return;
            this.#deps.logger?.client?.warn('[AuthProfileOwner] Failed to load user avatar', error);
            image.style.display = 'none';
            initials.style.display = '';
            this.#state.lastError = 'avatar-load-failed';
        }
    }

    async #renderCurrentUser(user, context) {
        if (!this.#isCurrent(context)) return null;
        const displayName = resolvePreferredDisplayName(user);
        const initials = this.#element('userInitials');
        const displayNameElement = this.#element('userDisplayName');
        if (initials) initials.textContent = getInitials(displayName);
        if (displayNameElement) displayNameElement.textContent = displayName;
        await this.#renderAvatar(user, displayName, context);
        if (!this.#isCurrent(context)) return null;
        this.#setAvatarControlsDisabled(false);
        return this.#deps.getCurrentUser();
    }

    async #refreshCurrentUserProfile(seedUser, context) {
        if (
            this.#state.refresh
            && this.#state.refresh.generation === context.generation
            && this.#state.refresh.userId === context.userId
        ) {
            return await this.#state.refresh.promise;
        }
        const baseUser = normalizeCanonicalAuthUser(seedUser, {
            baseUser: this.#deps.getCurrentUser(),
            requireId: true,
            context: 'Profile refresh seed user'
        });
        const promise = (async () => {
            try {
                const response = await this.#fetch('profile-refresh', this.#deps.getServerAuthUrl('/api/me'), {
                    method: 'GET',
                    credentials: 'omit',
                    cache: 'no-store',
                    headers: this.#buildAuthHeaders('application/json')
                }, context);
                if (!response.ok) {
                    throw new Error(`Failed to refresh current user profile: HTTP ${response.status}`);
                }
                const payload = await response.json();
                if (!payload?.user || typeof payload.user !== 'object') {
                    throw new Error('Current user profile response is missing user');
                }
                if (!this.#isCurrent(context)) return null;
                return this.#setCanonicalUser(normalizeCanonicalAuthUser(payload.user, {
                    baseUser,
                    requireId: true,
                    context: '/api/me user'
                }), '/api/me user');
            } catch (error) {
                if (isAbortError(error) || !this.#isCurrent(context)) return null;
                this.#state.lastError = 'profile-refresh-failed';
                this.#deps.logger?.client?.error('[AuthProfileOwner] Failed to refresh current user profile', error);
                throw error;
            } finally {
                if (this.#state.refresh?.promise === promise) {
                    this.#state.refresh = null;
                }
            }
        })();
        this.#state.refresh = {
            generation: context.generation,
            userId: context.userId,
            promise
        };
        return await promise;
    }

    install() {
        this.#assertUsable();
        this.#unbindAll();
        const documentObject = this.#document();
        const handlers = this.#state.handlers;
        this.#bind(documentObject.getElementById('btn_editDisplayName'), 'click', handlers.editDisplayName);
        this.#bind(documentObject.getElementById('btn_cancelDisplayName'), 'click', handlers.cancelDisplayName);
        this.#bind(documentObject.getElementById('btn_saveDisplayName'), 'click', handlers.saveDisplayName);
        this.#bind(documentObject.getElementById('avatarFileInput'), 'click', handlers.avatarClick);
        this.#bind(documentObject.getElementById('avatarFileInput'), 'change', handlers.avatarChange);
        this.#bind(documentObject.getElementById('btn_removeAvatar'), 'click', handlers.removeAvatar);
        this.#state.installed = true;
    }

    async presentCurrentUser(seedUser = null) {
        this.#assertUsable();
        if (!this.#state.installed) this.install();
        const canonicalUser = normalizeCanonicalAuthUser(this.#deps.getCurrentUser(), {
            requireId: true,
            context: 'Canonical profile presentation user'
        });
        const seedUserId = nullableId(parseBetterAuthId)(seedUser?.id ?? null);
        if (seedUserId && seedUserId !== canonicalUser.id) {
            throw new Error('Profile presentation user must match the canonical auth session');
        }
        let currentUser = normalizeCanonicalAuthUser(canonicalUser, {
            baseUser: seedUser,
            requireId: true,
            context: 'Profile presentation user'
        });
        const context = this.#ensureUserContext(currentUser);
        if (!this.#resolveAvatarUrl(currentUser)) {
            const refreshed = await this.#refreshCurrentUserProfile(currentUser, context);
            if (refreshed) currentUser = refreshed;
        }
        if (!this.#isCurrent(context)) return null;
        return await this.#renderCurrentUser(currentUser, context);
    }

    clearPresentation() {
        if (this.#state.destroyed) return;
        this.#invalidate();
        this.#state.contextUserId = null;
        this.#unbindAll();
        this.#setStatus('');
        this.#clearAvatarElements();
        const displayName = this.#element('userDisplayName');
        if (displayName) displayName.textContent = '';
        const modal = this.#element('editDisplayNameModal');
        const input = this.#element('newDisplayNameInput');
        const modalStatus = this.#element('editDisplayNameStatus');
        if (modal) modal.style.display = 'none';
        if (input) input.value = '';
        if (modalStatus) {
            modalStatus.textContent = '';
            modalStatus.className = 'status-text';
        }
    }

    showEditDisplayNameModal() {
        this.#assertUsable();
        const user = this.#deps.getCurrentUser();
        if (!user) return false;
        const modal = this.#element('editDisplayNameModal');
        const input = this.#element('newDisplayNameInput');
        const status = this.#element('editDisplayNameStatus');
        if (!modal || !input) return false;
        input.value = resolvePreferredDisplayName(user);
        if (status) {
            status.textContent = '';
            status.className = 'status-text';
        }
        modal.style.display = 'flex';
        try {
            input.focus();
            input.select();
        } catch (_) {}
        return true;
    }

    applyUserAvatarUpdate(updatePayload) {
        this.#assertUsable();
        const userId = requireCanonicalUserId(updatePayload, 'User avatar update');
        if (!Object.prototype.hasOwnProperty.call(updatePayload, 'avatarUrl')) {
            throw new Error('User avatar update requires avatarUrl');
        }
        const currentUser = this.#deps.getCurrentUser();
        if (!currentUser || String(currentUser.id) !== userId) return false;
        const context = this.#ensureUserContext(currentUser);
        const updatedUser = this.#setCanonicalUser({
            ...currentUser,
            avatarUrl: this.#resolveAvatarUrl(updatePayload),
            avatarVersion: updatePayload.avatarVersion ?? null,
            avatarHash: updatePayload.avatarHash ?? null,
            avatarMimeType: updatePayload.avatarMimeType ?? null,
            avatarFileSize: updatePayload.avatarFileSize ?? null,
            avatarUpdatedAt: updatePayload.avatarUpdatedAt ?? null
        }, 'User avatar update');
        void this.#renderCurrentUser(updatedUser, context);
        return true;
    }

    applyUserDisplayNameUpdate(updatePayload) {
        this.#assertUsable();
        const userId = requireCanonicalUserId(updatePayload, 'User display name update');
        const displayName = requireCanonicalDisplayName(updatePayload, 'User display name update');
        const currentUser = this.#deps.getCurrentUser();
        if (!currentUser || String(currentUser.id) !== userId) return false;
        const context = this.#ensureUserContext(currentUser);
        const updatedUser = this.#setCanonicalUser({
            ...currentUser,
            displayName
        }, 'User display name update');
        void this.#renderCurrentUser(updatedUser, context);
        return true;
    }

    #applyCanonicalAvatarResponse(payload, contextLabel, requestContext) {
        if (!this.#isCurrent(requestContext)) return null;
        const avatar = payload?.avatar && typeof payload.avatar === 'object'
            ? payload.avatar
            : {
                avatarUrl: null,
                avatarVersion: null,
                avatarHash: null,
                avatarMimeType: null,
                avatarFileSize: null,
                avatarUpdatedAt: null
            };
        const updatedUser = this.#setCanonicalUser(normalizeCanonicalAuthUser({
            ...(payload?.user || {}),
            ...avatar
        }, {
            baseUser: this.#deps.getCurrentUser(),
            requireId: true,
            context: contextLabel
        }), contextLabel);
        const updatePayload = {
            userId: updatedUser.id,
            avatarUrl: updatedUser.avatarUrl,
            avatarVersion: updatedUser.avatarVersion ?? null,
            avatarHash: updatedUser.avatarHash ?? null,
            avatarMimeType: updatedUser.avatarMimeType ?? null,
            avatarFileSize: updatedUser.avatarFileSize ?? null,
            avatarUpdatedAt: updatedUser.avatarUpdatedAt ?? null
        };
        void this.#renderCurrentUser(updatedUser, requestContext);
        this.#deps.dispatchProfileEvent('user-avatar-updated', updatePayload);
        return updatedUser;
    }

    async uploadUserAvatar(file) {
        this.#assertUsable();
        if (!file) return false;
        const allowedTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
        if (!allowedTypes.has(file.type)) {
            this.#setStatus('Avatar must be PNG, JPEG, or WEBP.', 'error');
            return false;
        }
        if (file.size > 2 * 1024 * 1024) {
            this.#setStatus('Avatar must be 2MB or smaller.', 'error');
            return false;
        }
        const currentUser = this.#deps.getCurrentUser();
        if (!currentUser) throw new Error('Avatar upload requires an authenticated user');
        const context = this.#ensureUserContext(currentUser);
        this.#setAvatarControlsDisabled(true);
        this.#setStatus('Uploading avatar...', 'info');
        const formData = this.#deps.createFormData();
        formData.append('avatar', file);
        try {
            const response = await this.#fetch('avatar-upload', this.#deps.getServerAuthUrl('/api/profile/avatar'), {
                method: 'POST',
                credentials: 'omit',
                headers: this.#buildAuthHeaders(),
                body: formData
            }, context);
            const payload = await response.json().catch(() => ({}));
            if (!response.ok) throw Object.assign(new Error(payload?.error || 'Failed to upload avatar'), { code: payload?.code });
            if (!this.#isCurrent(context)) return false;
            this.#applyCanonicalAvatarResponse(payload, 'Avatar upload response user', context);
            this.#setStatus('Avatar updated.', 'success');
            return true;
        } catch (error) {
            if (isAbortError(error) || !this.#isCurrent(context)) return false;
            this.#state.lastError = 'avatar-upload-failed';
            const level = isExpectedPreconditionError(error) ? 'debug' : 'error';
            this.#deps.logger?.client?.[level]('[AuthProfileOwner] Avatar upload failed', error);
            this.#setStatus(resolveErrorMessage(error, 'Failed to upload avatar.'), 'error');
            return false;
        } finally {
            if (this.#isCurrent(context)) this.#setAvatarControlsDisabled(false);
            const input = this.#element('avatarFileInput');
            if (input) input.value = '';
        }
    }

    async removeUserAvatar() {
        this.#assertUsable();
        const currentUser = this.#deps.getCurrentUser();
        if (!currentUser) throw new Error('Avatar removal requires an authenticated user');
        const context = this.#ensureUserContext(currentUser);
        this.#setAvatarControlsDisabled(true);
        this.#setStatus('Removing avatar...', 'info');
        try {
            const response = await this.#fetch('avatar-remove', this.#deps.getServerAuthUrl('/api/profile/avatar'), {
                method: 'DELETE',
                credentials: 'omit',
                headers: this.#buildAuthHeaders('application/json')
            }, context);
            const payload = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(payload?.error || 'Failed to remove avatar');
            if (!this.#isCurrent(context)) return false;
            this.#applyCanonicalAvatarResponse({ ...payload, avatar: null }, 'Avatar removal response user', context);
            this.#setStatus('Avatar removed.', 'success');
            return true;
        } catch (error) {
            if (isAbortError(error) || !this.#isCurrent(context)) return false;
            this.#state.lastError = 'avatar-remove-failed';
            this.#deps.logger?.client?.error('[AuthProfileOwner] Avatar removal failed', error);
            this.#setStatus(resolveErrorMessage(error, 'Failed to remove avatar.'), 'error');
            return false;
        } finally {
            if (this.#isCurrent(context)) this.#setAvatarControlsDisabled(false);
            const input = this.#element('avatarFileInput');
            if (input) input.value = '';
        }
    }

    async updateDisplayName(newName) {
        this.#assertUsable();
        const displayName = normalizeOptionalText(newName);
        if (!displayName) throw new Error('Display name is required');
        const currentUser = this.#deps.getCurrentUser();
        if (!currentUser) throw new Error('Display-name update requires an authenticated user');
        const context = this.#ensureUserContext(currentUser);
        try {
            const response = await this.#fetch('display-name-update', this.#deps.getServerAuthUrl('/api/profile'), {
                method: 'PUT',
                credentials: 'omit',
                headers: {
                    ...this.#buildAuthHeaders('application/json'),
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ displayName })
            }, context);
            if (!response.ok) {
                const payload = await response.json().catch(() => ({}));
                throw new Error(payload?.error || 'Failed to update profile');
            }
            const payload = await response.json();
            if (!this.#isCurrent(context)) return false;
            const updatedUser = this.#setCanonicalUser(normalizeCanonicalAuthUser(payload?.user, {
                baseUser: currentUser,
                requireId: true,
                context: 'Profile update response user'
            }), 'Profile update response user');
            const resolvedDisplayName = resolvePreferredDisplayName(updatedUser);
            void this.#renderCurrentUser(updatedUser, context);
            this.#deps.dispatchProfileEvent('user-display-name-updated', {
                userId: updatedUser.id,
                displayName: resolvedDisplayName
            });
            return true;
        } catch (error) {
            if (isAbortError(error) || !this.#isCurrent(context)) return false;
            this.#state.lastError = 'display-name-update-failed';
            throw error;
        }
    }

    #handleEditDisplayName(event) {
        event?.preventDefault?.();
        this.showEditDisplayNameModal();
    }

    #handleCancelDisplayName(event) {
        event?.preventDefault?.();
        const modal = this.#element('editDisplayNameModal');
        if (modal) modal.style.display = 'none';
    }

    async #handleSaveDisplayName(event) {
        event?.preventDefault?.();
        const input = this.#element('newDisplayNameInput');
        const status = this.#element('editDisplayNameStatus');
        const button = this.#element('btn_saveDisplayName');
        const displayName = normalizeOptionalText(input?.value);
        if (!displayName) {
            if (status) {
                status.textContent = 'Please enter a display name.';
                status.className = 'status-text error';
            }
            return;
        }
        if (button) button.disabled = true;
        try {
            const updated = await this.updateDisplayName(displayName);
            if (updated) {
                const modal = this.#element('editDisplayNameModal');
                if (modal) modal.style.display = 'none';
            }
        } catch (error) {
            if (status) {
                status.textContent = resolveErrorMessage(error, 'Failed to update display name.');
                status.className = 'status-text error';
            }
        } finally {
            if (button) button.disabled = false;
        }
    }

    #handleAvatarClick(event) {
        const input = event?.currentTarget;
        if (this.#state.avatarBusy) {
            event?.preventDefault?.();
            return;
        }
        this.#setStatus('');
        if (input) input.value = '';
    }

    async #handleAvatarChange(event) {
        const input = event?.currentTarget;
        if (!input) return;
        if (this.#state.avatarBusy) {
            input.value = '';
            return;
        }
        const file = input.files?.[0] || null;
        input.value = '';
        if (!file) return;
        await this.uploadUserAvatar(file);
        input.value = '';
    }

    async #handleRemoveAvatar(event) {
        event?.preventDefault?.();
        if (this.#state.avatarBusy) return;
        await this.removeUserAvatar();
    }

    getDiagnostics() {
        return Object.freeze({
            source: 'auth-profile-owner',
            installed: this.#state.installed,
            destroyed: this.#state.destroyed,
            generation: this.#state.generation,
            currentUserId: this.#state.contextUserId,
            listenerCount: this.#state.bindings.length,
            requestCount: this.#state.controllers.size,
            inFlightKinds: Object.freeze(Array.from(this.#state.inFlightKinds).sort()),
            avatarBusy: this.#state.avatarBusy,
            ownsBlobUrl: Boolean(this.#state.ownedBlobUrl),
            lastStatus: this.#state.lastStatus,
            lastError: this.#state.lastError
        });
    }

    stop() {
        this.clearPresentation();
    }

    destroy() {
        if (this.#state.destroyed) return;
        this.clearPresentation();
        this.#state.destroyed = true;
    }
}
