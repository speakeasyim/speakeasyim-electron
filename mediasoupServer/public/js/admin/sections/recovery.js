// E2EE recovery section.
import {
    replaceDomChildren,
    createDomElement,
    createActionButton,
    createCard,
    createCodeNode,
    createSelectOption,
    createFormGroup,
    createInfoTile
} from '../core/dom.js';
import { showError, showSuccess } from '../core/notify.js';

export async function load() {
    const root = document.getElementById('recoveryContent');
    replaceDomChildren(root, createDomElement('div', { className: 'loading', text: 'Loading recovery controls...' }));
    try {
        const response = await fetch('/api/e2ee/recovery/admin', { credentials: 'include' });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || 'Failed to load recovery admin state');
        }
        renderRecoveryAdmin(await response.json());
    } catch (error) {
        console.error('Failed to load recovery admin state:', error);
        replaceDomChildren(root, createDomElement('div', {
            className: 'error',
            text: `Failed to load recovery controls: ${error.message}`
        }));
    }
}

function recoveryProviderOptions(providers, selectedProviderId) {
    return [
        createSelectOption('', 'None', !selectedProviderId),
        ...providers.map((provider) => createSelectOption(
            provider.providerId,
            `${provider.displayName} (${provider.providerKind})`,
            provider.providerId === selectedProviderId
        ))
    ];
}

function renderRecoveryAdmin(adminState) {
    const providers = Array.isArray(adminState.providers) ? adminState.providers : [];
    const policy = adminState.policy || {};
    const allowedModes = new Set(Array.isArray(adminState.allowedModes) ? adminState.allowedModes : []);
    const allowedFailurePolicies = new Set(Array.isArray(adminState.allowedFailurePolicies) ? adminState.allowedFailurePolicies : []);
    const thresholdApprovalTtlHoursOptions = Array.isArray(adminState.thresholdApprovalTtlHoursOptions)
        ? adminState.thresholdApprovalTtlHoursOptions
        : [];
    const secretPolicies = Array.isArray(adminState.secretPolicies) ? adminState.secretPolicies : [];
    const failurePolicies = Array.isArray(adminState.failurePolicies) ? adminState.failurePolicies : [];

    const policyCard = createCard('Recovery Policy', [
        createDomElement('div', { className: 'form-grid' }, [
            createFormGroup('Default mode', createDomElement('select', {
                attrs: { id: 'recoveryDefaultMode' }
            }, ['disabled', 'software_only'].map((mode) => (
                createSelectOption(mode, mode, policy.defaultMode === mode)
            )))),
            createFormGroup('Default provider', createDomElement('select', {
                attrs: { id: 'recoveryDefaultProviderId' }
            }, recoveryProviderOptions(providers, policy.defaultProviderId))),
            createFormGroup('Secret kind', createDomElement('select', {
                attrs: { id: 'recoveryDefaultSecretKind' }
            }, ['pin', 'passphrase'].map((kind) => createSelectOption(kind, kind, policy.defaultSecretKind === kind)))),
            createFormGroup('Failure policy', createDomElement('select', {
                attrs: { id: 'recoveryDefaultFailurePolicy' }
            }, ['timed_backoff'].map((value) => (
                createSelectOption(value, value, policy.defaultFailurePolicy === value)
            )))),
            createFormGroup('Auth gate', createDomElement('select', {
                attrs: { id: 'recoveryDefaultAuthGate' }
            }, ['account_plus_recovery_secret', 'recovery_secret_only'].map((value) => (
                createSelectOption(value, value, policy.defaultAuthGate === value)
            )))),
            createFormGroup('Identity key mode', createDomElement('select', {
                attrs: { id: 'recoveryDefaultIdentityKeyMode' }
            }, ['preserve_user_key', 'rotate_user_key'].map((value) => (
                createSelectOption(value, value, policy.defaultIdentityKeyMode === value)
            )))),
            createFormGroup('Rotation access', createDomElement('select', {
                attrs: { id: 'recoveryDefaultRotationAccessBehavior' }
            }, ['restore_then_rekey', 'require_readd'].map((value) => (
                createSelectOption(value, value, policy.defaultRotationAccessBehavior === value)
            )))),
            createFormGroup('Max backup bytes', createDomElement('input', {
                attrs: { id: 'recoveryMaxBackupBytes', type: 'number', min: 1, max: 33554432, value: policy.maxBackupBytes || 33554432 }
            })),
            createFormGroup('Max retained generations', createDomElement('input', {
                attrs: { id: 'recoveryMaxRetainedGenerations', type: 'number', min: 1, value: policy.maxRetainedGenerations || 2 }
            })),
            createFormGroup('Default approval TTL hours', createDomElement('input', {
                attrs: {
                    id: 'recoveryDefaultThresholdApprovalTtlHours',
                    type: 'number',
                    min: 1,
                    max: 168,
                    value: policy.defaultThresholdApprovalTtlHours || 24
                }
            }))
        ]),
        createDomElement('div', { className: 'row', style: 'gap: 1rem; margin: 1rem 0;' }, [
            ...['disabled', 'software_only'].map((mode) => {
                const label = createDomElement('label');
                label.appendChild(createDomElement('input', {
                    attrs: { type: 'checkbox', checked: allowedModes.has(mode) },
                    dataset: { recoveryAllowedMode: mode }
                }));
                label.appendChild(document.createTextNode(` ${mode}`));
                return label;
            })
        ]),
        createDomElement('div', { className: 'row', style: 'gap: 1rem; margin: 1rem 0;' }, (
            ['timed_backoff'].map((failurePolicy) => {
                const label = createDomElement('label');
                label.appendChild(createDomElement('input', {
                    attrs: { type: 'checkbox', checked: allowedFailurePolicies.has(failurePolicy) },
                    dataset: { recoveryAllowedFailurePolicy: failurePolicy }
                }));
                label.appendChild(document.createTextNode(` ${failurePolicy}`));
                return label;
            })
        )),
        createDomElement('div', { className: 'row mb-100', style: 'gap: 1rem;' }, (
            [1, 8, 24, 72, 168].map((ttlHours) => {
                const label = createDomElement('label');
                label.appendChild(createDomElement('input', {
                    attrs: { type: 'checkbox', checked: thresholdApprovalTtlHoursOptions.includes(ttlHours) },
                    dataset: { recoveryThresholdTtlHours: String(ttlHours) }
                }));
                label.appendChild(document.createTextNode(` ${ttlHours}h`));
                return label;
            })
        )),
        createDomElement('div', { className: 'row mb-100', style: 'gap: 1rem;' }, secretPolicies.map((secretPolicy) => (
            createInfoTile(
                `${secretPolicy.secretKind} secret`,
                `${secretPolicy.secretFormat}, ${secretPolicy.minLength}-${secretPolicy.maxLength}`,
                { style: 'min-width: 180px;' }
            )
        ))),
        createDomElement('div', { className: 'row mb-100', style: 'gap: 1rem;' }, failurePolicies.map((failurePolicy) => (
            createInfoTile(
                failurePolicy.failurePolicy,
                `${failurePolicy.maxAttempts} attempts / ${failurePolicy.backoffSeconds}s`,
                { style: 'min-width: 180px;' }
            )
        ))),
        createActionButton('Save Policy', 'save-recovery-policy', {}, { className: 'btn btn-primary' })
    ]);

    const providerCard = createCard('Recovery Providers', [
        providers.length === 0
            ? createDomElement('p', { text: 'No providers are configured.', className: 'muted' })
            : renderRecoveryProviderTable(providers)
    ]);

    const workflowCard = createCard('Provider Workflows', [
        renderRecoveryWorkflowTable('Records', adminState.records || [], ['recordId', 'userId', 'recoveryMode', 'providerId', 'authGate', 'state']),
        renderRecoveryWorkflowTable('Provider checks', adminState.providerChecks || [], ['providerCheckId', 'recordId', 'providerId', 'checkKind', 'checkState', 'createdAt']),
        renderRecoveryWorkflowTable('Admin approvals', adminState.adminApprovals || [], ['approvalId', 'recordId', 'userId', 'approvalState', 'createdAt']),
        renderRecoveryWorkflowTable('Threshold requests', adminState.thresholdRequests || [], ['requestId', 'recordId', 'userId', 'recoveryGeneration', 'requestState', 'expiresAt']),
        renderRecoveryWorkflowTable('Threshold approvals', adminState.thresholdApprovals || [], ['approvalId', 'requestId', 'approvedByUserId', 'approvalState', 'expiresAt'])
    ]);

    replaceDomChildren(document.getElementById('recoveryContent'), policyCard, providerCard, workflowCard);
}

function renderRecoveryProviderTable(providers) {
    const table = createDomElement('table', { className: 'table' });
    const header = createDomElement('tr');
    ['Provider', 'Kind', 'Health', 'Fingerprint', 'Endpoint', 'Actions'].forEach((label) => {
        header.appendChild(createDomElement('th', { text: label }));
    });
    table.appendChild(createDomElement('thead', {}, [header]));
    const body = createDomElement('tbody');
    providers.forEach((provider) => {
        const row = createDomElement('tr');
        row.appendChild(createDomElement('td', { text: provider.displayName }));
        row.appendChild(createDomElement('td', { text: provider.providerKind }));
        row.appendChild(createDomElement('td', { text: provider.healthState }));
        row.appendChild(createDomElement('td', {}, [createCodeNode(provider.keyFingerprint || 'unkeyed')]));
        row.appendChild(createDomElement('td', { text: provider.endpointUrl || 'built-in' }));
        row.appendChild(createDomElement('td', {}, [
            createActionButton('Enroll Key', 'enroll-recovery-provider-key', {
                providerId: provider.providerId
            }, { className: 'btn btn-secondary btn-sm' })
        ]));
        body.appendChild(row);
    });
    table.appendChild(body);
    return table;
}

function renderRecoveryWorkflowTable(title, rows, fields) {
    const section = createDomElement('div', { className: 'mt-075' });
    section.appendChild(createDomElement('h4', { text: title, className: 'mb-050' }));
    if (!Array.isArray(rows) || rows.length === 0) {
        section.appendChild(createDomElement('p', { text: 'No rows.', className: 'muted' }));
        return section;
    }
    const table = createDomElement('table', { className: 'table' });
    const header = createDomElement('tr');
    fields.forEach((field) => header.appendChild(createDomElement('th', { text: field })));
    table.appendChild(createDomElement('thead', {}, [header]));
    const body = createDomElement('tbody');
    rows.forEach((row) => {
        const tr = createDomElement('tr');
        fields.forEach((field) => {
            tr.appendChild(createDomElement('td', { text: row[field] === null || row[field] === undefined ? '' : String(row[field]) }));
        });
        body.appendChild(tr);
    });
    table.appendChild(body);
    section.appendChild(table);
    return section;
}

async function saveRecoveryPolicy() {
    try {
        const readInt = (id) => {
            const value = document.getElementById(id)?.value;
            if (value === '') return null;
            return Number.parseInt(value, 10);
        };
        const body = {
            defaultMode: document.getElementById('recoveryDefaultMode').value,
            defaultProviderId: document.getElementById('recoveryDefaultProviderId').value || null,
            defaultProviderTrust: 'pinned_key',
            defaultSecretKind: document.getElementById('recoveryDefaultSecretKind').value,
            defaultFailurePolicy: document.getElementById('recoveryDefaultFailurePolicy').value,
            defaultAuthGate: document.getElementById('recoveryDefaultAuthGate').value,
            defaultIdentityKeyMode: document.getElementById('recoveryDefaultIdentityKeyMode').value,
            defaultRotationAccessBehavior: document.getElementById('recoveryDefaultRotationAccessBehavior').value,
            maxBackupBytes: readInt('recoveryMaxBackupBytes'),
            maxRetainedGenerations: readInt('recoveryMaxRetainedGenerations'),
            thresholdK: null,
            thresholdN: null,
            defaultThresholdApprovalTtlHours: readInt('recoveryDefaultThresholdApprovalTtlHours'),
            allowedModes: Array.from(document.querySelectorAll('[data-recovery-allowed-mode]:checked'))
                .map((input) => input.dataset.recoveryAllowedMode),
            allowedFailurePolicies: Array.from(document.querySelectorAll('[data-recovery-allowed-failure-policy]:checked'))
                .map((input) => input.dataset.recoveryAllowedFailurePolicy),
            thresholdApprovalTtlHoursOptions: Array.from(document.querySelectorAll('[data-recovery-threshold-ttl-hours]:checked'))
                .map((input) => Number.parseInt(input.dataset.recoveryThresholdTtlHours, 10)),
            allowedSecretPolicies: [
                { secretKind: 'pin', secretFormat: 'digits', minLength: 8, maxLength: 64 },
                { secretKind: 'passphrase', secretFormat: 'text', minLength: 16, maxLength: 256 }
            ]
        };
        const response = await fetch('/api/e2ee/recovery/admin/policy', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify(body)
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || 'Failed to save recovery policy');
        }
        showSuccess('Recovery policy updated');
        renderRecoveryAdmin(await response.json());
    } catch (error) {
        console.error('Failed to save recovery policy:', error);
        showError('Failed to save recovery policy: ' + error.message);
    }
}

async function enrollRecoveryProviderKey(providerId) {
    const identityPublicKey = String(window.prompt('Provider Ed25519 SPKI public key (base64url)') || '').trim();
    if (!identityPublicKey) {
        return;
    }
    try {
        const response = await fetch(`/api/e2ee/recovery/admin/providers/${encodeURIComponent(providerId)}/enroll-key`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ identityPublicKey })
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || 'Failed to enroll provider key');
        }
        showSuccess('Recovery provider key enrolled');
        await load();
    } catch (error) {
        console.error('Failed to enroll recovery provider key:', error);
        showError('Failed to enroll provider key: ' + error.message);
    }
}

export const actions = {
    click: {
        'enroll-recovery-provider-key': (el) => {
            enrollRecoveryProviderKey(el.dataset.providerId);
        },
        'save-recovery-policy': () => {
            saveRecoveryPolicy();
        }
    }
};
