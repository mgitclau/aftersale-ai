# 3.2.4 测试报告

测试日期：2026-12-07（VM 时钟 UTC+9，日志里的 Z 时间比 VM 本地时间早 9 小时）　测试者：QA 子代理　规则：只测试、不改代码、不提交 git、不建 tag/release。

本轮验 3.2.4 的修复：客户电脑上自己的 RustDesk 配置里有 `stop-service = 'Y'` 时，被控端（3.2.2/3.2.3 嵌入官方 RustDesk 1.5.3，和客户共用配置）永远不注册、一直显示“無法連線到 RustDesk 伺服器，請檢查網路（仍在重試）”。3.2.4 被控端改为内嵌改名版 AfterSaleRD（`mgitclau/rustdesk` tag `1.5.3-as1`），不再碰客户的 RustDesk。另外按 3.2.3 报告重跑了 T1–T9 回归。

## 1. 构建与环境

| 项目 | 内容 |
|---|---|
| 源码 | `V3.2.4`，HEAD `ed77f6f`；CI 被控端 run 47741342347、控制端 run 47741342244，都在 main@ed77f6f、success |
| 控制端 | arm64 `AfterSaleController-3.2.4-arm64-setup.exe`（139,827,936 B）SHA256 `958ce896…6211c093` 与 .sha256 **吻合**；x64 `…-3.2.4-x64-setup.exe`（147,777,433 B）`7de731b9…8b073d7` **吻合**。静默安装各约 22 s；ProductVersion 3.2.4.0；main.log `start v3.2.4 win32/arm64`、`win32/x64`；包内 `rustdesk-1.5.3-aarch64.exe`（24,277,360 B）/ `rustdesk-1.5.3-x86_64.exe`（26,233,712 B），仍是官方 RustDesk |
| 被控端 | arm64 `AfterSaleAssistant.exe`（31,693,312 B）`57854be8…b7505794f`**吻合**；x64（34,789,376 B）`0c81d23c…d552b06` **吻合**。controlled.log `AfterSaleAssistant 3.2.4 (aarch64) start`、`3.2.4 (x86_64) start`；窗口右下角 `v3.2.4`；`session opened … (controller "3.2.4")`。**两端版本都是 3.2.4** |
| 对照包 | 3.2.3 release `AfterSaleAssistant-arm64.exe`（31,861,760 B）SHA256 `a557764a…bd9277` 与 .sha256 吻合（N0、N5、T8 对照用） |
| 嵌入的 AfterSaleRD | 被控端首次运行解出 `%LOCALAPPDATA%\AfterSale\rustdesk\AfterSaleRD-1.5.3-as1-arm64.exe`（24,108,032 B）/ `…-x64.exe`（26,116,096 B），大小与 fork 文档里的 `1.5.3-as1` 一致；再解到 `%LOCALAPPDATA%\aftersalerd\AfterSaleRD.exe` |
| VM | UTM “AfterSale-Win11”，Win11 ARM64，800×600，单机自连：控制端（官方 RustDesk，ID 297823200）连被控端的 AfterSaleRD（ID **338938921**）。x64 控制端/被控端在同一台 ARM64 VM 里用 x64 仿真跑 |
| 下载 | Actions artifact 在 Mac 上很慢；按之前的办法每轮在 Mac 取新签名 URL、在 VM 里下。单条 `curl -C -` 只有约 40 KB/s（140 MB 要一个多小时），所以控制端两个包改用 4 MB 区块并行 curl（`-r` 范围请求，30～36 块、8 并行，各不同文件再拼接），每个约 80 秒下完，大小与 artifact 一致后解压并校验 SHA256；两个被控端包（26～29 MB）用单条 curl 约 2 分钟 |
| 模型 | 没有 API key（没找也没填）。连上后 toast 是“已連上 …，但尚未設定模型 API，Agent 沒有啟動”，属预期。**Agent 就绪、命令执行、权限询问都没测** |
| 方式 | 控制端 CDP 9333、被控端 WebView2 CDP 9444（`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`）驱动和读 UI；观察器 100 ms 采样被控端头部状态，并以 300 ms 间隔数 `AfterSaleRD.exe --cm` 进程（精度有限，每次探测约 0.3 s）。GUI 程序都用计划任务（Limited / Highest）起在 m 的交互桌面。被控端一律 `--no-elevate`，N4 例外 |
| 官方 RustDesk 档案 | 开测前把 `%APPDATA%\RustDesk`（183 个文件）整份备份并逐文件 SHA256；测完还原，**183 个文件哈希逐一相同**；`%LOCALAPPDATA%\rustdesk`（107 个）、`C:\ProgramData\RustDesk`（6 个）也与开测前一致 |

## 2. 结果总表

| # | 项目 | 结果 | 数字 / 证据 |
|---|---|---|---|
| N0 | 复现旧问题（3.2.3 + 客户那份 `RustDesk2.toml`，含 `stop-service='Y'`） | **复现成功** | 按任务书写入客户式配置（`rendezvous_server='rs-ny.rustdesk.com:21116'`、`stop-service='Y'`、`local-ip-addr='192.168.31.22'`…），启动 3.2.3 arm64（`--no-elevate`）：头部卡在“連線伺服器中”，提示条“無法連線到 RustDesk 伺服器，請檢查網路（仍在重試）”；controlled.log `RustDesk pid 2744 registered=false id=Some("297823200")`（启动后 31 s）。重做一次同样（`registered=false`，pid 2200）。3.2.3 合并 key 后，客户配置里的 `stop-service='Y'` 仍在。截图 `n0-v323-stop-service.png` |
| N1 | 修复：同样的客户配置跑 3.2.4（arm64 + x64） | **PASS** | arm64：**约 2 s 注册**（日志 19:14:22 启动 → 19:14:24 `registered=true id=Some("338938921")`），UI 轮询 **4.6 s** 看到“已就緒”+ ID 338 938 921；ID ≠ 官方 297 823 200。x64（仿真）：日志 3 s、UI **7.0 s**。用的是 `%APPDATA%\AfterSaleRD\config`（`AfterSaleRD.toml`、`AfterSaleRD2.toml`、`AfterSaleRD_local.toml`、`AfterSaleRD_hwcodec.toml`）；进程 `AfterSaleRD.exe`（`…\aftersalerd\AfterSaleRD.exe`）。AfterSaleRD2.toml 里没有 `stop-service`。**补测**：往 `AfterSaleRD2.toml` 写入 `stop-service='Y'`、`whitelist='1.2.3.4'`、`allow-only-conn-window-open='Y'` 和一个外来键，启动后这三项被删、外来键保留，4 s 内已就緒。截图 `n1-v324-ready-customer-config.png` |
| N2 | 并存（官方 RustDesk 与 3.2.4 被控端，两种顺序 × 两种配置） | **PASS** | ① 官方先起、`stop-service='Y'`（官方界面“服务未运行”，`n2a-official-running-stop-service.png`），再起被控端：官方 pid 2372 前后不变、被控端 4.2 s 已就緒、提示区“-”（无“已暫時關閉”）。② 被控端先起、官方后起（客户配置）：两个都在（AfterSaleAssistant#1232 / AfterSaleRD#4808 / rustdesk#6040），被控端仍已就緒，无提示。③ 官方先（正常配置）：官方 pid 3512 全程不变，控制端 **2.14 s** 连上，已連線，**斷開后 +223 ms 已就緒**。④ 被控端先、官方后（正常配置）：控制端 **2.14 s** 连上，**斷開后 +720 ms 已就緒**，官方 pid 3728 不变。x64：被控端先/官方后（客户配置）并存；官方先（正常配置）并存、连线与 斷開（+221 ms）正常。远端画面嵌入（`n2a-connected-desktop.png`）。“Agent 就绪”没测（无 API key），toast 是预期的“尚未設定模型 API”。**见观察 O-1**：官方先起且是客户那份配置（服务器 rs-ny）时，第一次连线 21 s 超时（官方实例用着旧服务器），重启官方后 2.4 s 连上——这是控制端一侧的老限制，不是 3.2.4 被控端的问题 |
| N3 | 官方档案不被碰 | **PASS**（被控端本身严格相同；含控制端时只出现控制端自己的写入） | **阶段 A（只有被控端，官方 RustDesk 不在运行）**：启动、等已就緒、正常退出：`%APPDATA%\RustDesk`（189 个文件）前后哈希**零差异**；`%LOCALAPPDATA%\rustdesk`（107 个）零差异；退出后无 `AfterSaleAssistant`/`AfterSaleRD` 进程；x64 同样 diff 0。**阶段 B（完整会话：启动→控制端连线→员工断开→客户按“斷開”换密码→被控端退出）**：控制端（官方 RustDesk）必然要写自己的档案，所以逐项归因：新增/变更只有 `config\peers\338938921.toml`（控制端写的 peer 档）、`config\RustDesk2.toml`（只多了 `custom-rendezvous-server`、`key`、`relay-server` 三个控制端键，`stop-service='Y'`、`av1-test`、`local-ip-addr` 原样）、`log\flutter_ffi\*.log`。`RustDesk.toml`（ID/密码/key_pair）、`RustDesk_local.toml`、`RustDesk_hwcodec.toml` 不变；`approve-mode`、`verification-method`、`enable-*` 这些被控端键**没有**出现在官方档案；`%LOCALAPPDATA%\rustdesk` 零差异（也没新增文件）。哈希清单在 `…/scratchpad/qa324/evidence/hash-N3*.txt` |
| N4 | 管理员（arm64） | **PASS** | 用计划任务 RunLevel Highest 起（UAC 自动提权走不通，沿用 3.2.2 的限制）。先用 3.2.3 管理员版造出旧规则 `AfterSale-RustDesk`（3.2.3 日志 `firewall rule added: true`），强杀它（规则果然留下，与旧报告一致）。再起 3.2.4 管理员：日志 `removed old embedded RustDesk rustdesk-1.5.3-arm64.exe`、`firewall rule added: true`、`registered=true id=338938921`；规则 **`AfterSaleRD`（Inbound/Allow，程序 `C:\Users\m\AppData\Local\aftersalerd\AfterSaleRD.exe`）存在，旧规则 `AfterSale-RustDesk` 已被删**。被控端同时有 SYSTEM 的 `AfterSaleRD.exe --run-as-system --portable-service-shmem-name=…`。**未提权的控制端能连上**（2.9 s，远端画面在 `n4-admin-connected-desktop.png`）——即契约 §6 里“3.2.4 要在 VM 里验证”的 UIPI 问题已验证不再出现。还原点 `failed`“系統還原未啟用（Windows 的系統保護已關閉）”（预期，与旧报告同）。正常退出（窗口关闭→“關閉程式”）**1.8 s**：`AfterSaleAssistant`、`AfterSaleRD`（含 SYSTEM 那个）全部消失，规则 `AfterSaleRD` 已删。截图 `n4-admin-exit-modal.png` |
| N5 | 从 3.2.3 升级 | **PASS** | 同一档案、正常配置：3.2.3（非管理员）→ 已就緒，ID 297 823 200（与官方同 ID，共用档案）、官方名的 `rustdesk.exe` 在跑；正常退出后无进程。再起 3.2.4：4.2 s 已就緒，ID **338 938 921**，日志 `removed old embedded RustDesk rustdesk-1.5.3-arm64.exe`（3.2.3 留下的内嵌文件被 3.2.4 清掉），2.1 s 连得上。**3.2.3 留下的东西（预期不会清）**：官方 `%APPDATA%\RustDesk\config\RustDesk2.toml` 里被合并进去的我们的服务器/key/`approve-mode='password'`/`verification-method`/`enable-*` 等键；`%LOCALAPPDATA%\rustdesk`（官方解压）；管理员版的 `C:\ProgramData\RustDesk\portable_service_shmem\…`、旧防火墙规则。见观察 O-2（升级后客户的 ID 会变） |
| N6 | 退出 / 崩溃 | **PASS**（arm64 + x64） | 正常退出（N3 A、N4、N5）：被控端 1.0 s 内退出，无 `AfterSaleRD`/`rustdesk` 残留。强杀：已连线时 `taskkill /F /PID <AfterSaleAssistant>`，**0.2 s 内** `AfterSaleRD.exe`（主进程和 `--cm`）全部消失（Job object 生效）；arm64（04:29:17）、x64（04:51:25）各一次。重启：4.2 s 已就緒，无需手动清理。强杀后防火墙规则不残留（非管理员本来没有） |
| T1 | D-1 失败连线不留记录（arm64 + x64） | **PASS** | 999 888 777 + 12345678：arm64 **21.1 s**、x64 **21.2 s** 后“連線逾時：請確認 ID、密碼，以及客戶的程式是否開著”留在开着的对话框（`t1-failed-dialog.png`、`x64-t1-failed-dialog.png`）；`customers.json` 无 999888777，“最近連線過”和客戶與裝置页（`t1-failed-dialog-recent/-clients.png`）都没有新项 |
| T2 | 取消不留记录、对话框安静关闭（arm64） | **PASS** | 连线中 3.5 s 时：对话框“取消”、分页上的“取消連線”、× 按钮、Esc 键各一次（999 888 776/775/774/773）：四次对话框都在约 2.5～3 s 内关闭（没有笼统的“連線失敗”），连线中分页消失，`customers.json`、最近连线、客戶與裝置页都没变 |
| T3 | 已记住的电脑保持原样（arm64） | **PASS** | 338 938 921 先记成“本機”：改名成“改名測試”+ 错误密码 11111111 → **20.7 s** 后“密碼錯誤，或客戶的程式已更換密碼…”，`customers.json` 里 name 仍是“本機”、lastSeen 不变；再对同一台 3.5 s 取消，同样不变（`t3-wrongpw*.png`、`t3-cancel-*.png`） |
| T4 | 成功路径 + “記住這台電腦”（arm64） | **PASS** | 忘记后以名称“成功測試”、記住 勾选连线：对话框 **2.12 s** 关闭，`customers.json` 立刻有 338938921：name“成功測試”、remembered:true、device `AFTERSALE-VM`；取消勾选“記住這台電腦”再连：2.10 s 成功，分页名“AFTERSALE-VM”，`customers.json` 不新增 |
| T5 | 员工斷開后客户窗口直接回已就緒（arm64 + x64） | **PASS** | 观察器 100 ms 采样，**每次都是 `已連線 / 客服正在遠端協助你` → `已就緒 / 等待售後連線`，中间没有 遠端連線中**：arm64 斷開 +776 / +590 / +606 / +750 ms（另 N2 的 +223 / +720 ms），关分页（× → 斷開並關閉）+750 ms；x64 斷開 +221 ms。`AfterSaleRD --cm` 在 +0.3～0.9 s 内消失 |
| T6 | 10 s 内同密码重连（arm64） | **PASS** | 斷開后 2.8 s 重连：对话框 2.09 s；被控端 +709 ms 已就緒 → +5.7 s 已連線，**中间没有 遠端連線中**。斷開后 5.4 s 重连：对话框 2.10 s，+279 ms 已就緒 → +8.3 s 已連線，同样没有。密码全程没换 |
| T7 | 控制端崩溃后被控端如实显示、同密码重连（arm64） | **PASS** | 连线中 `taskkill /F /T` 控制端主进程（19:40:46.9Z）：controlled.log `session heartbeat timeout (RustDesk connection stays; password not rotated)` 19:41:04Z，被控端 **+17.5 s** 显示“遠端連線中 / 客服的遠端畫面仍連著這台電腦 / AI 已停止”并一直保持（+30 s 仍是，`t7-remote-only-desktop.png`）。重启控制端（19:41:29.9Z）：main.log `closing leftover RustDesk window 1638998 (remote)`、`(forward)`、`closed 2 leftover RustDesk window(s)`，`--cm` 在 +0.7 s 消失，被控端 **+4.9 s 回到已就緒**（19:41:34.7Z）；同密码重连成功（2.4 s）。见观察 O-5（崩溃后第一次重启的控制端没有 CDP 端口，是测试工具的问题，再重启一次后正常） |
| T8 | 客户按“斷開”（arm64） | **PASS**（带一条 Info，见 O-3） | 被控端 UI 点 斷開：控制端分页 **+3～5 ms** 变“未連線”，错误“這次協助已結束（客戶按了「斷開」，或連線逾時）”；密码已更换；被控端 +112～120 ms “準備中”（AfterSaleRD 重启）→ +1.35 s / +1.78 s / +2.03 s 回到已就緒。三次里有两次在 +112～121 ms 先闪了 0.65～0.9 s 的“遠端連線中 / 客服的遠端畫面仍連著這台電腦”再进“準備中”；**3.2.3 同样**（A/B：3 次里 1 次）。x64：+91 ms 準備中 → +2.26 s 已就緒 |
| T9 | 冒烟 | **PASS** | 连线对话框 2.1～2.4 s 关闭（约 25 次；个别 2.9、3.2、5.2 s）；远端画面嵌在工作台里（`n2a-connected-desktop.png`、`n4-admin-connected-desktop.png`）；放大畫面 → 全屏 RustDesk 视图，縮小畫面 → 回工作台（`t9-enlarged.png`、`t9-shrunk.png`，控制端 CDP 截图不含 RustDesk 原生窗口，缩小后画面区显示黑色属此）；控制端侧栏/日志显示 v3.2.4；測試連線 `http://127.0.0.1:9/v1` **103 ms** 内显示“✕ 不能使用這個埠號（網路安全規則封鎖了它），請檢查 API 地址的埠號”（`t9-test-blocked-port.png`），没保存任何设置 |

结论：N1–N6、T1–T9 全部 PASS，N0 成功复现旧故障，3.2.4 修复有效：同一份带 `stop-service='Y'` 的客户配置，3.2.3 永远 `registered=false`，3.2.4 约 2 s 注册，且客户自己的 RustDesk 不被杀、不被改、不被提示。**没有 Critical/High/Medium 缺陷**；5 条 Info 观察见 §4。

## 3. 没测到的

- **Agent 就绪 / 命令执行 / 权限询问 / 对话恢复**：没有模型 API key，按要求跳过（N2 里的“Agent 就绪”只能验证到“toast 提示尚未設定模型 API”）。
- **客户电脑上 RustDesk 是已安装的 Windows 服务**（`C:\Program Files\RustDesk`、服务名 RustDesk）并存：VM 里没有这个环境，没测。设计上被控端不碰它（契约 §5），日志也没有任何对它的操作，但没实机验。
- **UAC 自动提权**（不带 `--no-elevate`）：安全桌面无法自动点击，沿用旧报告限制；N4 用计划任务 Highest 起。
- **x64 的 N4（管理员）、N5（升级）、T2–T4、T6、T7、T9**：任务书只要求 x64 做 N1、N2、N3 和基本连线，实际做了 N1、N2（两种顺序）、N3（阶段 A）、N6（强杀）、连线、斷開（T5）、客户斷開（T8）、T1。
- 1366×768 大屏；被控端在 UAC 弹窗/Windows 防火墙首次弹窗下的行为（VM 里 `aftersalerd.exe` 的两条 Block 规则是 fork 研究时 Windows 自动加的，开测前就在，没动，见 §5）。
- 真实网络环境（客户在 NAT 后、中继路径）：单机自连，只走本机/服务器路径。

## 4. 观察（均为 Info / Low，不阻塞）

- **O-1（Info，控制端，早就有）已在运行的官方 RustDesk 使用旧服务器时连不上**：官方 RustDesk 先起、且配置是客户那份（`rendezvous_server='rs-ny.rustdesk.com:21116'`）时，控制端连被控端第一次 21.6 s 后报“連線逾時：請確認 ID、密碼，以及客戶的程式是否開著”；官方日志 `rendezvous server: rs-ny.rustdesk.com:21116`、`Failed to connect: the target device is offline or does not exist`。原因：控制端把 `custom-rendezvous-server`/`key` 写进 `RustDesk2.toml`，但已在运行的官方实例不重读，仍用旧服务器（契约 §6 已写“RustDesk 已在运行时控制端只调用 CLI，由运行中的实例处理”）。我杀掉官方进程后（控制端自己重新拉起，此时先写了配置）2.4 s 连上。控制端只做了版本号变更，所以不是 3.2.4 引入；对“员工自己电脑上已开着另一个服务器的 RustDesk”的场景会遇到，报错也不指向真因。
- **O-2（Info，升级）升级后客户的连线 ID 会变**：这台 VM 上 3.2.3 的 ID 是 297 823 200（与官方共用），3.2.4 的 AfterSaleRD ID 是 338 938 921（fork 里 MAC 异或常量）。员工在“客戶與裝置”里记住的旧 ID 会失效，要让客户报新 ID（被控端界面上显示的就是新的）。属设计结果，建议写进升级说明。同理 3.2.3 合并进客户官方 RustDesk 档案里的设置（服务器/key/`approve-mode='password'` 等）会一直留着，契约 §5 已说明。
- **O-3（Info，被控端，早就有）客户按“斷開”时偶尔先闪一下“遠端連線中”**：约 0.65～0.9 s，之后是“準備中 → 已就緒”，最终 1.4～2.0 s 回到已就緒。3.2.4 三次里两次，3.2.3 A/B 三次里一次，3.2.3 报告 T8 当时没抓到；因为 斷開 后要重启 RustDesk（换密码），`--cm` 还没退出时状态会被判为“遠端畫面仍連著”。纯显示，不影响功能。
- **O-4（Info，工具/环境）**：① 管理员窗口下用 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 起的被控端 CDP 9444 不通（WebView2 进程没出现），改成直接用计划任务 Highest 启动 exe 就有窗口、UI 正常（`n4-admin-window-check.png`）；这是我的驱动方式在提权下不灵，不是产品问题（3.2.3 管理员运行同样）。管理员模式下读密码靠截图，关闭靠 WM_CLOSE + 点“關閉程式”。② 先于 x64 控制端起的官方 RustDesk 是 arm64 解压的；x64 控制端第一次连线 12.5 s 后报“本機的 RustDesk 沒有建立隧道…”，第二次成功。混架构的人为状况（单一 VM 同时用两种架构），记录备查，没当缺陷。③ 控制端被强杀后，孤儿 `rustdesk.exe` 继承了调试端口的监听句柄，新启动的控制端没有 9333 端口（连不上 CDP），再重启一次即正常；只影响测试驱动。
- **O-5（Info，文档）契约 §6 末段“UIPI … to be verified in the VM with 3.2.4”已验证**：管理员的 3.2.4 被控端 + 非提权的控制端 → 隧道和远端连线正常（N4），可以把“待验证”改成“已验证”，单机测试不再需要 `--no-elevate`。
- 3.2.4 被控端 controlled.log 中旧版本清理行 `removed old embedded RustDesk rustdesk-1.5.3-x64.exe` 在没有该文件的机器上也可能打印（只是日志措辞），不影响。

## 5. 关键时间线（取自日志，Z 时间；VM 本地 = Z + 9 h）

- N0（3.2.3 + 客户配置）：启动 19:08:03 → 19:08:34 `RustDesk pid 2744 registered=false`；第二次 19:12:49 → 19:13:18 `pid 2200 registered=false`。
- N1：启动 19:14:22 → 19:14:24 `registered=true id=338938921`（约 2 s）；x64 19:45:40 → 19:45:43。
- N2 ①：官方 pid 2372（有 `stop-service`）→ 04:16:24（本地）起 3.2.4 → 已就緒；04:17:40 重启官方后连线 2.39 s；斷開 +606 ms 已就緒。
- N4：19:22:33 3.2.3 管理员版 `firewall rule added: true`（规则 `AfterSale-RustDesk`）→ 强杀后规则留下 → 19:23:50 3.2.4 管理员版 `removed old embedded RustDesk…`、`firewall rule added: true`、19:23:52 `registered=true id=338938921` → 19:27:56 `customer closed the program … shutting down … bye`，规则 `AfterSaleRD` 删除。
- N6：04:29:17.965 强杀 `AfterSaleAssistant` → 04:29:18.2 `AfterSaleRD` 全部消失。
- T7：kill 19:40:46.9 → heartbeat timeout 19:41:04 → UI 遠端連線中 19:41:04.48 → 控制端启动 19:41:29.9 → cm=0 19:41:30.6 → 已就緒 19:41:34.7。
- T8（3.2.4 #1）：19:36:40.077 点 斷開 → +112 ms 遠端連線中 → +770 ms 準備中 → +1783 ms 已就緒，密码 9299 6312 → 0487 5301。

## 6. 清理

- 进程：`AfterSaleController`、`AfterSaleAssistant`、`AfterSaleRD`、`rustdesk`、`opencode` 全部已停止，最后检查为空。
- 卸载：控制端 3.2.4（arm64，为还原 `%LOCALAPPDATA%\rustdesk` 的 arm64 解压而最后重装一次）已静默卸载，安装目录已不存在；`%APPDATA%\AfterSaleController`（customers.json 等）已删。
- 删除：`%APPDATA%\AfterSaleRD`、`%LOCALAPPDATA%\aftersalerd`、`%LOCALAPPDATA%\AfterSale\rustdesk`（内嵌 shell）、`C:\ProgramData\AfterSaleRD`；防火墙规则 `AfterSaleRD`、`AfterSale-RustDesk` 无残留；计划任务 `ASCTL_*`、`RDResearch_v324*` 已全部删除（剩余只有系统自带和 fdetest-run）。
- 官方 RustDesk：`%APPDATA%\RustDesk` 从备份还原，**183 个文件 SHA256 与开测前逐一相同**；`%LOCALAPPDATA%\rustdesk`（x64 测试把它换成了 x64 解压，最后用 arm64 控制端的 shell 重新解压，107 个文件与开测前相同）；`C:\ProgramData\RustDesk` 里 3.2.3 管理员版新生成的 `portable_service_shmem\shared_memory_portable_service_4728_…` 已删，与开测前相同（6 个文件）。
- 保留的（开测前就有，没动）：`%LOCALAPPDATA%\AfterSale`（components/oc/logs 等老数据）、防火墙规则 `rustdesk.exe`×2、`aftersalerd.exe`×2（Windows 自动加的 Block 规则）、`C:\research`、`C:\qa` 老脚本。本轮的 `C:\qa\v324` 只留脚本（`s\`、`*.ps1`、`qa.js`、哈希清单），下载的包、截图、备份已删；删了 `C:\qa\v322`、`C:\qa\v323\dl` 等旧下载腾出磁盘（原来只剩 5 GB，现 7 GB）。
- VM 已关机（`utmctl status` = stopped）。
- 截图：`/Users/m/Desktop/AfterSale/V3.2.4-test-screenshots/`（n0-v323-stop-service、n1-v324-ready-customer-config、n2a-official-running-stop-service、n2a-connected-desktop、n2a-t5-idle、n2b-ours-first-customer-cfg、n4-admin-window-check、n4-admin-connected-desktop、n4-admin-exit-modal、t1-failed-dialog（+recent/clients）、t3-wrongpw/-cancel（+recent/clients）、t7-remote-only-desktop、t7-after-restart、t8-controller-lost、t8-controlled-idle、t9-enlarged、t9-shrunk、t9-test-blocked-port、x64-t1-failed-dialog（+recent/clients）、x64-t5-idle）。
- Mac 上的证据：`/private/tmp/claude-501/-Users-m-Desktop-AfterSale/cadc17f3-6731-413a-9f58-0818cccec31e/scratchpad/qa324/evidence/`（controlled.log、main.log、观察器输出、各阶段 SHA256 清单）和同目录下的驱动脚本。
