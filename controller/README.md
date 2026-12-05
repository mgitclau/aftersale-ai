# 控制端（售後 AI 控制中心）

Electron app for support staff, Windows x64 / ARM64. Interface with the customer side: [`../docs/contract.md`](../docs/contract.md).
UI = the product owner's Demo v5 (`v3.2/Windows售后AI控制中心_远程连接_v5.html`) with the simulation replaced by real behaviour.

## Layout of the code

| Path | What |
|---|---|
| `src/main/main.js` | App lifecycle, window, IPC, settings/customers/templates handlers, native layout |
| `src/main/connection.js` | One customer tab: contract §4 connect sequence, 5 s `/status` heartbeat, OpenCode `WebContentsView` (pair code, non-persistent partition, external links → browser), Agent 執行中 / 待你確認 probe, disconnect / lost |
| `src/main/rustdesk/manager.js` | Runs the bundled RustDesk (`--port-forward/--connect/--file-transfer --password`), finds its windows, hides the port-forward window, embeds the remote-desktop window |
| `src/main/rustdesk/win32.js` | koffi bindings (user32/gdi32) |
| `src/main/rustdesk/config.js`, `toml.js` | Merge-only edits of `RustDesk2.toml`, `RustDesk_local.toml`, `peers/<ID>.toml` (contract §6) |
| `src/main/store.js` | JSON files in `%APPDATA%\AfterSaleController` (settings, customers, templates, log); model API key encrypted with `safeStorage` |
| `src/main/net.js` | `/__as/v1` client, free-port search, 測試連線 (real minimal model call) |
| `src/shared/danger.js` | Danger list: demo rows (`danger-source.json`) → OpenCode wildcard patterns incl. aliases / `cmd /c` / full paths |
| `src/shared/ids.js`, `templates.js`, `ops.js` | ID rules, default templates/rules, 運營管理 numbers |
| `src/renderer/` | The UI (Demo v5 CSS + event-delegated JS, strict CSP) |
| `dev/mock-controlled.js` | Mock of the controlled program (contract §2–§3) with a fake OpenCode page, or a real `opencode serve` behind the same reverse proxy |
| `scripts/prepare-resources.js` | CI: copies `components/manifest.json`, downloads + SHA256-checks RustDesk for the target arch, writes notices |

## Development (macOS or Windows without RustDesk)

```sh
npm ci
node dev/mock-controlled.js                 # fake agent; MOCK_OPENCODE_BIN=/path/to/opencode for a real one
AS_DEV_DIRECT=1 npm start                   # connects straight to 127.0.0.1:47321 instead of a RustDesk tunnel
npm test
```
`AS_DEV_PEERS=111111111=47321,222222222=47322` maps IDs to several mocks; `AS_USER_DATA=<dir>` uses a throw-away profile.

## How the RustDesk remote window is attached

The remote-desktop window (class `RustdeskMultiWindow`, title `AS-<ID>… - Remote Desktop - RustDesk`) becomes a **child window** of our
main window (`WS_CHILD` + `SetParent`), placed over the 遠端螢幕 area. Its 28 px tab strip is moved above the area and cut off
with `SetWindowRgn`. In the small view the child is **disabled** (`EnableWindow(FALSE)`): it is a live preview, and Windows passes
mouse clicks on a disabled child to the parent, so double-click → 放大畫面 works. 放大畫面 maximises our window and moves the same
child into a full-window area with the 縮小畫面 bar, and enables input. Switching tabs/pages or opening a dialog hides it
(our HTML dialogs cannot be drawn above a native window). Before closing it (斷開) or quitting, the window is detached again,
because child windows die with their parent. A keeper timer re-asserts position/visibility every 1.5 s (RustDesk restores its own
geometry after opening).

Fallback: 系統設定 → 遠端畫面 → 獨立視窗 leaves RustDesk's window alone; 放大畫面 then just brings it to the front.

The port-forward window is hidden as soon as it appears. RustDesk keeps one port-forward window for all customers (one tab each)
and `WM_CLOSE` closes every tab, so on disconnect the controller closes it and re-opens the tunnels of the customers that stay
connected.
