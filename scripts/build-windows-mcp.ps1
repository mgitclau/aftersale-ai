<# Builds a relocatable Windows-MCP 0.9.1 bundle: python.org embeddable CPython 3.14.10 + hash-pinned wheels.
   -Requirements: output of `uv export --frozen --no-dev --no-emit-project --format requirements-txt`
   run in CursorTouch/Windows-MCP at commit 56c1a83e (done in the 'lock' job). #>
param(
  [Parameter(Mandatory)][ValidateSet('amd64','arm64')][string]$Arch,
  [Parameter(Mandatory)][string]$Requirements,
  [Parameter(Mandatory)][string]$UpstreamLicense,
  [string]$OutDir = 'dist'
)
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'

$PyVer = '3.14.10'
$PyEmbedSha = @{ amd64 = '90905e64a840557d8c1bc4f5b74db3d7ee85e3ffb217611cac1c7813acea4159'
                 arm64 = 'bbe116bb1248820359cbf25127ac5c7794ea161869d83686cfbc9a45203ff836' }
$PipUrl = 'https://files.pythonhosted.org/packages/py3/p/pip/pip-26.3-py3-none-any.whl'
$PipSha = 'f3b60b20ffaadd4415ed7957212a38ac63fa4c5fa375bd0f4a797777940fad13'
$WmcpVer = '0.9.1'
$WmcpWhlSha = '2decd3274276211490c52042ec59b2bd35dd3bc9b43416dff304502df92b4d29'
$ArmDrop = @('cryptography','dxcam','numpy')   # no win_arm64 wheels in the lock (dxcam optional; numpy only for dxcam)
$ArmAdd  = @('cryptography==51.0.1 --hash=sha256:4f5bfcf5736c4ab02a0fe25ae0fd1f9fc4153632e52bbe4a6f61a2cdd89d8ebe')
$SmokeTools = 'Snapshot,Screenshot,Click,Type,Scroll,Move,Shortcut,Wait,WaitFor,DisplayInventory'

function Get-Pinned([string]$Url, [string]$Path, [string]$Sha) {
  curl.exe -fsSL --retry 5 --retry-all-errors -o $Path $Url
  if ($LASTEXITCODE) { throw "download failed: $Url" }
  $h = (Get-FileHash $Path -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($h -ne $Sha) { throw "SHA256 mismatch for $Path ($h)" }
}
function Remove-Requirement([string[]]$Lines, [string[]]$Names) {
  $keep = $true
  foreach ($l in $Lines) {            # entries start at column 0; '--hash' continuation lines are indented
    if ($l -match '^([A-Za-z0-9][A-Za-z0-9._-]*)') { $keep = $Names -notcontains $Matches[1].ToLowerInvariant() }
    if ($keep) { $l }
  }
}

$work = Join-Path (Get-Location) "work-$Arch"; $bundle = Join-Path $work 'windows-mcp'
$pyDir = Join-Path $bundle 'python'; $site = Join-Path $pyDir 'Lib\site-packages'
if (Test-Path $work) { Remove-Item -Recurse -Force $work }
New-Item -ItemType Directory -Force $work, $bundle, $OutDir | Out-Null

# 1) embeddable CPython + ._pth (enables site-packages and .pth processing; implies isolated mode)
$embed = Join-Path $work "python-$PyVer-embed-$Arch.zip"
Get-Pinned "https://www.python.org/ftp/python/$PyVer/python-$PyVer-embed-$Arch.zip" $embed $PyEmbedSha[$Arch]
Expand-Archive $embed -DestinationPath $pyDir
Set-Content -Encoding Ascii (Join-Path $pyDir 'python314._pth') -Value 'python314.zip','.','Lib\site-packages','import site'
New-Item -ItemType Directory -Force $site | Out-Null
$py = Join-Path $pyDir 'python.exe'

# 2) pip run from its wheel (not shipped)
$pipWhl = Join-Path $work 'pip-26.3-py3-none-any.whl'
Get-Pinned $PipUrl $pipWhl $PipSha

# 3) per-arch requirements
$lines = Get-Content $Requirements
if ($Arch -eq 'arm64') { $lines = @(Remove-Requirement $lines $ArmDrop) + $ArmAdd }
$lines += "windows-mcp==$WmcpVer --hash=sha256:$WmcpWhlSha"
$req = Join-Path $work 'requirements.txt'; Set-Content -Encoding Ascii $req $lines

# 4) install: wheels only, hash-checked, no dependency resolution
& $py "$pipWhl\pip" install --disable-pip-version-check --no-cache-dir --no-deps --require-hashes `
    --only-binary=:all: --no-compile --target $site -r $req
if ($LASTEXITCODE) { throw 'pip install failed' }

# 5) trim, bytecode, extras
Remove-Item -Recurse -Force (Join-Path $site 'bin') -ErrorAction SilentlyContinue   # launchers hard-code build paths
& $py -m compileall -q -j 0 --invalidation-mode unchecked-hash $site
if ($LASTEXITCODE) { Write-Warning 'compileall reported errors (non-fatal)' }
Set-Content -Encoding Ascii (Join-Path $bundle 'windows-mcp.toml') -Value '# intentionally empty: isolates from ~/.windows-mcp/config.toml'
Copy-Item $UpstreamLicense (Join-Path $bundle 'LICENSE-windows-mcp.md')
Copy-Item $req (Join-Path $bundle 'requirements.lock.txt')

# 6) smoke test: MCP initialize + tools/list over stdio (works without an interactive desktop when --no-control)
$smoke = Join-Path $work 'smoke.py'
Set-Content -Encoding UTF8 $smoke -Value @'
import json, subprocess, sys
tools, cfg = sys.argv[1], sys.argv[2]
p = subprocess.Popen([sys.executable, "-X", "utf8", "-m", "windows_mcp", "serve", "--transport", "stdio",
                      "--config", cfg, "--no-control", "--tools", tools], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
def rpc(obj, want=None):
    p.stdin.write((json.dumps(obj) + "\n").encode()); p.stdin.flush()
    while want is not None:
        msg = json.loads(p.stdout.readline())
        if msg.get("id") == want:
            return msg
rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18",
     "capabilities": {}, "clientInfo": {"name": "ci", "version": "0"}}}, 1)
rpc({"jsonrpc": "2.0", "method": "notifications/initialized"})
names = sorted(t["name"] for t in rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, 2)["result"]["tools"])
p.stdin.close(); p.wait(30)
print(names)
sys.exit(0 if names == sorted(tools.split(",") + ["ControlStatus"]) else 1)
'@
$env:ANONYMIZED_TELEMETRY = 'false'; $env:WINDOWS_MCP_DISABLE_FLASH = '1'
& $py -X utf8 $smoke $SmokeTools (Join-Path $bundle 'windows-mcp.toml')
if ($LASTEXITCODE) { throw 'smoke test failed' }
Get-ChildItem $site -Recurse -Directory -Filter gen | Where-Object { $_.Parent.Name -eq 'comtypes' } |
  Get-ChildItem -Exclude '__init__.py' | Remove-Item -Recurse -Force   # cache is machine-specific; regenerated on target

# 7) package
$name = "windows-mcp-$WmcpVer-py$PyVer-win-$Arch.zip"
$zip = Join-Path (Resolve-Path $OutDir) $name
tar.exe -a -c -f $zip -C $work windows-mcp
if ($LASTEXITCODE) { throw 'zip failed' }
$sha = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLowerInvariant()
Set-Content -Encoding Ascii "$zip.sha256" "$sha  $name"
Write-Host "$name  $sha"
