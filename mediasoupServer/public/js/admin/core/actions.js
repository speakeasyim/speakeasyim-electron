// Delegated admin action dispatch. Section modules export an `actions`
// object ({ click, submit, change } maps of action name -> handler) that
// main.js registers here at startup.
const registry = {
    click: new Map(),
    submit: new Map(),
    change: new Map()
};

let adminActionDelegationInitialized = false;

export function registerActions(actions = {}) {
    Object.entries(actions).forEach(([kind, handlers]) => {
        const bucket = registry[kind];
        if (!bucket) {
            throw new Error(`Unknown admin action kind: ${kind}`);
        }
        Object.entries(handlers).forEach(([name, handler]) => {
            if (bucket.has(name)) {
                throw new Error(`Duplicate admin ${kind} action registration: ${name}`);
            }
            bucket.set(name, handler);
        });
    });
}

export function initAdminActionDelegation() {
    if (adminActionDelegationInitialized || typeof document?.addEventListener !== 'function') {
        return;
    }

    document.addEventListener('click', handleAdminDelegatedClick);
    document.addEventListener('submit', handleAdminDelegatedSubmit);
    document.addEventListener('change', handleAdminDelegatedChange);
    adminActionDelegationInitialized = true;
}

function handleAdminDelegatedClick(event) {
    const actionElement = event.target?.closest?.('[data-admin-action]');
    if (!actionElement) {
        return;
    }

    const { adminAction: action } = actionElement.dataset;
    if (!action) {
        return;
    }

    event.preventDefault();

    const handler = registry.click.get(action);
    if (handler) {
        handler(actionElement, event);
    }
}

function handleAdminDelegatedSubmit(event) {
    const form = event.target;
    const action = form?.dataset?.adminSubmit;
    if (!action) {
        return;
    }

    event.preventDefault();

    const handler = registry.submit.get(action);
    if (handler) {
        handler(form, event);
    }
}

function handleAdminDelegatedChange(event) {
    const changeElement = event.target?.closest?.('[data-admin-change]');
    if (!changeElement) {
        return;
    }

    const { adminChange: action } = changeElement.dataset;
    if (!action) {
        return;
    }

    const handler = registry.change.get(action);
    if (handler) {
        handler(changeElement, event);
    }
}
