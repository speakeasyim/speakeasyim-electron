import {
    requireArray,
    requireFunction,
    requirePlainObject,
    requireSafeInteger,
    requireString
} from './recoveryContracts.js';

export function readRecoveryBackupInputs(deviceIdentityManager) {
    return Object.freeze({
        sourceDeviceId: deviceIdentityManager.getRecoveryScope().deviceId,
        activeUserIdentityRoot: deviceIdentityManager.getDiagnostics().activeUserIdentityRoot
    });
}

// production content snapshot for recovery backups. The worker pins the
// exact key set (userIdentityDeviceState, mlsGroupState, attachmentKeys,
// retainedEncryptedHistory) and rejects any conversation MLS group state.
export function createRecoveryBackupContentsProvider(dependencies = {}) {
    const getDeviceIdentityManager = requireFunction(
        dependencies.getDeviceIdentityManager,
        'getDeviceIdentityManager'
    );
    return async function getRecoveryBackupContents(options) {
        const serverProfileId = requireString(
            requirePlainObject(options, 'recovery backup contents options').serverProfileId,
            'serverProfileId'
        );
        requireString(options.recordId, 'recordId');
        requireArray(options.dirtyReasons, 'dirtyReasons');
        const deviceIdentityManager = getDeviceIdentityManager();
        const scope = deviceIdentityManager.getRecoveryScope();
        if (scope.serverProfileId !== serverProfileId) {
            throw new Error('[RecoveryBackupContents] recovery scope does not match the requested serverProfileId');
        }
        const inputs = readRecoveryBackupInputs(deviceIdentityManager);
        const activeUserIdentityRoot = requirePlainObject(
            inputs.activeUserIdentityRoot,
            'diagnostics.activeUserIdentityRoot'
        );
        return Object.freeze({
            userIdentityDeviceState: Object.freeze({
                sourceDeviceId: requireString(inputs.sourceDeviceId, 'scope.deviceId'),
                activeUserIdentityRoot: Object.freeze({
                    ...activeUserIdentityRoot,
                    generation: requireSafeInteger(
                        activeUserIdentityRoot.generation,
                        'activeUserIdentityRoot.generation',
                        1
                    )
                })
            }),
              mlsGroupState: Object.freeze([]),
            // the client keeps no local attachment-key or retained-history
            // store — attachment keys travel inside MLS application events.
            attachmentKeys: Object.freeze([]),
            retainedEncryptedHistory: Object.freeze([])
        });
    };
}

export default createRecoveryBackupContentsProvider;
