import {
    MEDIA_E2EE_VERSION,
    MEDIA_FRAME_DIGEST_ALGORITHM,
    MEDIA_FRAME_DIGEST_FRAME_TYPE,
    MEDIA_FRAME_DIGEST_LENGTH,
    MEDIA_FRAME_HEADER_LENGTH,
    MEDIA_FRAME_AUTH_TAG_LENGTH,
    MEDIA_FRAME_MAGIC,
    MEDIA_FRAME_SIGNATURE_LENGTH,
    MEDIA_H264_SIGNATURE_WIRE_LENGTH,
    MEDIA_H264_MAX_NAL_SEGMENTS,
    MEDIA_REPLAY_WINDOW_SIZE
} from '../../../shared/mediaE2eeContract.mjs';

const AES_GCM_NONCE_LENGTH = 12;
const AES_GCM_NONCE_PREFIX_LENGTH = 4;
const H264_AVCC_LENGTH_BYTES = 4;
const H264_NAL_HEADER_BYTES = 1;
const H264_EXTENSION_CLASSIFIER_BYTES = 3;
const H264_SIGNATURE_ALPHABET = '0123456789abcdef';
const SCRATCH_POOL_MIN_LENGTH = 4096;
const SCRATCH_POOL_MAX_RETAINED = 8;
const textEncoder = new TextEncoder();

function bytes(value, fieldName) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    throw new Error(`[MediaFrameV2] ${fieldName} must be bytes`);
}

function concat(chunks) {
    const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const output = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.length;
    }
    return output;
}

export function encodeH264Signature(signature) {
    const input = bytes(signature, 'H264 raw signature');
    if (input.length !== MEDIA_FRAME_SIGNATURE_LENGTH) throw new Error('[MediaFrameV2] invalid H264 raw signature length');
    const output = new Uint8Array(MEDIA_H264_SIGNATURE_WIRE_LENGTH);
    for (let index = 0; index < input.length; index += 1) {
        output[index * 2] = H264_SIGNATURE_ALPHABET.charCodeAt(input[index] >>> 4);
        output[index * 2 + 1] = H264_SIGNATURE_ALPHABET.charCodeAt(input[index] & 15);
    }
    return output;
}

function h264SignatureNibble(value) {
    if (value >= 48 && value <= 57) return value - 48;
    if (value >= 97 && value <= 102) return value - 87;
    throw new Error('[MediaFrameV2] H264 signature footer must be lowercase hexadecimal');
}

export function decodeH264Signature(signature) {
    const input = bytes(signature, 'H264 signature footer');
    if (input.length !== MEDIA_H264_SIGNATURE_WIRE_LENGTH) throw new Error('[MediaFrameV2] invalid H264 signature footer length');
    const output = new Uint8Array(MEDIA_FRAME_SIGNATURE_LENGTH);
    for (let index = 0; index < output.length; index += 1) {
        output[index] = (h264SignatureNibble(input[index * 2]) << 4) | h264SignatureNibble(input[index * 2 + 1]);
    }
    return output;
}

function u32(value) {
    const output = new Uint8Array(4);
    new DataView(output.buffer).setUint32(0, value, false);
    return output;
}

function normalizeCounter(value) {
    const normalized = BigInt(value);
    if (normalized < 0n || normalized > 0xffffffffffffffffn) {
        throw new Error('[MediaFrameV2] counter is outside uint64');
    }
    return normalized;
}

function field(value) {
    const encoded = typeof value === 'string' ? textEncoder.encode(value) : bytes(value, 'binary field');
    return concat([u32(encoded.length), encoded]);
}

const CONTEXT_IDENTITY_FIELDS = Object.freeze([
    'serverProfileId',
    'roomId',
    'roomIncarnationId',
    'mlsGroupId',
    'mediaSurfaceType',
    'mediaSurfaceId',
    'senderDeviceId',
    'mediaStreamId',
    'kind',
    'codec'
]);
const contextIdentityCache = new WeakMap();
const frameTypeFieldCache = new Map();

function contextIdentity(context) {
    const cached = contextIdentityCache.get(context);
    if (cached && CONTEXT_IDENTITY_FIELDS.every((name, index) => cached.values[index] === context[name])) {
        return cached;
    }
    const values = CONTEXT_IDENTITY_FIELDS.map((name) => {
        const value = context[name];
        if (typeof value !== 'string' || value.length === 0) {
            throw new Error(`[MediaFrameV2] context string field ${name} is required`);
        }
        return value;
    });
    const identity = Object.freeze({
        values,
        prefix: concat([field(MEDIA_E2EE_VERSION), ...values.map(field)]),
        key: values.map((value) => `${value.length}:${value}`).join('|')
    });
    if (context !== null && typeof context === 'object') contextIdentityCache.set(context, identity);
    return identity;
}

function frameTypeField(frameType) {
    if (typeof frameType !== 'string' || frameType.length === 0) {
        throw new Error('[MediaFrameV2] context string field frameType is required');
    }
    let encoded = frameTypeFieldCache.get(frameType);
    if (!encoded) {
        encoded = field(frameType);
        frameTypeFieldCache.set(frameType, encoded);
    }
    return encoded;
}

function createFrameAad(identity, frameType, epoch, counter, clearCodecBytes) {
    const typeField = frameTypeField(frameType);
    const clear = bytes(clearCodecBytes, 'binary field');
    const segmentIndexOffset = identity.prefix.length + typeField.length + 4 + 8;
    const aad = new Uint8Array(segmentIndexOffset + 4 + 4 + clear.length);
    const view = new DataView(aad.buffer, aad.byteOffset, aad.byteLength);
    let offset = 0;
    aad.set(identity.prefix, offset);
    offset += identity.prefix.length;
    aad.set(typeField, offset);
    offset += typeField.length;
    view.setUint32(offset, epoch, false);
    offset += 4;
    view.setBigUint64(offset, normalizeCounter(counter), false);
    offset += 8 + 4;
    view.setUint32(offset, clear.length, false);
    offset += 4;
    aad.set(clear, offset);
    return Object.freeze({
        bytes: aad,
        forSegment(segmentIndex) {
            view.setUint32(segmentIndexOffset, segmentIndex, false);
            return aad;
        }
    });
}

export function encodeMediaFrameContext(context, { epoch, counter, frameType, segmentIndex, clearCodecBytes }) {
    if (!Number.isInteger(epoch) || epoch < 0 || epoch > 0xffffffff) {
        throw new Error('[MediaFrameV2] epoch must be uint32');
    }
    return createFrameAad(contextIdentity(context), frameType, epoch, counter, clearCodecBytes).forSegment(segmentIndex).slice();
}

export function encodeFrameKeyCertificatePayload(metadata) {
    return encodeMediaFrameContext(metadata, {
        epoch: 0,
        counter: 0n,
        frameType: 'certificate',
        segmentIndex: 0,
        clearCodecBytes: base64UrlToBytes(metadata.frameKeyPublicKey, 'frameKeyPublicKey')
    });
}

export function bytesToBase64Url(value) {
    const data = bytes(value, 'base64url input');
    let binary = '';
    for (let offset = 0; offset < data.length; offset += 0x8000) {
        binary += String.fromCharCode(...data.subarray(offset, Math.min(offset + 0x8000, data.length)));
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

export function base64UrlToBytes(value, fieldName = 'base64url') {
    if (typeof value !== 'string' || value.length === 0 || !/^[A-Za-z0-9_-]+$/u.test(value)) {
        throw new Error(`[MediaFrameV2] ${fieldName} must be base64url`);
    }
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const binary = atob(padded);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function writeFrameHeader(target, offset, epoch, counter) {
    target.set(MEDIA_FRAME_MAGIC, offset);
    const view = new DataView(target.buffer, target.byteOffset + offset, MEDIA_FRAME_HEADER_LENGTH);
    view.setUint32(4, epoch, false);
    view.setBigUint64(8, counter, false);
    return offset + MEDIA_FRAME_HEADER_LENGTH;
}

export function decodeFrameHeader(data, offset = 0) {
    const input = bytes(data, 'frame');
    if (offset < 0 || offset + MEDIA_FRAME_HEADER_LENGTH > input.length) {
        throw new Error('[MediaFrameV2] frame header is truncated');
    }
    for (let index = 0; index < MEDIA_FRAME_MAGIC.length; index += 1) {
        if (input[offset + index] !== MEDIA_FRAME_MAGIC[index]) {
            throw new Error('[MediaFrameV2] SEM3 frame magic is missing');
        }
    }
    const view = new DataView(input.buffer, input.byteOffset + offset, MEDIA_FRAME_HEADER_LENGTH);
    return Object.freeze({
        epoch: view.getUint32(4, false),
        counter: view.getBigUint64(8, false)
    });
}

function startCodeLengthAt(data, offset) {
    if (offset + 3 > data.length || data[offset] !== 0 || data[offset + 1] !== 0) return 0;
    if (data[offset + 2] === 1) return 3;
    if (offset + 4 <= data.length && data[offset + 2] === 0 && data[offset + 3] === 1) return 4;
    return 0;
}

function findStartCode(data, offset, end = data.length) {
    let search = offset + 2;
    while (search < end) {
        const one = data.indexOf(1, search);
        if (one < 0 || one - 2 > end - 3) return -1;
        if (one - 3 >= offset && data[one - 3] === 0 && data[one - 2] === 0 && data[one - 1] === 0) return one - 3;
        if (one - 2 >= offset && data[one - 2] === 0 && data[one - 1] === 0) return one - 2;
        search = one + 1;
    }
    return -1;
}

function readU32(data, offset) {
    return new DataView(data.buffer, data.byteOffset + offset, 4).getUint32(0, false);
}

const scratchPool = [];

function scratchClassLength(minLength) {
    let length = SCRATCH_POOL_MIN_LENGTH;
    while (length < minLength) length *= 2;
    return length;
}

function acquireScratch(minLength) {
    for (let index = 0; index < scratchPool.length; index += 1) {
        if (scratchPool[index].length >= minLength) {
            const [buffer] = scratchPool.splice(index, 1);
            return buffer;
        }
    }
    return new Uint8Array(scratchClassLength(minLength));
}

function releaseScratch(buffer) {
    if (!(buffer instanceof Uint8Array) || buffer.byteOffset !== 0 || buffer.length !== buffer.buffer.byteLength) return;
    if (scratchPool.length >= SCRATCH_POOL_MAX_RETAINED) scratchPool.shift();
    scratchPool.push(buffer);
}

function escapedLengthBound(length) {
    return length + (length >> 1) + 2;
}

function escapeAnnexBChunk(input, output, state) {
    const length = input.length;
    let used = state.used;
    let zeroCount = state.zeroCount;
    let index = 0;
    while (index < length) {
        if (zeroCount === 0) {
            const nextZero = input.indexOf(0, index);
            const runEnd = nextZero < 0 ? length : nextZero;
            if (runEnd > index) {
                output.set(input.subarray(index, runEnd), used);
                used += runEnd - index;
                index = runEnd;
            }
            if (index >= length) break;
        }
        const value = input[index];
        if ((zeroCount >= 2 && value <= 3) || (zeroCount === 1 && value === 3)) {
            output[used] = 3;
            used += 1;
            zeroCount = 0;
        }
        output[used] = value;
        used += 1;
        zeroCount = value === 0 ? zeroCount + 1 : 0;
        index += 1;
    }
    state.used = used;
    state.zeroCount = zeroCount;
}

function finishEscapedAnnexB(output, state) {
    if (state.zeroCount > 0) output[state.used++] = 3;
    return state.used;
}

function escapeAnnexBInto(input, output, offset) {
    const state = { used: offset, zeroCount: 0 };
    escapeAnnexBChunk(input, output, state);
    return finishEscapedAnnexB(output, state);
}

export function escapeAnnexB(data) {
    const input = bytes(data, 'Annex-B payload');
    const output = new Uint8Array(escapedLengthBound(input.length));
    return output.subarray(0, escapeAnnexBInto(input, output, 0));
}

function unescapeAnnexBInto(input, output, offset, limit = Infinity) {
    const length = input.length;
    let used = offset;
    const stop = offset + limit;
    let zeroCount = 0;
    let index = 0;
    let runStart = 0;
    const alignedStart = (4 - (input.byteOffset & 3)) & 3;
    const words = length >= alignedStart
        ? new Uint32Array(input.buffer, input.byteOffset + alignedStart, Math.floor((length - alignedStart) / 4))
        : null;
    while (index < length && used + index - runStart < stop) {
        if (zeroCount === 0 && words && index >= alignedStart && ((index - alignedStart) & 3) === 0) {
            while (index + 4 <= length && used + index - runStart + 4 <= stop) {
                const word = words[(index - alignedStart) >>> 2];
                if (((word - 0x01010101) & ~word & 0x80808080) !== 0) break;
                index += 4;
            }
            if (index >= length || used + index - runStart >= stop) break;
        }
        const value = input[index];
        const trailingMarker = value === 3 && zeroCount >= 1 && index + 1 === length;
        const internalMarker = value === 3 && index + 1 < length && (
            (zeroCount >= 2 && input[index + 1] <= 3)
            || (zeroCount === 1 && input[index + 1] === 3)
        );
        if (trailingMarker || internalMarker) {
            output.set(input.subarray(runStart, index), used);
            used += index - runStart;
            zeroCount = 0;
            index += 1;
            runStart = index;
            continue;
        }
        zeroCount = value === 0 ? zeroCount + 1 : 0;
        index += 1;
    }
    output.set(input.subarray(runStart, index), used);
    return used + index - runStart;
}

export function unescapeAnnexB(data) {
    const input = bytes(data, 'Annex-B payload');
    const output = new Uint8Array(input.length);
    return output.subarray(0, unescapeAnnexBInto(input, output, 0));
}

function unescapeAnnexBPrefix(input, prefixLength) {
    const output = new Uint8Array(prefixLength);
    const used = unescapeAnnexBInto(input, output, 0, prefixLength);
    return output.subarray(0, used);
}

function addH264Segment(segments, segment) {
    if (segments.length >= MEDIA_H264_MAX_NAL_SEGMENTS) {
        throw new Error(`[MediaFrameV2] H264 frame exceeds ${MEDIA_H264_MAX_NAL_SEGMENTS} NAL segments`);
    }
    segments.push(segment);
}

function h264NalType(nalHeader) {
    return nalHeader & 0x1f;
}

function isH264VclNal(nalHeader) {
    const nalType = h264NalType(nalHeader);
    return (nalType >= 1 && nalType <= 5) || (nalType >= 20 && nalType <= 21);
}

function isH264ClearMetadataNal(nalHeader) {
    return !isH264VclNal(nalHeader);
}

function h264NalHeaderFromClear(clearBytes, format) {
    if (format === 'avcc') return clearBytes[H264_AVCC_LENGTH_BYTES];
    if (format === 'annexb') return clearBytes[startCodeLengthAt(clearBytes, 0)];
    return clearBytes[0];
}

const H264_FORMAT_SHAPES = Object.freeze({ annexb: 'annex-b', avcc: 'avcc', raw: 'raw' });

export function h264NalTypesFromParsedFrame(parsed) {
    if (!parsed.segments) return { shape: 'unknown', nalTypes: [] };
    return {
        shape: H264_FORMAT_SHAPES[parsed.format],
        nalTypes: parsed.segments.map((segment) => h264NalType(h264NalHeaderFromClear(segment.clear, parsed.format)))
    };
}

function h264PlainClearPayloadLength(nalHeader, payloadLength) {
    const nalType = h264NalType(nalHeader);
    if (isH264ClearMetadataNal(nalHeader)) return payloadLength;
    if (nalType !== 20 && nalType !== 21) return 0;
    if (payloadLength < H264_EXTENSION_CLASSIFIER_BYTES) {
        throw new Error('[MediaFrameV2] H264 extension NAL is missing its classifier bytes');
    }
    return H264_EXTENSION_CLASSIFIER_BYTES;
}

function h264EncryptedClearPayloadLength(nalHeader, segmentPayloadLength, protectedOverhead) {
    if (segmentPayloadLength < protectedOverhead) {
        throw new Error('[MediaFrameV2] encrypted H264 segment is truncated');
    }
    if (isH264ClearMetadataNal(nalHeader)) return segmentPayloadLength - protectedOverhead;
    const nalType = h264NalType(nalHeader);
    if (nalType !== 20 && nalType !== 21) return 0;
    if (segmentPayloadLength < protectedOverhead + H264_EXTENSION_CLASSIFIER_BYTES) {
        throw new Error('[MediaFrameV2] encrypted H264 extension NAL is truncated');
    }
    return H264_EXTENSION_CLASSIFIER_BYTES;
}

function hasH264AvccPrefix(input) {
    if (input.length < H264_AVCC_LENGTH_BYTES + H264_NAL_HEADER_BYTES) return false;
    const length = readU32(input, 0);
    return length > 0 && length <= input.length - H264_AVCC_LENGTH_BYTES;
}

function parsePlainH264(data) {
    const input = bytes(data, 'H264 plaintext');
    if (startCodeLengthAt(input, 0) > 0) {
        const segments = [];
        let offset = 0;
        while (offset < input.length) {
            const startLength = startCodeLengthAt(input, offset);
            if (startLength === 0 || offset + startLength + H264_NAL_HEADER_BYTES > input.length) {
                throw new Error('[MediaFrameV2] malformed Annex-B H264 frame');
            }
            const structureEnd = offset + startLength + H264_NAL_HEADER_BYTES;
            const next = findStartCode(input, structureEnd);
            const end = next < 0 ? input.length : next;
            const classifierLength = h264PlainClearPayloadLength(input[structureEnd - 1], end - structureEnd);
            const clearEnd = structureEnd + classifierLength;
            addH264Segment(segments, { clear: input.subarray(offset, clearEnd), payload: input.subarray(clearEnd, end) });
            offset = end;
        }
        return { format: 'annexb', segments };
    }
    if (hasH264AvccPrefix(input)) {
        const segments = [];
        let offset = 0;
        while (offset < input.length) {
            if (offset + 5 > input.length) throw new Error('[MediaFrameV2] malformed AVCC H264 frame');
            const nalLength = readU32(input, offset);
            if (nalLength < 1 || offset + 4 + nalLength > input.length) throw new Error('[MediaFrameV2] malformed AVCC H264 frame');
            const structureEnd = offset + H264_AVCC_LENGTH_BYTES + H264_NAL_HEADER_BYTES;
            const classifierLength = h264PlainClearPayloadLength(input[structureEnd - 1], nalLength - H264_NAL_HEADER_BYTES);
            const clearEnd = structureEnd + classifierLength;
            addH264Segment(segments, {
                clear: input.subarray(offset, clearEnd),
                payload: input.subarray(clearEnd, offset + 4 + nalLength)
            });
            offset += 4 + nalLength;
        }
        return { format: 'avcc', segments };
    }
    if (input.length < 1) throw new Error('[MediaFrameV2] raw H264 frame is empty');
    const classifierLength = h264PlainClearPayloadLength(input[0], input.length - 1);
    return {
        format: 'raw',
        segments: [{
            clear: input.subarray(0, H264_NAL_HEADER_BYTES + classifierLength),
            payload: input.subarray(H264_NAL_HEADER_BYTES + classifierLength)
        }]
    };
}

function h264HeaderSegmentIndex(segments, format) {
    const index = segments.findIndex((segment) => (
        !isH264ClearMetadataNal(h264NalHeaderFromClear(segment.clear, format))
    ));
    if (index < 0) {
        throw new Error('[MediaFrameV2] H264 frame has no VCL segment for the encrypted frame header');
    }
    return index;
}

function rewrittenClearBytes(parsed, headerSegmentIndex) {
    if (parsed.format === 'annexb') {
        return parsed.segments.map((segment) => {
            const startLength = startCodeLengthAt(segment.clear, 0);
            if (startLength === 4) return segment.clear;
            const rewritten = new Uint8Array(segment.clear.length + 1);
            rewritten.set([0, 0, 0, 1]);
            rewritten.set(segment.clear.subarray(startLength), 4);
            return rewritten;
        });
    }
    if (parsed.format === 'raw') return parsed.segments.map((segment) => segment.clear);
    return parsed.segments.map((segment, index) => {
        const nalHeader = h264NalHeaderFromClear(segment.clear, parsed.format);
        const tagLength = isH264ClearMetadataNal(nalHeader) ? 0 : MEDIA_FRAME_AUTH_TAG_LENGTH;
        const protectedLength = segment.payload.length
            + tagLength
            + (index === headerSegmentIndex ? MEDIA_FRAME_HEADER_LENGTH : 0);
        const wireLength = segment.clear.length - H264_AVCC_LENGTH_BYTES + protectedLength
            + (index === parsed.segments.length - 1 ? MEDIA_H264_SIGNATURE_WIRE_LENGTH : 0);
        if (!Number.isSafeInteger(wireLength) || wireLength > 0xffffffff) throw new Error('[MediaFrameV2] H264 AVCC wire length exceeds uint32');
        const rewritten = new Uint8Array(segment.clear.length);
        new DataView(rewritten.buffer).setUint32(0, wireLength, false);
        rewritten.set(segment.clear.subarray(H264_AVCC_LENGTH_BYTES), H264_AVCC_LENGTH_BYTES);
        return rewritten;
    });
}

function parseEncryptedH264(data) {
    const input = bytes(data, 'H264 ciphertext');
    const bodyEnd = input.length - MEDIA_H264_SIGNATURE_WIRE_LENGTH;
    if (bodyEnd <= MEDIA_FRAME_HEADER_LENGTH) throw new Error('[MediaFrameV2] H264 ciphertext is truncated');
    const body = input.subarray(0, bodyEnd);
    const signature = decodeH264Signature(input.subarray(bodyEnd));
    if (startCodeLengthAt(body, 0) > 0) {
        const segments = [];
        let headerSegmentIndex = -1;
        let offset = 0;
        while (offset < body.length) {
            const startLength = startCodeLengthAt(body, offset);
            if (startLength === 0 || offset + startLength + 1 > body.length) throw new Error('[MediaFrameV2] malformed encrypted Annex-B frame');
            const structureEnd = offset + startLength + H264_NAL_HEADER_BYTES;
            const next = findStartCode(body, structureEnd);
            const end = next < 0 ? body.length : next;
            const clearMetadata = isH264ClearMetadataNal(body[structureEnd - 1]);
            const carriesHeader = !clearMetadata && headerSegmentIndex < 0;
            const protectedOverhead = (clearMetadata ? 0 : MEDIA_FRAME_AUTH_TAG_LENGTH)
                + (carriesHeader ? MEDIA_FRAME_HEADER_LENGTH : 0);
            const classifierLength = h264EncryptedClearPayloadLength(
                body[structureEnd - 1],
                end - structureEnd,
                protectedOverhead
            );
            const clearEnd = structureEnd + classifierLength;
            addH264Segment(segments, { clear: body.subarray(offset, clearEnd), protected: body.subarray(clearEnd, end) });
            if (carriesHeader) headerSegmentIndex = segments.length - 1;
            offset = end;
        }
        if (headerSegmentIndex < 0) throw new Error('[MediaFrameV2] encrypted H264 frame has no VCL segment');
        return { format: 'annexb', body, signature, segments, headerSegmentIndex };
    }
    if (hasH264AvccPrefix(input)) {
        const segments = [];
        let headerSegmentIndex = -1;
        let offset = 0;
        let footerCovered = false;
        while (offset < body.length) {
            if (offset + 5 > body.length) throw new Error('[MediaFrameV2] malformed encrypted AVCC frame');
            const nalLength = readU32(body, offset);
            const declaredEnd = offset + H264_AVCC_LENGTH_BYTES + nalLength;
            if (nalLength < 1 || declaredEnd > input.length) throw new Error('[MediaFrameV2] malformed encrypted AVCC frame');
            const finalSegment = declaredEnd === input.length;
            const structureEnd = offset + H264_AVCC_LENGTH_BYTES + H264_NAL_HEADER_BYTES;
            const segmentEnd = finalSegment ? bodyEnd : declaredEnd;
            if (segmentEnd < structureEnd || (!finalSegment && segmentEnd >= bodyEnd)) throw new Error('[MediaFrameV2] invalid encrypted AVCC signature boundary');
            const clearMetadata = isH264ClearMetadataNal(body[structureEnd - 1]);
            const carriesHeader = !clearMetadata && headerSegmentIndex < 0;
            const protectedOverhead = (clearMetadata ? 0 : MEDIA_FRAME_AUTH_TAG_LENGTH)
                + (carriesHeader ? MEDIA_FRAME_HEADER_LENGTH : 0);
            const classifierLength = h264EncryptedClearPayloadLength(
                body[structureEnd - 1],
                segmentEnd - structureEnd,
                protectedOverhead
            );
            const clearEnd = structureEnd + classifierLength;
            addH264Segment(segments, { clear: body.subarray(offset, clearEnd), protected: body.subarray(clearEnd, segmentEnd) });
            if (carriesHeader) headerSegmentIndex = segments.length - 1;
            footerCovered = finalSegment;
            offset = segmentEnd;
        }
        if (!footerCovered || headerSegmentIndex < 0) throw new Error('[MediaFrameV2] encrypted AVCC frame has no terminal signature segment or VCL segment');
        return { format: 'avcc', body, signature, segments, headerSegmentIndex };
    }
    if (isH264ClearMetadataNal(body[0])) {
        throw new Error('[MediaFrameV2] raw encrypted H264 frame has no VCL segment');
    }
    const classifierLength = h264EncryptedClearPayloadLength(
        body[0],
        body.length - H264_NAL_HEADER_BYTES,
        MEDIA_FRAME_HEADER_LENGTH + MEDIA_FRAME_AUTH_TAG_LENGTH
    );
    const clearEnd = H264_NAL_HEADER_BYTES + classifierLength;
    return {
        format: 'raw',
        body,
        signature,
        segments: [{ clear: body.subarray(0, clearEnd), protected: body.subarray(clearEnd) }],
        headerSegmentIndex: 0
    };
}

export function parseEncryptedMediaFrameV2({ context, frameType, ciphertext }) {
    const input = bytes(ciphertext, 'ciphertext');
    if (context.codec === 'video/h264') {
        const parsed = parseEncryptedH264(input);
        let clearPrefixLength = 0;
        for (let index = 0; index < parsed.headerSegmentIndex; index += 1) {
            clearPrefixLength += parsed.segments[index].clear.length + parsed.segments[index].protected.length;
        }
        clearPrefixLength += parsed.segments[parsed.headerSegmentIndex].clear.length;
        const headerSegment = parsed.segments[parsed.headerSegmentIndex].protected;
        const headerBytes = parsed.format === 'annexb'
            ? unescapeAnnexBPrefix(headerSegment, MEDIA_FRAME_HEADER_LENGTH)
            : headerSegment.subarray(0, MEDIA_FRAME_HEADER_LENGTH);
        const { epoch, counter } = decodeFrameHeader(headerBytes, 0);
        return Object.freeze({
            ...parsed,
            headerBytes,
            epoch,
            counter,
            clearPrefixLength
        });
    }
    const bodyEnd = input.length - MEDIA_FRAME_SIGNATURE_LENGTH;
    if (bodyEnd <= MEDIA_FRAME_HEADER_LENGTH) {
        throw new Error('[MediaFrameV2] ciphertext is truncated');
    }
    const headerOffset = clearPrefixLength(context, frameType, bodyEnd);
    const body = input.subarray(0, bodyEnd);
    const { epoch, counter } = decodeFrameHeader(body, headerOffset);
    return Object.freeze({
        format: null,
        body,
        signature: input.subarray(bodyEnd),
        segments: null,
        headerSegmentIndex: -1,
        headerBytes: body.subarray(headerOffset, headerOffset + MEDIA_FRAME_HEADER_LENGTH),
        epoch,
        counter,
        clearPrefixLength: headerOffset
    });
}

export function inspectEncryptedMediaFrameV2({ context, frameType, ciphertext }) {
    const { epoch, counter, clearPrefixLength } = parseEncryptedMediaFrameV2({
        context,
        frameType,
        ciphertext
    });
    return Object.freeze({ epoch, counter, clearPrefixLength });
}

const MEDIA_DERIVED_MATERIAL_CACHE_LIMIT = 256;
const derivedMaterialCache = new WeakMap();
const hkdfKeyCache = new WeakMap();
const signingKeyCache = new WeakMap();

function contextInfo(identity, epoch, purpose, segmentIndex) {
    return concat([identity.prefix, field(purpose), u32(epoch), u32(segmentIndex)]);
}

function hkdfKeyFor(exporterKey) {
    if (exporterKey === null || typeof exporterKey !== 'object') {
        return crypto.subtle.importKey('raw', bytes(exporterKey, 'exporter key'), 'HKDF', false, ['deriveBits']);
    }
    const existing = hkdfKeyCache.get(exporterKey);
    if (existing) return existing;
    const pending = crypto.subtle.importKey('raw', bytes(exporterKey, 'exporter key'), 'HKDF', false, ['deriveBits']);
    hkdfKeyCache.set(exporterKey, pending);
    pending.catch(() => {
        if (hkdfKeyCache.get(exporterKey) === pending) hkdfKeyCache.delete(exporterKey);
    });
    return pending;
}

async function hkdf(exporterKey, identity, epoch, purpose, length, segmentIndex) {
    const key = await hkdfKeyFor(exporterKey);
    const bits = await crypto.subtle.deriveBits({
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(32),
        info: contextInfo(identity, epoch, purpose, segmentIndex)
    }, key, length * 8);
    return new Uint8Array(bits);
}

function createEpochMaterial(exporterKey, identity, epoch) {
    let aesKey = null;
    let aesKeyPending = null;
    const noncePrefixes = [];
    const noncePrefixPending = [];
    return Object.freeze({
        identity,
        epoch,
        aesKey() {
            if (aesKey) return aesKey;
            if (!aesKeyPending) {
                aesKeyPending = hkdf(exporterKey, identity, epoch, 'frame-key', 32, 0)
                    .then((raw) => crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']))
                    .then((key) => {
                        aesKey = key;
                        return key;
                    });
                aesKeyPending.catch(() => {
                    aesKeyPending = null;
                });
            }
            return aesKeyPending;
        },
        noncePrefix(segmentIndex) {
            const ready = noncePrefixes[segmentIndex];
            if (ready) return ready;
            let pending = noncePrefixPending[segmentIndex];
            if (!pending) {
                pending = hkdf(exporterKey, identity, epoch, 'nonce-prefix', AES_GCM_NONCE_PREFIX_LENGTH, segmentIndex)
                    .then((prefix) => {
                        noncePrefixes[segmentIndex] = prefix;
                        return prefix;
                    });
                pending.catch(() => {
                    noncePrefixPending[segmentIndex] = null;
                });
                noncePrefixPending[segmentIndex] = pending;
            }
            return pending;
        }
    });
}

function epochMaterialFor(exporterKey, context, epoch) {
    if (!Number.isInteger(epoch) || epoch < 0 || epoch > 0xffffffff) {
        throw new Error('[MediaFrameV2] epoch must be uint32');
    }
    const identity = contextIdentity(context);
    if (exporterKey === null || typeof exporterKey !== 'object') {
        return createEpochMaterial(exporterKey, identity, epoch);
    }
    let entries = derivedMaterialCache.get(exporterKey);
    if (!entries) {
        entries = new Map();
        derivedMaterialCache.set(exporterKey, entries);
    }
    const cacheKey = `${identity.key}|${epoch}`;
    let material = entries.get(cacheKey);
    if (material) return material;
    material = createEpochMaterial(exporterKey, identity, epoch);
    entries.set(cacheKey, material);
    while (entries.size > MEDIA_DERIVED_MATERIAL_CACHE_LIMIT) {
        entries.delete(entries.keys().next().value);
    }
    return material;
}

export function forgetDerivedMaterial(keyObject) {
    if (keyObject === null || typeof keyObject !== 'object') return;
    derivedMaterialCache.delete(keyObject);
    hkdfKeyCache.delete(keyObject);
    signingKeyCache.delete(keyObject);
}

function cachedSigningKey(value, produce) {
    if (value instanceof CryptoKey) return value;
    if (value === null || typeof value !== 'object') return produce();
    const existing = signingKeyCache.get(value);
    if (existing) return existing;
    const pending = produce();
    signingKeyCache.set(value, pending);
    pending.catch(() => {
        if (signingKeyCache.get(value) === pending) signingKeyCache.delete(value);
    });
    return pending;
}

function signingPrivateKey(value) {
    return cachedSigningKey(value, () => crypto.subtle.importKey('pkcs8', bytes(value, 'frame signing private key'), { name: 'Ed25519' }, false, ['sign']));
}

function signingPublicKey(value) {
    return cachedSigningKey(value, () => crypto.subtle.importKey('raw', bytes(value, 'frame signing public key'), { name: 'Ed25519' }, false, ['verify']));
}

function clearPrefixLength(context, frameType, byteLength) {
    if (context.codec !== 'video/vp8') return 0;
    const length = frameType === 'key' ? 10 : 3;
    if (byteLength <= length) {
        throw new Error('[MediaFrameV2] VP8 frame is too short for its authenticated clear header');
    }
    return length;
}

export class UnauthenticatedMediaFrameError extends Error {
    constructor() {
        super('[MediaFrameV2] frame signature is invalid');
        this.name = 'UnauthenticatedMediaFrameError';
    }
}

export class PayloadAuthenticationMediaFrameError extends Error {
    constructor(cause) {
        super('[MediaFrameV2] payload authentication failed', { cause });
        this.name = 'PayloadAuthenticationMediaFrameError';
    }
}

async function decryptAuthenticatedPayload(parameters, key, ciphertext) {
    try {
        return await crypto.subtle.decrypt(parameters, key, ciphertext);
    } catch (error) {
        if (error?.name === 'OperationError') throw new PayloadAuthenticationMediaFrameError(error);
        throw error;
    }
}

async function frameDigestMessage(identity, epoch, counter, body) {
    const digest = new Uint8Array(await crypto.subtle.digest(MEDIA_FRAME_DIGEST_ALGORITHM, body));
    if (digest.length !== MEDIA_FRAME_DIGEST_LENGTH) throw new Error('[MediaFrameV2] invalid frame digest length');
    return createFrameAad(identity, MEDIA_FRAME_DIGEST_FRAME_TYPE, epoch, counter, digest).forSegment(0);
}

function createNonce(counter) {
    const nonce = new Uint8Array(AES_GCM_NONCE_LENGTH);
    new DataView(nonce.buffer).setBigUint64(AES_GCM_NONCE_PREFIX_LENGTH, counter, false);
    return nonce;
}

async function segmentNonce(material, segmentIndex, nonce) {
    let prefix = material.noncePrefix(segmentIndex);
    if (prefix instanceof Promise) prefix = await prefix;
    nonce.set(prefix, 0);
    return nonce;
}

const EMPTY_BYTES = new Uint8Array(0);

async function encryptSegments(parsed, clearBytes, aad, material, aesKey, nonce) {
    const encrypted = new Array(parsed.segments.length);
    for (let index = 0; index < parsed.segments.length; index += 1) {
        const nalHeader = h264NalHeaderFromClear(clearBytes[index], parsed.format);
        if (isH264ClearMetadataNal(nalHeader)) {
            encrypted[index] = EMPTY_BYTES;
            continue;
        }
        encrypted[index] = new Uint8Array(await crypto.subtle.encrypt({
            name: 'AES-GCM',
            iv: await segmentNonce(material, index, nonce),
            additionalData: aad.forSegment(index),
            tagLength: MEDIA_FRAME_AUTH_TAG_LENGTH * 8
        }, aesKey, parsed.segments[index].payload));
    }
    return encrypted;
}

function assembleAnnexBBody(parsed, clearBytes, encrypted, headerSegmentIndex, epoch, counter) {
    let bound = 0;
    for (let index = 0; index < parsed.segments.length; index += 1) {
        bound += clearBytes[index].length
            + escapedLengthBound(encrypted[index].length + (index === headerSegmentIndex ? MEDIA_FRAME_HEADER_LENGTH : 0));
    }
    const buffer = acquireScratch(bound);
    try {
        const header = new Uint8Array(MEDIA_FRAME_HEADER_LENGTH);
        writeFrameHeader(header, 0, epoch, counter);
        let used = 0;
        for (let index = 0; index < parsed.segments.length; index += 1) {
            buffer.set(clearBytes[index], used);
            used += clearBytes[index].length;
            const state = { used, zeroCount: 0 };
            if (index === headerSegmentIndex) escapeAnnexBChunk(header, buffer, state);
            escapeAnnexBChunk(encrypted[index], buffer, state);
            used = finishEscapedAnnexB(buffer, state);
        }
        const output = new Uint8Array(used + MEDIA_H264_SIGNATURE_WIRE_LENGTH);
        output.set(buffer.subarray(0, used));
        return { output, bodyLength: used };
    } finally {
        releaseScratch(buffer);
    }
}

function assembleLengthPrefixedBody(parsed, clearBytes, encrypted, headerSegmentIndex, epoch, counter) {
    let bodyLength = 0;
    for (let index = 0; index < parsed.segments.length; index += 1) {
        bodyLength += clearBytes[index].length
            + encrypted[index].length
            + (index === headerSegmentIndex ? MEDIA_FRAME_HEADER_LENGTH : 0);
    }
    const output = new Uint8Array(bodyLength + MEDIA_H264_SIGNATURE_WIRE_LENGTH);
    let used = 0;
    for (let index = 0; index < parsed.segments.length; index += 1) {
        output.set(clearBytes[index], used);
        used += clearBytes[index].length;
        if (index === headerSegmentIndex) used = writeFrameHeader(output, used, epoch, counter);
        output.set(encrypted[index], used);
        used += encrypted[index].length;
    }
    return { output, bodyLength };
}

export async function encryptMediaFrameV2({ exporterKey, context, signingPrivateKeyBytes, epoch, counter, frameType, plaintext }) {
    const normalizedCounter = normalizeCounter(counter);
    const material = epochMaterialFor(exporterKey, context, epoch);
    let aesKey = material.aesKey();
    if (aesKey instanceof Promise) aesKey = await aesKey;
    let privateKey = signingPrivateKey(signingPrivateKeyBytes);
    if (privateKey instanceof Promise) privateKey = await privateKey;
    const nonce = createNonce(normalizedCounter);
    let assembled;
    let parsedFrame = null;
    if (context.codec === 'video/h264') {
        const parsed = parsePlainH264(plaintext);
        parsedFrame = parsed;
        const headerSegmentIndex = h264HeaderSegmentIndex(parsed.segments, parsed.format);
        const clearBytes = rewrittenClearBytes(parsed, headerSegmentIndex);
        const aad = createFrameAad(material.identity, frameType, epoch, normalizedCounter, concat(clearBytes));
        const encrypted = await encryptSegments(parsed, clearBytes, aad, material, aesKey, nonce);
        assembled = parsed.format === 'annexb'
            ? assembleAnnexBBody(parsed, clearBytes, encrypted, headerSegmentIndex, epoch, normalizedCounter)
            : assembleLengthPrefixedBody(parsed, clearBytes, encrypted, headerSegmentIndex, epoch, normalizedCounter);
    } else {
        const input = bytes(plaintext, 'plaintext');
        const prefixLength = clearPrefixLength(context, frameType, input.length);
        const clearCodecBytes = input.subarray(0, prefixLength);
        const aad = createFrameAad(material.identity, frameType, epoch, normalizedCounter, clearCodecBytes);
        const encrypted = new Uint8Array(await crypto.subtle.encrypt({
            name: 'AES-GCM',
            iv: await segmentNonce(material, 0, nonce),
            additionalData: aad.forSegment(0),
            tagLength: MEDIA_FRAME_AUTH_TAG_LENGTH * 8
        }, aesKey, input.subarray(prefixLength)));
        const bodyLength = prefixLength + MEDIA_FRAME_HEADER_LENGTH + encrypted.length;
        const output = new Uint8Array(bodyLength + MEDIA_FRAME_SIGNATURE_LENGTH);
        output.set(clearCodecBytes, 0);
        writeFrameHeader(output, prefixLength, epoch, normalizedCounter);
        output.set(encrypted, prefixLength + MEDIA_FRAME_HEADER_LENGTH);
        assembled = { output, bodyLength };
    }
    const { output, bodyLength } = assembled;
    const signedMessage = await frameDigestMessage(material.identity, epoch, normalizedCounter, output.subarray(0, bodyLength));
    const signature = new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, signedMessage));
    if (signature.length !== MEDIA_FRAME_SIGNATURE_LENGTH) throw new Error('[MediaFrameV2] invalid Ed25519 signature length');
    output.set(context.codec === 'video/h264' ? encodeH264Signature(signature) : signature, bodyLength);
    return { ciphertext: output, parsedFrame };
}

async function decryptH264Segments(encryptedFrame, context, frameType, material, aesKey, nonce) {
    const { segments, format, headerSegmentIndex } = encryptedFrame;
    const aadClearBytes = concat(segments.map((segment) => segment.clear));
    const aad = createFrameAad(material.identity, frameType, encryptedFrame.epoch, encryptedFrame.counter, aadClearBytes);
    let unescapeBound = 0;
    for (const segment of segments) unescapeBound += segment.protected.length;
    const scratch = format === 'annexb' ? acquireScratch(unescapeBound) : null;
    try {
        const protectedSegments = new Array(segments.length);
        let scratchUsed = 0;
        let plaintextLength = 0;
        for (let index = 0; index < segments.length; index += 1) {
            const segment = segments[index];
            let protectedBytes = segment.protected;
            if (scratch) {
                const end = unescapeAnnexBInto(protectedBytes, scratch, scratchUsed);
                protectedBytes = scratch.subarray(scratchUsed, end);
                scratchUsed = end;
            }
            if (index === headerSegmentIndex) protectedBytes = protectedBytes.subarray(MEDIA_FRAME_HEADER_LENGTH);
            protectedSegments[index] = protectedBytes;
            const nalHeader = h264NalHeaderFromClear(segment.clear, format);
            if (isH264ClearMetadataNal(nalHeader)) {
                if (protectedBytes.length !== 0) {
                    throw new Error('[MediaFrameV2] authenticated clear H264 metadata NAL has trailing bytes');
                }
                plaintextLength += segment.clear.length;
            } else {
                plaintextLength += segment.clear.length + protectedBytes.length - MEDIA_FRAME_AUTH_TAG_LENGTH;
            }
        }
        const plaintext = new Uint8Array(plaintextLength);
        const plaintextView = new DataView(plaintext.buffer);
        let plaintextOffset = 0;
        for (let index = 0; index < segments.length; index += 1) {
            const segment = segments[index];
            const protectedBytes = protectedSegments[index];
            const nalHeader = h264NalHeaderFromClear(segment.clear, format);
            let decrypted = EMPTY_BYTES;
            if (!isH264ClearMetadataNal(nalHeader)) {
                decrypted = new Uint8Array(await decryptAuthenticatedPayload({
                    name: 'AES-GCM',
                    iv: await segmentNonce(material, index, nonce),
                    additionalData: aad.forSegment(index),
                    tagLength: MEDIA_FRAME_AUTH_TAG_LENGTH * 8
                }, aesKey, protectedBytes));
            }
            if (format === 'avcc') {
                const clearNalBytes = segment.clear.subarray(H264_AVCC_LENGTH_BYTES);
                plaintextView.setUint32(plaintextOffset, clearNalBytes.length + decrypted.length, false);
                plaintextOffset += H264_AVCC_LENGTH_BYTES;
                plaintext.set(clearNalBytes, plaintextOffset);
                plaintextOffset += clearNalBytes.length;
            } else {
                plaintext.set(segment.clear, plaintextOffset);
                plaintextOffset += segment.clear.length;
            }
            plaintext.set(decrypted, plaintextOffset);
            plaintextOffset += decrypted.length;
        }
        return plaintext;
    } finally {
        if (scratch) releaseScratch(scratch);
    }
}

export async function decryptMediaFrameV2({ exporterKey, context, signingPublicKeyBytes, frameType, ciphertext, parsed = null }) {
    const encryptedFrame = parsed ?? parseEncryptedMediaFrameV2({ context, frameType, ciphertext });
    let publicKey = signingPublicKey(signingPublicKeyBytes);
    if (publicKey instanceof Promise) publicKey = await publicKey;
    const material = epochMaterialFor(exporterKey, context, encryptedFrame.epoch);
    const signedMessage = await frameDigestMessage(material.identity, encryptedFrame.epoch, encryptedFrame.counter, encryptedFrame.body);
    const verified = await crypto.subtle.verify('Ed25519', publicKey, encryptedFrame.signature, signedMessage);
    if (!verified) throw new UnauthenticatedMediaFrameError();
    let aesKey = material.aesKey();
    if (aesKey instanceof Promise) aesKey = await aesKey;
    const nonce = createNonce(encryptedFrame.counter);
    let plaintext;
    if (encryptedFrame.segments) {
        plaintext = await decryptH264Segments(encryptedFrame, context, frameType, material, aesKey, nonce);
    } else {
        const clearCodecBytes = encryptedFrame.body.subarray(0, encryptedFrame.clearPrefixLength);
        const aad = createFrameAad(material.identity, frameType, encryptedFrame.epoch, encryptedFrame.counter, clearCodecBytes);
        const openedPayload = new Uint8Array(await decryptAuthenticatedPayload({
            name: 'AES-GCM',
            iv: await segmentNonce(material, 0, nonce),
            additionalData: aad.forSegment(0),
            tagLength: MEDIA_FRAME_AUTH_TAG_LENGTH * 8
        }, aesKey, encryptedFrame.body.subarray(encryptedFrame.clearPrefixLength + MEDIA_FRAME_HEADER_LENGTH)));
        plaintext = new Uint8Array(clearCodecBytes.length + openedPayload.length);
        plaintext.set(clearCodecBytes, 0);
        plaintext.set(openedPayload, clearCodecBytes.length);
    }
    return Object.freeze({ plaintext, epoch: encryptedFrame.epoch, counter: encryptedFrame.counter });
}

export function inspectReplayWindow(window, counter) {
    const normalized = BigInt(counter);
    if (!window || window.maxCounter === null) return Object.freeze({ accepted: true, nextMaxCounter: normalized, nextBitmap: 1n });
    if (normalized > window.maxCounter) {
        const shift = normalized - window.maxCounter;
        const bitmap = shift >= BigInt(MEDIA_REPLAY_WINDOW_SIZE)
            ? 1n
            : ((window.bitmap << shift) | 1n) & ((1n << BigInt(MEDIA_REPLAY_WINDOW_SIZE)) - 1n);
        return Object.freeze({ accepted: true, nextMaxCounter: normalized, nextBitmap: bitmap });
    }
    const distance = window.maxCounter - normalized;
    if (distance >= BigInt(MEDIA_REPLAY_WINDOW_SIZE)) return Object.freeze({ accepted: false, reason: 'too-old' });
    const mask = 1n << distance;
    if ((window.bitmap & mask) !== 0n) return Object.freeze({ accepted: false, reason: 'duplicate' });
    return Object.freeze({ accepted: true, nextMaxCounter: window.maxCounter, nextBitmap: window.bitmap | mask });
}

export function commitReplayWindow(window, inspected) {
    if (!inspected.accepted) throw new Error(`[MediaFrameV2] replay ${inspected.reason}`);
    window.maxCounter = inspected.nextMaxCounter;
    window.bitmap = inspected.nextBitmap;
}
