#!/usr/bin/env node
import childProcess from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SELF_HOST_CONTRACT, canonicalPaths, ensureDir } from './self-host-contract.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

function splitArgs(argv) {
  const helper = {
    composeUp: 'no',
    image: 'speakeasy-mediasoup-server:latest',
    composeFile: null,
    installRoot: SELF_HOST_CONTRACT.installRoot,
    dataRoot: path.join(REPO_ROOT, 'dist', 'self-host-linux', 'docker-state')
  };
  const bootstrapArgs = [];

  for (const arg of argv) {
    if (arg === '--compose-up') {
      helper.composeUp = 'yes';
    } else if (arg.startsWith('--compose-up=')) {
      helper.composeUp = arg.slice('--compose-up='.length);
    } else if (arg.startsWith('--image=')) {
      helper.image = arg.slice('--image='.length);
    } else if (arg.startsWith('--compose-file=')) {
      helper.composeFile = arg.slice('--compose-file='.length);
    } else if (arg.startsWith('--install-root=')) {
      helper.installRoot = arg.slice('--install-root='.length);
      bootstrapArgs.push(arg);
    } else if (arg.startsWith('--data-root=')) {
      helper.dataRoot = arg.slice('--data-root='.length);
      bootstrapArgs.push(arg);
    } else {
      bootstrapArgs.push(arg);
    }
  }

  return { helper, bootstrapArgs };
}

function run(command, args, options = {}) {
  const result = childProcess.spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ?? process.env,
    stdio: options.stdio ?? 'inherit',
    encoding: 'utf8'
  });
  if (result.error) {
    throw result.error;
  }
  return result.status ?? 0;
}

function bootstrapValue(args, key) {
  const prefix = `--${key}=`;
  const valueArg = args.find((arg) => arg.startsWith(prefix));
  return valueArg ? valueArg.slice(prefix.length) : null;
}

function bootstrapHasFlag(args, flag) {
  return args.includes(`--${flag}`);
}

function bootstrapMode(args) {
  return bootstrapValue(args, 'mode') || 'guided';
}

function quoteYaml(value) {
  return JSON.stringify(String(value));
}

async function writeComposeFile({ image, composeFile, paths }) {
  await ensureDir(path.dirname(composeFile));
  try {
    await fs.access(paths.envPath);
  } catch {
    await fs.writeFile(paths.envPath, '', { mode: 0o640 });
  }
  const compose = `services:
  speakeasy-self-host:
    image: ${quoteYaml(image)}
    pull_policy: never
    network_mode: host
    restart: unless-stopped
    environment:
      SPEAKEASY_HOME: ${quoteYaml(paths.dataRoot)}
      SELFHOST_ENV_FILE: ${quoteYaml(paths.envPath)}
    user: "1000:1000"
    env_file:
      - ${quoteYaml(paths.envPath)}
    volumes:
      - ${quoteYaml(`${paths.dataRoot}:${paths.dataRoot}`)}
      - ${quoteYaml(`${paths.configRoot}:${paths.configRoot}:ro`)}
    working_dir: /app/mediasoupServer
    command: ["node", "server.js"]
  speakeasy-certbot:
    image: ${quoteYaml(image)}
    pull_policy: never
    network_mode: host
    user: "0:0"
    volumes:
      - ${quoteYaml(`${paths.dataRoot}:${paths.dataRoot}`)}
      - ${quoteYaml(`${paths.configRoot}:${paths.configRoot}:ro`)}
      - ${quoteYaml(`${paths.controlRoot}:${paths.controlRoot}`)}
    working_dir: /app
    entrypoint: ["certbot"]
`;
  await fs.writeFile(composeFile, compose, { mode: 0o640 });
}

export function resolveDockerComposeFile(paths, requestedComposeFile = null) {
  const composeFile = path.resolve(paths.controlRoot, 'docker-compose.self-host.yml');
  if (requestedComposeFile !== null && path.resolve(requestedComposeFile) !== composeFile) {
    throw new Error('--compose-file must use the canonical privileged control path');
  }
  return composeFile;
}

async function main() {
  const { helper, bootstrapArgs } = splitArgs(process.argv.slice(2));
  const dryRun = bootstrapHasFlag(bootstrapArgs, 'dry-run');
  const paths = canonicalPaths({
    installRoot: helper.installRoot,
    dataRoot: helper.dataRoot,
    toolRoot: REPO_ROOT
  });
  const composeFile = resolveDockerComposeFile(paths, helper.composeFile);

  await ensureDir(helper.dataRoot);
  await writeComposeFile({
    image: helper.image,
    composeFile,
    paths
  });
  if (bootstrapMode(bootstrapArgs) === 'guided') {
    const sysctlArgs = [
      path.join(REPO_ROOT, 'scripts', 'self-host', 'apply-linux-sysctl-tuning.mjs')
    ];
    if (bootstrapHasFlag(bootstrapArgs, 'dry-run')) {
      sysctlArgs.push(
        '--dry-run',
        `--target=${path.join(helper.dataRoot, 'sysctl.d', '99-webrtc-tuning.conf')}`
      );
    }
    const sysctlExit = run(process.execPath, sysctlArgs);
    if (sysctlExit !== 0) {
      process.exit(sysctlExit);
    }
    const clockArgs = [path.join(REPO_ROOT, 'scripts', 'self-host', 'wsl-clock-sync.mjs')];
    if (bootstrapHasFlag(bootstrapArgs, 'dry-run')) {
      clockArgs.push('--dry-run', `--target=${path.join(helper.dataRoot, 'chrony', 'conf.d', 'speakeasy-hyperv-phc.conf')}`);
    }
    const clockExit = run(process.execPath, clockArgs);
    if (clockExit !== 0) {
      process.exit(clockExit);
    }
  }
  const bootstrapExit = run(process.execPath, [
    path.join(REPO_ROOT, 'scripts', 'self-host', 'bootstrap-self-host-linux.mjs'),
    `--install-root=${helper.installRoot}`,
    `--data-root=${helper.dataRoot}`,
    `--tool-root=${REPO_ROOT}`,
    '--certbot-runner=docker',
    `--docker-compose-file=${composeFile}`,
    '--docker-certbot-service=speakeasy-certbot',
    '--container-tool-root=/app',
    ...bootstrapArgs
  ]);
  if (bootstrapExit !== 0) {
    process.exit(bootstrapExit);
  }

  if (helper.composeUp !== 'yes' && helper.composeUp !== 'no') {
    throw new Error('--compose-up must be yes or no');
  }

  if (helper.composeUp === 'yes') {
    if (!dryRun && run('docker', ['image', 'inspect', helper.image], { stdio: 'pipe' }) !== 0) {
      throw new Error(`BLOCKER: local Docker image ${helper.image} is not loaded. Load the offline image tar before running compose.`);
    }
    const composeExit = run('docker', ['compose', '-f', composeFile, 'up', '-d']);
    if (composeExit !== 0) {
      process.exit(composeExit);
    }
  }

  console.log(JSON.stringify({
    ok: true,
    dataRoot: helper.dataRoot,
    composeFile,
    image: helper.image,
    hostNetwork: true
  }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
}
