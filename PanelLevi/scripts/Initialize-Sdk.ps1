[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# add_repositories accepts branches, not commit hashes. A local immutable
# snapshot also prevents current package recipes changing the old SDK's ABI.
$revision = '06d811f2e624150c9dd27f4adfbe8305889088a6'
$sdk = Join-Path (Split-Path $PSScriptRoot -Parent) '.sdk'
$destination = Join-Path $sdk 'xmake-repo'
$stamp = Join-Path $destination '.panel-revision'
if ((Test-Path $stamp) -and (Get-Content $stamp -Raw).Trim() -eq $revision) { return }
if (Test-Path $destination) { throw "Unexpected SDK recipe directory: $destination. Remove it and rerun Initialize-Sdk.ps1." }
New-Item -ItemType Directory -Force $sdk | Out-Null
$archive = Join-Path $sdk 'recipes.zip'
Invoke-WebRequest -Uri "https://codeload.github.com/LiteLDev/xmake-repo/zip/$revision" -OutFile $archive -MaximumRetryCount 3
Expand-Archive $archive $sdk -Force
Move-Item (Join-Path $sdk "xmake-repo-$revision") $destination
$revision | Set-Content $stamp
Remove-Item $archive
Write-Host "Pinned SDK recipes ready: $revision"
