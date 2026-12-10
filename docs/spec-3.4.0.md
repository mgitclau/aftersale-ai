# AfterSale 3.4.0 — engineering spec (shared by controller, controlled and stress-tools work)

Both ends become **3.4.0**. Product decisions are final (M, 2026-12-10); don't reopen them. UI text is Traditional Chinese (zh-Hant). Only Windows 10/11 x64 is the real target; all testing happens in the Win11 **ARM64** VM, so everything must also work on arm64 (x64 tools under emulation are fine).

References (read what applies to you):
- UI reference: Demo v7 `/Users/m/Desktop/AfterSale/v3.4/Windows售后AI控制中心_远程连接_v7.html` (functions `modelBoxHTML`, `fetchModels`, `hwStrip`, `hwCardInner`, `sendHw`, `stressPlan`, template `t15`). The real app should look and behave like it, minus the demo fakes.
- Research: `docs/research/model-providers.md` (§0, §7, §8 JSON), `docs/research/stress-hwinfo.md` (all), prototype scripts `docs/research/stress-prototype/stress-run.ps1`, `stress-cleanup.ps1`, plus `docs/research/opencode.md` and `docs/contract.md`.
- Firewall requirement: `/Users/m/Desktop/AfterSale/V3.3.2-需求.md` (originally planned as 3.3.2, now part of 3.4.0).

Git: work happens in `/Users/m/Desktop/AfterSale/V3.4.0` on branch `dev-3.4.0`. Do not commit or push unless your brief says so. Never put any API key or the HWiNFO license key in the repo (it is public).

---

## 1. Firewall auto-unblock (controlled only)
Implement `V3.3.2-需求.md` as written. When running as administrator (including the elevated hand-over), before starting the engine: delete every **inbound block** rule whose program path equals our engine exe (any name, any profile; compare paths case-insensitively after env-var expansion), then add our allow rule; log how many rules were deleted. Never touch other programs' rules. If it is still blocked while elevated → 權限檢查 shows 已封鎖 with "可能是公司 IT 統一設定的防火牆，請聯絡 IT". When not admin, 已封鎖 gets the 以管理員身分重新啟動 button and the text 以管理員身分重新啟動後會自動解除。 Exit behaviour unchanged.

## 2. Model provider presets
### 2.1 Controller
- Ship `controller/src/shared/providers.json` built from research §8.2. Rewrite every user-facing name in zh-Hant and region names as `國際站` / `中國大陸站` (DeepSeek: `全球`). Remove the Taiwan wording ("台湾用这个"). Default region = international. Drop `price`.
- 系統設定 → Agent 與模型, as in Demo v7: provider buttons (DeepSeek / Kimi / MiniMax / GLM / 自訂), 地區 (when >1), API 金鑰 (one key **per provider**, encrypted like today's key via safeStorage), 模型 dropdown + 「取得模型清單」, facts line (能看圖 / 只讀文字, 上下文, 最大輸出, 格式, base URL). 自訂 keeps manual fields (format, baseUrl, model, vision) plus optional 上下文長度.
- 「取得模型清單」 runs in the main process: `GET <listModels.url>` with `Authorization: Bearer <key>`, 10 s timeout. Parsers: `deepseek` (data[].id, context_window, max_output_tokens, input_modalities), `kimi` (data[].id, context_length, supports_image_in), `ids` (data[].id only). Apply `modelFilter`/`hideIds`; merge with built-in models (built-in values win for known ids; unknown ids → vision false, context/maxOutput null). `listModels: null` → show the built-in list with the Demo's note. 401/403 → `廠商拒絕了這個金鑰。請確認金鑰正確，並且和地區相符（國際站和中國大陸站的金鑰不通用）。` Other errors → short zh-Hant message, keep the built-in list. Cache the fetched list per provider+region in settings.
- Migration from 3.3.1 settings (`format, baseUrl, model, vision` + one key): if baseUrl matches a preset region base URL (normalise trailing `/` and `/v1`) → that provider/region, model kept if known else default; otherwise → 自訂 with the old values. The old key becomes that provider's key.
- `测试连线` uses the resolved config (same as today's `testModel`).
- **No context cap** (M's decision): send the model's real context/maxOutput.

### 2.2 AgentConfig change (contract §3) — backward compatible
```ts
model: { format, baseUrl, apiKey, model, vision,
         context?: number | null,        // tokens → OpenCode limit.context
         maxOutput?: number | null,      // tokens → OpenCode limit.output
         reasoningField?: string | null  // e.g. "reasoning_content" → provider compatibility
       }
tools?: { hwinfoDir?: string | null }    // see §3; unexpanded, e.g. "%LOCALAPPDATA%\\AfterSale\\tools\\HWiNFO"
```
Controlled (`core/src/agentcfg.rs`): write `limit` only when context/maxOutput are given; write the provider-level `compatibility: { reasoningField }` only when given. **Verify the exact OpenCode 2.4.3 V2 key names in the OpenCode source** (sparse clone at `/private/tmp/claude-501/-Users-m-Desktop-AfterSale/5e57a90b-d622-4aa3-b163-1c9099e39df9/scratchpad/oc`, or clone tag v2.4.3 of anomalyco/opencode) before relying on research §7.1. Add unit tests.

## 3. Send HWiNFO
### 3.1 Controller
- 系統設定 card 「硬體檢測工具（HWiNFO）」 as Demo v7: pick the official portable **zip** (e.g. `hwi_860.zip`; must contain `HWiNFO64.exe` and/or `HWiNFO_ARM64.exe` — check the zip's central directory when picked) and the **key file** (any name, ≤ 64 KB). Copy both into `<userData>/hwinfo/`, store name/size/SHA256/date. 位置 default `%LOCALAPPDATA%\AfterSale\tools\HWiNFO` (validate like the Demo). 斷開時刪除 default on.
- 工作臺 → 電腦狀態: the HWiNFO strip under the CPU/GPU tiles with the Demo's states: 未設定 (→ 前往設定), 未傳送 (→ ⇪ 傳送 HWiNFO), 傳送中 n% + MB + progress bar + 取消, 核對 SHA256…, 已就緒 (path shown), 需管理員權限 (ready but `admin=false`), offline 斷開時已刪除 / 留在客戶電腦. Truth comes from the controlled side's `Status.tools.hwinfo`; while uploading the controller shows its own byte progress.
- Upload through the tunnel (port P), streamed, with progress and abort (取消 or tab disconnect).
### 3.2 API (new, contract §3)
`PUT /__as/v1/tools/hwinfo` (Bearer auth like the rest; body limit **64 MB**, streamed to a temp file — the 8 MB JSON limit stays for other routes).
Headers: `X-AS-Dest` (percent-encoded UTF-8 path, may contain `%VAR%`), `X-AS-Cleanup: 1|0`, `X-AS-Zip-Sha256`, `X-AS-Key` (base64 of the key file), `X-AS-Key-Sha256`. **Never log the key header or key contents.**
Controlled: expand env vars of its own user; dest must be an absolute local path (drive letter, no UNC, no `..`), not a drive root or under `%WINDIR%`/`Program Files`; verify both SHA256; open the zip, extract only the exe for its arch (`x64` → `HWiNFO64.exe`, `arm64` → `HWiNFO_ARM64.exe`); write the key as `HWiNFO64_KEY.txt` and this `HWiNFO64.INI` next to the exe:
```
[Settings]
SensorsOnly=1
OpenSystemSummary=0
ShowWelcomeAndProgress=0
AutoUpdate=0
AutoUpdateBetaDisable=1
MinimalizeSensors=1
Lang=English
```
(never `MinimalizeSensorsClose=1`). Replace an existing install atomically (temp dir → rename). Response `200 {"ok":true,"version":"8.60-6120","exe":"<full path>","dir":"<full path>"}`; errors `400 bad_dest | bad_key`, `409 no_session`, `413 body_too_large`, `422 hash_mismatch | bad_zip | no_exe_for_arch`. A client abort deletes partial files.
### 3.3 Status (contract §3 Types)
```ts
tools: {
  hwinfo: { state: "none" | "receiving" | "ready" | "error", version: string | null, dir: string | null,
            exe: string | null, at: string | null, error: string | null, cleanup: boolean },
  stress: { state: "none" | "downloading" | "ready" | "error", version: string | null, dir: string | null,
            progress: number | null, error: string | null }
}
```
### 3.4 Cleanup (controlled)
On every session end (staff close, timeout, customer 斷開) and at program start/exit for leftovers recorded in state: run stress cleanup (§4.4); if hwinfo `cleanup` is true: stop HWiNFO processes started from that dir, and when admin remove the driver service (`HWiNFO_*` kernel services whose image is under `%TEMP%` or the HWiNFO dir: `sc stop` + `sc delete`) and `%TEMP%\HWiNFO*.sys`; then delete the dir (key included). Not admin and HWiNFO still running elevated → log it, delete what can be deleted, retry at next start. Record the installed dir in the state file so a crash cannot leave the key behind unnoticed.

## 4. Stress tests
### 4.1 Tools bundle (stress-tools work)
GitHub release `stress-v1` in `mgitclau/aftersale-ai`: `aftersale-stress-1-x64.zip` and `aftersale-stress-1-arm64.zip`, built by a new workflow `.github/workflows/stress-tools.yml` (tag `stress-v*`; PR paths `tools/stress/**` and the workflow). Upstream binaries pinned with SHA256 from research §1: 7-Zip `7zr.exe` 26.06 (arm64 native where available), MemoryChecker 1.2.3, memtest_vulkan 0.5.0, fio 3.43 (exe extracted from the official installer), smartctl 7.5 (extracted from the installer). Include each license and a `SOURCES.md` with upstream + source links (GPL). Layout inside the zip:
```
stress-run.ps1  stress-cleanup.ps1  VERSION  SOURCES.md  licenses/…
bin/7zr.exe  bin/MemoryChecker…  bin/memtest_vulkan.exe  bin/fio.exe  bin/smartctl.exe (+ needed DLLs)
```
### 4.2 Script interface (fixed — the agent rules and the controlled program rely on it)
`powershell.exe -NoProfile -ExecutionPolicy Bypass -File <dir>\stress-run.ps1 -Seconds <n> -Tests <cpu,ram,gpu,ssd> [-HwinfoDir <dir>] [-RamPercent 50] [-SsdFileMB 4096] [-SsdRateMBps 200] [-MaxCpuTempC 95] [-WorkRoot "$env:TEMP\AfterSaleStress"]`
- Tool paths resolve relative to the script dir. `-HwinfoDir` optional: when given and the process is elevated, HWiNFO logs via `Start-Process` with `-l -poll_rate=2000 -log_format=1 -max_time=<Seconds+30>`; when not elevated or missing → run without sensors and say so in the result (never trigger UAC).
- While running: `<WorkRoot>\progress.json` (elapsed, per-test state, latest temps). Early stop: create `<WorkRoot>\STOP` (≤ 2 s). Temperature guard: CPU temp ≥ MaxCpuTempC on 2 consecutive samples → abort all tests.
- End: one JSON object on stdout (also `<WorkRoot>\result.json`): per test `PASS | FAIL | INCOMPLETE | SKIPPED` + error counts/details, duration, abort reason, temp/clock/power/throttle stats, WHEA delta, SMART before/after, `sensors: true|false`. Exit code 0 always when the script itself worked (so OpenCode does not kill the tree), 2 on script failure.
- SSD: file size `min(SsdFileMB, (free−2 GB)/2)`, rate-limited, verified, deleted at the end. GPU: memtest_vulkan; no Vulkan device → `SKIPPED` with reason ("未實測" in the agent's summary).
- `stress-cleanup.ps1 [-WorkRoot …] [-HwinfoDir …]`: kill tools started from the bundle dir, delete WorkRoot contents (fio files, verify state), remove HWiNFO driver when elevated. Idempotent, quiet, exit 0.
### 4.3 Manifest + download (controlled)
`components/manifest.json` gets `"stressTools": { "version": "1", "x64": {url, sha256, size}, "arm64": {…} }` (values from the stress-tools release; use placeholders until then). Download + verify + unpack to `%LOCALAPPDATA%\AfterSale\components\stress\<version>-<arch>` together with the other components after `session/open`; failure never blocks the agent. Report in `Status.tools.stress`.
### 4.4 Cleanup
On session end and program start: run `stress-cleanup.ps1` (hidden, ≤ 20 s) with the WorkRoot used by the agent's environment and the HWiNFO dir.
### 4.5 Controller
- Template `t15` 「壓力測試」 (category 診斷, starred) — text from Demo v7. Existing users: append t15 once if missing and under the 20-template limit (remember the migration so a user who deletes it doesn't get it back).
- Danger list: built-in rule `*stress-run.ps1*` → 詢問客服 (category 壓力測試, effect text: 客戶電腦會變慢、風扇變大聲，SSD 測試會寫入大量資料).

## 5. Agent rules (AGENTS.md system part, controlled `agents_md`) — prompt work
Keep every existing verified rule (UTF-8 prefix, PowerShell 5.1, admin/non-admin, text-only model + Snapshot, denied commands, no reboot, no secrets). Restructure into short sections and add:
- **工作方法**: read-only first; gather evidence before conclusions; each conclusion tagged 已證實／較可能／待驗證 with the command that proves it; prefer built-in Windows tools; one change at a time and re-test; tell the staff before anything that slows or disturbs the customer.
- **HWiNFO** (always present; path from `tools.hwinfoDir`, expanded): if `HWiNFO64.exe` / `HWiNFO_ARM64.exe` is not there → ask the staff to press 「傳送 HWiNFO」. Start only with `Start-Process` (never `& exe`), only when elevated; always `-max_time`; CSV is UTF-8 with BOM, header `Device|Sensor [unit]`; it cannot be stopped early without admin; never edit the INI.
- **壓力測試**: only through `stress-run.ps1` at the installed path (give the exact command line; run it as one background shell command with timeout = (Seconds+300)×1000 ms; do not poll in a loop — the tool notifies on completion; read `progress.json` once if the staff asks; stop early by creating the STOP file). Before starting: check admin + HWiNFO ready + free space + AC power (battery → warn), tell the staff duration and impact, and wait for confirmation (the danger list also asks). Afterwards: per-test PASS/FAIL, max temps, throttling, WHEA, SMART, then a conclusion; GPU results are 未實測 in our lab.
- Keep the file short enough to read: target ≤ 120 lines including the existing rules. Add unit tests for the new sections.
- Do **not** replace OpenCode's base system prompt in 3.4.0 (no model key to evaluate it).

## 6. Templates (controller `shared/templates.js`)
Add t15 (§4.5). Fix t10/t11 for text-only models: 「必須點畫面時，先截圖或讀取介面文字確認位置再點擊」 / 「截取目前的螢幕畫面或讀取介面文字…」.

## 7. Docs and versions
Both `package.json` / `Cargo.toml` (+ tauri conf) → 3.4.0. `docs/contract.md` updated for §2.2, §3.2, §3.3, §4.3 (controlled agent owns contract.md). Release notes, README download table, test report: done later by the coordinator.
