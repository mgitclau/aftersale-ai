#Requires -Version 7.2
<# Builds the AfterSale offline bundle of DeepSeek Harness (DSH) for one Windows architecture, then smoke-tests the zip.
   Run it on a Windows machine of that architecture (CI: x64 = windows-2025, arm64 = windows-11-arm): npm ci is run by
   the bundled node.exe itself, so npm installs the native platform packages (sharp, koffi, ripgrep,
   node-addon-require-builtin) that match the Node that ships.

   Input: components/dsh/package.json (exact @deepseek-ai/dsh version) + package-lock.json (whole tree pinned by sha512
   integrity; it lists the platform packages of every OS/CPU). After changing the DSH version regenerate the lock (npm 11):
     npm install --package-lock-only --ignore-scripts --no-audit --no-fund --os=win32 --cpu=arm64
   Output: <OutDir>\aftersale-dsh-<BundleVersion>-<Arch>.zip (+ .sha256), containing
     VERSION  SOURCES.md  licenses\  node\node.exe  app\package.json  app\package-lock.json  app\node_modules\...
   The AfterSale guard plugin is not part of the bundle (it ships inside the controlled program). #>
param(
  [Parameter(Mandatory)][ValidateSet('x64', 'arm64')][string]$Arch,
  [string]$BundleVersion = '',        # e.g. 0.3.0-rc.2-as1 (release tag dsh-v<BundleVersion>); default <dsh version>-dev
  [string]$OutDir = 'dist',
  [string]$Summary = $env:GITHUB_STEP_SUMMARY
)
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'

$NodeVer = '24.24.0'
$NodeSha = @{ x64   = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
              arm64 = 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f' }
$DshCommits = @{ '0.3.0-rc.2' = '3c8592f5417a5cb74e52832ac656260f3a3b58ee' }   # git tag dsh-v<version> of deepseek-ai/deepseek-harness
$Drop = @('@deepseek-ai/libreoffice-kit-win32-*', 'sherpa-onnx-*')   # LibreOffice (Office preview) and speech recognition: unused
$Bin = 'app\node_modules\@deepseek-ai\dsh\lib\bin.js'
$Helper = 'app\node_modules\@deepseek-ai\dsh-cua-windows\native\bin\win-x64\dsh-cua-windows.exe'   # x64 only upstream; ARM64 runs it emulated
$MaxZipMB = 230      # research: ~177 MB arm64 / ~191 MB x64 without LibreOffice; much more means something was not removed
$ReadySec = 120
$Tar = Join-Path $env:SystemRoot 'System32\tar.exe'
$Curl = Join-Path $env:SystemRoot 'System32\curl.exe'

function Get-Pinned([string]$Url, [string]$Path, [string]$Sha) {
  & $Curl -fsSL --retry 5 --retry-all-errors -o $Path $Url
  if ($LASTEXITCODE) { throw "download failed: $Url" }
  $h = (Get-FileHash $Path -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($h -ne $Sha) { throw "SHA256 mismatch for $Path ($h)" }
}
function Write-Utf8([string]$Path, [string]$Text) { [IO.File]::WriteAllText($Path, $Text, [Text.UTF8Encoding]::new($false)) }
function Get-DirBytes([string]$Path) { [long](Get-ChildItem $Path -Recurse -File -Force | Measure-Object Length -Sum).Sum }
function Format-MB([long]$Bytes) { '{0:N1} MB' -f ($Bytes / 1MB) }
function Get-PackageName([string]$LockKey) { $LockKey -replace '^.*node_modules/', '' }

# ---- inputs ---------------------------------------------------------------------------------------------------------
$src = Join-Path (Split-Path $PSScriptRoot -Parent) 'components\dsh'
$DshVer = (Get-Content -Raw (Join-Path $src 'package.json') | ConvertFrom-Json).dependencies.'@deepseek-ai/dsh'
if ($DshVer -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$') { throw "components/dsh/package.json must pin an exact @deepseek-ai/dsh version, not '$DshVer'" }
if (-not $BundleVersion) { $BundleVersion = "$DshVer-dev" }
if ($BundleVersion -notmatch '^[0-9A-Za-z.-]+$' -or -not $BundleVersion.StartsWith("$DshVer-")) { throw "bundle version '$BundleVersion' must look like $DshVer-<suffix>" }
$lock = Get-Content -Raw (Join-Path $src 'package-lock.json') | ConvertFrom-Json -AsHashtable
if ($lock.packages['node_modules/@deepseek-ai/dsh'].version -ne $DshVer) { throw 'components/dsh/package-lock.json does not match package.json (regenerate it)' }
$osArch = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
if ($osArch -ne @{ x64 = 'X64'; arm64 = 'Arm64' }[$Arch]) { throw "build the $Arch bundle on a $Arch machine (this one is $osArch)" }

$work = Join-Path (Get-Location) "work-dsh-$Arch"
$stage = Join-Path $work 'bundle'; $nodeDir = Join-Path $stage 'node'; $app = Join-Path $stage 'app'; $nm = Join-Path $app 'node_modules'
if (Test-Path $work) { Remove-Item -Recurse -Force $work }
New-Item -ItemType Directory -Force $work, $stage, $app, $OutDir | Out-Null
$sw = [Diagnostics.Stopwatch]::new()

# ---- 1) Node.js (official zip, SHA256 pinned) -------------------------------------------------------------------------
Write-Host "== Node.js $NodeVer win-$Arch"
$nodeName = "node-v$NodeVer-win-$Arch"; $nodeZip = Join-Path $work "$nodeName.zip"
$nodeUrl = "https://nodejs.org/dist/v$NodeVer/$nodeName.zip"
Get-Pinned $nodeUrl $nodeZip $NodeSha[$Arch]
& $Tar -xf $nodeZip -C $work
if ($LASTEXITCODE) { throw 'unpacking the Node.js zip failed' }
Move-Item (Join-Path $work $nodeName) $nodeDir
$node = Join-Path $nodeDir 'node.exe'
$nodeInfo = & $node -p "process.version + ' ' + process.arch"
if ($nodeInfo -ne "v$NodeVer $Arch") { throw "unexpected node.exe: $nodeInfo" }

# ---- 2) npm ci with the bundled Node and its npm (no install scripts) -------------------------------------------------
Write-Host '== npm ci'
Copy-Item (Join-Path $src 'package.json'), (Join-Path $src 'package-lock.json') $app
$sw.Restart()
Push-Location $app
try {
  & $node (Join-Path $nodeDir 'node_modules\npm\bin\npm-cli.js') ci --omit=dev --ignore-scripts --no-audit --no-fund `
      --update-notifier=false --cache (Join-Path $work 'npm-cache')
  if ($LASTEXITCODE) { throw "npm ci failed ($LASTEXITCODE)" }
} finally { Pop-Location }
$npmSec = $sw.Elapsed.TotalSeconds
foreach ($p in "@img/sharp-win32-$Arch", "@koromix/koffi-win32-$Arch", "@vscode/ripgrep-win32-$Arch",
               "node-addon-require-builtin-win32-$Arch-msvc", 'node-pty', '@deepseek-ai/dsh-cua-windows') {
  if (-not (Test-Path (Join-Path $nm $p))) { throw "expected package $p was not installed" }
}

# ---- 3) trim: unused packages, npm/npx/corepack ----------------------------------------------------------------------
Write-Host '== remove unused packages'
$removed = @()
foreach ($k in @($lock.packages.Keys | Sort-Object)) {
  $name = Get-PackageName $k
  if (-not $k -or -not ($Drop | Where-Object { $name -like $_ })) { continue }
  $dir = Join-Path $app $k
  if (Test-Path $dir) {
    $removed += '`{0}` {1} ({2})' -f $name, $lock.packages[$k].version, (Format-MB (Get-DirBytes $dir))
    Remove-Item -Recurse -Force $dir
  }
}
if (-not ($removed -match 'libreoffice-kit-win32')) { throw 'no libreoffice-kit-win32 package found to remove (did the lock change?)' }
$removed | ForEach-Object { Write-Host "  removed $_" }
Get-ChildItem $nodeDir -Force | Where-Object Name -notin 'node.exe', 'LICENSE' | Remove-Item -Recurse -Force

# ---- 4) VERSION, licenses, SOURCES.md ---------------------------------------------------------------------------------
Write-Host '== VERSION, licenses, SOURCES.md'
Write-Utf8 (Join-Path $stage 'VERSION') "$BundleVersion node-$NodeVer`n"
$lic = Join-Path $stage 'licenses'
New-Item -ItemType Directory -Force $lic | Out-Null
Copy-Item (Join-Path $nodeDir 'LICENSE') (Join-Path $lic 'Node.js-LICENSE.txt')
Copy-Item (Join-Path $nm '@deepseek-ai\dsh\LICENSE') (Join-Path $lic 'DeepSeek-Harness-LICENSE.txt')
Copy-Item (Join-Path $src 'licenses\*.txt') $lic       # LGPL-3.0 / GPL-3.0 texts for libvips (sharp), not shipped by npm

$installed = @($lock.packages.Keys | Where-Object { $_ -and (Test-Path (Join-Path $app $_)) } | Sort-Object)
$noLicenseFile = 0
$sb = [Text.StringBuilder]::new()
[void]$sb.AppendLine("AfterSale DSH bundle $BundleVersion ($Arch): third-party npm packages in app\node_modules")
[void]$sb.AppendLine("$($installed.Count) packages, installed by npm ci from app\package-lock.json. Below: an inventory (name, version,")
[void]$sb.AppendLine('license declared in package.json), then every license / notice file each package ships (they also stay in place).')
[void]$sb.AppendLine(); [void]$sb.AppendLine('Inventory')
foreach ($k in $installed) { [void]$sb.AppendLine(('  {0} {1}  {2}' -f (Get-PackageName $k), $lock.packages[$k].version, $lock.packages[$k].license)) }
foreach ($k in $installed) {
  $e = $lock.packages[$k]; $dir = Join-Path $app $k
  [void]$sb.AppendLine(); [void]$sb.AppendLine('=' * 100)
  [void]$sb.AppendLine(('{0} {1} - {2}' -f (Get-PackageName $k), $e.version, $e.license))
  [void]$sb.AppendLine(('app\' + $k.Replace('/', '\')))
  $files = @(Get-ChildItem $dir -File -Force | Where-Object Name -match '^(licen[cs]e|copying|notice|copyright)([._-].*)?$' | Sort-Object Name)
  if (-not $files) { $noLicenseFile++; [void]$sb.AppendLine('(no license file in the package; see the license declared above)') }
  foreach ($f in $files) { [void]$sb.AppendLine("--- $($f.Name) ---"); [void]$sb.AppendLine([IO.File]::ReadAllText($f.FullName).TrimEnd()) }
}
Write-Utf8 (Join-Path $lic 'THIRD-PARTY-NOTICES.txt') $sb.ToString()

$sharpKey = "node_modules/@img/sharp-win32-$Arch"
$vips = (Get-Content -Raw (Join-Path $app "$sharpKey\versions.json") | ConvertFrom-Json).vips
$repoName = if ($env:GITHUB_REPOSITORY) { $env:GITHUB_REPOSITORY } else { 'mgitclau/aftersale-ai' }
$build = if ($env:GITHUB_SHA) { "commit $env:GITHUB_SHA, run $env:GITHUB_SERVER_URL/$repoName/actions/runs/$env:GITHUB_RUN_ID" } else { 'local build' }
$commit = if ($DshCommits[$DshVer]) { " (commit $($DshCommits[$DshVer]))" } else { '' }
$sources = @'
# Sources of the AfterSale DSH bundle {{BUNDLE}} ({{ARCH}})

`aftersale-dsh-{{BUNDLE}}-{{ARCH}}.zip` (GitHub release `dsh-v{{BUNDLE}}` of https://github.com/{{REPO}}) contains
DeepSeek Harness {{DSH}} with its npm dependencies and the official Node.js {{NODE}} runtime, all unmodified upstream
files. It was built by `scripts/build-dsh.ps1` of that repository ({{BUILD}}).

| In the zip | Upstream | Version | License |
|---|---|---|---|
| `node\node.exe` | Node.js, official `node-v{{NODE}}-win-{{ARCH}}.zip` (only `node.exe` and `LICENSE` kept; npm, npx and corepack removed) | {{NODE}} | MIT plus the licenses of the libraries built into it: `licenses\Node.js-LICENSE.txt` |
| `app\node_modules\@deepseek-ai\dsh` | DeepSeek Harness, npm package `@deepseek-ai/dsh` | {{DSH}} | MIT: `licenses\DeepSeek-Harness-LICENSE.txt` |
| `app\node_modules\...` | {{COUNT}} npm packages (DSH and its dependencies) installed for win32-{{ARCH}} | see `app\package-lock.json` | each package's own files in its folder, collected in `licenses\THIRD-PARTY-NOTICES.txt` |

## How it was assembled

- Node.js: {{NODEURL}} (SHA256 `{{NODESHA}}`).
- npm packages: `npm ci --omit=dev --ignore-scripts` from https://registry.npmjs.org with `app\package-lock.json`, which pins
  every package by version and sha512 integrity (`@deepseek-ai/dsh` {{DSH}}: `{{DSHINT}}`). No install scripts were run.
- Removed after the install because AfterSale does not use them: {{REMOVED}}.

## Source code

- DeepSeek Harness {{DSH}}: https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v{{DSH}}{{COMMIT}}. The Computer Use
  helper `app\node_modules\@deepseek-ai\dsh-cua-windows\native\bin\win-x64\dsh-cua-windows.exe` (x64 .NET Framework program;
  ARM64 Windows runs it emulated) is built from `packages/computer-use/cua-windows/native` in that repository.
- Node.js {{NODE}}: https://github.com/nodejs/node/tree/v{{NODE}} and https://nodejs.org/dist/v{{NODE}}/node-v{{NODE}}.tar.gz
- npm packages: each package's npm tarball (`https://registry.npmjs.org/<name>/-/<name>-<version>.tgz`) and the repository
  named in its `package.json`.
- libvips {{VIPS}} and the libraries built with it, shipped as DLLs in `app\node_modules\@img\sharp-win32-{{ARCH}}\lib`
  (sharp {{SHARP}}, `Apache-2.0 AND LGPL-3.0-or-later`; texts in `licenses\LGPL-3.0.txt` and `licenses\GPL-3.0.txt`; the version
  of every bundled library is in that package's `versions.json`): source https://github.com/libvips/libvips/tree/v{{VIPS}},
  Windows build https://github.com/libvips/build-win64-mxe, packaging https://github.com/lovell/sharp-libvips.
'@
$vals = [ordered]@{
  BUNDLE = $BundleVersion; ARCH = $Arch; DSH = $DshVer; NODE = $NodeVer; REPO = $repoName; BUILD = $build
  COUNT = $installed.Count; NODEURL = $nodeUrl; NODESHA = $NodeSha[$Arch]; COMMIT = $commit
  DSHINT = $lock.packages['node_modules/@deepseek-ai/dsh'].integrity; REMOVED = ($removed -join ', ')
  VIPS = $vips; SHARP = $lock.packages[$sharpKey].version
}
foreach ($kv in $vals.GetEnumerator()) { $sources = $sources.Replace("{{$($kv.Key)}}", [string]$kv.Value) }
Write-Utf8 (Join-Path $stage 'SOURCES.md') ($sources.TrimEnd() + "`n")

# ---- 5) zip ----------------------------------------------------------------------------------------------------------
Write-Host '== zip'
$name = "aftersale-dsh-$BundleVersion-$Arch.zip"
$zip = Join-Path (Resolve-Path $OutDir) $name
Remove-Item -Force -ErrorAction SilentlyContinue $zip, "$zip.sha256"
$sw.Restart()
& $Tar -a -c -f $zip -C $stage VERSION SOURCES.md licenses node app
if ($LASTEXITCODE) { throw 'zip failed' }
$zipSec = $sw.Elapsed.TotalSeconds
$zipBytes = (Get-Item $zip).Length
$sha = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Utf8 "$zip.sha256" "$sha  $name`n"
Write-Host "$name  $zipBytes bytes  $sha"
if ($zipBytes -gt $MaxZipMB * 1MB) { throw "zip is $(Format-MB $zipBytes), more than the expected maximum of $MaxZipMB MB" }

# ---- 6) smoke test on a fresh unzip -----------------------------------------------------------------------------------
Write-Host '== smoke test'
$t = Join-Path $work 'smoke'; $b = Join-Path $t 'bundle'
New-Item -ItemType Directory -Force $b | Out-Null
$sw.Restart()
& $Tar -xf $zip -C $b
if ($LASTEXITCODE) { throw 'unzip failed' }
$unzipSec = $sw.Elapsed.TotalSeconds
$all = @(Get-ChildItem $b -Recurse -File -Force)
$unpackedBytes = [long]($all | Measure-Object Length -Sum).Sum
$longest = $all | ForEach-Object { $_.FullName.Substring($b.Length + 1) } | Sort-Object Length -Descending | Select-Object -First 1
foreach ($f in 'VERSION', 'SOURCES.md', 'licenses\Node.js-LICENSE.txt', 'licenses\DeepSeek-Harness-LICENSE.txt',
               'licenses\THIRD-PARTY-NOTICES.txt', 'node\node.exe', 'app\package.json', 'app\package-lock.json', $Bin, $Helper) {
  if (-not (Test-Path -LiteralPath (Join-Path $b $f))) { throw "missing in the zip: $f" }
}
if ((Get-Content -Raw (Join-Path $b 'VERSION')).Trim() -ne "$BundleVersion node-$NodeVer") { throw 'VERSION content is wrong' }
if (Test-Path (Join-Path $b 'node\node_modules')) { throw 'npm/corepack must not be in the bundle' }
$h = Get-Item -LiteralPath (Join-Path $b $Helper)
$sig = Get-AuthenticodeSignature -LiteralPath $h.FullName
$signer = if ($sig.SignerCertificate) { ', ' + $sig.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) } else { '' }
$helperInfo = "``$Helper`` ($('{0:N0}' -f $h.Length) bytes, Authenticode $($sig.Status)$signer)"
Write-Host "CU helper: $(Join-Path $b $Helper) ($($h.Length) bytes, Authenticode $($sig.Status)$signer)"

$dirs = @{}
foreach ($d in 'home', 'agents', 'tmp', 'work', 'narb') { $dirs[$d] = Join-Path $t $d; New-Item -ItemType Directory -Force $dirs[$d] | Out-Null }
$outside = @((Join-Path $env:USERPROFILE '.dsh'), (Join-Path $env:USERPROFILE '.agents'),
             (Join-Path $env:LOCALAPPDATA 'node-addon-native-custom-loader')) | Where-Object { -not (Test-Path $_) }
function New-DshStart([string[]]$ArgList) {
  # Environment as the controlled program sets it (spec 3.5.0 §3.2), PATH reduced to Windows only (no runner Node/npm).
  $psi = [Diagnostics.ProcessStartInfo]::new((Join-Path $b 'node\node.exe'))
  $psi.ArgumentList.Add((Join-Path $b $Bin)); foreach ($a in $ArgList) { $psi.ArgumentList.Add($a) }
  $psi.WorkingDirectory = $dirs.work
  $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [Text.UTF8Encoding]::new($false); $psi.StandardErrorEncoding = [Text.UTF8Encoding]::new($false)
  foreach ($k in @($psi.Environment.Keys)) {
    $u = $k.ToUpperInvariant()
    if ($u -eq 'SHELL' -or $u -match '^(OTEL_|DSH_|NODE_|NPM_CONFIG_|XDG_)' -or $u -match '_(API_KEY|BASE_URL)$') { [void]$psi.Environment.Remove($k) }
  }
  $sys = $env:SystemRoot
  $psi.Environment['PATH'] = "$sys\System32;$sys;$sys\System32\Wbem;$sys\System32\WindowsPowerShell\v1.0\"
  $psi.Environment['DSH_HOME'] = $dirs.home; $psi.Environment['DSH_AGENTS_HOME'] = $dirs.agents
  $psi.Environment['TEMP'] = $dirs.tmp; $psi.Environment['TMP'] = $dirs.tmp; $psi.Environment['NARB_NATIVE_CACHE_DIR'] = $dirs.narb
  $psi.Environment['DSH_TELEMETRY_DISABLED'] = '1'; $psi.Environment['DSH_TELEMETRY_MODE'] = 'DISABLED'
  $p = [Diagnostics.Process]::Start($psi)
  $p.StandardInput.Close()
  $p
}
function Write-Stderr([string]$Label, $Task) {
  $text = if ($Task.Wait(5000)) { $Task.Result } else { '' }
  if ($text) { Write-Host "  stderr ($Label):"; $text -split "`r?`n" | Where-Object { $_ } | ForEach-Object { Write-Host "    $_" } }
}

# 6a) --version
$p = New-DshStart @('--version')
$errT = $p.StandardError.ReadToEndAsync(); $outT = $p.StandardOutput.ReadToEndAsync()
if (-not $p.WaitForExit(60000)) { $p.Kill($true); throw '--version did not exit within 60 s' }
$dshOut = $outT.Result.Trim()
Write-Host "dsh --version: $dshOut"
Write-Stderr '--version' $errT
if ($p.ExitCode -ne 0 -or $dshOut -notmatch [regex]::Escape($DshVer)) { throw "--version failed (exit $($p.ExitCode)): $dshOut" }

# 6b) web: wait for the ready line, check the UI is served (token -> 303 + cookie, / -> 200), kill the process tree.
#     Run twice with the same DSH_HOME: first start after unzip, then a restart (= the next connection).
function Test-DshWeb([string]$Label) {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $p = New-DshStart @('web', '--no-open', '--host', '127.0.0.1', '--port', '0')
  $errT = $p.StandardError.ReadToEndAsync(); $restT = $null
  try {
    $url = $null; $token = $null; $readT = $p.StandardOutput.ReadLineAsync()
    while ($clock.Elapsed.TotalSeconds -lt $ReadySec) {
      if (-not $readT.Wait(250)) { continue }
      $line = $readT.Result
      if ($null -eq $line) { break }                     # stdout closed: DSH exited
      if ($line -match '^dsh web: (http://127\.0\.0\.1:\d+/)\?token=([A-Za-z0-9_-]+)\s*$') { $url = $Matches[1]; $token = $Matches[2]; break }
      Write-Host "  stdout: $($line -replace 'token=[^&\s]+', 'token=***')"
      $readT = $p.StandardOutput.ReadLineAsync()
    }
    $ms = $clock.ElapsedMilliseconds
    if ($url) { $restT = $p.StandardOutput.ReadToEndAsync() }    # keep draining stdout
    if (-not $url) { throw "${Label}: no 'dsh web: http://127.0.0.1:<port>/?token=' line within $ReadySec s (exited: $($p.HasExited))" }
    Write-Host "${Label}: ready at $url in $ms ms"
    $jar = Join-Path $t "cookies-$Label.txt"
    $c1 = & $Curl -s -o NUL -w '%{http_code}' --max-time 30 -c $jar "${url}?token=$token"
    $c2 = & $Curl -s -o NUL -w '%{http_code}' --max-time 30 -b $jar $url
    Write-Host "${Label}: GET /?token= -> $c1, GET / with the cookie -> $c2"
    if ($c1 -ne '303' -or $c2 -ne '200') { throw "${Label}: web UI check failed ($c1, $c2)" }
    $ms
  } finally {
    if (-not $p.HasExited) { $p.Kill($true) }
    if (-not $p.WaitForExit(15000)) { Write-Warning "${Label}: DSH did not exit after the kill" }
    if ($restT -and $restT.Wait(5000) -and $restT.Result.Trim()) { Write-Host "  more stdout ($Label): $($restT.Result.Trim() -replace 'token=[^&\s]+', 'token=***')" }
    Write-Stderr $Label $errT
  }
}
$firstMs = Test-DshWeb 'first-start'
$secondMs = Test-DshWeb 'restart'
Start-Sleep -Seconds 2
$left = @(Get-Process | Where-Object { try { $_.Path -and $_.Path.StartsWith($b, [StringComparison]::OrdinalIgnoreCase) } catch { $false } })
if ($left) { Write-Warning "processes left after the kill: $(($left | ForEach-Object { "$($_.Id) $($_.Path)" }) -join '; ')"; $left | Stop-Process -Force }
$wroteOutside = @($outside | Where-Object { Test-Path $_ })
if ($wroteOutside) { Write-Warning "DSH wrote outside its directories: $($wroteOutside -join ', ')" }

# ---- 7) summary ------------------------------------------------------------------------------------------------------
$rows = [ordered]@{
  'Zip'                          = "``$name`` $(Format-MB $zipBytes) ($('{0:N0}' -f $zipBytes) bytes)"
  'SHA256'                       = "``$sha``"
  'Files (unzipped)'             = "$('{0:N0}' -f $all.Count) files, $(Format-MB $unpackedBytes)"
  'Longest path in the zip'      = "$($longest.Length) chars (``$longest``)"
  'Unzip (`tar.exe -xf`)'        = '{0:N1} s' -f $unzipSec
  'Smoke: first start'           = "$('{0:N1}' -f ($firstMs / 1000)) s to the ``dsh web:`` line"
  'Smoke: restart'               = "$('{0:N1}' -f ($secondMs / 1000)) s"
  '`--version`'                  = "``$dshOut``"
  'CU helper'                    = $helperInfo
  'npm packages'                 = "$($installed.Count) installed (npm ci $('{0:N0}' -f $npmSec) s); $noLicenseFile without a license file"
  'Removed'                      = ($removed -join ', ')
  'Node.js'                      = "$nodeInfo (node.exe + LICENSE only)"
  'Zip build time'               = '{0:N0} s' -f $zipSec
  'Wrote outside its dirs'       = $(if ($wroteOutside) { $wroteOutside -join ', ' } else { 'nothing' })
}
$md = "### DSH bundle $BundleVersion ($Arch)`n`n| | |`n|---|---|`n" +
      (($rows.GetEnumerator() | ForEach-Object { "| $($_.Key) | $($_.Value) |" }) -join "`n") + "`n"
Write-Host $md
if ($Summary) { Add-Content -Encoding utf8 -Path $Summary -Value $md }
