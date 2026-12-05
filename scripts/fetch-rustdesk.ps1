<# Downloads the official RustDesk portable exe pinned in components/manifest.json, verifies its
   SHA256 and stores it where controlled/src-tauri/build.rs embeds it from.
   Usage: pwsh scripts/fetch-rustdesk.ps1 -Arch x64|arm64 #>
param([Parameter(Mandatory)][ValidateSet('x64','arm64')][string]$Arch)
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$root = Split-Path -Parent $PSScriptRoot
$m = Get-Content -Raw (Join-Path $root 'components/manifest.json') | ConvertFrom-Json
$asset = $m.rustdesk.$Arch
$outDir = Join-Path $root 'controlled/src-tauri/resources'
New-Item -ItemType Directory -Force $outDir | Out-Null
$out = Join-Path $outDir ("rustdesk-{0}-{1}.exe" -f $m.rustdesk.version, $Arch)
if ((Test-Path $out) -and ((Get-FileHash $out -Algorithm SHA256).Hash.ToLowerInvariant() -eq $asset.sha256)) {
  Write-Host "already present: $out"; exit 0
}
curl.exe -fsSL --retry 5 --retry-all-errors -o $out $asset.url
if ($LASTEXITCODE) { throw "download failed: $($asset.url)" }
$h = (Get-FileHash $out -Algorithm SHA256).Hash.ToLowerInvariant()
if ($h -ne $asset.sha256) { Remove-Item $out; throw "SHA256 mismatch: $h" }
Write-Host "OK $out $h"
