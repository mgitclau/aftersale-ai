# 3.4.0 测试报告

**结论（首轮 4d1e03d；修正版 247a530 的复测见 §7：B-1/B-2/O-3/O-4 均已修复，无新缺陷）**：防火墙自动解除、HWiNFO 传送/就绪/取消/各种错误、模型预设、模板迁移、压力测试脚本、3.3.1 兼容全部 PASS。**发现 1 个需要修的缺陷（High）**：员工按「斷開」时，客户电脑上的 HWiNFO 资料夹和授权档**不一定会被删**——被控端以管理员身份运行时 2/2 次没删，一般权限时 2/9 次没删；原因很可能是「员工一断开隧道，处理 `/session/close` 的请求被取消，后面的清理没跑到」（见 B-1）。另有 1 条 Low（进度条会倒退）、2 条 Info。没有 AI 参与的项目（金钥不能被 AI 读到、danger 规则弹窗）因为没有模型金钥未测，只做了静态检查。

测试日期：2026-12-10（VM 时钟 UTC+9，日志里的 Z 时间比 VM 本地时间早 9 小时）　测试者：QA 子代理　规则：只测试、不改产品代码、不提交 git、不建 tag/release、不动 VM 网络。

## 1. 构建与环境

| 项目 | 内容 |
|---|---|
| 源码 | `mgitclau/aftersale-ai` PR #1，分支 `dev-3.4.0`@4d1e03d；CI：控制端 run 48530901323、被控端 48530901191、stress-tools 48530901368，全部 success |
| 控制端 arm64 | artifact `controller-arm64`（zip 139,854,088 B）→ `AfterSaleController-3.4.0-arm64-setup.exe`（139,847,162 B）SHA256 `a69456f0…fa89229` 与 .sha256 **吻合**；静默安装 64.9 s；ProductVersion 3.4.0.0；main.log `start v3.4.0 win32/arm64`。**x64 控制端没测**（没下载） |
| 被控端 arm64 | artifact `AfterSaleAssistant-arm64`（zip 12,009,381 B）→ exe 17,024,000 B，SHA256 `5e396c68…db7f9f` **吻合**；日志 `AfterSaleAssistant 3.4.0 (aarch64) start`，窗口右下角 `v3.4.0` |
| 被控端 x64 | artifact `AfterSaleAssistant-x64`（zip 13,711,631 B）→ exe 19,755,008 B，SHA256 `004cf9d3…481180` **吻合**；日志 `3.4.0 (x86_64) start` / `arch=x64`（仿真） |
| 对照 | 3.3.1 被控端 arm64（release controlled-v3.3.1，16,744,448 B）SHA256 `8c3dbd00…871660b78` 与 .sha256 吻合 |
| 压力测试包 | 被控端自己从 `stress-v2` release 下载：`aftersale-stress-2-arm64.zip`（清单里 3,592,862 B），解到 `components\stress\2-arm64`；x64 版被控端在 ARM64 VM 上同样取 `2-arm64`（按本机原生架构） |
| HWiNFO | VM 里从 `https://www.sac.sk/download/utildiag/hwi_860.zip` 下载（20,469,541 B），SHA256 `0f7726ee…2996e83c` **吻合**；授权档只存在 VM（`C:\qa\v340\staff\`），报告、截图、日志里没有 |
| VM | UTM “AfterSale-Win11”，Win11 ARM64，800×600，4 核 6 GB；控制端和被控端同机，RustDesk 连自己的 ID 338938921（官方 RustDesk 当控制端，AfterSaleRD 当被控端） |
| 快照 | 开测前拍 `pre-test-3.4.0`（pre-stress-tools-v1/v2 已删）；结束时还原并关机 |
| 下载 | **Mac 上和 VM 里单线 curl 都只有 6～25 KB/s**（`-C -` 续传也一样）。改成：Mac 上取新签名 URL → VM 里 12 路并行 2 MB 区块（`curl -r`）→ 合并 → 校验 SHA256；140 MB 控制端约 5 分钟，被控端各几十秒；HWiNFO（sac.sk）20 MB 续传约 25 分钟 |
| 驱动方式 | 控制端 Electron CDP 9333（页内 JS + `window.as.invoke`，和按钮走同一条 IPC）；非提权被控端 WebView2 CDP 9444；**提权被控端没有 CDP**，用「提权计划任务里 SendInput 点击 + 整屏截图 + controlled.log」；GUI 程序用计划任务起在 m 的交互桌面；中途卡住传送用 `NtSuspendProcess` 挂起引擎（`suspd.ps1` 常驻进程，用触发文件控制） |
| 密钥检查 | `leak.ps1` 在 VM 里扫 `%LOCALAPPDATA%\AfterSale`、`%APPDATA%\AfterSaleController`（含 controlled.log、controller main.log、opencode.log、state.dat、oc 目录），搜授权档里的一段 14 字符（原文和 base64 各一段），只输出命中文件数。**最终：137 个文件，命中 0**。中途唯一的命中是控制端自己保存的授权档副本 `%APPDATA%\AfterSaleController\hwinfo\license.key`（预期，只在 VM 里） |
| 环境小提醒 | 这台 VM 到 DeepSeek / Kimi 国际站 / MiniMax 国际站的 Node `fetch` 会连不上（见 O-4），测「取得模型清单」时在 VM 的 hosts 里加了 3 条 IPv4 记录（快照还原后消失） |

## 2. 结果总表

| # | 项目 | 结果 | 数字 / 证据 |
|---|---|---|---|
| 1 | 防火墙自动解除（V3.3.2 验收 1–5） | **PASS** | 见下。验收 1：TCP+UDP 引擎入站封锁（Private+Public）+ `[x]` 特殊名字规则 = 5 条，另外 7 条别的程序规则；2：提权启动 → 日志 `firewall: deleted 5 inbound block rule(s) for the engine (failed 0) in 15397 ms`，`AfterSaleRD` 允许规则新增，权限检查 **已允許**（截图 `fw1-elev-check.png`）；3：再造封锁、`--no-elevate` 启动 → **已封鎖** + 以管理員身分重新啟動 按钮 + 「以管理員身分重新啟動後會自動解除。」，按下后接手的提权程序日志 `deleted 3 … in 10499 ms`，权限检查 **已允許**（`fw3-nonadmin-check.png`、`fw3-after-handover.png`）；4：前后 COM 规则清单 diff（`V3.4.0-test-evidence/fw-*.txt`）**只有引擎的规则变化**（引擎封锁删掉，`AfterSaleRD` 允许规则在），notepad 封锁、同显示名别的路径、路径多一个 `.old`、别的程序允许规则等 5 条别人的规则**一条没动**；5：见项目 7 |
| 1a | 防火墙：额外延迟 | **PASS（有 Info）** | 引擎晚多少启动：**没有封锁规则 2.1～4.1 s**（COM 扫一遍）；有规则时 **每条约 2.5～3 s**：2 条 8.6 s、3 条 10.5 s、5 条 15.4 s。对照 3.3.1：写配置 → 加规则只要约 1 s。用户看到的 `準備中` 因此长 10～16 s（提权交接一次 14 s 到 `registered=true`） |
| 1b | 防火墙：删不掉（组策略）→ 已封鎖 + 联络 IT | **NOT TESTED** | 这台 VM 造不出本机策略库以外的规则：`New-NetFirewallRule -PolicyStore localhost` 报「找不到网络路径」；把规则写进 `HKLM\…\Policies\…\WindowsFirewall\FirewallRules` 后 `gpupdate /force` 也没被 mpssvc 载入（COM 清单里没出现）。只有静态检查（`perm.rs` 有对应文案） |
| 2 | HWiNFO 传送（真隧道） | **PASS（有 O-2/O-3）** | 设置卡：选 `hwi_860.zip`（原生文件对话框用 SendKeys 输入路径）→ 显示 19.5 MB · 含 ARM64、x64，SHA256 与官方一致；选授权档 → 684 B；位置默认 `%LOCALAPPDATA%\AfterSale\tools\HWiNFO`，`斷開時刪除` 默认开。电脑状态条：未设定（zip/key 缺哪个提示不同）→ 未傳送 → 傳送中 n% + MB + 取消 → `核對 SHA256…` → 已就緒 / 需管理員權限。arm64 上传 19.5 MB：被控端日志 `zip received … in 534～1543 ms`，整个按下→就绪 1.3～2.6 s（本机回环，速度不代表真实网络）；进度 0 → 23 → 55 → 78 → 100(核對) 逐步走，**没有提早到 100%**，核對 SHA256 阶段单独显示。就绪（提权被控端）：条上文字 `已就緒 · AI 可以讀溫度、降頻和風扇 · v8.60-6120 · 13:48 傳送` + 路径 `…\tools\HWiNFO\HWiNFO_ARM64.exe`（版本 **8.60-6120**，exe **HWiNFO_ARM64.exe**；这一帧是 DOM 文字，没有截图，非管理员状态见 `hw-ready-nonadmin.png`）；x64 版被控端（仿真）同样装 `HWiNFO_ARM64.exe`（按原生架构）。文件夹：`HWiNFO_ARM64.exe`、`HWiNFO64_KEY.txt`（与员工的授权档 SHA256 相同）、`HWiNFO64.INI`（7 行，与规格逐行一致，无 `MinimalizeSensorsClose`）、`.aftersale-hwinfo`、`.ignore`（列出 key 档）。controlled.log / controller main.log / opencode.log / state.dat **没有授权档内容**（命中 0）。非管理员被控端 → 条上 **需管理員權限**（`hw-ready-nonadmin.png`）；管理员 → **已就緒**；离线 → `斷開時已刪除` / `留在客戶電腦`（`hw-offline-kept.png`）。`hw-strip-unset.png`、`hw-sending-stalled.png` 为其他状态 |
| 2a | 错误情形 | **PASS** | `C:\Windows\x` → 设置页拒绝「不能放在 Windows 或 Program Files 資料夾」；`\\srv\x` → 「不能用網路路徑…」；`%USERPROFILE%\Documents`（最后一层不含 hwinfo）→ 「最後一層資料夾的名稱要包含 HWiNFO…」（这三个都是控制端先拦；被控端的同样检查只靠 Rust 单元测试）；**连线中改位置**（`C:\HWiNFO`）→ 被控端 `400 bad_dest`，界面「客戶電腦拒絕這個位置：位置已變更，請重新連線後再傳送」，日志 `refused: the agent config says …`，原安装不受影响；**已存在、不是我们放的非空资料夹**（`precious.txt`）→ 「客戶電腦上已經有這個資料夾，而且裡面有不是我們放的檔案…」，`precious.txt` 还在；**HWiNFO 运行中重传**（提权的 HWiNFO 正在跑）→ `409 in_use`「客戶電腦上舊的 HWiNFO 還在執行或被佔用，無法更換…」以 toast 显示，状态保持 ready、`Status.tools.hwinfo.error` 有值；**传送中取消**（挂起引擎卡在 1%/0.3 MB 后按取消，`hw-sending-stalled.png`）→ 7.7 s 后按取消，8 ms 内 `send returned cancelled`，条回到 **未傳送 · 已取消上次傳送，客戶電腦上傳到一半的檔案已刪除**；被控端日志 `upload aborted after 522848 bytes`，`downloads\hwinfo-*.part` 0 个，没有 HWiNFO 目录 |
| 3a | 清理：员工斷開 | **FAIL（间歇）** | 见 B-1。一般权限 9 次里 2 次没清（前 2 次，第 1 次会话已开了约 20 分钟），其余 7 次约 4～5 s 内 key 和资料夹没了；**提权 2/2 次没清**（授权档、资料夹、运行中的 HWiNFO、驱动都留着，直到程序退出/下次启动才清）。失败时日志都是 `closing session … (Staff)` → `OpenCode exited` → `remote connections ended`，**缺 `agent stopped` 和后面的清理** |
| 3b | 清理：心跳超时（杀控制端） | **PASS** | 杀控制端 13:28:55.76，13:29:16 资料夹和 key 没了（20.5 s，其中 20 s 是超时）；日志 `session heartbeat timeout` → `HWiNFO cleanup … folder removed=true key removed=true` → `stress cleanup: exit 0 in 2489 ms` |
| 3c | 清理：客户斷開 | **PASS** | arm64：按下后 8.5 s key 没了（含等控制端的 3.2 s）；x64 仿真 22 s（`stress cleanup 9.8 s`）。日志 `customer close … informed=true` → `password rotated` → `HWiNFO cleanup` |
| 3d | 清理：关闭关（`斷開時刪除` 关） | **PASS** | 员工斷開后资料夹、key 还在，控制端离线条 **留在客戶電腦**（`hw-offline-kept.png`），下次连线 Status 为 ready（cleanup=false） |
| 3e | 清理：提权（驱动） | **PASS** | 提权 + HWiNFO 运行（驱动服务 `HWiNFO_201` RUNNING、`%TEMP%\HWiNFO_arm64_201.sys`）→ 程序退出：日志 `stopped 1 process(es) … drivers removed 1 left 0 (admin=true); folder removed=true key removed=true`，服务（1060 不存在）和 .sys 都没了；一般权限下的清理 `drivers removed 0 left 1 (admin=false)`，下次提权启动时 `stress cleanup … removed driver HWiNFO_201` |
| 3f | 清理：被控端被杀（压力测试跑到一半） | **PASS（模拟）** | 提权下跑 `stress-run.ps1` 150 s，45 s 时杀 `AfterSaleAssistant`：7zr/MemoryChecker/fio/HWiNFO 还在跑；重启被控端 → `stress cleanup: exit 0 in 14011 ms … killed stress-run pid 152, deleted …\AfterSaleStress, removed driver HWiNFO_201`，随后 `removing HWiNFO left from an earlier run … folder removed=true key removed=true`；进程、WorkRoot、驱动、key 全清。**说明**：我手动起的压力测试不在 agent 的 Job 里，所以「agent 被杀时 Job 带走测试工具」没验到 |
| 3g | 清理：断开后马上重连再跑压力测试 | **PASS** | x64 仿真下清理慢（HWiNFO 22 s）：客户斷開 → 控制端 7.7 s 内重连 → 马上跑 `stress-run`，日志 `HWiNFO cleanup … folder removed=true`（05:41:40）与 `session opened`（05:41:40）同时，随后 **`stress cleanup stopped after 513 ms: a new session started`**；新会话里的压力测试 `completed:true, cpu PASS`，没被杀。另：程序退出 → 清理 5～7 s 完成（一般权限 8 s，提权 5 s） |
| 4a | 压力工具下载 | **PASS** | `Status.tools.stress` 在 `session/open` 后：`downloading`（4 → 100%，每 5 s 约 +3%）→ `ready`，dir `…\components\stress\2-arm64`，version 2；3.6 MB 用了 166～171 s（这条 VM 网络本来就慢，同时还有别的下载）。Agent 不被阻塞（日志 `agent running` 比 `stress tools 2 ready` 早约 2.5 分钟） |
| 4b | AGENTS.md | **PASS** | 一般权限版 47 行、提权版 49 行（系统规则部分，≤ 60 行）；分节 基本 / Shell 命令 / 畫面 / 工作方法 / HWiNFO / 壓力測試，中文通顺；提到的路径都存在（`stress-run.ps1`、HWiNFO exe 在上传后存在、`oc\tmp` 在；`AfterSaleStress` 由脚本自己建）；一般权限版写明「不能启动 HWiNFO」，提权版给出 `Start-Process … -max_time` 例句。文件 `V3.4.0-test-evidence/AGENTS-*.md` |
| 4c | 按 AGENTS.md 原样跑压力命令（60 s） | **PASS** | 命令行从 AGENTS.md 里原样取出，只把 `-Seconds` 换成 60。**提权**（计划任务 Highest，HWiNFO 在场）：总耗时 115 s（负载 64 s + 启动 + HWiNFO 冷却约 30 s）；cpu/ram/ssd 全 PASS（ram 只验了部分：60 s 内第一轮没跑完，脚本自己写明；ssd 写 1901 MB、验证 1792 MB）；`sensors:true`，HWiNFO 46 个样本；`exitCode 0xC0000409`（HWiNFO ARM64 退出时崩，研究里已知）→ `driverCleanup: removed HWiNFO_201`；SMART 前后、WHEA delta 0；结束后 WorkRoot 里只剩 `progress.json`/`result.json`/`run-*`（fio 大文件已删）、没有残留进程/驱动/`.sys`。**一般权限**：70 s，三项 PASS，`sensors:false`，`sensorsNote: not elevated: HWiNFO needs administrator rights, so it was not started (no UAC prompt)`；**gpu**：`SKIPPED`，`no usable Vulkan GPU found (memtest_vulkan exit 64)`。（`V3.4.0-test-evidence/stress-run-*.txt`） |
| 4d | AI 被挡读金钥、danger 规则询问 | **NOT TESTED（需要模型金钥）** | 静态检查通过：每个 `opencode.json` 的 `policies` 里有 `tool.use deny shell:*HWiNFO64_KEY*`、`read:*HWiNFO64_KEY*`、`edit:*HWiNFO64_KEY*`、`external_directory:C:/Users/m/AppData/Local/AfterSale/tools/HWiNFO/*`；`permissions` 里有 `shell ask *stress-run.ps1*`；API 金钥不在文件里（只有 `env: OC_MODEL_API_KEY`） |
| 5a | 模型预设：界面 | **PASS** | 按钮 DeepSeek / Kimi / MiniMax / GLM / 自訂；地区：DeepSeek 只有「全球」，Kimi/MiniMax/GLM 为 國際站 / 中國大陸站（无「台湾用这个」字样）；facts 行（能看圖/只讀文字、上下文 1M、最大輸出 128K、格式、base URL）。`p5-model-box-kimi.png` |
| 5b | 取得模型清单（假金钥，真端点） | **PASS（有 O-4）** | DeepSeek、Kimi 国际站、Kimi 大陆站、MiniMax 国际站、MiniMax 大陆站 → **「廠商拒絕了這個金鑰。請確認金鑰正確，並且和地區相符（國際站和中國大陸站的金鑰不通用）。」**（2.0～3.7 s，大陆站 2.6 / 8.5 s）；GLM → 「GLM 沒有提供模型清單，使用內建的 4 個模型」。DeepSeek/Kimi 国际/MiniMax 国际**在这台 VM 上原样会逾时**（`無法取得模型清單：逾時（10 秒沒有回應）`，Node `fetch` 的 `UND_ERR_CONNECT_TIMEOUT`，而 curl 同一地址 3.6～4.8 s 回 401），在 VM 的 hosts 里写成只有 IPv4 后就正常——见 O-4 |
| 5c | 存档 → 被控端 opencode.json | **PASS** | 每次存档（有连线时会推送「已儲存，並送到 1 台已連線的電腦」，Agent 重启）后读新的 `opencode.json`：**Kimi** `limit {context 1048576, output 131072}` + provider `compatibility.reasoningField = reasoning_content`；**GLM** `limit {1000000, 131072}` + 同上；**DeepSeek** `limit {1048576, 393216}` + 同上（研究 §8.2 的 JSON 里 DeepSeek 也有；任务书只提 Kimi/GLM，见 O-5）；**MiniMax**（anthropic 格式）`limit {1000000, 262144}`，无 compatibility；**自訂** 填了上下文 123000 → `limit {context 123000}`（无 output、无 compatibility），不填 → 无 `limit`；自訂 anthropic 格式正确（`anthropic-compatible`）。key 加密保存（DPAPI，`keysEnc` 前缀 `djEw`），每家各存一把 |
| 5d | 3.3.1 → 3.4.0 迁移 | **PASS** | 首次启动前放好 3.3.1 形状的 `settings.json`（DeepSeek、`https://api.deepseek.com/v1`、`deepseek-v4-pro`、假 key `plain:` 编码）→ 变成 **provider=deepseek、region=global、model=deepseek-v4-pro**，`keysEnc.deepseek` 有值（界面 `已設定（fak…-331）`），旧档案备份为 `settings-3.3.1.json`（508 B，与原文件同大），staffName/规则保留 |
| 6 | 提示词模板 | **PASS** | 旧的 14 个模板（用 main 上的 3.3.1 `templates.js` 生成）→ 启动后 15 个，`t15 壓力測試`（分类 診斷，star=true），`migrations: 3.4.0-t15, 3.4.0-t10t11`；t10 改成「必須點畫面時，先截圖或讀取介面文字確認位置再點擊…」，t11 改成「請截取目前的螢幕畫面或讀取介面文字，說明…」；删除 t15 后连续两次重启控制端 → 仍是 t1–t14，没有回来。控制端 danger 清单里有 `x09 壓力測試（stress-run.ps1）`，规则 `*stress-run.ps1*` |
| 7a | 回归：连线/断开/退出（管理员与一般权限） | **PASS** | 连线 4.0～6.3 s（arm64）；一般权限与提权各数次；员工斷開、客户斷開（新密码重连成功；「旧密码被拒」这轮没测）、心跳超时；**退出**：一般权限（连线中关窗 → 「關閉程式」）8 s，`shutting down` → `agent stopped` → `stress cleanup` → `bye`，`AfterSaleAssistant`/`AfterSaleRD`/`opencode` 全消失；提权退出 5～7 s，引擎消失，**`AfterSaleRD` 允许规则被删**（最终 COM 清单里没有） |
| 7b | 回归：远端画面、密码刷新、权限检查 | **PASS** | 远端画面嵌入工作台（自连有镜中镜，`reg-remote-screen.png`）；`立即更新`：126 ms 换密码，倒数回到 24:00:00，用新密码连线成功，连线中按钮灰掉并写明原因；权限检查（一般权限 / 提权 / 交接后）见项目 1；非提权被控端启动并有人连入时 **Windows 防火墙询问仍弹出**（发布者「未知」、名称「RustDesk Remote Desktop」，`fw-windows-prompt-nonadmin.png`），按取消会建出 Private 的 TCP+UDP 封锁（3.3.0 的 O-4 仍在） |
| 7c | 3.4.0 控制端连 3.3.1 被控端 | **PASS** | 条显示 **`HWiNFO 不支援 · 被控端版本太舊：客戶的被控端程式要 3.4.0 以上才能接收 HWiNFO`**，没有任何传送按钮（`compat-331-unsupported.png`）；3.3.1 被控端收下新的 `AgentConfig`（日志 `agent config: format=Openai model=kimi-k3.1-pro vision=true danger=1575`），Agent 正常 `running` |
| 7d | x64 冒烟（被控端 x64，控制端 arm64） | **PASS** | 启动、连线、传送 HWiNFO（装的是 `HWiNFO_ARM64.exe`）、客户斷開清理（22 s）、压力包下载、重连后压力测试都正常；x64 **控制端**没测 |

### 防火墙清单对比（项目 1 验收 4）
`fw-pre1`（造规则后）→ `fw-post1`（提权启动后）：删掉 5 条（`aftersalerd.exe` Private TCP/UDP 各 1 + Public TCP/UDP 各 1 + `QA340 engine block [x]`），新增 `AfterSaleRD` 允许；其余 483 条一模一样。`fw-pre2`→`fw-post2`（一般权限启动 → 按重启按钮 → 提权接手）：删掉 3 条（Private+Public 的 TCP/UDP 各一，加 `[y]` 名字那条）。文件在 `/Users/m/Desktop/AfterSale/V3.4.0-test-evidence/fw-*.txt`。

## 3. 没测到的

- 防火墙「组策略封锁删不掉 → 已封鎖 + 联络 IT」分支（1b）；UAC「否」分支（VM 的 `ConsentPromptBehaviorAdmin=0`）。
- 需要真模型的项目：金钥不能被 AI 读到、danger 规则询问、AI 实际执行 `stress-run.ps1`、AGENTS.md 对模型行为的效果、「测试连线」。
- 「被控端被杀时 Job 带走压力测试」（我手动起的压力测试不在 agent 的 Job 里，只验了下次启动的清理）。
- `413 body_too_large`（>64 MB）、`422 hash_mismatch/bad_zip/no_exe_for_arch`、`400 bad_key`、`409 busy`（清理中上传 60 s）：没有构造对应的坏包；被控端对 `C:\Windows\x`、`\\srv\x`、没有 hwinfo 的资料夹名的**被控端侧**检查没直接测（控制端先拦了）。
- GPU 压力测试（VM 没有 Vulkan，得到 SKIPPED）；SMART/WHEA 的“有变化”分支；温度保护（VM 没有 CPU 温度感测器：`tempGuard active:false`）。
- x64 控制端安装包；24 h 自动换密码；防火墙 Domain/Public 以外情形；`Replaced` 路径（同一控制端崩溃后在 20 s 内重连）只看到「新会话开启时清理被停掉」这一条，没单独构造。

## 4. 缺陷与观察（按严重度）

### B-1（High，被控端）员工按「斷開」后，HWiNFO 资料夹和授权档不一定会被删

- **步骤**：被控端（提权）→ 控制端连线 → 传送 HWiNFO（`斷開時刪除` 开）→ 控制端点「斷開」（或关分页）→ 等 30 s。
- **预期**：几秒内 `HWiNFO cleanup of …: folder removed=true key removed=true`，资料夹和授权档没了（契约「Cleanup」：staff close 也要清）。
- **实际**：什么都没发生，`HWiNFO64_KEY.txt`、资料夹、（提权时）运行中的 HWiNFO 和驱动 `HWiNFO_201` 都还在；要等程序退出或下次启动才被清（我退出时 `stopped 1 process(es) … drivers removed 1`）。
- **复现率**：提权 **2/2**（05:14:36、05:35:28）；一般权限 2/9（04:13:34、04:18:20 失败；之后 4 次自定义配置、2 次 Kimi 配置、1 次连线满 70 s 后都成功）。控制端 `conn:disconnect` 约 100 ms 就返回（它发 `POST /session/close` 之后马上关隧道）。
- **日志线索**（`V3.4.0-test-evidence/controlled.log`）：
  - 失败：`closing session of … (Staff)` → `OpenCode exited code=Some(0)`（+2～3 s）→ `remote connections ended`（+3～4 s）→ **没有 `agent stopped`，也没有 `HWiNFO cleanup`/`stress cleanup`**。
  - 成功：`closing session … (Staff)` → `agent stopped`（+2 s）→ `HWiNFO cleanup …`（+3 s）→ `stress cleanup …`。
  - 客户斷開、心跳超时两条路径（会话关闭在 `app.rt.spawn` 里跑）每次都成功。
- **推测原因（没有读到证据，只是代码对照）**：`/session/close` 在 `api.rs` 里 `app.close_session(CloseReason::Staff).await` 是在 HTTP 请求的 future 里执行的。`agent.stop()` 要 2～3 s（提权更慢）；控制端在 +0.1 s 就关掉隧道，请求 future 被丢弃，`close_session` 在 `agent.stop` 中途就被取消，永远走不到后面的 `tools::on_session_end`。建议把 staff close 也放进 `app.rt.spawn`（像客户斷開、超时那样），或在 `agent.stop` 之前先把清理排上去。
- **影响**：授权档（HWiNFO 专业版授权）在员工已经断开后仍留在客户电脑，且提权时 HWiNFO 与内核驱动还在跑，直到客户关程序/重启程序；`Status.tools.hwinfo` 仍是 ready、`cleanup:true`，控制端也不会知道。

### B-2（Low，控制端）上传进度条会倒退
进度来源从控制端本地计数切到被控端回报的 `received/total` 时，百分比往回跳：`35% (7.0 MB) → 26% (5.2 MB · 客戶電腦已收到)`、`57% → 55%`、`32% → 27%`（arm64 提权、x64 各一次，6 次里 5 次出现）。本机回环下整个上传 1～2 s，所以只是闪一下，真实网络上会更明显。建议只在新值更大时才更新，或只显示被控端的值。

### O-3（Info，控制端）重传失败时条上没有文字
`409 in_use` 之类失败后，条停在「已就緒 / 需管理員權限」，错误只在 toast 里出现一次（`Status.tools.hwinfo.error` 有值但条不显示）；toast 消失后员工看不到「上次重传失败」。任务书写的是「stays ready with the error shown」——toast 有显示，条上没有。

### O-4（Info，环境/可能的现场问题）Node `fetch` 在双栈但 IPv6 不通的网络上会连不上
这台 VM（`ipconfig` 只有站点本地 IPv6 `fec0::`）里，DeepSeek / `api.moonshot.ai` / `api.minimax.io`（DNS 回 A+AAAA）用 Electron 的 Node `fetch` 全部 `UND_ERR_CONNECT_TIMEOUT`（11～12 s），`net.connect({host})` 也超时，但直接连 IP（3.173.21.63:443）0.3 s 成功，curl 同一网址 3.6～4.8 s 回 401；`.cn` 网址（只有 IPv4）正常。`dns.setDefaultResultOrder('ipv4first')` 没用。在 hosts 写死 IPv4 后 3 家都得到预期的 401 文案。属于测试环境，但客服电脑若 IPv6 路由坏掉可能同样「取得模型清單」逾時；3.3.1 的「测试连线」是同一个 fetch，不是新问题。

### O-5（Info）DeepSeek 预设也带 `reasoningField`
任务书写「Kimi/GLM 预设有 `compatibility.reasoningField`」；`providers.json` 里 DeepSeek 也有（和研究 §8.2 的 JSON 一致），所以 DeepSeek 的 `opencode.json` 也写了 `reasoning_content`。如果只想给 Kimi/GLM，要去掉 DeepSeek 那一行。

### O-6（Info）其他
- 设置卡里授权档那一行会显示授权档 SHA256 的前 12 位（`SHA256 2978bbce4b4d…`）。不是授权内容本身，但截图时要注意；我的截图已避开。
- `Status.tools.hwinfo` 在员工取消传送后是 `state:"error", error:"傳送中斷"`（控制端条显示的是「未傳送」，没问题）。
- 非提权被控端启动、有人连入时 Windows 防火墙询问仍出现（名称 RustDesk Remote Desktop、发布者未知），按取消会建封锁，提权启动后会被自动删——这正是 3.4.0 要解决的循环，行为符合预期。
- 压力测试 `-Seconds 60` 实际总耗时 70～115 s（提权时 HWiNFO 冷却约 30 s），AGENTS.md 里让 AI 用 `(秒数+300)×1000` 的超时足够。
- 提权被控端的 `開始檢查` 等界面没有 CDP，只能点击 + 截图；提权窗口要用提权的点击程序才点得动（非提权的 SendInput 点不进，UIPI）。

## 5. 关键日志（controlled.log，Z = VM 本地 − 9 h）

```
03:29:15Z 3.4.0 (aarch64) start, admin=true               # 提权启动，造了 5 条引擎入站封锁
03:29:31Z firewall: deleted 5 inbound block rule(s) for the engine (failed 0) in 15397 ms
03:29:32Z firewall rule added: true → starting RustDesk engine
03:29:37Z RustDesk engine pid 364 registered=true
03:31:22Z permission check detail: FW:1|0|1|0 … firewall=Ok       # 已允許
03:32:28Z start, args=["--no-elevate"] （造 3 条封锁后）  …  permission check detail: FW:1|0|1|1  # 已封鎖
03:34:39Z customer asked to restart as administrator
03:34:52Z firewall: deleted 3 inbound block rule(s) … in 10499 ms
03:35:25Z permission check detail: FW:1|0|1|0                     # 已允許
03:52:38Z HWiNFO upload to …\tools\HWiNFO (cleanup=true, Some(20469541) bytes)
03:52:39Z HWiNFO zip received: 20469541 bytes in 910 ms / HWiNFO 8.60-6120 installed
03:53:14Z stress tools 2 ready in …\components\stress\2-arm64
04:05:01Z HWiNFO upload to C:\HWiNFO refused: the agent config says C:\Users\m\…\tools\HWiNFO
04:11:27Z HWiNFO install failed: in_use …（HWiNFO 运行中）
04:13:34Z closing session … (Staff) / 04:13:36Z OpenCode exited / 04:13:37Z remote connections ended   # B-1：没有 agent stopped，没有清理
04:20:15Z removing HWiNFO left from an earlier run … 04:20:17Z folder removed=true key removed=true      # 下次启动才清
04:21:52Z closing session … (Customer) … 04:21:57Z HWiNFO cleanup … folder removed=true                  # 客户斷開 OK
04:27:48Z HWiNFO upload aborted after 522848 bytes                  # 取消传送
04:29:12Z session heartbeat timeout … 04:29:16Z HWiNFO cleanup … folder removed=true                    # 超时 OK
04:54:56Z stress cleanup: exit 0 in 14011 ms: killed stress-run pid 152, deleted …\AfterSaleStress, removed driver HWiNFO_201
05:17:15Z shutting down / 05:17:19Z HWiNFO cleanup … stopped 1 process(es) … drivers removed 1 left 0 (admin=true) / 05:17:22Z bye
05:35:28Z closing session … (Staff) / 05:35:31Z OpenCode exited / 05:35:32Z remote connections ended     # B-1（提权）
05:41:40Z session opened / 05:41:41Z stress cleanup stopped after 513 ms: a new session started
```

## 6. 清理

- VM：测试结束时还原快照 `pre-test-3.4.0` 并关机（`utmctl stop`）；快照 `pre-test-3.4.0` 保留，`pre-stress-tools-v1/v2` 已删。
- VM 里的临时改动（hosts 三行、`Set-ExecutionPolicy CurrentUser Bypass`、`QA340*` 防火墙规则、`C:\qa\v340`、授权档副本）随快照还原一起消失；授权档从未离开 VM，也不在 Mac 上的任何报告、截图、日志里。
- Mac 上的证据：截图 `/Users/m/Desktop/AfterSale/V3.4.0-test-screenshots/`（无授权档内容；截图里出现的只有假金钥 `fak…-331`/`sk-…7890` 的提示）；日志、防火墙清单、AGENTS.md、opencode.json、压力测试结果、重连时间线 `/Users/m/Desktop/AfterSale/V3.4.0-test-evidence/`；测试用脚本（驱动、挂起守护进程、leak.ps1 等）在本会话临时目录 `…/scratchpad/kit/`。

## 7. 複測（247a530）

测试日期：2026-12-11（VM 时钟 UTC+9，日志 Z = VM 本地 − 9 h）。对象：commit **247a530**（含 cb0dcb5 控制端修复），CI 控制端 run 48574882451、被控端 run 48574882425 均 success。方法同首轮：Mac 取新签名 URL → VM 里 12 路并行区块下载 → 校验 SHA256；开测前拍快照 `pre-retest-247a530`；授权档只在 VM。

| 项目 | 内容 |
|---|---|
| 控制端 arm64 | artifact `controller-arm64`（zip 139,856,315 B）→ `AfterSaleController-3.4.0-arm64-setup.exe`，SHA256 `c017ce49…92c711f` 与 .sha256 **吻合**；静默安装 66 s；ProductVersion 3.4.0.0 |
| 被控端 arm64 | artifact `AfterSaleAssistant-arm64`（zip 12,014,824 B）→ exe SHA256 `2921e874…e50559` **吻合**，`v3.4.0` |
| HWiNFO | VM 里重新从 sac.sk 下载，SHA256 `0f7726ee…2996e83c` 吻合；授权档重新放进 VM |
| 密钥检查 | 复测结束时 `leak.ps1` 扫 122 个文件（被控端日志、控制端日志、opencode、state、oc 目录），命中 0；唯一的命中是控制端自己存的授权档副本 `hwinfo\license.key`（预期） |
| 环境 | 快照还原后的干净 VM，**hosts 里没有任何 IPv4 变通**（项目 4 用） |

### 复测结果

| # | 项目 | 结果 | 数字 / 证据 |
|---|---|---|---|
| R1 | **B-1 员工斷開清理（一般权限 ×3）** | **PASS** | 3/3：日志顺序 `closing session (Staff)` → `agent stopped` → `HWiNFO cleanup … folder removed=true key removed=true` → `stress cleanup: exit 0`。斷開→key 和资料夹没了：8 s / 7 s / 4 s。HWiNFO 进程 0、驱动服务 0（1060）、`%TEMP%\HWiNFO*.sys` 0。其中第 1、2 次 `remote connections ended` 比 `agent stopped` 早（agent 停了 6 s、隧道 3 s 就断），首轮正是这种情形会失败，现在照样清掉 |
| R2 | **B-1 员工斷開清理（提权 ×3）** | **PASS** | 3/3：HWiNFO 在跑（提权，驱动 `HWiNFO_201` RUNNING）→ 斷開后日志 `agent stopped` → `HWiNFO cleanup … stopped 1 process(es), 0 still running; drivers removed 1 left 0 (admin=true); folder removed=true key removed=true` → `stress cleanup`；key/资料夹没了：从按斷開算 10.0 / 10.8 / 12.0 s（从被控端日志 `closing session` 算 6 / 7 / 8 s；控制端先花约 3.6 s 走完自己的斷開步骤）；HWiNFO 进程 0，驱动服务 1060（不存在），`.sys` 0。首轮同样步骤 2/2 失败 |
| R3 | 员工斷開时压力测试在跑 | **PASS** | 提权 + 压力测试跑到 40 s（7zr、MemoryChecker、fio、HWiNFO 都在）→ 斷開：`agent stopped` → `HWiNFO cleanup … stopped 1 … drivers removed 1` → `stress cleanup: exit 0 in 12432 ms: killed stress-run pid 1260, deleted …\AfterSaleStress`；11 s 后进程、WorkRoot、驱动、key 全没了（我手动起的测试不在 agent 的 Job 里，所以靠清理脚本杀的） |
| R4 | `/agent/stop`（界面同一条 IPC `conn:agent stop`）不挂在 stopping | **PASS** | 按停止后 API 3.8 s 返回，`Status.agent.state` 5.2 s 到 **stopped**（没有停在 stopping）；再 `start` → 4.9 s `starting` → 9.9 s `running`；日志 `OpenCode exited` → `agent stopped` |
| R5 | 同一控制端重连（会话被取代，Replaced），新会话的东西没被杀 | **没能直接验到；判定为测试手法造成，不是缺陷** | 真实路径是「控制端崩溃 → 20 s 内重启重连」，但这台 VM 上崩溃后重启的控制端要杀两次才能驱动，总共约 25 s，超过 20 s 心跳超时（变成普通超时）。改用「原控制端还连着时，用第二个客户端 `curl` 在同一隧道发同一 `controllerId` 的 `session/open`」：被控端日志 `session replaced by the same controller` → `closing session (Replaced)` → `agent stopped` → `stress cleanup`（9.2～9.3 s，旧会话的压力测试和 HWiNFO 被结束，符合预期），但 curl 得到 `Empty reply from server`（0.8～1.1 s），没有 `session opened`（3 次）。**原因（协调者核对日志）**：原控制端还活着，它在同一秒的心跳里发现自己的会话被取代（控制端 `main.log`：06:36:14 / 06:37:18 / 06:39:16 / 07:06:14 都是 `/info: session no longer active`），于是关掉隧道，curl 的请求跟着断。真实崩溃时旧控制端已不在，不会发生。新会话的压力测试不会被旧会话的清理杀到：清理开始前和执行中每 0.5 s 检查一次「已有新会话」就停止（`tools.rs` `run_stress_cleanup`），首轮 3g 已实测这条保护（`stopped after 513 ms: a new session started`）。 |
| R6 | **B-2 上传进度不倒退（6 次）** | **PASS（有 Info）** | 6 次上传各自每 30 ms 采样：倒退次数 **0/6**，没有任何一次提早到 100%；全部以被控端回报的「客戶電腦已收到」为唯一来源，从 0% 起步（如 `0% → 34% → 已就緒`）；另加 MutationObserver 逐帧记录 ×3 同样单调。把引擎挂起 4.7 s：条停在 **0%（0.0 / 19.5 MB · 客戶電腦已收到）** 不动，恢复后 31% → 已就緒（首轮会先跳到 100% 核對）。单次上传 0.7～1.5 s。**Info**：这个版本里 `核對 SHA256…` 这一帧**一次都没看到**（采样和 MutationObserver 都没有），条直接从 `傳送中 n%` 变成 `已就緒`；如果产品上想保留这个提示，现在在快速传送里一闪都没有 |
| R7 | **O-3 重传失败时条上有红字** | **PASS** | HWiNFO（提权）运行中按重传：条先 `接收中…` 约 1.5～4 s，之后停在 `HWiNFO 已就緒 · AI 可以讀溫度、降頻和風扇 · v8.60-6120 · 15:46 傳送` + 红字 **「重新傳送失敗，仍用之前的版本：客戶電腦上舊的 HWiNFO 還在執行或被佔用，無法更換。請等它結束後再傳一次」**，路径照常显示，9 s 后还在（截图 `o3-failed-resend.png`） |
| R8 | **O-4 不用 hosts 变通的模型清单 / 测试连线** | **PASS** | 取得模型清單 → 401 文案（「廠商拒絕了這個金鑰…」）：DeepSeek **1.4 s**、Kimi 国际站 **1.1 s**、MiniMax 国际站 **2.7 s**（首轮同样条件都是 10 s 逾时）；測試連線：DeepSeek 0.95 s「✕ 金鑰無效或沒有權限：Authentication Fails…」、Kimi 1.3 s「…Invalid Authentication」、MiniMax 1.3 s「…login fail: Please carry the API secret key…」 |
| R9 | 回归：连线 / 远端画面 | **PASS** | 连线 3.5～4.6 s；远端画面照常（非提权启动连入时 Windows 防火墙询问仍弹出，同首轮 O-6） |
| R10 | 回归：客户斷開 | **PASS** | 提权：斷開 → `agent stopped` → `customer close … informed=true after 4651 ms` → `password rotated` → `HWiNFO cleanup` → `stress cleanup`，key 约 6 s 没了；一般权限 5 s，`informed=true after 3284 ms` |
| R11 | 回归：心跳超时清理（提权） | **PASS** | 杀控制端 15:57:32.9 → `session heartbeat timeout`（19 s）→ `agent stopped` → `HWiNFO cleanup`（约 22 s 时资料夹没了）→ `stress cleanup` |
| R12 | 回归：退出（提权 / 一般） | **PASS** | 提权：`shutting down` → `bye` 2 s，`AfterSaleAssistant`/`AfterSaleRD`（含 SYSTEM 的）都没了，`AfterSaleRD` 允许规则删掉（清单里 0 条）；一般权限：< 1 s `shutting down → bye`，进程全无 |
| R13 | 回归：按 AGENTS.md 命令跑 60 s 压力测试（提权，HWiNFO 在场） | **PASS** | 总耗时 104 s；cpu/ram/ssd 全 PASS，`sensors:true`，HWiNFO 46 个样本，`completed:true`，无 `abortReason`；结束后无残留进程 |

### 复测小结
- B-1、B-2、O-3、O-4 已修复，没有新增缺陷。
- R5（Replaced）没能在 VM 里构造真实的「崩溃后 20 s 内重连」；第二客户端的空回应已由控制端日志确认是原控制端自己关隧道造成，不是缺陷。
- Info：`核對 SHA256…` 在快速传送里不再显示（R6）。
- 证据：`/Users/m/Desktop/AfterSale/V3.4.0-test-evidence/retest-*`（日志、提权 ×3 的时间线、6 次上传的进度序列、压力测试结果）；截图 `/Users/m/Desktop/AfterSale/V3.4.0-test-screenshots/o3-failed-resend.png`。
- VM：复测结束后（测试代理中途断网，由协调者收尾）还原到快照 `pre-retest-247a530` 并关机，VM 里不再有授权档；快照 `pre-retest-247a530`、`pre-test-3.4.0`、`pre-defender-off`、`clean-win11-ssh` 保留。
