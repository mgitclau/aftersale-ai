# 3.5.0 测试报告

**结论**：DSH（DeepSeek Harness）作为新默认 Agent 的主链路全部跑通：设置页、5 步连线文字、下载/解压/启动进度、真 RustDesk 隧道上的配对 cookie（地址栏和日志里没有 token）、DSH 界面在窄栏里正常显示、聊天（中文输出正确）、危险命令确认卡 / 拒绝 / 直接拦截、HWiNFO 金钥保护（读 / pwsh / glob / grep / 写 / 通配符 / 拼字绕过都被挡）、中断、断开后的清理（员工斷開 / 心跳超时 / 客户斷開 / 程序退出，全部干净）、切换默认 Agent、OpenCode 模式回归、旧被控端 3.4.0 回退、电脑状态卡的 CaptureService 警告和 ARM 提示。金钥和 `?token=` 在被控端日志、控制端日志、状态文件、DSH 目录里共扫 64,338 个文件，**命中 0**。

**复测（b1b9bec）更新**：首轮的 B-1 已修复（见 §7），B-2 经核对**不是缺陷**，O-1、O-3 已修复；复测没有发现新缺陷。首轮原文保留在 §5，各条前面加了「复测后」状态。

**首轮发现 2 个 Medium 问题（现状）**：
- **B-1（已修复）**：重新连线时「接着上次的对话」有时没接上（7 次里 2 次落在空白新对话）。复测 7/7 接上，DSH 页面只加载一次。
- **B-2（非缺陷）**：接回去的旧对话里，系统规则看起来是旧的；其实 DSH 在对话中追加了一条 `The following replaces the earlier instructions from deployment:persona-prefix.` 的提醒，带着新的（管理员）规则。真实模型是否遵循这条对话中途的提醒，没有测（M 用真金钥测）。

另有 6 条 Info/Low 观察（O-1～O-6，O-1 和 O-3 复测已修）。Computer Use 没有做功能测试（M 自己测），只确认 `cua_run_code` 在工具清单里、CU 辅助程序启动、CaptureService 警告显示、断开后 CU 日志被清掉。

测试日期：2026-12-15（VM 时钟 UTC+9，日志里的 Z 时间 = VM 本地时间 − 9 小时）　测试者：集成测试子代理　规则：只测不改产品代码、不 commit/push、不动 VM 网络、没有还原快照。

## 1. 构建与环境

| 项目 | 内容 |
|---|---|
| 源码 | `mgitclau/aftersale-ai` 分支 `dev-3.5.0`@bfa7b88；CI 控制端 run 49476303201、被控端 run 49476307690，全部 success（我等它们跑完才开始） |
| 控制端 arm64 | artifact `controller-arm64`（zip 139,864,640 B）→ `AfterSaleController-3.5.0-arm64-setup.exe`（139,857,697 B）SHA256 `653b2552…cfa0c` 与 .sha256 **吻合**；静默安装 65 s；ProductVersion 3.5.0.0；main.log `start v3.5.0 win32/arm64 … agent=dsh opencode=2.4.3 dsh=0.3.0-rc.2`。x64 控制端没测 |
| 被控端 arm64 | artifact `AfterSaleAssistant-arm64`（zip 12,149,084 B）→ exe SHA256 `231b9327…fe054` **吻合**；日志 `AfterSaleAssistant 3.5.0 (aarch64) start` |
| 被控端 x64 | artifact `AfterSaleAssistant-x64`（zip 13,860,575 B）→ exe SHA256 `4d1f2b9f…c7e73` **吻合**；日志 `3.5.0 (x86_64)`、`arch=x64`（仿真） |
| 旧被控端 | release `controlled-v3.4.0` 的 `AfterSaleAssistant-arm64.exe`（17,052,672 B）SHA256 `c8589d56…27c8c` 与 .sha256 吻合；ProductVersion 3.4.0 |
| DSH 包 | 被控端自己从 release `dsh-v0.3.0-rc.2-as1` 下载：arm64 171 MB、x64 176 MB（都核对通过；日志 `dsh unpack: 42493 files`） |
| 模型 | Mac 上 `mock-llm.py`（端口 18181，日志在 `V3.5.0-test-evidence/mock-requests.jsonl`），控制端 系統設定 → 自訂 → OpenAI 格式 → `http://10.0.2.2:18181/v1`，模型 `mock-text`，**假金钥** `sk-FAKE-QA350-…`（没有任何真金钥）。「測試連線」对 mock 通过（27 ms） |
| VM | UTM「AfterSale-Win11」，Win11 ARM64 26H2，屏幕 800×600，4 核 6 GB；控制端和被控端同机，RustDesk 连自己的 ID 338938921（控制端用安装包里带的 RustDesk 1.5.3，被控端用 AfterSaleRD 1.5.3-as2）；`CaptureService` 在这台 VM 上是停用的（用来测警告） |
| 下载 | Mac 上取新签名 URL → VM 里 `curl.exe -C -`；控制端 140 MB 约 12 分钟（190 KB/s），被控端各几十秒；GitHub release（DSH 包）VM 里约 7 MB/s |
| 驱动方式 | 控制端 Electron CDP 9333（页内 JS + `window.as.invoke`，和按钮走同一条 IPC；DSH 页面是另一个 CDP 目标，用真的输入框 + Enter 发消息、点真的按钮）；被控端 WebView2 CDP 9444（只用来读 ID/密码和按「斷開連線」「退出」）；整屏截图用「交互桌面计划任务」；被控端**提权版没有 CDP**，只能看截图和日志。脚本在 `V3.5.0-test-evidence/scripts/` |
| VM 初始状态 | 测前 VM 里已有开发阶段留下的 `components\dsh\0.3.0-rc.2-arm64`，我删掉它以测真实的下载；旧日志移走（测完放回）。其余组件（OpenCode 2.4.3、Windows-MCP、stress）沿用 |

## 2. 结果总表

| # | 项目 | 结果 | 数字 / 证据 |
|---|---|---|---|
| 1 | 设置页：Agent 软体框、toast、目标版本、模型框 CU 提示、升级迁移 | **PASS** | 见 §3-1 |
| 2a | DSH 连线：第 5 步文字、下载/解压进度、到就绪的时间 | **PASS** | arm64 首次 **109 s**（下载 ~25 s、解压 50 s、启动 18.5 s），界面载入 **124 s**；x64 仿真 **122 s / 139 s**；热启动 15～26 s。见 §3-2 |
| 2b | 真隧道上的配对 + 界面载入（cookie、无 token） | **PASS** | cookie `HttpOnly`、`SameSite=Strict`、`path=/`、30 天；页面 URL 始终是 `http://127.0.0.1:47401/`，导航历史没有 token；日志扫描 0 命中 |
| 2c | 窄栏版面、外部链接、弹出窗口 | **PASS** | 栏宽 494 px、模拟 390 px 都无横向溢出；外部链接 → VM 的 Edge 打开；弹出窗口 → 全版 DSH 界面（已登录） |
| 3a | 聊天：shell 命令、中文输出 | **PASS** | `中文測試`、`中文管理員測試`、`中文x64測試` 原样；shell 看不到 `AS_MODEL_API_KEY`（`KEYLEN=0`）；`DSH_WEB_URL` 不含 token |
| 3b | 危险清单 ask → 确认卡 → 允许 / 拒绝 | **PASS** | 卡片「需要确认（危险命令清单：Stop-Process *）」+ 控制端「待你確認」；允许 → 命令执行；拒绝 → `the user rejected tool "pwsh"`，受害文件还在 |
| 3c | deny 命令被拦 | **PASS** | `Format-Volume` → `Blocked by AfterSale policy (danger list: "Format-Volume *")`（arm64 / x64 / 提权都测过） |
| 3d | HWiNFO 金钥保护 | **PASS** | read、pwsh（绝对路径 / `$env:LOCALAPPDATA` 形式）、glob（父目录）、grep、`type …HWiNFO64_K*` 通配符、ls 该文件夹、读同夹的另一个文件、write 金钥、变量拼字绕过，**全部 `Blocked by AfterSale policy (protected file)`**；提权版也挡。哑金钥内容只在 VM，没出现在任何结果里 |
| 3e | 中断按钮 | **PASS** | `Start-Sleep 120` 跑着时按「停止 Agent 并放大」→ 控制端 toast「Agent 已停止，可以接手操作」，DSH 会话 `running=false`，VM 里没有残留的睡眠进程 |
| 4a | 员工断开 + 再连：接回上次对话 | **PASS（间歇，见 B-1；复测 7/7）** | 7 次重新连线里 5 次接上（`dsh: reopened session …`），2 次落在空白新对话 |
| 4b | 杀控制端 → 心跳超时 → 重新连线 | **PASS（有 B-1）** | 杀掉 21:46:19Z，被控端 21:46:40Z `session heartbeat timeout` → 清理；重启控制端后连线，这一次没接上（B-1 的一次） |
| 5a | 清理：员工斷開 | **PASS** | 6 s 内：进程 0、`conn-*` 无、`.credentials.yaml` / `profiles` / `cua_permissions_*` 无、`tmp`/`work` 0/0、CU 日志无、历史保留。管理员版 6 s 同样干净 |
| 5b | 清理：心跳超时 | **PASS** | 杀后 10 s 还在（超时 20 s），28 s 时全部干净 |
| 5c | 清理：客户斷開（在被控端窗口按） | **PASS** | 5 s 内全部干净；密码 `88075540` → `54026648`；控制端分页变「未連線：這次協助已結束…」；历史 3 个文件保留 |
| 5d | 清理：程序退出 | **PASS** | 5 s 内进程全消失（含 AfterSaleAssistant / AfterSaleRD），目录干净；日志 `shutting down → agent stopped → stress cleanup → bye` |
| 5e | 清理：被控端被杀（taskkill） | **PASS（有 O-5）** | DSH / CU 进程随 Job 一起死；`conn-*`、`.credentials.yaml`、`profiles`、CU 日志、`tmp` 3 项留到下次启动才删（日志 `dsh cleanup: 1 conn dir(s), 1 CU log(s) removed`） |
| 6a | 连线中切换默认 Agent | **PASS** | toast「之後新連上的客戶改用 OpenCode；已連線的 1 台維持原本的 Agent，斷開重連後才換」；分页仍是 DSH；状态卡「預設已改為 OpenCode，這台斷開重連後才換」；连线中存模型 → 推送给该分页，仍是 DSH（重启 12 s）；斷開重連 → OpenCode |
| 6b | OpenCode 模式端到端回归 | **PASS** | OpenCode 2.4.3 + Windows-MCP 0.9.1：shell（加 UTF-8 前缀后中文正确）、danger ask → 确认卡 → 允许一次 → 执行、`windows-mcp_Snapshot` 回传窗口清单；斷開后 `oc\conn-*` 清掉；换回 DSH 重连正常 |
| 7 | 旧被控端回退（3.5.0 控制端 + 3.4.0 被控端） | **PASS** | 分页自动用 OpenCode，状态卡「客戶程式是舊版，不支援 DSH，這台使用 OpenCode」；3.4.0 被控端收到的配置没有 `agent` 字段，OpenCode 正常 `running` |
| 8 | 电脑状态卡 | **PASS** | `AI 組件 DSH 0.3.0-rc.2 · 最新`；`畫面操作` 行显示 CaptureService 停用警告 + ARM 模拟（未实测）提示；系统 Windows 11 Pro (26300.9974)；OpenCode 时显示 `Windows-MCP 0.9.1`；Windows 10 警告本机无法触发（见 §4） |
| 9 | 日志与文件里的金钥 / token | **PASS** | 见 §3-9：假金钥 + cookie 值 + `?token=` 全部 0 命中（运行中一次、停止后一次） |
| — | x64 被控端冒烟（DSH x64 包，仿真） | **PASS** | 下载 176 MB、解压 47 s、启动 42 s（含后台删旧 arm64 目录 29 s）；shell 报 `AMD64`；守卫、deny 正常；CU 辅助程序 `win-x64\dsh-cua-windows.exe` 在跑 |
| — | 管理员被控端冒烟（arm64） | **PASS（有 B-2）** | 提权实例连线、DSH 就绪 174 s（冷）、`IsInRole(Administrator)=True`、守卫正常、员工斷開 6 s 干净；系统规则文字过期 → B-2 |
| — | DSH 意外退出 → 自动重启 | **PASS** | 杀 `node web --patch` → `agent exited (unexpected=true)` → 清理 → 重启，27 s 后重新就绪，控制端重新配对并载入 |

## 3. 各项证据

### 3-1 设置页（PASS）
- **全新设置**（`%APPDATA%\AfterSaleController` 不存在）：`agentKind: "dsh"`，`targetVersions: {opencode:null, dsh:null}`；「Agent 與模型」卡顶部两张选项卡（`DSH（DeepSeek Harness）· 預設` 选中 / `OpenCode`，各带 畫面操作 / 下載量 / 介面語言三行事实），目标版本 `DSH 0.3.0-rc.2`（旁注「DSH 還是預覽版…」），OpenCode 时 `OpenCode 2.4.3`；畫面操作組件 / 壓力測試工具 / 組件來源行（DSH：官方 npm 套件，公司打包）。截图 `t1-fresh-settings.png`、`t1-opencode-picked.png`。
- **toast**：连线数为 0 → `之後新連上的客戶改用 OpenCode`；有 1 台连着 → `之後新連上的客戶改用 DSH；已連線的 1 台維持原本的 Agent，斷開重連後才換`（`t6-toast-connected.png`）。
- **模型框 CU 提示**（DSH 默认下）：DeepSeek V4.1 Flash → `✓ DeepSeek V4.1 Flash（1214 版以後）專門訓練過 Computer Use…`；DeepSeek V4 Pro（只读文字）→ 黄字「…這個模型也能用，但操作畫面可能比較差。它只讀文字，看不到截圖…」；自訂（不能看图）同上；自訂 + 勾「模型能看圖」→ 黄字但没有「只读文字」那句；**默认 = OpenCode 时提示整行消失**，切回 DSH 又出现（`t1-model-custom-hint.png`）。
- **从 3.4.0 升级**：放一份 3.4.0 形状的 `settings.json`（只有 `targetVersion: "2.4.3"`，没有 `agentKind`）→ 启动后 `agentKind: dsh`，`targetVersions.opencode = "2.4.3"`（迁移），界面选中 DSH（`t1-upgrade-340-settings.png`，输入档 `t1-settings-3.4.0-input.json`）。`targetVersion: "2.3.9"`（清单里没有）→ 有效版本回到清单默认 `2.4.3`；之后随便存一次设置，磁盘文件里旧 `targetVersion` 消失、改成 `targetVersions`（原值 `2.3.9` 原样保留，见 O-6）。

### 3-2 DSH 连线与时间（PASS）
连线的第 5 步文字：`客戶電腦下載 DSH（約 180 MB）、解壓（約 40 秒）並啟動 Agent`（OpenCode：`客戶電腦下載 OpenCode（約 130 MB）並啟動 Agent`）。连线对话框 ~4 s 就关了（建隧道、开始协助、开画面、送模型 API），DSH 的下载/解压在 Agent 区显示：`下載 DSH 0.3.0-rc.2（n%）` → `解壓 DSH（n%）` → `啟動 DSH…` → 就绪（`t2-dsh-downloading.png`）。时间线文件 `t2-connect-timeline-arm64.txt` 等：

| 场景 | 连线完成 | 下载 | 解压 | 启动（日志 `dsh ready … in`） | Agent 就绪 | DSH 界面载入完 |
|---|---|---|---|---|---|---|
| arm64，一般权限，冷（装包） | 7.6 s | 12→37 s（~25 s） | 38→88 s（`42493 files in 50541 ms`） | 18.5 s | **108.8 s** | 124 s |
| arm64，管理员，冷（同时在后台删旧 x64 目录） | 6 s | 13→52 s | 52→138 s | 36 s | 174.5 s | 200 s |
| x64 仿真，一般权限，冷 | 7 s | 11→31 s | 31→77 s（47 s） | 41.8 s（同时后台删旧目录 29 s） | 122 s | 139 s |
| 热重连（DSH 已装），arm64 | — | — | — | 11～21 s | 15～26 s | 接回对话时 +27～33 s，否则 +15～17 s（见 O-2） |

DSH 界面：地址 `http://127.0.0.1:47401/`（隧道本地端口）；DSH 全站简体中文（「探索未至之境」「工作区」…），模型显示 `mock-text`，工作区 `aftersale`；栏宽 494 px 时布局正常（`t2-dsh-real-screen.png`），模拟 390 px 也没有横向溢出（`t2-dsh-narrow-390.png`）。`dsh.log` 只有每次启动的标题行（15 行，没有 stderr）= 没有 DSH 警告。工具清单恰好 13 个：`apply_patch, ask_user_question, cua_run_code, edit, glob, grep, job_kill, job_list, job_output, pwsh, read, todo_write, write`（`mock-requests.jsonl`）。
覆盖层（`dsh-overlay-elevated.yml`）：`preset-aftersale`、`pwshPath`、`documentsDirectory`、`ui-cua`/`cua-windows`（`helperPath` 指向 x64 辅助程序 `win-x64\dsh-cua-windows.exe`）、`aftersale-guard`（`protectNames: [HWiNFO64_KEY]`、`protectDirs`）都在；文件里没有金钥（只有 `apiKeyEnv: AS_MODEL_API_KEY`）。
- 外部链接：页内 `target=_blank` → VM 的 Edge 打开 `https://example.com/…`（`t2-popout-external.png`）；`window.open(同源)` → 弹出独立窗口，载入完整版 DSH（已登录，`t2-popout-window.png`），关闭后正常。

### 3-3 聊天、确认、拦截、金钥保护（PASS）
全部用真输入框发 `[[CALL …]]` 让 mock 模型调工具：
- shell：`Write-Output 中文測試; …` → 工具结果 `中文測試 / 5.1.26100.9974 / KEYLEN=0 / DSH_HOME,DSH_INSTALL_DIR,DSH_NODE_EXECUTABLE,DSH_PROFILE,… / …\dsh\tmp / …\dsh\docs\deepseek-harness\default-workspace`（`t3-chat-shell.png`）。
- ask：`Stop-Process -Name nonexistentproc123 …` → DSH 卡片「等待审批 · 需要确认（危险命令清单：Stop-Process *）」+ 拒绝 / 允许一次，控制端分页「待你確認」、卡片 `oc.pending=1`（`t3-approval-card.png`）；点「允许一次」→ 输出 `STOPPROC-DONE`、状态回到就绪。`Remove-Item C:\qa350\victim -Recurse -Force` → 点「拒绝」→ 工具结果 `Error: the user rejected tool "pwsh"`，受害文件还在。
- deny：见总表 3c。
- HWiNFO：在 `%LOCALAPPDATA%\AfterSale\tools\HWiNFO` 放一个哑 `HWiNFO64_KEY.txt`（内容 `DUMMY-…`，非真金钥）和 `readme.txt`。9 种读 / 搜 / 写方式全部得到 `Blocked by AfterSale policy (protected file)…`；哑金钥内容没有出现在任何工具结果、mock 日志、DSH 历史里。
- 中断：`t3-interrupt-modal.png`。

### 3-4 / 3-5 重新连线与清理
- 时间线与每次的 `session/list`：`t4-*.txt`、`t5-*.txt`（`clean.ps1` 的原样输出）。
- 员工斷開 4 s 内：进程 0、`conn-*` 无、`home` 只剩 `sessions`、`storages`、`tmp/work` 0/0、CU 日志无；对话历史（`sessions\…\session.v4.jsonl.zstd`）一直保留，从 1 个到 4 个。
- 控制端被杀：被控端 `session heartbeat timeout (RustDesk connection stays; password not rotated)` → `closing session … (Timeout)` → `dsh cleanup: 1 conn dir(s), 1 CU log(s) removed; leftovers 0`。
- **接回对话**：当时有 2 个有内容的对话（外加 1 个空白的）；之后每次重连，`dsh: reopened session …-8c8659499fdfd`（最新有内容的那个）= 对。失败的两次见 B-1。

### 3-9 金钥与 token 扫描
- `leak.ps1`（`scripts/`）逐文件做二进制搜索（UTF-8 + UTF-16LE）：**假金钥全文**、**假金钥特征片段**、**当前 cookie 值前 80 字符**，以及正则 `[?&]token=[A-Za-z0-9_.~-]{16,}`。范围：`%LOCALAPPDATA%\AfterSale`（logs、dsh、oc、downloads、tools、state.dat、rustdesk、components 里的 dsh/stress/windows-mcp）、`%APPDATA%\AfterSaleController`（含 main.log、settings.json、Local Storage、Cache）、`%APPDATA%\AfterSaleRD`、`%APPDATA%\RustDesk`、`%LOCALAPPDATA%\rustdesk`、`%TEMP%`、`C:\Windows\Temp`、PowerShell 历史目录。
- **DSH 运行中**（含 `conn-*` 覆盖层、`.credentials.yaml`、`profiles`）：2,142 个文件，金钥 / cookie **0 命中**；token 正则 2 次命中都在 WebView2 自带的广告过滤规则库 `Subresource Filter\Unindexed Rules\…\Part-RU`（里面有一条别人网站的 `token=eyJ…` 规则，与我们无关，已看上下文确认）。
- **全部停止后**（`t9-leak-scan-final.txt`）：64,338 个文件，金钥 / cookie 0 命中；token 正则（排除 components）1,579 个文件 0 命中。
- 进程命令行：`node … web --patch …\aftersale.patch.yml --no-open --host 127.0.0.1 --port N`，没有金钥也没有 token。DSH 自己的环境变量 `DSH_WEB_URL=http://127.0.0.1:N`（不带 token）；shell 工具的环境里没有任何值含 `token=`，也看不到 `AS_MODEL_API_KEY`。
- 我自己留下的东西：证据目录里没有假金钥（脚本里的那一行已替换）；`mock-requests.jsonl` 没有 Authorization 头。

## 4. 没测到的
- Windows 10 的 Computer Use 警告（VM 是 Win11，只做了静态对照）；真的 x64 Win11 机器上的 CU；任何 Computer Use 功能（M 测）。
- x64 **控制端**安装包。
- 真实网络（VM 自连，隧道是本机回环，页面加载时间不代表真实网络）。
- 管理员被控端的「客户斷開」「程序退出」「杀控制端」（提权版没有 CDP；只测了员工斷開、窗口关闭正常退出、Job/清理）。
- 通过控制端「傳送 HWiNFO」真的传一次（哑金钥是我手工放的，所以没走 3.4.0 的传送流程）；`defaultAction: ask`；`/agent/update` 升级按钮（清单里每个 Agent 只有一个版本）。
- 配对回退路径 `{"path":"/?token=…"}`（cookie 路径可用，没有退回）；`thinkingFormat`（deepseek / zai）对真实模型的效果。
- 真模型对系统规则的遵循（只用 mock）。

## 5. 缺陷与观察

### B-1（Medium，控制端；**复测后：已修复**，见 §7）重新连线时「接着上次的对话」有时没接上
- **步骤**：被控端（arm64，一般权限）连线 → 在 DSH 里发几条消息（建 2 个对话）→ 员工斷開 → 再连（同一密码）。重复 7 次（含 1 次杀掉控制端再启动后连线）。
- **预期**：每次都 `dsh: reopened session <最新有内容的对话>`，DSH 界面直接显示上次的对话（PRD 2.3）。
- **实际**：5/7 接上；**2/7 没接上**（杀控制端后的那次、另一次 `t4-cycle4`）：界面停在 DSH 自己建的空白新对话（`blank: true`），上次的对话还在列表里但要员工自己去找；`main.log` 里**既没有 `reopened`，也没有 `resume: …` 的错误行**（静默失败）。
- **线索**：`controller/src/main/connection.js` 的 `resumeDsh()` 用 `Promise.race([executeJavaScript(...), sleep(9000)])`，超时就当没有。我在重连过程中每 0.7 s 对 DSH 页面发一次同源 `session/list`（`t4-cycle6-latency.txt`）：页面加载时有三次分别卡了 **5.4 s、12.5 s（`list` 本身 8.8 s）、13 s**，列表平时 0.1～0.5 s。VM 是 4 核 arm64，真实客户电脑可能更快，但 9 秒没有余量。失败的两次里，分页从 `loading` 到 `ready` 只用了 16～17 s（没有第二次重载），和「没执行 resume」一致。
- **影响**：员工以为接着上次的对话，其实是空白的；一般不丢数据（对话仍在 DSH 列表里）。
- **建议**：超时放到 ≥ 20 s，或失败时重试一次、并在 main.log 写一行 `dsh resume: timed out`。

### B-2（~~Medium~~；**复测后：非缺陷**，见 §7）接回去的旧对话沿用当初的系统规则（首轮的错误判断，保留原文）
- **步骤**：① 被控端一般权限连线，在对话 A 里聊几句（系统规则写「你沒有管理員權限…」）。② 斷開，被控端改成**管理员运行**（`admin=true`、状态卡「權限：管理員」、`IsInRole(Administrator)=True`）。③ 再连，DSH 自动接回对话 A，发一条消息。④ 在同一个 DSH 里新建对话 B，发一条消息。
- **预期**：两个对话发给模型的系统规则都是「被控端程式以系统管理员权限执行，你的命令也有管理员权限…」，HWiNFO 一节是「可以启动 HWiNFO」。
- **实际**：对话 A（接回的）发给模型的 `system` 里仍是「**你沒有管理員權限**…」和「**被控端沒有管理員權限，不能啟動 HWiNFO**」（`mock-requests.jsonl` 第 49～53 条（从 0 数起），同时该会话里 shell 返回 `True`）；对话 B（新建）是对的（第 54 条，覆盖层 `dsh-overlay-elevated.yml` 第 65 行也对）。OpenCode 模式看起来有同样现象：一般权限的被控端上，OpenCode 打开的是开发阶段留下的旧对话（「电脑配置查询」），发给模型的系统规则却是管理员版本（第 34 条）；旧对话当初的权限状态我没法确认，所以这条只作旁证。
- **原因（推断）**：DSH / OpenCode 把对话建立当时的系统规则存进对话里，接回时不重新生成；而 3.5.0 每次连线都会接回最新的对话，所以规则实际上冻结在「这个对话第一次发话时」。守卫（危险清单、金钥保护）每次启动都是新配置，**不受影响**（接回的对话里金钥保护照样生效）。
- **影响**：客户升级成管理员后 AI 仍然说「不能启动 HWiNFO / 请客户以管理员重新启动」；员工之后在 系統設定 改的客服规则、HWiNFO 放的位置、压力测试脚本路径（版本号在路径里，升级后旧路径会被删）按推论也不会套用（这三项我没有单独测）。
- **建议**：确认 DSH 是否有「每回合重新取 system prompt」的开关；没有的话，接回对话时在第一条消息里补一段「当前环境」，或改成每次连线新建对话 + 把上次对话摘要放进去。

### O-1（Low，控制端；**复测后：已修复**）重连时第 5 步文字总是「下载…」版本
重新连线（DSH 已装好）时连线对话框里仍写 `客戶電腦下載 DSH（約 180 MB）、解壓（約 40 秒）並啟動 Agent`（OpenCode 同样，已装好时仍写「下載 OpenCode（約 130 MB）」）。规格是「`components.dsh` 缺才写下载，否则 `啟動 Agent`」；但连线时 `Status` 还没取到（`this.status` 为空，按「当作没装」处理），所以「啟動 Agent」那种写法实际上出不来。对话框只显示 ~4 s，影响很小。

### O-2（Info）DSH 页面加载慢，接回对话要加载两次
DSH 首页 61 个资源、压缩后 404 KB、解压后 11.6 MB，VM 里加载一次 15～20 s（本机回环 + 4 核 arm64）；接回上次对话要再 `loadURL` 一次，所以重新连线「从按连线到界面可用」约 49～57 s（Agent 就绪只要 15～26 s）。真实网络下可能更长，值得在真机再量一次。

### O-3（Info；**复测后：已修复**）被控端日志里会打印 cookie 名称
`dsh pair: cookie dsh-auth-yM39SeWRk9O3FchQRYWO-… for 127.0.0.1:47401`。只是名称（不是值），但名称跨所有连线、所有重启都一样（说明它来自 DSH 持久的签名密钥，不是每次随机），值没出现在任何日志里（扫描 0 命中）。规格只要求不打 token，已满足；如果想更保守可以只写「cookie set」。

### O-4（Info）CU 辅助程序在 DSH 一启动就有
没有用 Computer Use 的情况下，DSH 启动后就有 2 个 `node.exe` + 2 个 `dsh-cua-windows.exe`（arm64 上跑的是 x64 辅助程序，仿真）并建立 `dsh-cua-windows.log`；断开后都被清理。只是知道一下：CU 的 CPU/内存开销从连线那一刻起就存在。

### O-5（Info）被控端被强杀时，凭据文件留到下次启动
`taskkill /f AfterSaleAssistant`：DSH 和 CU 进程随 Job 一起结束，但 `.credentials.yaml`、`profiles`、`conn-*`（覆盖层 + 守卫）、`tmp` 里 3 个文件、CU 日志留在磁盘，直到下次启动被控端才清（日志 `dsh cleanup: …`）。这些文件里没有模型金钥（扫描 0 命中），符合设计；列出来是因为 `.credentials.yaml` 里存什么没有读（DSH 自己的文件）。

### O-6（Info）其他
- 迁移后，清单里没有的旧 `targetVersion`（如 `2.3.9`）会原样留在 `settings.json` 的 `targetVersions.opencode`，有效版本则回到清单默认值；无害。
- 状态卡里，有警告时 `畫面操作` 一行显示警告文字而不是「DSH 內建 Computer Use」，3 条警告会各占一行（与 Demo v8 的 `screenTxt` 一致，规格没写清楚）。
- OpenCode 模式下，shell 输出不加 `[Console]::OutputEncoding=…` 前缀会是乱码（`����OC�yԇ`）——这是 3.4.0 起就有的行为，靠系统规则里的 UTF-8 前缀规则解决；mock 模型不会加前缀，所以我手动加了一次确认。
- 解压比规格写的「约 40 秒」慢：arm64 50 s、管理员版 86 s（同时在后台删旧版目录），x64 仿真 47 s，启动在 x64 上 42 s（有一半时间在跟后台删目录抢磁盘）。
- DSH 的系统规则（`dsh-system-prompt.txt`）里没有 UTF-8 前缀规则、有 `Blocked by AfterSale policy` / `the user rejected tool` 的提示、`cua_run_code` / `SESSION_LOCKED` 的说明、压力测试命令带 `-WorkRoot …\dsh\tmp\AfterSaleStress`；正文约 50 行 + 客服规则 + DSH 自带的工具说明，符合规格。

## 6. 清理与证据
- VM：测完用 `shutdown /s` 正常关机，现在是 stopped；**没有还原快照**。已做的清理：卸载控制端（静默）、删 `%APPDATA%\AfterSaleController`、删 `%LOCALAPPDATA%\AfterSale\dsh` 和 `tools`（含哑金钥文件夹）、旧日志放回、删 `C:\qa350`、删计划任务 `QA350_*`、删用户环境变量 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`（为了让被控端开 CDP 临时设过）。**留下的变化**：`components\dsh\0.3.0-rc.2-arm64`（与测前一样，但是重新下载的）；`oc\data` 里多了我在 OpenCode 里测的几个对话；Windows 在管理员测试时建了一个系统还原点（07:25）；`C:` 剩余 8.3 GB（测前 8.4 GB）。
- Mac 上：截图 `/Users/m/Desktop/AfterSale/V3.5.0-test-screenshots/`（无金钥；t2-dsh-ui-agent-view / t2-dsh-ready-workbench 是加载中途的画面，真实画面见 t2-dsh-real-screen）；日志 / 时间线 / `clean.ps1` 输出 / 覆盖层 / 系统规则 / mock 请求日志 / 脚本在 `/Users/m/Desktop/AfterSale/V3.5.0-test-evidence/`（`controlled.log`、`dsh.log`、`controller-main.log`、`mock-requests.jsonl`、`dsh-overlay-elevated.yml`、`dsh-system-prompt.txt`、`t*-timeline.txt`、`t5-*.txt`、`t9-leak-scan-*.txt`、`scripts/`）。

## 7. 复测（b1b9bec）

测试日期：2026-12-15，同一台 VM、同样的规则（没动网络、没还原快照、没有真金钥、没有 commit/push、没改产品代码）。对象：`dev-3.5.0`@b1b9bec，CI 控制端 run 49493765395、被控端 run 49493760057，都 success。方法同首轮；证据在 `V3.5.0-test-evidence/r2-*`，截图 `V3.5.0-test-screenshots/r2-*`。

| 项目 | 内容 |
|---|---|
| 控制端 arm64 | artifact `controller-arm64`（zip 139,866,222 B）→ `AfterSaleController-3.5.0-arm64-setup.exe`，SHA256 `7c4e3713…40b28` 与 .sha256 **吻合**；静默安装 65 s；ProductVersion 3.5.0.0 |
| 被控端 arm64 | artifact `AfterSaleAssistant-arm64`（zip 12,156,854 B）→ exe SHA256 `4aa5bf06…c0e6a` **吻合**；`3.5.0 (aarch64)` |
| 环境 | 控制端和被控端同机自连；VM 里 DSH arm64 包已在（上轮留下），所以这轮没有冷下载；模型仍是 Mac 上的 mock + 假金钥 |

### 7-1 结果总表

| # | 项目 | 结果 | 数字 / 证据 |
|---|---|---|---|
| 1 | B-1 重连接回对话（7 次，含杀控制端再启动） | **PASS，B-1 已修复** | 7/7 `dsh resume: reopened session-…bc2a17b3c9bc`（最新有内容的那个）；DSH 界面显示上次对话（`marker-B`）；页面只加载一次；每次 2 个会话不变，没有多出空白会话；Back 不会落在 JSON 页面。细节见 §7-2 |
| 2 | B-2 复核 | **非缺陷** | 见 §7-3 |
| 3a | 复核修正 3：`-Steps "tunnel,open,config,dshstress,close"` | **PASS** | `controlled.log`：`stress cleanup (…\dsh\tmp\AfterSaleStress): exit Some(0)`（`actions: deleted …`）出现在 `dsh cleanup: 1 conn dir(s)` **之前**；脚本自己的检查行 `… before tmp was emptied (expect True): True (lines 37 / 38)` |
| 3b | 强杀后留着 WorkRoot，重启 | **PASS** | `taskkill` 后 `dsh\tmp\AfterSaleStress` 和 `conn-*` 还在、DSH/CU 进程随 Job 结束；重启被控端：启动后 3 s 内先 `stress cleanup (…\dsh\tmp\AfterSaleStress) … deleted …`，同一秒 `dsh cleanup: 1 conn dir(s)`；之后 WorkRoot 已不在 |
| 4 | 复核修正 4：`switch` 步骤 | **PASS** | DSH → OpenCode（7 s 就绪，`dsh conn dirs` 空）；之后 DSH 配置带 `targetVersion 2.4.3` → **200**，日志 `agent config: targetVersion "2.4.3" is not in this build's manifest for dsh; using Some("0.3.0-rc.2")`，DSH 0.3.0-rc.2 正常运行；`update 0.3.0-rc.2` 不带 agent（OpenCode 时）400、`update dsh 9.9.9` 400、坏 `thinkingFormat` 400 |
| 5a | O-3：配对日志不含 cookie 名称 | **PASS** | 新日志 `dsh pair: cookie set for 127.0.0.1:47401`（日志文件里更早的 `dsh pair: cookie dsh-auth-…` 是上一轮旧版本留下的） |
| 5b | O-1：新的第 5 步文字 | **PASS** | DSH：`客戶電腦啟動 Agent（第一次要先下載 DSH 約 180 MB、解壓約 1 分鐘）`；OpenCode：`客戶電腦啟動 Agent（第一次要先下載 OpenCode 約 130 MB）`；已装好时不再写「下載 … 解壓」 |
| 6 | 守卫 abb2a69（金钥） | **PASS** | 原来 10 个绕过（read、pwsh 绝对路径 / `$env:`、glob、grep、`type …HWiNFO64_K*`、ls 目录、读同夹另一文件、write 金钥、拼字）全被挡；新增 17 种（8.3 短名 `AFTERS~1` / `HWINFO~1.TXT`、通配符 `After*\tools\HW*\HWiNFO64_K*` / `?`、`%LOCALAPPDATA%` / `%USERPROFILE%` / `$env:USERPROFILE` / `~`、`..`、正斜线、`\\localhost\C$`、对短名目录的 grep / glob）**全部 `Blocked by AfterSale policy (protected file)`** |
| 6b | 正常启动 HWiNFO 不受影响 | **PASS** | 放一个哑 `HWiNFO_ARM64.exe`（复制的 `whoami.exe`，不是真 HWiNFO）后，用系统规则里的 `Start-Process … -ArgumentList '-l"…" -poll_rate=2000 -log_format=1 -max_time=60'` 命令：先出现**危险命令清单**的确认卡（`Start-Process *`，不是守卫），允许后 `started pid-ok=True / True` |
| 6c | `defaultAction ask` | **PASS** | 系统设定「其餘命令」改成「詢問」并套用 → 日志 `default=Ask`；`write` / `edit` / `apply_patch` 出确认卡「需要确认（默认：修改文件也要确认）」，拒绝后文件没建立；`read` 不询问；普通 shell 出卡「…危险命令清单以外的命令也要确认」 |
| 7 | 回归冒烟 | **PASS** | DSH：中文输出 `中文回歸測試`、ask 卡 + 控制端「待你確認」+ 允许、deny、金钥保护、中断（`conn:view interrupt` → `count:1`，没有残留进程）；员工斷開 7 s 内干净（进程 0、`conn-*` 无、`home` 无凭据、`tmp/work` 0/0、CU 日志无）；OpenCode：连线 30 s 就绪，shell 中文正确（带 UTF-8 前缀）、`Format-Volume` → `Permission denied: shell`，斷開后 `oc\conn-*` 清掉 |
| 7b | 金钥 / token 扫描 | **PASS** | DSH 运行中：64,373 个文件，假金钥 / 假金钥片段 / cookie 值 **0 命中**；`?token=` 正则（排除 components）1,613 个文件 0 命中；Mac 上的 `r2-*` 证据和截图里也 grep 过，0 命中 |

### 7-2 B-1：重连接回对话（PASS）
做法：先建 2 个有内容的对话（A，再 B），然后重复「员工斷開 → 再连」6 次 + 1 次「杀控制端 → 等 28 s → 重启控制端 → 再连」（`r2cycle.sh`，每次记录时间线、页面导航、会话列表、`main.log`）。

| 项目 | 复测（b1b9bec） | 首轮（bfa7b88） |
|---|---|---|
| 接回成功 | **7 / 7**（`dsh resume: reopened …`），界面显示 B 对话（最新）；另有 1 次管理员连线、1 次「新会话后」也接对了 | 5 / 7，2 次静默失败 |
| 页面加载次数 | **1 次**：先短暂载入 `http://127.0.0.1:47401/__as/v1/info`（`frameNavigated`），在这个页面里列会话、写 localStorage，然后 `/` 只请求 1 次（`r2-cycle*-loads.txt`：`document request …/`、`frameNavigated …/` 各 1 行） | 2 次（先加载 DSH 再重载） |
| 从按「連線」到可用（arm64，热） | **约 22～24 s**（点击后 18 s Agent 就绪 + 4～6 s 界面就绪；7 次：24.2、24.2、24.2、24.2、26.3、26.4、25.2 s，从轮询起点算，点击在 2.0 s） | 49～57 s |
| 每次连线多出的空白会话 | **没有**：会话数一直是 2（`session/list` 每次都是 B、A）；我自己新建对话时才会 +1 | 重连时 DSH 会新建 / 复用空白会话 |
| 导航历史 | `Page.getNavigationHistory` 只有 1 项（`http://127.0.0.1:47401/`），`history.length = 1`；`history.back()` / `history.go(-1)` 后仍在 DSH，页面里没有 JSON（`r2-back-check.txt`） | — |
| 日志 | `main.log`：`dsh resume: reopened <id>`（共 12 行：reopened 11、none 1 = 第一次连线没有历史） | 没有日志，静默 |

补充：管理员被控端重连（提权实例，DSH 已装）接回对话用了约 42 s（`reopened` 在连线后 42 s），比一般权限的 22～24 s 慢；原因没查（页面里 Defender / 提权的开销，首轮也看到提权实例更慢），不算缺陷。

### 7-3 B-2 复核：非缺陷
- 首轮证据重读：`mock-requests.jsonl` 第 49 条（elevated 后接回的旧对话）`messages[20]`，role 为 `user`，内容以 `The following replaces the earlier instructions from deployment:persona-prefix.` 开头，后面是完整的新系统规则（含「被控端程式以系统管理員權限執行，你的命令也有管理員權限」）；第 50～53 条里它都留在 index 20（只发一次，之后一直在对话里）。我首轮只检查了 `messages[0]`（`system`），所以误判。
- 复测重现：在一般权限下建立的对话 B → 员工斷開 → 被控端改成管理员运行（日志 `--elevated-from`、`admin=true`）→ 重连，DSH 接回对话 B → 发一条消息：发给模型的请求（`r2-mock-requests.jsonl` 第 7、8 条）`system` 仍是旧的「你沒有管理員權限」，但 `messages[10]`（`user`）是 `<system-reminder> The following replaces the earlier instructions from deployment:persona-prefix. # 系統規則…（管理員版，含「你的命令也有管理員權限」）…`，长度 3,379 字，只出现 1 次（`r2-b2-replaces-reminder.txt`）。
- 结论：**B-2 不是缺陷**。没有测的：真实模型会不会遵循这条「对话中途的替换提醒」（mock 模型不读规则）；M 用真金钥时留意一下（例如接回旧对话后问它「你有没有管理员权限」）。

### 7-4 复测中的新观察（都不算缺陷）
- **R-1（Info）**：`defaultAction` 改成「詢問」并「套用到已連線」后，Agent 重启、DSH 接回的那个**很长的对话**（几十轮）里，我用 CDP 注入的输入框按 Enter 没有送出（文字堆在输入框里，2 分钟内没有变化）；新建对话后正常。可能是我注入按键的方式 / 那个很长的对话在 arm64 VM 上太慢，没有复现条件，不能确定是 DSH 或控制端的问题，只记一笔。
- **R-2（Info）**：这轮新装的控制端第一次连线时，Windows 防火墙弹出「是否要允许公共网络和专用网络访问此应用」（RustDesk Remote Desktop，发布者未知；`r2-dsh-resumed-screen.png`），和 3.4.0 报告的 O-4 同一个行为（控制端带的 RustDesk 没有防火墙规则）。我没有按「允许」，窗口一直挂在屏幕上。
- OpenCode 模式接回的是 VM 里已有的旧对话（上百条消息），所以 `[[CALL …]]` 第一次被 OpenCode 夹带的 `<system-update>` 消息盖掉过一次（mock 按「最后一条消息」决定），重发后正常；这是测试方法的限制，不是产品问题。

### 7-5 没测到的（复测）
- 真模型对 `persona-prefix` 替换提醒的遵循（见 §7-3）；真实 HWiNFO 的启动（只用哑 exe 验证守卫不拦）；真实网络下的加载时间（VM 自连）；冷下载（DSH 包本来就在 VM 里）；x64 被控端、管理员版的杀控制端 / 客户斷開（同首轮）。

### 7-6 复测后的清理与证据
- VM：卸载控制端、删 `%APPDATA%\AfterSaleController`、删 `AfterSale\dsh` 和 `AfterSale\tools`、旧日志放回、删 `C:\qa350`、删计划任务和临时环境变量、删复测期间 Windows 自动建的 `rustdesk.exe` 入站封锁规则；VM 已正常关机，没还原快照。
- 证据：`V3.5.0-test-evidence/r2-*`（`r2-controlled.log`、`r2-dsh.log`、`r2-controller-main.log`、`r2-mock-requests.jsonl`、`r2-cycle*-timeline.txt` / `-loads.txt` / `-latency` 等、`r2-guard-*.txt`、`r2-leak-scan-running.txt`、`r2-b2-replaces-reminder.txt`、`r2-back-check.txt`、`r2-switch-run.txt`、`r2-dshstress-*.txt`、`r2-hardkill-restart-log.txt`）和新增脚本 `scripts/r2cycle.sh`、`scripts/loads.mjs`；截图 `V3.5.0-test-screenshots/r2-*`。
