# Unified Windows build script for mediasoup_sender.
#
# This is the single Windows addon-build entrypoint. It supports:
#   .\build.ps1
#   .\build.ps1 -NodeJS
#   .\build.ps1 -DepsRoot $env:NATIVE_WORKSPACE_ROOT
#
# This script is build-only. It uses local dependencies already present on disk
# and will fail fast if required inputs are missing.
# Full dependency (re)builds live in workspace\bootstrap-windows.ps1 and are never run from here.

[CmdletBinding()]
param(
    [switch]$NodeJS,
    [ValidateSet("Release", "Debug")][string]$Configuration = "Release",
    [string]$DepsRoot,
    [Alias("WebRtcIncludeDir")][string]$WebRtcSrcDir,
    [string]$FieldTrialsCc,
    [string]$JsonIncludeDir,
    [string]$LibWebRtcLibDir,
    [string]$LibmediasoupclientIncludeDir,
    [string]$LibmediasoupclientLibDir,
    [string]$LibSdptransformIncludeDir,
    [string]$LibSdptransformLibDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$PROJECT_DIR = $PSScriptRoot
$DEPS_DIR = Join-Path $PROJECT_DIR "deps"
$BUILD_DIR = Join-Path $PROJECT_DIR "build"
$LOCAL_WEBRTC_INCLUDE_DIR = Join-Path $DEPS_DIR "libwebrtc\include"
$LOCAL_WEBRTC_FIELD_TRIALS_CC = Join-Path $DEPS_DIR "libwebrtc\src\api\field_trials.cc"
$LOCAL_JSON_INCLUDE_DIR = Join-Path $DEPS_DIR "json\include"
$LOCAL_LIBWEBRTC_LIB_DIR = Join-Path $DEPS_DIR "libwebrtc\lib"
$LOCAL_LIBMEDIASOUPCLIENT_INCLUDE_DIR = Join-Path $DEPS_DIR "libmediasoupclient\include"
$LOCAL_LIBMEDIASOUPCLIENT_LIB_DIR = Join-Path $DEPS_DIR "libmediasoupclient\lib"
$LOCAL_LIBSDPTRANSFORM_INCLUDE_DIR = Join-Path $DEPS_DIR "libsdptransform\include"
$LOCAL_LIBSDPTRANSFORM_LIB_DIR = Join-Path $DEPS_DIR "libsdptransform\lib"
$LOCAL_NODE_ADDON_API_DIR = Join-Path $PROJECT_DIR "node_modules\node-addon-api"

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

    throw "CMake not found. Install CMake or the Visual Studio CMake tools component."
}

function Add-ToPath([string]$PathEntry) {
    if (-not $PathEntry) {
        return
    }

    $resolvedEntry = $PathEntry
    try {
        $resolvedEntry = (Resolve-Path $PathEntry).Path
    } catch {
    }

    $pathEntries = ($env:PATH -split ';') | Where-Object { $_ -ne '' }
    if ($pathEntries -contains $resolvedEntry) {
        return
    }

    $env:PATH = "$resolvedEntry;$env:PATH"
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

function Join-OptionalPath {
    param(
        [string]$Base,
        [string]$Child
    )

    if ([string]::IsNullOrWhiteSpace($Base)) {
        return ""
    }

    return Join-Path $Base $Child
}

function Ensure-VisualStudioEnvironment {
    if ($env:VSINSTALLDIR) {
        return
    }

    $vsWhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    if (-not (Test-Path $vsWhere)) {
        return
    }

    $vsPath = & $vsWhere -latest -property installationPath
    if (-not $vsPath) {
        return
    }

    $vcvarsall = Join-Path $vsPath "VC\Auxiliary\Build\vcvarsall.bat"
    if (-not (Test-Path $vcvarsall)) {
        return
    }

    Write-Host "Setting up Visual Studio environment..." -ForegroundColor Green
    $tempFile = [System.IO.Path]::GetTempFileName()
    try {
        cmd /c "`"$vcvarsall`" x64 && set > `"$tempFile`""
        Get-Content $tempFile | ForEach-Object {
            if ($_ -match "^([^=]+)=(.*)$") {
                [System.Environment]::SetEnvironmentVariable($matches[1], $matches[2], "Process")
            }
        }
    } finally {
        Remove-Item $tempFile -ErrorAction SilentlyContinue
    }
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

$cmakeExe = Get-CMakeExecutable
Add-ToPath (Split-Path -Parent $cmakeExe)
Ensure-VisualStudioEnvironment

Write-Host "=== MediaSoup Sender Native Build ===" -ForegroundColor Cyan
Write-Host "Project: $PROJECT_DIR"
Write-Host "Build:   $BUILD_DIR"
Write-Host "CMake:   $cmakeExe"
Write-Host ""

$resolvedWebRtcIncludeDir = Resolve-ExistingPath -Label "WebRTC include directory" -Candidates @(
    $PSBoundParameters["WebRtcSrcDir"],
    $env:SPEAKEASY_MSENDER_WEBRTC_INCLUDE_DIR,
    $env:SPEAKEASY_MSENDER_WEBRTC_SRC_DIR,
    (Join-OptionalPath $DepsRoot "webrtc-checkout\src"),
    (Join-OptionalPath $DepsRoot "libwebrtc\include"),
    $LOCAL_WEBRTC_INCLUDE_DIR
)
$resolvedJsonIncludeDir = Resolve-ExistingPath -Label "nlohmann/json include directory" -Candidates @(
    $PSBoundParameters["JsonIncludeDir"],
    $env:SPEAKEASY_MSENDER_JSON_INCLUDE_DIR,
    (Join-OptionalPath $DepsRoot "json\include"),
    $LOCAL_JSON_INCLUDE_DIR
)
$resolvedFieldTrialsCc = Resolve-ExistingPath -Label "WebRTC field_trials source file" -Candidates @(
    $PSBoundParameters["FieldTrialsCc"],
    $env:SPEAKEASY_MSENDER_FIELD_TRIALS_CC,
    (Join-OptionalPath $DepsRoot "webrtc-checkout\src\api\field_trials.cc"),
    $LOCAL_WEBRTC_FIELD_TRIALS_CC
)

$resolvedLibWebRtcLibDir = Resolve-ExistingPath -Label "libwebrtc library directory" -Candidates @(
    $PSBoundParameters["LibWebRtcLibDir"],
    $env:SPEAKEASY_MSENDER_LIBWEBRTC_LIB_DIR,
    (Join-OptionalPath $DepsRoot "webrtc-checkout\src\out\Release\obj"),
    (Join-OptionalPath $DepsRoot "libwebrtc\lib"),
    $LOCAL_LIBWEBRTC_LIB_DIR
)
$resolvedLibmediasoupclientIncludeDir = Resolve-ExistingPath -Label "libmediasoupclient include directory" -Candidates @(
    $PSBoundParameters["LibmediasoupclientIncludeDir"],
    $env:SPEAKEASY_MSENDER_LIBMEDIASOUPCLIENT_INCLUDE_DIR,
    (Join-OptionalPath $DepsRoot "libmediasoupclient\include"),
    $LOCAL_LIBMEDIASOUPCLIENT_INCLUDE_DIR
)
$resolvedLibmediasoupclientLibDir = Resolve-ExistingPath -Label "libmediasoupclient library directory" -Candidates @(
    $PSBoundParameters["LibmediasoupclientLibDir"],
    $env:SPEAKEASY_MSENDER_LIBMEDIASOUPCLIENT_LIB_DIR,
    (Join-OptionalPath $DepsRoot "libmediasoupclient-build\Release"),
    (Join-OptionalPath $DepsRoot "libmediasoupclient\lib"),
    $LOCAL_LIBMEDIASOUPCLIENT_LIB_DIR
)
$resolvedLibSdptransformIncludeDir = Resolve-ExistingPath -Label "libsdptransform include directory" -Candidates @(
    $PSBoundParameters["LibSdptransformIncludeDir"],
    $env:SPEAKEASY_MSENDER_LIBSDPTRANSFORM_INCLUDE_DIR,
    (Join-OptionalPath $DepsRoot "libmediasoupclient-build\_deps\libsdptransform-src\include"),
    $LOCAL_LIBSDPTRANSFORM_INCLUDE_DIR
)
$resolvedLibSdptransformLibDir = Resolve-ExistingPath -Label "libsdptransform library directory" -Candidates @(
    $PSBoundParameters["LibSdptransformLibDir"],
    $env:SPEAKEASY_MSENDER_LIBSDPTRANSFORM_LIB_DIR,
    (Join-OptionalPath $DepsRoot "libmediasoupclient-build\_deps\libsdptransform-build\Release"),
    $LOCAL_LIBSDPTRANSFORM_LIB_DIR
)

foreach ($requiredLib in @(
    (Join-Path $resolvedLibWebRtcLibDir "webrtc.lib"),
    (Join-Path $resolvedLibmediasoupclientLibDir "mediasoupclient.lib"),
    (Join-Path $resolvedLibSdptransformLibDir "sdptransform.lib")
)) {
    if (-not (Test-Path $requiredLib)) {
        throw "Required library artifact not found: $requiredLib"
    }
}

$allInputsAreLocal = (
    ($resolvedWebRtcIncludeDir -eq (Resolve-Path $LOCAL_WEBRTC_INCLUDE_DIR).Path) -and
    ($resolvedFieldTrialsCc -eq (Resolve-Path $LOCAL_WEBRTC_FIELD_TRIALS_CC).Path) -and
    ($resolvedJsonIncludeDir -eq (Resolve-Path $LOCAL_JSON_INCLUDE_DIR).Path) -and
    ($resolvedLibWebRtcLibDir -eq (Resolve-Path $LOCAL_LIBWEBRTC_LIB_DIR).Path) -and
    ($resolvedLibmediasoupclientIncludeDir -eq (Resolve-Path $LOCAL_LIBMEDIASOUPCLIENT_INCLUDE_DIR).Path) -and
    ($resolvedLibmediasoupclientLibDir -eq (Resolve-Path $LOCAL_LIBMEDIASOUPCLIENT_LIB_DIR).Path) -and
    ($resolvedLibSdptransformIncludeDir -eq (Resolve-Path $LOCAL_LIBSDPTRANSFORM_INCLUDE_DIR).Path) -and
    ($resolvedLibSdptransformLibDir -eq (Resolve-Path $LOCAL_LIBSDPTRANSFORM_LIB_DIR).Path)
)
if ($allInputsAreLocal) {
    $manifestVerifier = Join-Path (Resolve-Path (Join-Path $PROJECT_DIR "..\..")).Path "scripts\native\verify-native-dependency-manifest.js"
    Invoke-CheckedCommand -Label "Native dependency manifest verification" -ScriptBlock {
        & node $manifestVerifier --only mediasoupSenderWindows
    }
} else {
    Write-Host "Native dependency manifest verification skipped: one or more inputs were resolved from workspace paths instead of the local staged deps bundle." -ForegroundColor Yellow
}

Write-Section "Step 1: Preparing addon build"

if (-not (Test-Path (Join-Path $PROJECT_DIR "node_modules"))) {
    throw "node_modules is missing at $PROJECT_DIR. Install JavaScript dependencies before running the native build."
}

if (-not (Test-Path $LOCAL_NODE_ADDON_API_DIR)) {
    throw "node-addon-api headers not found at $LOCAL_NODE_ADDON_API_DIR"
}

if ($NodeJS) {
    Write-Host "Building for system Node.js" -ForegroundColor Cyan
    $nodeVersion = (node -v).TrimStart('v')
    $cmakeJsDir = Join-Path $env:USERPROFILE ".cmake-js\node-x64\v$nodeVersion"
    $nodeLibSubdir = "win-x64"

    if (-not (Test-Path (Join-Path $cmakeJsDir "include\node\node.h"))) {
        throw "Node.js headers are missing at $cmakeJsDir. Install cmake-js runtime headers before running the build."
    }

    $runtimeName = "Node.js $nodeVersion"
} else {
    $electronVersion = "43.8.13"
    $cmakeJsDir = Join-Path $env:USERPROFILE ".cmake-js\electron-x64\v$electronVersion"
    $nodeLibSubdir = "x64"

    if (-not (Test-Path (Join-Path $cmakeJsDir "include\node\node.h"))) {
        throw "Electron headers are missing at $cmakeJsDir. Install cmake-js runtime headers before running the build."
    }

    $runtimeName = "Electron $electronVersion"
}

if (Test-Path -LiteralPath $BUILD_DIR) {
    throw "NATIVE_BUILD_OUTPUT_PRESENT ${BUILD_DIR}: remove it from WSL before building (bash native/mediasoup_sender/build-windows-from-wsl.sh does); this build never deletes executed outputs from Windows."
}
New-Item -ItemType Directory -Path $BUILD_DIR | Out-Null

Write-Host "Resolved WebRTC include: $resolvedWebRtcIncludeDir" -ForegroundColor DarkGray
Write-Host "Resolved field_trials:  $resolvedFieldTrialsCc" -ForegroundColor DarkGray
Write-Host "Resolved JSON include:  $resolvedJsonIncludeDir" -ForegroundColor DarkGray
Write-Host "Resolved MSC include:   $resolvedLibmediasoupclientIncludeDir" -ForegroundColor DarkGray
Write-Host "Resolved MSC lib:       $resolvedLibmediasoupclientLibDir" -ForegroundColor DarkGray
Write-Host "Resolved SDP include:   $resolvedLibSdptransformIncludeDir" -ForegroundColor DarkGray
Write-Host "Resolved SDP lib:       $resolvedLibSdptransformLibDir" -ForegroundColor DarkGray
Write-Host "Target runtime:         $runtimeName" -ForegroundColor DarkGray

Set-Location $BUILD_DIR

$cmakeConfigureArgs = @(
    "-G", "Visual Studio 17 2022",
    "-A", "x64",
    "-DCMAKE_SUPPRESS_REGENERATION=ON",
    "-DCMAKE_JS_INC=$cmakeJsDir\include\node;$LOCAL_NODE_ADDON_API_DIR",
    "-DCMAKE_JS_LIB=$cmakeJsDir\$nodeLibSubdir\node.lib",
    "-DSPEAKEASY_WEBRTC_INCLUDE_DIR=$resolvedWebRtcIncludeDir",
    "-DSPEAKEASY_LIBWEBRTC_LIB_DIR=$resolvedLibWebRtcLibDir",
    "-DSPEAKEASY_JSON_INCLUDE_DIR=$resolvedJsonIncludeDir",
    "-DSPEAKEASY_FIELD_TRIALS_CC=$resolvedFieldTrialsCc",
    "-DSPEAKEASY_LIBMEDIASOUPCLIENT_INCLUDE_DIR=$resolvedLibmediasoupclientIncludeDir",
    "-DSPEAKEASY_LIBMEDIASOUPCLIENT_LIB_DIR=$resolvedLibmediasoupclientLibDir",
    "-DSPEAKEASY_LIBSDPTRANSFORM_INCLUDE_DIR=$resolvedLibSdptransformIncludeDir",
    "-DSPEAKEASY_LIBSDPTRANSFORM_LIB_DIR=$resolvedLibSdptransformLibDir",
    ".."
)

Write-Section "Step 2: Configuring addon with CMake"
Invoke-CheckedCommand -Label "CMake configure" -ScriptBlock {
    & $cmakeExe @cmakeConfigureArgs
}

Write-Section "Step 3: Building addon"
Invoke-CheckedCommand -Label "CMake build" -ScriptBlock {
    & $cmakeExe --build . --config $Configuration --parallel
}


Set-Location $PROJECT_DIR

Write-Section "Build complete"

$nodeFileCandidates = @(
    (Join-Path $BUILD_DIR "Release\Release\mediasoup_sender.node"),
    (Join-Path $BUILD_DIR "Release\mediasoup_sender.node")
)
$nodeFile = $nodeFileCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($nodeFile) {
    $sizeKb = [math]::Round((Get-Item $nodeFile).Length / 1KB, 2)
    Write-Host "Output: $nodeFile" -ForegroundColor Green
    Write-Host "Size:   $sizeKb KB" -ForegroundColor Green
} else {
    throw "Addon build completed but mediasoup_sender.node was not found in the expected output locations."
}
