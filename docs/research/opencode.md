# OpenCode v2.4.3 作为被控端无头 Agent 的运行与配置调研

- 源码基准：`anomalyco/opencode` tag `v2.4.3`（commit `4e517ca4987fd57daffef1b47dd16c31c165b114`，2026-11-29）。下文 `路径:行号` 都指这个 tag。
- 文档基准：`services/site/src/docs/content/*.mdx`（v2.4.3 的官方文档源）。
- 实测环境：Windows 11 ARM64 虚拟机（10.0.26300，中文系统，PowerShell 5.1，没装 pwsh/git），运行 `opencode-windows-arm64.zip`；模型用 DeepSeek `deepseek-v4-pro`（纯文本）。
- 标记：**[实测]** = 在虚拟机里跑过；**[源码]** = 读源码确认；**UNVERIFIED** = 没验证。

> 先说结论：v2.4.3 是 **V2 架构**，和网上大多数 V1 资料（`opencode.json` 里的 `permission`/`bash`/`mcp.<name>`、`opencode web`、`OPENCODE_SERVER_USERNAME` 等）**不兼容**。下面全部按 V2 写。

---

## 0. 关键结论（会影响方案的）

1. **不需要 Git Bash。** Windows 上 shell 工具默认用 PowerShell（找 pwsh → powershell → Git Bash → cmd），用 `"shell"` 配置能强制指定 powershell.exe 5.1。[实测] 跑出来是 `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe 5.1`。
2. **Web UI 由同一个进程本地提供**（打包在 exe 里），不从 app.opencode.ai 加载。通过一个**换了端口的 TCP 隧道**访问完全正常：页面、Basic 认证、配对 cookie、SSE 实时流都通。[实测，用 SSH -L 模拟 RustDesk 端口转发]
3. **没有 `opencode web` 命令**；用 `opencode serve`。推荐 `serve --stdio`：stdout 输出一行 `{"url":...}`，**关闭 stdin 即优雅退出（约 300ms，pty 守护进程也一起退出）**，并且会把密码从工具子进程的环境变量里删掉。[实测]
4. **中文 Windows 上 PowerShell 输出会乱码**（OpenCode 按 UTF-8 解码，PS 5.1 按 GB2312 输出，非 ASCII 字符变成 `�`，信息丢失）。[实测] 解决：在 agent 规则里要求每条命令以 `[Console]::OutputEncoding=[Text.Encoding]::UTF8;` 开头——[实测] 输出正确，而且这段赋值不会产生权限询问。
5. **危险命令匹配按原始命令文本，不认别名**：`Remove-Item *` 的 deny 拦不住 `rm`/`del`/`ri`…，`rm` 会落到 `ask`。[实测] 名单必须把别名、`cmd /c`、完整路径写法都列上；且官方文档明说"命令推断是尽力而为，优先用窄白名单"。
6. **员工手动执行的命令不受权限规则约束**：Web UI 里的"运行 shell 命令"（`POST /api/session/:id/shell`）和终端（PTY）都不走 permissions。[实测：shell 命令直接执行，没有询问] 危险命令名单只管 AI。
7. **会话级权限可以覆盖配置里的 deny**（session 规则排在最后，最后命中者胜）。真正不能被覆盖的只有 `policies` 里的 `tool.use` deny。所以每条 deny 要**同时写成 policy**。[源码]
8. **自定义模型默认被当成支持图片**（`input: ["text","image"]`）。纯文本模型必须写 `capabilities.input: ["text"]`，否则截图会原样发给模型。写了之后，图片会被替换成"该模型不支持图片输入，请告知用户"。[实测]
9. **API Key 放法有取舍**：`settings.apiKey: "{env:X}"` 会让 key **明文出现在 `/api/config`、`/api/provider`、`/api/model` 返回里** [实测]；改用 `"env": ["X"]` 后 API 里看不到 [实测]，但 key 会被 AI 执行的每条命令继承（`$env:X` 可读）。被控端本机上 key 本质上都拿得到，见风险。
10. **连 `opencode --version` 都会在 `%USERPROFILE%\.local\share\opencode` 等处建目录、写日志**。[实测] 所以每次调用都要先设 `XDG_*` 环境变量。

---

## Q1. 服务端与 Web UI

### 命令与参数
- `opencode serve [--hostname H] [--port P] [--cors ORIGIN]... [--stdio] [--service]`（`packages/cli/src/commands/commands.ts:612-626`）。[实测 `serve --help`]
- 默认 hostname `127.0.0.1`（`packages/cli/src/server-process.ts:72`）。
- 不给 `--port`：从 4096 往上找空闲端口（`packages/server/src/process.ts:175-181`）。文档里 Windows 默认 28894 是"托管后台服务"（`opencode service`）的端口，不是 `serve`。
- 默认模式启动后打印 `server listening on http://127.0.0.1:P`；没设密码时再打印 `server password <随机>`（`server-process.ts:213-215`）。
- `--stdio` 模式：只打印一行 `{"url":"http://127.0.0.1:P"}`，然后等 stdin 关闭就退出（`server-process.ts:214-220, 239-251`）。[实测：关闭 stdin 后 292–331 ms 退出，退出码 0，opencode-pty 守护进程也消失]
- `opencode web` 在 v2.4.3 **不存在**（命令表见 `commands.ts`，只有 `serve`/`pair`/`service` 等）。

### 认证
- 密码：环境变量 `OPENCODE_PASSWORD`（旧名 `OPENCODE_SERVER_PASSWORD` 仍可用）（`packages/cli/src/env.ts:10-13`）；不设就每次随机生成（`server-process.ts:91-96`）。
- 用户名固定 `opencode`，`OPENCODE_SERVER_USERNAME` 已不支持（`packages/server/src/auth.ts:20`；`docs/migrate-v1.mdx:619-630`）。
- 三种凭据都被接受（`packages/server/src/middleware/authorization.ts`）：
  1. `Authorization: Basic base64("opencode:<pw>")`（39-40 行）；
  2. 任意请求的查询参数 `?auth_token=<base64("opencode:<pw>")>`（15、36-38 行）[实测 200]；
  3. 配对得到的会话 cookie `opencode_session_<端口>`（`auth.ts:57-61`），**只在请求没有 Origin 或 Origin 的 host 等于 Host 头时才认**（`authorization.ts:67-74`）。
- 只有"页面导航/非浏览器请求"会收到 `WWW-Authenticate` 挑战，fetch 不会，避免浏览器弹原生登录框（`authorization.ts:46-51`）。
- `--stdio` 模式会在读取后从进程环境删除 `OPENCODE_PASSWORD`（`server-process.ts:85-90`），默认模式**不删**。[实测：默认模式下 AI 执行 `$env:OPENCODE_PASSWORD` 能读到密码；stdio 模式读到空]

### Web UI 来源
- Web UI 资源在构建时打包进 exe（`packages/cli/script/build.ts:76-91`，`packages/cli/src/app-assets.ts:12-24`），由同一进程提供；`/api/*`、`/auth/*`、`/openapi.json` 以外的路径都返回前端文件（`packages/cli/src/services/web-ui.ts:19-29`）。HTML 本身不需要认证，API 需要。[实测：`GET /` 未认证 200 text/html；`/api/info` 未认证 401]
- 前端用 `location.origin` 作为服务器地址（`packages/app/src/runtime/platform/web.ts:49-63`），所以通过隧道的任意本地端口访问都对得上。
- CSP 没有 `frame-ancestors`，也没有 `X-Frame-Options`（`web-ui.ts:85-87`）[实测响应头]。

### 换端口隧道会不会出问题 [实测]
用 Mac 上 `ssh -L 58123:127.0.0.1:47123`（纯 TCP 转发，和 RustDesk 隧道同类）访问：
- `GET /` 200；`POST /api/pair`（Basic）→ `{"code":...,"expires_in":300}`；
- `GET /auth/connect/<code>`（`Accept: text/html`）→ `302 Location: /`，`Set-Cookie: opencode_session_58123=…; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax`（cookie 名用的是**隧道端口**，因为取自 Host 头）；同一个 code 第二次用 → 401（一次性）；
- 只带 cookie → 200；cookie + 同源 Origin → 200；cookie + 其他端口的 Origin → 401；
- 跨站（`Sec-Fetch-Site: cross-site`，Origin evil）→ 403（`packages/server/src/request-site.ts:15-24`）；
- CORS：任何 `http://localhost:*`、`http://127.0.0.1:*`、`*.opencode.ai`、tauri 来源默认放行，再加 `--cors` 列表（`packages/server/src/cors.ts:11-20`）[实测预检 204]；
- SSE `GET /api/event`：收到 `server.connected` 事件和心跳。PTY 终端走 WebSocket（带一次性 ticket），**UNVERIFIED**（但纯 TCP 转发对 WebSocket 无影响）。
- 服务端不校验 Host 头。

### 在 Electron 里嵌入（推荐做法）
1. 控制端主进程经隧道调用 `POST http://127.0.0.1:<隧道端口>/api/pair`（Basic 认证）拿到 code（5 分钟、一次性）。
2. `WebContentsView` 用**非持久分区**（`partition: "oc-<连接ID>"`，不要 `persist:` 前缀）、`contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`，然后 `loadURL("http://127.0.0.1:<隧道端口>/auth/connect/<code>")` → 拿到 HttpOnly cookie 后自动跳到 `/`。
3. `setWindowOpenHandler` 把外链交给系统浏览器或直接拒绝（前端里有很多 opencode.ai 文档/反馈链接）。
4. 断开时 `session.fromPartition(...).clearStorageData()`。用非持久分区还能避免前端的 Service Worker（`sw.js`）和 localStorage 在不同客户、同一隧道端口之间串缓存。
- 备选：`loadURL(".../?auth_token=" + base64("opencode:"+pw))`，前端会读出密码、从地址栏删掉、之后用 Authorization 头（`packages/app/src/entry.tsx:44-50, 84-99`）。缺点是密码进页面内存和导航记录。
- 备选：`session.webRequest.onBeforeSendHeaders` 统一注入 Basic 头，**UNVERIFIED**（WebSocket 升级请求是否被注入没测）。
- 就绪判断：服务刚起来 1–3 秒内 `/api/provider` 可能返回空或短暂出现内置的 `opencode` 免费提供商 [实测]，控制端应轮询 `GET /api/model/default` 直到返回我们的模型再显示面板。

---

## Q2. 配置、隔离、数据目录、联网项

### 配置来源与优先级（低 → 高）[源码 `packages/core/src/config.ts:309-410`，`config/discovery.ts`]
1. 托管 policies（来自系统目录）
2. Console/已连接集成、well-known 文档
3. **全局目录**：`OPENCODE_CONFIG_DIR`，否则 `%XDG_CONFIG_HOME%\opencode`，否则 `%USERPROFILE%\.config\opencode`（`packages/util/src/global-roots.ts:7`，`global.ts:79`；`server-process.ts:39,123`）。这里的 `opencode.json(c)`、`AGENTS.md`、`agents/`、`commands/`、`skills/`、`plugins/` 都会被读。
4. `OPENCODE_CONFIG` 指定的单个文件（`server-process.ts:132`）
5. 从工作目录往上到根目录的各级 `opencode.json(c)`
6. 各级 `.opencode/` 目录
7. `OPENCODE_CONFIG_CONTENT`（内联 JSON，支持 `{env:X}`、`{file:...}` 替换）（`config.ts:313-326`）
8. **系统目录 `%ProgramData%\opencode`**（托管设置，最高）（`discovery.ts:28-33`）

数组（如 `permissions`）按加载顺序拼接；标量取最高层。`policies` 反过来：越"宽"的配置越后评估（`docs/policies.mdx` Precedence 一节）。

### 隔离用户级配置
- `OPENCODE_CONFIG_DIR=<我们的目录>`：替换掉客户的 `~/.config/opencode`。[实测 `debug paths` 显示 config 指向我们的目录]
- `OPENCODE_DISABLE_PROJECT_CONFIG=1`：不读工作目录及上级的 `opencode.json`、`.opencode/`、项目 `AGENTS.md`（`server-process.ts:124-126`）。
- `OPENCODE_DISABLE_CLAUDE_CODE=1`：不读 `~/.claude` 的 skills 和所有 `CLAUDE.md`（`server-process.ts:128-139`）。
- **做不到的**：`%ProgramData%\opencode` 系统目录和 `%USERPROFILE%\.agents`（skills）没有环境变量能关（核心里有 `global:false/system:false` 选项，但 CLI 没接出来：`config.ts:64-74` 对比 `server-process.ts:122-134`）。缓解：启动前检查 `%ProgramData%\opencode` 是否存在；用 policy `skill.use * deny` 去掉所有 skills。
- `home` 仍是真实用户目录（`os.homedir()`），`~` 展开和 `~/.agents` 都基于它。[实测 `debug paths`]

### 数据/缓存目录及搬迁 [实测 `opencode debug paths`]
| 用途 | 默认（Windows） | 环境变量 |
|---|---|---|
| data（SQLite 数据库 `opencode.db`、日志 `log\`、shell 输出 `shell\`、`repos\`） | `%USERPROFILE%\.local\share\opencode` | `XDG_DATA_HOME`；库文件可单独用 `OPENCODE_DB` |
| cache（`bin\`：rg.exe、解出的 `opencode-pty\<版本>\opencode-pty.exe`） | `%USERPROFILE%\.cache\opencode` | `XDG_CACHE_HOME` |
| state（`pty\` 守护进程运行目录、锁） | `%USERPROFILE%\.local\state\opencode` | `XDG_STATE_HOME` |
| config | `%USERPROFILE%\.config\opencode` | `OPENCODE_CONFIG_DIR` / `XDG_CONFIG_HOME` |
| tmp（另外 Bun 会把内嵌原生库解压成 `%TEMP%\.bun-*.node/.dll`，退出后不删） | `%TEMP%\opencode` | `TEMP`/`TMP` |
来源：`packages/util/src/global-roots.ts:4-18`，`global.ts:15-27`，`packages/cli/src/database-path.ts:4-13`。

### 联网项清单与关闭方法
| 项目 | 默认行为 | 关闭/规避 |
|---|---|---|
| 模型目录 models.dev | 内置快照 + 每 5 分钟从 `https://models.opencode.ai` 刷新（`packages/core/src/models-dev.ts:712, 766-771, 913-916`） | `OPENCODE_DISABLE_MODELS_FETCH=1`；或 `OPENCODE_MODELS_PATH=<本地json>` |
| 自动更新 | `serve` **不跑**更新检查（更新器只在 TUI 默认命令里：`commands/handlers/default.ts:76`） | 保险起见全局配置 `"update":"disable"`、`OPENCODE_DISABLE_AUTOUPDATE=1`（`services/updater.ts:608`） |
| 分享 | V2 服务端没有分享接口（协议里无 share 路由），`share` 只是被接受的配置键 | 写 `"share":"disabled"` 无害 |
| 遥测 | 只有设置了 `OTEL_EXPORTER_OTLP_ENDPOINT` 才上报 OTLP（`packages/util/src/observability.ts:22-23`）；CLI 版前端构建没注入 Sentry DSN（`.github/workflows/release.yml:365` 只在桌面版步骤） | 启动时剔除所有 `OTEL_*` 环境变量 |
| ripgrep | 第一次用 grep/glob 时，若 PATH 和 `<cache>\bin\rg.exe` 都没有，就从 GitHub 下载 ripgrep 15.1.0 并校验 SHA256（`packages/core/src/ripgrep/binary.ts:15-54, 121-148`） | **预置** `%XDG_CACHE_HOME%\opencode\bin\rg.exe`（或放在 PATH 里）。有 arm64 版：`ripgrep-15.1.0-aarch64-pc-windows-msvc.zip`，SHA256 `00d931fb5237c9696ca49308818edb76d8eb6fc132761cb2a1bd616b2df02f8e`；x64：`ripgrep-15.1.0-x86_64-pc-windows-msvc.zip`，`124510b9...493a`（完整值见源码 39-53 行） |
| LSP | V2 核心里没有 LSP 实现（只有配置 schema），不会下载语言服务器 | 写 `"lsp": false` 无害 |
| 格式化器 | 不配置就不启用（`config/plugin/formatter.ts:29-31`） | `"formatter": false` |
| 网页搜索 | 内置 Exa/TinyFish 等，TinyFish/Exa 无 key 也能用 | `"websearch": false` + policy `websearch.use * deny` |
| webfetch | 模型主动抓网页 | 权限 `webfetch` 设 `ask` 或 `deny` |
| OpenCode 免费模型（请求发到 opencode.ai） | 未登录时也可用 | `OPENCODE_DISABLE_FREE_MODELS=1` + policy `provider.use * deny` 再只 allow 我们的提供商 [实测有效] |
| 标题生成 | 用**同一提供商**的小模型或主模型（`packages/core/src/session/context.ts:123-157`），不会跑到别家 | — |
| 定时自动化 | 默认开启，agent 还有建定时任务的工具（`packages/core/src/automation.ts:310`） | `"automations": false` |
| 缓存保温 warming | 默认关 | `"warming": false` |
| 快照 | 只在 git 仓库里生效（`packages/core/src/snapshot.ts:131`） | `"snapshots": false` |
| 推送通知中继、iroh 机器互联、OpenTunnel 远程访问 | 只有注册了手机 / 开 machines 实验 / service 模式开 remote 才会联网 | 不用即可 |
| 插件/skills URL/references 仓库/远程 MCP | 只有配置了才会去 npm/GitHub/URL | 不配置；policy `mcp.use`、`skill.use` 收紧 |
| 前端（在控制端的 Electron 里跑） | "关于"页会请求 GitHub 贡献者接口；有若干外链 | 拦截外链 |
[实测] 设好上面的环境变量后，日志里没有任何 download/fetch/models 相关的警告或错误行。完全"零外联"没有抓包验证，**UNVERIFIED**。

---

## Q3. 模型提供商

配置键是 **`providers`（复数）**，模型引用格式 `"<providerID>/<模型键>"`。字段见 `packages/schema/src/config/provider.ts`（`env`、`package`、`canonical`、`settings`、`headers`、`body`、`models.<键>.{modelID,name,capabilities,limit,...}`）。在配置里出现的提供商会被设为 `activation: "enabled"`（`packages/core/src/config/plugin/provider.ts:195`）。

**(a) 自定义 OpenAI 兼容** [实测，DeepSeek 回复正常]
```jsonc
"providers": {
  "support": {
    "name": "Support Model",
    "package": "@opencode/ai/providers/openai-compatible",
    "env": ["OC_MODEL_API_KEY"],                 // 推荐：key 不出现在 API 返回里
    "settings": { "baseURL": "https://api.deepseek.com/v1" },   // 实际请求 = baseURL + "/chat/completions"
    "models": {
      "main": {
        "modelID": "deepseek-v4-pro",
        "name": "DeepSeek V4 Pro",
        "capabilities": { "input": ["text"] },   // 纯文本模型必写
        "limit": { "context": 1000000, "output": 32000 }  // 不写则默认 context 200000
      }
    }
  }
},
"model": "support/main"
```
- 请求路径：`packages/ai/src/protocols/openai-compatible-chat.ts:18`。`baseURL` 写不写 `/v1` 取决于服务商（DeepSeek 两种都行 [实测 `https://api.deepseek.com` 和 `/v1` 都通]）。
- key 另一种写法 `"settings": {"apiKey": "{env:OC_MODEL_API_KEY}"}` 能用，但 key 会明文出现在 `/api/config`、`/api/provider`、`/api/model`。[实测]

**(b) Anthropic 格式**（[源码]，**live 未测 UNVERIFIED**）
```jsonc
"support": {
  "package": "@opencode/ai/providers/anthropic-compatible",
  "env": ["OC_MODEL_API_KEY"],
  "settings": { "baseURL": "https://api.anthropic.com/v1" },   // 必须带 /v1：实际请求 = baseURL + "/messages"
  "models": { "main": { "modelID": "<模型名>", "capabilities": { "input": ["text"] } } }
}
```
- 路径 `packages/ai/src/protocols/anthropic-messages.ts:40`；认证头 `x-api-key`（`packages/ai/src/providers/anthropic-compatible.ts:33`）；要求必须有 baseURL（同文件 37-40 行）。另有 `settings.authToken` 走 Bearer。
- 注意：很多人习惯的 Anthropic 基址不带 `/v1`，这里要求带。DeepSeek 的 Anthropic 端点在目录里登记为 `https://api.deepseek.com/anthropic/v1`。

**(c) 内置 DeepSeek**（[源码]，未 live 测）
- 提供商 ID `deepseek`，读环境变量 `DEEPSEEK_API_KEY`，包 `@opencode/ai/providers/deepseek`；内置目录里有 `deepseek-v4-pro`（纯文本）、`deepseek-v4-flash`/`deepseek-flash`（文本+图片）。用法：`"model": "deepseek/deepseek-v4-pro"`，policy 允许 `deepseek`。
- [实测] DeepSeek `/models` 当前返回：`deepseek-flash`（text+image）、`deepseek-v4-pro`（text）。

**默认模型**：顶层 `"model": "provider/model"`。
**models.dev**：发布构建时把目录快照打进 exe；运行时每 5 分钟拉 `https://models.opencode.ai`，`OPENCODE_DISABLE_MODELS_FETCH=1` 关闭（`server-process.ts:117-121`）。自定义提供商完全不依赖目录。

---

## Q4. 权限

### 结构（V2，**不是** V1 的 `permission.bash`）
```jsonc
"permissions": [ { "action": "shell", "resource": "<模式>", "effect": "allow" | "ask" | "deny" } ]
```
- 匹配：`*` 任意（含 `/`），`?` 单字符，整串匹配；以 ` *` 结尾的模式也匹配不带参数的命令（`git status *` 也匹配 `git status`）。反斜杠统一转成 `/`，**Windows 上大小写不敏感**（`packages/core/src/util/wildcard.ts:4-15`）。
- 顺序：**最后一条命中的规则生效**，不按具体程度（`packages/core/src/permission/policy.ts:78-83`）。所以：先写 `shell * ask`，再写 allow，再写具体 ask，最后写 deny。
- 没有规则命中 → `ask`（`policy.ts:107-109`）。内置默认基线是 `* * allow`（再加 `.env` 读取要问），全局规则追加在后面（`docs/permissions.mdx` Defaults）。
- 一条命令拆出多个子命令时：任一 deny → 拒；否则任一 ask → 问；否则放行（`policy.ts:111-117`）。
- **shell 的 resource 是扫描器拆出来的每个子命令的原始文本**（`packages/core/src/shell/parse.ts:170-262`，`shell/permissions.ts:43-59`）：
  - [实测] `(Get-Process -Id $PID).Path; $PSVersionTable.PSVersion.ToString(); $env:X` → 资源 `Get-Process -Id $PID` 和 `$PSVersionTable.PSVersion.ToString()`（单独的变量表达式、赋值语句不算资源）。
  - [实测] `rm C:\...\dummy.txt` → 资源 `rm C:\...\dummy.txt`，**不会被当成 Remove-Item**。
  - 扫描器分析不了的命令（语法错误、动态执行等）：只要配置里**有任何 shell deny 规则**，就直接报错不执行；否则整条命令作为一个资源去问（`shell/permissions.ts:27-42`）。
- 会话级规则（API 建会话时带的 `permissions`）排在配置规则后面，能覆盖配置里的 deny（`packages/core/src/permission.ts:191-195`）。"始终允许"保存的规则只能把 ask 变成 allow，不能覆盖 deny（`permission/policy.ts:70-76`）。
- **硬拒绝**：`policies` 里的 `{"action":"tool.use","resource":"shell:<模式>","effect":"deny"}` 在所有规则和已保存批准之后执行，谁都覆盖不了（`packages/core/src/config/plugin/policy.ts:99-118`）。

### ask 在 Web UI 里怎么出现、怎么处理
- 前端有"权限栏"，三个按钮：拒绝 / 始终允许 / 允许一次（`packages/app/src/session/requests/session-permission-dock.tsx:16, 52-63`）。
- API：`GET /api/permission/request` 列出待批；`POST /api/session/:sid/permission/:rid/reply`，body `{"decision":"once"|"always"|"reject","message":"可选反馈"}`。[实测]
- "始终允许"会把建议的模式（如 `Get-Process *`、`rm *`）作为项目级 allow 存进数据库，**跨会话、跨重启都有效**；可用 `GET /api/permission/saved`、`DELETE /api/permission/saved/:id` 清理。
- 前端设置里还有"自动批准"开关（默认关，存在浏览器本地）（`packages/app/src/settings/model.tsx:329`）。

### deny 会不会告诉模型 [实测]
- 配置 deny：工具调用失败，模型收到 `{"type":"permission.rejected","message":"Permission denied: shell"}`，**本轮继续**，模型会向用户说明被拒。policy deny 的文字是 `Blocked by configuration policy`（`packages/core/src/managed-policy.ts:19`）。
- 员工点"拒绝"并附反馈：模型收到反馈文本，继续。不附反馈：按源码会终止本轮（`packages/core/src/session/runner/step.ts:351-373`），**UNVERIFIED**。

### 其他工具的权限 action
`read`、`edit`（edit/write/patch）、`glob`、`grep`、`webfetch`（资源=URL）、`websearch`、`subagent`、`skill`、`question`、`external_directory`（默认 allow，即工作目录外的读写**不会问**）、`execute`（Code Mode）、MCP 工具 `<server>_<tool>`（资源恒为 `*`，服务器名里的 `-` 保留）。见 `docs/permissions.mdx` Actions 表。

### 单独禁用某个 MCP 工具
- V2 没有 `tools` 开关表。用权限：`{"action":"windows-mcp_<工具名>","resource":"*","effect":"deny"}`，或整组 `windows-mcp_*`；硬禁用用 policy `tool.use` `windows-mcp_<工具名>:*`；整台服务器用 policy `mcp.use`。
- 工具名规则：`<服务器名>_<工具名>`，除字母数字 `_` `-` 以外的字符换成 `_`（`docs/mcp-servers.mdx` Names）。Windows-MCP 的具体工具名随版本变（例如它自带一个执行 PowerShell 的工具），用 `GET /api/mcp` 查出来再写规则，**名字 UNVERIFIED**。
- **重要**：Windows-MCP 自带的 shell/PowerShell 工具会绕开 OpenCode 的 shell 扫描和危险命令名单，必须 deny 掉，让所有命令走 OpenCode 的 `shell`。

---

## Q5. Windows 上用什么 shell

- 选择逻辑（`packages/core/src/shell/select.ts`）：
  1. 配置里有 `"shell"` → 用它（找不到可执行文件时退回下一步）（190-192 行，123-130 行）；
  2. 否则看环境变量 `SHELL`（183-185 行）；
  3. 都没有 → 依次：PATH 里的 `pwsh` → `powershell` → Git Bash（由 `git.exe` 位置推出，或 `OPENCODE_GIT_BASH_PATH`）→ `%COMSPEC%`/`cmd.exe`（102-115 行，132-139 行）。
  - fish、nu 被排除（14-24 行）。
- **Git Bash 不是必需的。** [实测] 没设 `shell`、去掉 `SHELL` 后默认就是 `powershell.EXE`。
- **风险**：如果客户装了 PowerShell 7，默认会用 pwsh；如果客户环境里有 `SHELL`（Git for Windows/MSYS/Cygwin 常见），会被用成 bash。所以**一定要显式写** `"shell": "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"`（[实测] 生效，PS 5.1.26100），同时启动时删掉 `SHELL`。
- PowerShell 调用参数固定为 `-NoLogo -NoProfile -NonInteractive -Command <命令>`（`select.ts:173-180`）。所以用户 profile 不加载；直接运行 `.ps1` 脚本仍受执行策略限制。
- 命令执行方：`opencode-pty.exe` 守护进程用 `CREATE_NO_WINDOW | CREATE_SUSPENDED` 创建子进程，并把每条命令放进自己的 kill-on-close Job（`packages/process-daemon/src/service/pipe/windows.rs:1-9, 320-333`）；守护进程不可用时退回由 opencode.exe 直接起（`packages/core/src/shell.ts:149-151, 1030`）。
- 工具环境变量：继承 opencode.exe 的环境，再加 `AGENT=1`、`OPENCODE=1`、`OPENCODE_SESSION_ID`（`packages/core/src/tool/plugin/shell.ts:492-496`）。
- **中文编码问题** [实测]：PS 5.1 在中文系统下 `[Console]::OutputEncoding` 是 gb2312，OpenCode 按 UTF-8 读，非 ASCII 全变 `�`（文件名、中文报错都丢）。`chcp 65001` 无效 [实测]；命令前加 `[Console]::OutputEncoding=[Text.Encoding]::UTF8;` 有效 [实测]，且这段不产生权限资源 [实测]。建议写进 agent 规则；或做一个名叫 `powershell.exe` 的小包装程序先 `SetConsoleOutputCP(65001)` 再转调真 PowerShell，作为 `shell` 配置（**UNVERIFIED**）。
- 权限模式如何对 PowerShell 生效：见 Q4（PowerShell 专用扫描器，按子命令原文、大小写不敏感、不展开别名）。

---

## Q6. 规则文本注入
- 推荐：把规则写到 `OPENCODE_CONFIG_DIR\AGENTS.md`（全局指令文件）。[实测：规则里的"暗号"被模型正确回答]
- 也可以：`"instructions": ["C:/.../rules.md"]`（文件、glob 或 URL；`docs/instructions.mdx`）。
- `agents.build.system` 会**替换**提供商的基础提示词（`docs/agents.mdx` System），不建议用来塞规则。
- 注入顺序：agent/提供商系统提示 → Code Mode 说明 → MCP/引用/skill 说明 → 全局与项目 AGENTS.md → 配置的 instructions → 日期环境 → 会话级指令（`docs/instructions.mdx` Ordering）。
- 工作目录：服务进程的 cwd 就是会话默认位置 [实测会话 dir = 启动 cwd]（`packages/server/src/location.ts:59-61`）。建议用一个**空的、非 git 的**专用目录（如 `%LOCALAPPDATA%\<产品>\oc\work`）；AI 用绝对路径操作全盘（`external_directory` 默认放行）。员工在 Web UI 里也能打开别的目录作为项目。

## Q7. 本地 stdio MCP（[源码] schema，Windows-MCP 未实测）
```jsonc
"mcp": {
  "timeout": { "startup": 60000, "catalog": 30000, "execution": 120000 },  // 默认 30s / 30s / 12h
  "servers": {
    "windows-mcp": {
      "type": "local",
      "command": ["<python.exe 或 uv.exe 的绝对路径>", "<参数>..."],
      "cwd": "<目录>",                       // 默认是工作目录
      "environment": { "PYTHONUTF8": "1" },  // 叠加在继承的环境上，支持 {env:X}
      "disabled": false,                     // V2 用 disabled，不是 enabled
      "codemode": false,                     // 直接列出工具（每个工具单独权限），不经 Code Mode
      "protocol": "legacy"                   // Python SDK 老版本会被 auto 探测请求弄退出，OpenCode 会重启它；直接 legacy 省一次
    }
  }
}
```
- Schema：`packages/schema/src/mcp.ts:7-41`、`packages/schema/src/config/mcp.ts:19-22`；探测重启逻辑 `packages/core/src/mcp/client.ts:549-558`。
- MCP 子进程由 opencode.exe 直接起，`windowsHide: true`，关闭时 `taskkill /T /F`（`packages/util/src/cross-spawn-spawner.ts:562-564, 474`）。
- 查看状态/工具：`GET /api/mcp`；运行时增删服务器的实验接口 `/api/experimental/mcp/:server` 存在，用 policy `mcp.use` 只允许我们的服务器。

## Q8. 会话与 Web UI 控制
- Web UI 能新建/切换会话、停止（`POST /api/session/:id/interrupt`）。
- 历史存在 `<data>\opencode\opencode.db`（SQLite）。[实测：重启服务后两个会话、15 条消息都在]
- **重启自动续跑**：服务启动时会自动恢复"上次执行到一半"的会话（至少一次语义，`packages/core/src/session/execution/restart.ts:64-80, 429-451`；`packages/server/src/process.ts:281-284`）。断开前应先对 `GET /api/session/active` 里的会话逐个 interrupt，否则下次连接时 AI 可能自己接着干。
- 员工手动命令：`POST /api/session/:id/shell` 和 PTY 终端**不经过权限检查**。[实测 shell 直接执行]

## Q9. 进程树与停止
[实测] Job 里只有：
```
opencode.exe serve ...
└─ opencode-pty.exe daemon --runtime-dir <state>\opencode\pty --name <uuid>   （detached + windowsHide，但仍留在我们的 Job 里）
   └─ 每条命令的 powershell.exe（守护进程放进自己的嵌套 Job）
MCP 服务器进程（opencode.exe 直接起）
```
- `opencode-pty.exe` 运行时从 exe 里解出到 `<cache>\opencode\bin\opencode-pty\0.6.0-<sha16>\`（`packages/core/src/persistent-pty/binary.bun.ts:8-26`），**没有签名** [实测]；可用 `OPENCODE_PTY_BIN` 指定位置。它被 `spawn(..., {detached:true, windowsHide:true})` 拉起（`persistent-pty/daemon.ts:270-283`），不带 BREAKAWAY，所以仍在我们的 Job 里；拥有者连接断开后守护进程自行停止（`packages/process-daemon/src/ownership.rs:122-131`）。
- 推荐停止顺序：interrupt 活动会话 → 关闭 stdin（`--stdio` 模式下约 0.3 秒优雅退出）→ 等最多 5 秒 → 关闭 Job 句柄（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`，[实测] 关闭后无残留进程）。
- 创建进程用 `CREATE_SUSPENDED | CREATE_NO_WINDOW`，先 `AssignProcessToJobObject` 再 `ResumeThread`；Job 不要给 `BREAKAWAY_OK`。exe 是控制台子系统程序（PE Subsystem = Windows CUI），不加 `CREATE_NO_WINDOW` 会弹黑框。
- 残留文件（不是进程）：`%TEMP%\.bun-*.node/.dll`、`<cache>\bin\opencode-pty\`、`<data>\shell\*.out`、`<state>\pty\<uuid>\`。把 TEMP 和 XDG 都指到我们的目录就能整体清理。

## Q10. 发布包
| 资产 | zip 大小 | zip SHA256（GitHub SHA256SUMS，本地下载复核一致） | 内容 | exe 大小 | exe SHA256 |
|---|---|---|---|---|---|
| opencode-windows-x64.zip | 132,301,057 | `4b78df40b66b70bb1f7c02690294d4a0467c38f4563b2f35309b402bc77ad92d` | 仅 `opencode.exe` | 278,918,024 | `fe1f4ea81aae4936aa0c0a8f83c921fe8284aedc50ab23e64c987e2c65b00f1a` |
| opencode-windows-x64-baseline.zip | 132,301,056 | `a065b729123d395d0d25816bc950e90b09008a2ed48cbce397f019b2711a1a53` | 仅 `opencode.exe` | 278,918,024 | `83759ca32a92e7b3f1cfad7082fbb2a707abf4dc9bc3ac93be2229682d607423` |
| opencode-windows-arm64.zip | 125,112,258 | `60318d6b6eaf8d5d11d76553452fe0fa516b4c1068843344ab13550b4afb7651` | 仅 `opencode.exe` | 256,120,712 | `58bca229c6f9054042412cedbd85165903c5a4cd915ec19dc2c836b16b401a23` |
- 下载地址：GitHub `https://github.com/anomalyco/opencode/releases/download/v2.4.3/<资产>`；官方镜像 `https://opencode.ai/files/bin/2.4.3/<资产>`（字节一致，本次网络下比 GitHub 快约 60 倍）。注意 `latest` 已是 **2.4.5**（2026-12-04），务必用带版本号的地址。
- `opencode.exe --version` → `opencode v2.4.3`。[实测 arm64]
- 是 Bun 1.4.4 编译的单文件程序（`release.yml:187,198`）；x64-baseline = Bun 的 baseline 版，给不支持 AVX2 的老 CPU（`packages/cli/script/build.ts:41-54, 262-274`）。安装器可用 `IsProcessorFeaturePresent(PF_AVX2_INSTRUCTIONS_AVAILABLE)` 选包。
- 签名：`opencode.exe` 有效 Authenticode 签名，签名者 "Anomaly Innovations, Inc"（[实测 arm64]）；解出的 `opencode-pty.exe` 无签名。
- 运行时依赖：主程序导入表只有 kernel32/ntdll/bcryptprimitives/api-ms-win-core-synch（其余系统 DLL 延迟加载）。内嵌的 `fff_c.dll` 和 iroh 库依赖 `VCRUNTIME140.dll`，但 fff 在 Windows 上默认关闭（`server-process.ts:146-149`），iroh 只在 machines 实验开启时加载（`packages/server/src/handlers/machine.ts:268-300`）→ 我们的用法**不需要 VC++ 运行库**、不需要 WebView（[源码+PE 分析]）。
- 最低 Windows 版本：OpenCode 未声明；Bun 官方要求 Windows 10 1809+（**UNVERIFIED** for 1.4.4）；解压 ripgrep 用到 System32 的 `tar.exe`（Windows 10 1803+，`ripgrep/binary.ts:91`）。

## Q11. 图片
- Web UI 支持附件（选择/粘贴/拖入），图片 PNG/JPEG/GIF/WebP（`docs/attachments.mdx`）。
- 对不支持图片的模型：用户附件和**工具结果里的图片**（如 MCP 截图）都被替换成文字 `ERROR: Cannot read "<名>" (this model does not support image input). Inform the user.`（`packages/core/src/session/model-request.ts:147-161` 及其后 `replaceMedia` 对 toolResult 的处理）。[实测：附 PNG 给 deepseek-v4-pro，模型回复"我看不到这张图"]
- 前提是模型能力写对：自定义模型的默认能力是 `input: ["text","image"]`（`packages/schema/src/model.ts:94`），纯文本模型必须写 `"capabilities": {"input": ["text"]}`。
- Windows-MCP 建议关掉视觉/截图输出（给纯文本模型没用，只占上下文）。

---

## 推荐 `opencode.json`（作为 `OPENCODE_CONFIG_CONTENT` 传入；也可写成 `OPENCODE_CONFIG_DIR\opencode.json`）

> 已在 VM 用基本同构的配置实测：provider/model、policies、permissions（allow/ask/deny）、shell、AGENTS.md 规则均生效。MCP 部分未实测。

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "model": "support/main",
  "default_agent": "build",
  "shell": "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",

  // 关掉一切非必要功能/外联
  "update": "disable",
  "share": "disabled",
  "snapshots": false,
  "formatter": false,
  "lsp": false,
  "automations": false,
  "websearch": false,
  "warming": false,

  // 规则正文放在 OPENCODE_CONFIG_DIR\AGENTS.md；这里也可以额外列文件
  "instructions": [],

  "providers": {
    "support": {
      "name": "Support Model",
      "package": "@opencode/ai/providers/openai-compatible",   // Anthropic 格式改 "@opencode/ai/providers/anthropic-compatible"，baseURL 带 /v1
      "env": ["OC_MODEL_API_KEY"],
      "settings": { "baseURL": "https://api.deepseek.com/v1" },
      "models": {
        "main": {
          "modelID": "deepseek-v4-pro",
          "name": "DeepSeek V4 Pro",
          "capabilities": { "input": ["text"] },
          "limit": { "context": 1000000, "output": 32000 }
        }
      }
    }
  },

  "mcp": {
    "timeout": { "startup": 60000, "catalog": 30000, "execution": 120000 },
    "servers": {
      "windows-mcp": {
        "type": "local",
        "command": ["C:\\ProgramData\\<产品>\\windows-mcp\\<启动程序>.exe", "<参数>"],
        "cwd": "C:\\ProgramData\\<产品>\\windows-mcp",
        "environment": { "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8" },
        "codemode": false,
        "protocol": "legacy"
      }
    }
  },

  // 硬性限制：会话规则、"始终允许"都覆盖不了
  "policies": [
    { "action": "provider.use", "resource": "*", "effect": "deny" },
    { "action": "provider.use", "resource": "support", "effect": "allow" },
    { "action": "integration.connect", "resource": "*", "effect": "deny" },
    { "action": "websearch.use", "resource": "*", "effect": "deny" },
    { "action": "mcp.use", "resource": "*", "effect": "deny" },
    { "action": "mcp.use", "resource": "windows-mcp", "effect": "allow" },
    { "action": "skill.use", "resource": "*", "effect": "deny" },
    // 危险命令名单里每条 deny 都同步写一条（示例）
    { "action": "tool.use", "resource": "shell:Remove-Item *", "effect": "deny" },
    { "action": "tool.use", "resource": "shell:rm *", "effect": "deny" },
    { "action": "tool.use", "resource": "shell:del *", "effect": "deny" },
    { "action": "tool.use", "resource": "shell:Format-Volume *", "effect": "deny" },
    { "action": "tool.use", "resource": "windows-mcp_<PowerShell工具名>:*", "effect": "deny" }
  ],

  // 顺序 = 优先级（最后命中者胜）：宽 ask → allow → 具体 ask → deny
  "permissions": [
    { "action": "shell", "resource": "*", "effect": "ask" },

    // allow（只读、安全）
    { "action": "shell", "resource": "Get-ChildItem *", "effect": "allow" },
    { "action": "shell", "resource": "Get-Process *", "effect": "allow" },
    { "action": "shell", "resource": "Get-Service *", "effect": "allow" },
    { "action": "shell", "resource": "ipconfig *", "effect": "allow" },

    // ask（命中 allow 后仍要问的）
    { "action": "shell", "resource": "Get-ChildItem *-Recurse*", "effect": "ask" },
    { "action": "shell", "resource": "Stop-Process *", "effect": "ask" },
    { "action": "shell", "resource": "Restart-Service *", "effect": "ask" },

    // deny（含别名与变体）
    { "action": "shell", "resource": "Remove-Item *", "effect": "deny" },
    { "action": "shell", "resource": "ri *", "effect": "deny" },
    { "action": "shell", "resource": "rm *", "effect": "deny" },
    { "action": "shell", "resource": "rmdir *", "effect": "deny" },
    { "action": "shell", "resource": "rd *", "effect": "deny" },
    { "action": "shell", "resource": "del *", "effect": "deny" },
    { "action": "shell", "resource": "erase *", "effect": "deny" },
    { "action": "shell", "resource": "cmd *", "effect": "deny" },
    { "action": "shell", "resource": "cmd.exe *", "effect": "deny" },
    { "action": "shell", "resource": "*/cmd.exe *", "effect": "deny" },   // 反斜杠在匹配前会被转成 /
    { "action": "shell", "resource": "Invoke-Expression *", "effect": "deny" },
    { "action": "shell", "resource": "iex *", "effect": "deny" },
    { "action": "shell", "resource": "Format-Volume *", "effect": "deny" },

    // 其他工具
    { "action": "edit", "resource": "*", "effect": "ask" },
    { "action": "webfetch", "resource": "*", "effect": "ask" },
    { "action": "subagent", "resource": "*", "effect": "deny" },
    { "action": "execute", "resource": "*", "effect": "deny" },   // 去掉 Code Mode（JS 运行时自带 fetch）；影响未实测
    { "action": "windows-mcp_*", "resource": "*", "effect": "allow" },
    { "action": "windows-mcp_<PowerShell工具名>", "resource": "*", "effect": "deny" }
  ]
}
```
控制端下发的危险命令名单 → 生成规则的建议：`action=deny` 的条目同时进 `permissions`（放最后）和 `policies`（`shell:` 前缀）；`ask` / `allow` 只进 `permissions`，ask 放在 allow 之后。

`OPENCODE_CONFIG_DIR\AGENTS.md`（每次连接写、断开删）示例开头：
```md
# 规则（由控制端下发）
- 每条 shell 命令都以 `[Console]::OutputEncoding=[Text.Encoding]::UTF8;` 开头。
- ……（控制端下发的规则正文）
```

---

## 启动命令与环境变量

```
<安装目录>\opencode.exe serve --stdio --hostname 127.0.0.1 --port <A>
cwd = %LOCALAPPDATA%\<产品>\oc\work            （空目录，非 git）
CreationFlags = CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT
→ AssignProcessToJobObject(KILL_ON_JOB_CLOSE, 不允许 breakaway) → ResumeThread
stdin = 管道（连接期间保持打开）；stdout = 管道（读第一行 JSON 得到 url）；stderr = 日志文件
```
| 变量 | 值 | 作用 |
|---|---|---|
| `OPENCODE_PASSWORD` | 每次连接随机 32 字节 base64url | 服务密码（stdio 模式读后从工具环境删除） |
| `OPENCODE_CONFIG_CONTENT` | 上面的 JSON | 本次连接的全部配置，不落盘 |
| `OPENCODE_CONFIG_DIR` | `%LOCALAPPDATA%\<产品>\oc\conn-<id>\config` | 放 `AGENTS.md`；隔离用户全局配置 |
| `XDG_DATA_HOME` | `%LOCALAPPDATA%\<产品>\oc\data` | 会话库、日志 |
| `XDG_CACHE_HOME` | `%LOCALAPPDATA%\<产品>\oc\cache` | 预置 `cache\opencode\bin\rg.exe` |
| `XDG_STATE_HOME` | `%LOCALAPPDATA%\<产品>\oc\state` | pty 守护进程运行目录 |
| `XDG_CONFIG_HOME` | `%LOCALAPPDATA%\<产品>\oc\xdgcfg` | 兜底 |
| `TEMP` / `TMP` | `%LOCALAPPDATA%\<产品>\oc\tmp` | 收拢 Bun 解压的原生库（注意：AI 执行的命令也会继承这个 TEMP） |
| `OPENCODE_DISABLE_PROJECT_CONFIG` | `1` | 不读工作目录上级的配置/AGENTS.md |
| `OPENCODE_DISABLE_CLAUDE_CODE` | `1` | 不读 `~/.claude` |
| `OPENCODE_DISABLE_MODELS_FETCH` | `1` | 不拉 models.opencode.ai |
| `OPENCODE_DISABLE_FREE_MODELS` | `1` | 隐藏 OpenCode 免费模型 |
| `OPENCODE_DISABLE_AUTOUPDATE` | `1` | 保险（serve 本来不检查） |
| `OC_MODEL_API_KEY` | 控制端下发的 key | 供 `providers.support.env` 使用 |
| 删除 | `SHELL`、`OTEL_*`、`OPENCODE_*`（上表以外）、`DEEPSEEK_API_KEY`/`OPENAI_API_KEY`/`ANTHROPIC_API_KEY` 等 | 防止被选成 bash、外发遥测、意外激活别的提供商 |

连接流程：
1. 写 `conn-<id>\config\AGENTS.md`；启动；读 stdout 第一行。
2. 轮询 `GET /api/model/default`（Basic）直到返回 `providerID == "support"`（约 2–4 秒）。
3. 清理残留的"始终允许"：`GET /api/permission/saved` → 逐个 `DELETE`（如果保留历史库）。
4. 控制端经隧道 `POST /api/pair` → WebContentsView 打开 `/auth/connect/<code>`。

断开流程：
1. `GET /api/session/active` → 逐个 `POST /api/session/<id>/interrupt`。
2. 关闭 stdin，等 ≤5 秒；关闭 Job 句柄（杀掉整棵树）。
3. 删除 `conn-<id>` 目录和 `tmp`；按产品策略决定是否保留 `data`（会话历史）。

VM 里用 PowerShell 复现时用的写法（`ProcessStartInfo` + `EnvironmentVariables` + `RedirectStandardInput`，C# P/Invoke 建 Job）见本目录 `scripts/t14body.ps1`、`scripts/jobutil.ps1`。

---

## 风险与未决问题
1. **API Key 在客户机上本质可读**：`env` 方式下 AI 执行的命令都能读到 `$env:OC_MODEL_API_KEY`；`{env:}`/`{file:}` 写在 settings 里又会出现在 API 返回里。客户本人（同一用户）也能读进程环境/内存。建议用每次连接签发的短期 key，或在公司侧做代理转发真实 key。
2. **中文乱码**：PS 5.1 + 中文系统默认 GB2312 输出，靠规则让模型加 UTF-8 前缀（已实测有效）；模型忘加时输出会丢字。包装程序方案未验证。
3. **危险命令名单只能尽力而为**：按原文匹配、不认别名、`cmd /c`/`powershell -Command "..."`/`Start-Process`/脚本文件内部都看不见。建议默认 `ask` + 窄白名单，deny 只当兜底。
4. **员工侧绕过**：Web UI 的手动 shell 和终端不受权限约束；"始终允许"会写入数据库长期有效；前端有"自动批准"开关。
5. **系统目录 `%ProgramData%\opencode` 无法屏蔽**，若客户机上有，会以最高优先级覆盖我们的设置。`~/.agents` 的 skills 也会被发现（已用 `skill.use` policy 去掉）。
6. **重启自动续跑**：断开前不 interrupt，下次启动 AI 会自动接着执行。
7. **opencode-pty.exe 未签名、运行时落盘到缓存目录**，可能被 AppLocker/WDAC/杀软拦截；被拦时 OpenCode 退回直接起子进程（源码），未实测。Bun 还会往 TEMP 解压 DLL。
8. **启动初期 1–3 秒**提供商列表不稳定（可能为空或短暂出现 OpenCode 免费模型），要做就绪检查。
9. **版本漂移**：V2 迭代很快（2.4.5 已发布），配置键和行为随版本变；固定版本 + SHA256 是必要的。
10. **UNVERIFIED 清单**：Windows-MCP 实际接入与工具名；Anthropic 格式 live 调用；内置 deepseek 提供商 live 调用；在 Electron 里实际渲染 Web UI；WebSocket（终端）经 RustDesk 隧道；x64/x64-baseline 实机运行；"拒绝不带反馈"是否终止本轮；最低 Windows 版本；完全零外联（未抓包）。

## VM 实测记录（摘要）
- 下载/校验：arm64 zip SHA256 与 GitHub 一致；`--version` = `opencode v2.4.3`；仅运行 `--version` 就在 `%USERPROFILE%` 下建了 `.local\share\opencode` 等目录（测试后已删除）。
- 服务：`serve --hostname 127.0.0.1 --port 47123`（Job 内）→ `GET /` 200、`/api/info` 未认证 401/Basic 200/`auth_token` 200；`/api/config/shell` 列出 powershell、cmd。
- 隧道（Mac `ssh -L 58123→47123`）：配对、cookie、Origin 检查、跨站 403、CORS 预检、SSE 全部符合预期。
- DeepSeek（deepseek-v4-pro）：shell 走 PowerShell 5.1；ask → API 批准 → 执行；`Remove-Item` → deny、文件未删；`rm` → ask → 带反馈拒绝 → 模型收到反馈；AGENTS.md 规则生效；图片附件被替换为不支持提示；`[Console]::OutputEncoding=UTF8;` 前缀无询问且中文正确。
- 进程：Job 内只有 `opencode.exe` 和 `opencode-pty.exe`；关 Job 后无残留；`--stdio` 关 stdin 0.3 秒退出且守护进程同时退出；重启后会话与消息仍在。
- 清理：VM 内所有测试进程已结束；`C:\research\opencode\rt*`、`dl` 已删；`%USERPROFILE%` 下由本次 `--version` 产生的 opencode 目录已删；仅保留 `C:\research\opencode\bin\opencode.exe`（arm64 v2.4.3）。Mac 侧 http.server 与 SSH 隧道已关闭。DeepSeek key 只以环境变量形式进入 VM 进程，没有写入任何文件。
