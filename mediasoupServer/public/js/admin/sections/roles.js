import { commitAccessChange } from '../core/notify.js';
// Roles section (role management + permission definitions) and the
// standalone permissions section.
import { state } from '../core/state.js';
import {
    appendDomContent,
    replaceDomChildren,
    createDomElement,
    createActionButton,
    createCodeNode,
    createFormGroup,
    createModalActions,
    createModalContentShell
} from '../core/dom.js';
import { showError, showSuccess, showModal, closeModal } from '../core/notify.js';

export async function load() {
    replaceDomChildren(document.getElementById('rolesContent'), createDomElement('div', {
        className: 'loading',
        text: 'Loading roles...'
    }));

    try {
        // Load roles and permissions in parallel
        const [rolesResponse, permissionsResponse] = await Promise.all([
            fetch('/api/roles', { credentials: 'include' }),
            fetch('/api/permissions', { credentials: 'include' })
        ]);

        if (!rolesResponse.ok || !permissionsResponse.ok) {
            throw new Error('Failed to load roles or permissions');
        }

        const { roles } = await rolesResponse.json();
        const { permissions } = await permissionsResponse.json();

        renderRolesContent(roles, permissions);

    } catch (error) {
        console.error('Failed to load roles:', error);
        replaceDomChildren(document.getElementById('rolesContent'), createDomElement('div', {
            className: 'error',
            text: `Failed to load roles: ${error.message}`
        }));
    }
}

function renderRolesContent(roles, allPermissions) {
    state.adminRoleCache.clear();
    roles.forEach((role) => {
        state.adminRoleCache.set(String(role.id), role);
    });
    state.adminPermissionCache.clear();
    allPermissions.forEach((permission) => {
        state.adminPermissionCache.set(String(permission.id), permission);
    });

    const rolesCard = createDomElement('div', { className: 'card' });
    const rolesHeader = createDomElement('div', { className: 'card-header' });
    rolesHeader.appendChild(createDomElement('h3', { text: 'Role Management' }));
    rolesHeader.appendChild(createActionButton('+ Create New Role', 'show-create-role-modal', {}, { className: 'btn btn-primary' }));
    rolesCard.appendChild(rolesHeader);
    rolesCard.appendChild(createDomElement('p', {
        text: 'Manage roles and their associated permissions. System roles cannot be renamed or deleted.',
        className: 'muted mb-100'
    }));
    rolesCard.appendChild(renderRolesTable(roles, allPermissions));

    const permissionsCard = createDomElement('div', { className: 'card mt-2' });
    const permissionsHeader = createDomElement('div', { className: 'card-header' });
    permissionsHeader.appendChild(createDomElement('h3', { text: 'Permission Definitions' }));
    permissionsCard.appendChild(permissionsHeader);
    permissionsCard.appendChild(createDomElement('p', {
        text: 'Permission definitions are managed by migrations and seed data. Assign existing permissions to roles above.',
        className: 'muted mb-100'
    }));
    permissionsCard.appendChild(renderPermissionsTable(allPermissions));

    replaceDomChildren(document.getElementById('rolesContent'), rolesCard, permissionsCard);
}

function renderRolesTable(roles, allPermissions) {
    void allPermissions;

    const table = createDomElement('table', { className: 'table' });
    const thead = createDomElement('thead');
    const headerRow = createDomElement('tr');
    ['Role', 'Description', 'Permissions', 'Actions'].forEach((label) => {
        headerRow.appendChild(createDomElement('th', { text: label }));
    });
    thead.appendChild(headerRow);

    const tbody = createDomElement('tbody');

    roles.forEach((role) => {
        const permissionCount = role.permissions ? role.permissions.length : 0;
        const isSystemRole = role.isSystem === true;

        const row = createDomElement('tr');

        const roleCell = createDomElement('td');
        roleCell.appendChild(createDomElement('strong', { text: role.name, className: 'text-strong' }));
        if (isSystemRole) {
            roleCell.appendChild(createDomElement('span', {
                text: ' (System)',
                className: 'muted',
                style: 'font-size: 0.75rem;'
            }));
        }
        row.appendChild(roleCell);
        row.appendChild(createDomElement('td', {
            text: role.description || 'No description',
            className: 'muted'
        }));
        row.appendChild(createDomElement('td', {}, [
            createDomElement('span', { text: `${permissionCount} permissions`, className: 'text-primary' })
        ]));

        const actionsCell = createDomElement('td');
        appendDomContent(actionsCell, [
            createActionButton('Permissions', 'edit-role-permissions', {
                roleId: role.id
            }, { className: 'btn btn-primary btn-sm' })
        ]);

        if (!isSystemRole) {
            appendDomContent(actionsCell, [
                createDomElement('span', { text: ' ' }),
                createActionButton('Edit', 'edit-role', {
                    roleId: role.id
                }, { className: 'btn btn-secondary btn-sm' }),
                createDomElement('span', { text: ' ' }),
                createActionButton('Delete', 'delete-role', {
                    roleId: role.id
                }, { className: 'btn btn-danger btn-sm' })
            ]);
        }

        row.appendChild(actionsCell);
        tbody.appendChild(row);
    });

    table.appendChild(thead);
    table.appendChild(tbody);
    return table;
}

async function editRolePermissions(roleId, roleName) {
    try {
        // Get current permissions for this role
        const response = await fetch(`/api/roles/${roleId}/permissions`, { credentials: 'include' });
        if (!response.ok) throw new Error('Failed to load role permissions');

        const { permissions: currentPermissions } = await response.json();

        // Get all available permissions
        const allPermResponse = await fetch('/api/permissions', { credentials: 'include' });
        if (!allPermResponse.ok) throw new Error('Failed to load all permissions');

        const { permissions: allPermissions } = await allPermResponse.json();

        // Group permissions by category
        const groupedPermissions = {};
        allPermissions.forEach(perm => {
            const [category] = perm.name.split('.');
            if (!groupedPermissions[category]) {
                groupedPermissions[category] = [];
            }
            groupedPermissions[category].push(perm);
        });

        const content = createModalContentShell(`Edit Permissions for ${roleName}`, {
            maxWidth: '800px',
            titleTag: 'h3',
            style: 'max-height: 80vh; overflow-y: auto;'
        });
        const form = createDomElement('form', { attrs: { id: 'rolePermissionsForm' } });
        Object.entries(groupedPermissions).forEach(([category, perms]) => {
            const group = createDomElement('div', { className: 'mb-150' });
            group.appendChild(createDomElement('h4', {
                text: category,
                className: 'text-primary mb-050',
                style: 'text-transform: capitalize;'
            }));
            perms.forEach((perm) => {
                const isChecked = currentPermissions.some((cp) => cp.id === perm.id);
                const label = createDomElement('label');
                label.appendChild(createDomElement('input', {
                    attrs: {
                        type: 'checkbox',
                        name: 'permission',
                        value: perm.id,
                        checked: isChecked
                    }
                }));
                label.appendChild(createDomElement('strong', { text: perm.name }));
                if (perm.description) {
                    label.appendChild(createDomElement('br'));
                    label.appendChild(createDomElement('span', {
                        text: perm.description,
                        className: 'muted',
                        style: 'font-size: 0.875rem; margin-left: 1.5rem;'
                    }));
                }
                group.appendChild(label);
            });
            form.appendChild(group);
        });
        form.appendChild(createModalActions([
            createActionButton('Save Permissions', 'save-role-permissions', { roleId }, { className: 'btn btn-primary' }),
            createActionButton('Cancel', 'close-modal', {}, { className: 'btn btn-secondary' })
        ], 'margin-top: 2rem;'));
        content.appendChild(form);

        showModal(content);

    } catch (error) {
        console.error('Failed to edit role permissions:', error);
        showError('Failed to load permissions: ' + error.message);
    }
}

async function saveRolePermissions(roleId) {
    try {
        const form = document.getElementById('rolePermissionsForm');
        const checkboxes = form.querySelectorAll('input[name="permission"]:checked');
        const permissionIds = Array.from(checkboxes).map(cb => cb.value);

        const response = await commitAccessChange(`/api/roles/${roleId}/permissions`, 'PUT', { permissionIds }, { rolePermissions: { roleId, permissionIds } }, 'Review role permissions');
        if (!response) return;

        if (!response.ok) {
            const responseBody = await response.json();
            if (response.status === 409 && responseBody.code === 'GLOBAL_ADMIN_AUTHORITY_REQUIRED') {
                showError(responseBody.error);
                return;
            }
            throw new Error(responseBody.error || 'Failed to update permissions');
        }

        closeModal();
        showSuccess('Role permissions updated successfully');
        load(); // Reload the roles list

    } catch (error) {
        console.error('Failed to save role permissions:', error);
        showError('Failed to save permissions: ' + error.message);
    }
}

// Create new role
function showCreateRoleModal() {
    const content = createModalContentShell('Create New Role', { maxWidth: '500px', titleTag: 'h3' });
    const form = createDomElement('form', { attrs: { id: 'createRoleForm' } });
    form.appendChild(createFormGroup('Role Name', createDomElement('input', {
        className: 'admin-input',
        attrs: {
            id: 'newRoleName',
            type: 'text',
            placeholder: 'e.g., vip, manager',
            required: true
        }
    }), { id: 'newRoleName' }));
    form.appendChild(createFormGroup('Description', createDomElement('textarea', {
        className: 'admin-input',
        attrs: {
            id: 'newRoleDescription',
            rows: 3,
            placeholder: 'Describe the purpose of this role'
        },
        style: 'resize: vertical;'
    }), { id: 'newRoleDescription', style: 'margin-bottom: 1.5rem;' }));
    form.appendChild(createModalActions([
        createActionButton('Create Role', 'create-role', {}, { className: 'btn btn-primary' }),
        createActionButton('Cancel', 'close-modal', {}, { className: 'btn btn-secondary' })
    ]));
    content.appendChild(form);

    showModal(content);
}

async function createRole() {
    try {
        const name = document.getElementById('newRoleName').value.trim();
        const description = document.getElementById('newRoleDescription').value.trim();

        if (!name) {
            showError('Role name is required');
            return;
        }

        const response = await fetch('/api/roles', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            credentials: 'include',
            body: JSON.stringify({ name, description })
        });

        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || 'Failed to create role');
        }

        closeModal();
        showSuccess('Role created successfully');
        load(); // Reload the roles list

    } catch (error) {
        console.error('Failed to create role:', error);
        showError('Failed to create role: ' + error.message);
    }
}

// Edit role
function editRole(roleId, currentName, currentDescription) {
    const content = createModalContentShell('Edit Role', { maxWidth: '500px', titleTag: 'h3' });
    const form = createDomElement('form', { attrs: { id: 'editRoleForm' } });
    form.appendChild(createFormGroup('Role Name', createDomElement('input', {
        className: 'admin-input',
        attrs: {
            id: 'editRoleName',
            type: 'text',
            value: currentName,
            required: true
        }
    }), { id: 'editRoleName' }));
    form.appendChild(createFormGroup('Description', createDomElement('textarea', {
        className: 'admin-input',
        text: currentDescription || '',
        attrs: {
            id: 'editRoleDescription',
            rows: 3
        },
        style: 'resize: vertical;'
    }), { id: 'editRoleDescription', style: 'margin-bottom: 1.5rem;' }));
    form.appendChild(createModalActions([
        createActionButton('Update Role', 'update-role', { roleId }, { className: 'btn btn-primary' }),
        createActionButton('Cancel', 'close-modal', {}, { className: 'btn btn-secondary' })
    ]));
    content.appendChild(form);

    showModal(content);
}

async function updateRole(roleId) {
    try {
        const name = document.getElementById('editRoleName').value.trim();
        const description = document.getElementById('editRoleDescription').value.trim();

        if (!name) {
            showError('Role name is required');
            return;
        }

        const response = await fetch(`/api/roles/${roleId}`, {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
            },
            credentials: 'include',
            body: JSON.stringify({ name, description })
        });

        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || 'Failed to update role');
        }

        closeModal();
        showSuccess('Role updated successfully');
        load(); // Reload the roles list

    } catch (error) {
        console.error('Failed to update role:', error);
        showError('Failed to update role: ' + error.message);
    }
}

// Delete role
function deleteRole(roleId, roleName) {
    const content = createModalContentShell('Delete Role', { maxWidth: '400px', titleTag: 'h3' });
    const warning = createDomElement('p', { className: 'mb-150' });
    warning.appendChild(document.createTextNode('Are you sure you want to delete the role "'));
    warning.appendChild(createDomElement('strong', { text: roleName }));
    warning.appendChild(document.createTextNode('"? This action cannot be undone.'));
    content.appendChild(warning);
    content.appendChild(createDomElement('p', {
        text: '⚠️ Note: You cannot delete a role assigned to users or required by a room access policy.',
        className: 'text-warning mb-150',
        style: 'font-size: 0.875rem;'
    }));
    content.appendChild(createModalActions([
        createActionButton('Delete Role', 'confirm-delete-role', { roleId }, { className: 'btn btn-danger' }),
        createActionButton('Cancel', 'close-modal', {}, { className: 'btn btn-secondary' })
    ]));

    showModal(content);
}

async function confirmDeleteRole(roleId) {
    try {
        const response = await fetch(`/api/roles/${roleId}`, {
            method: 'DELETE',
            credentials: 'include'
        });

        if (!response.ok) {
            const error = await response.json();
            if (response.status === 409 && (
                error.code === 'ROLE_ASSIGNED_TO_USERS'
                || error.code === 'ROLE_REQUIRED_BY_ROOM_POLICY'
            )) {
                showError(error.error);
                return;
            }
            throw new Error(error.error || 'Failed to delete role');
        }

        closeModal();
        showSuccess('Role deleted successfully');
        load(); // Reload the roles list

    } catch (error) {
        console.error('Failed to delete role:', error);
        showError('Failed to delete role: ' + error.message);
    }
}

// Permission management functions
function renderPermissionsTable(permissions) {
    permissions.forEach((permission) => {
        state.adminPermissionCache.set(String(permission.id), permission);
    });

    const groupedPermissions = Object.create(null);
    permissions.forEach(perm => {
        const permissionName = String(perm?.name || '');
        const [categoryValue] = permissionName.split('.');
        const category = categoryValue || 'uncategorized';
        if (!groupedPermissions[category]) {
            groupedPermissions[category] = [];
        }
        groupedPermissions[category].push(perm);
    });

    const table = createDomElement('table', { className: 'table' });
    const thead = createDomElement('thead');
    const headerRow = createDomElement('tr');
    ['Category', 'Permission', 'Description'].forEach((label) => {
        headerRow.appendChild(createDomElement('th', { text: label }));
    });
    thead.appendChild(headerRow);

    const tbody = createDomElement('tbody');
    Object.entries(groupedPermissions).forEach(([category, perms]) => {
        perms.forEach((perm, index) => {
            const row = createDomElement('tr');

            if (index === 0) {
                row.appendChild(createDomElement('td', {
                    text: category,
                    className: 'text-primary',
                    style: 'font-weight: bold; text-transform: capitalize; vertical-align: top;',
                    attrs: { rowspan: perms.length }
                }));
            }

            const permissionCell = createDomElement('td');
            permissionCell.appendChild(createCodeNode(perm.name || ''));
            row.appendChild(permissionCell);
            row.appendChild(createDomElement('td', {
                text: perm.description || 'No description',
                className: 'muted'
            }));

            tbody.appendChild(row);
        });
    });

    if (!tbody.childNodes.length) {
        const emptyRow = createDomElement('tr');
        emptyRow.appendChild(createDomElement('td', {
            text: 'No permissions defined',
            className: 'muted',
            style: 'text-align: center;',
            attrs: { colspan: 3 }
        }));
        tbody.appendChild(emptyRow);
    }

    table.appendChild(thead);
    table.appendChild(tbody);
    return table;
}

// Standalone permissions section
export async function loadPermissions() {
    replaceDomChildren(document.getElementById('permissionsContent'), createDomElement('div', {
        className: 'loading',
        text: 'Loading permissions...'
    }));

    try {
        const response = await fetch('/api/permissions', { credentials: 'include' });

        if (!response.ok) {
            throw new Error('Failed to load permissions');
        }

        const data = await response.json();
        const permissions = data.permissions || [];
        state.adminPermissionCache.clear();
        permissions.forEach((permission) => {
            state.adminPermissionCache.set(String(permission.id), permission);
        });

        // Group permissions by category
        const groupedPermissions = Object.create(null);
        permissions.forEach(perm => {
            const permissionName = String(perm?.name || '');
            const [categoryValue] = permissionName.split('.');
            const category = categoryValue || 'uncategorized';
            if (!groupedPermissions[category]) {
                groupedPermissions[category] = [];
            }
            groupedPermissions[category].push(perm);
        });

        const categoryCard = createDomElement('div', { className: 'card' });
        const categoryHeader = createDomElement('div', { className: 'card-header' });
        categoryHeader.appendChild(createDomElement('h3', { text: 'Permission Categories' }));
        categoryCard.appendChild(categoryHeader);

        const categoryList = createDomElement('div', { className: 'permission-categories' });
        Object.keys(groupedPermissions).sort().forEach((category) => {
            const categorySection = createDomElement('div', { className: 'permission-category' });
            categorySection.appendChild(createDomElement('h4', { text: category, className: 'category-title' }));

            const permissionsList = createDomElement('div', { className: 'permissions-list' });
            groupedPermissions[category].forEach((perm) => {
                const permissionItem = createDomElement('div', { className: 'permission-item' });
                const info = createDomElement('div', { className: 'permission-info' });
                info.appendChild(createDomElement('strong', { text: perm.name || '' }));
                info.appendChild(createDomElement('span', {
                    text: perm.description || 'No description',
                    className: 'permission-description'
                }));

                permissionItem.appendChild(info);
                permissionsList.appendChild(permissionItem);
            });

            categorySection.appendChild(permissionsList);
            categoryList.appendChild(categorySection);
        });
        categoryCard.appendChild(categoryList);

        const notesCard = createDomElement('div', { className: 'card mt-2' });
        const notesHeader = createDomElement('div', { className: 'card-header' });
        notesHeader.appendChild(createDomElement('h4', { text: 'Permission Source' }));
        notesCard.appendChild(notesHeader);
        const notesBody = createDomElement('div', { className: 'card-body' });
        const notes = [
            'Permissions follow the format: category.action',
            'Permission definitions are managed by migrations and seed data',
            'Use role permission assignment to grant or remove existing capabilities'
        ];
        notes.forEach((note, index) => {
            const paragraph = createDomElement('p');
            paragraph.appendChild(document.createTextNode('• '));
            if (index === 0) {
                paragraph.appendChild(document.createTextNode('Permissions follow the format: '));
                paragraph.appendChild(createDomElement('code', { text: 'category.action' }));
            } else {
                paragraph.textContent = `• ${note}`;
            }
            notesBody.appendChild(paragraph);
        });
        notesCard.appendChild(notesBody);

        replaceDomChildren(document.getElementById('permissionsContent'), categoryCard, notesCard);

    } catch (error) {
        console.error('Failed to load permissions:', error);
        replaceDomChildren(document.getElementById('permissionsContent'), createDomElement('div', {
            className: 'error',
            text: `Failed to load permissions: ${error.message}`
        }));
    }
}

export const actions = {
    click: {
        'show-create-role-modal': () => {
            showCreateRoleModal();
        },
        'edit-role-permissions': (el) => {
            const role = state.adminRoleCache.get(String(el.dataset.roleId));
            if (!role) {
                showError('Role record is no longer loaded');
                return;
            }
            editRolePermissions(el.dataset.roleId, role.name || '');
        },
        'edit-role': (el) => {
            const role = state.adminRoleCache.get(String(el.dataset.roleId));
            if (!role) {
                showError('Role record is no longer loaded');
                return;
            }
            editRole(el.dataset.roleId, role.name || '', role.description || '');
        },
        'delete-role': (el) => {
            const role = state.adminRoleCache.get(String(el.dataset.roleId));
            if (!role) {
                showError('Role record is no longer loaded');
                return;
            }
            deleteRole(el.dataset.roleId, role.name || '');
        },
        'confirm-delete-role': (el) => {
            confirmDeleteRole(el.dataset.roleId);
        },
        'create-role': () => {
            createRole();
        },
        'update-role': (el) => {
            updateRole(el.dataset.roleId);
        },
        'save-role-permissions': (el) => {
            saveRolePermissions(el.dataset.roleId);
        }
    }
};
