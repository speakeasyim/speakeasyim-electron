import { normalizePrivateRoomReservationRequest } from '../../../shared/roomDtoContract.mjs';

function requireDependency(value, dependencyName) {
    if (!value) {
        throw new Error(`[ClientV2] createPrivateConversationBootstrapService requires ${dependencyName}`);
    }
}

export function createPrivateConversationBootstrapService(options = {}) {
    requireDependency(options.conversationTransport, 'conversationTransport');
    requireDependency(options.syncRuntimeState, 'syncRuntimeState');

    const conversationTransport = options.conversationTransport;
    const syncRuntimeState = options.syncRuntimeState;

    if (typeof syncRuntimeState !== 'function') {
        throw new Error('[ClientV2] createPrivateConversationBootstrapService requires syncRuntimeState');
    }

    async function reservePrivateConversation(options = {}) {
        const request = normalizePrivateRoomReservationRequest(
            options,
            '[ClientV2] private conversation bootstrap reservation request'
        );
        const reservation = await conversationTransport.reservePrivateConversation(request);
        syncRuntimeState();
        return reservation;
    }

    async function createReservedRoomAdmissionAuthorizationChallenges(options = {}) {
        const challengeSet = await conversationTransport.createReservedRoomAdmissionAuthorizationChallenges({
            roomId: options.roomId,
            reserveOperationId: options.reserveOperationId,
            ownerUserId: options.ownerUserId,
            ownerDeviceId: options.ownerDeviceId,
            expectedMlsGroupId: options.expectedMlsGroupId,
            expectedReservations: options.expectedReservations
        });
        syncRuntimeState();
        return challengeSet;
    }

    async function storeReservedRoomAdmissionAuthorizations(options = {}) {
        const stored = await conversationTransport.storeReservedRoomAdmissionAuthorizations({
            roomId: options.roomId,
            reserveOperationId: options.reserveOperationId,
            authorizationOperationId: options.authorizationOperationId,
            ownerDeviceId: options.ownerDeviceId,
            signedRoomAdmissionAuthorizations: options.signedRoomAdmissionAuthorizations
        });
        syncRuntimeState();
        return stored;
    }

    return Object.freeze({
        reservePrivateConversation,
        createReservedRoomAdmissionAuthorizationChallenges,
        storeReservedRoomAdmissionAuthorizations
    });
}
