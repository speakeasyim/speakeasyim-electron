import { E2EE_ROOM_MLS_STATE_ROSTER_PAGE_LIMIT, assertPendingLeafRemovals, assertPendingSelfLeaves, assertRoomAuthorityScope, assertRoomMlsStatePage, assertRoomMlsStateRosterPage } from '../../../../shared/e2eeDeliveryContract.mjs';
import { createRoomMlsError } from '../errors.js';
import {
    E2EE_ENCRYPTED_ROOM_EVENT_FIELDS,
    compareAuthorityDevices,
    compareCanonicalStrings
} from '../wireContracts.js';
import { requireExactObject, requireInteger, requirePlainObject, requireString } from '../wireValidation.js';
import {
    normalizeActiveRoomMlsMembers, normalizeExternalJoinInfo, normalizeGenesisCreatorDevice,
    normalizeGroup, normalizePreparedContext, normalizeReplayPreparedContext, normalizeRequesterMembership
} from './group.js';
import { normalizeRoomAdmissionAuthorizationEvidence } from './roomAdmissionAuthorization.js';

function roomStatePageChangedError(message) {
    const error = new Error(`[MLSGroupManager] ${message}`);
    error.code = 'E2EE_ROOM_STATE_PAGE_CHANGED';
    return error;
}

export function normalizeIdentityReplacementRoom(room) {
    requirePlainObject(room, 'replacement room');
    const roomId = requireString(room.roomId, 'replacement room.roomId');
    const state = requireString(room.state, 'replacement room.state');
    const mlsGroupId = typeof room.mlsGroupId === 'string'
        ? requireString(room.mlsGroupId, 'replacement room.mlsGroupId')
        : null;
    const oldDeviceIds = Array.isArray(room.oldDeviceIds)
        ? room.oldDeviceIds.map((deviceId, index) => requireString(deviceId, `oldDeviceIds[${index}]`)).sort()
        : [];
    const oldLeafIndexes = Array.isArray(room.oldLeafIndexes)
        ? room.oldLeafIndexes.map((leafIndex, index) => requireInteger(leafIndex, `oldLeafIndexes[${index}]`))
        : [];
    if (
        ['pending_join', 'join_committed', 'notice_stored'].includes(state) &&
        (oldDeviceIds.length === 0 || oldLeafIndexes.length === 0)
    ) {
        throw createRoomMlsError('identity replacement room requires old devices and leaf indexes');
    }
    return Object.freeze({
        roomId,
        mlsGroupId,
        state,
        oldDeviceIds: Object.freeze(oldDeviceIds),
        oldLeafIndexes: Object.freeze(oldLeafIndexes)
    });
}

export function normalizeResponseData(response, expectedEvent) {
    requirePlainObject(response, 'socket response');
    if (requireString(response.event, 'socket response.event') !== expectedEvent) {
        throw new Error(`[MLSGroupManager] expected ${expectedEvent} response`);
    }
    return requirePlainObject(response.data, `${expectedEvent}.data`);
}


export function normalizeRoomMlsCommitEvent(event) {
    requireExactObject(event, E2EE_ENCRYPTED_ROOM_EVENT_FIELDS, 'room MLS commit event');
    if (requireString(event.eventKind, 'event.eventKind') !== 'mls_commit') {
        throw new Error('[MLSGroupManager] room MLS commit event must have eventKind=mls_commit');
    }
    if (
        event.ownerRoleTransitionSignature !== null
        || event.ownerRoleTransitionSignerCertificateChain !== null
    ) {
        throw new Error('[MLSGroupManager] MLS commit event must not carry owner-role transition proof');
    }
    return Object.freeze({
        ...event,
        eventId: requireInteger(event.eventId, 'event.eventId'),
        roomId: requireString(event.roomId, 'event.roomId'),
        mlsGroupId: requireString(event.mlsGroupId, 'event.mlsGroupId'),
        groupSequence: requireInteger(event.groupSequence, 'event.groupSequence'),
        epoch: requireInteger(event.epoch, 'event.epoch'),
        eventKind: 'mls_commit',
        clientEventId: requireString(event.clientEventId, 'event.clientEventId'),
        authenticatedData: requireString(event.authenticatedData, 'event.authenticatedData'),
        senderDeviceId: requireString(event.senderDeviceId, 'event.senderDeviceId'),
        mlsMessage: requireString(event.mlsMessage, 'event.mlsMessage'),
        roomAdmissionAuthorization: event.roomAdmissionAuthorization === null
            ? null
            : normalizeRoomAdmissionAuthorizationEvidence(
                event.roomAdmissionAuthorization,
                'event.roomAdmissionAuthorization'
            ),
        replayPreparedContext: normalizeReplayPreparedContext(requirePlainObject(
            event.replayPreparedContext,
            'event.replayPreparedContext'
        ), 'event.replayPreparedContext')
    });
}

export function normalizeRoomState(data, expectedRoomId, expectedDeviceId) {
    requireExactObject(data, [
        'serverProfileId',
        'authorityScope',
        'roomId',
        'requesterDeviceId',
        'group',
        'externalJoinInfo',
        'preparedContext',
        'requesterMembership',
        'latestCommit',
        'activeMembers',
        'genesisCreatorDevice',
        'pendingLeafRemovals',
            'pendingSelfLeaves'
    ], 'e2eeRoomConversationMlsState');
    if (requireString(data.roomId, 'state.roomId') !== expectedRoomId) {
        throw new Error('[MLSGroupManager] state roomId does not match request');
    }
    if (requireString(data.requesterDeviceId, 'state.requesterDeviceId') !== expectedDeviceId) {
        throw new Error('[MLSGroupManager] state requesterDeviceId does not match local device');
    }
    return Object.freeze({
        serverProfileId: requireString(data.serverProfileId, 'state.serverProfileId'),
        authorityScope: Object.freeze({ ...assertRoomAuthorityScope(data.authorityScope) }),
        roomId: expectedRoomId,
        requesterDeviceId: expectedDeviceId,
        group: normalizeGroup(data.group),
        externalJoinInfo: normalizeExternalJoinInfo(data.externalJoinInfo),
        preparedContext: normalizePreparedContext(data.preparedContext),
        requesterMembership: normalizeRequesterMembership(data.requesterMembership),
        latestCommit: data.latestCommit === null
            ? null
            : normalizeRoomMlsCommitEvent(data.latestCommit),
        activeMembers: normalizeActiveRoomMlsMembers(data.activeMembers),
        genesisCreatorDevice: normalizeGenesisCreatorDevice(
            data.genesisCreatorDevice,
            requireString(data.serverProfileId, 'state.serverProfileId'),
            'state.genesisCreatorDevice'
        ),
        pendingLeafRemovals: normalizePendingLeafRemovals(data.pendingLeafRemovals),
        pendingSelfLeaves: normalizePendingSelfLeaves(data.pendingSelfLeaves)
    });
}

function normalizePendingLeafRemovals(value) {
    return Object.freeze(assertPendingLeafRemovals(value, E2EE_ROOM_MLS_STATE_ROSTER_PAGE_LIMIT)
        .map((entry) => Object.freeze({ deviceId: entry.deviceId, leafIndex: entry.leafIndex })));
}

function normalizePendingSelfLeaves(value) {
    return Object.freeze(assertPendingSelfLeaves(value, E2EE_ROOM_MLS_STATE_ROSTER_PAGE_LIMIT)
        .map((entry) => Object.freeze({
            userId: entry.userId,
            membershipGeneration: entry.membershipGeneration,
            pendingSelfRemoveIds: Object.freeze([...entry.pendingSelfRemoveIds])
        })));
}

export function normalizeRoomStateRosterPage(rosterPage, expectedOffset) {
    return Object.freeze({ ...assertRoomMlsStateRosterPage(rosterPage, expectedOffset) });
}

export function normalizeRoomStatePage(data, expectedRoomId, expectedDeviceId, expectedOffset) {
    assertRoomMlsStatePage(data);
    if (requireString(data.roomId, 'state.roomId') !== expectedRoomId) {
        throw new Error('[MLSGroupManager] state roomId does not match request');
    }
    if (requireString(data.requesterDeviceId, 'state.requesterDeviceId') !== expectedDeviceId) {
        throw new Error('[MLSGroupManager] state requesterDeviceId does not match local device');
    }
    const activeMembers = normalizeActiveRoomMlsMembers(data.activeMembers);
    const rosterPage = normalizeRoomStateRosterPage(data.rosterPage, expectedOffset);
    if (activeMembers.length !== rosterPage.returnedCount) {
        throw new Error('[MLSGroupManager] activeMembers length does not match rosterPage.returnedCount');
    }
    return Object.freeze({
        serverProfileId: requireString(data.serverProfileId, 'state.serverProfileId'),
        authorityScope: Object.freeze({ ...assertRoomAuthorityScope(data.authorityScope) }),
        roomId: expectedRoomId,
        requesterDeviceId: expectedDeviceId,
        group: normalizeGroup(data.group),
        externalJoinInfo: normalizeExternalJoinInfo(data.externalJoinInfo),
        preparedContext: normalizePreparedContext(data.preparedContext),
        requesterMembership: normalizeRequesterMembership(data.requesterMembership),
        latestCommit: data.latestCommit === null
            ? null
            : normalizeRoomMlsCommitEvent(data.latestCommit),
        activeMembers,
        genesisCreatorDevice: normalizeGenesisCreatorDevice(
            data.genesisCreatorDevice,
            requireString(data.serverProfileId, 'state.serverProfileId'),
            'state.genesisCreatorDevice'
        ),
        rosterPage,
        pendingLeafRemovals: normalizePendingLeafRemovals(data.pendingLeafRemovals),
        pendingSelfLeaves: normalizePendingSelfLeaves(data.pendingSelfLeaves)
    });
}

export function assertStableRoomStatePageField(firstPage, page, fieldName) {
    if (JSON.stringify(firstPage[fieldName]) !== JSON.stringify(page[fieldName])) {
        throw roomStatePageChangedError(`room MLS state page ${fieldName} changed during pagination`);
    }
}

export function mergePreparedContextPages(pages) {
    const firstPreparedContext = pages[0].preparedContext;
    if (firstPreparedContext === null) {
        for (const page of pages) {
            if (page.preparedContext !== null) {
                throw roomStatePageChangedError('preparedContext changed from null during pagination');
            }
        }
        return null;
    }
    const groupContext = firstPreparedContext.groupContext;
    const identityAuthority = {
        serverProfileId: firstPreparedContext.identityAuthority.serverProfileId,
        roomId: firstPreparedContext.identityAuthority.roomId,
        revokedDeviceIds: [...firstPreparedContext.identityAuthority.revokedDeviceIds],
        revokedCertificates: [...firstPreparedContext.identityAuthority.revokedCertificates],
        devices: []
    };
    const authorityDeviceIds = new Set();
    const usersById = new Map();
    for (const page of pages) {
        const preparedContext = page.preparedContext;
        if (preparedContext === null) {
            throw roomStatePageChangedError('preparedContext changed to null during pagination');
        }
        if (JSON.stringify(preparedContext.groupContext) !== JSON.stringify(groupContext)) {
            throw roomStatePageChangedError('preparedContext.groupContext changed during pagination');
        }
        if (
            preparedContext.identityAuthority.serverProfileId !== identityAuthority.serverProfileId ||
            preparedContext.identityAuthority.roomId !== identityAuthority.roomId
        ) {
            throw roomStatePageChangedError('preparedContext.identityAuthority identity changed during pagination');
        }
        if (JSON.stringify(preparedContext.identityAuthority.revokedDeviceIds) !== JSON.stringify(identityAuthority.revokedDeviceIds)) {
            throw roomStatePageChangedError('preparedContext.identityAuthority revokedDeviceIds changed during pagination');
        }
        if (JSON.stringify(preparedContext.identityAuthority.revokedCertificates) !== JSON.stringify(identityAuthority.revokedCertificates)) {
            throw roomStatePageChangedError('preparedContext.identityAuthority revokedCertificates changed during pagination');
        }
        for (const device of preparedContext.identityAuthority.devices) {
            if (authorityDeviceIds.has(device.deviceId)) {
                throw new Error('[MLSGroupManager] duplicate identity authority device across room MLS state pages');
            }
            authorityDeviceIds.add(device.deviceId);
            identityAuthority.devices.push(device);
        }
        for (const user of preparedContext.users) {
            let mergedUser = usersById.get(user.userId);
            if (!mergedUser) {
                mergedUser = {
                    userId: user.userId,
                    userIdentityPublicKey: user.userIdentityPublicKey,
                    devices: [],
                    deviceIds: new Set()
                };
                usersById.set(user.userId, mergedUser);
            } else if (mergedUser.userIdentityPublicKey !== user.userIdentityPublicKey) {
                throw roomStatePageChangedError('preparedContext user identity changed during pagination');
            }
            for (const device of user.devices) {
                if (mergedUser.deviceIds.has(device.deviceId)) {
                    throw new Error('[MLSGroupManager] duplicate preparedContext user device across room MLS state pages');
                }
                mergedUser.deviceIds.add(device.deviceId);
                mergedUser.devices.push(device);
            }
        }
    }
    return Object.freeze({
        groupContext,
        identityAuthority: Object.freeze({
            serverProfileId: identityAuthority.serverProfileId,
            roomId: identityAuthority.roomId,
            revokedDeviceIds: Object.freeze(identityAuthority.revokedDeviceIds),
            revokedCertificates: Object.freeze(identityAuthority.revokedCertificates),
            devices: Object.freeze(identityAuthority.devices.sort(compareAuthorityDevices))
        }),
        users: Object.freeze(Array.from(usersById.values())
            .sort((left, right) => compareCanonicalStrings(left.userId, right.userId))
            .map((user) => Object.freeze({
            userId: user.userId,
            userIdentityPublicKey: user.userIdentityPublicKey,
            devices: Object.freeze(user.devices.sort((left, right) => compareCanonicalStrings(left.deviceId, right.deviceId)))
        })))
    });
}

export function assembleRoomStatePages(pages, expectedRoomId, expectedDeviceId) {
    if (pages.length === 0) {
        throw new Error('[MLSGroupManager] room MLS state pagination returned no pages');
    }
    const firstPage = pages[0];
    const activeMembers = [];
    let expectedOffset = 0;
    for (const page of pages) {
        if (page.rosterPage.offset !== expectedOffset) {
            throw new Error('[MLSGroupManager] room MLS state pagination has a gap');
        }
        for (const fieldName of [
            'serverProfileId',
            'authorityScope',
            'roomId',
            'requesterDeviceId',
            'group',
            'externalJoinInfo',
            'requesterMembership',
            'latestCommit',
            'genesisCreatorDevice',
            'pendingLeafRemovals',
            'pendingSelfLeaves'
        ]) {
            assertStableRoomStatePageField(firstPage, page, fieldName);
        }
        activeMembers.push(...page.activeMembers);
        expectedOffset += page.rosterPage.returnedCount;
    }
    const finalPage = pages[pages.length - 1];
    if (finalPage.rosterPage.nextOffset !== null) {
        throw new Error('[MLSGroupManager] room MLS state pagination stopped before the final page');
    }
    if (activeMembers.length !== finalPage.rosterPage.totalCount) {
        throw new Error('[MLSGroupManager] assembled activeMembers length does not match rosterPage.totalCount');
    }
    return normalizeRoomState({
        serverProfileId: firstPage.serverProfileId,
        authorityScope: firstPage.authorityScope,
        roomId: firstPage.roomId,
        requesterDeviceId: firstPage.requesterDeviceId,
        group: firstPage.group,
        externalJoinInfo: firstPage.externalJoinInfo,
        preparedContext: mergePreparedContextPages(pages),
        requesterMembership: firstPage.requesterMembership,
        latestCommit: firstPage.latestCommit,
        activeMembers,
        genesisCreatorDevice: firstPage.genesisCreatorDevice,
        pendingLeafRemovals: firstPage.pendingLeafRemovals,
        pendingSelfLeaves: firstPage.pendingSelfLeaves
    }, expectedRoomId, expectedDeviceId);
}

export function normalizePublishedExternalJoinInfoResponse(data, expectedRoomId, expectedMlsGroupId) {
    requireExactObject(data, [
        'authorityTransition',
        'roomIncarnationId',
        'serverAuthorityRevision',
        'expectedTransitionRevision',
        'serverProfileId',
        'roomId',
        'mlsGroupId',
        'externalJoinInfo',
        'publication'
    ], 'e2eeRoomConversationExternalJoinInfoPublished');
    if (requireString(data.roomId, 'published.roomId') !== expectedRoomId) {
        throw new Error('[MLSGroupManager] published external join roomId does not match repair request');
    }
    if (requireString(data.mlsGroupId, 'published.mlsGroupId') !== expectedMlsGroupId) {
        throw new Error('[MLSGroupManager] published external join mlsGroupId does not match repair request');
    }
    const externalJoinInfo = normalizeExternalJoinInfo(data.externalJoinInfo);
    if (externalJoinInfo.roomId !== expectedRoomId || externalJoinInfo.mlsGroupId !== expectedMlsGroupId) {
        throw new Error('[MLSGroupManager] published external join info does not match repair request');
    }
    requirePlainObject(data.publication, 'published.publication');
    return Object.freeze({
        serverProfileId: requireString(data.serverProfileId, 'published.serverProfileId'),
        roomId: expectedRoomId,
        mlsGroupId: expectedMlsGroupId,
        externalJoinInfo,
        publication: Object.freeze({ ...data.publication })
    });
}
