# DeepSeek Harness (DSH) v0.3.0-rc.2 作为被控端 Agent 的运行与配置调研

- 源码基准：`deepseek-ai/deepseek-harness` tag `dsh-v0.3.0-rc.2`（commit `3c8592f5417a5cb74e52832ac656260f3a3b58ee`，2026-12-14）。下文 `路径:行号` 都指这个 commit；`npm:包名@版本 路径:行号` 指 npm 包里的文件（不在仓库里）。
- 发布基准：npm `@deepseek-ai/dsh@0.3.0-rc.2`（2026-12-14T08:54Z 发布，`latest` 和 `next` 两个 dist-tag 都指向它；tarball `shasum f19e4255471072c554905f569602cefe385b07e6`，`integrity sha512-BJ0uIr5IzKTt3ngON6wwzl1SNTTmU4PMFmPO3lpaxOGgfk7Mrk765Xie+Wptmm7lK9wWVs004+iVaTmuPkAM/A==`）。
- 实测环境：Windows 11 ARM64 虚拟机（26H2 / 26300.9974，简体中文系统，PowerShell 5.1，系统代码页 GB2312，未装 pwsh/git/.NET SDK，Defender 实时保护关闭），Node `v24.24.0`（官方 zip），`npm install` 装出的 DSH；ARM64 原生和 x64 Node（仿真）各测一遍。模型用 Mac 上的脚本化假模型（`dsh-prototype/mock-llm.py`，OpenAI / Anthropic 两种格式）；**没有真实 API key，真实模型的行为都没测**。浏览器侧用 Mac 上的 headless Chrome（经 `ssh -L` 换端口隧道，模拟 RustDesk 隧道）。
- 标记：**[实测]** = 在虚拟机里跑过；**[源码]** = 读源码确认；**UNVERIFIED** = 没验证。
- 原型文件：`dsh-prototype/`（启动器、配置骨架、守卫插件、假模型、UI 探针、截图），见文末。

> 先说结论：DSH 能顶替 OpenCode，Web UI、认证、隧道、会话 API、PowerShell 5.1、中文输出、规则注入、进程收尾都能用。**但它没有"按命令文本 allow/ask/deny"的权限规则，也不能按路径禁止读文件**——危险命令名单和 HWiNFO 金钥保护必须由我们自己写一个 DSH 插件来做（原型已在 VM 跑通）。

---

## 0. 关键结论（会影响方案的）

**没有发现推翻方案的硬阻碍。下面两件是"不做就不能上线"的前置工作：**

- **A. 危险命令名单 + HWiNFO 金钥保护要自己写插件。** DSH 的权限只有两个开关：沙箱模式（`read-only` / `workspace-write` / `danger-full-access`）和审批策略（`ask` / `never`），没有按命令文本的规则，也没有按路径的读权限。我们写了一个约 130 行的 Cordis 插件 `aftersale-guard.mjs`：deny 用 `ctx.tools.guard()`（在所有审批之后执行，谁都推翻不了），ask 用 `tools/pre-execute` 返回 `{kind:'ask'}`，网页里就出现"等待审批 / 允许一次 / 拒绝"卡片。用 `--patch` 从绝对路径加载，[实测] 生效。正式版要补单测和更好的 PowerShell 拆分（现在是简单按 `; | && ||` 拆）。
- **B. 必须用我们生成的覆盖层把默认行为全部改掉。** 不改的话：工作区会建在客户的 `文档\deepseek-harness\default-workspace`，而且 `workspace-write` 模式会**永久改这个文件夹的 ACL**（加 Everyone 拒绝项和低完整性标签）[实测]；命令以低完整性运行，做不了管理员操作 [实测]；发给 `*.deepseek.com` 的请求默认附带**整个会话日志**（`session-log-deepseek.enabled` 默认 true）[源码]；模型能用 `web_fetch`、`plugin_manager`、子 agent、定时任务等 32 个工具 [实测]。骨架 `dsh-prototype/aftersale.patch.yml` 已在 VM 用假模型验证：只剩 13 个工具、单一权限预设、我们的工作区、无警告启动 [实测]。

其余结论：

1. **版本**：钉 `0.3.0-rc.2`。它是 npm `latest`，也是第一个能用配置开启 Computer Use、npm 里附带已签名 x64 helper 的版本。GitHub Release 没有二进制附件（API `assets: []`），唯一发行渠道是 npm → 我们必须像 Windows-MCP 一样自己打包。
2. **离线包可行**：官方 Node zip + `npm ci --omit=dev` 装好的 `node_modules`，每个架构一个 zip。ARM64 原生和 x64 都能跑 [实测]。npm 11 默认不跑的 4 个安装脚本在 Windows 上都不需要 [实测]。体积：含 Node，ARM64 245.0 MB，去掉 LibreOffice 后 177.0 MB；x64 去掉 LibreOffice 后 190.6 MB [实测]。约 4.3 万个文件，比 OpenCode（单个 exe，zip 125–132 MB）大很多。
3. **Web UI**：`node bin.js web --patch <覆盖层> --no-open --host 127.0.0.1 --port A`，stdout 打印一行 `dsh web: http://127.0.0.1:A/?token=<令牌>`。UI 全部本地提供，没有 CDN 请求，没有 Service Worker，没有 CSP/X-Frame-Options [实测]。**经换端口隧道完全可用**：Host 校验接受任何端口上的 127.0.0.1，Cookie 按浏览器看到的 `host:port` 命名 [实测]。
4. **认证**：每个进程一个随机启动令牌（不能用环境变量指定），`GET /?token=` 换成 30 天、HttpOnly、SameSite=Strict 的签名 Cookie。令牌在进程生命周期内**可重复使用**（不是一次性）[实测]。没有 Cookie 时首页和 API 都是 401，跨站、异源、错误 Host 都是 403 [实测]。**风险**：Cookie 签名密钥明文存在 `$DSH_HOME\.credentials.yaml`，AI 的 shell 能通过 `$env:DSH_HOME` 读到 [实测]，见 Q13。
5. **Shell**：Windows 上只有 `pwsh` 工具，`pwsh-sandbox.pwshPath` 可以强制用 `powershell.exe` 5.1 [实测]。DSH **自己在每条命令前加 UTF-8 前缀**，中文 Windows 上 `Write-Output 中文`、`cmd /c echo 中文` 都正确 [实测] → 3.4.0 规则里"每条命令加 UTF-8 前缀"那条要删掉。
6. **规则注入**：放在 `$DSH_HOME\AGENTS.md` 的内容会作为 `<system-reminder>` **用户消息**发出，并带一句"不得凌驾 system/用户指令"[实测]，效力较弱。用预设里的 `persona.prefix` 则进入 **system prompt** [实测] → 系统规则放 persona。
7. **Computer Use**：用配置开启（`ui-cua.enabled: true`）[实测]。npm 包只附带 win-x64 helper（.NET Framework 4.8，已签名）。ARM64 原生 Node 要用 `helperPath` 指向这个 x64 helper，它在仿真下能启动，`listApps` / `findApps` 可用 [实测]。helper 的两个进程（含 `CREATE_BREAKAWAY_FROM_JOB` 起的 shared-server）**都留在我们的 Job 里**，关 Job 就全部结束 [实测]。**本 VM 的 `CaptureService` 被禁用，所以 `getCapabilities` / `getApp` 直接失败（0x80070422），没能走到截图和应用授权卡片** [实测]。官方只支持 Win11 x64；helper 要求 Win10 19041 以上 [源码]。授权方式是网页里的"允许 / 拒绝 / 记住"卡片；`DSH_CUA_CONSENT` 只对 `cua-mcp` profile 有效 [源码]。
8. **会话控制**：HTTP API 是 `POST /api/<命名空间>/<方法>`。用 `session/list`、`session/state`（`running`、`pendingInput: ["approval"|"question"]`）判断"执行中 / 待你确认"，用 `session/cancel` 中断 [实测]。历史是 fsync 过的 JSONL，重启后还在；**重启不会自动续跑**（续跑插件默认关）[实测]。打开指定会话的方法：设 `localStorage['dsh.sessions.current']` 后重新加载 [实测]。
9. **停止**：没有 `--stdio`，也不会因为 stdin 关闭而退出。优雅退出是对它的（隐藏）控制台发 CTRL_C（`AttachConsole` + `GenerateConsoleCtrlEvent`），0.6–6 秒后退出码 130 [实测]。直接关 Job 也安全：所有进程都结束，日志每次追加都 fsync [实测/源码]。
10. **模型**：OpenAI 兼容和 Anthropic 格式都支持（pi-ai 路由），key 只用环境变量名（`apiKeyEnv`），任何 API 返回里都看不到 key [实测]。名字含 `KEY` 的环境变量会被从工具进程里删掉 [实测]。`reasoning_content` 自动回传 [实测]。**Anthropic 格式的 baseURL 不能带 `/v1`**，否则请求变成 `/v1/v1/messages` [实测]。DeepSeek 自带适配器走 Anthropic 协议，并附带匿名用户 ID 头和插件清单 [实测]。
11. **界面语言只有简体中文**（另有英、日、德等），没有繁体；浏览器语言是 zh-TW 时显示简体 [实测]。手机布局断点 767px，官方验收下限 390px；560/780 px 宽度下对话、审批卡片、输入框都正常 [实测]，不需要 OpenCode 那样的缩放补丁。

---

## Q0. 版本与打包

### 钉哪个版本
- 钉 **`@deepseek-ai/dsh@0.3.0-rc.2`**（git tag `dsh-v0.3.0-rc.2`）。理由：
  - npm `latest` / `next` 都指向它；
  - 它是第一个能用配置开启 CU（"内置插件配置"）、在 npm 里附带**已签名** CU helper、提供 `cua-mcp` 模板的版本（Release 说明）；
  - 0.3.0-rc.1 是 0.3.0 系列的大版本更新，rc.2 只是修复。
- 版本号还是 0.x 预览版，几乎每个版本都有不兼容变更（`docs/upgrade-guide/` 下有 20 多份迁移说明）→ 固定版本 + lockfile + 我们自己 zip 的 SHA256，升级当作一次开发任务。
- Node 要求 `^24.22.3 || >=26.13.1`（`package.json` engines）。建议 **Node v24.24.0**（Krypton LTS，2026-12-07 安全版）。
  - `node-v24.24.0-win-x64.zip` SHA256 `97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc`
  - `node-v24.24.0-win-arm64.zip` SHA256 `e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f`
  - [实测] 在 VM 下载后哈希一致。备选 v26.15.0（`879421a4…7f53` / `bc314197…f32b`）。
- GitHub Release：`gh release view` 显示 `assets: []`，只有 GitHub 自动生成的源码包。"每个 release 3 个附件"这个说法核对不到。桌面安装包由 `apps/desktop/scripts/upload-target.ts` 上传到别处，不在 GitHub 上。

### 依赖与原生模块
- `npm install --package-lock-only --os=win32 --cpu=x64` 解析出 738 个包 [实测]。
- 有原生代码或平台包的：

| 包 | 用途 | win32-x64 | win32-arm64 | 备注 |
|---|---|---|---|---|
| `node-pty@1.2.0-beta.15` | 终端 PTY | 包内 prebuilds | 包内 prebuilds | 安装脚本只检查 prebuild 是否存在 |
| `koffi@3.1.1` + `@koromix/koffi-win32-*` | FFI | ✓ | ✓ | 可选依赖 |
| `@img/sharp-win32-*` | 图片缩放 | ✓ | ✓ | 17 MB |
| `@vscode/ripgrep-win32-*` | glob/grep | ✓ | ✓ | 安装时就装好，运行时不下载 |
| `node-addon-require-builtin-win32-*-msvc` | 原生 require | ✓ | ✓ | 首次运行会复制到 `%LOCALAPPDATA%`，见 Q2 |
| `@deepseek-ai/libreoffice-kit-win32-*` | Office 预览 / office 技能 | 186 MB | 178.5 MB | 单个 `dsoffice.exe` |
| `sherpa-onnx-win-x64` | 语音识别（实验） | 23 MB | **无** | 只在可选语音插件里用 |
| `@deepseek-ai/node-addon-system-*` | — | **无 win32 包** | **无** | 只有 darwin/linux 平台包，Windows 上不加载（[实测] 能正常运行） |
| `@deepseek-ai/dsh-cua-windows` | CU helper | `native/bin/win-x64` | **无** | x64 helper 可以在 ARM64 上仿真运行，见 Q7 |

- npm 11.21（Node 24.24 自带）**默认不跑安装脚本**，列出了 4 个（`dsh-subprocess-local` 的 chmod、`koffi` 的 prebuild 检查、`node-pty` 的 prebuild 检查、`protobufjs` 的版本提示）。脚本内容见 `npm:@deepseek-ai/dsh-subprocess-local@0.3.0-rc.2 scripts/ensure-spawn-helper.mjs`、`npm:node-pty@1.2.0-beta.15 scripts/prebuild.js`。[实测] 不跑这些脚本，DSH 在 ARM64 和 x64 上都正常运行 → 打包时用 `--ignore-scripts`。
- 跨架构安装：没有必须执行的安装脚本，所以理论上可以在任意 runner 上用 `npm ci --os=win32 --cpu=x64|arm64` 装出另一架构（lock 解析 [实测]，产物 UNVERIFIED）。稳妥做法和 Windows-MCP 一样：x64 在 `windows-2025` 上装，arm64 在 `windows-11-arm` 上装。

### 体积 [实测]
| 内容 | ARM64 | x64 |
|---|---|---|
| `node_modules` 解压后 | 609.1 MB / 43,274 个文件 | 645.7 MB / 43,281 个文件 |
| Node 目录（解压） | 93.9 MB | — |
| zip（Node + 全部依赖） | **245.0 MB** | 约 260 MB（估算） |
| zip（去掉 `libreoffice-kit-win32-*`） | **177.0 MB** | **190.6 MB** |
| `npm install` 时间（VM 网络） | 225 s | 208 s（x64 Node 仿真） |
| 解压 / 删除时间（177 MB 的 zip，`tar.exe`，VM 里 Defender 关着） | **40 s / 17 s** | — |

- 去掉 LibreOffice 后，`office-kit` / `skill-office` / `ui-sidebar-documentpreview` 这几行要在覆盖层里禁用（UNVERIFIED：没测删掉之后的启动日志）。
- 文件数多（4.3 万个），客户电脑上开着 Defender 实时保护时，解压和首次启动会比 VM 慢，UNVERIFIED。

### 打包建议（对应 `scripts/build-windows-mcp.ps1` 的做法）
1. 仓库里放一个 `components/dsh/package.json`（`"@deepseek-ai/dsh": "0.3.0-rc.2"`）和一次性生成的 `package-lock.json`。lock 里每个包都带 integrity，相当于整棵依赖树都钉死了。
2. CI（每个架构各一次）：
   - 下载 Node zip 并校验 SHA256；
   - `npm ci --omit=dev --ignore-scripts --no-audit --no-fund`；
   - 删掉 `libreoffice-kit-win32-*` 和 `sherpa-onnx-*`；
   - 放入 `aftersale-guard.mjs`；
   - zip → Release `dsh-v0.3.0-rc.2-as1` → manifest 写 `url/sha256/size`。
3. 被控端的解压位置：`%LOCALAPPDATA%\AfterSale\components\dsh\<版本>-<arch>\{node\,app\}`。

### 运行时联网项与关闭方法
| 项目 | 默认 | 关闭 |
|---|---|---|
| 会话 OTel 遥测（只在用户主动反馈时上传会话片段，发往 `dsh-otel-collector.deepseeksvc.com`，带匿名 ID） | 开（`FEEDBACK_ONLY`）（`packages/bundle/base/cordis.patch.yml:216-246`） | 环境变量 `DSH_TELEMETRY_DISABLED=1`（任何非空值都算）和/或 `DSH_TELEMETRY_MODE=DISABLED` |
| 产品分析（Product analytics） | 只在 profile 名为 `desktop` 时开（`packages/bundle/web-app/cordis.patch.yml:41-58`） | 不用 desktop profile 即可 |
| **会话日志上传** `dsh_session_log` | 开，只对 `*.deepseek.com` 主机（`packages/session/session-log-deepseek/src/index.ts:70,239-241`） | 覆盖层 `session-log-deepseek: {enabled: false}` |
| 插件清单 `dsh_plugin_packages`（放在模型请求体里） | 开（DeepSeek 自带适配器）[实测：请求体里有这个字段] | `plugin-package-inventory-deepseek: {enabled: false}` |
| 请求头 `x-deepseek-harness-user-id` / `-session-id` | DeepSeek 自带适配器一定会带（`packages/llm/llm-deepseek/src/adapter.ts:158-159`）[实测] | 关不掉 → 改用 pi-ai `openai-completions` 路由 |
| web_search / web_fetch | 预设里开着（`packages/bundle/base/cordis.patch.yml:489-533`；standard 预设 `:120-124`） | 用自己的预设（不放 `tool-web`），并禁用 `web-fetch-http` / `web-deepseek-api` / `web-search-deepseek` 这几行 |
| 插件页探测 npm 源（registry.npmjs.org / npmmirror） | 开（`packages/client/ui-plugin-manager/src/index.ts:27,53`） | `ui-plugin-manager: {registryProbeEnabled: false}` |
| 插件安装（pnpm / git） | 只在用户或模型通过 `plugin_manager` 操作时才会发生 | 禁用 `plugin-manager` 这一行；`plugin_manager` 工具本身靠我们的预设不放 `tool-plugin-manager` 去掉 [实测] |
| DeepSeek 账号登录 / 平台通知 | 只在登录后才联网 | 禁用 `deepseek-account`、`llm-deepseek-account`、`ui-settings-account`、`ui-account-notifications` |
| 远程连接（二维码 / 登录链接 / 设备配对） | 已挂载 | 禁用 `remote-connection` |
| 更新检查 | `dsh web` 里没找到（桌面版有 `apps/desktop-host/src/update-tasks.ts`） | — |
| 前端 | 资源全部本地提供（KaTeX 字体打包在 `apps/web/katex-fonts.ts`）[实测：headless Chrome 50 个请求全部是 127.0.0.1] | 外链（飞书反馈表单 `__DSH_CONTACT_CONFIG__`）只在点击时打开，Electron 里统一拦截外链即可 |

[实测] 设好上述环境变量后，空闲时 node 进程只有 127.0.0.1 的连接（`Get-NetTCPConnection` 快照）。完全"零外联"没有抓包验证，UNVERIFIED。

---

## Q1. Web 服务与 UI

### 启动
- `node.exe <app>\node_modules\@deepseek-ai\dsh\lib\bin.js web --patch <覆盖层.yml> --no-open --host 127.0.0.1 --port <A>` [实测]
  - `--patch` 这类启动器参数要写在应用参数前面（`apps/cli/src/args.ts:84-86`）。
  - `--host` 只接受一个具体的本机地址，`0.0.0.0` 这类通配地址会被拒绝；`--port 0` 由系统选端口（`docs/cli-help.md` 中 `dsh web` 一节）。不写 `--port` 时默认 3080（`packages/bundle/web-app/cordis.patch.yml:206-207`）。
- **就绪信号**：所有插件加载完、启动审计通过后，stdout 打印一行 `dsh web: http://127.0.0.1:A/?token=<43 字符 base64url>`（`packages/bundle/web-app/src/index.ts:228-264`）。警告和错误写到 stderr。
  - [实测] 启动耗时：ARM64 原生约 6 秒（第二次启动），x64 Node 仿真首次约 15 秒。
- 没有 `serve --stdio` 那样的模式，也不会因为 stdin 关闭而退出（停止方法见 Q9）。

### 认证模型（`packages/host/authentication-token/src/browser-auth.ts`）
1. **启动令牌**：每个进程随机 32 字节，查询参数名是 `token`（`:21, 114-120`）。不能用环境变量指定，只能从 stdout 读。
   - 进程活着时**可以重复使用** [实测：同一个 token 第二次请求也是 303]。
   - 只有 `GET /` 带 `?token=` 才会换 Cookie，其他路径带 token 一律 401（`:406-431`）。
2. **换 Cookie**：`GET /?token=<t>` → `303 Location: ./` + `Set-Cookie: dsh-auth-<base64url(sha256(authority))>=v1.<payload>.<hmac>; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict`（`:247-256, 433-475`）。
   - authority 取自 Host 头，也就是**隧道端口**。[实测] Cookie 的 payload 里是 `"authority":"127.0.0.1:58123"`。
3. **验 Cookie**：签名必须对、authority 必须等于本次请求的 Host、没过期（`:569-581`）。
   - 签名密钥保存在 `$DSH_HOME\.credentials.yaml` 的 `client-connection/browser-session` 记录里，**明文 YAML**（`packages/bundle/base/cordis.patch.yml:113-118`）。
   - 同一个 DSH_HOME 重启后，旧 Cookie 仍然有效 [实测]。
4. **Host / Origin 篱笆**（`packages/client/connection/src/api-request-trust.ts:121-151`）：Host 必须是 loopback（**任何端口**）、绑定地址或 `--trusted-host` 列出的地址；有 Origin 时必须和 Host 完全一致；`Sec-Fetch-Site: cross-site` 一律拒绝。
5. 静态资源 `/assets/*`、`/plugins/*` 不需要认证；首页 `/` 和 `/api/*` 需要。
6. `--public-url` 只改打印出来的地址，**不授予任何信任**；`--trusted-host` 只放行非 loopback 的 Host（`packages/bundle/web-app/src/startup.ts:67-68`）。我们走 127.0.0.1，两个都不需要。
7. 还有一种 API 登录 `GET /connect?token=`：拿到 v2 Cookie，然后走 `/api/remote.mux`（`browser-auth.ts:484-518`）。我们用不到。

### 经换端口隧道 [实测，Mac `ssh -L 58123:127.0.0.1:47900`]
- `GET /` 无 Cookie → 401；错误 token → 401；正确 token → 303 + Cookie；带 Cookie 的 `GET /` → 200 text/html（50 KB）。
- API：带 Cookie、Origin 同源 → 200；不带 Cookie → 401；Origin 是 `127.0.0.1:9999` → 403；`Sec-Fetch-Site: cross-site` → 403；`Host: evil.example:58123` → 403。
- headless Chrome 打开登录 URL：303 之后 UI 正常加载，建立 WebSocket `ws://127.0.0.1:58123/api/remote.mux`，共 50 个请求全部是 127.0.0.1，`navigator.serviceWorker.getRegistrations()` 返回 0。
- 响应头里没有 CSP、X-Frame-Options、frame-ancestors [实测]。

### 传输协议
- **一元 RPC**：`POST /api/<ns>/<method>`，请求体 `{"type":"client-request","rpcId":"<任意>","method":"<ns>/<method>","payload":{"args":{<参数名>:…}}}`，返回 `{"type":"server-response","result":{"ok":true,"value":…}}`（`packages/client/connection/src/rpc-schema.ts:35-47`；`docs/api-gateway.md`"运行时调用"一节）。
  - `args` 的字段名就是方法的参数名，多一个少一个都会报 `gateway/arguments-invalid`。例如 `session/list` 要写 `{"_request":{}}`，`session/state` 要写 `{"request":{"sessionId":…}}` [实测]。
- **实时流**：`/api/remote.mux` WebSocket（多路复用的流和推送，带 Cookie）。纯 TCP 隧道对 WebSocket 没有影响 [实测]。
- 没有 SSE。

### 打开就进入会话、预设工作区
- 第一次加载（localStorage 是空的）时，前端自己调用 `workspace/initializeDefault` + `session/create`，直接进入带输入框的"新会话"页 [实测]，不需要 OpenCode 那样的 BUG-9 补丁。
- 当前会话记在 `localStorage['dsh.sessions.current'] = {"sessionId":"…"}`。[实测] 写入这个键再 `location.reload()`，就打开指定的会话。PRD 要求重连后继续原会话，做法如下：
  - 控制端用 `session/list` 取最近一个不是空白的会话（`blank:false`，按 `updatedAt` 排序）；
  - `executeJavaScript` 写入上面那个键，然后 reload。
- 前端没有 URL 路由（`packages/client` 里没有用 `pushState` 做路由）。
- **工作区**：默认是 `<Documents>\deepseek-harness\default-workspace`（`packages/api/workspace-controller/src/default-directory.ts:37-77`）。
  - 用 `workspace-controller.config.documentsDirectory` 改到我们的目录（`packages/api/workspace-controller/src/index.ts:39-44, 60-63`）[实测：会话 cwd 变成 `C:\dsh-research\t3\docs\deepseek-harness\default-workspace`]。
  - 员工不用选工作区，也看不到客户的文档目录。

### "预览版说明"弹窗
- 第一次打开会弹出，点"继续"后写入 profile 补丁 `ui-settings-general.config.welcomeNoticeVersion: 2026-09-28.1` [实测]。
- 覆盖层预先写好这个值，就不会再弹 [实测]。

### 在 Electron 里嵌入（建议做法）
1. B（被控端程序）启动 DSH 时从 stdout 读出 token。
2. `POST /__as/v1/agent/pair` 有两种做法：
   - (a) 直接返回 `{"path":"/?token=<t>"}`，控制端 `loadURL("http://127.0.0.1:P/?token=…")`，DSH 回 303 并种 Cookie，Cookie 名按 `127.0.0.1:P` 计算 [实测：Chrome 里可行]。缺点是 token 可以重复使用，会留在控制端内存和导航历史里。
   - (b) **更好的做法**：B 自己向 A 发 `GET /?token=…`，并带上 `Host: 127.0.0.1:P`（P 取自这次 `/agent/pair` 请求的 Host 头），把拿到的 Set-Cookie 名和值返回给控制端；控制端用 `session.cookies.set({httpOnly:true, sameSite:'strict'})` 写进分区，再 `loadURL('/')`。这样 token 从不离开被控端（UNVERIFIED：方案 b 没有实际跑过，但签发逻辑只看 Host 头，见 `browser-auth.ts:152-161`）。
3. 非持久分区、`sandbox`、`contextIsolation` 照旧。不需要 OpenCode 那样拦截 `sw.js`。
4. `setWindowOpenHandler`：外链（飞书反馈、DeepSeek 文档）交给系统浏览器或直接拒绝。
5. 断开时 `clearStorageData()`。下次连接 localStorage 是空的，所以要按第 2 节写入会话键。

---

## Q2. 配置、隔离、数据目录

### 环境变量与目录 [实测 + 源码]
| 作用 | 默认 | 改法 |
|---|---|---|
| 数据根（profiles、会话、存储、凭据、匿名 ID、技能、AGENTS.md） | `%USERPROFILE%\.dsh`（`packages/util/home-paths/src/index.ts:12-18,70-72`） | `DSH_HOME` |
| 共享根（`AGENTS.md`、`skills\`） | `%USERPROFILE%\.agents`（`home-paths/src/index.ts:27,151-153`） | `DSH_AGENTS_HOME` → 指到一个空目录 |
| 临时文件（`dsh-spill-*`、`dsh-subprocess-*`、`dsh-acl-*`、`dsh-shell-*`、`dsh-office-kit-*`） | `os.tmpdir()` | `TEMP`/`TMP`（**必须在工作区外**，`packages/sandbox/sandbox-local/src/index.ts:453-462`） |
| 原生 `.node` 缓存 | `%LOCALAPPDATA%\node-addon-native-custom-loader\native-cache`（`npm:node-addon-native-custom-loader@0.1.10 lib/index.js:32-42`） | `NARB_NATIVE_CACHE_DIR=<我们的目录>` [实测：设了之后 `%LOCALAPPDATA%` 下不再出现]；或 `NARB_DISABLE_NATIVE_CACHE=1` |
| 工作区（会话 cwd） | `文档\deepseek-harness\default-workspace` | 覆盖层 `workspace-controller.documentsDirectory` |
| 沙箱工作区根 | `process.cwd()`（`packages/bundle/base/cordis.patch.yml:262-266`） | 覆盖层 `sandbox-policy.workspaceRoot`；进程 cwd 设成我们的空目录 |
| CU helper 日志 | helper exe 旁边的 `dsh-cua-windows.log`（安装目录里）[实测 20 KB] | 无配置项 → 把 helper 放在我们可以删的组件目录里 |
| `.env` | 会读 `<cwd>\.env` 和 `$DSH_HOME\.env`（`packages/credentials/credentials-local/src/index.ts:1-10`） | cwd 用空目录，DSH_HOME 用我们的目录 |

`$DSH_HOME` 里的内容 [实测]：
- `profiles\web\{package.json, cordis.yml, cordis.patch.yml, pnpm-workspace.yaml}`：第一次运行时生成；UI 的设置改动写进这里的 `cordis.patch.yml`；
- `.credentials.yaml`：Cookie 签名密钥、UI 里保存的 key；
- `.anonymous-user-id`：只在用 DeepSeek 自带适配器时生成；
- `sessions\<cwd 编码>\<sessionId>\session.v4.jsonl.zstd`；
- `storages\workspace.json`、`storages\session_projcache\…`、`storages\cua_permissions_<hash>.json`；
- 附件在 `attachments\`（源码）。

[实测] `dsh --version` 什么都不写。`web --dump-config` 只在 `DSH_HOME` 里建 profile 文件。整轮测试下来，用户目录里只多了 `node-addon-native-custom-loader`（已用 `NARB_*` 解决）和没改工作区之前建的 `文档\deepseek-harness`。

### 配置分层（后面的覆盖前面的；同一行的 `config` 是**整块替换**，不是合并）
1. bundle 补丁：`@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`（含 `cua.patch.yml`、`presets/*.patch.yml`）。
2. profile 补丁 `$DSH_HOME\profiles\web\cordis.patch.yml`：UI 写这里。
3. home 补丁 `$DSH_HOME\cordis.patch.yml`。
4. 每个 `--patch <文件>`，按命令行顺序。
5. `DSH_TELEMETRY_DISABLED` 非空时，最后追加一个"禁用遥测"补丁。

依据：`packages/boot/app-boot/src/profile-context.ts:75-85`；`vendor/include/src/patch.ts:154-169`。

- 补丁格式：顶层 YAML 数组，每项是 `- id: <行>` 加上 `config:` / `disabled:` / `name:`，或者 `- insert: [...]`。文件为空会报错，要写 `[]`。
- YAML 里**没有** `${env:X}` 语法，只能写 `!!js process.env.X`。**不要**用这种方式把 key 写进配置。
- 被 `--patch` 覆盖的行，配置编辑器会拒绝修改（`docs/subsystems/boot.md:182`）→ 我们钉住的项，员工在 UI 里改不动。
- **UI 能写的东西**：模型提供商、默认模型、key（写进 `.credentials.yaml`，**而且文件里的 key 优先于环境变量**，`credentials-local/src/index.ts:638-646`）、插件开关、预设。所以 **DSH_HOME 必须每次连接新建、断开时删除**。
- 配置热加载：base 默认开着 `hmr`（会监视补丁文件）→ 覆盖层里禁用 `hmr` [实测：禁用后无警告]。
- `--dump-config` 打印合成后的完整树 [实测：web profile 共 1419 行，238 行插件]，`!!js` 表达式不求值。

---

## Q3. 模型提供商

### 推荐统一用 pi-ai 路由（`llm-pi-ai` 行）[实测]
```yaml
- id: llm-pi-ai
  config:
    providers:
      support:
        apiKeyEnv: AS_MODEL_API_KEY          # 只写环境变量名
        api: openai-completions              # 或 anthropic-messages
        baseURL: https://api.deepseek.com    # openai-completions 会自己加 /chat/completions
        compat: { thinkingFormat: deepseek } # 可选：思考开关的写法；zai=GLM
        models:
          - { id: deepseek-v4-pro, contextWindow: 1048576, maxTokens: 65536, input: [text] }
- id: agent-default-model
  config: { provider: support, model: deepseek-v4-pro }
```
- 字段（`docs/config-catalog.md` 中 `dsh-llm-pi-ai` 一节；`packages/llm/llm-pi-ai/src/config.ts:300-325`）：
  - 路由级：`apiKeyEnv`、`api`（`openai-completions` | `openai-responses` | `anthropic-messages` | `google-generative-ai`）、`baseURL`、`headers`、`compat.*`（`maxTokensField`、`supportsDeveloperRole`、`thinkingFormat`、`requiresReasoningContentOnAssistantMessages`…）、`defaultContextWindow`（1M）、`defaultMaxTokens`（128k）、`defaultInput`（`[text]`）；
  - 每个模型：`contextWindow`、`maxTokens`、`input`、`reasoningEfforts`。
- [实测] 用假模型跑通了以下请求格式：
  - `openai-completions` + `baseURL http://…/v1` → `/v1/chat/completions`；
  - `baseURL` 不带 `/v1` → `/chat/completions`；
  - **`anthropic-messages` + `baseURL …/anthropic/v1` → `/anthropic/v1/v1/messages?beta=true`（重复了 /v1）** → Anthropic 格式的 baseURL 要去掉 `/v1`（MiniMax 写 `https://api.minimax.io/anthropic`）。注意 `controller/src/shared/providers.json` 里的 anthropic 地址都以 `/v1` 结尾，是为 OpenCode 写的，DSH 用时要去掉；
  - 自带 DeepSeek 适配器 `baseURL …/anthropic` → `/anthropic/v1/messages`。
- **reasoning_content**：pi-ai 的 `openai-completions` 路由会自动把收到的 `reasoning_content` 放回后续的 assistant 消息 [实测：有没有 `compat.thinkingFormat` 都一样，4/4 条 assistant 消息都带]。3.4.0 的 `reasoningField` 配置在 DSH 里**不需要**。
- 换模型时，DSH 会给模型发一条"[model changed: …]"说明 [实测]。

### DeepSeek 自带适配器（`llm-deepseek` 行，路由 ID `deepseek-official`）
- 走 **Anthropic Messages 协议**，默认 `https://api.deepseek.com/anthropic`（`packages/llm/llm-deepseek/src/config.ts:125`）。
- `apiKeyEnv` 默认是 `DEEPSEEK_API_KEY`；不写 `baseURL` 时会读 `DEEPSEEK_BASE_URL`。
- [实测] 请求带 `thinking:{type:enabled}`、`output_config:{effort:high}`、`dsh_plugin_packages`（我们装了哪些插件）、头 `x-deepseek-harness-user-id`（匿名 UUID）和 `x-deepseek-harness-session-id`。对 `*.deepseek.com` 还会附带会话日志（源码）。
- 结论：**我们不用它**，DeepSeek 也走 pi-ai `openai-completions`。覆盖层把它的 `apiKeyEnv` 指到一个不存在的变量，免得读到客户环境里的 `DEEPSEEK_API_KEY`。

### 各预设怎么映射
| 预设 | 写法 |
|---|---|
| DeepSeek | `openai-completions`，`https://api.deepseek.com`，可选 `compat.thinkingFormat: deepseek` |
| Kimi | `openai-completions`，`https://api.moonshot.ai/v1`（UNVERIFIED：真实接口没测） |
| GLM | `openai-completions`，`https://api.z.ai/api/paas/v4`，`compat.thinkingFormat: zai`（pi-ai 内置 `zai` 目录默认是 coding 端点，所以要显式写 baseURL）（UNVERIFIED） |
| MiniMax | `anthropic-messages`，`https://api.minimax.io/anthropic`（**不带 /v1**）（UNVERIFIED） |
| 自定义 | 按 `format` 选 `api`；openai 格式原样使用员工填的地址，anthropic 格式去掉末尾 `/v1` |

- **key**：只经环境变量 `AS_MODEL_API_KEY` 传入。
  - `credentials/describe` 只返回 `{configured:true, source:"env"}`；`settings/describe`（50 KB）、`models/catalog` 里都**没有 key** [实测，在返回里搜 key 值]。
  - 工具子进程的环境会删掉名字匹配 `/KEY|PASSWORD|SECRET|TOKEN/i` 的变量（`packages/subprocess/subprocess/src/index.ts:54`）→ AI 执行 `$env:AS_MODEL_API_KEY` 得到空 [实测]。
  - 和 OpenCode 一样，同一用户的进程仍能从 node 进程内存里读到 key，见风险。
- **纯文本 / 图片**：pi-ai 写 `input: [text]` 或 `[text, image]`（没写时默认 `[text]`）；自带适配器写 `inputModalities`。

---

## Q4. 权限

### DSH 原生只有两个开关 [源码]
- **沙箱模式**：`sandbox-policy.mode`，取值 `read-only` / `workspace-write` / `danger-full-access`（`packages/sandbox/sandbox-policy/src/index.ts:140-145`；base `:262-266`，默认取 `DSH_PERMISSION_MODE`，否则 `workspace-write`）。
- **审批策略**：`approval.policy`，取值 `ask` / `never`（`packages/interaction/user-approval/src/index.ts:171-172`）。
- **预设**：`permission.config.presets` 把上面两个开关打包成名字，加上 `defaultPreset`（`packages/interaction/permission-presets/src/index.ts:200-216`）。
- **没有任何按命令文本或按工具的规则。** 只有"沙箱拦下了，模型申请提权"时才会出现审批（`packages/sandbox/sandbox/src/escalation.ts:223-279`）。
  - `workspace-write` + `ask`：普通命令**不问**，直接在低完整性令牌下执行 [实测：`whoami /groups` = Low Mandatory Level]；
  - `danger-full-access` + `ask`：原生的话**什么都不会问**。

### `workspace-write` 不适合我们 [实测]
- 命令在 Low IL 下运行，即使 DSH 是管理员身份也一样 → 改服务、HKLM、系统文件全都会失败。
- 首次使用时会永久修改工作区目录的 ACL（`icacls` 看到 `Everyone:(CI)(DENY)(DC)`、一个能力 SID 的写权限、`Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)`），而且不会撤销（`packages/sandbox/sandbox-windows-acl/src/index.ts:33-43`）。
- → 用 **`danger-full-access` + `ask` 单一预设**，再由我们的插件决定 ask/deny [实测：批准后命令以 High Mandatory Level 运行（DSH 是管理员身份时）]。

### 我们的守卫插件（`dsh-prototype/aftersale-guard.mjs`）[实测]
- 挂在两个扩展点：
  - `ctx.on('tools/pre-execute', (exec, next) => …, {prepend:true})`，返回 `{kind:'ask', reason, displayReason:{en, zh}}`（`packages/core/tools/src/events.ts:18`，`contracts.ts:481-485`）；
  - `ctx.tools.guard(exec => reason | undefined)`：只能拒绝，而且在**审批之后**执行，"谁都推翻不了"（`contracts.ts:509-517`，`packages/core/tools/src/index.ts:583-600`）。
- 加载方式：`- insert: [{id: aftersale-guard, name: 'C:/…/aftersale-guard.mjs', config: {…}}]`。npm 安装版也能用绝对路径加载 `.mjs` [实测：`pluginInventory/list` 显示 `file:///C:/dsh-research/aftersale-guard.mjs active`]。
- 匹配规则沿用 3.4.0：
  - OpenCode 通配符：`*`、`?`、整串匹配、不分大小写、`\` 转成 `/`、`x *` 也匹配不带参数的 `x`；
  - 最后命中的规则生效；
  - 按 `; | && ||` 和换行拆成子命令，任何一个 deny 就拒绝，否则任何一个 ask 就问；
  - 没命中的用 `defaultAction`。
- 实测结果：

| 调用 | 结果 |
|---|---|
| `Get-Process …`（规则 ask） | 网页出现审批卡片"等待审批 / 需要确认（危险命令清单：Get-Process *）/ 拒绝 / 允许一次"；`session/state.pendingInput = ["approval"]`；侧栏会话显示"待审批"；点"允许一次"后执行 |
| `Remove-Item …`、`Get-Date; rm …`（规则 deny） | 不执行；模型收到 `Error: Blocked by AfterSale policy (danger list: "rm *")…`，本轮继续 |
| `ri …`（名单里没有这个别名） | **照样执行，文件被删**——和 3.4.0 一样，只能尽力而为，名单要把别名列全 |
| `read` 读 `…\HWiNFO\HWiNFO64_KEY.txt` | 拒绝 |
| `Get-Content …HWiNFO64_KEY.txt`，或用字符串拼接的路径 | 拒绝（路径里有受保护的目录） |
| `glob` 以受保护目录的上级为根、`grep` 指向受保护目录 | 拒绝（DSH 的 glob 用 `--no-ignore --hidden`，3.4.0 那种 `.ignore` 文件对它无效，`packages/fs/tool-fs-search/src/glob.ts:116-126`） |
| 员工点"拒绝" | 模型收到 `Error: the user rejected tool "pwsh"`，本轮继续 |

- 审批界面只有"允许一次 / 拒绝"，**没有"始终允许"**（`ApprovalOutcome = 'allowed-once'|'rejected'|'cancelled'|'unavailable'`，`packages/interaction/user-approval/src/types.ts:32`）→ 不需要像 3.4.0 那样每次启动清理已保存的批准。
- 会话级批准推翻不了 deny（guard 在审批之后执行）。只配一个预设，员工也就没有"完全访问 / 不问"可以切（界面上只显示"AfterSale"）[实测]。
- 权限覆盖范围：`pwsh` 的 `command`；`read`/`write`/`edit` 的 `file_path`；`apply_patch` 的 `input`；`glob`/`grep` 的 `path`/`pattern`/`include`。`cua_run_code` 里的代码不检查（CU 本身有逐应用授权）。
- **员工手动执行的命令**：DSH Web 有"侧栏终端"（`terminal-controller` + `ui-sidebar-terminal`），用 DSH 进程的权限运行，**不受审批和沙箱限制**（`packages/api/terminal-controller/README.md:30`）。骨架里把它禁用了。输入框里没有 `!` 这种 shell 模式。
- 正式版要补的：
  - 更好的 PowerShell 拆分（引号、`-Command "…"`、`cmd /c` 的嵌套）；
  - 用 `$env:` 变量指向的路径拼不出来，检查不到（见 Q13 第 3 条）；
  - 规则编译放在启动时，2 万条规则的性能 UNVERIFIED。

---

## Q5. Windows 上的 shell
- 原生 Windows 上只有 `pwsh` 工具，`tool-bash` / `bash-sandbox` 在 win32 上是禁用的（base `:268-306`）。不会用 Git Bash 或 WSL。旧资料说"fast mode 假设 Linux 命令、建议 WSL2"，这个版本里已经不成立：工具说明全是 PowerShell 写法（`packages/shell/tool-pwsh/src/index.ts:152-178`）。
- 选择 PowerShell 的顺序：`%ProgramFiles%\PowerShell\7\pwsh.exe` → PATH 里的 `pwsh.exe` → `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`（`packages/shell/pwsh-local/src/resolve.ts:21-37`）。客户装了 PS 7 就会用 PS 7 → 要**写死** `pwsh-sandbox.config.pwshPath`。[实测] 写了之后 `$PSVersionTable` 是 5.1.26100.9974。
- 调用方式：每条命令起一个新进程，参数是 `-NoLogo -NoProfile -NonInteractive -Command <前缀+命令>`（`pwsh-local/src/index.ts:198-200`）。可以 `run_in_background`；超时默认 120 s，最长 600 s，超时后转成后台作业。
- **编码**：每条命令前自动加 `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = …;`，输出按 UTF-8 解码（`pwsh-local/src/index.ts:40-49`）。
  - [实测] `[Console]::OutputEncoding.WebName` = `utf-8`；`Write-Output "中文测试 ÄÖ"`、`cmd /c echo 中文cmd`、`Write-Output 繁體中文測試` 都正确；`ipconfig` 输出变成英文（代码页 65001 下的 MUI 回退）。
  - → 删掉 3.4.0 规则里的 UTF-8 前缀那条；"输出出现乱码就重跑"那条也可以删。
- 传给命令的环境：继承 DSH 的环境，删掉 `KEY|PASSWORD|SECRET|TOKEN` 和外部带进来的 `DSH_*`，再加上 `DSH_HOME`、`DSH_INSTALL_DIR`、`DSH_NODE_EXECUTABLE`、`DSH_PROFILE`、`DSH_PROFILE_DIR`、`DSH_SESSION_ID`、`DSH_SHELL`、`DSH_WEB_URL`（只是 origin，不带 token）、`NO_COLOR`、`PAGER=cat` [实测 + `packages/shell/shell-env/src/index.ts:76-89`]。`TEMP` 是 DSH 私有的子目录，例如 `…\tmp\dsh-bz9c78` [实测]。
- 进程创建：DSH 自己的 runner 把每条命令放进一个 kill-on-close 并带 `BREAKAWAY_OK` 的 Job，隐藏窗口（`packages/subprocess/win32-process/src/process.ts:340-347, 452-457`）。这个 Job 嵌套在我们的 Job 里面 [实测：都能在我们的 Job 里看到]。

---

## Q6. 系统规则注入
- **推荐**：放进我们预设的 `persona.prefix`（`packages/preset/persona/src/index.ts:42-67`）。[实测] 出现在 system prompt 里，紧跟在 DSH 的身份句"You are an AI agent powered by DeepSeek Harness."（`system-prompt.includeHarnessIdentity`）后面。`persona.complete: true` 可以整个替换掉 DSH 的提示词（UNVERIFIED，替换后工具说明也会没有）。
- `$DSH_HOME\AGENTS.md`：[实测] 作为 `<system-reminder>The following workspace instructions may be relevant… They do not override system, developer, or direct user instructions.` 的**用户消息**注入，效力弱，适合放员工可编辑的"客服规则"。
- 其他来源要关掉：
  - `$DSH_AGENTS_HOME\AGENTS.md` → 指到空目录；
  - 工作区到 `.git` 根之间各级的 `AGENTS.md`/`CLAUDE.md`/`*.local.md` → 预设里 `agent-instructions.instructionFileCandidates: []`、`localInstructionFileCandidates: []`（`packages/context/agent-instructions/src/config.ts:30-46`）；
  - 技能：`skill-filesystem`，我们的预设里不放。
- 要去掉的默认句子：
  - web 预设的 persona 写着"You are a coding agent…"（`packages/bundle/web-app/cordis.patch.yml:17-20`）；
  - `harness-dev-context` 会把"DSH 源码目录、Web GUI URL"写进提示词 [实测：在 standard 预设下看到了] → 禁用这一行 [实测：之后不再出现]。
- 每轮还会自动附加"当前工作目录 / 文件策略 / 是否有审批"的提醒和时间提醒 [实测]。

---

## Q7. Computer Use

### 开启（只用配置）[实测]
```yaml
- id: ui-cua
  config: { enabled: true, blockSystemInput: true }     # 默认 enabled:false（packages/computer-use/cua/src/index.ts:614-619）
- id: cua-windows
  config: { agentPreset: ptc, helperPath: '<ARM64 Node 时必填>' }  # 整块替换，所以 agentPreset 要重写
```
- 插件页开关写的就是 `ui-cua` 这一行（`packages/boot/app-boot/src/migrate-cua.ts:57-66`）。我们在覆盖层里钉住之后，UI 改不了。
- `cua-runtime` 这组插件（provider registry、cua-windows、frame-forwarding、app-cast、animations）只在 win32 上挂载（`packages/bundle/web-app/cua.patch.yml:1-32`）。
- 开启后，模型多一个 `cua_run_code` 工具（在 Node 子进程里跑 TypeScript，有全局 `cua` 对象），system prompt 多约 13 KB 的 CU 指南 [实测]。
- 系统输入（真鼠标键盘）默认关：`blockSystemInput: true`（`packages/computer-use/cua/src/index.ts:616`）。开了之后每个会话第一次用会问一次（`cua-windows.config.requireSystemInputApproval`，默认 true）。`typeText` / `paste` / `scroll` 在 Windows 上总是走系统输入（`packages/computer-use/cua-windows/README.md` "交互规范"）。

### 授权 [源码；VM 里因下面的服务问题没能显示出卡片]
- 第一次 `cua.getApp()` 一个应用时，经 user-questions 弹卡片：拒绝 / 允许 / "记住对此应用的选择"。`session/state.pendingInput` 里是 `"question"`（`packages/api/session-controller/src/state/controller.ts:164-168`）。
- 选择保存在 `$DSH_HOME\storages\cua_permissions_<sha256(profile 目录)>.json`（`packages/computer-use/cua/src/permission-store.ts:118`）[实测：文件已生成]。"本会话允许"也按会话 ID 存盘。
- 每次连接用新的 DSH_HOME 就等于全部清空。
- `DSH_CUA_CONSENT=allow` **只对 `cua-mcp` profile 有效**（`packages/computer-use/cua-mcp/cordis.patch.yml:139-147`），web profile 没有"全部自动允许"的配置。
- 建议保持员工在嵌入的网页里逐个应用批准，这本身就是一道安全确认。要自动允许的话得写插件，去应答 `cua-app-access` 这个问题。

### 模型要求 [源码]
- 代码里**没有**模型白名单（不存在只能用 "DeepSeek-V4.1-Flash-1214" 这种限制）。唯一的限制是截图要求模型声明支持图片（`packages/computer-use/cua/src/index.ts:177-197`，否则报 `MODEL_DOES_NOT_SUPPORT_IMAGES`）。
- 纯文本模型照样能用辅助功能树操作窗口；绝对坐标需要截图，相对坐标在读过辅助功能树后可以用（`packages/computer-use/cua/src/guidance.ts`）。
- 内置目录：`deepseek-flash` 支持文本 + 图片，`deepseek-v4-pro` 只支持文本（`packages/llm/llm-deepseek/src/models.ts:8-23`）。

### 系统与架构
- Node 的 `process.arch` 必须是 x64 或 arm64，然后找 `native/bin/win-${arch}/dsh-cua-windows.exe`，**找不到就报错，没有回退**（`packages/computer-use/cua-windows/src/native-build.ts:27-50`）。npm 包里只有 `win-x64`。
- helper 是 **.NET Framework 4.8** 程序（`CuaWindows.csproj` 的 `TargetFramework net48`），PE 是 AMD64，用的是系统自带的 .NET Framework。exe 和 DLL 都有 EV 签名："Hangzhou DeepSeek Artificial Intelligence Co., Ltd."（签名有效性 UNVERIFIED）。
- helper 自己检查 Windows 10 build 19041 以上（`packages/computer-use/cua-windows/native/entry/Program.cs:10-13`）。**代码里没有 Win11 检查**；官方文档写"仅 Windows 11 x64"。Win10 UNVERIFIED。
- 各平台情况：

| 平台 | 结果 |
|---|---|
| ARM64 原生 Node + `helperPath` 指向 x64 helper | [实测] helper 在仿真下启动，`listApps` / `findApps` 返回结果（"记事本 \| Microsoft.WindowsNotepad_8wekyb3d8bbwe!App"） |
| x64 Node（仿真） | [实测] 自动用 win-x64 helper，不需要 `helperPath`；`listApps` 可用 |
| ARM64 原生 helper | 需要用 .NET SDK 自己编译，我们没有 |

- **本 VM 里 `getCapabilities()` 和 `getApp()` 都失败**：`NATIVE_OPERATION: Windows operation failed (0x80070422)`。helper 日志显示，异常来自 `Windows.Graphics.Capture.GraphicsCaptureSession.IsSupported()` 抛出的"服务已禁用"。原因是 VM 的 `CaptureService_*`（OneCore Capture Service）是 Disabled 状态 [实测，没有改它]。
  - → 客户电脑如果被 IT 或"优化工具"关掉了这个服务，CU 会**整体**不可用（连授权卡片都出不来）。
  - 截图走 Windows Graphics Capture（`WindowCapture.cs:16,59`）。
  - M 实测时注意这一点。

### 进程、Job、残留 [实测]
- 第一次用 CU 时才启动：
  ```
  node dsh web
  └─ node runner.js → dsh-cua-windows.exe --serve --instance-id … --connect-timeout-ms 600000 --grace-ms 60000 --host-pid <node>
     └─ dsh-cua-windows.exe --shared-server …   （CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW，cwd = exe 目录）
  ```
  shared-server 的启动代码见 `packages/computer-use/cua-windows/native/entry/SharedRuntime.cs:66-79`。
- shared-server 只脱离了 DSH runner 那一层允许 breakaway 的 Job，**仍然在我们的 Job 里**（我们的 Job 不允许 breakaway）。
  - [实测] 用 `QueryInformationJobObject` 能看到这两个 helper；
  - 关 Job 后 `dsh-cua-windows.exe` 全部消失；
  - 优雅退出（CTRL_C）时，它们在 node 退出时就跟着结束了。
- "最后一次使用后还活 600 s"只发生在没有宿主持有句柄的情况下。node 退出时命名 Job 的最后一个句柄会关闭，helper 随之结束 [源码 + 实测]。
- **边界情况**：如果客户自己的 DSH 桌面版以同一用户、同一会话、**同一个 helper 二进制**跑着 shared-server，我们会连上它的服务，而那个进程不在我们的 Job 里（源码推断，UNVERIFIED）。
- 写盘：
  - helper 日志 `dsh-cua-windows.log` 写在 **exe 所在目录**（我们的组件目录），会记录所有首次异常，不轮转 [实测 20 KB]；
  - 截图作为附件存在 `$DSH_HOME\attachments`；
  - 授权 JSON 在 `$DSH_HOME\storages`；
  - `%TEMP%\dsh-cua-system-clipboard.lock`；
  - 粘贴会把内容留在系统剪贴板（源码）。
- 完整清理：关 Job → 删除 DSH_HOME、TEMP、工作区 → 组件目录里的 `dsh-cua-windows.log` 每次断开后删掉（或在启动前删）。
- 提权：helper 继承 DSH 的令牌。DSH 是管理员身份时可以操作管理员应用；不是管理员时操作不了高权限窗口（`Windows.cs:26-34`）。
- 锁屏、UAC 安全桌面时一律返回 `SESSION_LOCKED`（`DesktopSession.cs:12-27`）→ 员工仍要用 RustDesk 处理 UAC。

### CU 关闭时有没有看屏幕的工具
- 没有截图工具。`read_image` 能把图片文件交给支持图片的模型（模型可以先用 PowerShell 截屏再读）；在纯文本模型的预设里我们关掉了 `readImage`。
- CU 没有任何 HTTP 外联，只用本机命名管道 [源码]。

---

## Q8. 会话与控制

### API [实测，全部经隧道、带 Cookie]
| 方法 | args | 用途 |
|---|---|---|
| `session/list` | `{"_request":{}}` | 所有会话：`sessionId`、`running`、`blank`、`cwd`、`updatedAt`、`projections.values.{title, userQuestions.active, permissions.currentValue, agentPreset, …}` |
| `session/state` | `{"request":{"sessionId":…}}` | `{running, active, queue, pendingInput: []|["approval"]|["question"]|["other"]}`（`packages/api/session-controller/src/types.ts:541-554`） |
| `session/wait` | `{"request":{"sessionId", timeoutMs?, afterSeq?}}` | 长轮询，直到 `idle` / `input-required` / `timeout`（`types.ts:562-582`） |
| `session/cancel` | `{"request":{"sessionId":…}}` | 中断。[实测] 审批等待中调用 → 卡片消失，界面显示"已停止"，`running:false`，模型那边不再有请求 |
| `session/create` | `{"request":{}}` 或 `{workspaceId}`/`{cwd}` | 新会话（不传时用默认工作区） |
| `session/prompt` | `{"request":{requestId, sessionId, mode:"queue"|"steer", content:[{type:"text",text}]}}` | 发消息（我们测试时用它驱动假模型） |
| `session/selectModel` | `{"request":{sessionId, provider, model}}` | 换模型 |
| `models/catalog` | `{}` | 默认模型和可用模型 |

方法定义见 `packages/api/session-controller/src/index.ts:213-445`。审批的应答走 `remote.mux` WebSocket（由浏览器端应答），没有简单的 HTTP 接口。

- **"Agent 執行中 / 待你確認"**：在页面里用 same-origin fetch（自动带 Origin 和 Cookie，[实测] 能通过篱笆）调用 `POST /api/session/list`，取 `running` 和 `userQuestions.active`；对正在运行的会话再调 `session/state`，看 `pendingInput` 有没有 `approval`/`question`。替换 `connection.js` 里 OpenCode 的 `/api/session/active` + `/permission` + `/form`。
- **中断**：对每个 `running` 的会话调 `session/cancel`。
- **历史**：`$DSH_HOME\sessions\<cwd 编码>\<id>\session.v4.jsonl.zstd`，每批追加都 fsync，崩溃后最后一轮会补上结束标记（`packages/session/session-persistence-jsonl/README.md` "On-disk layout"一节）。
  - [实测] 硬杀（关 Job）后重启，会话和消息都在；之前等待审批的那一轮显示"已停止"；`running:false`，没有待处理请求。
- **自动续跑**：`session-auto-resume` 是实验插件，**默认不装、不开**（`packages/experimental/session-auto-resume/README.md`）。[实测] 重启后模型那边 0 个新请求 → 不需要像 OpenCode 那样断开前必须 interrupt（但仍然建议做）。
- 重连后继续原会话的前提：DSH_HOME 里的会话目录要**保留到"会话结束"**。PRD 说"连线断了 ⇒ 停 agent、删 key"，但会话历史放在客户电脑上。产品上要定：断开时是只删 `.credentials.yaml`/配置，还是整个 home 都删。

---

## Q9. 进程树与停止

[实测] 我们的 Job 里能看到：
```
node.exe bin.js web …                          （+ conhost.exe：CREATE_NO_WINDOW 也会建一个隐藏控制台）
├─ node runner.js -- powershell.exe …         每条命令一个，执行完就退出（后台作业会一直留到结束）
├─ node runner.js -- node ptc-runtime/process.js   第一次用 cua_run_code 后常驻
│  └─ node process.js
└─ node runner.js -- dsh-cua-windows.exe --serve   （CU，懒启动）
   └─ dsh-cua-windows.exe --serve → dsh-cua-windows.exe --shared-server
```
- **优雅退出**：DSH 监听 SIGINT/SIGTERM，5 秒内收尾，超时就强制退出（`apps/cli/src/profile-boot.ts:316-320`；`apps/cli/src/process-shutdown.ts:4`）。
  - Windows 上只能用控制台 CTRL_C 触发：`FreeConsole()` → `AttachConsole(nodePid)` → `SetConsoleCtrlHandler(NULL, TRUE)` → `GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0)` → `FreeConsole()`。
  - [实测] 退出码 130，耗时 0.6–6.1 秒（有 WebSocket 连着时会慢）。
  - CTRL_BREAK 会直接结束进程（DSH 没监听 SIGBREAK）。
  - 原型见 `dsh-prototype/launch-dsh.ps1` 的 `CtrlC()`。
- **硬停**：关 Job 句柄（KILL_ON_JOB_CLOSE，不允许 breakaway）→ [实测] 包括 CU helper 在内 9 个进程全部结束，没有残留。
- **建议顺序**：对运行中的会话调 `session/cancel` → CTRL_C → 最多等 6 秒 → 关 Job。
- 创建进程：`CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT`，先 `AssignProcessToJobObject` 再 `ResumeThread`，stdout 用管道读那一行 URL，stdin 给 NUL（[实测] 方式见启动器原型）。
- **残留文件**（不是进程）：
  - TEMP 下的 `dsh-spill-*`、`dsh-subprocess-*`、`dsh-acl-locks`、`dsh-acl-skill-*`；
  - 工作区里的 `.ptc-repl-N.js`；
  - 组件目录里的 helper 日志；
  - `NARB_NATIVE_CACHE_DIR` 指向的目录。
  - 全部放在我们的目录下，断开时整体删除。

---

## Q10. 图片与纯文本模型 [源码，未实测]
- 用户上传图片：模型不支持图片时直接拒收，报 `session/attachment-invalid` / `MODEL_DOES_NOT_SUPPORT_IMAGES`（`packages/api/session-controller/src/commands.ts:377-385`）。
- `read_image` 报错（`packages/fs/tool-fs/src/read-image.ts:136-141`）；CU 截图报错（Q7）；MCP 图片转成文字说明。
- 历史里的图片（例如换模型之后）在发送前替换成 `[image omitted because this model accepts text only; attachment sha256:…]`（`packages/llm/llm/src/index.ts:1099-1104`）；pi-ai 适配器还会再拦一次（`packages/llm/llm-pi-ai/src/adapter.ts:491-494`）。
- 前提是模型的 `input` 写对：pi-ai 不写时默认 `[text]`，和 OpenCode 正好相反，更安全。

---

## Q11. 嵌入 Electron
- 响应式：主断点 `max-width: 767px`（14 处），官方验收最小宽度 390 px（`.agents/skills/dsh-responsive-ui/SKILL.md` §1）。
  - [实测，headless Chrome] 1280 px：完整侧栏；780 px：侧栏收成图标栏；560 / 420 px：手机布局，对话、审批卡片、输入框、"已停止"状态都完整可用。
  - 截图：`dsh-prototype/screenshot-*.png`。
  - → **不需要 OpenCode 那种 `ocZoom` 缩放**，直接用 46% 宽的栏即可。
- 非持久分区：Cookie 是 HttpOnly + SameSite=Strict，顶层导航换 Cookie 没问题 [实测]。没有 Service Worker。localStorage 只存界面状态（侧栏、当前会话、草稿）[实测]，丢了无所谓。
- 语言：前端语言包只有 de/en/es/fr/ja/pt/ru/zh（`packages/client/locale/src/locales/`），`zh` 是简体。
  - 偏好存在 Host 设置的 `locale.preference`（`packages/client/locale/src/locale-settings.ts:5-27`），不设时跟随系统或浏览器语言；
  - [实测] 浏览器是 zh-TW 时显示简体中文。
  - **繁体界面需要自己做语言包插件**（工作量未知），或者接受简体。
- 两台机器时钟不一致时，"用时"会显示成"9 小时 0 分"这类错误值 [实测，VM 和 Mac 时钟差约 9 小时]，只影响显示。
- 外链：飞书反馈表单、DeepSeek 文档 → 沿用 `setWindowOpenHandler` / `will-navigate` 拦截。
- "在应用中打开"、"打开配置文件"、原生目录选择器会在**客户桌面**上启动程序 → 骨架里禁用了 `open-in-app`、`ui-open-in-app`。目录选择器用的是"自动"（Host 有显示器时走原生对话框，`packages/bundle/web-app/cordis.patch.yml:121-122`）。员工几乎不需要选目录，但点到时会在客户屏幕上弹出对话框（UNVERIFIED）。

---

## Q12. 平台
- Node 24 / 26：Windows x64 ≥ Windows 10 / Server 2016（Tier 1），Windows arm64 ≥ Windows 10（Tier 2）（nodejs `BUILDING.md` v24.24.0 第 118-119 行）。
- **Win10 x64**：DSH 本身没有声明不支持，原生依赖都有 x64 预编译 → 大概率能跑（UNVERIFIED，没有 Win10 机器）。CU 需要 build ≥ 19041；官方只说支持 Win11；Win10 上截图可能出现黄色边框（`IsBorderRequired` 设不了，UNVERIFIED）。
- **ARM64 原生**：[实测] 全部功能能跑（CU 需要 `helperPath` + x64 helper，以及系统 `CaptureService` 没被禁用）。
- **x64 Node 在 ARM64 上仿真**：[实测] 能跑，启动约 15 秒（原生约 6 秒），pwsh 是 x64 进程（`PROCESSOR_ARCHITECTURE=AMD64`），CU helper 自动选中。
  - 结论：ARM64 机器两个包都能用；为了 CU 少配一个 `helperPath`，也可以只发 x64 包，代价是启动慢、运行慢（UNVERIFIED 的性能差别）。
- 提权：DSH 以管理员身份运行时，`danger-full-access` 下的命令是 High IL [实测]；`workspace-write` 下永远是 Low IL [实测]。非管理员身份运行没测（UNVERIFIED，预期是 Medium IL）。

---

## Q13. 缺口与风险（3.4.0 依赖、DSH 缺的东西）

| # | 3.4.0 依赖的能力 | DSH 现状 | 办法 | 工作量 |
|---|---|---|---|---|
| 1 | **危险命令名单 allow/ask/deny** | **没有** | 我们的守卫插件（原型已通） | 2–3 天：拆分器、单测、与 `danger.js` 对齐 |
| 2 | **HWiNFO 金钥：读、编辑、搜索、shell 都拒绝** | **没有按路径的读拒绝** | 同一个插件（已通）。`.ignore` 对 glob 无效，靠插件拦截上级目录 | 含在上一项 |
| 3 | 不可推翻的 deny（policies） | guard 天生不可推翻 | — | 0 |
| 4 | 清理"始终允许" | 没有"始终允许" | — | 0 |
| 5 | UTF-8 前缀规则 | DSH 自己加 | 删掉那条规则 | 0.5 天（同时改 agentcfg） |
| 6 | AGENTS.md 系统规则 | persona.prefix（system prompt） | 生成覆盖层 | 1 天 |
| 7 | Windows-MCP 看屏幕和操作 | CU（新的 `cua_run_code` 编程方式） | 配置开启；ARM64 要配 helperPath；`CaptureService` 依赖；Win10 不在官方支持范围 | M 实测后再定 |
| 8 | 配对登录 `/api/pair` | 启动 token + Cookie | B 从 stdout 读 token；最好由 B 代为换 Cookie | 1 天 |
| 9 | `--stdio` 关 stdin 退出 | 没有 | CTRL_C（AttachConsole）或直接关 Job | 0.5 天 |
| 10 | 执行中 / 待确认探测、中断 | 不同的 API | `session/list` / `session/state` / `session/cancel` | 0.5–1 天（connection.js） |
| 11 | 打开就进会话 | 第一次自动建会话；重连要写 localStorage | executeJavaScript + reload | 0.5 天 |
| 12 | 模型预设 | pi-ai 路由；anthropic 去掉 `/v1`；不再需要 reasoningField | providers.json 加一个 `dsh` 小节或在转换时处理 | 1 天 |
| 13 | 繁体中文 UI | **只有简体** | 接受，或自己做语言包插件 | 未知（大） |
| 14 | 组件体积 | 177–245 MB zip、4.3 万个文件（OpenCode 125–132 MB、1 个文件） | 去掉 LibreOffice；只用一个 zip；首次解压时显示进度 | 1–2 天（CI + 组件下载） |
| 15 | 员工终端 | DSH 有不受约束的侧栏终端 | 骨架里禁用（员工有 RustDesk 画面就够） | 0 |
| 16 | 不外传 | 会话日志上传、插件清单、遥测默认开 | 覆盖层 + 环境变量（已列出） | 含在第 6 项 |

**风险**
1. **预览版变化快**：几乎每周一个版本，配置键改名、插件拆分（`docs/upgrade-guide/` 里有 20 多份）。覆盖层依赖很多行 ID（例如 `preset-standard`、`ui-settings-general`），升级时要逐个核对；钉版本，升级当作项目来做。
2. **守卫只是尽力而为**（和 3.4.0 一样）：别名、`$env:` 变量拼路径、脚本文件、`powershell -EncodedCommand` 都能绕过（[实测] `ri` 绕过了只写了 `rm` 的名单）。
3. **AI 能读到 Cookie 签名密钥**：`$env:DSH_HOME` 在工具环境里，`Get-Content (Join-Path $env:DSH_HOME .credentials.yaml)` 能读到 [实测]。拿到后理论上可以伪造登录 Cookie、自己应答审批。
   - 缓解：每次连接新建 DSH_HOME 并在断开时删除；守卫把 DSH_HOME 列为受保护目录，同时拦截 `$env:DSH_HOME`、`DSH_PROFILE_DIR` 这类文本；规则里明说不许碰。
   - 3.4.0 也有类似的局限（同一用户能读进程内存）。危险命令名单本来就不是对抗恶意模型的安全边界。
4. **直连端口 A**：B 只接受 RustDesk 的连接，但本机任何进程都能连 A。没有 token 或 Cookie 时是 401 [实测]，所以风险等同于"本机进程拿到 token 或签名密钥"（见上一条）。DSH 不支持命名管道监听，也不能自定义 token。
5. **CU 依赖系统服务**：`CaptureService` 被禁用（VM 就是这样）时 CU 整体不可用（0x80070422）[实测]。ARM64 原生没有 helper；Win10 不在官方支持范围。
6. **客户自己装了 DSH**：我们用独立的 `DSH_HOME` / `DSH_AGENTS_HOME` / 工作区，不会碰到客户的 `~/.dsh`。剩下的风险：CU 的 shared-server 可能和客户的共用（同一 helper 二进制时，UNVERIFIED）；客户环境里的 `DEEPSEEK_*`、`OPENAI_API_KEY`、`HTTP(S)_PROXY`、`NODE_OPTIONS` 要在启动时删掉（代理变量要不要保留由产品决定）。
7. **UI 可写的地方**：模型提供商（钉住后锁定）、key（写进 `.credentials.yaml` 并且**优先于环境变量**）、默认模型。员工可以在 UI 里换成别的 key 或模型，只影响本次连接，因为 home 每次新建。
8. **工作区里的文件**：模型写的 `.ptc-repl-*.js` 等会留在工作区里，断开时要清理。
9. **首次启动**：ARM64 约 6 秒、x64 仿真约 15 秒，第一次还要加上解压时间（VM 里 40 秒）；客户机开着 Defender 时 UNVERIFIED。

---

## 推荐启动命令、环境变量、配置骨架

```
<组件>\node\node.exe <组件>\app\node_modules\@deepseek-ai\dsh\lib\bin.js web --patch <conn>\aftersale.patch.yml --no-open --host 127.0.0.1 --port <A>
cwd = <conn>\work                     （空目录，非 git）
CreationFlags = CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT → Job(KILL_ON_JOB_CLOSE，不允许 breakaway) → ResumeThread
stdin = NUL；stdout = 管道（读 "dsh web: …?token=" 那一行，其余写日志）；stderr = 日志文件
```

| 变量 | 值 | 作用 |
|---|---|---|
| `DSH_HOME` | `%LOCALAPPDATA%\AfterSale\dsh\conn-<id>\home` | 全部数据、凭据、会话 |
| `DSH_AGENTS_HOME` | `…\conn-<id>\agents`（空目录） | 不读客户的 `~/.agents` |
| `TEMP` / `TMP` | `…\conn-<id>\tmp` | 必须在工作区外 |
| `NARB_NATIVE_CACHE_DIR` | `…\dsh\narb` | 原生模块缓存不写到 `%LOCALAPPDATA%` 根下 |
| `DSH_TELEMETRY_DISABLED` | `1` | 关 OTel |
| `DSH_TELEMETRY_MODE` | `DISABLED` | 保险 |
| `AS_MODEL_API_KEY` | 控制端下发的 key | 被 `apiKeyEnv` 引用；名字带 KEY，不会传给工具进程 |
| 删除 | `SHELL`、`OTEL_*`、外部的 `DSH_*`、`*_API_KEY`、`*_BASE_URL`、`NODE_*`、`NPM_CONFIG_*`、`XDG_*`（代理变量按产品决定） | 防止换 shell、注入代码、启用别的提供商 |

- 配置骨架：`dsh-prototype/aftersale.patch.yml`（带注释，`<…>` 由被控端填写）。[实测] 以 t7 运行验证：启动无警告；工具是 `apply_patch, ask_user_question, cua_run_code, edit, glob, grep, job_kill, job_list, job_output, pwsh, read, todo_write, write`；只有 AfterSale 预设；中文输出正确；`Remove-Item` 被拒；`$env:AS_MODEL_API_KEY` 为空。
- 守卫插件：`dsh-prototype/aftersale-guard.mjs`（随组件包一起发布，路径写进骨架）。
- AgentConfig 的对应关系：

| AgentConfig | DSH 覆盖层 |
|---|---|
| `model.*` | `llm-pi-ai.providers.support` + `agent-default-model` |
| `rules` + 系统规则 | 预设 `persona.prefix` |
| `danger[]` + `defaultAction` | `aftersale-guard.config.rules/defaultAction` |
| `tools.hwinfoDir` | `aftersale-guard.config.protectDirs`（再加上 DSH_HOME） |
| `targetVersion` | 组件版本 |

**连接流程**
1. 建 `conn-<id>\{home,agents,tmp,work,docs}`。
2. 写覆盖层（key 不进文件）。
3. 启动进程，读 stdout 拿到 token。
4. 就绪检查：用 token 换一次 Cookie，再调 `models/catalog`，确认 `default.provider == "support"`。
5. `/agent/pair` 返回 `/?token=`，或由 B 代为换 Cookie。

**断开流程**
1. 对 `running` 的会话调 `session/cancel`。
2. CTRL_C，等 ≤ 6 秒，然后关 Job。
3. 删 `conn-<id>`（是否保留会话历史由产品决定），删组件目录里的 `dsh-cua-windows.log`。

---

## VM 实测记录（摘要）
- **安装**：Node 24.24.0 arm64/x64 zip 的 SHA256 与官方一致；`npm install`（npm 11.21）跳过 4 个安装脚本，exit 0。ARM64 609 MB，x64 646 MB。zip 大小见 Q0。解压 40 s、删除 17 s（去掉 LibreOffice 的 ARM64 包，Defender 关着）。
- **t1**：`--version` 不写任何文件；`--dump-config` 生成 `profiles\web\*`。
- **t2（默认配置 + 假模型）**：
  - 隧道认证全部符合预期；UI 无外部请求，无 Service Worker；
  - 预览弹窗写入 profile 补丁；
  - 默认工作区建在 `Documents`，ACL 被改；
  - `workspace-write` 下命令是 Low IL；PS 5.1；UTF-8 中文正确；工具环境里没有 key；
  - 共 32 个工具；CTRL_C 后约 6 秒退出（130）。
- **t3（守卫插件 + 完全访问 + CU）**：
  - 插件从绝对路径加载；ask 卡片、允许、拒绝、`session/cancel`、deny、金钥保护、glob/grep 拦截都符合预期；`ri` 绕过名单；
  - CU helper（x64 仿真）启动，两个进程都在 Job 内；`getCapabilities` 因 `CaptureService` 被禁用而失败；`listApps` / `findApps` 正常；
  - 重启后会话还在，不自动续跑，旧 Cookie 仍然有效；硬杀后无残留。
- **t4（提供商格式）**：DeepSeek 自带适配器（Anthropic 协议，带用户 ID 头和插件清单）；pi-ai anthropic（`/v1` 重复问题）；pi-ai openai（`reasoning_content` 回传）。
- **t5 / t7（AfterSale 骨架）**：只剩 13 个工具，persona 进入 system prompt，`harness-dev-context` 已禁用，后台作业完成后自动通知模型；t7 无任何启动警告，`NARB_NATIVE_CACHE_DIR` 生效。
- **t6（x64 Node 仿真）**：启动约 15 秒；pwsh 是 AMD64；CU helper 自动选中，`listApps` 正常。
- **清理**：见文末"遗留"。

## 原型文件（`dsh-prototype/`）
| 文件 | 内容 |
|---|---|
| `aftersale.patch.yml` | 推荐的 `--patch` 覆盖层骨架（带注释，`<…>` 由被控端填写）。去掉占位符后的版本已在 VM 验证（t7） |
| `aftersale-guard.mjs` | 危险命令名单 + 受保护路径的 Cordis 插件原型（guard = deny，pre-execute = ask） |
| `launch-dsh.ps1` | 被控端启动方式的 PowerShell 原型：环境清理、`CREATE_SUSPENDED|NO_WINDOW`、Job、stdout 读 token、CTRL_C 优雅退出、列出 Job 内进程 |
| `mock-llm.py` | 脚本化假模型（OpenAI / Anthropic，流式；`[[CALL 工具 {json}]]` 触发工具调用；记录请求，不记录 key） |
| `ui-probe.mjs` | headless Chrome 探针：经隧道打开 UI，记录所有请求、检查 Service Worker、按多种宽度截图 |
| `screenshot-*.png` | 审批卡片（560 px）、中断后（780 px）、锁定后的首页（1280 px） |

## 遗留
- **VM**：`C:\dsh-research`（Node、两个 bundle、npm 缓存、各次运行目录）、计划任务 `dsh-research-*`、`C:\Users\m\Documents\deepseek-harness`（先 `icacls /reset` 恢复 ACL 再删除）、`%LOCALAPPDATA%\node-addon-native-custom-loader` 全部删除，确认 `%USERPROFILE%\.dsh`、`.agents`、`%TEMP%\dsh-*` 都不存在。没有修改任何系统设置（`CaptureService` 保持 Disabled，没有动它）。VM 已正常关机。
  - 注意：开始测试时 VM 启动进入了"自动修复失败"界面（推测是上次没有正常关机），重启一次后正常，没有还原快照。
- **Mac**：假模型、SSH 隧道、headless Chrome 都已停止；scratchpad 里的仓库克隆和 npm 包已删除，只剩约 1.5 MB 的小脚本和截图。
