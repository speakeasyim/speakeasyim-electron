import { describeConversationRefusal, describeInviteAcceptRefusal } from '../shared/commandResultCopy.js';
import { isExpectedPreconditionError } from '../shared/preconditionErrorCodes.js';
// Wire the "+ New conversation" affordance: the directory button opens a member-picker modal backed
// by the existing getOnlineUsers command, and Create dispatches createPrivateConversation. Commands are
// resolved at click-time via getClientV2Command (the kernel command table), so no per-command threading
// into the manager system is needed. One invitee => 1:1 (no name); >=2 => group (name required).
export function installNewPrivateConversationModal(documentObject, deps) {
    const openButton = documentObject.getElementById?.('newPrivateConversationButton') || null;
    const modal = documentObject.getElementById?.('newPrivateConversationModal') || null;
    const userList = documentObject.getElementById?.('newPrivateConversationUserList') || null;
    const inviteList = documentObject.getElementById?.('newPrivateConversationInviteList') || null;
    const nameRow = documentObject.getElementById?.('newPrivateConversationNameRow') || null;
    const nameInput = documentObject.getElementById?.('newPrivateConversationName') || null;
    const statusEl = documentObject.getElementById?.('newPrivateConversationStatus') || null;
    const createButton = documentObject.getElementById?.('btn_createPrivateConversation') || null;
    const cancelButton = documentObject.getElementById?.('btn_cancelPrivateConversation') || null;
    if (!openButton || !modal || !userList || !inviteList || !createButton || !cancelButton) {
        return;
    }

    const selected = new Set();
    const invitesBanner = documentObject.getElementById?.('privateConversationInvitesBanner') || null;

    const refreshInvitesBanner = async () => {
        if (!invitesBanner) {
            return;
        }
        const page = await deps.getClientV2Command('listPendingPrivateRoomInvites')({
            afterAuthorizedAt: null,
            afterAuthorizationId: null,
            limit: 100
        });
        const count = page.invites.length;
        invitesBanner.hidden = count === 0;
        invitesBanner.textContent = count === 1
            ? '1 conversation invitation: review'
            : `${count} conversation invitations: review`;
    };
    const reportInvitesBannerFailure = (error) => {
        if (isExpectedPreconditionError(error)) {
            console.debug('[ClientV2] Pending invitation refresh deferred', error?.code);
            return;
        }
        console.error('[ClientV2] Pending invitation refresh failed', error);
    };
    const scheduleInvitesBannerRefresh = () => {
        refreshInvitesBanner().catch(reportInvitesBannerFailure);
    };

    const setStatus = (text, isError) => {
        if (!statusEl) {
            return;
        }
        statusEl.textContent = text || '';
        statusEl.style.color = isError ? 'var(--error-color, #e06666)' : '';
    };

    const syncNameRow = () => {
        if (nameRow) {
            nameRow.style.display = selected.size >= 2 ? '' : 'none';
        }
    };

    const closeModal = () => {
        modal.style.display = 'none';
    };

    const renderUsers = (users) => {
        userList.textContent = '';
        const list = Array.isArray(users) ? users : [];
        if (list.length === 0) {
            const empty = documentObject.createElement('div');
            empty.style.padding = '8px';
            empty.style.opacity = '0.7';
            empty.textContent = 'No other people available.';
            userList.appendChild(empty);
            return;
        }
        for (const user of list) {
            const userId = (user?.id || '');
            if (!userId) {
                continue;
            }
            const label = String(user?.displayName || user?.name);
            const row = documentObject.createElement('div');
            row.setAttribute('role', 'button');
            row.tabIndex = 0;
            row.style.padding = '8px';
            row.style.cursor = 'pointer';
            row.style.borderBottom = '1px solid var(--border-color)';
            row.textContent = label;
            const applySelectedStyle = () => {
                const isSelected = selected.has(userId);
                row.style.background = isSelected ? 'var(--accent-color, #2a6e4b)' : '';
                row.style.fontWeight = isSelected ? '600' : '';
            };
            const toggle = () => {
                if (selected.has(userId)) {
                    selected.delete(userId);
                } else {
                    selected.add(userId);
                }
                applySelectedStyle();
                syncNameRow();
                setStatus('');
            };
            row.addEventListener('click', toggle);
            row.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    toggle();
                }
            });
            applySelectedStyle();
            userList.appendChild(row);
        }
    };

    const renderInvites = (invites, users) => {
        inviteList.textContent = '';
        if (invites.length === 0) {
            const empty = documentObject.createElement('div');
            empty.style.padding = '8px';
            empty.style.opacity = '0.7';
            empty.textContent = 'No pending invitations.';
            inviteList.appendChild(empty);
            return;
        }
        for (const invite of invites) {
            const owner = users.find((user) => user.id === invite.authorizingOwnerUserId);
            const row = documentObject.createElement('div');
            row.style.display = 'flex';
            row.style.alignItems = 'center';
            row.style.justifyContent = 'space-between';
            row.style.gap = '8px';
            row.style.padding = '8px';
            row.style.borderBottom = '1px solid var(--border-color)';

            const label = documentObject.createElement('span');
            label.style.flex = '1';
            label.textContent = `Invitation from ${owner ? String(owner.displayName || owner.name) : invite.authorizingOwnerUserId}`;
            row.appendChild(label);

            const declineButton = documentObject.createElement('button');
            const acceptButton = documentObject.createElement('button');
            acceptButton.className = 'secondary small';
            acceptButton.type = 'button';
            acceptButton.dataset.pendingPrivateRoomInviteRoomId = invite.roomId;
            acceptButton.textContent = 'Accept';
            acceptButton.addEventListener('click', async () => {
                acceptButton.disabled = true;
                declineButton.disabled = true;
                setStatus('Joining conversation…');
                try {
                    const joinPendingPrivateRoomInvite = deps.getClientV2Command('joinPendingPrivateRoomInvite');
                    const result = await joinPendingPrivateRoomInvite({
                        roomId: invite.roomId,
                        authorizationId: invite.authorizationId
                    });
                    if (result.outcome === 'refused') {
                        setStatus(describeInviteAcceptRefusal(result).text, true);
                        acceptButton.disabled = false;
                        declineButton.disabled = false;
                        return;
                    }
                    closeModal();
                    scheduleInvitesBannerRefresh();
                } catch (error) {
                    setStatus(`Failed to accept invitation: ${error?.message || error}`, true);
                    acceptButton.disabled = false;
                    declineButton.disabled = false;
                }
            });
            row.appendChild(acceptButton);
            declineButton.className = 'secondary small';
            declineButton.type = 'button';
            declineButton.textContent = 'Decline';
            declineButton.dataset.declinePrivateRoomInviteRoomId = invite.roomId;
            declineButton.addEventListener('click', async () => {
                acceptButton.disabled = true;
                declineButton.disabled = true;
                try {
                    const result = await deps.getClientV2Command('endPendingPrivateRoomInvite')({ roomId: invite.roomId, targetUserId: invite.targetUserId });
                    if (result.outcome === 'refused') {
                        setStatus(describeConversationRefusal(result).text, true);
                        acceptButton.disabled = false;
                        declineButton.disabled = false;
                        return;
                    }
                    row.remove();
                    setStatus('Invitation declined.');
                    scheduleInvitesBannerRefresh();
                } catch (error) {
                    setStatus(`Failed to decline invitation: ${error.message}`, true);
                    acceptButton.disabled = false;
                    declineButton.disabled = false;
                }
            });
            row.appendChild(declineButton);

            inviteList.appendChild(row);
        }
    };

    const openModal = async () => {
        selected.clear();
        syncNameRow();
        if (nameInput) {
            nameInput.value = '';
        }
        userList.textContent = '';
        inviteList.textContent = '';
        setStatus('Loading people…');
        modal.style.display = 'flex';
        let users;
        try {
            const getOnlineUsers = deps.getClientV2Command('getOnlineUsers');
            users = await getOnlineUsers({ onlineOnly: false, limit: 100 });
            setStatus('');
            renderUsers(users);
        } catch (error) {
            setStatus(`Failed to load people: ${error?.message || error}`, true);
            return;
        }
        try {
            const listPendingPrivateRoomInvites = deps.getClientV2Command('listPendingPrivateRoomInvites');
            const page = await listPendingPrivateRoomInvites({
                afterAuthorizedAt: null,
                afterAuthorizationId: null,
                limit: 100
            });
            renderInvites(page.invites, users);
        } catch (error) {
            setStatus(`Failed to load invitations: ${error?.message || error}`, true);
        }
    };
    openButton.addEventListener('click', () => {
        void openModal();
    });

    cancelButton.addEventListener('click', closeModal);

    invitesBanner?.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        void openModal();
    });
    deps.browserRuntime.addEventListener('client-v2-pending-private-room-invites-changed', (event) => {
        if (event.detail?.open === true) {
            void openModal();
        }
        scheduleInvitesBannerRefresh();
    });
    deps.browserRuntime.addEventListener('e2ee-server-profile-ready', scheduleInvitesBannerRefresh);

    createButton.addEventListener('click', async () => {
        const memberUserIds = Array.from(selected);
        if (memberUserIds.length === 0) {
            setStatus('Select at least one person.', true);
            return;
        }
        const isGroup = memberUserIds.length >= 2;
        const name = nameInput ? String(nameInput.value || '').trim() : '';
        if (isGroup && !name) {
            setStatus('A group conversation needs a name.', true);
            return;
        }
        setStatus('Creating…');
        createButton.disabled = true;
        try {
            const createPrivateConversation = deps.getClientV2Command('createPrivateConversation');
            const payload = { memberUserIds, name: null };
            if (isGroup) {
                payload.name = name;
            }
            const result = await createPrivateConversation(payload);
            if (result.outcome === 'refused') {
                setStatus(describeConversationRefusal(result).text, true);
                return;
            }
            closeModal();
        } catch (error) {
            setStatus(`Failed to create conversation: ${error?.message || error}`, true);
        } finally {
            createButton.disabled = false;
        }
    });
}

// Private-room membership modal. RenderedRoomOwner dispatches a 'speakeasy:manage-private-conversation'
// DOM event with the room's active member roster; this modal exposes the membership commands.
export function installManagePrivateConversationModal(documentObject, deps) {
    const modal = documentObject.getElementById?.('managePrivateConversationModal') || null;
    const memberList = documentObject.getElementById?.('managePrivateConversationMemberList') || null;
    const statusEl = documentObject.getElementById?.('managePrivateConversationStatus') || null;
    const purgePrompt = documentObject.getElementById?.('managePrivateConversationPurgePrompt') || null;
    const confirmPurgeButton = documentObject.getElementById?.('btn_confirmPrivateRoomPurge') || null;
    const addSection = documentObject.getElementById?.('managePrivateConversationAddSection') || null;
    const addSearchInput = documentObject.getElementById?.('privateConversationAddSearch') || null;
    const addSearchButton = documentObject.getElementById?.('btn_searchPrivateConversationAddCandidates') || null;
    const addCandidateList = documentObject.getElementById?.('privateConversationAddCandidateList') || null;
    const leaveButton = documentObject.getElementById?.('btn_leavePrivateConversation') || null;
    const closeButton = documentObject.getElementById?.('btn_closeManagePrivateConversation') || null;
    if (
        !modal || !memberList || !closeButton || !leaveButton || !confirmPurgeButton ||
        !addSection || !addSearchInput || !addSearchButton || !addCandidateList
    ) {
        return;
    }

    const renameSection = documentObject.createElement('div');
    const renameLabel = documentObject.createElement('label');
    renameLabel.textContent = 'Name';
    const renameInput = documentObject.createElement('input');
    renameInput.type = 'text';
    renameInput.maxLength = 100;
    renameInput.id = 'privateConversationRenameName';
    renameLabel.appendChild(renameInput);
    const renameButton = documentObject.createElement('button');
    renameButton.type = 'button';
    renameButton.textContent = 'Rename';
    renameButton.id = 'btn_renamePrivateConversation';
    renameSection.appendChild(renameLabel);
    renameSection.appendChild(renameButton);
    renameSection.style.display = 'none';
    memberList.parentNode.insertBefore(renameSection, memberList);
    let currentPrivateRoomKind = null;
    let currentRoomId = null;
    let currentUserId = null;
    let currentUserIsOwner = false;
    let ownerLeaveSuccessorUserId = null;
    let pendingPurge = null;
    let roomIntentGeneration = 0;

    const captureRoomIntent = () => currentRoomId
        ? { generation: roomIntentGeneration, roomId: currentRoomId }
        : null;

    const isCurrentRoomIntent = (roomIntent) => Boolean(
        roomIntent &&
        roomIntent.generation === roomIntentGeneration &&
        roomIntent.roomId === currentRoomId
    );

    const invalidateRoomIntent = () => {
        roomIntentGeneration += 1;
    };

    const setStatus = (text, isError) => {
        if (!statusEl) {
            return;
        }
        statusEl.textContent = text || '';
        statusEl.style.color = isError ? 'var(--error-color, #e06666)' : '';
    };

    const setPendingPurge = (purge) => {
        pendingPurge = purge || null;
        if (purgePrompt) {
            purgePrompt.style.display = pendingPurge ? 'block' : 'none';
        }
        confirmPurgeButton.disabled = !pendingPurge;
    };

    const closeModal = () => {
        invalidateRoomIntent();
        modal.style.display = 'none';
        currentRoomId = null;
        currentUserId = null;
        currentUserIsOwner = false;
        ownerLeaveSuccessorUserId = null;
        setPendingPurge(null);
        addSearchInput.value = '';
        addSearchButton.disabled = false;
        addCandidateList.textContent = '';
        addCandidateList.style.display = 'none';
    };

    const renderAddCandidates = (candidates, roomIntent) => {
        if (!isCurrentRoomIntent(roomIntent)) {
            return;
        }
        addCandidateList.textContent = '';
        const list = Array.isArray(candidates) ? candidates : [];
        if (list.length === 0) {
            const empty = documentObject.createElement('div');
            empty.style.padding = '8px';
            empty.textContent = 'No matches.';
            addCandidateList.appendChild(empty);
            addCandidateList.style.display = 'block';
            return;
        }
        for (const candidate of list) {
            const userId = (candidate?.id || '');
            if (!userId) {
                continue;
            }
            const row = documentObject.createElement('div');
            row.dataset.privateRoomAddCandidateUserId = userId;
            row.style.display = 'flex';
            row.style.alignItems = 'center';
            row.style.justifyContent = 'space-between';
            row.style.gap = '8px';
            row.style.padding = '8px';
            row.style.borderBottom = '1px solid var(--border-color)';

            const label = documentObject.createElement('span');
            label.style.flex = '1';
            label.textContent = String(candidate.displayName || candidate.name);
            row.appendChild(label);

            const addButton = documentObject.createElement('button');
            addButton.className = 'secondary small';
            addButton.type = 'button';
            addButton.dataset.privateRoomAddCandidateUserId = userId;
            addButton.textContent = 'Add';
            addButton.addEventListener('click', async () => {
                if (!isCurrentRoomIntent(roomIntent)) {
                    return;
                }
                addButton.disabled = true;
                setStatus('Sending invite…');
                try {
                    const invitePrivateRoomMembers = deps.getClientV2Command('invitePrivateRoomMembers');
                    if (!isCurrentRoomIntent(roomIntent)) {
                        return;
                    }
                    const result = await invitePrivateRoomMembers({
                        roomId: roomIntent.roomId,
                        targetUserIds: [userId]
                    });
                    if (!isCurrentRoomIntent(roomIntent)) {
                        return;
                    }
                    if (result.outcome === 'refused') {
                        setStatus(describeConversationRefusal(result).text, true);
                        addButton.disabled = false;
                        return;
                    }
                    closeModal();
                } catch (error) {
                    if (!isCurrentRoomIntent(roomIntent)) {
                        return;
                    }
                    setStatus(`Failed to add member: ${error?.message || error}`, true);
                    addButton.disabled = false;
                }
            });
            row.appendChild(addButton);
            addCandidateList.appendChild(row);
        }
        addCandidateList.style.display = 'block';
    };

    const pendingInviteSection = documentObject.createElement('div');
    pendingInviteSection.dataset.pendingInvitationManagement = 'true';
    pendingInviteSection.style.display = 'none';
    memberList.parentNode.insertBefore(pendingInviteSection, memberList);
    const loadPendingInvites = async roomIntent => {
        pendingInviteSection.textContent = '';
        pendingInviteSection.style.display = currentUserIsOwner ? 'block' : 'none';
        if (!currentUserIsOwner) return;
        try {
            const invites = [];
            let afterAuthorizedAt = null;
            let afterAuthorizationId = null;
            while (true) {
                const page = await deps.getClientV2Command('listPrivateRoomPendingInvites')({ roomId: roomIntent.roomId, afterAuthorizedAt, afterAuthorizationId, limit: 100 });
                if (!isCurrentRoomIntent(roomIntent)) return;
                if (page.outcome === 'refused') {
                    setStatus(describeConversationRefusal(page).text, true);
                    return;
                }
                invites.push(...page.invites);
                if (!page.hasMore) break;
                const cursor = page.invites.at(-1);
                if (!cursor || cursor.authorizationId === afterAuthorizationId) throw new Error('Invitation page did not advance');
                afterAuthorizedAt = cursor.authorizedAt;
                afterAuthorizationId = cursor.authorizationId;
            }
            const heading = documentObject.createElement('div');
            heading.textContent = 'Pending invitations';
            pendingInviteSection.appendChild(heading);
            for (const invite of invites) {
                const row = documentObject.createElement('div');
                const label = documentObject.createElement('span');
                label.textContent = invite.targetUserId;
                row.appendChild(label);
                const cancel = documentObject.createElement('button');
                cancel.type = 'button';
                cancel.textContent = 'Cancel';
                cancel.dataset.cancelPrivateRoomInviteTargetUserId = invite.targetUserId;
                cancel.addEventListener('click', async () => {
                    if (!isCurrentRoomIntent(roomIntent)) return;
                    cancel.disabled = true;
                    try {
                        const result = await deps.getClientV2Command('endPendingPrivateRoomInvite')({ roomId: roomIntent.roomId, targetUserId: invite.targetUserId });
                        if (!isCurrentRoomIntent(roomIntent)) return;
                        if (result.outcome === 'refused') {
                            setStatus(describeConversationRefusal(result).text, true);
                            cancel.disabled = false;
                            return;
                        }
                        row.remove();
                        setStatus('Invitation canceled.');
                    } catch (error) {
                        if (!isCurrentRoomIntent(roomIntent)) return;
                        cancel.disabled = false;
                        setStatus(`Failed to cancel invitation: ${error.message}`, true);
                    }
                });
                row.appendChild(cancel);
                pendingInviteSection.appendChild(row);
            }
        } catch (error) {
            if (isCurrentRoomIntent(roomIntent)) setStatus(`Failed to load invitations: ${error.message}`, true);
        }
    };

    const renderMembers = (members, currentUserId, roomIntent) => {
        if (!isCurrentRoomIntent(roomIntent)) {
            return;
        }
        memberList.textContent = '';
        const list = Array.isArray(members) ? members : [];
        const self = list.find((member) => (member?.userId || '') === currentUserId) || null;
        const selfIsOwner = String(self?.role || '') === 'owner';
        currentUserIsOwner = selfIsOwner;
        renameSection.style.display = selfIsOwner && currentPrivateRoomKind === 'private_group' ? 'block' : 'none';
        ownerLeaveSuccessorUserId = selfIsOwner
            ? (list.find((member) => {
                const memberUserId = (member?.userId || '');
                const membershipState = String(member?.membershipLifecycleState || 'active');
                return memberUserId && memberUserId !== currentUserId && membershipState === 'active';
            })?.userId) || null
            : null;
        addSection.style.display = currentUserIsOwner ? 'block' : 'none';
        if (list.length === 0) {
            const empty = documentObject.createElement('div');
            empty.style.padding = '8px';
            empty.textContent = 'No active members.';
            memberList.appendChild(empty);
            return;
        }
        for (const member of list) {
            const userId = (member?.userId || '');
            if (!userId) {
                continue;
            }
            const label = String(member?.displayName || userId);
            const role = String(member?.role || 'member');
            const isOwner = role === 'owner';
            const isSelf = userId === currentUserId;
            const membershipState = String(member?.membershipLifecycleState || 'active');

            const row = documentObject.createElement('div');
            row.style.display = 'flex';
            row.style.alignItems = 'center';
            row.style.justifyContent = 'space-between';
            row.style.gap = '8px';
            row.style.padding = '8px';
            row.style.borderBottom = '1px solid var(--border-color)';

            const nameSpan = documentObject.createElement('span');
            nameSpan.style.flex = '1';
            nameSpan.textContent = isOwner
                ? `${label} — owner${isSelf ? ' (you)' : ''}`
                : `${label} — ${role}${membershipState === 'active' ? '' : ` (${membershipState})`}`;
            row.appendChild(nameSpan);

            const actions = documentObject.createElement('div');
            actions.style.display = 'flex';
            actions.style.gap = '6px';
            actions.style.flexWrap = 'wrap';

            if (selfIsOwner && !isOwner) {
                const makeOwnerButton = documentObject.createElement('button');
                makeOwnerButton.className = 'secondary small';
                makeOwnerButton.type = 'button';
                makeOwnerButton.textContent = 'Make owner';
                makeOwnerButton.addEventListener('click', async () => {
                    if (!isCurrentRoomIntent(roomIntent)) {
                        return;
                    }
                    setStatus('Transferring ownership…');
                    makeOwnerButton.disabled = true;
                    try {
                        const transferOwnership = deps.getClientV2Command('transferPrivateRoomOwnership');
                        if (!isCurrentRoomIntent(roomIntent)) {
                            return;
                        }
                        const result = await transferOwnership({
                            roomId: roomIntent.roomId,
                            successorUserId: userId
                        });
                        if (!isCurrentRoomIntent(roomIntent)) {
                            return;
                        }
                        if (result.outcome === 'refused') {
                            setStatus(describeConversationRefusal(result).text, true);
                            makeOwnerButton.disabled = false;
                            return;
                        }
                        closeModal();
                    } catch (error) {
                        if (!isCurrentRoomIntent(roomIntent)) {
                            return;
                        }
                        setStatus(`Failed to transfer ownership: ${error?.message || error}`, true);
                        makeOwnerButton.disabled = false;
                    }
                });
                actions.appendChild(makeOwnerButton);
            }

            if (selfIsOwner && !isSelf) {
                const removeButton = documentObject.createElement('button');
                removeButton.className = 'danger small';
                removeButton.type = 'button';
                removeButton.textContent = 'Remove';
                removeButton.addEventListener('click', async () => {
                    if (!isCurrentRoomIntent(roomIntent)) {
                        return;
                    }
                    setStatus('Removing member…');
                    removeButton.disabled = true;
                    try {
                        const removeMember = deps.getClientV2Command('removePrivateRoomMember');
                        if (!isCurrentRoomIntent(roomIntent)) {
                            return;
                        }
                        const result = await removeMember({
                            roomId: roomIntent.roomId,
                            targetUserId: userId
                        });
                        if (!isCurrentRoomIntent(roomIntent)) {
                            return;
                        }
                        if (result.outcome === 'refused') {
                            setStatus(describeConversationRefusal(result).text, true);
                            removeButton.disabled = false;
                            return;
                        }
                        closeModal();
                    } catch (error) {
                        if (!isCurrentRoomIntent(roomIntent)) {
                            return;
                        }
                        setStatus(`Failed to remove member: ${error?.message || error}`, true);
                        removeButton.disabled = false;
                    }
                });
                actions.appendChild(removeButton);
            }

            if (actions.childNodes.length > 0) {
                row.appendChild(actions);
            }
            memberList.appendChild(row);
        }
    };

    leaveButton.addEventListener('click', async () => {
        const roomIntent = captureRoomIntent();
        if (!isCurrentRoomIntent(roomIntent)) {
            return;
        }
        setPendingPurge(null);
        setStatus('Leaving conversation…');
        leaveButton.disabled = true;
        try {
            if (currentUserIsOwner && ownerLeaveSuccessorUserId) {
                setStatus('Transferring ownership and leaving…');
                const transferPrivateRoomOwnership = deps.getClientV2Command('transferPrivateRoomOwnership');
                const result = await transferPrivateRoomOwnership({
                    roomId: roomIntent.roomId,
                    successorUserId: ownerLeaveSuccessorUserId
                });
                if (!isCurrentRoomIntent(roomIntent)) {
                    return;
                }
                if (result.outcome === 'refused') {
                    setStatus(describeConversationRefusal(result).text, true);
                    leaveButton.disabled = false;
                    return;
                }
            }
            const leavePrivateRoom = deps.getClientV2Command('leavePrivateRoom');
            if (!isCurrentRoomIntent(roomIntent)) {
                return;
            }
            const result = await leavePrivateRoom({ roomId: roomIntent.roomId });
            if (!isCurrentRoomIntent(roomIntent)) {
                return;
            }
            if (result.outcome === 'refused') {
                setStatus(describeConversationRefusal(result).text, true);
                leaveButton.disabled = false;
                return;
            }
            if (result?.outcome === 'would_purge') {
                const resultRoomId = (result?.roomId || '');
                const purgeOperationId = (result?.purgeOperationId || '');
                const confirmationPayload = String(result?.confirmationPayload || '').trim();
                if (resultRoomId !== roomIntent.roomId || !purgeOperationId || !confirmationPayload) {
                    setPendingPurge(null);
                    setStatus('Failed to prepare purge: invalid room-bound response.', true);
                    leaveButton.disabled = false;
                    return;
                }
                setPendingPurge({
                    generation: roomIntent.generation,
                    roomId: roomIntent.roomId,
                    purgeOperationId,
                    confirmationPayload
                });
                setStatus('Leaving requires an explicit purge confirmation.', true);
                leaveButton.disabled = false;
                return;
            }
            closeModal();
        } catch (error) {
            if (!isCurrentRoomIntent(roomIntent)) {
                return;
            }
            setStatus(`Failed to leave conversation: ${error?.message || error}`, true);
            leaveButton.disabled = false;
        }
    });

    confirmPurgeButton.addEventListener('click', async () => {
        const purgeIntent = pendingPurge
            ? { generation: pendingPurge.generation, roomId: pendingPurge.roomId }
            : null;
        const purgeOperationId = (pendingPurge?.purgeOperationId || '');
        const confirmationPayload = String(pendingPurge?.confirmationPayload || '').trim();
        if (!isCurrentRoomIntent(purgeIntent) || !purgeOperationId || !confirmationPayload) {
            return;
        }
        setStatus('Purging conversation…');
        confirmPurgeButton.disabled = true;
        try {
            const confirmPrivateRoomPurge = deps.getClientV2Command('confirmPrivateRoomPurge');
            if (!isCurrentRoomIntent(purgeIntent)) {
                return;
            }
            await confirmPrivateRoomPurge({
                roomId: purgeIntent.roomId,
                purgeOperationId,
                confirmationPayload
            });
            if (!isCurrentRoomIntent(purgeIntent)) {
                return;
            }
            closeModal();
        } catch (error) {
            if (!isCurrentRoomIntent(purgeIntent)) {
                return;
            }
            setStatus(`Failed to purge conversation: ${error?.message || error}`, true);
            confirmPurgeButton.disabled = false;
        }
    });

    addSearchButton.addEventListener('click', async () => {
        const roomIntent = captureRoomIntent();
        if (!isCurrentRoomIntent(roomIntent) || !currentUserIsOwner) {
            return;
        }
        const query = String(addSearchInput.value || '').trim();
        if (!query) {
            setStatus('Enter a name or email to search.', true);
            return;
        }
        addSearchButton.disabled = true;
        setStatus('Searching…');
        try {
            const searchPrivateRoomAddCandidates = deps.getClientV2Command('searchPrivateRoomAddCandidates');
            if (!isCurrentRoomIntent(roomIntent)) {
                return;
            }
            const candidates = await searchPrivateRoomAddCandidates({
                roomId: roomIntent.roomId,
                query,
                limit: 10
            });
            if (!isCurrentRoomIntent(roomIntent)) {
                return;
            }
            setStatus('');
            renderAddCandidates(candidates, roomIntent);
        } catch (error) {
            if (!isCurrentRoomIntent(roomIntent)) {
                return;
            }
            setStatus(`Failed to search candidates: ${error?.message || error}`, true);
            addCandidateList.textContent = '';
            addCandidateList.style.display = 'none';
        } finally {
            if (isCurrentRoomIntent(roomIntent)) {
                addSearchButton.disabled = false;
            }
        }
    });

    addSearchInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            addSearchButton.click();
        }
    });

    documentObject.addEventListener('speakeasy:manage-private-conversation', (event) => {
        invalidateRoomIntent();
        const detail = (event && event.detail) || {};
        currentRoomId = (detail.roomId) || null;
        if (!currentRoomId) {
            return;
        }
        const roomIntent = captureRoomIntent();
        currentUserId = (detail.currentUserId) || null;
        currentPrivateRoomKind = detail.privateRoomKind;
        renameInput.value = detail.name;
        renameButton.disabled = false;
        leaveButton.disabled = false;
        addSearchButton.disabled = false;
        setPendingPurge(null);
        addSearchInput.value = '';
        addCandidateList.textContent = '';
        addCandidateList.style.display = 'none';
        setStatus('');
        renderMembers(detail.members, currentUserId, roomIntent);
        void loadPendingInvites(roomIntent);
        modal.style.display = 'flex';
    });

    renameButton.addEventListener('click', async () => {
        const roomIntent = captureRoomIntent();
        if (!isCurrentRoomIntent(roomIntent) || !currentUserIsOwner || currentPrivateRoomKind !== 'private_group') return;
        renameButton.disabled = true;
        try {
            await deps.getClientV2Command('renamePrivateRoom')({ roomId: roomIntent.roomId, name: renameInput.value });
            if (isCurrentRoomIntent(roomIntent)) setStatus('Group renamed');
        } catch (error) {
            if (isCurrentRoomIntent(roomIntent)) setStatus(error.message, true);
        } finally {
            if (isCurrentRoomIntent(roomIntent)) renameButton.disabled = false;
        }
    });
    closeButton.addEventListener('click', closeModal);
}
