import { commitAccessChange, confirmAccountDeletion, showConsequenceConfirm } from '../core/notify.js';
// Users section: list, filters, edit/roles/status modals.
import { state } from '../core/state.js';
import { parseAdminErrorResponse, resolveFirstText } from '../core/api.js';
import {
    appendDomContent,
    replaceDomChildren,
    createDomElement,
    createActionButton,
    createCard,
    createSelectOption,
    createFormGroup,
    createModalActions,
    createModalContentShell
} from '../core/dom.js';
import { showError, showSuccess, showModal, closeModal } from '../core/notify.js';
import { load as loadDashboard } from './dashboard.js';

function resolveAdminUserDisplayName(user, fallback = 'N/A') {
    return resolveFirstText([user?.displayName, user?.name], fallback);
}

export async function load() {
    replaceDomChildren(document.getElementById('usersContent'), createDomElement('div', {
        className: 'loading',
        text: 'Loading users...'
    }));

    try {
        const params = new URLSearchParams({
            page: String(state.userListState.page),
            limit: String(state.userListState.limit)
        });
        if (state.userListState.status) {
            params.set('status', state.userListState.status);
        }
        if (state.userListState.search) {
            params.set('search', state.userListState.search);
        }
        const response = await fetch(`/api/users?${params.toString()}`, { credentials: 'include' });

        if (!response.ok) {
            throw new Error('Failed to load users');
        }

        const data = await response.json();
        renderUsersTable(data.users || [], data.pagination || {}, data.statusCounts || {});

    } catch (error) {
        console.error('Failed to load users:', error);
        replaceDomChildren(document.getElementById('usersContent'), createDomElement('div', {
            className: 'error',
            text: `Failed to load users: ${error.message}`
        }));
    }
}

function renderUsersTable(users, pagination = {}, statusCounts = {}) {
    state.adminUserCache.clear();
    // Selection is page-scoped: every table reload (page change, filter,
    // post-delete refresh) starts from an empty selection.
    state.adminSelectedUserIds.clear();
    users.forEach((user) => {
        state.adminUserCache.set(String(user.id), user);
    });

    const controls = createDomElement('form', {
        className: 'admin-toolbar',
        dataset: { adminSubmit: 'filter-users' }
    });
    controls.appendChild(createDomElement('input', {
        attrs: {
            id: 'userSearchInput',
            type: 'search',
            placeholder: 'Search users',
            value: state.userListState.search
        }
    }));
    const statusSelect = createDomElement('select', { attrs: { id: 'userStatusFilter' } });
    [
        ['', `All (${pagination.total ?? 0})`],
        ['ACTIVE', `Active (${statusCounts.ACTIVE || 0})`],
        ['PENDING_MANUAL_APPROVAL', `Pending approval (${statusCounts.PENDING_MANUAL_APPROVAL || 0})`],
        ['PENDING_EMAIL_VERIFICATION', `Pending email (${statusCounts.PENDING_EMAIL_VERIFICATION || 0})`],
        ['PENDING_DELETION', `Pending deletion (${statusCounts.PENDING_DELETION || 0})`],
        ['SUSPENDED', `Suspended (${statusCounts.SUSPENDED || 0})`],
        ['NO_PROFILE', `No profile (${statusCounts.NO_PROFILE || 0})`]
    ].forEach(([value, label]) => {
        statusSelect.appendChild(createSelectOption(value, label, state.userListState.status === value));
    });
    controls.appendChild(statusSelect);
    controls.appendChild(createDomElement('button', {
        className: 'btn btn-primary',
        text: 'Apply',
        attrs: { type: 'submit' }
    }));

    const currentPage = Number(pagination.page || state.userListState.page);
    const pageCount = Number(pagination.pageCount || 1);
    const pager = createDomElement('div', { className: 'admin-pager' });
    pager.appendChild(createActionButton('Previous', 'navigate-users-page', { page: String(Math.max(currentPage - 1, 1)) }, {
        className: 'btn btn-secondary btn-sm',
        disabled: currentPage <= 1
    }));
    pager.appendChild(createDomElement('span', { text: `Page ${currentPage} of ${pageCount}` }));
    pager.appendChild(createActionButton('Next', 'navigate-users-page', { page: String(Math.min(currentPage + 1, pageCount)) }, {
        className: 'btn btn-secondary btn-sm',
        disabled: currentPage >= pageCount
    }));

    const selectionBar = createDomElement('div', { className: 'admin-toolbar' });
    selectionBar.appendChild(createActionButton('Delete Selected (0)', 'confirm-bulk-delete-users', {}, {
        className: 'btn btn-danger btn-sm',
        disabled: true
    }));
    selectionBar.lastChild.id = 'bulkDeleteUsersButton';

    replaceDomChildren(document.getElementById('usersContent'), [
        controls,
        selectionBar,
        createCard(`Users (${pagination.total ?? users.length})`, [
            users.length > 0
                ? renderUserTable(users, state.userListState.status === 'PENDING_MANUAL_APPROVAL', 'paged')
                : createDomElement('p', { text: 'No users found', className: 'muted' })
        ]),
        pager
    ]);
}

function syncBulkDeleteUsersButton() {
    const button = document.getElementById('bulkDeleteUsersButton');
    if (!button) {
        return;
    }
    const count = state.adminSelectedUserIds.size;
    button.textContent = `Delete Selected (${count})`;
    button.disabled = count === 0;
}

function renderUserTable(users, showApproveActions, userType = 'active') {
    void userType;

    const table = createDomElement('table', { className: 'table' });
    const thead = createDomElement('thead');
    const headerRow = createDomElement('tr');
    headerRow.appendChild(createDomElement('th', {}, [
        createDomElement('input', {
            attrs: {
                type: 'checkbox',
                'aria-label': 'Select all users on this page',
                id: 'selectAllUsersCheckbox'
            },
            dataset: { adminChange: 'toggle-select-all-users' }
        })
    ]));
    ['Name', 'Email', 'Verified', 'Status', 'Registered', 'Actions'].forEach((label) => {
        headerRow.appendChild(createDomElement('th', { text: label }));
    });
    thead.appendChild(headerRow);

    const tbody = createDomElement('tbody');

    users.forEach((user) => {
        const createdDate = new Date(user.createdAt).toLocaleDateString();
        const displayName = resolveAdminUserDisplayName(user);
        const statusClasses = {
            'ACTIVE': 'text-success',
            'PENDING_EMAIL_VERIFICATION': 'text-warning',
            'PENDING_MANUAL_APPROVAL': 'text-primary',
            'PENDING_DELETION': 'text-warning',
            'SUSPENDED': 'text-error',
            'NO_PROFILE': 'muted'
        };
        const row = createDomElement('tr');

        row.appendChild(createDomElement('td', {}, [
            createDomElement('input', {
                className: 'admin-user-select-checkbox',
                attrs: {
                    type: 'checkbox',
                    'aria-label': `Select ${user.email || displayName}`,
                    checked: state.adminSelectedUserIds.has(String(user.id))
                },
                dataset: { adminChange: 'toggle-user-selected', userId: user.id }
            })
        ]));
        row.appendChild(createDomElement('td', { text: displayName }));
        row.appendChild(createDomElement('td', { text: user.email || '' }));
        row.appendChild(createDomElement('td', {}, [
            createDomElement('span', {
                text: user.emailVerified ? '✓ Verified' : '✗ Unverified',
                className: user.emailVerified ? 'text-success' : 'text-error'
            })
        ]));
        row.appendChild(createDomElement('td', {}, [
            createDomElement('span', {
                text: user.status || 'UNKNOWN',
                className: statusClasses[user.status] || 'muted'
            })
        ]));
        row.appendChild(createDomElement('td', { text: createdDate }));

        const actionsCell = createDomElement('td');
        const actionButtons = user.status === 'PENDING_DELETION'
            ? [createDomElement('span', { text: 'Secure cleanup in progress', className: 'text-warning' })]
            : [
                createActionButton('Edit', 'show-user-edit-modal', { userId: user.id }, { className: 'btn btn-primary btn-sm' }),
                createDomElement('span', { text: ' ' }),
                createActionButton('Roles', 'show-role-management-modal', { userId: user.id }, { className: 'btn btn-secondary btn-sm' }),
                createDomElement('span', { text: ' ' }),
                createActionButton('Reset link', 'issue-password-reset-link', { userId: user.id }, { className: 'btn btn-secondary btn-sm' })
            ];

        if (showApproveActions || user.status === 'PENDING_MANUAL_APPROVAL') {
            actionButtons.push(
                createDomElement('span', { text: ' ' }),
                createActionButton('Approve', 'approve-user', { userId: user.id }, { className: 'btn btn-primary btn-sm' })
            );
        }

        if (user.status === 'ACTIVE') {
            actionButtons.push(
                createDomElement('span', { text: ' ' }),
                createActionButton('Suspend', 'update-user-status', { userId: user.id, newStatus: 'SUSPENDED' }, { className: 'btn btn-danger btn-sm' })
            );
        } else if (user.status === 'SUSPENDED') {
            actionButtons.push(
                createDomElement('span', { text: ' ' }),
                createActionButton('Activate', 'update-user-status', { userId: user.id, newStatus: 'ACTIVE' }, { className: 'btn btn-success btn-sm' })
            );
        }

        if (user.status !== 'PENDING_DELETION') {
            actionButtons.push(
                createDomElement('span', { text: ' ' }),
                createActionButton('Delete', 'confirm-delete-user', { userId: user.id }, { className: 'btn btn-danger btn-sm' })
            );
        }

        appendDomContent(actionsCell, actionButtons);
        row.appendChild(actionsCell);
        tbody.appendChild(row);
    });

    table.appendChild(thead);
    table.appendChild(tbody);
    return table;
}

async function confirmDeleteUser(userId, email) {
    try {
        if (await confirmAccountDeletion([userId], new Map([[userId, email]]))) await performDeleteUser(userId);
    } catch (error) {
        showError(error.message);
    }
}

async function performDeleteUser(userId) {
    try {
        const response = await fetch(`/api/users/${userId}`, {
            method: 'DELETE',
            credentials: 'include'
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || 'Failed to delete user');
        }
        const { deletionJob } = await response.json();
        showDeletionJobs([deletionJob]);
        showSuccess(deletionJob.state === 'completed' ? 'User deleted successfully' : 'Secure account deletion started');
        load();
        loadDashboard();
    } catch (error) {
        console.error('Failed to delete user:', error);
        showError('Failed to delete user: ' + error.message);
    }
}

function showDeletionJobs(jobs) {
    const content = createModalContentShell('Secure Account Deletion', { maxWidth: '620px', titleTag: 'h3' });
    for (const job of jobs) {
        content.appendChild(createDomElement('p', {
            text: `User ${job.userId}: ${job.state === 'completed' ? 'completed' : 'waiting for signed cleanup'}`,
            className: job.state === 'completed' ? 'text-success' : 'text-warning'
        }));
        const pendingRooms = new Map();
        for (const task of job.roomTasks || []) {
            if (task.state === 'pending') {
                pendingRooms.set(task.roomId, task.details?.roomName || task.roomId);
            }
        }
        if (pendingRooms.size > 0) {
            const list = createDomElement('ul', { className: 'mb-150' });
            for (const [roomId, roomName] of pendingRooms) {
                list.appendChild(createDomElement('li', {}, [
                    createDomElement('strong', { text: roomName }),
                    document.createTextNode(' — signed MLS cleanup pending '),
                    createActionButton('Delete entire room', 'confirm-room-delete-override', {
                        jobId: job.jobId,
                        roomId,
                        roomName
                    }, { className: 'btn btn-danger btn-sm' })
                ]));
            }
            content.appendChild(list);
        }
    }
    content.appendChild(createModalActions([
        createActionButton('Close', 'close-modal', {}, { className: 'btn btn-secondary' })
    ]));
    showModal(content);
}

function confirmRoomDeleteOverride({ jobId, roomId, roomName }) {
    const content = createModalContentShell('Delete Entire Private Room', { maxWidth: '520px', titleTag: 'h3' });
    content.appendChild(createDomElement('p', {
        text: `This will permanently delete ${roomName} and destroy all encrypted history for every surviving member. The room cannot be recovered.`,
        className: 'text-error mb-150'
    }));
    content.appendChild(createModalActions([
        createActionButton(`Delete ${roomName}`, 'perform-room-delete-override', {
            jobId,
            roomId
        }, { className: 'btn btn-danger' }),
        createActionButton('Cancel', 'close-modal', {}, { className: 'btn btn-secondary' })
    ]));
    showModal(content);
}

async function performRoomDeleteOverride({ jobId, roomId }) {
    try {
        const response = await fetch(`/api/user-deletions/${jobId}/room-delete-overrides`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ roomId, confirmationRoomId: roomId })
        });
        if (!response.ok) {
            throw new Error(await parseAdminErrorResponse(response, 'Failed to delete private room'));
        }
        const { override: result } = await response.json();
        closeModal();
        showSuccess(`Deleted private room ${result.roomName}`);
        load();
        loadDashboard();
    } catch (error) {
        console.error('Failed to override account deletion room cleanup:', error);
        showError('Failed to delete private room: ' + error.message);
    }
}

async function confirmBulkDeleteUsers(userIds) {
    try {
        if (await confirmAccountDeletion(userIds, new Map(userIds.map((userId) => [userId, state.adminUserCache.get(String(userId)).email])))) await performBulkDeleteUsers(userIds);
    } catch (error) {
        showError(error.message);
    }
}

async function performBulkDeleteUsers(userIds) {
    try {
        const response = await fetch('/api/users', {
            method: 'DELETE',
            headers: {
                'Content-Type': 'application/json',
            },
            credentials: 'include',
            body: JSON.stringify({ userIds })
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || 'Failed to delete users');
        }
        const { deletionJobs } = await response.json();
        showDeletionJobs(deletionJobs);
        const completedCount = deletionJobs.filter((job) => job.state === 'completed').length;
        showSuccess(`Started ${deletionJobs.length} secure deletions; ${completedCount} completed immediately`);
        load();
        loadDashboard();
    } catch (error) {
        console.error('Failed to bulk delete users:', error);
        showError('Failed to delete users: ' + error.message);
    }
}

async function issuePasswordResetLink(userId) {
    if (!await showConsequenceConfirm('Password reset link', 'The link lets this person choose a new password for one hour. Using it signs them out of every device. Their two-factor authentication and encrypted messages are not changed.')) return;
    try {
        const response = await fetch(`/api/users/${userId}/password-reset-link`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({})
        });
        if (!response.ok) throw new Error(await parseAdminErrorResponse(response, 'Failed to create password reset link'));
        const { url, expiresAt } = await response.json();
        const content = createModalContentShell('Password reset link', { maxWidth: '520px', titleTag: 'h3' });
        const input = createDomElement('input', { attrs: { type: 'text', value: url, readonly: true, 'aria-label': 'Password reset link' } });
        const copy = createDomElement('button', { className: 'btn btn-primary', text: 'Copy', attrs: { type: 'button' } });
        copy.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(url);
                showSuccess('Link copied');
            } catch (error) {
                showError(`Could not copy link: ${error.message}`);
            }
        });
        content.append(input, createDomElement('p', { text: `Expires ${new Date(expiresAt).toLocaleString()}` }), createModalActions([
            copy,
            createActionButton('Close', 'close-modal', {}, { className: 'btn btn-secondary' })
        ]));
        showModal(content);
    } catch (error) {
        showError(error.message);
    }
}

async function approveUser(userId) {
    try {
        const response = await fetch(`/api/users/${userId}/approval`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            credentials: 'include',
            body: JSON.stringify({})
        });

        if (!response.ok) {
            throw new Error('Failed to approve user');
        }

        showSuccess('User approved successfully');
        load(); // Reload the users list
        loadDashboard(); // Update dashboard stats

    } catch (error) {
        console.error('Failed to approve user:', error);
        showError('Failed to approve user: ' + error.message);
    }
}

async function showRoleManagementModal(userId) {
    try {
        // First get current user roles
        const rolesResponse = await fetch(`/api/users/${userId}/roles`, {
            credentials: 'include'
        });

        if (!rolesResponse.ok) {
            throw new Error('Failed to load user roles');
        }

        const { roles: currentRoles = [] } = await rolesResponse.json();

        // Fetch available roles from API
        const availableRolesResponse = await fetch('/api/roles', {
            credentials: 'include'
        });

        if (!availableRolesResponse.ok) {
            throw new Error('Failed to fetch available roles');
        }

        const { roles: availableRoles } = await availableRolesResponse.json();

        const content = createModalContentShell('Manage User Roles', { maxWidth: '400px' });
        const form = createDomElement('form', { attrs: { id: 'roleForm' } });
        availableRoles.forEach((role) => {
            const isChecked = currentRoles.some((r) => r.room_id === null && (r.role_name === role.name || r.role_id === role.id));
            const label = createDomElement('label', {
                style: 'margin: 0.5rem 0;'
            });
            label.appendChild(createDomElement('input', {
                attrs: {
                    type: 'checkbox',
                    value: role.id,
                    checked: isChecked
                }
            }));
            label.appendChild(document.createTextNode(` ${role.name}`));
            if (role.description) {
                label.appendChild(createDomElement('span', {
                    text: role.description,
                    className: 'muted',
                    style: 'font-size: 0.875rem; margin-left: 0.5rem;'
                }));
            }
            form.appendChild(label);
        });
        form.appendChild(createModalActions([
            createActionButton('Save', 'save-user-roles', { userId }, { className: 'btn btn-primary' }),
            createActionButton('Cancel', 'close-modal', {}, { className: 'btn btn-secondary' })
        ]));
        content.appendChild(form);

        showModal(content);

    } catch (error) {
        console.error('Failed to show role management modal:', error);
        showError('Failed to load roles: ' + error.message);
    }
}

async function saveUserRoles(userId) {
    try {
        const checkboxes = document.querySelectorAll('#roleForm input[type="checkbox"]:checked');
        const selectedRoleIds = Array.from(checkboxes).map(cb => cb.value);

        const response = await commitAccessChange(`/api/users/${userId}/roles`, 'PUT', { roleIds: selectedRoleIds }, { globalRoles: { userId, roleIds: selectedRoleIds } }, 'Review user access');
        if (!response) return;

        if (!response.ok) {
            throw new Error(await parseAdminErrorResponse(response, 'Failed to save roles'));
        }

        closeModal();
        showSuccess('User roles updated successfully');
        load(); // Refresh the user list

    } catch (error) {
        console.error('Failed to save user roles:', error);
        showError('Failed to save user roles: ' + error.message);
    }
}

async function showUserEditModal(userId) {
    try {
        // Fetch full user details
        const userResponse = await fetch(`/api/users/${userId}`, { credentials: 'include' });
        if (!userResponse.ok) throw new Error('Failed to load user details');

        const { user } = await userResponse.json();

        const initial = { email: user.email, name: user.name, displayName: user.displayName ?? null, emailVerified: Boolean(user.emailVerified) };
        const content = createModalContentShell('Edit User', { maxWidth: '600px' });
        const form = createDomElement('form', {
            attrs: { id: 'userEditForm' },
            dataset: {
                userId: user.id,
                profileMissing: String(user.status === 'NO_PROFILE')
            }
        });
        form.appendChild(createFormGroup('Email', createDomElement('input', {
            className: 'admin-input',
            attrs: {
                id: 'userEmail',
                type: 'email',
                value: user.email || ''
            }
        }), { id: 'userEmail' }));
        form.appendChild(createFormGroup('Name', createDomElement('input', {
            className: 'admin-input',
            attrs: {
                id: 'userName',
                type: 'text',
                value: user.name || ''
            }
        }), { id: 'userName' }));
        form.appendChild(createFormGroup('Display Name', createDomElement('input', {
            className: 'admin-input',
            attrs: {
                id: 'userDisplayName',
                type: 'text',
                value: user.displayName || '',
                placeholder: user.status === 'NO_PROFILE' ? 'Enter display name (required for profile)' : ''
            }
        }), { id: 'userDisplayName' }));
        const emailVerifiedGroup = createDomElement('div', { className: 'form-group' });
        const emailVerifiedLabel = createDomElement('label');
        emailVerifiedLabel.appendChild(createDomElement('input', {
            attrs: {
                id: 'userEmailVerified',
                type: 'checkbox',
                checked: user.emailVerified
            }
        }));
        emailVerifiedLabel.appendChild(document.createTextNode(' Email Verified'));
        emailVerifiedGroup.appendChild(emailVerifiedLabel);
        form.appendChild(emailVerifiedGroup);

        const statusGroup = createDomElement('div', { className: 'form-group' });
        statusGroup.appendChild(createDomElement('label', {
            text: 'Status'
        }));
        if (user.status === 'NO_PROFILE') {
            statusGroup.appendChild(createDomElement('p', {
                text: '⚠️ No profile exists yet. Creating profile with selected status.',
                className: 'text-warning mb-050'
            }));
        }
        const statusSelect = createDomElement('select', {
            className: 'admin-input',
            attrs: { id: 'userStatus' }
        });
        [
            ['ACTIVE', user.status === 'ACTIVE' || user.status === 'NO_PROFILE', 'Active'],
            ['PENDING_EMAIL_VERIFICATION', user.status === 'PENDING_EMAIL_VERIFICATION', 'Pending Email Verification'],
            ['PENDING_MANUAL_APPROVAL', user.status === 'PENDING_MANUAL_APPROVAL', 'Pending Manual Approval'],
            ['SUSPENDED', user.status === 'SUSPENDED', 'Suspended']
        ].forEach(([value, selected, label]) => {
            statusSelect.appendChild(createSelectOption(value, label, selected));
        });
        statusGroup.appendChild(statusSelect);
        if (user.status === 'NO_PROFILE') {
            form.appendChild(statusGroup);
        }

        form.appendChild(createFormGroup('User ID', createDomElement('input', {
            className: 'admin-input muted',
            attrs: {
                type: 'text',
                value: user.id,
                readonly: true
            }
        }), { style: 'margin-bottom: 1rem;' }));
        form.appendChild(createFormGroup('Created', createDomElement('input', {
            className: 'admin-input muted',
            attrs: {
                type: 'text',
                value: new Date(user.createdAt).toLocaleString(),
                readonly: true
            }
        })));
        form.appendChild(createModalActions([
            createDomElement('button', { text: 'Save Changes', className: 'btn btn-primary', attrs: { type: 'submit' } }),
            createActionButton('Cancel', 'close-modal', {}, { className: 'btn btn-secondary' })
        ]));
        form.addEventListener('submit', (event) => {
            event.preventDefault();
            void saveUserDetails(user.id, initial);
        });
        content.appendChild(form);

        showModal(content);

    } catch (error) {
        console.error('Failed to show user edit modal:', error);
        showError('Failed to load user details: ' + error.message);
    }
}

async function saveUserDetails(userId, initial) {
    try {
        const profileMissing = document.getElementById('userEditForm').dataset.profileMissing === 'true';
        const displayNameValue = document.getElementById('userDisplayName').value.trim();
        if (profileMissing) {
            const response = await fetch(`/api/users/${userId}/profile`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify({
                    displayName: displayNameValue || null,
                    status: document.getElementById('userStatus').value
                })
            });
            if (!response.ok) {
                const error = await response.json();
                throw new Error(error.error || 'Failed to create user profile');
            }
            closeModal();
            showSuccess('User profile created successfully');
            load();
            return;
        }
        const current = {
            email: document.getElementById('userEmail').value,
            name: document.getElementById('userName').value,
            displayName: displayNameValue || null,
            emailVerified: document.getElementById('userEmailVerified').checked
        };

        const updates = Object.fromEntries(Object.entries(current).filter(([key, value]) => value !== initial[key]));
        if (Object.keys(updates).length === 0) {
            closeModal();
            showSuccess('No changes');
            return;
        }
        const response = await fetch(`/api/users/${userId}`, {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
            },
            credentials: 'include',
            body: JSON.stringify(updates)
        });

        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || 'Failed to update user');
        }

        closeModal();
        showSuccess('User details updated successfully');
        load(); // Refresh the user list

    } catch (error) {
        console.error('Failed to save user details:', error);
        showError('Failed to save user details: ' + error.message);
    }
}

async function updateUserStatus(userId, newStatus) {
    try {
        const response = await commitAccessChange(`/api/users/${userId}/status`, 'PATCH', { status: newStatus }, { profile: { userId, status: newStatus } }, `${newStatus === 'SUSPENDED' ? 'Suspend' : 'Restore'} ${state.adminUserCache.get(String(userId))?.email ?? userId}`);
        if (!response) return;

        if (!response.ok) {
            throw new Error(await parseAdminErrorResponse(response, 'Failed to update user status'));
        }

        showSuccess(`User ${newStatus === 'ACTIVE' ? 'activated' : 'suspended'} successfully`);
        load(); // Reload the users list
        loadDashboard(); // Update dashboard stats

    } catch (error) {
        console.error('Failed to update user status:', error);
        showError('Failed to update user status: ' + error.message);
    }
}

export const actions = {
    click: {
        'issue-password-reset-link': (el) => {
            issuePasswordResetLink(el.dataset.userId);
        },
        'show-user-edit-modal': (el) => {
            showUserEditModal(el.dataset.userId);
        },
        'show-role-management-modal': (el) => {
            showRoleManagementModal(el.dataset.userId);
        },
        'approve-user': (el) => {
            approveUser(el.dataset.userId);
        },
        'update-user-status': (el) => {
            updateUserStatus(el.dataset.userId, el.dataset.newStatus);
        },
        'confirm-delete-user': (el) => {
            const user = state.adminUserCache.get(String(el.dataset.userId));
            if (!user) {
                showError('User record is no longer loaded');
                return;
            }
            confirmDeleteUser(el.dataset.userId, user.email || '');
        },
        'confirm-room-delete-override': (el) => {
            confirmRoomDeleteOverride(el.dataset);
        },
        'perform-room-delete-override': (el) => {
            performRoomDeleteOverride(el.dataset);
        },
        'confirm-bulk-delete-users': () => {
            const userIds = [...state.adminSelectedUserIds];
            if (userIds.length === 0) {
                showError('No users selected');
                return;
            }
            confirmBulkDeleteUsers(userIds);
        },
        'save-user-roles': (el) => {
            saveUserRoles(el.dataset.userId);
        },
        'navigate-users-page': (el) => {
            state.userListState.page = Math.max(Number(el.dataset.page) || 1, 1);
            load();
        }
    },
    change: {
        'toggle-user-selected': (el) => {
            const userId = String(el.dataset.userId);
            if (el.checked) {
                state.adminSelectedUserIds.add(userId);
            } else {
                state.adminSelectedUserIds.delete(userId);
                const selectAll = document.getElementById('selectAllUsersCheckbox');
                if (selectAll) {
                    selectAll.checked = false;
                }
            }
            syncBulkDeleteUsersButton();
        },
        'toggle-select-all-users': (el) => {
            document.querySelectorAll('.admin-user-select-checkbox').forEach((checkbox) => {
                checkbox.checked = el.checked;
                const userId = String(checkbox.dataset.userId);
                if (el.checked) {
                    state.adminSelectedUserIds.add(userId);
                } else {
                    state.adminSelectedUserIds.delete(userId);
                }
            });
            syncBulkDeleteUsersButton();
        }
    },
    submit: {
        'filter-users': () => {
            state.userListState = {
                ...state.userListState,
                page: 1,
                status: document.getElementById('userStatusFilter')?.value || '',
                search: document.getElementById('userSearchInput')?.value?.trim() || ''
            };
            load();
        }
    }
};
