import fs from 'fs';
import { finishWindowsConfigurationPublication, publishWindowsConfiguration } from './windowsConfigurationPublication.js';
import dgram from 'dgram';
import net from 'net';
import path from 'path';
import { fileURLToPath } from 'url';
import { prepareSelfHostedBootstrapArtifacts, readSavedBootstrapState, resolveSelfHostedTlsChallengeType } from '../selfHostedBootstrap.js';
import { MEDIASOUP_DEFAULT_WEBRTC_PORT } from '../mediasoupPortPlan.js';
import { getSelfHostedRuntimePaths } from '../selfHostedRuntimePaths.js';
import {
  getBundledNodeRelativePath,
  normalizePackagedPlatform,
  resolveBundledNodeExecutable
} from './bundledNodeRuntime.js';
import {
  DEFAULT_WINSW_RELATIVE_PATH,
  readWindowsServicePolicy,
  renderWindowsServiceWrapperXml
} from './windowsServiceWrapper.js';
import {
  DEFAULT_WIN_ACME_EXECUTABLE_NAME,
  DEFAULT_WIN_ACME_RELATIVE_PATH,
  prepareWindowsAcmeRuntimeBundle,
  resolveBundledWindowsAcmeExecutable,
  verifyWindowsAcmeExecutableDigest
} from './windowsAcmeClient.js';
import {
  applyWindowsSecretDirectoryAcl,
  writeSecretFile as writeExactSecretFile
} from './secretFileAcl.js';

const DEFAULT_SERVICE_METADATA_FILE = 'service-config.json';
const DEFAULT_LAUNCHER_SCRIPT_RELATIVE_PATH = path.join('scripts', 'self-host', 'run-self-host-server.mjs');
const DEFAULT_SERVER_SCRIPT_RELATIVE_PATH = path.join('mediasoupServer', 'server.js');
const DEFAULT_ACME_HTTP_PUBLIC_PORT = 80;
const DEFAULT_ACME_HTTP_LOCAL_PORT_CANDIDATES = Object.freeze([
  80,
  8080,
  8081,
  8082,
  8083,
  8084,
  8085,
  8086,
  8087,
  8088,
  8089,
  18080,
  18081,
  18082,
  18083,
  18084,
  18085,
  18086,
  18087,
  18088,
  18089
]);
const DEFAULT_FASTIFY_LOCAL_PORT_CANDIDATES = Object.freeze([
  8443,
  9443,
  10443,
  11443,
  12443,
  13443,
  14443,
  15443,
  16443,
  17443,
  18443,
  19443,
  20443,
  21443,
  22443,
  23443,
  24443,
  25443,
  26443,
  27443,
  28443,
  29443,
  443,
  4443
]);
const DEFAULT_WEBRTC_LOCAL_PORT_CANDIDATES = Object.freeze([
  MEDIASOUP_DEFAULT_WEBRTC_PORT,
  45454,
  46464,
  47474,
  48484,
  49494,
  50444,
  51444,
  52444,
  53444
]);

function toIsoString(value = Date.now()) {
  return new Date(value).toISOString();
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function quoteWindowsArg(value) {
  const stringValue = String(value ?? '');
  if (!/[\s"]/u.test(stringValue)) {
    return stringValue;
  }

  return `"${stringValue.replace(/"/g, '\\"')}"`;
}

function buildWindowsBinPath(command, args = []) {
  return [command, ...args].map(quoteWindowsArg).join(' ');
}

function buildWindowsArgumentsText(args = []) {
  return args.map(quoteWindowsArg).join(' ');
}

function quoteSystemdArg(value) {
  const stringValue = String(value ?? '');
  if (!/[\s"]/u.test(stringValue)) {
    return stringValue;
  }

  return `"${stringValue.replace(/(["\\$`])/g, '\\$1')}"`;
}

function getRepoRootFromImportMetaUrl(importMetaUrl) {
  const filePath = fileURLToPath(importMetaUrl);
  return path.resolve(path.dirname(filePath), '..', '..', '..');
}

function normalizeCommandPath(value) {
  const stringValue = String(value ?? '').trim();

  if (!stringValue) {
    return stringValue;
  }

  if (path.isAbsolute(stringValue)) {
    return stringValue;
  }

  if (stringValue.includes(path.sep) || stringValue.includes('/') || stringValue.includes('\\')) {
    return path.resolve(stringValue);
  }

  return stringValue;
}

export function getDefaultBundledNodeRelativePath(platform) {
  return getBundledNodeRelativePath(platform);
}

export function resolvePackagedNodeExecutable(options = {}) {
  if (options.nodeExecutable) {
    return normalizeCommandPath(options.nodeExecutable);
  }

  const bundledNodePath = resolveBundledNodeExecutable(
    options.appRoot || options.resolvedPaths?.APP_ROOT,
    options.platform
  );
  if (bundledNodePath) {
    return bundledNodePath;
  }

  return normalizeCommandPath(options.fallbackNodeExecutable || process.execPath);
}

function expandProfileEnv(value, env = {}) {
  return String(value).replace(/%([^%]+)%/g, (_, key) => {
    return env[key] ?? env[key.toUpperCase()] ?? `%${key}%`;
  });
}

function isWindowsAbsolutePath(value) {
  const normalized = String(value || '');
  return /^[a-z]:[\\/]/iu.test(normalized) || normalized.startsWith('\\\\');
}

function getProfilePathModule(platform) {
  return normalizePackagedPlatform(platform) === 'windows' ? path.win32 : path.posix;
}

function getPathModuleForProfileValue(value, fallbackPathModule) {
  const normalized = String(value || '');
  if (isWindowsAbsolutePath(normalized)) {
    return path.win32;
  }
  if (normalized.startsWith('/')) {
    return path.posix;
  }
  return fallbackPathModule;
}

function resolveProfilePath(value, fallbackPathModule) {
  return getPathModuleForProfileValue(value, fallbackPathModule).resolve(String(value));
}

function resolvePathTokenGraph(pathDefinitions = {}, overrides = {}, env = {}, platform = process.platform) {
  const resolved = {};
  const pending = {
    ...pathDefinitions
  };
  const profilePathModule = getProfilePathModule(platform);

  for (const [token, overrideValue] of Object.entries(overrides)) {
    if (overrideValue) {
      resolved[token] = resolveProfilePath(overrideValue, profilePathModule);
    }
  }

  let progress = true;

  while (Object.keys(pending).length > 0 && progress) {
    progress = false;

    for (const [token, template] of Object.entries(pending)) {
      if (resolved[token]) {
        delete pending[token];
        progress = true;
        continue;
      }

      let candidate = expandProfileEnv(template, env);
      const referencedTokens = Array.from(candidate.matchAll(/<([A-Z_]+)>/g)).map((match) => match[1]);
      if (referencedTokens.some((reference) => !resolved[reference])) {
        continue;
      }

      for (const reference of referencedTokens) {
        candidate = candidate.replace(
          new RegExp(`<${escapeRegExp(reference)}>`, 'g'),
          resolved[reference]
        );
      }

      resolved[token] = resolveProfilePath(candidate, profilePathModule);
      delete pending[token];
      progress = true;
    }
  }

  if (Object.keys(pending).length > 0) {
    throw new Error(`Failed to resolve runtime path tokens: ${Object.keys(pending).join(', ')}`);
  }

  return resolved;
}

function normalizePort(value, fieldName) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new RangeError(`${fieldName} must be an integer between 1 and 65535.`);
  }
  return parsed;
}

function normalizePortCandidates(values = [], fieldName = 'port') {
  return Array.from(
    new Set(
      values
        .flatMap((value) => Array.isArray(value) ? value : [value])
        .filter((value) => value !== undefined && value !== null && value !== '')
        .map((value) => normalizePort(value, fieldName))
    )
  );
}

async function canListenOnTcpPort(options = {}) {
  const port = normalizePort(options.port, 'port');
  const host = String(options.host || '0.0.0.0');

  return await new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;

    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };

    server.once('error', () => {
      finish(false);
    });
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => finish(true));
    });
  });
}

async function canBindUdpPort(options = {}) {
  const port = normalizePort(options.port, 'port');
  const host = String(options.host || '0.0.0.0');

  return await new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;

    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        socket.close();
      } catch (_) {
        // Best-effort cleanup only.
      }
      resolve(result);
    };

    socket.once('error', () => {
      finish(false);
    });
    socket.bind({ port, address: host, exclusive: true }, () => {
      finish(true);
    });
  });
}

async function resolveAcmeHttpPortSelection(options = {}) {
  const explicitLocalPort = options.acmeHttpLocalPort ?? options.httpChallengePort;
  if (explicitLocalPort != null && explicitLocalPort !== '') {
    const normalizedLocalPort = normalizePort(explicitLocalPort, 'acmeHttpLocalPort');
    return {
      localPort: normalizedLocalPort,
      publicPort: DEFAULT_ACME_HTTP_PUBLIC_PORT,
      autoSelected: false,
      preferredPortAvailable: normalizedLocalPort === DEFAULT_ACME_HTTP_PUBLIC_PORT,
      candidatePorts: [normalizedLocalPort]
    };
  }

  const candidatePorts = normalizePortCandidates(
    options.acmeHttpLocalPortCandidates || DEFAULT_ACME_HTTP_LOCAL_PORT_CANDIDATES,
    'acmeHttpLocalPort'
  );
  const probe = options.checkLocalTcpPortAvailability || canListenOnTcpPort;
  const host = String(options.listenHost || '0.0.0.0');

  for (const candidatePort of candidatePorts) {

    const available = await probe({ port: candidatePort, host });
    if (available) {
      return {
        localPort: candidatePort,
        publicPort: DEFAULT_ACME_HTTP_PUBLIC_PORT,
        autoSelected: candidatePort !== DEFAULT_ACME_HTTP_PUBLIC_PORT,
        preferredPortAvailable: candidatePort === DEFAULT_ACME_HTTP_PUBLIC_PORT,
        candidatePorts
      };
    }
  }

  throw new Error(
    `No available local HTTP challenge port found. Tried: ${candidatePorts.join(', ')}`
  );
}

async function resolveFastifyPortSelection(options = {}) {
  const explicitLocalPort = options.fastifyListenPort ?? options.httpsPort;
  if (explicitLocalPort != null && explicitLocalPort !== '') {
    const normalizedLocalPort = normalizePort(explicitLocalPort, 'fastifyListenPort');
    const normalizedPublicPort = normalizePort(
      options.publicHttpsPort ?? options.httpsPublicPort ?? normalizedLocalPort,
      'publicHttpsPort'
    );

    return {
      localPort: normalizedLocalPort,
      publicPort: normalizedPublicPort,
      autoSelected: false,
      candidatePorts: [normalizedLocalPort]
    };
  }

  const candidatePorts = normalizePortCandidates(
    options.fastifyListenPortCandidates || DEFAULT_FASTIFY_LOCAL_PORT_CANDIDATES,
    'fastifyListenPort'
  );
  const probe = options.checkLocalTcpPortAvailability || canListenOnTcpPort;
  const host = String(options.listenHost || '0.0.0.0');

  for (const candidatePort of candidatePorts) {

    const available = await probe({ port: candidatePort, host });
    if (available) {
      return {
        localPort: candidatePort,
        publicPort: candidatePort,
        autoSelected: true,
        candidatePorts
      };
    }
  }

  throw new Error(
    `No available local HTTPS listen port found. Tried: ${candidatePorts.join(', ')}`
  );
}

async function resolveWebRtcPortSelection(options = {}) {
  const explicitLocalPort = options.mediasoupWebRtcPort ?? options.webrtcPort;
  if (explicitLocalPort != null && explicitLocalPort !== '') {
    const normalizedLocalPort = normalizePort(explicitLocalPort, 'mediasoupWebRtcPort');
    return {
      localPort: normalizedLocalPort,
      publicPort: normalizedLocalPort,
      autoSelected: false,
      candidatePorts: [normalizedLocalPort]
    };
  }

  const candidatePorts = normalizePortCandidates(
    options.webRtcPortCandidates || DEFAULT_WEBRTC_LOCAL_PORT_CANDIDATES,
    'mediasoupWebRtcPort'
  );
  const tcpProbe = options.checkLocalTcpPortAvailability || canListenOnTcpPort;
  const udpProbe = options.checkLocalUdpPortAvailability || canBindUdpPort;
  const host = String(options.listenHost || '0.0.0.0');

  for (const candidatePort of candidatePorts) {

    const [tcpAvailable, udpAvailable] = await Promise.all([
      tcpProbe({ port: candidatePort, host }),
      udpProbe({ port: candidatePort, host })
    ]);

    if (tcpAvailable && udpAvailable) {
      return {
        localPort: candidatePort,
        publicPort: candidatePort,
        autoSelected: true,
        candidatePorts
      };
    }
  }

  throw new Error(
    `No available local WebRTC port found. Tried: ${candidatePorts.join(', ')}`
  );
}

function getPathOverrides(options = {}) {
  return {
    INSTALL_ROOT: options.installRoot,
    APP_ROOT: options.appRoot,
    DATA_ROOT: options.dataRoot,
    CONFIG_ROOT: options.configRoot,
    LOG_ROOT: options.logRoot,
    CERT_ROOT: options.certRoot,
    DATABASE_ROOT: options.databaseRoot,
    SERVICE_ROOT: options.serviceRoot
  };
}

export function resolvePackagedRuntimeProfilePaths(profile, options = {}) {
  if (!profile?.paths) {
    throw new TypeError('A runtime profile with a paths map is required.');
  }

  return resolvePathTokenGraph(
    profile.paths,
    getPathOverrides(options),
    options.env || process.env,
    profile.platform
  );
}

export function ensurePackagedRuntimeDirectories(resolvedPaths = {}, options = {}) {
  if (typeof options.platform !== 'string') {
    throw new TypeError('platform is required.');
  }
  const windows = normalizePackagedPlatform(options.platform) === 'windows';

  for (const token of ['DATA_ROOT', 'CONFIG_ROOT', 'LOG_ROOT', 'CERT_ROOT', 'DATABASE_ROOT', 'SERVICE_ROOT']) {
    if (resolvedPaths[token]) {
      fs.mkdirSync(resolvedPaths[token], { recursive: true });
      if (windows) {
        applyWindowsSecretDirectoryAcl(resolvedPaths[token], {
          execFileSyncImpl: options.execFileSyncImpl,
          powershellCommand: options.powershellCommand,
          serviceAccount: options.serviceAccount
        });
      }
    }
  }

  return resolvedPaths;
}

export function createSelfHostSystemdUnit(metadata) {
  const launch = metadata.launch;
  const execStartParts = [launch.launcherCommand, ...launch.launcherArgs].map(quoteSystemdArg).join(' ');
  const envLines = Object.entries(launch.environment || {})
    .map(([key, value]) => `Environment=${quoteSystemdArg(`${key}=${value}`)}`);

  return [
    '[Unit]',
    `Description=${metadata.service.displayName}`,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${quoteSystemdArg(launch.workingDirectory)}`,
    ...envLines,
    `ExecStart=${execStartParts}`,
    'Restart=always',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    ''
  ].join('\n');
}

export function buildPackagedServiceMetadata(options = {}) {
  const profile = options.profile;
  const resolvedPaths = options.resolvedPaths;
  const bootstrapArtifacts = options.bootstrapArtifacts;

  if (!profile?.service) {
    throw new TypeError('A runtime profile with service configuration is required.');
  }

  const resolvedService = {
    ...profile.service,
    name: options.serviceName || profile.service.name,
    displayName: options.serviceDisplayName || profile.service.displayName || profile.service.name,  
    description: options.serviceDescription || profile.service.description || 'Speakeasy self-host server',  
    account: normalizePackagedPlatform(profile.platform) === 'windows' ? 'LocalSystem' : null,
    user: options.serviceUser || profile.service.user || null,  
    group: options.serviceGroup || profile.service.group || null,  
    restart: options.serviceRestart || profile.service.restart || 'on-failure',  
    startMode: options.serviceStartMode || profile.service.startMode
  };
  const serviceConfigPath = path.resolve(options.serviceMetadataPath || path.join(resolvedPaths.SERVICE_ROOT, DEFAULT_SERVICE_METADATA_FILE));
  const launcherScriptPath = path.resolve(
    options.launcherScriptPath || path.join(resolvedPaths.APP_ROOT, DEFAULT_LAUNCHER_SCRIPT_RELATIVE_PATH)
  );
  const serverScriptPath = path.resolve(
    options.serverScriptPath || path.join(resolvedPaths.APP_ROOT, DEFAULT_SERVER_SCRIPT_RELATIVE_PATH)
  );
  const launcherCommand = resolvePackagedNodeExecutable({
    nodeExecutable: options.nodeExecutable,
    appRoot: resolvedPaths.APP_ROOT,
    platform: profile.platform,
    fallbackNodeExecutable: options.fallbackNodeExecutable || process.execPath
  });
  const launchEnvironment = {
    SPEAKEASY_SELF_HOST: 'true',
    SPEAKEASY_HOME: resolvedPaths.DATA_ROOT,
    SPEAKEASY_SELF_HOST_SERVICE: 'true',
    SPEAKEASY_APP_ROOT: resolvedPaths.APP_ROOT,
    SELFHOST_ENV_FILE: bootstrapArtifacts.runtimePaths.envFilePath
  };
  const windowsAcmeExecutablePath = normalizePackagedPlatform(profile.platform) === 'windows'
    ? (
      options.windowsAcmeExecutablePath ||
      resolveBundledWindowsAcmeExecutable(resolvedPaths.APP_ROOT)
    )
    : null;
  if (windowsAcmeExecutablePath) {
    launchEnvironment.SELFHOST_WINDOWS_ACME_PATH = windowsAcmeExecutablePath;
  }
  const launcherArgs = [
    launcherScriptPath,
    `--service-config=${serviceConfigPath}`
  ];
  const childBinPath = buildWindowsBinPath(launcherCommand, launcherArgs);
  const windowsServiceWrapperTemplatePath = path.resolve(
    options.windowsServiceWrapperTemplatePath || path.join(resolvedPaths.APP_ROOT, DEFAULT_WINSW_RELATIVE_PATH)
  );
  const windowsServiceWrapperExecutablePath = path.resolve(
    options.windowsServiceWrapperExecutablePath || path.join(resolvedPaths.SERVICE_ROOT, `${resolvedService.name}.exe`)
  );
  const windowsServiceWrapperConfigPath = path.resolve(
    options.windowsServiceWrapperConfigPath || path.join(resolvedPaths.SERVICE_ROOT, `${resolvedService.name}.xml`)
  );
  const windowsServiceWrapperConfigContents = normalizePackagedPlatform(profile.platform) === 'windows'
    ? renderWindowsServiceWrapperXml({
      serviceId: resolvedService.name,
      serviceName: resolvedService.displayName,
      serviceDescription: resolvedService.description,
      executable: launcherCommand,
      arguments: buildWindowsArgumentsText(launcherArgs),
      workingDirectory: path.dirname(serverScriptPath),
      startMode: resolvedService.startMode,
      logPath: resolvedPaths.LOG_ROOT,
      environment: launchEnvironment
    })
    : null;
  const windowsServiceBinPath = normalizePackagedPlatform(profile.platform) === 'windows'
    ? windowsServiceWrapperExecutablePath
    : childBinPath;

  const metadata = {
    schemaVersion: 1,
    contractId: 'speakeasy-self-host-service-metadata',
    generatedAt: toIsoString(options.now),
    profileId: profile.profileId,
    platform: profile.platform,
    service: resolvedService,
    paths: resolvedPaths,
    bootstrap: {
      envFilePath: bootstrapArtifacts.runtimePaths.envFilePath,
      bootstrapConfigPath: bootstrapArtifacts.runtimePaths.bootstrapConfigPath,
      ddnsStatePath: bootstrapArtifacts.runtimePaths.ddnsStatePath,
      tlsStatePath: bootstrapArtifacts.runtimePaths.tlsStatePath,
      portStatePath: bootstrapArtifacts.runtimePaths.portStatePath
    },
    runtime: {
      nodeExecutablePath: launcherCommand,
      nodeExecutableRelativePath: path.relative(resolvedPaths.APP_ROOT, launcherCommand),
      windowsAcmeExecutablePath,
      windowsAcmeExecutableRelativePath: windowsAcmeExecutablePath
        ? path.relative(resolvedPaths.APP_ROOT, windowsAcmeExecutablePath)
        : null
    },
    launch: {
      launcherCommand,
      launcherArgs,
      environment: launchEnvironment,
      workingDirectory: path.dirname(serverScriptPath),
      serverCommand: launcherCommand,
      serverArgs: [serverScriptPath],
      serverWorkingDirectory: path.dirname(serverScriptPath),
      logDirectory: resolvedPaths.LOG_ROOT
    },
    registration: {
      windows: {
        createCommand: `${quoteWindowsArg(windowsServiceWrapperExecutablePath)} install`,
        installCommand: `${quoteWindowsArg(windowsServiceWrapperExecutablePath)} install`,
        uninstallCommand: `${quoteWindowsArg(windowsServiceWrapperExecutablePath)} uninstall`,
        startCommand: `${quoteWindowsArg(windowsServiceWrapperExecutablePath)} start`,
        stopCommand: `${quoteWindowsArg(windowsServiceWrapperExecutablePath)} stop`,
        stopWaitCommand: `${quoteWindowsArg(windowsServiceWrapperExecutablePath)} stopwait`,
        statusCommand: `${quoteWindowsArg(windowsServiceWrapperExecutablePath)} status`,
        binPath: windowsServiceBinPath,
        childBinPath,
        wrapperTemplatePath: windowsServiceWrapperTemplatePath,
        wrapperExecutablePath: windowsServiceWrapperExecutablePath,
        wrapperConfigPath: windowsServiceWrapperConfigPath,
        wrapperConfigContents: windowsServiceWrapperConfigContents
      },
      linux: {
        unitPath: options.serviceUnitPath || path.join(resolvedPaths.SERVICE_ROOT, resolvedService.name),
        installPath: path.join('/etc/systemd/system', resolvedService.name),
        unitContents: null
      }
    }
  };

  metadata.registration.linux.unitContents = createSelfHostSystemdUnit(metadata);
  metadata.service.unitPath = metadata.registration.linux.unitPath;
  metadata.service.installPath = metadata.registration.linux.installPath;
  metadata.service.execStart = [
    metadata.launch.launcherCommand,
    ...metadata.launch.launcherArgs
  ].map(quoteSystemdArg).join(' ');
  metadata.service.workingDirectory = metadata.launch.workingDirectory;
  metadata.service.binPath = windowsServiceBinPath;
  metadata.binPath = windowsServiceBinPath;
  metadata.childBinPath = childBinPath;
  metadata.args = [...metadata.launch.launcherArgs];
  metadata.serviceName = metadata.service.name;
  metadata.displayName = metadata.service.displayName;
  metadata.description = metadata.service.description;
  metadata.workingDirectory = metadata.launch.workingDirectory;

  return {
    serviceConfigPath,
    metadata
  };
}

function writePackagedSecretFile(filePath, contents, options = {}) {
  writeExactSecretFile(filePath, contents, {
    platform: process.platform,
    execFileSyncImpl: options.execFileSyncImpl,
    powershellCommand: options.powershellCommand
  });
}

export function writePackagedServiceMetadata(options = {}, stage = file => file) {
  const { serviceConfigPath, metadata } = buildPackagedServiceMetadata(options);
  writePackagedSecretFile(stage(serviceConfigPath), `${JSON.stringify(metadata, null, 2)}\n`, options);
  if (normalizePackagedPlatform(metadata.platform) === 'windows') {
    writePackagedSecretFile(
      stage(metadata.registration.windows.wrapperConfigPath),
      metadata.registration.windows.wrapperConfigContents,
      options
    );
  }
  writePackagedSecretFile(
    stage(metadata.registration.linux.unitPath),
    metadata.registration.linux.unitContents,
    options
  );

  return {
    serviceConfigPath,
    metadata
  };
}

function mapBootstrapInput(options = {}) {
  return {
    domain: options.publicHostname,
    adminEmail: options.adminEmail,
    adminPassword: options.adminPassword,
    adminPasswordFile: options.adminPasswordFile,
    certbotEmail: options.acmeEmail,
    tlsProvider: options.tlsProvider,
    windowsAcmePath: options.windowsAcmePath,
    ddnsMode: options.ddnsMode,
    ddnsProvider: options.ddnsProvider,
    ddnsHostname: options.ddnsHostname,
    ddnsToken: options.ddnsToken,
    ddnsTokenFile: options.ddnsTokenFile,
    autoMapRequested: options.autoMapRequested,
    tlsChallengeType: options.tlsChallengeType,
    acmeHttpLocalPort: options.acmeHttpLocalPort,
    fastifyListenPort: options.httpsPort,
    publicHttpsPort: options.publicHttpsPort,
    mediasoupWebRtcPort: options.webrtcPort,
    mediasoupMinPort: options.mediaMinPort,
    mediasoupMaxPort: options.mediaMaxPort,
    includeTransportPortRanges: options.includeTransportPortRanges,
    betterAuthSecret: options.betterAuthSecret,
    databaseType: options.databaseType,
    databaseUrl: options.databaseUrl,
    postgresHost: options.postgresHost,
    postgresPort: options.postgresPort,
    postgresDatabase: options.postgresDatabase,
    postgresUser: options.postgresUser,
    postgresPassword: options.postgresPassword,
    postgresPasswordFile: options.postgresPasswordFile,
    postgresSslMode: options.postgresSslMode
  };
}

export function createPackagedRuntimeSummary(options = {}) {
  return {
    platform: options.profile.platform,
    profileId: options.profile.profileId,
    runtimeRoots: options.resolvedPaths,
    nodeExecutablePath: options.metadata.runtime?.nodeExecutablePath || options.metadata.launch.launcherCommand,
    windowsAcmeExecutablePath: options.metadata.runtime?.windowsAcmeExecutablePath || null,
    bootstrapConfigPath: options.bootstrapArtifacts.runtimePaths.bootstrapConfigPath,
    envFilePath: options.bootstrapArtifacts.runtimePaths.envFilePath,
    serviceMetadataPath: options.serviceConfigPath,
    linuxUnitPath: options.metadata.registration.linux.unitPath,
    windowsServiceCreateCommand: options.metadata.registration.windows.createCommand,
    publicHostname: options.bootstrapArtifacts.plan.publicHostname,
    publicHttpsPort: options.bootstrapArtifacts.plan.network.listen?.fastify?.publicPort ?? null,
    fastifyListenPort: options.bootstrapArtifacts.plan.network.listen?.fastify?.port ?? null,
    tlsChallengeType: options.bootstrapArtifacts.plan.tls?.challengeType ?? null,
    httpChallengeLocalPort: options.bootstrapArtifacts.plan.network.listen?.httpChallenge?.port ?? null,
    requiredPorts: options.bootstrapArtifacts.plan.network.requiredPortBindings.map((binding) => ({
      roleId: binding.roleId,
      protocol: binding.protocol,
      publicPort: binding.publicPort
    }))
  };
}

function assertDataRootOutsideAppRoot(resolvedPaths, platform) {
  const pathModule = getProfilePathModule(platform);
  const relativeDataRoot = pathModule.relative(resolvedPaths.APP_ROOT, resolvedPaths.DATA_ROOT);
  if (!(relativeDataRoot === '..'
    || relativeDataRoot.startsWith(`..${pathModule.sep}`)
    || pathModule.isAbsolute(relativeDataRoot))) {
    throw Object.assign(
      new Error(`Data root ${resolvedPaths.DATA_ROOT} is inside the replaceable application root ${resolvedPaths.APP_ROOT}; choose a data root outside it`),
      { code: 'SELF_HOST_DATA_ROOT_INSIDE_APP_ROOT' }
    );
  }
}

export async function bootstrapPackagedSelfHost(options = {}) {
  const profile = options.profile;
  const resolvedPaths = options.resolvedPaths || resolvePackagedRuntimeProfilePaths(profile, options);
  assertDataRootOutsideAppRoot(resolvedPaths, profile.platform);
  const windows = normalizePackagedPlatform(profile.platform) === 'windows';

  const env = {
    ...(options.env || process.env),
    SPEAKEASY_SELF_HOST: 'true',
    SPEAKEASY_HOME: resolvedPaths.DATA_ROOT
  };
  const runtimePaths = getSelfHostedRuntimePaths({
    env,
    platform: profile.platform
  });
  if (windows && !options.upgradePublication && !options.validateOnly) {
    finishWindowsConfigurationPublication(resolvedPaths.DATA_ROOT, 'recover-bootstrap');
  }
  const savedState = readSavedBootstrapState(runtimePaths);
  const savedListen = savedState?.network?.listen;
  const selectionOptions = {
    ...options,
    env,
    ddnsMode: options.ddnsMode || savedState?.ddns?.mode,
    ddnsProvider: options.ddnsProvider || savedState?.ddns?.provider,
    tlsChallengeType: options.tlsChallengeType || savedState?.tls?.challengeType,
    httpsPort: options.httpsPort || savedListen?.fastify?.port,
    publicHttpsPort: options.publicHttpsPort || savedListen?.fastify?.publicPort,
    webrtcPort: options.webrtcPort || savedListen?.mediasoupWebRtc?.port,
    acmeHttpLocalPort: options.acmeHttpLocalPort || savedListen?.httpChallenge?.port
  };
  const tlsChallengeType = resolveSelfHostedTlsChallengeType(selectionOptions, env);
  const fastifySelection = await resolveFastifyPortSelection(selectionOptions);
  const webRtcSelection = await resolveWebRtcPortSelection(selectionOptions);
  const acmeHttpSelection = tlsChallengeType === 'http-01'
    ? await resolveAcmeHttpPortSelection(selectionOptions)
    : {
      localPort: null,
      publicPort: null,
      autoSelected: false,
      preferredPortAvailable: false,
      candidatePorts: []
    };
  const bundledWindowsAcmeExecutablePath = windows
    ? (
      options.windowsAcmeExecutablePath ||
      resolveBundledWindowsAcmeExecutable(resolvedPaths.APP_ROOT)
    )
    : null;
  const bootstrapInput = mapBootstrapInput({
    ...options,
    tlsProvider: windows ? 'win-acme' : (options.tlsProvider || 'certbot'),
    tlsChallengeType,
    windowsAcmePath: windows
      ? path.join(options.windowsAcmeRuntimeRoot || runtimePaths.winAcmeDir, DEFAULT_WIN_ACME_EXECUTABLE_NAME)
      : bundledWindowsAcmeExecutablePath,
    acmeHttpLocalPort: acmeHttpSelection.localPort,
    httpsPort: fastifySelection.localPort,
    publicHttpsPort: fastifySelection.publicPort,
    webrtcPort: webRtcSelection.localPort
  });
  const bootstrapOptions = {
    env,
    selfHostedHome: resolvedPaths.DATA_ROOT,
    platform: profile.platform,
    execFileSyncImpl: options.execFileSyncImpl,
    powershellCommand: options.powershellCommand
  };
  const publishBootstrapArtifacts = options.bootstrapArtifactsWriter
    ? () => options.bootstrapArtifactsWriter(bootstrapInput, bootstrapOptions)
    : prepareSelfHostedBootstrapArtifacts(bootstrapInput, bootstrapOptions);
  const templateRoot = options.windowsAcmeTemplatePath ?? path.join(resolvedPaths.APP_ROOT, DEFAULT_WIN_ACME_RELATIVE_PATH);
  const queryPolicy = options.readWindowsServicePolicy ?? readWindowsServicePolicy;
  const servicePolicy = windows ? queryPolicy(resolvedPaths.DATA_ROOT, options.serviceName ?? profile.service.name) : null;
  const serviceStartMode = servicePolicy?.startMode ?? options.serviceStartMode;
  if (options.validateOnly) {
    if (windows) verifyWindowsAcmeExecutableDigest(path.join(templateRoot, DEFAULT_WIN_ACME_EXECUTABLE_NAME));
    return;
  }
  ensurePackagedRuntimeDirectories(resolvedPaths, {
    platform: profile.platform,
    execFileSyncImpl: options.execFileSyncImpl,
    powershellCommand: options.powershellCommand,
    serviceAccount: 'NT AUTHORITY\\SYSTEM'
  });
  const publish = async (stage) => {
    const bootstrapArtifacts = await publishBootstrapArtifacts(stage);
    const runtimeRoot = options.windowsAcmeRuntimeRoot ?? runtimePaths.winAcmeDir;
    const settingsPath = options.windowsAcmeSettingsPath ?? runtimePaths.winAcmeSettingsPath;
    const windowsAcmeRuntime = windows
      ? prepareWindowsAcmeRuntimeBundle({
        templateRoot,
        runtimeRoot,
        stage,
        settingsPath,
        clientName: options.windowsAcmeClientName || 'speakeasy-self-host',
        configurationPath: options.windowsAcmeConfigurationPath || runtimePaths.winAcmeConfigDir,
        logPath: options.windowsAcmeLogPath || runtimePaths.winAcmeLogsDir,
        pemFilesPath: options.windowsAcmePemFilesPath || runtimePaths.certsDir
      })
      : null;
    const { serviceConfigPath, metadata } = writePackagedServiceMetadata({
      ...options,
      serviceStartMode,
      profile,
      resolvedPaths,
      bootstrapArtifacts,
      windowsAcmeRuntime,
      windowsAcmeExecutablePath: windowsAcmeRuntime?.executablePath || bundledWindowsAcmeExecutablePath
    }, stage);

    return {
      profile,
      resolvedPaths,
      bootstrapArtifacts,
      windowsAcmeRuntime,
      serviceConfigPath,
      serviceMetadata: metadata,
      summary: createPackagedRuntimeSummary({
        profile,
        resolvedPaths,
        bootstrapArtifacts,
        serviceConfigPath,
        metadata,
        windowsAcmeRuntime
      })
    };
  };
  return windows
    ? publishWindowsConfiguration(resolvedPaths.DATA_ROOT, publish, options.upgradePublication === true)
    : publish(file => file);
}

export function loadPackagedRuntimeProfile(profilePath) {
  return JSON.parse(fs.readFileSync(profilePath, 'utf8'));
}

export function getDefaultRuntimeProfilePath(platform, repoRoot = getRepoRootFromImportMetaUrl(import.meta.url)) {
  if (normalizePackagedPlatform(platform) === 'windows') {
    return path.join(repoRoot, 'installer', 'self-host', 'windows', 'runtime-profile.json');
  }

  return path.join(repoRoot, 'installer', 'self-host', 'linux', 'runtime-profile.json');
}

export function resolveDefaultRootOverrides(platform, env = process.env) {
  if (normalizePackagedPlatform(platform) === 'windows') {
    return {
      installRoot: env.PROGRAMFILES ? path.join(env.PROGRAMFILES, 'Speakeasy Self Host') : undefined,
      dataRoot: env.PROGRAMDATA ? path.join(env.PROGRAMDATA, 'SpeakeasySelfHost') : undefined
    };
  }

  return {
    installRoot: '/opt/speakeasy-self-host',
    dataRoot: '/var/lib/speakeasy-self-host'
  };
}

export {
  DEFAULT_LAUNCHER_SCRIPT_RELATIVE_PATH,
  DEFAULT_SERVER_SCRIPT_RELATIVE_PATH,
  DEFAULT_SERVICE_METADATA_FILE,
  DEFAULT_WINSW_RELATIVE_PATH,
  normalizeCommandPath,
  quoteSystemdArg,
  quoteWindowsArg
};
