import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const SWEEP_CONTRACT_ID = 'self-host/worker-orphan-sweep';
const SWEEP_SCHEMA_VERSION = 1;
const SWEEP_TIMEOUT_MS = 20000;
const VALID_STAGES = new Set(['launcher-preflight', 'server-startup']);

function normalizeComparablePath(value) {
  return String(value ?? '').replace(/[\\/]+$/u, '').toLowerCase();
}

function parseWindowsCommandLine(commandLine) {
  const tokens = [];
  const pattern = /"([^"]*)"|([^\s"]+)/gu;
  for (const match of String(commandLine ?? '').matchAll(pattern)) {
    tokens.push(match[1] !== undefined ? match[1] : match[2]);
  }
  return tokens;
}

function classifyRow(row, binaries) {
  const executablePath = normalizeComparablePath(row.executablePath);
  if (executablePath === normalizeComparablePath(binaries.workerBinPath)
      || executablePath === normalizeComparablePath(binaries.workerBinPathExe)) {
    return 'worker';
  }
  const executableBasename = path.win32.basename(String(row.executablePath ?? '').replaceAll('/', '\\')).toLowerCase();
  if (executableBasename !== 'node.exe') {
    return null;
  }
  const tokens = parseWindowsCommandLine(row.commandLine).map(normalizeComparablePath);
  if (tokens.includes(normalizeComparablePath(binaries.serverEntryPath))) {
    return 'server';
  }
  if (tokens.includes(normalizeComparablePath(binaries.launcherEntryPath))) {
    return 'launcher';
  }
  return null;
}

function defaultRunPowerShellJson(script, options = {}) {
  const output = execFileSync('powershell.exe', [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    script
  ], {
    encoding: 'utf8',
    timeout: Math.min(15000, options.timeoutMs ?? 15000),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return JSON.parse(String(output).trim());
}

function buildCensusScript() {
  return `
$rows = @(Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object {
  [pscustomobject]@{
    pid = [int]$_.ProcessId
    parentPid = [int]$_.ParentProcessId
    creationTime = if ($null -eq $_.CreationDate) { '' } else { $_.CreationDate.ToUniversalTime().ToString('o') }
    executablePath = [string]$_.ExecutablePath
    commandLine = [string]$_.CommandLine
  }
})
ConvertTo-Json -InputObject $rows -Compress -Depth 4
`;
}

function toPowerShellString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function buildKillScript(target) {
  const executablePath = toPowerShellString(target.executablePath);
  const creationTime = toPowerShellString(target.creationTime);
  return `
$pidValue = ${target.pid}
$parentPidValue = ${target.parentPid}
$executablePathValue = ${executablePath}
$creationTimeValue = ${creationTime}
$current = Get-CimInstance Win32_Process -Filter "ProcessId = $pidValue" -ErrorAction SilentlyContinue
if ($null -eq $current) {
  [pscustomobject]@{ method = 'already-exited'; confirmed = $true } | ConvertTo-Json -Compress
  exit 0
}
$currentCreationTime = if ($null -eq $current.CreationDate) { '' } else { $current.CreationDate.ToUniversalTime().ToString('o') }
if ([int]$current.ParentProcessId -ne $parentPidValue -or [string]$current.ExecutablePath -cne $executablePathValue -or $currentCreationTime -cne $creationTimeValue) {
  [pscustomobject]@{ method = 'identity-changed'; confirmed = $false } | ConvertTo-Json -Compress
  exit 0
}
Stop-Process -Id $pidValue -Force -ErrorAction Stop
$remaining = Get-CimInstance Win32_Process -Filter "ProcessId = $pidValue" -ErrorAction SilentlyContinue
[pscustomobject]@{ method = 'stop-process-force'; confirmed = ($null -eq $remaining) } | ConvertTo-Json -Compress
`;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function emitRecord(logger, record) {
  try {
    logger.log(`[self-host-worker-orphan-sweep] ${JSON.stringify(record)}`);
  } catch {
    return false;
  }
  return true;
}

export function resolveSelfHostRuntimeBinaries(env = process.env) {
  const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
  const installRoot = path.join(moduleDirectory, '..', '..', '..');
  let workerBinPath = env.MEDIASOUP_WORKER_BIN;
  if (typeof workerBinPath !== 'string' || workerBinPath.length === 0) {
    const resolvedMediasoupEntry = require.resolve('mediasoup');
    const mediasoupPackageRoot = path.join(path.dirname(resolvedMediasoupEntry), '..', '..');
    workerBinPath = path.join(mediasoupPackageRoot, 'worker', 'out', 'Release', 'mediasoup-worker');
  }
  const workerBinPathExe = workerBinPath.toLowerCase().endsWith('.exe') ? workerBinPath : `${workerBinPath}.exe`;
  return {
    workerBinPath,
    workerBinPathExe,
    serverEntryPath: path.join(moduleDirectory, '..', '..', 'server.js'),
    launcherEntryPath: path.join(installRoot, 'scripts', 'self-host', 'run-self-host-server.mjs'),
    installRoot
  };
}

export function selectOrphanTargets(censusRows, { binaries, selfPid, selfAncestorPids, capturedAtMs }) {
  const fullRowsByPid = new Map(censusRows.map((row) => [row.pid, row]));
  const classifiedRows = censusRows.flatMap((row) => {
    const role = classifyRow(row, binaries);
    return role ? [{ ...row, role }] : [];
  });
  const rootPids = new Set();
  for (const row of classifiedRows) {
    const parent = fullRowsByPid.get(row.parentPid);
    if (!parent || Date.parse(parent.creationTime) > Date.parse(row.creationTime)) {
      rootPids.add(row.pid);
    }
  }
  const selectedPids = new Set(rootPids);
  const pendingPids = [...rootPids];
  while (pendingPids.length > 0) {
    const parentPid = pendingPids.shift();
    for (const row of classifiedRows) {
      if (row.parentPid === parentPid && !selectedPids.has(row.pid)) {
        selectedPids.add(row.pid);
        pendingPids.push(row.pid);
      }
    }
  }
  const excludedPids = new Set(selfAncestorPids);
  excludedPids.add(selfPid);
  return classifiedRows
    .filter((row) => selectedPids.has(row.pid))
    .filter((row) => !excludedPids.has(row.pid))
    .filter((row) => Date.parse(row.creationTime) < capturedAtMs)
    .map((row) => ({
      pid: row.pid,
      parentPid: row.parentPid,
      creationTime: row.creationTime,
      executablePath: row.executablePath,
      role: row.role,
      reason: rootPids.has(row.pid) ? 'orphan-root' : 'orphan-descendant'
    }));
}

export async function sweepOrphanedSelfHostWorkers({
  stage,
  env = process.env,
  platform = process.platform,
  runPowerShellJson = defaultRunPowerShellJson,
  logger = console
}) {
  if (platform !== 'win32') {
    return { ran: false, skipped: true, reason: 'non-windows-platform' };
  }
  if (!VALID_STAGES.has(stage)) {
    const invalidRecord = {
      ran: false,
      skipped: true,
      reason: 'invalid-stage',
      degraded: { reason: 'invalid-stage', error: `Invalid orphan sweep stage: ${String(stage)}` }
    };
    emitRecord(logger, invalidRecord);
    return invalidRecord;
  }
  const startedAt = new Date().toISOString();
  const startedAtMs = Date.now();
  let binaries;
  try {
    binaries = resolveSelfHostRuntimeBinaries(env);
  } catch (error) {
    const record = {
      contractId: SWEEP_CONTRACT_ID,
      schemaVersion: SWEEP_SCHEMA_VERSION,
      stage,
      ran: true,
      skipped: false,
      installRoot: null,
      workerBinPath: null,
      startedAt,
      completedAt: new Date().toISOString(),
      scanned: 0,
      orphans: [],
      reaped: [],
      failed: [],
      degraded: { reason: 'binary-resolution-failed', error: errorMessage(error) }
    };
    emitRecord(logger, record);
    return record;
  }
  const record = {
    contractId: SWEEP_CONTRACT_ID,
    schemaVersion: SWEEP_SCHEMA_VERSION,
    stage,
    ran: true,
    skipped: false,
    installRoot: binaries.installRoot,
    workerBinPath: binaries.workerBinPath,
    startedAt,
    completedAt: startedAt,
    scanned: 0,
    orphans: [],
    reaped: [],
    failed: [],
    degraded: null
  };
  try {
    const capturedAtMs = Date.now();
    const censusPayload = await runPowerShellJson(buildCensusScript(), {
      phase: 'census',
      timeoutMs: Math.min(15000, SWEEP_TIMEOUT_MS - (Date.now() - startedAtMs))
    });
    const censusRows = Array.isArray(censusPayload) ? censusPayload : [censusPayload];
    record.scanned = censusRows.length;
    if (Date.now() - startedAtMs >= SWEEP_TIMEOUT_MS) {
      record.degraded = { reason: 'sweep-timeout', error: 'Orphan sweep exceeded 20000 ms after census' };
    } else {
      const censusByPid = new Map(censusRows.map((row) => [row.pid, row]));
      const selfAncestorPids = new Set();
      let currentPid = process.pid;
      for (let hop = 0; hop < 64; hop += 1) {
        const current = censusByPid.get(currentPid);
        if (!current || !Number.isSafeInteger(current.parentPid) || current.parentPid <= 0 || selfAncestorPids.has(current.parentPid)) {
          break;
        }
        selfAncestorPids.add(current.parentPid);
        currentPid = current.parentPid;
      }
      record.orphans = selectOrphanTargets(censusRows, {
        binaries,
        selfPid: process.pid,
        selfAncestorPids,
        capturedAtMs
      });
      const roleOrder = new Map([['worker', 0], ['server', 1], ['launcher', 2]]);
      const orderedTargets = [...record.orphans].sort((left, right) => roleOrder.get(left.role) - roleOrder.get(right.role));
      for (const target of orderedTargets) {
        if (Date.now() - startedAtMs >= SWEEP_TIMEOUT_MS) {
          record.degraded = { reason: 'sweep-timeout', error: 'Orphan sweep exceeded 20000 ms during reap' };
          break;
        }
        const outcome = await runPowerShellJson(buildKillScript(target), {
          phase: 'kill',
          target,
          timeoutMs: Math.min(15000, SWEEP_TIMEOUT_MS - (Date.now() - startedAtMs))
        });
        const reaped = {
          pid: target.pid,
          creationTime: target.creationTime,
          role: target.role,
          method: outcome.method,
          confirmed: outcome.confirmed === true
        };
        record.reaped.push(reaped);
        if (!reaped.confirmed) {
          record.failed.push(reaped);
        }
      }
    }
  } catch (error) {
    const timedOut = Date.now() - startedAtMs >= SWEEP_TIMEOUT_MS;
    record.degraded = {
      reason: timedOut ? 'sweep-timeout' : (record.scanned === 0 ? 'census-failed' : 'reap-failed'),
      error: errorMessage(error)
    };
  }
  record.completedAt = new Date().toISOString();
  if (record.degraded || record.orphans.length > 0 || record.failed.length > 0) {
    emitRecord(logger, record);
  }
  return record;
}
