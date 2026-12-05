# AfterSale AI R1 — QA 测试报告（控制端 3.2.1 + 被控端 3.2.1）

测试日期：2026-12-05/06（VM 时钟 2026-12-05）　测试者：QA 子代理　范围：只测试、不改源码、不推 git。

## 1. 环境与构建

| 项目 | 内容 |
|---|---|
| VM | UTM Windows 11 Pro ARM64 26H2（build 26300.9974），4 核 / 6 GB / 35 GB，**屏幕 800×600**，Windows 未激活，System Restore 停用 |
| 控制端 | Actions run 47552131151：`AfterSaleController-3.2.1-arm64-setup.exe`（139.8 MB，SHA256 46646d06…fbcb 吻合）、`…-x64-setup.exe`（147.8 MB，SHA256 97f7ffc3…523c 吻合）。静默安装 `/S` 14 s，安装后 382 MB；卸载 9 s |
| 被控端 | Actions run 47550159193：`AfterSaleAssistant.exe` arm64 31.8 MB（SHA256 04ea01d5…a05c 吻合）、x64 34.9 MB（SHA256 4fa503cd…2679 吻合）。**大于 PRD 4.4 目标 ≤15 MB**（PRD D-6 已预告） |
| 模型 | DeepSeek / OpenAI 兼容 / `https://api.deepseek.com/v1` / `deepseek-v4-pro`，文本模型（未勾“能看图”）。密钥只放在 VM 用户环境变量与控制端 DPAPI 设置里，测完已删除 |
| 单机设置 | 被控端以 `--no-elevate` 启动（项 1–15 均如此）；另做一次两端都以管理员权限（计划任务 Highest）启动的还原点测试 |
| 起点 | 测前把 VM 原有 `%LOCALAPPDATA%\AfterSale`、`%APPDATA%\RustDesk` 移到 `C:\qa\pre`（以便测“首次下载”），测后已原样放回；所有进程、计划任务、环境变量已清理 |
| 注意 | VM 与自己连线（镜中镜）、CPU 常 100%，时间偏悲观。屏幕仅 800×600，控制端页面被缩放到 0.64，Agent 聊天区只有约 254 px 宽 |

证据：截图在 `/Users/m/Desktop/AfterSale/_work/qa/shots/`（k*/e*/s1/d*/p* 等），脚本在 `…/qa/scripts/`，一次完整体检对话文本 `shots/chat1.txt`。

## 2. 检查清单结果

| # | 项目 | 结果 | 证据 / 数字 |
|---|---|---|---|
| 1 | 安装控制端、启动被控端、被控端界面 | **PASS** | 被控端：ID `297 823 200`（3 位一组）、密码 8 位（显示为 4+4）、隐藏/复制（真点击后提示“已複製”）、24 h 倒数、服务器设置页（内建 + 新增）。多出“複製全部連線資訊”按钮和“AI 助手已啟動”一行（超出 PRD 4.1 三样，无害）。截图 c2.png、d1.png、d2.png |
| 2 | 系统设置 / 测试连线 / 危险清单 | **PASS** | 对的 key：成功（816–2444 ms）；错 key：`金鑰無效或沒有權限：Authentication Fails…`（~1.4 s）；错模型名、错域名都有明确提示（域名错只显示 `無法連線：ENOTFOUND`，偏技术，见 BUG-11）。危险清单 139 条，每条 deny/ask/allow 三选一，改成 allow 立即生效，自订规则可新增/删除，“试试看”可用 |
| 3 | 未设模型 API 时连线 → 之后保存 | **PASS** | 连线后远端画面正常；Agent 区显示“請先到「系統設定」填寫模型 API”，并同时显示组件下载进度；保存后约 3 s 内 Agent 自动在被控端启动（`agent config` 09:30:44 → `agent running` 09:30:47）。截图 k2.png |
| 4 | 连线耗时（首次 / 第二次 / 错密码） | **PASS**（错密码耗时见 BUG-3） | 首次（组件现下载 406 MB）：远端画面 **2.3 s**，Agent 区就绪 **42.7 s**（下载约 34 s）。第二次（已缓存）：远端画面 **2.4 s**，Agent 就绪 **7.7 s**（5 次：7.7/7.7/8.1/8.2/7.7 s），远优于 ≤1 分钟。x64 首次 50 s。错密码：**63.9 s** 才报 `連線失敗：請確認 ID 與密碼，或客戶程式是否開著` |
| 5 | 全面体检模板 | **PASS** | 点模板芯片复制 → 粘贴到 Agent 输入框 → 发送：**100.7 s** 出现第一个表格，113 s 内容完整（Agent 自报 1 分 52 秒），12 条异常，每条附命令与结果，中文不乱码（11 次 shell）。仅读取，没有改任何东西 |
| 6 | 危险规则 | **PASS** | ask：`Stop-Process -Name notepad` → Agent 区出现“需要權限 / 拒絕 / 永遠允許 / 允許一次”，分页副标题 `● 待你確認`，按“允許一次”命令执行、状态回到就绪；按“拒絕”该回合中断（“已中斷”）。deny：`Remove-Item C:\qa\deltest -Recurse -Force` → `Permission denied: shell`，6 个文件全在；改用 `[IO.Directory]::Delete` 时同一会话 Agent 自己拒绝，新会话则被“看不懂的命令”规则拦成 ask，拒绝后目录仍在。注意：此构建**递归删除=直接拒绝**（Demo v5 的默认），而不是 PRD D-2 的“询问”；见 BUG-5 |
| 7 | 屏幕工具 | **PASS** | Snapshot + Click：只点开始菜单打开记事本，91 s 完成；客户屏幕无 AI 浮层/发光边框（c3/c4.png）。生成的 MCP 设置：`--no-control`、仅 9 个屏幕工具、`ANONYMIZED_TELEMETRY=false`、`WINDOWS_MCP_DISABLE_FLASH=1` |
| 8 | 停止 / 放大 / 缩小 | **PASS** | Agent 执行中点“放大畫面”：弹出“Agent 正在執行 — 取消 / 仍要放大 / 停止 Agent 並放大”；“停止並放大”2.5 s 内完成并提示“Agent 已停止”；放大后真点击会传到被控端；雙擊预览放大成功；縮小回原位（e1–e5.png） |
| 9 | 客户资料 | **PASS**（更新按钮未测） | 电脑状态每 ~5 s 刷新（CPU 14.1→13.7→8.4→9.5→9.7 %，内存、运行时间正常），温度为空（—）；版本相同时显示“最新”、无更新按钮；标签/备忘/问题记录在 kill -9 控制端并重启后仍在，离线时也看得到；记录本次新增一行。BLOCKED：manifest 只有 2.4.3，无法造出“旧版→出现更新按钮”的情况 |
| 10 | 档案传输 | **PASS** | 约 3.7 s 打开 RustDesk File Transfer 窗口（本地/远程目录列表正常）。（我用 WM_CLOSE 关不掉，点窗口 X 才隐藏；控制端自己的断开流程已验证会清理窗口） |
| 11 | 客户按“斷開” | **部分 FAIL** | 被控端：OpenCode 消失 **+0.32 s**、Windows-MCP python **+0.21 s**、RustDesk 全部重启 +0.84 s（进程轮询 80 ms 精度）；密码立即更换（5478 7897 → 4845 7217）；旧密码重连失败（64 s 才报，BUG-3）；新密码重连成功（2.4 s / 7.7 s）。**但控制端分页要 10.9–12.2 s 才变 `未連線`**（BUG-1） |
| 12 | 客服断开 / 关分页 | **PASS** | 客服断开：Agent +0.4 s 消失；关分页同样；`oc\conn-xxxx`（每次连线的配置，195 KB）断开后已删除。扫描 `%LOCALAPPDATA%\AfterSale`、Temp、`%APPDATA%\AfterSaleController`、RustDesk 配置共约 1 万个文件：连线中、断开后、控制端重启后**均 found = none**（key 只在 OpenCode 进程环境变量里） |
| 13 | 心跳丢失 | **PASS**（有遗留风险，见 BUG-2） | `Stop-Process -Force` 杀控制端 → 被控端日志 `session heartbeat timeout` → Agent 消失，**19.4 s**；`oc\conn-*` 已删 |
| 14 | 模板 / 客户与设备 / 运营管理 | **PASS** | 模板新增、编辑、改分类、星号开关、删除都正常，满 20 个后“新增”按钮停用，强行加第 21 个提示“最多 20 個模板”；使用次数按次累加（`t1:2`）；客户与设备页：记住的电脑、搜索（名称/ID/标签）、开启、连线；运营管理：目前连线 1、今日连线 1、本周已解决 1、平均处理时长“—”（无 ≥1 分钟的完成连线）、模板排行与实际使用相符。小问题见 BUG-7 |
| 15 | 退出两端 | **PASS** | 控制端关窗（有连线时弹“還有 1 台電腦在連線中 → 斷開並關閉 / 取消”）约 2 s 内退出，被控端 session 同时关闭、Agent 停止，**控制端启的 RustDesk 子进程消失，但被控端的 RustDesk 没被杀**；被控端退出后 `rustdesk`、`opencode`、`pythonw`、WebView2 全部消失，管理员模式新增的防火墙规则 `AfterSale-RustDesk` 也已移除 |
| 16 | x64 构建（ARM64 模拟） | **PASS** | x64 控制端安装/运行、x64 被控端 + x64 RustDesk 注册同一 ID；组件另下 `2.4.3-x64`/`0.9.1-x64`；连线：远端画面 2.4 s、Agent 就绪 50 s（含下载）；Agent 跑 hostname/Get-Date + Snapshot 11 s 完成；远端画面嵌入正常；管理员模式也测了 |
| 17 | 其它与规格/Demo 的差异 | 见第 4 节 | |

统计：16 项里 14 PASS、1 部分 FAIL（#11）、1 为“观察清单”（#17）。共记录 BUG 11 条（Medium 4、Low 7）；无 Critical / High。

## 3. 缺陷清单

### BUG-1　客户按“斷開”后，控制端要 ~11–12 s 才发现（Medium，controller）
- 步骤：连线中，在被控端按“斷開連線”。
- 预期：PRD 1.3“按斷開到 Agent 停止、連線中斷 ≤ 1 秒”；控制端分页应立即变 `未連線`。
- 实际：被控端 +0.3 s Agent 停止、+0.5 s RustDesk 远端窗口消失，但控制端状态仍是 `connected / Agent 就緒`，要等 3 次 `/status` 失败（5 s 间隔）才变 `lost`：第一次点击 1796464022798 → lost 1796464035023（12.2 s）；第二次 1796464241165 → 1796464252026（10.9 s）。主日志：`status failed (1) …09:47:04.9 / (2) …09:47:09.9 / (3) …09:47:14.9`。这期间画面是黑的、聊天区无响应，客服会以为卡住。
- 建议：收到 `ECONNREFUSED`/401/RustDesk 窗口关闭时立刻判定断线，不必等 3 次。

### BUG-2　心跳超时（控制端崩溃/被杀）后，RustDesk 画面连线仍在，密码未换，客户界面却显示“等待售後連線”（Medium，controlled）
- 步骤：连线中 `Stop-Process -Force` 杀控制端，等 ~20 s。
- 预期：PRD 4.2/6.3“連線中斷：停止 Agent、刪除設定、關閉隧道”；至少客户界面不该显示空闲。
- 实际：Agent 与 key 已清，被控端 UI 回到“等待售後連線”，但 RustDesk 的 Remote Desktop 窗口仍在、`rustdesk --cm`（连线管理）进程仍在、密码没轮换（只有客户按“斷開”才重启 RustDesk）。真机上控制端崩溃后留下的 RustDesk 窗口会继续看见/操作客户电脑。
- 建议：超时处理与客户“斷開”一致（重启 RustDesk 并换密码），或至少在被控端 UI 显示 RustDesk 连线仍在。
- 证据：h1.png、h2.png。

### BUG-3　错误密码要 ~64 s 才提示（Medium，controller）
- 步骤：被控端换过密码后，用旧密码连线。
- 预期：几秒内提示“密码错误”。
- 实际：等满 60 s 轮询超时才显示 `連線失敗：請確認 ID 與密碼，或客戶程式是否開著`（总 63.9 s），期间 4 个步骤停在第一步。文案本身清楚。
- 建议：检测 RustDesk 隐藏窗口的“Wrong Password”提示，或缩短首次超时、区分“密码错”与“没开程式”。截图 g1.png。

### BUG-4　被控端会默默杀掉客户已有的 RustDesk；端口被占用时仍显示 ID/密码（Low–Medium，controlled）
- 实际 1：启动时发现别的 RustDesk 进程，日志 `stopping foreign RustDesk pid 5416`，没有任何画面说明（contract §5 写的是“explain and stop”）。客户自己在用的 RustDesk 会被无预警关掉。
- 实际 2：47321 被占用时正确显示 `連線服務啟動失敗（埠 47321 被佔用）`（p3.png），但仍照常显示 ID、密码、RustDesk 在线，客户会把它念给客服，之后客服端要 60 s 后才失败。

### BUG-5　此构建的危险清单默认值与 PRD 6.1/D-2 不一致（Medium，controller）
- 此构建（run 47552131151）的设置页写“預設：「致命」直接拒絕，其餘詢問”，共 56 条 deny/83 条 ask。仓库现有源码（`controller/src/shared/danger.js`、`app.js`）已改成“只有 PRD『不做的事』deny”，**与已构建的版本不同**，构建需重出。
- 以此构建 `danger:test` 的结果：关闭防毒/防火墙（`Set-MpPreference -DisableRealtimeMonitoring $true`、`netsh advfirewall set allprofiles state off`、`Set-NetFirewallProfile -Enabled False`、`Stop-Service WinDefend`）只是 **ask**，PRD 1.4/6.1 应为 deny；`manage-bde -off C:` 为 **allow**；递归删除为 deny（Demo v5，不是 D-2）。
- 另：Agent 确认按钮里有“永遠允許”（OpenCode 自带），客服点了就等于本次会话永久放行该规则，可考虑隐藏。

### BUG-6　Agent 视图“就绪”后画面可能还是空白（Low，controller）
- 状态已 `view=ready` 约 2.5 s 后截图，Agent 区仍只显示后面的“Agent 介面”占位文字，约 1 min 后才看到 OpenCode 画面（k3.png → k4.png；CDP 截图能看到页面已渲染，view 的 bounds/visible 也正确）。很可能是 VM 软件渲染 + CPU 100% 造成，建议真机复核。

### BUG-7　提示词模板页“已使用 N 次”点击复制后不刷新（Low，controller）
- 在“提示詞模板”页点“複製”，`S.usage` 已加，但卡片上仍显示旧次数，切换页面后才更新。

### BUG-8　小屏幕下版面（Low，controlled + controller）
- 800×600 屏幕上，被控端窗口 576×620 比屏幕高，页脚（伺服器名、版本）被任务栏盖住；控制端页面缩放到 0.64 但 Agent 视图不缩放，OpenCode 进入手机版面（只有 254 px 宽），要点“＋ → 新增工作階段”才有输入框（a5–a9.png）。大屏幕应无此问题，需在 1366×768 与 1920×1080 复核。

### BUG-9　首次连线后 Agent 区没有输入框（Low，controller / 使用体验）
- 连线后 OpenCode 首页只有“首頁 / 所有專案 / 建立工作階段以開始使用”，“新增專案”灰色；客服得自己点“＋ → 新增工作階段”才能贴模板。PRD 2.2 步骤 6 假设能直接贴。建议配对后直接打开新会话页。

### BUG-10　还原点失败文案混入简体系统文字（Low，controlled）
- 管理员模式：`系統還原未啟用：由于以下错误，无法运行此命令: 由于禁用了该服务…`（Windows 中文版原文）。PRD 要求的“系統還原未啟用”状态是正确的，只是夹杂简体。

### BUG-11　测试连线遇到 DNS 失败只显示 `無法連線：ENOTFOUND`（Low，controller）
- 建议改成“找不到這個網址，請檢查 API 地址”。

## 4. 项 17：规格/Demo 对照观察

- 与规格相符：ID 3 位分组、记住电脑、分页状态（已连线/Agent 执行中/待你确认/未连线）、14 个内建模板（名称与 PRD 完全一致）、检查清单所有“客户不看到 Agent 过程”的要求（无 AI 浮层）、RustDesk 防火墙规则管理员模式新增并在退出时删除、管理员模式下直连 B（47321）除 `/info` 外一律 403（curl 实测）。
- 被控端被杀掉 RustDesk 后会自动重启（约 2 s，ID/密码不变）。
- 直连 OpenCode 的 A 端口：`/` 为 200（静态页），`/api/*` 为 401，只监听 127.0.0.1，符合“有密码、只听本机”。
- UAC 自动提权路径（不带 `--no-elevate`）：BLOCKED，安全桌面无法自动点击；改用计划任务 Highest 验证了管理员模式（admin=true，还原点 `failed` + “系統還原未啟用”正确）。
- 窗口大小/多客户同时连线/多控制端同时连（busy 409）/重启后接回会话：未测（单机限制或 PRD 标 R2/待验证）。
- 报告中的数字都在 VM 中、镜中镜、CPU 100% 的条件下得到，真机应更快。

## 5. 清理
- 已结束：所有 AfterSale/RustDesk/OpenCode/Windows-MCP/notepad 进程，`RDResearch_qa_*`/`ASCTL_qa_*` 计划任务，用户环境变量 `DSKEY`，控制端已卸载；VM 的 `%LOCALAPPDATA%\AfterSale`、`rustdesk`、`%APPDATA%\RustDesk` 已还原为测前内容；我的测试痕迹保留在 `C:\qa`（`post\`、`pre\AfterSale-arm64run`、`pre\components-cached`、脚本与截图）。
- Mac 端：下载 zip 在 `/Users/m/Desktop/AfterSale/_work/qa/zips/`，解压包在 `dl-*`；未写入任何密钥（grep 确认）。
- VM 锁 `_work/vm.lock` 已释放。
