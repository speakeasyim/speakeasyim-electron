import fs from 'fs';
import path from 'path';
import { writeFileAtomically } from './selfHosted/stateStore.js';
import { getSelfHostedRuntimePaths, isSelfHostedMode } from './selfHostedRuntimePaths.js';

export const ACCEPT_NEW_DATABASE_ENV_KEY = 'SPEAKEASY_ACCEPT_NEW_DATABASE';
export const INSTANCE_IDENTITY_MARKER_FILENAME = 'instance-identity.json';

const DIALECTS = new Set(['postgres', 'sqlite']);

function identityError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

export function resolveInstanceIdentityMarkerPath(env) {
  if (!isSelfHostedMode(env)) return null;
  return path.resolve(getSelfHostedRuntimePaths({ env }).configDir, INSTANCE_IDENTITY_MARKER_FILENAME);
}

function archivePathFor(markerPath, serverProfileId) {
  return path.join(path.dirname(markerPath), `instance-identity.${serverProfileId}.json`);
}

function confirmationHint(marker) {
  return `${ACCEPT_NEW_DATABASE_ENV_KEY}=${marker.serverProfileId}`;
}

function readMarker(markerPath) {
  let raw;
  try {
    raw = fs.readFileSync(markerPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw identityError('SERVER_INSTANCE_IDENTITY_UNREADABLE', `${markerPath} is not valid JSON (${error.message})`);
  }
  const valid = parsed
    && typeof parsed.serverProfileId === 'string' && parsed.serverProfileId !== ''
    && DIALECTS.has(parsed.dialect)
    && typeof parsed.recordedAt === 'string';
  if (!valid) {
    throw identityError('SERVER_INSTANCE_IDENTITY_UNREADABLE', `${markerPath} does not hold { serverProfileId, dialect, recordedAt }`);
  }
  return parsed;
}

function serializeMarker({ serverProfileId, dialect, recordedAt }) {
  return Buffer.from(`${JSON.stringify({ serverProfileId, dialect, recordedAt }, null, 2)}\n`);
}

export function assertInstanceIdentityBeforeDatabase({ env }) {
  const markerPath = resolveInstanceIdentityMarkerPath(env);
  if (markerPath === null) return;
  const marker = readMarker(markerPath);
  if (marker === null) return;

  const confirmation = env[ACCEPT_NEW_DATABASE_ENV_KEY];
  const confirmed = confirmation === marker.serverProfileId;
  const configuredDialect = env.DB_TYPE || 'postgres';

  if (configuredDialect !== marker.dialect && !confirmed) {
    throw identityError(
      'SERVER_DATABASE_DIALECT_CHANGED',
      `this installation recorded a ${marker.dialect} database (profile ${marker.serverProfileId}) in ${markerPath} but is configured for ${configuredDialect}. To start on a new database, set ${confirmationHint(marker)}.`
    );
  }

  if (configuredDialect === 'sqlite') {
    const sqlitePath = env.SQLITE_PATH || './data/database.sqlite';
    if (!fs.existsSync(sqlitePath)) {
      if (confirmation === undefined || confirmation === '') {
        throw identityError(
          'SERVER_DATABASE_MISSING',
          `the database file ${path.resolve(sqlitePath)} is missing, but this installation recorded profile ${marker.serverProfileId} in ${markerPath}. Restore the database, or to start on a new empty one set ${confirmationHint(marker)}.`
        );
      }
      if (!confirmed) {
        throw identityError(
          'SERVER_DATABASE_CONFIRMATION_MISMATCH',
          `${ACCEPT_NEW_DATABASE_ENV_KEY} does not equal the recorded profile ${marker.serverProfileId}; to start on a new empty database set ${confirmationHint(marker)}.`
        );
      }
    }
  }
}

export function reconcileInstanceIdentityAfterMigrations({ env, serverProfileId, dialect, onBeforePublish }) {
  const markerPath = resolveInstanceIdentityMarkerPath(env);
  if (markerPath === null) return { status: 'disabled' };
  if (typeof serverProfileId !== 'string' || serverProfileId === '' || !DIALECTS.has(dialect)) {
    throw new TypeError('Instance identity reconciliation needs the connected database profile id and dialect');
  }
  const marker = readMarker(markerPath);
  const current = { serverProfileId, dialect, recordedAt: new Date().toISOString() };

  if (marker === null) {
    writeFileAtomically(markerPath, serializeMarker(current));
    return { status: 'recorded' };
  }
  if (marker.serverProfileId === serverProfileId && marker.dialect === dialect) {
    return { status: 'matched' };
  }
  if (env[ACCEPT_NEW_DATABASE_ENV_KEY] !== marker.serverProfileId) {
    throw identityError(
      'SERVER_INSTANCE_IDENTITY_MISMATCH',
      `the connected ${dialect} database has profile ${serverProfileId} but ${markerPath} records ${marker.dialect} profile ${marker.serverProfileId}. Connect the original database, or to adopt this one set ${confirmationHint(marker)}.`
    );
  }

  const markerBytes = fs.readFileSync(markerPath);
  const archivePath = archivePathFor(markerPath, marker.serverProfileId);
  if (fs.existsSync(archivePath)) {
    if (!fs.readFileSync(archivePath).equals(markerBytes)) {
      throw identityError('SERVER_INSTANCE_IDENTITY_ARCHIVE_CONFLICT', `${archivePath} already exists with different contents; nothing was changed.`);
    }
  } else {
    writeFileAtomically(archivePath, markerBytes);
  }
  if (onBeforePublish) onBeforePublish();
  writeFileAtomically(markerPath, serializeMarker(current));
  console.warn(`Instance identity replaced: ${marker.serverProfileId} -> ${serverProfileId}; previous marker kept at ${archivePath}`);
  return { status: 'replaced', archivePath };
}
