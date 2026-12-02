'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const UPDATE_AUTHENTICITY_SCHEMA_VERSION = 4;
const UPDATE_AUTHENTICITY_MANIFEST_FIELDS = Object.freeze([
    'schemaVersion',
    'keyId',
    'appId',
    'channel',
    'platformKey',
    'version',
    'wireCompatibilityEpoch',
    'artifacts',
    'windowsSignature',
    'releaseKeyChain',
    'feedHosts'
]);
const UPDATE_AUTHENTICITY_ARTIFACT_FIELDS = Object.freeze(['fileName', 'size', 'sha512']);
const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA512_BASE64_PATTERN = /^[A-Za-z0-9+/]{86}==$/;
const SIGNATURE_BASE64_PATTERN = /^[A-Za-z0-9+/]{86}==$/;

function requireExactFields(value, fields, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${label} must be an object`);
    }
    const actual = Object.keys(value);
    if (actual.length !== fields.length || actual.some((field, index) => field !== fields[index])) {
        throw new Error(`${label} must contain exactly these fields in order: ${fields.join(', ')}`);
    }
}

function requireNonemptyString(value, label) {
    if (typeof value !== 'string' || value.trim() !== value || value.length === 0) {
        throw new Error(`${label} must be a nonempty trimmed string`);
    }
    return value;
}

function updateAuthenticityFileNames(version) {
    if (typeof version !== 'string' || !/^[0-9][0-9A-Za-z.+-]*$/.test(version)) {
        throw new Error('Invalid update version for authenticity files');
    }
    const manifestFile = `update-authenticity-${version}.json`;
    return { manifestFile, signatureFile: `${manifestFile}.sig` };
}

function validateArtifactFileName(value) {
    const fileName = requireNonemptyString(value, 'artifact.fileName');
    if (fileName === '.' || fileName === '..' || path.basename(fileName) !== fileName || /[\\/\0]/.test(fileName)) {
        throw new Error('artifact.fileName must be a contained base file name');
    }
    return fileName;
}

function decodeBase64Exact(value, pattern, label, byteLength) {
    if (typeof value !== 'string' || !pattern.test(value)) {
        throw new Error(`${label} must be canonical base64`);
    }
    const decoded = Buffer.from(value, 'base64');
    if (decoded.length !== byteLength || decoded.toString('base64') !== value) {
        throw new Error(`${label} must decode to exactly ${byteLength} bytes`);
    }
    return decoded;
}

function validateArtifactRow(row) {
    requireExactFields(row, UPDATE_AUTHENTICITY_ARTIFACT_FIELDS, 'authenticity artifact');
    const fileName = validateArtifactFileName(row.fileName);
    if (!Number.isSafeInteger(row.size) || row.size < 0) {
        throw new Error(`authenticity artifact ${fileName} size must be a nonnegative safe integer`);
    }
    decodeBase64Exact(row.sha512, SHA512_BASE64_PATTERN, `authenticity artifact ${fileName} sha512`, 64);
    return Object.freeze({ fileName, size: row.size, sha512: row.sha512 });
}

const RELEASE_KEY_LINK_FIELDS = Object.freeze(['epoch', 'sequence', 'keyId', 'publicKeySpkiBase64', 'signedBy', 'signature']);
const RELEASE_KEY_PIN_PREFERENCE_KEY = 'autoUpdate.releaseKeyPin';
const RELEASE_KEY_PIN_DAMAGE_REASONS = Object.freeze(['unparseable', 'shape', 'conflict']);
const FEED_HOSTS_FIELDS = Object.freeze(['sequence', 'origins']);
const FEED_HOST_PIN_FIELDS = Object.freeze(['epoch', 'sequence', 'origins']);
const FEED_HOST_PIN_PREFERENCE_KEY = 'autoUpdate.feedHostPin';
const FEED_HOST_PIN_DAMAGE_REASONS = Object.freeze(['unparseable', 'shape']);

function validateFeedOrigin(value) {
    let parsed;
    try {
        parsed = new URL(value);
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        throw new Error('Invalid update feed origin');
    }
    if (typeof value !== 'string' || parsed.protocol !== 'https:') {
        throw new Error('Invalid update feed origin');
    }
    if (parsed.origin !== value) throw new Error('Invalid update feed origin');
    return value;
}

function validateFeedHosts(value) {
    requireExactFields(value, FEED_HOSTS_FIELDS, 'update feed hosts');
    if (!Number.isSafeInteger(value.sequence) || value.sequence < 0) throw new Error('Invalid update feed host sequence');
    if (!Array.isArray(value.origins) || value.origins.length === 0) throw new Error('Update feed hosts must not be empty');
    const origins = value.origins.map(validateFeedOrigin);
    if (new Set(origins).size !== origins.length) throw new Error('Duplicate update feed origin');
    return Object.freeze({ sequence: value.sequence, origins: Object.freeze(origins) });
}

function classifyFeedHostPin(row) {
    const damaged = (reason) => Object.freeze({ status: 'damaged', reason, row, pin: null });
    if (row === null) return Object.freeze({ status: 'absent', reason: null, row, pin: null });
    if (typeof row !== 'string') return damaged('shape');
    let parsed;
    try {
        parsed = JSON.parse(row);
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return damaged('unparseable');
    }
    try {
        requireExactFields(parsed, FEED_HOST_PIN_FIELDS, 'feed host pin');
        if (!Number.isSafeInteger(parsed.epoch) || parsed.epoch < 0) throw new Error('Invalid feed host pin epoch');
        const hosts = validateFeedHosts({ sequence: parsed.sequence, origins: parsed.origins });
        return Object.freeze({ status: 'valid', reason: null, row, pin: Object.freeze({ epoch: parsed.epoch, ...hosts }) });
    } catch (error) {
        if (error instanceof TypeError) throw error;
        return damaged('shape');
    }
}

function compareFeedHostOrder(a, b) {
    return Math.sign(a.epoch - b.epoch) || Math.sign(a.sequence - b.sequence);
}


function isFullPublisherDn(value) {
    return typeof value === 'string' &&
        value.trim() === value &&
        value.split(/\s*,\s*/).length >= 2 &&
        value.split(/\s*,\s*/).every((attribute) => /^[A-Za-z][A-Za-z0-9.]*=.+$/.test(attribute));
}

function validateWindowsSignature(platformKey, value) {
    if (platformKey === 'linux-x64' && value === null) return null;
    if (platformKey !== 'win32-x64') throw new Error('Invalid Windows signature platform policy');
    if (value?.policy === 'none') {
        requireExactFields(value, ['policy'], 'Windows signature policy');
        return Object.freeze({ policy: 'none' });
    }
    requireExactFields(value, ['policy', 'publisherNames'], 'Windows signature policy');
    if (value.policy !== 'required' || !Array.isArray(value.publisherNames) ||
        value.publisherNames.length === 0 || value.publisherNames.some((name) => !isFullPublisherDn(name)) ||
        new Set(value.publisherNames).size !== value.publisherNames.length) {
        throw new Error('Invalid Windows signature policy or publisher names');
    }
    return Object.freeze({ policy: 'required', publisherNames: Object.freeze([...value.publisherNames]) });
}

function validateReleaseKeyState(value) {
    requireExactFields(value, ['epoch', 'sequence', 'keyId', 'publicKeySpkiBase64'], 'release key state');
    requireNonemptyString(value.keyId, 'release keyId');
    if (!Number.isSafeInteger(value.epoch) || value.epoch < 0 ||
        !Number.isSafeInteger(value.sequence) || value.sequence < 0 || (typeof value.keyId !== 'string' || !KEY_ID_PATTERN.test(value.keyId))) {
        throw new Error('Invalid release key state');
    }
    parseEd25519PublicKeySpkiBase64(value.publicKeySpkiBase64);
    return Object.freeze({ ...value });
}

function validateRecoveryKey(value) {
    requireExactFields(value, ['keyId', 'publicKeySpkiBase64'], 'recovery key');
    requireNonemptyString(value.keyId, 'recovery keyId');
    if (!KEY_ID_PATTERN.test(value.keyId)) throw new Error('Invalid recovery keyId');
    parseEd25519PublicKeySpkiBase64(value.publicKeySpkiBase64);
    return Object.freeze({ ...value });
}

function validateReleaseKeyLink(value) {
    requireExactFields(value, RELEASE_KEY_LINK_FIELDS, 'release key link');
    validateReleaseKeyState({ epoch: value.epoch, sequence: value.sequence, keyId: value.keyId, publicKeySpkiBase64: value.publicKeySpkiBase64 });
    if (!['release', 'recovery'].includes(value.signedBy)) throw new Error('Invalid release key signer');
    decodeBase64Exact(value.signature, SIGNATURE_BASE64_PATTERN, 'release key link signature', 64);
    return Object.freeze({ ...value });
}

function canonicalReleaseKeyLinkBytes(value) {
    return Buffer.from(JSON.stringify({
        domain: 'speakeasy-update-release-key-link',
        epoch: value.epoch, sequence: value.sequence, keyId: value.keyId,
        publicKeySpkiBase64: value.publicKeySpkiBase64
    }));
}

function signReleaseKeyLink(value, privateKey) {
    const signature = crypto.sign(null, canonicalReleaseKeyLinkBytes(value), privateKey).toString('base64');
    return validateReleaseKeyLink({ ...value, signature });
}

function compareReleaseKeys(a, b) {
    return Math.sign(a.epoch - b.epoch) || Math.sign(a.sequence - b.sequence);
}

function advanceReleaseKey(initial, links, recoveryKey) {
    let state = validateReleaseKeyState(initial);
    const recovery = validateRecoveryKey(recoveryKey);
    if (!Array.isArray(links)) throw new Error('Release key chain must be an array');
    if (recovery.publicKeySpkiBase64 === state.publicKeySpkiBase64) throw new Error('Recovery key must differ from release key');
    const chain = links.map(validateReleaseKeyLink);
    let previous = null;
    for (const link of chain) {
        if (link.publicKeySpkiBase64 === recovery.publicKeySpkiBase64) throw new Error('Recovery key must differ from release key');
        if (previous && compareReleaseKeys(link, previous) <= 0) throw new Error('Release key links are out of order');
        previous = link;
        if (link.signedBy === 'recovery' && link.epoch > state.epoch) {
            if (link.sequence !== 0) throw new Error('Invalid release key transition');
            if (!crypto.verify(null, canonicalReleaseKeyLinkBytes(link),
                parseEd25519PublicKeySpkiBase64(recovery.publicKeySpkiBase64), Buffer.from(link.signature, 'base64'))) {
                throw new Error('Release key link signature verification failed');
            }
            state = validateReleaseKeyState({ epoch: link.epoch, sequence: link.sequence, keyId: link.keyId, publicKeySpkiBase64: link.publicKeySpkiBase64 });
        }
    }
    for (const link of chain) {
        if (compareReleaseKeys(link, state) <= 0) {
            if (compareReleaseKeys(link, state) === 0 &&
                (link.keyId !== state.keyId || link.publicKeySpkiBase64 !== state.publicKeySpkiBase64)) {
                throw new Error('Release key position conflicts with trusted key');
            }
            continue;
        }
        if (link.signedBy !== 'release' || link.epoch !== state.epoch ||
            link.sequence !== state.sequence + 1) throw new Error('Invalid release key transition');
        if (!crypto.verify(null, canonicalReleaseKeyLinkBytes(link),
            parseEd25519PublicKeySpkiBase64(state.publicKeySpkiBase64), Buffer.from(link.signature, 'base64'))) {
            throw new Error('Release key link signature verification failed');
        }
        state = validateReleaseKeyState({ epoch: link.epoch, sequence: link.sequence, keyId: link.keyId, publicKeySpkiBase64: link.publicKeySpkiBase64 });
    }
    return state;
}

function validateUpdateTrustDocument(document) {
  if (!document || JSON.stringify(Object.keys(document)) !== JSON.stringify(['schemaVersion', 'recoveryKey', 'genesisKey', 'links', 'feedHosts']) ||
      document.schemaVersion !== 2) throw new Error('Invalid update trust document');
  const recoveryKey = validateRecoveryKey(document.recoveryKey);
  const genesis = validateRecoveryKey(document.genesisKey);
  const genesisKey = { epoch: 0, sequence: 0, ...genesis };
  const releaseKey = advanceReleaseKey(genesisKey, document.links, recoveryKey);
  return Object.freeze({ releaseKey, recoveryKey, genesisKey, links: document.links, feedHosts: validateFeedHosts(document.feedHosts) });
}

function damagedReleaseKeyPin(reason, row, packagedKey) {
    return Object.freeze({ status: 'damaged', reason, row, startKey: packagedKey });
}

function classifyReleaseKeyPin(row, packagedKey) {
    if (row === null) return Object.freeze({ status: 'absent', reason: null, row: null, startKey: packagedKey });
    if (typeof row !== 'string') return damagedReleaseKeyPin('shape', row, packagedKey);
    let parsed;
    try {
        parsed = JSON.parse(row);
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return damagedReleaseKeyPin('unparseable', row, packagedKey);
    }
    let pin;
    try {
        pin = validateReleaseKeyState(parsed);
    } catch (error) {
        if (error instanceof TypeError) throw error;
        return damagedReleaseKeyPin('shape', row, packagedKey);
    }
    const comparison = compareReleaseKeys(pin, packagedKey);
    if (comparison === 0 && (pin.keyId !== packagedKey.keyId || pin.publicKeySpkiBase64 !== packagedKey.publicKeySpkiBase64)) {
        return damagedReleaseKeyPin('conflict', row, packagedKey);
    }
    return Object.freeze({ status: 'valid', reason: null, row, startKey: comparison > 0 ? pin : packagedKey });
}

function validateUpdateAuthenticityManifest(value) {
    if (value?.schemaVersion !== UPDATE_AUTHENTICITY_SCHEMA_VERSION) {
        throw new Error(`Unsupported update authenticity schemaVersion: ${value?.schemaVersion}`);
    }
    requireExactFields(value, UPDATE_AUTHENTICITY_MANIFEST_FIELDS, 'update authenticity manifest');
    const keyId = requireNonemptyString(value.keyId, 'update authenticity keyId');
    if (!KEY_ID_PATTERN.test(keyId)) {
        throw new Error('update authenticity keyId has an invalid format');
    }
    const appId = requireNonemptyString(value.appId, 'update authenticity appId');
    const channel = requireNonemptyString(value.channel, 'update authenticity channel');
    const platformKey = requireNonemptyString(value.platformKey, 'update authenticity platformKey');
    const version = requireNonemptyString(value.version, 'update authenticity version');
    if (!Number.isSafeInteger(value.wireCompatibilityEpoch) || value.wireCompatibilityEpoch < 1) {
        throw new Error('update authenticity wireCompatibilityEpoch must be a positive safe integer');
    }
    if (!Array.isArray(value.artifacts) || value.artifacts.length === 0) {
        throw new Error('update authenticity artifacts must be a nonempty array');
    }
    if (!Array.isArray(value.releaseKeyChain)) throw new Error('Release key chain must be an array');
    const artifacts = value.artifacts.map(validateArtifactRow);
    const names = new Set();
    for (const artifact of artifacts) {
        if (names.has(artifact.fileName)) {
            throw new Error(`Duplicate authenticity artifact: ${artifact.fileName}`);
        }
        names.add(artifact.fileName);
    }
    return Object.freeze({
        schemaVersion: UPDATE_AUTHENTICITY_SCHEMA_VERSION,
        keyId,
        appId,
        channel,
        platformKey,
        version,
        wireCompatibilityEpoch: value.wireCompatibilityEpoch,
        artifacts: Object.freeze(artifacts),
        windowsSignature: validateWindowsSignature(platformKey, value.windowsSignature),
        releaseKeyChain: Object.freeze(value.releaseKeyChain.map(validateReleaseKeyLink)),
        feedHosts: validateFeedHosts(value.feedHosts)
    });
}

function canonicalUpdateAuthenticityBytes(value) {
    const manifest = validateUpdateAuthenticityManifest(value);
    return Buffer.from(JSON.stringify({
        schemaVersion: manifest.schemaVersion,
        keyId: manifest.keyId,
        appId: manifest.appId,
        channel: manifest.channel,
        platformKey: manifest.platformKey,
        version: manifest.version,
        wireCompatibilityEpoch: manifest.wireCompatibilityEpoch,
        artifacts: manifest.artifacts.map((artifact) => ({
            fileName: artifact.fileName,
            size: artifact.size,
            sha512: artifact.sha512
        })),
        windowsSignature: manifest.windowsSignature,
        releaseKeyChain: manifest.releaseKeyChain,
        feedHosts: { sequence: manifest.feedHosts.sequence, origins: manifest.feedHosts.origins }
    }), 'utf8');
}

function parseCanonicalUpdateAuthenticityBytes(bytes) {
    const source = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    let parsed;
    try {
        parsed = JSON.parse(source.toString('utf8'));
    } catch (error) {
        throw new Error(`Update authenticity manifest is not valid JSON: ${error.message}`);
    }
    const canonical = canonicalUpdateAuthenticityBytes(parsed);
    if (source.length !== canonical.length || !crypto.timingSafeEqual(source, canonical)) {
        throw new Error('Update authenticity manifest bytes are not canonical');
    }
    return validateUpdateAuthenticityManifest(parsed);
}

function parseEd25519PublicKeySpkiBase64(value) {
    if (typeof value !== 'string' || value.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
        throw new Error('Update authenticity public key must be canonical SPKI base64');
    }
    const der = Buffer.from(value, 'base64');
    if (der.toString('base64') !== value) {
        throw new Error('Update authenticity public key must be canonical SPKI base64');
    }
    let key;
    try {
        key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    } catch (error) {
        throw new Error(`Update authenticity public key is invalid: ${error.message}`);
    }
    if (key.asymmetricKeyType !== 'ed25519') {
        throw new Error('Update authenticity public key must be Ed25519');
    }
    return key;
}

function exportEd25519PublicKeySpkiBase64(key) {
    const publicKey = key && key.type === 'public' ? key : crypto.createPublicKey(key);
    if (publicKey.asymmetricKeyType !== 'ed25519') {
        throw new Error('Update authenticity public key must be Ed25519');
    }
    return publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}

function verifyUpdateAuthenticitySignature(options) {
    const manifestBytes = Buffer.isBuffer(options.manifestBytes)
        ? options.manifestBytes
        : Buffer.from(options.manifestBytes);
    const manifest = parseCanonicalUpdateAuthenticityBytes(manifestBytes);
    const releaseKey = advanceReleaseKey(options.releaseKey, manifest.releaseKeyChain, options.recoveryKey);
    if (manifest.keyId !== releaseKey.keyId) {
        throw new Error('Update authenticity keyId mismatch');
    }
    const signature = decodeBase64Exact(
        Buffer.isBuffer(options.signatureBytes) ? options.signatureBytes.toString('utf8') : String(options.signatureBytes),
        SIGNATURE_BASE64_PATTERN,
        'Update authenticity signature',
        64
    );
    const publicKey = parseEd25519PublicKeySpkiBase64(releaseKey.publicKeySpkiBase64);
    if (!crypto.verify(null, manifestBytes, publicKey, signature)) {
        throw new Error('Update authenticity signature verification failed');
    }
    return Object.freeze({ manifest, releaseKey });
}

function signUpdateAuthenticityManifest(manifest, privateKey) {
    const manifestBytes = canonicalUpdateAuthenticityBytes(manifest);
    const key = privateKey && privateKey.type === 'private' ? privateKey : crypto.createPrivateKey(privateKey);
    if (key.asymmetricKeyType !== 'ed25519') {
        throw new Error('Update authenticity private key must be Ed25519');
    }
    const signatureBytes = Buffer.from(crypto.sign(null, manifestBytes, key).toString('base64'), 'utf8');
    return Object.freeze({ manifestBytes, signatureBytes });
}

function hashFileSha512(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha512');
        const stream = fs.createReadStream(filePath);
        stream.on('error', reject);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('base64')));
    });
}

function hashFileSha512Sync(filePath) {
    const hash = crypto.createHash('sha512');
    const handle = fs.openSync(filePath, 'r');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    try {
        let bytesRead;
        do {
            bytesRead = fs.readSync(handle, buffer, 0, buffer.length, null);
            if (bytesRead > 0) {
                hash.update(buffer.subarray(0, bytesRead));
            }
        } while (bytesRead > 0);
    } finally {
        fs.closeSync(handle);
    }
    return hash.digest('base64');
}

async function verifyArtifactFile(filePath, artifact) {
    const resolvedPath = path.resolve(requireNonemptyString(filePath, 'downloaded artifact path'));
    if (path.basename(resolvedPath) !== artifact.fileName) {
        throw new Error(`Downloaded artifact path mismatch: expected ${artifact.fileName}, got ${path.basename(resolvedPath)}`);
    }
    const stats = await fs.promises.stat(resolvedPath);
    if (!stats.isFile()) {
        throw new Error(`Downloaded artifact is not a file: ${artifact.fileName}`);
    }
    if (stats.size !== artifact.size) {
        throw new Error(`Downloaded artifact size mismatch for ${artifact.fileName}`);
    }
    const sha512 = await hashFileSha512(resolvedPath);
    if (sha512 !== artifact.sha512) {
        throw new Error(`Downloaded artifact SHA-512 mismatch for ${artifact.fileName}`);
    }
    return Object.freeze({ filePath: resolvedPath, fileName: artifact.fileName, size: artifact.size, sha512 });
}

function createUpdateArtifactAuthenticator(options) {
    const packagedKey = validateReleaseKeyState(options.releaseKey);
    const recoveryKey = validateRecoveryKey(options.recoveryKey);
    advanceReleaseKey(packagedKey, [], recoveryKey);
    if (typeof options.readReleaseKeyPin !== 'function' || typeof options.writeReleaseKeyPin !== 'function') {
        throw new Error('Release key pin readers and writers are required');
    }
    if (typeof options.replaceDamagedReleaseKeyPin !== 'function') {
        throw new Error('Release key pin replacement is required');
    }
    const feedUrl = new URL(`${requireNonemptyString(options.feedUrl, 'update feed URL').replace(/\/$/, '')}/`);
    const configuredOrigin = feedUrl.origin;
    for (const name of ['readFeedHostPin', 'writeFeedHostPin', 'replaceDamagedFeedHostPin']) {
        if (typeof options[name] !== 'function') throw new Error(`Feed host pin dependency is required: ${name}`);
    }
    const readFeedPin = () => classifyFeedHostPin(options.readFeedHostPin());
    function isAllowedFeedOrigin(origin) {
        if (origin === configuredOrigin) return true;
        const saved = readFeedPin();
        return saved.status === 'valid' && saved.pin.origins.includes(origin);
    }
    const readPin = () => classifyReleaseKeyPin(options.readReleaseKeyPin(), packagedKey);
    const fetchFn = options.fetchFn || globalThis.fetch;
    if (typeof fetchFn !== 'function') {
        throw new Error('Update authenticity fetch implementation is unavailable');
    }

    async function fetchBytes(url, label) {
        let current = url;
        for (let hops = 0; ; hops++) {
            if (!isAllowedFeedOrigin(current.origin)) {
                throw Object.assign(new Error(`Update host ${current.origin} is not in the signed feed host set`), { code: 'update-feed-origin-refused' });
            }
            const response = await fetchFn(current, { redirect: 'manual' });
            if (!response) throw new Error(`Failed to fetch ${label}: no response`);
            const bytes = Buffer.from(await response.arrayBuffer());
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                const location = response.headers.get('location');
                if (!location) throw new Error(`Failed to fetch ${label}: redirect without Location`);
                if (hops === 10) throw new Error(`Failed to fetch ${label}: too many redirects`);
                current = new URL(location, current);
                continue;
            }
            if (response.ok !== true) throw new Error(`Failed to fetch ${label}: HTTP ${response.status}`);
            return bytes;
        }
    }

    async function authenticateManifest(input) {
        const { manifestFile, signatureFile } = updateAuthenticityFileNames(input.version);
        const manifestUrl = new URL(manifestFile, feedUrl);
        const signatureUrl = new URL(signatureFile, feedUrl);
        if (manifestUrl.origin !== feedUrl.origin || signatureUrl.origin !== feedUrl.origin) {
            throw new Error('Update authenticity sidecar URL escaped the feed origin');
        }
        const fetched = await Promise.allSettled([
            fetchBytes(manifestUrl, 'update authenticity manifest'),
            fetchBytes(signatureUrl, 'update authenticity signature')
        ]);
        const failure = fetched.find((result) => result.status === 'rejected');
        if (failure) throw failure.reason;
        const [manifestBytes, signatureBytes] = fetched.map((result) => result.value);
        const pin = readPin();
        const { manifest, releaseKey } = verifyUpdateAuthenticitySignature({
            manifestBytes,
            signatureBytes,
            releaseKey: pin.startKey,
            recoveryKey
        });
        const expected = {
            appId: requireNonemptyString(input.appId, 'expected update appId'),
            channel: requireNonemptyString(input.channel, 'expected update channel'),
            platformKey: requireNonemptyString(input.platformKey, 'expected update platformKey'),
            version: requireNonemptyString(input.version, 'expected update version')
        };
        for (const [field, value] of Object.entries(expected)) {
            if (manifest[field] !== value) {
                throw new Error(`Update authenticity ${field} mismatch: expected ${value}, got ${manifest[field]}`);
            }
        }
        const feedPin = readFeedPin();
        const candidate = { epoch: releaseKey.epoch, sequence: manifest.feedHosts.sequence, origins: manifest.feedHosts.origins };
        const feedOrder = feedPin.status === 'valid' ? compareFeedHostOrder(candidate, feedPin.pin) : 1;
        if (feedOrder < 0) throw new Error('Update feed host set is older than the saved set');
        if (feedOrder === 0 && JSON.stringify(candidate.origins) !== JSON.stringify(feedPin.pin.origins)) {
            throw new Error('Update feed host set conflicts with the saved set');
        }
        if (pin.status === 'damaged') {
            if (releaseKey.epoch <= packagedKey.epoch) {
                throw Object.assign(new Error('Updates are paused: the saved update signing record is damaged and this release is not vouched for by the recovery key'), { code: 'release-key-pin-damaged' });
            }
            if (options.replaceDamagedReleaseKeyPin({ row: pin.row, reason: pin.reason, replacement: JSON.stringify(releaseKey) }) !== true) {
                throw new Error('Release key pin persistence failed');
            }
        } else if (compareReleaseKeys(releaseKey, pin.startKey) > 0 &&
            options.writeReleaseKeyPin(JSON.stringify(releaseKey)) !== true) {
            throw new Error('Release key pin persistence failed');
        }
        if (feedPin.status === 'damaged') {
            if (options.replaceDamagedFeedHostPin({ row: feedPin.row, reason: feedPin.reason, replacement: JSON.stringify(candidate) }) !== true) {
                throw new Error('Feed host pin persistence failed');
            }
        } else if (feedOrder > 0 && options.writeFeedHostPin(JSON.stringify(candidate)) !== true) {
            throw new Error('Feed host pin persistence failed');
        }
        const proof = Object.freeze({ manifest: manifestBytes.toString('base64'), signature: signatureBytes.toString('utf8') });
        return Object.freeze({ manifest, proof });
    }

    function releaseKeyPinState() {
        const pin = readPin();
        return Object.freeze({ status: pin.status, reason: pin.reason });
    }

    function resetDamagedReleaseKeyPin() {
        const pin = readPin();
        if (pin.status !== 'damaged') return 'not-damaged';
        if (options.replaceDamagedReleaseKeyPin({ row: pin.row, reason: pin.reason, replacement: JSON.stringify(packagedKey) }) === true) {
            return 'reset';
        }
        if (readPin().status !== 'damaged') return 'not-damaged';
        throw new Error('Release key pin persistence failed');
    }

    function verifyRetainedProof(proof) {
        if (!proof || typeof proof.manifest !== 'string' || typeof proof.signature !== 'string' || proof.manifest.length === 0 || proof.signature.length === 0) {
            throw Object.assign(new Error('Authenticated update proof is missing'), { code: 'update-proof-missing' });
        }
        const manifestBytes = Buffer.from(proof.manifest, 'base64');
        if (manifestBytes.toString('base64') !== proof.manifest) throw new Error('Saved update manifest must be canonical base64');
        const verified = verifyUpdateAuthenticitySignature({
            manifestBytes, signatureBytes: Buffer.from(proof.signature, 'utf8'), releaseKey: packagedKey, recoveryKey
        });
        const pin = readPin();
        if (pin.status === 'damaged' && verified.releaseKey.epoch <= packagedKey.epoch) {
            throw new Error('Updates are paused because the saved update signing record is damaged');
        }
        if (verified.releaseKey.epoch < pin.startKey.epoch) {
            throw new Error('Saved update signing authority was revoked by recovery');
        }
        if (compareReleaseKeys(verified.releaseKey, pin.startKey) >= 0) {
            const current = advanceReleaseKey(pin.startKey, verified.manifest.releaseKeyChain, recoveryKey);
            if (current.keyId !== verified.releaseKey.keyId || current.publicKeySpkiBase64 !== verified.releaseKey.publicKeySpkiBase64) {
                throw new Error('Saved update signing authority conflicts with the current pin');
            }
        }
        return verified.manifest;
    }

    function verifyOperationProof(authentication) {
        const manifest = verifyRetainedProof(authentication?.proof);
        if (!canonicalUpdateAuthenticityBytes(authentication.manifest).equals(canonicalUpdateAuthenticityBytes(manifest))) {
            throw new Error('Authenticated update manifest differs from its signed proof');
        }
        return manifest;
    }

    async function verifyDownloadedArtifact(authentication, filePaths) {
        const manifest = verifyOperationProof(authentication);
        const paths = [...new Set(filePaths.map((filePath) => path.resolve(filePath)))];
        const requiredExtension = manifest.platformKey === 'win32-x64' ? '.exe' : '.AppImage';
        const relevantPaths = paths.filter((filePath) => path.basename(filePath).endsWith(requiredExtension));
        if (relevantPaths.length !== 1) {
            throw new Error(`Expected exactly one downloaded ${requiredExtension} update artifact path`);
        }
        const artifact = manifest.artifacts.find((entry) => entry.fileName === path.basename(relevantPaths[0]));
        if (!artifact) {
            throw new Error(`Downloaded artifact is not declared by the signed manifest: ${path.basename(relevantPaths[0])}`);
        }
        const verifiedArtifact = await verifyArtifactFile(relevantPaths[0], artifact);
        verifyOperationProof(authentication);
        return Object.freeze({ manifest, artifact: verifiedArtifact, proof: authentication.proof });
    }

    async function restoreVerifiedArtifact(stored, expected) {
        let manifest;
        const refused = (reason, message, damagedArtifactPath = null) => Object.freeze({ status: 'refused', reason, message, damagedArtifactPath });
        try {
            requireExactFields(stored, ['filePath', 'manifest', 'signature'], 'saved update proof');
            requireNonemptyString(stored.filePath, 'saved update path');
            if (!path.isAbsolute(stored.filePath) || stored.filePath.includes('\0')) {
                return refused('record', 'Saved update path must be absolute and contain no NUL bytes');
            }
            requireNonemptyString(stored.manifest, 'saved update manifest');
            requireNonemptyString(stored.signature, 'saved update signature');
            manifest = verifyRetainedProof(stored);
        } catch (error) {
            if (error instanceof TypeError) throw error;
            return refused('signature', error.message);
        }
        for (const field of ['appId', 'channel', 'platformKey']) {
            if (manifest[field] !== expected[field]) return refused('identity', `Saved update ${field} does not match this application`);
        }
        const artifact = manifest.artifacts.find((entry) => entry.fileName === path.basename(stored.filePath));
        if (!artifact) return refused('identity', 'Saved update path is not declared by its signed manifest');
        try {
            const verifiedArtifact = await verifyArtifactFile(stored.filePath, artifact);
            verifyRetainedProof(stored);
            return Object.freeze({ status: 'restored', record: Object.freeze({ manifest, artifact: verifiedArtifact,
                proof: Object.freeze({ manifest: stored.manifest, signature: stored.signature }) }) });
        } catch (error) {
            if (error instanceof TypeError) throw error;
            if (error.code === 'ENOENT') return refused('artifact-missing', error.message);
            if (/Downloaded artifact (size|SHA-512) mismatch/.test(error.message)) {
                return refused('artifact-mismatch', error.message, path.resolve(stored.filePath));
            }
            return refused('artifact-unreadable', error.message);
        }
    }

    async function revalidate(record, expected) {
        if (!record || !record.manifest || !record.artifact) {
            throw new Error('Authenticated update proof is missing');
        }
        verifyOperationProof(record);
        for (const field of ['appId', 'channel', 'platformKey', 'version']) {
            if (record.manifest[field] !== expected[field]) {
                throw new Error(`Authenticated update ${field} changed before install`);
            }
        }
        const artifact = record.manifest.artifacts.find((entry) => entry.fileName === record.artifact.fileName);
        if (!artifact) {
            throw new Error('Authenticated update artifact proof is invalid');
        }
        await verifyArtifactFile(record.artifact.filePath, artifact);
        verifyOperationProof(record);
        return true;
    }

    return Object.freeze({ isAllowedFeedOrigin, authenticateManifest, verifyDownloadedArtifact, restoreVerifiedArtifact, revalidate, validateProof: verifyOperationProof, releaseKeyPinState, resetDamagedReleaseKeyPin });
}

module.exports = {
    updateAuthenticityFileNames,
    validateUpdateTrustDocument,
    FEED_HOST_PIN_PREFERENCE_KEY,
    FEED_HOST_PIN_DAMAGE_REASONS,
    classifyFeedHostPin,
    validateFeedHosts,
    validateFeedOrigin,
    RELEASE_KEY_LINK_FIELDS,
    RELEASE_KEY_PIN_PREFERENCE_KEY,
    RELEASE_KEY_PIN_DAMAGE_REASONS,
    classifyReleaseKeyPin,
    isFullPublisherDn,
    validateWindowsSignature,
    validateReleaseKeyLink,
    canonicalReleaseKeyLinkBytes,
    signReleaseKeyLink,
    validateReleaseKeyState,
    validateRecoveryKey,
    advanceReleaseKey,
    UPDATE_AUTHENTICITY_ARTIFACT_FIELDS,
    UPDATE_AUTHENTICITY_MANIFEST_FIELDS,
    UPDATE_AUTHENTICITY_SCHEMA_VERSION,
    canonicalUpdateAuthenticityBytes,
    createUpdateArtifactAuthenticator,
    exportEd25519PublicKeySpkiBase64,
    hashFileSha512,
    hashFileSha512Sync,
    parseCanonicalUpdateAuthenticityBytes,
    parseEd25519PublicKeySpkiBase64,
    signUpdateAuthenticityManifest,
    validateUpdateAuthenticityManifest,
    verifyArtifactFile,
    verifyUpdateAuthenticitySignature
};
