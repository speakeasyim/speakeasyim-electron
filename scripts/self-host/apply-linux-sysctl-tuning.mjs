#!/usr/bin/env node
import childProcess from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  SELF_HOST_CONTRACT,
  parseKeyValueArgs,
  partitionSysctlTuningValues,
  renderSysctlTuning
} from './self-host-contract.mjs';

function runCapture(command, args) {
  const result = childProcess.spawnSync(command, args, {
    encoding: 'utf8',
    stdio: 'pipe'
  });
  return {
    command,
    args,
    exitCode: result.status ?? (result.error ? 1 : 0),
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || result.error?.message || '')
  };
}

function isPermissionError(error) {
  return error?.code === 'EACCES' || error?.code === 'EPERM';
}

function isRoot() {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

async function writeDirect(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o755 });
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  await fs.writeFile(tmpPath, content, { mode: 0o644 });
  await fs.rename(tmpPath, filePath);
  await fs.chmod(filePath, 0o644);
}

async function writeWithSudo(filePath, content) {
  const tmpPath = path.join(os.tmpdir(), `speakeasy-webrtc-sysctl-${process.pid}-${Date.now()}.conf`);
  await fs.writeFile(tmpPath, content, { mode: 0o644 });
  try {
    const result = runCapture('sudo', [
      '--non-interactive',
      'install',
      '-m',
      '0644',
      '-D',
      tmpPath,
      filePath
    ]);
    if (result.exitCode !== 0) {
      throw new Error(`sudo install failed while writing ${filePath}: ${result.stderr || result.stdout}`);
    }
    return result;
  } finally {
    await fs.rm(tmpPath, { force: true });
  }
}

async function writeTuningFile(filePath, content, { dryRun }) {
  if (dryRun || isRoot()) {
    await writeDirect(filePath, content);
    return {
      method: dryRun ? 'direct-dry-run' : 'direct-root',
      command: null
    };
  }

  try {
    await writeDirect(filePath, content);
    return {
      method: 'direct-user',
      command: null
    };
  } catch (error) {
    if (!isPermissionError(error)) {
      throw error;
    }
    return {
      method: 'sudo-install',
      command: await writeWithSudo(filePath, content)
    };
  }
}

function applyTuning(filePath) {
  const command = isRoot() ? 'sysctl' : 'sudo';
  const args = isRoot()
    ? ['-p', filePath]
    : ['--non-interactive', 'sysctl', '-p', filePath];
  const result = runCapture(command, args);
  if (result.exitCode !== 0) {
    throw new Error(`sysctl apply failed for ${filePath}: ${result.stderr || result.stdout}`);
  }
  return result;
}

async function main() {
  const parsed = parseKeyValueArgs(process.argv.slice(2));
  const dryRun = parsed.flags.has('dry-run');
  const noApply = parsed.flags.has('no-apply');
  const target = path.resolve(parsed.values.get('target') || SELF_HOST_CONTRACT.sysctlTuning.filePath);
  const { applicable, skipped } = await partitionSysctlTuningValues(SELF_HOST_CONTRACT.sysctlTuning.values, '/proc/sys');
  const content = renderSysctlTuning(applicable);

  const write = await writeTuningFile(target, content, { dryRun });
  const apply = dryRun || noApply ? null : applyTuning(target);
  const result = {
    ok: true,
    dryRun,
    target,
    applied: Boolean(apply),
    values: applicable,
    skipped,
    write,
    apply
  };
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
