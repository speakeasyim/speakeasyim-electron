[CmdletBinding(DefaultParameterSetName = 'Bootstrap')]
param(
    [Parameter(ParameterSetName = 'ShowContract', Mandatory = $true)]
    [switch]$ShowContract,

    [Parameter(ParameterSetName = 'Bootstrap', Mandatory = $true)]
    [string]$PublicHostname,

    [Parameter(ParameterSetName = 'Bootstrap', Mandatory = $true)]
    [string]$AdminEmail,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$AdminPasswordFile,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$AdminPassword,

    [Parameter(ParameterSetName = 'Bootstrap', Mandatory = $true)]
    [string]$AcmeEmail,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [ValidateSet('managed-provider', 'bring-your-own-domain')]
    [string]$DdnsMode,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$DdnsProvider,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$DdnsHostname,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$DdnsTokenFile,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$DdnsToken,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [ValidateSet('sqlite', 'postgres')]
    [string]$DatabaseType,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$PostgresHost,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$PostgresPort,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$PostgresDatabase,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$PostgresUser,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$PostgresPasswordFile,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$PostgresPassword,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$PostgresSslMode,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [ValidateSet('dns-01', 'http-01')]
    [string]$TlsChallengeType,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$HttpsPort,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$PublicHttpsPort,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$WebRtcPort,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$MediaMinPort,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$MediaMaxPort,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$IncludeTransportPortRanges,

    [Parameter(ParameterSetName = 'Bootstrap')]
    $RouterAutoMapRequested,

    [Parameter(ParameterSetName = 'Firewall', Mandatory = $true)]
    [ValidateSet('Apply', 'Remove')]
    [string]$FirewallAction,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [switch]$ConfigureFirewall,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [Parameter(ParameterSetName = 'Firewall')]
    [string]$WindowsInstallRoot = "$env:ProgramFiles\Speakeasy Self Host",

    [Parameter(ParameterSetName = 'Bootstrap')]
    [Parameter(ParameterSetName = 'Firewall')]
    [string]$WindowsDataRoot = "$env:ProgramData\SpeakeasySelfHost",

    [Parameter(ParameterSetName = 'Bootstrap')]
    [Parameter(ParameterSetName = 'Firewall')]
    [string]$ServiceName = 'SpeakeasySelfHost',

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$ServiceDisplayName = 'Speakeasy Self Host',

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$ServiceDescription = 'Speakeasy self-host server',

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$ServiceMetadataPath,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [switch]$RegisterService,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [switch]$StartService,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$NodeCommand,

    [Parameter(ParameterSetName = 'Bootstrap')]
    [string]$NodeCliPath
)

if ($PSBoundParameters.ContainsKey('AdminPassword')) {
    throw '-AdminPassword is not accepted; provide -AdminPasswordFile with a secret file path.'
}
if ($PSBoundParameters.ContainsKey('DdnsToken')) {
    throw '-DdnsToken is not accepted; provide -DdnsTokenFile with a secret file path.'
}
if ($PSBoundParameters.ContainsKey('PostgresPassword')) {
    throw '-PostgresPassword is not accepted; provide -PostgresPasswordFile with a secret file path.'
}

$ErrorActionPreference = 'Stop'

function Get-BootstrapLogPath {
    param(
        [string]$WindowsDataRoot,
        [string]$WindowsInstallRoot
    )

    $candidates = @()

    if ($WindowsDataRoot) {
        $candidates += (Join-Path $WindowsDataRoot 'logs\bootstrap-install.log')
    }

    if ($env:TEMP) {
        $candidates += (Join-Path $env:TEMP 'SpeakeasySelfHost\bootstrap-install.log')
    }

    if ($WindowsInstallRoot) {
        $candidates += (Join-Path $WindowsInstallRoot 'bootstrap-install.log')
    }

    foreach ($candidate in $candidates) {
        if (-not $candidate) {
            continue
        }

        $parent = Split-Path -Parent $candidate
        if ($parent) {
            New-Item -ItemType Directory -Path $parent -Force | Out-Null
        }

        return $candidate
    }

    throw 'Unable to determine a writable bootstrap log path.'
}

function Protect-BootstrapLog {
    param([string]$Path)

    if (-not (Test-Path -LiteralPath $Path)) {
        return
    }

    $headerValuePattern = '^(Username|RunAs User|Host Application):.*$'
    $machinePattern = '^Machine: [^(]*'
    $lines = @(Get-Content -LiteralPath $Path)
    $protected = foreach ($line in $lines) {
        $text = [string]$line
        $text = $text -replace $headerValuePattern, '$1: <removed>'
        $text = $text -replace $machinePattern, 'Machine: <removed> '
        if ($env:USERPROFILE) {
            $text = $text -replace [regex]::Escape($env:USERPROFILE), '%USERPROFILE%'
        }
        if ($env:USERDOMAIN -and $env:USERNAME) {
            $text = $text -replace [regex]::Escape("$($env:USERDOMAIN)\$($env:USERNAME)"), '<user>'
        }
        if ($env:COMPUTERNAME) {
            $text = $text -replace ('\b' + [regex]::Escape($env:COMPUTERNAME) + '\b'), '<computer>'
        }
        $text
    }
    Set-Content -LiteralPath $Path -Value $protected -Encoding UTF8
}

function Stop-BootstrapTranscript {
    param(
        [bool]$Started,
        [string]$Path
    )

    if (-not $Started) {
        return
    }

    try {
        Stop-Transcript | Out-Null
    } catch {
    }
    Protect-BootstrapLog -Path $Path
}

function Get-ServerEnvValues {
    param([string]$WindowsDataRoot)

    $envPath = Join-Path $WindowsDataRoot 'config\server.env'
    if (-not (Test-Path -LiteralPath $envPath)) {
        throw "Server configuration does not exist: $envPath"
    }

    $values = @{}
    foreach ($line in Get-Content -LiteralPath $envPath) {
        if ($line -match '^([A-Z0-9_]+)=(.*)$') {
            $values[$Matches[1]] = $Matches[2]
        }
    }
    return $values
}

function Get-ServerEnvPort {
    param(
        [hashtable]$Values,
        [string]$Key
    )

    $text = [string]$Values[$Key]
    $port = 0
    if (-not [int]::TryParse($text, [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
        throw "server.env has no valid $Key (found '$text')."
    }
    return $port
}

function Get-SelfHostFirewallGroup {
    param([string]$ServiceName)
    return "Speakeasy Self Host ($ServiceName)"
}

function Get-SelfHostFirewallPrograms {
    param([string]$WindowsInstallRoot)

    $appRoot = Join-Path $WindowsInstallRoot 'app'
    return [pscustomobject]@{
        server = Join-Path $appRoot 'runtime\node\node.exe'
        mediaWorker = Join-Path $appRoot 'mediasoupServer\node_modules\mediasoup\worker\out\Release\mediasoup-worker.exe'
    }
}

function Remove-SelfHostFirewallRules {
    param(
        [string]$WindowsInstallRoot,
        [string]$ServiceName
    )

    $group = Get-SelfHostFirewallGroup -ServiceName $ServiceName
    $programs = Get-SelfHostFirewallPrograms -WindowsInstallRoot $WindowsInstallRoot
    $ruleNames = @{}
    foreach ($rule in @(Get-NetFirewallRule | Where-Object { $_.Group -eq $group })) {
        $ruleNames[$rule.Name] = $rule.DisplayName
    }
    $programFilters = @(Get-NetFirewallApplicationFilter | Where-Object { $_.Program -ieq $programs.server -or $_.Program -ieq $programs.mediaWorker })
    foreach ($rule in @($programFilters | Get-NetFirewallRule)) {
        $ruleNames[$rule.Name] = $rule.DisplayName
    }
    foreach ($name in @($ruleNames.Keys)) {
        Remove-NetFirewallRule -Name $name
        Write-Host "Firewall rule removed: $($ruleNames[$name])"
    }
}

function Get-SelfHostFirewallRulePlan {
    param(
        [string]$WindowsInstallRoot,
        [string]$WindowsDataRoot
    )

    $values = Get-ServerEnvValues -WindowsDataRoot $WindowsDataRoot
    $httpsPort = Get-ServerEnvPort -Values $values -Key 'FASTIFY_LISTEN_PORT'
    $mediaPort = Get-ServerEnvPort -Values $values -Key 'MEDIASOUP_WEBRTC_PORT'
    $workerCount = 0
    if (-not [int]::TryParse([string]$values['MEDIASOUP_NUM_WORKERS'], [ref]$workerCount) -or $workerCount -lt 1) {
        throw "server.env has no valid MEDIASOUP_NUM_WORKERS (found '$($values['MEDIASOUP_NUM_WORKERS'])')."
    }
    $mediaPorts = if ($workerCount -gt 1) { "$mediaPort-$($mediaPort + $workerCount - 1)" } else { "$mediaPort" }
    $programs = Get-SelfHostFirewallPrograms -WindowsInstallRoot $WindowsInstallRoot
    foreach ($program in @($programs.server, $programs.mediaWorker)) {
        if (-not (Test-Path -LiteralPath $program)) {
            throw "Firewall rule program does not exist: $program"
        }
    }

    $rules = @(
        [pscustomobject]@{ purpose = 'HTTPS'; program = $programs.server; protocol = 'TCP'; ports = "$httpsPort" },
        [pscustomobject]@{ purpose = 'media UDP'; program = $programs.mediaWorker; protocol = 'UDP'; ports = $mediaPorts },
        [pscustomobject]@{ purpose = 'media TCP'; program = $programs.mediaWorker; protocol = 'TCP'; ports = $mediaPorts }
    )
    if ($values['SELFHOST_INCLUDE_ACME_HTTP_ROLE'] -eq 'true') {
        $challengePort = Get-ServerEnvPort -Values $values -Key 'SELFHOST_HTTP_CHALLENGE_PORT'
        $rules += [pscustomobject]@{ purpose = 'certificate validation HTTP'; program = $programs.server; protocol = 'TCP'; ports = "$challengePort" }
    }
    return $rules
}

function Set-SelfHostFirewallRules {
    param(
        [object[]]$Rules,
        [string]$WindowsInstallRoot,
        [string]$ServiceName
    )

    Remove-SelfHostFirewallRules -WindowsInstallRoot $WindowsInstallRoot -ServiceName $ServiceName
    $group = Get-SelfHostFirewallGroup -ServiceName $ServiceName
    foreach ($rule in $Rules) {
        New-NetFirewallRule `
            -DisplayName "Speakeasy Self Host $($rule.purpose) ($ServiceName)" `
            -Group $group `
            -Description "Inbound $($rule.protocol) $($rule.ports) for the Speakeasy Self Host server. Created by its installer and removed by its uninstaller." `
            -Direction Inbound `
            -Action Allow `
            -Program $rule.program `
            -Protocol $rule.protocol `
            -LocalPort $rule.ports `
            -Profile Any `
            -Enabled True | Out-Null
        Write-Host "Firewall rule: allow inbound $($rule.protocol) $($rule.ports) to $($rule.program) on all network profiles"
    }
}

function Get-SelfHostFirewallWarningPath {
    param([string]$WindowsDataRoot)
    return Join-Path $WindowsDataRoot 'logs\firewall-rules-warning.txt'
}

function Format-SelfHostFirewallManualSteps {
    param([object[]]$Rules)

    if (-not $Rules -or $Rules.Count -eq 0) {
        return @('Allow inbound TCP to the HTTPS port (FASTIFY_LISTEN_PORT in config\server.env) for runtime\node\node.exe, and inbound UDP and TCP to the media ports (MEDIASOUP_WEBRTC_PORT, one per media worker) for mediasoup-worker.exe.')
    }
    return @($Rules | ForEach-Object { "Allow inbound $($_.protocol) $($_.ports) for $($_.program) ($($_.purpose))." })
}

function Get-FirewallProfilesIgnoringLocalRules {
    return @(Get-NetFirewallProfile -PolicyStore ActiveStore | Where-Object { [string]$_.AllowLocalFirewallRules -eq 'False' } | ForEach-Object { [string]$_.Name })
}

function Invoke-SelfHostFirewallSetup {
    param(
        [string]$WindowsInstallRoot,
        [string]$WindowsDataRoot,
        [string]$ServiceName
    )

    $warningPath = Get-SelfHostFirewallWarningPath -WindowsDataRoot $WindowsDataRoot
    New-Item -ItemType Directory -Path (Split-Path -Parent $warningPath) -Force | Out-Null
    if (Test-Path -LiteralPath $warningPath) {
        Remove-Item -LiteralPath $warningPath -Force
    }

    $rules = @()
    $problem = $null
    try {
        $rules = @(Get-SelfHostFirewallRulePlan -WindowsInstallRoot $WindowsInstallRoot -WindowsDataRoot $WindowsDataRoot)
        Set-SelfHostFirewallRules -Rules $rules -WindowsInstallRoot $WindowsInstallRoot -ServiceName $ServiceName
        $ignoringProfiles = @(Get-FirewallProfilesIgnoringLocalRules)
        if ($ignoringProfiles.Count -gt 0) {
            $problem = "Group policy on this PC ignores firewall rules created on the PC for the $($ignoringProfiles -join ', ') network profile(s), so the rules setup created do not apply there."
        }
    } catch {
        $problem = "The Windows Firewall rules could not be created: $($_.Exception.Message)"
    }
    if (-not $problem) {
        return $true
    }

    $lines = @(
        $problem,
        'Setup continued without them. Friends cannot connect until these ports are open on this PC. Open them in Windows Defender Firewall with Advanced Security, or ask whoever manages this PC''s firewall policy to open them:'
    ) + @(Format-SelfHostFirewallManualSteps -Rules $rules | ForEach-Object { "- $_" })
    Set-Content -LiteralPath $warningPath -Value $lines -Encoding UTF8
    foreach ($line in $lines) {
        Write-Warning $line
    }
    return $false
}

function Resolve-RepoRoot {
    return (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
}

function Get-ContractPath {
    param([string]$RepoRoot)
    return Join-Path $RepoRoot 'installer\self-host\bootstrap-contract.json'
}

function Get-ProfilePath {
    param([string]$RepoRoot)
    return Join-Path $RepoRoot 'installer\self-host\windows\runtime-profile.json'
}

function Get-NodeCliPath {
    param([string]$RepoRoot, [string]$OverridePath)

    if ($OverridePath) {
        if (-not (Test-Path -LiteralPath $OverridePath)) {
            throw "Node CLI path does not exist: $OverridePath"
        }

        return (Resolve-Path $OverridePath).Path
    }

    $defaultPath = Join-Path $RepoRoot 'scripts\self-host\bootstrap-self-host.mjs'
    if (-not (Test-Path -LiteralPath $defaultPath)) {
        throw "Expected shared Node CLI does not exist: $defaultPath"
    }

    return $defaultPath
}

function Get-DefaultNodeCommand {
    param([string]$RepoRoot, [string]$OverrideCommand)

    if ($OverrideCommand) {
        if (Test-Path -LiteralPath $OverrideCommand) {
            return (Resolve-Path $OverrideCommand).Path
        }

        return $OverrideCommand
    }

    if ($env:SELFHOST_NODE_BIN -and (Test-Path -LiteralPath $env:SELFHOST_NODE_BIN)) {
        return (Resolve-Path $env:SELFHOST_NODE_BIN).Path
    }

    $packagedNodePath = Join-Path $RepoRoot 'runtime\node\node.exe'
    if (Test-Path -LiteralPath $packagedNodePath) {
        return (Resolve-Path $packagedNodePath).Path
    }

    $flatPackagedNodePath = Join-Path $RepoRoot 'runtime\node.exe'
    if (Test-Path -LiteralPath $flatPackagedNodePath) {
        return (Resolve-Path $flatPackagedNodePath).Path
    }

    $systemNode = Get-Command node -ErrorAction SilentlyContinue
    if ($systemNode) {
        return $systemNode.Source
    }

    throw 'No bundled Node runtime or system node executable was found.'
}

function ConvertTo-BooleanText {
    param([bool]$Value)

    if ($Value) {
        return 'true'
    }

    return 'false'
}

function ConvertTo-BooleanValue {
    param(
        $Value,
        [bool]$Default = $false
    )

    if ($null -eq $Value -or $Value -eq '') {
        return $Default
    }

    if ($Value -is [bool]) {
        return [bool]$Value
    }

    if ($Value -is [int] -or $Value -is [long]) {
        return [int]$Value -ne 0
    }

    $normalized = [string]$Value
    $normalized = $normalized.Trim().ToLowerInvariant()

    switch ($normalized) {
        '1' { return $true }
        '0' { return $false }
        'true' { return $true }
        'false' { return $false }
        '$true' { return $true }
        '$false' { return $false }
        'yes' { return $true }
        'no' { return $false }
        'on' { return $true }
        'off' { return $false }
        default { return $Default }
    }
}

function Read-JsonFile {
    param([string]$Path)

    if (-not (Test-Path -LiteralPath $Path)) {
        throw "Expected JSON file does not exist: $Path"
    }

    return (Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json)
}

function Invoke-ScExe {
    param([string[]]$Arguments)

    & sc.exe @Arguments | Out-Host
    if ($LASTEXITCODE -ne 0) {
        throw "sc.exe failed with exit code $LASTEXITCODE."
    }
}

function Invoke-ExternalCommand {
    param(
        [string]$FilePath,
        [string[]]$Arguments = @(),
        [switch]$IgnoreFailure
    )

    & $FilePath @Arguments | Out-Host
    if ($LASTEXITCODE -ne 0 -and -not $IgnoreFailure) {
        throw "Command failed with exit code ${LASTEXITCODE}: $FilePath $($Arguments -join ' ')"
    }

    return $LASTEXITCODE
}

function Remove-WindowsServiceIfExists {
    param(
        [string]$ServiceName,
        [string]$WrapperExecutablePath
    )

    $existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if (-not $existing) {
        return $false
    }

    try {
        if ($existing.Status -ne 'Stopped') {
            if ($WrapperExecutablePath -and (Test-Path -LiteralPath $WrapperExecutablePath)) {
                Invoke-ExternalCommand -FilePath $WrapperExecutablePath -Arguments @('stopwait') -IgnoreFailure | Out-Null
            } else {
                Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
            }
        }
    } catch {
    }

    if ($WrapperExecutablePath -and (Test-Path -LiteralPath $WrapperExecutablePath)) {
        Invoke-ExternalCommand -FilePath $WrapperExecutablePath -Arguments @('uninstall') -IgnoreFailure | Out-Null
    } else {
        Invoke-ScExe @('delete', $ServiceName)
    }

    for ($attempt = 0; $attempt -lt 40; $attempt++) {
        Start-Sleep -Milliseconds 250
        $remaining = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
        if (-not $remaining) {
            return $true
        }
    }

    throw "Timed out waiting for service deletion: $ServiceName"
}

function Write-WindowsServiceWrapperFiles {
    param(
        [string]$WrapperTemplatePath,
        [string]$WrapperExecutablePath,
        [string]$WrapperConfigPath,
        [string]$WrapperConfigContents
    )

    if (-not (Test-Path -LiteralPath $WrapperTemplatePath)) {
        throw "WinSW template executable does not exist: $WrapperTemplatePath"
    }

    if ([string]::IsNullOrWhiteSpace($WrapperConfigContents)) {
        throw "WinSW configuration contents were not generated for $WrapperConfigPath"
    }

    $wrapperDirectory = Split-Path -Parent $WrapperExecutablePath
    if ($wrapperDirectory) {
        New-Item -ItemType Directory -Path $wrapperDirectory -Force | Out-Null
    }
    $configDirectory = Split-Path -Parent $WrapperConfigPath
    if ($configDirectory) {
        New-Item -ItemType Directory -Path $configDirectory -Force | Out-Null
    }

    Copy-Item -LiteralPath $WrapperTemplatePath -Destination $WrapperExecutablePath -Force
    Set-Content -LiteralPath $WrapperConfigPath -Value $WrapperConfigContents -Encoding UTF8
}

function Build-NodeBootstrapArgs {
    param(
        [string]$NodeCli,
        [string]$PublicHostname,
        [string]$AdminEmail,
        [string]$AdminPasswordFile,
        [string]$AcmeEmail,
        [string]$DdnsMode,
        [string]$DdnsProvider,
        [string]$DdnsHostname,
        [string]$DdnsTokenFile,
        [string]$DatabaseType,
        [string]$PostgresHost,
        [string]$PostgresPort,
        [string]$PostgresDatabase,
        [string]$PostgresUser,
        [string]$PostgresPasswordFile,
        [string]$PostgresSslMode,
        [string]$TlsChallengeType,
        [string]$HttpsPort,
        [string]$PublicHttpsPort,
        [string]$WebRtcPort,
        [string]$MediaMinPort,
        [string]$MediaMaxPort,
        [string]$IncludeTransportPortRanges,
        [string]$RouterAutoMapRequestedText,
        [string]$WindowsInstallRoot,
        [string]$WindowsAppRoot,
        [string]$WindowsDataRoot,
        [string]$ServiceName,
        [string]$ServiceDisplayName,
        [string]$ServiceDescription,
        [string]$ServiceMetadataPath
    )

    $args = @(
        $NodeCli,
        '--platform=windows',
        "--public-hostname=$PublicHostname",
        "--admin-email=$AdminEmail",
        "--acme-email=$AcmeEmail",
        "--windows-install-root=$WindowsInstallRoot",
        "--app-root=$WindowsAppRoot",
        "--windows-data-root=$WindowsDataRoot",
        "--service-name=$ServiceName",
        "--service-display-name=$ServiceDisplayName",
        "--service-description=$ServiceDescription",
        "--service-metadata-path=$ServiceMetadataPath"
    )
    if ($DdnsMode) { $args += "--ddns-mode=$DdnsMode" }
    if ($DatabaseType) { $args += "--database-type=$DatabaseType" }
    if ($RouterAutoMapRequestedText) { $args += "--router-auto-map-requested=$RouterAutoMapRequestedText" }

    if ($DdnsProvider) {
        $args += "--ddns-provider=$DdnsProvider"
    }
    if ($AdminPasswordFile) {
        $args += "--admin-password-file=$AdminPasswordFile"
    }
    if ($DdnsHostname) {
        $args += "--ddns-hostname=$DdnsHostname"
    }
    if ($DdnsTokenFile) {
        $args += "--ddns-token-file=$DdnsTokenFile"
    }
    if ($PostgresHost) {
        $args += "--postgres-host=$PostgresHost"
    }
    if ($PostgresPort) {
        $args += "--postgres-port=$PostgresPort"
    }
    if ($PostgresDatabase) {
        $args += "--postgres-database=$PostgresDatabase"
    }
    if ($PostgresUser) {
        $args += "--postgres-user=$PostgresUser"
    }
    if ($PostgresPasswordFile) {
        $args += "--postgres-password-file=$PostgresPasswordFile"
    }
    if ($PostgresSslMode) {
        $args += "--postgres-ssl-mode=$PostgresSslMode"
    }
    if ($TlsChallengeType) {
        $args += "--tls-challenge-type=$TlsChallengeType"
    }
    if ($HttpsPort) {
        $args += "--https-port=$HttpsPort"
    }
    if ($PublicHttpsPort) {
        $args += "--public-https-port=$PublicHttpsPort"
    }
    if ($WebRtcPort) {
        $args += "--webrtc-port=$WebRtcPort"
    }
    if ($MediaMinPort) {
        $args += "--media-min-port=$MediaMinPort"
    }
    if ($MediaMaxPort) {
        $args += "--media-max-port=$MediaMaxPort"
    }
    if ($IncludeTransportPortRanges) {
        $args += "--include-transport-port-ranges=$IncludeTransportPortRanges"
    }

    return $args
}

function Register-WindowsServiceFromMetadata {
    param(
        [string]$ServiceMetadataPath,
        [string]$ServiceName,
        [string]$ServiceDisplayName,
        [string]$ServiceDescription
    )

    $metadata = Read-JsonFile -Path $ServiceMetadataPath
    $serviceName = $ServiceName
    if ($metadata.serviceName) { $serviceName = $metadata.serviceName }
    elseif ($metadata.name) { $serviceName = $metadata.name }

    $displayName = $ServiceDisplayName
    if ($metadata.displayName) { $displayName = $metadata.displayName }

    $description = $ServiceDescription
    if ($metadata.description) { $description = $metadata.description }

    $workingDirectory = $metadata.workingDirectory
    if ($metadata.workingDirectory) { $workingDirectory = $metadata.workingDirectory }

    $windowsRegistration = $metadata.registration.windows
    if (-not $windowsRegistration) {
        throw "Windows service registration metadata was not generated in $ServiceMetadataPath"
    }

    $wrapperTemplatePath = $windowsRegistration.wrapperTemplatePath
    $wrapperExecutablePath = $windowsRegistration.wrapperExecutablePath
    $wrapperConfigPath = $windowsRegistration.wrapperConfigPath
    $wrapperConfigContents = $windowsRegistration.wrapperConfigContents

    Remove-WindowsServiceIfExists -ServiceName $serviceName -WrapperExecutablePath $wrapperExecutablePath | Out-Null
    Write-WindowsServiceWrapperFiles `
        -WrapperTemplatePath $wrapperTemplatePath `
        -WrapperExecutablePath $wrapperExecutablePath `
        -WrapperConfigPath $wrapperConfigPath `
        -WrapperConfigContents $wrapperConfigContents

    Invoke-ExternalCommand -FilePath $wrapperExecutablePath -Arguments @('install') | Out-Null

    return [pscustomobject]@{
        serviceName = $serviceName
        displayName = $displayName
        description = $description
        workingDirectory = $workingDirectory
        binPath = $windowsRegistration.binPath
        wrapperExecutablePath = $wrapperExecutablePath
        wrapperConfigPath = $wrapperConfigPath
    }
}

function Start-WindowsService {
    param(
        [string]$ServiceName,
        [string]$WrapperExecutablePath
    )

    if ($WrapperExecutablePath -and (Test-Path -LiteralPath $WrapperExecutablePath)) {
        Invoke-ExternalCommand -FilePath $WrapperExecutablePath -Arguments @('start') | Out-Null
        return
    }

    Invoke-ScExe @('start', $ServiceName)
}

function Invoke-SelfHostStartupPreflight {
    param(
        [string]$NodeCommand,
        [string]$RepoRoot,
        [string]$ServiceMetadataPath
    )

    $preflightCli = Join-Path $RepoRoot 'scripts\self-host\run-self-host-server.mjs'
    if (-not (Test-Path -LiteralPath $preflightCli)) {
        throw "Startup preflight CLI does not exist: $preflightCli"
    }

    & $NodeCommand $preflightCli "--service-config=$ServiceMetadataPath" '--preflight-only' | Out-Host
    if ($LASTEXITCODE -ne 0) {
        throw "Startup TLS preflight failed with exit code $LASTEXITCODE. Service start was skipped."
    }
}

$RepoRoot = Resolve-RepoRoot
$ContractPath = Get-ContractPath -RepoRoot $RepoRoot
$ProfilePath = Get-ProfilePath -RepoRoot $RepoRoot
$ServiceMetadataPath = if ($ServiceMetadataPath) { $ServiceMetadataPath } else { Join-Path $WindowsDataRoot 'service\service-config.json' }
if ($PSCmdlet.ParameterSetName -eq 'Firewall') {
    $BootstrapLogPath = Join-Path $WindowsDataRoot 'logs\firewall-rules.log'
    New-Item -ItemType Directory -Path (Split-Path -Parent $BootstrapLogPath) -Force | Out-Null
} else {
    $BootstrapLogPath = Get-BootstrapLogPath -WindowsDataRoot $WindowsDataRoot -WindowsInstallRoot $WindowsInstallRoot
}
$TranscriptStarted = $false

try {
    Start-Transcript -Path $BootstrapLogPath -Force | Out-Null
    $TranscriptStarted = $true
} catch {
    Write-Warning "Failed to start bootstrap transcript at ${BootstrapLogPath}: $($_.Exception.Message)"
}

if ($ShowContract) {
    Write-Host 'Windows self-host bootstrap contract'
    Write-Host "Contract: $ContractPath"
    Write-Host "Profile:  $ProfilePath"
    Get-Content -LiteralPath $ContractPath
    Stop-BootstrapTranscript -Started $TranscriptStarted -Path $BootstrapLogPath
    exit 0
}

if ($PSCmdlet.ParameterSetName -eq 'Firewall') {
    $firewallExitCode = 0
    try {
        if ($FirewallAction -eq 'Apply') {
            if (-not (Invoke-SelfHostFirewallSetup -WindowsInstallRoot $WindowsInstallRoot -WindowsDataRoot $WindowsDataRoot -ServiceName $ServiceName)) {
                $firewallExitCode = 1
            }
        } else {
            Remove-SelfHostFirewallRules -WindowsInstallRoot $WindowsInstallRoot -ServiceName $ServiceName
        }
    } catch {
        Write-Host "Windows Firewall rules ($FirewallAction) failed: $($_.Exception.Message)"
        $firewallExitCode = 1
    } finally {
        Stop-BootstrapTranscript -Started $TranscriptStarted -Path $BootstrapLogPath
    }
    exit $firewallExitCode
}

$NodeCli = Get-NodeCliPath -RepoRoot $RepoRoot -OverridePath $NodeCliPath
$NodeCommand = Get-DefaultNodeCommand -RepoRoot $RepoRoot -OverrideCommand $NodeCommand
$RouterAutoMapRequestedText = if ($PSBoundParameters.ContainsKey('RouterAutoMapRequested')) { ConvertTo-BooleanText (ConvertTo-BooleanValue -Value $RouterAutoMapRequested -Default $true) } else { '' }
$DnsChallengeProviders = @('duckdns', 'desec', 'dynv6', 'cloudflare')
if (-not $TlsChallengeType -and $DdnsMode -eq 'managed-provider' -and $DnsChallengeProviders -contains $DdnsProvider) {
    $TlsChallengeType = 'dns-01'
}

try {
    $WindowsAppRoot = Join-Path $WindowsInstallRoot 'app'

    Write-Host 'Windows self-host bootstrap starting.'
    Write-Host "Public hostname:  $PublicHostname"
    Write-Host "Admin email:      $AdminEmail"
    Write-Host "ACME email:       $AcmeEmail"
    Write-Host "DDNS mode:        $(if ($DdnsMode) { $DdnsMode } else { 'saved' })"
    Write-Host "Database:         $(if ($DatabaseType) { $DatabaseType } else { 'saved' })"
    if ($TlsChallengeType) {
        Write-Host "TLS challenge:    $TlsChallengeType"
    }
    Write-Host "Router mapping:   $(if ($RouterAutoMapRequestedText) { $RouterAutoMapRequestedText } else { 'saved' })"
    Write-Host "Node runtime:     $NodeCommand"
    Write-Host "Node CLI:         $NodeCli"
    Write-Host "Service metadata: $ServiceMetadataPath"
    Write-Host "Bootstrap log:    $BootstrapLogPath"

    $nodeArgs = Build-NodeBootstrapArgs `
        -NodeCli $NodeCli `
        -PublicHostname $PublicHostname `
        -AdminEmail $AdminEmail `
        -AdminPasswordFile $AdminPasswordFile `
        -AcmeEmail $AcmeEmail `
        -DdnsMode $DdnsMode `
        -DdnsProvider $DdnsProvider `
        -DdnsHostname $DdnsHostname `
        -DdnsTokenFile $DdnsTokenFile `
        -DatabaseType $DatabaseType `
        -PostgresHost $PostgresHost `
        -PostgresPort $PostgresPort `
        -PostgresDatabase $PostgresDatabase `
        -PostgresUser $PostgresUser `
        -PostgresPasswordFile $PostgresPasswordFile `
        -PostgresSslMode $PostgresSslMode `
        -TlsChallengeType $TlsChallengeType `
        -HttpsPort $HttpsPort `
        -PublicHttpsPort $PublicHttpsPort `
        -WebRtcPort $WebRtcPort `
        -MediaMinPort $MediaMinPort `
        -MediaMaxPort $MediaMaxPort `
        -IncludeTransportPortRanges $IncludeTransportPortRanges `
        -RouterAutoMapRequestedText $RouterAutoMapRequestedText `
        -WindowsInstallRoot $WindowsInstallRoot `
        -WindowsAppRoot $WindowsAppRoot `
        -WindowsDataRoot $WindowsDataRoot `
        -ServiceName $ServiceName `
        -ServiceDisplayName $ServiceDisplayName `
        -ServiceDescription $ServiceDescription `
        -ServiceMetadataPath $ServiceMetadataPath

    & $NodeCommand @nodeArgs
    if ($LASTEXITCODE -ne 0) {
        throw "Node bootstrap CLI failed with exit code $LASTEXITCODE."
    }

    Write-Host 'Bootstrap artifacts written.'

    if ($ConfigureFirewall) {
        $null = Invoke-SelfHostFirewallSetup -WindowsInstallRoot $WindowsInstallRoot -WindowsDataRoot $WindowsDataRoot -ServiceName $ServiceName
    }

    if ($RegisterService -or $StartService) {
        if (-not (Test-Path -LiteralPath $ServiceMetadataPath)) {
            throw "Service metadata file was not generated: $ServiceMetadataPath"
        }

        $registration = Register-WindowsServiceFromMetadata `
            -ServiceMetadataPath $ServiceMetadataPath `
            -ServiceName $ServiceName `
            -ServiceDisplayName $ServiceDisplayName `
            -ServiceDescription $ServiceDescription

        Write-Host "Service registered: $($registration.serviceName)"
        Write-Host "Service binPath:    $($registration.binPath)"
        $installRecordPath = "HKLM:\SOFTWARE\SpeakeasySelfHost\Services\$($registration.serviceName)"
        New-Item -Path $installRecordPath -Force | Out-Null
        Set-ItemProperty -Path $installRecordPath -Name 'DataRoot' -Value ([System.IO.Path]::GetFullPath($WindowsDataRoot).TrimEnd('\'))
        Set-ItemProperty -Path $installRecordPath -Name 'InstallRoot' -Value ([System.IO.Path]::GetFullPath($WindowsInstallRoot).TrimEnd('\'))

        if ($StartService) {
            Invoke-SelfHostStartupPreflight `
                -NodeCommand $NodeCommand `
                -RepoRoot $RepoRoot `
                -ServiceMetadataPath $ServiceMetadataPath
            Write-Host 'Startup TLS preflight passed.'

            Start-WindowsService `
                -ServiceName $registration.serviceName `
                -WrapperExecutablePath $registration.wrapperExecutablePath
            Write-Host "Service started:    $($registration.serviceName)"
        }
    } else {
        Write-Host 'Service registration was not requested. Run the installer again to change the setup.'
    }

    Write-Host 'Windows self-host bootstrap complete.'
} catch {
    $message = $_.Exception.Message
    Write-Error "Windows self-host bootstrap failed: $message"
    Write-Error "Bootstrap log: $BootstrapLogPath"
    exit 1
} finally {
    Stop-BootstrapTranscript -Started $TranscriptStarted -Path $BootstrapLogPath
}
