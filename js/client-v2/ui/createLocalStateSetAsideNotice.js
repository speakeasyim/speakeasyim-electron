const sources = ['settings', 'encrypted-records'];

export function createLocalStateSetAsideNotice({ documentObject, electronBridge }) {
    if (typeof documentObject?.createElement !== 'function'
        || typeof electronBridge?.getAllPreferences !== 'function'
        || typeof electronBridge?.setPreference !== 'function') throw new Error('Local state notice dependencies are required');
    const counts = { settings: 0, 'encrypted-records': 0 };
    let acknowledged = { ...counts };
    let disposed = false;
    let ready = false;
    let writing = null;
    const element = documentObject.createElement('div');
    element.id = 'localStateSetAsideNotice';
    element.className = 'e2ee-identity-banner';
    element.setAttribute('role', 'status');
    element.hidden = true;
    const message = documentObject.createElement('span');
    const dismiss = documentObject.createElement('button');
    dismiss.type = 'button';
    dismiss.textContent = 'Dismiss';
    element.append(message, dismiss);
    documentObject.body.prepend(element);
    function render() {
        if (disposed || !ready) return;
        element.hidden = !sources.some(source => counts[source] > acknowledged[source]);
        const parts = [];
        if (counts.settings) parts.push(`${counts.settings} saved setting${counts.settings === 1 ? '' : 's'}`);
        if (counts['encrypted-records']) parts.push(`${counts['encrypted-records']} encrypted record${counts['encrypted-records'] === 1 ? '' : 's'}`);
        message.textContent = `Speakeasy set aside ${parts.join(' and ')} it could not read. The originals are kept on this device.${counts.settings ? ' Review your settings and add any missing servers again.' : ''}`;
    }
    function showFailure(error) {
        if (disposed) return;
        element.hidden = false;
        message.textContent = `Could not save or read the local data notice: ${error.message}`;
    }
    const loading = electronBridge.getAllPreferences().then(preferences => {
        if (disposed) return;
        const saved = preferences.localStateSetAsideAcknowledged;
        if (saved !== undefined) {
            if (!saved || Object.keys(saved).sort().join(',') !== [...sources].sort().join(',')
                || !Object.values(saved).every(count => Number.isSafeInteger(count) && count >= 0)) {
                throw new Error('Saved local data notice counts are invalid');
            }
            acknowledged = { ...saved };
        }
        ready = true;
        render();
    }).catch(showFailure);
    const onDismiss = () => {
        if (!ready || disposed || writing) return;
        const snapshot = { ...counts };
        dismiss.disabled = true;
        writing = electronBridge.setPreference('localStateSetAsideAcknowledged', snapshot).then(result => {
            if (result !== true) throw new Error('Notice acknowledgement was not saved');
            acknowledged = snapshot;
            render();
        }).catch(showFailure).finally(() => { writing = null; dismiss.disabled = false; });
    };
    dismiss.addEventListener('click', onDismiss);
    return Object.freeze({
        publish(source, count) {
            if (!sources.includes(source) || !Number.isSafeInteger(count) || count < 0) throw new Error('Local state notice source or count is invalid');
            if (disposed) return;
            counts[source] = count;
            render();
        },
        async dispose() {
            disposed = true;
            dismiss.removeEventListener('click', onDismiss);
            element.remove();
            await loading;
            if (writing) await writing;
        }
    });
}
