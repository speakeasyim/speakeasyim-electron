// Shared mutable state for the admin panel. Mutate properties in place;
// never reassign the exported binding.
export const state = {
    currentUser: null,
    currentSection: 'dashboard',
    currentWorkflowFocus: null,
    adminPanelRefreshEnabled: false,
    userListState: {
        page: 1,
        limit: 50,
        status: '',
        search: ''
    },
    auditLogData: {
        logs: [],
        currentPage: 1,
        pageSize: 50,
        total: 0,
        loading: false
    },
    serverMetricsSocket: null,
    serverMetricsConnected: false,
    serverMetricsStatsDisabled: false,
    adminUserCache: new Map(),
    adminSelectedUserIds: new Set(),
    adminRoleCache: new Map(),
    adminPermissionCache: new Map(),
    adminRoomCache: new Map()
};

export function applyAdminPanelRefreshState(enabled) {
    state.adminPanelRefreshEnabled = enabled === true;
    document.body.classList.toggle('admin-panel-refresh-enabled', state.adminPanelRefreshEnabled);
}
