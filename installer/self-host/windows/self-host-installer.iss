#ifndef SELFHOST_PRODUCT_NAME
  #error "Generated installer defines were not loaded. Compile with scripts/self-host/build-self-host-windows-installer.mjs."
#endif

[Setup]
SetupMutex=Global\SpeakeasySelfHostInstaller
AppId={#SELFHOST_APP_ID}
AppName={#SELFHOST_PRODUCT_NAME}
AppVersion={#SELFHOST_PRODUCT_VERSION}
AppPublisher={#SELFHOST_PUBLISHER}
DefaultDirName={#SELFHOST_INSTALL_DIR}
DefaultGroupName={#SELFHOST_PRODUCT_NAME}
OutputDir={#SELFHOST_OUTPUT_DIR}
OutputBaseFilename={#SELFHOST_OUTPUT_BASENAME}
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=admin
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
DisableProgramGroupPage=yes
SetupLogging=yes
LicenseFile={#SELFHOST_PAYLOAD_SOURCE}\LICENSE
UsePreviousAppDir=yes
DisableDirPage=auto
UsePreviousGroup=yes
RestartIfNeededByRun=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Files]
Source: "{#SELFHOST_PAYLOAD_SOURCE}\*"; DestDir: "{app}\next"; Flags: ignoreversion recursesubdirs createallsubdirs

[UninstallDelete]
Type: filesandordirs; Name: "{app}\app"
Type: filesandordirs; Name: "{app}\next"
Type: filesandordirs; Name: "{app}\prev"
Type: filesandordirs; Name: "{app}\failed"
Type: files; Name: "{app}\release-swap.json"
Type: files; Name: "{app}\release-swap.json.tmp"
Type: files; Name: "{app}\PORTS-TO-FORWARD.txt"

[Icons]
Name: "{group}\Configure {#SELFHOST_PRODUCT_NAME}"; Filename: "{app}\app\{#SELFHOST_BOOTSTRAP_LAUNCHER_RELATIVE}"
Name: "{group}\Uninstall {#SELFHOST_PRODUCT_NAME}"; Filename: "{uninstallexe}"

[Code]
const
  DuckDnsPortalUrl = 'https://www.duckdns.org/';
  GuideUrl = 'https://speakeasy.im/docs/install-server-windows/';
  PortsToForwardFileName = 'PORTS-TO-FORWARD.txt';
  Dynv6PortalUrl = 'https://dynv6.com/';
  CloudflareTokenUrl = 'https://dash.cloudflare.com/profile/api-tokens';
  DuckDnsSuffix = '.duckdns.org';
  MinAdminPasswordLength = 8;
  MaxAdminPasswordLength = 128;
  InstallRecordKey = 'SOFTWARE\SpeakeasySelfHost\Services\{#SELFHOST_SERVICE_NAME}';
  ServiceKey = 'SYSTEM\CurrentControlSet\Services\{#SELFHOST_SERVICE_NAME}';

var
  ManagedBootstrapQueryPage: TInputQueryWizardPage;
  ByoBootstrapQueryPage: TInputQueryWizardPage;
  DdnsCredentialsPage: TInputQueryWizardPage;
  PostgresQueryPage: TInputQueryWizardPage;
  DdnsModePage: TInputOptionWizardPage;
  DdnsProviderPage: TInputOptionWizardPage;
  ExistingInstallPage: TOutputMsgMemoWizardPage;
  GuideLinkLabel: TNewStaticText;
  FirstShownPageID: Integer;
  DatabaseOptionsPage: TInputOptionWizardPage;
  InstallOptionsPage: TInputOptionWizardPage;
  BootstrapAdminPasswordTempPath: String;
  BootstrapDdnsTokenTempPath: String;
  BootstrapPostgresPasswordTempPath: String;
  DdnsTokenHelpLabel: TNewStaticText;
  DdnsTokenHelpButton: TNewButton;
  DdnsErrorLabel: TNewStaticText;
  ManagedErrorLabel: TNewStaticText;
  ByoErrorLabel: TNewStaticText;
  UninstallDeleteAllData: Boolean;
  EffectiveDataRoot: String;
  EffectiveInstallRoot: String;
  EffectiveInstallRecordNeeded: Boolean;
  SetupOutcome: String;
  SetupWasUpgrade: Boolean;

function DefineBoolean(const Value: String): Boolean;
begin
  Result := (CompareText(Trim(Value), '1') = 0) or (CompareText(Trim(Value), 'true') = 0);
end;

procedure LoadInstallRecord();
var
  S: String;
  Suffix: String;
begin
  EffectiveInstallRecordNeeded := False;
  if not RegQueryStringValue(HKLM64, InstallRecordKey, 'InstallRoot', EffectiveInstallRoot) then
    EffectiveInstallRoot := '';
  if RegQueryStringValue(HKLM64, InstallRecordKey, 'DataRoot', S) and (S <> '') then
    EffectiveDataRoot := S
  else begin
    EffectiveDataRoot := ExpandConstant('{#SELFHOST_DATA_DIR}');
    if RegQueryStringValue(HKLM, ServiceKey, 'ImagePath', S) then begin
      StringChangeEx(S, '"', '', True);
      Suffix := '\service\{#SELFHOST_SERVICE_NAME}.exe';
      if (Length(S) > Length(Suffix)) and (Lowercase(Copy(S, Length(S) - Length(Suffix) + 1, Length(Suffix))) = Lowercase(Suffix)) then begin
        EffectiveDataRoot := Copy(S, 1, Length(S) - Length(Suffix));
        EffectiveInstallRecordNeeded := True;
      end;
    end;
  end;
  Log('Effective data root: ' + EffectiveDataRoot);
end;

function GetEffectiveDataRoot(): String;
begin
  Result := EffectiveDataRoot;
end;

function IsConfiguredInstall(): Boolean;
begin
  Result := FileExists(GetEffectiveDataRoot() + '\config\bootstrap-state.json') and
    FileExists(GetEffectiveDataRoot() + '\config\server.env') and
    FileExists(GetEffectiveDataRoot() + '\service\service-config.json');
end;

function InitializeSetup(): Boolean;
begin
  SetupOutcome := '';
  LoadInstallRecord();
  SetupWasUpgrade := IsConfiguredInstall();
  if IsConfiguredInstall() then
    Log('Configured install at ' + GetEffectiveDataRoot() + ': configuration pages skipped');
  Result := True;
end;

function GetDdnsMode(): String;
begin
  if DdnsModePage.Values[0] then
    Result := 'managed-provider'
  else
    Result := 'bring-your-own-domain';
end;

function DdnsProviderIdAt(Index: Integer): String;
begin
  case Index of
    1: Result := 'dynv6';
    2: Result := 'cloudflare';
  else
    Result := 'duckdns';
  end;
end;

function DdnsProviderIndexOf(const Provider: String): Integer;
var
  Index: Integer;
begin
  Result := 0;
  for Index := 0 to DdnsProviderPage.CheckListBox.Items.Count - 1 do
    if CompareText(DdnsProviderIdAt(Index), Provider) = 0 then
      Result := Index;
end;

function GetDdnsProvider(): String;
begin
  Result := DdnsProviderIdAt(DdnsProviderPage.SelectedValueIndex);
end;

function GetDdnsHostname(): String;
begin
  Result := Lowercase(Trim(DdnsCredentialsPage.Values[0]));
  if (GetDdnsProvider() = 'duckdns') and (Result <> '') and (Pos('.', Result) = 0) then
    Result := Result + DuckDnsSuffix;
end;

function GetPublicHostname(): String;
begin
  if GetDdnsMode() = 'managed-provider' then
    Result := GetDdnsHostname()
  else
    Result := Lowercase(Trim(ByoBootstrapQueryPage.Values[0]));
end;

function GetAdminEmail(): String;
begin
  if GetDdnsMode() = 'managed-provider' then
    Result := Trim(ManagedBootstrapQueryPage.Values[0])
  else
    Result := Trim(ByoBootstrapQueryPage.Values[1]);
end;

function GetAdminPassword(): String;
begin
  if GetDdnsMode() = 'managed-provider' then
    Result := Trim(ManagedBootstrapQueryPage.Values[1])
  else
    Result := Trim(ByoBootstrapQueryPage.Values[2]);
end;

function GetConfirmAdminPassword(): String;
begin
  if GetDdnsMode() = 'managed-provider' then
    Result := Trim(ManagedBootstrapQueryPage.Values[2])
  else
    Result := Trim(ByoBootstrapQueryPage.Values[3]);
end;

function GetAcmeEmail(): String;
begin
  Result := GetAdminEmail();
end;

function GetDdnsToken(): String;
begin
  Result := Trim(DdnsCredentialsPage.Values[1]);
end;

function GetDatabaseType(): String;
begin
  if DatabaseOptionsPage.Values[1] then
    Result := 'postgres'
  else
    Result := 'sqlite';
end;

function UsesPostgres(): Boolean;
begin
  Result := GetDatabaseType() = 'postgres';
end;

function GetPostgresHost(): String;
begin
  Result := Trim(PostgresQueryPage.Values[0]);
end;

function GetPostgresPort(): String;
begin
  Result := Trim(PostgresQueryPage.Values[1]);
end;

function GetPostgresDatabase(): String;
begin
  Result := Trim(PostgresQueryPage.Values[2]);
end;

function GetPostgresUser(): String;
begin
  Result := Trim(PostgresQueryPage.Values[3]);
end;

function GetPostgresPassword(): String;
begin
  Result := Trim(PostgresQueryPage.Values[4]);
end;

function GetTlsChallengeType(): String;
begin
  if GetDdnsMode() = 'managed-provider' then
    Result := 'dns-01'
  else
    Result := 'http-01';
end;

function ShouldAutoMapRouter(): Boolean;
begin
  Result := InstallOptionsPage.Values[0];
end;

function ShouldRegisterService(): Boolean;
begin
  Result := InstallOptionsPage.Values[1];
end;

function ShouldStartService(): Boolean;
begin
  Result := InstallOptionsPage.Values[2] and ShouldRegisterService();
end;

function GetDdnsHelpUrl(): String;
begin
  if GetDdnsProvider() = 'dynv6' then
    Result := Dynv6PortalUrl
  else if GetDdnsProvider() = 'cloudflare' then
    Result := CloudflareTokenUrl
  else
    Result := DuckDnsPortalUrl;
end;

function GetDdnsHelpButtonCaption(): String;
begin
  if GetDdnsProvider() = 'dynv6' then
    Result := 'Open dynv6 Sign-In Page'
  else if GetDdnsProvider() = 'cloudflare' then
    Result := 'Open Cloudflare API Tokens'
  else
    Result := 'Open DuckDNS Sign-In Page';
end;

function GetDdnsDomainPrompt(): String;
begin
  if GetDdnsProvider() = 'dynv6' then
    Result := 'dynv6 zone name (example: yourname.dynv6.net):'
  else if GetDdnsProvider() = 'cloudflare' then
    Result := 'Server name in your own domain on Cloudflare (example: chat.yourdomain.com):'
  else
    Result := 'DuckDNS domain (example: yourname.duckdns.org):';
end;

function GetDdnsHelpText(): String;
begin
  if GetDdnsMode() <> 'managed-provider' then begin
    Result := 'Bring your own domain mode does not require a managed DDNS token.';
    Exit;
  end;

  if GetDdnsProvider() = 'dynv6' then
    Result := 'Need a dynv6 token? Sign up at dynv6, create a zone such as yourname.dynv6.net, then open Keys, create an HTTP token for that zone and paste it into the DDNS token field. dynv6 is free with no uptime guarantee, and it may delete accounts it sees as inactive, including ones whose IP address rarely changes.'
  else if GetDdnsProvider() = 'cloudflare' then
    Result := 'Need a Cloudflare token? On the API Tokens page choose Create Token and the Edit zone DNS template, add a Zone Read permission, limit Zone Resources to this one domain, then create the token and paste it into the DDNS token field. Speakeasy creates the address record itself and keeps it DNS only (grey cloud), which calls need.'
  else
    Result := 'Need a DuckDNS token? Open DuckDNS, sign in, add your name if needed, then copy the token from the top of the page into the DDNS token field.';
end;

procedure UpdateDdnsHelpControls();
begin
  if DdnsTokenHelpLabel = nil then
    Exit;

  DdnsTokenHelpLabel.Caption := GetDdnsHelpText();
  WizardForm.AdjustLabelHeight(DdnsTokenHelpLabel);
  DdnsErrorLabel.Top := DdnsTokenHelpLabel.Top + DdnsTokenHelpLabel.Height + ScaleY(6);
  DdnsCredentialsPage.PromptLabels[0].Caption := GetDdnsDomainPrompt();

  if GetDdnsMode() = 'managed-provider' then begin
    DdnsTokenHelpButton.Visible := True;
    DdnsTokenHelpButton.Caption := GetDdnsHelpButtonCaption();
  end else begin
    DdnsTokenHelpButton.Visible := False;
  end;
end;

procedure OpenDdnsHelpUrl(Sender: TObject);
var
  ErrorCode: Integer;
  TargetUrl: String;
begin
  TargetUrl := GetDdnsHelpUrl();

  if not ShellExec('open', TargetUrl, '', '', SW_SHOWNORMAL, ewNoWait, ErrorCode) then
    MsgBox(
      'Could not open the provider page automatically.' + #13#10 + #13#10 +
      'Open this URL manually:' + #13#10 + TargetUrl,
      mbInformation,
      MB_OK
    );
end;

function PowerShellBoolean(Value: Boolean): String;
begin
  if Value then
    Result := '1'
  else
    Result := '0';
end;

procedure AppendNamedParameter(var Parameters: String; const Name: String; const Value: String);
begin
  Parameters := Parameters + ' ' + Name + ' ' + AddQuotes(Value);
end;

procedure AppendOptionalNamedParameter(var Parameters: String; const Name: String; const Value: String);
begin
  if Trim(Value) <> '' then
    AppendNamedParameter(Parameters, Name, Value);
end;

procedure AppendBooleanParameter(var Parameters: String; const Name: String; Value: Boolean);
begin
  Parameters := Parameters + ' ' + Name + ' ' + PowerShellBoolean(Value);
end;

procedure AppendSwitchParameter(var Parameters: String; const Name: String; Enabled: Boolean);
begin
  if Enabled then
    Parameters := Parameters + ' ' + Name;
end;

function GetPowerShellExecutable(): String;
begin
  Result := ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe');
  if not FileExists(Result) then
    Result := 'powershell.exe';
end;

function BuildBootstrapParameters(): String;
begin
  Result := '-NoProfile -ExecutionPolicy Bypass -File ' +
    AddQuotes(ExpandConstant('{app}\app\{#SELFHOST_BOOTSTRAP_SCRIPT_RELATIVE}'));
  AppendNamedParameter(Result, '-PublicHostname', GetPublicHostname());
  AppendNamedParameter(Result, '-AdminEmail', GetAdminEmail());
  AppendOptionalNamedParameter(Result, '-AdminPasswordFile', BootstrapAdminPasswordTempPath);
  AppendNamedParameter(Result, '-AcmeEmail', GetAcmeEmail());
  AppendNamedParameter(Result, '-DdnsMode', GetDdnsMode());
  if GetDdnsMode() = 'managed-provider' then
    AppendNamedParameter(Result, '-DdnsProvider', GetDdnsProvider());
  AppendNamedParameter(Result, '-TlsChallengeType', GetTlsChallengeType());
  AppendOptionalNamedParameter(Result, '-DdnsHostname', GetDdnsHostname());
  if GetDdnsMode() = 'managed-provider' then
    AppendOptionalNamedParameter(Result, '-DdnsTokenFile', BootstrapDdnsTokenTempPath);
  AppendNamedParameter(Result, '-DatabaseType', GetDatabaseType());
  if UsesPostgres() then begin
    AppendNamedParameter(Result, '-PostgresHost', GetPostgresHost());
    AppendNamedParameter(Result, '-PostgresPort', GetPostgresPort());
    AppendNamedParameter(Result, '-PostgresDatabase', GetPostgresDatabase());
    AppendNamedParameter(Result, '-PostgresUser', GetPostgresUser());
    AppendOptionalNamedParameter(Result, '-PostgresPasswordFile', BootstrapPostgresPasswordTempPath);
  end;
  AppendBooleanParameter(Result, '-RouterAutoMapRequested', ShouldAutoMapRouter());
  AppendNamedParameter(Result, '-WindowsInstallRoot', ExpandConstant('{app}'));
  AppendNamedParameter(Result, '-WindowsDataRoot', GetEffectiveDataRoot());
  AppendNamedParameter(Result, '-ServiceName', '{#SELFHOST_SERVICE_NAME}');
  AppendNamedParameter(Result, '-ServiceDisplayName', '{#SELFHOST_SERVICE_DISPLAY_NAME}');
  AppendNamedParameter(Result, '-ServiceDescription', '{#SELFHOST_SERVICE_DESCRIPTION}');
  AppendSwitchParameter(Result, '-RegisterService', ShouldRegisterService());
  AppendSwitchParameter(Result, '-StartService', ShouldStartService());
  AppendSwitchParameter(Result, '-ConfigureFirewall', True);
end;

function GetBootstrapLogPath(): String;
begin
  Result := GetEffectiveDataRoot() + '\logs\bootstrap-install.log';
end;

function GetBootstrapStatePath(): String;
begin
  Result := GetEffectiveDataRoot() + '\config\bootstrap-state.json';
end;

function GetServiceMetadataPath(): String;
begin
  Result := GetEffectiveDataRoot() + '\service\service-config.json';
end;

function GetWinSWServiceExecutablePath(): String;
begin
  Result := GetEffectiveDataRoot() + '\service\{#SELFHOST_SERVICE_NAME}.exe';
end;

function HasPreparedRuntimeState(): Boolean;
begin
  Result := FileExists(GetBootstrapStatePath()) or FileExists(GetServiceMetadataPath());
end;

procedure ShowBootstrapFailureMessage(ResultCode: Integer; LaunchFailed: Boolean);
var
  MessageText: String;
begin
  if HasPreparedRuntimeState() then begin
    MessageText :=
      'The installer copied the app payload and bootstrap wrote runtime state under ' + GetEffectiveDataRoot() + '.' + #13#10 + #13#10 +
      'A later step failed';

    if ShouldRegisterService() or ShouldStartService() then
      MessageText := MessageText + ', most likely Windows service registration or startup'
    else
      MessageText := MessageText + ' after bootstrap initialized the runtime';

    if not LaunchFailed then
      MessageText := MessageText + ' (exit code ' + IntToStr(ResultCode) + ')';

    MessageText := MessageText + '.' + #13#10 + #13#10 +
      'Bootstrap log: ' + GetBootstrapLogPath() + #13#10 +
      'Configure shortcut: Start Menu > ' + '{#SELFHOST_PRODUCT_NAME}' + ' > Configure ' + '{#SELFHOST_PRODUCT_NAME}' + #13#10 + #13#10 +
      'The installation files remain under ' + ExpandConstant('{app}') + '.';

    SuppressibleMsgBox(MessageText, mbInformation, MB_OK, IDOK);
    Exit;
  end;

  if LaunchFailed then
    MessageText :=
      'Self-host bootstrap could not be launched.' + #13#10 + #13#10 +
      'The payload was installed under ' + ExpandConstant('{app}') + '.' + #13#10 +
      'Check the bootstrap log after rerunning Configure ' + '{#SELFHOST_PRODUCT_NAME}' + ': ' + GetBootstrapLogPath()
  else
    MessageText :=
      'Self-host bootstrap failed with exit code ' + IntToStr(ResultCode) + '.' + #13#10 + #13#10 +
      'The payload was installed under ' + ExpandConstant('{app}') + '.' + #13#10 +
      'Check the bootstrap log after rerunning Configure ' + '{#SELFHOST_PRODUCT_NAME}' + ': ' + GetBootstrapLogPath();

  SuppressibleMsgBox(MessageText, mbCriticalError, MB_OK, IDOK);
end;

function GetFirewallWarningPath(): String;
begin
  Result := GetEffectiveDataRoot() + '\logs\firewall-rules-warning.txt';
end;

procedure ShowFirewallWarning(const LogPath: String);
var
  Lines: TArrayOfString;
  LineIndex: Integer;
  MessageText: String;
begin
  MessageText := '';
  if LoadStringsFromFile(GetFirewallWarningPath(), Lines) then
    for LineIndex := 0 to GetArrayLength(Lines) - 1 do
      MessageText := MessageText + Lines[LineIndex] + #13#10;
  if MessageText = '' then
    MessageText := 'The Windows Firewall rules for the server could not be created. Friends may not be able to connect until its ports are open in Windows Defender Firewall.' + #13#10;
  Log('Windows Firewall warning: ' + MessageText);
  SuppressibleMsgBox(MessageText + #13#10 + 'Log: ' + LogPath, mbError, MB_OK, IDOK);
end;

function ReadServerEnvValue(const Key: String): String;
var
  Lines: TArrayOfString;
  Prefix: String;
  LineIndex: Integer;
begin
  Result := '';
  if not LoadStringsFromFile(GetEffectiveDataRoot() + '\config\server.env', Lines) then
    Exit;
  Prefix := Key + '=';
  for LineIndex := 0 to GetArrayLength(Lines) - 1 do
    if Copy(Lines[LineIndex], 1, Length(Prefix)) = Prefix then begin
      Result := Trim(Copy(Lines[LineIndex], Length(Prefix) + 1, Length(Lines[LineIndex])));
      Exit;
    end;
end;

function GetMediaPortText(): String;
var
  FirstPort: Integer;
  WorkerCount: Integer;
begin
  FirstPort := StrToIntDef(ReadServerEnvValue('MEDIASOUP_WEBRTC_PORT'), 0);
  WorkerCount := StrToIntDef(ReadServerEnvValue('MEDIASOUP_NUM_WORKERS'), 0);
  if WorkerCount > 1 then
    Result := IntToStr(FirstPort) + '-' + IntToStr(FirstPort + WorkerCount - 1)
  else
    Result := IntToStr(FirstPort);
end;

function IsServerEnvTrue(const Key: String): Boolean;
begin
  Result := CompareText(ReadServerEnvValue(Key), 'true') = 0;
end;

function GetPortsToForwardPath(): String;
begin
  Result := ExpandConstant('{app}\') + PortsToForwardFileName;
end;

function FormatForwardedPort(const Protocol: String; const PublicPort: String; const LocalPort: String; const Purpose: String): String;
begin
  Result := '- ' + Protocol + ' ' + PublicPort;
  if (LocalPort <> '') and (LocalPort <> PublicPort) then
    Result := Result + ' to port ' + LocalPort + ' on this PC';
  Result := Result + ': ' + Purpose;
end;

function GetPortsToForwardText(): String;
var
  Domain: String;
  PublicPort: String;
  MediaPorts: String;
begin
  Domain := ReadServerEnvValue('DOMAIN');
  PublicPort := ReadServerEnvValue('SELFHOST_PUBLIC_HTTPS_PORT');
  MediaPorts := GetMediaPortText();
  Result :=
    'Address for the Speakeasy app: ' + Domain + ':' + PublicPort + #13#10 +
    'Admin page: https://' + Domain + ':' + PublicPort + '/admin' + #13#10 + #13#10 +
    'Forward these ports on your router to this PC:' + #13#10 +
    FormatForwardedPort('TCP', PublicPort, ReadServerEnvValue('FASTIFY_LISTEN_PORT'), 'the app, sign-in and chat') + #13#10 +
    FormatForwardedPort('UDP', MediaPorts, '', 'voice, video and screen sharing') + #13#10 +
    FormatForwardedPort('TCP', MediaPorts, '', 'voice and video when UDP is blocked');
  if IsServerEnvTrue('SELFHOST_INCLUDE_ACME_HTTP_ROLE') then
    Result := Result + #13#10 + FormatForwardedPort('TCP', '80', ReadServerEnvValue('SELFHOST_HTTP_CHALLENGE_PORT'), 'the certificate check');
end;

function WritePortsToForwardFile(): Boolean;
begin
  Result := SaveStringToFile(GetPortsToForwardPath(),
    '{#SELFHOST_PRODUCT_NAME}: ports to forward' + #13#10 + #13#10 +
    GetPortsToForwardText() + #13#10 + #13#10 +
    'On the router, send each port to this PC''s address on your home network, with the same port number on both sides unless a line above says otherwise.' + #13#10 + #13#10 +
    'Install guide: ' + GuideUrl + #13#10, False);
  if not Result then
    Log('Could not write ' + GetPortsToForwardPath());
end;

procedure RunBootstrap();
var
  PowerShellExe: String;
  Parameters: String;
  ResultCode: Integer;
begin
  BootstrapAdminPasswordTempPath := '';
  BootstrapDdnsTokenTempPath := '';
  BootstrapPostgresPasswordTempPath := '';
  if GetAdminPassword() <> '' then begin
    BootstrapAdminPasswordTempPath := ExpandConstant('{tmp}\speakeasy-admin-password.txt');
    SaveStringToFile(BootstrapAdminPasswordTempPath, GetAdminPassword(), False);
  end;
  if (GetDdnsMode() = 'managed-provider') and (GetDdnsToken() <> '') then begin
    BootstrapDdnsTokenTempPath := ExpandConstant('{tmp}\speakeasy-ddns-token.txt');
    SaveStringToFile(BootstrapDdnsTokenTempPath, GetDdnsToken(), False);
  end;
  if UsesPostgres() and (GetPostgresPassword() <> '') then begin
    BootstrapPostgresPasswordTempPath := ExpandConstant('{tmp}\speakeasy-postgres-password.txt');
    SaveStringToFile(BootstrapPostgresPasswordTempPath, GetPostgresPassword(), False);
  end;

  PowerShellExe := GetPowerShellExecutable();
  Parameters := BuildBootstrapParameters();

  Log('Running self-host bootstrap script.');

  try
    if not Exec(PowerShellExe, Parameters, '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then begin
      ShowBootstrapFailureMessage(0, True);
      Exit;
    end;

    if ResultCode <> 0 then
      ShowBootstrapFailureMessage(ResultCode, False)
    else begin
      if not Exec(ExpandConstant('{app}\app\{#SELFHOST_BUNDLED_NODE_RELATIVE}'),
        AddQuotes(ExpandConstant('{app}\app\scripts\self-host\windows-self-host-upgrade.mjs')) +
        ' --mode=complete-install --windows-install-root=' + AddQuotes(ExpandConstant('{app}')) +
        ' --windows-data-root=' + AddQuotes(GetEffectiveDataRoot()) +
        ' --service-name={#SELFHOST_SERVICE_NAME} --reinstall-register-service=' + PowerShellBoolean(ShouldRegisterService()) +
        ' --reinstall-start-service=' + PowerShellBoolean(ShouldStartService()),
        '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
        ShowBootstrapFailureMessage(0, True)
      else if ResultCode <> 0 then
        ShowBootstrapFailureMessage(ResultCode, False)
      else begin
        SetupOutcome := 'configured';
        WritePortsToForwardFile();
        if FileExists(GetFirewallWarningPath()) then
          ShowFirewallWarning(GetBootstrapLogPath());
      end;
    end;
  finally
    if BootstrapAdminPasswordTempPath <> '' then begin
      DeleteFile(BootstrapAdminPasswordTempPath);
      BootstrapAdminPasswordTempPath := '';
    end;
    if BootstrapDdnsTokenTempPath <> '' then begin
      DeleteFile(BootstrapDdnsTokenTempPath);
      BootstrapDdnsTokenTempPath := '';
    end;
    if BootstrapPostgresPasswordTempPath <> '' then begin
      DeleteFile(BootstrapPostgresPasswordTempPath);
      BootstrapPostgresPasswordTempPath := '';
    end;
  end;
end;

function GetFirewallLogPath(): String;
begin
  Result := GetEffectiveDataRoot() + '\logs\firewall-rules.log';
end;

function RunFirewallRuleStep(const Action: String): Boolean;
var
  ResultCode: Integer;
begin
  Result := Exec(GetPowerShellExecutable(),
    '-NoProfile -ExecutionPolicy Bypass -File ' + AddQuotes(ExpandConstant('{app}\app\{#SELFHOST_BOOTSTRAP_SCRIPT_RELATIVE}')) +
    ' -FirewallAction ' + Action +
    ' -WindowsInstallRoot ' + AddQuotes(ExpandConstant('{app}')) +
    ' -WindowsDataRoot ' + AddQuotes(GetEffectiveDataRoot()) +
    ' -ServiceName {#SELFHOST_SERVICE_NAME}',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0);
  Log('Windows Firewall rule step ' + Action + ' finished with result ' + IntToStr(ResultCode) + '.');
end;

procedure TryRemoveService();
var
  ResultCode: Integer;
  WrapperExe: String;
begin
  WrapperExe := GetWinSWServiceExecutablePath();
  if FileExists(WrapperExe) then begin
    if Exec(WrapperExe, 'stopwait', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
      Log('Requested WinSW service stop for {#SELFHOST_SERVICE_NAME}.');

    if Exec(WrapperExe, 'uninstall', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
      Log('Requested WinSW service uninstall for {#SELFHOST_SERVICE_NAME}.');

    Exit;
  end;

  if Exec(ExpandConstant('{sys}\sc.exe'), 'stop {#SELFHOST_SERVICE_NAME}', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    Log('Requested Windows service stop for {#SELFHOST_SERVICE_NAME}.');

  if Exec(ExpandConstant('{sys}\sc.exe'), 'delete {#SELFHOST_SERVICE_NAME}', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    Log('Requested Windows service deletion for {#SELFHOST_SERVICE_NAME}.');
end;

procedure MigrateInstallRecord();
begin
  if EffectiveInstallRecordNeeded then begin
    RegWriteStringValue(HKLM64, InstallRecordKey, 'DataRoot', EffectiveDataRoot);
    RegWriteStringValue(HKLM64, InstallRecordKey, 'InstallRoot', ExpandConstant('{app}'));
    Log('Install record created from the registered service path.');
  end;
end;

function RemoveStagedRelease(): Boolean;
var
  StagedRoot: String;
begin
  StagedRoot := ExpandConstant('{app}\next');
  if DirExists(StagedRoot) then
    DelTree(StagedRoot, True, True, True);
  Result := not DirExists(StagedRoot);
  if not Result then
    Log('The staged release ' + StagedRoot + ' could not be removed.');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  if RemoveStagedRelease() then
    Result := ''
  else
    Result := 'Files staged by an earlier installer run under ' + ExpandConstant('{app}\next') + ' could not be removed. Close any program using them and run the installer again.';
end;

function RunReleaseStep(Mode: String): Integer;
var
  Code: Integer;
  Msg: AnsiString;
  MessagePath: String;
  Started: Boolean;
  IntentParameters: String;
begin
  IntentParameters := ' --reinstall-register-service={#SELFHOST_DEFAULT_REGISTER_SERVICE} --reinstall-start-service={#SELFHOST_DEFAULT_START_SERVICE}';
  if Mode = 'install' then
    IntentParameters := ' --reinstall-register-service=' + PowerShellBoolean(ShouldRegisterService()) +
      ' --reinstall-start-service=' + PowerShellBoolean(ShouldStartService());
  MessagePath := GetEffectiveDataRoot() + '\logs\upgrade-message.txt';
  Started := Exec(ExpandConstant('{app}\next\{#SELFHOST_BUNDLED_NODE_RELATIVE}'),
    AddQuotes(ExpandConstant('{app}\next\scripts\self-host\windows-self-host-upgrade.mjs')) +
    ' --mode=' + Mode +
    ' --windows-install-root=' + AddQuotes(ExpandConstant('{app}')) +
    ' --windows-data-root=' + AddQuotes(GetEffectiveDataRoot()) +
    ' --service-name={#SELFHOST_SERVICE_NAME}' + IntentParameters,
    ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, Code);
  if not RemoveStagedRelease() then
    SuppressibleMsgBox('Speakeasy could not remove the staged files under ' + ExpandConstant('{app}\next') + '. Delete that folder when nothing is using it.', mbError, MB_OK, IDOK);
  if not Started then begin
    SuppressibleMsgBox('The new version could not start its upgrade step; the installed version was not changed.', mbCriticalError, MB_OK, IDOK);
    Result := -1;
    Exit;
  end;
  if (Code >= 0) and (Code <= 5) and (Code <> 1) and LoadStringFromFile(MessagePath, Msg) then begin
    if not ((Code = 0) and (Mode = 'install')) then begin
      if Code = 0 then
        SuppressibleMsgBox(String(Msg), mbInformation, MB_OK, IDOK)
      else
        SuppressibleMsgBox(String(Msg), mbCriticalError, MB_OK, IDOK);
    end;
  end else
    SuppressibleMsgBox('The upgrade step stopped before it reported a result (exit code ' + IntToStr(Code) + '). Nothing was deleted. Run the installer again: it resumes an interrupted upgrade. Log: ' + GetEffectiveDataRoot() + '\logs\upgrade-install.log', mbCriticalError, MB_OK, IDOK);
  Result := Code;
end;

function IsValidDomainName(const Name: String): Boolean;
var
  Index: Integer;
  LabelLength: Integer;
  LabelCount: Integer;
  LabelHasLetter: Boolean;
  AtLabelEnd: Boolean;
  C: Char;
begin
  Result := False;
  if (Length(Name) = 0) or (Length(Name) > 253) then
    Exit;
  LabelLength := 0;
  LabelCount := 0;
  LabelHasLetter := False;
  for Index := 1 to Length(Name) + 1 do begin
    if Index > Length(Name) then
      AtLabelEnd := True
    else
      AtLabelEnd := Name[Index] = '.';
    if AtLabelEnd then begin
      if (LabelLength = 0) or (LabelLength > 63) then
        Exit;
      if (Name[Index - LabelLength] = '-') or (Name[Index - 1] = '-') then
        Exit;
      LabelCount := LabelCount + 1;
      LabelLength := 0;
      if Index <= Length(Name) then
        LabelHasLetter := False;
    end else begin
      C := Name[Index];
      if (C >= 'a') and (C <= 'z') then
        LabelHasLetter := True
      else if not (((C >= '0') and (C <= '9')) or (C = '-')) then
        Exit;
      LabelLength := LabelLength + 1;
    end;
  end;
  Result := (LabelCount >= 2) and LabelHasLetter;
end;

function IsValidDuckDnsHostname(const Name: String): Boolean;
var
  NamePart: String;
begin
  Result := False;
  if Length(Name) <= Length(DuckDnsSuffix) then
    Exit;
  if Copy(Name, Length(Name) - Length(DuckDnsSuffix) + 1, Length(DuckDnsSuffix)) <> DuckDnsSuffix then
    Exit;
  NamePart := Copy(Name, 1, Length(Name) - Length(DuckDnsSuffix));
  Result := (Pos('.', NamePart) = 0) and IsValidDomainName(Name);
end;

function CreateErrorLabel(Page: TWizardPage; Top: Integer): TNewStaticText;
begin
  Result := TNewStaticText.Create(Page.Surface);
  Result.Parent := Page.Surface;
  Result.Left := 0;
  Result.Top := Top;
  Result.Width := Page.SurfaceWidth;
  Result.AutoSize := False;
  Result.WordWrap := True;
  Result.Font.Color := clRed;
  Result.Caption := '';
  Result.Visible := False;
end;

procedure ClearFieldError(ErrorLabel: TNewStaticText);
begin
  ErrorLabel.Caption := '';
  ErrorLabel.Visible := False;
end;

function RejectField(ErrorLabel: TNewStaticText; Field: TWinControl; const Message: String): Boolean;
begin
  Log('Input refused: ' + Message);
  ErrorLabel.Caption := Message;
  WizardForm.AdjustLabelHeight(ErrorLabel);
  ErrorLabel.Visible := True;
  if not WizardSilent() then
    WizardForm.ActiveControl := Field;
  Result := False;
end;

function ValidateDdnsCredentialsPage(): Boolean;
begin
  ClearFieldError(DdnsErrorLabel);
  Result := True;
  if GetDdnsHostname() = '' then
    Result := RejectField(DdnsErrorLabel, DdnsCredentialsPage.Edits[0], 'Domain is required.')
  else if (GetDdnsProvider() = 'duckdns') and not IsValidDuckDnsHostname(GetDdnsHostname()) then
    Result := RejectField(DdnsErrorLabel, DdnsCredentialsPage.Edits[0], 'Enter your DuckDNS name, such as yourname.duckdns.org or just yourname. Use letters, digits and hyphens only.')
  else if (GetDdnsProvider() = 'cloudflare') and not IsValidDomainName(GetDdnsHostname()) then
    Result := RejectField(DdnsErrorLabel, DdnsCredentialsPage.Edits[0], 'Enter the full server name in your own domain on Cloudflare, such as chat.yourdomain.com, without https:// or a port.')
  else if (GetDdnsProvider() = 'dynv6') and not IsValidDomainName(GetDdnsHostname()) then
    Result := RejectField(DdnsErrorLabel, DdnsCredentialsPage.Edits[0], 'Enter the full zone name from your dynv6 account, such as yourname.dynv6.net, without https:// or a port.')
  else if GetDdnsToken() = '' then
    Result := RejectField(DdnsErrorLabel, DdnsCredentialsPage.Edits[1], 'DDNS token is required.');
end;

function ValidateAdminPage(Page: TInputQueryWizardPage; ErrorLabel: TNewStaticText; FirstAdminField: Integer): Boolean;
begin
  ClearFieldError(ErrorLabel);
  Result := True;
  if GetPublicHostname() = '' then
    Result := RejectField(ErrorLabel, Page.Edits[0], 'Domain is required.')
  else if (GetDdnsMode() <> 'managed-provider') and not IsValidDomainName(GetPublicHostname()) then
    Result := RejectField(ErrorLabel, Page.Edits[0], 'Enter the full domain, such as chat.example.com, without https:// or a port.')
  else if GetAdminEmail() = '' then
    Result := RejectField(ErrorLabel, Page.Edits[FirstAdminField], 'Admin email is required.')
  else if GetAdminPassword() = '' then
    Result := RejectField(ErrorLabel, Page.Edits[FirstAdminField + 1], 'Admin password is required.')
  else if Length(GetAdminPassword()) < MinAdminPasswordLength then
    Result := RejectField(ErrorLabel, Page.Edits[FirstAdminField + 1], 'The admin password must be at least ' + IntToStr(MinAdminPasswordLength) + ' characters long.')
  else if Length(GetAdminPassword()) > MaxAdminPasswordLength then
    Result := RejectField(ErrorLabel, Page.Edits[FirstAdminField + 1], 'The admin password must be at most ' + IntToStr(MaxAdminPasswordLength) + ' characters long.')
  else if GetAdminPassword() <> GetConfirmAdminPassword() then
    Result := RejectField(ErrorLabel, Page.Edits[FirstAdminField + 2], 'Admin password and confirmation must match.');
end;

function GetFinishedText(): String;
var
  ServiceText: String;
  Lines: TArrayOfString;
begin
  if (SetupOutcome = '') and SetupWasUpgrade then begin
    Result := 'The upgrade did not finish. Read the message shown during setup and ' +
      GetEffectiveDataRoot() + '\logs\upgrade-install.log. Run this installer again to resume or retry the upgrade.';
    Exit;
  end;
  if SetupOutcome = '' then begin
    Result := 'Setup installed the files but did not finish configuring the server. ' +
      'Read the message shown during setup and the log in ' + GetEffectiveDataRoot() + '\logs, ' +
      'then run Start Menu > {#SELFHOST_PRODUCT_NAME} > Configure {#SELFHOST_PRODUCT_NAME}.';
    Exit;
  end;

  if LoadStringsFromFile(GetEffectiveDataRoot() + '\logs\upgrade-message.txt', Lines) and (GetArrayLength(Lines) > 0) then
    ServiceText := Lines[0]
  else
    ServiceText := 'Setup completed. Check the service status in the Services app.';

  Result := ServiceText + #13#10 + #13#10 + GetPortsToForwardText() + #13#10 + #13#10;
  if FileExists(GetPortsToForwardPath()) then
    Result := Result + 'This list is saved in ' + GetPortsToForwardPath() + '.'
  else
    Result := Result + 'The list could not be saved to ' + GetPortsToForwardPath() + '.';
  if FileExists(GetFirewallWarningPath()) then
    Result := Result + #13#10 + #13#10 +
      'Windows Firewall: setup could not open these ports on this PC, so they must be opened by hand. What to open: ' + GetFirewallWarningPath();
end;

procedure ShowExistingInstallPorts();
var
  FileText: String;
begin
  if WritePortsToForwardFile() then
    FileText := 'This list is saved in ' + GetPortsToForwardPath() + '.'
  else
    FileText := 'The list could not be saved to ' + GetPortsToForwardPath() + '.';
  ExistingInstallPage.RichEditViewer.Lines.Text := GetPortsToForwardText() + #13#10 + #13#10 + FileText;
end;

procedure OpenGuideUrl(Sender: TObject);
var
  ErrorCode: Integer;
begin
  if not ShellExecAsOriginalUser('open', GuideUrl, '', '', SW_SHOWNORMAL, ewNoWait, ErrorCode) then
    MsgBox('Could not open the guide automatically.' + #13#10 + #13#10 + 'Open this URL manually:' + #13#10 + GuideUrl, mbInformation, MB_OK);
end;

procedure InitializeWizard();
var
  FieldShift: Integer;
  FieldIndex: Integer;
begin
  if EffectiveInstallRoot <> '' then
    WizardForm.DirEdit.Text := EffectiveInstallRoot;
  FirstShownPageID := 0;
  GuideLinkLabel := TNewStaticText.Create(WizardForm);
  GuideLinkLabel.Parent := WizardForm;
  GuideLinkLabel.Caption := 'Open the step-by-step install guide';
  GuideLinkLabel.Hint := GuideUrl;
  GuideLinkLabel.ShowHint := True;
  GuideLinkLabel.Font.Color := clBlue;
  GuideLinkLabel.Font.Style := [fsUnderline];
  GuideLinkLabel.Cursor := crHand;
  GuideLinkLabel.OnClick := @OpenGuideUrl;
  GuideLinkLabel.Left := WizardForm.InnerNotebook.Left;
  GuideLinkLabel.Top := WizardForm.CancelButton.Top + (WizardForm.CancelButton.Height - GuideLinkLabel.Height) div 2;
  GuideLinkLabel.Visible := False;

  ExistingInstallPage := CreateOutputMsgMemoPage(
    wpSelectDir,
    '{#SELFHOST_PRODUCT_NAME} is already installed',
    'Your server''s address and the ports to forward on your router.',
    'Click Next to reinstall or repair {#SELFHOST_PRODUCT_NAME}. Your settings, accounts and messages are kept.',
    ''
  );

  DdnsModePage := CreateInputOptionPage(
    wpSelectDir,
    'Domain setup',
    'A domain is required.',
    'Speakeasy can keep your address up to date and get its certificate through a DNS provider, with no port 80 needed. Choose the second option only if you manage your own domain''s DNS records yourself; the certificate then needs port 80 open.',
    True,
    False
  );
  DdnsModePage.Add('Set up my address for me (free name, or my own domain on Cloudflare)');
  DdnsModePage.Add('I have a domain and manage its DNS records myself');
  DdnsModePage.Values[0] := CompareText('{#SELFHOST_DEFAULT_DDNS_MODE}', 'managed-provider') = 0;
  DdnsModePage.Values[1] := not DdnsModePage.Values[0];

  DdnsProviderPage := CreateInputOptionPage(
    DdnsModePage.ID,
    'DDNS provider',
    'Choose where to set up your domain.',
    'New users: choose DuckDNS. It is free and you can sign up in about two minutes. dynv6 is a second free option with no uptime guarantee; it may delete accounts it sees as inactive. Choose Cloudflare if your own domain''s DNS is on Cloudflare.',
    True,
    False
  );
  DdnsProviderPage.Add('DuckDNS (free, recommended for new users)');
  DdnsProviderPage.Add('dynv6 (free, no uptime guarantee)');
  DdnsProviderPage.Add('Cloudflare (my own domain, DNS hosted on Cloudflare)');
  DdnsProviderPage.SelectedValueIndex := DdnsProviderIndexOf('{#SELFHOST_DEFAULT_DDNS_PROVIDER}');

  DdnsCredentialsPage := CreateInputQueryPage(
    DdnsProviderPage.ID,
    'Domain provider setup',
    'Enter the domain and provider token.',
    'Open the provider page to sign in, add a domain or copy your token.'
  );
  DdnsCredentialsPage.Add('Domain:', False);
  DdnsCredentialsPage.Add('DDNS token:', True);

  DdnsTokenHelpButton := TNewButton.Create(DdnsCredentialsPage.Surface);
  DdnsTokenHelpButton.Parent := DdnsCredentialsPage.Surface;
  DdnsTokenHelpButton.Left := DdnsCredentialsPage.Edits[0].Left;
  DdnsTokenHelpButton.Top := DdnsCredentialsPage.PromptLabels[0].Top;
  DdnsTokenHelpButton.Width := ScaleX(200);
  DdnsTokenHelpButton.Height := DdnsCredentialsPage.Edits[1].Height + ScaleY(2);
  DdnsTokenHelpButton.OnClick := @OpenDdnsHelpUrl;

  FieldShift := DdnsTokenHelpButton.Height + ScaleY(12);
  for FieldIndex := 0 to 1 do begin
    DdnsCredentialsPage.PromptLabels[FieldIndex].Top := DdnsCredentialsPage.PromptLabels[FieldIndex].Top + FieldShift;
    DdnsCredentialsPage.Edits[FieldIndex].Top := DdnsCredentialsPage.Edits[FieldIndex].Top + FieldShift;
  end;

  DdnsTokenHelpLabel := TNewStaticText.Create(DdnsCredentialsPage.Surface);
  DdnsTokenHelpLabel.Parent := DdnsCredentialsPage.Surface;
  DdnsTokenHelpLabel.Left := DdnsCredentialsPage.Edits[1].Left;
  DdnsTokenHelpLabel.Top := DdnsCredentialsPage.Edits[1].Top + DdnsCredentialsPage.Edits[1].Height + ScaleY(6);
  DdnsTokenHelpLabel.Width := DdnsCredentialsPage.SurfaceWidth - DdnsTokenHelpLabel.Left;
  DdnsTokenHelpLabel.AutoSize := False;
  DdnsTokenHelpLabel.WordWrap := True;
  DdnsErrorLabel := CreateErrorLabel(DdnsCredentialsPage, 0);

  ManagedBootstrapQueryPage := CreateInputQueryPage(
    DdnsCredentialsPage.ID,
    'Self-host configuration',
    'Create the first administrator account.',
    'This email is used for the first admin account and certificate contact.'
  );
  ManagedBootstrapQueryPage.Add('Admin email:', False);
  ManagedBootstrapQueryPage.Add('Admin password (at least ' + IntToStr(MinAdminPasswordLength) + ' characters):', True);
  ManagedBootstrapQueryPage.Add('Confirm admin password:', True);
  ManagedErrorLabel := CreateErrorLabel(ManagedBootstrapQueryPage, ManagedBootstrapQueryPage.Edits[2].Top + ManagedBootstrapQueryPage.Edits[2].Height + ScaleY(8));

  ByoBootstrapQueryPage := CreateInputQueryPage(
    ManagedBootstrapQueryPage.ID,
    'Self-host configuration',
    'Enter the domain and first administrator account.',
    'This email is used for the first admin account and certificate contact.'
  );
  ByoBootstrapQueryPage.Add('Domain:', False);
  ByoBootstrapQueryPage.Add('Admin email:', False);
  ByoBootstrapQueryPage.Add('Admin password (at least ' + IntToStr(MinAdminPasswordLength) + ' characters):', True);
  ByoBootstrapQueryPage.Add('Confirm admin password:', True);
  ByoErrorLabel := CreateErrorLabel(ByoBootstrapQueryPage, ByoBootstrapQueryPage.Edits[3].Top + ByoBootstrapQueryPage.Edits[3].Height + ScaleY(8));

  DatabaseOptionsPage := CreateInputOptionPage(
    ByoBootstrapQueryPage.ID,
    'Database',
    'Choose where Speakeasy should store server data.',
    'Use local SQLite if you do not have a database you want to use already. It will be installed for you. If you are an advanced user and have your own PostgreSQL database, that option is available as well.',
    True,
    False
  );
  DatabaseOptionsPage.Add('Simple (SQLite)');
  DatabaseOptionsPage.Add('Advanced (Postgres)');
  DatabaseOptionsPage.Values[0] := True;
  DatabaseOptionsPage.Values[1] := False;

  PostgresQueryPage := CreateInputQueryPage(
    DatabaseOptionsPage.ID,
    'PostgreSQL connection',
    'Enter the PostgreSQL server credentials.',
    'The installer writes DB_TYPE=postgres and a DATABASE_URL for the Windows service. The database must be reachable from this machine.'
  );
  PostgresQueryPage.Add('Host:', False);
  PostgresQueryPage.Add('Port:', False);
  PostgresQueryPage.Add('Database:', False);
  PostgresQueryPage.Add('Username:', False);
  PostgresQueryPage.Add('Password:', True);
  PostgresQueryPage.Values[1] := '5432';

  InstallOptionsPage := CreateInputOptionPage(
    PostgresQueryPage.ID,
    'Bootstrap and service options',
    'Choose what the installer should automate right now.',
    'Automatic DNS installs (DuckDNS, dynv6, Cloudflare) get their certificate through DNS and need no port 80. Router mapping is safe to attempt during install. The Windows service can be created now, and service start is enabled by default for the normal install path.',
    False,
    False
  );
  InstallOptionsPage.Add('Attempt automatic router mapping');
  InstallOptionsPage.Add('Create the Windows background service now');
  InstallOptionsPage.Add('Start the Windows background service now');
  InstallOptionsPage.Values[0] := DefineBoolean('{#SELFHOST_DEFAULT_ROUTER_AUTO_MAP}');
  InstallOptionsPage.Values[1] := DefineBoolean('{#SELFHOST_DEFAULT_REGISTER_SERVICE}');
  InstallOptionsPage.Values[2] := DefineBoolean('{#SELFHOST_DEFAULT_START_SERVICE}');

  UpdateDdnsHelpControls();
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  if IsConfiguredInstall() then begin
    Result := (PageID = DdnsModePage.ID) or (PageID = DdnsProviderPage.ID) or (PageID = DdnsCredentialsPage.ID) or (PageID = ManagedBootstrapQueryPage.ID) or (PageID = ByoBootstrapQueryPage.ID) or (PageID = DatabaseOptionsPage.ID) or (PageID = PostgresQueryPage.ID) or (PageID = InstallOptionsPage.ID);
    if Result then
      Log('Speakeasy configuration pages skipped for a configured install.');
    Exit;
  end;
  Result := False;
  if PageID = DdnsProviderPage.ID then
    Result := GetDdnsMode() <> 'managed-provider';
  if PageID = DdnsCredentialsPage.ID then
    Result := GetDdnsMode() <> 'managed-provider';
  if PageID = ManagedBootstrapQueryPage.ID then
    Result := GetDdnsMode() <> 'managed-provider';
  if PageID = ByoBootstrapQueryPage.ID then
    Result := GetDdnsMode() = 'managed-provider';
  if PageID = PostgresQueryPage.ID then
    Result := not UsesPostgres();
  if PageID = ExistingInstallPage.ID then
    Result := True;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if (FirstShownPageID = 0) and (CurPageID <> wpWelcome) and (CurPageID <> wpLicense) then
    FirstShownPageID := CurPageID;
  GuideLinkLabel.Visible := (CurPageID = FirstShownPageID) or (CurPageID = wpFinished);  if CurPageID = ExistingInstallPage.ID then
    ShowExistingInstallPorts();
  if CurPageID = DdnsCredentialsPage.ID then begin
    UpdateDdnsHelpControls();
    ClearFieldError(DdnsErrorLabel);
  end;
  if CurPageID = ManagedBootstrapQueryPage.ID then
    ClearFieldError(ManagedErrorLabel);
  if CurPageID = ByoBootstrapQueryPage.ID then
    ClearFieldError(ByoErrorLabel);
  if CurPageID = wpFinished then begin
    WizardForm.FinishedLabel.Caption := GetFinishedText();
    WizardForm.AdjustLabelHeight(WizardForm.FinishedLabel);
  end;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;

  if CurPageID = DdnsCredentialsPage.ID then begin
    Result := ValidateDdnsCredentialsPage();
    if not Result then
      Exit;
  end;

  if CurPageID = ManagedBootstrapQueryPage.ID then begin
    Result := ValidateAdminPage(ManagedBootstrapQueryPage, ManagedErrorLabel, 0);
    if not Result then
      Exit;
  end;

  if CurPageID = ByoBootstrapQueryPage.ID then begin
    Result := ValidateAdminPage(ByoBootstrapQueryPage, ByoErrorLabel, 1);
    if not Result then
      Exit;
  end;

  if CurPageID = PostgresQueryPage.ID then begin
    if GetPostgresHost() = '' then begin
      MsgBox('PostgreSQL host is required.', mbCriticalError, MB_OK);
      Result := False;
      Exit;
    end;

    if GetPostgresPort() = '' then begin
      MsgBox('PostgreSQL port is required.', mbCriticalError, MB_OK);
      Result := False;
      Exit;
    end;

    if GetPostgresDatabase() = '' then begin
      MsgBox('PostgreSQL database is required.', mbCriticalError, MB_OK);
      Result := False;
      Exit;
    end;

    if GetPostgresUser() = '' then begin
      MsgBox('PostgreSQL username is required.', mbCriticalError, MB_OK);
      Result := False;
      Exit;
    end;

    if GetPostgresPassword() = '' then begin
      MsgBox('PostgreSQL password is required.', mbCriticalError, MB_OK);
      Result := False;
      Exit;
    end;
  end;

  if CurPageID = InstallOptionsPage.ID then begin
    if not ShouldRegisterService() then
      InstallOptionsPage.Values[2] := False;
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssInstall then begin
    MigrateInstallRecord();
  end;
  if CurStep = ssPostInstall then begin
    if IsConfiguredInstall() then begin
      if RunReleaseStep('upgrade') = 0 then begin
        SetupOutcome := 'upgraded';
        WritePortsToForwardFile();
        if not RunFirewallRuleStep('Apply') then
          ShowFirewallWarning(GetFirewallLogPath());
      end;
    end else if RunReleaseStep('install') = 0 then
      RunBootstrap();
  end;
end;

function MoveFileEx(ExistingFileName, NewFileName: String; Flags: Cardinal): Boolean;
  external 'MoveFileExW@kernel32.dll stdcall uninstallonly';

procedure SaveServiceStartMode();
var
  Start, Delayed: Cardinal;
  Mode, Directory, Target: String;
begin
  Directory := GetEffectiveDataRoot() + '\service';
  Target := Directory + '\{#SELFHOST_SERVICE_NAME}.start-mode';
  try
    if not RegQueryDWordValue(HKLM, ServiceKey, 'Start', Start) then
      RaiseException('The service startup setting could not be read.');
    case Start of
      0: Mode := 'boot';
      1: Mode := 'system';
      2: Mode := 'automatic';
      3: Mode := 'manual';
      4: Mode := 'disabled';
    else
      RaiseException('The service has an unknown startup setting.');
    end;
    if (Start = 2) and RegValueExists(HKLM, ServiceKey, 'DelayedAutoStart') then begin
      if not RegQueryDWordValue(HKLM, ServiceKey, 'DelayedAutoStart', Delayed) then
        RaiseException('The delayed startup setting could not be read.');
      if Delayed = 1 then Mode := 'delayed-automatic';
    end;
    if not ForceDirectories(Directory) or not SaveStringToFile(Target + '.tmp', Mode, False) then
      RaiseException('Could not write ' + Target);
    if not MoveFileEx(Target + '.tmp', Target, 9) then
      RaiseException('Could not replace ' + Target);
  finally
    if FileExists(Target + '.tmp') and not DeleteFile(Target + '.tmp') then
      Log('Could not remove temporary startup setting at ' + Target + '.tmp');
  end;
end;

function InitializeUninstall(): Boolean;
var
  PromptResult: Integer;
begin
  Result := True;
  LoadInstallRecord();
  UninstallDeleteAllData := False;

  PromptResult := MsgBox(
    'Do you also want to permanently delete all Speakeasy Self Host data?' + #13#10 + #13#10 +
    'This deletes everything under:' + #13#10 +
    GetEffectiveDataRoot() + #13#10 + #13#10 +
    'That includes certificates, the SQLite database, bootstrap state, service metadata, and logs.' + #13#10 + #13#10 +
    'Choose No to uninstall the app while preserving self-host data for a later reinstall.',
    mbConfirmation,
    MB_YESNO
  );

  UninstallDeleteAllData := PromptResult = IDYES;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then begin
    if not UninstallDeleteAllData and RegKeyExists(HKLM, ServiceKey) then begin
      try
        SaveServiceStartMode();
      except
        Log('Could not save the service startup setting: ' + GetExceptionMessage());
        SuppressibleMsgBox('The Windows service startup setting could not be saved. Uninstall will continue and keep your data. After reinstalling, check the startup type in Windows Services.', mbInformation, MB_OK, IDOK);
      end;
    end;
    TryRemoveService();
    if not RunFirewallRuleStep('Remove') then
      SuppressibleMsgBox('The Windows Firewall rules for {#SELFHOST_PRODUCT_NAME} could not be removed. Delete the rules in the group "{#SELFHOST_PRODUCT_NAME} ({#SELFHOST_SERVICE_NAME})" in Windows Defender Firewall with Advanced Security. Log: ' + GetFirewallLogPath(), mbError, MB_OK, IDOK);
  end;

  if CurUninstallStep = usPostUninstall then begin
    if UninstallDeleteAllData then begin
      if FileExists(GetEffectiveDataRoot() + '\config\bootstrap-state.json') or DirExists(GetEffectiveDataRoot() + '\service') then begin
        if DelTree(GetEffectiveDataRoot(), True, True, True) then
          SuppressibleMsgBox(
            '{#SELFHOST_PRODUCT_NAME} was removed.' + #13#10 + #13#10 +
            'All self-host data under ' + GetEffectiveDataRoot() + ' was deleted.',
            mbInformation,
            MB_OK,
            IDOK
          )
        else
          SuppressibleMsgBox(
            '{#SELFHOST_PRODUCT_NAME} was removed, but not all self-host data could be deleted.' + #13#10 + #13#10 +
            'Check this folder manually:' + #13#10 +
            GetEffectiveDataRoot(),
            mbInformation,
            MB_OK,
            IDOK
          );
      end else begin
        SuppressibleMsgBox(
          '{#SELFHOST_PRODUCT_NAME} was removed.' + #13#10 + #13#10 +
          'No self-host data was recognised at ' + GetEffectiveDataRoot() + '; the folder was left in place.',
          mbInformation,
          MB_OK,
          IDOK
        );
      end;
      RegDeleteKeyIncludingSubkeys(HKLM64, InstallRecordKey);
      RegDeleteKeyIfEmpty(HKLM64, 'SOFTWARE\SpeakeasySelfHost\Services');
      RegDeleteKeyIfEmpty(HKLM64, 'SOFTWARE\SpeakeasySelfHost');
    end else begin
      SuppressibleMsgBox(
        '{#SELFHOST_PRODUCT_NAME} was removed.' + #13#10 + #13#10 +
        'Persistent data under ' + GetEffectiveDataRoot() + ' was left in place.',
        mbInformation,
        MB_OK,
        IDOK
      );
    end;
  end;
end;
