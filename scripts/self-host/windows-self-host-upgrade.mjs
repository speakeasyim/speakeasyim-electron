import fs from 'node:fs';
import { readWindowsServicePolicy } from '../../mediasoupServer/lib/selfHosted/windowsServiceWrapper.js';
import { finishWindowsConfigurationPublication, windowsConfigurationNeedsRestore, windowsConfigurationJournal } from '../../mediasoupServer/lib/selfHosted/windowsConfigurationPublication.js';
import path from 'node:path';
import https from 'node:https';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseKeyValueArgs } from './self-host-contract.mjs';
import { buildLaunchEnvironment } from './run-self-host-server.mjs';
import { readMigrationSnapshotReceipt, readWindowsUpgradeSnapshotRetention, windowsUpgradeRetentionPath } from '../../mediasoupServer/lib/migrationSnapshotReceipt.js';
import { readSelfHostedServerEnv } from '../../mediasoupServer/lib/selfHosted/serverEnvStore.js';

export const WINDOWS_UPGRADE_EXIT_CODES = Object.freeze({
  upgraded: 0,
  refused: 2,
  'rolled-back': 3,
  'stopped-after-migration': 4,
  failed: 5
});

const RUNTIME_FUNCTIONS = Object.freeze(['spawnSync', 'queryService', 'stopService', 'startService', 'installService', 'requestHealth', 'sleep', 'now']);
const JOURNAL_KEYS = Object.freeze(['attempts', 'pendingBefore', 'schema', 'snapshotDirectory', 'snapshotsBefore', 'state', 'wasRegistered', 'wasRunning']);
const JOURNAL_STATES = new Set(['swapping', 'stopped-after-migration', 'reinstalling']);
const STOP_RECORD_NAME = 'migration-failed.json';
const RECEIPT_NAME = /\.(?:sqlite|dump)\.json$/u;
const FAILED_SLOT = /^[1-9]\d*$/u;
const CLI_KEYS = Object.freeze(['mode', 'reinstall-register-service', 'reinstall-start-service', 'service-name', 'windows-data-root', 'windows-install-root']);
const CLI_BOOLEANS = new Map([['1', true], ['true', true], ['0', false], ['false', false]]);
const IN_USE_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const PREFLIGHT_PREFIX = 'MIGRATION_SNAPSHOT_PREFLIGHT=';
const HEALTH_POLL_INTERVAL_MS = 2000;
const PAYLOAD_DOWNLOADS_SUFFIX = `${path.sep}mediasoupServer${path.sep}public${path.sep}downloads`;

export function createWindowsUpgradeRuntime(deps) {
  if (typeof deps?.fs !== 'object' || deps.fs === null) {
    throw new TypeError('Windows upgrade runtime requires fs');
  }
  for (const name of RUNTIME_FUNCTIONS) {
    if (typeof deps[name] !== 'function') {
      throw new TypeError(`Windows upgrade runtime requires ${name}`);
    }
  }
  return Object.freeze({ ...deps });
}

export function resolveWindowsUpgradeLayout(installRoot, dataRoot) {
  const logs = path.join(dataRoot, 'logs');
  return Object.freeze({
    installRoot,
    dataRoot,
    app: path.join(installRoot, 'app'),
    next: path.join(installRoot, 'next'),
    previous: path.join(installRoot, 'prev'),
    failed: path.join(installRoot, 'failed'),
    journal: path.join(installRoot, 'release-swap.json'),
    logs,
    resultPath: path.join(logs, 'upgrade-result.json'),
    messagePath: path.join(logs, 'upgrade-message.txt'),
    installLogPath: path.join(logs, 'upgrade-install.log'),
    bootstrapStatePath: path.join(dataRoot, 'config', 'bootstrap-state.json'),
    serverEnvPath: path.join(dataRoot, 'config', 'server.env'),
    serviceConfigPath: path.join(dataRoot, 'service', 'service-config.json')
  });
}

function releaseFiles(root) {
  const serverRoot = path.join(root, 'mediasoupServer');
  const workerRoot = path.join(serverRoot, 'node_modules', 'mediasoup', 'worker', 'out', 'Release');
  return Object.freeze({
    node: path.join(root, 'runtime', 'node', 'node.exe'),
    serverRoot,
    server: path.join(serverRoot, 'server.js'),
    preflight: path.join(serverRoot, 'scripts', 'migrationSnapshotPreflight.js'),
    worker: path.join(workerRoot, 'mediasoup-worker.exe'),
    workerReceipt: path.join(workerRoot, 'mediasoup-worker.exe.speakeasy-receipt.json'),
    bootstrap: path.join(root, 'scripts', 'self-host', 'interactive-self-host-bootstrap.mjs')
  });
}

function log(context, line) {
  context.runtime.fs.appendFileSync(context.layout.installLogPath, `${new Date(context.runtime.now()).toISOString()} ${line}\n`);
}

function exists(context, target) {
  return context.runtime.fs.existsSync(target);
}

function preservePayloadDownloads(context, root) {
  const source = root + PAYLOAD_DOWNLOADS_SUFFIX;
  if (!exists(context, source)) return;
  const destination = path.join(context.layout.dataRoot, 'downloads');
  const merge = (from, to) => {
    const directory = context.runtime.fs.statSync(from).isDirectory();
    if (!exists(context, to)) {
      if (directory) {
        context.runtime.fs.mkdirSync(to, { recursive: true });
      } else {
        const staging = context.runtime.fs.mkdtempSync(path.join(context.layout.dataRoot, '.downloads-import-'));
        try {
          const copied = path.join(staging, 'upload');
          context.runtime.fs.copyFileSync(from, copied, fs.constants.COPYFILE_EXCL);
          const descriptor = context.runtime.fs.openSync(copied, 'r+');
          try { context.runtime.fs.fsyncSync(descriptor); } finally { context.runtime.fs.closeSync(descriptor); }
          rename(context, copied, to);
          if (process.platform !== 'win32') {
            const parent = context.runtime.fs.openSync(path.dirname(to), 'r');
            try { context.runtime.fs.fsyncSync(parent); } finally { context.runtime.fs.closeSync(parent); }
          }
        } finally { context.runtime.fs.rmSync(staging, { recursive: true, force: true }); }
        return;
      }
    }
    if (directory && context.runtime.fs.statSync(to).isDirectory()) {
      for (const name of context.runtime.fs.readdirSync(from)) merge(path.join(from, name), path.join(to, name));
      return;
    }
    if (context.runtime.fs.statSync(from).isFile() && context.runtime.fs.statSync(to).isFile()
      && context.runtime.fs.readFileSync(from).equals(context.runtime.fs.readFileSync(to))) return;
    throw new Error(`Uploaded files at ${from} conflict with ${to}. Both were kept. Move the conflicting file to a distinct name in ${destination}, then run the installer again`);
  };
  context.runtime.fs.mkdirSync(context.layout.dataRoot, { recursive: true });
  merge(source, destination);
}

function remove(context, target) {
  if (target === context.layout.previous) preservePayloadDownloads(context, target);
  context.runtime.fs.rmSync(target, { recursive: true, force: true });
}

function rename(context, from, to) {
  if (from === context.layout.app || from === context.layout.previous) preservePayloadDownloads(context, from);
  context.runtime.fs.renameSync(from, to);
  log(context, `moved ${from} to ${to}`);
}

function tryRename(context, from, to) {
  try {
    rename(context, from, to);
    return { ok: true };
  } catch (error) {
    if (!IN_USE_ERROR_CODES.has(error.code)) {
      throw error;
    }
    log(context, `could not move ${from} to ${to}: ${error.code}`);
    return { ok: false, code: error.code };
  }
}

function inUseMessage(target) {
  return `Files under ${target} are in use; close them and run the installer again.`;
}

function finish(context, outcome, message) {
  if (outcome === 'upgraded' && context.recovery.disabled && !message.includes('disabled')) message += ' The service is disabled, so it was left stopped.';
  return Object.freeze({
    outcome,
    exitCode: WINDOWS_UPGRADE_EXIT_CODES[outcome],
    message: `${[...context.notes, outcome === 'upgraded' ? message : outcome === 'rolled-back' ? `${message} Run a complete repaired installer.` : recoveryFailureMessage(context, message)].join(' ')} Log: ${context.layout.installLogPath}`,
    live: context.layout.app,
    previous: context.layout.previous,
    failed: context.layout.failed
  });
}

function refuse(context, message) {
  const release = exists(context, context.layout.app) ? 'The installed version was not changed.' : 'No version was installed. Your saved data was kept.';
  return finish(context, 'refused', `${message} ${release} Run a complete repaired installer.`);
}

function runChild(context, label, command, args, options) {
  log(context, `${label}: ${command} ${args.join(' ')}`);
  const child = context.runtime.spawnSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...options });
  const stdout = child.stdout ?? '';
  const stderr = child.stderr ?? '';
  if (stdout) {
    context.runtime.fs.appendFileSync(context.layout.installLogPath, stdout.endsWith('\n') ? stdout : `${stdout}\n`);
  }
  if (stderr) {
    context.runtime.fs.appendFileSync(context.layout.installLogPath, stderr.endsWith('\n') ? stderr : `${stderr}\n`);
  }
  const status = child.status ?? child.error?.message;
  log(context, `${label} exited ${status}`);
  return { status: child.status, stdout, stderr, detail: String(status) };
}

export function runWindowsMigrationPreflight(context, root) {
  const files = releaseFiles(root);
  const metadata = JSON.parse(context.runtime.fs.readFileSync(context.layout.serviceConfigPath, 'utf8'));
  const child = runChild(context, 'database check', files.node, [files.preflight], {
    cwd: files.serverRoot,
    env: buildLaunchEnvironment(metadata, process.env)
  });
  const line = child.stdout.split(/\r?\n/u).filter((entry) => entry.startsWith(PREFLIGHT_PREFIX)).at(-1);
  if (child.status !== 0 || line === undefined) {
    return { ok: false, reason: `The database check of ${root} failed (${child.stderr.trim() || `exit ${child.detail}`}).` };
  }
  const report = JSON.parse(line.slice(PREFLIGHT_PREFIX.length));
  const directoryValid = report.directory === null || typeof report.directory === 'string';
  if (!Number.isInteger(report.pending) || !directoryValid) {
    return { ok: false, reason: `The database check of ${root} reported an invalid result.` };
  }
  return { ok: true, pending: report.pending, directory: report.directory };
}

export function validateStagedRelease(context) {
  context.recovery.stagedNodeUsable = false;
  const files = releaseFiles(context.layout.next);
  const version = runChild(context, 'new Node.js runtime', files.node, ['-p', 'process.versions.node'], {});
  if (version.status !== 0 || version.stdout.trim() === '') {
    return { ok: false, reason: `The Node.js runtime of the new version (${files.node}) did not run.` };
  }
  context.recovery.stagedNodeUsable = true;
  for (const required of [files.server, files.preflight, files.worker, files.workerReceipt, files.bootstrap]) {
    if (!exists(context, required)) {
      return { ok: false, reason: `The new version is missing ${required}.` };
    }
  }
  const staged = runReleaseBootstrap(context, context.layout.next, { register: false, start: false });
  if (!staged.ok) return { ...staged, configurationRefused: true };
  const preflight = runWindowsMigrationPreflight(context, context.layout.next);
  if (!preflight.ok) {
    return preflight;
  }
  return { ok: true, preflight };
}

export function runReleaseBootstrap(context, root, { register, start }) {
  const files = releaseFiles(root);
  const child = runChild(context, 'setup', files.node, [
    files.bootstrap,
    root === context.layout.next ? '--validate-configuration' : '--upgrade-publication',
    `--windows-install-root=${context.layout.installRoot}`,
    `--windows-data-root=${context.layout.dataRoot}`,
    `--service-name=${context.options.serviceName}`,
    `--register-service=${register}`,
    `--start-service=${start && !context.recovery.disabled}`
  ], { cwd: root });
  if (child.status !== 0) {
    const reason = root === context.layout.next ? child.stderr.trim() : '';
    return { ok: false, reason: reason || `Setup of ${root} exited ${child.detail}.` };
  }
  return { ok: true };
}

export function writeWindowsSwapJournal(context, journal) {
  remove(context, context.layout.previous);
  publishWindowsSwapJournal(context, journal);
}

function publishWindowsSwapJournal(context, journal) {
  const directories = [...new Set([...readWindowsUpgradeSnapshotRetention(context.layout.app, context.runtime.fs),
    ...journal.attempts.map((attempt) => attempt.snapshotDirectory).filter((directory) => directory !== null)])];
  if (directories.length > 0) {
    const retention = windowsUpgradeRetentionPath(context.layout.app);
    context.runtime.fs.writeFileSync(`${retention}.tmp`, `${JSON.stringify({ schema: 1, directories })}\n`);
    context.runtime.fs.renameSync(`${retention}.tmp`, retention);
  }
  const pending = `${context.layout.journal}.tmp`;
  context.runtime.fs.writeFileSync(pending, `${JSON.stringify(journal)}\n`);
  context.runtime.fs.renameSync(pending, context.layout.journal);
  context.recovery.journal = journal;
  log(context, `upgrade journal written: ${JSON.stringify(journal)}`);
}

function finishConfiguration(context, disposition) {
  if (exists(context, windowsConfigurationJournal(context.layout.dataRoot))) {
    finishWindowsConfigurationPublication(context.layout.dataRoot, disposition);
  }
}

function removeJournal(context) {
  finishConfiguration(context, 'commit');
  const healthy = context.recovery.healthy;
  context.recovery.healthy = false;
  const journal = context.recovery.journal;
  if (journal !== null) {
    const directory = path.join(context.layout.logs, 'upgrade-attempts');
    context.runtime.fs.mkdirSync(directory, { recursive: true });
    const numbers = context.runtime.fs.readdirSync(directory).filter((name) => /^[1-9]\d*\.json$/u.test(name))
      .map((name) => Number(name.slice(0, -5)));
    const archived = path.join(directory, `${1 + Math.max(0, ...numbers)}.json`);
    const completed = Object.freeze({ ...journal, attempts: journal.attempts.map((attempt) => ({
      ...attempt, receipts: attemptReceiptNames(context, attempt)
    })) });
    context.runtime.fs.writeFileSync(archived, `${JSON.stringify(completed)}\n`, { flag: 'wx' });
    context.recovery.journal = completed;
    log(context, `upgrade attempt history retained at ${archived}`);
  }
  context.runtime.fs.rmSync(context.layout.journal, { force: true });
  log(context, 'upgrade journal removed');
  if (healthy) releaseSnapshotRetention(context);
}

function releaseSnapshotRetention(context) {
  if (exists(context, windowsUpgradeRetentionPath(context.layout.app))) {
    try {
      const files = releaseFiles(context.layout.app);
      const script = path.join(files.serverRoot, 'scripts', 'pruneMigrationSnapshots.js');
      if (exists(context, files.node) && exists(context, script)) {
        const child = runChild(context, 'database backup cleanup', files.node, [script, context.layout.app], { cwd: files.serverRoot });
        if (child.status === 0) return;
      }
    } catch (error) {
      log(context, `database backup cleanup failed: ${error.message}`);
    }
    context.notes.push('Database backup cleanup is incomplete; retained backups will be retried after the next healthy upgrade.');
  }
}

export function readWindowsSwapJournal(context) {
  let journal;
  try {
    journal = JSON.parse(context.runtime.fs.readFileSync(context.layout.journal, 'utf8'));
  } catch (error) {
    log(context, `upgrade journal could not be read: ${error.message}`);
    return { ok: false };
  }
  if (journal !== null && typeof journal === 'object' && journal.schema === 2
    && Object.keys(journal).sort().join(',') === JOURNAL_KEYS.filter((key) => key !== 'attempts').join(',')
    && validSnapshotBaseline(journal) && JOURNAL_STATES.has(journal.state)
    && typeof journal.wasRegistered === 'boolean' && typeof journal.wasRunning === 'boolean') {
    journal = Object.freeze({ ...journal, schema: 3, attempts: [{
      pendingBefore: journal.pendingBefore,
      snapshotDirectory: journal.snapshotDirectory,
      snapshotsBefore: journal.snapshotsBefore,
      receipts: null,
      applied: true
    }] });
    publishWindowsSwapJournal(context, journal);
  }
  const valid = journal !== null && typeof journal === 'object' && !Array.isArray(journal)
    && Object.keys(journal).sort().join(',') === JOURNAL_KEYS.join(',')
    && journal.schema === 3 && JOURNAL_STATES.has(journal.state)
    && validSnapshotBaseline(journal)
    && typeof journal.wasRegistered === 'boolean' && typeof journal.wasRunning === 'boolean'
    && Array.isArray(journal.attempts) && journal.attempts.every((attempt) =>
      attempt !== null && typeof attempt === 'object'
      && Object.keys(attempt).sort().join(',') === 'applied,pendingBefore,receipts,snapshotDirectory,snapshotsBefore'
      && validSnapshotBaseline(attempt) && typeof attempt.applied === 'boolean'
      && (attempt.receipts === null || (Array.isArray(attempt.receipts)
        && attempt.receipts.every((name) => typeof name === 'string'))));
  if (valid) context.recovery.journal = Object.freeze(journal);
  return valid ? { ok: true, journal: Object.freeze(journal) } : { ok: false };
}

function validSnapshotBaseline(value) {
  return Number.isInteger(value.pendingBefore) && value.pendingBefore >= 0
    && (value.snapshotDirectory === null ? value.snapshotsBefore === null
      : typeof value.snapshotDirectory === 'string' && Array.isArray(value.snapshotsBefore)
        && value.snapshotsBefore.every((name) => typeof name === 'string'));
}

function attemptReceiptNames(context, attempt) {
  if (attempt.receipts !== null) return attempt.receipts;
  if (attempt.snapshotDirectory === null) return [];
  return snapshotReceiptNames(context, attempt.snapshotDirectory)
    .filter((name) => !attempt.snapshotsBefore.includes(name));
}

function beginPayloadAttempt(context, journal, preflight) {
  const attempts = journal.attempts.map((attempt) => ({
    ...attempt, receipts: attemptReceiptNames(context, attempt)
  }));
  attempts.push({
    pendingBefore: preflight.pending,
    snapshotDirectory: preflight.directory,
    snapshotsBefore: preflight.directory === null ? null : snapshotReceiptNames(context, preflight.directory),
    receipts: null,
    applied: false
  });
  const updated = Object.freeze({ ...journal, attempts });
  return updated;
}

function markPayloadApplied(context, journal) {
  const attempts = journal.attempts.map((attempt, index) => index === journal.attempts.length - 1
    ? { ...attempt, applied: true } : attempt);
  const updated = Object.freeze({ ...journal, attempts });
  publishWindowsSwapJournal(context, updated);
  return updated;
}

export async function waitForWindowsReadiness(context) {
  const port = Number(readSelfHostedServerEnv(context.layout.serverEnvPath).FASTIFY_LISTEN_PORT);
  if (!Number.isInteger(port) || port <= 0) {
    log(context, `FASTIFY_LISTEN_PORT in ${context.layout.serverEnvPath} is not a port`);
    return false;
  }
  const deadline = context.runtime.now() + context.options.readinessTimeoutSeconds * 1000;
  while (true) {
    const status = await context.runtime.requestHealth(port);
    if (status === 200) {
      log(context, `healthy on port ${port}`);
      return true;
    }
    if (context.runtime.now() >= deadline) {
      log(context, `not healthy on port ${port} within ${context.options.readinessTimeoutSeconds} s (last status ${status})`);
      return false;
    }
    await context.runtime.sleep(HEALTH_POLL_INTERVAL_MS);
  }
}

async function callService(context, name) {
  const outcome = await context.runtime[name]();
  log(context, `${name}: ${outcome.ok ? 'ok' : 'failed'} ${outcome.detail}`);
  return outcome;
}

async function startAndWait(context, wasRunning) {
  if (!wasRunning) {
    return true;
  }
  const started = await callService(context, 'startService');
  return started.ok && waitForWindowsReadiness(context);
}

async function refuseAfterRestart(context, journal, message) {
  if (!(await startAndWait(context, journal.wasRunning))) {
    return finish(context, 'failed', `${message} The installed version was not changed, but it did not start and become healthy again, so Speakeasy is not running. Run the installer again; it resumes the interrupted upgrade and starts the service.`);
  }
  context.recovery.healthy = journal.wasRunning;
  removeJournal(context);
  return refuse(context, message);
}

export async function swapWindowsRelease(context, journal) {
  const { app, next, previous } = context.layout;
  const parked = tryRename(context, app, previous);
  if (!parked.ok) {
    return refuseAfterRestart(context, journal, inUseMessage(app));
  }
  const placed = tryRename(context, next, app);
  if (!placed.ok) {
    rename(context, previous, app);
    return refuseAfterRestart(context, journal, `The new version could not be moved into ${app} (${placed.code}).`);
  }
  return null;
}

function snapshotReceiptNames(context, directory) {
  return context.runtime.fs.readdirSync(directory).filter((name) => RECEIPT_NAME.test(name)).sort();
}

function failedSlot(context) {
  context.runtime.fs.mkdirSync(context.layout.failed, { recursive: true });
  const slots = context.runtime.fs.readdirSync(context.layout.failed).filter((name) => FAILED_SLOT.test(name)).map(Number);
  return path.join(context.layout.failed, String(1 + Math.max(0, ...slots)));
}

async function restoreServiceIntent(context, journal) {
  const service = await context.runtime.queryService();
  if (journal.wasRegistered && !service.registered) {
    const installed = await callService(context, 'installService');
    if (!installed.ok) {
      return { ok: false, reason: `the ${context.options.serviceName} Windows service could not be registered again (${installed.detail})`, step: 'Run the installer again; if registration fails again, run the Configure shortcut in the Speakeasy Start menu folder, which registers the service, then run the installer again.' };
    }
  }
  if (!journal.wasRunning) {
    if (service.running) {
      const stopped = await callService(context, 'stopService');
      if (!stopped.ok) return { ok: false, reason: `the ${context.options.serviceName} service could not be stopped (${stopped.detail})`, step: `Stop the ${context.options.serviceName} service, then run a complete repaired installer.` };
    }
    return { ok: true };
  }
  if (service.running) {
    if (await waitForWindowsReadiness(context)) {
      return { ok: true };
    }
    const stopped = await callService(context, 'stopService');
    if (!stopped.ok) {
      return { ok: false, reason: `the ${context.options.serviceName} service was running but not answering and could not be stopped to restart it (${stopped.detail})`, step: `Stop the ${context.options.serviceName} service, then run the installer again.` };
    }
  }
  if (!(await startAndWait(context, true))) {
    return { ok: false, reason: 'it did not start and become healthy', step: 'The log says why it did not start; fix that, then run the installer again.' };
  }
  return { ok: true };
}

function postgresClientRuns(context) {
  const directories = typeof process.env.PATH === 'string' ? process.env.PATH.split(path.delimiter).filter(Boolean) : [];
  return ['pg_dump', 'pg_restore'].every((tool) => {
    const name = process.platform === 'win32' ? `${tool}.exe` : tool;
    const executable = directories.map((directory) => path.resolve(directory, name)).find((file) => exists(context, file));
    return executable !== undefined && runChild(context, 'PostgreSQL restore client check', executable, ['--version'], {}).status === 0;
  });
}

function buildWindowsRecoveryCommand(context, receipt, receiptPath) {
  if (!exists(context, receipt.file) || !exists(context, receiptPath)) return { command: null, clientMissing: false };
  const tokens = [...receipt.restore.matchAll(/'((?:[^']|'')*)'/gu)].map((match) => match[1].replace(/(['\u2018\u2019\u201A\u201B])\1/gu, '$1'));
  if (!receipt.restore.startsWith('& ') || tokens.length !== 4 || !exists(context, tokens[3])) return { command: null, clientMissing: false };
  if (receipt.dialect === 'postgres' && !postgresClientRuns(context)) return { command: null, clientMissing: true };
  const roots = [context.layout.app, context.layout.previous];
  if (exists(context, context.layout.failed)) roots.push(...context.runtime.fs.readdirSync(context.layout.failed)
    .filter((name) => FAILED_SLOT.test(name)).sort((a, b) => Number(b) - Number(a)).map((name) => path.join(context.layout.failed, name)));
  let node = roots.map((root) => releaseFiles(root).node).find((file) => exists(context, file));
  let script = roots.map((root) => path.join(root, 'mediasoupServer', 'scripts', 'restoreMigrationSnapshot.js')).find((file) => exists(context, file));
  if ((node === undefined || script === undefined) && context.recovery.stagedNodeUsable && exists(context, context.layout.next)) {
    const retained = failedSlot(context);
    if (tryRename(context, context.layout.next, retained).ok) {
      const stagedNode = releaseFiles(retained).node;
      const stagedScript = path.join(retained, 'mediasoupServer', 'scripts', 'restoreMigrationSnapshot.js');
      if (node === undefined && exists(context, stagedNode)) node = stagedNode;
      if (script === undefined && exists(context, stagedScript)) script = stagedScript;
    }
  }
  if (node === undefined || script === undefined) return { command: null, clientMissing: false };
  const parts = [node, script, receiptPath, tokens[3]];
  return { command: `& ${parts.map((value) => `'${value.replace(/['\u2018\u2019\u201A\u201B]/gu, '$&$&')}'`).join(' ')}`, clientMissing: false };
}

function snapshotRestoreInstruction(context, attempt) {
  const directory = attempt.snapshotDirectory;
  const names = attemptReceiptNames(context, attempt);
  const receipts = [];
  const retained = [];
  for (const name of names) {
    const receiptPath = path.join(directory, name);
    try { receipts.push(readMigrationSnapshotReceipt(receiptPath, context.runtime.fs)); } catch (error) {
      retained.push(`${name}: kept, not restorable: ${error.message}`);
    }
  }
  const stopRecord = path.join(directory, STOP_RECORD_NAME);
  const selected = receipts[0];
  const { command, clientMissing } = selected === undefined ? { command: null, clientMissing: false } : buildWindowsRecoveryCommand(context, selected, `${selected.file}.json`);
  if (exists(context, stopRecord)) {
    let record;
    try {
      record = JSON.parse(context.runtime.fs.readFileSync(stopRecord, 'utf8'));
      if (names.some((name) => path.join(directory, name) === record.receiptPath)) readMigrationSnapshotReceipt(record.receiptPath, context.runtime.fs);
    } catch (error) {
      retained.push(`The upgrade stop record ${stopRecord} names the backup receipt ${record?.receiptPath ?? 'none'}, which could not be read (${error.message}); check the database before deleting the stop record.`);
    }
  }
  let instruction;
  if (selected === undefined) instruction = `No restorable database backup receipt written by this upgrade was found in ${directory}.`;
  else if (command !== null) instruction = `To restore the database backup ${selected.file}, run this in PowerShell as administrator: ${command}`;
  else if (clientMissing) instruction = `The PostgreSQL backup ${selected.file} is retained. Install or repair the PostgreSQL client so pg_dump and pg_restore run, then run the complete repaired installer again using the saved configuration. Keep ${context.layout.journal}.`;
  else instruction = `The database backup ${selected.file} is retained, but its restore command cannot run from the files currently available. Keep the backup and ${context.layout.journal}; run a complete repaired installer using the saved configuration.`;
  const backups = receipts.length > 1
    ? ` This upgrade wrote ${receipts.length} database backups; the command above restores the first migration's baseline. Retained backups: ${receipts.map((receipt) => receipt.file).join(', ')}.` : '';
  const clear = command !== null && exists(context, stopRecord)
    ? ` After the database restore succeeds, delete the upgrade stop record ${stopRecord}.` : '';
  return { message: [instruction + backups + clear, ...retained].join('\n'), restorable: command !== null };
}

function recoveryFailureMessage(context, reason) {
  const journal = context.recovery.journal;
  if (journal === null) return reason;
  if (!exists(context, context.layout.journal)) return `${reason} Recovery action: run a complete repaired installer.`;
  const attempts = journal.attempts.filter((attempt) => attempt.applied && attempt.snapshotDirectory !== null);
  const first = attempts[0];
  if (first === undefined) return `${reason} Recovery action: keep ${context.layout.journal} and run a complete repaired installer using the saved configuration.`;
  let selected = first;
  let restore;
  try {
    selected = attempts.find((attempt) => attemptReceiptNames(context, attempt).length > 0) ?? first;
    const instruction = snapshotRestoreInstruction(context, selected);
    restore = instruction.message;
    for (const directory of new Set(attempts.map((attempt) => attempt.snapshotDirectory))) {
      const stopRecord = path.join(directory, STOP_RECORD_NAME);
      if (instruction.restorable && directory !== selected.snapshotDirectory && exists(context, stopRecord)) {
        restore += ` After the database restore succeeds, delete the upgrade stop record ${stopRecord}.`;
      }
    }
  } catch (error) {
    restore = `The pre-upgrade database backup folder ${selected.snapshotDirectory} could not be read (${error.code}). Keep its files and repair access before running the installer again.`;
  }
  const service = context.options.serviceName.replaceAll("'", "''");
  log(context, `recovery cause: ${reason}`);
  return `Speakeasy could not finish the upgrade; the log records the cause. Recovery action: before restoring a database backup, stop the ${context.options.serviceName} service if it is running: Stop-Service -Name '${service}' -Force. ${restore}\nKeep ${context.layout.journal} to preserve the service intent; after recovery run the complete repaired installer again.`;
}

function stoppedAfterMigrationMessage(context, journal, after) {
  const cause = after.ok ? `the database check found ${after.pending} pending migrations instead of ${journal.pendingBefore}` : after.reason;
  return `The new version may have changed the database before it failed (${cause}), so it was not rolled back. Speakeasy is stopped with the new version in ${context.layout.app}; the previous version is kept at ${context.layout.previous}. Run a complete repaired installer after resolving the database failure using the recovery action below.`;
}

export async function rollbackWindowsRelease(context, journal, reason) {
  const { app, previous } = context.layout;
  log(context, `rolling back: ${reason}`);
  const stopped = await callService(context, 'stopService');
  if (!stopped.ok) {
    return finish(context, 'failed', `${reason} The new version could not be stopped, so the previous version was not restored. Stop the ${context.options.serviceName} service, then run the installer again; it resumes the interrupted upgrade.`);
  }
  finishConfiguration(context, 'restore');
  const after = runWindowsMigrationPreflight(context, app);
  if (!after.ok || after.pending !== journal.pendingBefore) {
    publishWindowsSwapJournal(context, Object.freeze({ ...journal, state: 'stopped-after-migration' }));
    return finish(context, 'stopped-after-migration', stoppedAfterMigrationMessage(context, journal, after));
  }
  const slot = failedSlot(context);
  const moved = tryRename(context, app, slot);
  if (!moved.ok) {
    return finish(context, 'failed', `${reason} The previous version could not be restored. ${inUseMessage(app)}`);
  }
  const restored = tryRename(context, previous, app);
  if (!restored.ok) {
    return finish(context, 'failed', `${reason} The previous version could not be restored. ${inUseMessage(previous)}`);
  }
  const service = await restoreServiceIntent(context, journal);
  if (!service.ok) {
    return finish(context, 'failed', `${reason} The previous version was restored to ${app}, but ${service.reason}, so Speakeasy is not running. ${context.layout.journal} was kept. ${service.step}`);
  }
  context.recovery.healthy = journal.wasRunning;
  removeJournal(context);
  return finish(context, 'rolled-back', `${reason} The previous version was restored${journal.wasRunning ? ' and is running' : ''}. The failed version is kept at ${slot}.`);
}

async function runNewRelease(context, journal, checked = null) {
  if (journal.attempts.at(-1)?.applied) {
    const preflight = checked ?? runWindowsMigrationPreflight(context, context.layout.app);
    if (!preflight.ok) return rollbackWindowsRelease(context, journal, preflight.reason);
    journal = beginPayloadAttempt(context, journal, preflight);
    publishWindowsSwapJournal(context, journal);
  }
  journal = markPayloadApplied(context, journal);
  const setup = runReleaseBootstrap(context, context.layout.app, { register: journal.wasRegistered, start: journal.wasRunning });
  if (!setup.ok) {
    return rollbackWindowsRelease(context, journal, `${setup.reason}`);
  }
  if (journal.wasRunning && !(await waitForWindowsReadiness(context))) {
    return rollbackWindowsRelease(context, journal, 'The new version did not become healthy.');
  }
  context.recovery.healthy = journal.wasRunning;
  removeJournal(context);
  return finish(context, 'upgraded', journal.wasRunning
    ? 'Speakeasy was upgraded and is running.'
    : context.recovery.disabled ? 'Speakeasy was recovered. Its service is disabled, so it was left stopped.'
      : 'Speakeasy was upgraded. It was not running before the upgrade, so it was not started.');
}

async function resumeStoppedAfterMigration(context, journal) {
  const check = runWindowsMigrationPreflight(context, context.layout.app);
  if (!check.ok) {
    return { finished: finish(context, 'stopped-after-migration', stoppedAfterMigrationMessage(context, journal, check)), note: null };
  }
  if (check.pending === journal.pendingBefore) {
    const restored = await rollbackWindowsRelease(context, journal, 'The database was restored to its state before the failed upgrade.');
    return restored.outcome === 'rolled-back'
      ? { finished: null, note: `The database had been restored after the earlier failed upgrade, so the previous version was put back first; the failed version is kept in ${context.layout.failed}.` }
      : { finished: restored, note: null };
  }
  const retried = await runNewRelease(context, journal, check);
  return retried.outcome === 'upgraded'
    ? { finished: null, note: 'The earlier failed upgrade was retried first and completed.' }
    : { finished: retried, note: null };
}

export async function recoverInterruptedWindowsUpgrade(context, journal, serviceState) {
  const { app, previous, installRoot } = context.layout;
  const hasApp = exists(context, app);
  const hasPrevious = exists(context, previous);
  const intent = Object.freeze({ wasRegistered: journal.wasRegistered, wasRunning: journal.wasRunning });
  const recovery = (finished) => Object.freeze({ finished, intent: finished === null ? intent : null });
  const serviceFailure = (service) => finish(context, 'failed', `An earlier upgrade was interrupted and left the previous version in ${app}, but ${service.reason}, so Speakeasy is not running. ${context.layout.journal} was kept. ${service.step}`);
  log(context, `resuming an interrupted upgrade (app ${hasApp}, prev ${hasPrevious})`);
  if (exists(context, context.layout.next)) {
    const admission = validateStagedRelease(context);
    if (!admission.ok) {
      const state = serviceState.running ? 'running' : serviceState.registered ? 'stopped' : 'unregistered';
      context.notes.push(`The upgrade was interrupted mid-swap. The Windows service is ${state}.`);
      if (admission.configurationRefused) {
        context.notes.push(admission.reason);
        return recovery(finish(context, 'failed', 'Your saved configuration was kept.'));
      }
      return recovery(reinstallFailure(context, admission.reason));
    }
    return recovery(await resumeWindowsReinstall(context, journal, admission));
  }
  if (journal.state === 'reinstalling') {
    return recovery(await resumeWindowsReinstall(context, journal, null));
  }
  if (hasApp && !hasPrevious) {
    const service = await restoreServiceIntent(context, journal);
    if (!service.ok) {
      return recovery(serviceFailure(service));
    }
    context.recovery.healthy = journal.wasRunning;
    removeJournal(context);
    context.notes.push(`An earlier interrupted upgrade was finished first: the version in ${app} was kept${journal.wasRunning ? ' and is running' : ''}.`);
    return recovery(null);
  }
  if (!hasApp && hasPrevious) {
    rename(context, previous, app);
    const service = await restoreServiceIntent(context, journal);
    if (!service.ok) {
      return recovery(serviceFailure(service));
    }
    context.recovery.healthy = journal.wasRunning;
    removeJournal(context);
    context.notes.push(`An earlier interrupted upgrade was undone first: the previous version was moved back to ${app}${journal.wasRunning ? ' and is running' : ''}.`);
    return recovery(null);
  }
  if (hasApp && hasPrevious) {
    if (journal.state === 'stopped-after-migration') {
      const resumed = await resumeStoppedAfterMigration(context, journal);
      if (resumed.finished === null) {
        context.notes.push(resumed.note);
      }
      return recovery(resumed.finished);
    }
    const verified = await runNewRelease(context, journal);
    if (verified.outcome !== 'upgraded') {
      return recovery(verified);
    }
    context.notes.push('An earlier upgrade was completed first.');
    return recovery(null);
  }
  return recovery(finish(context, 'failed', `No Speakeasy release was found under ${installRoot}; ${context.layout.journal} was kept. Run a complete repaired installer; it installs this version over the saved configuration.`));
}

async function completeFirstInstall(context) {
  const read = readWindowsSwapJournal(context);
  if (!read.ok || read.journal.state !== 'reinstalling') return refuse(context, 'First-install intent is missing or invalid; rerun the installer.');
  const journal = read.journal;
  const service = await context.runtime.queryService();
  const shouldRun = journal.wasRunning && !service.disabled;
  if (journal.wasRegistered && !service.registered) return reinstallFailure(context, 'The service was not registered.');
  if (shouldRun && !(await waitForWindowsReadiness(context))) return reinstallFailure(context, 'First setup did not become healthy.');
  context.recovery.healthy = shouldRun;
  removeJournal(context);
  if (journal.wasRunning && service.disabled) {
    return finish(context, 'upgraded', 'Speakeasy setup completed. The service was kept disabled per your saved startup setting.');
  }
  if (!service.registered) return finish(context, 'upgraded', 'Setup completed without a Windows service. Run Configure from the Start Menu to create it.');
  return finish(context, 'upgraded', shouldRun ? 'Speakeasy setup completed and is running.' : 'Speakeasy setup completed. The service was left stopped.');
}

function installFirstRelease(context) {
  const { app, next } = context.layout;
  let prior = null;
  if (exists(context, context.layout.journal)) {
    const read = readWindowsSwapJournal(context);
    if (read.ok) prior = read.journal;
    else retainUnreadableJournal(context);
  }
  const journal = prior ?? Object.freeze({
    schema: 3, state: 'reinstalling', pendingBefore: 0,
    wasRegistered: context.options.reinstallRegister, wasRunning: context.options.reinstallStart,
    snapshotDirectory: null, snapshotsBefore: null, attempts: []
  });
  publishWindowsSwapJournal(context, beginPayloadAttempt(context, journal, { pending: 0, directory: null }));
  if (exists(context, app)) {
    rename(context, app, failedSlot(context));
  }
  rename(context, next, app);
  return finish(context, 'upgraded', 'Speakeasy files were installed. Setup must finish before Speakeasy is ready.');
}

function reinstallFailure(context, reason) {
  return finish(context, 'failed', `${reason} The reinstall journal and saved configuration were kept. Run a complete repaired installer to replace the failed payload.`);
}

async function resumeWindowsReinstall(context, journal, admission) {
  const { app, next } = context.layout;
  if (admission) {
    const service = await context.runtime.queryService();
    context.recovery.disabled = service.disabled === true;
    if (context.recovery.disabled) journal = Object.freeze({ ...journal, wasRunning: false });
    if (service.running) {
      const stopped = await callService(context, 'stopService');
      if (!stopped.ok) {
        return reinstallFailure(context, `Stop the ${context.options.serviceName} service, then run the installer again (${stopped.detail}).`);
      }
    }
    const preservePrevious = journal.state !== 'reinstalling' && !exists(context, context.layout.previous);
    journal = beginPayloadAttempt(context, journal, admission.preflight);
    journal = Object.freeze({ ...journal, state: 'reinstalling' });
    publishWindowsSwapJournal(context, journal);
    if (exists(context, app)) {
      const parked = tryRename(context, app, preservePrevious ? context.layout.previous : failedSlot(context));
      if (!parked.ok) return reinstallFailure(context, inUseMessage(app));
    }
    const placed = tryRename(context, next, app);
    if (!placed.ok) return reinstallFailure(context, inUseMessage(next));
  }
  if (!exists(context, app)) {
    return reinstallFailure(context, 'No reinstall payload is available; run a complete repaired installer.');
  }
  if (!admission) {
    const preflight = runWindowsMigrationPreflight(context, app);
    if (!preflight.ok) return reinstallFailure(context, preflight.reason);
    journal = beginPayloadAttempt(context, journal, preflight);
    publishWindowsSwapJournal(context, journal);
  }
  journal = markPayloadApplied(context, journal);
  const setup = runReleaseBootstrap(context, app, { register: journal.wasRegistered, start: journal.wasRunning });
  if (!setup.ok) {
    finishConfiguration(context, 'restore');
    return reinstallFailure(context, setup.reason);
  }
  if (journal.wasRunning && !(await waitForWindowsReadiness(context))) {
    return reinstallFailure(context, 'The reinstall payload did not become healthy.');
  }
  context.recovery.healthy = journal.wasRunning;
  removeJournal(context);
  return finish(context, 'upgraded', journal.wasRunning
    ? 'Speakeasy was reinstalled using the saved configuration and is running.'
    : context.recovery.disabled ? 'Speakeasy was recovered. Its service is disabled, so it was left stopped.'
      : 'Speakeasy was reinstalled using the saved configuration; it was not started.');
}

async function reinstallOverPreservedData(context) {
  const validation = validateStagedRelease(context);
  if (!validation.ok) return refuse(context, validation.reason);
  const { reinstallRegister, reinstallStart } = context.options;
  const directory = validation.preflight.directory;
  const journal = Object.freeze({
    schema: 3,
    attempts: context.recovery.journal?.attempts ?? [],
    state: 'reinstalling',
    pendingBefore: validation.preflight.pending,
    wasRegistered: reinstallRegister,
    wasRunning: reinstallStart,
    snapshotDirectory: directory,
    snapshotsBefore: directory === null ? null : snapshotReceiptNames(context, directory)
  });
  publishWindowsSwapJournal(context, journal);
  return resumeWindowsReinstall(context, journal, validation);
}

export const WINDOWS_RECOVERY_TABLE = Object.freeze([
  ...['swapping', 'reinstalling', 'stopped-after-migration'].map((journal) => ({ id: journal, journal: [journal], incoming: ['absent', 'admissible', 'invalid'], app: ['absent', 'admissible', 'invalid'], previous: ['absent', 'admissible', 'invalid'], action: 'resume-recorded' })),
  { id: 'ordinary', journal: ['absent'], incoming: ['admissible'], app: ['admissible'], previous: ['absent', 'admissible', 'invalid'], action: 'upgrade' },
  { id: 'incoming-unreadable', journal: ['unreadable'], incoming: ['admissible'], app: ['absent', 'admissible', 'invalid'], previous: ['absent', 'admissible', 'invalid'], action: 'reinstall' },
  { id: 'incoming-missing-app', journal: ['absent'], incoming: ['admissible'], app: ['absent', 'invalid'], previous: ['absent', 'admissible', 'invalid'], action: 'reinstall' },
  { id: 'incomplete-incoming', journal: ['unreadable', 'absent'], incoming: ['invalid'], app: ['absent', 'admissible', 'invalid'], previous: ['absent', 'admissible', 'invalid'], action: 'refuse' },
  { id: 'installed', journal: ['unreadable', 'absent'], incoming: ['absent'], app: ['admissible'], previous: ['absent', 'admissible', 'invalid'], action: 'resume-app' },
  { id: 'previous', journal: ['unreadable', 'absent'], incoming: ['absent'], app: ['absent', 'invalid'], previous: ['admissible'], action: 'restore-previous' },
  { id: 'no-payload', journal: ['unreadable', 'absent'], incoming: ['absent'], app: ['absent', 'invalid'], previous: ['absent', 'invalid'], action: 'refuse' }
].map((row) => Object.freeze(row)));

export function decideWindowsRecovery(observed) {
  const rows = WINDOWS_RECOVERY_TABLE.filter((row) =>
    row.journal.includes(observed.journal) && row.incoming.includes(observed.incoming) && row.app.includes(observed.app) && row.previous.includes(observed.previous));
  if (rows.length !== 1 || !['absent', 'stopped', 'running', 'disabled'].includes(observed.service)
    || !['absent', 'present'].includes(observed.database)) throw new TypeError('Invalid Windows recovery observation');
  return Object.freeze({ row: rows[0].id, action: rows[0].action,
    start: observed.service !== 'disabled', disabled: observed.service === 'disabled' });
}

function observePayload(context, root) {
  if (!exists(context, root)) return 'absent';
  const files = releaseFiles(root);
  return [files.node, files.server, files.preflight, files.worker, files.workerReceipt, files.bootstrap]
    .every((file) => exists(context, file) && context.runtime.fs.statSync(file).isFile()) ? 'admissible' : 'invalid';
}

function retainUnreadableJournal(context) {
  const directory = path.join(context.layout.installRoot, 'unreadable-journals');
  context.runtime.fs.mkdirSync(directory, { recursive: true });
  const numbers = context.runtime.fs.readdirSync(directory).filter((name) => /^[1-9]\d*\.json$/u.test(name)).map((name) => Number(name.slice(0, -5)));
  rename(context, context.layout.journal, path.join(directory, `${1 + Math.max(0, ...numbers)}.json`));
  context.notes.push('An unreadable upgrade record was retained. Recovery used the files on disk.');
}

async function observeWindowsUpgrade(context, journal) {
  const { layout } = context;
  let service;
  try {
    service = await context.runtime.queryService();
  } catch (error) {
    return { refusal: 'The Windows service startup policy could not be read. ' + error.message };
  }
  if (!['registered', 'running', 'disabled'].every((key) => typeof service[key] === 'boolean')) throw new TypeError('Windows service observation requires registered, running and disabled booleans');
  const databasePath = readSelfHostedServerEnv(layout.serverEnvPath).SQLITE_PATH;
  const observed = { app: observePayload(context, layout.app), previous: observePayload(context, layout.previous),
    incoming: observePayload(context, layout.next), journal,
    service: service.disabled ? 'disabled' : !service.registered ? 'absent' : service.running ? 'running' : 'stopped',
    database: databasePath !== undefined && exists(context, databasePath) ? 'present' : 'absent' };
  return { observed, service, decision: decideWindowsRecovery(observed) };
}

async function recoverUnrecordedWindowsUpgrade(context, { observed, service, decision }) {
  const { layout } = context;
  const admission = decision.action === 'reinstall' ? validateStagedRelease(context) : null;
  if (admission && !admission.ok) {
    if (admission.configurationRefused) return refuse(context, admission.reason);
    return finish(context, 'failed', `${admission.reason} The staged installer was not applied. Run a complete repaired installer.`);
  }
  if (observed.journal === 'unreadable') retainUnreadableJournal(context);
  if (decision.action === 'refuse') return refuse(context, 'No complete installer payload is available. Your files and saved data were kept.');
  context.recovery.disabled = decision.disabled;
  if (service.running) {
    const stopped = await callService(context, 'stopService');
    if (!stopped.ok) return reinstallFailure(context, 'Speakeasy could not be stopped. Close programs using its files, then run the installer again.');
  }
  if (observed.app !== 'admissible' && observed.previous === 'admissible') {
    if (exists(context, layout.app)) rename(context, layout.app, failedSlot(context));
    rename(context, layout.previous, layout.app);
  }
  const journal = Object.freeze({ schema: 3, attempts: [], state: 'reinstalling', pendingBefore: 0,
    wasRegistered: service.registered || context.options.reinstallRegister,
    wasRunning: decision.start && (service.registered || context.options.reinstallStart),
    snapshotDirectory: null, snapshotsBefore: null });
  publishWindowsSwapJournal(context, journal);
  return resumeWindowsReinstall(context, journal, admission);
}

async function stopDisabledWindowsService(context, observation) {
  if (observation.decision.disabled && observation.service.running) {
    const stopped = await callService(context, 'stopService');
    if (!stopped.ok) return reinstallFailure(context, 'The disabled service could not be stopped. Run the installer again.');
    observation.service = { ...observation.service, running: false };
  }
  return null;
}

async function upgradeConfiguredRelease(context) {
  const { layout } = context;
  let recovered = { finished: null, intent: null };
  const read = exists(context, layout.journal) ? readWindowsSwapJournal(context) : null;
  const observation = await observeWindowsUpgrade(context, read === null ? 'absent' : read.ok ? read.journal.state : 'unreadable');
  if (observation.refusal) {
    if (!read?.ok) return refuse(context, observation.refusal);
    context.notes.push('The upgrade was interrupted mid-swap. The current service state could not be determined.', observation.refusal);
    return finish(context, 'failed', 'Check the service in Windows Services before retrying.');
  }
  context.recovery.disabled = observation.decision.disabled;
  if (observation.decision.action === 'resume-recorded' || observation.observed.incoming === 'absent') {
    const disabledStop = await stopDisabledWindowsService(context, observation);
    if (disabledStop !== null) return disabledStop;
  }
  if (observation.decision.action === 'resume-recorded') {
    if (observation.decision.disabled && read.journal.wasRunning) {
      read.journal = Object.freeze({ ...read.journal, wasRunning: false });
      publishWindowsSwapJournal(context, read.journal);
    }
    recovered = await recoverInterruptedWindowsUpgrade(context, read.journal, observation.service);
    if (recovered.finished !== null) {
      return recovered.finished;
    }
    if (!exists(context, layout.next)) return finish(context, 'upgraded', 'Speakeasy recovered the installed release using the saved service intent.');
  }
  if (observation.decision.action !== 'upgrade'
    && !(observation.observed.journal === 'absent' && observation.observed.incoming === 'absent'
      && exists(context, windowsUpgradeRetentionPath(layout.app)))) return recoverUnrecordedWindowsUpgrade(context, observation);
  for (const required of [layout.bootstrapStatePath, layout.serverEnvPath, layout.serviceConfigPath]) {
    if (!exists(context, required)) {
      return refuse(context, `There is no configured Speakeasy install at ${layout.dataRoot}.`);
    }
  }
  if (!exists(context, layout.app)) {
    return reinstallOverPreservedData(context);
  }
  if (!exists(context, layout.next) && exists(context, windowsUpgradeRetentionPath(layout.app))) {
    const service = await context.runtime.queryService();
    if (!service.running || !(await waitForWindowsReadiness(context))) {
      return finish(context, 'failed', 'Database backup cleanup is waiting for Speakeasy to be running and healthy. Start the service, then run the installer again.');
    }
    releaseSnapshotRetention(context);
    return finish(context, 'upgraded', 'Speakeasy is running; retained database backup cleanup was retried.');
  }
  const validation = validateStagedRelease(context);
  if (!validation.ok) {
    return refuse(context, validation.reason);
  }
  const service = observation.service;
  context.recovery.disabled = service.disabled === true;
  const current = service.registered
    ? { wasRegistered: true, wasRunning: !context.recovery.disabled }
    : { wasRegistered: context.options.reinstallRegister, wasRunning: !service.disabled && context.options.reinstallStart };
  const directory = validation.preflight.directory;
  const journal = Object.freeze({
    schema: 3,
    attempts: context.recovery.journal?.attempts ?? [],
    state: 'swapping',
    pendingBefore: validation.preflight.pending,
    wasRegistered: recovered.intent?.wasRegistered ?? current.wasRegistered,
    wasRunning: recovered.intent?.wasRunning ?? current.wasRunning,
    snapshotDirectory: directory,
    snapshotsBefore: directory === null ? null : snapshotReceiptNames(context, directory)
  });
  const attempted = beginPayloadAttempt(context, journal, validation.preflight);
  writeWindowsSwapJournal(context, attempted);
  if (service.running) {
    const stopped = await callService(context, 'stopService');
    if (!stopped.ok) {
      removeJournal(context);
      return refuse(context, 'The running Speakeasy service could not be stopped.');
    }
  }
  const swapped = await swapWindowsRelease(context, attempted);
  if (swapped !== null) {
    return swapped;
  }
  return runNewRelease(context, attempted);
}

export async function runWindowsSelfHostUpgrade(options, runtime) {
  if (!['install', 'upgrade', 'complete-install'].includes(options.mode)) {
    throw new TypeError(`Windows upgrade mode must be install, upgrade or complete-install, not ${options.mode}`);
  }
  const context = Object.freeze({ options, runtime, layout: resolveWindowsUpgradeLayout(options.installRoot, options.dataRoot), notes: [], recovery: { journal: null, healthy: false, stagedNodeUsable: false, disabled: false } });
  runtime.fs.mkdirSync(context.layout.logs, { recursive: true });
  runtime.fs.rmSync(context.layout.resultPath, { force: true });
  runtime.fs.rmSync(context.layout.messagePath, { force: true });
  log(context, `${options.mode} started: install root ${options.installRoot}, data root ${options.dataRoot}`);
  let outcome;
  try {
    if (exists(context, windowsConfigurationJournal(context.layout.dataRoot))) {
      finishConfiguration(context, 'cleanup');
      if (windowsConfigurationNeedsRestore(context.layout.dataRoot)) {
        const service = await runtime.queryService();
        if (service.running && !(await callService(context, 'stopService')).ok) {
          throw new Error('Stop the service to restore the saved configuration');
        }
        finishConfiguration(context, 'restore');
      }
    }
    outcome = options.mode === 'complete-install' ? await completeFirstInstall(context)
      : options.mode === 'install' && [context.layout.bootstrapStatePath, context.layout.serverEnvPath, context.layout.serviceConfigPath].some((file) => !exists(context, file))
        ? installFirstRelease(context) : await upgradeConfiguredRelease(context);
  } catch (error) {
    const failure = finish(context, 'failed', `${options.mode} stopped: ${error.message}. Run the installer again; it resumes the interrupted attempt.`);
    log(context, failure.message);
    runtime.fs.writeFileSync(context.layout.resultPath, `${JSON.stringify(failure, null, 2)}\n`);
    runtime.fs.writeFileSync(context.layout.messagePath, failure.message);
    error.message = failure.message;
    throw error;
  }
  log(context, `${options.mode} finished: ${outcome.outcome}: ${outcome.message}`);
  runtime.fs.writeFileSync(context.layout.resultPath, `${JSON.stringify(outcome, null, 2)}\n`);
  runtime.fs.writeFileSync(context.layout.messagePath, outcome.message);
  return outcome;
}

export function parseWindowsUpgradeArguments(argv, env) {
  let parsed;
  try {
    parsed = parseKeyValueArgs(argv);
  } catch (error) {
    return { ok: false, message: error.message };
  }
  const unknown = [...parsed.flags, ...[...parsed.values.keys()].filter((key) => !CLI_KEYS.includes(key))];
  if (unknown.length > 0) {
    return { ok: false, message: `Unknown option --${unknown[0]}` };
  }
  const missing = CLI_KEYS.find((key) => !parsed.values.get(key));
  if (missing !== undefined) {
    return { ok: false, message: `--${missing}=... is required` };
  }
  const mode = parsed.values.get('mode');
  if (!['install', 'upgrade', 'complete-install'].includes(mode)) {
    return { ok: false, message: '--mode must be install, upgrade or complete-install' };
  }
  const reinstallRegister = CLI_BOOLEANS.get(parsed.values.get('reinstall-register-service'));
  const reinstallStart = CLI_BOOLEANS.get(parsed.values.get('reinstall-start-service'));
  if (reinstallRegister === undefined || reinstallStart === undefined) {
    return { ok: false, message: '--reinstall-register-service and --reinstall-start-service take 1, 0, true or false' };
  }
  const timeout = env.SPEAKEASY_SELF_HOST_READINESS_TIMEOUT_SECONDS ?? '900';
  if (!/^[1-9]\d*$/u.test(timeout)) {
    return { ok: false, message: 'SPEAKEASY_SELF_HOST_READINESS_TIMEOUT_SECONDS must be a positive integer' };
  }
  return {
    ok: true,
    options: Object.freeze({
      mode,
      installRoot: parsed.values.get('windows-install-root'),
      dataRoot: parsed.values.get('windows-data-root'),
      serviceName: parsed.values.get('service-name'),
      reinstallRegister,
      reinstallStart,
      readinessTimeoutSeconds: Number(timeout)
    })
  };
}

function runWindowsCommand(command, args) {
  const child = spawnSync(command, args, { encoding: 'utf8', windowsHide: true });
  const output = `${child.stdout ?? ''}${child.stderr ?? ''}`.trim();
  return { ok: child.status === 0, detail: `${path.basename(command)} ${args.join(' ')} exited ${child.status ?? child.error?.message}${output ? `: ${output}` : ''}` };
}

function createWindowsServiceControl({ dataRoot, serviceName }) {
  const wrapper = path.join(dataRoot, 'service', `${serviceName}.exe`);
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const queryService = () => {
    const { registered, running, startMode } = readWindowsServicePolicy(dataRoot, serviceName);
    return { registered, running, disabled: startMode === 'disabled' };
  };
  const stopService = async () => {
    const attempts = [runWindowsCommand(wrapper, ['stopwait'])];
    if (queryService().running) {
      attempts.push(runWindowsCommand('sc.exe', ['stop', serviceName]));
      for (let waited = 0; waited < 30 && queryService().running; waited += 1) {
        await sleep(1000);
      }
    }
    if (queryService().running) {
      attempts.push(runWindowsCommand('taskkill.exe', ['/F', '/T', '/IM', `${serviceName}.exe`]));
    }
    return { ok: !queryService().running, detail: attempts.map((attempt) => attempt.detail).join('; ') };
  };
  return {
    queryService,
    stopService,
    startService: () => runWindowsCommand(wrapper, ['start']),
    installService: () => runWindowsCommand(wrapper, ['install']),
    sleep
  };
}

function requestLoopbackHealth(port) {
  return new Promise((resolve) => {
    const request = https.request({ host: '127.0.0.1', port, path: '/health', method: 'GET', timeout: 5000, rejectUnauthorized: false }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on('timeout', () => request.destroy(new Error('health request timed out')));
    request.on('error', () => resolve(null));
    request.end();
  });
}

async function main() {
  const parsed = parseWindowsUpgradeArguments(process.argv.slice(2), process.env);
  if (!parsed.ok) {
    console.error(parsed.message);
    process.exitCode = 2;
    return;
  }
  const control = createWindowsServiceControl(parsed.options);
  const runtime = createWindowsUpgradeRuntime({
    fs,
    spawnSync,
    ...control,
    requestHealth: requestLoopbackHealth,
    now: Date.now
  });
  const outcome = await runWindowsSelfHostUpgrade(parsed.options, runtime);
  console.log(JSON.stringify(outcome));
  process.exitCode = outcome.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Windows self-host upgrade stopped: ${error.message}`);
    process.exitCode = WINDOWS_UPGRADE_EXIT_CODES.failed;
  });
}
