import { createAddServerForm, submitAddServerForm } from '../../server/addServerForm.js';

export function createFirstServerProfileOwner({ documentObject, serverListStore, logger }) {
    if (typeof documentObject?.getElementById !== 'function' || typeof documentObject.querySelector !== 'function') {
        throw new Error('FirstServerProfileOwner requires a document');
    }
    for (const method of ['addServer', 'getServers', 'getLastOperationError']) {
        if (typeof serverListStore?.[method] !== 'function') throw new Error(`FirstServerProfileOwner requires serverListStore.${method}`);
    }
    if (typeof logger?.debug !== 'function') throw new Error('FirstServerProfileOwner requires logger.debug');
    const sidebar = documentObject.getElementById('serverSidebar');
    const panel = sidebar?.querySelector('.server-sidebar-expanded');
    if (!sidebar || !panel) throw new Error('FirstServerProfileOwner requires the expanded server sidebar');
    const addButton = documentObject.querySelector('.app-header-bar .server-add-btn');
    const bindings = [];
    let state = 'idle';
    let resolveWait;

    function bind(element, handler) {
        element.addEventListener('click', handler);
        bindings.push([element, handler]);
    }

    function releaseDom() {
        for (const [element, handler] of bindings) element.removeEventListener('click', handler);
        bindings.length = 0;
        panel.replaceChildren();
        sidebar.classList.remove('expanded', 'first-server-profile');
    }

    function waitForFirstServerProfile() {
        if (state !== 'idle') throw new Error('FirstServerProfileOwner can only wait once');
        if (serverListStore.getServers().length !== 0) throw new Error('FirstServerProfileOwner requires an empty server list');
        const form = createAddServerForm(documentObject, {
            heading: 'Add a server to get started',
            description: 'Enter the address of the Speakeasy server you want to join.',
            showCancel: false
        });
        panel.replaceChildren(...form.elements);
        sidebar.classList.add('expanded', 'first-server-profile');
        state = 'waiting';
        form.hostInput.focus();
        logger.debug('[FirstServerProfileOwner] No saved server profile; showing Add Server');
        return new Promise((resolve, reject) => {
            resolveWait = resolve;
            bind(form.submitButton, async () => {
                try {
                    const profile = await submitAddServerForm(form, serverListStore);
                    if (!profile || state !== 'waiting') return;
                    state = 'adopted';
                    releaseDom();
                    logger.debug('[FirstServerProfileOwner] First server profile saved', { profileId: profile.id });
                    resolve(Object.freeze({ disposition: 'adopted', profile }));
                } catch (error) {
                    if (state !== 'waiting') throw error;
                    state = 'failed';
                    releaseDom();
                    reject(error);
                }
            });
            if (addButton) bind(addButton, () => form.hostInput.focus());
        });
    }

    function dispose() {
        if (state === 'waiting') {
            state = 'disposed';
            releaseDom();
            resolveWait(Object.freeze({ disposition: 'disposed' }));
        } else if (state === 'idle') {
            state = 'disposed';
        }
    }

    return Object.freeze({ waitForFirstServerProfile, dispose, getState: () => state });
}
