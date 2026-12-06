# 3.2.3 测试报告

测试日期：2026-12-06（VM 时钟 UTC+9，日志里的 Z 时间比 VM 本地时间早 9 小时）　测试者：QA 子代理　规则：只测试、不改代码、不提交 git、不建 tag/release。

本轮只验 3.2.3 的两个修复：3.2.2 报告的 D-1（失败/取消的连线不该留下“已记住的电脑”）和 D-2（员工按“斷開”后，客户窗口不该先闪“遠端連線中”）。另外跑了崩溃重连、客户斷開、冒烟三项回归。

## 1. 构建与环境

| 项目 | 内容 |
|---|---|
| 控制端 | CI run 47648422844。arm64 `AfterSaleController-3.2.3-arm64-setup.exe`（139,827,553 B，artifact 139,834,348 B）SHA256 `460e4923…34f1ec` 与 .sha256 文件**吻合**；x64 `…-3.2.3-x64-setup.exe`（147,777,135 B）SHA256 `1c3c8fcb…f7308cd` **吻合**。静默安装各约 22～24 s。安装后 `ProductVersion` = 3.2.3.0，main.log `start v3.2.3 win32/arm64`、`win32/x64`；arm64 包里是 `rustdesk-1.5.3-aarch64.exe`，x64 包里是 `rustdesk-1.5.3-x86_64.exe` |
| 被控端 | CI run 47648422768。arm64 `AfterSaleAssistant.exe`（31,861,760 B）SHA256 `eaa6407e…cd3e35b` **吻合**；x64（34,907,136 B）`dc0ac63f…ee1b79` **吻合**。一律 `--no-elevate`；controlled.log `AfterSaleAssistant 3.2.3 (aarch64) start`、`3.2.3 (x86_64) start`，窗口右下角 `v3.2.3`（`/info` 只接受 RustDesk 隧道来的连线，本机 curl 返回 forbidden，所以版本以日志和 UI 为准；`session opened … (controller "3.2.3")` 也在日志里） |
| VM | UTM “AfterSale-Win11”，Win11 ARM64，800×600，单机自连（控制端连本机 RustDesk ID 297 823 200，被控端和控制端同在 m 的交互桌面）。x64 控制端/被控端是在同一台 ARM64 VM 里用 x64 仿真跑的 |
| 下载 | 单条 curl 在 VM 里只有约 25～35 KB/s，140 MB 要一个多小时。改成在 VM 里把剩余部分切成 4 MB 区块、8～12 条 curl 并行（`-r` 范围请求，每轮用新的签名 URL），约 350 KB/s，arm64 控制端约 6 分钟下完；拼接后文件大小与 artifact 一致，Expand-Archive 后校验 SHA256 |
| 模型 | **没有 API key**（按要求没有找、没有填）。连线会出 toast「已連上 …，但尚未設定模型 API，Agent 沒有啟動」，属预期。Agent、命令执行不在本轮范围。測試連線一项用一个明显的假字串当 key（只按“測試連線”，没有保存），结果在发请求前就被端口规则挡下 |
| 方式 | 控制端通过 CDP（9333）驱动 UI，被控端 CDP（9444）读 UI。长跑的观察器用 Electron-as-node 脚本 `C:\qa\v323\qa.js`：以 100 ms 间隔读被控端头部状态/标题/状态文字，只记录变化并打 `Date.now()` 时间戳；另有一条 300 ms 间隔的 `rustdesk --cm` 进程计数（每次探测本身要约 0.3～1 s，精度有限）。“秒数”来自脚本时间戳或 main.log / controlled.log |
| 清洁基线 | 开测前 `customers.json` 只有自连 ID `297823200`（名称“測試”，remembered:true，lastSeen 1796536058932），没有 999888777/776 的残留，所以不需要删。arm64 控制端按 3.2.3 重装、被控端 3.2.3 重启 |

## 2. 结果总表

| # | 项目 | 结果 | 数字 / 证据 |
|---|---|---|---|
| T1 | D-1 失败连线不留记录（arm64 + x64） | **PASS** | ID 999 888 777、密码 12345678、名称“測試失敗”、“記住這台電腦”勾选（默认）。arm64 **21.0 s**、x64 **22.2 s** 后错误“連線逾時：請確認 ID、密碼，以及客戶的程式是否開著”留在还开着的对话框（`t1-failed-dialog.png`），没有留下分页。`customers.json` 前后都只有 `297823200`（3.2.2 这里会多出 `999888777`）；关掉对话框再打开，“最近連線過”只有原来的 `測試 · 297 823 200`（`t1-failed-dialog-recent.png`），没有“測試失敗 · 999 888 777”；客戶與裝置页只有 1 行（`t1-failed-dialog-clients.png`）。main.log `connect failed: 連線逾時…` |
| T2 | D-1 取消不留记录（arm64） | **PASS** | ID 999 888 776，连线中（3.5 s 时）按对话框的“取消”：连线中分页 `連線中… · ID 999 888 776` 在 2.5 s 内消失、对话框关闭，`customers.json` 不变，“最近連線過”和客戶與裝置页都没有新项（`t2-cancel-recent.png`、`t2-cancel-clients.png`）。另外经分页上的“取消連線”（999 888 775，DOM 点击 `cancelConnect`，该按钮在连线中的活动分页上可达）：分页同样消失，记录不变（`t2-canceltab*.png`）；但对话框此时**还开着并显示笼统的“連線失敗”**，见 §4 D-1 |
| T3 | D-1 已记住的电脑保持原样（arm64） | **PASS** | 自连 ID 先设成名称“本機”、remembered:true、lastSeen 1796536058932。打开连线对话框，名称改成“改名測試”、错误密码 11111111：**20.8 s** 后报“密碼錯誤，或客戶的程式已更換密碼…”，`customers.json` 里仍是 name “本機”、remembered:true、lastSeen 不变（`t3-wrongpw*.png`，3.2.2 这里会被改名）。再对同一台连线，3.5 s 时（还没到客户）取消：分页回到 `未連線`、name “本機”、remembered:true、**lastSeen 仍是 1796536058932**（没有被“最近连线”刷新）（`t3-cancel-*.png`） |
| T4 | D-1 成功路径（arm64） | **PASS** | ① 忘记自连 ID（`customer:delete`，`customers.json` = `{}`），用当前密码、名称“成功測試”、記住 勾选连线：对话框 **2.6 s** 关闭，`customers.json` 立刻有 `297823200`：name “成功測試”、remembered:true、device `AFTERSALE-VM`；客戶與裝置页有行“成功測試 / AFTERSALE-VM / 297 823 200 / 已連線”（`t4-success-clients.png`）。② 再断开、忘记，**取消勾选**“記住這台電腦”、不填名称连线：成功（5.5 s，偏慢，见 §4 其它观察），分页名“AFTERSALE-VM”，`customers.json` 仍是 `{}`（没有记住）。③ 断开后，自连 ID 以 name “本機”、remembered:true 恢复（供后续测试用） |
| T5 | D-2 员工斷開后客户窗口直接回已就緒（arm64 + x64） | **PASS**（时间 0.2～1.2 s，其中 3/5 次略高于 1 s，原因见下） | 观察器每 100 ms 采样，arm64 三次、x64 两次，**每次都是 `已連線 / 客服正在遠端協助你` → `已就緒 / 等待售後連線`，中间没有出现 遠端連線中**：<br>• arm64 斷開 #1：确认点击后 **+1173 ms** 已就緒（controlled.log `closing session … (Staff)` 06:46:27Z）<br>• arm64 斷開 #2：**+1206 ms**（06:47:24Z），`rustdesk --cm` 在 +310 ms 的探测里已不存在<br>• arm64 关分页（× → 斷開並關閉）：**+229 ms**（06:48:03Z），cm +312 ms 已不存在<br>• x64 斷開：**+1205 ms**（07:01:28Z），cm +307 ms 消失<br>• x64 关分页：**+225 ms**（07:04:58Z），cm +310 ms 消失<br>对比 3.2.2：+0.4 s 遠端連線中、+4.4 s 已就緒。后端状态是立刻切换的；被控端 UI 每 1 s 轮询一次（`ui/app.js` `setInterval(refresh, 1000)`），所以可见延迟落在 0.2～1.2 s 之间，取决于点击落在轮询周期的哪一点，不是 4 s 的老问题。RustDesk 连线（`--cm`）在点击后 1 s 内就消失了，实际上用不到 10 s 宽限。截图 `t5-controlled-idle-after-staff-disconnect.png`、`x64-t5-controlled-idle-after-staff-disconnect.png` |
| T6 | D-2 10 s 内重连立刻显示已連線（arm64） | **PASS** | #1：斷開后 2.4 s 用同一密码重连（密码没有换）：对话框 2.66 s 成功；被控端 `+1078 ms` 已就緒 → `+5966 ms` 已連線（session 在 06:48:54.8 打开，UI 下一次轮询就显示），**中间没有 遠端連線中**。#2：斷開后 4.95 s 重连：对话框 4.94 s（偏慢，见 §4 其它观察）成功，已就緒 +460 ms → 已連線 +10474 ms（06:49:34.8），同样没有 遠端連線中 |
| T7 | 回归：控制端崩溃后被控端仍如实显示（arm64） | **PASS** | 已连线时 `taskkill /F /T` 杀掉控制端主进程（06:54:56.0Z）。controlled.log `session heartbeat timeout … closing session (Timeout)` 06:55:15Z（+19 s）；观察器 **06:55:15.97Z（+19.9 s）头部 遠端連線中 / 标题 客服的遠端畫面仍連著這台電腦 / AI 已停止**，计时“遠端畫面連線 · N 分 N 秒”，之后一直保持（20 s 以上，取到 +60 s 仍是此状态；`t7-remote-only.png`），桌面上浮着孤儿 remote 窗口（`t7-remote-only-desktop.png`）。**3.2.3 的宽限没有把它藏起来。** 06:55:53.9Z 启动控制端：main.log `closing leftover RustDesk window … (remote)/(forward)`、`closed 2 leftover RustDesk window(s)`（06:55:55.95Z），`--cm` 06:55:54.9Z 消失，被控端 **06:55:59.0Z 回到 已就緒 / 等待售後連線**（距控制端启动 5.1 s）。同密码重连成功，但这一次对话框 **8.1 s**（隧道 06:56:23.3 → session 06:56:31.4），不是 ~2.5 s；之后连做 6 轮 斷開→重连，对话框 2.3、2.4、2.4、2.7、3.2、3.4（首轮 4.2）s，见 §4 其它观察 |
| T8 | 回归：客户按“斷開”（arm64） | **PASS** | 在被控端 UI 点 斷開（`disconnectBtn.click()`）：控制端分页 **+244 ms**（重做一次 +121 ms）变 `● 未連線 · 連線中斷`，错误文案“連線中斷：客戶按了「斷開」，或客戶的程式已關閉”；密码已更换（8 位新密码）；被控端 +112 ms 已就緒，+364 ms 短暂“準備中”（RustDesk 重启），+2305 ms 回到 已就緒 / 等待售後連線（`t8-controller-lost.png`、`t8-controlled-idle.png`） |
| T9 | 冒烟（arm64） | **PASS** | 正常连线对话框 2.4～2.7 s 关闭（共约 20 次，多数 2.3～2.7 s，个别 4～5 s，最慢 8.1 s，见 §4）；远端画面贴在工作台里（`t9-remote-embedded.png`）；放大畫面 → 全屏 RustDesk 视图，縮小畫面 → 回工作台（`t9-enlarged.png`、`t9-shrunk.png`，自连所以画面是无限镜像，属自连正常现象）；測試連線 `http://127.0.0.1:9` **254 ms** 内显示“✕ 不能使用這個埠號（網路安全規則封鎖了它），請檢查 API 地址的埠號”（`t9-test-blocked-port.png`），没有英文 fetch failed，没有保存任何设置（`settings.json` 里没有 127.0.0.1） |

结论：T1～T9 全部 PASS，两个 3.2.2 的 Low 缺陷（D-1、D-2）**均已修复**，arm64 和 x64 都验过（x64 只验了 T1、T5）。**没有 Critical/High/Medium 缺陷**；发现 1 个 Low/Info（取消后对话框文案）和几条观察（§4）。

## 3. 没测到的

- **D-2 的 10 s 兜底**（RustDesk 连线在 斷開 后 10 s 还在 → 重新显示 遠端連線中）：真实场景要控制端不关窗口才会触发，正常的控制端 1 s 内就关了；在不改代码、没有会话 token 的条件下没法单独触发。只有 Rust 单元测试覆盖（`staff_close_shows_a_connection_that_outlives_the_grace`），**未实测**。T7 间接证明：会话超时（非 斷開）时不走宽限，仍立即如实显示。
- x64 的 T2、T3、T4、T6、T7、T8、T9（任务书只要求 x64 做 T1、T5）。
- Agent / 命令 / 权限询问 / 对话恢复（没有模型 API key，按要求不测）。
- 管理员模式、1366×768 大屏（沿用 3.2.2 的限制：VM 只有 800×600、单机 UIPI）。
- `Stop-Process` 杀掉的是控制端；没有测被控端被杀。

## 4. 发现的问题

### D-1（Low / Info，controller）经分页上的“取消連線”取消后，连线对话框保持打开并显示笼统的“連線失敗”
- 步骤：连线对话框里填 999 888 775 → 連線；连线中点该（连线中）分页，再点分页工具栏的“取消連線”。
- 预期：和对话框里的“取消”一样，对话框关闭（或至少显示“已取消”）。
- 实际：分页和记录都正常清掉了（D-1 修复没问题），但对话框还开着，红字是“連線失敗”（`t2-canceltab.png`）。原因：`Connection.disconnect()` 取消时没设 `error`，`startConnection` 返回的 `message: conn.error` 为空，renderer 回退成“連線失敗”（`app.js` doConnect 的 `r.message || '連線失敗'`）。main.log 里是 `connect failed: 已取消`。
- 影响很小：只在“对话框开着、同时去点分页的取消连线”这种少见顺序下出现；不是 3.2.3 引入（3.2.2 的 `startConnection` 同样返回 `conn.error`）。建议取消时把 `error` 设成“已取消”或让对话框直接关闭。
- **状态：已修复（c106b08，复测见 §7 R1/R2）**——任何途径取消后对话框都会安静地关闭。

### 其它观察（Info，不阻塞）
- **连线耗时偶有变慢（与 3.2.3 的改动无关）**：这轮约 32 次 arm64+x64 连线，大多 2.3～3.5 s，但有几次 4.2～5.5 s，一次 8.1 s（T7 重连）、一次 x64 9.8 s。慢的都在“隧道开启 → session 打开”这一段（例如 06:42:37.95 隧道 → 06:42:43.2 `--connect`），发生在控制端自己的步骤 1～2，被控端 3.2.3 的改动不在这条路径上，也与是否刚做过 斷開 没有明显关系；没有 3.2.2 同条件对照，所以只记录不判定。
- **x64 一次误报“密碼錯誤”**：x64 在 斷開 后 17 s 用同一密码（密码没变，被控端 UI 前后一致）重连，20.9 s 后对话框报“密碼錯誤，或客戶的程式已更換密碼…”（07:02:05Z）；紧接着再连同一个密码就成功了（9.8 s），之后 x64 连做 7 轮 斷開→重连全部正常（2.4～3.8 s）。该文案对“20 s 内没登录成功”是笼统的，更像一次 RustDesk 握手超时。没找到触发条件，1/约 14 次 x64 连线，无法归因，记为偶发。
- 连上后 toast 偶尔是“已連上 AFTERSALE-VM”而不带“但尚未設定模型 API…”（T4 ② 那次；随后 `conns` 里 `noApi:true`）——toast 与 `noApi` 状态到达的先后问题，纯提示，不影响功能。
- 连线中的临时分页会显示刚输入的名称（如“測試取消”），失败/取消后随分页一起消失，不会写进 `customers.json`，符合 D-1 修复预期。
- 被控端 UI 隐藏的会话面板里还残留上一次的计时文字（“已連線 · 2 分 53 秒”），空闲时不可见。
- 测试工具说明（不是产品问题）：第一次、第二次做 T7 时，我的观察进程被一并结束/中断，没记全“遠端連線中”出现的时间点，靠新建 CDP 连线读到了 遠端連線中（1 分 13 秒 / 1 分 17 秒）和最终已就緒；后来改用计划任务独立启动观察器重做了整个 T7，上表 T7 的时间都来自这次完整记录。

## 5. 关键时间线（取自日志，Z 时间）

- D-1 失败连线（arm64）：点击 06:39:57.9 → 隧道 06:39:58.1 → `connect failed: 連線逾時…` 06:40:18.1；`customers.json` 前后一致。
- D-1 取消：06:40:28.0 点击 → 取消 → `connect failed: 已取消` 06:40:32.4（对话框取消）；06:40:42.7 → 06:40:47.1（分页取消）。
- D-1 已记住电脑：错误密码 06:41:21.9 → `connect failed: 密碼錯誤…` 06:41:41.9（20.0 s 内部计时 / 20.8 s 对话框）；取消 06:42:05.2 → `已取消` 06:42:09.9。
- T5 arm64 #1：controlled.log `session opened` 06:46:19Z → 确认 斷開 06:46:27.8 → `closing session … (Staff)` 06:46:27Z → UI 已就緒 06:46:29.0。
- T6 #1：斷開 06:48:49.8 → UI 已就緒 06:48:50.9 → 重连点击 06:48:52.3（隧道 06:48:52.29）→ `--connect` 06:48:54.83 → `session opened` 06:48:54Z → UI 已連線 06:48:55.8。
- T7：杀控制端 06:54:56.0 → `heartbeat timeout` 06:55:15Z → UI 遠端連線中 06:55:15.97 → 启动控制端 06:55:53.9（`start v3.2.3` 06:55:54.43，清理 2 个窗口至 06:55:55.95，`--cm` 消失 06:55:54.9）→ UI 已就緒 06:55:59.0 → 重连隧道 06:56:23.3、`session opened` 06:56:31Z。
- T8：06:58:10.6 点击 → 控制端未連線 +244 ms → 密码更换。
- x64 T5：斷開 07:01:28.1 → UI 已就緒 07:01:29.3（+1205 ms）；关分页 07:04:58.7 → 已就緒 07:04:58.9（+225 ms）。x64 误报密码错：隧道 07:01:45.08 → `connect failed: 密碼錯誤…` 07:02:05.1。

## 6. 清理

- 进程：AfterSaleController、AfterSaleAssistant、rustdesk、opencode 全部已停止（最后一次检查为空）；本轮没有创建 `oc\conn-*`（没有 Agent 启动）。
- 计划任务：本轮建的 `RDResearch_v323ctl / ctld / obs / shot / w` 已删除（检查剩余 0 个）。
- 安装状态：**arm64 控制端 3.2.3** 已重装（`ProductVersion` 3.2.3.0，`rustdesk-1.5.3-aarch64.exe`，安装自 `C:\qa\v323\dl\ctl-arm64`，SHA256 吻合），**没有运行**；被控端不在运行。
- 测试数据：`customers.json` 里只有自连 ID `297823200`（name “本機”，remembered:true）；999888777/776/775 的假记录从没生成，不需要删。没有 API key 进入任何文件（`settings.json` 无模型 key、无 127.0.0.1）。
- 密码：截图里出现的被控端 8 位密码都是测试 VM 的一次性密码，在截图之后又换过（T8 / 结尾再次 斷開），已失效。
- VM：仍在运行（没有关机）。`C:\qa\v323` 保留（脚本 `qa.js`、`rn.ps1`、`obs*.ps1`、`cm.ps1`、`ctlpids/killctl.ps1`、下载的 zip 和解压目录、`shots`，约 730 MB）；已删掉下载用的分块临时文件。x64 控制端/被控端的解压目录和 `C:\qa\v323\ctld-*` 也在里面。OpenCode 数据目录没动。
- 截图：`/Users/m/Desktop/AfterSale/V3.2.3-test-screenshots/`（t1-failed-dialog、t1-failed-dialog-recent、t1-failed-dialog-clients、t2-cancel-recent、t2-cancel-clients、t2-canceltab、t2-canceltab-recent、t2-canceltab-clients、t3-wrongpw、t3-wrongpw-recent、t3-wrongpw-clients、t3-cancel-recent、t3-cancel-clients、t4-success-clients、t5-controlled-idle-after-staff-disconnect、t7-remote-only、t7-remote-only-desktop、t8-controller-lost、t8-controlled-idle、t9-remote-embedded、t9-enlarged、t9-shrunk、t9-test-blocked-port、x64-t1-failed-dialog、x64-t1-failed-dialog-recent、x64-t1-failed-dialog-clients、x64-t5-controlled-idle-after-staff-disconnect）。控制端截图来自 CDP 对控制端页面的截取，不含 RustDesk 原生窗口；`t7-remote-only-desktop`、`t9-*` 是整个桌面的截取。

## 7 复测（c106b08，取消连线）

只验 3.2.3 里 D-1（分页“取消連線”后对话框残留“連線失敗”）的修复，arm64 only。被控端沿用 3.2.3 AfterSaleAssistant-arm64（没换）。同一规则：不改代码、不提交、不找 API key。

**构建**：controller CI run 47655965364，artifact `controller-arm64`（id 15990287199，139,834,414 B，head_sha `c106b08d…`）。同样在 VM 里用 4 MB 区块并行 curl 下载（约 3.5 分钟），`AfterSaleController-3.2.3-arm64-setup.exe`（139,827,663 B）SHA256 `b7aaff77…adb4a` 与 .sha256 文件**吻合**；静默安装约 22 s，ProductVersion 3.2.3.0，main.log `start v3.2.3 win32/arm64`。

| # | 项目 | 结果 | 数字 / 证据 |
|---|---|---|---|
| R1 | 分页“取消連線”（原 D-1 复现步骤） | **PASS** | ID 999 888 775、密码 12345678、連線；3.5 s 时连线中分页 `連線中… · ID 999 888 775` 出现，DOM 点击该分页再点 `cancelConnect`：约 2.5 s 内**对话框关闭**（`dialog:false`，没有 err、没有“連線失敗”），分页消失，`customers.json` 前后一致（只有 `297823200` “本機” remembered:true，lastSeen 不变），“最近連線過”和客戶與裝置页都没有新项。main.log `[999888775] connect failed: 已取消`（07:44:46Z）。截图 `r-r1-canceltab.png`、`r-r1-canceltab-recent.png`、`r-r1-canceltab-clients.png` |
| R2 | 对话框“取消”、× 按钮、Esc 键各一次 | **PASS** | 999 888 776（取消）、999 888 774（×，`.modal-head [data-act=closeModal]`）、999 888 773（Esc，`keydown` 派发到 body）：连线中 3.5 s 时操作，三次都是对话框关闭、分页消失（2.5 s 内检查）、`customers.json` 不变、“最近連線過”/客戶與裝置页无新项。main.log 三条 `connect failed: 已取消`（07:45:01Z、07:45:10Z、07:45:20Z） |
| R3 | 真实失败仍显示原因 | **PASS** | 999 888 777 + 12345678：**22.1 s** 后对话框**保持打开**，红字“連線逾時：請確認 ID、密碼，以及客戶的程式是否開著”，按钮恢复可点，分页已消失（`r-r3-timeout.png`）；自连 ID + 错误密码 11111111：**20.7 s** 后对话框保持打开，红字“密碼錯誤，或客戶的程式已更換密碼（客戶按過「斷開」會產生新密碼）”（`r-r3-wrongpw.png`）。两次 `customers.json` 都不变 |
| R4 | 成功 + 快速回归 | **PASS** | 自连 ID、正确密码：对话框 **3.15 s**（再连一次 **2.63 s**）关闭，出现已連線分页，toast「已連上 本機，但尚未設定模型 API，Agent 沒有啟動」。员工 斷開：被控端 `已連線 / 客服正在遠端協助你` → **+860 ms 已就緒**，**没有 遠端連線中**（观察器 100 ms 采样，controlled.log `closing session … (Staff)` 07:46:36Z）；2.9 s 后同密码重连成功（对话框 3.14 s），被控端 +6867 ms 直接显示已連線（session 07:46:42Z），中间没有 遠端連線中。截图 `r-r4-connected-desktop.png` |

结论：R1～R4 全部 PASS。原 D-1（取消后对话框残留“連線失敗”）**已修复**；真实失败的原因文案没有被一起吞掉。没有新缺陷。R5 按要求跳过。

**清理（复测后）**：所有 AfterSaleController / AfterSaleAssistant / rustdesk / opencode 进程已停止；本轮计划任务 `RDResearch_v323*` 已删（0 个）；arm64 控制端 c106b08 已安装（ProductVersion 3.2.3.0）、未运行；`customers.json` 只有自连 ID `297823200`（name “本機”、remembered:true）；`C:\qa\v323` 保留（新增 `dl\ctl-arm64b`）；VM 仍开着机。
