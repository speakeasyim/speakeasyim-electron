import fs from 'fs';
import { execFileSync } from 'child_process';
import { writeSecretFile } from './secretFileAcl.js';

const WINDOWS_DDNS_TOKEN_FORMAT = 'windows-dpapi-machine-base64-v1';

function trimString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizePlatform(platform = process.platform) {
  const normalized = trimString(platform).toLowerCase();
  return normalized === 'windows' ? 'win32' : normalized;
}

function runWindowsDpapiCommand(script, input, options = {}) {
  const execFileSyncImpl = options.execFileSyncImpl || execFileSync;
  const powershellCommand = options.powershellCommand || 'powershell.exe';

  return trimString(execFileSyncImpl(
    powershellCommand,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      script
    ],
    {
      input,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe']
    }
  ));
}

function encryptDdnsTokenForWindows(token, options = {}) {
  return runWindowsDpapiCommand(
    'Add-Type -AssemblyName System.Security; '
      + '$plain = [Console]::In.ReadToEnd(); '
      + '$bytes = [System.Text.Encoding]::UTF8.GetBytes($plain); '
      + '$protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::LocalMachine); '
      + '[Console]::Out.Write([Convert]::ToBase64String($protected))',
    token,
    options
  );
}

function decryptDdnsTokenForWindows(ciphertext, options = {}) {
  return runWindowsDpapiCommand(
    'Add-Type -AssemblyName System.Security; '
      + '$cipher = [Console]::In.ReadToEnd().Trim(); '
      + '$protected = [Convert]::FromBase64String($cipher); '
      + '$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [System.Security.Cryptography.DataProtectionScope]::LocalMachine); '
      + '[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($bytes))',
    ciphertext,
    options
  );
}

export function readDdnsTokenFile(filePath, options = {}) {
  const resolvedPath = trimString(filePath);
  const platform = normalizePlatform(options.platform ?? process.platform);
  if (!resolvedPath) {
    return '';
  }

  try {
    const serializedValue = fs.readFileSync(resolvedPath, 'utf8');
    const trimmedValue = trimString(serializedValue);

    if (!trimmedValue) {
      return '';
    }

    if (trimmedValue.startsWith('{')) {
      const parsed = JSON.parse(trimmedValue);
      if (parsed?.format === WINDOWS_DDNS_TOKEN_FORMAT) {
        if (platform !== 'win32') {
          throw new Error('Windows DPAPI DDNS token files can only be read on Windows.');
        }
        return decryptDdnsTokenForWindows(parsed.ciphertext, options);
      }
    }

    return trimmedValue;
  } catch (error) {
    if (options.throwOnFileError) {
      throw new Error(`Unable to read DDNS token file at ${resolvedPath}: ${error.message || error}`);
    }

    return '';
  }
}

export function resolveDdnsTokenFromEnv(env = process.env, options = {}) {
  const provider = trimString(options.provider || env.DDNS_PROVIDER).toLowerCase();
  if (provider === 'digitalocean') {
    return env.DDNS_TOKEN_FILE ? readDdnsTokenFile(env.DDNS_TOKEN_FILE, options) : trimString(env.DDNS_TOKEN);
  }
  const candidateGroups = provider === 'desec'
    ? [
        { kind: 'direct', values: [env.DESEC_TOKEN, env.desec_token] },
        { kind: 'file', values: [env.DESEC_TOKEN_FILE, env.desec_token_file] },
        { kind: 'direct', values: [env.DDNS_TOKEN, env.ddns_token] },
        { kind: 'file', values: [env.DDNS_TOKEN_FILE, env.ddns_token_file] }
      ]
    : [
        { kind: 'direct', values: [env.DDNS_TOKEN, env.ddns_token, env.DUCKDNS_TOKEN, env.duckdns_token] },
        { kind: 'file', values: [env.DDNS_TOKEN_FILE, env.ddns_token_file, env.DUCKDNS_TOKEN_FILE, env.duckdns_token_file] }
      ];

  for (const group of candidateGroups) {
    const value = group.values.map(trimString).find(Boolean);
    if (!value) {
      continue;
    }
    return group.kind === 'file'
      ? readDdnsTokenFile(value, options)
      : value;
  }

  return '';
}

export function hasConfiguredDdnsToken(env = process.env) {
  return resolveDdnsTokenFromEnv(env).length > 0;
}

export function writeDdnsTokenFile(filePath, token, options = {}) {
  const resolvedPath = trimString(filePath);
  const resolvedToken = trimString(token);
  const platform = normalizePlatform(options.platform ?? process.platform);

  if (!resolvedPath) {
    throw new Error('DDNS token file path is required.');
  }

  if (!resolvedToken) {
    fs.rmSync(resolvedPath, { force: true });
    return '';
  }

  if (platform === 'win32') {
    const encryptedValue = encryptDdnsTokenForWindows(resolvedToken, options);
    writeSecretFile(
      resolvedPath,
      `${JSON.stringify({
        format: WINDOWS_DDNS_TOKEN_FORMAT,
        ciphertext: encryptedValue
      }, null, 2)}\n`,
      options
    );

    return resolvedPath;
  }

  writeSecretFile(resolvedPath, `${resolvedToken}\n`, options);
  return resolvedPath;
}
