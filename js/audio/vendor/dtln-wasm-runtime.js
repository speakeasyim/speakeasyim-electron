const DTLN_SAMPLE_BLOCK_SIZE = 512;
const DTLN_SIZEOF_FLOAT32 = 4;
let compiledDtlnModulePromise = null;

function missingImport(moduleName, importName) {
    throw new Error(`Unsupported DTLN wasm import: ${moduleName}.${importName}`);
}

function getRandomByte() {
    return Math.floor(Math.random() * 256) & 0xff;
}

function fillRandomBytes(bytes) {
    const cryptoApi = globalThis.crypto;
    if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
        const maxChunk = 65536;
        for (let offset = 0; offset < bytes.length; offset += maxChunk) {
            cryptoApi.getRandomValues(bytes.subarray(offset, Math.min(bytes.length, offset + maxChunk)));
        }
        return;
    }

    for (let index = 0; index < bytes.length; index += 1) {
        bytes[index] = getRandomByte();
    }
}

function writeUtf8String(memory, pointer, maxBytes, value) {
    if (!pointer || maxBytes <= 0) {
        return;
    }

    const text = String(value);
    const bytes = new Uint8Array(memory.buffer, pointer, maxBytes);
    const maxTextBytes = Math.max(0, maxBytes - 1);

    if (typeof TextEncoder === 'function') {
        const encoded = new TextEncoder().encode(text);
        bytes.set(encoded.subarray(0, maxTextBytes));
        bytes[Math.min(encoded.length, maxTextBytes)] = 0;
        return;
    }

    const length = Math.min(maxTextBytes, text.length);
    for (let index = 0; index < length; index += 1) {
        bytes[index] = text.charCodeAt(index) & 0x7f;
    }
    bytes[length] = 0;
}

function readUtf8String(memory, pointer, length) {
    const bytes = new Uint8Array(memory.buffer, pointer, length);
    if (typeof TextDecoder === 'function') {
        return new TextDecoder('utf-8').decode(bytes);
    }

    let text = '';
    for (let index = 0; index < bytes.length; index += 1) {
        text += String.fromCharCode(bytes[index]);
    }
    return text;
}

export async function createDtlnWasmRuntime(wasmBinary, options = {}) {
    if (!(wasmBinary instanceof ArrayBuffer)) {
        throw new Error('createDtlnWasmRuntime requires an ArrayBuffer wasmBinary');
    }

    if (!compiledDtlnModulePromise) {
        compiledDtlnModulePromise = WebAssembly.compile(wasmBinary);
    }
    const compiledModule = await compiledDtlnModulePromise;
    let instance = null;

    const getExports = () => {
        if (!instance?.exports) {
            throw new Error('DTLN wasm instance is not initialized');
        }
        return instance.exports;
    };

    const getMemory = () => {
        const memory = getExports().memory;
        if (!(memory instanceof WebAssembly.Memory)) {
            throw new Error('DTLN wasm export memory is unavailable');
        }
        return memory;
    };

    const getDataView = () => new DataView(getMemory().buffer);

    const reportWasmText = (fd, text) => {
        const trimmed = String(text || '').trim();
        if (!trimmed) {
            return;
        }

        if (typeof options.onLog === 'function') {
            const level = /^(error|fatal|panic|abort)/i.test(trimmed)
                ? 'error'
                : (fd === 2 ? 'debug' : 'info');
            options.onLog(level, trimmed);
        }
    };

    const env = {
        __syscall_getcwd: (bufferPtr, size) => {
            writeUtf8String(getMemory(), bufferPtr, size, '/');
            return 0;
        }
    };

    const wasi = {
        clock_time_get: (_clockId, _precision, timePtr) => {
            getDataView().setBigUint64(timePtr, BigInt(Date.now()) * 1000000n, true);
            return 0;
        },
        environ_get: () => 0,
        environ_sizes_get: (countPtr, bufferSizePtr) => {
            const view = getDataView();
            view.setUint32(countPtr, 0, true);
            view.setUint32(bufferSizePtr, 0, true);
            return 0;
        },
        fd_close: () => 0,
        fd_seek: (_fd, _offset, _whence, newOffsetPtr) => {
            getDataView().setBigUint64(newOffsetPtr, 0n, true);
            return 0;
        },
        fd_write: (fd, iovsPtr, iovsLength, writtenPtr) => {
            const view = getDataView();
            const memory = getMemory();
            let written = 0;
            let text = '';

            for (let index = 0; index < iovsLength; index += 1) {
                const entryPtr = iovsPtr + index * 8;
                const pointer = view.getUint32(entryPtr, true);
                const length = view.getUint32(entryPtr + 4, true);
                written += length;
                text += readUtf8String(memory, pointer, length);
            }

            view.setUint32(writtenPtr, written, true);
            reportWasmText(fd, text);
            return 0;
        },
        proc_exit: (code) => {
            throw new Error(`DTLN wasm called proc_exit(${code})`);
        },
        random_get: (pointer, length) => {
            fillRandomBytes(new Uint8Array(getMemory().buffer, pointer, length));
            return 0;
        }
    };

    for (const importDescriptor of WebAssembly.Module.imports(compiledModule)) {
        if (importDescriptor.kind !== 'function') {
            missingImport(importDescriptor.module, importDescriptor.name);
        }

        if (importDescriptor.module === 'env' && typeof env[importDescriptor.name] === 'function') {
            continue;
        }

        if (importDescriptor.module === 'wasi_snapshot_preview1' && typeof wasi[importDescriptor.name] === 'function') {
            continue;
        }

        missingImport(importDescriptor.module, importDescriptor.name);
    }

    instance = await WebAssembly.instantiate(compiledModule, {
        env,
        wasi_snapshot_preview1: wasi
    });

    const exports = getExports();
    const requiredFunctions = [
        '_initialize',
        'dtln_create_wasm',
        'dtln_destroy_wasm',
        'dtln_denoise_wasm',
        'dtln_get_audio_buffer'
    ];

    for (const functionName of requiredFunctions) {
        if (typeof exports[functionName] !== 'function') {
            throw new Error(`DTLN wasm export ${functionName} is unavailable`);
        }
    }

    exports._initialize();

    return {
        blockSize: DTLN_SAMPLE_BLOCK_SIZE,

        create() {
            const handle = exports.dtln_create_wasm();
            if (!Number.isSafeInteger(handle) || handle < 1) {
                throw new Error(`DTLN wasm failed to create an engine: handle=${handle}`);
            }
            return handle;
        },

        destroy(handle) {
            const status = exports.dtln_destroy_wasm(handle);
            if (status !== 0) {
                throw new Error(`DTLN wasm failed to destroy engine ${handle}: status=${status}`);
            }
        },

        dispose() {
            instance = null;
        },

        denoise(handle, input, output) {
            if (!(input instanceof Float32Array) || input.length !== DTLN_SAMPLE_BLOCK_SIZE) {
                throw new Error(`DTLN input must be a Float32Array of ${DTLN_SAMPLE_BLOCK_SIZE} samples`);
            }
            if (!(output instanceof Float32Array) || output.length !== DTLN_SAMPLE_BLOCK_SIZE) {
                throw new Error(`DTLN output must be a Float32Array of ${DTLN_SAMPLE_BLOCK_SIZE} samples`);
            }

            const audioBufferPtr = exports.dtln_get_audio_buffer(handle);
            if (!Number.isSafeInteger(audioBufferPtr) || audioBufferPtr < 1) {
                throw new Error(`DTLN wasm returned an invalid audio buffer for engine ${handle}`);
            }
            const heapOffset = audioBufferPtr / DTLN_SIZEOF_FLOAT32;
            const heapF32 = new Float32Array(getMemory().buffer);
            heapF32.set(input, heapOffset);
            const status = exports.dtln_denoise_wasm(handle);
            if (status !== 0) {
                throw new Error(`DTLN wasm denoise failed for engine ${handle}: status=${status}`);
            }
            output.set(heapF32.subarray(heapOffset, heapOffset + DTLN_SAMPLE_BLOCK_SIZE));
        }
    };
}
