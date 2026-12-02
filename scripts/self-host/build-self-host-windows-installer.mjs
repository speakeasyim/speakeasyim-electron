import { packageUpdateProfile, writePackageUpdateProfile } from './package-update-profile.mjs';
import fs from 'fs';
import crypto from 'node:crypto';
import os from 'os';
import path from 'path';
import windowsPath from '../runtime/windowsPath.js';
const { toWindowsPath } = windowsPath;
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';
import {
  assertCriticalPayloadFingerprint,
  stageSelfHostedPayload,
  validateStagedPayloadLayout,
  verifyStagedWindowsServiceWrapper
} from '../../mediasoupServer/lib/selfHosted/packagedPayload.js';
import {
  DEFAULT_WINDOWS_ACME_RELATIVE_PATH,
  verifyWindowsAcmeExecutableDigest
} from '../../mediasoupServer/lib/selfHosted/windowsAcmeClient.js';
import { normalizePackagedPlatform } from '../../mediasoupServer/lib/selfHosted/bundledNodeRuntime.js';
import {
  DEFAULT_INSTALLER_BASENAME,
  createIsccCommand,
  createWindowsInstallerBuildPlan,
  writeWindowsInstallerBuildFiles
} from '../../mediasoupServer/lib/selfHosted/windowsInstallerBuilder.js';

const require = createRequire(import.meta.url);
const { auditNativeArtifactPlatform } = require('../release/audit-native-artifact-platform.js');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_ISCC_CANDIDATES = [
  'ISCC.exe',
  'iscc',
  'iscc.exe',
  'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
  'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
  'C:\\Program Files (x86)\\Inno Setup 7\\ISCC.exe',
  'C:\\Program Files\\Inno Setup 7\\ISCC.exe',
  '/mnt/c/Program Files (x86)/Inno Setup 6/ISCC.exe',
  '/mnt/c/Program Files/Inno Setup 6/ISCC.exe',
  '/mnt/c/Program Files (x86)/Inno Setup 7/ISCC.exe',
  '/mnt/c/Program Files/Inno Setup 7/ISCC.exe'
];

const SELF_HOST_WINDOWS_RELEASE_MANIFEST_FILE = 'release-manifest.json';
const SELF_HOST_WINDOWS_SHA256SUMS_FILE = 'SHA256SUMS';
const SELF_HOST_WINDOWS_RELEASE_MANIFEST_SCHEMA = 'speakeasy-self-host-windows-release-manifest-v1';
const SELF_HOST_WINDOWS_INSTALLER_BASENAME = 'Speakeasy-Self-Host';

function selfHostWindowsInstallerFileName(version) {
  return `${SELF_HOST_WINDOWS_INSTALLER_BASENAME}-${version}-Setup.exe`;
}

function writePublicFile(filePath, contents) {
  fs.writeFileSync(filePath, contents);
  fs.chmodSync(filePath, 0o644);
}

export function stageSelfHostWindowsRelease({ sourceDir, stageDir, version }) {
  const fileName = selfHostWindowsInstallerFileName(version);
  const source = path.join(sourceDir, fileName);
  const stat = fs.statSync(source, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    throw new Error(`Missing self-host Windows installer for ${version}: ${source}`);
  }
  const bytes = fs.readFileSync(source);
  const manifest = {
    schema: SELF_HOST_WINDOWS_RELEASE_MANIFEST_SCHEMA,
    packageName: 'speakeasy-self-host',
    packageVersion: version,
    platform: 'windows',
    architecture: 'x64',
    artifacts: [{
      kind: 'installer',
      fileName,
      bytes: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex')
    }]
  };
  fs.mkdirSync(stageDir, { recursive: true });
  writePublicFile(path.join(stageDir, fileName), bytes);
  writePublicFile(path.join(stageDir, SELF_HOST_WINDOWS_RELEASE_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  writePublicFile(path.join(stageDir, SELF_HOST_WINDOWS_SHA256SUMS_FILE), `${manifest.artifacts[0].sha256}  ${fileName}\n`);
  return manifest;
}

function parseArgv(argv) {
  const args = {};

  for (const rawArg of argv) {
    if (!rawArg.startsWith('--')) {
      continue;
    }

    const arg = rawArg.slice(2);
    const separatorIndex = arg.indexOf('=');
    if (separatorIndex === -1) {
      args[arg] = true;
      continue;
    }

    const key = arg.slice(0, separatorIndex);
    const value = arg.slice(separatorIndex + 1);
    args[key] = value;
  }

  return args;
}

function printUsage() {
  console.log('Usage: node scripts/self-host/build-self-host-windows-installer.mjs [options]');
  console.log('Options:');
  console.log('  --stage-output-root=/path     Override the staged payload output root');
  console.log('  --reuse-staged-payload        Advanced: reuse only if the staged payload fingerprint matches current source');
  console.log('  --skip-stage                  Alias for --reuse-staged-payload');
  console.log('  --stage-install-root=/path    Override the staged install root when reusing a payload');
  console.log('  --stage-manifest=/path        Override the staged package manifest when reusing a payload');
  console.log('  --installer-output-root=/path Override the installer build output root');
  console.log('  --server-runtime-dir=/path    Override the mediasoupServer runtime source tree');
  console.log('  --node-runtime=/path/to/node  Required when cross-staging a Windows payload');
  console.log('  --npm-command=/path/to/npm    Override the host npm executable used during staging prune');
  console.log('  --windows-npm-command=/path   Override the Windows npm.cmd used for Windows target dependencies');
  console.log('  --winsw-exe=/path/to/exe      Override the WinSW x64 service wrapper used for Windows staging');
  console.log('  --wacs-exe=/path/to/wacs.exe  Override the bundled win-acme executable used for Windows staging');
  console.log('  --windows-acme-dir=/path      Override the bundled win-acme directory used for Windows staging');
  console.log('  --iscc=/path/to/ISCC.exe      Explicit Inno Setup compiler path');
  console.log('  --compile                     Compile the Inno Setup installer if ISCC is available');
  console.log('  --inno-path-style=auto|host|windows');
  console.log('  --json                        Print machine-readable JSON only');
}

function resolvePackageVersion() {
  const packageJsonPath = path.join(repoRoot, 'package.json');
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  return String(packageJson.version || '0.0.0');
}

export function loadWindowsProfile() {
  return JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'installer', 'self-host', 'windows', 'runtime-profile.json'), 'utf8')
  );
}

function getDefaultWindowsStageOutputRoot() {
  if (process.platform === 'win32') {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'speakeasy-self-host-'));
  }

  return path.join(repoRoot, 'build', 'self-host', 'windows');
}

function formatCompactTimestamp(value = Date.now()) {
  const date = new Date(value);
  const parts = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
    '-',
    String(date.getHours()).padStart(2, '0'),
    String(date.getMinutes()).padStart(2, '0'),
    String(date.getSeconds()).padStart(2, '0')
  ];

  return parts.join('');
}

function tryRemoveFile(filePath) {
  try {
    fs.rmSync(filePath, {
      force: true
    });
    return true;
  } catch {
    return false;
  }
}

function resolveInstallerOutputRoot(requestedOutputRoot, options = {}) {
  const outputRoot = path.resolve(requestedOutputRoot);
  const compileRequested = Boolean(options.compileRequested);
  const explicitOutputRoot = Boolean(options.explicitOutputRoot);

  if (!compileRequested || explicitOutputRoot || process.platform !== 'win32') {
    return {
      outputRoot,
      artifactFallbackUsed: false
    };
  }

  const packageVersion = String(options.packageVersion || '0.0.0');
  const defaultArtifactPath = path.join(outputRoot, `${DEFAULT_INSTALLER_BASENAME}-${packageVersion}-Setup.exe`);

  if (!fs.existsSync(defaultArtifactPath) || tryRemoveFile(defaultArtifactPath)) {
    return {
      outputRoot,
      artifactFallbackUsed: false
    };
  }

  return {
    outputRoot: path.join(outputRoot, `rebuild-${formatCompactTimestamp(options.now)}`),
    artifactFallbackUsed: true
  };
}

function commandExists(command) {
  const result = spawnSync(command, ['/?'], {
    encoding: 'utf8'
  });

  return !result.error;
}

function findIsccExecutable(explicit) {
  const candidates = [];

  if (explicit) {
    candidates.push(explicit);
  }

  if (process.env.ISCC_PATH) {
    candidates.push(process.env.ISCC_PATH);
  }

  candidates.push(...DEFAULT_ISCC_CANDIDATES);

  for (const candidate of candidates) {
    if (commandExists(candidate)) {
      return candidate;
    }
  }

  return null;
}

function shouldUseWindowsPaths(innoPathStyle, isccExecutable) {
  if (innoPathStyle === 'windows') {
    return true;
  }

  if (innoPathStyle === 'host') {
    return false;
  }

  return process.platform === 'win32' || /\.exe$/i.test(String(isccExecutable || ''));
}

function createPathTransformer(innoPathStyle, isccExecutable) {
  if (!shouldUseWindowsPaths(innoPathStyle, isccExecutable)) {
    return (filePath) => path.resolve(filePath);
  }

  return (filePath) => toWindowsPath(filePath);
}

function compileInstaller(isccExecutable, command) {
  const result = spawnSync(isccExecutable, command.args, {
    stdio: 'inherit'
  });

  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0) {
    throw new Error(`ISCC failed with exit code ${result.status}`);
  }
}

function formatCommandForDisplay(command) {
  return [command.executable, ...command.args]
    .map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg))
    .join(' ');
}

function createStageProgressLogger(enabled = true) {
  if (!enabled) {
    return null;
  }

  return (event) => {
    if (!event || !event.action) {
      return;
    }

    switch (event.action) {
      case 'reset-install-root':
        console.log(`Resetting staged payload root: ${event.installRoot}`);
        return;
      case 'reset-staged-payload':
        console.log(`Resetting staged payload root: ${event.installRoot}`);
        return;
      case 'reuse-install-root':
        console.log(`Reusing staged payload root: ${event.installRoot}`);
        return;
      case 'copy-entry':
        console.log(`Staging ${event.targetPath}...`);
        return;
      case 'skip-entry':
        console.log(`Reusing ${event.targetPath} (${event.reason})...`);
        return;
      case 'write-manifest':
        console.log(`Writing stage manifest: ${event.manifestPath}`);
        return;
      default:
    }
  };
}

export function loadExistingStagedPayload(options = {}) {
  const platform = normalizePackagedPlatform(options.platform || 'windows');
  const outputRoot = path.resolve(options.outputRoot || getDefaultWindowsStageOutputRoot());
  const manifestPath = path.resolve(
    options.manifestPath || path.join(outputRoot, 'package-manifest.json')
  );
  const manifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    : null;
  const explicitInstallRoot = options.installRoot ? path.resolve(options.installRoot) : null;
  const manifestInstallRoot = manifest?.installRoot ? path.resolve(manifest.installRoot) : null;
  const installRoot = explicitInstallRoot ||
    (manifestInstallRoot && fs.existsSync(manifestInstallRoot) ? manifestInstallRoot : path.join(outputRoot, 'install-root'));
  const explicitAppRoot = options.appRoot ? path.resolve(options.appRoot) : null;
  const manifestAppRoot = manifest?.appRoot ? path.resolve(manifest.appRoot) : null;
  const appRoot = explicitAppRoot ||
    (manifestAppRoot && fs.existsSync(manifestAppRoot) ? manifestAppRoot : path.join(installRoot, 'app'));

  if (!fs.existsSync(installRoot)) {
    throw new Error(`Staged payload install root does not exist: ${installRoot}`);
  }

  const validation = validateStagedPayloadLayout(installRoot, platform);
  if (!validation.valid) {
    throw new Error(
      `Existing staged payload is incomplete: ${validation.missingPaths.join(', ')}`
    );
  }

  verifyStagedWindowsServiceWrapper(installRoot);

  if (!fs.existsSync(appRoot)) {
    throw new Error(`Staged payload app root does not exist: ${appRoot}`);
  }

  verifyWindowsAcmeExecutableDigest(path.join(appRoot, DEFAULT_WINDOWS_ACME_RELATIVE_PATH));

  if (!manifest) {
    throw new Error(`Existing staged payload manifest does not exist: ${manifestPath}`);
  }

  assertCriticalPayloadFingerprint(manifest, {
    repoRoot,
    installRoot,
    serverRuntimeRoot: manifest.serverRuntimeRoot || path.join(repoRoot, 'mediasoupServer')
  });

  return {
    platform,
    outputRoot,
    installRoot,
    appRoot,
    manifestPath,
    manifest,
    validation,
    reused: true
  };
}

async function main() {
  const args = parseArgv(process.argv.slice(2));

  if (args.help) {
    printUsage();
    process.exit(0);
  }

  const packageVersion = resolvePackageVersion();
  const updateProfile = packageUpdateProfile('windows-installer', packageVersion);
  const compileRequested = Boolean(args.compile);
  const signInstaller = compileRequested && process.env.WINDOWS_UPDATE_SIGNATURE_POLICY === 'required';
  if (signInstaller) {
    for (const name of ['WINDOWS_CERTIFICATE_FILE', 'WINDOWS_UPDATE_PUBLISHER_DN', 'WINDOWS_CERTIFICATE_PASSWORD']) {
      if (!process.env[name]?.trim()) throw new Error(`Signing the server installer requires ${name}.`);
    }
  }
  const stageOutputRoot = path.resolve(
    args['stage-output-root'] || args.stageOutputRoot || getDefaultWindowsStageOutputRoot()
  );
  const installerOutputRootResolution = resolveInstallerOutputRoot(
    args['installer-output-root'] || args.installerOutputRoot || path.join(repoRoot, 'build', 'self-host', 'windows-installer'),
    {
      packageVersion,
      compileRequested,
      explicitOutputRoot: Boolean(args['installer-output-root'] || args.installerOutputRoot)
    }
  );
  const isccExecutable = findIsccExecutable(args.iscc);
  const pathTransformer = createPathTransformer(
    args['inno-path-style'] || args.innoPathStyle || 'auto',
    isccExecutable
  );
  const reuseStagedPayload = Boolean(
    args['reuse-staged-payload'] ||
    args.reuseStagedPayload ||
    args['skip-stage'] ||
    args.skipStage
  );
  if (!args.json) {
    console.log(
      reuseStagedPayload
        ? 'Validating existing Windows self-host payload...'
        : 'Staging Windows self-host payload...'
    );
  }
  const stageResult = reuseStagedPayload
    ? loadExistingStagedPayload({
      platform: 'windows',
      outputRoot: stageOutputRoot,
      installRoot: args['stage-install-root'] || args.stageInstallRoot,
      manifestPath: args['stage-manifest'] || args.stageManifest
    })
    : stageSelfHostedPayload({
      updateProfile,
      repoRoot,
      platform: 'windows',
      outputRoot: stageOutputRoot,
      serverRuntimeRoot: args['server-runtime-dir'] || args.serverRuntimeDir,
      nodeRuntimePath: args['node-runtime'] || args.nodeRuntime,
      npmCommand: args['npm-command'] || args.npmCommand,
      windowsNpmCommand: args['windows-npm-command'] || args.windowsNpmCommand,
      windowsServiceWrapperPath: args['winsw-exe'] || args.winswExe,
      windowsAcmeExecutablePath: args['wacs-exe'] || args.wacsExe,
      windowsAcmeClientDir: args['windows-acme-dir'] || args.windowsAcmeDir,
      cleanStagedPayload: true,
      onProgress: createStageProgressLogger(!args.json)
    });

  if (reuseStagedPayload) writePackageUpdateProfile(stageResult.appRoot, updateProfile);
  if (!args.json) {
    console.log('Auditing Windows self-host native binaries...');
  }
  auditNativeArtifactPlatform({
    platformKey: 'win32-x64',
    roots: [stageResult.appRoot],
    requireNative: true
  });

  if (!args.json) {
    console.log('Generating Windows installer build plan...');
  }
  const plan = createWindowsInstallerBuildPlan({
    repoRoot,
    profile: loadWindowsProfile(),
    packageVersion,
    outputRoot: installerOutputRootResolution.outputRoot,
    stageResult,
    installerPathTransform: pathTransformer
  });
  writeWindowsInstallerBuildFiles(plan);

  const isccCommand = createIsccCommand(plan, {
    executable: isccExecutable || args.iscc || 'ISCC.exe'
  });
  if (compileRequested && !isccExecutable) throw new Error('Compiling the Windows installer requires ISCC.');
  const compiled = Boolean(compileRequested && isccExecutable);

  if (compiled) {
    compileInstaller(isccExecutable, isccCommand);
    if (signInstaller) {
      const pfx = process.env.WINDOWS_CERTIFICATE_FILE;
      const script = path.join(repoRoot, 'scripts/release/sign-self-host-installer.ps1');
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        toWindowsPath(script), '-Installer', toWindowsPath(plan.artifactPath), '-CertificateFile', toWindowsPath(pfx),
        '-Publisher', process.env.WINDOWS_UPDATE_PUBLISHER_DN], { stdio: 'inherit',
        env: { ...process.env, WSLENV: [process.env.WSLENV, 'WINDOWS_CERTIFICATE_PASSWORD'].filter(Boolean).join(':') } });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error('Windows server installer signing failed.');
    }
    stageSelfHostWindowsRelease({
      sourceDir: path.dirname(plan.artifactPath),
      stageDir: path.join(repoRoot, 'dist', 'public-release', 'downloads', 'self-host', 'windows'),
      version: packageVersion
    });
  }

  const summary = {
    packageVersion: plan.packageVersion,
    stageOutputRoot: stageResult.outputRoot,
    stageInstallRoot: stageResult.installRoot,
    reusedStagePayload: Boolean(stageResult.reused),
    installerOutputRoot: plan.outputRoot,
    compileScriptPath: plan.compileScriptPath,
    planPath: plan.planPath,
    artifactPath: plan.artifactPath,
    artifactFallbackUsed: installerOutputRootResolution.artifactFallbackUsed,
    isccExecutable,
    isccCommand: formatCommandForDisplay(isccCommand),
    compiled
  };

  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log('Prepared Windows self-host installer build inputs.');
  console.log(`Staged payload: ${summary.stageInstallRoot}`);
  if (summary.reusedStagePayload) {
    console.log('Reused an existing staged payload.');
  }
  console.log(`Installer plan: ${summary.planPath}`);
  console.log(`Inno Setup compile script: ${summary.compileScriptPath}`);
  console.log(`Installer artifact: ${summary.artifactPath}`);
  if (summary.artifactFallbackUsed) {
    console.log('A previous installer artifact was locked, so this build used a fallback output directory.');
  }
  if (summary.compiled) {
    console.log(`Compiled with: ${summary.isccExecutable}`);
  } else if (summary.isccExecutable) {
    console.log('Inno Setup compiler found but not run. Re-run with --compile to produce the installer artifact.');
    console.log(`ISCC command: ${summary.isccCommand}`);
  } else {
    console.log('Inno Setup compiler not found. The build inputs were generated, but the installer was not compiled.');
    console.log(`Expected command: ${summary.isccCommand}`);
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
const currentModulePath = fileURLToPath(import.meta.url);

if (!invokedPath || invokedPath === currentModulePath) {
  main().catch((error) => {
    console.error(`Failed to build Windows self-host installer inputs: ${error.message}`);
    process.exit(1);
  });
}
