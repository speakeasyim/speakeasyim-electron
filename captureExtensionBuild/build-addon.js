#!/usr/bin/env node
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

// Determine key directories
const extensionDir = __dirname;
const projectRoot = path.resolve(extensionDir, '..');
const buildDir = path.join(extensionDir, 'build', 'Release');
const versionsDir = path.join(projectRoot, 'buildVersions');
const DEFAULT_WINDOWS_SDK_VERSION = '10.0.26100.0';
const shaderVariants = [
  { output: 'BGRAtoNV12.cso', defines: [] },
  { output: 'BGRAtoNV12_exact.cso', defines: ['/D', 'BGRA2NV12_FORCE_EXACT=1'] }
];
const shaderOutputs = shaderVariants.map(variant => variant.output);

function assertNonEmptyRegularFile(filePath, label) {
  const stat = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.size === 0) {
    throw new Error(`${label} is missing, not a regular file, or empty: ${filePath}`);
  }
}

function printUsageAndExit(message) {
  if (message) {
    console.error(message);
  }
  console.error(
    'Usage: node build-addon.js ' +
    '[--windows-sdk-version <version>]'
  );
  console.error('Defaults:');
  console.error(`  --windows-sdk-version ${DEFAULT_WINDOWS_SDK_VERSION}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = {
    windowsSdkVersion: ''
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];

    if (arg === '--help' || arg === '-h') {
      printUsageAndExit();
    }

    if (arg === '--windows-sdk-version') {
      if (!next) {
        printUsageAndExit('Missing value for --windows-sdk-version.');
      }
      options.windowsSdkVersion = next;
      index += 1;
      continue;
    }
    if (arg.startsWith('--windows-sdk-version=')) {
      options.windowsSdkVersion = arg.slice('--windows-sdk-version='.length);
      continue;
    }

    printUsageAndExit(`Unknown argument: ${arg}`);
  }
  return options;
}

const buildOptions = parseArgs(process.argv.slice(2));
if (buildOptions.windowsSdkVersion) {
  console.log(`Using Windows SDK version: ${buildOptions.windowsSdkVersion}`);
}

function locateFxc() {
  const directCandidates = [
    process.env.WindowsSdkVerBinPath ? path.join(process.env.WindowsSdkVerBinPath, 'x64', 'fxc.exe') : null,
    process.env.WindowsSdkBinPath ? path.join(process.env.WindowsSdkBinPath, 'x64', 'fxc.exe') : null
  ].filter(Boolean);

  for (const candidate of directCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  const sdkBinRoot = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin';
  if (!fs.existsSync(sdkBinRoot)) {
    return null;
  }

  const pinnedVersion = buildOptions.windowsSdkVersion || DEFAULT_WINDOWS_SDK_VERSION;
  const pinnedCandidate = path.join(sdkBinRoot, pinnedVersion, 'x64', 'fxc.exe');
  if (fs.existsSync(pinnedCandidate)) {
    return pinnedCandidate;
  }

  const versionDirs = fs.readdirSync(sdkBinRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }));

  for (const version of versionDirs) {
    const candidate = path.join(sdkBinRoot, version, 'x64', 'fxc.exe');
    if (fs.existsSync(candidate)) {
      console.warn(`Pinned Windows SDK ${pinnedVersion} was not found; using installed Windows SDK ${version} for fxc.exe.`);
      return candidate;
    }
  }

  return null;
}

function verifyCaptureDependencies() {
  const verifierPath = path.join(projectRoot, 'scripts', 'native', 'verify-native-dependency-manifest.js');
  const result = spawnSync(process.execPath, [verifierPath, '--only', 'captureAddon'], {
    cwd: projectRoot,
    stdio: 'inherit',
    shell: false
  });
  if (result.error) {
    console.error('Failed to spawn native dependency verifier:', result.error.message, result.error.code);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.exit(result.status);
  }
}

function compileShader() {
  const hlslPath = path.join(extensionDir, 'BGRAtoNV12.hlsl');
  if (!fs.existsSync(hlslPath)) {
    console.error(`Shader source not found at ${hlslPath}`);
    process.exit(1);
  }

  console.log(`Compiling shader: ${hlslPath}`);
  const fxcPath = locateFxc();
  if (!fxcPath) {
    console.error('Unable to locate fxc.exe in the Windows SDK.');
    process.exit(1);
  }

  console.log(`Using fxc: ${fxcPath}`);
  // Two variants from one source: the default build keeps the runtime
  // exact/resize branch (used for downscale dispatches), and the _exact build
  // hard-selects the Load path for same-size dispatches.
  for (const variant of shaderVariants) {
    const csoPath = path.join(extensionDir, variant.output);
    fs.rmSync(csoPath, { force: true });
    const res = spawnSync(fxcPath, [
      '/nologo',
      '/T', 'cs_5_0',
      '/E', 'CSMain',
      '/O3',
      ...variant.defines,
      '/Fo', csoPath,
      hlslPath
    ], { cwd: extensionDir, stdio: 'inherit', shell: false });

    if (res.error) {
      console.error('Failed to spawn fxc.exe:', res.error.message, res.error.code);
      process.exit(1);
    }
    if (res.status !== 0) {
      console.error(`fxc.exe failed with exit code ${res.status} for ${variant.output}`);
      process.exit(1);
    }
    assertNonEmptyRegularFile(csoPath, `Compiled shader ${variant.output}`);
  }
}

// Helper to run node-gyp commands in captureExtensionBuild
function runNodeGyp(cmd) {
  const runner = 'npx';
  const args = ['node-gyp', cmd];
  if (cmd === 'configure') {
    args.push('--clang=0');
  }
  console.log(`Running: ${runner} ${args.join(' ')}`);
  const nodeGypEnv = {
    ...process.env,
    npm_config_clang: '0'
  };
  if (buildOptions.windowsSdkVersion) {
    nodeGypEnv.WindowsTargetPlatformVersion = buildOptions.windowsSdkVersion;
  }
  const res = spawnSync(runner, args, {
    cwd: extensionDir,
    stdio: 'inherit',
    shell: true,
    env: nodeGypEnv
  });
  if (res.error) {
    console.error(`Failed to spawn ${runner}:`, res.error.message, res.error.code);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`node-gyp ${cmd} failed with exit code ${res.status}`);
    process.exit(1);
  }
}

// Recursively copy folder
function copyDir(src, dest) {
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(destPath, { recursive: true });
      copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

const extensionBuildRoot = path.join(extensionDir, 'build');
const latestDest = path.join(versionsDir, 'build_Latest');
for (const outputDir of [extensionBuildRoot, latestDest]) {
  if (fs.existsSync(outputDir)) {
    throw new Error(`NATIVE_BUILD_OUTPUT_PRESENT ${outputDir}: remove it from WSL before building (bash captureExtensionBuild/build-windows-from-wsl.sh does); this build never deletes executed outputs from Windows.`);
  }
}

// Ensure buildVersions directory exists
fs.mkdirSync(versionsDir, { recursive: true });

verifyCaptureDependencies();
compileShader();

['configure', 'build'].forEach(runNodeGyp);

// Check build output exists
if (!fs.existsSync(buildDir)) {
  console.error(`Build output not found at ${buildDir}`);
  process.exit(1);
}


// Copy the compiled shaders into build/Release so the addon can find them at runtime
for (const shaderOutput of shaderOutputs) {
  const csoSource = path.join(extensionDir, shaderOutput);
  const csoBuildDest = path.join(buildDir, shaderOutput);
  assertNonEmptyRegularFile(csoSource, `Compiled shader ${shaderOutput}`);
  fs.copyFileSync(csoSource, csoBuildDest);
  assertNonEmptyRegularFile(csoBuildDest, `Staged shader ${shaderOutput}`);
  console.log(`Copied ${shaderOutput} to ${csoBuildDest}`);
}

for (const shaderOutput of shaderOutputs) {
  assertNonEmptyRegularFile(
    path.join(buildDir, shaderOutput),
    `Staged shader ${shaderOutput}`
  );
}

fs.mkdirSync(latestDest);
copyDir(buildDir, latestDest);
for (const shaderOutput of shaderOutputs) {
  assertNonEmptyRegularFile(path.join(latestDest, shaderOutput), `Published shader ${shaderOutput}`);
}

console.log('C++ addon built and copied successfully.');
