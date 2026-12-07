# AfterSale AI（Windows 售後 AI 系統）R1

Customer-support remote assistance for Windows: staff connect to a customer PC with RustDesk ID + password, and an AI agent (OpenCode) running on the customer PC diagnoses and fixes problems under the staff's supervision.

## Download 3.2.4

| | Windows x64 (most PCs) | Windows ARM64 |
|---|---|---|
| **控制端 Controller** (staff, installer) | [AfterSaleController-3.2.4-x64-setup.exe](https://github.com/mgitclau/aftersale-ai/releases/download/controller-v3.2.4/AfterSaleController-3.2.4-x64-setup.exe) | [AfterSaleController-3.2.4-arm64-setup.exe](https://github.com/mgitclau/aftersale-ai/releases/download/controller-v3.2.4/AfterSaleController-3.2.4-arm64-setup.exe) |
| **被控端 Assistant** (customer, single exe) | [AfterSaleAssistant-x64.exe](https://github.com/mgitclau/aftersale-ai/releases/download/controlled-v3.2.4/AfterSaleAssistant-x64.exe) | [AfterSaleAssistant-arm64.exe](https://github.com/mgitclau/aftersale-ai/releases/download/controlled-v3.2.4/AfterSaleAssistant-arm64.exe) |

SHA256 files and release notes: [controller-v3.2.4](https://github.com/mgitclau/aftersale-ai/releases/tag/controller-v3.2.4) · [controlled-v3.2.4](https://github.com/mgitclau/aftersale-ai/releases/tag/controlled-v3.2.4). Installers are not code-signed (SmartScreen: 其他資訊 → 仍要執行).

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

## Release 3.2.4 — tested
End-to-end tested in a single Windows 11 ARM64 VM (RustDesk connecting to its own ID), x64 builds under emulation. Report: `docs/test-report-2026-12-07-v3.2.4.md` (earlier: `docs/test-report-2026-12-06-v3.2.3.md`, `docs/test-report-2026-12-06-v3.2.2.md`, `docs/test-report-2026-12-06.md`, `docs/test-report-2026-12-06-regression.md`). How AfterSaleRD is built: `docs/research/rustdesk-fork.md`.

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
