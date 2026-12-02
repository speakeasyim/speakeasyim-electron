import { loadServerUpdates } from './serverUpdates.js';

export async function load() {
    try {
        const response = await fetch('/api/admin/summary', { credentials: 'include' });
        if (response.ok) {
            const summary = await response.json();
            document.getElementById('totalUsers').textContent = String(summary.users?.total ?? 0);
            document.getElementById('pendingUsers').textContent = String(summary.users?.pending ?? 0);
            document.getElementById('totalRooms').textContent = String(summary.rooms?.total ?? 0);
            document.getElementById('activeInvites').textContent = String(summary.invites?.active ?? 0);
            const updates = document.getElementById('dashboardServerUpdates');
            if (updates) await loadServerUpdates(updates);
            const pruning = summary.migrationSnapshotPruning;
            const backupStatus = document.getElementById('migrationSnapshotPruning');
            backupStatus.hidden = pruning.status !== 'incomplete';
            backupStatus.textContent = pruning.status === 'incomplete'
                ? `The upgrade completed, but some backup files could not be cleaned up. Retained files will be retried after the next successful upgrade. ${pruning.failures.map(failure => `${failure.file} (${failure.code}: ${failure.error})`).join('; ')}`
                : '';
        }
    } catch (error) {
        console.error('Failed to load dashboard:', error);
    }
}

export const actions = {};
