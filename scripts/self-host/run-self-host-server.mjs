import fs from 'fs';
import { spawn } from 'child_process';
import { pathToFileURL } from 'url';
import {
  ensureSelfHostedTlsStartupPreflight,
  shouldRunTlsAutomationBeforeServerStart
} from '../../mediasoupServer/lib/selfHosted/tlsStartupPreflight.js';
import { sweepOrphanedSelfHostWorkers } from '../../mediasoupServer/lib/selfHosted/mediasoupWorkerOrphanPreflight.js';
import { finishWindowsConfigurationPublication } from '../../mediasoupServer/lib/selfHosted/windowsConfigurationPublication.js';
import { readSelfHostedServerEnv } from '../../mediasoupServer/lib/selfHosted/serverEnvStore.js';

export function readServiceMetadata(serviceConfigPath) {
  const read = () => JSON.parse(fs.readFileSync(serviceConfigPath, 'utf8'));
  const metadata = read();
  if (metadata.platform === 'windows' && finishWindowsConfigurationPublication(metadata.paths.DATA_ROOT, 'startup')) return read();
  return metadata;
}

export function buildLaunchEnvironment(metadata, baseEnv = process.env) {
  return {
    ...baseEnv,
    ...readSelfHostedServerEnv(metadata.bootstrap.envFilePath),
    ...metadata.launch.environment
  };
}

export async function ensureTlsBeforeServerStart(env, options = {}) {
  const result = await ensureSelfHostedTlsStartupPreflight(env, options);
  if (result.ran) {
    console.log('[self-host] TLS certificate files are ready; starting server.');
  }
  return result;
}

export {
  shouldRunTlsAutomationBeforeServerStart
};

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

export async function main(argv = process.argv.slice(2), baseEnv = process.env) {
  const args = parseArgv(argv);
  const serviceConfigPath = args['service-config'] || args.serviceConfig;

  if (!serviceConfigPath) {
    throw new Error('Missing required --service-config argument.');
  }

  const metadata = readServiceMetadata(serviceConfigPath);
  const launchEnv = buildLaunchEnvironment(metadata, baseEnv);
  await ensureTlsBeforeServerStart(launchEnv);
  await sweepOrphanedSelfHostWorkers({ stage: 'launcher-preflight', env: launchEnv });
  if (args['preflight-only'] || args.preflightOnly) {
    return;
  }

  const child = spawn(
    metadata.launch.serverCommand,
    metadata.launch.serverArgs || [],
    {
      cwd: metadata.launch.serverWorkingDirectory || metadata.launch.workingDirectory,
      env: launchEnv,
      stdio: 'inherit'
    }
  );

  const forwardSignal = (signal) => {
    if (!child.killed) {
      child.kill(signal);
    }
  };

  process.on('SIGINT', forwardSignal);
  process.on('SIGTERM', forwardSignal);

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }

    process.exit(code ?? 0);
  });

  child.on('error', (error) => {
    console.error(`Failed to start self-host server process: ${error.message}`);
    process.exit(1);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Failed to launch self-host server: ${error.message}`);
    process.exit(1);
  });
}
