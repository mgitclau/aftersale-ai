# 控制端（售後 AI 控制中心）

Electron app for support staff, Windows x64 / ARM64. Interface with the customer side: [`../docs/contract.md`](../docs/contract.md).
UI = the product owner's Demo v5 (`v3.2/Windows售后AI控制中心_远程连接_v5.html`) with the simulation replaced by real behaviour.

## Layout of the code

| Path | What |
|---|---|
| `src/main/main.js` | App lifecycle, window, IPC, settings/customers/templates handlers, native layout |
| `src/main/connection.js` | One customer tab: contract §4 connect sequence, 5 s `/status` heartbeat, agent `WebContentsView` (OpenCode: pair code; DSH: pair cookie, 3.5.0) in a non-persistent partition, external links → browser, Agent 執行中 / 待你確認 probe, disconnect / lost |
| `src/main/dsh.js` | 3.5.0 DSH view helpers: pair answer → `cookies.set` details, in-page RPC scripts (`session/list` / `state` / `cancel`, resume via `localStorage['dsh.sessions.current']`), result parsing |
| `src/shared/agents.js` | 3.5.0 agent kinds (DSH default, OpenCode): kind at connect from `Info.agents`, version compare, connect step text, Computer Use warnings (main + renderer) |
| `src/main/rustdesk/manager.js` | Runs the bundled RustDesk (`--port-forward/--connect/--file-transfer --password`), finds its windows, hides the port-forward window, embeds the remote-desktop window |
| `src/main/rustdesk/win32.js` | koffi bindings (user32/gdi32) |
| `src/main/rustdesk/config.js`, `toml.js` | Merge-only edits of `RustDesk2.toml`, `RustDesk_local.toml`, `peers/<ID>.toml` (contract §6) |
| `src/main/store.js` | JSON files in `%APPDATA%\AfterSaleController` (settings, customers, templates, log); model API keys (one per provider, 3.4.0) encrypted with `safeStorage`; 3.3.1 settings migrated once (old file kept as `settings-3.3.1.json`); HWiNFO zip + key copies in `hwinfo\` |
| `src/main/net.js` | `/__as/v1` client, free-port search, 測試連線 (real minimal model call) |
| `src/shared/providers.json`, `providers.js` | 3.4.0 model provider presets (DeepSeek / Kimi / MiniMax / GLM / 自訂; research `model-providers.md` §8): regions, models, list parsers, merge, migration, resolved `AgentConfig.model` |
| `src/main/http.js` | Outbound HTTPS of the main process (取得模型清單, 測試連線): IPv4 first, IPv6 only as fallback, happy eyeballs — a PC with broken IPv6 no longer times out (VM 3.4.0 O-4) |
| `src/main/models.js` | 取得模型清單 (`GET <listModels.url>`, Bearer, 10 s) — main process only, the key never reaches the renderer |
| `src/main/agentconfig.js` | Builds the `AgentConfig` (contract §3; 3.4.0: `model.context / maxOutput / reasoningField`, `tools.hwinfoDir`; 3.5.0: `agent`, `targetVersion` of the tab's agent, `model.thinkingFormat` for DSH) |
| `src/main/hwinfo.js` | 傳送 HWiNFO: 位置 check, zip central-directory check, local copy + SHA256, streamed `PUT /tools/hwinfo` (`Expect: 100-continue`, progress, abort) |
| `src/shared/danger.js` | Danger list: demo rows (`danger-source.json`) → OpenCode wildcard patterns incl. aliases / `cmd /c` / full paths |
| `src/shared/ids.js`, `templates.js`, `ops.js` | ID rules, default templates/rules, 運營管理 numbers |
| `src/renderer/` | The UI (Demo v5 CSS + event-delegated JS, strict CSP) |
| `dev/mock-controlled.js` | Mock of the controlled program (contract §2–§3) with a fake OpenCode page, a fake DSH page (DSH's cookie auth + RPC envelope, 3.5.0), or a real `opencode serve` behind the same reverse proxy |
| `scripts/prepare-resources.js` | CI: copies `components/manifest.json`, downloads + SHA256-checks RustDesk for the target arch, writes notices |

## Development (macOS or Windows without RustDesk)

```sh
npm ci
node dev/mock-controlled.js                 # fake agent; MOCK_OPENCODE_BIN=/path/to/opencode for a real one
AS_DEV_DIRECT=1 npm start                   # connects straight to 127.0.0.1:47321 instead of a RustDesk tunnel
npm test
```
`AS_DEV_PEERS=111111111=47321,222222222=47322` maps IDs to several mocks; `AS_USER_DATA=<dir>` uses a throw-away profile.
Mock flags (3.4.0): `--old` (a 3.3.x controlled program: no `Status.tools`, no HWiNFO route), `--no-admin`, `--arch arm64`;
`MOCK_HW_RATE=<bytes/s>` slows the HWiNFO upload, `MOCK_HW_FAIL=<error code>` answers that error.
Mock flags (3.5.0): `--v340` (no `Info.agents` → OpenCode only), `--pair-token` (DSH pair answers `{"path":"/?token=…"}`),
`--pair-bad-cookie`, `--capture-disabled`, `--win10`, `--resume-since <ms|config>` (DSH pair answer carries `resumeSince`;
`config` = time of the last `PUT /agent/config`); `MOCK_INSTALLED_DSH=0.3.0-rc.2` skips the fake DSH download,
`MOCK_DSH_LIST_STALL=<ms>[,<n>]` makes the first n DSH `session/list` calls answer late.

## How the RustDesk remote window is attached (VM-verified, Windows 11 ARM64)

The remote-desktop window (class `RustdeskMultiWindow`, title `AS-<ID>… - Remote Desktop - RustDesk`) is turned into a
borderless **owned popup** of our main window (`WS_POPUP`, `WS_EX_TOOLWINDOW`, owner = our HWND) and kept exactly over the
遠端螢幕 area in screen coordinates (re-placed on every layout change, window move, and every 1.5 s because RustDesk restores
its own geometry). Owned windows stay above their owner and disappear with it when it is minimised. RustDesk's 28 px tab strip
is moved above the area and cut off with `SetWindowRgn`.

- Preview (small view): `WS_EX_LAYERED` (alpha 255) + `WS_EX_TRANSPARENT`, so mouse clicks fall through to our page —
  double-click → 放大畫面 works, the picture keeps updating.
- 放大畫面: our window is maximised, the same RustDesk window is moved into the full-window area under the 縮小畫面 bar and
  `WS_EX_TRANSPARENT` is removed, so mouse and keyboard go to the customer PC.
- Switching tabs/pages or opening one of our dialogs hides it (HTML cannot be drawn above a native window).
- Before closing it (斷開) or quitting, the original styles/owner are restored, then `WM_CLOSE` (+ hide: RustDesk re-shows the
  emptied window).

Tried and rejected: `WS_CHILD` + `SetParent` — the window is positioned correctly but never painted (Chromium's
DirectComposition output covers foreign child windows). Still reachable for experiments with `AS_EMBED_MODE=child`.
Fallback for odd machines: 系統設定 → 遠端畫面 → 獨立視窗 (RustDesk's own window; 放大畫面 brings it to the front).

The port-forward window is hidden as soon as it appears. RustDesk keeps one port-forward window for all customers (one tab each)
and `WM_CLOSE` closes every tab, so on disconnect the controller closes it and re-opens the tunnels of the customers that stay
connected. Screens smaller than ~1240×760 get a page zoom so the Demo v5 layout still fits.

## Connection loss, wrong password, agent view (QA fixes 2026-12-06)

- **Loss detection (≤ ~1–2 s):** besides the 5 s `/status` heartbeat, `connection.js` watches (a) the embedded RustDesk remote window
  (gone twice in a row → lost), (b) an idle keep-alive "canary" connection through the tunnel — when a connection that was answered
  once closes, one `/info` check decides (refused / reset / no answer / `sessionActive:false` → lost; otherwise it was only an idle close),
  (c) `/info` every 1.5 s (refused/reset or `sessionActive:false`). `ECONNREFUSED`/`ECONNRESET` and 401 in `/status` also mean lost at once;
  only plain timeouts keep the 3-strikes rule. When another tab disconnects, RustDesk's shared port-forward window is closed and the tunnels
  of the remaining tabs are re-opened, so they get `holdLoss(15 s)` and ignore refused/reset in that gap.
- **Connect deadline 20 s (was 60 s).** On a wrong password RustDesk (1.5.3 `client.rs handle_login_error`) asks for a new password in its
  hidden window and keeps the forwarded TCP connection open without a byte, so `/info` only times out; other login failures (ID unknown,
  peer offline, too many attempts) close the forwarded connection. So: only timeouts → `密碼錯誤，或客戶的程式已更換密碼…`; any reset → `連線逾時：請確認 ID、密碼…`.
- **Agent view:** after pairing, the view asks OpenCode (`GET /api/session?limit=1…`, else `POST /api/session {}`) and loads
  `/server/<base64url(origin)>/session/<id>` so the input box is there. OpenCode's phone layout starts below 768 CSS px: the view gets its own zoom
  (`ocZoom`: logical width ≥ 780 px while the column is ≥ ~430 px wide, else the page zoom), and the agent column is `minmax(520px,46%)`.

## Reconnect after a controller crash (3.2.2, N-1)

- **Leftover windows:** a crashed or killed controller leaves its RustDesk windows behind (we never kill `rustdesk.exe`). VM-verified on
  3.2.1: the remote window keeps showing the customer as a borderless, click-through popup without owner, and the hidden port-forward
  tab keeps the old port (47400). The next `--port-forward <ID>` with a new port (47401) only re-focuses that tab, so the port never
  opened → `本機的 RustDesk 沒有建立隧道` after 13 s. `WM_CLOSE` does end such a session (the customer's `--cm` exits within ~1 s), but the
  remote window stays on screen while it still has our styles. `RustDeskManager.closeLeftovers()` restores normal styles, closes and
  hides: every `AS-` window at start-up, and that customer's unowned remote / file windows before each connect.
- **Self-heal:** a port-forward window exists but the tunnel port is still closed after 5 s → close the shared window once and re-open all
  tunnels (`closeTunnels`, others are `holdLoss`'d). The `沒有建立隧道` message is left for the case where RustDesk never reacts (UIPI).
- **Same-controller resume:** `/session/open` carries `controllerId` (random per installation, `settings.json`); the controlled program
  replaces a live session of the same id at once instead of `409 busy` for up to 20 s (contract §3). The agent restarts with the config
  sent again, and the agent view lands in the newest OpenCode session = the conversation from before the crash.
- **Failed tabs (N-3):** a tab that only existed for a failed or cancelled connect is closed again; the reason stays in the connect dialog.
- **測試連線 (N-4):** fetch rejects "bad ports" (1, 9, 25, …) before connecting, with no error code — it now says so in Chinese, and unknown
  network errors never show the bare `fetch failed`.

## Agent software: DSH or OpenCode (3.5.0)

- **Choice:** 系統設定 → Agent 與模型 → Agent 軟體 (`settings.agentKind`, default `dsh`, also for settings from 3.4.0) and a target
  version per agent (`settings.targetVersions`, the old `targetVersion` became `targetVersions.opencode`; a version not in the
  manifest falls back to the manifest default). A tab gets its agent **at connect**: the default if `Info.agents` lists it, else
  OpenCode (older controlled programs have no `Info.agents`). The tab keeps it until it reconnects; `/session/open`, every
  `PUT /agent/config` and `/agent/update` carry that agent and its target version.
- **DSH view:** `POST /agent/pair` → `{path:"/", cookie}` (the controlled side exchanged DSH's startup token itself) is set with
  `session.cookies.set` (HttpOnly, SameSite=Strict) in the tab's non-persistent partition, then `origin + "/"` is loaded; the fallback
  `{path:"/?token=…"}` is loaded as is (DSH answers 303 + Set-Cookie). A main document answered 401/403 fails the view (↻ retries).
  No `oc_locale`, no `sw.js` block, no OpenCode zoom (DSH is responsive down to 390 px; only the page zoom applies).
- **Resume (PRD 2.3):** DSH has no URL routes; it opens `localStorage['dsh.sessions.current'] = {"sessionId": …}`. With the pair
  cookie the controller first loads `/__as/v1/info` (our own API, same origin → same localStorage; a same-origin fetch carries DSH's
  cookie) behind the loading overlay, lists the sessions there (`session/list`), takes the newest one with content (`blank: false`;
  with the optional pair field `resumeSince` only one with `updatedAt >= resumeSince`), writes the key, then loads DSH's page once and
  clears the back/forward history. Each list attempt waits ≤ 30 s, one retry; `main.log`: `dsh resume: reopened <id>` / `none` /
  `failed (<reason>)` — on failure DSH just opens its own new session. Fallback `{path:"/?token=…"}` (the cookie exists only after
  that load): load, wait ≤ 3 s for DSH's front end to settle, list, write the key, reload once (same bound and log).
- **Agent 執行中 / 待你確認 / 停止 Agent:** in-page `POST /api/session/list` (running sessions) and `session/state`
  (`pendingInput` with `approval` or `question` — Computer Use consent cards are questions) every 2.5 s; 停止 = `session/cancel` for every
  running session. RPC envelope: `{"type":"client-request","rpcId","method","payload":{"args":{…}}}` → `result.ok/value`.
  Verified against DSH 0.3.0-rc.2 on macOS (cookie for a different Host port through a TCP forwarder, resume, approval / question
  pending, cancel, 401 without / with a wrong cookie).
- **電腦狀態:** `AI 組件` = agent + version (update button only for the default agent's target version), `畫面操作` = DSH's Computer
  Use with warnings from real data (Windows 10, `system.captureService = disabled`, ARM = emulated helper) or Windows-MCP; a note when
  the tab runs another agent than the default, or when the customer's program is too old for DSH.
