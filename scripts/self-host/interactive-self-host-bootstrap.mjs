import { DEFAULT_WIN_ACME_RELATIVE_PATH } from '../../mediasoupServer/lib/selfHosted/windowsAcmeClient.js';
import { finishWindowsConfigurationPublication } from '../../mediasoupServer/lib/selfHosted/windowsConfigurationPublication.js';
import { spawn, execFileSync } from 'child_process';
import path from 'path';
import readline from 'readline/promises';
import { fileURLToPath, pathToFileURL } from 'url';
import { bootstrapPackagedSelfHost, getDefaultRuntimeProfilePath, loadPackagedRuntimeProfile, resolveDefaultRootOverrides } from '../../mediasoupServer/lib/selfHosted/packagedRuntime.js';
import { readSavedBootstrapState } from '../../mediasoupServer/lib/selfHostedBootstrap.js';
import { getSelfHostedRuntimePaths, SELF_HOST_FLAG_ENV_KEY, SELF_HOST_HOME_ENV_KEY } from '../../mediasoupServer/lib/selfHostedRuntimePaths.js';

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

function assertNoDirectSecretArguments(args) {
  const rejectedKey = ['admin-password', 'adminPassword', 'ddns-token', 'ddnsToken']
    .find((key) => Object.prototype.hasOwnProperty.call(args, key));
  if (rejectedKey) {
    throw new Error(`--${rejectedKey} is not accepted; provide a secret file path`);
  }
}

function parseBoolean(value, fallback = false) {
  if (value == null || value === '') {
    return fallback;
  }

  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }

  return fallback;
}

function trimString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function resolveWindowsInstallRoots(args, { execFileSync, env, serviceName }) {
  const installRoot = trimString(args['windows-install-root']);
  const dataRoot = trimString(args['windows-data-root']);
  if (installRoot && dataRoot) return { installRoot, dataRoot };
  const key = 'HKLM\\SOFTWARE\\SpeakeasySelfHost\\Services\\' + serviceName;
  let output;
  try {
    output = execFileSync('reg.exe', ['query', key, '/reg:64'], { encoding: 'utf8' });
  } catch (error) {
    if (error.status !== 1) throw error;
    const defaults = resolveDefaultRootOverrides('windows', env);
    return { installRoot: installRoot || defaults.installRoot, dataRoot: dataRoot || defaults.dataRoot };
  }
  const values = {};
  for (const match of output.matchAll(/^\s*(DataRoot|InstallRoot)\s+REG_SZ\s+(.+)$/gm)) {
    values[match[1]] = match[2].trim();
  }
  if (!values.DataRoot || !values.InstallRoot) throw new Error(`Speakeasy install record ${key} is malformed`);
  return { installRoot: installRoot || values.InstallRoot, dataRoot: dataRoot || values.DataRoot };
}

function readSavedInstallState(dataRoot) {
  return readSavedBootstrapState(getSelfHostedRuntimePaths({
    env: { [SELF_HOST_FLAG_ENV_KEY]: 'true', [SELF_HOST_HOME_ENV_KEY]: dataRoot },
    platform: process.platform
  }));
}

async function promptValue(rl, label, value, defaultValue = '', savedValue = '') {
  const currentValue = trimString(value);
  if (currentValue) {
    return currentValue;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    if (trimString(savedValue)) {
      return trimString(savedValue);
    }
    throw new Error(`Missing required ${label}. Pass it explicitly when not running interactively.`);
  }

  defaultValue = trimString(savedValue) || defaultValue;
  while (true) {
    const suffix = defaultValue ? ` [${defaultValue}]` : '';
    const answer = trimString(await rl.question(`${label}${suffix}: `));
    if (answer) {
      return answer;
    }
    if (defaultValue) {
      return defaultValue;
    }
  }
}

async function collectInputs(args, savedState, roots) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  try {
    const publicHostname = await promptValue(
      rl,
      'Public hostname',
      args['public-hostname'] || args.publicHostname,
      '',
      savedState?.domain?.host
    );
    const adminEmail = await promptValue(
      rl,
      'Admin email',
      args['admin-email'] || args.adminEmail,
      '',
      savedState?.admin?.email
    );
    const adminPasswordFile = trimString(args['admin-password-file'] || args.adminPasswordFile);
    const acmeEmail = await promptValue(
      rl,
      'ACME email',
      args['acme-email'] || args.acmeEmail,
      adminEmail,
      savedState?.tls?.email
    );
    const ddnsMode = trimString(args['ddns-mode'] || args.ddnsMode) || (savedState ? '' : 'managed-provider');
    const ddnsProvider = ddnsMode === 'managed-provider'
      ? await promptValue(
        rl,
        'DDNS provider',
        args['ddns-provider'] || args.ddnsProvider,
        'duckdns',
        savedState?.ddns?.mode === 'managed-provider' ? savedState.ddns.provider : ''
      )
      : trimString(args['ddns-provider'] || args.ddnsProvider);
    const ddnsHostname = await promptValue(
      rl,
      'DDNS hostname',
      args['ddns-hostname'] || args.ddnsHostname,
      publicHostname,
      savedState?.ddns?.hostname
    );
    const ddnsTokenFile = ddnsMode === 'managed-provider' && !savedState
      ? await promptValue(
        rl,
        'DDNS token file',
        args['ddns-token-file'] || args.ddnsTokenFile
      )
      : trimString(args['ddns-token-file'] || args.ddnsTokenFile);

    const routerAutoMapArg = args['router-auto-map-requested'] ?? args.routerAutoMapRequested;
    return {
      publicHostname,
      adminEmail,
      adminPasswordFile,
      acmeEmail,
      ddnsMode,
      ddnsProvider,
      ddnsHostname,
      ddnsTokenFile,
      routerAutoMapRequested: routerAutoMapArg === undefined ? (savedState ? null : true) : parseBoolean(routerAutoMapArg, true),
      registerService: parseBoolean(args['register-service'] || args.registerService, true),
      startService: parseBoolean(args['start-service'] || args.startService, true),
      windowsInstallRoot: roots.installRoot,
      windowsDataRoot: roots.dataRoot,
      serviceName: trimString(args['service-name'] || args.serviceName),
      serviceDisplayName: trimString(args['service-display-name'] || args.serviceDisplayName),
      serviceDescription: trimString(args['service-description'] || args.serviceDescription),
      serviceMetadataPath: trimString(args['service-metadata-path'] || args.serviceMetadataPath),
      tlsChallengeType: trimString(args['tls-challenge-type'] || args.tlsChallengeType),
      httpsPort: trimString(args['https-port'] || args.httpsPort),
      publicHttpsPort: trimString(args['public-https-port'] || args.publicHttpsPort),
      webrtcPort: trimString(args['webrtc-port'] || args.webrtcPort),
      mediaMinPort: trimString(args['media-min-port'] || args.mediaMinPort),
      mediaMaxPort: trimString(args['media-max-port'] || args.mediaMaxPort),
      includeTransportPortRanges: trimString(args['include-transport-port-ranges'] || args.includeTransportPortRanges)
    };
  } finally {
    rl.close();
  }
}

function buildPowerShellArgs(wrapperPath, inputs, { configureFirewall }) {
  const args = [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    wrapperPath,
    '-PublicHostname',
    inputs.publicHostname,
    '-AdminEmail',
    inputs.adminEmail,
    '-AcmeEmail',
    inputs.acmeEmail
  ];
  if (inputs.ddnsMode) { args.push('-DdnsMode', inputs.ddnsMode); }
  if (inputs.routerAutoMapRequested !== null) { args.push('-RouterAutoMapRequested', inputs.routerAutoMapRequested ? '1' : '0'); }
  if (inputs.ddnsProvider) {
    args.push('-DdnsProvider', inputs.ddnsProvider);
  }
  if (inputs.adminPasswordFile) {
    args.push('-AdminPasswordFile', inputs.adminPasswordFile);
  }
  if (inputs.ddnsHostname) {
    args.push('-DdnsHostname', inputs.ddnsHostname);
  }
  if (inputs.ddnsTokenFile) {
    args.push('-DdnsTokenFile', inputs.ddnsTokenFile);
  }
  if (inputs.tlsChallengeType) {
    args.push('-TlsChallengeType', inputs.tlsChallengeType);
  }
  if (inputs.httpsPort) {
    args.push('-HttpsPort', inputs.httpsPort);
  }
  if (inputs.publicHttpsPort) {
    args.push('-PublicHttpsPort', inputs.publicHttpsPort);
  }
  if (inputs.webrtcPort) {
    args.push('-WebRtcPort', inputs.webrtcPort);
  }
  if (inputs.mediaMinPort) {
    args.push('-MediaMinPort', inputs.mediaMinPort);
  }
  if (inputs.mediaMaxPort) {
    args.push('-MediaMaxPort', inputs.mediaMaxPort);
  }
  if (inputs.includeTransportPortRanges) {
    args.push('-IncludeTransportPortRanges', inputs.includeTransportPortRanges);
  }
  if (inputs.windowsInstallRoot) {
    args.push('-WindowsInstallRoot', inputs.windowsInstallRoot);
  }
  if (inputs.windowsDataRoot) {
    args.push('-WindowsDataRoot', inputs.windowsDataRoot);
  }
  if (inputs.serviceName) {
    args.push('-ServiceName', inputs.serviceName);
  }
  if (inputs.serviceDisplayName) {
    args.push('-ServiceDisplayName', inputs.serviceDisplayName);
  }
  if (inputs.serviceDescription) {
    args.push('-ServiceDescription', inputs.serviceDescription);
  }
  if (inputs.serviceMetadataPath) {
    args.push('-ServiceMetadataPath', inputs.serviceMetadataPath);
  }
  if (inputs.registerService) {
    args.push('-RegisterService');
  }
  if (inputs.startService) {
    args.push('-StartService');
  }
  if (configureFirewall) {
    args.push('-ConfigureFirewall');
  }

  return args;
}

function runCommand(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: 'inherit'
    });

    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (signal) reject(new Error(`Windows setup was interrupted by ${signal}`));
      else resolve(code);
    });
  });
}

function printUsage() {
  console.log('Usage: node scripts/self-host/interactive-self-host-bootstrap.mjs [options]');
  console.log('Options:');
  console.log('  --public-hostname=host');
  console.log('  --admin-email=user');
  console.log('  --admin-password-file=/path/to/secret.txt');
  console.log('  --acme-email=user');
  console.log('  --ddns-mode=managed-provider|bring-your-own-domain');
  console.log('  --ddns-provider=duckdns|dynv6|cloudflare|desec');
  console.log('  --ddns-hostname=host');
  console.log('  --ddns-token-file=/path/to/secret.txt');
  console.log('  --tls-challenge-type=dns-01|http-01');
  console.log('  --https-port=port');
  console.log('  --public-https-port=port');
  console.log('  --webrtc-port=port');
  console.log('  --media-min-port=port');
  console.log('  --media-max-port=port');
  console.log('  --include-transport-port-ranges=true|false');
  console.log('  --router-auto-map-requested=true|false');
  console.log('  --register-service=true|false');
  console.log('  --start-service=true|false');
  console.log('  --configure-firewall');
  console.log('  --powershell-bin=/path/to/powershell.exe');
  console.log('  --json');
}

async function main() {
  const args = parseArgv(process.argv.slice(2));
  assertNoDirectSecretArguments(args);

  if (args.help) {
    printUsage();
    process.exit(0);
  }

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const wrapperPath = path.join(scriptDir, 'bootstrap-self-host-win.ps1');
  const powershellBin = trimString(args['powershell-bin'] || args.powershellBin) || 'powershell.exe';
  const serviceName = trimString(args['service-name']) || 'SpeakeasySelfHost';
  const roots = resolveWindowsInstallRoots(args, { execFileSync, env: process.env, serviceName });
  if (!args['validate-configuration'] && !args['upgrade-publication']) {
    finishWindowsConfigurationPublication(roots.dataRoot, 'recover-bootstrap');
  }
  const savedState = readSavedInstallState(roots.dataRoot);
  if ((args['validate-configuration'] || args['upgrade-publication']) && !savedState) {
    throw new Error('The saved community configuration is missing');
  }
  const inputs = await collectInputs(args, savedState, roots);
  if (args['validate-configuration']) {
    await bootstrapPackagedSelfHost({
      ...inputs,
      validateOnly: true,
      profile: loadPackagedRuntimeProfile(getDefaultRuntimeProfilePath('windows')),
      serviceName,
      installRoot: roots.installRoot,
      dataRoot: roots.dataRoot,
      appRoot: path.join(roots.installRoot, 'app'),
      windowsAcmeTemplatePath: path.join(roots.installRoot, 'next', DEFAULT_WIN_ACME_RELATIVE_PATH),
      autoMapRequested: inputs.routerAutoMapRequested
    });
    return;
  }
  const powershellArgs = buildPowerShellArgs(wrapperPath, inputs, { configureFirewall: args['configure-firewall'] === true });

  if (args['upgrade-publication']) powershellArgs.push('-UpgradePublication');

  if (args.json) {
    console.log(JSON.stringify({
      powershellBin,
      wrapperPath,
      inputs,
      powershellArgs
    }, null, 2));
    return;
  }

  const exitCode = await runCommand(powershellBin, powershellArgs);
  process.exit(exitCode);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Failed to run interactive self-host bootstrap: ${error.message}`);
    process.exit(1);
  });
}
