import { isPlainObject, requirePlainObject, requireString } from './contracts.js';
import { createRoomMlsLocalStateLostError, createRoomMlsSyncPendingError } from './errors.js';
import { roomMlsStateAvailable } from '../../../shared/e2eeDeliveryContract.mjs';

function markDeliveryTraceAt(trace, fieldName, atMs) {
    if (!trace || typeof trace !== 'object' || Array.isArray(trace)) {
        return;
    }
    trace[fieldName] = atMs;
}

export class RoomContextResolver {
    constructor({ getMLSGroupManager, getIdentity, buildBase } = {}) {
        if (typeof getMLSGroupManager !== 'function') {
            throw new Error('[RoomContextResolver] getMLSGroupManager is required');
        }
        if (typeof getIdentity !== 'function') {
            throw new Error('[RoomContextResolver] getIdentity is required');
        }
        if (typeof buildBase !== 'function') {
            throw new Error('[RoomContextResolver] buildBase is required');
        }
        this._getMLSGroupManager = getMLSGroupManager;
        this._getIdentity = getIdentity;
        this._buildBase = buildBase;
    }

    async resolve(roomId, options = {}) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const mlsGroupManager = this._getMLSGroupManager();
        let state = null;
        const catchUp = await mlsGroupManager.catchUpRoomConversationMls(normalizedRoomId, {
            reason: options.reason || 'encrypted-room-runtime',
            ...(options.includeCurrentEpoch === true ? { includeCurrentEpoch: true } : {}),
            connectionLease: options.connectionLease
        });
        if (catchUp.outcome === 'refused' || catchUp.outcome === 'cancelled') return catchUp;
        state = catchUp.value.state;
        const group = state.group;
        if (!group) {
            throw new Error('[ConversationCryptoManager] room MLS group is unavailable');
        }
        const identityAuthorityValue = state.preparedContext?.identityAuthority;
        if (!isPlainObject(identityAuthorityValue) && state.requesterMembership?.memberState !== 'active') {
            throw createRoomMlsLocalStateLostError({
                roomId: normalizedRoomId,
                mlsGroupId: group.mlsGroupId,
                reason: 'room-context-requester-leaf-not-active'
            });
        }
        const identityAuthority = requirePlainObject(identityAuthorityValue, 'room MLS identityAuthority');
        const { scope, worker } = this._getIdentity();
        return roomMlsStateAvailable({
            roomId: normalizedRoomId,
            group,
            identityAuthority,
            membership: state.requesterMembership || null,
            scope,
            worker,
            base: this._buildBase(scope),
            mlsGroupManager
        });
    }

    local(roomId) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const mlsGroupManager = this._getMLSGroupManager();
        const { scope, worker } = this._getIdentity();
        const cachedState = typeof mlsGroupManager.getCachedRoomConversationMlsState === 'function'
            ? mlsGroupManager.getCachedRoomConversationMlsState(normalizedRoomId)
            : null;
        return {
            roomId: normalizedRoomId,
            group: cachedState?.group || null,
            identityAuthority: cachedState?.preparedContext?.identityAuthority || null,
            membership: cachedState?.requesterMembership || null,
            scope,
            worker,
            base: this._buildBase(scope),
            mlsGroupManager
        };
    }

    cachedForRead(roomId) {
        const normalizedRoomId = requireString(roomId, 'roomId');
        const mlsGroupManager = this._getMLSGroupManager();
        const { scope, worker } = this._getIdentity();
        const cachedState = typeof mlsGroupManager.getCachedRoomConversationMlsState === 'function'
            ? mlsGroupManager.getCachedRoomConversationMlsState(normalizedRoomId)
            : null;
        if (!this._cachedStateIsLocallyCoherent(cachedState, normalizedRoomId, scope)) {
            return null;
        }
        return this._contextFromRoomMlsState({
            roomId: normalizedRoomId,
            state: cachedState,
            scope,
            worker,
            mlsGroupManager,
            sendContextSource: 'cache'
        });
    }

    async resolveSend(roomId, reason, deliveryTrace = null, options = {}) {
        if (deliveryTrace && typeof deliveryTrace === 'object' && !Array.isArray(deliveryTrace)) {
            delete deliveryTrace.sendContextSource;
            delete deliveryTrace.sendContextCacheResolutionStartedAtMs;
            delete deliveryTrace.sendContextCacheResolutionFinishedAtMs;
            delete deliveryTrace.sendContextCatchUpResolutionStartedAtMs;
            delete deliveryTrace.sendContextCatchUpResolutionFinishedAtMs;
        }
        const normalizedRoomId = requireString(roomId, 'roomId');
        const mlsGroupManager = this._getMLSGroupManager();
        const { scope, worker } = this._getIdentity();
        let cachedState = null;
        markDeliveryTraceAt(deliveryTrace, 'sendContextCacheResolutionStartedAtMs', Date.now());
        if (typeof mlsGroupManager.getCachedRoomConversationMlsState === 'function') {
            cachedState = mlsGroupManager.getCachedRoomConversationMlsState(normalizedRoomId);
        }
        markDeliveryTraceAt(deliveryTrace, 'sendContextCacheResolutionFinishedAtMs', Date.now());
        if (!this._cachedStateIsLocallyCoherent(cachedState, normalizedRoomId, scope)) {
            if (typeof mlsGroupManager.catchUpRoomConversationMls !== 'function') {
                throw new Error('[ConversationCryptoManager] MLSGroupManager.catchUpRoomConversationMls is required for send context resolution');
            }
            markDeliveryTraceAt(deliveryTrace, 'sendContextCatchUpResolutionStartedAtMs', Date.now());
            const catchUp = await mlsGroupManager.catchUpRoomConversationMls(normalizedRoomId, { reason, connectionLease: options.connectionLease });
            markDeliveryTraceAt(deliveryTrace, 'sendContextCatchUpResolutionFinishedAtMs', Date.now());
            if (catchUp.outcome === 'refused' || catchUp.outcome === 'cancelled') return catchUp;
            cachedState = catchUp.value.state;
            if (!this._cachedStateIsLocallyCoherent(cachedState, normalizedRoomId, scope)) {
                throw createRoomMlsSyncPendingError({ roomId: normalizedRoomId, reason });
            }
            if (deliveryTrace) {
                deliveryTrace.sendContextSource = 'catch-up';
            }
        } else if (deliveryTrace) {
            deliveryTrace.sendContextSource = 'cache';
        }
        return roomMlsStateAvailable(this._contextFromRoomMlsState({
            roomId: normalizedRoomId,
            state: cachedState,
            scope,
            worker,
            mlsGroupManager,
            sendContextSource: deliveryTrace?.sendContextSource || 'cache'
        }));
    }

    localTyping(roomId) {
        const context = this.local(roomId);
        const normalizedRoomId = requireString(context.roomId, 'roomId');
        const group = requirePlainObject(context.group, 'local typing room MLS group');
        const identityAuthority = requirePlainObject(context.identityAuthority, 'local typing room MLS identityAuthority');
        const membership = requirePlainObject(context.membership, 'local typing room membership');
        if (
            group.roomId !== normalizedRoomId ||
            group.serverProfileId !== context.scope.serverProfileId ||
            !group.mlsGroupId ||
            group.groupContext?.roomId !== normalizedRoomId ||
            group.groupContext?.serverProfileId !== context.scope.serverProfileId ||
            group.groupContext?.mlsGroupId !== group.mlsGroupId ||
            identityAuthority.roomId !== normalizedRoomId ||
            identityAuthority.serverProfileId !== context.scope.serverProfileId ||
            membership.memberState !== 'active' ||
            membership.mlsGroupId !== group.mlsGroupId
        ) {
            throw new Error('[ConversationCryptoManager] local typing room MLS context is not active for this room');
        }
        return context;
    }

    _cachedStateIsLocallyCoherent(state, normalizedRoomId, scope) {
        if (!isPlainObject(state)) {
            return false;
        }
        if (state.roomId !== normalizedRoomId || state.serverProfileId !== scope.serverProfileId) {
            return false;
        }
        if (state.requesterDeviceId !== scope.deviceId) {
            return false;
        }
        const group = state.group;
        const preparedContext = state.preparedContext;
        const identityAuthority = preparedContext?.identityAuthority;
        const membership = state.requesterMembership;
        if (!isPlainObject(group) || !isPlainObject(preparedContext) || !isPlainObject(identityAuthority)) {
            return false;
        }
        if (
            group.roomId !== normalizedRoomId ||
            group.serverProfileId !== scope.serverProfileId ||
            !group.mlsGroupId ||
            group.groupContext?.roomId !== normalizedRoomId ||
            group.groupContext?.serverProfileId !== scope.serverProfileId ||
            group.groupContext?.mlsGroupId !== group.mlsGroupId ||
            preparedContext.groupContext?.roomId !== normalizedRoomId ||
            preparedContext.groupContext?.serverProfileId !== scope.serverProfileId ||
            preparedContext.groupContext?.mlsGroupId !== group.mlsGroupId ||
            identityAuthority.roomId !== normalizedRoomId ||
            identityAuthority.serverProfileId !== scope.serverProfileId
        ) {
            return false;
        }
        if (!isPlainObject(membership) || membership.memberState !== 'active' || membership.mlsGroupId !== group.mlsGroupId) {
            return false;
        }
        const activeMembers = Array.isArray(state.activeMembers) ? state.activeMembers : [];
        const activeMember = activeMembers.find((member) => member?.deviceId === scope.deviceId) || null;
        const authorityDevices = Array.isArray(identityAuthority.devices) ? identityAuthority.devices : [];
        const authorityDevice = authorityDevices.find((device) => device?.deviceId === scope.deviceId) || null;
        if (!activeMember || !authorityDevice || activeMember.leafIndex !== membership.leafIndex) {
            return false;
        }
        if (scope.userId && (activeMember.userId !== scope.userId || authorityDevice.userId !== scope.userId)) {
            return false;
        }
        return activeMember.userId === authorityDevice.userId &&
            activeMember.identityRootPublicKey === authorityDevice.userIdentityPublicKey &&
            activeMember.identityRootGeneration === authorityDevice.userIdentityGeneration;
    }

    _contextFromRoomMlsState({ roomId, state, scope, worker, mlsGroupManager, sendContextSource = null }) {
        const group = state.group;
        if (!group) {
            throw new Error('[ConversationCryptoManager] room MLS group is unavailable');
        }
        const preparedContext = requirePlainObject(state.preparedContext, 'room MLS preparedContext');
        const identityAuthority = requirePlainObject(preparedContext.identityAuthority, 'room MLS identityAuthority');
        return {
            roomId,
            group,
            preparedContext,
            identityAuthority,
            scope,
            worker,
            base: this._buildBase(scope),
            mlsGroupManager,
            sendContextSource
        };
    }
}

export default RoomContextResolver;
