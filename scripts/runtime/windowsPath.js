const { execFileSync } = require('node:child_process');
const path = require('node:path');
const debug = require('node:util').debuglog('windows-path');
let authority;
function validate(input) {
    if (typeof input !== 'string' || /[\x00-\x1f\x7f]/.test(input) || !/^(?:\/(?!\/)|[a-z]:[\\/]|\\\\wsl\.localhost\\[^\\/:]+\\(?:[^\\/:]+\\)*[^\\/:]*$)/i.test(input) || /^[a-z]:[\\/]*:/i.test(input)) throw new Error(`Invalid absolute path: ${String(input)}`);
    return input;
}
function wslPath(flag, input, execute = execFileSync) {
    const command = process.platform === 'win32' ? 'wsl.exe' : 'wslpath';
    const args = process.platform === 'win32' ? ['--exec', 'wslpath', flag, input] : [flag, input];
    return execute(command, args, { encoding: 'utf8' }).trim();
}
function getAuthority(input, execute = execFileSync) {
    if (authority) return authority;
    let uncRoot = 'unavailable';
    try {
        uncRoot = wslPath('-w', '/', execute);
        if (!/^\\\\wsl\.localhost\\[^\\/:\x00-\x1f\x7f]+\\$/.test(uncRoot)) throw new Error('Invalid WSL UNC root');
        const provider = uncRoot.replace(/\\+$/, '').replaceAll("'", "''");
        const repository = path.resolve(__dirname, '../..');
        const windowsRepository = (repository.startsWith('/') ? wslPath('-w', repository, execute) : repository).replaceAll("'", "''");
        const script = `
            $root = '${provider}'
            $repo = '${windowsRepository}'
            $drives = @(Get-CimInstance -ClassName Win32_LogicalDisk -ErrorAction Stop |
                Where-Object { $_.ProviderName -and $_.ProviderName.TrimEnd('\\') -eq $root })
            if ($repo.StartsWith($root + '\\', [StringComparison]::OrdinalIgnoreCase)) {
                $relative = $repo.Substring($root.Length + 1)
            } elseif ($repo -match '^[A-Za-z]:\\\\' -and $drives.DeviceID -contains $repo.Substring(0, 2)) {
                $relative = $repo.Substring(3)
            } else { exit 0 }
            $drives | Where-Object {
                Test-Path -LiteralPath (Join-Path ($_.DeviceID + '\\') (Join-Path $relative 'package.json')) -PathType Leaf
            } | Sort-Object DeviceID | Select-Object -ExpandProperty DeviceID`;
        const drives = execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' })
            .split(/\s+/).filter(Boolean);
        if (!drives.every(drive => /^[a-z]:$/i.test(drive))) throw new Error('Invalid mapped drive');
        authority = { uncRoot, drives: drives.map(drive => drive.toUpperCase()), reason: 'WSL provider mapping' };
        debug('route=%s', drives[0] || uncRoot);
        return authority;
    } catch (error) { throw new Error(`Cannot translate ${input}; UNC candidate ${uncRoot}: ${error.message}`); }
}
function toWindowsPath(input) {
    validate(input);
    const driveBacked = /^\/mnt\/[a-z](?:\/|$)/i.test(input);
    const destination = driveBacked ? validate(wslPath('-w', input)) : input;
    if (driveBacked && !/^[a-z]:[\\/]/i.test(destination)) throw new Error(`Invalid translated drive path for ${input}: ${destination}`);
    if (/^[a-z]:/i.test(destination)) { return destination.replaceAll('/', '\\'); }
    const route = getAuthority(input);
    if (input.startsWith('\\\\')) { if (!input.startsWith(route.uncRoot)) throw new Error(`Foreign WSL distro path: ${input}`); return input; }
    return (route.drives.length ? route.drives[0] + '\\' : route.uncRoot) + input.slice(1).replaceAll('/', '\\');
}
function toWindowsCwdPath(input) {
    const destination = toWindowsPath(input);
    if (!/^[a-z]:\\/i.test(destination)) throw new Error(`Cannot translate cwd ${input}; UNC route ${destination}: ${getAuthority(input).reason}`);
    return destination;
}
function toWslPath(input, execute = execFileSync) {
    validate(input);
    if (input.startsWith('/')) return input;
    const route = getAuthority(input, execute);
    if (!input.startsWith('\\\\')) {
        if (route.drives.includes(input.slice(0, 2).toUpperCase())) return input.slice(2).replaceAll('\\', '/');
        return validate(wslPath('-u', input, execute));
    }
    if (!input.startsWith(route.uncRoot)) throw new Error(`Foreign WSL distro path: ${input}`);
    return '/' + input.slice(route.uncRoot.length).replaceAll('\\', '/');
}
module.exports = { toWindowsPath, toWindowsCwdPath, toWslPath };
if (require.main === module) {
    try {
        const [direction, input, extra] = process.argv.slice(2);
        if (!Object.hasOwn(module.exports, direction) || extra !== undefined) throw new Error('Expected toWindowsPath, toWindowsCwdPath or toWslPath and one absolute path');
        process.stdout.write(module.exports[direction](input) + '\n');
    } catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
