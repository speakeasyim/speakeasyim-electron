import fs from 'node:fs';
import path from 'node:path';
import { X509Certificate } from 'node:crypto';
import runtime from '../../serverRuntime.js';
import { getRuntimeTlsPathExtension, isRuntimeTlsPathAllowed, TLS_ALLOWED_EXTENSIONS } from '../runtimeTlsPathPolicy.js';
import { readTlsPairFiles, readTlsPairStatus, TLS_PAIR_REFUSAL } from './tlsCertificateValidity.js';
import { writeJsonState } from './stateStore.js';
import { getWindowsAcmePemOutputPaths } from './windowsAcmeClient.js';

let activeOwner = null;
const selectionListeners = new Set();

function publishServedSelection(owner, selection) {
  if (owner) {
    owner.selection = Object.freeze({ ...selection });
    runtime.servedTlsSelection = owner.selection;
  } else runtime.servedTlsSelection = null;
  for (const listener of selectionListeners) listener();
}

export const servedTlsSelectionOwner = {
  start(selection) {
    activeOwner = selection ? {} : null;
    publishServedSelection(activeOwner, selection);
  },
  subscribe(listener) {
    selectionListeners.add(listener);
    return () => selectionListeners.delete(listener);
  },
  capture() {
    return activeOwner;
  },
  save(runtimePaths, selection, hostname) {
    if (!activeOwner || activeOwner.selection.hostname !== hostname) throw new TlsSelectionRefusedError('serving-instance-changed', 'The server changed while this certificate was checked. Reload Admin settings and save your choice again.');
    const written = writeJsonState(runtimePaths.tlsSelectionPath, selection);
    publishServedSelection(activeOwner, { ...activeOwner.selection, customRefusal: null });
    return written;
  },
  reload(owner, { listeningServer, cert, key, certificatePath, privateKeyPath, nowMs }) {
    if (!owner || owner !== activeOwner) return { reloaded: false, refusal: 'serving-instance-changed' };
    const next = readTlsPairStatus(cert, key, owner.selection.hostname, nowMs);
    if (!next.ok) return { reloaded: false, ...next };
    if (runtime.servedTlsCertificate) {
      const served = readTlsPairStatus(runtime.servedTlsCertificate, runtime.servedTlsPrivateKey, owner.selection.hostname, nowMs);
      if (served.ok && served.notAfterMs >= next.notAfterMs) return { reloaded: false };
    }
    listeningServer.setSecureContext({ cert, key });
    runtime.servedTlsCertificate = cert;
    runtime.servedTlsPrivateKey = key;
    publishServedSelection(owner, { ...owner.selection, certificatePath, privateKeyPath });
    return { reloaded: true, reloadedAt: new Date(nowMs).toISOString(), certificatePath, privateKeyPath };
  }
};

async function pathIsReadable(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return false;
  }

  try {
    await fs.promises.access(filePath, fs.constants.R_OK);
    return true;
  } catch (_) {
    return false;
  }
}

export async function validateRuntimeTlsFile(filePath, label, options = {}) {
  if (!await pathIsReadable(filePath)) {
    throw new Error(`${label} is not readable: ${filePath || '<unset>'}`);
  }

  const realPath = await fs.promises.realpath(filePath);
  const extension = getRuntimeTlsPathExtension(realPath, options);
  if (!TLS_ALLOWED_EXTENSIONS.has(extension)) {
    throw new Error(`${label} must use a .pem, .crt, or .key file: ${realPath}`);
  }

  if (!isRuntimeTlsPathAllowed(realPath, options)) {
    throw new Error(`${label} must be inside the self-host TLS cert directory: ${realPath}`);
  }

  return realPath;
}

export function readManagedTlsRecord(runtimePaths) {
  let raw;
  try {
    raw = fs.readFileSync(runtimePaths.tlsStatePath, 'utf8');
  } catch (error) {
    return { status: error.code === 'ENOENT' ? 'missing' : 'unreadable', state: null, detail: error.message };
  }
  let state;
  try {
    state = JSON.parse(raw);
  } catch (error) {
    return { status: 'malformed', state: null, detail: error.message };
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return { status: 'malformed', state: null, detail: 'TLS state must be a JSON object.' };
  }
  for (const key of ['mode', 'challengeType', 'hostname', 'status', 'certificatePath', 'privateKeyPath', 'lastProvisionedAt', 'lastRenewalAttemptAt', 'updatedAt', 'blocker', 'error']) {
    if (state[key] != null && typeof state[key] !== 'string') return { status: 'malformed', state: null, detail: `TLS state ${key} must be a string or null.` };
  }
  return { status: 'available', state, detail: null };
}

export const TLS_SELECTION_KIND = Object.freeze({ MANAGED: 'managed', CUSTOM: 'custom' });

export class TlsSelectionRefusedError extends Error {
  constructor(refusal, message) {
    super(message);
    this.code = 'TLS_SELECTION_REFUSED';
    this.refusal = refusal;
  }
}

export function resolveManagedTlsPairPaths({ provider, runtimePaths, hostname }) {
  if (provider === 'win-acme') {
    const output = getWindowsAcmePemOutputPaths({ pemFilesPath: runtimePaths.certsDir });
    return { certificatePath: output.fullchainPemPath, privateKeyPath: output.privateKeyPemPath };
  }
  if (provider === 'certbot') {
    const live = path.join(runtimePaths.certbotConfigDir, 'live', hostname);
    return { certificatePath: path.join(live, 'fullchain.pem'), privateKeyPath: path.join(live, 'privkey.pem') };
  }
  throw new TypeError(`Unknown managed TLS provider: ${provider}`);
}

export function readTlsSelection(runtimePaths) {
  let raw;
  try {
    raw = fs.readFileSync(runtimePaths.tlsSelectionPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'absent', selection: { kind: 'managed' } };
    return { status: 'malformed', selection: { kind: 'managed' }, detail: error.message };
  }
  try {
    const selection = JSON.parse(raw);
    if (!selection || selection.schemaVersion !== 1 || typeof selection.savedAt !== 'string') throw new Error('Invalid certificate choice.');
    const fields = selection.kind === 'managed' ? ['schemaVersion', 'kind', 'savedAt'] : ['schemaVersion', 'kind', 'savedAt', 'certificatePath', 'privateKeyPath', 'hostname'];
    if (!Object.values(TLS_SELECTION_KIND).includes(selection.kind) || Object.keys(selection).length !== fields.length || fields.some(key => !Object.hasOwn(selection, key))) throw new Error('Invalid certificate choice fields.');
    if (selection.kind === 'custom' && (typeof selection.hostname !== 'string' || typeof selection.certificatePath !== 'string' || typeof selection.privateKeyPath !== 'string' || !path.isAbsolute(selection.certificatePath) || !path.isAbsolute(selection.privateKeyPath))) throw new Error('Invalid custom certificate paths or hostname.');
    return { status: 'ok', selection };
  } catch (error) {
    return { status: 'malformed', selection: { kind: 'managed' }, detail: error.message };
  }
}

function pairRefusalMessage(status, hostname) {
  const messages = {
    [TLS_PAIR_REFUSAL.KEY_MISMATCH]: 'The certificate and the private key do not belong together.',
    [TLS_PAIR_REFUSAL.HOSTNAME_NOT_COVERED]: `The certificate does not cover ${hostname}.`,
    [TLS_PAIR_REFUSAL.EXPIRED]: 'The certificate has expired.',
    [TLS_PAIR_REFUSAL.NOT_YET_VALID]: 'The certificate is not valid yet.',
    [TLS_PAIR_REFUSAL.UNREADABLE]: `The certificate or key file could not be read: ${status.detail}`
  };
  return messages[status.refusal];
}

export async function checkTlsPairForUse({ certificatePath, privateKeyPath, hostname, env, platform, nowMs = Date.now() }) {
  if (typeof hostname !== 'string' || !hostname.trim()) return { ok: false, refusal: 'tls-domain-missing', message: 'The server has no configured domain. Run setup again with your domain.' };
  try {
    await Promise.all([validateRuntimeTlsFile(certificatePath, 'TLS certificate', { env, platform }), validateRuntimeTlsFile(privateKeyPath, 'TLS private key', { env, platform })]);
  } catch (error) {
    return { ok: false, refusal: 'path-not-allowed', message: error.message };
  }
  const status = readTlsPairFiles(certificatePath, privateKeyPath, hostname, nowMs);
  return status.ok ? status : { ok: false, refusal: status.refusal, message: pairRefusalMessage(status, hostname) };
}

export async function saveTlsSelection(runtimePaths, request, { env, platform, nowMs = Date.now() }) {
  const hostname = activeOwner?.selection.hostname;
  if (!activeOwner) throw new TlsSelectionRefusedError('internal-tls-off', 'This server does not serve TLS itself, so there is no certificate to choose.');
  const managed = readManagedTlsRecord(runtimePaths);
  if (request.kind === 'custom') {
    if (typeof request.certificatePath !== 'string' || typeof request.privateKeyPath !== 'string' || !path.isAbsolute(request.certificatePath) || !path.isAbsolute(request.privateKeyPath)) throw new TlsSelectionRefusedError('path-not-absolute', 'Enter an absolute path for both the certificate and its private key.');
    if (path.resolve(request.certificatePath) === managed.state?.certificatePath && path.resolve(request.privateKeyPath) === managed.state?.privateKeyPath) throw new TlsSelectionRefusedError('managed-pair', 'That is the certificate this server manages; choose Use the managed certificate instead.');
    const status = await checkTlsPairForUse({ ...request, hostname, env, platform, nowMs });
    if (!status.ok) throw new TlsSelectionRefusedError(status.refusal, status.message);
  } else if (request.kind === 'managed') {
    const status = managed.status === 'available' && readTlsPairFiles(managed.state.certificatePath, managed.state.privateKeyPath, hostname, nowMs);
    if (!status?.ok) throw new TlsSelectionRefusedError('managed-unusable', `There is no usable managed certificate yet (${managed.state?.error ?? managed.detail ?? 'certificate unavailable'}). Your custom certificate stays in use.`);
  } else {
    throw new TlsSelectionRefusedError('unknown-kind', 'Choose a managed or custom certificate.');
  }
  const selection = request.kind === 'managed'
    ? { schemaVersion: 1, kind: 'managed', savedAt: new Date(nowMs).toISOString() }
    : { schemaVersion: 1, kind: 'custom', certificatePath: path.resolve(request.certificatePath), privateKeyPath: path.resolve(request.privateKeyPath), hostname, savedAt: new Date(nowMs).toISOString() };
  return servedTlsSelectionOwner.save(runtimePaths, selection, hostname);
}

export async function resolveStartupTlsSelection({ runtimePaths, env, platform, hostname, nowMs = Date.now() }) {
  const saved = readTlsSelection(runtimePaths);
  if (saved.status === 'malformed') return { kind: 'managed', customRefusal: { refusal: 'selection-unreadable', message: `The saved certificate choice could not be read (${saved.detail}).` } };
  if (saved.selection.kind === 'custom') {
    const status = await checkTlsPairForUse({ ...saved.selection, hostname, env, platform, nowMs });
    if (status.ok) return { kind: 'custom', certificatePath: saved.selection.certificatePath, privateKeyPath: saved.selection.privateKeyPath, notAfterMs: status.notAfterMs, hostname, customRefusal: null };
    return { kind: 'managed', customRefusal: { refusal: status.refusal, message: status.message } };
  }
  return { kind: 'managed', customRefusal: null };
}

const STARTUP_REFUSALS = Object.freeze({
  'tls-issue-failed': 'The certificate authority did not issue a certificate',
  'http-challenge-server-unavailable': 'The certificate validation listener could not start',
  'tls-artifact-promotion-failed': 'The issued certificate files could not be used',
  'tls-domain-missing': 'No server domain is configured',
  'tls-email-missing': 'No certificate contact email is configured',
  'tls-client-not-found': 'The certificate client could not be found',
  'dns-challenge-provider-unsupported': 'The configured DNS provider cannot validate the certificate',
  'tls-startup-validation-failed': 'There is no usable certificate'
});

const VALIDATION_CHECKS = Object.freeze({
  'dns-01': 'Check that the DNS provider token is current and that the domain belongs to that provider account',
  'http-01': 'Check that port 80 is forwarded to this server and reachable from the internet, and that the domain points at this server'
});

export function describeTlsStartupRefusal({ hostname, challengeType, blocker, refusal, detail, customRefusal }) {
  const temporary = ['tls-issue-failed', 'http-challenge-server-unavailable', 'tls-artifact-promotion-failed'].includes(blocker);
  const action = temporary
    ? `This is often temporary (network, DNS not updated yet, or the authority’s rate limit). ${VALIDATION_CHECKS[challengeType]}, then start the server again.`
    : `This needs a configuration change. ${refusal ? 'Replace the certificate files or run setup again' : 'Run setup again'} with the correct domain, email and certificate client, then start the server again.`;
  return `${STARTUP_REFUSALS[blocker] ?? STARTUP_REFUSALS['tls-startup-validation-failed']} for ${hostname || 'the server'}: ${detail}. ${action} A certificate of your own can be chosen in Admin settings only while the server is running.${customRefusal ? ` Your saved custom certificate could not be used either: ${customRefusal.message}.` : ''}`;
}

export function describeSelfHostTls({ runtimePaths, nowMs = Date.now() }) {
  const served = runtime.servedTlsSelection;
  const saved = readTlsSelection(runtimePaths);
  const record = readManagedTlsRecord(runtimePaths);
  const status = record.status === 'available' && served?.hostname
    ? readTlsPairFiles(record.state.certificatePath, record.state.privateKeyPath, served.hostname, nowMs)
    : null;
  let notAfter = null;
  if (served && runtime.servedTlsCertificate) notAfter = new Date(new X509Certificate(runtime.servedTlsCertificate).validTo).toISOString();
  const inUse = served ? { kind: served.kind, certificatePath: served.certificatePath, privateKeyPath: served.privateKeyPath, notAfter } : null;
  const pendingRestart = Boolean(inUse && saved.status === 'ok' && (saved.selection.kind !== inUse.kind || (saved.selection.kind === 'custom' && (saved.selection.certificatePath !== inUse.certificatePath || saved.selection.privateKeyPath !== inUse.privateKeyPath))));
  return { inUse, saved, customRefusal: served?.customRefusal ?? null, pendingRestart, managed: { status: record.status, usable: status?.ok === true, notAfter: status?.ok ? new Date(status.notAfterMs).toISOString() : null, lastError: record.state?.error ?? null } };
}
