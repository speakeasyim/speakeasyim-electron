import { createRoomMlsError } from './errors.js';

export function verifyActiveMembersAgainstIdentityAuthority(state) {
    if (!state.group || !state.preparedContext?.identityAuthority) {
        throw createRoomMlsError('active member authority verification requires current group and identity authority');
    }
    if (state.activeMembers.length === 0) {
        throw createRoomMlsError('activeMembers cannot be empty for a current room MLS group');
    }
    const devicesById = new Map(
        state.preparedContext.identityAuthority.devices.map((device) => [device.deviceId, device])
    );
    for (const member of state.activeMembers) {
        const authorityDevice = devicesById.get(member.deviceId);
        if (!authorityDevice) {
            throw createRoomMlsError(`activeMembers contains device absent from current identity authority: ${member.deviceId}`);
        }
        if (authorityDevice.userId !== member.userId) {
            throw createRoomMlsError(`activeMembers userId does not match identity authority for device ${member.deviceId}`);
        }
        if (authorityDevice.userIdentityPublicKey !== member.identityRootPublicKey) {
            throw createRoomMlsError(`activeMembers identityRootPublicKey does not match identity authority for device ${member.deviceId}`);
        }
        if (authorityDevice.userIdentityGeneration !== member.identityRootGeneration) {
            throw createRoomMlsError(`activeMembers identityRootGeneration does not match identity authority for device ${member.deviceId}`);
        }
    }
}
