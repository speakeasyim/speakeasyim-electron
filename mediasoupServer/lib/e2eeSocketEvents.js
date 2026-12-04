import { SocketClientError } from './SocketClientError.js';
import Logger from './Logger.js';
import { sendSocketMessage } from './socketMessageUtils.js';
import { peerConnections } from './mediasoup/peerManager.js';
import { evaluateRoomAccess } from './conversationAccessService.js';
import { db } from './kyselyDb.js';
import { runAuthorityWriteTransaction } from './e2eeDelivery/transactionInfra.js';

const logger = new Logger('E2eeSocketEvents');
const socketDeviceBindings = new WeakMap();
const deviceSockets = new Map();
const socketDeviceOwners = new WeakMap();
const CLOSE_REARMED_DEVICE_EVENTS = new Set(['e2eeRoomLeafRemovalRequired']);

function normalizeUserId(userId) {
  if (typeof userId !== 'string') {
    throw new Error('E2EE socket event userId is required');
  }
  const normalized = userId;
  if (!normalized) {
    throw new Error('E2EE socket event userId is required');
  }
  return normalized;
}

function normalizeDeviceId(deviceId) {
  if (typeof deviceId !== 'string') {
    throw new Error('E2EE socket event deviceId is required');
  }
  const normalized = deviceId;
  if (!normalized) {
    throw new Error('E2EE socket event deviceId is required');
  }
  return normalized;
}

function normalizeEventName(eventName) {
  if (typeof eventName !== 'string') {
    throw new Error('E2EE socket event name is required');
  }
  const normalized = eventName.trim();
  if (!normalized) {
    throw new Error('E2EE socket event name is required');
  }
  return normalized;
}

function dispatchE2eeEventToSocket(socket, payload, event) {
  const owner = socketDeviceOwners.get(socket);
  if (!owner || owner.retired || socket.readyState !== 1) return 'recipient-retired';
  const details = { event, socketId: socket.id };
  const write = sendSocketMessage(socket, payload).then(() => 'written', error => {
    if (socket.readyState !== 1) {
      logger.debug('E2EE event write settled on a retired recipient socket', { ...details, code: error?.code ?? null });
      return 'recipient-retired';
    }
    logger.warn('E2EE event write to a recipient socket failed; terminating it so it resynchronises on reconnect', { ...details, code: error?.code ?? null });
    socket.terminate();
    return 'recipient-terminated';
  });
  owner.outbound.add(write);
  void write.then(() => owner.outbound.delete(write));
  return 'dispatched';
}

export async function broadcastE2eeEventToUser({ userId, event, data }) {
  const normalizedUserId = normalizeUserId(userId);
  const normalizedEvent = normalizeEventName(event);
  const payload = JSON.stringify({
    event: normalizedEvent,
    data
  });
  let dispatchedSocketCount = 0;

  for (const peer of peerConnections.values()) {
    const socket = peer?.socket || null;
    const peerUserId = typeof peer?.user?.id === 'string' ? peer.user.id : '';
    if (peerUserId !== normalizedUserId || !socket || socket.readyState !== 1) {
      continue;
    }

    if (dispatchE2eeEventToSocket(socket, payload, normalizedEvent) === 'dispatched') dispatchedSocketCount += 1;
  }


  if (logger.debug.enabled) {
    logger.debug('Broadcasted E2EE event to user sockets', {
      event: normalizedEvent,
      dispatchedSocketCount
    });
  }

  return Object.freeze({ outcome: 'dispatched', dispatchedSocketCount });
}

export function initializeE2eeSocketDeviceOwner(socket) {
  if (!socketDeviceOwners.has(socket)) {
    socketDeviceOwners.set(socket, { retired: false, pending: new Set(), outbound: new Set(), failures: [], retirement: null, retirementFailure: null });
  }
  return socketDeviceOwners.get(socket);
}

export function observeSocketDeviceWork(owner, work) {
  owner.pending.add(work);
  void work.then(() => owner.pending.delete(work), error => {
    owner.pending.delete(work);
    owner.failures.push(error);
  });
  return work;
}

function removeSocketDeviceBinding(socket, binding) {
  if (!binding) return false;
  socketDeviceBindings.delete(socket);
  const sockets = deviceSockets.get(binding.deviceId);
  if (!sockets) return false;
  sockets.delete(socket);
  if (sockets.size > 0) return false;
  deviceSockets.delete(binding.deviceId);
  return true;
}

export function retireE2eeSocketDevice(socket) {
  const owner = initializeE2eeSocketDeviceOwner(socket);
  if (owner.retirement) return owner.retirement;
  owner.retired = true;
  observeSocketDeviceWork(owner, Promise.resolve().then(() => socket.terminate()));
  const binding = socketDeviceBindings.get(socket);
  if (removeSocketDeviceBinding(socket, binding)) {
    observeSocketDeviceWork(owner, Promise.resolve().then(() => db()
      .updateTable('e2ee_devices')
      .set({ last_seen_at: new Date() })
      .where('device_id', '=', binding.deviceId)
      .executeTakeFirst()));
  }
  owner.retirement = (async () => {
    await Promise.allSettled([...owner.pending, ...owner.outbound]);
    if (owner.failures.length) throw new AggregateError(owner.failures, 'E2EE socket device retirement failed');
  })();
  void owner.retirement.catch(error => { owner.retirementFailure = error; });
  return owner.retirement;
}

export async function rememberE2eeSocketDevice({
  socket,
  userId,
  deviceId
}) {
  const connection = initializeE2eeSocketDeviceOwner(socket);
  if (connection.retired) return { status: 'connection-retired' };
  const work = (async () => {
    const normalizedUserId = normalizeUserId(userId);
    const normalizedDeviceId = normalizeDeviceId(deviceId);
    const previousBinding = socketDeviceBindings.get(socket);
    const isNewDeviceBinding = previousBinding?.deviceId !== normalizedDeviceId
      || previousBinding?.userId !== normalizedUserId;
    if (isNewDeviceBinding) {
      await runAuthorityWriteTransaction(async (trx) => {
        const owner = await trx
          .selectFrom('e2ee_devices')
          .select(['user_id'])
          .where('device_id', '=', normalizedDeviceId)
          .where('user_id', '=', normalizedUserId)
          .executeTakeFirst();
        if (!owner) {
          throw new SocketClientError('E2EE_DEVICE_NOT_REGISTERED', 'This device is not registered to your account.');
        }
        if (connection.retired) return;
        await trx
          .updateTable('e2ee_devices')
          .set({ last_seen_at: new Date() })
          .where('device_id', '=', normalizedDeviceId)
          .executeTakeFirst();
      });
      if (connection.retired) return { status: 'connection-retired' };
    }
    if (previousBinding?.deviceId && previousBinding.deviceId !== normalizedDeviceId) {
      removeSocketDeviceBinding(socket, previousBinding);
    }
    socketDeviceBindings.set(socket, {
      userId: normalizedUserId,
      deviceId: normalizedDeviceId
    });
    if (!deviceSockets.has(normalizedDeviceId)) {
      deviceSockets.set(normalizedDeviceId, new Set());
    }
    deviceSockets.get(normalizedDeviceId).add(socket);
    socket.e2eeUserId = normalizedUserId;
    socket.e2eeDeviceId = normalizedDeviceId;
    for (const [peerId, peer] of peerConnections.entries()) {
      if (peer?.socket !== socket) {
        continue;
      }
      peer.e2eeUserId = normalizedUserId;
      peer.e2eeDeviceId = normalizedDeviceId;
      peerConnections.set(peerId, peer);
    }
    if (isNewDeviceBinding) {
      const module = await import('./e2eeDelivery/deviceLeafRemoval.js');
      if (connection.retired) return { status: 'connection-retired' };
      await module.publishRoomLeafRemovalRequirementsForDevice({ deviceId: normalizedDeviceId, roomIds: [] });
      if (connection.retired) return { status: 'connection-retired' };
    }
    return { status: 'ready' };
  })();
  connection.pending.add(work);
  try {
    return await work;
  } finally {
    connection.pending.delete(work);
  }
}

export function listConnectedE2eeDevices() {
  const devices = [];
  for (const [deviceId, sockets] of deviceSockets) {
    const socket = [...sockets].find((candidate) => candidate?.readyState === 1 && socketDeviceBindings.get(candidate)?.deviceId === deviceId);
    if (socket) devices.push({ userId: socketDeviceBindings.get(socket).userId, deviceId });
  }
  return devices;
}

export function getConnectedE2eeDeviceConnectionIds() {
  return new Map([...deviceSockets].map(([deviceId, sockets]) => [deviceId, [...sockets].map((socket) => socket.id)]));
}

export async function broadcastE2eeEventToDevice({ deviceId, event, data }) {
  const normalizedDeviceId = normalizeDeviceId(deviceId);
  const normalizedEvent = normalizeEventName(event);
  const payload = JSON.stringify({
    event: normalizedEvent,
    data
  });
  let dispatchedSocketCount = 0;
  const sockets = deviceSockets.get(normalizedDeviceId);

  if (sockets) {
    for (const socket of sockets) {
      if (!socket || socket.readyState !== 1) {
        sockets.delete(socket);
        continue;
      }
      const binding = socketDeviceBindings.get(socket);
      if (binding?.deviceId !== normalizedDeviceId) {
        sockets.delete(socket);
        continue;
      }
      if (dispatchE2eeEventToSocket(socket, payload, normalizedEvent) === 'dispatched') dispatchedSocketCount += 1;
    }
    if (sockets.size === 0) {
      deviceSockets.delete(normalizedDeviceId);
    }
  }


  if (dispatchedSocketCount === 0 && !CLOSE_REARMED_DEVICE_EVENTS.has(normalizedEvent) && logger.warn.enabled) {
    logger.warn('Broadcasted E2EE event to no device sockets', {
      event: normalizedEvent,
      deviceId: normalizedDeviceId
    });
  } else if (logger.debug.enabled) {
    logger.debug('Broadcasted E2EE event to device sockets', {
      event: normalizedEvent,
      deviceId: normalizedDeviceId,
      dispatchedSocketCount
    });
  }

  return Object.freeze({ outcome: 'dispatched', dispatchedSocketCount });
}

export async function broadcastE2eeEventToCommittedMailboxTargets({
  targets,
  event,
  data,
  excludeSocket = null
}) {
  if (!Array.isArray(targets)) {
    throw new Error('committed mailbox targets must be an array');
  }
  const normalizedEvent = normalizeEventName(event);
  const payload = JSON.stringify({
    event: normalizedEvent,
    data
  });
  let delivered = 0;
  const failures = [];

  for (const target of targets) {
    const deviceId = normalizeDeviceId(target?.deviceId);
    const sockets = deviceSockets.get(deviceId);
    if (!sockets) {
      continue;
    }
    for (const socket of sockets) {
      if (socket === excludeSocket) {
        continue;
      }
      if (!socket || socket.readyState !== 1) {
        sockets.delete(socket);
        continue;
      }
      const binding = socketDeviceBindings.get(socket);
      if (binding?.deviceId !== deviceId) {
        sockets.delete(socket);
        continue;
      }
      try {
        await sendSocketMessage(socket, payload);
        delivered += 1;
      } catch (error) {
        failures.push({ deviceId, error });
      }
    }
    if (sockets.size === 0) {
      deviceSockets.delete(deviceId);
    }
  }

  if (failures.length > 0) {
    const failedTargetCount = new Set(failures.map((failure) => failure.deviceId)).size;
    const error = new AggregateError(
      failures.map((failure) => failure.error),
      `Failed to broadcast ${normalizedEvent} to ${failedTargetCount} committed mailbox target device(s)`
    );
    error.code = 'E2EE_COMMITTED_MAILBOX_FANOUT_FAILED';
    error.event = normalizedEvent;
    error.failedTargetCount = failedTargetCount;
    error.failedDeviceIds = [...new Set(failures.map((failure) => failure.deviceId))];
    throw error;
  }

  return delivered;
}

export function hasOpenE2eeDeviceSocket(deviceId) {
  return [...(deviceSockets.get(normalizeDeviceId(deviceId)) ?? [])].some((socket) => socket?.readyState === 1);
}

export async function broadcastE2eeRoomEventToDevice({
  roomId,
  accessRoomId = roomId,
  userId,
  deviceId,
  membershipGeneration,
  event,
  data,
  action = 'read',
  surface = 'e2ee_room_socket_send'
}) {
  const access = await evaluateRoomAccess({
    userId,
    roomId: accessRoomId,
    action,
    surface
  });
  if (!access.allowed) {
    return 0;
  }
  if (access.policy?.roomIsPrivate === true) {
    const expectedGeneration = Number(membershipGeneration);
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1) {
      throw new Error('private room socket send requires membershipGeneration');
    }
    if (Number(access.policy.membershipGeneration) !== expectedGeneration) {
      return 0;
    }
  }
  return broadcastE2eeEventToDevice({ deviceId, event, data });
}

export default {
  broadcastE2eeEventToUser,
  broadcastE2eeEventToDevice,
  broadcastE2eeEventToCommittedMailboxTargets,
  broadcastE2eeRoomEventToDevice
};
