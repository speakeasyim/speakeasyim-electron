import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { pathToFileURL } from 'url';
import mediasoupWorkerBuildAuthority from '../lib/mediasoup/mediasoupWorkerBuildAuthority.cjs';

const {
    MEDIASOUP_VERSION,
    PATCH_ID,
    RECEIPT_TYPE,
    readMediasoupPatchManifest,
    readValidatedMediasoupWorkerReceipt
} = mediasoupWorkerBuildAuthority;

function sha256(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

function sha256File(filePath) {
    return sha256(fs.readFileSync(filePath));
}

function canonicalRelativePath(rootPath, filePath) {
    return path.relative(rootPath, filePath).replace(/\\/gu, '/');
}

function parseArgs(argv) {
    const options = {};
    for (const argument of argv) {
        if (!argument.startsWith('--')) throw new Error(`Unexpected argument: ${argument}`);
        const separator = argument.indexOf('=');
        if (separator === -1) options[argument.slice(2)] = true;
        else options[argument.slice(2, separator)] = argument.slice(separator + 1);
    }
    return options;
}

function parseUnifiedPatch(contents) {
    const lines = contents.split('\n');
    const filePatches = new Map();
    let index = 0;
    while (index < lines.length) {
        if (!lines[index].startsWith('diff --git ')) {
            index += 1;
            continue;
        }
        const match = /^diff --git a\/(.+) b\/(.+)$/u.exec(lines[index]);
        if (!match || match[1] !== match[2] || filePatches.has(match[1])) {
            throw new Error(`Invalid unified patch file header at line ${index + 1}`);
        }
        const filePath = match[1];
        index += 1;
        if (lines[index] !== `--- a/${filePath}` || lines[index + 1] !== `+++ b/${filePath}`) {
            throw new Error(`Invalid unified patch path authority for ${filePath}`);
        }
        index += 2;
        const hunks = [];
        while (index < lines.length && !lines[index].startsWith('diff --git ')) {
            const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(lines[index]);
            if (!header) {
                if (lines[index] === '') {
                    index += 1;
                    continue;
                }
                throw new Error(`Invalid unified patch hunk for ${filePath} at line ${index + 1}`);
            }
            const oldStart = Number(header[1]);
            const oldCount = header[2] === undefined ? 1 : Number(header[2]);
            const newCount = header[4] === undefined ? 1 : Number(header[4]);
            index += 1;
            const oldLines = [];
            const newLines = [];
            while (
                index < lines.length
                && !lines[index].startsWith('@@ ')
                && !lines[index].startsWith('diff --git ')
            ) {
                if (lines[index] === '' && index === lines.length - 1) {
                    index += 1;
                    break;
                }
                const marker = lines[index][0];
                const content = lines[index].slice(1);
                if (marker === ' ') {
                    oldLines.push(content);
                    newLines.push(content);
                } else if (marker === '-') {
                    oldLines.push(content);
                } else if (marker === '+') {
                    newLines.push(content);
                } else {
                    throw new Error(`Invalid unified patch line for ${filePath} at line ${index + 1}`);
                }
                index += 1;
            }
            if (oldLines.length !== oldCount || newLines.length !== newCount) {
                throw new Error(`Unified patch hunk counts are invalid for ${filePath}`);
            }
            hunks.push({ oldStart, oldLines, newLines });
        }
        if (hunks.length === 0) throw new Error(`Unified patch has no hunks for ${filePath}`);
        filePatches.set(filePath, hunks);
    }
    return filePatches;
}

function matchesAt(lines, candidate, start) {
    return candidate.every((line, offset) => lines[start + offset] === line);
}

function applyExactHunks(contents, hunks, filePath) {
    const hadFinalNewline = contents.endsWith('\n');
    const lines = contents.split('\n');
    if (hadFinalNewline) lines.pop();
    let lineOffset = 0;
    for (const hunk of hunks) {
        const declaredIndex = hunk.oldStart - (hunk.oldLines.length === 0 ? 0 : 1) + lineOffset;
        const matches = [];
        if (hunk.oldLines.length === 0) {
            if (declaredIndex >= 0 && declaredIndex <= lines.length) matches.push(declaredIndex);
        } else {
            for (let index = 0; index <= lines.length - hunk.oldLines.length; index += 1) {
                if (matchesAt(lines, hunk.oldLines, index)) matches.push(index);
            }
        }
        const ranked = matches
            .map((index) => ({ index, distance: Math.abs(index - declaredIndex) }))
            .sort((left, right) => left.distance - right.distance || left.index - right.index);
        if (ranked.length === 0 || (ranked.length > 1 && ranked[0].distance === ranked[1].distance)) {
            throw new Error(`Unified patch hunk for ${filePath} has no unique nearest declared location`);
        }
        const targetIndex = ranked[0].index;
        lines.splice(targetIndex, hunk.oldLines.length, ...hunk.newLines);
        lineOffset += hunk.newLines.length - hunk.oldLines.length;
    }
    return `${lines.join('\n')}${hadFinalNewline ? '\n' : ''}`;
}

function validatePackageVersion(packageJsonPath) {
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    if (packageJson.version !== MEDIASOUP_VERSION) {
        throw new Error(`MediaSoup version must be exactly ${MEDIASOUP_VERSION}`);
    }
}

function applyPatch({ paths, manifest }, selectedPaths = null) {
    const filePatches = parseUnifiedPatch(fs.readFileSync(paths.patchPath, 'utf8'));
    const manifestPaths = manifest.sources.map((source) => source.path).sort();
    if (JSON.stringify([...filePatches.keys()].sort()) !== JSON.stringify(manifestPaths)) {
        throw new Error('MediaSoup patch file set does not match the manifest');
    }
    const allowed = selectedPaths ? new Set(selectedPaths) : null;
    for (const source of manifest.sources) {
        if (allowed && !allowed.has(source.path)) continue;
        const filePath = path.join(paths.packageRoot, source.path);
        const currentSha256 = sha256File(filePath);
        if (currentSha256 === source.patchedSha256) continue;
        if (currentSha256 !== source.pristineSha256) {
            throw new Error(`MediaSoup source is neither pristine nor patched: ${source.path}`);
        }
        const patched = applyExactHunks(fs.readFileSync(filePath, 'utf8'), filePatches.get(source.path), source.path);
        if (sha256(patched) !== source.patchedSha256) {
            throw new Error(`MediaSoup patch output hash is invalid for ${source.path}`);
        }
        fs.writeFileSync(filePath, patched, 'utf8');
    }
}

function verifyPatchedSources({ paths, manifest }) {
    for (const source of manifest.sources) {
        if (sha256File(path.join(paths.packageRoot, source.path)) !== source.patchedSha256) {
            throw new Error(`MediaSoup patched source verification failed: ${source.path}`);
        }
    }
}

function materializeTestFixtures({ paths, manifest }) {
    for (const fixture of manifest.testFixtures) {
        const fixturePath = path.join(paths.packageRoot, fixture.path);
        const existing = fs.statSync(fixturePath, { throwIfNoEntry: false });
        if (existing) {
            if (!existing.isFile() || existing.size !== fixture.size || sha256File(fixturePath) !== fixture.sha256) {
                throw new Error(`MediaSoup test fixture has unexpected bytes: ${fixture.path}`);
            }
            continue;
        }
        const bytes = Buffer.from(fixture.base64, 'base64');
        fs.mkdirSync(path.dirname(fixturePath), { recursive: true });
        fs.writeFileSync(fixturePath, bytes, { flag: 'wx' });
        if (fs.statSync(fixturePath).size !== fixture.size || sha256File(fixturePath) !== fixture.sha256) {
            throw new Error(`MediaSoup test fixture write failed: ${fixture.path}`);
        }
    }
}

function testFixtureAuthorities(manifest) {
    return manifest.testFixtures.map(({ path: fixturePath, sha256, size }) => ({
        path: fixturePath,
        sha256,
        size
    }));
}

function resolvePython() {
    const candidates = [process.env.PYTHON, process.platform === 'win32' ? 'python' : 'python3', 'python']
        .filter((value, index, values) => value && values.indexOf(value) === index);
    for (const candidate of candidates) {
        const result = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
        if (!result.error && result.status === 0) {
            return {
                command: candidate,
                version: `${result.stdout || ''}${result.stderr || ''}`.trim()
            };
        }
    }
    throw new Error('Python is required to build the patched MediaSoup worker');
}

function runCaptured(command, args, options) {
    const result = spawnSync(command, args, {
        cwd: options.cwd,
        env: options.env,
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024
    });
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    return {
        command,
        args,
        output,
        outputSha256: sha256(output),
        exitCode: Number.isSafeInteger(result.status) ? result.status : null,
        signal: result.signal || null,
        error: result.error || null
    };
}

function requireSuccess(result, label) {
    if (result.error || result.exitCode !== 0 || result.signal !== null) {
        process.stdout.write(result.output);
        throw new Error(`${label} failed with exitCode=${result.exitCode} signal=${result.signal}`, {
            cause: result.error || undefined
        });
    }
}

function buildInputsSha256(paths, manifest) {
    const inputs = {
        npmScriptsSha256: sha256File(path.join(paths.packageRoot, 'npm-scripts.mjs')),
        tasksSha256: sha256File(path.join(paths.packageRoot, 'worker', 'tasks.py')),
        mesonBuildSha256: sha256File(path.join(paths.packageRoot, 'worker', 'meson.build')),
        testFixtures: testFixtureAuthorities(manifest),
        sources: manifest.sources.map(({ path: sourcePath, patchedSha256 }) => ({ sourcePath, patchedSha256 }))
    };
    return sha256(JSON.stringify(inputs));
}

function resetPlatformBuildWorkspace(paths) {
    const machinePath = path.join(
        paths.packageRoot,
        'worker',
        'out',
        'Release',
        'build',
        'meson-info',
        'intro-machines.json'
    );
    const ninjaPath = path.join(
        paths.packageRoot,
        'worker',
        'out',
        'pip_meson_ninja',
        'bin',
        paths.platform === 'win32' ? 'ninja.exe' : 'ninja'
    );
    let matchesPlatform = false;
    try {
        const machines = JSON.parse(fs.readFileSync(machinePath, 'utf8'));
        matchesPlatform = machines.host?.system === (paths.platform === 'win32' ? 'windows' : 'linux')
            && machines.host?.cpu_family === 'x86_64'
            && fs.statSync(ninjaPath).isFile();
    } catch {
        matchesPlatform = false;
    }
    if (matchesPlatform) return;
    fs.rmSync(path.join(paths.packageRoot, 'worker', 'out', 'pip_meson_ninja'), {
        recursive: true,
        force: true
    });
    fs.rmSync(path.join(paths.packageRoot, 'worker', 'out', 'Release', 'build'), {
        recursive: true,
        force: true
    });
}

function retireWorkerBuildWorkspace(paths) {
    const workerRoot = path.join(paths.packageRoot, 'worker');
    fs.rmSync(path.join(workerRoot, 'out', 'pip_meson_ninja'), { recursive: true, force: true });
    fs.rmSync(path.join(workerRoot, 'out', 'Release', 'build'), { recursive: true, force: true });
    const subprojectsRoot = path.join(workerRoot, 'subprojects');
    for (const entry of fs.readdirSync(subprojectsRoot, { withFileTypes: true })) {
        if (entry.name === 'packagefiles' || (entry.isFile() && entry.name.endsWith('.wrap'))) continue;
        fs.rmSync(path.join(subprojectsRoot, entry.name), { recursive: true, force: true });
    }
}

function writeJsonAtomic(filePath, value) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o644 });
    fs.chmodSync(temporaryPath, 0o644);
    fs.rmSync(filePath, { force: true });
    fs.renameSync(temporaryPath, filePath);
}

function buildPatchedWorker(authority) {
    const { paths, manifest, manifestSha256 } = authority;
    applyPatch(authority);
    verifyPatchedSources(authority);
    materializeTestFixtures(authority);
    const python = resolvePython();
    const env = {
        ...process.env,
        PYTHON: python.command,
        MEDIASOUP_TEST_TAGS: manifest.regressionTag
    };
    resetPlatformBuildWorkspace(paths);
    const regression = runCaptured(process.execPath, ['npm-scripts.mjs', 'test:worker'], {
        cwd: paths.packageRoot,
        env
    });
    requireSuccess(regression, 'Patched MediaSoup probation regression');
    const build = runCaptured(process.execPath, ['npm-scripts.mjs', 'worker:build'], {
        cwd: paths.packageRoot,
        env
    });
    requireSuccess(build, 'Patched MediaSoup worker build');
    if (!fs.statSync(paths.workerPath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Patched MediaSoup worker binary is missing: ${paths.workerPath}`);
    }
    if (!fs.statSync(paths.testBinaryPath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Patched MediaSoup regression binary is missing: ${paths.testBinaryPath}`);
    }
    retireWorkerBuildWorkspace(paths);
    const receipt = {
        schemaVersion: 1,
        receiptType: RECEIPT_TYPE,
        patchId: PATCH_ID,
        mediasoupVersion: MEDIASOUP_VERSION,
        platform: { os: paths.platform, arch: paths.arch },
        manifest: {
            path: canonicalRelativePath(paths.serverRoot, paths.manifestPath),
            sha256: manifestSha256
        },
        patch: {
            path: canonicalRelativePath(paths.serverRoot, paths.patchPath),
            sha256: manifest.patchSha256
        },
        sources: manifest.sources,
        testFixtures: testFixtureAuthorities(manifest),
        toolchain: {
            nodeVersion: process.version,
            pythonVersion: python.version,
            platformRelease: os.release(),
            buildInputsSha256: buildInputsSha256(paths, manifest)
        },
        regression: {
            tag: manifest.regressionTag,
            status: 'PASS',
            outputSha256: regression.outputSha256,
            binaryPath: canonicalRelativePath(paths.packageRoot, paths.testBinaryPath),
            binarySha256: sha256File(paths.testBinaryPath)
        },
        worker: {
            path: canonicalRelativePath(paths.packageRoot, paths.workerPath),
            sha256: sha256File(paths.workerPath),
            size: fs.statSync(paths.workerPath).size
        }
    };
    writeJsonAtomic(paths.receiptPath, receipt);
    const validated = readValidatedMediasoupWorkerReceipt({
        serverRoot: paths.serverRoot,
        platform: paths.platform,
        arch: paths.arch
    });
    console.log(`MEDIASOUP_WORKER_BUILD_RECEIPT=${validated.receiptPath}`);
}

function main() {
    const options = parseArgs(process.argv.slice(2));
    const authority = readMediasoupPatchManifest();
    validatePackageVersion(authority.paths.packageJsonPath);
    if (Object.keys(options).length !== 0) throw new Error('Unsupported MediaSoup worker installer option');
    buildPatchedWorker(authority);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
    try {
        main();
    } catch (error) {
        console.error(`Patched MediaSoup worker installation failed: ${error.message}`);
        process.exitCode = 1;
    }
}

export { applyExactHunks, parseUnifiedPatch, retireWorkerBuildWorkspace, writeJsonAtomic };
