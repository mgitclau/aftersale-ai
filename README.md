# AfterSale AI（Windows 售後 AI 系統）R1

Customer-support remote assistance for Windows: staff connect to a customer PC with RustDesk ID + password, and an AI agent (OpenCode) running on the customer PC diagnoses and fixes problems under the staff's supervision.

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

## Release 3.2.1 — tested
End-to-end tested in a single Windows 11 ARM64 VM (RustDesk connecting to its own ID), x64 builds under emulation. Reports: `docs/test-report-2026-12-06.md`, `docs/test-report-2026-12-06-regression.md`.

Known issues in 3.2.1:
- After the controller crashes, reopening it and reconnecting with the same password fails (misleading "RustDesk 沒有建立隧道" message) until the leftover RustDesk windows are closed, or the customer presses 斷開 and reads out the new password.
- A failed connection leaves its tab open (close it manually).
- 測試連線 shows `無法連線：fetch failed` when the API server refuses the connection.
- In the 遠端連線中 state (staff app gone, RustDesk still connected) the customer window still shows the line 客服正在遠端協助你 as well.
- Installers are not code-signed (SmartScreen warning). RustDesk shows a Windows Firewall prompt on the first incoming connection when not elevated.
- The controlled program is ~32–35 MB (RustDesk alone is ~25 MB), above the PRD's 15 MB goal (D-6).
