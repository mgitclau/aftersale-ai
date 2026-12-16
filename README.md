# AfterSale AI（Windows 售後 AI 系統）R1

Customer-support remote assistance for Windows: staff connect to a customer PC with RustDesk ID + password, and an AI agent (OpenCode) running on the customer PC diagnoses and fixes problems under the staff's supervision.

## Download 3.5.1

| | Windows x64 (most PCs) | Windows ARM64 |
|---|---|---|
| **控制端 Controller 3.5.0** (staff, installer; unchanged in 3.5.1) | [AfterSaleController-3.5.0-x64-setup.exe](https://aftersale.markjinli.workers.dev/3.5.0/AfterSaleController-3.5.0-x64-setup.exe) | [AfterSaleController-3.5.0-arm64-setup.exe](https://aftersale.markjinli.workers.dev/3.5.0/AfterSaleController-3.5.0-arm64-setup.exe) |
| **被控端 Assistant 3.5.1** (customer, single exe, ~20 MB; AI downloaded when staff connect) | [AfterSaleAssistant-x64.exe](https://github.com/mgitclau/aftersale-ai/releases/download/controlled-v3.5.1/AfterSaleAssistant-x64.exe) | [AfterSaleAssistant-arm64.exe](https://github.com/mgitclau/aftersale-ai/releases/download/controlled-v3.5.1/AfterSaleAssistant-arm64.exe) |
| **被控端 Assistant 3.5.1 + DSH** (customer, single exe, ~196 MB; AI inside, no download) | [AfterSaleAssistant-x64-dsh.exe](https://github.com/mgitclau/aftersale-ai/releases/download/controlled-v3.5.1/AfterSaleAssistant-x64-dsh.exe) | — |

**镜像（R2 / CNB / 固定 `/dl/*` 链接）目前仍是 3.5.0**，3.5.1 被控端请先用上表的 GitHub 链接。  
**国内推荐（CNB，zip，实测约 4 MB/s）：** [aftersale-ai v3.5.0](https://cnb.cool/markjinli-ai/aftersale-ai/-/releases/tag/v3.5.0)（CNB 附件规则不允许直接放 `.exe`，附件为 zip；解压后得到 exe 与 `.sha256`）。  
**R2 下载页（exe 直下 / 多线程）：** [aftersale.markjinli.workers.dev](https://aftersale.markjinli.workers.dev/)（需桌面版 Chrome / Edge 才有多线程；也可直接用上表 exe 链接）。  
**固定下载链接（始终指向镜像里的最新版）：** 主控端 x64 [zip](https://aftersale.markjinli.workers.dev/dl/controller) / [exe](https://aftersale.markjinli.workers.dev/dl/controller-exe) · 被控端 x64 [zip](https://aftersale.markjinli.workers.dev/dl/assistant) / [exe](https://aftersale.markjinli.workers.dev/dl/assistant-exe)  
ARM64 用 `/dl/controller-arm64`、`/dl/assistant-arm64`，exe 直下在末尾加 `-exe`；`/dl` 跳转到下载页。
**GitHub：** [controller-v3.5.0](https://github.com/mgitclau/aftersale-ai/releases/tag/controller-v3.5.0) · [controlled-v3.5.1](https://github.com/mgitclau/aftersale-ai/releases/tag/controlled-v3.5.1)。  
Installers are not code-signed (SmartScreen: 其他資訊 → 仍要執行).

| Folder | What |
|---|---|
| `controller/` | 控制端 — Electron app for support staff (Windows x64 / ARM64) |
| `controlled/` | 被控端 — small Tauri app the customer runs (Windows x64 / ARM64) |
| `components/manifest.json` | Pinned third-party components (RustDesk, AfterSaleRD, DSH, OpenCode, Windows-MCP, stress-test tools) with SHA256 |
| `tools/stress/` | Stress-test bundle: `stress-run.ps1`, `stress-cleanup.ps1`, build script, sources and licences (release `stress-v2`) |
| `scripts/` | Build scripts (Windows-MCP bundle) |
| `docs/contract.md` | How the two programs talk to each other |
| `docs/research/` | Source-verified notes on RustDesk 1.5.3, OpenCode 2.4.3, Windows-MCP 0.9.1, DeepSeek Harness 0.3.0-rc.2 |

Builds run on GitHub Actions (`windows-2025` for x64, `windows-11-arm` for ARM64).

## Third-party software
Used unmodified and downloaded from their official releases (or rebuilt from official wheels):
- [RustDesk](https://github.com/rustdesk/rustdesk) 1.5.3 — AGPL-3.0, bundled with the controller (控制端). Source: https://github.com/rustdesk/rustdesk/tree/1.5.3
- [OpenCode](https://github.com/anomalyco/opencode) 2.4.3 — MIT
- [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 0.3.0-rc.2 — MIT; since 3.5.0 the default agent. Offline bundle with the official Node.js 24.24.0 runtime (MIT), release [`dsh-v0.3.0-rc.2-as1`](https://github.com/mgitclau/aftersale-ai/releases/tag/dsh-v0.3.0-rc.2-as1), downloaded by the controlled program (since 3.5.1 also carried inside `AfterSaleAssistant-x64-dsh.exe`, unpacked on the customer PC at start); upstream files unmodified, LibreOffice and sherpa-onnx removed. Sources and licences: `SOURCES.md` and `licenses/` in each zip.
- [Windows-MCP](https://github.com/CursorTouch/Windows-MCP) 0.9.1 — MIT; bundled with python.org embeddable CPython 3.14.10 (PSF License)
- Stress-test tools (since 3.4.0, release [`stress-v2`](https://github.com/mgitclau/aftersale-ai/releases/tag/stress-v2), downloaded by the controlled program when staff connect): 7-Zip 26.06 `7zr` (LZMA SDK, public domain), MemoryChecker 1.2.3 (CC0), memtest_vulkan 0.5.0 (zlib), fio 3.43 (GPL-2.0), smartctl 7.5 (GPL-2.0). Sources and SHA256: `tools/stress/SOURCES.md`; the GPL source archives are attached to the release.
- HWiNFO is **not** distributed: staff pick their own licensed copy (official zip + licence key) in the controller's settings and send it to the customer PC for the session.

Modified (since 3.2.4):
- AfterSaleRD 1.5.3-as2 — a modified build of RustDesk 1.5.3, embedded in the controlled program (被控端): renamed (own name, config folder and device ID, so it runs next to a RustDesk the customer already has without touching it) and, since 3.3.0, a headless engine without any window, controlled through a local pipe. AGPL-3.0. Source: https://github.com/mgitclau/rustdesk/tree/1.5.3-as2 (3.2.4 used 1.5.3-as1). Not affiliated with or endorsed by RustDesk.

## Release 3.5.0 — tested
Tested in the Windows 11 ARM64 VM (x64 controlled program under emulation), first round plus a retest of the fixes. Report: `docs/test-report-2026-12-15-v3.5.0.md`. Both programs changed; a 3.5.0 controller still works with a 3.4.0 controlled program (it then uses OpenCode and says the customer program is old).

New in 3.5.0:
- **DSH is the default agent**: the controlled program now runs [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 0.3.0-rc.2 with its built-in Computer Use. OpenCode + Windows-MCP stays available under 設定 → Agent 軟體; the two pairs are never mixed. Customers connected after the change use the new default; connected tabs keep theirs until they reconnect.
- **DSH offline bundle**: official Node.js 24 + DSH, about 171 / 176 MB (ARM64 / x64), SHA256 pinned. First connection downloads and unpacks it (50–86 s unpack in the VM); later reconnects are ready in about 15–26 s. The DSH interface is Simplified Chinese only.
- **Same safety rules in DSH**: a guard plugin applies the danger list (deny / ask) and protects the HWiNFO licence key (wildcards, 8.3 short names and environment-variable paths are blocked); with 沒列出的命令 = 詢問, file writes and edits ask too.
- **DSH in the agent column**: the DSH interface opens in the tab and reopens the last conversation after a reconnect; the controller shows Agent 執行中 / 待你確認, and 停止 Agent interrupts it. The status card shows the AI component version and the screen-control line; a disabled Windows capture service only shows a warning (never enabled automatically).
- **Per-agent target versions**; a version the customer program doesn't know falls back to its own default instead of failing.
- Fixed during testing: reconnecting sometimes opened a blank conversation instead of the last one (2 of 7) — the controller now picks the conversation before DSH loads, so DSH loads once (reconnect to usable 22–26 s instead of 49–57 s) and no blank conversation is added per connect; the stress-test cleanup now runs before the temp folder is emptied; the connect step no longer always says "download"; the log no longer names the pairing cookie.

Known issues in 3.5.0:
- DSH 0.3.0-rc.2 is a pre-release. Computer Use itself was not tested by us (the VM's capture service is disabled); it officially supports Windows 11 x64 only.
- Not tested: anything that needs a real model key (whether the AI follows the rules, including the rules DSH re-sends to a resumed conversation after they changed), Windows 10, the x64 controller installer, real networks and real x64 hardware.
- Conversation history keeps growing on the customer PC (same as OpenCode). As administrator, reconnecting takes about 42 s.
- A freshly installed controller still triggers the Windows Firewall prompt on its first connection; installers are not code-signed.

<details><summary>Release 3.4.0</summary>

Tested in the Windows 11 ARM64 VM (x64 controlled program under emulation), first round plus a retest of the fixes. Report: `docs/test-report-2026-12-10-v3.4.0.md`. Both programs changed; a 3.4.0 controller still works with a 3.3.1 controlled program (the HWiNFO card then shows 不支援).

New in 3.4.0:
- **Model settings in one click** (設定 → 模型): presets for DeepSeek, Kimi, MiniMax and GLM (international endpoints by default; 中國大陸站 for Kimi / MiniMax / GLM) plus 自訂. Paste the key, press 取得模型清單 and pick a model; the facts line shows vision, context length and max output. Each model's real context and max output are passed to OpenCode (no cap). One key is kept per provider (encrypted with DPAPI). 3.3.1 settings are migrated on first start (backup `settings-3.3.1.json`).
- **Send HWiNFO**: in 設定, pick the official HWiNFO zip (`hwi_*.zip`, contains x64 and ARM64) and your HWiNFO Pro licence key once. After connecting, the HWiNFO card at the lower right sends it to the customer PC (default `%LOCALAPPDATA%\AfterSale\tools\HWiNFO`; 斷開時刪除 on by default) with progress, cancel and a clear state (已就緒 / 需管理員權限 / 不支援 for an older controlled program). The AI may run HWiNFO (sensors only, CSV log) but can never read the key file; the key never appears in logs. On staff or customer 斷開, heartbeat timeout and exit, HWiNFO, its kernel driver, the folder and the key are removed. VM: 19.5 MB in 1–3 s on loopback.
- **Stress tests**: after connecting, the controlled program downloads the stress bundle (3.6 MB, SHA256 pinned). One command (`stress-run.ps1`) runs CPU, RAM, SSD and GPU loads for a chosen time while HWiNFO logs the sensors (administrator needed for sensors), stops on over-temperature, compares SMART and WHEA errors before and after, and writes one result file. New prompt template 壓力測試; the danger list asks staff before every stress run. GPU (memtest_vulkan) is untested (the VM has no GPU); the SSD test writes about 120 GB per 10 minutes by default.
- **AI rules for after-sales work**: the system rules the AI reads (AGENTS.md) are rewritten in six parts — basics, PowerShell commands, the screen, a diagnosis method, HWiNFO, stress tests.
- **Firewall auto-unblock** (planned as 3.3.2): running as administrator, the controlled program removes the Windows Firewall block rules for its own engine (the ones Windows creates when its prompt is cancelled) and nothing else; 權限檢查 then shows 已允許. Without administrator rights it shows 已封鎖 with 以管理員身分重新啟動. VM: 5 block rules removed, 483 other rules unchanged.
- Fixed during testing: when staff pressed 斷開, the cleanup on the customer PC could be cut off by the closing tunnel (3.3.x had the same flaw with milder effects: the model key was already gone, only the session stayed in 停止中); the upload bar could jump back; a failed re-send now says why on the card; 取得模型清單 / 測試連線 no longer time out on networks with broken IPv6.

Known issues in 3.4.0:
- As administrator, the engine starts about 2–4 s later (firewall scan), plus about 2.5–3 s per block rule removed (measured on ARM64).
- Block rules set by group policy cannot be removed (權限檢查 then says to contact IT); this branch is untested.
- Not tested: anything that needs a real model key (the AI being refused the HWiNFO key, the danger prompt, the AI running a stress test), the GPU stress test, the x64 controller installer, real x64 hardware.
- Without administrator rights, Windows still asks about the firewall on the first connection, naming the engine "RustDesk Remote Desktop", publisher unknown.
- Messages and voice calls that staff send from their RustDesk are not shown to the customer (no RustDesk window).
- Installers and the embedded AfterSaleRD are not code-signed (SmartScreen or antivirus may warn).

</details>

<details><summary>Release 3.3.1</summary>

Tested in the Windows 11 ARM64 VM (x64 builds under emulation). Report: `docs/test-report-2026-12-07-v3.3.1.md`.

New in 3.3.1 (controlled program; the controller only changed its version number):
- 設定 → 權限檢查: one button checks 管理員權限, Windows 防火牆 (rule for the engine on the current network profile: allowed / not allowed / blocked / block all inbound / firewall off), 系統還原 (protection on C:) and 伺服器連線, with one line per item and a fix where there is one: 以管理員身分重新啟動 (ID and password stay the same), 開啟「系統保護」設定, 重試. A check takes about 1–2 s (x64 under emulation 5–10 s).
- 以管理員身分重新啟動 hands over to an elevated copy without a gap in the program; not offered while staff are connected. VM: 9 hand-offs, the new window was visible about 1.7 s after the click every time.
- 立即更新 next to the password countdown: a new password at once (old one stops working, countdown back to 24 h, no engine restart). Not available while staff are connected (斷開連線 already changes the password).

Known issues in 3.3.1:
- If Windows Firewall has a block rule for the engine (Windows adds one when its prompt is cancelled or not answered), it wins over the allow rule the program adds as administrator; 權限檢查 shows 已封鎖 and staff connect through the relay server (slower). Removing that rule is left to the staff for now.
- The firewall prompt still names the engine "RustDesk Remote Desktop", publisher unknown.
- Messages and voice calls that staff send from their RustDesk are not shown to the customer (no RustDesk window).
- Controller: if the staff PC already runs its own RustDesk set to another server, the first connection can end in 連線逾時; closing that RustDesk fixes it (not new).
- Installers and the embedded AfterSaleRD are not code-signed (SmartScreen or antivirus may warn). The controlled program is still a little above the PRD's 15 MB goal (D-6).

</details>

<details><summary>Release 3.3.0</summary>

End-to-end tested in a single Windows 11 ARM64 VM (RustDesk connecting to its own ID), x64 builds under emulation. Report: `docs/test-report-2026-12-07-v3.3.0.md` (earlier: `docs/test-report-2026-12-07-v3.2.4.md` and older). How AfterSaleRD is built: `docs/research/rustdesk-fork.md`; the control pipe: `docs/contract.md` §5a.

New in 3.3.0 (controlled program; the controller only changed its version number):
- No RustDesk window on the customer's PC any more. 3.2.4 started RustDesk's full program and hid its window (it flashed for ~0.25 s at start, and RustDesk's own connection window popped up when staff connected). 3.3.0 embeds AfterSaleRD as a headless engine (`AfterSaleRD.exe --server`, no UI built in) and talks to it through a control pipe; the customer only ever sees our window. VM: 0 RustDesk windows in every run (start, first run, connect, file transfer, 斷開, admin, restarts).
- When staff connect, our window comes to the front (without taking the keyboard focus), since RustDesk's connection window no longer does.
- Lighter: idle engine 24.5 MB working set / 8.8 MB private (3.2.4: 114.2 / 86.7 MB), CPU 1.2 % vs 2.9 % of one core, 30.5 MB on disk vs 96.8 MB; the controlled exe is about half the size (ARM64 16.7 MB, x64 19.3 MB; 3.2.4: 31.7 / 34.8 MB).
- Customer 斷開: the new password is applied live and the connections are closed without restarting RustDesk; the customer sees 已就緒 at once (3.2.4 showed 準備中, sometimes 遠端連線中 first), the staff see 這次協助已結束 in ~1 s (median; the RustDesk connection is kept until the controller has read that, at most 3 s).
- A custom server entered as a host name (not an IP) now shows 已就緒 (it used to stay 離線 although it worked).
- On start, 3.2.4's unpacked RustDesk files (`%LOCALAPPDATA%\aftersalerd`, ~97 MB) are removed. The customer's ID does not change.

Known issues in 3.3.0:
- Windows Firewall asks once, when the program runs without admin rights and staff connect for the first time; the prompt names the engine "RustDesk Remote Desktop", publisher unknown (as in 3.2.4).
- Messages and voice calls that staff send from their RustDesk are not shown to the customer (no RustDesk window).
- Controller: if the staff PC already runs its own RustDesk set to another server, the first connection can end in 連線逾時; closing that RustDesk fixes it (not new).
- Installers and the embedded AfterSaleRD are not code-signed (SmartScreen or antivirus may warn). The controlled program (16.7–19.3 MB) is still a little above the PRD's 15 MB goal (D-6).

</details>

<details><summary>Release 3.2.4</summary>

Fixed in 3.2.4:
- On a PC whose own RustDesk had "stop service" set (`stop-service = 'Y'` in `%APPDATA%\RustDesk\config\RustDesk2.toml`), the controlled program never registered and kept showing 無法連線到 RustDesk 伺服器，請檢查網路（仍在重試）. It shared that config with the customer's RustDesk. The controlled program now embeds AfterSaleRD (renamed RustDesk 1.5.3) with its own config folder `%APPDATA%\AfterSaleRD` and its own ID, and never touches the customer's RustDesk: it no longer closes it or stops its service, and both run side by side. It also always removes `stop-service`, `whitelist` and `allow-only-conn-window-open` from its own config. VM: 3.2.3 never registered with that config; 3.2.4 shows 已就緒 in ~5 s.

Upgrading from 3.2.3 or older:
- The customer's ID changes once (AfterSaleRD has its own ID), so an ID saved under 記住這台電腦 for that PC no longer works.
- Settings that 3.2.1–3.2.3 wrote into the customer's own `%APPDATA%\RustDesk` (our server, the permanent password) are left there; 3.2.4 does not clean them up.

Known issues in 3.2.4:
- Controller: if the staff PC already runs its own RustDesk set to another server, the first connection can end in 連線逾時, because the running RustDesk does not pick up the controller's server setting; closing that RustDesk fixes it. Not new in 3.2.4, and the message doesn't name the cause.
- When the customer presses 斷開, 遠端連線中 may flash for under 1 s (also in 3.2.3).
- A 3.2.1 controlled program does not know `controllerId`: reconnecting to it within 20 s of a crash still says busy (wait 20 s).
- Installers and the embedded AfterSaleRD are not code-signed (SmartScreen or antivirus may warn). AfterSaleRD shows a Windows Firewall prompt on the first incoming connection when not elevated.
- The controlled program is ~32–35 MB (AfterSaleRD alone is ~25 MB), above the PRD's 15 MB goal (D-6).

</details>
