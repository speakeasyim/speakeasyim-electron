'use strict';

const fs = require('fs');
const path = require('path');
const { loadDeployEnvFile } = require('../deploy/deploy-env');
const {
  DEFAULT_CLIENT_PLATFORM_KEY,
  getClientPlatformManifest,
  getClientPublication,
  normalizeClientPlatformKey
} = require('./client-platform-manifest');
const { resolveClientInstallIdentity } = require('../../shared/clientInstallIdentity');
const {
  UPDATE_SIGNING_ENV_KEYS,
  loadWindowsSignaturePolicy,
  loadUpdateSigningIdentity
} = require('./update-artifact-authenticity');
const {
  UPDATE_AUTHENTICITY_SCHEMA_VERSION
} = require('../../js/updater/UpdateArtifactAuthenticity');
const linuxMediaDeps = require('../linux-media-deps.json');
const { getStockElectronManifestPath, resolveStockElectronRuntime } = require('../runtime/stock-electron-runtime');

const UPDATE_PLATFORM = 'win32';
const CONFIG_OUTPUT_PATH = path.join('build', 'electron-builder.update-config.json');
const LINUX_PACKAGE_MAINTAINER = 'Speakeasy IM <support@speakeasy.im>';
const CLIENT_PACKAGE_RUNTIME_FILES = Object.freeze([
  'package.json',
  'package-lock.json',
  'main.js',
  'preload.js',
  'renderer.js',
  'index.html',
  'assets/**/*',
  'auth/**/*',
  'electron-main/**/*',
  'js/**/*',
  'shared/**/*',
  'stylesheets/**/*',
  'vendor/**/*',
  'mediasoupServer/**/*',
  'node_modules/**/*'
]);
const CLIENT_PACKAGE_FILE_EXCLUDES = Object.freeze([
  '!**/.env',
  '!**/.env.*',
  '!.git',
  '!.git/**/*',
  '!.idea',
  '!.idea/**/*',
  '!build',
  '!build/**/*',
  '!buildVersions',
  '!buildVersions/**/*',
  '!certs',
  '!certs/**/*',
  '!data',
  '!data/**/*',
  '!dist',
  '!dist/**/*',
  '!docs',
  '!docs/**/*',
  '!installer',
  '!installer/**/*',
  '!logs',
  '!logs/**/*',
  '!mediasoup-bundle',
  '!mediasoup-bundle/**/*',
  '!mediasoupServer/build',
  '!mediasoupServer/build/**/*',
  '!mediasoupServer/certs',
  '!mediasoupServer/certs/**/*',
  '!mediasoupServer/coverage',
  '!mediasoupServer/coverage/**/*',
  '!mediasoupServer/data',
  '!mediasoupServer/data/**/*',
  '!mediasoupServer/node_modules',
  '!mediasoupServer/node_modules/**/*',
  '!mediasoupServer/tests',
  '!mediasoupServer/tests/**/*',
  '!native',
  '!native/**/*',
  '!node_modules/@electron/rebuild',
  '!node_modules/@electron/rebuild/**/*',
  '!node_modules/app-builder-bin',
  '!node_modules/app-builder-bin/**/*',
  '!node_modules/app-builder-lib',
  '!node_modules/app-builder-lib/**/*',
  '!node_modules/electron',
  '!node_modules/electron/**/*',
  '!node_modules/electron-builder',
  '!node_modules/electron-builder/**/*',
  '!node_modules/eslint',
  '!node_modules/eslint/**/*',
  '!node_modules/typescript',
  '!node_modules/typescript/**/*',
  '!out',
  '!out/**/*',
  '!captureExtensionBuild',
  '!captureExtensionBuild/**/*',
  '!tmp',
  '!tmp/**/*',
  '!test',
  '!test/**/*',
  '!scripts',
  '!scripts/**/*',
  '!user-data-*',
  '!user-data-*/**/*'
]);

const SIGNING_ENV_KEYS = Object.freeze([
  'WINDOWS_CERTIFICATE_FILE',
  'WINDOWS_SIGNTOOL_PATH',
  'WINDOWS_SIGN_WITH_PARAMS',
  'WINDOWS_SIGN_HOOK_MODULE_PATH',
  'CSC_LINK'
]);
const LOCAL_SIGNING_ENV_KEYS = Object.freeze([
  'WINDOWS_CERTIFICATE_FILE',
  'WINDOWS_CERTIFICATE_PASSWORD'
]);
const WINDOWS_SIGNING_IDENTITY_ENV_KEYS = Object.freeze([
  'WINDOWS_CERTIFICATE_FILE',
  'CSC_LINK'
]);
const RELEASE_MODES = Object.freeze([
  'production',
  'dev',
  'local'
]);

function getTrimmedEnv(env, key) {
  const value = env[key];
  if (typeof value !== 'string') {
    return '';
  }
  return value.trim();
}

function validateUpdateOrigin(rawOrigin) {
  if (typeof rawOrigin !== 'string' || rawOrigin.trim() === '') {
    throw new Error('SPEAKEASY_UPDATE_ORIGIN is required for client update releases');
  }

  let parsed;
  try {
    parsed = new URL(rawOrigin.trim());
  } catch (_error) {
    throw new Error('SPEAKEASY_UPDATE_ORIGIN must be a valid HTTPS origin');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('SPEAKEASY_UPDATE_ORIGIN must use HTTPS');
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('SPEAKEASY_UPDATE_ORIGIN must be an origin only, with no path, query, or hash');
  }

  return parsed.origin;
}

function deriveUpdateFeedUrl(origin, platformKey, identityKey) {
  const normalizedOrigin = validateUpdateOrigin(origin);
  const publication = getClientPublication(normalizeClientPlatformKey(platformKey), identityKey);
  return `${normalizedOrigin}${publication.updateFeedPath}`;
}

function deriveLinuxPackageHomepage(feedUrl) {
  return new URL(feedUrl).origin;
}

function createClientPackageFiles(baseFiles) {
  const includeFiles = Array.isArray(baseFiles) ? baseFiles : CLIENT_PACKAGE_RUNTIME_FILES;
  return [
    ...includeFiles,
    ...CLIENT_PACKAGE_FILE_EXCLUDES
  ];
}

function hasWindowsSigningEnv(env = process.env) {
  return WINDOWS_SIGNING_IDENTITY_ENV_KEYS.some((key) => getTrimmedEnv(env, key) !== '');
}

function enforceWindowsSigning(mode, policy, env) {
  if (policy.policy === 'none') return;
  const keys = mode === 'local' ? LOCAL_SIGNING_ENV_KEYS : WINDOWS_SIGNING_IDENTITY_ENV_KEYS;
  const present = mode === 'local' ? keys.every((key) => getTrimmedEnv(env, key)) : hasWindowsSigningEnv(env);
  if (!present) throw new Error(`Windows signature policy required needs signing identity: ${keys.join(', ')}`);
}

function createWindowsSigntoolOptions(env = process.env) {
  const options = {};
  const certificateFile = getTrimmedEnv(env, 'WINDOWS_CERTIFICATE_FILE');
  if (certificateFile) {
    options.certificateFile = certificateFile;
  }
  return options;
}

function normalizeReleaseMode(mode) {
  const normalized = typeof mode === 'string' && mode.trim() ? mode.trim() : 'production';
  if (!RELEASE_MODES.includes(normalized)) {
    throw new Error(`--mode must be one of: ${RELEASE_MODES.join(', ')}`);
  }
  return normalized;
}

function resolveBuildInstallIdentity(identityKey, mode) {
  const identity = resolveClientInstallIdentity(identityKey);
  if (mode === 'dev' && identity.key !== 'test') {
    throw new Error('dev client builds must use the test install identity');
  }
  return identity;
}

function createElectronBuilderUpdateConfig(options = {}) {
  const env = options.env || process.env;
  const mode = normalizeReleaseMode(options.mode);
  const platformKey = normalizeClientPlatformKey(options.platformKey || DEFAULT_CLIENT_PLATFORM_KEY);
  const platformManifest = getClientPlatformManifest(platformKey);
  const identity = resolveBuildInstallIdentity(options.identityKey, mode);
  const publication = getClientPublication(platformKey, identity.key);
  const deployable = mode !== 'dev';
  const feedUrl = deployable
    ? deriveUpdateFeedUrl(getTrimmedEnv(env, 'SPEAKEASY_UPDATE_ORIGIN'), platformKey, identity.key)
    : null;
  const packageJson = options.packageJson || {};
  const electronDist = typeof options.electronDist === 'string' ? options.electronDist.trim() : '';
  if (
    !electronDist ||
    path.isAbsolute(electronDist) ||
    electronDist.includes('\\') ||
    path.posix.normalize(electronDist) !== electronDist ||
    electronDist.startsWith('../')
  ) {
    throw new Error('A verified project-relative Electron distribution path is required');
  }
  const baseBuild = packageJson.build && typeof packageJson.build === 'object'
    ? packageJson.build
    : {};
  const extraMetadata = {
    ...(baseBuild.extraMetadata || {})
  };
  delete extraMetadata.speakeasyUpdateFeedUrl;
  delete extraMetadata.speakeasyUpdateAuthenticitySchemaVersion;
  delete extraMetadata.speakeasyUpdateReleaseKey;
  delete extraMetadata.speakeasyUpdateRecoveryKey;
  extraMetadata.name = identity.appName;
  extraMetadata.speakeasyInstallIdentity = identity.key;

  let updateTrust = null;
  if (deployable) {
    updateTrust = loadUpdateSigningIdentity(env);
    const feedOrigin = new URL(feedUrl).origin;
    if (!updateTrust.feedHosts.origins.includes(feedOrigin)) {
      throw new Error(`SPEAKEASY_UPDATE_ORIGIN ${feedOrigin} is not listed in the update trust document feedHosts`);
    }
    Object.assign(extraMetadata, {
      speakeasyUpdateFeedUrl: feedUrl,
      speakeasyUpdateAuthenticitySchemaVersion: UPDATE_AUTHENTICITY_SCHEMA_VERSION,
      speakeasyUpdateReleaseKey: updateTrust.releaseKey,
      speakeasyUpdateRecoveryKey: updateTrust.recoveryKey
    });
  }

  const windowsSignature = platformKey === DEFAULT_CLIENT_PLATFORM_KEY && deployable ? loadWindowsSignaturePolicy(env) : null;
  if (windowsSignature) enforceWindowsSigning(mode, windowsSignature, env);

  const outputDir = deployable
    ? publication.publishDir
    : path.join('dist', 'local-client', identity.appName, platformManifest.updatePlatformPath);
  const config = {
    ...baseBuild,
    appId: identity.appId,
    productName: identity.displayName,
    electronDist,
    directories: {
      ...(baseBuild.directories || {}),
      output: outputDir
    },
    extraMetadata,
    extraResources: [
      ...(Array.isArray(baseBuild.extraResources) ? baseBuild.extraResources : []),
      {
        from: 'build/icons',
        to: 'icons',
        filter: ['icon.png', 'icon.ico']
      },
      {
        from: 'LICENSE',
        to: 'LICENSE'
      },
      {
        from: 'THIRD_PARTY_NOTICES.md',
        to: 'THIRD_PARTY_NOTICES.md'
      },
      {
        from: 'build/client-resources',
        to: '.',
        filter: [
          '**/*'
        ]
      },
      {
        from: path.relative(path.resolve(__dirname, '..', '..'), getStockElectronManifestPath({
          platform: platformManifest.platform,
          architecture: platformManifest.arch
        })).split(path.sep).join('/'),
        to: 'electron-runtime-manifest.json'
      }
    ],
    generateUpdatesFilesForAllChannels: false
  };
  if (deployable) {
    config.publish = [
      {
        provider: 'generic',
        url: feedUrl,
        channel: 'latest'
      }
    ];
  } else {
    delete config.publish;
  }

  if (platformKey === DEFAULT_CLIENT_PLATFORM_KEY) {
    const signtoolOptions = deployable ? createWindowsSigntoolOptions(env) : null;
    config.win = {
      ...(baseBuild.win || {}),
      executableName: identity.executableName,
      forceCodeSigning: windowsSignature?.policy === 'required',
      target: [
        {
          target: 'nsis',
          arch: [
            'x64'
          ]
        }
      ],
      ...(signtoolOptions ? { signtoolOptions } : {}),
      verifyUpdateCodeSignature: false
    };
    delete config.win.publisherName;
    config.nsis = {
      ...(baseBuild.nsis || {}),
      artifactName: '${name} Setup ${version}.${ext}',
      shortcutName: identity.displayName,
      uninstallDisplayName: identity.displayName,
      oneClick: false,
      perMachine: false,
      license: 'LICENSE',
      allowToChangeInstallationDirectory: true,
      differentialPackage: true,
      installerIcon: 'build/icons/icon.ico',
      uninstallerIcon: 'build/icons/icon.ico',
      installerHeaderIcon: 'build/icons/icon.ico'
    };
    config.files = createClientPackageFiles(baseBuild.files);
  } else if (platformKey === 'linux-x64') {
    config.artifactName = '${name}-${version}-linux-x64.${ext}';
    config.extraMetadata = {
      ...config.extraMetadata,
      desktopName: identity.appId + '.desktop',
      homepage: deployable ? deriveLinuxPackageHomepage(feedUrl) : 'https://speakeasy.im',
      speakeasyLinuxMediaInstallCommandApt: `sudo apt install ${linuxMediaDeps.runtimeRequired.apt.join(' ')}`,
      speakeasyLinuxMediaInstallCommandRpm: `sudo dnf install ${linuxMediaDeps.runtimeRequired.rpm.join(' ')}`
    };
    config.linux = {
      ...(baseBuild.linux || {}),
      executableName: identity.appName,
      category: 'Network',
      syncDesktopName: true,
      files: createClientPackageFiles(baseBuild.files),
      maintainer: LINUX_PACKAGE_MAINTAINER,
      target: [
        {
          target: 'AppImage',
          arch: [
            'x64'
          ]
        },
        {
          target: 'deb',
          arch: [
            'x64'
          ]
        },
        {
          target: 'rpm',
          arch: [
            'x64'
          ]
        }
      ]
    };
    config.deb = {
      ...(baseBuild.deb || {}),
      maintainer: LINUX_PACKAGE_MAINTAINER,
      depends: linuxMediaDeps.runtimeRequired.apt,
      fpm: [`LICENSE=/usr/share/doc/${identity.appName}/copyright`]
    };
    config.rpm = {
      ...(baseBuild.rpm || {}),
      maintainer: LINUX_PACKAGE_MAINTAINER,
      depends: linuxMediaDeps.runtimeRequired.rpm
    };
  }

  return {
    config,
    feedUrl,
    outputDir,
    platformKey,
    identityKey: identity.key,
    mode
  };
}

function writeElectronBuilderUpdateConfig(options = {}) {
  const projectRoot = options.projectRoot || path.resolve(__dirname, '..', '..');
  const packageJson = options.packageJson || require(path.join(projectRoot, 'package.json'));
  const platformKey = normalizeClientPlatformKey(options.platformKey || DEFAULT_CLIENT_PLATFORM_KEY);
  const platformManifest = getClientPlatformManifest(platformKey);
  const runtime = resolveStockElectronRuntime({
    platform: platformManifest.platform,
    architecture: platformManifest.arch
  });
  const electronDist = path.relative(projectRoot, runtime.archivePath).split(path.sep).join('/');
  if (!electronDist || electronDist.startsWith('../') || path.isAbsolute(electronDist)) {
    throw new Error(`Electron archive is outside the project root: ${runtime.archivePath}`);
  }
  const result = createElectronBuilderUpdateConfig({
    ...options,
    electronDist,
    packageJson
  });
  const outputPath = path.join(projectRoot, CONFIG_OUTPUT_PATH);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(result.config, null, 2) + '\n', 'utf8');

  return {
    ...result,
    configPath: CONFIG_OUTPUT_PATH
  };
}

function main() {
  loadDeployEnvFile(path.resolve(__dirname, '..', '..'));
  const modeArg = process.argv.find((arg) => arg.startsWith('--mode='));
  const mode = normalizeReleaseMode(modeArg ? modeArg.slice('--mode='.length) : 'production');
  const platformArg = process.argv.find((arg) => arg.startsWith('--platform='));
  const platformKey = normalizeClientPlatformKey(platformArg ? platformArg.slice('--platform='.length) : DEFAULT_CLIENT_PLATFORM_KEY);
  const identityArg = process.argv.find((arg) => arg.startsWith('--identity='));
  if (!identityArg) {
    throw new Error('--identity=release|test is required');
  }
  const identityKey = identityArg.slice('--identity='.length);

  const result = writeElectronBuilderUpdateConfig({ mode, platformKey, identityKey });
  console.log(`[client-release] Install identity: ${result.identityKey}`);
  console.log(`[client-release] Update feed: ${result.feedUrl || 'disabled'}`);
  console.log(`[client-release] Builder config: ${result.configPath}`);
  console.log(`[client-release] Publish directory: ${result.outputDir}`);
  if (mode === 'dev') {
    console.log('[client-release] Dev client mode: updater metadata, trust root, and packaged feed are disabled.');
  }
  if (mode === 'local') {
    console.log(`[client-release] Local update mode: signed manifest; Windows signature policy ${loadWindowsSignaturePolicy().policy}.`);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error('[client-release] Failed to prepare update release config.');
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = {
  UPDATE_PLATFORM,
  CONFIG_OUTPUT_PATH,
  SIGNING_ENV_KEYS,
  LOCAL_SIGNING_ENV_KEYS,
  UPDATE_SIGNING_ENV_KEYS,
  WINDOWS_SIGNING_IDENTITY_ENV_KEYS,
  RELEASE_MODES,
  LINUX_PACKAGE_MAINTAINER,
  CLIENT_PACKAGE_FILE_EXCLUDES,
  CLIENT_PACKAGE_RUNTIME_FILES,
  validateUpdateOrigin,
  deriveUpdateFeedUrl,
  deriveLinuxPackageHomepage,
  createClientPackageFiles,
  hasWindowsSigningEnv,
  enforceWindowsSigning,
  createWindowsSigntoolOptions,
  normalizeReleaseMode,
  resolveBuildInstallIdentity,
  createElectronBuilderUpdateConfig,
  writeElectronBuilderUpdateConfig
};
