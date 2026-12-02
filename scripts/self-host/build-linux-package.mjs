#!/usr/bin/env node
import { packageUpdateProfile, writePackageUpdateProfile } from './package-update-profile.mjs';
import childProcess from 'node:child_process';
import { measureFile } from '../../shared/selfHostArtifactIntegrity.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SELF_HOST_CONTRACT, ensureDir, parseKeyValueArgs } from './self-host-contract.mjs';
import { WSL_CLOCK_SYNC } from './wsl-clock-sync.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);
const { auditNativeArtifactPlatform } = require('../release/audit-native-artifact-platform.js');
const {
  SELF_HOST_ARCHITECTURE,
  SELF_HOST_PACKAGE_NAME,
  SELF_HOST_RELEASE_MANIFEST_FILE,
  SELF_HOST_RELEASE_MANIFEST_SCHEMA,
  SELF_HOST_SHA256SUMS_FILE,
  createSelfHostLinuxArtifactNames
} = require('../release/self-host-linux-artifact-contract.js');
const REPO_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'dist', 'self-host-linux');
const PACKAGE_NAME = SELF_HOST_PACKAGE_NAME;
const SNAP_CONFINEMENT = 'strict';

function run(command, args, options = {}) {
  return childProcess.execFileSync(command, args, {
    cwd: REPO_ROOT,
    stdio: options.stdio ?? 'pipe',
    encoding: options.encoding ?? 'utf8'
  });
}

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

async function copyFileInto(src, dest) {
  await ensureDir(path.dirname(dest));
  await fs.copyFile(src, dest);
}

async function copyTree(src, dest, { exclude = () => false } = {}) {
  const entries = await fs.readdir(src, { withFileTypes: true });
  await ensureDir(dest);
  for (const entry of entries) {
    const sourcePath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    const relPath = path.relative(REPO_ROOT, sourcePath);
    if (exclude(relPath, entry)) {
      continue;
    }
    if (entry.isDirectory()) {
      await copyTree(sourcePath, destPath, { exclude });
    } else if (entry.isFile()) {
      await copyFileInto(sourcePath, destPath);
    } else if (entry.isSymbolicLink()) {
      await ensureDir(path.dirname(destPath));
      await fs.symlink(await fs.readlink(sourcePath), destPath);
    }
  }
}

async function listTree(root) {
  const entries = [];
  async function walk(current) {
    const dirEntries = await fs.readdir(current, { withFileTypes: true });
    dirEntries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of dirEntries) {
      const fullPath = path.join(current, entry.name);
      const relativePath = path.relative(root, fullPath);
      entries.push(`${entry.isDirectory() ? 'd' : entry.isSymbolicLink() ? 'l' : '-'} ${relativePath}`);
      if (entry.isDirectory()) {
        await walk(fullPath);
      }
    }
  }
  await walk(root);
  return entries;
}

async function chmodDirectories(root, mode) {
  const entries = await fs.readdir(root, { withFileTypes: true });
  await fs.chmod(root, mode);
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await chmodDirectories(path.join(root, entry.name), mode);
    }
  }
}

async function describeArtifact(filePath, kind) {
  const { bytes, sha256 } = await measureFile(filePath);
  return {
    kind,
    path: filePath,
    fileName: path.basename(filePath),
    bytes,
    sha256
  };
}

async function writeNativeBinaryAudit(reportDir, fileName, auditResult) {
  await ensureDir(reportDir);
  await fs.writeFile(path.join(reportDir, fileName), `${JSON.stringify(auditResult, null, 2)}\n`);
}

async function auditDockerImageNativeBinaries({ dockerImage, reportDir, buildCommands }) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'speakeasy-docker-native-audit-'));
  let containerId = null;
  try {
    const createResult = runCapture('docker', ['create', dockerImage]);
    buildCommands.push(createResult);
    if (createResult.exitCode !== 0) {
      throw new Error(`BLOCKER: docker image native audit failed to create a container. ${createResult.stderr || createResult.stdout}`);
    }

    containerId = createResult.stdout.trim();
    const copiedAppRoot = path.join(tempRoot, 'app');
    const copyResult = runCapture('docker', ['cp', `${containerId}:/app`, copiedAppRoot]);
    buildCommands.push(copyResult);
    if (copyResult.exitCode !== 0) {
      throw new Error(`BLOCKER: docker image native audit failed to copy /app. ${copyResult.stderr || copyResult.stdout}`);
    }

    const auditResult = auditNativeArtifactPlatform({
      platformKey: 'linux-x64',
      roots: [copiedAppRoot],
      requireNative: true
    });
    await writeNativeBinaryAudit(reportDir, 'docker-native-binary-audit.json', auditResult);
    return auditResult;
  } finally {
    if (containerId) {
      const removeResult = runCapture('docker', ['rm', containerId]);
      buildCommands.push(removeResult);
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

async function readJsonFile(filePath) {
  return JSON.parse(await fs.readFile(filePath, 'utf8'));
}

async function readRootPackageVersion() {
  const packageJson = await readJsonFile(path.join(REPO_ROOT, 'package.json'));
  const version = packageJson.version;
  if (typeof version !== 'string' || version === '') {
    throw new Error('package.json version is required for self-host package builds.');
  }
  return version;
}

function shouldExcludeServerPath(relPath, entry) {
  const baseName = path.basename(relPath);
  if (entry.name === 'node_modules') {
    return true;
  }
  if (entry.isDirectory() && ['coverage', 'data', 'certs', 'logs'].includes(entry.name)) {
    return true;
  }
  if (
    baseName === 'first-admin.txt' ||
    baseName === '.env' ||
    baseName.startsWith('.env ') ||
    baseName.startsWith('.env.') ||
    baseName.endsWith('.env') ||
    /\.(?:db|sqlite|sqlite3|log|pem)$/u.test(baseName)
  ) {
    return true;
  }
  if (relPath.includes('/build/')) {
    return true;
  }
  return false;
}

export async function stageSelfHostServerSource(sourceRoot, destinationRoot) {
  await copyTree(sourceRoot, destinationRoot, {
    exclude: (relPath, entry) => shouldExcludeServerPath(relPath, entry)
  });
}

export async function stageSelfHostLinuxAppTree(appRoot) {
  await stageSelfHostServerSource(path.join(REPO_ROOT, 'mediasoupServer'), path.join(appRoot, 'mediasoupServer'));
  for (const fileName of ['index.html', 'main.js', 'preload.js', 'package.json', 'package-lock.json']) {
    try {
      await copyFileInto(path.join(REPO_ROOT, fileName), path.join(appRoot, fileName));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }
  }
  for (const dirName of ['assets', 'js', 'shared', 'stylesheets', 'vendor']) {
    try {
      await copyTree(path.join(REPO_ROOT, dirName), path.join(appRoot, dirName), {
        exclude: (_relPath, entry) => entry.isDirectory() && entry.name === 'node_modules'
      });
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }
  }
  await copyTree(path.join(REPO_ROOT, 'scripts', 'self-host'), path.join(appRoot, 'scripts', 'self-host'), {
    exclude: relPath => relPath === 'scripts/self-host/digitalocean'
  });
  await copyFileInto(path.join(REPO_ROOT, 'scripts', 'runtime', 'windowsPath.js'), path.join(appRoot, 'scripts', 'runtime', 'windowsPath.js'));
  for (const fileName of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    await copyFileInto(path.join(REPO_ROOT, fileName), path.join(appRoot, fileName));
  }
}

export async function stageSelfHostTarPayload(installPayloadRoot, tarPayloadRoot) {
  await copyTree(installPayloadRoot, tarPayloadRoot);
  await chmodDirectories(tarPayloadRoot, 0o755);
}

export async function createOwnedWorkDirectory(workParentDir) {
  const stat = await fs.stat(workParentDir).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (!stat?.isDirectory()) {
    throw new Error(`Self-host work parent must be an existing directory: ${workParentDir}`);
  }
  return fs.mkdtemp(path.join(workParentDir, `${PACKAGE_NAME}-work-`));
}

function requireNodeBundle(parsed) {
  const nodeRoot = parsed.values.get('node-root') ?? process.env.SPEAKEASY_SELFHOST_NODE_ROOT;
  if (!nodeRoot) {
    throw new Error([
      `BLOCKER: the package must bundle Node ${SELF_HOST_CONTRACT.nodeVersion}.`,
      `Pass --node-root=/path/to/node-v${SELF_HOST_CONTRACT.nodeVersion}-linux-x64 or set SPEAKEASY_SELFHOST_NODE_ROOT.`,
      `Download: https://nodejs.org/dist/v${SELF_HOST_CONTRACT.nodeVersion}/node-v${SELF_HOST_CONTRACT.nodeVersion}-linux-x64.tar.xz`
    ].join('\n'));
  }
  const nodeBin = path.join(nodeRoot, 'bin', 'node');
  const version = run(nodeBin, ['--version']).trim().replace(/^v/, '');
  if (version !== SELF_HOST_CONTRACT.nodeVersion) {
    throw new Error(`BLOCKER: bundled node must be ${SELF_HOST_CONTRACT.nodeVersion}; got ${version} at ${nodeBin}.`);
  }
  return nodeRoot;
}

export async function stageProductionServerDependencies({ mediasoupServerRoot, buildCommands, dryRun, nodeRoot }) {
  const npmrcSource = path.join(mediasoupServerRoot, 'npmrc');
  const npmrcDest = path.join(mediasoupServerRoot, '.npmrc');
  try {
    await fs.copyFile(npmrcSource, npmrcDest);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }

  const npmCommand = nodeRoot ? path.join(nodeRoot, 'bin', 'npm') : 'npm';
  const nodeCommand = nodeRoot ? path.join(nodeRoot, 'bin', 'node') : 'node';
  const commandEnv = nodeRoot
    ? {
        ...process.env,
        PATH: `${path.join(nodeRoot, 'bin')}${path.delimiter}${process.env.PATH || ''}`
      }
    : process.env;
  const npmArgs = dryRun && !nodeRoot
    ? ['ci', '--omit=dev', '--engine-strict=false']
    : ['ci', '--omit=dev'];
  const result = runCapture(npmCommand, npmArgs, {
    cwd: mediasoupServerRoot,
    env: commandEnv
  });
  buildCommands.push(result);
  if (result.exitCode !== 0) {
    if (dryRun) {
      await fs.writeFile(
        path.join(mediasoupServerRoot, 'NODE_MODULES_BLOCKER.txt'),
        `Production dependency staging failed during dry run.\n\n${result.stderr || result.stdout}\n`
      );
      return {
        status: 'blocked',
        command: result
      };
    }
    throw new Error(`BLOCKER: npm ci --omit=dev failed while staging production server dependencies. ${result.stderr || result.stdout}`);
  }

  const platformCheck = runCapture(nodeCommand, ['-e', "console.log(`${process.platform} ${process.arch}`)"], {
    cwd: mediasoupServerRoot,
    env: commandEnv
  });
  buildCommands.push(platformCheck);
  return {
    status: 'staged',
    platform: platformCheck.stdout.trim() || null,
    nodeModulesPath: path.join(mediasoupServerRoot, 'node_modules')
  };
}

export async function writeSelfHostDebMaintainerScripts(packageRoot) {
  await fs.writeFile(path.join(packageRoot, 'DEBIAN', 'postinst'), `#!/usr/bin/env bash
set -euo pipefail
if ! id -u speakeasy >/dev/null 2>&1; then
  useradd --system --home-dir ${SELF_HOST_CONTRACT.dataRoot} --shell /usr/sbin/nologin speakeasy
fi
mkdir -p ${SELF_HOST_CONTRACT.dataRoot}
chown -R speakeasy:speakeasy ${SELF_HOST_CONTRACT.dataRoot}
if [[ -s ${SELF_HOST_CONTRACT.installRoot}/config/server.env ]]; then
  if systemctl is-enabled --quiet speakeasy-self-host.service; then
    ${SELF_HOST_CONTRACT.installRoot}/install.sh --upgrade --restart=yes --yes
  else
    echo "Run ${SELF_HOST_CONTRACT.installRoot}/install.sh --upgrade --restart=yes --yes to start the configured service."
  fi
else
echo "Speakeasy self-host is staged. Run ${SELF_HOST_CONTRACT.installRoot}/install.sh --mode=guided --domain=... --email=... --ddns-provider=desec --start-service=yes --yes to configure and start the service."
echo "To configure without starting immediately, pass --start-service=no."
echo "Guided configuration applies ${SELF_HOST_CONTRACT.sysctlTuning.filePath} for WebRTC media throughput and, on WSL2, repairs the clock rate with chrony."
fi
`);
  await fs.chmod(path.join(packageRoot, 'DEBIAN', 'postinst'), 0o755);
  await fs.writeFile(path.join(packageRoot, 'DEBIAN', 'prerm'), `#!/usr/bin/env bash
set -euo pipefail
case "\${1:-}" in
  upgrade)
    if systemctl is-active --quiet speakeasy-self-host.service; then
      systemctl stop speakeasy-self-host.service
    fi
    ;;
  remove)
    if systemctl is-enabled --quiet speakeasy-cert-renew.timer; then
      systemctl disable --now speakeasy-cert-renew.timer
      systemctl stop speakeasy-cert-renew.service
    fi
    systemctl disable --now speakeasy-self-host.service || true
    ;;
esac
`);
  await fs.chmod(path.join(packageRoot, 'DEBIAN', 'prerm'), 0o755);
}

async function main() {
  const parsed = parseKeyValueArgs(process.argv.slice(2));
  const dryRun = parsed.flags.has('dry-run');
  const outDir = path.resolve(parsed.values.get('out-dir') ?? DEFAULT_OUT_DIR);
  await ensureDir(outDir);
  const workParentDir = path.resolve(parsed.values.get('work-parent-dir') ?? outDir);
  const workDir = await createOwnedWorkDirectory(workParentDir);
  const packageVersion = parsed.values.get('version') ?? await readRootPackageVersion();
  const artifactNames = createSelfHostLinuxArtifactNames(packageVersion);
  const packageRoot = path.join(workDir, `${PACKAGE_NAME}-package`);
  const tarStageRoot = path.join(workDir, `${PACKAGE_NAME}-tar-root`);
  const dockerStageRoot = path.join(workDir, `${PACKAGE_NAME}-docker-root`);
  const debPath = path.join(outDir, artifactNames['linux-deb']);
  const tarPath = path.join(outDir, artifactNames['linux-tarball']);
  const dockerImage = parsed.values.get('docker-image') ?? `${PACKAGE_NAME}:${packageVersion}`;
  const dockerImageTarPath = path.join(outDir, artifactNames['docker-image']);
  const dockerBundlePath = path.join(outDir, artifactNames['docker-bundle']);
  const skipDocker = parsed.flags.has('skip-docker');
  const reportDir = path.resolve(parsed.values.get('report-dir') ?? path.join(
    workDir, 'build-info'
  ));
  const buildCommands = [];

  await ensureDir(path.join(packageRoot, 'DEBIAN'));
  await fs.chmod(path.join(packageRoot, 'DEBIAN'), 0o755);
  await ensureDir(path.join(packageRoot, SELF_HOST_CONTRACT.installRoot.slice(1), 'app'));
  await ensureDir(path.join(packageRoot, SELF_HOST_CONTRACT.dataRoot.slice(1)));

  let nodeRoot = null;
  if (!dryRun) {
    nodeRoot = requireNodeBundle(parsed);
  }

  const appRoot = path.join(packageRoot, SELF_HOST_CONTRACT.installRoot.slice(1), 'app');
  const stagedServerRoot = path.join(appRoot, 'mediasoupServer');
  await stageSelfHostLinuxAppTree(appRoot);
  writePackageUpdateProfile(appRoot, packageUpdateProfile('linux-deb', packageVersion));
  await copyFileInto(
    path.join(REPO_ROOT, 'installer', 'self-host', 'linux', 'install.sh'),
    path.join(packageRoot, SELF_HOST_CONTRACT.installRoot.slice(1), 'install.sh')
  );
  const dependencies = await stageProductionServerDependencies({
    mediasoupServerRoot: stagedServerRoot,
    buildCommands,
    dryRun,
    nodeRoot
  });

  if (nodeRoot) {
    await copyTree(nodeRoot, path.join(packageRoot, SELF_HOST_CONTRACT.installRoot.slice(1), 'node'));
  } else {
    await fs.writeFile(
      path.join(packageRoot, SELF_HOST_CONTRACT.installRoot.slice(1), 'BLOCKERS.txt'),
      `Package dry run did not bundle Node. Final artifacts require Node ${SELF_HOST_CONTRACT.nodeVersion} at /opt/speakeasy-self-host/node.\n`
    );
  }

  await fs.writeFile(path.join(packageRoot, 'DEBIAN', 'control'), `Package: speakeasy-self-host
Version: 1:${packageVersion.replace('-', '~')}
Section: net
Priority: optional
Architecture: amd64
Depends: certbot
Maintainer: Speakeasy IM
Description: Speakeasy self-host server runtime
`);
  await writeSelfHostDebMaintainerScripts(packageRoot);
  await fs.chmod(path.join(packageRoot, SELF_HOST_CONTRACT.installRoot.slice(1), 'install.sh'), 0o755);
  await chmodDirectories(path.join(packageRoot, 'opt'), 0o755);
  const debDocDir = path.join(packageRoot, 'usr', 'share', 'doc', PACKAGE_NAME);
  await ensureDir(debDocDir);
  await fs.copyFile(path.join(REPO_ROOT, 'LICENSE'), path.join(debDocDir, 'copyright'));
  await fs.chmod(path.join(debDocDir, 'copyright'), 0o644);
  await chmodDirectories(path.join(packageRoot, 'usr'), 0o755);

  await ensureDir(outDir);
  const tarPayloadRoot = path.join(tarStageRoot, PACKAGE_NAME);
  await stageSelfHostTarPayload(path.join(packageRoot, SELF_HOST_CONTRACT.installRoot.slice(1)), tarPayloadRoot);
  writePackageUpdateProfile(path.join(tarPayloadRoot, 'app'), packageUpdateProfile('linux-tarball', packageVersion));
  const tarResult = runCapture('tar', ['-C', tarStageRoot, '-czf', tarPath, PACKAGE_NAME]);
  buildCommands.push(tarResult);
  if (tarResult.exitCode !== 0 && !dryRun) {
    throw new Error(`BLOCKER: tar bundle creation failed. ${tarResult.stderr || tarResult.stdout}`);
  }
  const tarListResult = tarResult.exitCode === 0
    ? runCapture('tar', ['-tzf', tarPath])
    : null;
  if (tarListResult !== null) {
    buildCommands.push(tarListResult);
  }

  let debResult = null;
  if (!dryRun) {
    run('dpkg-deb', ['--root-owner-group', '--build', packageRoot, debPath], { stdio: 'inherit' });
    debResult = runCapture('dpkg-deb', ['--contents', debPath]);
    buildCommands.push(debResult);
  }

  let dockerBuildResult = null;
  let dockerSaveResult = null;
  let dockerBundleResult = null;
  let dockerBundleListResult = null;
  let dockerInspectResult = null;
  if (!dryRun && !skipDocker) {
    dockerBuildResult = runCapture('docker', [
      'build',
      '--build-arg', `PACKAGE_UPDATE_PROFILE=${JSON.stringify(packageUpdateProfile('docker-image', packageVersion))}`,
      '-f',
      path.join('mediasoupServer', 'Dockerfile'),
      '-t',
      dockerImage,
      '.'
    ], {
      maxBuffer: 1024 * 1024 * 256
    });
    buildCommands.push(dockerBuildResult);
    if (dockerBuildResult.exitCode !== 0) {
      throw new Error(`BLOCKER: docker image build failed. ${dockerBuildResult.stderr || dockerBuildResult.stdout}`);
    }

    dockerInspectResult = runCapture('docker', ['image', 'inspect', dockerImage], {
      maxBuffer: 1024 * 1024 * 64
    });
    buildCommands.push(dockerInspectResult);
    if (dockerInspectResult.exitCode !== 0) {
      throw new Error(`BLOCKER: docker image inspect failed. ${dockerInspectResult.stderr || dockerInspectResult.stdout}`);
    }

    const releaseTag = `${PACKAGE_NAME}:${packageVersion}`;
    if (dockerImage !== releaseTag) run('docker', ['tag', dockerImage, releaseTag]);
    dockerSaveResult = runCapture('docker', ['save', '-o', dockerImageTarPath.slice(0, -3), releaseTag], {
      maxBuffer: 1024 * 1024 * 64
    });
    buildCommands.push(dockerSaveResult);
    if (dockerSaveResult.exitCode !== 0) {
      throw new Error(`BLOCKER: docker image save failed. ${dockerSaveResult.stderr || dockerSaveResult.stdout}`);
    }
    run('gzip', ['-f', dockerImageTarPath.slice(0, -3)]);
    await fs.chmod(dockerImageTarPath, 0o644);

    const dockerBundleRoot = path.join(dockerStageRoot, PACKAGE_NAME);
    await ensureDir(dockerBundleRoot);
    await copyFileInto(
      path.join(REPO_ROOT, 'installer', 'self-host', 'linux', 'install-docker.sh'),
      path.join(dockerBundleRoot, 'install-docker.sh')
    );
    await fs.chmod(path.join(dockerBundleRoot, 'install-docker.sh'), 0o755);
    const bundleImage = `${PACKAGE_NAME}-bundle:${packageVersion}`;
    run('docker', ['build', '-f', 'mediasoupServer/Dockerfile', '--build-arg',
      `PACKAGE_UPDATE_PROFILE=${JSON.stringify(packageUpdateProfile('docker-bundle', packageVersion))}`, '-t', bundleImage, '.']);
    run('docker', ['save', '-o', path.join(dockerBundleRoot, 'server-image.tar'), bundleImage]);
    await fs.writeFile(path.join(dockerBundleRoot, 'README.txt'), [
      'Speakeasy self-host Docker bundle',
      '',
      `1. sudo ./install-docker.sh --image-tar=server-image.tar --mode=guided ...`,
      `2. The installer loads the local image tar, writes compose with pull_policy: never, and never pulls from a registry.`,
      `3. Pass --image=${bundleImage} only if you have retagged the loaded image.`,
      ''
    ].join('\n'));
    dockerBundleResult = runCapture('tar', ['-C', dockerStageRoot, '-czf', dockerBundlePath, PACKAGE_NAME]);
    buildCommands.push(dockerBundleResult);
    if (dockerBundleResult.exitCode !== 0) {
      throw new Error(`BLOCKER: docker bundle creation failed. ${dockerBundleResult.stderr || dockerBundleResult.stdout}`);
    }
    dockerBundleListResult = runCapture('tar', ['-tzf', dockerBundlePath]);
    buildCommands.push(dockerBundleListResult);
  }

  const snapReportDir = path.join(reportDir, 'snap');
  const snapBuildArgs = [
    path.join(REPO_ROOT, 'scripts', 'self-host', 'build-snap-package.mjs'),
    `--out-dir=${outDir}`,
    `--project-parent-dir=${workDir}`,
    `--linux-package-root=${packageRoot}`,
    `--version=${packageVersion}`,
    `--report-dir=${snapReportDir}`,
    `--confinement=${SNAP_CONFINEMENT}`
  ];
  if (dryRun) {
    snapBuildArgs.push('--dry-run');
  }
  const snapBuildResult = runCapture(process.execPath, snapBuildArgs, {
    maxBuffer: 1024 * 1024 * 256
  });
  buildCommands.push(snapBuildResult);
  if (snapBuildResult.exitCode !== 0) {
    throw new Error(`BLOCKER: Snap package build failed. ${snapBuildResult.stderr || snapBuildResult.stdout}`);
  }
  const snapPackageManifestPath = path.join(snapReportDir, 'snap-package-manifest.json');
  const snapPackageManifest = await readJsonFile(snapPackageManifestPath);
  let snapArtifact = null;
  if (snapPackageManifest.artifact) {
    if (typeof snapPackageManifest.artifact.path !== 'string') {
      throw new Error('BLOCKER: Snap package manifest artifact path must be a string.');
    }
    const reportedSnapPath = path.resolve(snapPackageManifest.artifact.path);
    if (
      path.dirname(reportedSnapPath) !== outDir ||
      snapPackageManifest.artifact.fileName !== path.basename(reportedSnapPath) ||
      path.extname(reportedSnapPath) !== '.snap'
    ) {
      throw new Error('BLOCKER: Snap package manifest must identify a .snap file directly inside the output directory.');
    }
    const canonicalSnapPath = path.join(outDir, artifactNames['linux-snap']);
    if (reportedSnapPath !== canonicalSnapPath) {
      await fs.copyFile(reportedSnapPath, canonicalSnapPath);
    }
    snapArtifact = await describeArtifact(canonicalSnapPath, 'linux-snap');
  }
  if (!dryRun && snapArtifact === null) {
    throw new Error('BLOCKER: Snap package build completed without producing a .snap artifact.');
  }

  const nativeAuditInputs = [
    packageRoot,
    tarPayloadRoot,
    tarPath
  ];
  if (!dryRun) {
    nativeAuditInputs.push(debPath);
    if (snapArtifact?.path) {
      nativeAuditInputs.push(snapArtifact.path);
    }
  }
  const nativeBinaryAudit = auditNativeArtifactPlatform({
    platformKey: 'linux-x64',
    roots: nativeAuditInputs,
    requireNative: true
  });
  await writeNativeBinaryAudit(reportDir, 'native-binary-audit.json', nativeBinaryAudit);

  const dockerNativeBinaryAudit = !dryRun && !skipDocker
    ? await auditDockerImageNativeBinaries({
      dockerImage,
      reportDir,
      buildCommands
    })
    : null;

  const artifacts = [];
  try {
    artifacts.push(await describeArtifact(tarPath, 'linux-tarball'));
  } catch (error) {
    if (!dryRun || error.code !== 'ENOENT') {
      throw error;
    }
  }
  if (!dryRun) {
    artifacts.push(await describeArtifact(debPath, 'linux-deb'));
    if (!skipDocker) {
      artifacts.push(await describeArtifact(dockerBundlePath, 'docker-bundle'));
      artifacts.push(await describeArtifact(dockerImageTarPath, 'docker-image'));
    }
    artifacts.push(snapArtifact);
  }
  const sha256Lines = artifacts
    .map((artifact) => `${artifact.sha256}  ${artifact.fileName}`)
    .sort((left, right) => left.localeCompare(right));
  await fs.writeFile(path.join(outDir, SELF_HOST_SHA256SUMS_FILE), `${sha256Lines.join('\n')}${sha256Lines.length > 0 ? '\n' : ''}`);

  await ensureDir(reportDir);
  const packageContents = await listTree(packageRoot);
  await fs.writeFile(path.join(reportDir, 'package-contents.txt'), `${packageContents.join('\n')}\n`);
  if (tarListResult !== null) {
    await fs.writeFile(path.join(reportDir, 'tarball-contents.txt'), tarListResult.stdout);
  }
  if (debResult !== null) {
    await fs.writeFile(path.join(reportDir, 'deb-contents.txt'), debResult.stdout);
  }
  if (dockerBundleListResult !== null) {
    await fs.writeFile(path.join(reportDir, 'docker-bundle-contents.txt'), dockerBundleListResult.stdout);
  }
  if (dockerInspectResult !== null) {
    await fs.writeFile(path.join(reportDir, 'docker-image-id.txt'), JSON.parse(dockerInspectResult.stdout)[0].Id + '\n');
  }
  await fs.writeFile(
    path.join(reportDir, 'release-artifacts.txt'),
    `${artifacts.map((artifact) => `${artifact.sha256}  ${artifact.fileName}  ${artifact.bytes} bytes`).join('\n')}\n`
  );
  const dockerOk = dryRun || skipDocker || (
    dockerBuildResult?.exitCode === 0 &&
    dockerInspectResult?.exitCode === 0 &&
    dockerSaveResult?.exitCode === 0 &&
    dockerBundleResult?.exitCode === 0 &&
    dockerBundleListResult?.exitCode === 0
  );
  const snapOk = dryRun || (
    snapBuildResult.exitCode === 0 &&
    snapArtifact !== null
  );
  const packageOk = dependencies.status === 'staged' &&
    tarResult.exitCode === 0 &&
    (tarListResult === null || tarListResult.exitCode === 0) &&
    (dryRun || debResult?.exitCode === 0) &&
    dockerOk &&
    snapOk;
  const manifest = {
    ok: packageOk,
    dryRun,
    packageName: SELF_HOST_PACKAGE_NAME,
    packageVersion,
    architecture: SELF_HOST_ARCHITECTURE,
    packageRoot,
    debPath: dryRun ? null : debPath,
    tarPath,
    tarLayout: `${PACKAGE_NAME}/install.sh, ${PACKAGE_NAME}/app/, ${PACKAGE_NAME}/node/`,
    reportDir,
    artifacts,
    releaseManifestPath: path.join(outDir, SELF_HOST_RELEASE_MANIFEST_FILE),
    sha256SumsPath: path.join(outDir, SELF_HOST_SHA256SUMS_FILE),
    node: {
      requiredVersion: SELF_HOST_CONTRACT.nodeVersion,
      bundled: Boolean(nodeRoot),
      nodeRoot
    },
    serverDependencies: dependencies,
    nativeBinaryAudit: {
      packageArtifacts: nativeBinaryAudit,
      dockerImage: dockerNativeBinaryAudit
    },
    debian: {
      depends: ['certbot']
    },
    hostNetworkTuning: {
      filePath: SELF_HOST_CONTRACT.sysctlTuning.filePath,
      values: SELF_HOST_CONTRACT.sysctlTuning.values,
      appliedBy: [
        'install.sh guided mode',
        'docker-host-setup.mjs guided mode'
      ]
    },
    clockSync: {
      dropInPath: WSL_CLOCK_SYNC.dropInPath,
      appliedBy: [
        'install.sh guided mode',
        'docker-host-setup.mjs guided mode'
      ]
    },
    snap: {
      confinement: SNAP_CONFINEMENT,
      localInstallOnly: true,
      projectRoot: snapPackageManifest.projectRoot,
      reportDir: snapReportDir,
      packagePath: snapArtifact?.path ?? null,
      artifact: snapArtifact,
      buildExitCode: snapBuildResult.exitCode,
      dataRoot: '$SNAP_COMMON',
      apps: snapPackageManifest.apps,
      installCommand: snapArtifact ? `sudo snap install --dangerous ${snapArtifact.fileName}` : null,
      setupCommand: `sudo ${PACKAGE_NAME}.setup --mode=guided ...`,
      daemonStartCommand: `sudo snap start --enable ${PACKAGE_NAME}.daemon`,
      certRenewRunCommand: `sudo snap run ${PACKAGE_NAME}.cert-renew`,
      certRenewEnableCommand: `sudo snap start --enable ${PACKAGE_NAME}.cert-renew`
    },
    docker: {
      dockerfile: path.join(REPO_ROOT, 'mediasoupServer', 'Dockerfile'),
      hostSetup: path.join(REPO_ROOT, 'scripts', 'self-host', 'docker-host-setup.mjs'),
      networkMode: 'host',
      envFile: SELF_HOST_CONTRACT.stateFiles.env,
      image: dockerImage,
      imageTarPath: skipDocker || dryRun ? null : dockerImageTarPath,
      bundlePath: skipDocker || dryRun ? null : dockerBundlePath,
      installScript: 'install-docker.sh',
      certbotService: 'speakeasy-certbot'
    },
    commandExitCodes: buildCommands.map((entry) => ({
      command: path.basename(entry.command),
      exitCode: entry.exitCode
    }))
  };
  await fs.writeFile(path.join(reportDir, 'package-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await fs.writeFile(manifest.releaseManifestPath, `${JSON.stringify({
    schema: SELF_HOST_RELEASE_MANIFEST_SCHEMA,
    packageName: SELF_HOST_PACKAGE_NAME,
    packageVersion,
    architecture: SELF_HOST_ARCHITECTURE,
    artifacts: artifacts.map(({ fileName, bytes, kind, sha256 }) => ({ fileName, path: fileName, bytes, kind, sha256 })),
    sha256SumsPath: SELF_HOST_SHA256SUMS_FILE,
    tarLayout: manifest.tarLayout,
    deb: {
      installRoot: SELF_HOST_CONTRACT.installRoot,
      dataRoot: SELF_HOST_CONTRACT.dataRoot,
      postInstallStartsService: false
    },
    docker: { image: dockerImage, networkMode: manifest.docker.networkMode },
    snap: { confinement: SNAP_CONFINEMENT, apps: manifest.snap.apps }
  }, null, 2)}\n`);

  console.log(JSON.stringify({
    ...manifest,
    debContentsExitCode: debResult?.exitCode ?? null,
    dockerBuildExitCode: dockerBuildResult?.exitCode ?? null,
    dockerSaveExitCode: dockerSaveResult?.exitCode ?? null,
    dockerBundleExitCode: dockerBundleResult?.exitCode ?? null,
    snapBuildExitCode: snapBuildResult.exitCode
  }, null, 2));
}

if (process.argv[1] === __filename) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
