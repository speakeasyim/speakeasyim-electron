import { claimOwnerFailureReport, createOwnerScope } from '../shared/createOwnerScope.js';
import { reportOwnerFailure } from '../../mediasoup/voiceOwnerResults.js';
import {
    normalizeAudioOutputDeviceId,
    routeMediaElementSink,
    routeMediaSinks
} from '../../audio/MediaSinkRouter.js';

const PATH_CLASSIFICATION = 'client-v2-owned-notification-delivery-and-sounds';
const SOURCE = 'client-v2-notification-delivery-service';
const GLOBAL_ROOM_ID = 'global';
const CORE_EVENTS = Object.freeze([
    'new_message',
    'mention',
    'voice_join',
    'voice_leave',
    'screen_share_start'
]);

const SOUND_PACK = Object.freeze({
    id: 'v2',
    events: Object.freeze({
        new_message: Object.freeze({ soundId: 'new_message_soft_chime', src: 'sounds/v2/new-message.wav', gain: 0.65, rateLimitMs: 450 }),
        mention: Object.freeze({ soundId: 'mention_triad_chime', src: 'sounds/v2/mention.wav', gain: 0.72, rateLimitMs: 500 }),
        voice_join: Object.freeze({ soundId: 'voice_join_rise', src: 'sounds/v2/voice-join.wav', gain: 0.64, rateLimitMs: 350 }),
        voice_leave: Object.freeze({ soundId: 'voice_leave_fall', src: 'sounds/v2/voice-leave.wav', gain: 0.64, rateLimitMs: 350 }),
        screen_share_start: Object.freeze({ soundId: 'screen_share_start_prompt', src: 'sounds/v2/screen-share-start.wav', gain: 0.7, rateLimitMs: 500 })
    })
});

function normalizeBasePath(basePath) {
    return String(basePath || 'assets').replace(/\/+$/, '') || 'assets';
}

function buildSoundManifest({ basePath = 'assets' } = {}) {
    const normalizedBase = normalizeBasePath(basePath);
    const events = {};

    for (const eventName of CORE_EVENTS) {
        const config = SOUND_PACK.events[eventName];
        if (!config) continue;
        events[eventName] = Object.freeze({
            event: eventName,
            soundId: config.soundId,
            src: `${normalizedBase}/${config.src}`,
            gain: config.gain,
            rateLimitMs: config.rateLimitMs
        });
    }

    return Object.freeze({
        soundPackId: SOUND_PACK.id,
        events: Object.freeze(events),
        eventNames: Object.freeze(CORE_EVENTS.slice())
    });
}

function createErrorSummary(error) {
    if (!error) return null;
    return {
        name: error?.name || 'Error',
        message: error?.message || String(error)
    };
}

function validateSelectedAudioOutputState(selectedAudioOutputState) {
    if (
        !selectedAudioOutputState
        || selectedAudioOutputState.source !== 'client-v2-selected-audio-output-state'
        || typeof selectedAudioOutputState.getDeviceId !== 'function'
        || typeof selectedAudioOutputState.setDeviceId !== 'function'
    ) {
        throw new Error('[ClientV2] Notification delivery requires selected audio output state');
    }
}

function validateBrowserRuntime(browserRuntime) {
    const requiredMethods = [
        'getLocation',
        'isDocumentFocused',
        'getDocumentVisibilityState',
        'getAudioElementClass',
        'getNotificationPermission',
        'createNotification',
        'focusApp'
    ];
    if (!browserRuntime || typeof browserRuntime !== 'object') {
        throw new Error('[ClientV2] Notification delivery requires browserRuntime');
    }
    for (const methodName of requiredMethods) {
        if (typeof browserRuntime[methodName] !== 'function') {
            throw new Error(`[ClientV2] Notification delivery browserRuntime requires ${methodName}()`);
        }
    }
}

export function createNotificationDeliveryService(options = {}) {
    const browserRuntime = options.browserRuntime;
    validateBrowserRuntime(browserRuntime);
    const AudioClass = browserRuntime.getAudioElementClass();
    if (typeof AudioClass !== 'function') {
        throw new Error('[ClientV2] Notification delivery requires browserRuntime.getAudioElementClass()');
    }
    const prefsStore = options.prefsStore || null;
    const selectedAudioOutputState = options.selectedAudioOutputState;
    validateSelectedAudioOutputState(selectedAudioOutputState);

    let sinkId = selectedAudioOutputState.getDeviceId() || null;
    let dnd = options.dnd === true;
    let suppressChatWhenFocused = options.suppressChatWhenFocused === true;
    let audioNodes = new Map();
    let eventConfig = new Map();
    let knownEvents = new Set();
    let assetsInitialized = false;
    let activeSoundPackId = SOUND_PACK.id;
    let lastNotificationAttempt = null;
    let lastSoundAttempt = null;

    const mediaLogger = { client: console };
    const root = createOwnerScope({ name: 'notification-routing', onLateDisposal: event => {
        if (event.failure) reportOwnerFailure(mediaLogger, event.failure);
    } });
    const nodeOwners = new WeakMap();
    const callerNodeOwners = new Set();
    let retirement = null;
    const retirements = [];
    const retiredOwners = new WeakMap();

    function retainRetirement(owner, reason) {
        if (retiredOwners.has(owner)) return retiredOwners.get(owner);
        const joined = owner.retire(reason).then(receipt => {
            for (const failure of [...receipt.disposerFailures, ...receipt.bodyFailures]) reportOwnerFailure(mediaLogger, failure);
            return receipt;
        });
        retiredOwners.set(owner, joined);
        retirements.push(joined);
        return joined;
    }

    function reportPlaybackFailure(failure) {
        if (claimOwnerFailureReport(failure.error)) console.error('[ClientV2] Notification sound playback failed', failure.error);
    }

    function ownAudioNode(node, parentScope = root.scope) {
        const owner = parentScope.child('notification-node', { stop: () => {
            const failures = [];
            for (const stop of [() => node.pause(), () => node.removeAttribute('src'), () => node.load()]) {
                try { stop(); } catch (error) { failures.push(error); }
            }
            if (failures.length) throw new AggregateError(failures, 'Notification media stop failed');
        } });
        owner.scope.bindMedia({ resource: node, logger: mediaLogger, report: reportPlaybackFailure });
        nodeOwners.set(node, owner);
        if (parentScope !== root.scope) callerNodeOwners.add(owner);
        return owner;
    }

    const shownByKey = new Map();
    const lastPlayByKey = new Map();

    function getAssetsBasePath() {
        const locationObject = browserRuntime.getLocation();
        const pathname = typeof locationObject?.pathname === 'string'
            ? locationObject.pathname
            : '';
        return pathname.startsWith('/webclient') ? '/assets' : 'assets';
    }

    function configureManifest() {
        eventConfig = new Map();
        knownEvents = new Set();

        const manifest = buildSoundManifest({
            basePath: getAssetsBasePath()
        });
        activeSoundPackId = manifest.soundPackId;

        const eventNames = Array.isArray(manifest.eventNames)
            ? manifest.eventNames
            : Object.keys(manifest.events || {});
        for (const eventName of eventNames) {
            const cfg = manifest.events?.[eventName];
            if (!cfg || !cfg.src) continue;
            knownEvents.add(eventName);
            eventConfig.set(eventName, cfg);
        }
    }

    function ensureDefaultAssets() {
        root.scope.commit('notification-assets-admission', () => {});
        if (assetsInitialized) {
            return audioNodes;
        }

        const previousAudioNodes = Array.from(audioNodes.values());
        audioNodes = new Map();

        for (const [eventName, cfg] of eventConfig.entries()) {
            const audio = new AudioClass();
            const owner = ownAudioNode(audio);
            audio.preload = 'auto';
            audio.src = cfg.src;
            audio.addEventListener?.('error', () => {
                if (owner.scope.retired) return;
                owner.scope.commit('notification-asset-error', () => {
                    console.error(`[ClientV2] Failed to load notification sound asset for ${eventName}: ${cfg.src}`);
                });
            }, { once: true });
            audioNodes.set(eventName, audio);
        }

        for (const node of previousAudioNodes) retainRetirement(nodeOwners.get(node), 'assets-replaced');
        assetsInitialized = true;
        return audioNodes;
    }

    function isBrowserNotificationEnabledFor(event, roomId, roomType) {
        if (!prefsStore || typeof prefsStore.get !== 'function') return false;
        const normalizedRoomId = String(roomId || GLOBAL_ROOM_ID);
        const normalizedRoomType = roomType || 'default';

        if (typeof prefsStore.getExplicit === 'function') {
            const explicitSpecific = prefsStore.getExplicit(normalizedRoomId, normalizedRoomType, event);
            if (explicitSpecific && typeof explicitSpecific.enabled === 'boolean') return explicitSpecific.enabled;

            const explicitGlobal = prefsStore.getExplicit(GLOBAL_ROOM_ID, normalizedRoomType, event);
            if (explicitGlobal && typeof explicitGlobal.enabled === 'boolean') return explicitGlobal.enabled;
        }

        const globalDefault = prefsStore.get(GLOBAL_ROOM_ID, normalizedRoomType, event);
        if (globalDefault && typeof globalDefault.enabled === 'boolean') return globalDefault.enabled;
        return false;
    }

    function isNotificationRateLimited(event, roomId, roomType, rateLimitMs) {
        const key = `${String(roomType || 'default')}:${String(roomId || GLOBAL_ROOM_ID)}:${String(event)}`;
        const now = Date.now();
        const lastShownAt = shownByKey.get(key) || 0;
        if (now - lastShownAt < rateLimitMs) {
            return true;
        }

        shownByKey.set(key, now);
        if (shownByKey.size > 2048) {
            for (const [entryKey, timestamp] of shownByKey.entries()) {
                if (now - timestamp > 30000) shownByKey.delete(entryKey);
            }
        }
        return false;
    }

    function isSupported() {
        return browserRuntime.getNotificationPermission() !== 'unsupported';
    }

    function getPermissionState() {
        return browserRuntime.getNotificationPermission();
    }

    function notify(event, {
        roomId = GLOBAL_ROOM_ID,
        roomType = 'default',
        title = 'New activity',
        body = '',
        tag,
        data = {},
        icon,
        requireInteraction = false,
        onClick,
        allowWhenFocused = false,
        rateLimitMs
    } = {}) {
        if (root.scope.retired) return { shown: false, reason: 'owner-retired' };
        const startedAt = new Date().toISOString();
        const normalizedEvent = String(event || '');
        const normalizedRoomId = String(roomId || GLOBAL_ROOM_ID);
        const normalizedRoomType = String(roomType || 'default');
        const attemptBase = {
            event: normalizedEvent,
            roomId: normalizedRoomId,
            roomType: normalizedRoomType,
            title: String(title || ''),
            bodyLength: String(body || '').length,
            startedAt
        };

        const finish = (result) => {
            lastNotificationAttempt = {
                ...attemptBase,
                result,
                completedAt: new Date().toISOString()
            };
            return result;
        };

        if (!isSupported()) return finish({ shown: false, reason: 'unsupported' });

        const permission = getPermissionState();
        if (permission !== 'granted') return finish({ shown: false, reason: `permission-${permission}` });
        if (!allowWhenFocused && browserRuntime.isDocumentFocused() && browserRuntime.getDocumentVisibilityState() === 'visible') {
            return finish({ shown: false, reason: 'app-focused' });
        }
        if (!isBrowserNotificationEnabledFor(normalizedEvent, normalizedRoomId, normalizedRoomType)) {
            return finish({ shown: false, reason: 'pref-disabled' });
        }

        const effectiveRateLimitMs = Number.isFinite(rateLimitMs) ? Math.max(0, rateLimitMs) : 600;
        if (isNotificationRateLimited(normalizedEvent, normalizedRoomId, normalizedRoomType, effectiveRateLimitMs)) {
            return finish({ shown: false, reason: 'rate-limited' });
        }

        try {
            const notificationPayload = {
                event: normalizedEvent,
                roomId: normalizedRoomId,
                roomType: normalizedRoomType,
                ...(data || {})
            };
            const notification = browserRuntime.createNotification(title, {
                body,
                tag: tag || `${normalizedRoomType}:${normalizedRoomId}:${normalizedEvent}`,
                data: notificationPayload,
                icon,
                requireInteraction: !!requireInteraction,
                silent: false
            });
            notification.onclick = () => {
                browserRuntime.focusApp();
                if (typeof onClick === 'function') {
                    onClick(notificationPayload);
                }
                notification.close?.();
            };
            return finish({ shown: true, reason: 'shown' });
        } catch (error) {
            return finish({ shown: false, reason: 'error', error: createErrorSummary(error) });
        }
    }

    function shouldPlay(roomId, roomType, event) {
        if (dnd) return false;
        if (!prefsStore || typeof prefsStore.get !== 'function') return true;
        const { enabled } = prefsStore.get(roomId, roomType, event);
        return !!enabled;
    }

    function userVolume(roomId, roomType, event) {
        if (!prefsStore || typeof prefsStore.get !== 'function') return 1.0;
        const { volume } = prefsStore.get(roomId, roomType, event);
        return Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 1.0;
    }

    function effectiveVolume(roomId, roomType, event) {
        const config = eventConfig.get(event);
        const gain = Number.isFinite(config?.gain) ? config.gain : 1.0;
        return Math.max(0, Math.min(1, userVolume(roomId, roomType, event) * gain));
    }

    function isPlayRateLimited(roomId, roomType, event) {
        const key = `${roomType}:${roomId}:${event}`;
        const now = Date.now();
        const lastPlayedAt = lastPlayByKey.get(key) || 0;
        const config = eventConfig.get(event);
        const rateLimitMs = Number.isFinite(config?.rateLimitMs) ? config.rateLimitMs : 750;

        if (lastPlayByKey.size >= 2048) {
            for (const [entryKey, timestamp] of lastPlayByKey.entries()) {
                if (now - timestamp > 15000) lastPlayByKey.delete(entryKey);
            }
        }
        if (now - lastPlayedAt < rateLimitMs) return true;
        lastPlayByKey.set(key, now);
        return false;
    }

    async function play(event, { roomId, roomType, isSelf = false, isMention = false, appFocused = true, scope: playbackScope = root.scope } = {}) {
        if (root.scope.retired || playbackScope.retired) return false;
        const startedAt = new Date().toISOString();
        const resolvedEvent = event === 'new_message' && isMention ? 'mention' : String(event || '');
        const normalizedRoomId = roomId;
        const normalizedRoomType = roomType;
        const attemptBase = {
            event: String(event || ''),
            resolvedEvent,
            roomId: normalizedRoomId ?? null,
            roomType: normalizedRoomType ?? null,
            isSelf: isSelf === true,
            isMention: isMention === true,
            appFocused: appFocused === true,
            startedAt
        };

        const finish = (played, reason, extra = {}) => {
            playbackScope.commit('notification-caller-result', () => root.scope.commit('notification-sound-result', () => {
                lastSoundAttempt = {
                    ...attemptBase,
                    result: {
                        played: played === true,
                        reason,
                        ...extra
                    },
                    completedAt: new Date().toISOString()
                };
            }));
            return played === true;
        };

        if (isSelf) return finish(false, 'self');
        if (suppressChatWhenFocused && appFocused && (resolvedEvent === 'new_message' || resolvedEvent === 'mention')) {
            return finish(false, 'chat-focused');
        }
        if (!shouldPlay(normalizedRoomId, normalizedRoomType, resolvedEvent)) return finish(false, 'pref-disabled-or-dnd');
        if (isPlayRateLimited(normalizedRoomId, normalizedRoomType, resolvedEvent)) return finish(false, 'rate-limited');

        const volume = effectiveVolume(normalizedRoomId, normalizedRoomType, resolvedEvent);
        const audio = ensureDefaultAssets().get(resolvedEvent);
        if (!audio) {
            if (!knownEvents.has(resolvedEvent)) return finish(false, 'unknown-event');
            console.error(`[ClientV2] Notification sound asset missing for ${resolvedEvent}`);
            return finish(false, 'asset-missing', { effectiveVolume: volume });
        }

        const node = audio.cloneNode();
        const owner = ownAudioNode(node, playbackScope);
        const finishNode = () => retainRetirement(owner, 'notification-ended');
        node.addEventListener?.('ended', finishNode, { once: true });
        node.addEventListener?.('error', finishNode, { once: true });
        try {
            return await owner.scope.run('notification-play', async scope => {
                node.volume = volume;
                if (sinkId) {
                    await scope.run('notification-sink-routing', () => routeMediaElementSink(node, sinkId, {
                        scope, label: `notification sound ${resolvedEvent}`
                    }));
                }
                await scope.waitMedia({ site: 'playback-element-play', operation: 'play', resource: node, start: () => node.play() });
                return scope.commit('notification-play-result', () => finish(true, 'audio-asset', { effectiveVolume: volume }));
            });
        } catch (error) {
            if (owner.scope.isCancellation(error)) return false;
            retainRetirement(owner, 'notification-failed');
            if (root.scope.retired || playbackScope.retired) return false;
            reportPlaybackFailure({ error });
            return finish(false, 'error', {
                effectiveVolume: volume,
                error: createErrorSummary(error)
            });
        }
    }

    async function setOutputDevice(nextSinkId) {
        if (root.scope.retired) return false;
        return root.scope.run('notification-output', async scope => {
            sinkId = scope.commit('notification-output-selection', () => normalizeAudioOutputDeviceId(selectedAudioOutputState.setDeviceId(nextSinkId)));
            await scope.run('notification-output-routing', () => routeMediaSinks(
                Array.from(audioNodes.entries()).map(([eventName, audio]) => ({
                    element: audio,
                    scope: nodeOwners.get(audio).scope,
                    label: `notification preload ${eventName}`
                })),
                sinkId, { scope }
            ));
            return scope.commit('notification-output-result', () => true);
        }).catch(error => {
            if (root.scope.isCancellation(error)) return false;
            throw error;
        });
    }

    function getDiagnostics() {
        return {
            source: SOURCE,
            surface: 'notificationDelivery',
            pathClassification: PATH_CLASSIFICATION,
            v2Owned: true,
            clientV2Owners: [SOURCE],
            notificationPreferencesAvailable: Boolean(prefsStore),
            activeSinkId: (sinkId) || null,
            activeSoundPackId,
            settings: {
                dnd: dnd === true,
                suppressChatWhenFocused: suppressChatWhenFocused === true
            },
            lastNotificationAttempt,
            lastSoundAttempt
        };
    }

    configureManifest();

    return Object.freeze({
        source: SOURCE,
        pathClassification: PATH_CLASSIFICATION,
        isSupported,
        getPermissionState,
        notify,
        play,
        getDiagnostics,
        setOutputDevice,
        setDoNotDisturb(enabled) {
            dnd = enabled === true;
        },
        setSuppressChatWhenFocused(enabled) {
            suppressChatWhenFocused = enabled === true;
        },
        getRetirement() { return retirement; },
        async join() {
            if (!retirement) throw new Error('Notification delivery must be destroyed before join');
            const receipts = await Promise.all(retirements);
            const disposerFailures = receipts.flatMap(receipt => receipt.disposerFailures);
            const bodyFailures = receipts.flatMap(receipt => receipt.bodyFailures);
            const snapshots = [root.scope.snapshot(), ...Array.from(callerNodeOwners, owner => owner.scope.snapshot())];
            const pendingAcquisitions = snapshots.flatMap(snapshot => snapshot.pendingAcquisitions);
            const mediaDispositions = snapshots.flatMap(snapshot => snapshot.mediaDispositions);
            return { disposition: disposerFailures.length ? 'disposal-failed' : pendingAcquisitions.length || mediaDispositions.some(entry => entry.pendingOperationIds.length) ? 'disposal-pending' : 'disposed',
                disposerFailures, bodyFailures, pendingAcquisitions, mediaDispositions };
        },
        destroy() {
            if (retirement) return;
            retirement = retainRetirement(root, 'notifications-destroyed');
            for (const owner of callerNodeOwners) retainRetirement(owner, 'notifications-destroyed');
            audioNodes.clear();
        }
    });
}
