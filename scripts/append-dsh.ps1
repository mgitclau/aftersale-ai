# (3.5.1) Builds the DSH edition of the controlled program: the normal exe + the pinned DSH bundle zip (manifest
# default version, this architecture) + a 64-byte footer the program reads at start (controlled/core/src/embed.rs):
#   zip offset (u64 LE) | zip length (u64 LE) | SHA256 of the zip (32 bytes) | "AfterSaleDSHzip1"
# Windows ignores data after the exe's last section, so the program is byte-for-byte the normal one in front.
#   pwsh scripts/append-dsh.ps1 -Exe dist/AfterSaleAssistant.exe -Out dist-dsh/AfterSaleAssistant-dsh.exe -Arch x64
param(
    [Parameter(Mandatory = $true)][string]$Exe,
    [Parameter(Mandatory = $true)][string]$Out,
    [ValidateSet('x64', 'arm64')][string]$Arch = 'x64'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$manifest = Get-Content -Raw (Join-Path $PSScriptRoot '..\components\manifest.json') | ConvertFrom-Json
$version = $manifest.dsh.default
$asset = $manifest.dsh.versions.$version.$Arch
if (-not $asset -or $asset.sha256 -notmatch '^[0-9a-fA-F]{64}$') { throw "components/manifest.json has no pinned DSH $version for $Arch" }
$sha = $asset.sha256.ToLowerInvariant()

$tmp = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$zip = Join-Path $tmp ([IO.Path]::GetFileName(([Uri]$asset.url).AbsolutePath))
if (-not (Test-Path $zip) -or (Get-FileHash $zip -Algorithm SHA256).Hash.ToLowerInvariant() -ne $sha) {
    for ($i = 1; $i -le 3; $i++) {
        try { Invoke-WebRequest $asset.url -OutFile $zip; break }
        catch { if ($i -eq 3) { throw }; Write-Host "download attempt $i failed: $_"; Start-Sleep 5 }
    }
}
$got = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLowerInvariant()
if ($got -ne $sha) { throw "SHA256 mismatch for $($asset.url): $got != $sha" }
$zipLen = (Get-Item $zip).Length
if ($asset.size -and $zipLen -ne [int64]$asset.size) { throw "size mismatch: $zipLen != $($asset.size)" }

New-Item -ItemType Directory -Force (Split-Path -Parent $Out) | Out-Null
Copy-Item $Exe $Out -Force
$offset = (Get-Item $Out).Length
$fs = [IO.File]::Open((Resolve-Path $Out), [IO.FileMode]::Append, [IO.FileAccess]::Write)
try {
    $in = [IO.File]::OpenRead($zip)
    try { $in.CopyTo($fs) } finally { $in.Dispose() }
    $footer = New-Object System.Collections.Generic.List[byte]
    $footer.AddRange([BitConverter]::GetBytes([uint64]$offset))
    $footer.AddRange([BitConverter]::GetBytes([uint64]$zipLen))
    for ($i = 0; $i -lt 64; $i += 2) { $footer.Add([Convert]::ToByte($sha.Substring($i, 2), 16)) }
    $footer.AddRange([Text.Encoding]::ASCII.GetBytes('AfterSaleDSHzip1'))
    if ($footer.Count -ne 64) { throw "footer is $($footer.Count) bytes" }
    $fs.Write($footer.ToArray(), 0, 64)
} finally { $fs.Dispose() }

$total = (Get-Item $Out).Length
if ($total -ne $offset + $zipLen + 64) { throw "unexpected size $total" }
$outSha = (Get-FileHash $Out -Algorithm SHA256).Hash.ToLowerInvariant()
Set-Content -Encoding Ascii "$Out.sha256" "$outSha  $([IO.Path]::GetFileName($Out))"
Write-Host "DSH $version $Arch ($zipLen bytes) appended at $offset → $Out ($total bytes), SHA256 $outSha"
