// Admin panel entry point: auth bootstrap, section router, action
// registration, and theme selector wiring.
import { state, applyAdminPanelRefreshState } from './core/state.js';
import { readTrimmedText } from './core/api.js';
import { createSelectOption } from './core/dom.js';
import { showError, closeModal } from './core/notify.js';
import { registerActions, initAdminActionDelegation } from './core/actions.js';
import * as dashboard from './sections/dashboard.js';
import * as users from './sections/users.js';
import * as roles from './sections/roles.js';
import * as rooms from './sections/rooms.js';
import * as invites from './sections/invites.js';
import * as audit from './sections/audit.js';
import * as settings from './sections/settings.js';
import * as telemetry from './sections/telemetry.js';
import * as serverMetrics from './sections/serverMetrics.js';
import * as recovery from './sections/recovery.js';

const ADMIN_SECTIONS = [
    'dashboard',
    'users',
    'roles',
    'permissions',
    'rooms',
    'invites',
    'audit',
    'telemetry',
    'serverMetrics',
    'recovery',
    'settings'
];
const ADMIN_SECTION_SET = new Set(ADMIN_SECTIONS);
export const WORKFLOW_FOCUS_ORDER = ['social-auth', 'rate-limits', 'uploads', 'max-bitrate', 'custom-emoji'];
const WORKFLOW_FOCUS_SET = new Set(WORKFLOW_FOCUS_ORDER);

const SECTION_LOADERS = {
    dashboard: dashboard.load,
    users: users.load,
    roles: roles.load,
    permissions: roles.loadPermissions,
    rooms: rooms.load,
    invites: invites.load,
    audit: audit.load,
    settings: settings.load,
    telemetry: telemetry.load,
    serverMetrics: serverMetrics.load,
    recovery: recovery.load
};

registerActions({
    click: {
        'close-modal': () => {
            closeModal();
        }
    }
});
registerActions(dashboard.actions);
registerActions(users.actions);
registerActions(roles.actions);
registerActions(rooms.actions);
registerActions(invites.actions);
registerActions(audit.actions);
registerActions(settings.actions);
registerActions(telemetry.actions);
registerActions(serverMetrics.actions);
registerActions(recovery.actions);

function resolvePopStateSection(sectionFromState) {
    const stateSection = readTrimmedText(sectionFromState);
    if (stateSection) {
        return stateSection;
    }

    const pathSection = resolveSectionFromPath();
    if (pathSection) {
        return pathSection;
    }

    return 'dashboard';
}

function initThemeSelector() {
    const select = document.getElementById('adminThemeSelect');
    window.speakeasyTheme.options.forEach(({ value, label }) => {
        select.appendChild(createSelectOption(value, label, false));
    });
    select.value = window.speakeasyTheme.getSavedTheme();
    select.addEventListener('change', () => {
        window.speakeasyTheme.saveTheme(select.value);
    });
}

// Initialize admin panel
async function init() {
    try {
        initThemeSelector();

        // Load current user info
        const response = await fetch('/api/me', {
            credentials: 'include'
        });

        if (!response.ok) {
            window.location.href = '/auth/login';
            return;
        }

        const data = await response.json();
        state.currentUser = data.user;
        document.getElementById('adminName').textContent = data.user.name;
        document.getElementById('adminLogoutButton')?.addEventListener('click', () => {
            void logout();
        });
        initAdminActionDelegation();
        initSectionNavigation();
        initNavDrawerToggle();
        await refreshAdminPanelRefreshFlag();

    } catch (error) {
        console.error('Failed to initialize admin panel:', error);
        showError('Failed to load admin panel');
    }
}

async function logout() {
    try {
        const response = await fetch('/api/auth/sign-out', {
            method: 'POST',
            credentials: 'include'
        });

        if (response.ok) {
            window.location.href = '/auth/login';
        }
    } catch (error) {
        console.error('Logout failed:', error);
    }
}

function normalizeSection(section, workflow = null) {
    void workflow;
    return ADMIN_SECTION_SET.has(section) ? section : 'dashboard';
}

export function normalizeWorkflowFocus(workflow) {
    if (!workflow) {
        return null;
    }
    return WORKFLOW_FOCUS_SET.has(workflow) ? workflow : null;
}

export function buildSectionUrl(section, workflow = null, search = null) {
    const normalizedWorkflow = normalizeWorkflowFocus(workflow);
    const normalizedSection = normalizeSection(section, normalizedWorkflow);
    const url = new URL(`/admin/${normalizedSection}`, window.location.origin);
    if (normalizedWorkflow) {
        url.searchParams.set('workflow', normalizedWorkflow);
    }
    if (normalizedSection === 'users' && typeof search === 'string' && search.trim()) {
        url.searchParams.set('search', search.trim().slice(0, 254));
    }
    return `${url.pathname}${url.search}`;
}

function resolveSectionFromPath(pathname = window.location.pathname) {
    const match = pathname.match(/^\/admin(?:\/([A-Za-z0-9_-]+))?$/);
    if (!match) {
        return null;
    }
    return match[1] || 'dashboard';
}

function getWorkflowFocusFromSearch(search = window.location.search) {
    const params = new URLSearchParams(search);
    return normalizeWorkflowFocus(params.get('workflow'));
}

function getUserSearchFromSearch(search = window.location.search) {
    const value = new URLSearchParams(search).get('search');
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, 254) : null;
}

async function refreshAdminPanelRefreshFlag() {
    try {
        const response = await fetch('/api/features', {
            credentials: 'include'
        });
        if (!response.ok) {
            applyAdminPanelRefreshState(false);
            return false;
        }
        const data = await response.json();
        const refreshFlag = data?.features?.['features.adminPanelRefresh'] === true;
        applyAdminPanelRefreshState(refreshFlag);
        return refreshFlag;
    } catch (error) {
        console.warn('Failed to resolve admin panel refresh flag:', error);
        applyAdminPanelRefreshState(false);
        return false;
    }
}

function initSectionNavigation() {
    document.addEventListener('click', (event) => {
        const link = event.target.closest('a.section-link[data-section]');
        if (!link) {
            return;
        }

        const section = link.dataset.section;
        if (!ADMIN_SECTION_SET.has(section)) {
            return;
        }

        if (link.target && link.target.toLowerCase() !== '_self') {
            return;
        }

        if (event.defaultPrevented || event.button !== 0) {
            return;
        }

        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
            return;
        }

        event.preventDefault();
        const workflow = normalizeWorkflowFocus(link.dataset.workflow || null);
        const search = section === 'users' && typeof link.dataset.userSearch === 'string'
            ? link.dataset.userSearch.trim().slice(0, 254)
            : null;
        showSection(section, true, { workflow, search });
    });
}

function setNavDrawerOpen(open) {
    document.body.classList.toggle('admin-nav-open', open);
    document.getElementById('adminNavToggle')?.setAttribute('aria-expanded', String(open));
}

function initNavDrawerToggle() {
    document.getElementById('adminNavToggle')?.addEventListener('click', () => {
        setNavDrawerOpen(!document.body.classList.contains('admin-nav-open'));
    });
    // The phone-tier backdrop is body::after, so backdrop clicks target body itself.
    document.addEventListener('click', (event) => {
        if (event.target === document.body && document.body.classList.contains('admin-nav-open')) {
            setNavDrawerOpen(false);
        }
    });
}

// Navigation
function showSection(section, updateHistory = true, options = {}) {
    const normalizedWorkflow = normalizeWorkflowFocus(options.workflow || null);
    const normalizedSection = normalizeSection(section, normalizedWorkflow);
    const userSearch = normalizedSection === 'users' && typeof options.search === 'string'
        ? options.search.trim().slice(0, 254)
        : null;

    // The metrics socket is owned by its section: leaving it closes the stream.
    if (state.currentSection === 'serverMetrics' && normalizedSection !== 'serverMetrics') {
        serverMetrics.disconnectServerMetrics();
    }

    // Update nav
    document.querySelectorAll('.nav-item').forEach(item => {
        item.classList.remove('active');
    });

    // Find and activate the correct nav item
    const navItem = document.querySelector(`.nav-item[data-section="${normalizedSection}"]`);
    if (navItem) {
        navItem.classList.add('active');
    }

    // Update content
    document.querySelectorAll('.section').forEach(sec => {
        sec.classList.remove('active');
    });
    const sectionElement = document.getElementById(normalizedSection);
    if (!sectionElement) {
        console.warn('Unknown admin section requested:', normalizedSection);
        return;
    }
    sectionElement.classList.add('active');
    setNavDrawerOpen(false);

    state.currentSection = normalizedSection;
    state.currentWorkflowFocus = normalizedWorkflow;
    if (normalizedSection === 'users') {
        state.userListState.page = 1;
        state.userListState.status = '';
        state.userListState.search = userSearch || '';
    }

    // Update URL
    if (updateHistory) {
        const newUrl = buildSectionUrl(normalizedSection, normalizedWorkflow, userSearch);
        window.history.pushState({
            section: normalizedSection,
            workflow: normalizedWorkflow,
            search: userSearch
        }, '', newUrl);
    }

    loadSectionData(normalizedSection);
}

function loadSectionData(section) {
    const loader = SECTION_LOADERS[section];
    if (loader) {
        loader();
    }
}

// Handle browser back/forward buttons
window.addEventListener('popstate', (event) => {
    const sectionFromState = event.state?.section;
    const workflowFromState = normalizeWorkflowFocus(event.state?.workflow || null);
    const section = resolvePopStateSection(sectionFromState);
    const workflow = workflowFromState || getWorkflowFocusFromSearch();
    const search = section === 'users'
        ? (event.state?.search || getUserSearchFromSearch())
        : null;
    showSection(section, false, { workflow, search });
});

// Handle direct URL access
function handleInitialRoute() {
    const sectionFromPath = resolveSectionFromPath();
    const workflowFromUrl = getWorkflowFocusFromSearch();
    const searchFromUrl = getUserSearchFromSearch();

    if (sectionFromPath) {
        showSection(sectionFromPath, false, { workflow: workflowFromUrl, search: searchFromUrl });
        return;
    }

    showSection('dashboard', true, { workflow: workflowFromUrl });
}

// Initialize on page load
init().then(() => {
    handleInitialRoute();
});
