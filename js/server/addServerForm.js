import { SELF_HOST_PUBLIC_HTTPS_DEFAULT_PORT } from '../../shared/selfHostPortContract.mjs';

function createElement(documentObject, tagName, { className = '', text, attrs = {} } = {}, children = []) {
    const element = documentObject.createElement(tagName);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    for (const [key, value] of Object.entries(attrs)) {
        element.setAttribute(key, String(value));
    }
    for (const child of children) element.appendChild(child);
    return element;
}

export const ADD_SERVER_DEFAULT_PORT = String(SELF_HOST_PUBLIC_HTTPS_DEFAULT_PORT);

function createInputGroup(documentObject, labelText, inputId, placeholder, type = 'text', value = '') {
    const label = createElement(documentObject, 'label', { text: labelText, attrs: { for: inputId } });
    const input = createElement(documentObject, 'input', { attrs: { type, id: inputId, placeholder, value } });
    return { group: createElement(documentObject, 'div', { className: 'input-group' }, [label, input]), input };
}

export function createAddServerForm(documentObject, { heading, description, showCancel }) {
    const name = createInputGroup(documentObject, 'Name:', 'addServerName', 'My Server');
    const host = createInputGroup(documentObject, 'Host:', 'addServerHost', 'hostname or hostname:port');
    const port = createInputGroup(documentObject, 'Port:', 'addServerPort', ADD_SERVER_DEFAULT_PORT, 'number', ADD_SERVER_DEFAULT_PORT);
    const submitButton = createElement(documentObject, 'button', { text: 'Add Server', attrs: { type: 'button', id: 'addServerSubmit' } });
    const cancelButton = showCancel === true
        ? createElement(documentObject, 'button', { className: 'secondary', text: 'Cancel', attrs: { type: 'button', id: 'addServerCancel' } })
        : null;
    const statusElement = createElement(documentObject, 'div', { className: 'status-text', attrs: { id: 'addServerStatus' } });
    const elements = [createElement(documentObject, 'div', { className: 'expanded-server-header' }, [
        createElement(documentObject, 'h3', { className: 'expanded-server-name', text: heading })
    ])];
    if (typeof description === 'string' && description.trim()) {
        elements.push(createElement(documentObject, 'p', { className: 'add-server-intro', text: description }));
    }
    elements.push(createElement(documentObject, 'div', { className: 'add-server-form' }, [
        name.group,
        host.group,
        port.group,
        createElement(documentObject, 'div', { className: 'button-group' }, cancelButton ? [submitButton, cancelButton] : [submitButton]),
        statusElement
    ]));
    return Object.freeze({ elements, nameInput: name.input, hostInput: host.input, portInput: port.input, submitButton, cancelButton, statusElement });
}

export function readTypedHostPort(hostText) {
    const authority = hostText.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/$/, '');
    return /^(?:\[[^\]]*\]|[^:[\]]+):(\d+)$/.exec(authority)?.[1] ?? null;
}

function setStatus(form, message, type = '') {
    form.statusElement.textContent = message;
    form.statusElement.className = type ? `status-text ${type}` : 'status-text';
}

export async function submitAddServerForm(form, serverListStore) {
    const name = form.nameInput.value.trim();
    const host = form.hostInput.value.trim();
    const port = readTypedHostPort(host) ?? (form.portInput.value.trim() || ADD_SERVER_DEFAULT_PORT);
    setStatus(form, '');
    if (!host) {
        setStatus(form, 'Host is required.', 'error');
        form.hostInput.focus();
        return null;
    }
    form.submitButton.disabled = true;
    try {
        const server = await serverListStore.addServer(name, host, port);
        if (!server) {
            setStatus(form, serverListStore.getLastOperationError() === 'duplicate'
                ? 'A server with that host and port already exists.'
                : 'Unable to add server profile.', 'error');
            form.hostInput.focus();
            return null;
        }
        return server;
    } catch (error) {
        if (error?.code !== 'SERVER_PROFILE_PERSISTENCE_FAILED') throw error;
        setStatus(form, 'Could not save this server. Try again.', 'error');
        return null;
    } finally {
        form.submitButton.disabled = false;
    }
}
