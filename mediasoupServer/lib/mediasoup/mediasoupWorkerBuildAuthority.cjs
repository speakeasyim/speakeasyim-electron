const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const RECEIPT_TYPE = 'speakeasy-mediasoup-worker-build';
const PATCH_ID = 'speakeasy-mediasoup-3.26.0';
const MEDIASOUP_VERSION = '3.26.0';
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const defaultServerRoot = path.resolve(__dirname, '..', '..');

function sha256File(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function readJson(filePath, label) {
    let value;
    try {
        value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (error) {
        throw new Error(`${label} is unreadable: ${error.message}`, { cause: error });
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${label} must be an object`);
    }
    return value;
}

function requireExactKeys(value, keys, label) {
    const actual = Object.keys(value).sort();
    const expected = [...keys].sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        throw new Error(`${label} has unexpected fields`);
    }
}

function requireSha256(value, label) {
    if (!SHA256_PATTERN.test(value)) {
        throw new Error(`${label} must be a SHA-256 digest`);
    }
    return value;
}

function requireNonEmptyString(value, label) {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(`${label} is required`);
    }
    return value;
}

function canonicalRelativePath(rootPath, filePath) {
    return path.relative(rootPath, filePath).replace(/\\/gu, '/');
}

function workerBinaryName(platform) {
    return platform === 'win32' ? 'mediasoup-worker.exe' : 'mediasoup-worker';
}

function testBinaryName(platform) {
    return platform === 'win32' ? 'mediasoup-worker-test.exe' : 'mediasoup-worker-test';
}

function resolveMediasoupWorkerBuildPaths(options = {}) {
    const serverRoot = path.resolve(options.serverRoot || defaultServerRoot);
    const platform = options.platform || process.platform;
    const arch = options.arch || process.arch;
    if (!['linux', 'win32'].includes(platform) || arch !== 'x64') {
        throw new Error(`Unsupported MediaSoup worker target: ${platform}-${arch}`);
    }
    const packageRoot = path.join(serverRoot, 'node_modules', 'mediasoup');
    const workerPath = path.join(packageRoot, 'worker', 'out', 'Release', workerBinaryName(platform));
    return Object.freeze({
        serverRoot,
        packageRoot,
        platform,
        arch,
        workerPath,
        testBinaryPath: path.join(packageRoot, 'worker', 'out', 'Release', testBinaryName(platform)),
        receiptPath: `${workerPath}.speakeasy-receipt.json`,
        manifestPath: path.join(serverRoot, 'patches', 'mediasoup-3.26.0-manifest.json'),
        patchPath: path.join(serverRoot, 'patches', 'mediasoup-3.26.0-speakeasy.patch'),
        packageJsonPath: path.join(packageRoot, 'package.json')
    });
}

function readMediasoupPatchManifest(options = {}) {
    const paths = resolveMediasoupWorkerBuildPaths(options);
    const manifest = readJson(paths.manifestPath, 'MediaSoup patch manifest');
    requireExactKeys(
        manifest,
        [
            'schemaVersion', 'patchId', 'mediasoupVersion', 'patchFile', 'patchSha256',
            'regressionTag', 'sources', 'testFixtures'
        ],
        'MediaSoup patch manifest'
    );
    if (
        manifest.schemaVersion !== 1
        || manifest.patchId !== PATCH_ID
        || manifest.mediasoupVersion !== MEDIASOUP_VERSION
        || manifest.patchFile !== path.basename(paths.patchPath)
        || manifest.regressionTag !== '[probation-generator],[temporal-promotion],[capture-mapping],[simulcast],[rtp-ingress-hardening]'
        || !Array.isArray(manifest.sources)
        || manifest.sources.length !== 24
        || !Array.isArray(manifest.testFixtures)
        || manifest.testFixtures.length !== 3
    ) {
        throw new Error('MediaSoup patch manifest contract is invalid');
    }
    requireSha256(manifest.patchSha256, 'MediaSoup patch manifest patchSha256');
    if (sha256File(paths.patchPath) !== manifest.patchSha256) {
        throw new Error('MediaSoup patch bytes do not match the manifest');
    }
    const sourcePaths = new Set();
    for (const source of manifest.sources) {
        requireExactKeys(source, ['path', 'pristineSha256', 'patchedSha256'], 'MediaSoup patch source');
        requireNonEmptyString(source.path, 'MediaSoup patch source path');
        requireSha256(source.pristineSha256, `${source.path} pristineSha256`);
        requireSha256(source.patchedSha256, `${source.path} patchedSha256`);
        if (source.pristineSha256 === source.patchedSha256 || sourcePaths.has(source.path)) {
            throw new Error(`MediaSoup patch source contract is invalid for ${source.path}`);
        }
        const absolutePath = path.resolve(paths.packageRoot, source.path);
        const relativePath = path.relative(paths.packageRoot, absolutePath);
        if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
            throw new Error(`MediaSoup patch source escapes the package root: ${source.path}`);
        }
        sourcePaths.add(source.path);
    }
    const fixturePaths = new Set();
    for (const fixture of manifest.testFixtures) {
        requireExactKeys(fixture, ['path', 'sha256', 'size', 'base64'], 'MediaSoup test fixture');
        requireNonEmptyString(fixture.path, 'MediaSoup test fixture path');
        requireSha256(fixture.sha256, `${fixture.path} sha256`);
        if (!Number.isSafeInteger(fixture.size) || fixture.size < 1) {
            throw new Error(`MediaSoup test fixture size is invalid for ${fixture.path}`);
        }
        const bytes = Buffer.from(requireNonEmptyString(fixture.base64, `${fixture.path} base64`), 'base64');
        const absolutePath = path.resolve(paths.packageRoot, fixture.path);
        const relativePath = path.relative(paths.packageRoot, absolutePath);
        if (
            fixturePaths.has(fixture.path)
            || !relativePath
            || relativePath.startsWith('..')
            || path.isAbsolute(relativePath)
            || bytes.length !== fixture.size
            || crypto.createHash('sha256').update(bytes).digest('hex') !== fixture.sha256
        ) {
            throw new Error(`MediaSoup test fixture bytes are invalid for ${fixture.path}`);
        }
        fixturePaths.add(fixture.path);
    }
    return Object.freeze({ paths, manifest: Object.freeze(manifest), manifestSha256: sha256File(paths.manifestPath) });
}

function readValidatedMediasoupWorkerReceipt(options = {}) {
    const { paths, manifest, manifestSha256 } = readMediasoupPatchManifest(options);
    const packageJson = readJson(paths.packageJsonPath, 'MediaSoup package manifest');
    if (packageJson.version !== MEDIASOUP_VERSION) {
        throw new Error(`MediaSoup version must be exactly ${MEDIASOUP_VERSION}`);
    }
    const receipt = readJson(paths.receiptPath, 'MediaSoup worker build receipt');
    requireExactKeys(
        receipt,
        [
            'schemaVersion', 'receiptType', 'patchId', 'mediasoupVersion', 'platform', 'manifest',
            'patch', 'sources', 'testFixtures', 'toolchain', 'regression', 'worker'
        ],
        'MediaSoup worker build receipt'
    );
    if (
        receipt.schemaVersion !== 1
        || receipt.receiptType !== RECEIPT_TYPE
        || receipt.patchId !== PATCH_ID
        || receipt.mediasoupVersion !== MEDIASOUP_VERSION
    ) {
        throw new Error('MediaSoup worker build receipt identity is invalid');
    }
    requireExactKeys(receipt.platform, ['os', 'arch'], 'MediaSoup worker build receipt platform');
    if (receipt.platform.os !== paths.platform || receipt.platform.arch !== paths.arch) {
        throw new Error('MediaSoup worker build receipt platform does not match the runtime');
    }
    requireExactKeys(receipt.manifest, ['path', 'sha256'], 'MediaSoup worker build receipt manifest');
    requireExactKeys(receipt.patch, ['path', 'sha256'], 'MediaSoup worker build receipt patch');
    if (
        receipt.manifest.path !== canonicalRelativePath(paths.serverRoot, paths.manifestPath)
        || receipt.manifest.sha256 !== manifestSha256
        || receipt.patch.path !== canonicalRelativePath(paths.serverRoot, paths.patchPath)
        || receipt.patch.sha256 !== manifest.patchSha256
        || JSON.stringify(receipt.sources) !== JSON.stringify(manifest.sources)
        || JSON.stringify(receipt.testFixtures) !== JSON.stringify(manifest.testFixtures.map(
            ({ path: fixturePath, sha256, size }) => ({ path: fixturePath, sha256, size })
        ))
    ) {
        throw new Error('MediaSoup worker build receipt source authority is invalid');
    }
    requireExactKeys(
        receipt.toolchain,
        ['nodeVersion', 'pythonVersion', 'platformRelease', 'buildInputsSha256'],
        'MediaSoup worker build receipt toolchain'
    );
    requireNonEmptyString(receipt.toolchain.nodeVersion, 'MediaSoup worker build receipt nodeVersion');
    requireNonEmptyString(receipt.toolchain.pythonVersion, 'MediaSoup worker build receipt pythonVersion');
    requireNonEmptyString(receipt.toolchain.platformRelease, 'MediaSoup worker build receipt platformRelease');
    requireSha256(receipt.toolchain.buildInputsSha256, 'MediaSoup worker build receipt buildInputsSha256');
    requireExactKeys(
        receipt.regression,
        ['tag', 'status', 'outputSha256', 'binaryPath', 'binarySha256'],
        'MediaSoup worker build receipt regression'
    );
    if (receipt.regression.tag !== manifest.regressionTag || receipt.regression.status !== 'PASS') {
        throw new Error('MediaSoup worker regression did not pass');
    }
    requireSha256(receipt.regression.outputSha256, 'MediaSoup worker regression outputSha256');
    requireSha256(receipt.regression.binarySha256, 'MediaSoup worker regression binarySha256');
    requireExactKeys(receipt.worker, ['path', 'sha256', 'size'], 'MediaSoup worker build receipt worker');
    requireSha256(receipt.worker.sha256, 'MediaSoup worker build receipt worker sha256');
    if (!Number.isSafeInteger(receipt.worker.size) || receipt.worker.size < 1) {
        throw new Error('MediaSoup worker build receipt worker size is invalid');
    }
    const expectedTestPath = canonicalRelativePath(paths.packageRoot, paths.testBinaryPath);
    const expectedWorkerPath = canonicalRelativePath(paths.packageRoot, paths.workerPath);
    if (
        receipt.regression.binaryPath !== expectedTestPath
        || receipt.worker.path !== expectedWorkerPath
        || !fs.statSync(paths.workerPath).isFile()
        || fs.statSync(paths.workerPath).size !== receipt.worker.size
        || sha256File(paths.workerPath) !== receipt.worker.sha256
        || !fs.statSync(paths.testBinaryPath).isFile()
        || sha256File(paths.testBinaryPath) !== receipt.regression.binarySha256
    ) {
        throw new Error('MediaSoup worker build receipt binary authority is invalid');
    }
    for (const source of manifest.sources) {
        if (sha256File(path.join(paths.packageRoot, source.path)) !== source.patchedSha256) {
            throw new Error(`MediaSoup installed source is not patched: ${source.path}`);
        }
    }
    for (const fixture of manifest.testFixtures) {
        const fixturePath = path.join(paths.packageRoot, fixture.path);
        if (
            fs.statSync(fixturePath, { throwIfNoEntry: false })?.size !== fixture.size
            || sha256File(fixturePath) !== fixture.sha256
        ) {
            throw new Error(`MediaSoup installed test fixture is invalid: ${fixture.path}`);
        }
    }
    return Object.freeze({ receipt: Object.freeze(receipt), ...paths });
}

module.exports = {
    MEDIASOUP_VERSION,
    PATCH_ID,
    RECEIPT_TYPE,
    readMediasoupPatchManifest,
    readValidatedMediasoupWorkerReceipt,
    resolveMediasoupWorkerBuildPaths
};
