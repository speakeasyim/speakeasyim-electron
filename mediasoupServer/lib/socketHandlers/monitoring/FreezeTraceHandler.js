/**
 * Handler for requesting the freeze trace event ring buffer.
 *
 * Collects transportBweTrace, producerTrace, and consumerTrace events from
 * all rooms and returns the buffered events on request.
 *
 * Gated by ENABLE_FREEZE_TRACE_EVENTS=1 on the server.
 * Auth model mirrors ServerMediaStatsHandler.
 */

import { BaseHandler } from '../base/BaseHandler.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';
import { allRooms } from '../../mediasoup/roomManager.js';

const TRACE_BUFFER_MAX = 500;
let traceBuffer = [];
const attachedRoomIds = new Set();

function pushTrace(entry) {
    traceBuffer.push(entry);
    if (traceBuffer.length > TRACE_BUFFER_MAX) {
        traceBuffer = traceBuffer.slice(-TRACE_BUFFER_MAX);
    }
}

function attachRoomTraceListeners(room) {
    const roomId = room._core?.roomId;
    if (!roomId || attachedRoomIds.has(roomId)) return;

    const core = room._core;

    core.on('transportBweTrace', (data) => pushTrace({ ...data, roomId, source: 'transport' }));
    core.on('producerTrace', (data) => pushTrace({ ...data, roomId, source: 'producer' }));
    core.on('consumerTrace', (data) => pushTrace({ ...data, roomId, source: 'consumer' }));

    attachedRoomIds.add(roomId);
}

/**
 * Rescan allRooms and attach listeners to any new rooms.
 * Same pattern as ServerMediaStatsHandler.setupRoomStatsListeners().
 */
function ensureRoomListeners() {
    for (const [roomId, room] of allRooms) {
        if (!attachedRoomIds.has(roomId)) {
            attachRoomTraceListeners(room);
        }
    }
}

export function getFreezeTraceBuffer() {
    return traceBuffer.slice();
}

export class FreezeTraceHandler extends BaseHandler {
    constructor() {
        super();

        this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_MONITORING_CONTROL;
        this.requireAuth = true;
        this.requiredPermissions = ['system.view_admin_panel'];
        this.auditLog = true;

        this.metadata = {
            description: 'Request the freeze trace event ring buffer (BWE, NACK, PLI, FIR)',
            version: '1.0.0',
            category: 'monitoring'
        };
    }

    async validateMessage(message, context) {
        await super.validateMessage(message, context);

        if (message.data && typeof message.data !== 'object') {
            throw new Error('Invalid request data');
        }
    }

    async execute(socket, message, context) {
        // Rescan rooms on each request to pick up newly created rooms
        ensureRoomListeners();

        const buffer = getFreezeTraceBuffer();
        const enabled = process.env.ENABLE_FREEZE_TRACE_EVENTS === '1';

        await this.sendSuccess(socket, {
            event: 'freezeTraceBuffer',
            data: {
                enabled,
                sampleCount: buffer.length,
                samples: buffer
            },
            id: message.id
        });

        return {
            success: true,
            enabled,
            sampleCount: buffer.length
        };
    }
}

export default FreezeTraceHandler;
