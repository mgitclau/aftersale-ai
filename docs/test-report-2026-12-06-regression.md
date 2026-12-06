# 回归测试报告（第二轮）

测试日期：2026-12-05/06（VM 时钟 2026-12-05）　测试者：QA 子代理　规则：只测试、不改代码、不推 git。

## 1. 构建与环境

| 项目 | 内容 |
|---|---|
| 控制端 | run 47560963862（commit 4a1fa48）：arm64 `…-3.2.1-arm64-setup.exe`（SHA256 6da86b8e…2c78 吻合）、x64（SHA256 83c6901a…10b6 吻合）。静默安装 14 s |
| 被控端 | run 47562185964（commit b19cc96）：arm64（9debc448…ef8b3 吻合，31.9 MB）、x64（9afb9122…d457 吻合，34.9 MB） |
| VM | Win11 Pro ARM64 26300，**屏幕只有 800×600 一个模式**（`EnumDisplaySettings` 只列出 800x600），其余同第一轮 |
| 方式 | 单机自连；被控端 `--no-elevate`（项 10 另做管理员模式）；模型 DeepSeek，key 仅在 VM 环境变量与控制端设置，测完已删；组件缓存沿用上一轮 arm64 组件（首次下载以 x64 为准） |

## 2. 结果总表

| # | 项目 | 结果 | 数字 / 证据 |
|---|---|---|---|
| 1 | BUG-9 直接进入有输入框的会话 | **PASS** | 连线后 URL 为 `/server/aHR0cDovLzEyNy4wLjAuMTo0NzQwMA/session/ses_…`，输入框已在（`hasInput:true`），无需任何点击；复制“全面体检”→ 粘贴 → 送出成功。截图 01、02。第二次起落在“最新的会话”（旧会话），见 N-2 |
| 2a | BUG-1 客户按“斷開”→ 控制端 `未連線` | **PASS** | arm64：点击 1796469215556 → lost 1796469215939 = **0.38 s**；x64：**0.06 s**。Agent（OpenCode）+0.87 s、Windows-MCP +0.5 s 消失，提示文案“這次協助已結束（客戶按了「斷開」，或連線逾時）” |
| 2b | BUG-1 无误报 | **PASS** | 约 9 分钟内 `lost/closed/failed` 记录为 0：全面体检（3 分 12 秒，含一次确认等待）、同时 5 个页面切换、放大/缩小 3 次、切换分页、开“檔案傳輸”、之后纯闲置 210 s，分页始终 `connected`（`tab=run/wait/on` 正常切换） |
| 3 | BUG-3 错误/旧密码、未知 ID、被控端已关 | **PASS** | 旧密码：**20.8 s**，“密碼錯誤，或客戶的程式已更換密碼（客戶按過「斷開」會產生新密碼）”；未知 ID `999 888 777`：21.0 s，“連線逾時：請確認 ID、密碼，以及客戶的程式是否開著”；被控端关闭（RustDesk 离线）：22.0 s，同一“連線逾時”文案 |
| 4a | BUG-2 控制端被杀 | **PASS** | `Stop-Process -Force` 后 ~17 s：日志 `session heartbeat timeout (RustDesk connection stays; password not rotated)`；被控端 UI 变为“遠端連線中 / 客服的遠端畫面仍連著這台電腦 / 客服端的連線仍在，AI 助手已停止。如果不需要繼續協助，請按「斷開連線」。”（不是“等待連線”），头部仍“已連線”；Agent 已停、key 扫描 none、密码不变（1170 9653）。截图 bug2-after-timeout.png |
| 4b | 客户按“斷開”→ 换密码、UI 空闲 | **PASS** | 密码 1170 9653 → 2516 1467，UI “已就緒 / 等待售後連線”，RustDesk 4 s 内重启 |
| 4c | 关掉控制端侧 RustDesk 会话 → 被控端回“等待連線” | **PASS（需用正确方式关）** | 对孤儿“Remote Desktop”与“Port Forward”窗口发 `WM_SYSCOMMAND/SC_CLOSE` 后 5 s 内 `rustdesk --cm` 消失，被控端 UI 变“已就緒 / 等待售後連線”。注意：只发 `WM_CLOSE` 或 Alt+F4 都关不掉，只关远端窗口而不关 Port Forward 窗口时，`--cm` 也没有立即消失（约 1 分钟内未消失，之后在我重试时消失）。见 N-1 |
| 5 | BUG-5 危险清单默认值 | **PASS（deny 部分用清单与配置验证）** | `Remove-Item C:\qa\deltest -Recurse -Force` → **询问**；允许一次 → 目录被删（Test-Path False）；对 `deltest2` 按“拒絕” → 目录与 3 个文件仍在（“已中斷”）。“清理暫存”模板：先列大小、问选项；选 1 后出现 2 次询问，允许后清掉 290 MB 用户 Temp，完成（57 s）。deny：`danger:test` 对 `netsh advfirewall set allprofiles state off`、`Set-MpPreference -DisableRealtimeMonitoring $true`、`Stop-Service WinDefend`、`manage-bde -off C:`、`format Q: /q`、`bcdedit /delete {current}`（另 `Set-NetFirewallProfile`、`sc stop WinDefend`、`manage-bde -protectors -disable`、`Disable-NetFirewallRule`）**全部 deny**；被控端实际写出的 `opencode.json` 里这 6 条都有 `"effect":"deny"` 规则。**限制**：模型（DeepSeek）看到这些命令自己就拒绝执行，我没能让它真的发出这 6 条，所以“OpenCode 实际拦下”只能靠配置与 `Remove-Item` 的实测（上一轮与本轮 deny 路径一致）。我没有绕过 Agent 直接调用 OpenCode shell API（被自动模式拦截，也不该真跑）。非管理员下这 6 条本来就无法成功 |
| 6 | BUG-4 外来 RustDesk / 端口被占 | **PASS** | 先开另一路径的 RustDesk：被控端日志 `stopping foreign RustDesk pid …`，UI 横幅“偵測到電腦上原本開著 RustDesk，已暫時關閉它，才能讓售後客服連線。[知道了]”（截图 bug4-foreign-rustdesk.png）。占用 47321：UI 只显示“連線服務啟動失敗（埠 47321 被佔用）請先關閉佔用這個埠的程式，再按「重試」。客服現在連不上，所以先不顯示 ID 和密碼。[重試]”，无 ID/密码；释放端口后按“重試”，约 4 s 恢复为“已就緒”并显示 ID/密码（bug4-port-busy.png） |
| 7 | BUG-8 版面 / 截图 | **部分**：800×600 PASS，1366×768 BLOCKED | 被控端窗口 576×536，位置 (112,12)-(688,548)，整窗（含页脚）在 600 高屏幕内；控制端 Agent 列约 46%，OpenCode 视图自带缩放，逻辑宽度 494 px，已是桌面版面（含输入框），不再是 254 px 手机版面。但 800 px 宽时右侧三张卡片很窄（电脑状态卡字很挤）。VM 的显示驱动只提供 800×600，无法切到 1366×768，所以没有大屏截图。截图在 `shots/regression/`：01、02、03 |
| 8 | BUG-7 / BUG-10 / BUG-11 | **PASS** | BUG-7：模板页点复制，“已使用 N 次”立刻 0→1→2。BUG-10：管理员模式下还原点显示“建立失敗（系統還原未啟用（Windows 的系統保護已關閉））”，已是繁中。BUG-11：DNS 失败“找不到這個網址，請檢查 API 地址”，超时“連線逾時：伺服器沒有回應，請檢查網路或 API 地址”；连接被拒仍是“無法連線：fetch failed”（残留，Low） |
| 9 | 冒烟（arm64 + x64） | **PASS** | arm64（缓存组件）：远端画面 2.4 s、Agent 就绪 **7.8 s**；一次 ask → 允许；客服断开后 Agent 0.4 s 消失；key 扫描（约 1 万个文件）**none**，`oc\conn-*` 已删。x64（模拟，首次下载）：远端画面 2.8 s、Agent 就绪约 **40 s**，落在会话输入框，ask 允许、hostname 正常，客户断开 → 控制端 0.06 s `未連線`，key 扫描 none |

结论：9 项里 8 项 PASS，BUG-8 的 1366×768 部分 BLOCKED（VM 无此分辨率）。上一轮 11 条 BUG 中 BUG-1/2/3/4/5/7/9/10/11 均已修复；BUG-6（agent 视图首次空白）未再出现；BUG-8 在 800×600 已改善，大屏待复核。

## 3. 新发现 / 残留问题

### N-1（Medium，controller / controlled）控制端崩溃后立刻重开并重连会失败，提示不对
- 步骤：连线中杀掉控制端（或其窗口孤儿仍在）→ 重新开控制端 → 用同一密码重连（孤儿 RustDesk 会话与隧道仍在）。
- 实际：约 13 s 后报“本機的 RustDesk 沒有建立隧道。如果 RustDesk 以系統管理員身分執行…”（误导）；两次都重现。必须先关掉孤儿 RustDesk 窗口（Remote Desktop 与 Port Forward），或客户按“斷開”后换新密码，才能重连。PRD 2.3 期望“重新連上後，客服在原會話繼續”。
- 推测：旧隧道仍占用 47400，新控制端改用 47401，但已在运行的 port-forward 窗口仍用旧映射。
- 建议：重连前先关闭同一 ID 的孤儿窗口，或复用已有端口；文案按实际原因写。
- 另外，被控端在“遠端連線中”状态下，头部仍显示“已連線”，并在说明下方保留“客服正在遠端協助你”一行，略有矛盾（Low）。

### N-2（Low，controller）重连后落在最新旧会话，不是新会话
- 第二次起连线，Agent 区进入的是上一次的会话（`唯讀系統健康檢查`，聊天记录仍在），并非新会话。符合“新会话或最新会话”的设计，但会话里有上次的长对话；若要每次干净开始，需改为新建。

### N-3（Low，controller）失败连线留下的分页
- 未知 ID 连线失败后，分页栏保留 `999 888 777 · 未命名電腦（未連線）`，要手动关闭。

### N-4（Low）测试连线“連線被拒”仍显示 `無法連線：fetch failed`。

### N-5（Info）
- “清理暫存”模板在非管理员下清掉 290 MB 用户 Temp（含上一轮留下的文件），行为符合模板，不是缺陷。
- 全面体检里的 `cscript slmgr.vbs /dli` 会触发一次“詢問”（脚本文件规则），模板写的是“只读”，但客服要多点一次确认。

## 4. 清理
- 所有 AfterSale/RustDesk/OpenCode 进程、`RDResearch_qa_*`/`ASCTL_qa_*` 计划任务、用户环境变量 `DSKEY` 已清除；控制端已卸载；管理员模式留下的防火墙规则 `AfterSale-RustDesk`（因我强制结束被控端而没被自己删除）已手动删除。
- VM 上 `%LOCALAPPDATA%\AfterSale`、`rustdesk`、`%APPDATA%\RustDesk` 已还原为本轮测前内容；本轮痕迹在 `C:\qa\post2`、`C:\qa\r2`（含 arm64 缓存组件）。
- Mac 端：下载包在 `_work/qa/r2/`；grep 确认没有写入任何密钥；`_work/vm.lock` 已释放。
