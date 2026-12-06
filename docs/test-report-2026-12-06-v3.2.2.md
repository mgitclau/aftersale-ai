# 3.2.2 测试报告

测试日期：2026-12-06（VM 时钟 2026-12-06，时区 UTC+9；日志里的 Z 时间比 VM 本地时间早 9 小时）　测试者：QA 子代理　规则：只测试、不改代码、不提交 git、不建 tag/release。

## 1. 构建与环境

| 项目 | 内容 |
|---|---|
| 控制端 | CI run 47617775192：arm64 `AfterSaleController-3.2.2-arm64-setup.exe`（SHA256 `c63afe92…eee59` 与 .sha256 文件**吻合**，139.8 MB）；x64 `…-3.2.2-x64-setup.exe`（SHA256 `6f775e02…c581` **吻合**，147.8 MB，等下载完整后才校验并安装）。静默安装各约 23 s。安装后 `ProductVersion` = 3.2.2.0，日志 `start v3.2.2 win32/arm64`、`win32/x64` |
| 被控端 | CI run 47609840429：arm64 `AfterSaleAssistant.exe`（SHA256 `b0f96801…fd54` **吻合**，31.9 MB）、x64（`ac114e3c…75b4` **吻合**，34.9 MB）。一律 `--no-elevate`，`/info` 报 `version 3.2.2`、`arch arm64 / x64` |
| VM | UTM “AfterSale-Win11”，Win11 ARM64 26300，800×600 单一分辨率；单机自连（RustDesk 连自己的 ID 297 823 200）；控制端、被控端同在用户 m 的交互桌面 |
| 模型 | DeepSeek `deepseek-v4-pro`，OpenAI 格式，视觉关闭。key 只经 `window.as.invoke('model:save')`（环境变量/stdin 传入，没有写入任何文件），测完已删（见 §6） |
| 方式 | 控制端通过 CDP（9333）驱动 UI，被控端 CDP（9444）读 UI；窗口列表用 `runw.ps1`（RustdeskMultiWindow）。所有“秒数”来自 main.log / controlled.log 时间戳，或脚本里的 `Date.now()`（CDP 轮询每次约有 ±1 s 误差，已注明） |
| 清洁基线 | 开测前把 arm64 控制端按指定 build 重装，被控端重启（保留的 OpenCode 数据目录 `oc\data` 里有前几轮测试留下的会话，见 §4 D-3） |

## 2. 结果总表

| # | 项目 | 结果 | 数字 / 证据 |
|---|---|---|---|
| A1 | N-1 崩溃后重连 + 回到原对话（arm64） | **PASS** | 连线、Agent 就绪、在 OpenCode 视图发 “請只回覆：第一段對話”，会话 `ses_dba889f4…`。`Stop-Process AfterSaleController -Force`，5 s 后启动、再 6 s 后用**同一个密码**重连：连线对话框 **2.55 s** 就关闭（总计 4.1 s），main.log `closing leftover RustDesk window …(remote)/(forward)`、`closed 2 leftover RustDesk window(s)`（启动后 1.5 s）、`[297823200] session: replaced our own previous session`；controlled.log `session replaced by the same controller (reconnect)` + `closing session … (Replaced)`；没有“沒有建立隧道”。孤儿窗口：杀掉后 remote 窗口 `vis=True 无 owner`（浮在桌面），控制端启动 6 s 后 remote/forward 都 `vis=False` 且还原为普通样式，重连后 remote 窗口 `owner=控制端窗口`，无浮动窗口。点击“連線”→ Agent 就绪（OpenCode 视图已载入输入框）约 **8.0 s**（main.log 隧道 05:08:11.6 → `opened session` 05:08:19.6；CDP 轮询读数 11 s，含轮询误差）。视图落在**同一个会话** `ses_dba889f4…`，先前两条消息仍可见。<br>重做一遍（新建一个干净会话 `ses_db631aa1…`、发 “請只回覆：新對話一號”，杀掉 2 s 后启动、4 s 后重连）：同样 `replaced our own previous session`，落在 `ses_db631aa1…`，消息可见，Agent 就绪 8.5 s。截图 `a1-reconnected.png` |
| A2 | 杀掉 ≥25 s → 遠端連線中；只启动控制端 → 自动清理并回到 已就緒 | **PASS** | 杀后 12 s 被控端仍“已連線”（心跳尚未超时），约 18 s 后日志 `session heartbeat timeout`，26 s 时 UI = 头部 **遠端連線中**（琥珀色）/ 标题 **客服的遠端畫面仍連著這台電腦** / 状态 **AI 已停止** / 计时 **遠端畫面連線 · 1 分 45 秒**，没有“已連線”“客服正在遠端協助你”。此时桌面上浮着孤儿 remote 窗口（`a2-remote-only-desktop.png`），`rustdesk --cm` 存在。只启动控制端、不连线：窗口在启动时（1.5 s 内）被关闭（remote/forward 均 `vis=False`），被控端 UI 在**约 4～5 s 内**回到 **已就緒 / 等待售後連線**，`--cm` 消失。随后同密码重连成功（对话框 2.5 s，Agent 就绪约 7.8 s），回到 `ses_dba889f4…` 原对话。截图 `d3-controlled-remote-only.png`、`a2-after-ctl-start.png`、`a2-reconnected.png` |
| A2+ | 补充：崩溃时同时开着“放大畫面”和“檔案傳輸”窗口 | **PASS** | 杀掉后 remote（style 94000000，带我们的弹出样式）和 File Transfer 窗口都浮在桌面（`a6-after-kill.png`）。控制端重启：`closing leftover … (remote)(files)(forward)`，`closed 3 leftover RustDesk window(s)`，三个窗口全部 `vis=False`；同密码重连 4 s 内成功，`replaced our own previous session` |
| A3 | 客户按“斷開” | **PASS** | `disconnectBtn.click()` → 控制端分页 `未連線 · 連線中斷` **0.51 s**（x64：0.67 s）。密码 74347554 → 10940834（变了），被控端回 已就緒，RustDesk 重启。旧密码重连：**20.8 s** 报“密碼錯誤，或客戶的程式已更換密碼（客戶按過「斷開」會產生新密碼）”，分页保留（`a3-wrong-password.png`）；新密码连线成功。受影响的 `controller` 日志：`tunnel closed and /info does not answer`，不误报 |
| A4 | 同一控制端进程内正常重连不多走清理 | **PASS** | A3 之后新密码重连、B 项里的多次连线、B3 的 重新連線：main.log 里除了控制端启动那一刻，**没有任何** `closing leftover RustDesk window`（隧道开启 → `--connect` 间隔 2.2 s，和第一次连线 2.4 s 一样，没有多出 1.5 s） |
| A5 | `/session/open` 的 controllerId（经 RustDesk 隧道端口 47401 用 curl.exe） | **PASS** | 活动会话中：不同 controllerId → **409** `{"error":"busy"}`；不带 controllerId → 409；太短的 `abc` → 409；同一个 controllerId（取自 settings.json）→ **200** `{"resumed":true,"timeoutMs":20000,"heartbeatMs":5000,…}`，controlled.log `session replaced by the same controller (reconnect)` + `closing session (Replaced)`；被顶掉的控制端分页变 `未連線 · 連線中斷`（token 失效，符合预期），被控端 UI 显示新会话（客服名 `qa-same`） |
| B | N-3 失败/取消的连线不留分页 | **PASS** | 未知 ID `999 888 777`：21.8 s 后分页栏为空（只剩“＋ 客戶”），错误“連線逾時：請確認 ID、密碼，以及客戶的程式是否開著”留在**还开着的对话框**（`#cErr`，按钮恢复可点，`b1-unknown-id-dialog.png`）；在同一个对话框里改成正确 ID + 当前密码 → 2.0 s 连线成功。取消（`取消` 按钮）：连线中分页 `連線中… · ID 999 888 776` 出现，取消后分页立即消失，日志 `connect failed: 已取消`，对话框关闭；这期间另一个已连线分页没断（只是 RustDesk 共用 Port Forward 窗口被关后重开通道，`status failed (1, refused)` 属于设计中的 holdLoss）。连过又丢失的分页（客户按 斷開）保留 `● 未連線 · 連線中斷` + **重新連線** 按钮（`b3-lost-tab.png`）；从分页点 重新連線 用错误密码 → 20.8 s 报密码错，分页仍在。x64 控制端同样 PASS（分页不留）。**副作用见 D-1** |
| C | N-4 測試連線 | **PASS** | 经 IPC 和系统设置界面的“測試連線”按钮（`c-test-blocked-port.png`）：`:9`、`localhost:1`、`:25`、`:6000` → “不能使用這個埠號（網路安全規則封鎖了它），請檢查 API 地址的埠號”；`127.0.0.1:59999`、`[::1]:59999`、`https://127.0.0.1:59999` → “對方拒絕連線：請檢查 API 地址和埠號，或服務是否開著”；`no-such-host.invalid` → “找不到這個網址，請檢查 API 地址”；`not a url`、空 → “API 地址要以 http:// 或 https:// 開頭”；错误 key → 401 “金鑰無效或沒有權限：…”（key 被遮成 `****-123`）；正确 key → “連線成功（451 ms，模型 deepseek-v4-pro）”；错误模型名 → 400 带 DeepSeek 原文；错误路径 → 404 “找不到介面或模型”。全部约 1 s 内返回，**任何地方都没有英文 `fetch failed`**。x64 控制端同样 |
| D | 被控端 UI 三种状态 | **PASS** | 空闲：已就緒 / 等待售後連線（`d1-controlled-idle.png`）；已连线：头部已連線（绿）/ 客服正在遠端協助你 / 遠端協助中 / `售後工程師 · 客服` / `已連線 · 0 分 9 秒`（`d2-controlled-connected.png`，也见 `a2-after-ctl-start.png`）；仅远端：遠端連線中（琥珀）/ 客服的遠端畫面仍連著這台電腦 / AI 已停止 / 遠端畫面連線 · N 分 N 秒，说明文字“客服端已經沒有回應，AI 助手已停止。如果不需要繼續協助，請按「斷開連線」。”（`d3-controlled-remote-only.png`）。三种状态下措辞没有互相混用。x64 被控端同样 |
| E | 冒烟 arm64 | **PASS** | 远端画面：连线对话框关闭 **2.5 s**（`ms` 2521～2567）；Agent 就绪（`opened session`）约 **7.8～8.5 s**。危险命令 `Stop-Process -Name notepad`（danger 清单 ask）：在**新建的干净会话**里出现 拒絕 / 永遠允許 / 允許一次，等待期间 notepad 仍在；按 **允許一次** → notepad 结束，回复“已執行 Stop-Process…”。（注意：在旧会话里没有询问，见 D-3，不是 3.2.2 缺陷。）`永遠允許` 保存的规则 `Stop-Process *` 在断开后重连时已不存在（`/api/permission/saved` 为空），下一次又会询问。员工“斷開”：controlled.log `closing session (Staff)` 05:25:32 → `OpenCode exited` 05:25:33（**≤1 s**），`oc\conn-*` 已删，Windows-MCP python 进程消失；被控端 UI 约 4 s 后回 已就緒（见 D-2）。key 扫描见 §6 |
| F | 冒烟 x64（模拟） | **PASS** | 首次连线（x64 组件首次下载）：被控端 05:29:42 开会话 → OpenCode x64 + Windows-MCP x64 下载安装 + warm-up → `agent running` 05:30:24（**42 s**），控制端 `opened session` 05:30:31（连线点击后 **约 51 s**；本次网络很快，没有 400 MB 的问题）。会话 `ses_db631aa1…` 和 arm64 时是同一个（OpenCode 数据目录共用）。A1 短版：发 “請只回覆：x64 第一段對話”，杀掉 2 s 后启动、4 s 后重连：清理 2 个窗口、`replaced our own previous session`、同会话、消息可见，Agent 就绪约 14.5 s（隧道 05:31:11.4 → `opened session` 05:31:25.9）。E 短版：ask → 允許一次 → notepad 结束；员工 斷開 → `Staff` 05:32:03 → OpenCode exit 05:32:04（≤1 s），`oc\conn-*` 已删。另验 x64：客户 斷開 0.67 s 回 `未連線`、杀掉后 26 s 出现 遠端連線中、重启控制端 6 s 内回 已就緒、`:9` 等 測試連線 文案、未知 ID 分页不留 |
| G | 回归（3.2.1 报告项） | **PASS** | BUG-1 客户 斷開 → 控制端 0.5～0.7 s `未連線`；本轮连线期间无误报断线（A/E/F 共约 20 次连线，没有一次误报 lost）。BUG-3 错误密码 20.8 s、未知 ID 21.8 s（x64 22.3 s），文案正确。BUG-9 每次连线都直接落在 `…/session/ses_…` 且 `input:true`（有输入框，不用点击）。BUG-2（被控端遠端連線中状态）已按 D 验证。`controller` 日志里密码仍以 `********` 遮蔽 |

结论：A1～G 全部 PASS（A 项 5 个子项 + A2 补充；N-1/N-3/N-4 与 PRD 2.3“重连后在原会话继续”在 arm64 和 x64 上均实测通过）。发现 1 个 Low 缺陷（D-1）、1 个 Low/Info 体验问题（D-2）、1 个测试环境污染说明（D-3）。**没有 Critical/High/Medium 缺陷。**

## 3. 没测到的

- **自愈（item 1c，旧的 Port Forward 分页吞掉隧道请求后关闭共用窗口重开）**：真实场景很难触发——启动时已清掉所有 `AS-` 窗口，所以没有“旧分页”可吞。只有单元测试覆盖，我没有真正触发。标记 **未实测（不阻塞）**。
- 管理员模式下的崩溃重连（被控端 `--no-elevate`，管理员模式在本 VM 里 UIPI 会丢弃 CLI 请求，属单机限制，见契约 §6）。
- 1366×768 大屏（VM 只有 800×600）。
- “始终允许”规则的跨机器行为只看了单机重连。

## 4. 发现的问题

### D-1（Low，controller）失败或取消的连线仍把这个 ID 存成“已记住的电脑”
- 步骤：打开“連線到客戶”，ID 填 999 888 777（或随意写错）、密码 12345678，保持默认勾选“記住這台電腦”，按 連線，等 21 s 失败（或连线中按 取消）。
- 预期：N-3 之后分页消失、错误留在对话框；一个从未连上过的 ID 不应留下客户资料。
- 实际：分页确实消失了，但 `%APPDATA%\AfterSaleController\customers.json` 多了 `"999888777": {"name":"測試","device":"","remembered":true,"lastSeen":null,…}`（取消那次是 `999888776`），并出现在连线对话框的“最近連線過”按钮里（`b1-unknown-id-dialog.png`：`測試 · 999 888 777`），也会出现在“客戶與裝置”列表。
- 证据：`customers.json` keys 在失败前后 `297823200` → `297823200,999888777`；取消后再多 `999888776`。
- 来源：`main.js:99`（`if (c.remembered) store.saveCustomer(c)`）在连线开始时就保存了。3.2.1 就有这个行为（开测前 VM 里就留着一个 999888777 的旧分页/记录），不是 3.2.2 引入的；但和 N-3 的意图（失败的连线不留痕迹）不一致。建议：连线成功后再保存，或失败/取消时删除这次新建的记录。已在测试后用 `customer:delete` 清掉这三条。

### D-2（Low / Info，controlled）员工正常“斷開”后，被控端 UI 约 4 s 显示“遠端連線中”
- 步骤：员工在控制端按 斷開（或关分页），观察被控端 UI（用 100 ms 间隔的观察器记录）。
- 实际：点击后 0.4 s 头部从“已連線 / 客服正在遠端協助你”变成 **遠端連線中 / 客服的遠端畫面仍連著這台電腦 / AI 已停止**，持续约 **4 s**，才变成 **已就緒 / 等待售後連線**（记录：`+0.4 s 遠端連線中`，`+4.4 s 已就緒`）。
- 原因：会话（API）先结束，RustDesk 远端连线要等控制端关窗口后约几秒才断，这几秒 3.2.2 新状态按事实显示。文案没错，但对客户来说，“员工明明按了断开却写着客服的远端画面仍连着”有点吓人。建议（可选）：员工主动断开时，被控端在 `session/close` 后短暂显示“正在結束連線…”，或把仅远端状态的出现延迟 5 s。

### D-3（测试环境说明，非缺陷）旧会话自带 `shell * allow` 会让“询问”不生效
- 现象：第一次做 E 时，`Stop-Process -Name notepad`（danger 清单里是 ask，`opencode.json` 里 `Stop-Process *` ask 规则存在、顺序正确）直接执行没有询问。排查：会话 `ses_dba889f4…`（标题 `policy`，上一轮测试用 API 建的）本身带会话级规则 `[{"action":"shell","resource":"*","effect":"allow"}]`，会话级规则排在配置规则之后，覆盖了 ask。换成控制端正常方式建的新会话（`POST /api/session {}`，`permissions` 为空）后，ask 正常出现。
- 意义：3.2.2 重连后会落回“最新的会话”，会话级规则会跟着走。控制端自己建的会话没有这类规则，所以正常使用不会遇到；只有 VM 里这个手工测试留下的旧会话带着。VM 里 `ses_dba889f4…` 仍在（OpenCode 数据目录没有删），下一位测试者注意：如果要测 ask，先新建会话。我没有删它。

### 其它观察（Info）
- 分页副标题在刚连上（0 s）就显示“已連線 1 分”（计时下限 1 分钟），略奇怪，不影响功能。
- 误操作记录：A1 中我第一次调用输入脚本时，传参被 shell 吃掉引号，向会话里多发了一条 “test”（模型回“收到，我在線”），所以会话里 “test” 那一轮是我留下的，不是产品行为。

## 5. 关键时间线（取自日志，Z 时间）

- 杀掉 → 启动（A1）：杀 05:07:57 → 控制端启动 05:08:04.0（`closing leftover` ×2，05:08:05.5 `closed 2`）→ 开隧道 05:08:11.6 → `session: replaced our own previous session` 05:08:13.99 → `opened session ses_dba889f4…` 05:08:19.6。被控端 `session replaced by the same controller (reconnect)` 05:08:13。
- 被控端超时（A2）：杀 14:09:32（本地）→ `session heartbeat timeout` + `closing session (Timeout)` 05:09:50Z（约 18 s）→ 控制端启动 05:10:28.0，清理 05:10:29.6，被控端回 已就緒（观察约 5 s 内）。
- 客户 斷開（A3）：点击 → 控制端 `未連線` 0.51 s；controlled.log `closing session (Customer)` + `password rotated`；旧密码 05:11:56 → `connect failed: 密碼錯誤…` 05:12:16.4（20.0 s 内部计时 / 20.8 s 对话框）。
- x64 首次：连线点击 05:29:40.5；被控端 `session opened` 05:29:42；`windows-mcp warm-up` 05:30:15；`agent running` 05:30:24；控制端 `opened session` 05:30:31。

## 6. 清理

- 模型 key：`model:save`（apiKey 空）后 `hasKey:false`、`keyHint:""`；系统设置界面“API 金鑰”输入框 placeholder 为“貼上金鑰”（`z-settings-no-key.png`）。key 扫描（ASCII + UTF-16，pattern 取 key 中段 20 字符，经 stdin/环境变量传入、不落盘）：`%APPDATA%\AfterSaleController`、`%LOCALAPPDATA%\AfterSale`、`%TEMP%`、`%APPDATA%\RustDesk`、`C:\qa`、`%LOCALAPPDATA%\rustdesk`，共 72,374 个文件（>60 MB 的 15 个可执行/压缩包跳过），**命中 0**；用另一个无害字串做对照，扫描器能正确命中 main.log。
- Mac 端：key 没有写进任何文件、报告或截图（报告里只写“key”二字）。
- 进程：AfterSaleController、AfterSaleAssistant、rustdesk、opencode、Windows-MCP（python）、notepad 全部停止，`oc\conn-*` 为空；计划任务 `RDResearch_v322*`（ctl、ctld、dl、np、np2～np5、shot、w）已删除。
- 安装状态：最终装的是 **arm64 控制端 3.2.2**（重装自 `C:\qa\v322\dl\ctl-arm64`，SHA256 `c63afe92…` 吻合，`resources\rustdesk` 里是 `rustdesk-1.5.3-aarch64.exe`），**没有运行**；被控端不在运行。未卸载任何东西。
- 测试数据：`customers.json` 里只剩 `297823200`（“測試”）；三条失败连线留下的假记录已删。VM 上的 OpenCode 数据目录里仍有会话 `ses_dba889f4…`（带 `shell * allow` 的旧会话）、`ses_db631aa1…`（本轮建的 “新對話一號”）和我在里面发的几条消息，以及 x64 组件缓存（`components\opencode\2.4.3-x64`、`windows-mcp\0.9.1-x64`）。`C:\qa\v322` 保留（脚本、下载、`shots`）。
- 截图：`/Users/m/Desktop/AfterSale/V3.2.2-test-screenshots/`（a1-reconnected、a2-remote-only-desktop、a2-after-ctl-start、a2-reconnected、a3-wrong-password、a6-enlarged-files-before-kill、a6-after-kill、a6-after-ctl-start、b1-unknown-id-dialog、b3-lost-tab、c-test-blocked-port、d1-controlled-idle、d2-controlled-connected、d3-controlled-remote-only、e-connected-desktop、e-ask-prompt、f-x64-allowed、z-settings-no-key）。注意 `e-ask-prompt.png` 是 CDP 对控制端页面的截图，OpenCode 视图是独立的 WebContentsView，不在里面（只能看到分页上的“待你確認”）。
