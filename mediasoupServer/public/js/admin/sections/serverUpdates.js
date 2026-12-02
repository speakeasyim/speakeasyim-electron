import { buildAdminAuthHeaders } from '../core/api.js';
import { createCard, createDomElement, replaceDomChildren } from '../core/dom.js';

const labels = {
    'pending': 'Waiting for the first check',
    'update-available': 'Update available',
    'up-to-date': 'Up to date',
    'unreachable': 'Check failed',
    'check-failed': 'Check failed',
    'malformed-metadata': 'Invalid release information',
    'untrusted-metadata': 'Untrusted release information',
    'unsupported-package-kind': 'No update package for this installation',
    'disabled': 'Update checks are disabled'
};
const packages = {
    'windows-installer': 'Windows Installer', 'linux-deb': 'Linux Debian (.deb)', 'linux-tarball': 'Linux tarball',
    'linux-snap': 'Linux Snap', 'docker-image': 'Docker image', 'docker-bundle': 'Docker bundle'
};

export async function loadServerUpdates(container) {
    async function request(action) {
        const response = await fetch('/api/admin/server-updates/' + action, {
            credentials: 'include', method: action === 'status' ? 'GET' : 'POST', headers: buildAdminAuthHeaders('application/json')
        });
        if (response.status === 401 || response.status === 403) {
            replaceDomChildren(container);
            return;
        }
        if (!response.ok) {
            const detail = await response.json().catch(() => ({}));
            if (action === 'stage') {
                await request('status');
                container.appendChild(createDomElement('p', { text: detail.error ?? 'Could not stage the update. Try again.', className: 'text-error' }));
                return;
            }
            throw new Error(detail.error ?? 'Update details are unavailable. Reload to retry.');
        }
        const data = await response.json();
        const card = createCard('Server Updates', [], { className: 'server-updates' });
        const add = (tag, text, className) => card.appendChild(createDomElement(tag, { text, className }));
        const status = labels[data.status];
        if (!status) throw new Error('The server returned an unknown update status.');
        const badges = { 'up-to-date': 'badge-success', 'update-available': 'badge-info', 'untrusted-metadata': 'badge-danger',
            'malformed-metadata': 'badge-danger', 'unreachable': 'badge-warning', 'check-failed': 'badge-warning' };
        add('strong', status, 'badge ' + (badges[data.status] ?? 'badge-neutral')).setAttribute('role', 'status');
        add('p', `${packages[data.packageKind] ?? 'Unpackaged server'} · ${data.currentVersion ?? 'Version unavailable'}`);
        if (data.lastChecked) add('p', 'Last checked ' + new Date(data.lastChecked).toLocaleString(), 'muted');
        if (data.message) add('p', data.message, 'text-warning');
        function button(label, fn) {
            const element = add('button', label, 'btn');
            element.type = 'button';
            element.addEventListener('click', async () => {
                element.disabled = true;
                try { await fn(); }
                catch (error) { add('p', error.message, 'text-error'); }
                finally { element.disabled = false; }
            });
        }
        if (data.canManage === true) button('Check for Updates', () => request('check'));
        if (data.status === 'update-available') {
            add('h4', 'Version ' + data.latestVersion);
            const url = new URL(data.releaseNotesUrl);
            if (url.protocol === 'https:') card.appendChild(createDomElement('a', { text: 'Release notes', attrs: { href: url.href, target: '_blank', rel: 'noopener noreferrer' } }));
            add('p', 'SHA-256 ' + data.sha256);
            if (data.canManage === true && data.canStage && !data.staged) button('Download & Verify Update', () => request('stage'));
            if (data.staged) add('p', 'Package downloaded and verified.');
            add('p', data.packageKind === 'windows-installer' ? 'Run in PowerShell as Administrator.' : 'Run on the server host.');
            if (data.instructions) add('p', data.instructions);
            add('pre', data.command);
            button('Copy command', () => navigator.clipboard.writeText(data.command));
        }
        replaceDomChildren(container, card);
        if (data.status === 'pending') {
            setTimeout(() => {
                if (card.isConnected) void loadServerUpdates(container);
            }, 2000);
        }
    }
    try { await request('status'); }
    catch (error) { replaceDomChildren(container, createCard('Server Updates', createDomElement('p', { text: error.message, className: 'text-error' }))); }
}
