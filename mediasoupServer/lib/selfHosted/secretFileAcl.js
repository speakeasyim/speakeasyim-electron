import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class SecretFileAclError extends Error {
  constructor(filePath, platform, cause) {
    super(`Could not restrict access to ${filePath}; the file was kept unchanged.`, { cause });
    this.code = 'SECRET_FILE_ACL_REPAIR_FAILED';
    this.filePath = filePath;
    this.platform = platform;
  }
}

export const SECRET_FILE_MODE = 0o600;

const WINDOWS_EXACT_ACL_SCRIPT = [
  '& {',
  '$targetPath = $env:SPEAKEASY_SECRET_ACL_TARGET_PATH',
  '$serviceSid = $env:SPEAKEASY_SECRET_ACL_SERVICE_SID',
  '$targetKind = $env:SPEAKEASY_SECRET_ACL_TARGET_KIND',
  "if ([string]::IsNullOrWhiteSpace($targetPath)) { throw 'Secret ACL target path is required' }",
  "if ($serviceSid -cne 'S-1-5-18') { throw 'Secret ACL service SID must be S-1-5-18' }",
  "if (@('file', 'directory', 'staging') -cnotcontains $targetKind) { throw 'Secret ACL target kind is invalid' }",
  "$ErrorActionPreference = 'Stop'",
  "$administratorsSid = 'S-1-5-32-544'",
  '$serviceIdentity = [System.Security.Principal.SecurityIdentifier]::new($serviceSid)',
  '$administratorsIdentity = [System.Security.Principal.SecurityIdentifier]::new($administratorsSid)',
  '$writerIdentity = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
  "$acl = if ($targetKind -eq 'directory') { New-Object System.Security.AccessControl.DirectorySecurity } else { New-Object System.Security.AccessControl.FileSecurity }",
  '$acl.SetAccessRuleProtection($true, $false)',
  "if ($targetKind -eq 'directory') { $inheritance = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'; $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($serviceIdentity, 'FullControl', $inheritance, 'None', 'Allow'))); $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($administratorsIdentity, 'FullControl', $inheritance, 'None', 'Allow'))) } else { $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($serviceIdentity, 'FullControl', 'Allow'))); $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($administratorsIdentity, 'FullControl', 'Allow'))); if ($targetKind -eq 'staging') { $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($writerIdentity, 'FullControl', 'Allow'))) } }",
  "if ($targetKind -eq 'directory') { Add-Type -Namespace SpeakeasySelfHost -Name PrivilegeApi -MemberDefinition '[DllImport(\"advapi32.dll\", SetLastError = true)] private static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle); [DllImport(\"advapi32.dll\", SetLastError = true)] private static extern bool LookupPrivilegeValue(string systemName, string privilegeName, out long luid); [StructLayout(LayoutKind.Sequential, Pack = 4)] private struct TokenPrivileges { public int PrivilegeCount; public long Luid; public int Attributes; } [DllImport(\"advapi32.dll\", SetLastError = true)] private static extern bool AdjustTokenPrivileges(IntPtr tokenHandle, bool disableAllPrivileges, ref TokenPrivileges newState, int bufferLength, IntPtr previousState, IntPtr returnLength); [DllImport(\"kernel32.dll\")] private static extern IntPtr GetCurrentProcess(); public static int EnableRestorePrivilege() { IntPtr tokenHandle; if (!OpenProcessToken(GetCurrentProcess(), 0x28, out tokenHandle)) { return Marshal.GetLastWin32Error(); } long restoreLuid; if (!LookupPrivilegeValue(null, \"SeRestorePrivilege\", out restoreLuid)) { return Marshal.GetLastWin32Error(); } TokenPrivileges newState = new TokenPrivileges(); newState.PrivilegeCount = 1; newState.Luid = restoreLuid; newState.Attributes = 2; if (!AdjustTokenPrivileges(tokenHandle, false, ref newState, 0, IntPtr.Zero, IntPtr.Zero)) { return Marshal.GetLastWin32Error(); } return Marshal.GetLastWin32Error(); }'; $privilegeStatus = [SpeakeasySelfHost.PrivilegeApi]::EnableRestorePrivilege(); if ($privilegeStatus -ne 0) { throw ('Secret ACL requires SeRestorePrivilege to assign the service owner: ' + $privilegeStatus) } }",
  "if ($targetKind -eq 'directory') { $acl.SetOwner($serviceIdentity); [System.IO.Directory]::SetAccessControl($targetPath, $acl); $verified = [System.IO.Directory]::GetAccessControl($targetPath) } else { [System.IO.File]::SetAccessControl($targetPath, $acl); $verified = [System.IO.File]::GetAccessControl($targetPath) }",
  "if (-not $verified.AreAccessRulesProtected) { throw 'Secret ACL inheritance remains enabled' }",
  '$rules = @($verified.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier]))',
  '$expectedSids = @($serviceSid, $administratorsSid)',
  "if ($targetKind -eq 'staging' -and $expectedSids -notcontains $writerIdentity.Value) { $expectedSids += $writerIdentity.Value }",
  "if ($rules.Count -ne $expectedSids.Count) { throw 'Secret ACL contains an unexpected rule count' }",
  "foreach ($expectedSid in $expectedSids) { $matching = @($rules | Where-Object { $_.IdentityReference.Value -eq $expectedSid -and $_.AccessControlType -eq 'Allow' -and ($_.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::FullControl) -eq [System.Security.AccessControl.FileSystemRights]::FullControl }); if ($matching.Count -ne 1) { throw 'Secret ACL is missing an exact full-control rule' } }",
  '}'
].join('; ');

function applyWindowsExactAcl(targetPath, targetKind, options = {}) {
  const execFileSyncImpl = options.execFileSyncImpl || execFileSync;
  const powershellCommand = options.powershellCommand || 'powershell.exe';
  const serviceAccount = options.serviceAccount || 'NT AUTHORITY\\SYSTEM';
  if (serviceAccount !== 'NT AUTHORITY\\SYSTEM') {
    throw new Error('Windows secret ACL serviceAccount must be NT AUTHORITY\\SYSTEM');
  }
  execFileSyncImpl(
    powershellCommand,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      WINDOWS_EXACT_ACL_SCRIPT
    ],
    {
      env: {
        ...process.env,
        SPEAKEASY_SECRET_ACL_TARGET_PATH: targetPath,
        SPEAKEASY_SECRET_ACL_SERVICE_SID: 'S-1-5-18',
        SPEAKEASY_SECRET_ACL_TARGET_KIND: targetKind
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );
}

export function applyWindowsSecretFileAcl(filePath, options = {}) {
  applyWindowsExactAcl(filePath, 'file', options);
}

export function hardenSecretFile(filePath, options = {}) {
  try {
    fs.chmodSync(filePath, SECRET_FILE_MODE);
    const platform = String(options.platform || process.platform).toLowerCase();
    if (platform === 'win32' || platform === 'windows') {
      applyWindowsSecretFileAcl(filePath, options);
    }
  } catch (error) {
    throw new SecretFileAclError(filePath, options.platform || process.platform, error);
  }
}

function hardenStagedSecretFile(stagedPath, options = {}) {
  fs.chmodSync(stagedPath, SECRET_FILE_MODE);
  const platform = String(options.platform || process.platform).toLowerCase();
  if (platform === 'win32' || platform === 'windows') {
    applyWindowsExactAcl(stagedPath, 'staging', options);
  }
}

function hardenExistingSecretFile(filePath, options = {}) {
  const platform = String(options.platform || process.platform).toLowerCase();
  if (platform !== 'win32' && platform !== 'windows') {
    hardenSecretFile(filePath, options);
    return;
  }
  try {
    applyWindowsSecretFileAcl(filePath, options);
  } catch (error) {
    throw new SecretFileAclError(filePath, options.platform || process.platform, error);
  }
}

export function writeSecretFile(filePath, contents, options = {}) {
  if (typeof contents !== 'string') throw new TypeError('writeSecretFile contents must be a string');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) hardenExistingSecretFile(filePath, options);
  const stagedPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${randomUUID()}.tmp`);
  try {
    fs.closeSync(fs.openSync(stagedPath, 'wx', SECRET_FILE_MODE));
    hardenStagedSecretFile(stagedPath, options);
    fs.writeFileSync(stagedPath, contents, { encoding: 'utf8' });
    fs.renameSync(stagedPath, filePath);
    hardenSecretFile(filePath, options);
    return filePath;
  } catch (error) {
    fs.rmSync(stagedPath, { force: true });
    throw error;
  }
}

export function applyWindowsSecretDirectoryAcl(directoryPath, options = {}) {
  applyWindowsExactAcl(directoryPath, 'directory', options);
}
