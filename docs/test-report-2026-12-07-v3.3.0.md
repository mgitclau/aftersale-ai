# 3.3.0 测试报告

**结论（更新）**：首轮（5907893）H1–H11、T5–T9 全部 PASS，另提出 O-1/O-2/O-3 三条；修正版 6e44ef9 复测（§7）三条均已修复，没有 Critical/High/Medium 缺陷，剩余仅 O-4（防火墙提示里的 RustDesk 名称）等 Info/Low。

测试日期：2026-12-07（VM 时钟 UTC+9，日志里的 Z 时间比 VM 本地时间早 9 小时）　测试者：QA 子代理　规则：只测试、不改代码、不提交 git、不建 tag/release。

本轮验 3.3.0：被控端内嵌的 AfterSaleRD 从 1.5.3-as1（Flutter 界面版，会闪窗、会弹 `--cm` 连线窗）换成 1.5.3-as2（无界面 headless 引擎，`AfterSaleRD.exe --server`），程序经控制管道 `\\.\pipe\AfterSaleRD\query_aftersale` 控制它；客户按“斷開”改成“管道改密码 + 关掉所有连线”，不再重启引擎；连线开始时把自己的窗口提到最前（不抢键盘焦点）；启动时清理 3.2.4 的残留。控制端只改了版本号。

## 1. 构建与环境

| 项目 | 内容 |
|---|---|
| 源码 | GitHub `mgitclau/aftersale-ai` main@5907893；被控端 CI run 47779424232、控制端 run 47779424156，均 success |
| 被控端 arm64 | artifact `AfterSaleAssistant-arm64`（zip 11,865,126 B）；exe 16,655,360 B，SHA256 `48a141e1…a74182` 与 .sha256 **吻合**；日志 `AfterSaleAssistant 3.3.0 (aarch64) start`，窗口右下角 `v3.3.0` |
| 被控端 x64 | artifact `AfterSaleAssistant-x64`（zip 13,564,247 B）；exe 19,340,800 B，SHA256 `cad9df33…f479a7` **吻合**；日志 `3.3.0 (x86_64) start` |
| 控制端 | arm64 `AfterSaleController-3.3.0-arm64-setup.exe`（139,828,091 B）SHA256 `1de1fa11…b13986` **吻合**，artifact zip 139,834,795 B 与任务书一致；x64 `…-3.3.0-x64-setup.exe`（147,777,503 B）`1fddcabe…0b34b13d` **吻合**。静默安装 14 s / 22 s；ProductVersion 3.3.0.0；main.log `start v3.3.0 win32/arm64`、`win32/x64`；包内官方 RustDesk `rustdesk-1.5.3-aarch64.exe` / `-x86_64.exe`（未变） |
| 内嵌引擎 | 首次运行解到 `%LOCALAPPDATA%\AfterSale\rustdesk\1.5.3-as2\AfterSaleRD.exe`：arm64 31,982,080 B SHA256 `1cc3e870…e66b`、x64 40,732,672 B `d9cd9e69…addf`，**都与 release 1.5.3-as2 吻合**；程序每次启动都对已有文件做 SHA256 校验，不符就重新解压（实测 x64 → arm64 切换时日志 `unpacked RustDesk engine … (31982080 bytes)`） |
| 对照包 | 3.2.4 release `AfterSaleAssistant-arm64.exe`（31,693,312 B）SHA256 `4552b9bd…bf8f5a`、x64（34,789,376 B）`832c110a…93511` 与各自 .sha256 吻合。（备注：3.2.4 报告里写的 CI artifact 哈希是 `57854be8…`，与 release 资产不同；同大小，应是 release 重新构建过，不影响本轮） |
| VM | UTM “AfterSale-Win11”，Win11 ARM64，800×600，单机自连：控制端（官方 RustDesk，ID 297823200）连被控端 AfterSaleRD（ID **338938921**，与 3.2.4 时相同）。x64 被控端/控制端在同一台 ARM64 VM 里用 x64 仿真跑 |
| 下载 | Actions artifact 取新签名 URL，VM 里 `curl.exe -C -`；这次速度很快（两个被控端包各几秒，控制端 140 MB 用 4 MB 区块并行约 30 s），3.2.4 release 资产也直接下 |
| 模型 | 没有 API key，Agent/模型相关一律没测 |
| 方式 | 被控端 WebView2 CDP 9444、控制端 CDP 9333 驱动并读 UI（被控端一律 `--no-elevate`，H7 例外）；**新写 H1 观察器**（C#，约 15 ms 一轮：枚举所有顶层窗口（含不可见）里属于 `AfterSaleRD.exe` 的窗口并记录可见性/类名/标题/位置，同时记录 `AfterSaleRD.exe` 进程起止和命令行（命令行用后台线程查 WMI，不拖慢采样），并记录前台窗口变化；实际每轮约 15–17 ms，最大间隔 54–97 ms）；另有 z 序/前台记录器（40 ms）；UI 状态观察器 100 ms；GUI 程序都用计划任务起在 m 的交互桌面 |
| 官方 RustDesk 档案 | 开测前备份 `%APPDATA%\RustDesk` 并逐文件 SHA256；测完还原，**183 个文件哈希与开测前逐一相同**；`%LOCALAPPDATA%\rustdesk`（107 个）重新由 arm64 官方 shell 解压，与开测前**零差异**；`C:\ProgramData\RustDesk`（6 个）零差异 |

## 2. 结果总表

| # | 项目 | 结果 | 数字 / 证据 |
|---|---|---|---|
| H1 | 任何时候都没有 RustDesk 窗口 | **PASS** | 观察器覆盖：干净档案首次运行（arm64、x64 各一次，`1.5.3-as2` 目录不存在）、正常启动、控制端连线（port-forward + 远端桌面）、文件传输、员工斷開 ×4、客户斷開 ×12（arm64 7、x64 5）、管理员版、引擎被杀重启、服务器切换、引擎被挂起重启。**所有 3.3.0 的运行里 `AfterSaleRD.exe` 归属的窗口：0 个（不论可见与否）；`--cm` 进程：0 个。** 看到的进程只有 `AfterSaleRD.exe --server`（PID 全程一个）、启动时一个约 30–90 ms 的 `--check-hwcodec-config` 子进程（无窗口），管理员版连线后多一个 SYSTEM `--run-as-system`。**对照 3.2.4（同一观察器）**：启动时 Flutter 窗口 `AfterSaleRD`（`FLUTTER_RUNNER_WIN32_WINDOW`）在 08:38:04.468 变可见、.715 又隐藏，**可见 247 ms（闪窗，观察器抓得到）**；员工连线时 `AfterSaleRD - Connection Manager` 窗口 08:40:00.856 起可见、.905（3.05 s 后）才最小化，08:40:08 随进程消失。证据 `evidence/obsrd-phase1.txt`（3.2.4 与 3.3.0 首次运行）、`obsrd.txt`（后段全部 3.3.0 运行，唯一的 35 条 WINDOW 事件全部来自最后几轮 3.2.4 启动计时，时间 09:23:43 起，路径 `\aftersalerd\`）|
| H2 | 启动 | **PASS** | ID **338 938 921** = 3.2.4 同 VM 的 AfterSaleRD ID；引擎路径 `…\AfterSale\rustdesk\1.5.3-as2\AfterSaleRD.exe`，命令行 `"…\AfterSaleRD.exe" --server`（sid=1）；进程数 1（外加上述瞬时子进程）。controlled.log：arm64 首次运行 `unpacked …(31982080 bytes)` → `starting RustDesk engine … --server` → `engine pid 6012 registered=true id=Some("338938921")`，全部在 23:40:34–35Z（约 1–1.5 s）；UI “已就緒”：脚本粗轮询 4.2 s（与 3.2.4 同方法同为 4.2 s），**100 ms 观察器、暖启动 3 次：1.84 / 1.66 / 1.64 s**（3.2.4 同方法：2.72 / 1.70 / 1.64 s，第一次较慢）。x64（仿真，首次运行含解压 40.7 MB）：registered 约 2 s（23:11:32→34Z），UI 已就緒 5.7 s（粗轮询）|
| H3 | 从 3.2.4 升级 | **PASS** | 变体 1：3.2.4（arm64）→ 已就緒 → 正常退出（1.1 s）；退出后 `%LOCALAPPDATA%\aftersalerd`（72.7 MB）和 `AfterSaleRD-1.5.3-as1-arm64.exe`（24.1 MB）仍在（预期）。启动 3.3.0：日志 `removed old embedded RustDesk AfterSaleRD-1.5.3-as1-arm64.exe`、`removed 3.2.4's unpacked AfterSaleRD (C:\Users\m\AppData\Local\aftersalerd)`，两样都已不在，ID 仍是 338938921，连线正常（H4）。变体 2：强杀 3.2.4 `AfterSaleAssistant`（taskkill /F）后 2 s **没有任何残留进程**（3.2.4 的 Job object 把 Flutter RD 一起带走）；于是另外手动起一个 3.2.4 的 `AfterSaleRD.exe` 当“幸存者”（带可见窗口），再启动 3.3.0：幸存者窗口/进程在 **+0.41 s** 内被杀（09:11:01.51，3.3.0 启动于 09:11:01.10），同样的两行 `removed …`，引擎 `registered=true`，ID 不变 |
| H4 | 连线 | **PASS**（前台焦点一项见 O-5） | 控制端连线 **2.09–2.16 s**（arm64 控制端→arm64/x64 被控端；x64 控制端→x64 被控端 3.34 s）；远端画面嵌在工作台里（`h4-connected-notepad-fg.png`）；controlled.log `session opened by "客服" (controller "3.3.0")`；经隧道 `GET /__as/v1/info` → `{"admin":false,"arch":"arm64"|"x64","machineName":"AFTERSALE-VM","product":"aftersale-controlled","rustdeskId":"338938921","sessionActive":true,"version":"3.3.0"}` 200；被控端 UI `已連線 / 客服正在遠端協助你 / 遠端協助中`。**置前**：先让 Notepad 在最前并有焦点（z 序 `Notepad > AfterSaleAssistant > AfterSaleController`），连线后 08:52:18.155 变成 `AfterSaleAssistant > Notepad`（被控端窗口在 Notepad 之上，截图里它的标题栏是灰的=没有取得焦点），日志 `remote connection started (port_forward:297823200); bringing our window to the front`。**但前台窗口不是 Notepad**：单机自连时控制端自己的 RustDesk 窗口在 08:52:15.68 先抢了前台（`rustdesk:'RustDesk'` → `Port Forward` → `Remote Desktop`），所以“前台仍是 Notepad”在自连环境里无法成立；能确认的是被控端窗口**没有成为前台**（前台始终是 rustdesk 窗口）|
| H5 | 文件传输（双向） | **PASS** | 控制端“檔案傳輸”→ RustDesk 文件传输窗口，用鼠标点操作（同一台 VM，本地窗格=控制端、远程窗格=被控端）。发送：`Contacts\ft-send.txt`（56 B，SHA256 `8DC3440E7D9F…`）→ 远程 `Desktop\`，窗口显示“完成, 1/1 files, 56.00 B”，目标哈希 **相同**。接收：远程 `Contacts\ft-fetch.txt`（`B9DCA300AEF5…`）→ 本地 `Downloads\`，**哈希相同**。被控端侧无窗口、无 `--cm`、`AfterSaleRD.exe` PID 不变（截图 `h5-*.png`）|
| H6 | 斷開 | **PASS**（有两条差异，见 O-1、O-2） | **员工斷開**（arm64 ×3：+203 / +731 / +602 ms；x64 +597 ms）直接 `已連線 → 已就緒`，中间**没有 遠端連線中**；`--cm` 计数全程 0。**客户斷開**（100 ms 观察器）：全程**没有 準備中**；`AfterSaleRD.exe` PID **全部不变**（arm64 7 次 PID 1264；x64 5 次 PID 5712）；日志 `customer pressed disconnect` → `password rotated` → `password applied live; connections closed: 2`，**密码每次都变**；UI +106～121 ms 回到已就緒（12 次里 9 次；另 3 次先闪了 遠端連線中，见下）。**差异**：见 O-1（12 次里有 3 次先闪了 遠端連線中：arm64 第 1 次 782 ms，x64 第 1 次 885 ms、第 4 次约 340 ms）；O-2（控制端分页要 ~5.1 s 才显示未連線）。**新密码重连成功**（2.10 s、2.38 s），**旧密码被拒**（20.8 s 后“密碼錯誤，或客戶的程式已更換密碼（客戶按過「斷開」會產生新密碼）”，arm64、x64 各一次）|
| H7 | 管理员（计划任务 RunLevel Highest） | **PASS**（UAC 一项没测，见 §3） | 启动 1.3 s 内引擎 `--server`（PID 5536）；日志 `firewall rule added: true`；规则 **`AfterSaleRD`（Inbound/Allow，程序 `C:\Users\m\AppData\Local\AfterSale\rustdesk\1.5.3-as2\AfterSaleRD.exe`）** 存在。**SYSTEM `AfterSaleRD.exe --run-as-system --portable-service-shmem-name=_portable_service_5536_7caa4776` 启动时没有，第一次连线（非提权控制端，2.16 s）后才出现**（20 s 观察里启动阶段只有 `--server`）。正常退出（窗口关闭 → “關閉程式”，连线中）**1.3 s**：`AfterSaleAssistant`、`AfterSaleRD`（含 SYSTEM 那个）全消失，规则 `AfterSaleRD` 已删（日志 `shutting down … bye`）。还原点 `failed`“系統還原未啟用”（预期）。截图 `h7-admin-window.png`、`h7-exit-modal.png` |
| H8 | 恢复 | **PASS**（有一条延迟差异，见 O-3） | 空闲时杀 `AfterSaleRD.exe`：杀 09:06:03.30 → 日志 `RustDesk engine is not running; restarting the engine` 00:06:04Z → UI **+1.5 s 準備中、+2.6 s 已就緒**，新 PID 1732（旧 764），`registered=true`。连线中强杀 `AfterSaleAssistant.exe`：**引擎 0.10 s 内全部消失**（Job object）；控制端分页变“連線中斷”。另外空闲时强杀 `AfterSaleAssistant`（刚好顺手测）：引擎 0.15 s 内消失。**挂起引擎**（NtSuspendProcess，控制管道不回话）：第一次 `control pipe: control pipe timeout` 在挂起后 +3 s，`control pipe silent for 15 s … restarting the engine` 在 **+31 s**（x64 +32.4 s），UI 準備中 +32～35 s → 已就緒 +35～37 s，新 PID 5980 |
| H9 | 服务器切换（主机名） | **PASS** | VM 能解析 `www.129-225-174-172.sslip.io` → 129.225.174.172。在被控端设置页新增“sslip測試”（该主机名+key）并切换：日志 `server switched` → `RustDesk config written (server www.129-225-174-172.sslip.io)` → 引擎重启 → `registered=true`（1 s 内），UI **點擊後 +1.7 s 已就緒**（中途 準備中 1.3 s），服务器名显示“sslip測試”、ID 仍 338 938 921。切回“內建售後伺服器”同样 `registered=true`、已就緒；删除自定义配置，列表只剩内置 |
| H10 | 资源（空闲 60 s，同 VM 同 arch） | **PASS**（明显下降） | 见下表 |
| H11 | 控制管道守卫 | **PASS** | `{"token":"wrong","cmd":"status"}` → `{"error":"unauthorized","ok":false}`；没带 token 的 status、带错 token 的 `disconnect_all` 同样 unauthorized；乱码行 → `{"error":"bad request","ok":false}`。（管道 ACL 没读出来：`Get-Acl` 对 `\\.\pipe\…` 路径不支持，没深究）|
| T5 | 员工斷開 → 直接已就緒 | **PASS** | 见 H6；每次 `已連線 / 客服正在遠端協助你 → 已就緒 / 等待售後連線`，没有 遠端連線中、没有 `--cm` |
| T6 | 斷開后 10 s 内同密码重连 | **PASS** | 斷開后 2.43 s 重连：对话框 **2.09 s**，被控端 +276 ms 已就緒 → 重连后 已連線；斷開后 5.83 s 重连：对话框 2.10 s，+971 ms 已就緒 → 已連線；**两次都没有 遠端連線中**，密码没变 |
| T7 | 控制端崩溃 | **PASS** | 连线中 `taskkill /F /T` 控制端主进程（00:02:14.66Z）；controlled.log `session heartbeat timeout (RustDesk connection stays; password not rotated)` 00:02:32Z，被控端 UI **+17.5 s** 显示 `遠端連線中 / 客服的遠端畫面仍連著這台電腦 / AI 已停止` 并保持；重启控制端（00:02:44.7Z）：main.log `closing leftover RustDesk window … (remote)`、`(forward)`、`closed 2 leftover RustDesk window(s)`，日志 `remote connections ended` 00:02:46Z，被控端 **+4.5 s 回到已就緒**（00:02:49.2Z）。（崩溃后第一次重启的控制端没有 CDP 端口，同 3.2.4 的 O-4③，再重启一次即正常，只影响测试驱动）|
| T9 | 冒烟 | **PASS**（部分） | 连线对话框 2.1 s 关闭（约 30 次）；远端画面嵌在工作台；放大畫面 → 全屏 RustDesk 视图、縮小畫面 → 回工作台（`t9-enlarged.png`、`t9-shrunk.png`）；控制端版本 v3.3.0。“測試連線”阻挡端口那项这轮**没测** |

### H10 资源对照（空闲 60 s，arm64，同一台 VM）

| | 3.2.4（Flutter 版 AfterSaleRD，1 个进程） | 3.3.0（headless 引擎，1 个进程） |
|---|---|---|
| 工作集 | 114.2 MB | **24.5 MB** |
| 专用字节 | 86.7 MB | **8.8 MB** |
| CPU（60 s 平均） | 2.86 % 单核（1.719 s） | **1.17 % 单核（0.703 s）** |
| 句柄 / 线程 | 558 / 45 | 359 / 26 |
| 磁盘 | `aftersalerd` 72.7 MB（107 个文件）+ as1 shell 24.1 MB = 96.8 MB | `1.5.3-as2` 30.5 MB（1 个文件） |
| 被控端 exe | arm64 31,693,312 B / x64 34,789,376 B | **arm64 16,655,360 B / x64 19,340,800 B**（约减半） |

x64（仿真，3.3.0，空闲 30 s）：工作集 46.3 MB、专用 37.0 MB、CPU 2.24 % 单核（对照 x64 3.2.4 没测）。

## 3. 没测到的

- **UAC 提示在远端画面上能否看到/操作**：这台 VM 的策略 `ConsentPromptBehaviorAdmin=0`（管理员直接提升、不弹提示），`Start-Process notepad -Verb RunAs` 没有任何 UAC 弹窗（`h7-uac-local.png`），所以验不了。只验到了 SYSTEM `--run-as-system` 在连线后出现（H7）。要验需把 VM 的 UAC 策略改成会弹安全桌面（我没动 VM 设置）。
- **“前台窗口仍是 Notepad”**：单机自连时控制端自己的 RustDesk 窗口会先抢前台（见 O-5）；需要另一台机器当控制端才能纯验。
- **x64 的 H4 置前**、x64 的文件传输、x64 管理员；x64 控制端只做了“装上、起来、连 x64 被控端 3.34 s”的冒烟。
- 引擎重启上限（10 分钟内最多 5 次）、24 h 密码轮换、真实 NAT/中继环境、客户 PC 上已有自己的 RustDesk 服务并存（3.2.4 起设计上不碰，本轮没复验）。
- Agent/模型相关（没有 API key）；控制端“測試連線”阻挡端口那项。
- 控制管道 ACL（`Get-Acl` 读不了管道）。

## 4. 观察（按严重度，建议修的在前）

- **O-1（Low–Medium，被控端，建议修）客户按“斷開”时偶尔先闪一下“遠端連線中”**【6e44ef9 已修复并复测通过，见 §7】。预期是没有；实测 arm64 7 次里 1 次（第 1 次：+121 ms 遠端連線中 / 客服的遠端畫面仍連著這台電腦 / AI 已停止 → +903 ms 已就緒，持续 782 ms），x64 5 次里 2 次（885 ms、约 340 ms）。“準備中”已消除。引擎没重启、PID 不变。日志里**没有**第二条 `remote connection started`/`remote connections ended`，说明不是 `rd.connections` 被重新置真。看代码最像的原因：`app.rs` 的 `close_session(Customer)` 先把 session 取走，然后 `self.agent.stop(self).await`（要几百毫秒），**之后**才调用 `rotate_password()`→`forget_connections()`；这段时间里每秒一次的 `tick()` 采样到 `session=None` 且 `rd.connections` 仍为 true → `conn.observe` 判成“只剩 RustDesk 远端画面”。修法思路：和员工斷開（`staff_closed`）一样，`CloseReason::Customer` 时在锁内、取走 session 的同时就 `forget_connections()`。纯显示问题，约 0.3–0.9 s。
- **O-2（Low–Medium，控制端 + 被控端配合，3.2.4 没有）客户按“斷開”后，控制端分页要约 5.1 s 才显示“未連線”**【6e44ef9 已修复并复测通过，见 §7】。arm64 第 2–7 次 +5.05～5.13 s，x64 5 次全部 +5.07～5.12 s；arm64 第 1 次是 +120 ms。3.2.4 是 +3～5 ms（重启引擎=进程消失=隧道 TCP 立刻断）。现在引擎只是优雅关闭连线，控制端要等自己的心跳超时才发现。错误文案也不同：多数次是“連線中斷：客戶按了「斷開」，或客戶的程式已關閉”，第 1 次才是旧的“這次協助已結束（客戶按了「斷開」，或連線逾時）”。这 5 s 里员工看到的还是“已連線”但画面已被客户端断掉。不影响安全/功能，但是和 3.2.4 相比的体验退步；若要改，需要控制端在隧道被对端关闭（port-forward 窗口/进程状态）时立即判定丢失，或被控端在 `disconnect_all` 之前先通过 API 通知控制端。
- **O-3（Low，被控端）“控制管道静默 15 s 重启引擎”实际要约 31–35 s**【6e44ef9 已修复并复测通过，见 §7】。`PIPE_FAILS_RESTART=15` 是按“失败的 tick 数”算的，每个失败的调用最长等 `PIPE_TIMEOUT=3 s`（挂起的引擎让管道一直忙），再加循环间隔，所以实际 31 s（arm64）/ 32.4 s（x64），日志文案“silent for 15 s”与实际不符。每次失败的调用还会起一个阻塞的线程（15 个，引擎被杀后才释放）。引擎崩溃/被杀的情形不受影响（0～2.6 s 恢复，H8）。
- **O-4（Low，客户体验）客户电脑上第一次有人连线时 Windows 防火墙会弹“是否要允许公共网络和专用网络访问此应用？”，应用名显示“RustDesk Remote Desktop”、发布者“未知”**（非管理员运行时；`h4-connected.png`）。引擎 exe 的版本信息仍是 `FileDescription=RustDesk Remote Desktop`、`OriginalFilename=rustdesk.exe`、未签名。Windows 为 `…\1.5.3-as2\AfterSaleRD.exe` 自动建了两条 `Query User` Inbound Block 规则；客户若点“取消”，直接连接被挡（中继不受影响）。管理员运行时程序自己建 `AfterSaleRD` Allow 规则，但 Block 优先。3.2.4 的 `aftersalerd.exe` 同样（本 VM 里早就有两条）。这次的新规则已在清理时删除。建议：版本信息改成 AfterSale 名称，或非管理员也提前处理这个提示。
- **O-5（Info，测试方法）“置前但不抢焦点”在单机自连下只能部分验证**：见 H4。z 序、标题栏灰色、前台=控制端 RustDesk 窗口，均显示被控端窗口提到最前但没取得焦点。另：第一次连线时那个防火墙对话框（PickerHost “Windows 安全中心”）占了前台，被控端窗口仍被提到了它的上面（`zlog-phase1.txt`）。
- **O-6（Info，一次性，原因不明）**：08:47:58（本地）日志出现 `RustDesk engine not registered for 20 s`，1 s 后 `RustDesk engine registered`；同一时间窗里被控端 WebView2 的 CDP 端口 9444 停止应答（进程“响应中”、窗口截图正常），之后重启被控端才恢复。像是 VM 被挂起/卡住了几分钟（本地时钟跳变），不确定是不是程序问题；没再复现。
- **O-7（Info）启动速度没有明显变化**：暖启动 UI 已就緒 1.64–1.84 s（3.3.0）vs 1.64–2.72 s（3.2.4）；3.3.0 的好处在不闪窗、不弹 `--cm`、内存/CPU/磁盘/exe 体积。
- **O-8（Info）每次启动都会把已有的引擎文件整个读入并算 SHA256（31–41 MB）**，换 arch 或文件被改会自动重新解压；工作正常，只是启动多约 0.1 s，记录备查。
- **O-9（Info，工具）** 观察器 100 ms/15 ms 的轮询对“<15 ms 的闪窗”分辨不了；3.2.4 的 247 ms 闪窗和 3 s 的 `--cm` 窗口都抓到了，3.3.0 的 0 个结论对 ≥~100 ms 的窗口可靠。

## 5. 关键时间线（取自日志/观察器；Z = VM 本地 − 9 h）

- 3.2.4 对照（arm64，观察器）：08:38:04.285 `AfterSaleRD#2444` 起 → 08:38:04.468 主窗口可见 → 08:38:04.715 隐藏（**247 ms**）；08:40:00.587 `--cm`（Connection Manager）进程 #608 起，08:40:00.856 窗口可见 rect 500,0,800,490，08:40:03.905 最小化，08:40:08.169 窗口/进程消失。
- 3.3.0 首次运行（arm64）：启动 23:40:33.74Z（脚本）→ 23:40:34 `removed … as1`、`removed 3.2.4's unpacked AfterSaleRD`、`unpacked RustDesk engine … (31982080 bytes)`、`starting … --server` → 08:40:34.806 引擎进程起（观察器）→ 23:40:35 `registered=true id=338938921`；观察器全程 0 个 AfterSaleRD 窗口。
- H4：08:52:14.8 点连线 → 08:52:17.48 对话框关闭（2.10 s）→ 08:52:18.155 z 序 `AfterSaleAssistant > Notepad`；`session opened` 23:52:17Z，`remote connection started … bringing our window to the front` 23:52:18Z。
- H6 客户斷開 #1（arm64，23:56:29Z）：+10 ms 已連線 → +121 ms 遠端連線中 → +903 ms 已就緒；密码 82109465 → 64057195；PID 1264 不变；之后 6 次 +108/+117/+113/+113/+121/+7 ms 直接已就緒，控制端分页 +5.05～5.13 s 未連線。
- H8：09:06:03.30 杀 `AfterSaleRD#764` → 00:06:04Z `engine is not running; restarting` → UI 準備中 +1.5 s、已就緒 +2.6 s（`00:06:05Z registered=true`，pid 1732）；挂起：00:21:01.17Z 挂起 → 00:21:04Z 首个 `pipe timeout` → 00:21:32Z 重启 → 00:21:33Z `registered=true`（pid 5980）。
- H9：00:08:34.19Z 点“使用此配置” → `server switched` → 00:08:35Z `registered=true` → UI 已就緒 00:08:35.85Z（+1.7 s）。
- T7：kill 00:02:14.66Z → heartbeat timeout 00:02:32Z → UI 遠端連線中 00:02:33.2Z → 重启控制端 00:02:44.7Z → 已就緒 00:02:49.2Z。

## 6. 清理

- 进程：`AfterSaleController`、`AfterSaleAssistant`、`AfterSaleRD`、`rustdesk` 全部已停，最后检查为空。控制端 3.3.0 arm64 已静默卸载（9 s），安装目录不存在；`%APPDATA%\AfterSaleController` 已删。
- 删除：`%APPDATA%\AfterSaleRD`、`%LOCALAPPDATA%\aftersalerd`、`%LOCALAPPDATA%\AfterSale\rustdesk`（含 `1.5.3-as2` 引擎和 as1 shell）、`C:\ProgramData\AfterSaleRD`；测试文件（`Contacts\ft-*.txt`、`Desktop\ft-send.txt`、`Downloads\ft-fetch.txt`）；防火墙规则 `AfterSaleRD`（程序退出时已删）以及 Windows 为 `1.5.3-as2\AfterSaleRD.exe` 自动建的 2 条 `Query User` Block 规则；计划任务 `ASCTL_*`、`RDResearch_v324*`、`RDResearch_v330*` 全部注销。**开测前就有、没动**：`%LOCALAPPDATA%\AfterSale`（components/downloads/logs/oc/webview/state.dat 等）、防火墙规则 `rustdesk.exe`×2、`aftersalerd.exe`（`…\aftersalerd\`）×2、`AfterSale SSH`；开测前 VM 里本来就有 `%APPDATA%\AfterSaleRD`、`%LOCALAPPDATA%\aftersalerd`、as1 shell（3.2.4 报告测完后又被运行过），按 3.2.4 报告的清理口径已删除。
- 官方 RustDesk：见 §1，三处目录与开测前哈希逐一相同。
- VM 上 `C:\qa\v324` 只留脚本（下载包、备份、截图、观察器输出已删，空闲磁盘 6.4 → 7.2 GB）；VM 已关机。
- 截图：`/Users/m/Desktop/AfterSale/V3.3.0-test-screenshots/`（h4-connected、h4-connected-notepad-fg、h5-ft-window2、h5-b…g、h7-admin-window、h7-exit-modal、h7-uac-local、t9-enlarged、t9-shrunk）。
- Mac 上的证据与驱动脚本：`/private/tmp/claude-501/-Users-m-Desktop-AfterSale/746bd4f6-9445-4f58-b1e4-ee132d79a55c/scratchpad/evidence/`（`obsrd-phase1/2/3.txt`、`obsrd.txt`、`zlog*.txt`、各阶段 controlled.log、控制端 main.log、`h6d.out`、`tm.out`、`obsrd.ps1`、`zlog.ps1`、`pipe.ps1` 等）。

## 7. 修正复测（6e44ef9）

只复测 O-1（客户斷開偶尔闪“遠端連線中”）、O-2（控制端 ~5 s 才显示未連線）、O-3（管道静默重启 31–35 s）。构建：CI run 47791624014、main@6e44ef9；被控端 arm64 exe 16,658,432 B SHA256 `c58694a3…6f49b3`、x64 exe 19,343,872 B `41dc6ff2…9b196`，与 .sha256 **吻合**（zip 11,867,133 / 13,565,535 B）；控制端仍是 3.3.0（run 47779424156，arm64 安装包 SHA256 `1de1fa11…b13986`）。引擎 1.5.3-as2 不变（arm64 31,982,080 B，x64 40,732,672 B，换 arch 时自动重新解压）。方式同前：UI 观察器 100 ms，H1 观察器（`AfterSaleRD,rustdesk` 两种进程的窗口/进程，约 15 ms 一轮）。

**环境说明（影响绝对时间，不影响结论）**：这次 VM 是重新开机后的会话，到服务器 129.225.174.172 的 RTT 约 240 ms（TCP 21116 握手 223–475 ms），控制端连线对话框 3.3–7 s（首轮是 2.1 s），员工斷開后被控端 UI 回已就緒也常要 2–3 s，**连旧版 5907893 也是这样**（同一会话里用旧 exe 复测：连线 3.7–7.0 s，员工斷開 +2065/+2498/+211/+2489 ms）。所以下面的绝对数字比首轮慢，但新旧版是在同样条件下对比的。arm64 第 5 轮新密码重连出现过一次 18.2 s 的离群值（第 3 轮 8.4 s），同样应是网络抖动，该轮重连最终成功。

### 7.1 客户斷開（新版，arm64 ×10、x64 ×4）

**结果：全部符合预期（O-1、O-2 修复）。**

| 轮 | UI：已連線→已就緒（首个“已就緒”样本，100 ms 轮询） | 中间有 遠端連線中/準備中？ | 控制端分页 未連線 | 文案 | 日志 `customer close: informed=… after … ms` | 控制端远端窗口消失（点击后） |
|---|---|---|---|---|---|---|
| arm64 1 | +113 ms | 无 | +1728 ms | 這次協助已結束（客戶按了「斷開」，或連線逾時） | true, 1854 ms | +2.37 s |
| 2 | +431 ms | 无 | +693 ms | 同上 | true, 916 ms | +1.44 s |
| 3 | +1108 ms | 无 | +1103 ms | 同上 | true, 1244 ms | +1.82 s |
| 4 | +872 ms | 无 | +1011 ms | 同上 | true, 1059 ms | +1.58 s |
| 5 | +753 ms | 无 | +1022 ms | 同上 | true, 1151 ms | +1.61 s |
| 6 | +77 ms | 无 | +912 ms | 同上 | true, 1155 ms | +1.61 s |
| 7 | +1230 ms | 无 | +985 ms | 同上 | true, 955 ms | +1.57 s |
| 8 | +915 ms | 无 | +1056 ms | 同上 | true, 987 ms | +1.62 s |
| 9 | +1242 ms | 无 | +950 ms | 同上 | true, 1050 ms | +1.56 s |
| 10 | +845 ms | 无 | +377 ms | 同上 | true, 482 ms | +1.00 s |
| x64 1 | +618 ms | 无 | +282 ms | 同上 | true, 427 ms | +1.03 s |
| 2 | +72 ms | 无 | +888 ms | 同上 | true, 1109 ms | +1.88 s |
| 3 | +470 ms | 无 | +754 ms | 同上 | true, 876 ms | +1.49 s |
| 4 | +304 ms | 无 | +799 ms | 同上 | true, 891 ms | +1.52 s |

- **O-1**：14 次**没有一次**出现 遠端連線中 或 準備中，被控端 UI 都是 已連線 → 已就緒。“已就緒”样本时间 +72～+1242 ms，分布像 1 s 一档（被控端 UI 自己每秒取一次状态，员工斷開也是同一量级），不是回到已就緒要等连线断开（连线 ~1–1.8 s 后才真正断）。对照：首轮 12 次里 3 次闪、旧版 5907893 在本会话再测 4 次里 2 次闪（2.07→5.18 s 持续 3.1 s；0.14→0.95 s）。
- **O-2**：控制端分页 未連線 **+377～+1728 ms（中位约 1.0 s）**，14/14 文案都是预期的“這次協助已結束（客戶按了「斷開」，或連線逾時）”，没有 5 s 等待。对照：旧版同会话 4/4 是 +5.15～5.34 s 且文案“連線中斷：…”。
- `informed=true` 14/14，耗时 427～1854 ms（都 <3 s 上限）；紧接着 `password applied live; connections closed: 1`（控制端被通知后自己先关了远端窗口，所以引擎只剩 1 个连线；首轮是 2）。
- 引擎 PID **全部不变**（arm64 4496、x64 5460），密码 **14/14 都变**；用新密码重连 **14/14 成功**（arm64 3.3～18.2 s、x64 4.5～5.1 s，见环境说明）；旧密码被拒：arm64（新版）一次，20.8 s 后“密碼錯誤，或客戶的程式已更換密碼（客戶按過「斷開」會產生新密碼）”。
- 控制端“远端画面实际停止”：控制端收到未連線后关闭自己的 RustDesk 远端/转发窗口，点击后 +1.0～2.4 s 窗口消失，`rustdesk` 进程 +1.3～2.9 s 退出（arm64 第 1 轮最慢 2.37 s，其余 1.0～1.8 s；x64 1.03～1.88 s）。

### 7.2 没有 API 会话、但 RustDesk 仍连着时按“斷開”（T7 状态，x64）

**通过。** 连线后强杀控制端（01:22:26.3Z）→ 心跳超时 `session heartbeat timeout` 01:22:43Z → 被控端 UI 遠端連線中 01:22:47.0Z → 客户按斷開：日志 `customer pressed disconnect`、`password rotated`、`password applied live; connections closed: 2` **同在 01:22:49Z**（没有 `customer close:` 行，没有 3 s 等待），`remote connections ended` 01:22:50Z，UI 已就緒 01:22:50.26Z（点击后约 1.8 s，含 CDP 点击工具本身约 1 s 的开销）；引擎 PID 5460 不变，密码已换。

### 7.3 管道静默重启（O-3）

**通过。** 用 NtSuspendProcess 挂起引擎：

| | 挂起时刻 | 首次 `control pipe timeout` | `control pipe silent for N s … restarting the engine` | UI 準備中 | UI 已就緒 |
|---|---|---|---|---|---|
| arm64 | 01:28:49.68Z | 01:28:52Z（+3 s） | 01:29:09Z，**N = 16**（挂起后 +19.3 s） | +22.0 s | +25.7 s（引擎重启后到注册约 4 s，网络慢） |
| x64 | 01:24:28.82Z | 01:24:32Z（+3 s） | 01:24:49Z，**N = 17**（+20.2 s） | +21.3 s | +23.7 s |

N（16/17 s）= 从最后一次成功应答起算的静默时间，符合“15 s 起、15–19 s”；首轮是挂起后 +31/+32 s 重启。新引擎 PID 变化、`registered=true`。

### 7.4 附带检查

- **H1**：复测期间的观察器（arm64 约 10 轮连线/斷開，x64 约 4 轮 + T7 状态 + 两次引擎重启）：`AfterSaleRD.exe` 归属的窗口 **0 个**，`--cm` **0 个**；进程只有 `--server`，加每次启动时瞬时的 `--check-hwcodec-config`。证据 `evidence/obsrd-retest-arm64-full.txt`、`obsrd-retest-x64-full.txt`。
- **员工斷開（T5）**：新版 arm64 共 14 次：每次都是 已連線 → 已就緒，**没有 遠端連線中/準備中、没有 --cm**；时间呈两档：约 0.1–0.2 s（+107/+115/+120/+123/+221 ms）或约 2–2.9 s（+1965～+2920 ms，9 次）。2–2.9 s 那档在旧版 5907893 同一会话也出现（+2065/+2498/+2489 ms），与 RTT 240 ms 的网络状态有关（首轮网络快时全是 +0.2～1.0 s），不是这次修正引入的。若想进一步确认，需要在网络快时重测员工斷開（我只在这个慢会话里测过新版）。
- **没测/不变**：O-4（防火墙提示中的 RustDesk 名称）没动，仍成立；其余 H1–H11 没重跑。

### 7.5 结论

O-1、O-2、O-3 在 6e44ef9 上都修复：客户斷開无闪烁、控制端 ~1 s 内显示预期文案、管道静默 15–19 s 重启。没有发现新的缺陷；唯一需要留意的是员工斷開在慢网络下回已就緒要 2–3 s（旧版同样，非回归）。

### 7.6 清理（复测后）

进程全部停止；控制端 3.3.0 arm64 已静默卸载；删除 `%APPDATA%\AfterSaleRD`、`%LOCALAPPDATA%\AfterSale\rustdesk`、`%APPDATA%\AfterSaleController`、下载包/备份/观察器输出；Windows 又为 `1.5.3-as2\AfterSaleRD.exe` 自动建的 2 条 `Query User` Block 规则已删（开测前就有的规则没动）；计划任务已注销。官方 RustDesk 三处目录（`%APPDATA%\RustDesk` 183、`%LOCALAPPDATA%\rustdesk` 107、`C:\ProgramData\RustDesk` 6）与开测前哈希逐一相同。VM 已关机。复测证据在 `…/scratchpad/evidence/`：`r2-arm64.out`、`r2-x64.out`（逐轮输出）、`ab-old.out`、`ab-old-cust.out`（旧版对照）、`obsrd-retest-*.txt`、`controlled-retest-last.log`。
