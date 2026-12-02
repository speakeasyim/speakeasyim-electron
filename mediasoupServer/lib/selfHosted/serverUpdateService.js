import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import signature from '../../../js/updater/WindowsCodeSignature.js';
import { assertArtifactIntegrity, measureArtifact, measureFile, openRegularFile } from '../../../shared/selfHostArtifactIntegrity.mjs';
import { compareVersions, manifestName, packageKinds, requireVersion, trusted, trustedUrl, UpdateError, validateTrust, verifyRelease } from '../../../shared/selfHostUpdateContract.mjs';

const appDirectory = fileURLToPath(new URL('../../../', import.meta.url));
const metadataLimit = 256 * 1024;
const sixHours = 6 * 60 * 60 * 1000;
const runFile = promisify(execFile);
export const deployableKinds = new Set(['windows-installer', 'linux-deb', 'linux-tarball']);

async function publishPin(tmp, pin) {
  try { return await fs.link(tmp, pin); }
  catch (error) {
    if (error.code === 'EEXIST') return;
    if (!['EPERM', 'ENOTSUP', 'EXDEV'].includes(error.code)) throw error;
  }
  // Publish the completed wx file without replacing a concurrent check's pin or exposing a partial write.
  try {
    if (process.platform === 'win32') {
      const powershell = path.win32.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
      await runFile(powershell, ['-NoProfile', '-NonInteractive', '-Command',
        '[IO.File]::Move($env:SPEAKEASY_PIN_TEMP, $env:SPEAKEASY_PIN)'],
        { env: { ...process.env, SPEAKEASY_PIN_TEMP: tmp, SPEAKEASY_PIN: pin }, windowsHide: true });
    } else {
      await runFile('/usr/bin/mv', ['-nT', '--', tmp, pin]);
    }
  } catch (error) {
    if (!(await fs.stat(pin, { throwIfNoEntry: false }))?.isFile()) throw error;
  }
}

async function boundedJson(source) {
  let length = 0;
  const chunks = [];
  for await (const chunk of source) {
    length += chunk.length;
    if (length > metadataLimit) throw new UpdateError('malformed-metadata', 'Update metadata exceeds the size limit.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch (cause) { throw new UpdateError('malformed-metadata', 'Update metadata contains invalid JSON.', cause); }
}

export async function readUpdateJson(file) {
  const handle = await openRegularFile(file);
  try {
    return await boundedJson(handle.createReadStream({ autoClose: false }));
  } finally { await handle.close(); }
}

function quote(value, windows = false) {
  const escaped = windows ? value.replace(/['\u2018\u2019\u201A\u201B]/gu, '$&$&') : value.replaceAll("'", "'\\''");
  return "'" + escaped + "'";
}

function operatorCommand(entry, version, appRoot, home, staged, hostEnvFile) {
  const { packageKind, fileName } = entry;
  const windows = packageKind === 'windows-installer';
  if (deployableKinds.has(packageKind)) {
    const paths = windows ? path.win32 : path.posix;
    const helper = paths.join(appRoot, 'scripts', 'self-host', 'update-self-host-server.mjs');
    const node = windows ? paths.join(appRoot, 'runtime', 'node', 'node.exe') : paths.resolve(appRoot, '../node/bin/node');
    return `${windows ? '&' : 'sudo'} ${quote(node, windows)} ${quote(helper, windows)} ${staged ? '--apply-staged' : '--apply'} --version=${version} ${quote('--home=' + home, windows)}`;
  }
  const commands = [
    'work=$(mktemp -d)', 'cd "$work"',
    `curl --fail --proto '=https' --output ${fileName} ${quote(entry.downloadUrl)}`,
    `echo '${entry.sha256}  ${fileName}' | sha256sum -c -`,
    `echo '${entry.sha512}  ${fileName}' | sha512sum -c -`
  ];
  if (packageKind === 'linux-snap') commands.push(`sudo snap install --dangerous ./${fileName}`);
  const dockerRoot = hostEnvFile && path.posix.isAbsolute(hostEnvFile) ? path.posix.resolve(hostEnvFile, '../..') : null;
  const roots = dockerRoot ? ' ' + quote('--install-root=' + dockerRoot) + ' ' + quote('--data-root=' + home) : '';
  if (packageKind === 'docker-bundle') commands.push(`tar -xzf ./${fileName}`, 'cd speakeasy-self-host', 'sudo ./install-docker.sh --upgrade --image-tar=./server-image.tar --restart=yes --yes' + roots);
  if (packageKind === 'docker-image') commands.push(`sudo docker load -i ./${fileName}`);
  if (packageKind === 'docker-image' && dockerRoot) commands.push(
    `sudo docker run --pull=never --rm --entrypoint cat speakeasy-self-host:${version} /app/install-docker.sh > install-docker.sh`,
    `sudo bash ./install-docker.sh --upgrade --image=speakeasy-self-host:${version} --restart=yes --yes` + roots);
  return commands.join(' && ');
}

export async function verifyStagedArtifact(file, entry, verifyWindows = signature.verifyWindowsCodeSignature) {
  assertArtifactIntegrity(await measureFile(file, entry.bytes), entry);
  if (entry.windowsSignaturePolicy?.policy === 'required') {
    const failure = await verifyWindows(entry.windowsSignaturePolicy.publisherNames, file);
    if (failure !== null) throw new UpdateError('untrusted-metadata', failure);
  }
}

async function responseBody(url, timeout, signal) {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status >= 300 && response.status < 400) throw new UpdateError('untrusted-metadata', 'The update feed attempted a redirect.');
      throw new UpdateError('unreachable', 'The update feed is unavailable. Try again later.');
    }
    return (async function* readBody() {
      try { yield* Readable.fromWeb(response.body); }
      catch (cause) { throw new UpdateError('unreachable', 'The update download was interrupted. Try again later.', cause); }
    })();
  } catch (cause) {
    if (cause instanceof UpdateError) throw cause;
    throw new UpdateError('unreachable', 'Cannot reach the update feed. Check connectivity and try again.', cause);
  }
}

export function createServerUpdateService({ appRoot = appDirectory, home = process.env.SPEAKEASY_HOME,
  env = process.env, persistChecks = true, verifyWindows = signature.verifyWindowsCodeSignature } = {}) {
  const shutdown = new AbortController();
  let installed = null;
  let trust;
  let feed;
  let document;
  let check;
  let stage;
  let timer;
  let status = { status: 'pending', packageKind: null, currentVersion: null, lastChecked: null };

  function setStatus(outcome, extra = {}) {
    status = { status: outcome, packageKind: installed?.packageKind ?? null, currentVersion: installed?.packageVersion ?? null,
      lastChecked: new Date().toISOString(), ...extra };
    return status;
  }

  async function configure() {
    try { installed = await readUpdateJson(path.join(appRoot, 'package-manifest.json')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return 'disabled';
    }
    if (!packageKinds.includes(installed?.packageKind)) return 'unsupported-package-kind';
    requireVersion(installed.packageVersion);
    feed = env.SPEAKEASY_SERVER_UPDATE_FEED_URL ?? installed.updateFeedUrl;
    if (!feed || !installed.trustDocument) return 'disabled';
    trust = trusted(() => validateTrust(installed.trustDocument));
    feed = trustedUrl(feed, trust);
    if (!home || !path.isAbsolute(home)) throw new UpdateError('check-failed', 'The installed server data directory is unavailable.');
    return null;
  }

  const updates = () => path.join(home, 'updates');
  async function verifyCandidate(candidate, remember) {
    verifyRelease(candidate, trust);
    const pins = path.join(updates(), 'verified');
    const files = await fs.readdir(pins).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error));
    const versions = files.filter(name => name.endsWith('.json')).map(name => requireVersion(name.slice(0, -5)));
    const latest = versions.sort(compareVersions).at(-1);
    if (latest && compareVersions(latest, installed.packageVersion) > 0) {
      const previous = await readUpdateJson(path.join(pins, latest + '.json'));
      const head = verifyRelease(previous, trust, trust.genesisKey);
      const replayed = compareVersions(candidate.version, latest) < 0;
      if (previous.version !== latest || replayed ||
          (compareVersions(candidate.version, latest) === 0 && candidate.signature !== previous.signature)) {
        throw new UpdateError('untrusted-metadata', 'The feed replayed or replaced a previously verified release.');
      }
      if (head.epoch > trust.releaseKey.epoch || head.epoch === trust.releaseKey.epoch && head.sequence >= trust.releaseKey.sequence) verifyRelease(candidate, trust, head);
    }
    const entry = candidate.artifacts.find(row => row.packageKind === installed.packageKind);
    if (!entry) throw new UpdateError('unsupported-package-kind', 'This release has no package for this installation.');
    if (remember && compareVersions(candidate.version, installed.packageVersion) > 0 && candidate.version !== latest) {
      await fs.mkdir(pins, { recursive: true, mode: 0o700 });
      const tmp = path.join(pins, randomUUID());
      const pin = path.join(pins, candidate.version + '.json');
      await fs.writeFile(tmp, JSON.stringify(candidate), { flag: 'wx', mode: 0o600 });
      try { await publishPin(tmp, pin); }
      finally { await fs.rm(tmp, { force: true }); }
      return verifyCandidate(candidate, false);
    }
    return entry;
  }

  function stagedStatus(candidate, entry, stagedAt) {
    return { staged: true, stagedAt: stagedAt.toISOString(),
      command: operatorCommand(entry, candidate.version, appRoot, home, true, env.SELFHOST_ENV_FILE) };
  }

  async function readStagedStatus(candidate, entry) {
    const directory = path.join(updates(), candidate.version);
    const invalid = { message: 'The staged package is incomplete or has changed. Download and verify it again.' };
    try {
      if (!(await fs.lstat(directory)).isDirectory()) return invalid;
      const receipt = path.join(directory, manifestName);
      if (JSON.stringify(await readUpdateJson(receipt)) !== JSON.stringify(candidate)) return invalid;
      const file = await fs.lstat(path.join(directory, entry.fileName));
      if (!file.isFile() || file.size !== entry.bytes) return invalid;
      return stagedStatus(candidate, entry, (await fs.stat(receipt)).mtime);
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      if (error.status === 'malformed-metadata' || error.code === 'ELOOP') return invalid;
      throw error;
    }
  }

  async function performCheck() {
    document = null;
    try {
      const inactive = await configure();
      if (inactive) return setStatus(inactive);
      const candidate = await boundedJson(await responseBody(feed, 15_000, shutdown.signal));
      const entry = await verifyCandidate(candidate, persistChecks);
      if (compareVersions(candidate.version, installed.packageVersion) <= 0) return setStatus('up-to-date');
      const stagedInfo = await readStagedStatus(candidate, entry);
      document = candidate;
      return setStatus('update-available', { latestVersion: candidate.version, releaseNotesUrl: candidate.releaseNotesUrl,
        instructions: entry.packageKind === 'docker-image' && !env.SELFHOST_ENV_FILE
          ? `Load the verified image, then recreate the container with speakeasy-self-host:${candidate.version} and its existing volumes and environment.` : null,
        sha256: entry.sha256, canStage: deployableKinds.has(entry.packageKind), command: operatorCommand(entry, candidate.version, appRoot, home, false, env.SELFHOST_ENV_FILE), ...stagedInfo });
    } catch (error) {
      if (error instanceof UpdateError) return setStatus(error.status, { message: error.message });
      if (shutdown.signal.aborted || ['TimeoutError', 'AbortError'].includes(error.name) || error.code === 'ECONNRESET' || error instanceof TypeError && error.cause) {
        return setStatus('unreachable', { message: 'The update connection was interrupted. Try again later.' });
      }
      setStatus('check-failed', { message: 'Cannot complete the update check. Check server logs and retry.' });
      throw error;
    }
  }

  async function downloadLatest(directory, version) {
    const checked = await checkNow();
    if (checked.status !== 'update-available' || version && version !== checked.latestVersion) {
      throw new UpdateError(checked.status, 'The requested update is unavailable.');
    }
    const candidate = document;
    const entry = await download(candidate, directory);
    return { entry, directory, command: checked.command, version: checked.latestVersion, document: candidate };
  }

  function checkNow() {
    check ??= performCheck().finally(() => { check = null; });
    return check;
  }

  async function requireUpgrade(candidate) {
    const entry = await verifyCandidate(candidate, false);
    if (compareVersions(candidate.version, installed.packageVersion) <= 0) throw new UpdateError('up-to-date', 'Only a newer release can be applied.');
    return entry;
  }

  async function download(candidate, directory) {
    const entry = await requireUpgrade(candidate);
    const file = path.join(directory, entry.fileName);
    const source = await responseBody(trustedUrl(entry.downloadUrl, trust), 15 * 60_000, shutdown.signal);
    const actual = await measureArtifact(source, createWriteStream(file, { flags: 'wx', mode: 0o600 }), entry.bytes);
    assertArtifactIntegrity(actual, entry);
    await verifyStagedArtifact(file, entry, verifyWindows);
    return entry;
  }

  async function performStage(expectedVersion) {
    const checked = await checkNow();
    if (checked.status !== 'update-available' || expectedVersion && expectedVersion !== checked.latestVersion) {
      throw new UpdateError(checked.status, 'Check for a newer verified release before staging.');
    }
    const candidate = document;
    const directory = path.join(updates(), candidate.version);
    await fs.mkdir(updates(), { recursive: true, mode: 0o700 });
    const tmp = await fs.mkdtemp(path.join(updates(), '.download-'));
    try {
      const entry = await download(candidate, tmp);
      await requireUpgrade(candidate);
      await fs.writeFile(path.join(tmp, manifestName), JSON.stringify(candidate), { flag: 'wx', mode: 0o600 });
      try { await fs.rename(tmp, directory); }
      catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error;
        if (!(await fs.lstat(directory)).isDirectory()) throw new UpdateError('untrusted-metadata', 'Invalid package staging directory.');
        await fs.rename(path.join(tmp, entry.fileName), path.join(directory, entry.fileName));
        await fs.rename(path.join(tmp, manifestName), path.join(directory, manifestName));
      }
      const { mtime } = await fs.stat(path.join(directory, manifestName));
      if (check) await check;
      if (document?.signature !== candidate.signature) throw new UpdateError('unavailable', 'Release information changed. Check again.');
      status = { ...status, message: null, ...stagedStatus(candidate, entry, mtime) };
      return status;
    } finally { await fs.rm(tmp, { recursive: true, force: true }); }
  }

  async function staged(version) {
    requireVersion(version);
    const inactive = await configure();
    if (inactive) throw new UpdateError(inactive, 'This installation cannot authenticate server updates.');
    const directory = path.join(updates(), version);
    const candidate = await readUpdateJson(path.join(directory, manifestName));
    const entry = await requireUpgrade(candidate);
    if (candidate.version !== version) throw new UpdateError('untrusted-metadata', 'Staged receipt version mismatch.');
    return { entry, directory, command: operatorCommand(entry, version, appRoot, home, true, env.SELFHOST_ENV_FILE), document: candidate };
  }

  return {
    async confirmUpgrade(candidate, packageKind) {
      const inactive = await configure();
      if (inactive || installed.packageKind !== packageKind) throw new UpdateError('unavailable', 'The installed package has changed.');
      await requireUpgrade(candidate);
    },
    checkNow, staged, downloadLatest, getStatus: () => status,
    stage(expectedVersion) {
      stage ??= performStage(expectedVersion).catch(error => {
        if (error instanceof UpdateError && ['untrusted-metadata', 'unreachable'].includes(error.status)) {
          document = null;
          setStatus(error.status, { message: error.message });
        }
        throw error;
      }).finally(() => { stage = null; });
      return stage;
    },
    start(onError) {
      const interval = Number(env.SPEAKEASY_SERVER_UPDATE_INTERVAL_MS ?? sixHours);
      const delay = Number.isFinite(interval) ? Math.max(60_000, Math.min(interval, 24 * 60 * 60_000)) : sixHours;
      const tick = async () => {
        try { await checkNow(); } catch (error) { setStatus('check-failed', { message: 'Cannot read update state. Check server logs.' }); onError(error); }
        if (!shutdown.signal.aborted) timer = setTimeout(tick, delay).unref();
      };
      timer = setTimeout(tick, 1000).unref();
    },
    async close() {
      clearTimeout(timer);
      shutdown.abort();
      await Promise.allSettled([check, stage]);
    }
  };
}
