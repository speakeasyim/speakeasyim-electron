// Pure DOM builder helpers for the admin panel.
function isDomNode(value) {
    return Boolean(value) && typeof value === 'object' && typeof value.nodeType === 'number';
}

export function appendDomContent(parent, content) {
    if (content === null || content === undefined || content === false) {
        return;
    }

    if (Array.isArray(content)) {
        content.forEach((item) => appendDomContent(parent, item));
        return;
    }

    if (isDomNode(content)) {
        parent.appendChild(content);
        return;
    }

    parent.appendChild(document.createTextNode(String(content)));
}

export function replaceDomChildren(parent, ...children) {
    while (parent.firstChild) {
        parent.removeChild(parent.firstChild);
    }

    children.forEach((child) => appendDomContent(parent, child));
    return parent;
}

export function createDomElement(tagName, options = {}, children = []) {
    const {
        className = '',
        text,
        style = '',
        attrs = {},
        dataset = {}
    } = options;

    const element = document.createElement(tagName);

    if (className) {
        element.className = className;
    }

    if (style) {
        element.style.cssText = style;
    }

    Object.entries(attrs).forEach(([key, value]) => {
        if (value === null || value === undefined || value === false) {
            return;
        }
        if (value === true) {
            element.setAttribute(key, '');
            return;
        }
        element.setAttribute(key, String(value));
    });

    Object.entries(dataset).forEach(([key, value]) => {
        if (value === null || value === undefined) {
            return;
        }
        element.dataset[key] = String(value);
    });

    if (text !== undefined) {
        element.textContent = String(text);
    }

    appendDomContent(element, children);
    return element;
}

export function createActionButton(label, action, dataset = {}, options = {}) {
    const { className = 'btn', type = 'button', style = '', disabled = false } = options;
    return createDomElement('button', {
        className,
        text: label,
        style,
        attrs: {
            type,
            disabled
        },
        dataset: {
            adminAction: action,
            ...dataset
        }
    });
}

export function createCard(title, bodyChildren = [], options = {}) {
    const { description, className = '', titleTag = 'h3' } = options;
    const card = createDomElement('div', { className: ['card', className].filter(Boolean).join(' ') });
    card.appendChild(createDomElement(titleTag, { text: title }));

    if (description) {
        card.appendChild(createDomElement('p', { text: description, className: 'muted mb-100' }));
    }

    appendDomContent(card, bodyChildren);
    return card;
}

export function createSelectOption(value, label, selected = false) {
    return createDomElement('option', {
        text: label,
        attrs: {
            value,
            selected
        }
    });
}

export function createCodeNode(text) {
    return createDomElement('code', { text });
}

export function createSwitchControl(checked = false, dataset = {}, options = {}) {
    const { disabled = false, attrs = {} } = options;
    const control = createDomElement('label', { className: 'switch' });
    control.appendChild(createDomElement('input', {
        attrs: {
            type: 'checkbox',
            checked,
            disabled,
            ...attrs
        },
        dataset
    }));
    control.appendChild(createDomElement('span', { className: 'slider' }));
    return control;
}

export function createFormGroup(labelText, control, options = {}) {
    const {
        id = '',
        helpText = '',
        className = 'form-group',
        style = ''
    } = options;
    const group = createDomElement('div', { className, style });
    if (labelText) {
        group.appendChild(createDomElement('label', {
            text: labelText,
            attrs: id ? { for: id } : {}
        }));
    }
    group.appendChild(control);
    if (helpText) {
        group.appendChild(createDomElement('p', {
            text: helpText,
            className: 'muted text-small',
            style: 'margin-top: 0.25rem;'
        }));
    }
    return group;
}

export function createInfoTile(label, valueChildren, options = {}) {
    const { style = '', valueStyle = 'font-size: 1.1rem;' } = options;
    const tile = createDomElement('div', { className: 'info-tile', style });
    tile.appendChild(createDomElement('div', { text: label, className: 'muted text-small' }));
    tile.appendChild(createDomElement('div', { className: 'text-strong', style: valueStyle }, valueChildren));
    return tile;
}

export function createStatDisplayCard(value, label, options = {}) {
    const { id = '', style = '', valueStyle = '', labelStyle = '' } = options;
    const card = createDomElement('div', { className: 'stat-card', style });
    card.appendChild(createDomElement('span', {
        className: 'stat-value',
        text: value,
        style: valueStyle,
        attrs: id ? { id } : {}
    }));
    card.appendChild(createDomElement('div', {
        className: 'stat-label',
        text: label,
        style: labelStyle
    }));
    return card;
}

export function createModalActions(children = [], style = '') {
    return createDomElement('div', { className: 'modal-actions', style }, children);
}

export function createModalContentShell(title, options = {}) {
    const {
        maxWidth = '',
        className = '',
        style = '',
        titleTag = 'h2',
        headerClose = false
    } = options;
    const content = createDomElement('div', {
        className: ['modal-content', className].filter(Boolean).join(' '),
        style: `${maxWidth ? `max-width: ${maxWidth};` : ''}${style}`
    });

    if (headerClose) {
        const header = createDomElement('div', { className: 'modal-header' });
        header.appendChild(createDomElement(titleTag, { text: title, style: 'margin: 0;' }));
        header.appendChild(createActionButton('×', 'close-modal', {}, { className: 'modal-close' }));
        content.appendChild(header);
    } else {
        content.appendChild(createDomElement(titleTag, { text: title, className: 'mb-100' }));
    }

    return content;
}
