import { parseBuffer } from 'music-metadata';

export async function parseTrustedSoundboardDurationMs(audioData, mimeType) {
    if (!Buffer.isBuffer(audioData) || audioData.length === 0) {
        throw new Error('Soundboard audio bytes are required');
    }

    const metadata = await parseBuffer(audioData, { mimeType }, {
        duration: true,
        skipCovers: true,
        skipPostHeaders: true
    });
    const durationMs = Number(metadata?.format?.duration) * 1000;
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
        throw new Error('Could not determine audio duration from uploaded bytes');
    }
    return Math.round(durationMs);
}
