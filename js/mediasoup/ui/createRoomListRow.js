const RENDERED_ROOM_OWNER = 'client-v2-rendered-room-owner';

function createRoomMediaStatus(documentObject) {
    const mediaStatusElement = documentObject.createElement('span');
    mediaStatusElement.className = 'room-media-status';
    mediaStatusElement.textContent = 'Media needs rejoin';
    return mediaStatusElement;
}

export function presentRoomRowMediaNeedsRejoin(documentObject, rowElement, mediaNeedsRejoin) {
    rowElement.classList.toggle('media-needs-rejoin', mediaNeedsRejoin);
    rowElement.querySelectorAll('.room-media-status').forEach((element) => element.remove());
    if (mediaNeedsRejoin) {
        rowElement.querySelector('.room-info').appendChild(createRoomMediaStatus(documentObject));
    }
}

export function createRoomListRow({
    documentObject,
    roomId,
    roomButtonDomId,
    roomName,
    roomType,
    roomTypeIcon,
    isActiveVoiceRoom,
    canJoin,
    joinNotice,
    peerElements = [],
    canManagePrivateMembers = false,
    mediaNeedsRejoin = false,
    classificationRefusal = null,
    onLeaveRoom
}) {
    const isTextRoom = roomType === 'text' || roomType === 'forum';
    if (classificationRefusal !== null && isTextRoom) throw new TypeError('Classification refusal rows are voice rows');
    if (!isTextRoom && typeof canJoin !== 'boolean') throw new TypeError('Voice row requires canJoin');
    const roomElement = documentObject.createElement('li');
    roomElement.dataset.clientV2Owner = RENDERED_ROOM_OWNER;
    const rowElement = documentObject.createElement('div');
    rowElement.className = `room-row${isActiveVoiceRoom ? ' active-voice-room' : ''}${mediaNeedsRejoin ? ' media-needs-rejoin' : ''}`;
    rowElement.dataset.clientV2Owner = RENDERED_ROOM_OWNER;
    roomElement.appendChild(rowElement);

    let leaveButton = null;
    if (isActiveVoiceRoom) {
        leaveButton = documentObject.createElement('button');
        leaveButton.className = 'room-leave-button';
        leaveButton.dataset.clientV2Owner = RENDERED_ROOM_OWNER;
        leaveButton.dataset.leaveRoomId = String(roomId ?? '');
        leaveButton.title = 'Leave Voice Channel';
        leaveButton.setAttribute('aria-label', 'Leave Voice Channel');
        leaveButton.type = 'button';
        leaveButton.addEventListener('click', async (event) => {
            event.stopPropagation();
            event.preventDefault();
            await onLeaveRoom(leaveButton);
        });

        const iconElement = documentObject.createElementNS('http://www.w3.org/2000/svg', 'svg');
        iconElement.setAttribute('class', 'pixel-icon room-leave-icon');
        iconElement.setAttribute('width', '22');
        iconElement.setAttribute('height', '22');
        iconElement.setAttribute('viewBox', '0 0 24 24');
        iconElement.setAttribute('fill', 'none');
        iconElement.setAttribute('shape-rendering', 'crispEdges');
        iconElement.setAttribute('aria-hidden', 'true');

        const handsetPath = documentObject.createElementNS('http://www.w3.org/2000/svg', 'path');
        handsetPath.setAttribute('class', 'room-leave-icon-handset');
        handsetPath.setAttribute('fill-rule', 'evenodd');
        handsetPath.setAttribute('clip-rule', 'evenodd');
        handsetPath.setAttribute('fill', 'currentColor');
        handsetPath.setAttribute('d', 'M3 8H5V7H7V6H17V7H19V8H21V12H19V14H17V15H7V14H5V12H3V8ZM7 10H17V15H7V10Z');

        const slashPath = documentObject.createElementNS('http://www.w3.org/2000/svg', 'path');
        slashPath.setAttribute('class', 'room-leave-icon-slash');
        slashPath.setAttribute('fill', 'currentColor');
        slashPath.setAttribute('d', 'M4 18H5V17H6V16H7V15H8V14H9V13H10V12H11V11H12V10H13V9H14V8H15V7H16V6H18V8H17V9H16V10H15V11H14V12H13V13H12V14H11V15H10V16H9V17H8V18H7V19H5V19H4V18Z');

        iconElement.appendChild(handsetPath);
        iconElement.appendChild(slashPath);
        leaveButton.appendChild(iconElement);
    }

    const roomButton = documentObject.createElement('button');
    roomButton.id = roomButtonDomId;
    roomButton.className = isActiveVoiceRoom ? 'active-room-button' : '';
    roomButton.dataset.clientV2Owner = RENDERED_ROOM_OWNER;
    roomButton.dataset.roomId = String(roomId ?? '');
    roomButton.dataset.roomType = String(roomType ?? '');
    roomButton.title = String(roomName || '');
    if (!isTextRoom && classificationRefusal !== null) {
        rowElement.classList.add('room-not-joinable');
        roomButton.setAttribute('aria-disabled', 'true');
        roomButton.title = classificationRefusal.text;
    } else if (!isTextRoom && !canJoin) {
        rowElement.classList.add('room-not-joinable');
        roomButton.setAttribute('aria-disabled', 'true');
        roomButton.title = "You don't have permission to join this voice room";
    }
    roomButton.style.flex = '1';

    const roomInfo = documentObject.createElement('div');
    roomInfo.className = 'room-info';

    const roomTypeIconElement = documentObject.createElement('span');
    roomTypeIconElement.className = 'room-icon';
    roomTypeIconElement.setAttribute('aria-hidden', 'true');
    roomTypeIconElement.textContent = roomTypeIcon;
    roomInfo.appendChild(roomTypeIconElement);

    const roomNameValue = String(roomName || '');
    const roomNameElement = documentObject.createElement('span');
    roomNameElement.className = 'room-name';
    roomNameElement.textContent = roomNameValue;
    roomInfo.appendChild(roomNameElement);

    // Narrow-rail tiers hide .room-name and show this single-character
    // stand-in instead (the main.css/capture-shell "icon + single-char
    // name" pattern), so constrained widths still identify the channel.
    const roomNameShortElement = documentObject.createElement('span');
    roomNameShortElement.className = 'room-name-short';
    roomNameShortElement.setAttribute('aria-hidden', 'true');
    roomNameShortElement.textContent = roomNameValue.trimStart().charAt(0).toUpperCase();
    roomInfo.appendChild(roomNameShortElement);

    if (mediaNeedsRejoin) {
        roomInfo.appendChild(createRoomMediaStatus(documentObject));
    }

    if (joinNotice) {
        const notice = documentObject.createElement('p');
        notice.className = 'room-join-notice';
        notice.setAttribute('role', 'status');
        notice.textContent = joinNotice.text;
        roomInfo.appendChild(notice);
    }
    roomButton.appendChild(roomInfo);

    if (isTextRoom) {
        const unreadBadge = documentObject.createElement('span');
        unreadBadge.className = 'unread-badge';
        unreadBadge.dataset.clientV2Owner = RENDERED_ROOM_OWNER;
        unreadBadge.dataset.unreadFor = String(roomId ?? '');
        unreadBadge.style.display = 'none';
        unreadBadge.style.minWidth = '16px';
        unreadBadge.style.padding = '0 6px';
        unreadBadge.style.borderRadius = '0';
        unreadBadge.style.background = 'var(--primary-color)';
        unreadBadge.style.color = '#fff';
        unreadBadge.style.fontSize = '11px';
        unreadBadge.style.textAlign = 'center';
        unreadBadge.style.marginRight = '6px';
        roomButton.appendChild(unreadBadge);
    }

    rowElement.appendChild(roomButton);

    if (canManagePrivateMembers) {
        const manageButton = documentObject.createElement('button');
        manageButton.className = 'private-room-manage-button';
        manageButton.type = 'button';
        manageButton.dataset.clientV2Owner = RENDERED_ROOM_OWNER;
        manageButton.dataset.managePrivateRoomId = String(roomId ?? '');
        manageButton.title = 'Manage conversation';
        manageButton.setAttribute('aria-label', 'Manage conversation');
        manageButton.textContent = '⋯';
        rowElement.appendChild(manageButton);
    }
    if (leaveButton) {
        rowElement.appendChild(leaveButton);
    }

    const peersListElement = documentObject.createElement('ul');
    peersListElement.dataset.clientV2Owner = RENDERED_ROOM_OWNER;
    peerElements.forEach((peerElement) => {
        peersListElement.appendChild(peerElement);
    });
    roomElement.appendChild(peersListElement);

    return roomElement;
}
