#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createWriteStream } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServerUpdateService, deployableKinds, verifyStagedArtifact } from '../../mediasoupServer/lib/selfHosted/serverUpdateService.js';
import { measureArtifact, assertArtifactIntegrity, openRegularFile } from '../../shared/selfHostArtifactIntegrity.mjs';
import { compareVersions, requireVersion } from '../../shared/selfHostUpdateContract.mjs';

const installedAppRoot = fileURLToPath(new URL('../../', import.meta.url));
const actions = new Set(['--check', '--stage', '--apply', '--apply-staged']);

function run(command, args, cwd, env) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Upgrade command failed (${result.status ?? result.signal}).`);
}

function windowsPowerShell() {
  return path.win32.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
}

function requireAdministrator(platform) {
  if (platform === 'win32') {
    run(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command',
      'if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 1 }']);
  } else if (process.getuid() !== 0) throw new Error('Run the apply command as root.');
}

function deployment(entry, directory, appRoot, home) {
  const file = path.join(directory, entry.fileName);
  switch (entry.packageKind) {
    case 'windows-installer': return [[file, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART']]];
    case 'linux-deb': return [['/usr/bin/apt-get', ['install', '-y', '--only-upgrade', './' + entry.fileName]]];
    case 'linux-tarball': return [
      ['/usr/bin/tar', ['--no-same-owner', '-xzf', file]],
      [path.join(directory, 'speakeasy-self-host/install.sh'), ['--upgrade', '--restart=yes', '--yes', '--install-root=' + path.dirname(appRoot), '--data-root=' + home]]
    ];
    default: return [];
  }
}

async function handoffWindowsInstaller(scratch, [installer, args]) {
  const script = path.join(scratch, 'apply.ps1');
  const log = scratch + '.log';
  await fs.writeFile(script, `$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\\Modules"
$ParentPid = [int]$env:SPEAKEASY_APPLY_PID
$Log = "$PSScriptRoot.log"
try {
  Add-Content -LiteralPath $Log -Value "Waiting for updater PID $ParentPid to exit."
  Wait-Process -Id $ParentPid -ErrorAction SilentlyContinue
  $process = Start-Process -FilePath $env:SPEAKEASY_APPLY_INSTALLER -ArgumentList $env:SPEAKEASY_APPLY_ARGS -Wait -PassThru
  if ($process.ExitCode -ne 0) { throw "Installer exited with code $($process.ExitCode)." }
  Add-Content -LiteralPath $Log -Value 'Upgrade completed.'
} catch {
  Add-Content -LiteralPath $Log -Value "Upgrade failed. $($_.Exception.Message)"
  exit 1
} finally {
  try { Remove-Item -LiteralPath $PSScriptRoot -Recurse -Force }
  catch {
    Add-Content -LiteralPath $Log -Value "Could not remove $PSScriptRoot. $($_.Exception.Message)"
    exit 1
  }
}
`, { flag: 'wx' });
  await fs.writeFile(log, '', { flag: 'wx' });
  // Windows PowerShell 5.1 needs a console-capable parent to start in a detached process group.
  const command = '""%SPEAKEASY_APPLY_POWERSHELL%" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%SPEAKEASY_APPLY_SCRIPT%""';
  const child = spawn(path.win32.join(process.env.SystemRoot, 'System32/cmd.exe'), ['/d', '/v:off', '/s', '/c', command], {
    cwd: path.dirname(scratch), detached: true, stdio: 'ignore', shell: false, windowsHide: true, windowsVerbatimArguments: true,
    env: { ...process.env, SPEAKEASY_APPLY_POWERSHELL: windowsPowerShell(), SPEAKEASY_APPLY_SCRIPT: script,
      SPEAKEASY_APPLY_PID: String(process.pid), SPEAKEASY_APPLY_INSTALLER: installer, SPEAKEASY_APPLY_ARGS: args.join(' ') }
  });
  try {
    await once(child, 'spawn');
    const deadline = Date.now() + 30_000;
    while (!(await fs.readFile(log, 'utf8')).includes(`Waiting for updater PID ${process.pid} to exit.`)) {
      if (child.exitCode !== null || Date.now() >= deadline) throw new Error('PowerShell did not acknowledge the upgrade handoff.');
      await delay(50);
    }
  } catch (error) {
    await fs.appendFile(log, error.message + '\r\n');
    throw error;
  } finally { child.unref(); }
  return { message: 'Windows upgrade handoff started. Check the status log for the installer result.', log };
}

async function resolveHome(home, appRoot, platform) {
  if (home) {
    if (!path.isAbsolute(home)) throw new Error('The update data directory must be absolute.');
    return home;
  }
  if (platform === 'win32') {
    const script = [
      '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
      "$key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE\\SpeakeasySelfHost\\Services\\SpeakeasySelfHost')",
      "if ($key) { $key.GetValue('DataRoot'); $key.Close() }"
    ].join('; ');
    const saved = execFileSync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 10_000 }).trim();
    return saved || path.join(process.env.ProgramData, 'SpeakeasySelfHost');
  }
  try {
    const record = await fs.readFile(path.resolve(appRoot, '../config/install-record.env'), 'utf8');
    const dataRoot = /^SPEAKEASY_DATA_ROOT=(\/[^\r\n]+)$/mu.exec(record)?.[1];
    if (!dataRoot) throw new Error('Invalid installed data directory.');
    return dataRoot;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return '/var/lib/speakeasy-self-host';
  }
}

export async function runServerUpdate(argv, { appRoot = installedAppRoot, platform = process.platform, verifyWindows } = {}) {
  const action = argv.filter(arg => actions.has(arg));
  if (action.length !== 1 || argv.some(arg => !actions.has(arg) && arg !== '--dry-run' && !arg.startsWith('--version=') && !arg.startsWith('--home='))) {
    throw new Error('Specify one of --check, --stage, --apply or --apply-staged, optionally with --version, --home and --dry-run.');
  }
  const [mode] = action;
  const dryRun = argv.includes('--dry-run');
  const versionArg = argv.find(arg => arg.startsWith('--version='));
  let version = versionArg && requireVersion(versionArg.slice(10));
  const home = await resolveHome(argv.find(arg => arg.startsWith('--home='))?.slice(7) ?? process.env.SPEAKEASY_HOME, appRoot, platform);
  if (process.platform === 'linux' && process.getuid() === 0 && ['--stage', '--check'].includes(mode) && !dryRun) {
    const owner = await fs.stat(home).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
    if (owner && owner.uid !== 0) {
      process.setgroups([]);
      process.setgid(owner.gid);
      process.setuid(owner.uid);
    }
  }
  const service = createServerUpdateService({ appRoot, home, verifyWindows, persistChecks: !dryRun && ['--stage', '--check'].includes(mode) });
  let scratch;
  let lock;
  try {
    if (mode === '--check') return await service.checkNow();
    if (mode === '--stage' && !dryRun) return await service.stage(version);
    if (mode === '--apply-staged' && !version) {
      const entries = await fs.readdir(path.join(home, 'updates'), { withFileTypes: true });
      const versions = entries.filter(entry => entry.isDirectory() && /^[0-9]/u.test(entry.name)).map(entry => requireVersion(entry.name));
      version = versions.sort(compareVersions).at(-1);
      if (!version) throw new Error('No release is staged for this installation.');
    }
    if (platform === 'win32' && !dryRun) requireAdministrator(platform);
    const privateRoot = !dryRun && process.platform === 'win32' ? process.env.ProgramFiles : os.tmpdir();
    scratch = await fs.mkdtemp(path.join(privateRoot, 'speakeasy-apply-'));
    let release;
    if (mode === '--apply-staged') {
      release = await service.staged(version);
      const { entry, directory } = release;
      const copy = path.join(scratch, entry.fileName);
      const source = await openRegularFile(path.join(directory, entry.fileName));
      try {
        const measured = await measureArtifact(source.createReadStream(), createWriteStream(copy, { flags: 'wx', mode: 0o600 }), entry.bytes);
        assertArtifactIntegrity(measured, entry);
      } finally { await source.close(); }
      await verifyStagedArtifact(copy, entry, verifyWindows);
    } else {
      release = await service.downloadLatest(scratch, version);
      version = release.version;
    }
    const { entry, command } = release;
    const plan = deployment(entry, scratch, path.resolve(appRoot), home);
    if (deployableKinds.has(entry.packageKind)) {
      if ((entry.packageKind === 'windows-installer' ? 'win32' : 'linux') !== platform) throw new Error('The installed package targets a different operating system.');
      if (!dryRun) {
        if (platform === 'linux') {
          requireAdministrator(platform);
          lock = await fs.open(path.dirname(path.resolve(appRoot)), 'r');
          const attempt = spawnSync('/usr/bin/flock', ['--nonblock', '3'], { stdio: ['ignore', 'ignore', 'inherit', lock.fd] });
          if (attempt.error) throw attempt.error;
          if (attempt.status !== 0) throw new Error('Another server upgrade is running.');
        }
        await service.confirmUpgrade(release.document, entry.packageKind);
        if (platform === 'win32') {
          const handoff = await handoffWindowsInstaller(scratch, plan[0]);
          scratch = undefined;
          return { verified: true, version, packageKind: entry.packageKind, ...handoff };
        }
        const env = entry.packageKind === 'linux-deb' ? { ...process.env, DEBIAN_FRONTEND: 'noninteractive' } : process.env;
        for (const [executable, args] of plan) run(executable, args, scratch, env);
      }
    }
    return { verified: true, dryRun, version, packageKind: entry.packageKind, command, plan };
  } finally {
    await lock?.close();
    await service.close();
    if (scratch) await fs.rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runServerUpdate(process.argv.slice(2)).then(result => {
    console.log(JSON.stringify(result, null, 2));
    if (result.status && !['up-to-date', 'update-available'].includes(result.status)) process.exitCode = 1;
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
