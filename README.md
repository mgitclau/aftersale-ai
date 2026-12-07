# AfterSale AI（Windows 售後 AI 系統）R1

Customer-support remote assistance for Windows: staff connect to a customer PC with RustDesk ID + password, and an AI agent (OpenCode) running on the customer PC diagnoses and fixes problems under the staff's supervision.

## Download 3.2.3

| | Windows x64 (most PCs) | Windows ARM64 |
|---|---|---|
| **控制端 Controller** (staff, installer) | [AfterSaleController-3.2.3-x64-setup.exe](https://github.com/mgitclau/aftersale-ai/releases/download/controller-v3.2.3/AfterSaleController-3.2.3-x64-setup.exe) | [AfterSaleController-3.2.3-arm64-setup.exe](https://github.com/mgitclau/aftersale-ai/releases/download/controller-v3.2.3/AfterSaleController-3.2.3-arm64-setup.exe) |
| **被控端 Assistant** (customer, single exe) | [AfterSaleAssistant-x64.exe](https://github.com/mgitclau/aftersale-ai/releases/download/controlled-v3.2.3/AfterSaleAssistant-x64.exe) | [AfterSaleAssistant-arm64.exe](https://github.com/mgitclau/aftersale-ai/releases/download/controlled-v3.2.3/AfterSaleAssistant-arm64.exe) |

SHA256 files and release notes: [controller-v3.2.3](https://github.com/mgitclau/aftersale-ai/releases/tag/controller-v3.2.3) · [controlled-v3.2.3](https://github.com/mgitclau/aftersale-ai/releases/tag/controlled-v3.2.3). Installers are not code-signed (SmartScreen: 其他資訊 → 仍要執行).

| Folder | What |
|---|---|
| `controller/` | 控制端 — Electron app for support staff (Windows x64 / ARM64) |
| `controlled/` | 被控端 — small Tauri app the customer runs (Windows x64 / ARM64) |
| `components/manifest.json` | Pinned third-party components (RustDesk, AfterSaleRD, OpenCode, Windows-MCP) with SHA256 |
| `scripts/` | Build scripts (Windows-MCP bundle) |
| `docs/contract.md` | How the two programs talk to each other |
| `docs/research/` | Source-verified notes on RustDesk 1.5.3, OpenCode 2.4.3, Windows-MCP 0.9.1 |

Builds run on GitHub Actions (`windows-2025` for x64, `windows-11-arm` for ARM64).

## Third-party software
Used unmodified and downloaded from their official releases (or rebuilt from official wheels):
- [RustDesk](https://github.com/rustdesk/rustdesk) 1.5.3 — AGPL-3.0, bundled with the controller (控制端). Source: https://github.com/rustdesk/rustdesk/tree/1.5.3
- [OpenCode](https://github.com/anomalyco/opencode) 2.4.3 — MIT
- [Windows-MCP](https://github.com/CursorTouch/Windows-MCP) 0.9.1 — MIT; bundled with python.org embeddable CPython 3.14.10 (PSF License)

Modified (since 3.2.4):
- AfterSaleRD 1.5.3-as1 — a renamed build of RustDesk 1.5.3 (own name, config folder and device ID, so it runs next to a RustDesk the customer already has without touching it), embedded in the controlled program (被控端). AGPL-3.0. Source: https://github.com/mgitclau/rustdesk/tree/1.5.3-as1. Not affiliated with or endorsed by RustDesk.

## Release 3.2.3 — tested
End-to-end tested in a single Windows 11 ARM64 VM (RustDesk connecting to its own ID), x64 builds under emulation. Report: `docs/test-report-2026-12-06-v3.2.3.md`, retest of the cancel fix in §7 (earlier: `docs/test-report-2026-12-06-v3.2.2.md`, `docs/test-report-2026-12-06.md`, `docs/test-report-2026-12-06-regression.md`).

Fixed in 3.2.3 (known issues of 3.2.2):
- 記住這台電腦 and the typed customer name are saved only after the connection succeeded. A failed or cancelled connection leaves the customer list as it was (nothing new in 最近連線過 / 客戶與裝置; a remembered computer keeps its name).
- After the staff presses 斷開 (or closes the tab), the customer window goes from 已連線 straight to 已就緒 (0.2–1.2 s; 3.2.2 showed 遠端連線中 for ~4 s). The staff's RustDesk connection that is still closing is ignored for up to 10 s; if it is still there after that, the customer sees 遠端連線中 (contract §3 `/session/close`).
- Cancelling a connection from anywhere (the dialog's 取消 / × / Esc, or the tab's 取消連線) closes the connect dialog quietly; it no longer shows a generic 連線失敗.

Known issues in 3.2.3:
- A 3.2.1 controlled program does not know `controllerId`: reconnecting to it within 20 s of a crash still says busy (wait 20 s).
- Installers are not code-signed (SmartScreen warning). RustDesk shows a Windows Firewall prompt on the first incoming connection when not elevated.
- The controlled program is ~32–35 MB (RustDesk alone is ~25 MB), above the PRD's 15 MB goal (D-6).
