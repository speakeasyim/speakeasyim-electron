import fs from 'fs';
import path from 'path';

const DEFAULT_INSTALLER_OUTPUT_DIRNAME = 'windows-installer';
const DEFAULT_INSTALLER_SCRIPT_RELATIVE_PATH = path.join('installer', 'self-host', 'windows', 'self-host-installer.iss');
const DEFAULT_INSTALLER_COMPILE_SCRIPT_FILE = 'self-host-installer.generated.iss';
const DEFAULT_INSTALLER_PLAN_FILE = 'self-host-installer.plan.json';
const DEFAULT_BOOTSTRAP_SCRIPT_RELATIVE_PATH = path.join('scripts', 'self-host', 'bootstrap-self-host-win.ps1');
const DEFAULT_BOOTSTRAP_LAUNCHER_RELATIVE_PATH = path.join('scripts', 'self-host', 'launch-self-host-bootstrap-win.cmd');
const DEFAULT_INSTALLER_PRODUCT_NAME = 'Speakeasy Self Host';
const DEFAULT_INSTALLER_PUBLISHER = 'Speakeasy IM';
const DEFAULT_INSTALLER_APP_ID = 'speakeasy-self-host.windows-installer';
const DEFAULT_INSTALLER_BASENAME = 'Speakeasy-Self-Host';
const DEFAULT_DDNS_MODE = 'managed-provider';
const DEFAULT_DDNS_PROVIDER = 'duckdns';

function toIsoString(value = Date.now()) {
  return new Date(value).toISOString();
}

function toWindowsRelativePath(filePath) {
  return String(filePath || '').replace(/\//g, '\\');
}

function toInnoSetupConstantPath(filePath) {
  return String(filePath || '')
    .replace(/^%ProgramFiles%/i, '{autopf64}')
    .replace(/^%ProgramData%/i, '{commonappdata}')
    .replace(/\//g, '\\');
}

function escapeInnoString(value) {
  return String(value ?? '').replace(/"/g, '""');
}

function renderInnoDefine(name, value) {
  return `#define ${name} "${escapeInnoString(value)}"`;
}

function renderInnoInclude(filePath) {
  return `#include "${escapeInnoString(filePath)}"`;
}

function ensurePathExists(filePath, description) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing required ${description}: ${filePath}`);
  }
}

function maybeTransformPath(filePath, pathTransformer) {
  if (!pathTransformer) {
    return filePath;
  }

  return pathTransformer(filePath);
}

export function createWindowsInstallerBuildPlan(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || process.cwd());
  const profile = options.profile;
  const stageResult = options.stageResult;

  if (!profile?.paths || !profile?.service) {
    throw new TypeError('A Windows runtime profile with paths and service settings is required.');
  }

  if (!stageResult?.installRoot || !stageResult?.appRoot) {
    throw new TypeError('A staged self-host payload result is required.');
  }

  ensurePathExists(stageResult.installRoot, 'staged install root');
  ensurePathExists(stageResult.appRoot, 'staged app root');

  const packageVersion = String(options.packageVersion || '0.0.0');
  const outputRoot = path.resolve(
    options.outputRoot || path.join(repoRoot, 'build', 'self-host', DEFAULT_INSTALLER_OUTPUT_DIRNAME)
  );
  const installerScriptPath = path.resolve(
    options.installerScriptPath || path.join(repoRoot, DEFAULT_INSTALLER_SCRIPT_RELATIVE_PATH)
  );
  ensurePathExists(installerScriptPath, 'Windows installer Inno Setup script');

  const installerBaseName = `${DEFAULT_INSTALLER_BASENAME}-${packageVersion}-Setup`;
  const artifactPath = path.join(outputRoot, `${installerBaseName}.exe`);
  const compileScriptPath = path.join(outputRoot, DEFAULT_INSTALLER_COMPILE_SCRIPT_FILE);
  const planPath = path.join(outputRoot, DEFAULT_INSTALLER_PLAN_FILE);
  const payloadSourcePath = stageResult.appRoot;
  const bootstrapScriptRelativePath = toWindowsRelativePath(
    options.bootstrapScriptRelativePath || DEFAULT_BOOTSTRAP_SCRIPT_RELATIVE_PATH
  );
  const bootstrapLauncherRelativePath = toWindowsRelativePath(
    options.bootstrapLauncherRelativePath || DEFAULT_BOOTSTRAP_LAUNCHER_RELATIVE_PATH
  );
  const bundledNodeRelativePath = toWindowsRelativePath(
    profile.runtime?.nodeExecutableRelativePath || path.join('runtime', 'node', 'node.exe')
  );
  const serviceName = options.serviceName || profile.service.name;
  const serviceDisplayName = options.serviceDisplayName || profile.service.displayName || serviceName;  
  const serviceDescription = options.serviceDescription || profile.service.description || 'Speakeasy self-host server';  
  const installerPathTransform = options.installerPathTransform;

  return {
    schemaVersion: 1,
    contractId: 'speakeasy-self-host-windows-installer-build-plan',
    generatedAt: toIsoString(options.now),
    repoRoot,
    packageVersion,
    outputRoot,
    installerScriptPath,
    compileScriptPath,
    planPath,
    artifactPath,
    artifactName: path.basename(artifactPath),
    artifactBaseName: installerBaseName,
    stageResult: {
      outputRoot: stageResult.outputRoot,
      installRoot: stageResult.installRoot,
      appRoot: stageResult.appRoot,
      manifestPath: stageResult.manifestPath
    },
    payloadSourcePath,
    installDirConstant: toInnoSetupConstantPath(profile.paths.INSTALL_ROOT),
    dataDirConstant: toInnoSetupConstantPath(profile.paths.DATA_ROOT),
    productName: options.productName || DEFAULT_INSTALLER_PRODUCT_NAME,
    publisher: options.publisher || DEFAULT_INSTALLER_PUBLISHER,
    appId: options.appId || DEFAULT_INSTALLER_APP_ID,
    serviceName,
    serviceDisplayName,
    serviceDescription,
    bootstrapScriptRelativePath,
    bootstrapLauncherRelativePath,
    bundledNodeRelativePath,
    defaults: {
      ddnsMode: options.defaultDdnsMode || DEFAULT_DDNS_MODE,
      ddnsProvider: options.defaultDdnsProvider || DEFAULT_DDNS_PROVIDER,
      routerAutoMapRequested: options.defaultRouterAutoMapRequested ?? true,
      registerService: options.defaultRegisterService ?? true,
      startService: options.defaultStartService ?? true
    },
    compiler: {
      installerScriptPath: maybeTransformPath(installerScriptPath, installerPathTransform),
      compileScriptPath: maybeTransformPath(compileScriptPath, installerPathTransform),
      outputRoot: maybeTransformPath(outputRoot, installerPathTransform),
      payloadSourcePath: maybeTransformPath(payloadSourcePath, installerPathTransform)
    }
  };
}

export function renderWindowsInstallerScript(plan) {
  const lines = [
    '; Auto-generated by scripts/self-host/build-self-host-windows-installer.mjs',
    renderInnoDefine('SELFHOST_PRODUCT_NAME', plan.productName),
    renderInnoDefine('SELFHOST_PRODUCT_VERSION', plan.packageVersion),
    renderInnoDefine('SELFHOST_PUBLISHER', plan.publisher),
    renderInnoDefine('SELFHOST_APP_ID', plan.appId),
    renderInnoDefine('SELFHOST_INSTALL_DIR', plan.installDirConstant),
    renderInnoDefine('SELFHOST_DATA_DIR', plan.dataDirConstant),
    renderInnoDefine('SELFHOST_OUTPUT_DIR', plan.compiler.outputRoot),
    renderInnoDefine('SELFHOST_OUTPUT_BASENAME', plan.artifactBaseName),
    renderInnoDefine('SELFHOST_SERVICE_NAME', plan.serviceName),
    renderInnoDefine('SELFHOST_SERVICE_DISPLAY_NAME', plan.serviceDisplayName),
    renderInnoDefine('SELFHOST_SERVICE_DESCRIPTION', plan.serviceDescription),
    renderInnoDefine('SELFHOST_BOOTSTRAP_SCRIPT_RELATIVE', plan.bootstrapScriptRelativePath),
    renderInnoDefine('SELFHOST_BOOTSTRAP_LAUNCHER_RELATIVE', plan.bootstrapLauncherRelativePath),
    renderInnoDefine('SELFHOST_BUNDLED_NODE_RELATIVE', plan.bundledNodeRelativePath),
    renderInnoDefine('SELFHOST_PAYLOAD_SOURCE', plan.compiler.payloadSourcePath),
    renderInnoDefine('SELFHOST_DEFAULT_DDNS_MODE', plan.defaults.ddnsMode),
    renderInnoDefine('SELFHOST_DEFAULT_DDNS_PROVIDER', plan.defaults.ddnsProvider),
    renderInnoDefine('SELFHOST_DEFAULT_ROUTER_AUTO_MAP', plan.defaults.routerAutoMapRequested ? '1' : '0'),
    renderInnoDefine('SELFHOST_DEFAULT_REGISTER_SERVICE', plan.defaults.registerService ? '1' : '0'),
    renderInnoDefine('SELFHOST_DEFAULT_START_SERVICE', plan.defaults.startService ? '1' : '0'),
    '',
    renderInnoInclude(plan.compiler.installerScriptPath)
  ];

  return `${lines.join('\n')}\n`;
}

export function writeWindowsInstallerBuildFiles(plan) {
  const scriptContents = renderWindowsInstallerScript(plan);
  fs.mkdirSync(plan.outputRoot, { recursive: true });
  fs.writeFileSync(plan.compileScriptPath, scriptContents, 'utf8');
  fs.writeFileSync(plan.planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');

  return {
    compileScriptPath: plan.compileScriptPath,
    planPath: plan.planPath
  };
}

export function createIsccCommand(plan, options = {}) {
  const executable = options.executable || 'ISCC.exe';
  const quiet = options.quiet ?? true;
  const args = [];

  if (quiet) {
    args.push('/Qp');
  }

  args.push(`/O${plan.compiler.outputRoot}`);
  args.push(`/F${plan.artifactBaseName}`);
  args.push(plan.compiler.compileScriptPath);

  return {
    executable,
    args
  };
}

export {
  DEFAULT_BOOTSTRAP_SCRIPT_RELATIVE_PATH,
  DEFAULT_BOOTSTRAP_LAUNCHER_RELATIVE_PATH,
  DEFAULT_DDNS_MODE,
  DEFAULT_DDNS_PROVIDER,
  DEFAULT_INSTALLER_APP_ID,
  DEFAULT_INSTALLER_BASENAME,
  DEFAULT_INSTALLER_COMPILE_SCRIPT_FILE,
  DEFAULT_INSTALLER_OUTPUT_DIRNAME,
  DEFAULT_INSTALLER_PLAN_FILE,
  DEFAULT_INSTALLER_PRODUCT_NAME,
  DEFAULT_INSTALLER_PUBLISHER,
  DEFAULT_INSTALLER_SCRIPT_RELATIVE_PATH
};
