import { allRooms } from './mediasoup/roomManager.js';
import { getPeerEntriesByUserId } from './mediasoup/peerManager.js';
import callManager from './callManager.js';
import { ejectUserFromConversationCall } from './socketHandlers/call/ConversationCallHandlers.js';
import { logAuthorityDecisionNow } from './authorityDecisionLog.js';
import { afterAuthorityCommit } from './e2eeDelivery/transactionInfra.js';
import { clearUserPermissionCache } from './rbac.js';
import Logger from './Logger.js';

const MEDIA_FORWARDING_CUTOFF_DEPENDENCIES = Object.freeze([
  'allRooms',
  'getPeerEntriesByUserId',
  'callManager',
  'ejectUserFromConversationCall',
  'logAuthorityDecisionNow',
  'afterAuthorityCommit',
  'logger'
]);

export function createMediaForwardingCutoff(dependencies) {
  for (const name of MEDIA_FORWARDING_CUTOFF_DEPENDENCIES) {
    if (!dependencies?.[name]) throw new TypeError(`createMediaForwardingCutoff requires ${name}`);
  }
  const { callManager: calls, logger } = dependencies;

  function reportStopFailure(stage, { roomId, userId, deviceId = null }, reason, error) {
    logger.error('Media forwarding stop failed', { stage, roomId, userId, deviceId, reason, error: error?.message || String(error) });
    dependencies.logAuthorityDecisionNow('emitted', { event: 'media_forwarding_stop_failed', stage, roomId, userId, deviceId, reason });
  }

  function userPeerIdsIn(sfuRoom, userId) {
    return dependencies.getPeerEntriesByUserId(userId).filter(({ peerId }) => sfuRoom._peers.has(peerId)).map(({ peerId }) => peerId);
  }

  function logStopped({ roomId, userId, deviceId = null }, sfuRoomId, reason, closedPeerCount) {
    dependencies.logAuthorityDecisionNow('emitted', { event: 'media_forwarding_stopped', roomId, sfuRoomId, userId, deviceId, reason, closedPeerCount: String(closedPeerCount) });
  }

  function userWatchesIn(sfuRoom, userId) {
    const capturedWatches = sfuRoom.captureRevocationRuntimeTargets(userId, []);
    return capturedWatches.ghosts.length + capturedWatches.attempts.length > 0;
  }

  function roomsHoldingUser(userId) {
    return [...dependencies.allRooms.entries()]
      .filter(([, sfuRoom]) => sfuRoom._isTextOnly !== true
        && (userPeerIdsIn(sfuRoom, userId).length > 0 || userWatchesIn(sfuRoom, userId)));
  }

  function announcePeerClosure(sfuRoom, peerIds, target, reason) {
    return Promise.all(peerIds.map((peerId) => sfuRoom.notifyPeer(peerId, 'peerClosed', { peerId, reason })
      .then(() => null, (error) => {
        reportStopFailure('notify_peer', target, reason, error);
        return { stage: 'notify_peer', error };
      })));
  }

  function captureRoomClosure(target) {
    const sfuRoom = dependencies.allRooms.get(target.roomId);
    if (!sfuRoom || sfuRoom._isTextOnly === true) return null;
    const peerIds = userPeerIdsIn(sfuRoom, target.userId);
    return { target, sfuRoom, peerIds, runtimeTargets: sfuRoom.captureRevocationRuntimeTargets(target.userId, peerIds) };
  }

  async function stopRoomForwarding({ target, sfuRoom, peerIds, runtimeTargets }, reason) {
    try {
      await sfuRoom.enforceRevocationMediaCutoffForUser(target.userId, peerIds, reason, runtimeTargets);
      return [];
    } catch (error) {
      reportStopFailure('close_peer', target, reason, error);
      return [{ stage: 'close_peer', error }];
    }
  }

  async function settleRoomAnnouncement({ target, sfuRoom, peerIds, sent }, reason, cutoffFailures) {
    const failures = (await sent).filter(Boolean);
    if (failures.length === 0 && cutoffFailures.length === 0) {
      logStopped(target, target.roomId, reason, peerIds.filter((id) => !sfuRoom._peers.has(id)).length);
    }
    return failures;
  }

  function captureCallForwarding(target, reason) {
    try {
      const call = calls.getCallByRoomId(target.roomId);
      if (!call) return { target, call: null };
      const callRoom = dependencies.allRooms.get(call.sfuRoomId);
      const expectedPeers = callRoom ? dependencies.getPeerEntriesByUserId(target.userId).filter(({ peerId }) => callRoom._peers.has(peerId)) : [];
      const peerIds = expectedPeers.map(({ peerId }) => peerId);
      return { target, call, callRoom, expectedPeers, peerIds,
        runtimeTargets: callRoom ? callRoom.captureRevocationRuntimeTargets(target.userId, peerIds) : undefined };
    } catch (error) {
      reportStopFailure('call_ejection', target, reason, error);
      return { target, failure: { status: 'failed-retained', failures: [{ stage: 'call_ejection', error }] } };
    }
  }

  async function stopCallForwarding({ target, call, expectedPeers, runtimeTargets, failure }, reason) {
    if (failure) return failure;
    if (!call) return { status: 'target-gone', failures: [] };
    try {
      const ejection = await dependencies.ejectUserFromConversationCall({
        conversationRoomId: target.roomId, userId: target.userId, expectedCall: call, expectedPeers,
        runtimeTargets
      });
      if (ejection.status === 'failed-retained') {
        for (const failure of ejection.failures) reportStopFailure(failure.stage, target, reason, failure.error);
      } else {
        logStopped(target, call.sfuRoomId, reason, ejection.closedCallPeerCount);
      }
      return ejection;
    } catch (error) {
      reportStopFailure('call_ejection', target, reason, error);
      return { status: 'failed-retained', failures: [{ stage: 'call_ejection', error }] };
    }
  }

  function resolveUserTargets(targets) {
    const resolved = [];
    for (const target of targets) {
      if (target.roomId !== null) {
        resolved.push(target);
        continue;
      }
      for (const [sfuRoomId, sfuRoom] of roomsHoldingUser(target.userId)) {
        resolved.push({ roomId: sfuRoom._isCallRoom ? sfuRoom._conversationRoomId : sfuRoomId, userId: target.userId });
      }
    }
    return resolved;
  }

  async function stopForwardingForUsers({ targets, reason }) {
    for (const userId of new Set(targets.map((target) => target.userId))) clearUserPermissionCache(userId);
    for (const target of targets) calls.invalidateConversationCallAdmissions(target);
    const uniqueTargets = [...new Map(resolveUserTargets(targets).map((target) => [`${target.roomId}\u0000${target.userId}`, target])).values()];
    const rooms = uniqueTargets.map((target) => captureRoomClosure(target)).filter(Boolean);
    const callTargets = uniqueTargets.map((target) => captureCallForwarding(target, reason));
    for (const { sfuRoom, runtimeTargets } of rooms) sfuRoom.fenceRevocationRuntimeTargets(runtimeTargets);
    for (const { callRoom, runtimeTargets } of callTargets) {
      if (callRoom) callRoom.fenceRevocationRuntimeTargets(runtimeTargets);
    }
    for (const room of rooms) room.sent = announcePeerClosure(room.sfuRoom, room.peerIds, room.target, reason);
    const callStops = callTargets.map((target) => stopCallForwarding(target, reason));
    const roomStops = rooms.map(async (room) => {
      const cutoffFailures = await stopRoomForwarding(room, reason);
      const announcementFailures = await settleRoomAnnouncement(room, reason, cutoffFailures);
      return [...cutoffFailures, ...announcementFailures];
    });
    const callResults = await Promise.all(callStops);
    const roomFailures = await Promise.all(roomStops);
    const failures = [...callResults.flatMap((result) => result.failures), ...roomFailures.flat()];
    return { status: failures.length > 0 ? 'failed-retained' : 'applied', failures, callResults };
  }

  async function stopForwardingForDevice({ roomId, userId, deviceId, reason }) {
    clearUserPermissionCache(userId);
    const mediaRooms = [...dependencies.allRooms.entries()].filter(([, sfuRoom]) => sfuRoom._isTextOnly !== true);
    const plans = [];
    for (const [sfuRoomId, sfuRoom] of mediaRooms) {
      const target = { roomId: sfuRoom._isCallRoom ? sfuRoom._conversationRoomId : sfuRoomId, userId, deviceId };
      if (roomId !== null && target.roomId !== roomId) continue;
      const peerIds = dependencies.getPeerEntriesByUserId(userId)
        .filter(({ peerId, peer }) => sfuRoom._peers.has(peerId) && peer?.socket?.e2eeDeviceId === deviceId)
        .map(({ peerId }) => peerId);
      const capturedWatches = sfuRoom.captureDeviceRevocationRuntimeTargets(userId, deviceId, peerIds);
      const capturedWatchCount = capturedWatches.ghosts.length + capturedWatches.attempts.length;
      if (peerIds.length === 0 && capturedWatchCount === 0) continue;
      plans.push({ sfuRoomId, sfuRoom, target, peerIds, capturedWatches });
    }
    for (const { sfuRoom, capturedWatches } of plans) sfuRoom.fenceRevocationRuntimeTargets(capturedWatches);
    for (const plan of plans) plan.sent = announcePeerClosure(plan.sfuRoom, plan.peerIds, plan.target, reason);
    const results = await Promise.all(plans.map(async ({ sfuRoomId, sfuRoom, target, peerIds, capturedWatches, sent }) => {
      const failures = [];
      try {
        await sfuRoom.enforceRevocationMediaCutoffForDevice(peerIds, capturedWatches, reason);
      } catch (error) {
        reportStopFailure('close_peer', target, reason, error);
        failures.push({ stage: 'close_peer', error });
      }
      failures.push(...(await sent).filter(Boolean));
      if (failures.length === 0) {
        logStopped(target, sfuRoomId, reason, peerIds.filter((id) => !sfuRoom._peers.has(id)).length);
      }
      return failures;
    }));
    const failures = results.flat();
    return { status: failures.length > 0 ? 'failed-retained' : 'applied', failures };
  }

  function stopForwardingAfterCommit(trx, { targets, reason }) {
    if (targets.length === 0) return;
    dependencies.afterAuthorityCommit(trx, () => {
      void stopForwardingForUsers({ targets, reason }).catch((error) => {
        for (const target of targets) reportStopFailure('stop', target, reason, error);
      });
    });
  }

  function stopDeviceForwardingAfterCommit(trx, { devices, reason }) {
    if (devices.length === 0) return;
    dependencies.afterAuthorityCommit(trx, () => {
      for (const { roomId, userId, deviceId } of devices) {
        void stopForwardingForDevice({ roomId, userId, deviceId, reason }).catch((error) => {
          reportStopFailure('stop', { roomId, userId, deviceId }, reason, error);
        });
      }
    });
  }

  return { stopForwardingForUsers, stopForwardingForDevice, stopForwardingAfterCommit, stopDeviceForwardingAfterCommit };
}

const mediaForwardingCutoff = createMediaForwardingCutoff({
  allRooms,
  getPeerEntriesByUserId,
  callManager,
  ejectUserFromConversationCall,
  logAuthorityDecisionNow,
  afterAuthorityCommit,
  logger: new Logger('MediaForwardingCutoff')
});

export const { stopForwardingForUsers, stopForwardingForDevice, stopForwardingAfterCommit, stopDeviceForwardingAfterCommit } = mediaForwardingCutoff;
