import path from 'path';
import { fileURLToPath } from 'url';
import { stageSelfHostedPayload } from '../../mediasoupServer/lib/selfHosted/packagedPayload.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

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
  console.log('Usage: node scripts/self-host/prepare-self-host-package.mjs [options]');
  console.log('Options:');
  console.log('  --platform=windows|linux      Target package platform. Defaults to the current platform.');
  console.log('  --output=/path                Alias for --output-root.');
  console.log('  --output-root=/path           Output root for the staged package.');
  console.log('  --install-root=/path          Override the staged install root.');
  console.log('  --server-runtime-dir=/path    Override the mediasoupServer runtime source tree.');
  console.log('  --node-runtime=/path          Bundled Node runtime to copy into the package.');
  console.log('  --winsw-exe=/path             Override the WinSW x64 service wrapper used for Windows staging.');
  console.log('  --wacs-exe=/path              Override the bundled win-acme executable used for Windows staging.');
  console.log('  --windows-acme-dir=/path      Override the bundled win-acme directory used for Windows staging.');
  console.log('  --npm-command=/path           Override the host npm executable used for prune --omit=dev.');
  console.log('  --windows-npm-command=/path   Override the Windows npm.cmd used for Windows target dependencies.');
  console.log('  --skip-prune                  Skip npm prune --omit=dev in the staged server tree.');
  console.log('  --json                        Print machine-readable JSON only.');
}

async function main() {
  const args = parseArgv(process.argv.slice(2));

  if (args.help) {
    printUsage();
    process.exit(0);
  }

  if (!args.json) {
    console.log('Preparing packaged self-host payload...');
  }

  const result = stageSelfHostedPayload({
    repoRoot,
    platform: args.platform,
    outputRoot: args.output || args['output-root'] || args.outputRoot,
    installRoot: args['install-root'] || args.installRoot,
    serverRuntimeRoot: args['server-runtime-dir'] || args.serverRuntimeDir,
    nodeRuntimePath: args['node-runtime'] || args.nodeRuntime,
    windowsServiceWrapperPath: args['winsw-exe'] || args.winswExe,
    windowsAcmeExecutablePath: args['wacs-exe'] || args.wacsExe,
    windowsAcmeClientDir: args['windows-acme-dir'] || args.windowsAcmeDir,
    npmCommand: args['npm-command'] || args.npmCommand,
    windowsNpmCommand: args['windows-npm-command'] || args.windowsNpmCommand,
    pruneDependencies: !(args['skip-prune'] || args.skipPrune)
  });

  if (args.json) {
    console.log(JSON.stringify({
      platform: result.platform,
      outputRoot: result.outputRoot,
      installRoot: result.installRoot,
      appRoot: result.appRoot,
      manifestPath: result.manifestPath,
      nodeRuntimePath: result.manifest.nodeRuntime.targetPath,
      serverRuntimeRoot: result.manifest.serverRuntimeRoot,
      prunedDevDependencies: result.manifest.prunedDevDependencies
    }, null, 2));
    return;
  }

  console.log('Packaged self-host payload prepared.');
  console.log(`Platform: ${result.platform}`);
  console.log(`Output root: ${result.outputRoot}`);
  console.log(`Install root: ${result.installRoot}`);
  console.log(`App root: ${result.appRoot}`);
  console.log(`Server runtime: ${result.manifest.serverRuntimeRoot}`);
  console.log(`Bundled node: ${result.manifest.nodeRuntime.targetPath}`);
  console.log(`Pruned dev dependencies: ${result.manifest.prunedDevDependencies ? 'yes' : 'no'}`);
  console.log(`Manifest: ${result.manifestPath}`);
}

main().catch((error) => {
  console.error(`Failed to prepare packaged self-host payload: ${error.message}`);
  process.exit(1);
});
