# Full Windows dependency workspace bootstrap for mediasoup_sender.
# This script is intentionally separate from build.ps1 and is never invoked by normal addon builds.

[CmdletBinding()]
param(
    [string]$WorkspaceRoot = $env:NATIVE_WORKSPACE_ROOT,
    [switch]$BuildOnly,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$PINS_FILE = Join-Path $PSScriptRoot "workspace-pins.json"
$MINIMUM_FREE_BYTES = 80GB
$CMAKE_PATH_CANDIDATES = @(
    "C:\Program Files\CMake\bin\cmake.exe",
    "C:\Program Files\Microsoft Visual Studio\2022\Community\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe",
    "C:\Program Files\Microsoft Visual Studio\2022\Professional\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe",
    "C:\Program Files\Microsoft Visual Studio\2022\Enterprise\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe",
    "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe"
)

function Write-Section([string]$Message) {
    Write-Host ""
    Write-Host "=== $Message ===" -ForegroundColor Cyan
}

function Resolve-ExistingPath {
    param(
        [Parameter(Mandatory = $true)][string]$Label,
        [Parameter(Mandatory = $true)][AllowEmptyString()][string[]]$Candidates
    )

    $checked = New-Object System.Collections.Generic.List[string]
    foreach ($candidate in $Candidates) {
        if ([string]::IsNullOrWhiteSpace($candidate)) {
            continue
        }

        $checked.Add($candidate)
        if (Test-Path $candidate) {
            return (Resolve-Path $candidate).Path
        }
    }

    throw "$Label not found. Checked: $($checked -join ', ')"
}

function Invoke-CheckedCommand {
    param(
        [Parameter(Mandatory = $true)][string]$Label,
        [Parameter(Mandatory = $true)][scriptblock]$ScriptBlock
    )

    & $ScriptBlock
    if ($LASTEXITCODE -ne 0) {
        throw "$Label failed with exit code $LASTEXITCODE."
    }
}

function Remove-DirectoryStrict {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Label
    )

    if (-not (Test-Path $Path)) {
        return
    }

    Write-Host "Cleaning existing $Label..." -ForegroundColor Yellow
    try {
        Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
    } catch {
        throw "Failed to remove $Label at '$Path'. Close any process locking files and retry. $($_.Exception.Message)"
    }

    if (Test-Path $Path) {
        throw "$Label cleanup was incomplete at '$Path'. Refusing to continue with stale artifacts present."
    }
}

function Ensure-Directory([string]$Path) {
    if (-not (Test-Path $Path)) {
        New-Item -ItemType Directory -Force -Path $Path | Out-Null
    }
}

function Get-CMakeExecutable {
    foreach ($candidate in $CMAKE_PATH_CANDIDATES) {
        if (Test-Path $candidate) {
            return $candidate
        }
    }

    $cmakeCommand = Get-Command cmake -ErrorAction SilentlyContinue
    if ($cmakeCommand) {
        return $cmakeCommand.Source
    }

    throw "CMake not found. Install CMake 3.14+ or the Visual Studio CMake tools component."
}

function Get-RequiredPin([string]$Name) {
    $property = $script:Pins.PSObject.Properties[$Name]
    if (-not $property) {
        throw "Missing '$Name' entry in $PINS_FILE."
    }

    $pin = $property.Value
    if (-not $pin.url -or -not $pin.commit) {
        throw "Pin '$Name' must define non-empty url and commit fields in $PINS_FILE."
    }
    if ($pin.commit -notmatch '^[0-9a-f]{40}$') {
        throw "Pin '$Name' has an invalid commit SHA: $($pin.commit)"
    }

    return $pin
}

function Get-GitHead {
    param(
        [Parameter(Mandatory = $true)][string]$GitExe,
        [Parameter(Mandatory = $true)][string]$RepoPath,
        [Parameter(Mandatory = $true)][string]$Label
    )

    if (-not (Test-Path $RepoPath)) {
        throw "$Label checkout not found: $RepoPath"
    }

    $headOutput = & $GitExe -C $RepoPath rev-parse HEAD
    if ($LASTEXITCODE -ne 0) {
        throw "Unable to read $Label checkout HEAD at '$RepoPath' (exit code $LASTEXITCODE)."
    }
    return ([string]::Join('', $headOutput)).Trim().ToLowerInvariant()
}

function Assert-PinnedCheckout {
    param(
        [Parameter(Mandatory = $true)][string]$GitExe,
        [Parameter(Mandatory = $true)][string]$RepoPath,
        [Parameter(Mandatory = $true)][string]$Label,
        [Parameter(Mandatory = $true)][string]$Commit
    )

    $observed = Get-GitHead -GitExe $GitExe -RepoPath $RepoPath -Label $Label
    if ($observed -ne $Commit.ToLowerInvariant()) {
        throw "$Label checkout pin mismatch at '$RepoPath': observed $observed, pinned $Commit."
    }
    Write-Host "$Label pin verified: $observed" -ForegroundColor Green
}

function Ensure-PinnedCheckout {
    param(
        [Parameter(Mandatory = $true)][string]$GitExe,
        [Parameter(Mandatory = $true)][string]$Label,
        [Parameter(Mandatory = $true)][object]$Pin,
        [Parameter(Mandatory = $true)][string]$TargetPath,
        [Parameter(Mandatory = $true)][bool]$SkipClone
    )

    if (-not (Test-Path $TargetPath)) {
        if ($SkipClone) {
            throw "$Label checkout not found for -BuildOnly: $TargetPath"
        }
        Invoke-CheckedCommand -Label "$Label clone" -ScriptBlock {
            & $GitExe clone $Pin.url $TargetPath
        }
        Invoke-CheckedCommand -Label "$Label checkout" -ScriptBlock {
            & $GitExe -C $TargetPath checkout --detach $Pin.commit
        }
    }

    Assert-PinnedCheckout -GitExe $GitExe -RepoPath $TargetPath -Label $Label -Commit $Pin.commit
}

if (-not (Test-Path $PINS_FILE)) {
    throw "Workspace pins file not found: $PINS_FILE"
}

try {
    $Pins = Get-Content -LiteralPath $PINS_FILE -Raw | ConvertFrom-Json
} catch {
    throw "Failed to read workspace pins from '$PINS_FILE': $($_.Exception.Message)"
}

$depotToolsPin = Get-RequiredPin "depotTools"
$webRtcPin = Get-RequiredPin "webrtc"
$mediasoupclientPin = Get-RequiredPin "libmediasoupclient"
$sdptransformPin = Get-RequiredPin "libsdptransform"
$jsonPin = Get-RequiredPin "json"
if ([string]::IsNullOrWhiteSpace($WorkspaceRoot)) {
    throw "WorkspaceRoot must be a non-empty path."
}
$resolvedWorkspaceRoot = [System.IO.Path]::GetFullPath($WorkspaceRoot)

if ($DryRun) {
    Write-Host "=== mediasoup_sender Windows Workspace Bootstrap (dry run) ===" -ForegroundColor Cyan
    Write-Host "Workspace root: $resolvedWorkspaceRoot"
    Write-Host "Build only:     $BuildOnly"
    Write-Host ""
    Write-Host "Resolved pins:"
    Write-Host "  depot_tools:         $($depotToolsPin.commit) ($($depotToolsPin.url))"
    Write-Host "  WebRTC:              $($webRtcPin.commit) ($($webRtcPin.milestone), $($webRtcPin.branch))"
    Write-Host "  libmediasoupclient:  $($mediasoupclientPin.commit) (tag $($mediasoupclientPin.tag))"
    Write-Host "  libsdptransform:     $($sdptransformPin.commit) (tag $($sdptransformPin.tag))"
    Write-Host "  nlohmann/json:       $($jsonPin.commit) (tag $($jsonPin.tag))"
    Write-Host ""
    Write-Host "Stage plan:"
    Write-Host "  0. Validate Git, Python 3, CMake, VS2022, and fresh-fetch disk capacity"
    Write-Host "  1. Clone or verify depot_tools"
    Write-Host "  2. Fetch/sync or verify the WebRTC checkout"
    Write-Host "  3. Generate and build WebRTC Release output"
    Write-Host "  4. Clone or verify nlohmann/json"
    Write-Host "  5. Clone or verify libmediasoupclient"
    Write-Host "  6. Configure and build libmediasoupclient; verify libsdptransform"
    Write-Host "  7. Validate every setup-deps.js workspace input"
    exit 0
}

Write-Section "Stage 0: Preflight"
$gitCommand = Get-Command git -ErrorAction SilentlyContinue
if (-not $gitCommand) {
    throw "Git is not installed or is not available on PATH."
}
$pythonCommand = Get-Command python3 -ErrorAction SilentlyContinue
if (-not $pythonCommand) {
    throw "Python 3 is not installed or python3 is not available on PATH."
}
$gitExe = $gitCommand.Source
$pythonExe = $pythonCommand.Source
$cmakeExe = Get-CMakeExecutable
$cmakeVersionOutput = & $cmakeExe --version
if ($LASTEXITCODE -ne 0) {
    throw "CMake version check failed with exit code $LASTEXITCODE."
}
$cmakeVersionLine = [string](@($cmakeVersionOutput)[0])
if ($cmakeVersionLine -notmatch '^cmake version ([0-9]+\.[0-9]+(?:\.[0-9]+)?)') {
    throw "Unable to parse CMake version from: $cmakeVersionLine"
}
$cmakeVersion = [version]$matches[1]
if ($cmakeVersion -lt [version]"3.14") {
    throw "CMake 3.14 or newer is required; found $cmakeVersion."
}
$vsWhere = Resolve-ExistingPath -Label "Visual Studio Installer vswhere.exe" -Candidates @(
    "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
)
$vsInstall = & $vsWhere -latest -version "[17.0,18.0)" -products "*" -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if ($LASTEXITCODE -ne 0) {
    throw "Visual Studio 2022 detection failed with exit code $LASTEXITCODE."
}
if (-not $vsInstall) {
    throw "Visual Studio 2022 with the Desktop development with C++ workload was not found."
}

if (-not $BuildOnly) {
    $workspaceDriveRoot = [System.IO.Path]::GetPathRoot($resolvedWorkspaceRoot)
    $driveInfo = [System.IO.DriveInfo]::new($workspaceDriveRoot)
    if (-not $driveInfo.IsReady) {
        throw "Workspace drive is not ready: $workspaceDriveRoot"
    }
    if ($driveInfo.AvailableFreeSpace -lt $MINIMUM_FREE_BYTES) {
        $freeGb = [math]::Round($driveInfo.AvailableFreeSpace / 1GB, 2)
        throw "Workspace drive requires at least 80GB free for a fresh fetch; $freeGb GB is available on $workspaceDriveRoot."
    }
}

$env:DEPOT_TOOLS_WIN_TOOLCHAIN = "0"
Ensure-Directory $resolvedWorkspaceRoot
Write-Host "Git:          $gitExe" -ForegroundColor Green
Write-Host "Python 3:     $pythonExe" -ForegroundColor Green
Write-Host "CMake:        $cmakeExe" -ForegroundColor Green
Write-Host "Visual Studio: $vsInstall" -ForegroundColor Green

$depotToolsDir = Join-Path $resolvedWorkspaceRoot "depot_tools"
$webRtcCheckoutDir = Join-Path $resolvedWorkspaceRoot "webrtc-checkout"
$webRtcSourceDir = Join-Path $webRtcCheckoutDir "src"
$webRtcOutputDir = Join-Path $webRtcSourceDir "out\Release"
$jsonDir = Join-Path $resolvedWorkspaceRoot "json"
$mediasoupclientDir = Join-Path $resolvedWorkspaceRoot "libmediasoupclient"
$mediasoupclientBuildDir = Join-Path $resolvedWorkspaceRoot "libmediasoupclient-build"

Write-Section "Stage 1: depot_tools"
Ensure-PinnedCheckout -GitExe $gitExe -Label "depot_tools" -Pin $depotToolsPin -TargetPath $depotToolsDir -SkipClone $BuildOnly.IsPresent
$env:PATH = "$depotToolsDir;$env:PATH"

Write-Section "Stage 2: WebRTC checkout"
if (-not (Test-Path $webRtcSourceDir)) {
    if ($BuildOnly) {
        throw "WebRTC checkout not found for -BuildOnly: $webRtcSourceDir"
    }
    Ensure-Directory $webRtcCheckoutDir
    Push-Location $webRtcCheckoutDir
    try {
        Invoke-CheckedCommand -Label "WebRTC fetch" -ScriptBlock {
            & fetch --nohooks webrtc
        }
    } finally {
        Pop-Location
    }
    Invoke-CheckedCommand -Label "WebRTC checkout" -ScriptBlock {
        & $gitExe -C $webRtcSourceDir checkout --detach $webRtcPin.commit
    }
    Push-Location $webRtcCheckoutDir
    try {
        Invoke-CheckedCommand -Label "WebRTC gclient sync" -ScriptBlock {
            & gclient sync -D --with_branch_heads --nohooks
        }
        Invoke-CheckedCommand -Label "WebRTC gclient runhooks" -ScriptBlock {
            & gclient runhooks
        }
    } finally {
        Pop-Location
    }
}
Assert-PinnedCheckout -GitExe $gitExe -RepoPath $webRtcSourceDir -Label "WebRTC" -Commit $webRtcPin.commit

Write-Section "Stage 3: WebRTC build"
Ensure-Directory $webRtcOutputDir
$gnArgs = @'
is_debug=false
is_component_build=false
rtc_include_tests=false
rtc_build_examples=false
rtc_build_tools=false
treat_warnings_as_errors=false
use_rtti=true
use_custom_libcxx=false
target_cpu="x64"
target_os="win"
is_clang=false
enable_iterator_debugging=false
'@
$gnArgsFile = Join-Path $webRtcOutputDir "args.gn"
[System.IO.File]::WriteAllText($gnArgsFile, "$gnArgs`r`n", [System.Text.Encoding]::ASCII)
Push-Location $webRtcSourceDir
try {
    Invoke-CheckedCommand -Label "WebRTC GN generation" -ScriptBlock {
        & gn gen out\Release
    }
    Invoke-CheckedCommand -Label "WebRTC build" -ScriptBlock {
        & autoninja -C out\Release webrtc
    }
} finally {
    Pop-Location
}
$webRtcLib = Resolve-ExistingPath -Label "WebRTC build output webrtc.lib" -Candidates @(
    (Join-Path $webRtcOutputDir "obj\webrtc.lib")
)
Write-Host "WebRTC output verified: $webRtcLib" -ForegroundColor Green

Write-Section "Stage 4: nlohmann/json checkout"
Ensure-PinnedCheckout -GitExe $gitExe -Label "nlohmann/json" -Pin $jsonPin -TargetPath $jsonDir -SkipClone $BuildOnly.IsPresent

Write-Section "Stage 5: libmediasoupclient checkout"
Ensure-PinnedCheckout -GitExe $gitExe -Label "libmediasoupclient" -Pin $mediasoupclientPin -TargetPath $mediasoupclientDir -SkipClone $BuildOnly.IsPresent

Write-Section "Stage 6: libmediasoupclient build"
Remove-DirectoryStrict -Path $mediasoupclientBuildDir -Label "libmediasoupclient build directory"
Ensure-Directory $mediasoupclientBuildDir
$cmakeArgs = @(
    "-G", "Visual Studio 17 2022",
    "-A", "x64",
    "-DCMAKE_BUILD_TYPE=Release",
    "-DLIBWEBRTC_INCLUDE_PATH=$webRtcSourceDir",
    "-DLIBWEBRTC_BINARY_PATH=$webRtcOutputDir\obj",
    "-DCMAKE_CXX_STANDARD=17",
    "-DMEDIASOUPCLIENT_BUILD_TESTS=OFF",
    $mediasoupclientDir
)
Push-Location $mediasoupclientBuildDir
try {
    Invoke-CheckedCommand -Label "libmediasoupclient CMake configure" -ScriptBlock {
        & $cmakeExe @cmakeArgs
    }
} finally {
    Pop-Location
}
$sdptransformSourceDir = Join-Path $mediasoupclientBuildDir "_deps\libsdptransform-src"
Assert-PinnedCheckout -GitExe $gitExe -RepoPath $sdptransformSourceDir -Label "libsdptransform" -Commit $sdptransformPin.commit
Push-Location $mediasoupclientBuildDir
try {
    Invoke-CheckedCommand -Label "libmediasoupclient build" -ScriptBlock {
        & $cmakeExe --build . --config Release --parallel
    }
} finally {
    Pop-Location
}
$mediasoupclientLib = Resolve-ExistingPath -Label "libmediasoupclient build output" -Candidates @(
    (Join-Path $mediasoupclientBuildDir "Release\mediasoupclient.lib")
)
$sdptransformLib = Resolve-ExistingPath -Label "libsdptransform build output" -Candidates @(
    (Join-Path $mediasoupclientBuildDir "_deps\libsdptransform-build\Release\sdptransform.lib")
)
Write-Host "libmediasoupclient output verified: $mediasoupclientLib" -ForegroundColor Green
Write-Host "libsdptransform output verified:    $sdptransformLib" -ForegroundColor Green

Write-Section "Stage 7: Final validation"
$requiredWorkspaceInputs = @(
    @{ Label = "Dependency source root"; Path = $resolvedWorkspaceRoot },
    @{ Label = "WebRTC source root"; Path = $webRtcSourceDir },
    @{ Label = "webrtc.lib"; Path = (Join-Path $webRtcOutputDir "obj\webrtc.lib") },
    @{ Label = "field_trials.cc"; Path = (Join-Path $webRtcSourceDir "api\field_trials.cc") },
    @{ Label = "json include directory"; Path = (Join-Path $jsonDir "include") },
    @{ Label = "libmediasoupclient include directory"; Path = (Join-Path $mediasoupclientDir "include") },
    @{ Label = "mediasoupclient.lib"; Path = (Join-Path $mediasoupclientBuildDir "Release\mediasoupclient.lib") },
    @{ Label = "libsdptransform include directory"; Path = (Join-Path $sdptransformSourceDir "include") },
    @{ Label = "sdptransform.lib"; Path = (Join-Path $mediasoupclientBuildDir "_deps\libsdptransform-build\Release\sdptransform.lib") }
)
foreach ($workspaceInput in $requiredWorkspaceInputs) {
    Resolve-ExistingPath -Label $workspaceInput.Label -Candidates @($workspaceInput.Path) | Out-Null
    Write-Host "$($workspaceInput.Label): $($workspaceInput.Path)" -ForegroundColor Green
}

Write-Host ""
Write-Host "Workspace bootstrap complete: $resolvedWorkspaceRoot" -ForegroundColor Green
Write-Host "Next steps:"
Write-Host "  1. cd native\mediasoup_sender"
Write-Host "  2. node scripts\setup-deps.js --source-root `"$resolvedWorkspaceRoot`""
Write-Host "  3. .\build.ps1"
