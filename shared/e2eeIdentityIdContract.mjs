import { declareCompositeIdFields, assertDeclaredIdFields, parseBetterAuthId, parseUuidId, parseServerProfileId, parseBase64UrlId, nullableId } from './idFamilyContract.mjs';

const signedRootCertificateIds = Object.freeze({
    'certificate.subjectUserId': parseBetterAuthId,
    'certificate.subjectDeviceId': parseUuidId,
    'certificate.issuerDeviceId': nullableId(parseUuidId),
    'certificate.issuerCertificateHash': nullableId(parseBase64UrlId)
});
const deviceCredentialIds = Object.freeze({
    serverProfileId: parseServerProfileId,
    userId: parseBetterAuthId,
    deviceId: parseUuidId,
    'issuerCertificateChain.*': assertSignedRootCertificateIds
});
const signedRootRevocationIds = Object.freeze({
    'revocation.targetDeviceId': parseUuidId,
    'revocation.targetCertificateHash': parseBase64UrlId
});
const signedEscrowEnrollmentIds = Object.freeze({
    'enrollment.userId': parseBetterAuthId,
    'enrollment.serverProfileId': parseServerProfileId,
    'enrollment.enrollingDeviceId': parseUuidId
});

export function assertSignedRootCertificateIds(value) {
    return assertDeclaredIdFields(value, signedRootCertificateIds, 'signed root certificate');
}

export function assertDeviceCredentialIds(value) {
    return assertDeclaredIdFields(value, deviceCredentialIds, 'device credential');
}

export function assertSignedRootRevocationIds(value) {
    return assertDeclaredIdFields(value, signedRootRevocationIds, 'signed root revocation');
}

export function assertSignedEscrowEnrollmentIds(value) {
    return assertDeclaredIdFields(value, signedEscrowEnrollmentIds, 'signed escrow enrollment');
}

declareCompositeIdFields(assertSignedRootCertificateIds, signedRootCertificateIds);
declareCompositeIdFields(assertDeviceCredentialIds, deviceCredentialIds);
declareCompositeIdFields(assertSignedRootRevocationIds, signedRootRevocationIds);
declareCompositeIdFields(assertSignedEscrowEnrollmentIds, signedEscrowEnrollmentIds);
