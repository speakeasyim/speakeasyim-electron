const SECRET_SERVICE_BUS_NAME = 'org.freedesktop.secrets';

function isKdeSession(env) {
    if (String(env.XDG_CURRENT_DESKTOP ?? '').split(':').some((token) => token.toLowerCase() === 'kde')) return true;
    if (/kde|plasma/.test(String(env.DESKTOP_SESSION ?? '').toLowerCase())) return true;
    return env.KDE_FULL_SESSION === 'true';
}

function detectSecretService({ execFileSync }) {
    try {
        for (const method of ['ListNames', 'ListActivatableNames']) {
            const output = execFileSync('dbus-send', [
                '--session', '--dest=org.freedesktop.DBus', '--type=method_call', '--print-reply',
                '/org/freedesktop/DBus', `org.freedesktop.DBus.${method}`
            ], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'pipe'] });
            if (output.includes(`"${SECRET_SERVICE_BUS_NAME}"`)) return { status: 'available', via: method };
        }
        return { status: 'absent', reason: 'not-on-session-bus' };
    } catch (error) {
        return { status: 'undetectable', reason: error.code === 'ENOENT' ? 'dbus-send-missing' : error.message };
    }
}

function resolveLinuxPasswordStore({ env, hasPasswordStoreSwitch, execFileSync }) {
    if (hasPasswordStoreSwitch) return { action: 'keep', reason: 'explicit-switch' };
    if (isKdeSession(env)) return { action: 'keep', reason: 'kde-session' };
    const detection = detectSecretService({ execFileSync });
    return detection.status === 'available'
        ? { action: 'select', passwordStore: 'gnome-libsecret', detection }
        : { action: 'keep', reason: `secret-service-${detection.status}`, detection };
}

module.exports = { isKdeSession, detectSecretService, resolveLinuxPasswordStore };
