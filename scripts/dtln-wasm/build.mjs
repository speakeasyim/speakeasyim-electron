import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const recipeDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(recipeDir, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(recipeDir, 'artifact-manifest.json'), 'utf8'));
const sourceInputs = Object.freeze([
    {
        name: 'dtln',
        url: `${manifest.upstream.repository}/archive/${manifest.upstream.commit}.tar.gz`,
        sha256: manifest.upstream.sourceArchiveSha256
    },
    {
        name: 'tensorflow',
        url: `https://github.com/tensorflow/tensorflow/archive/${manifest.upstream.tensorflowCommit}.tar.gz`,
        sha256: manifest.upstream.tensorflowSourceArchiveSha256
    },
    {
        name: 'xnnpack',
        url: `https://github.com/google/XNNPACK/archive/${manifest.upstream.xnnpackCommit}.tar.gz`,
        sha256: manifest.upstream.xnnpackSourceArchiveSha256
    },
    {
        name: 'flatbuffers',
        url: `https://github.com/google/flatbuffers/archive/${manifest.upstream.flatbuffersCommit}.tar.gz`,
        sha256: manifest.upstream.flatbuffersSourceArchiveSha256
    },
    {
        name: 'ruy',
        url: `https://github.com/google/ruy/archive/${manifest.upstream.ruyCommit}.tar.gz`,
        sha256: manifest.upstream.ruySourceArchiveSha256
    }
]);

function sha256(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

function parseArgs(argv) {
    const options = { install: false, repetitions: 1, resultPath: '' };
    for (const arg of argv) {
        if (arg === '--install') {
            options.install = true;
            continue;
        }
        const match = /^--([^=]+)=(.*)$/u.exec(arg);
        if (!match) throw new Error(`Unsupported argument: ${arg}`);
        if (match[1] === 'repetitions') options.repetitions = Number.parseInt(match[2], 10);
        else if (match[1] === 'result') options.resultPath = path.resolve(match[2]);
        else throw new Error(`Unsupported argument: ${arg}`);
    }
    if (!Number.isSafeInteger(options.repetitions) || options.repetitions < 1 || options.repetitions > 3) {
        throw new Error('--repetitions must be an integer from 1 to 3');
    }
    return options;
}

function download(url) {
    return new Promise((resolve, reject) => {
        const request = https.get(url, { headers: { 'User-Agent': 'speakeasy-dtln-builder' } }, (response) => {
            if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
                response.resume();
                download(new URL(response.headers.location, url)).then(resolve, reject);
                return;
            }
            if (response.statusCode !== 200) {
                response.resume();
                reject(new Error(`DTLN source download failed with HTTP ${response.statusCode}`));
                return;
            }
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => resolve(Buffer.concat(chunks)));
            response.on('error', reject);
        });
        request.on('error', reject);
    });
}

function verifyFile(filePath, expected, label) {
    const actual = sha256(fs.readFileSync(filePath));
    if (actual !== expected) throw new Error(`${label} SHA-256 mismatch: expected ${expected}, got ${actual}`);
}

function moduleContract(bytes) {
    const module = new WebAssembly.Module(bytes);
    return {
        imports: WebAssembly.Module.imports(module).map(({ module: moduleName, name, kind }) => ({ module: moduleName, name, kind })),
        exports: WebAssembly.Module.exports(module).map(({ name, kind }) => ({ name, kind }))
    };
}

function buildImage() {
    const dockerfile = fs.readFileSync(path.join(recipeDir, 'Dockerfile'));
    const tag = `speakeasy-dtln-wasm:${sha256(dockerfile).slice(0, 16)}`;
    execFileSync('docker', ['build', '--platform=linux/amd64', '--tag', tag, recipeDir], { stdio: 'inherit' });
    return tag;
}

function extractArchive(tempRoot, name, archiveBytes) {
    const archivePath = path.join(tempRoot, `${name}.tar.gz`);
    const destination = path.join(tempRoot, name);
    fs.writeFileSync(archivePath, archiveBytes);
    fs.mkdirSync(destination);
    execFileSync('tar', ['xzf', archivePath, '-C', destination, '--strip-components=1']);
    return destination;
}

function replaceExact(filePath, before, after) {
    const source = fs.readFileSync(filePath, 'utf8');
    if (!source.includes(before)) throw new Error(`DTLN source patch anchor is missing in ${filePath}`);
    fs.writeFileSync(filePath, source.replace(before, after));
}

function prepareSource(tempRoot, archives) {
    const sourceRoot = path.join(tempRoot, 'source');
    fs.renameSync(extractArchive(tempRoot, 'dtln-source', archives.dtln), sourceRoot);
    const vendorRoot = path.join(sourceRoot, 'vendor-sources');
    fs.mkdirSync(vendorRoot);
    for (const name of ['tensorflow', 'xnnpack', 'flatbuffers', 'ruy']) {
        fs.renameSync(extractArchive(tempRoot, `${name}-source`, archives[name]), path.join(vendorRoot, name));
    }
    replaceExact(
        path.join(vendorRoot, 'xnnpack', 'CMakeLists.txt'),
        'ELSEIF(NOT CMAKE_SYSTEM_NAME MATCHES "^(Darwin|Linux|Android|Windows|CYGWIN|MSYS)$")',
        'ELSEIF(NOT CMAKE_SYSTEM_NAME MATCHES "^(Darwin|Linux|Android|Windows|CYGWIN|MSYS|Emscripten)$")'
    );
    replaceExact(
        path.join(vendorRoot, 'flatbuffers', 'include', 'flatbuffers', 'flatbuffers.h'),
        '    TableKeyComparator &operator=(const TableKeyComparator &other) {\n      buf_ = other.buf_;\n      return *this;\n    }',
        '    TableKeyComparator &operator=(const TableKeyComparator &other) = delete;'
    );
    verifyFile(path.join(sourceRoot, 'tflite', 'tflite-prebuilt.wasm.tar.bz2'), manifest.upstream.tfliteArchiveSha256, 'TensorFlow Lite archive');
    verifyFile(path.join(sourceRoot, 'model', 'model_quant_1.tflite'), manifest.upstream.model1Sha256, 'DTLN model 1');
    verifyFile(path.join(sourceRoot, 'model', 'model_quant_2.tflite'), manifest.upstream.model2Sha256, 'DTLN model 2');
    fs.cpSync(path.join(recipeDir, 'overrides'), sourceRoot, { recursive: true, force: true });
    return sourceRoot;
}

function buildOnce(imageTag, sourceRoot, tempRoot, index) {
    const outputRoot = path.join(tempRoot, `output-${index}`);
    fs.mkdirSync(outputRoot);
    const command = [
        'set -euo pipefail',
        'rm -rf /workspace/dtln-rs',
        'cp -a /source /workspace/dtln-rs',
        'cd /workspace/dtln-rs',
        'export SOURCE_DATE_EPOCH=946684800',
        'tar xjf tflite/tflite-prebuilt.wasm.tar.bz2 -C tflite',
        'if ! emcmake cmake -S vendor-sources/tensorflow/tensorflow/lite -B /workspace/tflite-build -DCMAKE_BUILD_TYPE=Release -DTFLITE_ENABLE_XNNPACK=ON -DTFLITE_ENABLE_INSTALL=OFF -DBUILD_SHARED_LIBS=OFF -DCMAKE_C_FLAGS="-O3 -flto -msimd128 -ffile-prefix-map=/workspace=src -ffile-prefix-map=/emsdk=sdk" -DCMAKE_CXX_FLAGS="-O3 -flto -msimd128 -ffile-prefix-map=/workspace=src -ffile-prefix-map=/emsdk=sdk -fno-exceptions" -DFETCHCONTENT_SOURCE_DIR_XNNPACK=/workspace/dtln-rs/vendor-sources/xnnpack -DFETCHCONTENT_SOURCE_DIR_FLATBUFFERS=/workspace/dtln-rs/vendor-sources/flatbuffers -DFETCHCONTENT_SOURCE_DIR_RUY=/workspace/dtln-rs/vendor-sources/ruy >/tmp/dtln-tflite-configure.log 2>&1; then tail -n 200 /tmp/dtln-tflite-configure.log; exit 1; fi',
        'if ! cmake --build /workspace/tflite-build --target tensorflow-lite --parallel 12 -- -s >/tmp/dtln-tflite-build.log 2>&1; then tail -n 200 /tmp/dtln-tflite-build.log; exit 1; fi',
        'mkdir -p tflite/lib-rebuilt',
        'for original in tflite/lib/*.a; do base="$(basename "$original")"; if [[ "$base" == libXNNPACK.a ]]; then cp "$original" "tflite/lib-rebuilt/$base"; else mapfile -t matches < <(find /workspace/tflite-build -type f -name "$base"); [[ ${#matches[@]} -eq 1 ]]; cp "${matches[0]}" "tflite/lib-rebuilt/$base"; fi; done',
        'export CFLAGS_wasm32_unknown_emscripten="-O3 -flto -msimd128 -ffile-prefix-map=/workspace=src -ffile-prefix-map=/emsdk=sdk -fno-exceptions"',
        'export CXXFLAGS_wasm32_unknown_emscripten="-O3 -flto -msimd128 -ffile-prefix-map=/workspace=src -ffile-prefix-map=/emsdk=sdk -fno-exceptions"',
        'export RUSTC_BOOTSTRAP=1',
        'cargo build --quiet --locked --release --no-default-features --target wasm32-unknown-emscripten --bin dtln-rs -Z build-std=std,panic_abort',
        'cp target/wasm32-unknown-emscripten/release/dtln_rs.wasm /output/dtln_rs.wasm'
    ].join('\n');
    execFileSync('docker', [
        'run', '--rm', '--platform=linux/amd64',
        '--volume', `${sourceRoot}:/source:ro`,
        '--volume', `${outputRoot}:/output`,
        imageTag, 'bash', '-lc', command
    ], { stdio: 'inherit' });
    const outputPath = path.join(outputRoot, 'dtln_rs.wasm');
    execFileSync('wasm-strip', [outputPath]);
    const bytes = fs.readFileSync(outputPath);
    return { outputPath, bytes, sha256: sha256(bytes), contract: moduleContract(bytes) };
}

const options = parseArgs(process.argv.slice(2));
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'speakeasy-dtln-build-'));
try {
    const archiveEntries = await Promise.all(sourceInputs.map(async (input) => {
        const bytes = await download(input.url);
        const actual = sha256(bytes);
        if (actual !== input.sha256) throw new Error(`${input.name} source archive SHA-256 mismatch: expected ${input.sha256}, got ${actual}`);
        return [input.name, bytes];
    }));
    const archives = Object.fromEntries(archiveEntries);
    const sourceRoot = prepareSource(tempRoot, archives);
    const imageTag = buildImage();
    const builds = [];
    for (let index = 0; index < options.repetitions; index += 1) {
        builds.push(buildOnce(imageTag, sourceRoot, tempRoot, index));
    }
    if (new Set(builds.map((build) => build.sha256)).size !== 1) {
        throw new Error(`DTLN builds are not reproducible: ${builds.map((build) => build.sha256).join(', ')}`);
    }
    const selected = builds[0];
    const outDir = path.join(recipeDir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const candidatePath = path.join(outDir, 'dtln_rs.wasm');
    fs.copyFileSync(selected.outputPath, candidatePath);
    if (options.install) fs.copyFileSync(candidatePath, path.join(repoRoot, manifest.artifact.path));
    const result = {
        schemaVersion: 1,
        status: 'PASS',
        sourceCommit: manifest.upstream.commit,
        sourceArchiveSha256: manifest.upstream.sourceArchiveSha256,
        repetitions: options.repetitions,
        reproducible: true,
        installed: options.install,
        artifact: {
            path: options.install ? manifest.artifact.path : path.relative(repoRoot, candidatePath),
            bytes: selected.bytes.length,
            sha256: selected.sha256,
            ...selected.contract
        }
    };
    const resultPath = options.resultPath || path.join(outDir, 'build-result.json');
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    fs.writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`);
    console.log(`DTLN_BUILD_RESULT=${resultPath}`);
    console.log(JSON.stringify(result));
} finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
}
