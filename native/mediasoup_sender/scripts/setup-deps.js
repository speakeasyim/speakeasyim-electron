#!/usr/bin/env node
/**
 * Stages the minimal local dependency set needed for `build.ps1`.
 *
 * This script is intentionally build-only and copy-only:
 * - no git clone / pull
 * - no fetch / npm install
 * - no network access
 *
 * It copies the smallest practical subset from an existing dependency workspace
 * into native/mediasoup_sender/deps/.
 */

const fs = require('fs');
const path = require('path');
const { toWindowsPath, toWslPath } = require('../../../scripts/runtime/windowsPath');
const { spawnSync } = require('child_process');
const { replaceWindowsDependencyBundle } = require('./windows-dependency-transaction');

const SCRIPT_DIR = __dirname;
const PROJECT_DIR = path.resolve(SCRIPT_DIR, '..');
const DEPS_DIR = path.join(PROJECT_DIR, 'deps');
const REPO_ROOT = path.resolve(PROJECT_DIR, '..', '..');
const MANIFEST_VERIFIER = path.join(REPO_ROOT, 'scripts', 'native', 'verify-native-dependency-manifest.js');

const DEFAULT_SOURCE_ROOT =
    process.env.NATIVE_WORKSPACE_ROOT;

const WEBRTC_HEADER_DIRS = [
    'api',
    'rtc_base',
    'modules/include',
    'modules/async_audio_processing',
    'modules/audio_device/include',
    'modules/audio_processing/include',
    'modules/congestion_controller',
    'modules/pacing',
    'modules/portal',
    'modules/rtp_rtcp',
    'modules/video_capture',
    'modules/video_coding',
    'common_video',
    'logging',
    'media/base',
    'media/engine',
    'call',
    'pc',
    'p2p/base',
    'p2p/dtls',
    'video',
    'system_wrappers/include',
    'third_party/abseil-cpp/absl'
];

const HEADER_EXTENSIONS = new Set(['.h', '.hpp', '.inc']);

function printUsage() {
    console.log('Usage: node scripts/setup-deps.js [--source-root <path>]');
    console.log('');
    console.log('Stages the minimal local dependency bundle used by:');
    console.log('  ./build.ps1');
    console.log('');
    console.log('Defaults:');
    console.log('  --source-root <workspace>');
    console.log('');
    console.log('This copies only the addon build subset into deps/:');
    console.log('  libwebrtc/include');
    console.log('  libwebrtc/lib/webrtc.lib');
    console.log('  libwebrtc/src/api/field_trials.cc');
    console.log('  libmediasoupclient/include + mediasoupclient.lib');
    console.log('  libsdptransform/include + sdptransform.lib');
    console.log('  json/include');
}

function normalizeCrossPlatformPath(inputPath) {
    if (!inputPath) return '';
    if (process.platform === 'win32') return toWindowsPath(inputPath.startsWith('/') ? inputPath : path.resolve(inputPath));
    return /^[A-Za-z]:/.test(inputPath) ? toWslPath(inputPath) : path.resolve(inputPath);
}

function parseArgs(argv) {
    let sourceRoot = process.env.SPEAKEASY_MSENDER_DEPS_SOURCE_ROOT || DEFAULT_SOURCE_ROOT;

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            printUsage();
            process.exit(0);
        }

        if (arg === '--source-root') {
            if (i + 1 >= argv.length) {
                throw new Error('--source-root requires a path');
            }
            sourceRoot = argv[i + 1];
            i += 1;
            continue;
        }

        if (arg.startsWith('--source-root=')) {
            sourceRoot = arg.slice('--source-root='.length);
            continue;
        }

        throw new Error(`Unsupported argument: ${arg}`);
    }

    return {
        sourceRoot: normalizeCrossPlatformPath(sourceRoot)
    };
}

function ensureExists(label, targetPath) {
    if (!fs.existsSync(targetPath)) {
        throw new Error(`${label} not found: ${targetPath}`);
    }
    return targetPath;
}

function ensureDir(targetPath) {
    fs.mkdirSync(targetPath, { recursive: true });
}

// Normalize staged text to the line endings used by the dependency manifest.
const TEXT_NORMALIZE_EXTENSIONS = new Set(['.h', '.hpp', '.inc', '.cc']);

function copyFileStrict(sourcePath, targetPath) {
    ensureDir(path.dirname(targetPath));
    if (TEXT_NORMALIZE_EXTENSIONS.has(path.extname(sourcePath))) {
        const normalized = fs.readFileSync(sourcePath, 'utf8').replace(/\r\n/g, '\n');
        fs.writeFileSync(targetPath, normalized, 'utf8');
        return;
    }
    fs.copyFileSync(sourcePath, targetPath);
}

function copyDirectoryRecursive(sourceDir, targetDir) {
    const stack = [{ sourceDir, targetDir }];
    while (stack.length > 0) {
        const current = stack.pop();
        ensureDir(current.targetDir);

        const entries = fs.readdirSync(current.sourceDir, { withFileTypes: true });
        for (const entry of entries) {
            const sourceEntry = path.join(current.sourceDir, entry.name);
            const targetEntry = path.join(current.targetDir, entry.name);

            if (entry.isDirectory()) {
                stack.push({ sourceDir: sourceEntry, targetDir: targetEntry });
                continue;
            }

            copyFileStrict(sourceEntry, targetEntry);
        }
    }
}

function updateDependencyManifest() {
    const result = spawnSync(
        process.execPath,
        [MANIFEST_VERIFIER, '--update', '--only', 'mediasoupSenderWindows'],
        { cwd: REPO_ROOT, stdio: 'inherit', shell: false }
    );
    if (result.error) {
        throw new Error(`Failed to spawn native dependency manifest verifier: ${result.error.message}`);
    }
    if (result.status !== 0) {
        throw new Error(`Native dependency manifest update failed with exit code ${result.status}`);
    }
}

function copyWebRtcHeaders(sourceRoot, targetRoot) {
    for (const relativeDir of WEBRTC_HEADER_DIRS) {
        const sourceDir = ensureExists(`WebRTC header directory ${relativeDir}`, path.join(sourceRoot, relativeDir));
        const targetDir = path.join(targetRoot, relativeDir);

        const stack = [{ sourceDir, targetDir }];
        while (stack.length > 0) {
            const current = stack.pop();
            ensureDir(current.targetDir);

            const entries = fs.readdirSync(current.sourceDir, { withFileTypes: true });
            for (const entry of entries) {
                const sourceEntry = path.join(current.sourceDir, entry.name);
                const targetEntry = path.join(current.targetDir, entry.name);

                if (entry.isDirectory()) {
                    stack.push({ sourceDir: sourceEntry, targetDir: targetEntry });
                    continue;
                }

                if (!HEADER_EXTENSIONS.has(path.extname(entry.name))) {
                    continue;
                }

                copyFileStrict(sourceEntry, targetEntry);
            }
        }
    }
}

function main() {
    const { sourceRoot } = parseArgs(process.argv.slice(2));

    const source = {
        root: ensureExists('Dependency source root', sourceRoot),
        webrtcSource: ensureExists('WebRTC source root', path.join(sourceRoot, 'webrtc-checkout', 'src')),
        webrtcLib: ensureExists('webrtc.lib', path.join(sourceRoot, 'webrtc-checkout', 'src', 'out', 'Release', 'obj', 'webrtc.lib')),
        fieldTrialsCc: ensureExists('field_trials.cc', path.join(sourceRoot, 'webrtc-checkout', 'src', 'api', 'field_trials.cc')),
        jsonInclude: ensureExists('json include directory', path.join(sourceRoot, 'json', 'include')),
        mediasoupclientInclude: ensureExists(
            'libmediasoupclient include directory',
            path.join(sourceRoot, 'libmediasoupclient', 'include')
        ),
        mediasoupclientLib: ensureExists(
            'mediasoupclient.lib',
            path.join(sourceRoot, 'libmediasoupclient-build', 'Release', 'mediasoupclient.lib')
        ),
        sdptransformInclude: ensureExists(
            'libsdptransform include directory',
            path.join(sourceRoot, 'libmediasoupclient-build', '_deps', 'libsdptransform-src', 'include')
        ),
        sdptransformLib: ensureExists(
            'sdptransform.lib',
            path.join(sourceRoot, 'libmediasoupclient-build', '_deps', 'libsdptransform-build', 'Release', 'sdptransform.lib')
        )
    };

    console.log('========================================');
    console.log(' mediasoup_sender Dependency Staging');
    console.log('========================================');
    console.log('');
    console.log(`Source root: ${source.root}`);
    console.log(`Target deps: ${DEPS_DIR}`);
    console.log('');

    replaceWindowsDependencyBundle({
      projectDir: PROJECT_DIR,
      depsDir: DEPS_DIR,
      manifestPath: path.join(REPO_ROOT, 'native', 'native-dependency-manifest.json'),
      populate(stagingRoot) {
        const stagingTargets = {
            libwebrtc: path.join(stagingRoot, 'libwebrtc'),
            json: path.join(stagingRoot, 'json'),
            mediasoupclient: path.join(stagingRoot, 'libmediasoupclient'),
            sdptransform: path.join(stagingRoot, 'libsdptransform')
        };
        console.log('[1/4] Staging libwebrtc...');
        copyFileStrict(source.webrtcLib, path.join(stagingTargets.libwebrtc, 'lib', 'webrtc.lib'));
        copyFileStrict(source.fieldTrialsCc, path.join(stagingTargets.libwebrtc, 'src', 'api', 'field_trials.cc'));
        copyWebRtcHeaders(source.webrtcSource, path.join(stagingTargets.libwebrtc, 'include'));
        console.log('  libwebrtc staged');

        console.log('[2/4] Staging nlohmann/json...');
        copyDirectoryRecursive(source.jsonInclude, path.join(stagingTargets.json, 'include'));
        console.log('  json staged');

        console.log('[3/4] Staging libmediasoupclient...');
        copyDirectoryRecursive(source.mediasoupclientInclude, path.join(stagingTargets.mediasoupclient, 'include'));
        copyFileStrict(
            source.mediasoupclientLib,
            path.join(stagingTargets.mediasoupclient, 'lib', 'mediasoupclient.lib')
        );
        console.log('  libmediasoupclient staged');

        console.log('[4/4] Staging libsdptransform...');
        copyDirectoryRecursive(source.sdptransformInclude, path.join(stagingTargets.sdptransform, 'include'));
        copyFileStrict(source.sdptransformLib, path.join(stagingTargets.sdptransform, 'lib', 'sdptransform.lib'));
        console.log('  libsdptransform staged');
      },
      updateManifest: updateDependencyManifest
    });

    console.log('');
    console.log('Staging complete.');
    console.log('Manifest updated — review and commit native/native-dependency-manifest.json together with deps/ changes.');
    console.log('');
    console.log('You can now build locally with:');
    console.log('  ./build.ps1');
    console.log('');
    console.log('Full dependency rebuilds are handled by workspace/bootstrap-windows.ps1.');
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error('');
        console.error(error);
        process.exit(1);
    }
}

module.exports = { main };
