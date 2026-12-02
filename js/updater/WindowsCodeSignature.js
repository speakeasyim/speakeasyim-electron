'use strict';

const { execFile } = require('node:child_process');
const path = require('node:path');
const { promisify } = require('node:util');

const runCommand = promisify(execFile);
const signatureCommand = [
    "$ErrorActionPreference = 'Stop'",
    "$env:PSModulePath = $PSHOME + '\\Modules'",
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$signature = Get-AuthenticodeSignature -LiteralPath $env:SPEAKEASY_UPDATE_FILE',
    '[PSCustomObject]@{ Status = [string]$signature.Status; Subject = $signature.SignerCertificate.Subject; Path = $signature.Path } | ConvertTo-Json -Compress'
].join('; ');

async function verifyWindowsCodeSignature(publisherNames, filePath, run = runCommand) {
    if (!Array.isArray(publisherNames) || publisherNames.length === 0 || publisherNames.some((name) => typeof name !== 'string' || name.trim().length === 0)) {
        return 'Installation blocked. The update has invalid publisher names. Contact the release publisher for a corrected update.';
    }
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
        return 'Installation blocked. The installer path is missing. Download the update again.';
    }
    const systemRoot = process.env.SystemRoot;
    if (!/^[A-Za-z]:\\/.test(systemRoot)) {
        return 'Installation blocked. Windows could not locate its system directory. Check the SystemRoot setting and retry the update.';
    }
    const executable = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    let result;
    try {
        result = await run(executable, ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command', signatureCommand], {
            env: { ...process.env, SPEAKEASY_UPDATE_FILE: filePath },
            timeout: 20_000,
            windowsHide: true,
            encoding: 'utf8'
        });
    } catch (error) {
        if (error?.code === 'ENOENT') return 'Installation blocked. Windows PowerShell is unavailable. Restore Windows PowerShell and retry the update.';
        if (error?.killed) return 'Installation blocked. Windows PowerShell timed out checking the installer signature. Retry the update.';
        return 'Installation blocked. Windows PowerShell failed to check the installer signature. Check that Get-AuthenticodeSignature and ConvertTo-Json can run, then retry the update.';
    }
    if (result.stderr) return 'Installation blocked. Windows PowerShell reported an error checking the installer signature. Check Windows PowerShell and retry the update.';

    let signature;
    try {
        signature = JSON.parse(result.stdout);
    } catch {
        return 'Installation blocked. Windows PowerShell returned an unreadable signature result. Check Windows PowerShell and retry the update.';
    }
    const hasSigner = typeof signature?.Subject === 'string' && signature.Subject.trim().length > 0;
    if (signature?.Status !== 'Valid' || !hasSigner) {
        return 'Installation blocked. The installer has no valid Windows signature. Contact the release publisher for a signed update.';
    }
    if (typeof signature.Path !== 'string' || path.win32.normalize(signature.Path) !== path.win32.normalize(filePath)) {
        return 'Installation blocked. Windows did not verify the downloaded installer path. Download the update again.';
    }
    if (!publisherNames.includes(signature.Subject)) {
        return 'Installation blocked. The installer signature does not match the expected publisher. Contact the release publisher for a signed update.';
    }
    return null;
}

module.exports = { verifyWindowsCodeSignature };
