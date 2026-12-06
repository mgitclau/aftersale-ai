# AfterSale AI（Windows 售後 AI 系統）R1

Customer-support remote assistance for Windows: staff connect to a customer PC with RustDesk ID + password, and an AI agent (OpenCode) running on the customer PC diagnoses and fixes problems under the staff's supervision.

## Download 3.2.2

| | Windows x64 (most PCs) | Windows ARM64 |
|---|---|---|
| **控制端 Controller** (staff, installer) | [AfterSaleController-3.2.2-x64-setup.exe](https://github.com/mgitclau/aftersale-ai/releases/download/controller-v3.2.2/AfterSaleController-3.2.2-x64-setup.exe) | [AfterSaleController-3.2.2-arm64-setup.exe](https://github.com/mgitclau/aftersale-ai/releases/download/controller-v3.2.2/AfterSaleController-3.2.2-arm64-setup.exe) |
| **被控端 Assistant** (customer, single exe) | [AfterSaleAssistant-x64.exe](https://github.com/mgitclau/aftersale-ai/releases/download/controlled-v3.2.2/AfterSaleAssistant-x64.exe) | [AfterSaleAssistant-arm64.exe](https://github.com/mgitclau/aftersale-ai/releases/download/controlled-v3.2.2/AfterSaleAssistant-arm64.exe) |

SHA256 files and release notes: [controller-v3.2.2](https://github.com/mgitclau/aftersale-ai/releases/tag/controller-v3.2.2) · [controlled-v3.2.2](https://github.com/mgitclau/aftersale-ai/releases/tag/controlled-v3.2.2). Installers are not code-signed (SmartScreen: 其他資訊 → 仍要執行).

| Folder | What |
|---|---|
| `controller/` | 控制端 — Electron app for support staff (Windows x64 / ARM64) |
| `controlled/` | 被控端 — small Tauri app the customer runs (Windows x64 / ARM64) |
| `components/manifest.json` | Pinned third-party components (RustDesk, OpenCode, Windows-MCP) with SHA256 |
| `scripts/` | Build scripts (Windows-MCP bundle) |
| `docs/contract.md` | How the two programs talk to each other |
| `docs/research/` | Source-verified notes on RustDesk 1.5.3, OpenCode 2.4.3, Windows-MCP 0.9.1 |

Builds run on GitHub Actions (`windows-2025` for x64, `windows-11-arm` for ARM64).

## Third-party software
Used unmodified and downloaded from their official releases (or rebuilt from official wheels):
- [RustDesk](https://github.com/rustdesk/rustdesk) 1.5.3 — AGPL-3.0. Source: https://github.com/rustdesk/rustdesk/tree/1.5.3
- [OpenCode](https://github.com/anomalyco/opencode) 2.4.3 — MIT
- [Windows-MCP](https://github.com/CursorTouch/Windows-MCP) 0.9.1 — MIT; bundled with python.org embeddable CPython 3.14.10 (PSF License)

## Release 3.2.2 — tested
End-to-end tested in a single Windows 11 ARM64 VM (RustDesk connecting to its own ID), x64 builds under emulation. Report: `docs/test-report-2026-12-06-v3.2.2.md` (3.2.1: `docs/test-report-2026-12-06.md`, `docs/test-report-2026-12-06-regression.md`).

Fixed in 3.2.2 (known issues of 3.2.1):
- Controller crash → reopen → reconnect with the same password works again (~2.5 s to the remote screen, ~8 s to the agent, back in the same OpenCode conversation). The controller closes the RustDesk windows a crashed controller left behind, and the controlled program lets the same controller (`controllerId`) replace its own still-live session at once (contract §3, §4).
- A failed or cancelled connection no longer leaves a tab; the reason stays in the connect dialog.
- 測試連線 explains blocked ports (e.g. `:9`) in Chinese and never shows `fetch failed`.
- The customer window's 遠端連線中 state (staff app gone, RustDesk still connected) reads 遠端連線中 / 客服的遠端畫面仍連著這台電腦 / AI 已停止 — no more 已連線 + 客服正在遠端協助你.

Known issues in 3.2.2:
- A failed or cancelled connection with 記住這台電腦 ticked still saves that ID as a remembered computer (shows in 最近連線過 / 客戶與裝置; delete it with 忘記). Same in 3.2.1.
- After the staff presses 斷開, the customer window shows the 遠端連線中 state for ~4 s before 已就緒 (RustDesk closes its connection a moment after the session ends).
- A 3.2.1 controlled program does not know `controllerId`: reconnecting to it within 20 s of a crash still says busy (wait 20 s).
- Installers are not code-signed (SmartScreen warning). RustDesk shows a Windows Firewall prompt on the first incoming connection when not elevated.
- The controlled program is ~32–35 MB (RustDesk alone is ~25 MB), above the PRD's 15 MB goal (D-6).
