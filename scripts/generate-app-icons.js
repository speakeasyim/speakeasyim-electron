const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const ICON_DIR = path.join(ROOT, 'build', 'icons');
const PNG_SIZES = [16, 24, 32, 48, 64, 128, 256];

const COLORS = {
    base: [0x1e, 0x1e, 0x2e, 0xff],
    surface: [0x31, 0x32, 0x44, 0xff],
    crust: [0x11, 0x11, 0x1b, 0xff],
    peach: [0xfa, 0xb3, 0x87, 0xff]
};

const RECTS = [
    { x: 0, y: 0, w: 64, h: 64, color: COLORS.base },
    { x: 8, y: 8, w: 48, h: 48, color: COLORS.surface },
    { x: 14, y: 14, w: 36, h: 36, color: COLORS.crust },
    { x: 22, y: 18, w: 20, h: 4, color: COLORS.peach },
    { x: 18, y: 22, w: 4, h: 8, color: COLORS.peach },
    { x: 22, y: 30, w: 20, h: 4, color: COLORS.peach },
    { x: 42, y: 34, w: 4, h: 8, color: COLORS.peach },
    { x: 22, y: 42, w: 20, h: 4, color: COLORS.peach }
];

function createCrc32Table() {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[n] = c >>> 0;
    }
    return table;
}

const CRC32_TABLE = createCrc32Table();

function crc32(buffer) {
    let crc = 0xffffffff;
    for (const byte of buffer) {
        crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function createPngChunk(type, data) {
    const typeBuffer = Buffer.from(type, 'ascii');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
    return Buffer.concat([length, typeBuffer, data, crc]);
}

function fillRect(buffer, size, rect) {
    const minX = Math.round((rect.x / 64) * size);
    const minY = Math.round((rect.y / 64) * size);
    const maxX = Math.round(((rect.x + rect.w) / 64) * size);
    const maxY = Math.round(((rect.y + rect.h) / 64) * size);

    for (let y = minY; y < maxY; y += 1) {
        for (let x = minX; x < maxX; x += 1) {
            const offset = (y * size + x) * 4;
            buffer[offset] = rect.color[0];
            buffer[offset + 1] = rect.color[1];
            buffer[offset + 2] = rect.color[2];
            buffer[offset + 3] = rect.color[3];
        }
    }
}

function renderRgba(size) {
    const pixels = Buffer.alloc(size * size * 4);
    for (const rect of RECTS) {
        fillRect(pixels, size, rect);
    }
    return pixels;
}

function encodePng(size) {
    const pixels = renderRgba(size);
    const scanlines = Buffer.alloc((size * 4 + 1) * size);

    for (let y = 0; y < size; y += 1) {
        const scanlineOffset = y * (size * 4 + 1);
        scanlines[scanlineOffset] = 0;
        pixels.copy(scanlines, scanlineOffset + 1, y * size * 4, (y + 1) * size * 4);
    }

    const header = Buffer.alloc(13);
    header.writeUInt32BE(size, 0);
    header.writeUInt32BE(size, 4);
    header[8] = 8;
    header[9] = 6;
    header[10] = 0;
    header[11] = 0;
    header[12] = 0;

    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        createPngChunk('IHDR', header),
        createPngChunk('IDAT', zlib.deflateSync(scanlines)),
        createPngChunk('IEND', Buffer.alloc(0))
    ]);
}

function encodeIco(pngEntries) {
    const header = Buffer.alloc(6);
    header.writeUInt16LE(0, 0);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(pngEntries.length, 4);

    const directory = Buffer.alloc(pngEntries.length * 16);
    let imageOffset = header.length + directory.length;

    pngEntries.forEach((entry, index) => {
        const offset = index * 16;
        directory[offset] = entry.size === 256 ? 0 : entry.size;
        directory[offset + 1] = entry.size === 256 ? 0 : entry.size;
        directory[offset + 2] = 0;
        directory[offset + 3] = 0;
        directory.writeUInt16LE(1, offset + 4);
        directory.writeUInt16LE(32, offset + 6);
        directory.writeUInt32LE(entry.png.length, offset + 8);
        directory.writeUInt32LE(imageOffset, offset + 12);
        imageOffset += entry.png.length;
    });

    return Buffer.concat([header, directory, ...pngEntries.map((entry) => entry.png)]);
}

fs.mkdirSync(ICON_DIR, { recursive: true });

const pngEntries = PNG_SIZES.map((size) => {
    const png = encodePng(size);
    fs.writeFileSync(path.join(ICON_DIR, `icon-${size}.png`), png);
    return { size, png };
});

fs.writeFileSync(path.join(ICON_DIR, 'icon.png'), pngEntries.find((entry) => entry.size === 256).png);
fs.writeFileSync(path.join(ICON_DIR, 'icon.ico'), encodeIco(pngEntries));

console.log(`Generated app icons in ${path.relative(ROOT, ICON_DIR)}`);
