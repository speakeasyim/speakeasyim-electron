'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const DEFAULT_PORTAL_APP_ID = 'im.speakeasy.client';

const PYTHON_PORTAL_HELPER = String.raw`
import json
import os
import random
import string
import sys
import time

import gi
gi.require_version('Gio', '2.0')
from gi.repository import Gio, GLib

BUS_NAME = 'org.freedesktop.portal.Desktop'
OBJECT_PATH = '/org/freedesktop/portal/desktop'
SCREENCAST_IFACE = 'org.freedesktop.portal.ScreenCast'
REQUEST_IFACE = 'org.freedesktop.portal.Request'
HOST_REGISTRY_IFACE = 'org.freedesktop.host.portal.Registry'

def progress(label):
    sys.stderr.write(label + '\\n')
    sys.stderr.flush()

def fail(message):
    sys.stdout.write(json.dumps({'type': 'error', 'message': str(message)}) + '\n')
    sys.stdout.flush()
    sys.exit(1)

def token(prefix):
    suffix = ''.join(random.choice(string.ascii_letters + string.digits) for _ in range(12))
    return prefix + suffix

def variant_dict(entries):
    return {key: GLib.Variant(signature, value) for key, (signature, value) in entries.items()}

def unpack_variant(value):
    if isinstance(value, GLib.Variant):
        return value.unpack()
    return value

def normalize_results(results):
    return {key: unpack_variant(value) for key, value in results.items()}

def register_host_app(bus, app_id):
    app_id = str(app_id or '').strip()
    if not app_id:
        progress('RegisterHostApp skipped')
        return False
    try:
        bus.call_sync(
            BUS_NAME,
            OBJECT_PATH,
            HOST_REGISTRY_IFACE,
            'Register',
            GLib.Variant('(sa{sv})', (app_id, {})),
            None,
            Gio.DBusCallFlags.NONE,
            -1,
            None
        )
        progress('RegisterHostApp ready ' + app_id)
        return True
    except Exception as error:
        fail('RegisterHostApp failed for ' + app_id + ': ' + str(error))

def require_screencast_portal(bus):
    try:
        xml = bus.call_sync(
            BUS_NAME,
            OBJECT_PATH,
            'org.freedesktop.DBus.Introspectable',
            'Introspect',
            None,
            GLib.VariantType.new('(s)'),
            Gio.DBusCallFlags.NONE,
            -1,
            None
        ).unpack()[0]
    except Exception as error:
        fail('ScreenCast portal introspection failed: ' + str(error))

    if SCREENCAST_IFACE in str(xml):
        return

    fail(
        'Wayland ScreenCast portal is unavailable on org.freedesktop.portal.Desktop. '
        'The active portal backend is missing or stale and does not expose ' + SCREENCAST_IFACE + '. '
        'Wayland screen sharing requires a desktop portal backend with ScreenCast support '
        '(for example xdg-desktop-portal-gnome on GNOME). Log out and back in, or restart the user '
        'xdg-desktop-portal services after the Wayland session environment is active.'
    )

def subscribe_request_responses(bus):
    state = {'responses': [], 'matched': None, 'handle': None, 'loop': None}

    def on_response(_connection, _sender_name, object_path, _interface_name, _signal_name, parameters):
        response, results = parameters.unpack()
        item = {
            'object_path': object_path,
            'response': response,
            'results': normalize_results(results)
        }
        if state.get('handle') == object_path:
            state['matched'] = item
            active_loop = state.get('loop')
            if active_loop is not None:
                active_loop.quit()
            return
        state['responses'].append(item)

    subscription_id = bus.signal_subscribe(
        BUS_NAME,
        REQUEST_IFACE,
        'Response',
        None,
        None,
        Gio.DBusSignalFlags.NONE,
        on_response
    )
    return subscription_id, state

def pop_response_for_handle(state, handle):
    for index, item in enumerate(state['responses']):
        if item.get('object_path') == handle:
            return state['responses'].pop(index)
    return None

def wait_response(bus, subscription_id, state, handle, label, timeout_sec):
    state['handle'] = handle
    response_item = pop_response_for_handle(state, handle)

    if response_item is None:
        loop = GLib.MainLoop()
        state['loop'] = loop
        timed_out = {'value': False}

        def on_timeout():
            if state.get('matched') is None:
                timed_out['value'] = True
                state['matched'] = {
                    'object_path': handle,
                    'response': 2,
                    'results': {'error': label + ' timed out'}
                }
                loop.quit()
            return GLib.SOURCE_REMOVE

        timeout_id = GLib.timeout_add_seconds(max(1, int(timeout_sec)), on_timeout)
        loop.run()
        if not timed_out['value']:
            GLib.source_remove(timeout_id)
        response_item = state.get('matched') or pop_response_for_handle(state, handle)
        state['loop'] = None

    bus.signal_unsubscribe(subscription_id)

    if response_item is None:
        fail(label + ' failed: no portal Response received for ' + str(handle))

    if response_item.get('response') != 0:
        results = response_item.get('results')
        details = results.get('error') if isinstance(results, dict) else None
        fail(label + ' failed' + (': ' + str(details) if details else ''))

    return response_item.get('results')

def call_request(bus, method, parameters, reply_type, label, timeout_sec):
    subscription_id, state = subscribe_request_responses(bus)
    handle = call(bus, method, parameters, reply_type)[0]
    progress(label + ' handle ' + str(handle))
    return handle, wait_response(bus, subscription_id, state, handle, label, timeout_sec)

def call(bus, method, parameters, reply_type):
    try:
        return bus.call_sync(
            BUS_NAME,
            OBJECT_PATH,
            SCREENCAST_IFACE,
            method,
            parameters,
            GLib.VariantType.new(reply_type),
            Gio.DBusCallFlags.NONE,
            -1,
            None
        ).unpack()
    except Exception as error:
        fail(method + ' D-Bus call failed: ' + str(error))

def main():
    request = json.loads(sys.stdin.readline())
    kind = str(request.get('kind') or '').lower()
    source_type = 1 if kind == 'monitor' else 2 if kind == 'window' else 0
    if source_type == 0:
        fail('unsupported portal source kind: ' + kind)
    restore_token = str(request.get('restoreToken') or '').strip()
    app_id = str(request.get('appId') or '').strip()
    timeout_ms = int(request.get('timeoutMs') or 120000)
    timeout_sec = max(1, int((timeout_ms + 999) / 1000))

    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    require_screencast_portal(bus)
    registered_host_app = register_host_app(bus, app_id)

    progress('CreateSession request')
    create_handle, create_results = call_request(
        bus,
        'CreateSession',
        GLib.Variant('(a{sv})', (variant_dict({
            'handle_token': ('s', token('create_')),
            'session_handle_token': ('s', token('session_'))
        }),)),
        '(o)',
        'CreateSession',
        timeout_sec
    )
    session_handle = create_results.get('session_handle')
    if not session_handle:
        fail('CreateSession did not return session_handle')
    progress('CreateSession ready')

    select_entries = {
        'handle_token': ('s', token('select_')),
        'types': ('u', source_type),
        'multiple': ('b', False),
        'cursor_mode': ('u', 2),
        'persist_mode': ('u', 2)
    }
    if restore_token:
        select_entries['restore_token'] = ('s', restore_token)

    select_options = variant_dict(select_entries)
    progress('SelectSources request')
    select_handle, _select_results = call_request(
        bus,
        'SelectSources',
        GLib.Variant('(oa{sv})', (session_handle, select_options)),
        '(o)',
        'SelectSources',
        timeout_sec
    )
    progress('SelectSources ready')

    progress('Start request')
    start_handle, start_results = call_request(
        bus,
        'Start',
        GLib.Variant('(osa{sv})', (session_handle, '', variant_dict({'handle_token': ('s', token('start_'))}))),
        '(o)',
        'Start',
        timeout_sec
    )
    streams = start_results.get('streams')
    if not streams:
        fail('Start did not return any PipeWire streams')
    progress('Start ready')
    next_restore_token = str(start_results.get('restore_token') or '').strip()

    node_id, stream_properties = streams[0]
    stream_properties = {key: unpack_variant(value) for key, value in stream_properties.items()}
    actual_source_type = int(stream_properties.get('source_type') or source_type)
    size = stream_properties.get('size') or [0, 0]
    if isinstance(size, tuple):
        size = list(size)
    label = str(stream_properties.get('id') or stream_properties.get('mapping_id') or kind)
    pipewire_serial = stream_properties.get('pipewire-serial')

    progress('OpenPipeWireRemote request')
    fd_result, fd_list = bus.call_with_unix_fd_list_sync(
        BUS_NAME,
        OBJECT_PATH,
        SCREENCAST_IFACE,
        'OpenPipeWireRemote',
        GLib.Variant('(oa{sv})', (session_handle, {})),
        GLib.VariantType.new('(h)'),
        Gio.DBusCallFlags.NONE,
        -1,
        None,
        None
    )
    fd_index = fd_result.unpack()[0]
    pipewire_fd = fd_list.get(fd_index)
    progress('OpenPipeWireRemote ready')

    sys.stdout.write(json.dumps({
        'type': 'ready',
        'pid': os.getpid(),
        'pipeWireFd': int(pipewire_fd),
        'pipeWireNodeId': int(node_id),
        'sourceType': actual_source_type,
        'restoreToken': next_restore_token,
        'restoreTokenUsed': bool(restore_token),
        'registeredHostApp': registered_host_app,
        'hostAppId': app_id,
        'streamSize': {
            'width': int(size[0]) if len(size) > 0 else 0,
            'height': int(size[1]) if len(size) > 1 else 0
        },
        'label': label,
        'streamId': str(stream_properties.get('id') or ''),
        'mappingId': str(stream_properties.get('mapping_id') or ''),
        'pipeWireSerial': int(pipewire_serial) if pipewire_serial is not None else 0,
        'sessionHandle': str(session_handle)
    }) + '\n')
    sys.stdout.flush()

    for line in sys.stdin:
        if line.strip() == 'stop':
            break
        time.sleep(0.05)

if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        fail(error)
`;

function getRestoreTokenPath() {
    const configuredPath = process.env.SPEAKEASY_PORTAL_RESTORE_TOKEN_PATH;
    if (typeof configuredPath === 'string' && configuredPath.trim()) {
        return path.resolve(configuredPath.trim());
    }

    return path.join(os.homedir(), '.config', 'Speakeasy', 'portal-screencast-restore-tokens.json');
}

function emitProgress(onProgress, event) {
    if (typeof onProgress !== 'function') {
        return;
    }
    onProgress({
        occurredAtMs: Date.now(),
        ...event
    });
}

function readRestoreToken(kind) {
    const tokenPath = getRestoreTokenPath();
    if (!fs.existsSync(tokenPath)) {
        return '';
    }

    const raw = fs.readFileSync(tokenPath, 'utf8');
    const parsed = JSON.parse(raw);
    const token = parsed?.tokens?.[kind];
    return typeof token === 'string' && token.trim() ? token.trim() : '';
}

function writeRestoreToken(kind, token) {
    if (typeof token !== 'string' || !token.trim()) {
        return;
    }

    const tokenPath = getRestoreTokenPath();
    let parsed = { tokens: {} };
    if (fs.existsSync(tokenPath)) {
        parsed = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        parsed = { tokens: {} };
    }
    if (!parsed.tokens || typeof parsed.tokens !== 'object' || Array.isArray(parsed.tokens)) {
        parsed.tokens = {};
    }
    parsed.tokens[kind] = token.trim();
    parsed.updatedAt = new Date().toISOString();

    fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tokenPath, JSON.stringify(parsed, null, 2), { mode: 0o600 });
}

function waitForReady(child, timeoutMs, onProgress, signal) {
    return new Promise((resolve, reject) => {
        let stdoutBuffer = '';
        let stderrBuffer = '';
        let stderrLineBuffer = '';
        let settled = false;

        const finish = (error, value) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            child.stdout.off('data', onStdout);
            child.stderr.off('data', onStderr);
            child.off('exit', onExit);
            child.off('error', onError);
            child.stdin.off('error', onError);
            signal?.removeEventListener('abort', onAbort);
            if (error) {
                reject(error);
            } else {
                resolve(value);
            }
        };

        const onStdout = (chunk) => {
            stdoutBuffer += chunk.toString('utf8');
            const newlineIndex = stdoutBuffer.indexOf('\n');
            if (newlineIndex === -1) {
                return;
            }

            const line = stdoutBuffer.slice(0, newlineIndex).trim();
            if (!line) {
                return;
            }

            try {
                const message = JSON.parse(line);
                if (message.type === 'ready') {
                    finish(null, message);
                } else {
                    finish(new Error(message.message || 'portal helper failed'));
                }
            } catch (error) {
                finish(new Error(`portal helper emitted invalid JSON: ${error.message}`));
            }
        };

        const onStderr = (chunk) => {
            const text = chunk.toString('utf8');
            stderrBuffer += text;
            stderrLineBuffer += text;
            while (true) {
                const newlineIndex = stderrLineBuffer.indexOf('\n');
                if (newlineIndex === -1) {
                    break;
                }
                const line = stderrLineBuffer.slice(0, newlineIndex).trim();
                stderrLineBuffer = stderrLineBuffer.slice(newlineIndex + 1);
                if (!line) {
                    continue;
                }
                try {
                    emitProgress(onProgress, {
                        stage: 'portal-helper-progress',
                        message: line
                    });
                } catch (error) {
                    finish(new Error(`portal progress callback failed: ${error.message}`));
                    return;
                }
            }
        };

        const onExit = (code, signal) => {
            const detail = stderrBuffer.trim() ? `: ${stderrBuffer.trim()}` : '';
            finish(new Error(`portal helper exited before ready (code=${code}, signal=${signal})${detail}`));
        };

        const onError = (error) => {
            finish(new Error(`portal helper process failed: ${error.message}`));
        };

        const onAbort = () => finish(signal.reason || new Error('Portal selection cancelled'));
        const timer = setTimeout(() => {
            const detail = stderrBuffer.trim() ? `: ${stderrBuffer.trim()}` : '';
            finish(new Error(`portal source selection timed out after ${timeoutMs}ms${detail}`));
        }, timeoutMs);

        child.stdout.on('data', onStdout);
        child.stderr.on('data', onStderr);
        child.once('exit', onExit);
        child.once('error', onError);
        child.stdin.once('error', onError);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
    });
}

function resolvePortalSelectionTimeoutMs(timeoutMs = null) {
    const raw = timeoutMs ?? process.env.SPEAKEASY_PORTAL_SELECTOR_TIMEOUT_MS ?? '';
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
        return Math.round(parsed);
    }
    return 120000;
}

async function terminatePortalHelper(child, duplicatedFd, exited) {
    const errors = [];
    try {
        if (duplicatedFd !== null && duplicatedFd !== undefined) fs.closeSync(duplicatedFd);
    } catch (error) {
        errors.push(new Error(`Portal duplicated FD ${duplicatedFd} close failed: ${error.message}`, { cause: error }));
    }
    try {
        if (child.exitCode === null && child.signalCode === null && child.pid) {
            if (!child.kill('SIGTERM')) throw new Error('SIGTERM was not delivered');
        }
    } catch (error) {
        errors.push(new Error(`Portal helper termination failed: ${error.message}`, { cause: error }));
    }
    await exited;
    if (errors.length) throw new AggregateError(errors, errors.map((error) => error.message).join('; '));
}

class LinuxPortalScreenCastSession {
    constructor({ child, payload, duplicatedFd, exited }) {
        this.child = child;
        this.payload = payload;
        this.duplicatedFd = duplicatedFd;
        this.exited = exited;
        this.closePromise = null;
    }

    static async create(captureRequest, { timeoutMs = null, onProgress = null, duplicatePipeWireFd = null, signal = null } = {}) {
        if (typeof duplicatePipeWireFd !== 'function') {
            throw new Error('LinuxPortalScreenCastSession.create requires duplicatePipeWireFd for portal PipeWire FD transfer');
        }
        signal?.throwIfAborted();

        const selectionTimeoutMs = resolvePortalSelectionTimeoutMs(timeoutMs);
        const kind = captureRequest.source.kind;
        const restoreTokenPath = getRestoreTokenPath();
        const restoreToken = readRestoreToken(kind);
        const configuredPortalAppId = typeof process.env.SPEAKEASY_PORTAL_APP_ID === 'string'
            ? process.env.SPEAKEASY_PORTAL_APP_ID.trim()
            : '';
        const portalAppId = configuredPortalAppId ? configuredPortalAppId : DEFAULT_PORTAL_APP_ID;
        emitProgress(onProgress, {
            stage: 'restore-token-read',
            kind,
            restoreTokenPath,
            restoreTokenAvailable: restoreToken.length > 0,
            hostAppId: portalAppId,
            selectionTimeoutMs
        });

        signal?.throwIfAborted();
        const child = spawn('python3', ['-c', PYTHON_PORTAL_HELPER], {
            stdio: ['pipe', 'pipe', 'pipe']
        });
        const exited = new Promise((resolve) => {
            child.once('exit', resolve);
            child.once('error', () => { if (!child.pid) resolve(); });
        });
        let duplicatedFd = null;
        const readyController = new AbortController();
        const abortReady = () => readyController.abort(signal.reason);
        signal?.addEventListener('abort', abortReady, { once: true });
        let readyPromise;

        try {
            readyPromise = waitForReady(child, selectionTimeoutMs, onProgress, readyController.signal);
            child.stdin.write(JSON.stringify({
                kind,
                restoreToken,
                appId: portalAppId,
                timeoutMs: selectionTimeoutMs
            }) + '\n');
            const ready = await readyPromise;
            signal?.throwIfAborted();

            writeRestoreToken(kind, ready.restoreToken);
            emitProgress(onProgress, {
                stage: 'restore-token-write',
                kind,
                restoreTokenPath,
                restoreTokenUsed: ready.restoreTokenUsed === true,
                restoreTokenUpdated: typeof ready.restoreToken === 'string' && ready.restoreToken.trim().length > 0
            });

            duplicatedFd = duplicatePipeWireFd(ready.pid, ready.pipeWireFd);
            if (!Number.isInteger(duplicatedFd) || duplicatedFd < 0) {
                throw new Error(`duplicatePipeWireFd returned invalid fd: ${duplicatedFd}`);
            }
            emitProgress(onProgress, {
                stage: 'pipewire-fd-duplicated',
                kind,
                pipeWireFd: duplicatedFd,
                helperPipeWireFd: ready.pipeWireFd,
                pipeWireNodeId: ready.pipeWireNodeId,
                pipeWireSerial: ready.pipeWireSerial
            });

            signal?.throwIfAborted();
            return new LinuxPortalScreenCastSession({
                child,
                duplicatedFd,
                exited,
                payload: {
                    pipeWireFd: duplicatedFd,
                    pipeWireNodeId: ready.pipeWireNodeId,
                    pipeWireSerial: ready.pipeWireSerial,
                    sourceType: ready.sourceType,
                    streamSize: ready.streamSize,
                    label: ready.label,
                    streamId: ready.streamId,
                    mappingId: ready.mappingId,
                    sessionHandle: ready.sessionHandle,
                    restoreTokenPath,
                    restoreTokenUsed: ready.restoreTokenUsed === true,
                    restoreTokenUpdated: typeof ready.restoreToken === 'string' && ready.restoreToken.trim().length > 0,
                    registeredHostApp: ready.registeredHostApp === true,
                    hostAppId: typeof ready.hostAppId === 'string' && ready.hostAppId
                        ? ready.hostAppId
                        : null
                }
            });
        } catch (error) {
            readyController.abort(error);
            if (readyPromise) await readyPromise.catch(() => {});
            try {
                await terminatePortalHelper(child, Number.isInteger(duplicatedFd) && duplicatedFd >= 0 ? duplicatedFd : null, exited);
            } catch (cleanupError) {
                throw new AggregateError([error, cleanupError], `${error.message}; ${cleanupError.message}`);
            }
            throw error;
        } finally {
            signal?.removeEventListener('abort', abortReady);
        }
    }

    close() {
        if (!this.closePromise) {
            this.closePromise = terminatePortalHelper(this.child, this.duplicatedFd, this.exited);
        }
        return this.closePromise;
    }
}

module.exports = LinuxPortalScreenCastSession;
