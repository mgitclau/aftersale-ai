# AfterSale 3.5.0 — engineering spec (shared by controller, controlled, DSH bundle and guard work)

Both ends become **3.5.0**. Product decisions are final (M, 2026-12-15); don't reopen them. Our UI text stays Traditional Chinese (zh-Hant). Real target: Windows 10/11 x64; all testing happens in the Win11 **ARM64** VM, so everything must also work on arm64.

**What 3.5.0 is:** the controlled end can run one of two agents, each a fixed pair — never mixed:
- **DSH mode (new default):** DeepSeek Harness `@deepseek-ai/dsh@0.3.0-rc.2` + DSH's own Computer Use (CU). No Windows-MCP, even on Win10 / ARM / non-DeepSeek models.
- **OpenCode mode:** OpenCode + Windows-MCP, exactly as 3.4.0.

Only 系統設定 changes the default. A customer gets the default **at connect time** (incl. 重新連線); a connected tab keeps its agent until it reconnects. The controlled end downloads only the components of the agent it is asked to run.

Decided and not to be revisited: DSH web UI stays **Simplified Chinese** (no Traditional pack); LibreOffice (Office preview) is **removed** from the bundle; Windows CaptureService disabled → **warning only**, never auto-enable; the AI being able to read DSH's cookie signing key is **accepted** (no work on it). **We do not test Computer Use functionally — M tests it personally**; we only configure it, show its state, and clean up after it.

References (read what applies to you):
- UI: Demo v8 `/Users/m/Desktop/AfterSale/v3.5/Windows售后AI控制中心_远程连接_v8.html` — functions `agentBoxHTML`, `pickAgent`, `setTargetVer`, `cuHint`, `cuProblem`, `screenTxt`, `kindNote`, `verAction`, `doConnect`. Real app = Demo minus demo fakes (no 「新」 badges, no fake chat/consent — the consent card is DSH's own UI).
- Research: `docs/research/dsh.md` (all of it), prototypes `docs/research/dsh-prototype/` (`aftersale.patch.yml`, `aftersale-guard.mjs`, `launch-dsh.ps1`, `mock-llm.py`, `ui-probe.mjs`). DSH source: tag `dsh-v0.3.0-rc.2` of `deepseek-ai/deepseek-harness` (clone it yourself when you need source).
- Existing contract `docs/contract.md`, 3.4.0 spec `docs/spec-3.4.0.md`.

Git: work in `/Users/m/Desktop/AfterSale/V3.5.0` on branch `dev-3.5.0`. Commit on that branch when your brief says so; push only when your brief says so. **Never put any API key or the HWiNFO license key in the repo (it is public).** No model API key is available: use `docs/research/dsh-prototype/mock-llm.py` for model traffic.

---

## 1. Contract changes (all backward compatible; controlled agent updates `docs/contract.md`)

### 1.1 Info
`Info.agents?: ("opencode" | "dsh")[]` — 3.5.0 controlled sends `["opencode","dsh"]`. Absent = older controlled program = OpenCode only.

### 1.2 `POST /session/open`
Body gains optional `"agent": "opencode" | "dsh"` and `"agentVersion": string`. The prefetch after open downloads that agent's components (DSH: the DSH bundle only; OpenCode: OpenCode + Windows-MCP as today) plus the stress bundle. Absent/unknown → `opencode` + manifest default (3.4.0 behaviour).

### 1.3 AgentConfig
`agent?: "opencode" | "dsh"` (absent = `"opencode"`); `targetVersion` is the version **of that agent**. (Fix round) A version this build's manifest does not list for that agent (version skew with an older/newer controller) is **not** refused: the controlled side logs one line and uses that agent's manifest default. (`/agent/update` still answers `400 unknown_version`.)
`model.thinkingFormat?: string | null` (letters, digits, `-`, `_`; else `400 invalid_config`) — DSH only → pi-ai `compat.thinkingFormat`; OpenCode ignores it. `model.reasoningField` is ignored in DSH mode (pi-ai echoes `reasoning_content` by itself).
A config with another agent than the one running → stop the running one completely (incl. its cleanup, §3.6), then start the new one.

### 1.4 Status
- `agent.kind: "opencode" | "dsh" | null` — agent of the stored config, else of the current prefetch, else null.
- `components.dsh: string | null` — installed DSH version (e.g. `"0.3.0-rc.2"`).
- `system.captureService: "ok" | "disabled" | "unknown"` — Windows Graphics Capture service (needed by CU). Read `HKLM\SYSTEM\CurrentControlSet\Services\CaptureService\Start` and every `CaptureService_*` instance's `Start`; any `4` → `disabled`; key missing / unreadable → `unknown`. Cached like other system values. (The VM has it disabled → you will see `disabled` there.)

### 1.5 `POST /agent/pair`
- OpenCode: unchanged `{"path":"/auth/connect/<code>"}`.
- DSH: B itself sends `GET http://127.0.0.1:A/?token=<startup token>` with `Host: 127.0.0.1:P` (P = port of the `Host` header of this `/agent/pair` request; reject anything that isn't `127.0.0.1:<port>`), takes the `Set-Cookie` of the 303, and answers `{"path":"/","cookie":{"name":"dsh-auth-…","value":"v1.…","maxAge":2592000}}`. The token never leaves the customer PC. **This is UNVERIFIED (research Q1 (b)) — verify it in the VM first.** If it cannot work, fall back to `{"path":"/?token=<t>"}`; the controller supports both shapes.

### 1.6 `POST /agent/update`
Body `{"version": "...", "agent"?: "opencode" | "dsh"}`; `agent` defaults to the stored config's agent (else opencode). Version must exist for that agent.

### 1.7 Proxy
Unchanged rules (Host forwarded as is, Origin/Cookie untouched, streaming, WebSocket). DSH needs the WebSocket `/api/remote.mux` and plain `POST /api/*`; it has no SSE.

---

## 2. Manifest + DSH bundle (DSH bundle work)

### 2.1 Bundle
Our own GitHub release in `mgitclau/aftersale-ai`, tag **`dsh-v0.3.0-rc.2-as1`**, assets `aftersale-dsh-0.3.0-rc.2-as1-x64.zip` and `…-arm64.zip`, built by a new workflow `.github/workflows/dsh-bundle.yml` (tag `dsh-v*`; PR paths `components/dsh/**`, `scripts/build-dsh.ps1`, the workflow) — x64 on `windows-2025`, arm64 on `windows-11-arm`, same style as `windows-mcp-bundle.yml` / `scripts/build-windows-mcp.ps1`.
- `components/dsh/package.json` (`"@deepseek-ai/dsh": "0.3.0-rc.2"`, exact) + committed `package-lock.json` (whole tree pinned by integrity).
- Node **v24.24.0** official zip, SHA256 pinned: win-x64 `97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc`, win-arm64 `e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f`.
- `npm ci --omit=dev --ignore-scripts --no-audit --no-fund`; delete `@deepseek-ai/libreoffice-kit-win32-*` and `sherpa-onnx-*`; drop npm/npx/corepack from the Node folder if DSH runs without them.
- Zip layout: `VERSION` (`0.3.0-rc.2-as1 node-24.24.0`), `SOURCES.md` (upstream + source links), `licenses\` (Node, DSH and the licenses npm ships in `node_modules`), `node\node.exe`, `app\package.json`, `app\package-lock.json`, `app\node_modules\…`. The guard plugin is **not** in the bundle (it ships inside the controlled exe, §3.3).
- CI smoke test on both runners: `node.exe app\node_modules\@deepseek-ai\dsh\lib\bin.js --version`, then start `web --no-open --host 127.0.0.1 --port 0` with a throw-away `DSH_HOME` and wait for the `dsh web: http://127.0.0.1:…/?token=` line (≤ 120 s), then kill it. Fail the build otherwise. Record zip size, file count and unzip time in the job summary.

### 2.2 Manifest
```json
"dsh": {
  "default": "0.3.0-rc.2",
  "versions": {
    "0.3.0-rc.2": { "bundle": "as1", "node": "24.24.0",
                    "x64": { "url": "…/dsh-v0.3.0-rc.2-as1/aftersale-dsh-0.3.0-rc.2-as1-x64.zip", "sha256": "…", "size": 0 },
                    "arm64": { … } } }
}
```
A missing/malformed `dsh` entry or a placeholder sha256 (`TBD`) → DSH unavailable (`agent.state = "error"`, detail `DSH 尚未發佈（缺少校驗值）`); never breaks OpenCode. The controller reads the DSH versions for its 目標版本 list.

---

## 3. Controlled (Tauri / Rust)

### 3.1 Components
Download + verify + install the DSH bundle to `%LOCALAPPDATA%\AfterSale\components\dsh\<version>-<arch>` (staging folder → rename; marker with the sha256 like the others; other DSH versions removed after a successful install). It has ~43k files: **show unpack progress** (`解壓 DSH（n%）`), measure it in the VM (research: 40 s with `tar.exe`); `tar.exe` is fine if it is faster than the zip crate. Status detail texts: `下載 DSH 0.3.0-rc.2（45%）`, `解壓 DSH（30%）`, `啟動 DSH…`. The prefetch/agent start decides by agent kind (§1.2, §1.3). Failure never blocks the stress bundle.

### 3.2 Directories and environment
```
%LOCALAPPDATA%\AfterSale\dsh\
  home\     DSH_HOME — kept between connections (session history, like OpenCode's oc\data); at every agent start AND stop
            delete .credentials.yaml, cordis.patch.yml, .env, profiles\, storages\cua_permissions_*.json, AGENTS.md
  agents\   DSH_AGENTS_HOME (always empty)
  docs\     workspace-controller.documentsDirectory → session cwd docs\deepseek-harness\default-workspace (kept)
  tmp\      TEMP / TMP (emptied at stop; stress WorkRoot = tmp\AfterSaleStress, see §3.5)
  work\     process cwd (empty)
  narb\     NARB_NATIVE_CACHE_DIR
  conn-<rand>\  aftersale.patch.yml + aftersale-guard.mjs (written at start, deleted at stop)
```
Env: `DSH_HOME`, `DSH_AGENTS_HOME`, `TEMP`, `TMP`, `NARB_NATIVE_CACHE_DIR`, `DSH_TELEMETRY_DISABLED=1`, `DSH_TELEMETRY_MODE=DISABLED`, `AS_MODEL_API_KEY=<key>`. Remove `SHELL`, `OTEL_*`, every inherited `DSH_*`, `*_API_KEY`, `*_BASE_URL`, `NODE_*`, `NPM_CONFIG_*`, `XDG_*`. Proxy variables: same handling as OpenCode today.

### 3.3 Overlay (`--patch`) generator — new `core/src/dshcfg.rs`, unit-tested
Start from `docs/research/dsh-prototype/aftersale.patch.yml` (VM-verified, t7) and verify every row id against the 0.3.0-rc.2 `--dump-config`. Must contain:
- **Model:** `llm-pi-ai.providers.support` = `{apiKeyEnv: AS_MODEL_API_KEY, api: openai-completions | anthropic-messages, baseURL, compat.thinkingFormat?, models: [{id, contextWindow?, maxTokens?, input: [text] | [text, image]}]}` + `agent-default-model {provider: support, model}`. Anthropic format: strip a trailing `/v1` from baseURL (else `/v1/v1/messages`); OpenAI format: as given. `context`/`maxOutput` null → omit (pi-ai defaults). DSH's own DeepSeek adapter disabled / pointed at a non-existent key env.
- **Permissions:** one preset only (`danger-full-access` + `ask`), named `AfterSale`.
- **Our preset** `preset-aftersale`: `persona.prefix` = system rules (§3.5) + staff 客服規則 (`AgentConfig.rules`) below them; tools pwsh / fs (read, write, edit, apply_patch, glob, grep) / jobs / ask_user_question / todo / `cua_run_code`; `read_image` only when `model.vision`; `instructionFileCandidates: []`, `localInstructionFileCandidates: []`; no skills, web tools, plugin manager, sub-agents, schedules.
- `pwsh-sandbox.pwshPath` = `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` (expanded).
- `workspace-controller.documentsDirectory` = `dsh\docs`; `sandbox-policy.workspaceRoot` = the workspace.
- Disabled: `session-log-deepseek`, `plugin-package-inventory-deepseek`, `plugin-manager` (+ `ui-plugin-manager.registryProbeEnabled: false`), `remote-connection`, staff terminal (`terminal-controller`, `ui-sidebar-terminal`), `open-in-app`, `ui-open-in-app`, web fetch/search rows, `harness-dev-context`, account rows, `hmr`, and — LibreOffice is gone — `office-kit`, `skill-office`, `ui-sidebar-documentpreview`. Pre-set `ui-settings-general.welcomeNoticeVersion` so the preview notice never shows.
- **Computer Use (always on in DSH mode):** `ui-cua {enabled: true, blockSystemInput: true}`, `cua-windows {agentPreset: ptc}` + on arm64 `helperPath` = the x64 helper `app\node_modules\@deepseek-ai\dsh-cua-windows\native\bin\win-x64\dsh-cua-windows.exe` (verify the path in the bundle).
- **Guard plugin:** `insert` row `aftersale-guard`, `name` = absolute path of `conn-<rand>\aftersale-guard.mjs`, config per §4.1 (`rules` = `AgentConfig.danger` in the 3.4.0 order, `defaultAction`, `protectNames: [HWiNFO64_KEY]`, `protectDirs: [<expanded tools.hwinfoDir>]`). The `.mjs` is compiled into the exe (`include_str!`) and written next to the overlay at each start.
- The API key is never in any file. Startup must log no DSH warnings (check stderr in the VM) and the tool list must be exactly the expected one (`--dump-config` / a session's tool list).

### 3.4 Process, readiness, pair, stop (`agent.rs` gets an OpenCode | DSH split; OpenCode path unchanged)
- Launch `<comp>\node\node.exe <comp>\app\node_modules\@deepseek-ai\dsh\lib\bin.js web --patch <conn>\aftersale.patch.yml --no-open --host 127.0.0.1 --port <A>`, cwd `dsh\work`, `CREATE_SUSPENDED | CREATE_NO_WINDOW`, assigned to our kill-on-close Job (no breakaway) before resume, stdin NUL, stdout piped, stderr → `logs\dsh.log`.
- Ready = stdout line `dsh web: http://127.0.0.1:A/?token=<t>` (≤ 120 s: x64 under emulation needs ~15 s, first start longer). **Never log the token**; log `dsh ready on port A in N ms`. Then B exchanges the token for its own cookie (`Host: 127.0.0.1:A`) and calls `POST /api/models/catalog`; `default.provider` must be `support`, else error.
- B keeps that cookie for its own calls: `session/list`, `session/cancel` (RPC envelope: research Q1 "傳輸協議").
- Pair: §1.5.
- Stop: `session/cancel` every running session (≤ 3 s total) → close the Job. (No CTRL_C console tricks: research shows a hard Job close is safe — JSONL is fsynced per append, CU helpers are in our Job.) Then §3.6 cleanup.
- Unexpected exit while running → restart ≤ 3× per config (as OpenCode), then `error`.
- `Status.agent.version` = DSH version; `components.dsh`.

### 3.5 System rules for DSH (persona.prefix; `agentcfg::agents_md` gets a DSH variant, unit-tested)
Same sections and wording as 3.4.0 (基本 / Shell 命令 / 畫面 / 工作方法 / HWiNFO / 壓力測試) with these changes:
- Drop the UTF-8 prefix rule and the 「輸出亂碼就加前綴重跑」 rule (DSH adds the prefix itself); every example command loses the prefix. Keep 「絕對不要猜測或捏造輸出…」.
- **畫面** section for DSH: use `cua_run_code` (Computer Use) only when commands cannot do it; the first time an app is operated the staff must press 允許 in the agent UI — if refused, do not retry that app, use commands or ask the staff to do it on the remote screen; UAC prompts, the lock screen (`SESSION_LOCKED`) or any CU error → tell the staff to operate the remote screen themselves. Text-only model: it cannot see images — read the accessibility tree, never ask for screenshots.
- 「命令被拒絕」 rule mentions DSH's texts: `Blocked by AfterSale policy` and `the user rejected tool`.
- Stress command: `-WorkRoot <expanded %LOCALAPPDATA%\AfterSale\dsh\tmp>\AfterSaleStress` (DSH gives each shell its own private TEMP subfolder, so the WorkRoot must be explicit). Cleanup (contract "Cleanup (3.4.0)") runs `stress-cleanup.ps1` for the OpenCode **and** the DSH WorkRoot — (fix round) the DSH one inside the DSH stop, after the Job is closed and **before** `dsh\tmp` is emptied (the script reads the run's record in the WorkRoot), and at program start before the leftovers cleanup.
- ≤ 120 lines incl. staff rules header. `$DSH_HOME\AGENTS.md` is not written.

### 3.6 Cleanup (DSH)
On agent stop / session end / program start (leftovers): Job closed; (fix round) `stress-cleanup.ps1` for `dsh\tmp\AfterSaleStress` when it exists; then delete `conn-*`; the `home\` items listed in §3.2; empty `tmp\` and `work\`; delete `.ptc-repl-*.js` in the workspace; delete `dsh-cua-windows.log` next to the helper exe(s) in the component folder. Everything else of 3.4.0's cleanup (HWiNFO, stress) unchanged.

### 3.7 Other controlled changes
- `Info.agents`, `Status` fields (§1.4), `/session/open` + `/agent/update` bodies (§1.2, §1.6).
- Customer window texts that name OpenCode become agent-neutral or name the running agent (`ui_line`).
- Version 3.5.0 (`Cargo.toml`, tauri conf). `docs/contract.md`: §1 changes, DSH notes in §2/§3/§5 (topology picture mentions DSH), new manifest entry.
- CI `controlled.yml` also runs the guard plugin's tests (`node --test`).

---

## 4. Guard plugin `controlled/core/assets/dsh/aftersale-guard.mjs` (guard work)

### 4.1 Interface (fixed — the overlay generator relies on it)
Cordis plugin, `export const name = 'aftersale-guard'`, `export const inject = ['tools']`, `export function apply(ctx, config)`. Config:
```yaml
defaultAction: allow | ask            # AgentConfig.defaultAction
rules: [{pattern: '<OpenCode wildcard>', action: allow | ask | deny}, …]   # AgentConfig.danger, in order
protectNames: [HWiNFO64_KEY]          # case-insensitive substrings
protectDirs: ['C:/Users/x/AppData/Local/AfterSale/tools/HWiNFO']           # absolute; \ or / accepted
```
Also export the pure functions (`compile`, `splitCommand`, `decideShell`, `decidePath`) for the tests.

### 4.2 Behaviour
- **deny** through `ctx.tools.guard()` (runs after approval; nothing overrides it); model gets `Blocked by AfterSale policy (danger list: "<pattern>")…`. **ask** through `ctx.on('tools/pre-execute', …, {prepend: true})` returning `{kind: 'ask', reason, displayReason: {en, zh}}` — `zh` in Simplified is fine (DSH UI is Simplified), e.g. `需要确认（危险命令清单：<pattern>）`.
- Wildcards exactly as OpenCode / 3.4.0: `*` any (incl. `/`), `?` one char, whole string, case-insensitive, `\` treated as `/`, `"x *"` also matches bare `"x"`; per evaluated text the **last** matching rule wins, none → `defaultAction`.
- Shell (`pwsh`, `bash`): evaluate the whole command text **and** every sub-command. Splitter: PowerShell-aware — quotes (`'…'`, `"…"` with backtick escapes, here-strings), `;`, `|`, `&&`, `||`, newlines, `&` call operator, script blocks `{…}` / `$(…)` bodies, and nested bodies of `powershell|pwsh [-NoProfile …] -Command|-c "…"` and `cmd /c …` (recursively). `-EncodedCommand` → decode (UTF-16LE base64) and evaluate; undecodable → ask. Result: any deny → deny; else any ask → ask; else allow.
- Protected paths: `read`, `read_image`, `write`, `edit` (`file_path`), `apply_patch` (`input` paths), `glob` / `grep` (`path`, `pattern`, `include` — deny when the root is a protected dir, inside it, or an ancestor whose search could reach it), and shell text containing a protected name or dir (after `\`→`/`, case-insensitive, also with `%VAR%`/`$env:VAR` forms of `LOCALAPPDATA`/`USERPROFILE`/`TEMP` expanded). Deny reason: `Blocked by AfterSale policy (protected file)`.
- `cua_run_code` and other tools: allowed (CU has its own per-app consent).
- Rule compilation once at `apply`; must handle the full built-in danger list (`controller/src/shared/danger-source.json`, ~900 entries) plus 20k synthetic rules with < 5 ms per decision.

### 4.3 Tests
`node --test` suite next to it (no dependencies): wildcard cases from 3.4.0 (`controller/src/shared/danger.js` tests show the patterns used), splitter cases (quotes, nesting, here-strings, encoded commands, aliases are *not* expanded — document that `ri` vs `rm *` is only caught when the alias is listed), path cases (protected dir, ancestor glob, `$env:LOCALAPPDATA\AfterSale\tools\HWiNFO\…`), last-match-wins, defaultAction ask, and a mock `ctx` checking the guard/pre-execute wiring. Optionally run real DSH 0.3.0-rc.2 on the Mac (`npm i` in the scratchpad, `bash` tool there) with `mock-llm.py` to prove the plugin loads and an ask/deny round-trips — **no VM** for this work.

---

## 5. Controller (Electron)

### 5.1 Settings
- `agentKind: 'dsh' | 'opencode'` — default `'dsh'`, also for users upgrading from 3.4.0 (no stored value). `targetVersions: {opencode, dsh}`; migrate the old `targetVersion` into `targetVersions.opencode`. Versions must exist in the manifest (fallback: manifest default).
- 系統設定 → 「Agent 與模型」 card: Demo v8 `agentBoxHTML` at the top — two option cards (DSH · 預設 / OpenCode with the Demo's facts: 畫面操作, 下載量, 介面語言), 目標版本 per agent (DSH with the 預覽版 note), 畫面操作組件 text per agent, 壓力測試工具, 組件來源. Picking an agent saves at once and toasts `之後新連上的客戶改用 X；已連線的 n 台維持原本的 Agent，斷開重連後才換`.
- Model box: Demo v8 `cuHint` line (DSH + DeepSeek V4.1 Flash → ✓ text; DSH + other model → yellow warning; text-only model note). OpenCode mode: no CU hint.
- `providers.json`: optional per-provider `thinkingFormat` (DeepSeek `deepseek`, GLM `zai`) → `model.thinkingFormat` in AgentConfig. Nothing else changes in model resolution (the controlled side strips `/v1` for DSH anthropic).

### 5.2 Connection
- At connect (and 重新連線): read `Info.agents`; kind = `settings.agentKind` if the controlled end lists it, else `opencode` (old controlled program). Store the kind on the Connection; it is fixed until the next connect.
- `session/open` sends `agent` + `agentVersion`; every `PUT /agent/config` for that tab sends `agent` + `targetVersion` of the tab's kind (also when settings are saved later and pushed to connected tabs — the model changes, the kind does not).
- Connect step text for the last step: Status is not known yet while the connect dialog shows it, so until `components.<kind>` is known to be installed: DSH `客戶電腦啟動 Agent（第一次要先下載 DSH 約 180 MB、解壓約 1 分鐘）`, OpenCode `客戶電腦啟動 Agent（第一次要先下載 OpenCode 約 130 MB）`; known installed → `啟動 Agent`.
- DSH view: `POST /agent/pair` → if `cookie` present, `session.cookies.set({url: origin, name, value, path: '/', httpOnly: true, sameSite: 'strict', expirationDate})` in the tab's non-persistent partition, then resume (below) and load `origin + path` once; else load `origin + path` directly. No `oc_locale` cookie, no `sw.js` block, no `ocZoom` (DSH is respo- Resume (PRD 2.3): with the pair cookie, first load `origin + /__as/v1/info` (our own unauthenticated API: same origin → same localStorage, never proxied to DSH; hidden behind the loading overlay, no probe/cancel on it). There, in-page same-origin `POST /api/session/list` (RPC envelope) — ≤ 30 s per attempt, one retry (none after HTTP 401/403) — pick the newest session with `blank: false` by `updatedAt`, and, if the pair answer has `resumeSince` (ms epoch, optional; absent = no restriction; 3.5.0 controlled never sends it, see contract §5), only one with `updatedAt >= resumeSince`. If found, set `localStorage['dsh.sessions.current'] = JSON.stringify({sessionId})`. Then load `origin + path` once and clear the navigation history. Log `dsh resume: reopened <id>` / `dsh resume: none` / `dsh resume: failed (<reason>)` (never tokens or cookie values). Nothing found or failure → DSH opens its own new session. Fallback `{path:"/?token=…"}` (the cookie exists only after that load): load it, wait ≤ 3 s for DSH's front end to settle, list/pick/set as above with the same bound, reload once.rrent one, set `localStorage['dsh.sessions.current'] = JSON.stringify({sessionId})` and reload once. Failure → leave DSH's own new session.
- Probe (Agent 執行中 / 待你確認, every 2.5 s, in-page): `session/list` → running sessions; for each `session/state` → `pendingInput` containing `approval` or `question` counts as pending (CU consent cards are `question`). Same `this.oc` shape so the rest of the UI is unchanged.
- Interrupt button: in-page `session/cancel` for each running session.
- Version update button: offered when the tab's installed version differs from the target version of **its own kind** (Demo v8 `verAction`); sends `POST /agent/update {version, agent}` for that kind.

### 5.3 Workbench (電腦狀態 card)
As Demo v8: `AI 組件` = `<DSH|OpenCode> <version>`; new row `畫面操作` = `DSH 內建 Computer Use` / `Windows-MCP <ver>`, plus for DSH the warnings from `cuProblem` driven by real data — Windows 10 (`system.os.build` < 22000), `system.captureService === 'disabled'` (text from the Demo), arm64 (emulated helper, 未實測); `kindNote` when the tab's kind ≠ `settings.agentKind` (`預設已改為 X，這台斷開重連後才換`); old controlled program → `客戶程式是舊版，不支援 DSH，這台使用 OpenCode`.

### 5.4 Other
Version 3.5.0 (`package.json`). Unit tests for settings migration, kind selection (incl. old controlled), AgentConfig shape per kind, pair-response handling, probe-result parsing. The Demo's simulated chat/consent flows are **not** built (they are DSH's own UI).

---

## 6. Testing (coordinator + test agent)
VM (ARM64) with both ends, mock model (`mock-llm.py` on the Mac via `10.0.2.2`): DSH download/unpack/start (arm64 bundle; x64 bundle under emulation once), pair + cookie through the real RustDesk tunnel, session resume after reconnect, probe states (approval card from a danger-list `ask`), deny, HWiNFO key protection, interrupt, staff 斷開 / timeout / customer 斷開 cleanup (no DSH processes, no `conn-*`, no `.credentials.yaml`, no CU log), switching the default in 系統設定 (connected tab keeps its agent; reconnect switches), OpenCode mode regression, old-controlled fallback (3.4.0 controlled + 3.5.0 controller), `captureService: disabled` warning shown. **Computer Use itself is not tested (M tests it).**

## 7. Release (coordinator)
Tags `controller-v3.5.0`, `controlled-v3.5.0`, bundle tag `dsh-v0.3.0-rc.2-as1`; README download table; root `CHANGELOG.md`; test report `docs/test-report-<date>-v3.5.0.md`.
