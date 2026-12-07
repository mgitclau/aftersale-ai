# 3.3.1 测试报告

**结论**：P1–P6、W1–W3、R、U 全部 PASS（arm64 全测，x64 冒烟 P1/P3/W1/W2 PASS）。没有 Critical/High 缺陷；提出 1 条 Low–Medium（短窗口下“不能手动更新”的原因行被隐藏）和若干 Low/Info。UAC“否”分支这台 VM 无法产生，没测。

测试日期：2026-12-07（VM 时钟 UTC+9，日志里的 Z 时间比 VM 本地时间早 9 小时）　测试者：QA 子代理　规则：只测试、不改代码、不提交 git、不建 tag/release、不动 VM 网络、不还原快照。

## 1. 构建与环境

| 项目 | 内容 |
|---|---|
| 源码 | `mgitclau/aftersale-ai` main@7aec053（被控端 CI run 47823317630）；控制端 run 47822315557（commit 15e01ab，7aec053 没改控制端） |
| 被控端 arm64 | artifact `AfterSaleAssistant-arm64`（zip 11,900,853 B），exe 16,744,448 B，SHA256 `d6ca1905…c9364c` 与 .sha256 **吻合**；日志 `AfterSaleAssistant 3.3.1 (aarch64) start`；窗口右下角 `v3.3.1` |
| 被控端 x64 | artifact `AfterSaleAssistant-x64`（zip 13,598,925 B），exe 19,437,568 B，SHA256 `dc3e5004…36fa61` **吻合**；日志 `3.3.1 (x86_64) start` |
| 控制端 arm64 | `AfterSaleController-3.3.1-arm64-setup.exe`（139,828,004 B；artifact zip 139,834,720 B）SHA256 `68a452c2…f1fd5` **吻合**；静默安装 59 s；ProductVersion 3.3.1.0；main.log `start v3.3.1 win32/arm64`。x64 控制端没装（x64 冒烟用 arm64 控制端连 x64 被控端） |
| VM | UTM “AfterSale-Win11”，Win11 ARM64，屏幕 800×600。窗口请求 560×600，被控端自己限制在工作区内，实际客户区 **560×497**（任务栏占位）→ 在这台 VM 上被控端**始终处于短窗口紧凑布局**（CSS `max-height:580px`）。要看 560×600 的正常布局，用 CDP 把视口模拟成 560×600（文件名带 `560x600`），真实窗口截图不带尺寸后缀 |
| 方式 | 被控端 WebView2 CDP 9444、控制端 9333（页面内 JS 计时，精度 10–20 ms）；窗口/进程观察器（20 ms，进程名 `AfterSaleAssistant,AfterSaleRD`）；GUI 程序用计划任务起在 m 的交互桌面；整屏截图。下载用 4 MB 并行区块 + 新签名 URL（控制端 140 MB 约 3 分钟） |
| **提权后的被控端没有 CDP** | 提权（管理员）的 WebView2 宿主不吃 `--remote-debugging-port`：用户环境变量 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`、HKCU 的 WebView2 策略 `AdditionalBrowserArguments`、计划任务 Highest 里进程内设变量，三种都试了，提权实例的 `msedgewebview2` 命令行里都没有该参数。所以提权实例的 UI 改用“提权计划任务里 SendInput 点击 + 整屏截图 + controlled.log”来测；变量和策略已在测试后删除 |
| 官方 RustDesk 档案 | 开测前备份 `%APPDATA%\RustDesk` 并逐文件 SHA256；测完还原，三处目录（`%APPDATA%\RustDesk` 183、`%LOCALAPPDATA%\rustdesk` 107、`C:\ProgramData\RustDesk` 6）哈希与开测前**零差异** |
| 防火墙基线 | 开测时 Private 上有 6 条 Query User 入站 Block（`rustdesk.exe`×2、`aftersalerd.exe`×2、`…\1.5.3-as2\aftersalerd.exe`×2）；`FW:1|0|0|1` → 已封鎖，与任务书一致。系统还原 C: 关（`SR:0|0|0|C:`）。 |

## 2. 结果总表

| # | 项目 | 结果 | 数字 / 证据 |
|---|---|---|---|
| P1 | 权限检查（非管理员，`--no-elevate`） | **PASS** | 3 次结果相同：管理员权限 ✗ 未開啟（按钮 以管理員身分重新啟動 + 提示 重新啟動後 ID 和密碼不變）、防火牆 **已封鎖**、系统还原 **無法檢查**、伺服器 **已連上**；摘要 `有 2 項需要處理，請看下方說明。` + `上次檢查 hh:mm:ss`。耗时（按钮 → 最后一行出现）：**1862 / 2114 / 2258 ms**（其中约 4×150 ms 是逐行显示动画；第一行在 1214/1405/1457 ms 出现）；日志 `permission check in 1174 / 1383 / 1439 ms`，`FW:1|0|0|1`。连线中检查 3522 ms（日志 2860 ms）。截图 `p1-settings-nonadmin-check*.png` |
| P2 | 防火墙变体（非管理员） | **PASS** | 删掉 2 条 as2 路径的 Block → **未允許**（`FW:1|0|0|0`，提示 客服連入時，Windows 會詢問一次… + 备注 以管理員身分執行時會自動允許）；netsh 加入站 Allow → **已允許**（`1|0|1|0`，摘要变成 有 1 項）；再加 Block → **已封鎖**（`1|0|1|1`，Block 压过 Allow）；全删 → 未允許。可选项：用 COM 把 Private 的 BlockAllInboundTraffic 设为真 → **封鎖所有連入**（`FW:1|1|0|0`），随后设回（由独立的提权脚本 + 保险计划任务负责还原，SSH 没断）。**没有**关防火墙 |
| P3 | 以管理員身分重新啟動 | **PASS** | arm64 **8 次**交接（其中 5 次有精确计时）、x64 1 次：**每次都开出提权窗口**，没有一次 WebView2 失败。5 次计时（点击 → …）：旧窗口隐藏 +1.10～1.37 s；旧进程退出 +1.31～1.46 s；**新窗口可见 +1.60～1.88 s**；提权引擎进程启动 +4.44～4.69 s（中间 `firewall rule added` 约 2 s）；日志 `registered=true` ≈ +5 s。ID `338938921`、密码 `39208946` 交接前后不变（截图 `p3-elevated-window.png` 为 已就緒）。日志：`customer asked to restart as administrator` → 新实例 `args=["--elevated-from","<pid>:S-1-5-21-…"]` → `elevated instance takes over; exiting` / `shutting down` / `bye`（旧）→ `admin=true arch=arm64` → `firewall rule added: true` → 引擎 `registered=true`。防火墙规则 `AfterSaleRD`（Inbound/Allow/Any，程序路径 = 引擎）已建。提权实例的 WebView2 用户数据目录 = `%LOCALAPPDATA%\AfterSale\webview-admin\EBWebView`（非提权的是 `webview`）。提权后 开始檢查：arm64 **管理員權限 ✓ 已開啟、防火牆 已允許（当时没有 Query User Block）、系統還原 未開啟 + 按钮、伺服器 已連上**（`FW:1|0|1|0`、`SR:0|0|0|C:`，2458 ms）；x64 提权后 **防火牆 已封鎖**（`FW:1|0|1|1`：Windows 在非提权连线后又建了 Block，见 O-3）。截图 `p3-elev-*.png` |
| P4 | 系統保護 | **PASS** | 点 開啟「系統保護」設定 → `SystemPropertiesProtection` 进程出现、系统属性 → 系统保护页打开（C: 保护“关闭”，`p4-system-protection-dialog.png`），已关闭。`Enable-ComputerRestore -Drive C:\` → 重新檢查 → **系統還原 ✓ 已開啟**，摘要 `全部正常，客服可以順利遠端協助。`（`SR:1|0|0|C:`，`p4-restore-on.png`）；`Disable-ComputerRestore` → **未開啟** 又回来（`SR:0`）。最终保持关闭 |
| P5 | 连线中拒绝提权 | **PASS** | 连线中设置页 以管理員身分重新啟動 **灰掉**，旁边原因 `連線中不能重新啟動，請先斷開連線。`（`p5-settings-connected-560x600.png`）；CDP `invoke('elevate_restart')` 返回 `ERR:連線中不能重新啟動，請先斷開連線。`，2.5 s 后仍 已連線、没有重启、进程 PID 不变 |
| P6 | 伺服器连线 offline | **PASS** | 加自定义服务器 `192.0.2.1`（44 位 key）并使用：准备中 → **+31.7 s** 首页显示 連線伺服器中 + `無法連線到 RustDesk 伺服器，請檢查網路（仍在重試）`；检查 → 伺服器連線 **連不上** + 按钮 重試（1263 ms）。按 重試：日志 `customer pressed retry (Offline)`，引擎重启（PID 636 → 3056），按钮 **重新連線中…（灰）从 +71 ms 到 +31.2 s**；检查 **自己重跑**（+32.0 s，1602 ms），结果仍 連不上、重試 恢复可按（+34.3 s）。30–60 ms 内连点 3 次只有 1 条 `customer pressed retry`。切回内置服务器：+3.5 s 已就緒；检查 → 已連上。自定义服务器已删。`p6-server-offline.png` |
| W1 | 立即更新（未连线） | **PASS** | 点击后 **+45 ms**（x64 +89 ms）密码变、`flash` 绿闪；倒计时 23:59:55（6 s 后读）≈ 24:00:00；`下次更新` = 点击时刻 + 24 h（13:03:03 → 12/8 13:03:03）；引擎 PID 不变（1668）；日志 `customer pressed 立即更新 (new password)` → `password rotated` → `password applied live; connections closed: 0`；toast `密碼已更新，舊密碼已失效`；按钮灰 1.5 s 后恢复。用**新**密码连线 **3.7 s 成功**，用**旧**密码 **21.5 s 后被拒**（`密碼錯誤，或客戶的程式已更換密碼…`）。60 ms 内连点 3 次 → **只换 1 次**（冷却）。x64 同样 |
| W2 | 立即更新（连线中） | **PASS** | 按钮 disabled，title `連線中不能更新密碼`，原因行 `連線中不能手動更新；按「斷開連線」時會自動換新密碼。`（560×600 下可见；紧凑布局隐藏，见 O-1）；`invoke('refresh_password')` → `ERR:連線中不能更新密碼；按「斷開連線」時會自動換新密碼。`，1.5 s 后密码不变、仍 已連線。arm64、x64 各一次 |
| W3 | 持久化 | **PASS** | 立即更新后正常退出再启动：密码仍 `39208946`、`下次更新：2026/12/8 13:08:28` 不变（倒计时 23:57:46 = 13:08:28 − 当前） |
| R | 回归（arm64） | **PASS** | 员工斷開：已連線 → 已就緒，密码不变；客户斷開：+81～191 ms 已就緒，新密码约 1.2–2.4 s 后出现（日志 `customer close: controller informed=true after 1778 ms` → `password rotated` → `password applied live; connections closed: 1`）；新增/删除服务器表单正常，`返回設定` 回到设置页（标题 新增伺服器）；观察器 13:18–13:35（含 8 次提权交接、多次连线/斷開、退出）**`AfterSaleRD` 的窗口 0 个、`--cm` 进程 0 个**（只有 `--server` 和启动时瞬时的 `--check-hwcodec-config`）；**提权版正常关闭窗口（arm64、x64 各一次）**：`shutting down` / `bye`，`AfterSaleAssistant`、`AfterSaleRD` 全消失，`AfterSaleRD` 防火墙规则已删；非提权 `exit_app` 立即退出 |
| U | UI 截图 | **PASS** | 首页（空闲、连线）、设置（检查前、检查后非管理员、检查后管理员）560×600（模拟视口）+ 真实窗口 + 560×420（模拟）；560×420 下设置页可滚到底（页高 871 px，`u-settings-nonadmin-check-560x420-scrolled.png`） |
| x64 冒烟 | P1/P3/W1/W2 | **PASS** | P1：同 arm64 结果，检查耗时 **9581 / 5862 ms**（日志 8877 / 4973 ms，仿真下慢）；P3：x64 → 提权，日志 `admin=true arch=x64`、规则 `AfterSaleRD` 已建、窗口出现、提权后 管理員 ✓ / 防火牆 已封鎖 / 系統還原 未開啟；W1：+89 ms 换密码；W2：按钮灰 + 错误文本 + 密码不变 |

## 3. 没测到的

- **UAC“否”分支**：这台 VM `ConsentPromptBehaviorAdmin=0`，提权静默通过，`declined` 文案（`你按了「否」，仍以一般權限執行`）无法产生。
- 提权实例上通过 `/__as/v1/info` 看 `admin:true`（没起隧道）；只有 `admin=true` 日志和 `--elevated-from` 命令行为证。
- 提权实例里的“UI 已就緒”没有计时（没有 CDP）；用 `registered=true` ≈ +5 s 和稍后截图 已就緒 代替。
- x64 控制端；提权实例连线；24 h 自动换密码；防火墙 Domain/Public 配置、防火墙整体关闭、无网络（三配置全查）；系统还原的策略/服务禁用分支；`立即更新` 后端本身无冷却（冷却在 UI 层，没直接连发 `invoke`）；检查脚本 40 s 超时；重试按钮在“有人连线”时的行为。
- Agent/模型相关（没有 API key）。

## 4. 观察（按严重度）

- **O-1（Low–Medium，被控端 UI）短窗口下“连线中不能手动更新”的原因行被隐藏。** `style.css` 的 `@media(max-height:580px)` 里有 `.refresh-note{display:none}`，而该行同时承载 `下次更新：…` 和灰按钮的原因文字（`.refresh-note.why`）。窗口可用高度 ≤ 580 px 时（这台 800×600 VM、很多 768 px 笔记本）连线中的 立即更新 灰着、没有任何可见解释，只有鼠标悬停的 title；下次更新时间也看不到。560×600 下正常（`u-home-connected-560x600.png` 对 `u-home-connected-cdp.png`）。设置页里提权按钮的原因 `連線中不能重新啟動…` 不受影响（在紧凑布局里也显示）。建议紧凑布局只隐藏 `下次更新`，保留 `.why` 版本。
- **O-2（Info）后端和前端的原因文字不完全一样**：UI 行 `連線中不能手動更新；…`，`refresh_password` 返回 `連線中不能更新密碼；…`（任务书写的是同一句）。不影响功能。
- **O-3（Low，措辞/逻辑）Query User 的 Block 在提权后仍压过程序自己加的 Allow，检查显示“已封鎖”，且文案说“被按了取消”。** x64 提权后 `FW:1|0|1|1`（`AfterSaleRD` Allow 在，Windows 为同一个引擎再建的 2 条 Query User Block 也在）→ 已封鎖，说明 `之前 Windows 詢問時被按了「取消」`。实际上 Windows 只要弹过询问且没被答复/被关掉就会建 Block，客户未必按过“取消”。管理员模式下程序可以删掉自己引擎路径的 Block 规则，让“已封鎖”能自愈（建议，需 M 决定）。本轮 as2 路径的 Query User 规则是在非提权连线之后重新出现的（13:30 提权检查时还没有，13:38 x64 检查时已有；13:41 屏幕上还挂着一个 `RustDesk Remote Desktop`（发布者 未知，路径 `…\1.5.3-as2\aftersalerd.exe`）的 Windows 安全中心询问，`o4-windows-firewall-prompt-x64.png`）。**即 3.3.0 的 O-4 仍在**：询问里仍显示 RustDesk 名称，而这次 权限檢查 正确把结果报成 已封鎖。
- **O-4（Info，测试方法）** 提权的 WebView2 宿主忽略远程调试参数，提权实例没法用 CDP 驱动（见 §1）；后续 QA 提权 UI 需用提权点击 + 截图。窗口第一次点击偶尔没吃到（测试脚本的 SendInput，重点一次即可），不是程序问题。
- **O-5（Info）检查耗时**：arm64 1.2–1.6 s（脚本）+ 约 0.6 s 逐行动画；连线中 2.9 s；x64 仿真 5–9.6 s（PowerShell 在仿真下慢）。检查期间按钮 `檢查中…` 灰着，不会重复触发。
- **O-6（Info）斷開后首页先回 已就緒、新密码约 1.2–2.4 s 后才出现**（旧密码在这段时间还显示）：这是 3.3.0 起的既有行为（先通知控制端再换密码），本轮没有变化。
- **O-7（Info）提权交接的体验**：点击后约 1.1–1.4 s 旧窗口隐藏、旧进程退出，约 1.6–1.9 s 新窗口可见（中间约 0.5 s 没有窗口），引擎约 +4.5 s 才启动（`firewall rule added` 用了约 2 s），约 +5 s 已就緒。设置页的 `restarting` 遮罩（正在以管理員身分重新啟動…）没有截到。
- **O-8（Info）`webview-admin` 目录**：提权实例用它，非提权用 `webview`；两者互不干扰，9 次交接（8 arm64 + 1 x64）没有 WebView2 初始化失败；`webview-admin` 目录在测试结束时被我删除。

## 5. 关键日志（controlled.log，Z = VM 本地 − 9 h）

```
04:01:27Z permission check detail: FW:1|0|0|1
04:01:27Z permission check in 1174 ms: admin=Bad firewall=Warn restore=Na server=Ok
04:03:03Z customer pressed 立即更新 (new password)
04:03:03Z password rotated
04:03:03Z password applied live; connections closed: 0
04:11:24Z permission check detail: FW:1|0|0|0        # 删掉 as2 的 Block 之后：未允許
04:11:49Z permission check detail: FW:1|0|1|0        # 加 Allow：已允許
04:12:02Z permission check detail: FW:1|0|1|1        # 再加 Block：已封鎖
04:13:19Z permission check detail: FW:1|1|0|0        # Private BlockAllInbound：封鎖所有連入
04:15:30Z customer pressed retry (Offline)           # P6
04:19:25Z customer asked to restart as administrator
04:19:25Z AfterSaleAssistant 3.3.1 (aarch64) start, args=["--elevated-from","4752:S-1-5-21-…-1000"]
04:19:25Z elevated instance takes over; exiting / shutting down / bye
04:19:26Z admin=true arch=arm64 machine=AFTERSALE-VM
04:19:29Z firewall rule added: true
04:19:30Z RustDesk engine pid 5200 registered=true id=Some("338938921")
04:30:28Z permission check detail: FW:1|0|1|0 / SR:0|0|0|C:    # 提权后
04:31:37Z permission check detail: SR:1|0|0|C:       # Enable-ComputerRestore
04:33:51Z shutting down / 04:33:52Z bye              # 提权版关闭
04:45:26Z permission check detail: FW:1|0|1|1        # x64 提权后：已封鎖
```

## 6. 清理

- 进程：`AfterSaleAssistant`、`AfterSaleRD`、`AfterSaleController`、`rustdesk`、观察器全部已停，最后检查为空。控制端 3.3.1 arm64 已静默卸载（32 s），安装目录不存在，`%APPDATA%\AfterSaleController` 已删。
- 删除：`%LOCALAPPDATA%\AfterSale\rustdesk`、`%LOCALAPPDATA%\AfterSale\webview-admin`（两者开测前都不存在）、`%APPDATA%\AfterSaleRD`（不存在）、`C:\qa\v331`（下载包、备份、观察器输出、脚本）、我放在 `C:\qa\v324\shots` 的截图；计划任务 `ASCTL_qactld`、`ASCTL_v331clk`、`ASCTL_v331fwba`、`RDResearch_v324shot`、`RDResearch_v331fwba`、`RDResearch_v331obs`、`QA331FwRevert` 已注销（原有的 `RDResearch_v324ctl/ctld/obs`、`v330obs`、`v330unp` 没动）。
- 防火墙：规则 `AfterSaleRD`（程序退出时已删）、`QA331Allow`/`QA331Block` 已删；**as2 路径的 Query User Block**：开测时的 2 条被我删掉，Windows 后来又自动建了 2 条，也已删，所以现在 `…\1.5.3-as2\` 没有任何规则（可以留着删除，属于早先测试的遗留）；**另外 4 条基线规则**（`rustdesk.exe`×2、`…\aftersalerd\aftersalerd.exe`×2）没动。Private 的 BlockAllInbound 已设回，三个配置文件都仍为开启。
- 系统还原：C: 保持**关闭**（`SPP\Clients` 为空）。用户环境变量 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 和 HKCU 的 WebView2 策略项已删除。
- 官方 RustDesk 三处目录与开测前哈希逐一相同（见 §1）。`%LOCALAPPDATA%\AfterSale` 现在是 components/downloads/logs/oc/webview/state.dat（与开测前相同的项目；`state.dat` 里是新的密码和到期时间，`logs\controlled.log` 追加了本轮日志）。
- VM 已关机（`utmctl stop`），没有留 http.server。
- 截图：`/Users/m/Desktop/AfterSale/V3.3.1-test-screenshots/`（27 张）。Mac 上的证据：`/private/tmp/claude-501/-Users-m-Desktop-AfterSale/af0a36ce-cca1-413e-8f17-6bb6060a5f1b/scratchpad/ev/`（`controlled-331.log`、`ctl-main-331.log`、`obsrd-331.txt`、`p3-run5.out`、`fwba.out`）。
