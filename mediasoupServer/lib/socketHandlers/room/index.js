import ListPrivateRoomPendingInvitesHandler from './ListPrivateRoomPendingInvitesHandler.js';
import EndPendingPrivateRoomInviteHandler from './EndPendingPrivateRoomInviteHandler.js';
import RenamePrivateRoomHandler from './RenamePrivateRoomHandler.js';
import RoomListHandler from './RoomListHandler.js';
import RoomJoinHandler from './RoomJoinHandler.js';
import AdminRoomCreateHandler from './AdminRoomCreateHandler.js';
import ReservePrivateConversationHandler from './ReservePrivateConversationHandler.js';
import CreateReservedRoomAdmissionAuthorizationChallengesHandler from './CreateReservedRoomAdmissionAuthorizationChallengesHandler.js';
import StoreReservedRoomAdmissionAuthorizationsHandler from './StoreReservedRoomAdmissionAuthorizationsHandler.js';
import CreatePrivateRoomAdmissionAuthorizationChallengesHandler from './CreatePrivateRoomAdmissionAuthorizationChallengesHandler.js';
import ListPendingPrivateRoomInvitesHandler from './ListPendingPrivateRoomInvitesHandler.js';
import AddPrivateRoomMemberHandler from './AddPrivateRoomMemberHandler.js';
import PreparePrivateRoomPurgeHandler from './PreparePrivateRoomPurgeHandler.js';
import ConfirmPrivateRoomPurgeHandler from './ConfirmPrivateRoomPurgeHandler.js';

export const ROOM_MESSAGE_TYPES = [
    'listPrivateRoomPendingInvites',
    'endPendingPrivateRoomInvite',
    'renamePrivateRoom',
    'getAllRooms',
    'join',
    'adminCreateRoom',
    'reservePrivateConversation',
    'createReservedRoomAdmissionAuthorizationChallenges',
    'storeReservedRoomAdmissionAuthorizations',
    'createPrivateRoomAdmissionAuthorizationChallenges',
    'listPendingPrivateRoomInvites',
    'addPrivateRoomMember',
    'preparePrivateRoomPurge',
    'confirmPrivateRoomPurge'
];

/**
 * Register all room-related WebSocket handlers with the router
 * 
 * @param {Object} router - WebSocket message router
 */
export function registerRoomHandlers(router) {
    router.registerHandler('listPrivateRoomPendingInvites', new ListPrivateRoomPendingInvitesHandler());
    router.registerHandler('endPendingPrivateRoomInvite', new EndPendingPrivateRoomInviteHandler());
    router.registerHandler('renamePrivateRoom', new RenamePrivateRoomHandler());
    // Room listing handler
    router.registerHandler('getAllRooms', new RoomListHandler());
    
    // Room joining handler
    router.registerHandler('join', new RoomJoinHandler());
    
    // Admin room creation handler
    router.registerHandler('adminCreateRoom', new AdminRoomCreateHandler());

    // private conversation reserve step; finalize happens after MLS bootstrap proof.
    router.registerHandler('reservePrivateConversation', new ReservePrivateConversationHandler());

    // Owner-device challenge bytes for reserve-time room-admission authorizations.
    router.registerHandler('createReservedRoomAdmissionAuthorizationChallenges', new CreateReservedRoomAdmissionAuthorizationChallengesHandler());

    // Owner-signed grant storage must complete before the reserved private-room MLS group is created.
    router.registerHandler('storeReservedRoomAdmissionAuthorizations', new StoreReservedRoomAdmissionAuthorizationsHandler());

    // Owner-device challenge bytes for finalized-room admission authorizations.
    router.registerHandler('createPrivateRoomAdmissionAuthorizationChallenges', new CreatePrivateRoomAdmissionAuthorizationChallengesHandler());

    // Target-only pending invite inbox. The DTO exposes opaque authorizationId only.
    router.registerHandler('listPendingPrivateRoomInvites', new ListPendingPrivateRoomInvitesHandler());


    // Finalized-room durable admission-authorization storage.
    router.registerHandler('addPrivateRoomMember', new AddPrivateRoomMemberHandler());


    // short-lived zero-crypto destructive purge confirmation preparation.
    router.registerHandler('preparePrivateRoomPurge', new PreparePrivateRoomPurgeHandler());

    // explicit zero-crypto destructive private-room purge.
    router.registerHandler('confirmPrivateRoomPurge', new ConfirmPrivateRoomPurgeHandler());

    return ROOM_MESSAGE_TYPES.map((event) => ({ event }));
}

export {
    ListPrivateRoomPendingInvitesHandler,
    EndPendingPrivateRoomInviteHandler,
    RenamePrivateRoomHandler,
    RoomListHandler,
    RoomJoinHandler,
    AdminRoomCreateHandler,
    ReservePrivateConversationHandler,
    CreateReservedRoomAdmissionAuthorizationChallengesHandler,
    StoreReservedRoomAdmissionAuthorizationsHandler,
    CreatePrivateRoomAdmissionAuthorizationChallengesHandler,
    ListPendingPrivateRoomInvitesHandler,
    AddPrivateRoomMemberHandler,
    PreparePrivateRoomPurgeHandler,
    ConfirmPrivateRoomPurgeHandler
};

export default registerRoomHandlers;
