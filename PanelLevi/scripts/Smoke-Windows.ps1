[CmdletBinding()]
param(
    [string]$PackageDirectory = "$PSScriptRoot/../bin/PanelLL",
    [string]$ServerDirectory = (Join-Path ([IO.Path]::GetTempPath()) 'PanelLL-bds-smoke'),
    [int]$StartupTimeoutSeconds = 180
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not $IsWindows) { throw 'A real Windows x64 host is required; this is not a simulated loader test.' }
if (-not (Test-Path "$PackageDirectory/PanelLL.dll")) { throw 'Build first: ./scripts/Build-Windows.ps1. PanelLL.dll is missing.' }
if (-not (Test-Path "$PackageDirectory/manifest.json")) { throw 'Stage manifest.json beside PanelLL.dll before running the smoke test.' }
if (Test-Path $ServerDirectory) { throw "Use a NEW empty ServerDirectory; refusing to overwrite an existing BDS installation: $ServerDirectory" }
$PackageDirectory = (Resolve-Path $PackageDirectory).Path
New-Item -ItemType Directory -Force $ServerDirectory | Out-Null
$ServerDirectory = (Resolve-Path $ServerDirectory).Path
$evidence = Join-Path (Split-Path $PSScriptRoot -Parent) 'smoke-evidence'
New-Item -ItemType Directory -Force $evidence | Out-Null

function Download([string]$Url, [string]$Destination) {
    Write-Host "Downloading $Url"
    Invoke-WebRequest -Uri $Url -OutFile $Destination -UserAgent 'Mozilla/5.0 PanelLL-CI' -MaximumRetryCount 3 -RetryIntervalSec 5
}

# v1.0.1 xmake.lua pins bedrockdata 1.21.50.10-server. Its tooth.json
# requires bds@1.21.50, whose tagged tooth invokes bdsdown for 1.21.50.10.
# Never substitute 1.21.51.02: it has a different native ABI.
$bdsUrl = 'https://www.minecraft.net/bedrockdedicatedserver/bin-win/bedrock-server-1.21.50.10.zip'
$lipUrl = 'https://github.com/LiteLDev/lip/releases/download/v0.23.1/lip-windows-amd64.zip'
@{ bds = $bdsUrl; levilamina = 'v1.0.1'; bedrockdata = '1.21.50.10-server'; lip = $lipUrl } |
    ConvertTo-Json | Set-Content "$evidence/versions.json"
Download $bdsUrl "$ServerDirectory/bds.zip"
Get-FileHash "$ServerDirectory/bds.zip" | Format-List | Out-String | Set-Content "$evidence/download-hashes.log"
Expand-Archive "$ServerDirectory/bds.zip" $ServerDirectory
Remove-Item "$ServerDirectory/bds.zip"

Download $lipUrl "$ServerDirectory/lip.zip"
Expand-Archive "$ServerDirectory/lip.zip" "$ServerDirectory/lip-tools"
$lip = (Get-ChildItem "$ServerDirectory/lip-tools" -Filter lip.exe -Recurse | Select-Object -First 1).FullName
if (-not $lip) { throw 'lip archive contains no lip.exe. Inspect the pinned release asset.' }

Push-Location $ServerDirectory
try {
    # Preserve upstream metadata verbatim as evidence. Only bypass its BDS
    # downloader: the exact official BDS above is already provisioned. Let lip
    # install every other loader dependency and execute PeEditor -mb normally.
    Download 'https://raw.githubusercontent.com/LiteLDev/LeviLamina/v1.0.1/tooth.json' "$evidence/levilamina-upstream-tooth.json"
    $tooth = Get-Content "$evidence/levilamina-upstream-tooth.json" -Raw | ConvertFrom-Json -AsHashtable
    if ($tooth.version -ne '1.0.1') { throw 'Unexpected upstream loader version.' }
    $tooth.dependencies.Remove('github.com/LiteLDev/bds')
    New-Item -ItemType Directory 'local-tooth' | Out-Null
    $tooth | ConvertTo-Json -Depth 20 | Set-Content 'local-tooth/tooth.json'
    Copy-Item 'local-tooth/tooth.json' "$evidence/levilamina-smoke-tooth.json"
    Compress-Archive 'local-tooth/tooth.json' 'levilamina-smoke.zip'
    Move-Item 'levilamina-smoke.zip' 'levilamina-smoke.tth'
    & $lip install -y ./levilamina-smoke.tth 2>&1 | Tee-Object "$evidence/loader-install.log"
    if ($LASTEXITCODE) { throw "Loader installation failed ($LASTEXITCODE). See loader-install.log; no smoke success has been claimed." }
    & $lip list 2>&1 | Tee-Object "$evidence/installed-packages.log"
    if ($LASTEXITCODE) { throw 'lip list failed. Cannot record runtime dependency versions.' }
    if (-not (Test-Path 'plugins/LeviLamina/LeviLamina.dll')) { throw 'LeviLamina.dll is missing. Inspect loader-install.log.' }
    if (-not (Test-Path 'bedrock_server.exe.bak')) { throw 'PeEditor did not back up/patch BDS. Inspect loader-install.log.' }

    New-Item -ItemType Directory -Force 'plugins/PanelLL/scripts' | Out-Null
    Copy-Item "$PackageDirectory/*" 'plugins/PanelLL' -Recurse -Force
    @'
assert(type(log) == "function", "native log binding is unavailable")
assert(type(onBlockBreak) == "function", "Lua block callback binding is unavailable")
assert(type(onPlayerAttack) == "function", "Lua attack callback binding is unavailable")
onBlockBreak(function() end)
onPlayerAttack(function() end)
log("PANELLL_LUA_SMOKE_OK")
'@ | Set-Content 'plugins/PanelLL/scripts/ci-smoke.lua'
    @'
server-name=PanelLL-CI
gamemode=creative
difficulty=peaceful
allow-cheats=true
online-mode=false
server-port=19132
server-portv6=19133
level-name=PanelLL-CI
level-seed=1
view-distance=4
tick-distance=4
max-players=1
'@ | Set-Content 'server.properties'

    # C# event handlers run on native reader threads without requiring a
    # PowerShell runspace; both streams are continuously drained to avoid hangs.
    Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
public sealed class PanelSmokeProcess : IDisposable {
    public Process Process { get; private set; }
    private readonly StringBuilder text = new StringBuilder();
    private readonly StreamWriter writer;
    private readonly object gate = new object();
    public string Text { get { lock(gate) return text.ToString(); } }
    public PanelSmokeProcess(string directory, string logfile) {
        writer = new StreamWriter(logfile, false, new UTF8Encoding(false)) { AutoFlush = true };
        Process = new Process { StartInfo = new ProcessStartInfo {
            FileName = Path.Combine(directory, "bedrock_server.exe"),
            WorkingDirectory = directory, UseShellExecute = false,
            RedirectStandardInput = true, RedirectStandardOutput = true,
            RedirectStandardError = true, CreateNoWindow = true
        }};
        Process.OutputDataReceived += (_, e) => Record(e.Data);
        Process.ErrorDataReceived += (_, e) => Record(e.Data);
        if (!Process.Start()) throw new Exception("BDS process did not start");
        Process.BeginOutputReadLine(); Process.BeginErrorReadLine();
    }
    private void Record(string line) {
        if (line == null) return;
        lock(gate) { text.AppendLine(line); writer.WriteLine(line); }
    }
    public void Dispose() {
        if (!Process.HasExited) { Process.Kill(true); Process.WaitForExit(); }
        else { Process.WaitForExit(); }
        lock(gate) writer.Dispose();
        Process.Dispose();
    }
}
'@
    $hostProcess = [PanelSmokeProcess]::new($ServerDirectory, "$evidence/bds-console.log")
    try {
        $deadline = [DateTime]::UtcNow.AddSeconds($StartupTimeoutSeconds)
        while ($hostProcess.Text -notmatch 'Server started') {
            if ($hostProcess.Process.HasExited) { throw "BDS exited before startup (exit $($hostProcess.Process.ExitCode)). See bds-console.log." }
            if ([DateTime]::UtcNow -gt $deadline) { throw "BDS did not start within $StartupTimeoutSeconds seconds. See bds-console.log." }
            Start-Sleep -Milliseconds 500
        }
        foreach ($marker in @('PANELLL_NATIVE_LOAD_OK', 'PANELLL_NATIVE_ENABLE_OK', 'PANELLL_LUA_SMOKE_OK')) {
            if (-not $hostProcess.Text.Contains($marker)) { throw "Missing ${marker}: native load/enable/Lua smoke was not proven. See bds-console.log." }
        }
        foreach ($command in @('list', 'phelp', 'reloadscripts')) {
            $hostProcess.Process.StandardInput.WriteLine($command)
            $hostProcess.Process.StandardInput.Flush()
            Start-Sleep -Seconds 2
        }
        $hostProcess.Process.StandardInput.WriteLine('stop')
        $hostProcess.Process.StandardInput.Flush()
        if (-not $hostProcess.Process.WaitForExit(60000)) { throw 'BDS failed to stop cleanly; see bds-console.log.' }
        $hostProcess.Process.WaitForExit()
        if ($hostProcess.Process.ExitCode -ne 0) { throw "BDS exited with code $($hostProcess.Process.ExitCode). See bds-console.log." }
        $text = $hostProcess.Text
        if (-not $text.Contains('PANELLL_NATIVE_DISABLE_OK')) { throw 'Native disable was not observed. See bds-console.log.' }
        if ($text -notmatch 'Reloaded 1 Lua script') { throw 'reloadscripts did not execute successfully. See bds-console.log.' }
        if ($text -notmatch 'PanelLL Commands:') { throw 'phelp did not execute successfully. See bds-console.log.' }
        if ($text -match 'Lua error in|Lua on.* error:') { throw 'Lua reported an error. See bds-console.log.' }
        if (-not (Test-Path 'plugins/PanelLL/data/panel_db')) { throw 'Native database was not created. See bds-console.log.' }
        'PASS: real BDS 1.21.50.10 + LeviLamina 1.0.1 loaded PanelLL.dll, enabled Lua, ran console commands and disabled cleanly.' |
            Tee-Object "$evidence/result.log"
    } finally {
        $hostProcess.Dispose()
        Get-Content "$evidence/bds-console.log"
    }
} finally {
    # Upload evidence only, never proprietary BDS files or its archive.
    if (Test-Path 'logs') { Copy-Item 'logs' "$evidence/loader-logs" -Recurse -Force }
    Pop-Location
}
