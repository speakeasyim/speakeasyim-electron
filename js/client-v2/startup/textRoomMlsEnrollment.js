import { workerLossLogLevel } from '../shared/preconditionErrorCodes.js';
import { ROOM_MLS_STATE_REFUSAL_CODES, roomMlsStateAvailable, roomMlsStateRefused } from '../../../shared/e2eeDeliveryContract.mjs';
import { socketGateway as runtimeSocketGatewayService } from '../runtime/socketRuntime.js';
import { ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING_CODE } from '../../../shared/roomAuthorityTransitionContract.mjs';
import { isTrustedRootPinStaleOutcome } from '../../e2ee/mlsGroup/errors.js';

const TEXT_ROOM_MLS_READY_EVENT = 'client-v2-text-room-mls-ready';
const TEXT_ROOM_MLS_REBUILDING_EVENT = 'client-v2-text-room-mls-rebuilding';
const TEXT_ROOM_MLS_ENROLLMENT_STATUSES = Object.freeze({
    NOT_ENROLLED: 'not_enrolled',
    WAITING_IDENTITY: 'waiting_identity',
    ACCESS_LOST: 'access_lost',
    REPAIRING: 'repairing',
    QUEUED: 'queued',
    RUNNING_BACKGROUND: 'running_background',
    RUNNING_FOREGROUND: 'running_foreground',
    READY: 'ready',
    FAILED: 'failed',
    RESET_REQUIRED: 'reset_required',
    PARKED: 'parked'
});
const BACKGROUND_TEXT_ROOM_MLS_ENROLLMENT_REASON = 'background-text-room-mls-enrollment';
const BACKGROUND_TEXT_ROOM_MLS_CONCURRENCY = 4;
const E2EE_DEVICE_IDENTITY_READY_EVENT = 'e2ee-device-identity-ready';
const E2EE_DEVICE_IDENTITY_NOT_READY_CODE = 'E2EE_DEVICE_IDENTITY_NOT_READY';
const E2EE_ROOM_MLS_ENROLLMENT_RECORD_UNTYPED_CODE = 'E2EE_ROOM_MLS_ENROLLMENT_RECORD_UNTYPED';
const E2EE_ROOM_MLS_OPERATION_STALE_CODE = 'E2EE_ROOM_MLS_OPERATION_STALE';
const [, E2EE_ROOM_AUTHORITY_RETIRED_CODE, E2EE_DEVICE_REVOKED_CODE] = ROOM_MLS_STATE_REFUSAL_CODES;
const ROOM_SESSION_RESET_SOURCE = 'identity-ready-session-reset';
const SESSION_RESET_OVERTAKEN_STATUSES = new Set([
    TEXT_ROOM_MLS_ENROLLMENT_STATUSES.RUNNING_BACKGROUND,
    TEXT_ROOM_MLS_ENROLLMENT_STATUSES.RUNNING_FOREGROUND,
    TEXT_ROOM_MLS_ENROLLMENT_STATUSES.READY,
    TEXT_ROOM_MLS_ENROLLMENT_STATUSES.REPAIRING,
    TEXT_ROOM_MLS_ENROLLMENT_STATUSES.RESET_REQUIRED
]);
const RELIST_READMITTED_FAILURE_CODES = new Set([
    E2EE_ROOM_MLS_ENROLLMENT_RECORD_UNTYPED_CODE,
    E2EE_ROOM_MLS_OPERATION_STALE_CODE,
    E2EE_ROOM_AUTHORITY_RETIRED_CODE
]);

function normalizeBackgroundTextRoom(room, index) {
    if (!room || typeof room !== 'object' || Array.isArray(room)) {
        throw new Error(`[ClientV2RuntimeManagers] room list entry ${index} must be an object`);
    }
    const roomId = (room.roomId ?? '');
    if (!roomId) {
        throw new Error(`[ClientV2RuntimeManagers] room list entry ${index} is missing roomId`);
    }
    const roomType = String(room.roomType ?? '').trim().toLowerCase();
    if (!roomType) {
        throw new Error(`[ClientV2RuntimeManagers] room ${roomId} is missing roomType`);
    }
    const name = String(room.name ?? '').trim();
    if (!name) {
        throw new Error(`[ClientV2RuntimeManagers] room ${roomId} is missing name`);
    }
    const encryptionMode = String(room.encryptionMode ?? '').trim();
    const isPrivate = room.isPrivate === true;
    const privateRoomKind = room.privateRoomKind === null || room.privateRoomKind === undefined
        ? null
        : String(room.privateRoomKind).trim().toLowerCase();
    const membershipAuthority = isPrivate || privateRoomKind
        ? 'private_owner_mls'
        : 'server_policy';
    return Object.freeze({
        roomId,
        roomType,
        name,
        encryptionMode,
        isPrivate,
        privateRoomKind,
        membershipAuthority
    });
}

const REQUIRED_TEXT_ROOM_MLS_ENROLLMENT_DEPS = Object.freeze([
    'getLogger',
    'getMlsGroupManager',
    'getDeviceIdentityManager',
    'retireRoomConversationState',
    'retireRoomConversationCryptoState',
    'getBrowserRuntime',
    'addGlobalEventListener',
    'removeGlobalEventListener',
    'dispatchGlobalEvent',
    'createCustomEvent'
]);

function validateTextRoomMlsEnrollmentDeps(deps) {
    if (!deps || typeof deps !== 'object') {
        throw new Error('[TextRoomMlsEnrollment] dependency object is required');
    }
    for (const name of REQUIRED_TEXT_ROOM_MLS_ENROLLMENT_DEPS) {
        if (typeof deps[name] !== 'function') {
            throw new Error(`[TextRoomMlsEnrollment] required dependency ${name} must be a function`);
        }
    }
    return deps;
}

export class TextRoomMlsEnrollment {
    constructor(deps) {
        this._deps = validateTextRoomMlsEnrollmentDeps(deps);
        this._textRoomMlsEnrollment = {
            recordsByRoomId: new Map(),
            backgroundQueue: [],
            backgroundPumpPromise: null,
            scheduled: false,
               sessionGeneration: 0
        };
        this._foregroundTextRoomWaiterCount = 0;
        this._foregroundTextRoomIdleWaiters = [];
        this.roomResetOwner = Object.freeze({
            gate: (key) => this._roomResetGate(key),
            RoomResetStarted: (event) => this._onRoomResetStarted(event),
            RoomReset: (event) => this._onRoomReset(event),
            RoomResetFailed: (event) => this._onRoomResetFailed(event),
            RoomLocalStateLost: (event) => this._onRoomLocalStateLost(event),
            RoomSessionResetStarted: (event) => this._onRoomSessionResetStarted(event)
        });
    }

    _getTextRoomMlsReadinessSignal() {
        return (this._textRoomMlsEnrollment.readinessController ??= this._deps.getBrowserRuntime().createAbortController()).signal;
    }

    async _waitForSocketGatewayAttachedForTextRoomMlsEnrollment(signal = this._getTextRoomMlsReadinessSignal()) {
        if (signal.aborted) return { disposition: 'cancelled', owner: signal };
        const gateway = runtimeSocketGatewayService;
        if (!gateway || typeof gateway.getState !== 'function' || typeof gateway.subscribe !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] SocketGateway.getState() and subscribe() are required for text room MLS enrollment');
        }
        const isAttached = state => state?.attached === true && state?.healthy === true;
        const current = gateway.getState();
        if (isAttached(current)) {
            return current;
        }
        return await new Promise((resolve) => {
            let finished = false;
            const finish = (result) => {
                if (finished) return; finished = true;
                unsubscribe();
                signal.removeEventListener('abort', onAbort);
                resolve(result);
            };
            const unsubscribe = gateway.subscribe((state) => {
                if (!isAttached(state)) {
                    return;
                }
                finish(state);
            });
            const onAbort = () => finish({ disposition: 'cancelled', owner: signal });
            signal.addEventListener('abort', onAbort);
        });
    }

    _getTextRoomMlsEnrollmentRecord(roomId) {
        const normalizedRoomId = (roomId ?? '');
        if (!normalizedRoomId) {
            throw new Error('[ClientV2RuntimeManagers] text room MLS enrollment requires roomId');
        }
        let record = this._textRoomMlsEnrollment.recordsByRoomId.get(normalizedRoomId);
        if (!record) {
            record = {
                roomId: normalizedRoomId,
                roomName: '',
                status: TEXT_ROOM_MLS_ENROLLMENT_STATUSES.NOT_ENROLLED,
                promise: null,
                operationGeneration: 0,
                roomType: null,
                encryptionMode: null,
                membershipAuthority: null,
                isPrivate: null,
                privateRoomKind: null,
                reason: null,
                source: null,
                lastError: null,
                updatedAt: null
            };
            this._textRoomMlsEnrollment.recordsByRoomId.set(normalizedRoomId, record);
        }
        return record;
    }

    _setTextRoomMlsEnrollmentStatus(record, status, patch = {}) {
        record.status = status;
        record.updatedAt = new Date().toISOString();
        if (Object.hasOwn(patch, 'roomName')) {
            record.roomName = String(patch.roomName ?? '').trim();
        }
        if (Object.hasOwn(patch, 'promise')) {
            record.promise = patch.promise;
        }
        if (Object.hasOwn(patch, 'roomType')) {
            record.roomType = patch.roomType;
        }
        if (Object.hasOwn(patch, 'encryptionMode')) {
            record.encryptionMode = patch.encryptionMode;
        }
        if (Object.hasOwn(patch, 'membershipAuthority')) {
            record.membershipAuthority = patch.membershipAuthority;
        }
        if (Object.hasOwn(patch, 'isPrivate')) {
            record.isPrivate = patch.isPrivate;
        }
        if (Object.hasOwn(patch, 'privateRoomKind')) {
            record.privateRoomKind = patch.privateRoomKind;
        }
        if (Object.hasOwn(patch, 'reason')) {
            record.reason = patch.reason;
        }
        if (Object.hasOwn(patch, 'source')) {
            record.source = patch.source;
        }
        if (Object.hasOwn(patch, 'lastError')) {
            record.lastError = patch.lastError;
        }
        return record;
    }

    _removeTextRoomMlsEnrollmentFromBackgroundQueue(roomId) {
        const normalizedRoomId = (roomId ?? '');
        if (!normalizedRoomId) {
            return;
        }
        this._textRoomMlsEnrollment.backgroundQueue = this._textRoomMlsEnrollment.backgroundQueue
            .filter((queuedRoomId) => queuedRoomId !== normalizedRoomId);
    }

    _createStaleOperationError(roomId, operation, cause) {
        const error = new Error(
            `[ClientV2RuntimeManagers] text room MLS ${operation} became stale for room ${roomId}`, { cause }
        );
        error.code = E2EE_ROOM_MLS_OPERATION_STALE_CODE;
        return error;
    }

    _isRecordSessionCurrent(record, sessionGeneration) {
        return this._textRoomMlsEnrollment.sessionGeneration === sessionGeneration &&
            this._textRoomMlsEnrollment.recordsByRoomId.get(record.roomId) === record;
    }

    _assertRecordOperationLease(record, lease, operation, cause) {
        if (!this._isRecordSessionCurrent(record, lease.sessionGeneration) ||
            record.operationGeneration !== lease.operationGeneration) {
            throw this._createStaleOperationError(record.roomId, operation, cause);
        }
    }

    resetTextRoomMlsEnrollmentAfterAccessLoss(loss = {}) {
        const normalizedRoomId = (loss?.roomId ?? '');
        if (!normalizedRoomId) {
            throw new Error('[ClientV2RuntimeManagers] text room MLS access-loss reset requires roomId');
        }
        const record = this._getTextRoomMlsEnrollmentRecord(normalizedRoomId);
        const previousPromise = record.promise;
        record.operationGeneration += 1;
        this._deps.retireRoomConversationCryptoState({ roomId: normalizedRoomId });
        this._removeTextRoomMlsEnrollmentFromBackgroundQueue(normalizedRoomId);
        const barrier = Promise.resolve(previousPromise).catch(() => {});
        this._setTextRoomMlsEnrollmentStatus(record, TEXT_ROOM_MLS_ENROLLMENT_STATUSES.ACCESS_LOST, {
            promise: barrier,
            reason: 'text-room-mls-access-lost',
            source: 'room-directory-access-loss',
            lastError: { message: 'CONVERSATION_ACCESS_DENIED', code: 'CONVERSATION_ACCESS_DENIED' }
        });
        barrier.finally(() => {
            if (
                record.promise === barrier &&
                record.status === TEXT_ROOM_MLS_ENROLLMENT_STATUSES.ACCESS_LOST
            ) {
                record.promise = null;
            }
        });
        this._deps.getLogger()?.client?.debug?.('[ClientV2RuntimeManagers] Invalidated text room mls-rs enrollment after access loss', {
            roomId: normalizedRoomId,
            membershipGeneration: loss?.membershipGeneration ?? null,
            reason: loss?.reason || null
        });
        return barrier.then(() => Object.freeze({
            roomId: normalizedRoomId,
            status: TEXT_ROOM_MLS_ENROLLMENT_STATUSES.ACCESS_LOST
        }));
    }

    _requeueTextRoomMlsEnrollmentAfterIdentityReady() {
        const requeuedRoomIds = [];
        for (const record of this._textRoomMlsEnrollment.recordsByRoomId.values()) {
            if (record.status !== TEXT_ROOM_MLS_ENROLLMENT_STATUSES.WAITING_IDENTITY) {
                continue;
            }
            if (record.promise) {
                const generation = this._textRoomMlsEnrollment.sessionGeneration;
                Promise.resolve(record.promise).catch(() => {}).then(() => {
                    if (generation === this._textRoomMlsEnrollment.sessionGeneration) {
                        this._requeueTextRoomMlsEnrollmentAfterIdentityReady();
                    }
                });
                continue;
            }
            if (!this._textRoomMlsEnrollment.backgroundQueue.includes(record.roomId)) {
                this._textRoomMlsEnrollment.backgroundQueue.push(record.roomId);
            }
            this._setTextRoomMlsEnrollmentStatus(record, TEXT_ROOM_MLS_ENROLLMENT_STATUSES.QUEUED, {
                reason: BACKGROUND_TEXT_ROOM_MLS_ENROLLMENT_REASON,
                source: 'device-identity-ready',
                lastError: null
            });
            requeuedRoomIds.push(record.roomId);
        }
        if (requeuedRoomIds.length > 0) {
            this._deps.getLogger()?.client?.debug?.('[ClientV2RuntimeManagers] Requeued text room mls-rs enrollment after device identity became ready', {
                requeuedRoomCount: requeuedRoomIds.length,
                requeuedRoomIds
            });
            this._scheduleTextRoomMlsBackgroundPump(null);
        }
    }

    _roomResetGate({ serverProfileId, roomId, source }) {
        const record = this._textRoomMlsEnrollment.recordsByRoomId.get(roomId);
        if (!record || record.membershipAuthority == null) {
            this._deps.getLogger()?.client?.debug?.('[ClientV2RuntimeManagers] Deferring room MLS reset until the room membership authority hydrates', {
                roomId
            });
            return 'defer';
        }
        if (record.membershipAuthority !== 'server_policy' && !['join', 'listed', 'catch-up', 'resume-no-leaf'].includes(source)) {
            const error = new Error(
                '[ClientV2RuntimeManagers] server room MLS runtime reset is forbidden for ' +
                `membershipAuthority=${record.membershipAuthority} rooms`
            );
            error.code = 'E2EE_ROOM_MLS_RESET_AUTHORITY_FORBIDDEN';
            throw error;
        }
        const readyScope = this._deps.getDeviceIdentityManager()?.getReadyScope?.();
        if (!readyScope || readyScope.serverProfileId !== serverProfileId) {
            const error = new Error('[ClientV2RuntimeManagers] room MLS runtime reset server profile does not match ready E2EE scope');
            error.code = 'E2EE_ROOM_MLS_RESET_SCOPE_STALE';
            throw error;
        }
        return 'admit';
    }

    _onRoomResetStarted({ roomId, settled }) {
        this._deps.retireRoomConversationState({ roomId });
        const record = this._getTextRoomMlsEnrollmentRecord(roomId);
        record.operationGeneration += 1;
        this._removeTextRoomMlsEnrollmentFromBackgroundQueue(roomId);
        this._setTextRoomMlsEnrollmentStatus(record, TEXT_ROOM_MLS_ENROLLMENT_STATUSES.REPAIRING, {
            promise: settled,
            reason: BACKGROUND_TEXT_ROOM_MLS_ENROLLMENT_REASON,
            source: 'room-mls-runtime-reset',
            lastError: null
        });
        if (record.roomType === 'text' && record.encryptionMode === 'mls_v2') {
            this._deps.dispatchGlobalEvent(this._deps.createCustomEvent(TEXT_ROOM_MLS_REBUILDING_EVENT, {
                detail: { roomId }
            }));
        }
    }

    _onRoomReset({ roomId }) {
        this._requeueTextRoomAfterRoomReset(this._getTextRoomMlsEnrollmentRecord(roomId), 'room-mls-runtime-reset');
    }

    _requeueTextRoomAfterRoomReset(record, source) {
        if (record.roomType !== 'text' || record.encryptionMode !== 'mls_v2') {
            this._setTextRoomMlsEnrollmentStatus(record, TEXT_ROOM_MLS_ENROLLMENT_STATUSES.NOT_ENROLLED, {
                promise: null,
                reason: BACKGROUND_TEXT_ROOM_MLS_ENROLLMENT_REASON,
                source,
                lastError: null
            });
            return;
        }
        if (!this._textRoomMlsEnrollment.backgroundQueue.includes(record.roomId)) {
            this._textRoomMlsEnrollment.backgroundQueue.push(record.roomId);
        }
        this._setTextRoomMlsEnrollmentStatus(record, TEXT_ROOM_MLS_ENROLLMENT_STATUSES.QUEUED, {
            promise: null,
            reason: BACKGROUND_TEXT_ROOM_MLS_ENROLLMENT_REASON,
            source,
            lastError: null
        });
        this._scheduleTextRoomMlsBackgroundPump(null);
    }

    _onRoomResetFailed({ roomId, error }) {
        const record = this._getTextRoomMlsEnrollmentRecord(roomId);
        this._setTextRoomMlsEnrollmentStatus(record, TEXT_ROOM_MLS_ENROLLMENT_STATUSES.RESET_REQUIRED, {
            promise: null,
            reason: BACKGROUND_TEXT_ROOM_MLS_ENROLLMENT_REASON,
            source: 'room-mls-runtime-reset',
            lastError: {
                message: error?.message || String(error),
                code: error?.code || null
            }
        });
    }

    _onRoomLocalStateLost({ roomId }) {
        this._requeueTextRoomAfterRoomReset(this._getTextRoomMlsEnrollmentRecord(roomId), 'room-mls-local-state-lost');
    }

    _recordOvertakenBySessionReset(record) {
        if (SESSION_RESET_OVERTAKEN_STATUSES.has(record.status)) return true;
        if (record.status === TEXT_ROOM_MLS_ENROLLMENT_STATUSES.FAILED) return RELIST_READMITTED_FAILURE_CODES.has(record.lastError?.code);
        return record.status === TEXT_ROOM_MLS_ENROLLMENT_STATUSES.ACCESS_LOST && record.lastError?.code === E2EE_DEVICE_REVOKED_CODE;
    }

    _onRoomSessionResetStarted({ settled }) {
        const enrollment = this._textRoomMlsEnrollment;
        const generation = enrollment.sessionGeneration;
        for (const record of enrollment.recordsByRoomId.values()) {
            if (!this._recordOvertakenBySessionReset(record)) continue;
            const previousPromise = record.promise;
            record.operationGeneration += 1;
            this._removeTextRoomMlsEnrollmentFromBackgroundQueue(record.roomId);
            const barrier = Promise.allSettled([previousPromise, settled]);
            this._setTextRoomMlsEnrollmentStatus(record, TEXT_ROOM_MLS_ENROLLMENT_STATUSES.REPAIRING, {
                promise: barrier,
                reason: BACKGROUND_TEXT_ROOM_MLS_ENROLLMENT_REASON,
                source: ROOM_SESSION_RESET_SOURCE,
                lastError: null
            });
            barrier.then(() => {
                if (generation !== enrollment.sessionGeneration || record.promise !== barrier
                    || record.status !== TEXT_ROOM_MLS_ENROLLMENT_STATUSES.REPAIRING) return;
                this._requeueTextRoomAfterRoomReset(record, ROOM_SESSION_RESET_SOURCE);
            });
        }
    }

    queueTextRoomMlsEnrollment(rooms, clientId, source = 'room-list') {
        if (!Array.isArray(rooms)) {
            throw new Error('[ClientV2RuntimeManagers] text room MLS enrollment queue requires a room array');
        }
        const normalizedRooms = rooms.map((room, index) => normalizeBackgroundTextRoom(room, index));
        const queuedRoomIds = [];
        const accessRegrantRoomIds = [];
        const readmittedFailureRoomIds = [];
        for (const room of normalizedRooms) {
            const record = this._getTextRoomMlsEnrollmentRecord(room.roomId);
            const hydratesMembershipAuthority = record.membershipAuthority == null;
            this._setTextRoomMlsEnrollmentStatus(record, record.status, {
                roomName: room.name,
                roomType: room.roomType,
                encryptionMode: room.encryptionMode,
                membershipAuthority: room.membershipAuthority,
                isPrivate: room.isPrivate,
                privateRoomKind: room.privateRoomKind
            });
            if (hydratesMembershipAuthority) {
                const mlsGroupManager = this._deps.getMlsGroupManager();
                if (mlsGroupManager) mlsGroupManager.openRoomResetGate(room.roomId);
            }
            if (room.roomType !== 'text' || room.encryptionMode !== 'mls_v2') {
                continue;
            }
            if (record.status === TEXT_ROOM_MLS_ENROLLMENT_STATUSES.RESET_REQUIRED) {
                if (!this._deps.getMlsGroupManager().requestRoomLocalStateResync(room.roomId)) {
                    this._setTextRoomMlsEnrollmentStatus(record, TEXT_ROOM_MLS_ENROLLMENT_STATUSES.WAITING_IDENTITY, {
                        reason: BACKGROUND_TEXT_ROOM_MLS_ENROLLMENT_REASON,
                        source: 'reset-required-listed',
                        lastError: null
                    });
                }
                continue;
            }
            const accessRegrant = record.status === TEXT_ROOM_MLS_ENROLLMENT_STATUSES.ACCESS_LOST;
            const readmittedFailure = record.status === TEXT_ROOM_MLS_ENROLLMENT_STATUSES.FAILED
                && RELIST_READMITTED_FAILURE_CODES.has(record.lastError?.code);
            if (
                !readmittedFailure && (
                record.status === TEXT_ROOM_MLS_ENROLLMENT_STATUSES.READY ||
                record.status === TEXT_ROOM_MLS_ENROLLMENT_STATUSES.RUNNING_BACKGROUND ||
                record.status === TEXT_ROOM_MLS_ENROLLMENT_STATUSES.RUNNING_FOREGROUND ||
                record.status === TEXT_ROOM_MLS_ENROLLMENT_STATUSES.REPAIRING ||
                record.status === TEXT_ROOM_MLS_ENROLLMENT_STATUSES.WAITING_IDENTITY ||
                record.status === TEXT_ROOM_MLS_ENROLLMENT_STATUSES.FAILED ||
                record.status === TEXT_ROOM_MLS_ENROLLMENT_STATUSES.PARKED)
            ) {
                continue;
            }
            if (accessRegrant) {
                record.operationGeneration += 1;
                accessRegrantRoomIds.push(room.roomId);
            }
            if (readmittedFailure) {
                readmittedFailureRoomIds.push(room.roomId);
            }
            if (!this._textRoomMlsEnrollment.backgroundQueue.includes(room.roomId)) {
                this._textRoomMlsEnrollment.backgroundQueue.push(room.roomId);
            }
            this._setTextRoomMlsEnrollmentStatus(record, TEXT_ROOM_MLS_ENROLLMENT_STATUSES.QUEUED, {
                ...(accessRegrant ? { promise: null } : {}),
                reason: BACKGROUND_TEXT_ROOM_MLS_ENROLLMENT_REASON,
                source: accessRegrant ? 'room-directory-access-regrant' : source,
                lastError: null
            });
            queuedRoomIds.push(room.roomId);
        }
        if (queuedRoomIds.length > 0) {
            this._deps.getLogger()?.client?.debug?.('[ClientV2RuntimeManagers] Queued text room mls-rs enrollment', {
                source,
                clientId,
                queuedRoomCount: queuedRoomIds.length,
                queuedRoomIds,
                accessRegrantRoomIds,
                readmittedFailureRoomIds
            });
            this._scheduleTextRoomMlsBackgroundPump(clientId);
        }
        return Object.freeze({
            roomCount: normalizedRooms.length,
            queuedRoomIds
        });
    }

    _scheduleTextRoomMlsBackgroundPump(clientId) {
        const enrollment = this._textRoomMlsEnrollment;
        if (enrollment.scheduled || enrollment.backgroundPumpPromise) {
            return;
        }
        enrollment.scheduled = true;
        const generation = enrollment.sessionGeneration;
        queueMicrotask(() => {
            enrollment.scheduled = false;
            if (generation !== enrollment.sessionGeneration || enrollment.backgroundPumpPromise) {
                return;
            }
            const pumpPromise = this._runTextRoomMlsBackgroundPump(clientId, generation)
                .catch((error) => {
                    if (generation !== enrollment.sessionGeneration) {
                        return;
                    }
                    this._deps.getLogger()?.client?.[workerLossLogLevel(error)]?.('[ClientV2RuntimeManagers] Text room mls-rs background enrollment pump failed', {
                        error: error?.message || String(error),
                        code: error?.code || null,
                        clientId
                    });
                })
                .finally(() => {
                    // A cancelled generation must not clobber the promise or
                    // reschedule work that now belongs to the next session.
                    if (enrollment.backgroundPumpPromise === pumpPromise) {
                        enrollment.backgroundPumpPromise = null;
                    }
                    if (generation === enrollment.sessionGeneration && enrollment.backgroundQueue.length > 0) {
                        this._scheduleTextRoomMlsBackgroundPump(clientId);
                    }
                });
            enrollment.backgroundPumpPromise = pumpPromise;
        });
    }

    cancelTextRoomMlsEnrollment(reason) {
        const enrollment = this._textRoomMlsEnrollment;
        const cancelledQueuedRoomCount = enrollment.backgroundQueue.length;
        const cancelledRecordCount = enrollment.recordsByRoomId.size;
        enrollment.sessionGeneration += 1;
        enrollment.readinessController?.abort();
        enrollment.readinessController = null;
        enrollment.scheduled = false;
        enrollment.backgroundQueue = [];
        enrollment.recordsByRoomId.clear();
        // A pump run parked across an await boundary still holds this promise;
        // dropping the reference lets the next session start its own pump while
        // the generation guard aborts the parked run when it resumes.
        enrollment.backgroundPumpPromise = null;
        if (cancelledQueuedRoomCount > 0 || cancelledRecordCount > 0) {
            this._deps.getLogger()?.client?.debug?.('[ClientV2RuntimeManagers] Cancelled text room mls-rs enrollment session', {
                reason: String(reason ?? 'unspecified'),
                cancelledQueuedRoomCount,
                cancelledRecordCount
            });
        }
    }

         _parkTextRoomMlsEnrollmentForIdentityReplacement(reason) {
        const parkedRoomIds = this._parkTextRoomMlsEnrollmentRecords('identity-replacement-begun', [
            TEXT_ROOM_MLS_ENROLLMENT_STATUSES.ACCESS_LOST,
            TEXT_ROOM_MLS_ENROLLMENT_STATUSES.PARKED,
            TEXT_ROOM_MLS_ENROLLMENT_STATUSES.READY
        ]);
        this._deps.getLogger()?.client?.debug?.('[ClientV2RuntimeManagers] Parked text room mls-rs enrollment for identity replacement', {
            reason: String(reason ?? 'unspecified'),
            parkedRoomCount: parkedRoomIds.length,
            parkedRoomIds
        });
    }

    _parkTextRoomMlsEnrollmentForScopeCustodyLoss(reason) {
        const parkedRoomIds = this._parkTextRoomMlsEnrollmentRecords('scope-custody-lost', [
            TEXT_ROOM_MLS_ENROLLMENT_STATUSES.ACCESS_LOST,
            TEXT_ROOM_MLS_ENROLLMENT_STATUSES.PARKED
        ]);
        for (const roomId of parkedRoomIds) {
            this._deps.retireRoomConversationState({ roomId });
        }
        this._deps.getLogger()?.client?.debug?.('[ClientV2RuntimeManagers] Parked text room mls-rs enrollment for scope custody loss', {
            reason: String(reason ?? 'unspecified'),
            parkedRoomCount: parkedRoomIds.length,
            parkedRoomIds
        });
    }

    _parkTextRoomMlsEnrollmentRecords(source, retainedStatuses) {
        const enrollment = this._textRoomMlsEnrollment;
        enrollment.sessionGeneration += 1;
        enrollment.readinessController?.abort();
        enrollment.readinessController = null;
        enrollment.scheduled = false;
        enrollment.backgroundQueue = [];
        enrollment.backgroundPumpPromise = null;
        const parkedRoomIds = [];
        for (const record of enrollment.recordsByRoomId.values()) {
            if (retainedStatuses.includes(record.status)) {
                continue;
            }
            const previousPromise = record.promise;
            record.operationGeneration += 1;
            const barrier = Promise.resolve(previousPromise).catch(() => {});
            this._setTextRoomMlsEnrollmentStatus(
                record,
                TEXT_ROOM_MLS_ENROLLMENT_STATUSES.WAITING_IDENTITY,
                {
                    promise: barrier,
                    reason: BACKGROUND_TEXT_ROOM_MLS_ENROLLMENT_REASON,
                    source,
                    lastError: null
                }
            );
            barrier.finally(() => {
                if (record.promise === barrier) {
                    record.promise = null;
                }
            });
            parkedRoomIds.push(record.roomId);
        }
        return parkedRoomIds;
    }

    _waitForReadyDeviceIdentityForTextRoomMlsEnrollment(signal = this._getTextRoomMlsReadinessSignal()) {
        if (signal.aborted) return Promise.resolve({ disposition: 'cancelled', owner: signal });
        const deviceIdentityManager = this._deps.getDeviceIdentityManager();
        if (!deviceIdentityManager || typeof deviceIdentityManager.getReadyScope !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] DeviceIdentityManager.getReadyScope() is required for text room MLS enrollment');
        }
        return new Promise((resolve, reject) => {
            let finished = false;
            const finish = (result, failed = false) => {
                if (finished) return; finished = true;
                this._deps.removeGlobalEventListener(E2EE_DEVICE_IDENTITY_READY_EVENT, onIdentityReady);
                signal.removeEventListener('abort', onAbort);
                if (failed) reject(result); else resolve(result);
            };
            const settle = () => {
                if (finished) return true;
                let scope = null;
                try {
                    scope = deviceIdentityManager.getReadyScope();
                } catch (error) {
                    if (error?.code === E2EE_DEVICE_IDENTITY_NOT_READY_CODE) return false;
                    finish(error, true);
                    return true;
                }
                if (!scope) return false;
                if (
                    typeof scope.serverProfileId !== 'string' || !scope.serverProfileId ||
                    typeof scope.userId !== 'string' || !scope.userId ||
                    typeof scope.deviceId !== 'string' || !scope.deviceId
                ) {
                    finish(new Error('[ClientV2RuntimeManagers] ready E2EE device identity scope is missing serverProfileId, userId, or deviceId'), true);
                } else {
                    finish(scope);
                }
                return true;
            };
            const onIdentityReady = () => {
                settle();
            };
            const onAbort = () => finish({ disposition: 'cancelled', owner: signal });
            signal.addEventListener('abort', onAbort);
            this._deps.addGlobalEventListener(E2EE_DEVICE_IDENTITY_READY_EVENT, onIdentityReady);
            if (!settle()) {
                this._deps.getLogger()?.client?.debug?.('[ClientV2RuntimeManagers] Text room MLS enrollment parked until E2EE device identity is ready');
            }
        });
    }

    _settleRefusedTextRoomMlsEnrollment(record, refusal, reason, mode) {
        const status = refusal.code === E2EE_ROOM_AUTHORITY_RETIRED_CODE
            ? TEXT_ROOM_MLS_ENROLLMENT_STATUSES.FAILED
            : TEXT_ROOM_MLS_ENROLLMENT_STATUSES.ACCESS_LOST;
        this._setTextRoomMlsEnrollmentStatus(record, status, {
            reason, source: mode, lastError: { message: refusal.code, code: refusal.code }
        });
        return refusal;
    }

    _runSingleTextRoomMlsEnrollment(record, mode, reason) {
        const mlsGroupManager = this._deps.getMlsGroupManager();
        if (!mlsGroupManager || typeof mlsGroupManager.ensureRoomConversationGroup !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] MLSGroupManager.ensureRoomConversationGroup() is required for text room MLS enrollment');
        }
        record.operationGeneration += 1;
        const lease = Object.freeze({
            sessionGeneration: this._textRoomMlsEnrollment.sessionGeneration,
            operationGeneration: record.operationGeneration
        });
        const startedAtMs = Date.now();
        const runningStatus = mode === 'foreground'
            ? TEXT_ROOM_MLS_ENROLLMENT_STATUSES.RUNNING_FOREGROUND
            : TEXT_ROOM_MLS_ENROLLMENT_STATUSES.RUNNING_BACKGROUND;
        let expectedReadyScope = null;
        const assertOperationLease = (operation) => {
            this._assertRecordOperationLease(record, lease, operation);
            if (!expectedReadyScope) {
                return;
            }
            const currentScope = this._deps.getDeviceIdentityManager()?.getReadyScope?.();
            if (!currentScope) {
                throw this._createStaleOperationError(record.roomId, `${operation} identity scope`);
            }
            if (
                currentScope.serverProfileId !== expectedReadyScope.serverProfileId ||
                currentScope.userId !== expectedReadyScope.userId ||
                currentScope.deviceId !== expectedReadyScope.deviceId
            ) {
                throw this._createStaleOperationError(record.roomId, `${operation} identity scope`);
            }
        };
        const operationPromise = (async () => {
            const deviceIdentityManager = this._deps.getDeviceIdentityManager();
            const readyScope = deviceIdentityManager?.getReadyScope?.() || null;
            if (readyScope) {
                expectedReadyScope = Object.freeze({
                    serverProfileId: readyScope.serverProfileId,
                    userId: readyScope.userId,
                    deviceId: readyScope.deviceId
                });
            }
            assertOperationLease('before ensure');
            const ensure = async () => mlsGroupManager.ensureRoomConversationGroup(record.roomId, {
                reason,
                priority: mode === 'foreground' ? 'foreground' : 'background'
            });
            const result = await ensure().catch(async (error) => {
                if (!isTrustedRootPinStaleOutcome(error)) throw error;
                assertOperationLease('before trust-change relist');
                const listed = await mlsGroupManager.getRoomConversationMlsState(record.roomId);
                assertOperationLease('after trust-change relist');
                if (listed.outcome === 'refused') return listed;
                return ensure();
            });
            assertOperationLease('after ensure');
            if (result.outcome === 'refused') {
                return this._settleRefusedTextRoomMlsEnrollment(record, result, reason, mode);
            }
            const readyGroup = await this._refreshReadyTextRoomMlsState(record, result.value);
            assertOperationLease('after ready state refresh');
            if (readyGroup.outcome === 'refused') {
                return this._settleRefusedTextRoomMlsEnrollment(record, readyGroup, reason, mode);
            }
            this._setTextRoomMlsEnrollmentStatus(record, TEXT_ROOM_MLS_ENROLLMENT_STATUSES.READY, {
                reason,
                source: mode,
                lastError: null
            });
            assertOperationLease('before ready event');
            this._deps.dispatchGlobalEvent(this._deps.createCustomEvent(TEXT_ROOM_MLS_READY_EVENT, {
                detail: {
                    roomId: record.roomId,
                    roomName: record.roomName || null,
                    mode,
                    reason,
                    source: 'client-v2-text-room-mls-enrollment-coordinator',
                    readyAt: new Date().toISOString()
                }
            }));
            this._deps.getLogger()?.client?.debug?.('[ClientV2RuntimeManagers] Text room mls-rs enrollment ready', {
                roomId: record.roomId,
                roomName: record.roomName || null,
                mode,
                reason,
                elapsedMs: Date.now() - startedAtMs
            });
            return readyGroup;
        })().catch((error) => {
            this._assertRecordOperationLease(record, lease, 'enrollment failure', error);
            if (
                error?.code === E2EE_DEVICE_IDENTITY_NOT_READY_CODE ||
                error?.code === ROOM_MLS_OLD_DEVICE_REPLACEMENT_PENDING_CODE
            ) {
                this._setTextRoomMlsEnrollmentStatus(
                    record,
                    TEXT_ROOM_MLS_ENROLLMENT_STATUSES.WAITING_IDENTITY,
                    {
                        reason,
                        source: mode,
                        lastError: {
                            message: error?.message || String(error),
                            code: error.code
                        }
                    }
                );
                throw error;
            }
            if (error?.code === 'E2EE_MAILBOX_TARGETS_EMPTY') {
                this._setTextRoomMlsEnrollmentStatus(record, TEXT_ROOM_MLS_ENROLLMENT_STATUSES.PARKED, {
                    reason,
                    source: mode,
                    lastError: {
                        message: error?.message || String(error),
                        code: error.code
                    }
                });
                throw error;
            }
            const status = error?.code === 'E2EE_CONVERSATION_LOCAL_STATE_LOST' ||
                error?.code === 'E2EE_CONVERSATION_RESET_REQUIRED'
                ? TEXT_ROOM_MLS_ENROLLMENT_STATUSES.RESET_REQUIRED
                : TEXT_ROOM_MLS_ENROLLMENT_STATUSES.FAILED;
            this._setTextRoomMlsEnrollmentStatus(record, status, {
                reason,
                source: mode,
                lastError: {
                    message: error?.message || String(error),
                    code: error?.code || null
                }
            });
            throw error;
        }).finally(() => {
            if (record.promise === operationPromise) {
                record.promise = null;
            }
        });
        this._setTextRoomMlsEnrollmentStatus(record, runningStatus, {
            promise: operationPromise,
            reason,
            source: mode,
            lastError: null
        });
        return operationPromise;
    }

    _cachedTextRoomMlsStateHasSendContextInputs(state, roomId) {
        if (!state || typeof state !== 'object' || Array.isArray(state)) {
            return false;
        }
        const group = state.group;
        const preparedContext = state.preparedContext;
        const identityAuthority = preparedContext?.identityAuthority;
        const membership = state.requesterMembership;
        if (!group || typeof group !== 'object' || Array.isArray(group)) {
            return false;
        }
        if (!preparedContext || typeof preparedContext !== 'object' || Array.isArray(preparedContext)) {
            return false;
        }
        if (!identityAuthority || typeof identityAuthority !== 'object' || Array.isArray(identityAuthority)) {
            return false;
        }
        if (!membership || typeof membership !== 'object' || Array.isArray(membership)) {
            return false;
        }
        return state.roomId === roomId &&
            group.roomId === roomId &&
            Boolean(group.mlsGroupId) &&
            Number.isSafeInteger(Number(group.epoch)) &&
            preparedContext.groupContext?.roomId === roomId &&
            preparedContext.groupContext?.mlsGroupId === group.mlsGroupId &&
            identityAuthority.roomId === roomId &&
            membership.memberState === 'active' &&
            membership.mlsGroupId === group.mlsGroupId;
    }

    _textRoomMlsStateOnEnsuredLineage(state, roomId, expectedGroup) {
        return this._cachedTextRoomMlsStateHasSendContextInputs(state, roomId) &&
            (expectedGroup === null || state.group.mlsGroupId === expectedGroup.mlsGroupId);
    }

    async _refreshReadyTextRoomMlsState(record, expectedGroup = null) {
        const mlsGroupManager = this._deps.getMlsGroupManager();
        if (!mlsGroupManager || typeof mlsGroupManager.getRoomConversationMlsState !== 'function') {
            throw new Error('[ClientV2RuntimeManagers] MLSGroupManager.getRoomConversationMlsState() is required for text room MLS readiness');
        }
        if (expectedGroup !== null && expectedGroup.roomId !== record.roomId) {
            throw new Error('[ClientV2RuntimeManagers] text room MLS ensured group belongs to another room');
        }
        const cachedState = typeof mlsGroupManager.getCachedRoomConversationMlsState === 'function'
            ? mlsGroupManager.getCachedRoomConversationMlsState(record.roomId)
            : null;
        const result = this._textRoomMlsStateOnEnsuredLineage(cachedState, record.roomId, expectedGroup)
            ? roomMlsStateAvailable(cachedState)
            : await mlsGroupManager.getRoomConversationMlsState(record.roomId);
        if (result.outcome === 'refused') return result;
        const state = result.value;
        if (!this._cachedTextRoomMlsStateHasSendContextInputs(state, record.roomId)) {
            throw new Error('[ClientV2RuntimeManagers] text room MLS readiness requires cached send context inputs');
        }
        if (expectedGroup === null) return roomMlsStateAvailable(state.group);
        if (state.group.mlsGroupId !== expectedGroup.mlsGroupId) return roomMlsStateRefused(E2EE_ROOM_AUTHORITY_RETIRED_CODE);
        return roomMlsStateAvailable(Number(state.group.epoch) < Number(expectedGroup.epoch) ? expectedGroup : state.group);
    }

    async _runTextRoomMlsBackgroundPump(clientId, generation) {
        const enrollment = this._textRoomMlsEnrollment;
        const signal = this._getTextRoomMlsReadinessSignal();
        const gatewayState = await this._waitForSocketGatewayAttachedForTextRoomMlsEnrollment(signal);
        if (gatewayState?.disposition === 'cancelled' && gatewayState.owner === signal) return;
        if (generation !== enrollment.sessionGeneration) {
            return;
        }
        const identityScope = await this._waitForReadyDeviceIdentityForTextRoomMlsEnrollment(signal);
        if (identityScope?.disposition === 'cancelled' && identityScope.owner === signal) return;
        if (generation !== enrollment.sessionGeneration) {
            return;
        }
        const workerCount = Math.min(
            BACKGROUND_TEXT_ROOM_MLS_CONCURRENCY,
            Math.max(1, enrollment.backgroundQueue.length)
        );
        this._deps.getLogger()?.client?.debug?.('[ClientV2RuntimeManagers] Text room mls-rs background enrollment pump starting', {
            clientId,
            queuedRoomCount: enrollment.backgroundQueue.length,
            workerCount
        });
        const workerResults = await Promise.allSettled(Array.from({ length: workerCount }, async () => {
            while (generation === enrollment.sessionGeneration && enrollment.backgroundQueue.length > 0) {
                // A user is waiting on a foreground room open: stop starting
                // new background enrollments until it settles, so the single
                // MLS worker/socket pipe drains for the room they clicked.
                if (this._foregroundTextRoomWaiterCount > 0) {
                    await this._waitForForegroundTextRoomIdle();
                    continue;
                }
                const roomId = enrollment.backgroundQueue.shift();
                const record = this._getTextRoomMlsEnrollmentRecord(roomId);
                if (record.status !== TEXT_ROOM_MLS_ENROLLMENT_STATUSES.QUEUED) {
                    continue;
                }
                if (record.roomType === null || record.encryptionMode === null) {
                    const error = new Error(`[ClientV2RuntimeManagers] queued text room MLS enrollment record ${roomId} has no listed room type`);
                    error.code = E2EE_ROOM_MLS_ENROLLMENT_RECORD_UNTYPED_CODE;
                    error.roomId = roomId;
                    this._setTextRoomMlsEnrollmentStatus(record, TEXT_ROOM_MLS_ENROLLMENT_STATUSES.FAILED, {
                        reason: BACKGROUND_TEXT_ROOM_MLS_ENROLLMENT_REASON,
                        source: 'background-pump-untyped-record',
                        lastError: { message: error.message, code: error.code }
                    });
                    throw error;
                }
                if (record.roomType !== 'text' || record.encryptionMode !== 'mls_v2') {
                    this._setTextRoomMlsEnrollmentStatus(record, TEXT_ROOM_MLS_ENROLLMENT_STATUSES.NOT_ENROLLED, {
                        reason: BACKGROUND_TEXT_ROOM_MLS_ENROLLMENT_REASON,
                        source: 'background-pump-non-text-room',
                        lastError: null
                    });
                    this._deps.getLogger()?.client?.debug?.('[ClientV2RuntimeManagers] Text room mls-rs background enrollment skipped a listed non-text room', {
                        roomId,
                        roomType: record.roomType,
                        encryptionMode: record.encryptionMode,
                        clientId
                    });
                    continue;
                }
                try {
                    await this._runSingleTextRoomMlsEnrollment(record, 'background', BACKGROUND_TEXT_ROOM_MLS_ENROLLMENT_REASON);
                } catch (error) {
                    this._deps.getLogger()?.client?.debug?.('[ClientV2RuntimeManagers] Text room mls-rs background enrollment failed for room', {
                        roomId,
                        roomName: record.roomName || null,
                        error: error?.message || String(error),
                        code: error?.code || null,
                        clientId
                    });
                }
            }
        }));
        const workerFailures = workerResults
            .filter((result) => result.status === 'rejected')
            .map((result) => result.reason);
        if (workerFailures.length === 1) {
            throw workerFailures[0];
        }
        if (workerFailures.length > 1) {
            const failedRooms = workerFailures.map((failure) => `${failure.roomId ?? 'no-room'}:${failure.code ?? failure.message}`);
            throw new AggregateError(
                workerFailures,
                `[ClientV2RuntimeManagers] Text room mls-rs background enrollment workers failed for rooms ${failedRooms.join(', ')}`
            );
        }
    }

    _enterForegroundTextRoomWait() {
        this._foregroundTextRoomWaiterCount += 1;
    }

    _leaveForegroundTextRoomWait() {
        this._foregroundTextRoomWaiterCount = Math.max(0, this._foregroundTextRoomWaiterCount - 1);
        if (this._foregroundTextRoomWaiterCount === 0) {
            const waiters = this._foregroundTextRoomIdleWaiters;
            this._foregroundTextRoomIdleWaiters = [];
            for (const resolve of waiters) {
                resolve();
            }
        }
    }

    _waitForForegroundTextRoomIdle() {
        if (this._foregroundTextRoomWaiterCount === 0) {
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            this._foregroundTextRoomIdleWaiters.push(resolve);
        });
    }

    async ensureTextRoomMlsReadyForForeground(roomId, reason = 'foreground-text-room-mls-enrollment') {
        this._enterForegroundTextRoomWait();
        try {
            return await this._ensureTextRoomMlsReadyForForeground(roomId, reason);
        } finally {
            this._leaveForegroundTextRoomWait();
        }
    }

    async _ensureTextRoomMlsReadyForForeground(roomId, reason = 'foreground-text-room-mls-enrollment') {
        const normalizedRoomId = (roomId ?? '');
        if (!normalizedRoomId) {
            throw new Error('[ClientV2RuntimeManagers] foreground text room MLS enrollment requires roomId');
        }
        const record = this._getTextRoomMlsEnrollmentRecord(normalizedRoomId);
        const sessionGeneration = this._textRoomMlsEnrollment.sessionGeneration;
        do {
            while (record.promise) {
                this._removeTextRoomMlsEnrollmentFromBackgroundQueue(normalizedRoomId);
                const settled = this._settledForegroundTextRoomMlsGroup(record);
                if (settled) {
                    return await settled;
                }
                const pending = record.promise;
                if (record.status === TEXT_ROOM_MLS_ENROLLMENT_STATUSES.RUNNING_BACKGROUND ||
                    record.status === TEXT_ROOM_MLS_ENROLLMENT_STATUSES.RUNNING_FOREGROUND) {
                    const operationGeneration = record.operationGeneration;
                    const [joined] = await Promise.allSettled([this._joinActiveTextRoomMlsEnrollment(record, reason)]);
                    if (!this._isRecordSessionCurrent(record, sessionGeneration)) {
                        throw this._createStaleOperationError(normalizedRoomId, 'foreground joined work');
                    }
                    if (record.operationGeneration !== operationGeneration) continue;
                    if (joined.status === 'rejected') throw joined.reason;
                    return joined.value;
                }
                await Promise.resolve(pending).catch(() => {});
                if (!this._isRecordSessionCurrent(record, sessionGeneration)) {
                    throw this._createStaleOperationError(normalizedRoomId, 'foreground barrier');
                }
                if (record.promise === pending) break;
            }
            if (!this._isRecordSessionCurrent(record, sessionGeneration)) {
                throw this._createStaleOperationError(normalizedRoomId, 'foreground continuation');
            }
            this._removeTextRoomMlsEnrollmentFromBackgroundQueue(normalizedRoomId);
            const settled = this._settledForegroundTextRoomMlsGroup(record);
            if (settled) return await settled;
        } while (this._runSingleTextRoomMlsEnrollment(record, 'foreground', reason));
    }

    _settledForegroundTextRoomMlsGroup(record) {
        if (record.status === TEXT_ROOM_MLS_ENROLLMENT_STATUSES.ACCESS_LOST) {
            return Promise.resolve(Object.freeze({ outcome: 'refused', code: record.lastError.code }));
        }
        if (record.status !== TEXT_ROOM_MLS_ENROLLMENT_STATUSES.READY) {
            return null;
        }
        const mlsGroupManager = this._deps.getMlsGroupManager();
        const cachedState = typeof mlsGroupManager?.getCachedRoomConversationMlsState === 'function'
            ? mlsGroupManager.getCachedRoomConversationMlsState(record.roomId)
            : null;
        if (this._cachedTextRoomMlsStateHasSendContextInputs(cachedState, record.roomId)) {
            return Promise.resolve(Object.freeze({ outcome: 'available', value: cachedState.group }));
        }
        return this._refreshReadyTextRoomMlsState(record);
    }

    async _joinActiveTextRoomMlsEnrollment(record, reason) {
        const previousStatus = record.status;
        const startedAtMs = Date.now();
        try {
            const result = await record.promise;
            this._deps.getLogger()?.client?.debug?.('[ClientV2RuntimeManagers] Foreground text room mls-rs enrollment joined active work', {
                roomId: record.roomId,
                previousStatus,
                reason,
                elapsedMs: Date.now() - startedAtMs
            });
            return result;
        } catch (error) {
            this._deps.getLogger()?.client?.debug?.('[ClientV2RuntimeManagers] Foreground text room mls-rs enrollment joined failed work', {
                roomId: record.roomId,
                previousStatus,
                reason,
                elapsedMs: Date.now() - startedAtMs,
                error: error?.message || String(error),
                code: error?.code || null
            });
            throw error;
        }
    }

    getTextRoomMlsEnrollmentDiagnostics() {
        return Object.freeze({
            source: 'client-v2-text-room-mls-enrollment-coordinator',
            statuses: Object.freeze({ ...TEXT_ROOM_MLS_ENROLLMENT_STATUSES }),
            queuedRoomIds: Object.freeze([...this._textRoomMlsEnrollment.backgroundQueue]),
            backgroundRunning: Boolean(this._textRoomMlsEnrollment.backgroundPumpPromise),
            rooms: Object.freeze([...this._textRoomMlsEnrollment.recordsByRoomId.values()].map((record) => Object.freeze({
                roomId: record.roomId,
                roomName: record.roomName || null,
                operationGeneration: record.operationGeneration,
                roomType: record.roomType,
                encryptionMode: record.encryptionMode,
                membershipAuthority: record.membershipAuthority,
                isPrivate: record.isPrivate,
                privateRoomKind: record.privateRoomKind,
                status: record.status,
                reason: record.reason,
                source: record.source,
                lastError: record.lastError,
                updatedAt: record.updatedAt
            })))
        });
    }
}
