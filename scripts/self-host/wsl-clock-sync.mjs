import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseKeyValueArgs } from './self-host-contract.mjs';

export const WSL_CLOCK_SYNC = Object.freeze({
  dropInPath: '/etc/chrony/conf.d/speakeasy-hyperv-phc.conf',
  chronyConfigPath: '/etc/chrony/chrony.conf',
  chronyConfigDirectory: '/etc/chrony/conf.d',
  ptpDevice: '/dev/ptp_hyperv',
  refclockLine: 'refclock PHC /dev/ptp_hyperv poll 2 dpoll -2 offset 0 stratum 2 prefer trust',
  boundPpm: 1000,
  preflightWindowSeconds: 30,
  verifyWindowSeconds: 60,
  firstReplyTimeoutMs: 20000,
  closeTimeoutMs: 5000,
  burstSize: 7,
  warmupSamples: 3,
  waitsyncArgs: Object.freeze(['waitsync', '60', '0.001', '0', '2'])
});

export const QPC_LOOP = '$f=[Diagnostics.Stopwatch]::Frequency; while(($l=[Console]::In.ReadLine()) -ne $null){[Console]::Out.WriteLine(([Diagnostics.Stopwatch]::GetTimestamp()).ToString()+" "+$f); [Console]::Out.Flush()}';

const RUNTIME_FUNCTIONS = Object.freeze(['osRelease', 'readFile', 'readdir', 'exists', 'writeFile', 'mkdir', 'rename', 'spawn', 'spawnSync', 'hrtime', 'sleep', 'getuid']);
const MOUNT_DRVFS_OPTION = /(?:^|[,;])aname=drvfs(?:[;,]|$)/u;
const TIMED_OUT = Symbol('timed-out');

export function createWslClockRuntime(deps) {
  for (const name of RUNTIME_FUNCTIONS) {
    if (typeof deps?.[name] !== 'function') {
      throw new TypeError(`WSL clock runtime requires ${name}`);
    }
  }
  return Object.freeze({ ...deps });
}

export function isWsl2Kernel(release) {
  return /microsoft-standard-WSL2/iu.test(release);
}

function decodeMountField(field) {
  return field.replace(/\\([0-7]{3})/gu, (match, octal) => String.fromCharCode(Number.parseInt(octal, 8)));
}

export function resolveWindowsPowerShell(mountsText, exists) {
  for (const line of mountsText.split('\n')) {
    const fields = line.trim().split(/\s+/u);
    if (fields.length < 4) {
      continue;
    }
    const [, mountPoint, fsType, mountOptions] = fields;
    const drvfs = fsType === 'drvfs' || (fsType === '9p' && MOUNT_DRVFS_OPTION.test(mountOptions));
    if (!drvfs) {
      continue;
    }
    const candidate = path.posix.join(decodeMountField(mountPoint), 'Windows/System32/WindowsPowerShell/v1.0/powershell.exe');
    if (exists(candidate)) {
      return candidate;
    }
  }
  return null;
}

function unmeasured(reason, detail) {
  return Object.freeze({ status: 'unmeasured', reason, detail });
}

function openQpcChannel(child) {
  const lines = [];
  const waiters = [];
  let buffer = '';
  let stderr = '';
  let failure = null;
  const settle = () => {
    while (waiters.length > 0 && (lines.length > 0 || failure !== null)) {
      const waiter = waiters.shift();
      if (lines.length > 0) {
        waiter.resolve(lines.shift());
      } else {
        waiter.reject(failure);
      }
    }
  };
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      lines.push(buffer.slice(0, index).trim());
      buffer = buffer.slice(index + 1);
    }
    settle();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const closed = new Promise((resolve) => {
    child.on('close', () => {
      failure ??= new Error('PowerShell exited');
      settle();
      resolve(true);
    });
  });
  const fail = (error) => {
    failure ??= error;
    settle();
  };
  child.on('error', fail);
  child.stdin.on('error', fail);
  return {
    closed,
    stderr: () => stderr,
    nextLine: () => new Promise((resolve, reject) => {
      waiters.push({ resolve, reject });
      settle();
    })
  };
}

async function raceTimeout(runtime, promise, ms) {
  const controller = new AbortController();
  const timer = runtime.sleep(ms, controller.signal).then(() => TIMED_OUT, (error) => {
    if (error.name !== 'AbortError') {
      throw error;
    }
    return TIMED_OUT;
  });
  try {
    return await Promise.race([promise, timer]);
  } finally {
    controller.abort();
    await timer;
  }
}

async function sample(runtime, channel, child) {
  const before = runtime.hrtime();
  child.stdin.write('\n');
  const line = await channel.nextLine();
  const after = runtime.hrtime();
  const [ticks, frequency] = line.split(' ').map((part) => BigInt(part));
  return { before, after, ticks, frequency, bracket: after - before };
}

async function burst(runtime, channel, child) {
  let best = null;
  for (let index = 0; index < WSL_CLOCK_SYNC.burstSize; index += 1) {
    const next = await sample(runtime, channel, child);
    if (best === null || next.bracket < best.bracket) {
      best = next;
    }
  }
  return best;
}

async function measureWithChild(runtime, channel, child, windowSeconds, powershellPath) {
  const first = await raceTimeout(runtime, sample(runtime, channel, child), WSL_CLOCK_SYNC.firstReplyTimeoutMs);
  if (first === TIMED_OUT) {
    return unmeasured('windows-interop-timeout', `no reply from ${powershellPath} within ${WSL_CLOCK_SYNC.firstReplyTimeoutMs} ms`);
  }
  for (let index = 1; index < WSL_CLOCK_SYNC.warmupSamples; index += 1) {
    await sample(runtime, channel, child);
  }
  const start = await burst(runtime, channel, child);
  await runtime.sleep(windowSeconds * 1000);
  const end = await burst(runtime, channel, child);
  if (start.frequency !== end.frequency) {
    return unmeasured('qpc-frequency-changed', `${start.frequency} then ${end.frequency}`);
  }
  const linuxNs = Number((end.before + end.after) / 2n - (start.before + start.after) / 2n);
  const windowsNs = Number((end.ticks - start.ticks) * 1_000_000_000n / start.frequency);
  const ratio = linuxNs / windowsNs;
  const uncertaintyPpm = (Number(start.bracket + end.bracket) / 2) / windowsNs * 1e6;
  if (uncertaintyPpm > WSL_CLOCK_SYNC.boundPpm / 4) {
    return unmeasured('bracket-too-wide', `uncertainty ${uncertaintyPpm.toFixed(1)} ppm`);
  }
  return Object.freeze({ status: 'measured', ratio, driftPpm: (ratio - 1) * 1e6, uncertaintyPpm, windowSeconds, powershellPath });
}

export async function measureClockRate(runtime, { windowSeconds }) {
  const powershellPath = resolveWindowsPowerShell(runtime.readFile('/proc/mounts'), runtime.exists);
  if (powershellPath === null) {
    return unmeasured('windows-interop-unavailable', 'no drvfs mount holds Windows PowerShell');
  }
  const child = runtime.spawn(powershellPath, ['-NoProfile', '-NonInteractive', '-Command', QPC_LOOP], { stdio: ['pipe', 'pipe', 'pipe'] });
  const channel = openQpcChannel(child);
  try {
    return await measureWithChild(runtime, channel, child, windowSeconds, powershellPath);
  } catch (error) {
    return unmeasured('windows-interop-failed', `${error.message}${channel.stderr() ? `: ${channel.stderr().trim()}` : ''}`);
  } finally {
    child.stdin.end();
    if ((await raceTimeout(runtime, channel.closed, WSL_CLOCK_SYNC.closeTimeoutMs)) === TIMED_OUT) {
      child.kill('SIGKILL');
      await channel.closed;
    }
  }
}

export function classifyClockRate(measurement, boundPpm) {
  if (measurement.status !== 'measured') {
    return 'unmeasured';
  }
  return Math.abs(measurement.driftPpm) <= boundPpm ? 'within-bound' : 'drifting';
}

export function renderChronyDropIn() {
  return `${WSL_CLOCK_SYNC.refclockLine}\n`;
}

function describe(measurement) {
  if (measurement === null) {
    return 'not measured';
  }
  if (measurement.status !== 'measured') {
    return `unmeasured (${measurement.reason}: ${measurement.detail})`;
  }
  return `ratio ${measurement.ratio.toFixed(6)} (${Math.round(measurement.driftPpm)} ppm, bound ±${WSL_CLOCK_SYNC.boundPpm} ppm, ±${Math.round(measurement.uncertaintyPpm)} ppm)`;
}

function result(status, exitCode, fields) {
  const { wsl2, before = null, after = null, repair = null, message } = fields;
  return Object.freeze({ status, ok: exitCode === 0, exitCode, wsl2, before, after, repair, message });
}

function runCommand(runtime, privileged, command, args, options = {}) {
  const [file, argv] = privileged && runtime.getuid() !== 0 ? ['sudo', ['--non-interactive', command, ...args]] : [command, args];
  const child = runtime.spawnSync(file, argv, { encoding: 'utf8', stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], ...options });
  return { command: file, args: argv, exitCode: child.status ?? 1, stderr: `${child.stderr ?? ''}${child.error?.message ?? ''}`.trim() };
}

function hasPhcRefclock(runtime) {
  const files = [WSL_CLOCK_SYNC.chronyConfigPath, ...runtime.readdir(WSL_CLOCK_SYNC.chronyConfigDirectory)
    .filter((name) => name.endsWith('.conf'))
    .map((name) => path.posix.join(WSL_CLOCK_SYNC.chronyConfigDirectory, name))];
  return files.some((file) => runtime.readFile(file).split('\n').some((line) => line.trim().startsWith('refclock PHC')));
}

function checkRepairPreconditions(runtime) {
  if (!runtime.exists(WSL_CLOCK_SYNC.ptpDevice)) {
    return { ok: false, reason: `${WSL_CLOCK_SYNC.ptpDevice} is missing` };
  }
  if (runCommand(runtime, false, 'sh', ['-c', 'command -v chronyd']).exitCode !== 0) {
    if (!runtime.exists('/etc/debian_version') || runCommand(runtime, false, 'sh', ['-c', 'command -v apt-get']).exitCode !== 0) {
      return { ok: false, reason: 'chrony is not installed and this is not an apt-based system; install the chrony package' };
    }
    const install = runCommand(runtime, true, 'env', ['DEBIAN_FRONTEND=noninteractive', 'apt-get', 'install', '-y', 'chrony']);
    if (install.exitCode !== 0) {
      return { ok: false, failed: install };
    }
  }
  const config = runtime.exists(WSL_CLOCK_SYNC.chronyConfigPath) ? runtime.readFile(WSL_CLOCK_SYNC.chronyConfigPath) : '';
  if (!config.split('\n').some((line) => line.trim() === `confdir ${WSL_CLOCK_SYNC.chronyConfigDirectory}`)) {
    return { ok: false, reason: `${WSL_CLOCK_SYNC.chronyConfigPath} does not include ${WSL_CLOCK_SYNC.chronyConfigDirectory}` };
  }
  return { ok: true };
}

function writeDropIn(runtime) {
  if (hasPhcRefclock(runtime)) {
    return { exitCode: 0, kept: true };
  }
  if (runtime.getuid() === 0) {
    const pending = `${WSL_CLOCK_SYNC.dropInPath}.tmp`;
    runtime.writeFile(pending, renderChronyDropIn());
    runtime.rename(pending, WSL_CLOCK_SYNC.dropInPath);
    return { exitCode: 0, kept: false };
  }
  return runCommand(runtime, true, 'tee', [WSL_CLOCK_SYNC.dropInPath], { input: renderChronyDropIn(), stdio: ['pipe', 'ignore', 'pipe'] });
}

function runRepair(runtime) {
  const written = writeDropIn(runtime);
  if (written.exitCode !== 0) {
    return { ok: false, failed: written };
  }
  const steps = [];
  if (runCommand(runtime, false, 'systemctl', ['cat', 'systemd-timesyncd.service']).exitCode === 0) {
    steps.push([true, 'systemctl', ['disable', '--now', 'systemd-timesyncd.service']]);
  }
  steps.push([true, 'systemctl', ['enable', 'chrony.service']], [true, 'systemctl', ['restart', 'chrony.service']], [false, 'chronyc', [...WSL_CLOCK_SYNC.waitsyncArgs]]);
  for (const [privileged, command, args] of steps) {
    const step = runCommand(runtime, privileged, command, args);
    if (step.exitCode !== 0) {
      return { ok: false, failed: step };
    }
  }
  return { ok: true, keptExistingRefclock: written.kept === true };
}

export async function runWslClockSync(runtime, { mode, dryRun, target, windowSeconds }) {
  if (dryRun) {
    runtime.mkdir(path.dirname(target), { recursive: true });
    runtime.writeFile(target, renderChronyDropIn());
    return result('dry-run', 0, { wsl2: null, message: `Dry run: wrote the chrony Hyper-V clock drop-in to ${target}.` });
  }
  const wsl2 = isWsl2Kernel(runtime.osRelease());
  if (!wsl2) {
    return result('not-wsl2', 0, { wsl2, message: 'Not a WSL2 kernel; the host clock is left alone.' });
  }
  const before = await measureClockRate(runtime, { windowSeconds });
  const verdict = classifyClockRate(before, WSL_CLOCK_SYNC.boundPpm);
  const measured = `Clock rate against Windows: ${describe(before)}: ${verdict}.`;
  if (mode === 'measure') {
    const exitCode = { 'within-bound': 0, drifting: 2, unmeasured: 3 }[verdict];
    return result(verdict, exitCode, { wsl2, before, message: measured });
  }
  if (verdict === 'within-bound') {
    return result('within-bound', 0, { wsl2, before, message: measured });
  }
  const preconditions = checkRepairPreconditions(runtime);
  if (preconditions.failed) {
    return result('repair-failed', 2, { wsl2, before, repair: preconditions.failed, message: `${measured} Installing chrony failed (${preconditions.failed.stderr}).` });
  }
  if (!preconditions.ok) {
    return verdict === 'drifting'
      ? result('repair-unavailable', 2, { wsl2, before, message: `${measured} The clock cannot be repaired here: ${preconditions.reason}.` })
      : result('unmeasured', 0, { wsl2, before, message: `${measured} The clock was left alone: ${preconditions.reason}.` });
  }
  const repair = runRepair(runtime);
  if (!repair.ok) {
    return result('repair-failed', 2, { wsl2, before, repair: repair.failed, message: `${measured} ${repair.failed.command} ${repair.failed.args.join(' ')} exited ${repair.failed.exitCode}.` });
  }
  const after = await measureClockRate(runtime, { windowSeconds: WSL_CLOCK_SYNC.verifyWindowSeconds });
  const afterVerdict = classifyClockRate(after, WSL_CLOCK_SYNC.boundPpm);
  const repaired = `${measured} ${repair.keptExistingRefclock ? 'Kept the existing PHC refclock and restarted chrony' : 'Installed chrony with the Hyper-V PTP clock'}; now ${describe(after)}`;
  const status = { 'within-bound': 'repaired', unmeasured: 'repaired-unverified', drifting: 'drifting-after-repair' }[afterVerdict];
  return result(status, status === 'drifting-after-repair' ? 2 : 0, { wsl2, before, after, repair, message: `${repaired}: ${status}.` });
}

async function main() {
  const parsed = parseKeyValueArgs(process.argv.slice(2));
  const unknown = [...[...parsed.flags].filter((flag) => flag !== 'measure' && flag !== 'dry-run'), ...[...parsed.values.keys()].filter((key) => key !== 'target' && key !== 'window-seconds')];
  if (unknown.length > 0) {
    console.error(`Unknown option --${unknown[0]}`);
    process.exitCode = 2;
    return;
  }
  const dryRun = parsed.flags.has('dry-run');
  const target = parsed.values.get('target');
  if (dryRun && !target) {
    console.error('--dry-run requires --target=<path>');
    process.exitCode = 2;
    return;
  }
  const windowText = parsed.values.get('window-seconds') ?? String(WSL_CLOCK_SYNC.preflightWindowSeconds);
  if (!/^[1-9]\d*$/u.test(windowText)) {
    console.error('--window-seconds must be a positive integer');
    process.exitCode = 2;
    return;
  }
  const runtime = createWslClockRuntime({
    osRelease: os.release,
    readFile: (file) => fs.readFileSync(file, 'utf8'),
    readdir: (directory) => (fs.existsSync(directory) ? fs.readdirSync(directory) : []),
    exists: fs.existsSync,
    writeFile: fs.writeFileSync,
    mkdir: fs.mkdirSync,
    rename: fs.renameSync,
    spawn,
    spawnSync,
    hrtime: process.hrtime.bigint,
    sleep: (ms, signal) => delay(ms, undefined, { signal }),
    getuid: process.getuid
  });
  const outcome = await runWslClockSync(runtime, { mode: parsed.flags.has('measure') ? 'measure' : 'apply', dryRun, target, windowSeconds: Number(windowText) });
  console.error(outcome.message);
  console.log(JSON.stringify(outcome));
  process.exitCode = outcome.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`WSL clock check stopped: ${error.message}`);
    process.exitCode = 1;
  });
}
