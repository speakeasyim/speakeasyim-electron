#!/usr/bin/env node
import { packageUpdateProfile, writePackageUpdateProfile } from './package-update-profile.mjs';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SELF_HOST_CONTRACT, ensureDir, parseKeyValueArgs } from './self-host-contract.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'dist', 'self-host-snap');
const PACKAGE_NAME = 'speakeasy-self-host';
const SNAP_CERT_RENEW_TIMER = '03:17,15:17';
const SNAP_VALUE_ARGS = new Set([
  'out-dir',
  'version',
  'confinement',
  'project-parent-dir',
  'linux-out-dir',
  'report-dir',
  'linux-package-root',
  'node-root'
]);
const SNAP_FLAG_ARGS = new Set(['dry-run', 'skip-build']);

function runCapture(command, args, options = {}) {
  try {
    const stdout = childProcess.execFileSync(command, args, {
      cwd: options.cwd ?? REPO_ROOT,
      env: options.env ?? process.env,
      stdio: 'pipe',
      encoding: 'utf8',
      maxBuffer: options.maxBuffer ?? 1024 * 1024 * 128
    });
    return {
      command,
      args,
      cwd: options.cwd ?? REPO_ROOT,
      exitCode: 0,
      stdout,
      stderr: ''
    };
  } catch (error) {
    return {
      command,
      args,
      cwd: options.cwd ?? REPO_ROOT,
      exitCode: error.status ?? 1,
      stdout: String(error.stdout || ''),
      stderr: String(error.stderr || error.message || error)
    };
  }
}

function run(command, args, options = {}) {
  childProcess.execFileSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ?? process.env,
    stdio: options.stdio ?? 'inherit'
  });
}

function isSnapcraftDestructiveModeConflict(result) {
  const output = `${result.stderr || ''}\n${result.stdout || ''}`;
  return result.command === 'snapcraft' &&
    result.args.includes('pack') &&
    (
      output.includes('unrecognized arguments: --platform') ||
      (output.includes('destructive-mode') && output.includes('platform'))
    );
}

async function copyFileInto(src, dest) {
  await ensureDir(path.dirname(dest));
  await fs.copyFile(src, dest);
}

async function copyTreeNative(src, dest) {
  await ensureDir(dest);
  run('cp', ['-a', `${src}/.`, dest]);
}

function listTreeNative(root) {
  const result = runCapture('find', [root, '-printf', '%y %P\\n'], {
    maxBuffer: 1024 * 1024 * 256
  });
  if (result.exitCode !== 0) {
    throw new Error(`BLOCKER: snap payload listing failed. ${result.stderr || result.stdout}`);
  }
  return result.stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .sort();
}

function chmodDirectoriesNative(root, mode) {
  run('find', [root, '-type', 'd', '-exec', 'chmod', mode.toString(8), '{}', '+']);
}

async function sha256File(filePath) {
  const buffer = await fs.readFile(filePath);
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function snapcraftYaml({ version, confinement }) {
  return `name: speakeasy-self-host
base: core22
version: '${version}'
summary: Speakeasy self-host server
license: Proprietary
description: |
  Server-only Speakeasy self-host package for local Linux installations.
  Persistent setup state is owned by SNAP_COMMON.
grade: devel
confinement: ${confinement}
platforms:
  amd64:

apps:
  setup:
    command: bin/speakeasy-self-host-setup
    plugs:
      - network
      - network-bind
  daemon:
    command: bin/speakeasy-self-host-daemon
    daemon: simple
    install-mode: disable
    restart-condition: on-failure
    restart-delay: 5s
    plugs:
      - network
      - network-bind
  cert-renew:
    command: bin/speakeasy-self-host-cert-renew
    daemon: oneshot
    install-mode: disable
    timer: ${SNAP_CERT_RENEW_TIMER}
    plugs:
      - network
      - network-bind

parts:
  speakeasy-self-host:
    plugin: dump
    source: payload
    stage-packages:
      - certbot
`;
}

function requireConfinement(value) {
  if (value !== 'strict' && value !== 'classic') {
    throw new Error('--confinement must be strict or classic');
  }
  return value;
}

export async function createSnapProjectDirectory(projectParentDir) {
  const stat = await fs.stat(projectParentDir).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (!stat?.isDirectory()) {
    throw new Error(`Snap project parent must be an existing directory: ${projectParentDir}`);
  }
  return fs.mkdtemp(path.join(projectParentDir, `${PACKAGE_NAME}-snapcraft-`));
}

async function findBuiltSnap(projectRoot) {
  const entries = await fs.readdir(projectRoot);
  const snaps = entries
    .filter((entry) => entry.endsWith('.snap'))
    .sort();
  return snaps.length === 0 ? null : path.join(projectRoot, snaps.at(-1));
}

async function readRootPackageVersion() {
  const packageJson = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const version = typeof packageJson.version === 'string' ? packageJson.version.trim() : '';
  if (!version) {
    throw new Error('package.json version is required for self-host Snap builds.');
  }
  return version;
}

async function main() {
  const argv = process.argv.slice(2);
  const parsed = parseKeyValueArgs(argv);
  const seen = new Set();
  for (const arg of argv) {
    const body = arg.slice(2);
    const separator = body.indexOf('=');
    const name = separator === -1 ? body : body.slice(0, separator);
    const isValue = separator !== -1;
    if (seen.has(name)) {
      throw new Error(`Duplicate argument: --${name}`);
    }
    seen.add(name);
    if (isValue && (!SNAP_VALUE_ARGS.has(name) || body.slice(separator + 1) === '')) {
      throw new Error(`Unsupported or empty Snap value argument: --${name}`);
    }
    if (!isValue && !SNAP_FLAG_ARGS.has(name)) {
      throw new Error(`Unsupported Snap flag: --${name}`);
    }
  }
  const dryRun = parsed.flags.has('dry-run');
  const skipBuild = dryRun || parsed.flags.has('skip-build');
  const outDir = path.resolve(parsed.values.get('out-dir') ?? DEFAULT_OUT_DIR);
  const packageVersion = parsed.values.get('version') ?? await readRootPackageVersion();
  const confinement = requireConfinement(parsed.values.get('confinement') ?? 'strict');
  const linuxOutDir = path.resolve(parsed.values.get('linux-out-dir') ?? path.join(outDir, 'linux-payload'));
  const reportDir = path.resolve(parsed.values.get('report-dir') ?? path.join(
    outDir, 'build-info'
  ));
  const commands = [];

  await ensureDir(outDir);
  const projectParentDir = path.resolve(parsed.values.get('project-parent-dir') ?? outDir);
  const projectRoot = await createSnapProjectDirectory(projectParentDir);

  let packageRoot = parsed.values.get('linux-package-root')
    ? path.resolve(parsed.values.get('linux-package-root'))
    : null;
  let linuxBuildResult = null;
  if (packageRoot === null) {
    const linuxBuildArgs = [
      path.join(REPO_ROOT, 'scripts', 'self-host', 'build-linux-package.mjs'),
      `--out-dir=${linuxOutDir}`,
      `--version=${packageVersion}`,
      `--report-dir=${path.join(reportDir, 'linux-payload')}`,
      '--skip-docker'
    ];
    if (dryRun) {
      linuxBuildArgs.push('--dry-run');
    } else {
      const nodeRoot = parsed.values.get('node-root');
      if (!nodeRoot) {
        throw new Error(`BLOCKER: --node-root=/path/to/node-v${SELF_HOST_CONTRACT.nodeVersion}-linux-x64 is required for final Snap staging.`);
      }
      linuxBuildArgs.push(`--node-root=${nodeRoot}`);
    }
    linuxBuildResult = runCapture(process.execPath, linuxBuildArgs, {
      maxBuffer: 1024 * 1024 * 256
    });
    commands.push(linuxBuildResult);
    if (linuxBuildResult.exitCode !== 0) {
      throw new Error(`BLOCKER: Linux payload staging failed for Snap. ${linuxBuildResult.stderr || linuxBuildResult.stdout}`);
    }
    packageRoot = path.join(linuxOutDir, `${PACKAGE_NAME}-package`);
  }

  const sourcePayloadRoot = path.join(packageRoot, SELF_HOST_CONTRACT.installRoot.slice(1));
  const snapPayloadRoot = path.join(projectRoot, 'payload');
  const snapInstallRoot = path.join(snapPayloadRoot, 'opt', PACKAGE_NAME);
  await copyTreeNative(sourcePayloadRoot, snapInstallRoot);
  writePackageUpdateProfile(path.join(snapInstallRoot, 'app'), packageUpdateProfile('linux-snap', packageVersion));
  await copyFileInto(
    path.join(REPO_ROOT, 'installer', 'self-host', 'snap', 'speakeasy-self-host-setup.sh'),
    path.join(snapPayloadRoot, 'bin', 'speakeasy-self-host-setup')
  );
  await copyFileInto(
    path.join(REPO_ROOT, 'installer', 'self-host', 'snap', 'speakeasy-self-host-daemon.sh'),
    path.join(snapPayloadRoot, 'bin', 'speakeasy-self-host-daemon')
  );
  await copyFileInto(
    path.join(REPO_ROOT, 'installer', 'self-host', 'snap', 'speakeasy-self-host-cert-renew.sh'),
    path.join(snapPayloadRoot, 'bin', 'speakeasy-self-host-cert-renew')
  );
  await fs.chmod(path.join(snapPayloadRoot, 'bin', 'speakeasy-self-host-setup'), 0o755);
  await fs.chmod(path.join(snapPayloadRoot, 'bin', 'speakeasy-self-host-daemon'), 0o755);
  await fs.chmod(path.join(snapPayloadRoot, 'bin', 'speakeasy-self-host-cert-renew'), 0o755);
  chmodDirectoriesNative(snapPayloadRoot, 0o755);

  const snapDir = path.join(projectRoot, 'snap');
  await ensureDir(snapDir);
  const snapcraftYamlPath = path.join(snapDir, 'snapcraft.yaml');
  const yaml = snapcraftYaml({ version: packageVersion, confinement });
  await fs.writeFile(snapcraftYamlPath, yaml, { mode: 0o640 });

  let snapcraftVersion = null;
  let snapcraftBuildResult = null;
  let snapArtifact = null;
  if (!skipBuild) {
    snapcraftVersion = runCapture('snapcraft', ['--version']);
    commands.push(snapcraftVersion);
    if (snapcraftVersion.exitCode !== 0) {
      throw new Error(`BLOCKER: snapcraft is required to build the Snap. ${snapcraftVersion.stderr || snapcraftVersion.stdout}`);
    }
    const packArgs = ['pack', '--destructive-mode', '--platform=amd64'];
    snapcraftBuildResult = runCapture('snapcraft', packArgs, {
      cwd: projectRoot,
      maxBuffer: 1024 * 1024 * 256
    });
    commands.push(snapcraftBuildResult);
    if (snapcraftBuildResult.exitCode !== 0 && isSnapcraftDestructiveModeConflict(snapcraftBuildResult)) {
      const retryResult = runCapture('snapcraft', ['pack', '--destructive-mode'], {
        cwd: projectRoot,
        maxBuffer: 1024 * 1024 * 256
      });
      commands.push({
        ...retryResult,
        retryOf: 'snapcraft-destructive-mode-platform-conflict'
      });
      snapcraftBuildResult = retryResult;
    }
    if (snapcraftBuildResult.exitCode !== 0) {
      throw new Error(`BLOCKER: snapcraft build failed. ${snapcraftBuildResult.stderr || snapcraftBuildResult.stdout}`);
    }
    const builtSnap = await findBuiltSnap(projectRoot);
    if (!builtSnap) {
      throw new Error('BLOCKER: snapcraft completed without producing a .snap artifact.');
    }
    const finalSnapPath = path.join(outDir, path.basename(builtSnap));
    await fs.copyFile(builtSnap, finalSnapPath);
    snapArtifact = {
      kind: 'linux-snap',
      path: finalSnapPath,
      fileName: path.basename(finalSnapPath),
      bytes: (await fs.stat(finalSnapPath)).size,
      sha256: await sha256File(finalSnapPath)
    };
  }

  await ensureDir(reportDir);
  const payloadContents = listTreeNative(snapPayloadRoot);
  await fs.writeFile(path.join(reportDir, 'snapcraft.yaml'), yaml);
  await fs.writeFile(path.join(reportDir, 'payload-contents.txt'), `${payloadContents.join('\n')}\n`);

  const manifest = {
    ok: skipBuild || snapcraftBuildResult?.exitCode === 0,
    dryRun,
    skippedSnapcraftBuild: skipBuild,
    packageName: PACKAGE_NAME,
    packageVersion,
    architecture: 'amd64',
    confinement,
    projectRoot,
    snapcraftYamlPath,
    dataRoot: '$SNAP_COMMON',
    stateFiles: SELF_HOST_CONTRACT.stateFiles,
    apps: {
      setup: `${PACKAGE_NAME}.setup`,
      daemon: `${PACKAGE_NAME}.daemon`,
      daemonInstallMode: 'disable',
      certRenew: `${PACKAGE_NAME}.cert-renew`,
      certRenewInstallMode: 'disable',
      certRenewTimer: SNAP_CERT_RENEW_TIMER
    },
    node: {
      requiredVersion: SELF_HOST_CONTRACT.nodeVersion,
      source: parsed.values.get('node-root') || null
    },
    linuxPayload: {
      packageRoot,
      reusedPackageRoot: parsed.values.has('linux-package-root'),
      buildCommandExitCode: linuxBuildResult?.exitCode ?? null
    },
    snapcraft: {
      version: snapcraftVersion?.stdout?.trim() || null,
      buildExitCode: snapcraftBuildResult?.exitCode ?? null
    },
    artifact: snapArtifact,
    reportDir
  };
  await fs.writeFile(path.join(reportDir, 'snap-package-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  console.log(JSON.stringify(manifest, null, 2));
}

if (path.resolve(process.argv[1] || '') === __filename) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
