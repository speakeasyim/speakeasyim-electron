import { isLocalHistoryConversation } from '../core/appStore/conversationsReducer.js';
import { normalizeId } from '../core/appStore/internal.js';
import { isExpectedPreconditionError } from '../shared/preconditionErrorCodes.js';

export function createRoomChatPolicyOwner({ store, browserRuntime, socketGateway, connectionReadyEventName, getChatPermissions }) {
    if (!store || !browserRuntime || !socketGateway || !connectionReadyEventName || typeof getChatPermissions !== 'function') throw new TypeError('Room chat policy owner requires its dependencies');
    let stopped = false;
    let unsubscribe;
    let lastKey;
    function readableActiveRoom(state) {
        const roomId = normalizeId(state?.conversations?.activeRoomId);
        return roomId && !isLocalHistoryConversation(state.conversations.byId?.[roomId]) ? roomId : null;
    }
    async function refresh(roomId) {
        try {
            await getChatPermissions({ roomId });
        } catch (error) {
            if (stopped) return;
            console[isExpectedPreconditionError(error) ? 'debug' : 'error']('[ClientV2] Room chat policy refresh failed', error);
        }
    }
    function socketAvailable() {
        const { attached, healthy } = socketGateway.getState();
        return attached === true && healthy === true;
    }
    function handleStoreChanged() {
        const state = store.getState();
        const roomId = readableActiveRoom(state);
        const key = `${normalizeId(state?.serverProfiles?.activeProfileId)}|${roomId}`;
        if (key === lastKey) return;
        lastKey = key;
        if (roomId && socketAvailable()) refresh(roomId);
    }
    async function handleConnectionReady(event) {
        const generation = Number(event?.detail?.connectionGeneration);
        const state = store.getState();
        if (stopped || !socketGateway.isConnectionGenerationCurrent(generation) || normalizeId(event.detail.clientProfileId) !== normalizeId(state?.serverProfiles?.activeProfileId)) return;
        store.dispatch({ type: 'conversations/chatPolicyUnconfirmed' });
        const active = readableActiveRoom(store.getState());
        const others = Object.values(store.getState().conversations?.byId ?? {}).filter((conversation) => conversation.chatPolicy && conversation.roomId !== active && !isLocalHistoryConversation(conversation)).map((conversation) => conversation.roomId);
        for (const roomId of active ? [active, ...others] : others) {
            if (stopped || !socketGateway.isConnectionGenerationCurrent(generation)) return;
            await refresh(roomId);
        }
    }
    return {
        start() {
            unsubscribe = store.subscribe(handleStoreChanged);
            browserRuntime.addEventListener(connectionReadyEventName, handleConnectionReady);
            handleStoreChanged();
        },
        stop() {
            stopped = true;
            unsubscribe();
            browserRuntime.removeEventListener(connectionReadyEventName, handleConnectionReady);
        }
    };
}
