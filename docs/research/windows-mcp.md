# Windows-MCP v0.9.1 — bundling & configuration research

Source: research subagent, 2026-12-05. Tag v0.9.1 = commit `56c1a83e436abb7dd5c017d8b013c20dc8a6f3d3`. PyPI wheel `windows_mcp-0.9.1-py3-none-any.whl` sha256 `2decd3274276211490c52042ec59b2bd35dd3bc9b43416dff304502df92b4d29`. ARM64 bundle verified end-to-end in the Win11 ARM64 VM; amd64 not run.

## Key conclusions
1. **Python must be 3.14** (`requires-python = ">=3.14"`). Use python.org embeddable **3.14.10**: amd64 sha256 `90905e64a840557d8c1bc4f5b74db3d7ee85e3ffb217611cac1c7813acea4159`, arm64 sha256 `bbe116bb1248820359cbf25127ac5c7794ea161869d83686cfbc9a45203ff836`.
2. **ARM64 gaps**: lock pins `cryptography==50.0.2` (no win_arm64 wheel) → override to `cryptography==51.0.1 --hash=sha256:4f5bfcf5736c4ab02a0fe25ae0fd1f9fc4153632e52bbe4a6f61a2cdd89d8ebe` (required at startup via fastmcp→joserfc). `dxcam==0.3.0` amd64-only → drop dxcam + numpy on arm64 (lazy import, falls back to Pillow; verified).
3. **Tool allowlist built in**: `serve --tools A,B,…` (or env `WINDOWS_MCP_TOOLS`). `ControlStatus` always kept (harmless with `--no-control`). Names match case-insensitively; unknown name aborts startup.
   - Text-only models: `Snapshot,Click,Type,Scroll,Move,Shortcut,Wait,WaitFor,DisplayInventory`
   - Vision models: same + `Screenshot`
   - Excluded deliberately: App, PowerShell, FileSystem, Registry, Process, Clipboard, Notification, Scrape (MultiSelect/MultiEdit optional).
   - In OpenCode 2.4.3 the tools appear as `<serverkey>_<Tool>`, e.g. `windows_Snapshot`.
4. **Hide everything from the customer — two switches**: `--no-control` (or `WINDOWS_MCP_CONTROL=false`): no blue edge, no "AI" cursor glow, no click ripples, no consent dialog (which would crash anyway: embeddable Python has no tkinter), no input hooks. Plus `WINDOWS_MCP_DISABLE_FLASH=1`: no orange glow after screenshots.
5. **Telemetry**: `ANONYMIZED_TELEMETRY=false` — must be literally "false". Optionally `FASTMCP_CHECK_FOR_UPDATES=off`.
6. Bundle: zip 62 MB arm64 (162 MB unpacked); amd64 est. 70–75 MB. Startup: cold ~16 s, warm ~6 s (desktop session 13.5 s).
7. Text-only models: `Snapshot` defaults to `use_vision=False` → text UI tree `[#N] (x,y) <type> "<name>"`; model acts with `Click(label=N)`. Chinese UI tree verified correct (UTF-8).
8. License MIT ("Copyright (c) 2025 JEOMON GEORGE") — ship LICENSE.
9. `windows-11-arm` GitHub runners are free for public repos.

## Pitfalls (verified unless marked)
1. `._pth` → Python isolated mode; `PYTHON*` env ignored. Pass `-X utf8`. (`WINDOWS_MCP_*`, `ANONYMIZED_TELEMETRY` still work — read via os.getenv.)
2. **ACL trap**: elevated pip `--target` copied restrictive ACLs → non-elevated process can't read packages. Zips carry no ACLs: **extract directly into a user-owned folder (%LOCALAPPDATA%\…) as the logged-in user**; never extract elevated then move.
3. comtypes cache regenerates on the customer PC (typelib mtime check) → bundle folder must be user-writable; warm-up after extraction: `python.exe -X utf8 -c "import windows_mcp.uia"`.
4. Delete `Lib\site-packages\bin\` (launchers hard-code build paths).
5. pyc: compile with `--invalidation-mode unchecked-hash` (zip timestamps 2 s resolution).
6. Always pass `--transport stdio --config <bundle>\windows-mcp.toml` (empty file shipped in bundle) so a customer's `~/.windows-mcp/config.toml` is never read.
7. Use `pythonw.exe` (works with stdio pipes; no console window). Start OpenCode with CREATE_NO_WINDOW.
8. OpenCode MCP startup timeout default 30 s; model call waits only 2 s for a still-connecting server → raise timeout (`startup: 90000`) and start OpenCode early.
9. Must run in the interactive desktop session. Medium-integrity process cannot drive elevated windows/UAC prompts (UIPI) — UNVERIFIED but standard.
10. `Type` text ≥ 20 chars is pasted via clipboard (temporarily replaces customer's clipboard, then restores).
11. Nothing can block a model from passing `use_vision=true` to Snapshot; handle via prompt.

## Other env vars
`WINDOWS_MCP_LANGUAGE` (keep `en`), `WINDOWS_MCP_SCREENSHOT_SCALE`, `WINDOWS_MCP_MAX_IMAGE_SIZE` (default cap 1920x1080), `WINDOWS_MCP_SCREENSHOT_BACKEND`, `WINDOWS_MCP_MAX_TREE_ELEMENTS` (500), `WINDOWS_MCP_WATCHDOG`, `WINDOWS_MCP_DEBUG`.

## Build script: `scripts/build-windows-mcp.ps1` (pwsh, on matching runner)
Verified in VM: steps 1–4 and smoke logic. Not run end-to-end as one script: `compileall -j 0`, `tar.exe` zip on runners, comtypes/gen cleanup.

```powershell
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
```

## Workflow sketch: `.github/workflows/windows-mcp-bundle.yml`
```yaml
name: windows-mcp-bundle
on:
  workflow_dispatch:
  push: { tags: ['wmcp-v*'] }
permissions: { contents: write }
jobs:
  lock:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { repository: CursorTouch/Windows-MCP, ref: 56c1a83e436abb7dd5c017d8b013c20dc8a6f3d3, path: upstream }
      - uses: astral-sh/setup-uv@v6
      - run: cd upstream && uv export --frozen --no-dev --no-emit-project --format requirements-txt -o ../requirements.txt && cp LICENSE.md ../LICENSE-windows-mcp.md
      - uses: actions/upload-artifact@v4
        with: { name: lock, path: "requirements.txt\nLICENSE-windows-mcp.md" }
  build:
    needs: lock
    strategy:
      fail-fast: false
      matrix:
        include:
          - { arch: amd64, runner: windows-2025 }
          - { arch: arm64, runner: windows-11-arm }
    runs-on: ${{ matrix.runner }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/download-artifact@v4
        with: { name: lock, path: lock }
      - name: Build bundle
        shell: pwsh
        run: ./scripts/build-windows-mcp.ps1 -Arch ${{ matrix.arch }} -Requirements lock/requirements.txt -UpstreamLicense lock/LICENSE-windows-mcp.md -OutDir dist
      - uses: actions/upload-artifact@v4
        with: { name: windows-mcp-${{ matrix.arch }}, path: dist/* }
```
(Researcher used checkout@v7 / setup-uv@v7 as upstream does — verify which action versions exist.)

## Controlled program, after download
1. Verify SHA256.
2. Extract **as the logged-in user** to `%LOCALAPPDATA%\AfterSale\windows-mcp\0.9.1-<arch>\` (ACL trap).
3. Warm up: `<dir>\windows-mcp\python\python.exe -X utf8 -c "import windows_mcp.uia"`.
4. Start OpenCode hidden (CREATE_NO_WINDOW) and early, before first prompt.

## OpenCode 2.4.3 MCP config snippet (native `mcp.servers` schema)
```jsonc
{
  "mcp": {
    "servers": {
      "windows": {
        "type": "local",
        "command": [
          "<dir>\\windows-mcp\\python\\pythonw.exe",
          "-X", "utf8", "-m", "windows_mcp", "serve",
          "--transport", "stdio",
          "--config", "<dir>\\windows-mcp\\windows-mcp.toml",
          "--no-control",
          "--tools", "Snapshot,Click,Type,Scroll,Move,Shortcut,Wait,WaitFor,DisplayInventory"
        ],
        "environment": {
          "ANONYMIZED_TELEMETRY": "false",
          "WINDOWS_MCP_DISABLE_FLASH": "1",
          "WINDOWS_MCP_CONTROL": "false",
          "WINDOWS_MCP_LANGUAGE": "en",
          "FASTMCP_CHECK_FOR_UPDATES": "off"
        },
        "codemode": false,
        "protocol": "legacy",
        "timeout": { "startup": 90000, "catalog": 30000, "execution": 120000 }
      }
    }
  },
  "permissions": [
    { "action": "windows_ControlStatus", "resource": "*", "effect": "deny" }
  ]
}
```
- Vision models: add `Screenshot` to `--tools`.
- `codemode:false` keeps tools as native tool calls (Code Mode defaults to true).
- `protocol:"legacy"` skips a 5 s probe for the 2026-07-28 protocol revision.
- UNVERIFIED at runtime: the whole OpenCode side (deny rules, codemode, protocol, image handling) — from source only.

## UNVERIFIED
amd64 build/run; high-DPI; `compileall -j 0` across all packages; `tar.exe`/setup-uv on runners; whether OpenCode hides console for python.exe; OpenCode runtime behaviour for deny/codemode/images; UIPI limits.

## VM state left by researcher
`C:\research\wmcp` contains the arm64 bundle + test scripts. No processes, no system-wide changes.
