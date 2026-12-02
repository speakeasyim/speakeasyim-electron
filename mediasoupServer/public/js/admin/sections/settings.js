// Settings section: feature flags, runtime config, social login, custom
// emoji, server icon, bitrate cap, env classification.
import { loadServerUpdates } from './serverUpdates.js';
import { state, applyAdminPanelRefreshState } from '../core/state.js';
import { buildAdminAuthHeaders, parseAdminErrorResponse, resolveFirstText } from '../core/api.js';
import {
    hydrateCustomEmojiPreviews,
    hydrateServerIconPreviews,
    revokeCustomEmojiPreviews,
    revokeServerIconPreviews
} from '../core/authenticatedAssetPreviews.js';
import {
    appendDomContent,
    replaceDomChildren,
    createDomElement,
    createActionButton,
    createCard,
    createCodeNode,
    createSwitchControl,
    createFormGroup,
    createInfoTile
} from '../core/dom.js';
import { showError, showSuccess } from '../core/notify.js';
import { buildSectionUrl, normalizeWorkflowFocus, WORKFLOW_FOCUS_ORDER } from '../main.js';

const CUSTOM_EMOJI_SHORTCODE_REGEX = /^[a-z0-9_]{2,32}$/;

// Settings IA: every flag, runtime key, and manager card lives in exactly one tab.
const SETTINGS_TABS = Object.freeze([
    { id: 'registration', label: 'Registration & Auth' },
    { id: 'social-login', label: 'Social Login' },
    { id: 'emoji', label: 'Custom Emoji' },
    { id: 'previews', label: 'Link Previews & Embeds' },
    { id: 'media', label: 'Media & Streaming' },
    { id: 'uploads', label: 'Uploads & Branding' },
    { id: 'clients', label: 'Clients & Platform' },
    { id: 'rate-limits', label: 'Rate Limits' },
    { id: 'server', label: 'Server & Network' }
]);

// Feature flags whose master toggle is owned by a manager card map to null.
const FEATURE_FLAG_TABS = Object.freeze({
    require_invite_code: 'registration',
    'features.socialLogin': null,
    'features.screenShareBitrateCap': null,
    'features.customEmoji': 'emoji',
    'features.serverIcons': 'uploads',
    'features.webClientCompat': 'clients',
    'features.mobileWebProfile': 'clients',
    'features.adminPanelRefresh': 'server'
});

const WORKFLOW_TAB_MAP = Object.freeze({
    'social-auth': 'social-login',
    'rate-limits': 'rate-limits',
    uploads: 'uploads',
    'max-bitrate': 'media',
    'custom-emoji': 'emoji'
});

let activeSettingsTab = 'registration';

function resolveFeatureFlagTab(featureName) {
    if (Object.prototype.hasOwnProperty.call(FEATURE_FLAG_TABS, featureName)) {
        return FEATURE_FLAG_TABS[featureName];
    }
    // New flags surface under Server & Network rather than vanishing.
    return 'server';
}

function resolveRuntimeKeyTab(key) {
    if (key.startsWith('rateLimit.')) return 'rate-limits';
    if (key.startsWith('smtp.') || key.startsWith('auth.require')) return 'registration';
    if (key.startsWith('chat.customEmoji.')) return 'emoji';
    if (key.startsWith('chat.attachments.')) return 'uploads';
    if (key.startsWith('chat.linkPreview.') || key.startsWith('chat.embed.')) return 'previews';
    if (key.startsWith('media.')) return 'media';
    if (key === 'server.clientOrigin') return 'clients';
    return 'server';
}

function selectSettingsTab(tabId) {
    activeSettingsTab = tabId;
    document.querySelectorAll('[data-settings-tab-panel]').forEach((panel) => {
        panel.hidden = panel.dataset.settingsTabPanel !== tabId;
    });
    document.querySelectorAll('.settings-tab-btn').forEach((button) => {
        button.classList.toggle('active', button.dataset.tabId === tabId);
    });
}

const SETTINGS_WORKFLOW_DEFINITIONS = Object.freeze([
    {
        id: 'social-auth',
        title: 'Social Auth',
        targetSection: 'settings',
        targetWorkflow: 'social-auth',
        featureKeys: ['features.socialLogin'],
        runtimeKeys: [],
        featurePatterns: [/social/i, /oauth/i, /provider/i],
        runtimePatterns: [/social/i, /oauth/i]
    },
    {
        id: 'rate-limits',
        title: 'Rate Limits',
        targetSection: 'settings',
        targetWorkflow: 'rate-limits',
        featureKeys: [],
        runtimeKeys: [],
        featurePatterns: [/rate.?limit/i, /throttl/i],
        runtimePatterns: [/^ratelimit\./i, /rate.?limit/i, /throttl/i]
    },
    {
        id: 'uploads',
        title: 'Uploads',
        targetSection: 'rooms',
        targetWorkflow: 'uploads',
        featureKeys: ['features.serverIcons'],
        runtimeKeys: ['chat.attachments.maxPlaintextBytes', 'uploads.storageQuotaBytes', 'uploads.minFreeDiskBytes', 'chat.attachments.maxActiveBytesPerUser', 'chat.attachments.maxActiveBytesPerRoom'],
        featurePatterns: [/upload/i, /file[_-]?size/i, /attachment/i, /avatar/i, /icon/i],
        runtimePatterns: [/upload/i, /file[_-]?size/i, /attachment/i]
    },
    {
        id: 'max-bitrate',
        title: 'Max Bitrate',
        targetSection: 'settings',
        targetWorkflow: 'max-bitrate',
        featureKeys: ['features.screenShareBitrateCap'],
        runtimeKeys: ['media.screenShare.maxBitrateBps'],
        featurePatterns: [/bitrate/i, /bps/i],
        runtimePatterns: [/bitrate/i, /bps/i]
    },
    {
        id: 'custom-emoji',
        title: 'Custom Emoji',
        targetSection: 'settings',
        targetWorkflow: 'custom-emoji',
        featureKeys: ['features.customEmoji'],
        runtimeKeys: ['chat.customEmoji.maxCount', 'chat.customEmoji.maxAssetSizeBytes'],
        featurePatterns: [/emoji/i],
        runtimePatterns: [/emoji/i]
    }
]);

function isServerIconDeleteDisabled(canManage, featureEnabled, iconUrl) {
    if (!canManage) {
        return true;
    }
    if (!featureEnabled) {
        return true;
    }
    if (!iconUrl) {
        return true;
    }
    return false;
}

function resolveProviderLabel(provider) {
    return resolveFirstText([provider?.name, provider?.id], 'unknown');
}

export async function load() {
    state.adminRuntimeConfigUnavailable = true;
    replaceDomChildren(document.getElementById('settingsContent'), createDomElement('div', {
        className: 'loading',
        text: 'Loading settings...'
    }));

    try {
        const [featuresResponse, runtimeConfigResponse, customEmojiResponse, serverMetadataResponse, socialProvidersResponse] = await Promise.all([
            fetch('/api/features', {
                credentials: 'include'
            }),
            fetch('/api/runtime-config', {
                credentials: 'include'
            }),
            fetch('/api/custom-emojis', {
                credentials: 'include',
                headers: buildAdminAuthHeaders('application/json')
            }),
            fetch('/api/server/metadata', {
                credentials: 'include',
                headers: buildAdminAuthHeaders('application/json')
            }),
            fetch('/auth/social-providers', {
                credentials: 'include',
                headers: buildAdminAuthHeaders('application/json')
            })
        ]);

        if (!featuresResponse.ok) {
            throw new Error('Failed to load settings');
        }

        const featureData = await featuresResponse.json();
        const features = featureData.features || {};
        applyAdminPanelRefreshState(features['features.adminPanelRefresh'] === true);

        let runtimeConfigData = {
            settings: [],
            envClassification: { reloadPolicy: null, adminManaged: [], retainedInEnv: [], envOnly: [] },
            fetchError: null
        };

        if (runtimeConfigResponse.ok) {
            runtimeConfigData = await runtimeConfigResponse.json();
            state.adminRuntimeConfigUnavailable = false;
        } else {
            runtimeConfigData.fetchError = 'Runtime config service data is currently unavailable.';
        }

        let customEmojiData = {
            enabled: false,
            canManage: false,
            policy: null,
            emojis: [],
            fetchError: null
        };

        if (customEmojiResponse.ok) {
            customEmojiData = await customEmojiResponse.json();
        } else {
            customEmojiData.fetchError = 'Custom emoji service data is currently unavailable.';
        }

        let serverIconData = {
            enabled: false,
            server: null,
            canManage: false,
            fetchError: null
        };
        if (serverMetadataResponse.ok) {
            const payload = await serverMetadataResponse.json();
            serverIconData = {
                enabled: payload?.enabled === true,
                server: payload?.server || null,
                canManage: payload.canManage === true,
                fetchError: null
            };
        } else {
            serverIconData.fetchError = 'Server icon metadata is currently unavailable.';
        }

        let socialLoginData = {
            enabled: false,
            providers: [],
            fetchError: null
        };
        if (socialProvidersResponse.ok) {
            const payload = await socialProvidersResponse.json();
            socialLoginData = {
                enabled: payload?.enabled === true,
                providers: Array.isArray(payload?.providers) ? payload.providers : [],
                fetchError: null
            };
        } else {
            socialLoginData.fetchError = 'Social provider metadata is currently unavailable.';
        }

        renderSettingsContent(features, runtimeConfigData, state.currentWorkflowFocus, customEmojiData, serverIconData, socialLoginData);

    } catch (error) {
        console.error('Failed to load settings:', error);
        replaceDomChildren(document.getElementById('settingsContent'), createDomElement('div', {
            className: 'error',
            text: `Failed to load settings: ${error.message}`
        }));
    }
}

function renderRuntimeSettingInput(setting) {
    const inputId = `runtime-setting-${setting.key.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    if (setting.type === 'boolean') {
        return createSwitchControl(setting.value === true, {}, {
            disabled: setting.editable === false,
            attrs: { id: inputId }
        });
    }

    if (setting.type === 'number') {
        return createDomElement('input', {
            className: 'admin-input',
            attrs: {
                id: inputId,
                type: 'number',
                value: Number.isFinite(setting.value) ? setting.value : '',
                disabled: setting.editable === false
            }
        });
    }

    return createDomElement('input', {
        className: 'admin-input',
        attrs: {
            id: inputId,
            type: 'text',
            value: String(setting.value ?? ''),
            disabled: setting.editable === false
        }
    });
}

function getRuntimeSettingInputValue(settingKey, settingType) {
    const inputId = `runtime-setting-${settingKey.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const input = document.getElementById(inputId);
    if (!input) {
        throw new Error(`Missing input for ${settingKey}`);
    }

    if (settingType === 'boolean') {
        return input.checked;
    }

    if (settingType === 'number') {
        const value = Number(input.value);
        if (!Number.isFinite(value) || !Number.isInteger(value)) {
            throw new Error(`${settingKey} must be a whole number`);
        }
        return value;
    }

    return String(input.value ?? '');
}

function getWorkflowDefinitionById(workflowId) {
    return SETTINGS_WORKFLOW_DEFINITIONS.find((definition) => definition.id === workflowId) || null;
}

function classifyWorkflowKey(targetKey, targetType = 'feature') {
    const normalizedKey = String(targetKey || '').toLowerCase();
    for (const definition of SETTINGS_WORKFLOW_DEFINITIONS) {
        const explicitKeys = targetType === 'runtime' ? definition.runtimeKeys : definition.featureKeys;
        if (explicitKeys.some((entry) => String(entry).toLowerCase() === normalizedKey)) {
            return definition.id;
        }

        const patterns = targetType === 'runtime' ? definition.runtimePatterns : definition.featurePatterns;
        if (patterns.some((pattern) => pattern.test(normalizedKey))) {
            return definition.id;
        }
    }
    return null;
}

function getWorkflowSortRank(workflowId, focusedWorkflowId = null) {
    if (focusedWorkflowId && workflowId === focusedWorkflowId) {
        return -1;
    }
    const rank = WORKFLOW_FOCUS_ORDER.indexOf(workflowId);
    return rank === -1 ? 999 : rank;
}

function renderWorkflowBadge(workflowId) {
    if (!workflowId || state.adminPanelRefreshEnabled !== true) {
        return null;
    }
    const workflowDefinition = getWorkflowDefinitionById(workflowId);
    if (!workflowDefinition) {
        return null;
    }
    return createDomElement('span', {
        text: workflowDefinition.title,
        className: 'workflow-badge'
    });
}

function renderFeatureCard(featureName, isEnabled, featureDescriptions, focusedWorkflowId) {
    const info = featureDescriptions[featureName] || {
        title: featureName.replace(/_/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase()),
        description: 'System feature',
        icon: '⚙️'
    };
    const workflowId = classifyWorkflowKey(featureName, 'feature');
    const highlighted = state.adminPanelRefreshEnabled === true && focusedWorkflowId && workflowId === focusedWorkflowId;
    const workflowBadge = renderWorkflowBadge(workflowId);
    const card = createDomElement('div', { className: highlighted ? 'card focused-card' : 'card' });
    const layout = createDomElement('div', { style: 'display: flex; align-items: start; gap: 1rem;' });
    layout.appendChild(createDomElement('div', {
        text: info.icon,
        style: 'font-size: 2rem; line-height: 1;'
    }));
    const content = createDomElement('div', { style: 'flex: 1;' });
    const titleRow = createDomElement('div', { className: 'row' });
    titleRow.appendChild(createDomElement('h3', { text: info.title, style: 'margin: 0 0 0.5rem 0;' }));
    if (workflowBadge) {
        titleRow.appendChild(workflowBadge);
    }
    content.appendChild(titleRow);
    content.appendChild(createDomElement('p', {
        text: info.description,
        className: 'muted',
        style: 'margin: 0 0 1rem 0;'
    }));
    const controls = createDomElement('div', { className: 'row', style: 'gap: 1rem;' });
    controls.appendChild(createSwitchControl(isEnabled === true, {
        adminChange: 'toggle-feature',
        featureName
    }));
    controls.appendChild(createDomElement('span', {
        text: isEnabled ? 'Enabled' : 'Disabled',
        className: isEnabled ? 'text-success' : 'muted',
        style: 'font-weight: 500;'
    }));
    content.appendChild(controls);
    layout.appendChild(content);
    card.appendChild(layout);
    return card;
}

function canSelectManagedCertificate(tls) {
    const serverServesTls = Boolean(tls.inUse);
    const managedCertificateUsable = tls.managed.usable;
    const savedChoiceAbsent = tls.saved.status === 'absent';
    const managedAlreadySelected = tls.saved.status === 'ok' && tls.saved.selection.kind === 'managed';
    return serverServesTls && managedCertificateUsable && !savedChoiceAbsent && !managedAlreadySelected;
}

function renderSelfHostTlsCard(tls) {
    const card = createCard('TLS certificate');
    const line = text => card.appendChild(createDomElement('p', { text }));
    const current = tls.inUse;
    if (current) {
        line(`In use now: ${current.kind === 'managed' ? 'The managed certificate' : `Your custom certificate ${current.certificatePath}`} — valid until ${current.notAfter ?? 'unknown'}.`);
    } else {
        line('This server does not serve TLS itself.');
    }
    if (tls.customRefusal) line(`Your saved certificate choice could not be used: ${tls.customRefusal.message} The server is using the managed certificate instead. Restore or replace the certificate and key files, then save the custom certificate again, or choose Use the managed certificate.`);
    if (tls.pendingRestart && !tls.customRefusal) line(`Saved: ${tls.saved.selection.kind === 'custom' ? `Your custom certificate ${tls.saved.selection.certificatePath}` : 'The managed certificate'}. It takes effect when the server restarts.`);
    if (tls.saved.status === 'malformed') line(`The saved certificate choice could not be read (${tls.saved.detail}). Save a choice to replace it.`);
    if (current?.kind === 'managed' && tls.managed.lastError) line(`The last renewal did not succeed: ${tls.managed.lastError}. The current certificate keeps working until ${current.notAfter}.`);
    const custom = tls.saved.selection.kind === 'custom' ? tls.saved.selection : null;
    card.appendChild(createFormGroup('Certificate path', createDomElement('input', { attrs: { id: 'self-host-tls-cert', type: 'text', value: custom?.certificatePath ?? '', disabled: !current } })));
    card.appendChild(createFormGroup('Private key path', createDomElement('input', { attrs: { id: 'self-host-tls-key', type: 'text', value: custom?.privateKeyPath ?? '', disabled: !current } })));
    card.appendChild(createActionButton('Save', 'save-self-host-tls-custom', {}, { disabled: !current }));
    card.appendChild(createActionButton('Use the managed certificate', 'save-self-host-tls-managed', {}, { disabled: !canSelectManagedCertificate(tls) }));
    if (!tls.managed.usable) line('No managed certificate is ready yet.');
    return card;
}

async function saveSelfHostTls(kind) {
    const certificatePath = kind === 'managed' ? '' : document.getElementById('self-host-tls-cert').value;
    const privateKeyPath = kind === 'managed' ? '' : document.getElementById('self-host-tls-key').value;
    try {
        const response = await fetch('/api/runtime-config', {
            method: 'PUT',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ updates: { 'server.tls.certPath': certificatePath, 'server.tls.keyPath': privateKeyPath } })
        });
        const payload = await response.json();
        if (!response.ok) {
            const message = Array.isArray(payload.details) ? payload.details.map(entry => entry.message).join(' ') : payload.error;
            throw new Error(message || 'The certificate choice could not be saved. Try again.');
        }
        await load();
        showSuccess('Saved. Restart the server to use it.');
    } catch (error) {
        showError(error.message);
    }
}

function renderRuntimeConfigCard(setting, focusedWorkflowId) {
    const applyLabel = setting.mutability === 'hot-reload'
        ? 'Applies live'
        : (setting.mutability === 'reconnect-required' ? 'Reconnect required' : 'Server restart required');
    const workflowId = classifyWorkflowKey(setting.key, 'runtime');
    const highlighted = state.adminPanelRefreshEnabled === true && focusedWorkflowId && workflowId === focusedWorkflowId;
    const workflowBadge = renderWorkflowBadge(workflowId);
    const card = createDomElement('div', {
        className: highlighted ? 'card focused-card' : 'card'
    });
    const layout = createDomElement('div', {
        style: 'display: flex; justify-content: space-between; gap: 1rem; align-items: start; flex-wrap: wrap;'
    });
    const details = createDomElement('div', { style: 'flex: 1; min-width: 280px;' });
    const heading = createDomElement('div', { className: 'row' });
    heading.appendChild(createDomElement('h4', { text: setting.key, style: 'margin: 0 0 0.5rem 0;' }));
    if (workflowBadge) {
        heading.appendChild(workflowBadge);
    }
    details.appendChild(heading);
    details.appendChild(createDomElement('p', {
        text: setting.description || 'Runtime setting',
        className: 'muted',
        style: 'margin: 0 0 0.5rem 0;'
    }));
    const chips = createDomElement('div', {
        className: 'row muted text-small'
    });
    [applyLabel, `Source: ${setting.source || 'default'}`].forEach((label) => {
        chips.appendChild(createDomElement('span', {
            text: label,
            className: 'chip'
        }));
    });
    if (setting.envKey) {
        const envRole = setting.storage === 'app_features' && setting.source === 'env'
            ? 'Env authority'
            : 'Env fallback';
        chips.appendChild(createDomElement('span', {
            text: `${envRole}: ${setting.envKey}`,
            className: 'chip'
        }));
    }
    details.appendChild(chips);
    if (Array.isArray(setting.secretRefs) && setting.secretRefs.length > 0) {
        const secretRefs = createDomElement('div', {
            className: 'text-warning text-small',
            style: 'margin-top: 0.5rem;'
        });
        secretRefs.appendChild(document.createTextNode('Secret refs remain in env: '));
        setting.secretRefs.forEach((secretKey, index) => {
            if (index > 0) {
                secretRefs.appendChild(document.createTextNode(', '));
            }
            secretRefs.appendChild(createCodeNode(secretKey));
        });
        details.appendChild(secretRefs);
    }
    layout.appendChild(details);

    const controls = createDomElement('div', { style: 'width: min(420px, 100%);' });
    controls.appendChild(createDomElement('div', { className: 'mb-075' }, renderRuntimeSettingInput(setting)));
    controls.appendChild(createActionButton('Save', 'save-runtime-setting', {
        settingKey: setting.key,
        settingType: setting.type
    }, {
        className: 'btn btn-primary btn-sm',
        disabled: setting.editable === false
    }));
    layout.appendChild(controls);
    card.appendChild(layout);
    return card;
}

function formatEnvAccessPhaseLabel(accessPhase) {
    switch (String(accessPhase || '')) {
        case 'startup':
            return 'Read at server startup';
        case 'runtime':
            return 'Read during runtime';
        case 'mixed':
            return 'Read at startup and runtime';
        case 'script-startup':
            return 'Read when script starts';
        default:
            return 'Read from env';
    }
}

function formatEnvChangeEffectLabel(changeEffect) {
    switch (String(changeEffect || '')) {
        case 'restart-required':
            return 'Edit .env then restart server';
        case 'rerun-script-required':
            return 'Edit .env then rerun script';
        default:
            return 'Process refresh required';
    }
}

function formatRuntimeMutabilityLabel(mutability) {
    switch (String(mutability || '')) {
        case 'hot-reload':
            return 'Admin update applies live';
        case 'reconnect-required':
            return 'Admin update needs reconnect';
        case 'restart-required':
            return 'Admin update needs restart';
        default:
            return 'Admin-managed setting';
    }
}

function renderEnvClassificationList(entries = [], formatter, emptyLabel = 'None') {
    if (!Array.isArray(entries) || entries.length === 0) {
        return [createDomElement('li', { text: emptyLabel })];
    }

    return entries.map((entry) => {
        const item = createDomElement('li');
        appendDomContent(item, formatter(entry));
        return item;
    });
}

function renderRuntimeConfigOverviewCard(runtimeConfigData = {}, runtimeConfigSettings = [], adminManaged = [], retainedInEnv = [], envOnly = []) {
    const reloadPolicy = runtimeConfigData.envClassification?.reloadPolicy || {};
    const summaryText = typeof reloadPolicy.summary === 'string' && reloadPolicy.summary.trim()
        ? reloadPolicy.summary.trim()
        : 'Environment files are treated as bootstrap input for the running server.';
    const envOnlyRestartCount = envOnly.filter((entry) => entry?.envFileChangeEffect === 'restart-required').length;
    const envOnlyScriptCount = envOnly.filter((entry) => entry?.envFileChangeEffect === 'rerun-script-required').length;

    const card = createCard('Config Reload Overview', [], {
        titleTag: 'h4'
    });
    const summaryGrid = createDomElement('div', {
        className: 'info-grid mb-100'
    });
    [
        ['Runtime Settings', runtimeConfigSettings.length],
        ['Admin managed', adminManaged.length],
        ['Retained Secrets', retainedInEnv.length],
        ['Env-Only Server Keys', envOnlyRestartCount],
        ['Env-Only Script Keys', envOnlyScriptCount]
    ].forEach(([label, value]) => {
        summaryGrid.appendChild(createInfoTile(label, String(value), {
            valueStyle: 'font-size: 1.2rem; font-weight: 700;'
        }));
    });
    card.appendChild(summaryGrid);
    const policy = createDomElement('div', {
        className: 'info-tile',
        style: 'padding: 0.85rem;'
    });
    policy.appendChild(createDomElement('div', {
        text: '.env Reload Policy',
        className: 'text-strong',
        style: 'margin-bottom: 0.35rem;'
    }));
    policy.appendChild(createDomElement('div', {
        text: summaryText,
        className: 'muted mb-050'
    }));
    const policyChips = createDomElement('div', {
        className: 'row text-small'
    });
    [
        `Source: ${String(reloadPolicy.source || 'dotenv')}`,
        `Load timing: ${String(reloadPolicy.loadTiming || 'startup')}`,
        `Env file hot reload: ${reloadPolicy.envFileReloadSupported === true ? 'supported' : 'not supported'}`
    ].forEach((label) => {
        policyChips.appendChild(createDomElement('span', {
            text: label,
            className: 'chip'
        }));
    });
    policy.appendChild(policyChips);
    card.appendChild(policy);
    return card;
}

function renderEnvClassificationCard(runtimeConfigData = {}) {
    const adminManaged = Array.isArray(runtimeConfigData.envClassification?.adminManaged)
        ? runtimeConfigData.envClassification.adminManaged
        : [];
    const retainedInEnv = Array.isArray(runtimeConfigData.envClassification?.retainedInEnv)
        ? runtimeConfigData.envClassification.retainedInEnv
        : [];
    const envOnly = Array.isArray(runtimeConfigData.envClassification?.envOnly)
        ? runtimeConfigData.envClassification.envOnly
        : [];
    const envOnlyServer = envOnly.filter((entry) => entry?.envFileChangeEffect !== 'rerun-script-required');
    const envOnlyScripts = envOnly.filter((entry) => entry?.envFileChangeEffect === 'rerun-script-required');

    const card = createCard('Environment Key Classification', [
        createDomElement('p', {
            className: 'muted mb-075'
        }, [
            document.createTextNode('This shows where a key is managed today and what editing '),
            createCodeNode('.env'),
            document.createTextNode(' actually requires.')
        ])
    ], {
        titleTag: 'h4'
    });
    const grid = createDomElement('div', {
        className: 'info-grid'
    });
    const sections = [
        ['Admin-managed runtime settings', 'text-primary', renderEnvClassificationList(adminManaged, (entry) => [
            createCodeNode(entry.envKey),
            document.createTextNode(' → '),
            createCodeNode(entry.runtimeKey),
            createDomElement('span', {
                text: ` (${formatRuntimeMutabilityLabel(entry.runtimeMutability)})`,
                className: 'muted'
            })
        ])],
        ['Retained in env / secret storage', 'text-error', renderEnvClassificationList(retainedInEnv, (entry) => [
            createCodeNode(entry.envKey),
            entry.reason ? ` - ${entry.reason}` : '',
            createDomElement('span', {
                text: ` (${formatEnvAccessPhaseLabel(entry.accessPhase)}; ${formatEnvChangeEffectLabel(entry.envFileChangeEffect)})`,
                className: 'muted'
            })
        ])],
        ['Env-only server/process settings', 'text-warning', renderEnvClassificationList(envOnlyServer, (entry) => [
            createCodeNode(entry.envKey),
            entry.reason ? ` - ${entry.reason}` : '',
            createDomElement('span', {
                text: ` (${formatEnvAccessPhaseLabel(entry.accessPhase)}; ${formatEnvChangeEffectLabel(entry.envFileChangeEffect)})`,
                className: 'muted'
            })
        ])],
        ['Env-only script settings', 'text-success', renderEnvClassificationList(envOnlyScripts, (entry) => [
            createCodeNode(entry.envKey),
            entry.reason ? ` - ${entry.reason}` : '',
            createDomElement('span', {
                text: ` (${formatEnvAccessPhaseLabel(entry.accessPhase)}; ${formatEnvChangeEffectLabel(entry.envFileChangeEffect)})`,
                className: 'muted'
            })
        ])]
    ];
    sections.forEach(([title, titleClass, items]) => {
        const section = createDomElement('div');
        section.appendChild(createDomElement('h5', {
            text: title,
            className: titleClass,
            style: 'margin: 0 0 0.4rem 0;'
        }));
        section.appendChild(createDomElement('ul', {
            className: 'muted',
            style: 'padding-left: 1.25rem;'
        }, items));
        grid.appendChild(section);
    });
    card.appendChild(grid);
    return card;
}

function renderWorkflowSummaryCard(featureEntries, runtimeConfigSettings, focusedWorkflowId) {
    if (state.adminPanelRefreshEnabled !== true) {
        return null;
    }
    const card = createCard('Workflow-First Controls', [
        createDomElement('p', {
            text: 'Primary workflows are prioritized first. Use these links for direct navigation with stable route semantics.',
            className: 'muted mb-100'
        })
    ]);
    const grid = createDomElement('div', {
        className: 'info-grid'
    });
    SETTINGS_WORKFLOW_DEFINITIONS.forEach((definition) => {
        const featureCount = featureEntries.filter(([featureName]) => classifyWorkflowKey(featureName, 'feature') === definition.id).length;
        const runtimeCount = runtimeConfigSettings.filter((setting) => classifyWorkflowKey(setting.key, 'runtime') === definition.id).length;
        const totalCount = featureCount + runtimeCount;
        grid.appendChild(createDomElement('a', {
            className: focusedWorkflowId === definition.id
                ? 'section-link info-tile focused-card'
                : 'section-link info-tile',
            attrs: { href: buildSectionUrl(definition.targetSection, definition.targetWorkflow) },
            dataset: {
                section: definition.targetSection,
                workflow: definition.targetWorkflow
            },
            style: 'display: block; text-decoration: none; padding: 0.75rem;'
        }, [
            createDomElement('div', {
                text: definition.title,
                className: 'text-strong',
                style: 'margin-bottom: 0.25rem;'
            }),
            createDomElement('div', {
                text: totalCount > 0 ? `${totalCount} related controls` : 'No matching controls detected in this build',
                className: 'muted text-small'
            })
        ]));
    });
    card.appendChild(grid);
    return card;
}

function renderCustomEmojiManager(customEmojiData = {}, focusedWorkflowId = null) {
    const workflowBadge = renderWorkflowBadge('custom-emoji');
    const highlighted = state.adminPanelRefreshEnabled === true && focusedWorkflowId === 'custom-emoji';
    const canManage = customEmojiData?.canManage === true;
    const featureEnabled = customEmojiData?.enabled === true;
    const policy = customEmojiData?.policy || {};
    const emojis = Array.isArray(customEmojiData?.emojis) ? customEmojiData.emojis : [];
    const uploadDisabled = !canManage || !featureEnabled;
    const card = createDomElement('div', { className: highlighted ? 'card focused-card' : 'card' });
    const header = createDomElement('div', { className: 'row mb-075' });
    header.appendChild(createDomElement('h3', { text: 'Custom Emoji Assets', style: 'margin: 0;' }));
    if (workflowBadge) {
        header.appendChild(workflowBadge);
    }
    card.appendChild(header);
    if (customEmojiData?.fetchError) {
        card.appendChild(createDomElement('div', {
            text: customEmojiData.fetchError,
            className: 'text-error mb-075'
        }));
    }
    if (!canManage) {
        card.appendChild(createDomElement('div', {
            text: 'Your role needs the custom emoji management permission to change these assets.',
            className: 'text-warning mb-075'
        }));
    }
    if (!featureEnabled) {
        const warning = createDomElement('div', { className: 'text-warning mb-075' });
        warning.appendChild(document.createTextNode('Custom emoji feature is disabled. Enable '));
        warning.appendChild(createCodeNode('features.customEmoji'));
        warning.appendChild(document.createTextNode(' to upload or render assets.'));
        card.appendChild(warning);
    }
    const infoGrid = createDomElement('div', {
        className: 'info-grid mb-100'
    });
    infoGrid.appendChild(createInfoTile('Quota', `${emojis.filter(emoji => emoji.retired === false).length} / ${Number(policy?.maxCount || 0)}`));
    infoGrid.appendChild(createInfoTile('Max Asset Size (applies to new uploads)', `${Number(policy?.maxAssetSizeBytes || 0).toLocaleString()} B`));
    if (canManage) card.appendChild(infoGrid);
    const uploadRow = createDomElement('div', {
        className: 'mb-100',
        style: 'display: flex; gap: 0.5rem; flex-wrap: wrap; align-items: end;'
    });
    uploadRow.appendChild(createFormGroup('Shortcode', createDomElement('input', {
        className: 'admin-input',
        attrs: {
            id: 'customEmojiShortcode',
            type: 'text',
            placeholder: 'party_parrot',
            disabled: uploadDisabled
        }
    }), { id: 'customEmojiShortcode', style: 'min-width: 220px; flex: 1;' }));
    uploadRow.appendChild(createFormGroup('Image File', createDomElement('input', {
        className: 'muted',
        style: 'width: 100%;',
        attrs: {
            id: 'customEmojiFile',
            type: 'file',
            accept: 'image/png,image/jpeg,image/gif,image/webp',
            disabled: uploadDisabled
        }
    }), { id: 'customEmojiFile', style: 'min-width: 240px; flex: 1;' }));
    uploadRow.appendChild(createActionButton('Upload Emoji', 'upload-custom-emoji-asset', {}, {
        className: 'btn btn-primary',
        disabled: uploadDisabled
    }));
    if (canManage) card.appendChild(uploadRow);
    const table = createDomElement('table', { className: 'table' });
    const thead = createDomElement('thead');
    const headerRow = createDomElement('tr');
    ['Preview', 'Shortcode', 'Size', 'MIME', 'Actions'].forEach((label) => {
        headerRow.appendChild(createDomElement('th', { text: label }));
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);
    const tbody = createDomElement('tbody');
    if (emojis.length > 0) {
        emojis.forEach((emoji) => {
            const row = createDomElement('tr');
            const previewCell = createDomElement('td');
            if (emoji?.contentUrl) {
                previewCell.appendChild(createDomElement('img', {
                    className: 'custom-emoji-preview',
                    attrs: {
                        alt: emoji?.token || `:${emoji?.shortcode || ''}:`
                    },
                    dataset: {
                        authSrc: emoji.contentUrl,
                        mimeType: emoji?.mimeType || 'image/*'
                    },
                    style: 'width: 24px; height: 24px; object-fit: contain;'
                }));
            } else {
                previewCell.appendChild(createDomElement('span', {
                    text: 'Policy blocked',
                    className: 'text-warning'
                }));
            }
            row.appendChild(previewCell);
            const shortcodeCell = createDomElement('td');
            shortcodeCell.appendChild(createCodeNode(emoji?.token || `:${emoji?.shortcode || ''}:`));
            row.appendChild(shortcodeCell);
            row.appendChild(createDomElement('td', { text: `${Number(emoji?.fileSize || 0).toLocaleString()} B` }));
            const mimeCell = createDomElement('td');
            mimeCell.appendChild(createCodeNode(emoji?.mimeType || 'unknown'));
            row.appendChild(mimeCell);
            const actionCell = createDomElement('td');
            if (canManage) {
                actionCell.appendChild(createActionButton(emoji.retired ? 'Restore' : 'Delete', emoji.retired ? 'restore-custom-emoji-asset' : 'delete-custom-emoji-asset', {
                    emojiId: Number(emoji.id)
                }, { className: 'btn btn-danger btn-sm' }));
            }
            row.appendChild(actionCell);
            tbody.appendChild(row);
        });
    } else {
        const emptyRow = createDomElement('tr');
        emptyRow.appendChild(createDomElement('td', {
            text: 'No custom emoji assets uploaded.',
            className: 'muted',
            attrs: { colspan: 5 }
        }));
        tbody.appendChild(emptyRow);
    }
    table.appendChild(tbody);
    card.appendChild(createDomElement('div', { style: 'overflow-x: auto;' }, table));
    return card;
}

function renderServerIconManager(serverIconData = {}, focusedWorkflowId = null) {
    const workflowBadge = renderWorkflowBadge('uploads');
    const highlighted = state.adminPanelRefreshEnabled === true && focusedWorkflowId === 'uploads';
    const canManage = serverIconData?.canManage === true;
    const featureEnabled = serverIconData?.enabled === true;
    const serverMetadata = serverIconData?.server || {};
    const iconUrl = typeof serverMetadata?.iconUrl === 'string' && serverMetadata.iconUrl.trim()
        ? serverMetadata.iconUrl.trim()
        : '';
    const version = serverMetadata?.iconVersion ?? null;
    const hash = serverMetadata?.iconHash ?? null;
    const uploadDisabled = !canManage || !featureEnabled;
    const deleteDisabled = isServerIconDeleteDisabled(canManage, featureEnabled, iconUrl);
    const card = createDomElement('div', { className: highlighted ? 'card focused-card' : 'card' });
    const header = createDomElement('div', { className: 'row mb-075' });
    header.appendChild(createDomElement('h3', { text: 'Server Icon', style: 'margin: 0;' }));
    if (workflowBadge) {
        header.appendChild(workflowBadge);
    }
    card.appendChild(header);
    const toggleRow = createDomElement('label', {
        className: 'toggle-row mb-075'
    });
    toggleRow.appendChild(createDomElement('div', {}, [
        createDomElement('div', { text: 'Server Icons Feature', className: 'text-strong' }),
        createDomElement('div', { text: 'Enable admin upload and client display of server icons', className: 'muted text-small' })
    ]));
    toggleRow.appendChild(createSwitchControl(featureEnabled, {
        adminChange: 'toggle-feature',
        featureName: 'features.serverIcons'
    }, { disabled: !canManage }));
    card.appendChild(toggleRow);
    if (serverIconData?.fetchError) {
        card.appendChild(createDomElement('div', {
            text: serverIconData.fetchError,
            className: 'text-error mb-075'
        }));
    }
    if (!canManage) {
        card.appendChild(createDomElement('div', {
            text: 'Your role needs the server settings management permission to change the icon.',
            className: 'text-warning mb-075'
        }));
    }
    if (!featureEnabled) {
        const warning = createDomElement('div', { className: 'text-warning mb-075' });
        warning.appendChild(document.createTextNode('Server icons are disabled. Enable '));
        warning.appendChild(createCodeNode('features.serverIcons'));
        warning.appendChild(document.createTextNode(' first.'));
        card.appendChild(warning);
    }
    const metadata = createDomElement('div', {
        className: 'mb-100',
        style: 'display: grid; grid-template-columns: minmax(72px, auto) 1fr; gap: 1rem; align-items: start;'
    });
    if (iconUrl) {
        metadata.appendChild(createDomElement('img', {
            className: 'server-icon-preview',
            attrs: { alt: 'Server icon preview' },
            dataset: {
                authSrc: iconUrl,
                mimeType: 'image/*'
            },
            style: 'width: 64px; height: 64px; object-fit: cover; border: 1px solid;'
        }));
    } else {
        metadata.appendChild(createDomElement('div', {
            text: 'None',
            className: 'muted',
            style: 'width: 64px; height: 64px; border: 1px dashed; display: flex; align-items: center; justify-content: center;'
        }));
    }
    const metadataText = createDomElement('div', { className: 'stack muted' });
    metadataText.appendChild(createDomElement('div', {}, [
        createDomElement('strong', { text: 'Version:' }),
        document.createTextNode(` ${version === null ? 'n/a' : String(version)}`)
    ]));
    const hashRow = createDomElement('div');
    hashRow.appendChild(createDomElement('strong', { text: 'Hash:' }));
    hashRow.appendChild(document.createTextNode(' '));
    if (hash) {
        hashRow.appendChild(createCodeNode(String(hash)));
    } else {
        hashRow.appendChild(document.createTextNode('n/a'));
    }
    metadataText.appendChild(hashRow);
    metadata.appendChild(metadataText);
    card.appendChild(metadata);
    if (!canManage) return card;
    const uploadRow = createDomElement('div', {
        style: 'display: flex; gap: 0.5rem; flex-wrap: wrap; align-items: end;'
    });
    uploadRow.appendChild(createFormGroup('Icon File', createDomElement('input', {
        className: 'muted',
        style: 'width: 100%;',
        attrs: {
            id: 'serverIconFile',
            type: 'file',
            accept: 'image/png,image/jpeg,image/webp',
            disabled: uploadDisabled
        }
    }), { id: 'serverIconFile', style: 'min-width: 240px; flex: 1;' }));
    uploadRow.appendChild(createActionButton('Upload Icon', 'upload-server-icon-asset', {}, {
        className: 'btn btn-primary',
        disabled: uploadDisabled
    }));
    uploadRow.appendChild(createActionButton('Remove Icon', 'delete-server-icon-asset', {}, {
        className: 'btn btn-danger',
        disabled: deleteDisabled
    }));
    card.appendChild(uploadRow);
    return card;
}

function renderSocialLoginManager(features = {}, socialLoginData = {}, runtimeConfigSettings = [], focusedWorkflowId = null, runtimeConfigFetchError = null) {
    const workflowBadge = renderWorkflowBadge('social-auth');
    const highlighted = state.adminPanelRefreshEnabled === true && focusedWorkflowId === 'social-auth';
    const socialLoginEnabled = features['features.socialLogin'] === true;
    const providersEnabled = socialLoginData?.enabled === true;
    const providers = Array.isArray(socialLoginData?.providers) ? socialLoginData.providers : [];
    const getSettingValue = (key, fallback = '') => {
        const setting = runtimeConfigSettings.find((entry) => entry?.key === key);
        if (!setting || setting.value === undefined || setting.value === null) {
            return fallback;
        }
        return String(setting.value);
    };
    const providersCsv = getSettingValue('auth.social.providersCsv', '');
    const SOCIAL_PROVIDER_FORM_DEFINITIONS = [
        { id: 'discord', label: 'Discord', clientIdValue: getSettingValue('auth.social.discord.clientId', '') },
        { id: 'google', label: 'Google', clientIdValue: getSettingValue('auth.social.google.clientId', '') },
        { id: 'apple', label: 'Apple', clientIdValue: getSettingValue('auth.social.apple.clientId', '') },
        { id: 'microsoft', label: 'Microsoft', clientIdValue: getSettingValue('auth.social.microsoft.clientId', '') }
    ];
    const card = createDomElement('div', { className: highlighted ? 'card focused-card' : 'card' });
    const header = createDomElement('div', { className: 'row mb-075' });
    header.appendChild(createDomElement('h3', { text: 'Social Login Controls', style: 'margin: 0;' }));
    if (workflowBadge) {
        header.appendChild(workflowBadge);
    }
    card.appendChild(header);
    if (runtimeConfigFetchError) {
        card.appendChild(createDomElement('div', { text: runtimeConfigFetchError, className: 'text-error mb-075' }));
        card.appendChild(createActionButton('Retry', 'reload-settings', {}, { className: 'btn btn-secondary' }));
    }
    card.appendChild(createDomElement('p', {
        text: 'Enable OAuth-based login providers (Discord/Google/etc.) for end users.',
        className: 'muted mb-075'
    }));
    if (socialLoginData?.fetchError) {
        card.appendChild(createDomElement('div', {
            text: socialLoginData.fetchError,
            className: 'text-error mb-075'
        }));
    }
    const toggleRow = createDomElement('label', {
        className: 'toggle-row mb-075'
    });
    toggleRow.appendChild(createDomElement('div', {}, [
        createDomElement('div', { text: 'Social Login Feature', className: 'text-strong' }),
        createDomElement('div', { text: 'Master toggle for configured providers', className: 'muted text-small' })
    ]));
    toggleRow.appendChild(createSwitchControl(socialLoginEnabled, {
        adminChange: 'toggle-feature',
        featureName: 'features.socialLogin'
    }));
    card.appendChild(toggleRow);
    const metadata = createDomElement('div', { className: 'stack' });
    metadata.appendChild(createDomElement('div', { className: 'muted' }, [
        createDomElement('strong', { text: 'Provider Runtime Ready:' }),
        document.createTextNode(` ${providersEnabled ? 'Yes' : 'No'}`)
    ]));
    const providerRow = createDomElement('div', { className: 'muted' });
    providerRow.appendChild(createDomElement('strong', { text: 'Configured Providers:' }));
    providerRow.appendChild(document.createTextNode(' '));
    if (providers.length > 0) {
        providers.forEach((provider, index) => {
            if (index > 0) {
                providerRow.appendChild(document.createTextNode(' '));
            }
            providerRow.appendChild(createCodeNode(resolveProviderLabel(provider)));
        });
    } else {
        providerRow.appendChild(createDomElement('span', {
            text: 'None configured',
            className: 'muted'
        }));
    }
    metadata.appendChild(providerRow);
    metadata.appendChild(createDomElement('div', { className: 'muted' }, [
        createDomElement('strong', { text: 'Provider Allow-List:' }),
        document.createTextNode(' '),
        createCodeNode(providersCsv || '(auto-detect)')
    ]));
    card.appendChild(metadata);

    const allowListRow = createDomElement('div', {
        className: 'row mt-075'
    });
    allowListRow.appendChild(createDomElement('label', {
        text: 'Provider Allow-List',
        className: 'text-strong',
        style: 'flex-shrink: 0;',
        attrs: { for: 'runtime-setting-auth_social_providersCsv' }
    }));
    allowListRow.appendChild(createDomElement('input', {
        className: 'admin-input',
        style: 'flex-grow: 1; width: auto;',
        attrs: {
            id: 'runtime-setting-auth_social_providersCsv',
            type: 'text',
            value: providersCsv,
            placeholder: 'empty = auto-detect (e.g. discord,google)',
            disabled: Boolean(runtimeConfigFetchError)
        }
    }));
    allowListRow.appendChild(createActionButton('Save', 'save-runtime-setting', {
        settingKey: 'auth.social.providersCsv',
        settingType: 'string'
    }, { className: 'btn btn-primary', disabled: Boolean(runtimeConfigFetchError) }));
    card.appendChild(allowListRow);

    const getSecretPresence = (key) => {
        const setting = runtimeConfigSettings.find((entry) => entry?.key === key);
        return setting?.hasValue === true;
    };
    const providerForms = createDomElement('div', {
        className: 'info-grid mt-075'
    });
    SOCIAL_PROVIDER_FORM_DEFINITIONS.forEach(({ id, label, clientIdValue }) => {
        const secretSet = getSecretPresence(`auth.social.${id}.clientSecret`);
        const form = createDomElement('div', {
            className: 'provider-form'
        });
        form.appendChild(createDomElement('div', { text: label, className: 'text-strong' }));
        form.appendChild(createDomElement('input', {
            className: 'admin-input',
            attrs: {
                id: `social-provider-client-id-${id}`,
                type: 'text',
                value: clientIdValue,
                placeholder: 'Client ID',
                autocomplete: 'off',
                disabled: Boolean(runtimeConfigFetchError)
            }
        }));
        form.appendChild(createDomElement('input', {
            className: 'admin-input',
            attrs: {
                id: `social-provider-client-secret-${id}`,
                type: 'password',
                placeholder: secretSet ? 'Client Secret: set (leave blank to keep)' : 'Client Secret: not set',
                autocomplete: 'new-password',
                disabled: Boolean(runtimeConfigFetchError)
            }
        }));
        if (id === 'microsoft') {
            form.appendChild(createDomElement('input', {
                className: 'admin-input',
                attrs: {
                    id: 'social-provider-tenant-id-microsoft',
                    type: 'text',
                    value: getSettingValue('auth.social.microsoft.tenantId', ''),
                    placeholder: 'Tenant ID (optional)',
                    autocomplete: 'off',
                    disabled: Boolean(runtimeConfigFetchError)
                }
            }));
        }
        const formActions = createDomElement('div', { className: 'row' });
        formActions.appendChild(createActionButton(`Save ${label}`, 'save-social-provider', {
            providerId: id
        }, { className: 'btn btn-primary', disabled: Boolean(runtimeConfigFetchError) }));
        if (secretSet) {
            formActions.appendChild(createActionButton('Clear Secret', 'clear-social-provider-secret', {
                providerId: id
            }, { className: 'btn btn-secondary', disabled: Boolean(runtimeConfigFetchError) }));
        }
        form.appendChild(formActions);
        providerForms.appendChild(form);
    });
    card.appendChild(providerForms);

    const note = createDomElement('div', { className: 'mt-075 muted text-small' });
    note.appendChild(document.createTextNode('Credential changes apply live; OAuth flows already in progress may need a retry. Secrets are write-only: the server only ever reports whether one is set.'));
    card.appendChild(note);
    return card;
}

async function saveSocialProvider(providerId) {
    if (state.adminRuntimeConfigUnavailable === true) {
        showError('Settings could not be read. Retry before saving.');
        return;
    }
    const label = providerId.charAt(0).toUpperCase() + providerId.slice(1);
    const clientIdInput = document.getElementById(`social-provider-client-id-${providerId}`);
    const secretInput = document.getElementById(`social-provider-client-secret-${providerId}`);
    if (!clientIdInput || !secretInput) {
        showError(`Missing form inputs for ${label}.`);
        return;
    }

    const updates = {
        [`auth.social.${providerId}.clientId`]: clientIdInput.value
    };
    const secretValue = secretInput.value.trim();
    if (secretValue.length > 0) {
        updates[`auth.social.${providerId}.clientSecret`] = secretValue;
    }
    if (providerId === 'microsoft') {
        const tenantInput = document.getElementById('social-provider-tenant-id-microsoft');
        updates['auth.social.microsoft.tenantId'] = tenantInput ? tenantInput.value : '';
    }

    await submitSocialProviderUpdates(label, updates);
}

async function clearSocialProviderSecret(providerId) {
    if (state.adminRuntimeConfigUnavailable === true) {
        showError('Settings could not be read. Retry before saving.');
        return;
    }
    const label = providerId.charAt(0).toUpperCase() + providerId.slice(1);
    await submitSocialProviderUpdates(label, {
        [`auth.social.${providerId}.clientSecret`]: null
    });
}

async function submitSocialProviderUpdates(label, updates) {
    try {
        const response = await fetch('/api/runtime-config', {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
            },
            credentials: 'include',
            body: JSON.stringify({ updates })
        });

        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
            const details = Array.isArray(payload.details)
                ? ' ' + payload.details.map((entry) => `${entry.key}: ${entry.message}`).join(', ')
                : '';
            throw new Error((payload.error || 'Failed to update provider configuration') + details);
        }

        const hotReloadCount = Array.isArray(payload.applySummary?.hotReload) ? payload.applySummary.hotReload.length : 0;
        showSuccess(`${label} provider configuration saved.${hotReloadCount > 0 ? ' Applied live.' : ''}`);
        await load();
    } catch (error) {
        console.error('Failed to update social provider configuration:', error);
        showError(`Failed to update ${label} provider configuration: ` + error.message);
    }
}

function renderBitrateCapManager(features = {}, runtimeConfigSettings = [], focusedWorkflowId = null) {
    const workflowBadge = renderWorkflowBadge('max-bitrate');
    const highlighted = state.adminPanelRefreshEnabled === true && focusedWorkflowId === 'max-bitrate';
    const featureEnabled = features['features.screenShareBitrateCap'] === true;
    const capValue = runtimeConfigSettings.find((setting) => setting?.key === 'media.screenShare.maxBitrateBps')?.value;
    const capBps = Number(capValue);
    const capKbps = Number.isFinite(capBps) && capBps > 0 ? Math.round(capBps / 1000) : null;

    const card = createDomElement('div', { className: highlighted ? 'card focused-card' : 'card' });
    const header = createDomElement('div', { className: 'row mb-075' });
    header.appendChild(createDomElement('h3', { text: 'Screen Share Bitrate Cap', style: 'margin: 0;' }));
    if (workflowBadge) {
        header.appendChild(workflowBadge);
    }
    card.appendChild(header);
    card.appendChild(createDomElement('p', {
        text: 'Apply a server-authoritative max bitrate to screen-share producers.',
        className: 'muted mb-075'
    }));
    const toggleRow = createDomElement('label', {
        className: 'toggle-row mb-075'
    });
    toggleRow.appendChild(createDomElement('div', {}, [
        createDomElement('div', { text: 'Bitrate Cap Feature', className: 'text-strong' }),
        createDomElement('div', { text: 'When enabled, producer bitrate is clamped server-side', className: 'muted text-small' })
    ]));
    toggleRow.appendChild(createSwitchControl(featureEnabled, {
        adminChange: 'toggle-feature',
        featureName: 'features.screenShareBitrateCap'
    }));
    card.appendChild(toggleRow);
    const infoGrid = createDomElement('div', {
        className: 'info-grid'
    });
    infoGrid.appendChild(createInfoTile('Runtime Key', createCodeNode('media.screenShare.maxBitrateBps')));
    const currentCapValue = createDomElement('div');
    currentCapValue.appendChild(createCodeNode(String(capBps || 'n/a')));
    if (capKbps) {
        currentCapValue.appendChild(createDomElement('span', {
            text: ` (${capKbps.toLocaleString()} kbps)`,
            className: 'muted'
        }));
    }
    infoGrid.appendChild(createInfoTile('Current Cap', currentCapValue));
    card.appendChild(infoGrid);
    return card;
}

function renderInactiveRuntimeSettingsCard(runtimeConfigSettings) {
    const inactiveSettings = runtimeConfigSettings.filter((setting) => setting.inactive !== null);
    if (inactiveSettings.length === 0) {
        return null;
    }
    const card = createCard('Saved settings not in effect', createDomElement('p', {
        text: 'These values were saved while server settings were locked, so the server is not using them. Apply a value to use it, or save a new one.'
    }));
    for (const setting of inactiveSettings) {
        const row = createDomElement('div', { dataset: { inactiveSettingKey: setting.key } });
        row.appendChild(createCodeNode(setting.key));
        row.appendChild(createDomElement('p', { text: setting.secret ? 'A secret value is saved' : JSON.stringify(setting.inactive.value) }));
        row.appendChild(createDomElement('p', { text: `In effect now: ${setting.secret ? 'Hidden' : JSON.stringify(setting.value)} (${setting.source})` }));
        const button = createActionButton('Apply', 'apply-inactive-runtime-setting', { settingKey: setting.key });
        if (setting.inactive.valid === false) {
            button.disabled = true;
            row.appendChild(createDomElement('p', { text: 'This saved value is no longer valid; save a new value.' }));
        }
        row.appendChild(button);
        card.appendChild(row);
    }
    return card;
}

function renderSettingsContent(features, runtimeConfigData = {}, workflowFocus = null, customEmojiData = {}, serverIconData = {}, socialLoginData = {}) {
    const featureDescriptions = {
        'require_invite_code': {
            title: 'Require Invite Code',
            description: 'New users must provide a valid invite code to register',
            icon: '🎫'
        },
        'features.customEmoji': {
            title: 'Custom Emoji',
            description: 'Enable server-managed custom emoji upload and rendering in chat.',
            icon: '😄'
        },
        'features.socialLogin': {
            title: 'Social Logins',
            description: 'Allow account sign-in using configured OAuth providers such as Discord and Google.',
            icon: '🔐'
        },
        'features.screenShareBitrateCap': {
            title: 'Screen Share Bitrate Cap',
            description: 'Enforce a server-authoritative max bitrate on screen-share producers.',
            icon: '📶'
        },
        'features.serverIcons': {
            title: 'Server Icons',
            description: 'Allow admins to upload a server icon shown to connected clients.',
            icon: '🖼️'
        },
    };

    const focusedWorkflowId = state.adminPanelRefreshEnabled === true
        ? normalizeWorkflowFocus(workflowFocus)
        : null;

    const mainFeatures = Object.entries(features)
        .sort(([a], [b]) => {
            const rankDelta = getWorkflowSortRank(classifyWorkflowKey(a, 'feature'), focusedWorkflowId)
                - getWorkflowSortRank(classifyWorkflowKey(b, 'feature'), focusedWorkflowId);
            if (rankDelta !== 0) {
                return rankDelta;
            }
            return a.localeCompare(b);
        });

    const featureCardEntries = mainFeatures
        .map(([featureName, isEnabled]) => [featureName, renderFeatureCard(featureName, isEnabled, featureDescriptions, focusedWorkflowId)]);

    const runtimeConfigSettings = Array.isArray(runtimeConfigData.settings) ? runtimeConfigData.settings : [];
    const sortedRuntimeSettings = [...runtimeConfigSettings].sort((a, b) => {
        const rankDelta = getWorkflowSortRank(classifyWorkflowKey(a.key, 'runtime'), focusedWorkflowId)
            - getWorkflowSortRank(classifyWorkflowKey(b.key, 'runtime'), focusedWorkflowId);
        if (rankDelta !== 0) {
            return rankDelta;
        }
        return String(a.key).localeCompare(String(b.key));
    });

    const adminManaged = Array.isArray(runtimeConfigData.envClassification?.adminManaged)
        ? runtimeConfigData.envClassification.adminManaged
        : [];
    const retainedInEnv = Array.isArray(runtimeConfigData.envClassification?.retainedInEnv)
        ? runtimeConfigData.envClassification.retainedInEnv
        : [];
    const envOnly = Array.isArray(runtimeConfigData.envClassification?.envOnly)
        ? runtimeConfigData.envClassification.envOnly
        : [];

    // auth.social.* keys are owned by the Social Login per-provider forms.
    const runtimeConfigCardEntries = sortedRuntimeSettings
        .filter((setting) => !setting.key.startsWith('auth.social.'))
        .map((setting) => [setting.key, renderRuntimeConfigCard(setting, focusedWorkflowId)]);

    if (runtimeConfigData.selfHostTls) runtimeConfigCardEntries.push(['server.tls.certPath', renderSelfHostTlsCard(runtimeConfigData.selfHostTls)]);

    const workflowSummaryCard = renderWorkflowSummaryCard(mainFeatures, sortedRuntimeSettings, focusedWorkflowId);
    const socialLoginManager = renderSocialLoginManager(features, socialLoginData, sortedRuntimeSettings, focusedWorkflowId, runtimeConfigData.fetchError);
    const bitrateCapManager = renderBitrateCapManager(features, sortedRuntimeSettings, focusedWorkflowId);
    const runtimeConfigOverviewCard = renderRuntimeConfigOverviewCard(
        runtimeConfigData,
        sortedRuntimeSettings,
        adminManaged,
        retainedInEnv,
        envOnly
    );
    const envClassificationCard = renderEnvClassificationCard(runtimeConfigData);

    function buildRuntimeGroupCard(cards) {
        const groupCard = createCard('Runtime Configuration', [
            createDomElement('p', {
                className: 'muted mb-075'
            }, [
                document.createTextNode('Mutable server settings are persisted centrally and classified by apply behavior. Use these controls for values that can be managed without editing '),
                createCodeNode('.env'),
                document.createTextNode('.')
            ])
        ]);
        if (runtimeConfigData.fetchError) {
            groupCard.appendChild(createDomElement('div', {
                text: runtimeConfigData.fetchError,
                className: 'text-error mb-075'
            }));
        }
        cards.forEach((card) => groupCard.appendChild(card));
        return groupCard;
    }

    const serverIconManager = renderServerIconManager(serverIconData, focusedWorkflowId);
    const customEmojiManager = renderCustomEmojiManager(customEmojiData, focusedWorkflowId);

    revokeCustomEmojiPreviews();
    revokeServerIconPreviews();
    const settingsContentElement = document.getElementById('settingsContent');

    // Distribute every card into its tab.
    const tabContents = new Map(SETTINGS_TABS.map((tab) => [tab.id, []]));

    tabContents.get('registration').push(createCard('Registration & Access Control', createDomElement('p', {
        text: 'Configure how new users register and gain access to the system. Changes take effect immediately.',
        className: 'muted'
    })));
    tabContents.get('social-login').push(socialLoginManager);
    tabContents.get('media').push(bitrateCapManager);
    tabContents.get('emoji').push(customEmojiManager);
    tabContents.get('uploads').push(serverIconManager);

    featureCardEntries.forEach(([featureName, card]) => {
        const tabId = resolveFeatureFlagTab(featureName);
        if (tabId) {
            tabContents.get(tabId).push(card);
        }
    });

    const runtimeCardsByTab = new Map();
    runtimeConfigCardEntries.forEach(([key, card]) => {
        const tabId = resolveRuntimeKeyTab(key);
        if (!runtimeCardsByTab.has(tabId)) {
            runtimeCardsByTab.set(tabId, []);
        }
        runtimeCardsByTab.get(tabId).push(card);
    });
    runtimeCardsByTab.forEach((cards, tabId) => {
        tabContents.get(tabId).push(buildRuntimeGroupCard(cards));
    });

    const updates = createDomElement('div');
    tabContents.get('server').push(updates, runtimeConfigOverviewCard, envClassificationCard);
    void loadServerUpdates(updates);

    // Pick the active tab: explicit workflow focus wins, then the saved choice.
    const workflowTab = focusedWorkflowId ? WORKFLOW_TAB_MAP[focusedWorkflowId] : null;
    if (workflowTab) {
        activeSettingsTab = workflowTab;
    }
    if (!tabContents.get(activeSettingsTab)?.length) {
        activeSettingsTab = SETTINGS_TABS.find((tab) => tabContents.get(tab.id).length > 0)?.id || 'registration';
    }

    const tabBar = createDomElement('div', { className: 'settings-tabs' });
    const panels = [];
    SETTINGS_TABS.forEach((tab) => {
        const cards = tabContents.get(tab.id);
        if (cards.length === 0) {
            return;
        }
        tabBar.appendChild(createActionButton(tab.label, 'select-settings-tab', { tabId: tab.id }, {
            className: tab.id === activeSettingsTab ? 'settings-tab-btn active' : 'settings-tab-btn'
        }));
        panels.push(createDomElement('div', {
            attrs: {
                hidden: tab.id !== activeSettingsTab
            },
            dataset: { settingsTabPanel: tab.id }
        }, cards));
    });

    const content = [];
    if (workflowSummaryCard) {
        content.push(workflowSummaryCard);
    }
    const inactiveCard = renderInactiveRuntimeSettingsCard(runtimeConfigSettings);
    if (inactiveCard) {
        content.push(inactiveCard);
    }
    content.push(tabBar, ...panels);
    const notesCard = createDomElement('div', {
        className: 'card warning-box'
    });
    const notesLayout = createDomElement('div', { style: 'display: flex; gap: 0.5rem; align-items: start;' });
    notesLayout.appendChild(createDomElement('span', { text: '⚠️', className: 'text-warning' }));
    const notesBody = createDomElement('div');
    notesBody.appendChild(createDomElement('h4', {
        text: 'Important Notes',
        className: 'mb-050'
    }));
    const notesList = createDomElement('ul', {
        style: 'padding-left: 1.5rem;'
    });
    [
        'Email verification requires a configured mail server',
        'Manual approval creates a queue of pending users that must be reviewed',
        'Invite codes must be created and distributed to new users',
        'Features can be combined (e.g., require both email verification AND invite code)'
    ].forEach((note) => {
        notesList.appendChild(createDomElement('li', { text: note }));
    });
    notesBody.appendChild(notesList);
    notesLayout.appendChild(notesBody);
    notesCard.appendChild(notesLayout);
    panels.find((panel) => panel.dataset.settingsTabPanel === 'registration').appendChild(notesCard);
    replaceDomChildren(settingsContentElement, content);
    Promise.allSettled([
        hydrateCustomEmojiPreviews(settingsContentElement),
        hydrateServerIconPreviews(settingsContentElement)
    ]).then((results) => {
        if (results[0]?.status === 'rejected') {
            console.warn('Failed to hydrate custom emoji previews:', results[0].reason);
        }
        if (results[1]?.status === 'rejected') {
            console.warn('Failed to hydrate server icon preview:', results[1].reason);
        }
    });
}

async function saveRuntimeSetting(settingKey, settingType) {
    if (settingKey === 'auth.social.providersCsv' && state.adminRuntimeConfigUnavailable === true) {
        showError('Settings could not be read. Retry before saving.');
        return;
    }
    try {
        const value = getRuntimeSettingInputValue(settingKey, settingType);
        const response = await fetch('/api/runtime-config', {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
            },
            credentials: 'include',
            body: JSON.stringify({
                updates: {
                    [settingKey]: value
                }
            })
        });

        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
            const details = Array.isArray(payload.details)
                ? ' ' + payload.details.map((entry) => `${entry.key}: ${entry.message}`).join(', ')
                : '';
            throw new Error((payload.error || 'Failed to update runtime setting') + details);
        }

        const applySummary = payload.applySummary || {};
        const restartCount = Array.isArray(applySummary.restartRequired) ? applySummary.restartRequired.length : 0;
        const reconnectCount = Array.isArray(applySummary.reconnectRequired) ? applySummary.reconnectRequired.length : 0;
        const extraNote = restartCount > 0
            ? ' Server restart required.'
            : (reconnectCount > 0 ? ' Reconnect clients to apply fully.' : '');
        showSuccess(`Runtime setting "${settingKey}" saved.${extraNote}`);
        await load();
    } catch (error) {
        console.error('Failed to update runtime setting:', error);
        showError('Failed to update runtime setting: ' + error.message);
    }
}

async function applyInactiveRuntimeSetting(settingKey) {
    try {
        const response = await fetch('/api/runtime-config/apply', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            credentials: 'include',
            body: JSON.stringify({ keys: [settingKey] })
        });

        const payload = await response.json();
        if (response.status === 409 && payload.code === 'RUNTIME_CONFIG_APPLY_REFUSED') {
            const messages = {
                'not-inactive': 'This setting has no saved value waiting to apply. Settings reloaded.',
                'invalid-saved-value': 'This saved value is no longer valid; save a new value.',
                'changed-concurrently': 'This setting changed while you were applying it. Settings reloaded.'
            };
            if (!Object.hasOwn(messages, payload.reason)) {
                throw new Error(`Unknown Apply refusal: ${payload.reason}`);
            }
            showError(messages[payload.reason]);
            await load();
            return;
        }
        if (!response.ok) {
            const details = Array.isArray(payload.details)
                ? ' ' + payload.details.map((entry) => `${entry.key}: ${entry.message}`).join(', ')
                : '';
            throw new Error((payload.error || 'Failed to update runtime setting') + details);
        }

        const applySummary = payload.applySummary;
        const restartCount = Array.isArray(applySummary.restartRequired) ? applySummary.restartRequired.length : 0;
        const reconnectCount = Array.isArray(applySummary.reconnectRequired) ? applySummary.reconnectRequired.length : 0;
        const extraNote = restartCount > 0
            ? ' Server restart required.'
            : (reconnectCount > 0 ? ' Reconnect clients to apply fully.' : '');
        showSuccess(`Runtime setting "${settingKey}" saved.${extraNote}`);
        await load();
    } catch (error) {
        console.error('Failed to update runtime setting:', error);
        showError('Failed to update runtime setting: ' + error.message);
    }
}

async function uploadServerIconAsset() {
    const fileInput = document.getElementById('serverIconFile');
    const file = fileInput?.files?.[0] || null;
    if (!file) {
        showError('Select an icon image file to upload.');
        return;
    }

    const formData = new FormData();
    formData.append('icon', file);

    try {
        const response = await fetch('/api/server/icon', {
            method: 'POST',
            credentials: 'include',
            headers: buildAdminAuthHeaders(),
            body: formData
        });

        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
            throw new Error(payload.error || 'Failed to upload server icon');
        }

        if (fileInput) {
            fileInput.value = '';
        }
        showSuccess('Server icon uploaded successfully.');
        await load();
    } catch (error) {
        console.error('Failed to upload server icon:', error);
        showError('Failed to upload server icon: ' + error.message);
    }
}

async function deleteServerIconAsset() {
    if (!window.confirm('Remove the current server icon?')) {
        return;
    }

    try {
        const response = await fetch('/api/server/icon', {
            method: 'DELETE',
            credentials: 'include',
            headers: buildAdminAuthHeaders('application/json')
        });
        if (!response.ok) {
            const payload = await response.json().catch(() => ({}));
            throw new Error(payload.error || 'Failed to remove server icon');
        }
        showSuccess('Server icon removed successfully.');
        await load();
    } catch (error) {
        console.error('Failed to remove server icon:', error);
        showError('Failed to remove server icon: ' + error.message);
    }
}

async function uploadCustomEmojiAsset() {
    const shortcodeInput = document.getElementById('customEmojiShortcode');
    const fileInput = document.getElementById('customEmojiFile');
    const rawShortcode = String(shortcodeInput?.value || '').trim();
    const shortcode = rawShortcode.replace(/^:/, '').replace(/:$/, '').toLowerCase();
    const file = fileInput?.files?.[0] || null;

    if (!shortcode) {
        showError('Shortcode is required.');
        return;
    }
    if (!CUSTOM_EMOJI_SHORTCODE_REGEX.test(shortcode)) {
        showError('Shortcode must be 2-32 characters using lowercase letters, numbers, or underscore.');
        return;
    }
    if (!file) {
        showError('Select an emoji image file to upload.');
        return;
    }

    const formData = new FormData();
    formData.append('shortcode', shortcode);
    formData.append('emoji', file);

    try {
        const response = await fetch('/api/custom-emojis', {
            method: 'POST',
            credentials: 'include',
            headers: buildAdminAuthHeaders(),
            body: formData
        });

        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
            throw new Error(payload.error || 'Failed to upload custom emoji');
        }

        showSuccess(`Custom emoji :${payload?.emoji?.shortcode || shortcode}: uploaded successfully.`);
        if (shortcodeInput) shortcodeInput.value = '';
        if (fileInput) fileInput.value = '';
        await load();
    } catch (error) {
        console.error('Failed to upload custom emoji:', error);
        showError('Failed to upload custom emoji: ' + error.message);
    }
}

async function restoreCustomEmojiAsset(emojiId) {
    try {
        const response = await fetch(`/api/custom-emojis/${Number(emojiId)}/restore`, {
            method: 'POST', credentials: 'include', headers: buildAdminAuthHeaders('application/json')
        });
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error);
        showSuccess('Custom emoji restored.');
        await load();
    } catch (error) {
        console.error('Failed to restore custom emoji:', error);
        showError('Failed to restore custom emoji: ' + error.message);
    }
}

async function deleteCustomEmojiAsset(emojiId) {
    const numericId = Number(emojiId);
    if (!Number.isInteger(numericId) || numericId <= 0) {
        showError('Invalid custom emoji ID.');
        return;
    }

    if (!window.confirm('Remove this emoji from pickers? Old messages keep showing this emoji. Its name stays reserved.')) {
        return;
    }

    try {
        const response = await fetch(`/api/custom-emojis/${numericId}`, {
            method: 'DELETE',
            credentials: 'include',
            headers: buildAdminAuthHeaders('application/json')
        });

        if (!response.ok && response.status !== 204) {
            const payload = await response.json().catch(() => ({}));
            throw new Error(payload.error || 'Failed to delete custom emoji');
        }

        showSuccess('Custom emoji deleted successfully.');
        await load();
    } catch (error) {
        console.error('Failed to delete custom emoji:', error);
        showError('Failed to delete custom emoji: ' + error.message);
    }
}

async function toggleFeature(featureName, enabled, toggleElement = null) {
    try {
        const response = await fetch(`/api/features/${featureName}`, {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
            },
            credentials: 'include',
            body: JSON.stringify({ enabled })
        });

        if (!response.ok) {
            throw new Error(await parseAdminErrorResponse(response, 'Failed to update feature'));
        }

        showSuccess(`Feature "${featureName.replace(/_/g, ' ')}" ${enabled ? 'enabled' : 'disabled'} successfully`);

        // Update the status text
        const statusSpan = toggleElement
            ? toggleElement.closest('.card')?.querySelector('span[style*="font-weight: 500"]')
            : null;
        if (statusSpan) {
            statusSpan.textContent = enabled ? 'Enabled' : 'Disabled';
            statusSpan.classList.remove('text-success', 'muted');
            statusSpan.classList.add(enabled ? 'text-success' : 'muted');
        }

        if (featureName === 'features.adminPanelRefresh') {
            applyAdminPanelRefreshState(enabled === true);
        }

        // All current feature toggles are rendered in settings; refresh so dependent
        // controls (upload buttons, status cards) update immediately.
        if (state.currentSection === 'settings') {
            await load();
        }

    } catch (error) {
        console.error('Failed to toggle feature:', error);
        showError('Failed to update feature: ' + error.message);
        // Revert the checkbox
        if (toggleElement) {
            toggleElement.checked = !enabled;
        }
    }
}

export const actions = {
    click: {
        'save-self-host-tls-custom': () => { saveSelfHostTls('custom'); },
        'save-self-host-tls-managed': () => { saveSelfHostTls('managed'); },
        'reload-settings': () => { load(); },
        'apply-inactive-runtime-setting': (el) => { applyInactiveRuntimeSetting(el.dataset.settingKey); },
        'select-settings-tab': (el) => {
            selectSettingsTab(el.dataset.tabId);
        },
        'save-runtime-setting': (el) => {
            saveRuntimeSetting(el.dataset.settingKey, el.dataset.settingType);
        },
        'save-social-provider': (el) => {
            saveSocialProvider(el.dataset.providerId);
        },
        'clear-social-provider-secret': (el) => {
            clearSocialProviderSecret(el.dataset.providerId);
        },
        'restore-custom-emoji-asset': (el) => {
            restoreCustomEmojiAsset(el.dataset.emojiId);
        },
        'delete-custom-emoji-asset': (el) => {
            deleteCustomEmojiAsset(el.dataset.emojiId);
        },
        'upload-custom-emoji-asset': () => {
            uploadCustomEmojiAsset();
        },
        'upload-server-icon-asset': () => {
            uploadServerIconAsset();
        },
        'delete-server-icon-asset': () => {
            deleteServerIconAsset();
        }
    },
    change: {
        'toggle-feature': (el) => {
            toggleFeature(el.dataset.featureName, el.checked, el);
        }
    }
};
