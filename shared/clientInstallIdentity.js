'use strict';

const CLIENT_INSTALL_IDENTITIES = Object.freeze({
    release: Object.freeze({
        key: 'release',
        appId: 'im.speakeasy.client',
        appName: 'speakeasy-im',
        executableName: 'speakeasyim',
        displayName: 'Speakeasy IM'
    }),
    test: Object.freeze({
        key: 'test',
        appId: 'im.speakeasy.client.test',
        appName: 'speakeasy-im-test',
        executableName: 'speakeasyim-test',
        displayName: 'Speakeasy IM Test'
    })
});

function resolveClientInstallIdentity(key) {
    if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(CLIENT_INSTALL_IDENTITIES, key)) {
        throw new Error(`Unknown client install identity: ${key}`);
    }
    return CLIENT_INSTALL_IDENTITIES[key];
}

module.exports = {
    CLIENT_INSTALL_IDENTITIES,
    resolveClientInstallIdentity
};
