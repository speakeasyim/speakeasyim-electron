import fs from 'fs';
import { registerWindowsService } from '../../mediasoupServer/lib/selfHosted/windowsServiceWrapper.js';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  bootstrapPackagedSelfHost,
  getDefaultRuntimeProfilePath,
  loadPackagedRuntimeProfile,
  resolveDefaultRootOverrides
} from '../../mediasoupServer/lib/selfHosted/packagedRuntime.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const contractPath = path.join(repoRoot, 'installer', 'self-host', 'bootstrap-contract.json');
const manifestPath = path.join(repoRoot, 'installer', 'self-host', 'runtime-layout.manifest.json');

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
  const directSecretKeys = [
    'admin-password',
    'adminPassword',
    'ddns-token',
    'ddnsToken',
    'better-auth-secret',
    'betterAuthSecret',
    'better-auth-secrets',
    'betterAuthSecrets',
    'database-url',
    'databaseUrl',
    'postgres-database-url',
    'postgresDatabaseUrl',
    'postgres-password',
    'postgresPassword',
    'pgpassword'
  ];
  const rejectedKey = directSecretKeys.find((key) => Object.prototype.hasOwnProperty.call(args, key));
  if (rejectedKey) {
    throw new Error(`--${rejectedKey} is not accepted; provide secret file paths and discrete PostgreSQL connection fields`);
  }
}

function printUsage() {
  console.log('Usage: node scripts/self-host/bootstrap-self-host.mjs --platform=windows|linux --public-hostname=host --admin-email=user --acme-email=user [options]');
  console.log('Options:');
  console.log('  --show-contract               Print the shared contract, manifest, and selected profile');
  console.log('  --json                        Print machine-readable JSON only');
  console.log('  --profile=/path/profile.json  Override the selected runtime profile');
  console.log('  --install-root=/path          Override INSTALL_ROOT');
  console.log('  --data-root=/path             Override DATA_ROOT');
  console.log('  --app-root=/path              Override APP_ROOT');
  console.log('  --config-root=/path           Override CONFIG_ROOT');
  console.log('  --log-root=/path              Override LOG_ROOT');
  console.log('  --cert-root=/path             Override CERT_ROOT');
  console.log('  --database-root=/path         Override DATABASE_ROOT');
  console.log('  --service-root=/path          Override SERVICE_ROOT');
  console.log('  --service-name=Name           Override the generated service name');
  console.log('  --service-display-name=Name   Override the generated service display name');
  console.log('  --service-description=Text    Override the generated service description');
  console.log('  --service-account=Account     Override the Windows service account');
  console.log('  --service-user=user           Override the Linux service user');
  console.log('  --service-group=group         Override the Linux service group');
  console.log('  --service-restart=policy      Override the generated service restart policy');
  console.log('  --service-unit=/path          Override the generated Linux unit path');
  console.log('  --service-metadata-path=/path Override the generated service metadata path');
  console.log('  --node-bin=/path/to/node      Override the launcher node executable');
  console.log('  --server-script=/path         Override mediasoupServer/server.js path');
  console.log('  --ddns-mode=managed-provider|bring-your-own-domain');
  console.log('  --ddns-provider=duckdns|dynv6|cloudflare|desec');
  console.log('  --ddns-hostname=host');
  console.log('  --ddns-token-file=/path/to/secret.txt');
  console.log('  --admin-password-file=/path/to/secret.txt');
  console.log('  --database-type=sqlite|postgres');
  console.log('  --postgres-host=host');
  console.log('  --postgres-port=5432');
  console.log('  --postgres-database=speakeasy');
  console.log('  --postgres-user=speakeasy');
  console.log('  --postgres-password-file=/path/to/secret.txt');
  console.log('  --https-port=<local-port>');
  console.log('  --public-https-port=<public-port>');
  console.log('  --tls-challenge-type=dns-01|http-01');
  console.log('  --webrtc-port=<local-port>');
  console.log('  --media-min-port=40000');
  console.log('  --media-max-port=49999');
  console.log('  --include-transport-port-ranges=true|false');
}

function printContract(profilePath) {
  const payload = {
    manifest: JSON.parse(fs.readFileSync(manifestPath, 'utf8')),
    bootstrapContract: JSON.parse(fs.readFileSync(contractPath, 'utf8')),
    profile: JSON.parse(fs.readFileSync(profilePath, 'utf8'))
  };
  console.log(JSON.stringify(payload, null, 2));
}

async function main() {
  const args = parseArgv(process.argv.slice(2));
  assertNoDirectSecretArguments(args);
  const platform = String(args.platform || process.platform).toLowerCase();
  const profilePath = path.resolve(args.profile || getDefaultRuntimeProfilePath(platform, repoRoot));

  if (args.help) {
    printUsage();
    process.exit(0);
  }

  if (args['show-contract'] || args.showContract) {
    printContract(profilePath);
    process.exit(0);
  }

  if (args['register-windows-service']) {
    const metadata = JSON.parse(fs.readFileSync(args['service-metadata-path'], 'utf8'));
    console.log(JSON.stringify(registerWindowsService(metadata)));
    return;
  }
  const profile = loadPackagedRuntimeProfile(profilePath);
  const defaultOverrides = resolveDefaultRootOverrides(platform, process.env);
  const result = await bootstrapPackagedSelfHost({
    profile,
    upgradePublication: args['upgrade-publication'] === true,
    repoRoot,
    env: process.env,
    publicHostname: args['public-hostname'] || args.publicHostname || args.domain,
    adminEmail: args['admin-email'] || args.adminEmail,
    adminPasswordFile: args['admin-password-file'] || args.adminPasswordFile,
    acmeEmail: args['acme-email'] || args.acmeEmail || args['certbot-email'] || args.certbotEmail,
    ddnsMode: args['ddns-mode'] || args.ddnsMode,
    ddnsProvider: args['ddns-provider'] || args.ddnsProvider,
    ddnsHostname: args['ddns-hostname'] || args.ddnsHostname,
    ddnsTokenFile: args['ddns-token-file'] || args.ddnsTokenFile,
    databaseType: args['database-type'] || args.databaseType || args['db-type'] || args.dbType,
    postgresHost: args['postgres-host'] || args.postgresHost || args.pghost,
    postgresPort: args['postgres-port'] || args.postgresPort || args.pgport,
    postgresDatabase: args['postgres-database'] || args.postgresDatabase || args.pgdatabase,
    postgresUser: args['postgres-user'] || args.postgresUser || args.pguser,
    postgresPasswordFile: args['postgres-password-file'] || args.postgresPasswordFile,
    postgresSslMode: args['postgres-ssl-mode'] || args.postgresSslMode || args.pgsslmode,
    autoMapRequested: args['auto-map-requested'] || args.autoMapRequested || args['router-auto-map-requested'] || args.routerAutoMapRequested,
    httpsPort: args['https-port'] || args.httpsPort,
    publicHttpsPort: args['public-https-port'] || args.publicHttpsPort,
    tlsChallengeType: args['tls-challenge-type'] || args.tlsChallengeType,
    webrtcPort: args['webrtc-port'] || args.webrtcPort,
    mediaMinPort: args['media-min-port'] || args.mediaMinPort,
    mediaMaxPort: args['media-max-port'] || args.mediaMaxPort,
    includeTransportPortRanges: args['include-transport-port-ranges'] || args.includeTransportPortRanges,
    installRoot: args['install-root'] || args.installRoot || args['windows-install-root'] || args.windowsInstallRoot || args['linux-install-root'] || args.linuxInstallRoot || defaultOverrides.installRoot,
    dataRoot: args['data-root'] || args.dataRoot || args.home || args['windows-data-root'] || args.windowsDataRoot || args['linux-data-root'] || args.linuxDataRoot || defaultOverrides.dataRoot,
    appRoot: args['app-root'] || args.appRoot || repoRoot,
    configRoot: args['config-root'] || args.configRoot,
    logRoot: args['log-root'] || args.logRoot,
    certRoot: args['cert-root'] || args.certRoot,
    databaseRoot: args['database-root'] || args.databaseRoot,
    serviceRoot: args['service-root'] || args.serviceRoot,
    serviceName: args['service-name'] || args.serviceName,
    serviceDisplayName: args['service-display-name'] || args.serviceDisplayName,
    serviceDescription: args['service-description'] || args.serviceDescription,
    serviceUser: args['service-user'] || args.serviceUser,
    serviceGroup: args['service-group'] || args.serviceGroup,
    serviceRestart: args['service-restart'] || args.serviceRestart,
    serviceUnitPath: args['service-unit'] || args.serviceUnit,
    serviceMetadataPath: args['service-metadata-path'] || args.serviceMetadataPath,
    nodeExecutable: args['node-bin'] || args.nodeBin,
    serverScriptPath: args['server-script'] || args.serverScript
  });

  if (args.json) {
    console.log(JSON.stringify(result.summary, null, 2));
    return;
  }

  console.log('Packaged self-host runtime prepared.');
  console.log(`Platform: ${result.summary.platform}`);
  console.log(`Public hostname: ${result.summary.publicHostname}`);
  console.log(`Runtime data root: ${result.summary.runtimeRoots.DATA_ROOT}`);
  console.log(`Bootstrap env: ${result.summary.envFilePath}`);
  console.log(`Bootstrap contract: ${result.summary.bootstrapConfigPath}`);
  console.log(`Service metadata: ${result.summary.serviceMetadataPath}`);
  console.log(`Linux unit template: ${result.summary.linuxUnitPath}`);
  console.log('Required public ports:');
  for (const port of result.summary.requiredPorts) {
    console.log(`- ${String(port.protocol).toUpperCase()} ${port.publicPort} (${port.roleId})`);
  }
}

main().catch((error) => {
  console.error(`Failed to prepare packaged self-host runtime: ${error.message}`);
  process.exit(1);
});
