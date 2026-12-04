import { ROOM_CLASSIFICATION_UNAVAILABLE_CODE } from './plaintextForumWriteAdmission.js';
import { isExpectedPreconditionError, FORUM_TARGET_UNAVAILABLE_CODE, ROOM_CLASSIFICATION_REFUSED_CODE, CONVERSATION_REPLY_REFUSED_CODE, RETAINED_ROOM_HISTORY_PENDING_CODE, ATTACHMENT_NOT_FOUND_CODE, DEVICE_REVOKED_CODE, DEVICE_ACCESS_REFUSAL_CODES } from './preconditionErrorCodes.js';
import { ATTACHMENT_UPLOAD_REFUSAL_CODES, CONVERSATION_ACCESS_DENIED_CODE, ROOM_MLS_STATE_REFUSAL_CODES, ROOM_MEMBER_REMOVED_CODE } from '../../../shared/e2eeDeliveryContract.mjs';
import { ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING_CODE } from '../../../shared/roomAuthorityTransitionContract.mjs';
import { AUTH_LOGIN_FAILURE_CODES } from '../../../shared/authLoginFailureContract.mjs';
import { ROOM_MEMBER_REMOVED_REFUSAL_REASON, ROOM_MEMBER_REMOVED_MEDIA_MESSAGE } from '../../../shared/mediaOperationRefusalContract.mjs';

const notice = (text, temporary = false) => Object.freeze({ text, temporary });
const connectionUnavailableCopy = notice("Couldn't reach the server. Check your connection, then try again.", true);
const refusalCopy = Object.freeze({
    [CONVERSATION_REPLY_REFUSED_CODE]: notice("The server's answer didn't match what you asked for, so Speakeasy didn't apply it and closed the connection. Nothing was changed."),
    SOCKET_SEND_UNAVAILABLE: connectionUnavailableCopy,
    CLIENT_V2_SOCKET_TRANSPORT_UNAVAILABLE: connectionUnavailableCopy,
    CLIENT_V2_SOCKET_CONNECTION_STALE: connectionUnavailableCopy,
    PRIVATE_ROOM_ADMISSION_OWNER_NOT_ACTIVE_OWNER: notice('Only a conversation owner can manage pending invitations.'),
    PRIVATE_ROOM_ADMISSION_NOT_PENDING: notice('This invitation has already ended.'),
    PRIVATE_ROOM_ADMISSION_ALREADY_ACCEPTED: notice('This invitation was already accepted.'),
    PRIVATE_ROOM_ADMISSION_END_FORBIDDEN: notice('Only the invited person or a conversation owner can end this invitation.'),
    [ROOM_CLASSIFICATION_UNAVAILABLE_CODE]: notice('Forum posting is temporarily paused because this device could not read its saved room privacy or encryption data. Your draft is kept. Retry to check again.', true),
    [FORUM_TARGET_UNAVAILABLE_CODE]: notice('This board or thread is not available on this device. Reopen the forum and try again. Your draft is kept.', true),
    [ROOM_CLASSIFICATION_REFUSED_CODE]: notice('The server now lists this conversation as a different kind of room. Speakeasy kept it end-to-end encrypted and stopped sending to it. Messages already on this device stay here.'),
    [ROOM_MEMBER_REMOVED_CODE]: notice('You were removed from this room. Messages already on this device stay here. Ask a room admin to add you back.'),
    [ATTACHMENT_UPLOAD_REFUSAL_CODES.storageFull]: notice('The server is out of upload space. Ask an admin to free space or raise the upload quota.'),
    OUTBOX_DISCARD_PARENT_UNCONFIRMED: notice('The attachment message may already have been sent. Retry to check delivery before discarding.'),
    OUTBOX_DELIVERY_UNCONFIRMED: notice('This message may already have been sent. Retry to check delivery before discarding.'),
    OUTBOX_NOT_PENDING: notice('This saved message has already been sent or discarded.'),
    OUTBOX_CHANGED: notice('This saved message changed while you were using it. Try again.', true),
    OUTBOX_STORAGE_FULL: notice("Couldn't save this message to send later — free up space or remove the attachment."),
    OUTBOX_WRITE_FAILED: notice('Could not save on this device. Your text has not been cleared.'),
    CONVERSATION_ACCESS_DENIED: notice('You no longer have access to this conversation. Ask its owner or an admin to add you again.'),
    E2EE_ROOM_AUTHORITY_RETIRED: notice('This conversation is reconnecting. Try again in a moment.', true),
    [DEVICE_REVOKED_CODE]: notice("This device was removed from your account, so it can't change this conversation."),
    E2EE_DEVICE_PENDING_LINK: notice('Link this device before sending messages.'),
    E2EE_ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING: notice('Your device change is still finishing. Try again in a moment.', true)
});

export function describeConversationReplyRefusal() {
    return refusalCopy[CONVERSATION_REPLY_REFUSED_CODE];
}

export function describeSendFailure(error) {
    if (error?.code === 'E2EE_SEND_READINESS_REQUIRED' && error.readiness?.recoveryRequired?.reason === 'pending-link') {
        return refusalCopy.E2EE_DEVICE_PENDING_LINK;
    }
    if (Object.hasOwn(refusalCopy, error?.code)) return refusalCopy[error.code];
    if (error?.code === 'E2EE_SEND_READINESS_REQUIRED' && error.readiness?.status === 'recovery-required') {
        return notice('Recover your encrypted chat before sending messages.');
    }
    if (['E2EE_CONVERSATION_LOCAL_STATE_LOST', 'E2EE_CONVERSATION_SYNC_PENDING'].includes(error?.code)) {
        return notice('This conversation is still being secured. Try again in a moment.', true);
    }
    if (['E2EE_SEND_READINESS_REQUIRED', 'E2EE_DEVICE_IDENTITY_NOT_READY'].includes(error?.code)) {
        return notice('This device is still getting ready to send messages. Try again in a moment.', true);
    }
    if (['OFFLINE', 'SOCKET_SEND_UNAVAILABLE', 'CLIENT_V2_SOCKET_TRANSPORT_UNAVAILABLE', 'CLIENT_V2_SOCKET_CONNECTION_STALE', 'ETIMEDOUT'].includes(error?.code) || error?.name === 'TimeoutError') {
        return notice("Couldn't reach the server. Check your connection, then try again.", true);
    }
    return notice("This message couldn't be sent.");
}

export function describeConversationRefusal(result) {
    if (result?.outcome === 'refused' && result.code === 'CHAT_MESSAGE_TOO_LONG' && typeof result.message === 'string' && result.message) return notice(result.message);
    if (result?.outcome !== 'refused' || ![...ROOM_MLS_STATE_REFUSAL_CODES, ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING_CODE, ROOM_MEMBER_REMOVED_CODE, ROOM_CLASSIFICATION_REFUSED_CODE, ROOM_CLASSIFICATION_UNAVAILABLE_CODE, FORUM_TARGET_UNAVAILABLE_CODE, 'OUTBOX_STORAGE_FULL', 'OUTBOX_WRITE_FAILED', 'OUTBOX_DISCARD_PARENT_UNCONFIRMED', 'OUTBOX_DELIVERY_UNCONFIRMED', 'OUTBOX_NOT_PENDING', 'OUTBOX_CHANGED', 'E2EE_DEVICE_PENDING_LINK', 'PRIVATE_ROOM_ADMISSION_NOT_PENDING', 'PRIVATE_ROOM_ADMISSION_ALREADY_ACCEPTED', 'PRIVATE_ROOM_ADMISSION_END_FORBIDDEN', 'PRIVATE_ROOM_ADMISSION_OWNER_NOT_ACTIVE_OWNER', 'SOCKET_SEND_UNAVAILABLE', 'CLIENT_V2_SOCKET_TRANSPORT_UNAVAILABLE', 'CLIENT_V2_SOCKET_CONNECTION_STALE'].includes(result.code)) {
        throw new TypeError('Unknown conversation refusal');
    }
    return refusalCopy[result.code];
}

const inviteAccessDeniedCopy = notice("Your account can't join conversations on this server yet, so the invitation is kept until a server admin updates your account.");

export function describeInviteAcceptRefusal(result) {
    if (result?.outcome === 'refused' && result.code === CONVERSATION_ACCESS_DENIED_CODE) return inviteAccessDeniedCopy;
    return describeConversationRefusal(result);
}

export function describeBlockedConversation({ status, code, roomType = null }) {
    if (status === 'sync_pending') return Object.freeze({ ...notice('Securing this conversation… encrypted history and sending are paused.', true), action: null });
    if (status === 'access_lost') {
        if (code === ROOM_MEMBER_REMOVED_CODE && roomType === 'text') return Object.freeze({
            ...notice('You were removed from this room. You can still read messages sent before your removal on all your devices, even ones that were offline. Ask a room admin to add you back.'), action: null
        });
        const copy = describeConversationRefusal({ outcome: 'refused', code });
        return Object.freeze({ ...copy, action: copy.temporary ? 'retry' : null });
    }
    if (['local_state_lost', 'reset_required'].includes(status)) return Object.freeze({ ...notice('This device is rebuilding its encryption for this conversation. It reopens on its own; you can also try now.', true), action: 'retry' });
    throw new TypeError('Unknown blocked conversation status');
}

export function describeVoiceCommandResult(result, action) {
    if (!['join', 'leave', 'watch-webcam'].includes(action) || !result) throw new TypeError('Invalid voice command result');
    const { disposition, reason } = result;
    if (['applied', 'cancelled', 'already-retired', 'retirement-pending'].includes(disposition)) return null;
    if (disposition === 'retirement-failed' && action === 'leave') return null;
    const webcam = action === 'watch-webcam';
    if (disposition === 'refused') {
        const copies = {
            'connection-unavailable': notice("You're not connected to the server. Reconnect, then try again.", true),
            'identity-unavailable': notice('Still signing in. Try again in a moment.', true),
            'local-media-retirement-unsafe': notice('Still leaving your previous call. Try again in a moment.', true),
            'server-refused': notice(webcam ? "You can't watch this webcam." : "You don't have permission to join this room."),
            'access-denied': notice(webcam ? "You can't watch this webcam." : "You don't have permission to join this room."),
            [ROOM_MEMBER_REMOVED_REFUSAL_REASON]: notice(ROOM_MEMBER_REMOVED_MEDIA_MESSAGE),
            'capacity-reached': notice('This room is full. Try again when someone leaves.', true),
            'rate-limited': notice('Too many attempts. Wait a moment, then try again.', true),
            'target-gone': notice(webcam ? 'This webcam is no longer available.' : 'This room is no longer available.'),
            'target-unavailable': notice(webcam ? 'This webcam is no longer available.' : 'This room is no longer available.'),
            'media-not-applicable': notice("This room doesn't support voice."),
            'unsupported-capability': notice("This device can't join this call."),
            'unsupported-client': notice("This device can't join this call."),
            'room-classification-refused': notice("The server now lists this voice room as a different kind of room. Speakeasy won't join it until the server lists it as an encrypted voice room again.")
        };
        if (['superseded', 'connection-retired', 'consumer-unavailable', 'publisher-active', 'publication-authority-retired'].includes(reason)) return notice('The call changed while joining. Try again.', true);
        if (Object.hasOwn(copies, reason)) return copies[reason];
        throw new TypeError('Unknown voice refusal reason');
    }
    if (disposition === 'not-ready') return notice("This room's encryption is still being set up. Try again in a moment.", true);
    if (disposition === 'target-gone') return notice(reason === 'room-keys-ended' ? "The call's encryption ended. Join again to continue." : webcam ? 'This webcam is no longer available.' : 'This room is no longer available.');
    if (disposition === 'failed') return notice(webcam ? 'Unable to watch this webcam. Check your connection, then try again.' : "Couldn't join the call. Check your connection and try again.", true);
    throw new TypeError('Unknown voice disposition');
}

export function describeVoiceSessionEnded(reason) {
    const copies = {
        'room-access-revoked': 'You no longer have access to this room.',
        'private-room-member-removed': 'You were removed from this conversation.',
        'private-room-member-left': 'You left this conversation on another device.',
        'account-deletion-requested': 'Your account is being deleted.',
        'users-deleted': 'Your account is being deleted.',
        'identity-replaced': "Your account's security keys changed. Join again to continue.",
        'identity-replacement-abandoned': "Your account's security keys changed. Join again to continue.",
        'device-revoked': 'This device was removed from your account.',
        'device-certificate-revoked': 'This device was removed from your account.',
        'device-trust-revoked': 'This device was removed from your account.',
        'room-mls-leaf-removed': "This device left the room's encryption group. Join again to continue.",
        'room-deleted': 'This room was deleted.'
    };
    if (!Object.hasOwn(copies, reason)) throw new TypeError('Unknown voice session end reason');
    return notice(`${copies[reason]} The call ended.`);
}

export function describeSignInFailure({ code, message }) {
    if ((code !== null && !AUTH_LOGIN_FAILURE_CODES.includes(code)) || typeof message !== 'string' || !message.trim()) throw new TypeError('Invalid sign-in failure');
    if (['AUTH_SERVER_UNREACHABLE', 'AUTH_SERVER_UNAVAILABLE'].includes(code)) return notice("Can't reach the server right now. It may be restarting. Check your connection and try again in a moment.", true);
    if (code === 'AUTH_RATE_LIMITED') return notice('Too many sign-in attempts. Wait a minute, then try again.', true);
    if (code === 'AUTH_SERVER_CERTIFICATE_REJECTED') return notice("This server's security certificate was not accepted. Contact the server's administrator.");
    return notice(message);
}

const fileAccessLostCopy = notice('You no longer have access to this file.');
const fileUnavailableCopy = notice('This file is no longer available.');

export function describeAttachmentDownloadFailure(error) {
    if (error instanceof TypeError || error?.code === 'OFFLINE') return notice("Download failed: you're offline or the server can't be reached. Try again.", true);
    const forbidden = error?.code === 'ATTACHMENT_HTTP_STATUS' && error.status === 403;
    const code = forbidden ? error.serverCode : error?.code;
    if (DEVICE_ACCESS_REFUSAL_CODES.has(code)) return notice('This device no longer has access to this file. Open it on a trusted device.');
    if (code === CONVERSATION_ACCESS_DENIED_CODE && error.details?.reason === ROOM_MEMBER_REMOVED_REFUSAL_REASON) return refusalCopy[ROOM_MEMBER_REMOVED_CODE];
    if (forbidden || code === CONVERSATION_ACCESS_DENIED_CODE) return fileAccessLostCopy;
    if (error?.code === 'ATTACHMENT_HTTP_STATUS') {
        if ([404, 410].includes(error.status)) return fileUnavailableCopy;
        return notice('Download failed. Try again.', true);
    }
    if (error?.code === ATTACHMENT_NOT_FOUND_CODE) return fileUnavailableCopy;
    if (error instanceof Error) return notice("This file couldn't be decrypted on this device.");
    throw new TypeError('Invalid attachment failure');
}

export function describeAttachmentDownloadOutcome(reason) {
    if (reason === 'not-saved') return notice("The file wasn't saved. Select Download to try again.", true);
    if (reason === 'cancelled') return notice('Download cancelled because you signed out or switched account or server. Select Download to try again.', true);
    if (reason === 'stalled') return notice('Download stopped because the server stopped sending the file. Select Download to try again.', true);
    if (reason === 'failed') return notice('Download failed. Select Download to try again.', true);
    throw new TypeError('Unknown attachment download outcome');
}

export function describeAttachmentPreviewOutcome(reason) {
    if (reason === 'stale-support-scope') return notice("The image stopped loading because the connection was reset or you switched account or server. Select Retry to load it.", true);
    if (reason === 'disconnected') return notice("The image didn't finish loading. Select Retry to load it.", true);
    throw new TypeError('Unknown attachment preview outcome');
}

export function describeQuoteUnavailable(kind) {
    if (kind === 'filtered') return notice('The original message is hidden by your search. Clear the search to see it.');
    if (kind === 'not-loaded') return notice("The original message isn't loaded. Scroll up to load older messages.");
    throw new TypeError('Unknown quote availability');
}

export function describeHistoryLoadFailure(error) {
    if (error?.code === RETAINED_ROOM_HISTORY_PENDING_CODE) return Object.freeze({ text: 'Earlier messages are still downloading. Reconnect or try again to finish getting your history.', action: 'retry' });
    return Object.freeze({
        text: isExpectedPreconditionError(error)
            ? "Messages couldn't load. Check your connection, then try again."
            : "Messages couldn't load. Try again, and restart the app if it keeps happening.",
        action: 'retry'
    });
}

export function describeIdentityRootAcceptanceFailure(error) {
    if (error?.code === 'E2EE_TRUSTED_ROOT_PIN_STALE') {
        return notice('Your trusted identities changed while this one was being accepted. Compare the fingerprint again, then select Verify and accept.', true);
    }
    return notice(isExpectedPreconditionError(error)
        ? "This identity can't be accepted right now. Try again in a moment."
        : "This identity couldn't be accepted. Try again, and restart the app if it keeps happening.", true);
}
