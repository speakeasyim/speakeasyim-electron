// Main-owned record of the capture authorities main itself handed to the
// renderer. Every window/monitor handle and audio process id the renderer can
// legitimately name is minted by a main-process enumeration IPC handler
// (`get-desktop-sources-with-thumbnails` for sources, `get-audio-processes`
// for audio), so a native capture start naming anything else was not driven by
// the picker. `validateSender` proves the frame is ours; this proves the
// authority is one we offered.
//
// The portal backend carries no grant: its handle is always null and the
// xdg-desktop-portal dialog is the OS-level consent for the selection.
//
// Grants expire so a handle cannot outlive the picker session that produced it
// (window handles and process ids are reused by the OS). The picker re-runs a
// forced enumeration at selection time, so a live share always re-mints its own
// grant immediately before starting capture.
const CAPTURE_GRANT_TTL_MS = 10 * 60 * 1000;

function grantError(message) {
    const error = new Error(message);
    error.code = 'ERR_CAPTURE_GRANT';
    return error;
}

function geometryToken(geometry) {
    if (geometry === null) {
        return 'no-geometry';
    }

    return `${geometry.x},${geometry.y},${geometry.width},${geometry.height}`;
}

function sourceGrantKey({ backend, kind, handle, geometry }) {
    return `${backend}|${kind}|${handle === null ? 'null' : handle}|${geometryToken(geometry)}`;
}

function createCaptureSourceGrants({ now }) {
    if (typeof now !== 'function') {
        throw new Error('[createCaptureSourceGrants] missing dependency: now');
    }

    // grant key -> issuedAtMs
    const sourceGrants = new Map();
    // process id -> issuedAtMs
    const audioProcessGrants = new Map();

    function isLive(issuedAtMs, nowMs) {
        return issuedAtMs !== undefined && nowMs - issuedAtMs <= CAPTURE_GRANT_TTL_MS;
    }

    // Each enumeration REPLACES the grants it owns rather than adding to them:
    // the live set is exactly what main last offered. An authority the OS no
    // longer reports (a closed window, an exited process whose id has since been
    // recycled) must stop being capturable the moment it drops out of an
    // enumeration, not when its own TTL happens to expire. `resolveSelection`
    // (js/ui/screenShare/ScreenShareSourcePicker.js) re-enumerates the clicked
    // source's type immediately before starting, so the winning selection is
    // always present in the latest enumeration.
    function replaceGrants(grants, entries, nowMs) {
        grants.clear();
        for (const key of entries) {
            grants.set(key, nowMs);
        }
    }

    // descriptors: [{ backend, kind, handle, geometry }] where handle is a
    // positive safe integer or null, and geometry is null or { x, y, width, height }.
    function grantSources(descriptors) {
        replaceGrants(sourceGrants, descriptors.map(sourceGrantKey), now());
    }

    function grantAudioProcessIds(processIds) {
        replaceGrants(audioProcessGrants, processIds, now());
    }

    // captureRequest must already have passed
    // boundaryValidators.validateNativeCaptureStartRequest.
    function assertCaptureRequestGranted(captureRequest) {
        const nowMs = now();
        const { source, audio } = captureRequest;

        if (source.backend !== 'portal') {
            const key = sourceGrantKey({
                backend: source.backend,
                kind: source.kind,
                handle: source.handle,
                geometry: Object.prototype.hasOwnProperty.call(source, 'geometry') ? source.geometry : null
            });
            if (!isLive(sourceGrants.get(key), nowMs)) {
                throw grantError(`capture source ${key} was not enumerated for this renderer`);
            }
        }

        for (const processId of audio.mode === 'process' ? audio.processIds : []) {
            if (!isLive(audioProcessGrants.get(processId), nowMs)) {
                throw grantError(`audio process ${processId} was not enumerated for this renderer`);
            }
        }
    }

    return Object.freeze({
        grantSources,
        grantAudioProcessIds,
        assertCaptureRequestGranted
    });
}

module.exports = {
    CAPTURE_GRANT_TTL_MS,
    createCaptureSourceGrants
};
