<# Downloads AfterSaleRD (our renamed RustDesk 1.5.3 build, github.com/mgitclau/rustdesk; manifest key
   'aftersalerd' in components/manifest.json), verifies its SHA256 (and size) and stores it where
   controlled/src-tauri/build.rs embeds it from. The official 'rustdesk' entry is the controller's
   (controller/scripts/prepare-resources.js) and is not used here.
   Usage: pwsh scripts/fetch-rustdesk.ps1 -Arch x64|arm64 #>
param([Parameter(Mandatory)][ValidateSet('x64','arm64')][string]$Arch)
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
$root = Split-Path -Parent $PSScriptRoot
$m = Get-Content -Raw (Join-Path $root 'components/manifest.json') | ConvertFrom-Json
$rd = $m.aftersalerd
$asset = $rd.$Arch
$want = "$($asset.sha256)".ToLowerInvariant()
if ($want -notmatch '^[0-9a-f]{64}$') { throw "components/manifest.json: aftersalerd.$Arch.sha256 is still a placeholder ('$want')" }
$outDir = Join-Path $root 'controlled/src-tauri/resources'
New-Item -ItemType Directory -Force $outDir | Out-Null
$out = Join-Path $outDir ("AfterSaleRD-{0}-{1}.exe" -f $rd.version, $Arch)
if ((Test-Path $out) -and ((Get-FileHash $out -Algorithm SHA256).Hash.ToLowerInvariant() -eq $want)) {
  Write-Host "already present: $out"; exit 0
}
curl.exe -fsSL --retry 5 --retry-all-errors -o $out $asset.url
if ($LASTEXITCODE) { throw "download failed: $($asset.url)" }
$h = (Get-FileHash $out -Algorithm SHA256).Hash.ToLowerInvariant()
if ($h -ne $want) { Remove-Item $out; throw "SHA256 mismatch: $h" }
$len = (Get-Item $out).Length
if ($asset.size -and $len -ne $asset.size) { Remove-Item $out; throw "size mismatch: $len != $($asset.size)" }
Write-Host "OK $out $h"
