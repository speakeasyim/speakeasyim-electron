'use strict';

const { execFile } = require('node:child_process');
const path = require('node:path');
const { promisify } = require('node:util');

const { windowsSignatureGuidance } = require('./updateFailureNotice.mjs');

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
        return windowsSignatureGuidance.publishers;
    }
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
        return windowsSignatureGuidance.path;
    }
    const systemRoot = process.env.SystemRoot;
    if (!/^[A-Za-z]:\\/.test(systemRoot)) {
        return windowsSignatureGuidance.systemDirectory;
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
        if (error?.code === 'ENOENT') return windowsSignatureGuidance.missingPowerShell;
        if (error?.killed) return windowsSignatureGuidance.timeout;
        return windowsSignatureGuidance.command;
    }
    if (result.stderr) return windowsSignatureGuidance.stderr;

    let signature;
    try {
        signature = JSON.parse(result.stdout);
    } catch {
        return windowsSignatureGuidance.output;
    }
    const hasSigner = typeof signature?.Subject === 'string' && signature.Subject.trim().length > 0;
    if (signature?.Status !== 'Valid' || !hasSigner) {
        return windowsSignatureGuidance.signature;
    }
    if (typeof signature.Path !== 'string' || path.win32.normalize(signature.Path) !== path.win32.normalize(filePath)) {
        return windowsSignatureGuidance.verifiedPath;
    }
    if (!publisherNames.includes(signature.Subject)) {
        return windowsSignatureGuidance.publisher;
    }
    return null;
}

module.exports = { verifyWindowsCodeSignature };
