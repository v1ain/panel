[CmdletBinding()]
param([switch]$ConfigureOnly)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not $IsWindows) { throw 'Windows x64 is required. Run this script on Windows or use the native Actions workflow.' }
if (-not (Get-Command xmake -ErrorAction SilentlyContinue)) { throw 'Install xmake 3.1.3 or newer, then retry.' }

$project = Split-Path $PSScriptRoot -Parent
Push-Location $project
try {
    & "$PSScriptRoot/Initialize-Sdk.ps1"
    xmake f -vD -y -p windows -a x64 -m release 2>&1 | Tee-Object configure.log
    if ($LASTEXITCODE) { throw "xmake configure failed ($LASTEXITCODE). See configure.log and the xmake package install logs." }
    if ($ConfigureOnly) { return }
    xmake -vD -j 4 2>&1 | Tee-Object build.log
    if ($LASTEXITCODE) { throw "xmake build failed ($LASTEXITCODE). See build.log." }
    if (-not (Test-Path 'bin/PanelLL/PanelLL.dll')) { throw 'Build did not produce bin/PanelLL/PanelLL.dll. Check the xmake packaging hook.' }
    if (-not (Test-Path 'bin/PanelLL/manifest.json')) { throw 'Build did not stage manifest.json. Check the xmake packaging hook.' }
    Get-FileHash 'bin/PanelLL/PanelLL.dll' -Algorithm SHA256 | Format-List | Out-String | Set-Content 'package-hash.log'
} finally {
    Pop-Location
}
