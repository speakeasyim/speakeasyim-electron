import Logger from './Logger.js';
import { sendSocketMessage } from './socketMessageUtils.js';

const logger = new Logger('RoomPostAckConvergence');

export async function sendRoomPostAckMessages({ sockets, message }) {
    if (!Array.isArray(sockets)) {
        throw new TypeError('room post-ack sockets must be an array');
    }
    const results = await Promise.allSettled(sockets.map((socket) => sendSocketMessage(socket, message)));
    const failures = results.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
    if (failures.length > 0) {
        throw new AggregateError(failures, `Failed to deliver ${failures.length} room post-ack message(s)`);
    }
}

export function prepareRoomPostAckConvergence({ operation, roomId, tasks }) {
    if (typeof operation !== 'string' || operation.length === 0) {
        throw new TypeError('room post-ack operation must be a non-empty string');
    }
    if (typeof roomId !== 'string' || roomId.length === 0) {
        throw new TypeError('room post-ack roomId must be a non-empty string');
    }
    if (!Array.isArray(tasks) || tasks.some((task) => typeof task !== 'function')) {
        throw new TypeError('room post-ack tasks must be a function array');
    }
    const convergenceTasks = [...tasks];
    return () => {
        setImmediate(async () => {
            const results = await Promise.allSettled(convergenceTasks.map((task) => Promise.resolve().then(task)));
            const failures = results.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
            if (failures.length > 0) {
                logger.error('Room post-ack convergence failed', {
                    operation,
                    roomId,
                    failureCount: failures.length,
                    errors: failures.map((error) => error?.message || String(error))
                });
            }
        });
    };
}
