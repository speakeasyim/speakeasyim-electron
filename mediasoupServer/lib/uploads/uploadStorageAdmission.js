import { ATTACHMENT_UPLOAD_REFUSAL_CODES } from '../../../shared/e2eeDeliveryContract.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { db, isSqlite } from '../kyselyDb.js';
import { getRuntimeConfigValue } from '../runtimeConfig.js';
import { getSelfHostedRuntimePaths } from '../selfHostedRuntimePaths.js';

export function createUploadStorageFullError(reason, availableBytes) {
  const error = new Error('The server is out of upload space. Ask an admin to free space or raise the upload quota.');
  error.code = ATTACHMENT_UPLOAD_REFUSAL_CODES.storageFull;
  error.statusCode = 507;
  error.details = { reason, availableBytes };
  return error;
}

export function mapStorageFailure(error) {
  if (['53100', 'SQLITE_FULL', 'ENOSPC', 'EDQUOT'].includes(error?.code)) {
    return Object.assign(createUploadStorageFullError('disk', 0), { cause: error });
  }
  return error;
}

export const UPLOAD_DESTINATIONS = Object.freeze({ databaseAsset: 'databaseAsset', databaseChunks: 'databaseChunks', executable: 'executable' });

export function createUploadStorageAdmission({ readStoredBytes, readVolume, getSettings, resolveDestination }) {
  if (typeof readStoredBytes !== 'function' || typeof readVolume !== 'function' || typeof getSettings !== 'function' || typeof resolveDestination !== 'function') {
    throw new TypeError('Upload storage admission requires storage readers and a destination resolver');
  }
  const reservations = new Set();
  let pending = Promise.resolve();

  function serialize(operation) {
    const result = pending.then(operation);
    pending = result.then(() => undefined, () => undefined);
    return result;
  }

  async function checkDisk(settings, storageDirs, additionalBytes = 0) {
    const volumeIds = new Set();
    for (const dir of storageDirs) {
      const volume = await readVolume(dir);
      volumeIds.add(volume.id);
      let unwrittenBytes = additionalBytes;
      for (const reservation of reservations) {
        if (reservation.volumeIds.has(volume.id)) unwrittenBytes += reservation.bytes - reservation.writtenBytes;
      }
      const availableBytes = Math.max(0, volume.availableBytes - settings.minFreeDiskBytes);
      if (unwrittenBytes > availableBytes) throw createUploadStorageFullError('disk', availableBytes);
    }
    return volumeIds;
  }

  async function reserve({ declaredBytes, destination }) {
    const { stagingDir, storageDirs } = resolveDestination(destination);
    if (!Number.isSafeInteger(declaredBytes) || declaredBytes <= 0) throw new TypeError('Upload reservation requires a positive safe byte count');
    return serialize(async () => {
      const settings = await getSettings();
      let reservedBytes = 0;
      for (const reservation of reservations) reservedBytes += reservation.bytes;
      const storedBytes = await readStoredBytes();
      const availableBytes = Math.max(0, settings.storageQuotaBytes - storedBytes - reservedBytes);
      if (declaredBytes > availableBytes) throw createUploadStorageFullError('quota', availableBytes);
      const volumeIds = await checkDisk(settings, storageDirs, declaredBytes);
      const reservation = {
        bytes: declaredBytes,
        writtenBytes: 0,
        stagingPath: null,
        stagingDir,
        storageDirs,
        volumeIds,
        async assertWithin(writtenBytes) {
          return serialize(async () => {
            if (!reservations.has(reservation)) throw new Error('Upload reservation is released');
            if (!Number.isSafeInteger(writtenBytes) || writtenBytes < reservation.writtenBytes || writtenBytes > declaredBytes) throw new RangeError('Upload exceeds its declared length');
            reservation.writtenBytes = writtenBytes;
            await checkDisk(await getSettings(), reservation.storageDirs);
          });
        },
        release() {
          reservations.delete(reservation);
        }
      };
      reservations.add(reservation);
      return reservation;
    });
  }

  return {
    reserve,
    liveStagingPaths() {
      return new Set([...reservations].map(reservation => reservation.stagingPath).filter(Boolean));
    }
  };
}

function uploadStagingDir() {
  const runtimePaths = getSelfHostedRuntimePaths();
  return path.join(runtimePaths.enabled ? runtimePaths.dataDir : path.resolve('data'), 'upload-staging');
}

export function executableDownloadsDir() {
  const runtimePaths = getSelfHostedRuntimePaths();
  return runtimePaths.enabled ? path.join(runtimePaths.rootDir, 'downloads') : path.join(process.cwd(), 'public', 'downloads');
}
export function executableStagingDir() { return path.join(executableDownloadsDir(), '.upload-staging'); }
export function isExecutableDownloadName(name) { return name.toLowerCase().endsWith('.exe'); }

function databaseVolumeDirs() {
  return isSqlite() ? [path.dirname(path.resolve(process.env.SQLITE_PATH || './data/database.sqlite'))] : [];
}

function resolveUploadDestination(destination) {
  if (destination === UPLOAD_DESTINATIONS.databaseAsset) return { stagingDir: uploadStagingDir(), storageDirs: [uploadStagingDir(), ...databaseVolumeDirs()] };
  if (destination === UPLOAD_DESTINATIONS.databaseChunks) return { stagingDir: null, storageDirs: databaseVolumeDirs() };
  if (destination === UPLOAD_DESTINATIONS.executable) return { stagingDir: executableStagingDir(), storageDirs: [executableStagingDir()] };
  throw new TypeError('Unknown upload destination');
}

async function readExecutableBytes() {
  let names;
  try { names = await fs.readdir(executableDownloadsDir()); }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  const sizes = await Promise.all(names.filter(isExecutableDownloadName).map(async name => {
    try {
      const stats = await fs.stat(path.join(executableDownloadsDir(), name));
      return stats.isFile() ? stats.size : 0;
    } catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  }));
  return sizes.reduce((total, size) => total + size, 0);
}

async function readStoredBytes() {
  const sumFiles = query => query.select(eb => eb.fn.sum('file_size').as('bytes')).executeTakeFirst();
  const rows = await Promise.all([
    sumFiles(db().selectFrom('user_avatar_assets')),
    sumFiles(db().selectFrom('server_icon_assets')),
    sumFiles(db().selectFrom('custom_emojis')),
    sumFiles(db().selectFrom('soundboard_sounds')),
    sumFiles(db().selectFrom('chat_file_attachments')),
    db().selectFrom('e2ee_file_attachments').select(eb => eb.fn.sum('ciphertext_size').as('bytes')).executeTakeFirst()
  ]);
  return rows.reduce((total, row) => total + (row.bytes ?? 0), 0) + await readExecutableBytes();
}

export const uploadStorageAdmission = createUploadStorageAdmission({
  readStoredBytes,
  readVolume: async dir => {
    await fs.mkdir(dir, { recursive: true });
    const [identity, space] = await Promise.all([fs.stat(dir), fs.statfs(dir)]);
    return { id: identity.dev, availableBytes: Number(space.bavail) * Number(space.bsize) };
  },
  getSettings: async () => ({
    storageQuotaBytes: await getRuntimeConfigValue('uploads.storageQuotaBytes', 107374182400),
    minFreeDiskBytes: await getRuntimeConfigValue('uploads.minFreeDiskBytes', 1073741824)
  }),
  resolveDestination: resolveUploadDestination
});

export async function sweepUploadStaging({ stagingDirs = [uploadStagingDir(), executableStagingDir()], livePaths = uploadStorageAdmission.liveStagingPaths(), olderThanMs = 3600000, now = Date.now() } = {}) {
  for (const stagingDir of stagingDirs) {
    let entries;
    try { entries = await fs.readdir(stagingDir, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const filePath = path.join(stagingDir, entry.name);
      if (livePaths.has(filePath)) continue;
      const stats = await fs.stat(filePath);
      if (now - stats.mtimeMs > olderThanMs) await fs.rm(filePath);
    }
  }
}
