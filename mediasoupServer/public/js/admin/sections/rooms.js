import { commitAccessChange } from '../core/notify.js';
// Rooms section: create/rename/delete rooms, text settings, room roles,
// room access policy, plus admin message visibility moderation.
import { state } from '../core/state.js';
import { parseAdminErrorResponse, readTrimmedText, resolveFirstText } from '../core/api.js';
import {
    replaceDomChildren,
    createDomElement,
    createActionButton,
    createCard,
    createSelectOption,
    createModalContentShell,
    createModalActions
} from '../core/dom.js';
import { showError, showSuccess, showModal, closeModal } from '../core/notify.js';
import { load as loadDashboard } from './dashboard.js';

function readAdminRoomMaxUsers(room) {
    const maxParticipants = Number(room?.maxParticipants);
    return Number.isFinite(maxParticipants) && maxParticipants > 0 ? maxParticipants : 100;
}

function readAdminRoomType(room) {
    const roomType = readTrimmedText(room?.roomType);
    if (roomType === 'voice' || roomType === 'text' || roomType === 'forum') {
        return roomType;
    }

    return 'voice';
}

function roomSupportsChatSettings(roomType) {
    return roomType === 'text' || roomType === 'forum';
}

function resolveAdminUserRoleLabel(user) {
    return resolveFirstText([user?.displayName, user?.name, user?.email], '');
}

const ROOM_ROLE_PAGE_LIMIT = 50;
const roomRoleModalState = {
    roomId: null,
    offset: 0,
    search: '',
    loading: false,
    generation: 0
};

export async function load() {
    replaceDomChildren(document.getElementById('roomsContent'), createDomElement('div', {
        className: 'loading',
        text: 'Loading rooms...'
    }));

    try {
        const response = await fetch('/api/admin/rooms', {
            credentials: 'include'
        });

        if (!response.ok) {
            throw new Error('Failed to load rooms');
        }

        const data = await response.json();
        renderRoomsContent(data.rooms);

    } catch (error) {
        console.error('Failed to load rooms:', error);
        replaceDomChildren(document.getElementById('roomsContent'), createDomElement('div', {
            className: 'error',
            text: `Failed to load rooms: ${error.message}`
        }));
    }
}

function renderRoomsContent(rooms) {
    state.adminRoomCache.clear();
    rooms.forEach((room) => {
        state.adminRoomCache.set(String(room.roomId), room);
    });

    const content = [];

    if (state.adminPanelRefreshEnabled) {
        const workflowCard = createDomElement('div', {
            className: state.currentWorkflowFocus === 'uploads' ? 'card focused-card' : 'card'
        });
        workflowCard.appendChild(createDomElement('h3', {
            text: 'Uploads Workflow',
            className: 'mb-075'
        }));
        const workflowParagraph = createDomElement('p', {
            className: 'muted mb-075'
        });
        workflowParagraph.appendChild(document.createTextNode('Upload controls are managed per room in '));
        workflowParagraph.appendChild(createDomElement('strong', { text: 'Chat Settings' }));
        workflowParagraph.appendChild(document.createTextNode(' for Text and Forum rooms.'));
        workflowCard.appendChild(workflowParagraph);
        const workflowList = createDomElement('ul', {
            className: 'muted',
            style: 'padding-left: 1.25rem;'
        });
        [
            ['Use ', 'Chat Settings', ' on a Text/Forum room.'],
            ['Set ', 'Allow File Upload', ' and ', 'Max File Size', '.'],
            ['Save and validate with a quick upload smoke test.']
        ].forEach((parts) => {
            const item = createDomElement('li');
            parts.forEach((part, index) => {
                if (index % 2 === 1 && parts.length > 1) {
                    item.appendChild(createDomElement('strong', { text: part }));
                } else {
                    item.appendChild(document.createTextNode(part));
                }
            });
            workflowList.appendChild(item);
        });
        workflowCard.appendChild(workflowList);
        content.push(workflowCard);
    }

    const createRoomCard = createDomElement('div', { className: 'card' });
    const createRoomHeader = createDomElement('div', { className: 'card-header' });
    createRoomHeader.appendChild(createDomElement('h3', { text: 'Create New Room' }));
    createRoomCard.appendChild(createRoomHeader);

    const createRoomForm = createDomElement('form', {
        className: 'row',
        dataset: { adminSubmit: 'create-room' }
    });
    createRoomForm.appendChild(createDomElement('input', {
        className: 'admin-input',
        style: 'flex: 1; min-width: 200px; width: auto;',
        attrs: {
            id: 'newRoomName',
            type: 'text',
            placeholder: 'Enter room name',
            required: true
        }
    }));
    const roomTypeSelect = createDomElement('select', {
        className: 'admin-input',
        style: 'width: auto;',
        attrs: {
            id: 'newRoomType',
            required: true
        }
    });
    roomTypeSelect.appendChild(createSelectOption('voice', 'Voice Room'));
    roomTypeSelect.appendChild(createSelectOption('text', 'Text Room'));
    roomTypeSelect.appendChild(createSelectOption('forum', 'Forum Room'));
    createRoomForm.appendChild(roomTypeSelect);
    createRoomForm.appendChild(createDomElement('button', {
        className: 'btn btn-primary',
        text: 'Create Room',
        attrs: { type: 'submit' }
    }));
    createRoomCard.appendChild(createRoomForm);
    content.push(createRoomCard);

    content.push(createCard(`Existing Rooms (${rooms.length})`, [
        rooms.length > 0
            ? renderRoomsTable(rooms)
            : createDomElement('p', { text: 'No rooms found', className: 'muted' })
    ]));

    replaceDomChildren(document.getElementById('roomsContent'), content);
}

function renderRoomsTable(rooms) {
    const table = createDomElement('table', { className: 'table' });
    const thead = createDomElement('thead');
    const headerRow = createDomElement('tr');
    ['Room Name', 'Type', 'Users', 'Created', 'Actions'].forEach((label) => {
        headerRow.appendChild(createDomElement('th', { text: label }));
    });
    thead.appendChild(headerRow);

    const tbody = createDomElement('tbody');

    rooms.forEach((room) => {
        const roomId = (room.roomId || '');
        const createdDate = room.createdAt ? new Date(room.createdAt).toLocaleDateString() : 'N/A';
        const userCount = room.occupancy ?? 0;
        const maxUsers = readAdminRoomMaxUsers(room);
        const typeClasses = {
            voice: 'type-badge type-badge-success',
            text: 'type-badge type-badge-primary',
            forum: 'type-badge type-badge-neutral'
        };
        const roomType = readAdminRoomType(room);
        const typeClass = typeClasses[roomType] || 'type-badge type-badge-neutral';
        const hasChatSettings = roomSupportsChatSettings(roomType);

        const row = createDomElement('tr');
        row.appendChild(createDomElement('td', { text: room.name || '' }));
        const typeCell = createDomElement('td');
        typeCell.appendChild(createDomElement('span', {
            text: roomType.charAt(0).toUpperCase() + roomType.slice(1),
            className: typeClass
        }));
        row.appendChild(typeCell);
        row.appendChild(createDomElement('td', { text: `${userCount} / ${maxUsers}` }));
        row.appendChild(createDomElement('td', { text: createdDate }));

        const actionsCell = createDomElement('td');
        if (room.isPrivate) {
            typeCell.appendChild(createDomElement('span', { text: room.privateRoomKind === 'direct' ? 'Direct message' : 'Private group', className: 'type-badge' }));
            actionsCell.appendChild(createDomElement('span', { text: 'Members manage private conversations in the app.', className: 'text-muted' }));
        } else {
        if (hasChatSettings) {
            actionsCell.appendChild(createActionButton('Chat Settings', 'manage-chat-settings', { roomId }, { className: 'btn btn-secondary' }));
            actionsCell.appendChild(createDomElement('span', { text: ' ' }));
        }
        actionsCell.appendChild(createActionButton('Access', 'manage-room-members', { roomId }, { className: 'btn btn-secondary' }));
        actionsCell.appendChild(createDomElement('span', { text: ' ' }));
        actionsCell.appendChild(createActionButton('Roles', 'manage-room-roles', { roomId }, { className: 'btn btn-primary' }));
        actionsCell.appendChild(createDomElement('span', { text: ' ' }));
        actionsCell.appendChild(createActionButton('Rename', 'rename-room', { roomId }, { className: 'btn btn-secondary' }));
        actionsCell.appendChild(createDomElement('span', { text: ' ' }));
        actionsCell.appendChild(createActionButton('Delete', 'delete-room', { roomId }, { className: 'btn btn-danger' }));
        }
        row.appendChild(actionsCell);
        tbody.appendChild(row);
    });

    table.appendChild(thead);
    table.appendChild(tbody);
    return table;
}

async function createRoom(event) {
    event.preventDefault();

    const roomName = document.getElementById('newRoomName').value.trim();
    const roomType = document.getElementById('newRoomType').value;

    if (!roomName) {
        showError('Please enter a room name');
        return;
    }

    try {
        const response = await fetch('/api/rooms', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            credentials: 'include',
            body: JSON.stringify({
                name: roomName,
                roomType: roomType
            })
        });

        if (!response.ok) {
            const error = await response.json();
            if (error.code === 'ROOM_NAME_EXISTS' && error.error === 'Room name already exists') {
                showError(error.error);
                return;
            }
            throw new Error(error.error);
        }

        showSuccess(`${roomType.charAt(0).toUpperCase() + roomType.slice(1)} room created successfully`);
        document.getElementById('newRoomName').value = '';
        load(); // Reload the rooms list
        loadDashboard(); // Update dashboard stats

    } catch (error) {
        console.error('Failed to create room:', error);
        showError('Failed to create room: ' + error.message);
    }
}

// Manage chat settings for text/forum rooms
async function manageChatSettings(roomId, roomName, roomType) {
    try {
        const response = await fetch(`/api/rooms/${roomId}/chat-settings`, {
            credentials: 'include'
        });

        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || 'Failed to load chat settings');
        }

        const settings = await response.json();

        const content = createDomElement('div', { className: 'modal-content' });
        content.appendChild(createDomElement('h2', { text: `Chat Settings - ${roomName}` }));
        const form = createDomElement('form', {
            attrs: { id: 'chatSettingsForm' },
            dataset: {
                adminSubmit: 'save-chat-settings',
                roomId,
                roomType,
                // History transfer has no admin control; the save echoes the stored value so it
                // never changes through this form (it is creation-locked for private rooms).
                historyTransferEnabled: String(settings.history_transfer_enabled === true)
            }
        });

        const appendNumberField = (labelText, id, value, min, max, step = null, helpText = '') => {
            const group = createDomElement('div', { className: 'form-group' });
            group.appendChild(createDomElement('label', { text: labelText }));
            group.appendChild(createDomElement('input', {
                attrs: {
                    id,
                    type: 'number',
                    value,
                    min,
                    max,
                    step
                }
            }));
            if (helpText) {
                group.appendChild(createDomElement('small', { text: helpText }));
            }
            form.appendChild(group);
        };

        const appendCheckboxField = (id, labelText, checked) => {
            const group = createDomElement('div', { className: 'form-group' });
            const label = createDomElement('label');
            label.appendChild(createDomElement('input', {
                attrs: {
                    id,
                    type: 'checkbox',
                    checked
                }
            }));
            label.appendChild(document.createTextNode(` ${labelText}`));
            group.appendChild(label);
            form.appendChild(group);
            return group.querySelector('input');
        };

        if (roomType !== 'forum') appendNumberField('Message Retention (days)', 'messageRetention', settings.message_retention_days, 0, 3650, 1, '0 uses the server default');
        appendNumberField('Max Message Length', 'maxMessageLength', settings.max_message_length, 0, roomType === 'forum' ? 4000 : 16000, 1, '0 uses the server default');
        appendCheckboxField('allowFileUpload', 'Allow File Upload', settings.allow_file_upload === true);
        appendNumberField(
            'Max File Size (MB)',
            'maxFileSize',
            settings.max_file_size / 1048576,
            1 / 1048576,
            settings.max_file_size_ceiling / 1048576,
            1 / 1048576,
            `Up to ${settings.max_file_size_ceiling / 1048576} MB on this server`
        );
        appendCheckboxField('allowReactions', 'Allow Reactions', settings.allow_reactions === true);
        appendCheckboxField('allowReplies', 'Allow Replies', settings.allow_replies === true);
        const allowEditsInput = appendCheckboxField('allowEdits', 'Allow Message Edits', settings.allow_edits === true);

        const editTimeLimitGroup = createDomElement('div', {
            className: 'form-group',
            attrs: { id: 'editTimeLimitGroup' },
            style: settings.allow_edits === true ? '' : 'display: none;'
        });
        editTimeLimitGroup.appendChild(createDomElement('label', { text: 'Edit Time Limit (minutes)' }));
        editTimeLimitGroup.appendChild(createDomElement('input', {
            attrs: {
                id: 'editTimeLimit',
                type: 'number',
                value: settings.edit_time_limit_minutes,
                min: 0,
                max: 1440
            }
        }));
        editTimeLimitGroup.appendChild(createDomElement('small', { text: '0 uses the server default' }));
        form.appendChild(editTimeLimitGroup);

        const actions = createDomElement('div', { className: 'modal-actions' });
        actions.appendChild(createActionButton('Cancel', 'close-modal', {}, { className: 'btn btn-secondary' }));
        actions.appendChild(createDomElement('button', {
            className: 'btn btn-primary',
            text: 'Save Settings',
            attrs: { type: 'submit' }
        }));
        form.appendChild(actions);
        content.appendChild(form);

        showModal(content);

        allowEditsInput.addEventListener('change', (e) => {
            editTimeLimitGroup.style.display = e.target.checked ? '' : 'none';
        });

    } catch (error) {
        console.error('Failed to load chat settings:', error);
        showError('Failed to load chat settings: ' + error.message);
    }
}

async function saveChatSettings(roomId, historyTransferEnabled, roomType) {
    try {
        const settings = {
            history_transfer_enabled: historyTransferEnabled === true,
            message_retention_days: roomType === 'forum' ? 0 : parseInt(document.getElementById('messageRetention').value),
            max_message_length: parseInt(document.getElementById('maxMessageLength').value),
            allow_file_upload: document.getElementById('allowFileUpload').checked,
            max_file_size: Math.round(parseFloat(document.getElementById('maxFileSize').value) * 1024 * 1024),
            allow_reactions: document.getElementById('allowReactions').checked,
            allow_replies: document.getElementById('allowReplies').checked,
            allow_edits: document.getElementById('allowEdits').checked,
            edit_time_limit_minutes: parseInt(document.getElementById('editTimeLimit').value)
        };

        const response = await fetch(`/api/rooms/${roomId}/chat-settings`, {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
            },
            credentials: 'include',
            body: JSON.stringify(settings)
        });

        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error);
        }

        showSuccess('Chat settings saved successfully');
        closeModal();

    } catch (error) {
        console.error('Failed to save chat settings:', error);
        showError('Failed to save chat settings: ' + error.message);
    }
}

function renameRoom(roomId, currentName) {
    const content = createDomElement('div', { className: 'modal-content', style: 'max-width: 400px;' });
    content.appendChild(createDomElement('h3', { text: 'Rename Room', className: 'mb-100' }));
    const form = createDomElement('form', {
        dataset: {
            adminSubmit: 'perform-rename-room',
            roomId
        }
    });
    form.appendChild(createDomElement('label', {
        text: `Current name: ${currentName}`,
        className: 'muted',
        style: 'display: block; margin-bottom: 0.5rem;'
    }));
    form.appendChild(createDomElement('input', {
        className: 'admin-input mb-100',
        attrs: {
            id: 'renameRoomInput',
            type: 'text',
            placeholder: 'Enter new room name',
            required: true,
            value: currentName
        }
    }));
    const actions = createDomElement('div', { className: 'modal-actions' });
    actions.appendChild(createDomElement('button', {
        className: 'btn btn-primary',
        text: 'Rename',
        attrs: { type: 'submit' }
    }));
    actions.appendChild(createActionButton('Cancel', 'close-modal', {}, { className: 'btn btn-secondary' }));
    form.appendChild(actions);
    content.appendChild(form);

    showModal(content);
    document.getElementById('renameRoomInput').focus();
}

async function performRenameRoom(event, roomId) {
    event.preventDefault();

    const newName = document.getElementById('renameRoomInput').value.trim();
    if (!newName) {
        showError('Please enter a room name');
        return;
    }

    try {
        const response = await fetch(`/api/rooms/${roomId}`, {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json',
            },
            credentials: 'include',
            body: JSON.stringify({ name: newName })
        });

        if (!response.ok) {
            const error = await response.json();
            if (error.code === 'ROOM_NAME_EXISTS' && error.error === 'Room name already exists') {
                showError(error.error);
                return;
            }
            throw new Error(error.error);
        }

        closeModal();
        showSuccess('Room renamed successfully');
        load(); // Reload the rooms list

    } catch (error) {
        console.error('Failed to rename room:', error);
        showError('Failed to rename room: ' + error.message);
    }
}

function deleteRoom(roomId, roomName) {
    const content = createDomElement('div', { className: 'modal-content', style: 'max-width: 400px;' });
    content.appendChild(createDomElement('h3', { text: 'Delete Room', className: 'mb-100' }));
    const paragraph = createDomElement('p', { className: 'mb-150' });
    paragraph.appendChild(document.createTextNode('Are you sure you want to delete the room "'));
    paragraph.appendChild(createDomElement('strong', { text: roomName }));
    paragraph.appendChild(document.createTextNode('"? This action cannot be undone.'));
    content.appendChild(paragraph);
    const actions = createDomElement('div', { className: 'modal-actions' });
    actions.appendChild(createActionButton('Delete', 'perform-delete-room', { roomId }, { className: 'btn btn-danger' }));
    actions.appendChild(createActionButton('Cancel', 'close-modal', {}, { className: 'btn btn-secondary' }));
    content.appendChild(actions);

    showModal(content);
}

async function performDeleteRoom(roomId) {
    try {
        const response = await fetch(`/api/rooms/${roomId}`, {
            method: 'DELETE',
            credentials: 'include'
        });

        if (!response.ok) {
            const error = await response.json();
            const errorMessage = typeof error.error.trim() === 'string' && error.error
                ? error.error
                : 'Failed to delete room';
            throw new Error(errorMessage);
        }

        closeModal();
        showSuccess('Room deleted successfully');
        load(); // Reload the rooms list
        loadDashboard(); // Update dashboard stats

    } catch (error) {
        console.error('Failed to delete room:', error);
        showError('Failed to delete room: ' + error.message);
    }
}

// Room-specific role management
async function manageRoomRoles({ roomId, offset = 0, search = '' }) {
    const normalizedRoomId = (roomId || '');
    const room = state.adminRoomCache.get(normalizedRoomId);
    if (!room) {
        showError('Room record is no longer loaded');
        return;
    }
    if (roomRoleModalState.loading) {
        return;
    }
    roomRoleModalState.roomId = normalizedRoomId;
    roomRoleModalState.offset = Math.max(Number(offset) || 0, 0);
    roomRoleModalState.search = String(search || '').trim();
    roomRoleModalState.loading = true;
    const generation = roomRoleModalState.generation + 1;
    roomRoleModalState.generation = generation;
    try {
        const query = new URLSearchParams({
            limit: String(ROOM_ROLE_PAGE_LIMIT),
            offset: String(roomRoleModalState.offset)
        });
        if (roomRoleModalState.search) {
            query.set('search', roomRoleModalState.search);
        }
        const [assignmentsResponse, rolesResponse] = await Promise.all([
            fetch(`/api/rooms/${normalizedRoomId}/role-assignments?${query}`, { credentials: 'include' }),
            fetch('/api/roles', { credentials: 'include' })
        ]);

        if (!assignmentsResponse.ok || !rolesResponse.ok) {
            throw new Error('Failed to load users or roles');
        }

        const { users, pagination, removedMembers } = await assignmentsResponse.json();
        const { roles } = await rolesResponse.json();
        if (!Array.isArray(users) || !pagination || !Array.isArray(roles) || !Array.isArray(removedMembers)) {
            throw new Error('Room role response is malformed');
        }
        if (generation !== roomRoleModalState.generation) {
            return;
        }

        const removedUserIds = new Set(removedMembers.map(member => member.userId));
        const tbody = createDomElement('tbody');
        users.forEach((user) => {
            const row = createDomElement('tr');
            row.appendChild(createDomElement('td', { text: resolveAdminUserRoleLabel(user) }));
            row.appendChild(createDomElement('td', { text: user.email || '' }));

            const selectCell = createDomElement('td');
            const select = createDomElement('select', {
                className: 'admin-input',
                style: 'width: auto; padding: 0.25rem;',
                attrs: { id: `role-${user.id}` }
            });
            select.appendChild(createSelectOption('', 'No room-specific role', !user.roomRole));
            roles.forEach((role) => {
                select.appendChild(createSelectOption(role.id, role.name || '', user.roomRole?.roleId === role.id));
            });
            selectCell.appendChild(select);
            row.appendChild(selectCell);

            const actionCell = createDomElement('td');
            if (removedUserIds.has(user.id)) {
                selectCell.replaceChildren(createDomElement('span', { text: 'Removed' }));
            } else {
                actionCell.appendChild(createActionButton('Update', 'update-user-room-role', {
                    userId: user.id, roomId: normalizedRoomId
                }, { className: 'btn btn-primary btn-sm' }));
                actionCell.appendChild(createActionButton('Remove from room', 'remove-room-member', {
                    userId: user.id, roomId: normalizedRoomId
                }, { className: 'btn btn-danger btn-sm' }));
            }
            row.appendChild(actionCell);
            tbody.appendChild(row);
        });

        const content = createDomElement('div', { className: 'modal-content', style: 'max-width: 900px;' });
        content.appendChild(createDomElement('h2', { text: `Room Role Assignments - ${room.name || ''}` }));
        content.appendChild(createDomElement('p', {
            text: 'Assign room-specific roles to users. These override global roles within this room.',
            className: 'muted mb-150'
        }));

        content.appendChild(createDomElement('p', { text: 'Remove from room keeps an account out of this room on every device until you add it back. Other rooms and server membership stay unchanged.' }));
        const removedSection = createDomElement('section');
        removedSection.appendChild(createDomElement('h3', { text: 'Removed from this room' }));
        if (removedMembers.length === 0) removedSection.appendChild(createDomElement('p', { text: 'No removed members.' }));
        for (const member of removedMembers) {
            const row = createDomElement('div');
            row.appendChild(createDomElement('span', { text: `${member.label} · Removed by ${member.removedByLabel ?? 'Deleted account'} · ${new Date(member.removedAt).toLocaleString()} ` }));
            row.appendChild(createActionButton('Add back', 'add-back-room-member', {
                userId: member.userId, roomId: normalizedRoomId, roleId: member.previousRole?.roleId ?? ''
            }, { className: 'btn btn-primary btn-sm' }));
            removedSection.appendChild(row);
        }
        content.appendChild(removedSection);

        const searchForm = createDomElement('form', {
            attrs: { id: 'roomRoleSearchForm' },
            dataset: { adminSubmit: 'room-role-search', roomId: normalizedRoomId }
        });
        searchForm.appendChild(createDomElement('input', {
            className: 'admin-input',
            attrs: {
                id: 'roomRoleSearchInput',
                type: 'search',
                value: roomRoleModalState.search,
                placeholder: 'Search users'
            }
        }));
        searchForm.appendChild(createDomElement('button', {
            text: 'Search',
            className: 'btn btn-secondary',
            attrs: { type: 'submit' }
        }));
        content.appendChild(searchForm);

        const tableWrapper = createDomElement('div', { style: 'max-height: 400px; overflow-y: auto;' });
        const table = createDomElement('table', { className: 'table' });
        const thead = createDomElement('thead');
        const headerRow = createDomElement('tr');
        ['User', 'Email', 'Room Role', 'Actions'].forEach((label) => {
            headerRow.appendChild(createDomElement('th', { text: label }));
        });
        thead.appendChild(headerRow);
        table.appendChild(thead);
        table.appendChild(tbody);
        tableWrapper.appendChild(table);
        content.appendChild(tableWrapper);

        const actions = createDomElement('div', { className: 'modal-actions' });
        actions.appendChild(createActionButton('Previous', 'navigate-room-role-page', {
            roomId: normalizedRoomId,
            offset: String(Math.max(Number(pagination.offset) - Number(pagination.limit), 0))
        }, { className: 'btn btn-secondary', disabled: Number(pagination.offset) === 0 }));
        actions.appendChild(createDomElement('span', {
            text: `${Math.min(Number(pagination.offset) + users.length, Number(pagination.total))} of ${Number(pagination.total)}`
        }));
        actions.appendChild(createActionButton('Next', 'navigate-room-role-page', {
            roomId: normalizedRoomId,
            offset: String(Number(pagination.offset) + Number(pagination.limit))
        }, {
            className: 'btn btn-secondary',
            disabled: Number(pagination.offset) + users.length >= Number(pagination.total)
        }));
        actions.appendChild(createActionButton('Close', 'close-modal', {}, { className: 'btn btn-secondary' }));
        content.appendChild(actions);

        showModal(content);

    } catch (error) {
        console.error('Failed to manage room roles:', error);
        showError('Failed to load room role data: ' + error.message);
    } finally {
        if (generation === roomRoleModalState.generation) {
            roomRoleModalState.loading = false;
        }
    }
}

async function removeRoomMember(userId, roomId) {
    try {
        const response = await commitAccessChange(`/api/rooms/${roomId}/removed-members/${userId}`, 'PUT', {},
            { roomRemoval: { userId, roomId } },
            'Remove from room. This account loses this room on all devices until added back. Other rooms and server membership stay unchanged.');
        if (!response) return;
        if (!response.ok) throw new Error((await response.json()).error);
        showSuccess('Account removed from this room');
        await manageRoomRoles({ roomId, offset: roomRoleModalState.offset, search: roomRoleModalState.search });
    } catch (error) {
        showError(error.message);
    }
}

async function addBackRoomMember(userId, roomId, roleId) {
    try {
        const restoredRoleId = roleId ?? null;
        const response = await commitAccessChange(`/api/rooms/${roomId}/role-assignments/${userId}`, 'PUT',
            { roleId: restoredRoleId }, { roomRole: { userId, roomId, roleId: restoredRoleId } }, 'Add back to room');
        if (!response) return;
        if (!response.ok) throw new Error((await response.json()).error);
        showSuccess('Account added back to this room');
        await manageRoomRoles({ roomId, offset: roomRoleModalState.offset, search: roomRoleModalState.search });
    } catch (error) {
        showError(error.message);
    }
}

async function updateUserRoomRole(userId, roomId) {
    try {
        const selectElement = document.getElementById(`role-${userId}`);
        const roleId = selectElement.value;

        const response = await commitAccessChange(`/api/rooms/${roomId}/role-assignments/${userId}`, 'PUT', { roleId: roleId || null }, { roomRole: { userId, roomId, roleId: roleId || null } }, 'Review room role');
        if (!response) return;

        if (!response.ok) {
            const errorData = await response.json().catch(() => ({ error: 'Unknown error' }));
            throw new Error(errorData.error || `Failed to update role (${response.status})`);
        }
        showSuccess(roleId ? 'Room role updated successfully' : 'Room role removed successfully');
        await manageRoomRoles({
            roomId,
            offset: roomRoleModalState.offset,
            search: roomRoleModalState.search
        });

    } catch (error) {
        console.error('Failed to update user room role:', error);
        showError('Failed to update role: ' + error.message);
    }
}

async function showRoomMembersModal(roomId, roomName) {
    try {
        const policyResponse = await fetch(`/api/rooms/${roomId}/chat-policy`, { credentials: 'include' });

        if (!policyResponse.ok) {
            const error = await policyResponse.json().catch(() => ({}));
            throw new Error(error.error || 'Failed to load room chat policy');
        }

        const policy = await policyResponse.json();
        const roles = policy.roles || [];
        const requiredRoleId = policy.policy?.requiredRoleId || '';
        const isPrivate = policy.policy?.isPrivate === true;

        const content = createModalContentShell(`Room Access - ${roomName}`, { className: 'large-modal', headerClose: true, titleTag: 'h3' });
        const body = createDomElement('div', { className: 'modal-body' });

        const policyRow = createDomElement('div', { className: 'admin-toolbar' });
        const roleSelect = createDomElement('select', { attrs: { id: 'roomChatRequiredRole' } });
        const allActiveOption = createSelectOption('', 'All active users', requiredRoleId === '');
        if (isPrivate) {
            allActiveOption.disabled = true;
        }
        roleSelect.appendChild(allActiveOption);
        roles.forEach((role) => {
            roleSelect.appendChild(createSelectOption(role.id, role.name || role.id, requiredRoleId === role.id));
        });
        policyRow.appendChild(roleSelect);
        policyRow.appendChild(createActionButton('Save Policy', 'save-room-chat-policy', { roomId }, { className: 'btn btn-primary' }));
        body.appendChild(policyRow);
        body.appendChild(createDomElement('p', {
            text: requiredRoleId
                ? 'Users with the selected global or room role can access this room.'
                : 'All eligible active users can access this room.',
            className: 'muted mb-100'
        }));
        content.appendChild(body);
        content.appendChild(createModalActions([
            createActionButton('Close', 'close-modal', {}, { className: 'btn btn-secondary' })
        ]));
        showModal(content);
    } catch (error) {
        console.error('Failed to load room chat policy:', error);
        showError('Failed to load room chat policy: ' + error.message);
    }
}

async function saveRoomChatPolicy(roomId) {
    try {
        const requiredRoleId = document.getElementById('roomChatRequiredRole')?.value || null;
        const response = await commitAccessChange(`/api/rooms/${roomId}/chat-policy`, 'PUT', { requiredRoleId }, { roomPolicy: { roomId, requiredRoleId } }, 'Review room policy');
        if (!response) return;
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || 'Failed to save policy');
        }
        showSuccess('Room access policy saved');
        const room = state.adminRoomCache.get(String(roomId));
        showRoomMembersModal(roomId, room?.name || '');
    } catch (error) {
        console.error('Failed to save room chat policy:', error);
        showError('Failed to save room chat policy: ' + error.message);
    }
}

async function toggleMessageVisibility(messageId, hide) {
    try {
        const response = await fetch(`/api/chat/messages/${messageId}/visibility`, {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json'
            },
            credentials: 'include',
            body: JSON.stringify({
                hidden: hide,
                reason: hide ? 'Hidden by admin' : null
            })
        });

        if (!response.ok) {
            throw new Error(await parseAdminErrorResponse(response, 'Failed to update message visibility'));
        }

        showSuccess(`Message ${hide ? 'hidden' : 'unhidden'} successfully`);
        closeModal();

    } catch (error) {
        console.error('Failed to update message visibility:', error);
        showError('Failed to update message visibility: ' + error.message);
    }
}

export const actions = {
    click: {
        'remove-room-member': el => removeRoomMember(el.dataset.userId, el.dataset.roomId),
        'add-back-room-member': el => addBackRoomMember(el.dataset.userId, el.dataset.roomId, el.dataset.roleId === '' ? null : el.dataset.roleId),
        'manage-chat-settings': (el) => {
            const room = state.adminRoomCache.get(String(el.dataset.roomId));
            if (!room) {
                showError('Room record is no longer loaded');
                return;
            }
            manageChatSettings(el.dataset.roomId, room.name || '', readAdminRoomType(room));
        },
        'manage-room-roles': (el) => {
            const room = state.adminRoomCache.get(String(el.dataset.roomId));
            if (!room) {
                showError('Room record is no longer loaded');
                return;
            }
            manageRoomRoles({ roomId: el.dataset.roomId, offset: 0, search: '' });
        },
        'navigate-room-role-page': (el) => {
            manageRoomRoles({
                roomId: el.dataset.roomId,
                offset: Number(el.dataset.offset),
                search: roomRoleModalState.search
            });
        },
        'manage-room-members': (el) => {
            const room = state.adminRoomCache.get(String(el.dataset.roomId));
            if (!room) {
                showError('Room record is no longer loaded');
                return;
            }
            showRoomMembersModal(el.dataset.roomId, room.name || '');
        },
        'rename-room': (el) => {
            const room = state.adminRoomCache.get(String(el.dataset.roomId));
            if (!room) {
                showError('Room record is no longer loaded');
                return;
            }
            renameRoom(el.dataset.roomId, room.name || '');
        },
        'delete-room': (el) => {
            const room = state.adminRoomCache.get(String(el.dataset.roomId));
            if (!room) {
                showError('Room record is no longer loaded');
                return;
            }
            deleteRoom(el.dataset.roomId, room.name || '');
        },
        'perform-delete-room': (el) => {
            performDeleteRoom(el.dataset.roomId);
        },
        'update-user-room-role': (el) => {
            updateUserRoomRole(el.dataset.userId, el.dataset.roomId);
        },
        'save-room-chat-policy': (el) => {
            saveRoomChatPolicy(el.dataset.roomId);
        },
        'toggle-message-visibility': (el) => {
            toggleMessageVisibility(el.dataset.messageId, el.dataset.hidden === 'true');
        }
    },
    submit: {
        'create-room': (form, event) => {
            createRoom(event);
        },
        'perform-rename-room': (form, event) => {
            performRenameRoom(event, form.dataset.roomId);
        },
        'save-chat-settings': (form) => {
            saveChatSettings(form.dataset.roomId, form.dataset.historyTransferEnabled === 'true', form.dataset.roomType);
        },
        'room-role-search': (form, event) => {
            event.preventDefault();
            manageRoomRoles({
                roomId: form.dataset.roomId,
                offset: 0,
                search: document.getElementById('roomRoleSearchInput')?.value || ''
            });
        }
    }
};
