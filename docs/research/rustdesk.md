# RustDesk 1.5.3 集成调研（不改 RustDesk，只从外部驱动）

> **3.2.4 起被控端不再用官方 RustDesk**，改为嵌入改名版 **AfterSaleRD**（`mgitclau/rustdesk`，tag `1.5.3-as1`，细节见 `rustdesk-fork.md`）：
> 配置目录 `%APPDATA%\AfterSaleRD\config`（`AfterSaleRD.toml` / `AfterSaleRD2.toml` / `AfterSaleRD_local.toml`，格式同 `RustDesk*.toml`）、
> 解压到 `%LOCALAPPDATA%\aftersalerd\AfterSaleRD.exe`、IPC 管道 `\\.\pipe\AfterSaleRD\query`、主窗口标题 `AfterSaleRD`、设备 ID 与同机官方 RustDesk 不同。
> 所以客户电脑上原有的 RustDesk（进程、服务、`%APPDATA%\RustDesk`）我们一概不碰，两者可以同时运行；同一台 VM 里也变成"两个实例、两个 ID"，不再"连自己"。
> 下文写到被控端的路径、文件名、窗口标题时，请换成上面的 AfterSaleRD 对应项；选项键、密码格式、隧道行为不变。主控端仍用官方 RustDesk 1.5.3，本文对主控端照旧有效。
> 原因：3.2.3 实机上客户旧 RustDesk 留在共用 `RustDesk2.toml` 里的 `stop-service = 'Y'` 被我们继承，导致一直无法注册（`registered=false`）。

> 说明：原定输出路径（会话 65741a3c… 的 scratchpad）在调研中途被系统收回，本报告改存于当前会话 scratchpad：
> `/private/tmp/claude-501/-Users-m-Desktop-AfterSale/0157b358-f786-48eb-a751-92cd744f2151/scratchpad/research_rustdesk.md`

## 0. 基线与验证方式

- 源码：`rustdesk/rustdesk` tag `1.5.3` = commit `95cca3f661f635b3cc85c04935fe8d96d8f432ef`（发布于 2026-11-09）。
- 子模块 `libs/hbb_common` = `rustdesk/hbb_common@fae47e024dd83cef6aaecde0aa7d11731df11649`。下文 `hbb_common/…` 指它。
- 窗口插件 `rustdesk-org/rustdesk_desktop_multi_window@cddc2e64f8fefce4f80db87b20bcda2dd019bed6`（pubspec.lock 锁定）。
- 实机：Windows 11 ARM64 VM，用官方 `rustdesk-1.5.3-aarch64.exe`，以 **非提权**（Task Scheduler `RunLevel Limited`，交互会话 1）启动，用自写脚本截图、枚举窗口、模拟点击、探测 TCP。服务器用题目给的 129.225.174.172。
- 标记：**[实测]** = VM 里亲眼验证；**[源码]** = 只读源码得出；**UNVERIFIED** = 两者都没确认。

---

## 1. 结论速览（最重要的几条）

1. **端口转发一定要客户再点一次「接受」[实测]。** 每条映射（每个本地端口规则）第一次被使用时，都是一条独立的 RustDesk 连接，click 模式下一律弹窗；已经接受的远程桌面不会顺带放行。A、B 两条映射 = 远程桌面 1 次 + 隧道 2 次 = **3 次点击**。这条直接影响现有设计。
2. **最少能做到 2 次点击：** 让被控端程序的 HTTP 服务（端口 B）顺便反向代理 OpenCode（A），只开 **一条** 映射。一条映射接受一次之后，任意多个 TCP 连接（含并发）都走同一条复用隧道，不再弹窗 [实测]。
3. **主控端可以完全不用手动输入 [实测]：** 预写 `peers/<ID>.toml` 里的 `port_forwards`，再执行 `rustdesk.exe --port-forward <ID>`，窗口一打开就自动在 `127.0.0.1:<本地端口>` 监听；第一次有人连这个端口时才去连对方（这时客户看到弹窗）。窗口可以 `ShowWindow(SW_HIDE)` 藏起来，隧道照常工作。
4. **预写的 peer 配置必须带 `[info] platform = 'Windows'`**，否则 RustDesk 启动时会把这个文件当成垃圾删掉 [实测 + 源码]。
5. **被控端免安装、免管理员可行 [实测]：** 预写 `%APPDATA%\RustDesk\config\RustDesk2.toml` 即可（或把 exe 改名为 `rustdesk-host=…,key=…,.exe`，两种都实测成功）。约 2–5 秒完成注册。`rustdesk.exe --get-id` 约 250 ms 返回 ID。
6. **同一台 VM 里同时当主控端和被控端：可以，用"连自己的 ID"[实测]。** 远程桌面（镜中镜画面）、端口转发、接受弹窗都正常。想在同一个 Windows 用户下跑两个不同 ID 的实例，原版 RustDesk 做不到（配置目录、IPC 管道名、窗口查找都写死）。
7. 两个 exe 都是单文件便携自解压包，有 Authenticode 签名（PURSLANE），SHA256 与官方 `rustdesk-update.json` 一致（第 8 节）。

---

## 2. Q1 被控端：便携、免管理员的配置

### 2.1 配置与解压位置
| 内容 | 路径 | 依据 |
|---|---|---|
| 程序本体（自解压） | `%LOCALAPPDATA%\rustdesk\rustdesk.exe` + DLL + `data\`（例：`librustdesk.dll` 33 MB、`flutter_windows.dll` 19.5 MB） | `libs/portable/src/main.rs:31-39`（目录名 = 内层 exe 名 `rustdesk`），`setup()` 用 `dirs::data_local_dir()`；[实测] |
| 主配置 | `%APPDATA%\RustDesk\config\RustDesk.toml`（ID、密钥对、key_confirmed） | `hbb_common/src/config.rs:878-881, 919-940`（`ProjectDirs::from("", "", APP_NAME)`，APP_NAME 默认 "RustDesk"，`config.rs:71`）[实测] |
| 选项 | `%APPDATA%\RustDesk\config\RustDesk2.toml`，`[options]` 表 | `hbb_common/src/config.rs:239-265`（Config2）[实测] |
| 本地（主控端）选项 | `%APPDATA%\RustDesk\config\RustDesk_local.toml` | LocalConfig [实测] |
| 对端配置 | `%APPDATA%\RustDesk\config\peers\<ID>.toml` | `config.rs:1875-1892` |
| 日志 | `%APPDATA%\RustDesk\log\`（release 版主日志基本为空） | `config.rs` log_path [实测] |

- 目录取自 Windows Known Folder（`directories_next`），**不认环境变量**；也没有任何 `--config-dir` 之类的参数（已遍历源码里读取的全部环境变量，只有 `RUSTDESK_APPNAME` 与配置相关）。APP_NAME 只能被**带 RustDesk 官方签名的 custom client 配置**改掉（`src/common.rs:2607-2632`，`sign::verify`），原版做不到。
- 写 toml 时用 **UTF-8 无 BOM**（PowerShell 5.1 的 `Out-File -Encoding utf8` 会带 BOM，我用 `[IO.File]::WriteAllText(…, UTF8Encoding($false))`）。RustDesk 启动后会合并并保留我们预写的键 [实测]。

### 2.2 服务器设置的键（被控端、主控端相同）
`RustDesk2.toml`：
```toml
[options]
custom-rendezvous-server = '129.225.174.172'     # 端口默认 21116
relay-server = '129.225.174.172'                 # 可省；省略时用 hbbs 下发值或 "ID 服务器端口+1" = 21117
key = 'jB+0HRv2NXRRANpuc9Pg9LEfAKSgsoxqlirUiuIknwU='
```
- 解析顺序：exe 名里的 host > `custom-rendezvous-server` > … （`hbb_common/src/config.rs:1049-1073` get_rendezvous_server；`src/common.rs:797-801`）。key 同理：exe 名 > `key` 选项（`src/common.rs:2158-2163`）。relay：`relay-server` 选项 > hbbs 下发 > host 端口+1（`src/rendezvous_mediator.rs:1367-1375`）。
- [实测] 只写 toml（exe 用原名 `rustdesk-1.5.3-aarch64.exe`），删掉旧 RustDesk.toml 重新生成密钥：启动后 5.4 秒 `key_confirmed = true`、`[keys_confirmed] "129.225.174.172:21116" = true`；之后用 `--relay` 强制走中继建隧道成功（看到两条到 21117 的 TCP）。

### 2.3 exe 改名方式
- 解析代码：`src/custom_server.rs:44-100`。按逗号切分，`host=`、`key=`、`api=`、`relay=` 不分大小写；末尾加逗号可防止 Windows 加 "(1)" 破坏 key。
- 推荐文件名：`rustdesk-host=129.225.174.172,key=jB+0HRv2NXRRANpuc9Pg9LEfAKSgsoxqlirUiuIknwU=,.exe`
  - `+`、`=` 在 Windows 文件名里合法，**原样写，不需要任何编码**。key 里若有 `/` 就不能用这种方式（本 key 没有）。
- 便携外壳启动内层 exe 时，把外壳文件名放进环境变量 `RUSTDESK_APPNAME`（`libs/portable/src/main.rs:249`），内层用它解析（`src/platform/windows.rs:2174-2181`），所以便携运行也有效。[实测：只靠改名就注册成功。]
- **exe 名里的 `relay=` 运行时不生效**，只有 `--config`（需安装+管理员）才会用到（`src/core_main.rs:489-512`）；不影响，因为 relay 默认 = host:21117。
- 文件名不要以 `install.exe` 结尾（会进安装流程，`src/common.rs:1249-1251`），也不要含 `-qs-`/`-qs.exe`/`_qs.exe`（"快速支持"模式会尝试启动提权的 portable service，`src/core_main.rs:911-915`）。

### 2.4 "直接写 toml 再启动"是否可行
可行 [实测]。命令行设置（`--option`、`--config`、`--password`、`--set-id`）都要求"已安装 + 管理员"（`src/core_main.rs:425-528`），便携版只能靠写文件。

### 2.5 便携实例能否接受连接、有哪些限制
- 能 [实测]：非提权运行的 GUI 进程自己就是 server（`src/core_main.rs:205-220` → `src/server.rs:665-787`：找不到 IPC 就自己起 `start_server(true)`），注册、被连、截屏、隧道都正常。有连接时再拉起一个 `rustdesk.exe --cm` 进程显示接受窗口。
- 限制：
  - UAC 提示在安全桌面上，控制端看不到也点不了；无法操作提权窗口（UIPI）；不能在锁屏/登录界面工作。主界面会显示粉色提示"未安装版本受 UAC 限制…"[实测截图]。
  - 接受窗口里有「**接受并提权**」按钮，原版无法隐藏（隐藏它的 `hide-elevate-button-in-accept-window` 是 builtin 选项，只能由 custom client 设置）。客户若点它会触发 UAC；非管理员需要输入管理员密码。
  - **第一次有连接时，Windows 防火墙弹框**「是否允许 RustDesk 访问网络」[实测]。原因是被控端为直连开了本地监听。点「取消」会生成两条入站 Block 规则，但连接照样能用（走中继或主动出站）。跨公网时会不会弹：UNVERIFIED。
  - 客户关掉 RustDesk 主窗口 → 若没有别的 RustDesk 窗口，整个进程退出（`flutter/lib/common.dart:2869-2888`），服务也就停了。**对策：我们自己用 `ShowWindow(SW_HIDE)` 把主窗口藏起来**（不是走 Flutter 的关闭流程）。[实测：主窗口隐藏后仍能被连、接受窗口照常弹出、`--get-id` 正常。]
  - 客户电脑上若**已经装了 RustDesk 服务**，便携版会连到已安装服务的 IPC（SYSTEM 拥有的管道被视为可信，`src/ipc/windows.rs:112-167`），显示的是已安装实例的 ID/服务器；若已有用户态 RustDesk 窗口在运行，我们的启动只会把它调到前台（`flutter/windows/runner/main.cpp:97-129`）。[源码] 需要先检测 `rustdesk.exe` 进程和 RustDesk 服务。

---

## 3. Q2 选项键（哪一端设置）

分类来自 `libs/base/src/config/keys.rs:188-385`：`KEYS_SETTINGS` = RustDesk2.toml `[options]`（被控端/服务端语义）；`KEYS_LOCAL_SETTINGS` = RustDesk_local.toml（主控端本机 UI）；`KEYS_DISPLAY_SETTINGS` = 每个 peer 的默认显示设置；`KEYS_BUILDIN_SETTINGS` 只能由 custom client 设置，写 toml 无效。
布尔规则（`hbb_common/src/config.rs:2924-2936`）：`enable-*` 默认开，只有 `'N'` 才关；`allow-*` 默认关，只有 `'Y'` 才开。

| 需求 | 键 = 值 | 哪端 | 依据/状态 |
|---|---|---|---|
| 点击接受、不用密码 | `approve-mode = 'click'` | 被控 | `hbb_common/src/password_security.rs:77-86`；click 模式下根本不校验密码，直接弹窗（`src/server/connection.rs:3043-3060`）[实测：主界面一次性密码显示 "-"] |
| 验证方式 | `verification-method`：`use-temporary-password` / `use-permanent-password` / 空=两者 | 被控 | `password_security.rs:41-51`。click 模式下无关。可选加固：设 `use-permanent-password` 且不设永久密码，这样即使 approve-mode 被改回 both，也没有可用密码（`password_security.rs:72-75`）[源码] |
| 完全禁用密码登录 | `approve-mode = 'click'` 本身就是 | 被控 | 同上 |
| 文件传输 | `enable-file-transfer = 'Y'`（默认开） | 被控 | `connection.rs:2924-2935` |
| 剪贴板同步关 | `enable-clipboard = 'N'` | 被控 | [实测：接受窗口剪贴板图标变灰]。它也会关掉"剪贴板复制文件"，但文件传输窗口不受影响（`connection.rs:2368-2372`）。主控端也可以在 peer 里设 `disable_clipboard`。 |
| 不许控制端录屏 | `enable-record-session = 'N'` | 被控 | 权限 `recording`（`connection.rs:600, 2729`） |
| 被控端自动录屏关 | `allow-auto-record-incoming = 'N'`（默认就是关） | 被控 | keys.rs:63 |
| 主控端自动录屏关 | `allow-auto-record-outgoing = 'N'`（默认关）；`hide-recording-button='Y'` 可隐藏按钮 | 主控（local） | keys.rs:64-65 |
| **允许 TCP 隧道** | `enable-tunnel = 'Y'`（默认开） | 被控 | 登录时检查 `connection.rs:2967-2975`；复用隧道每开一个通道再检查一次（`connection.rs:2404-2412`） |
| **必须设** | `access-mode = 'custom'`（或留空） | 被控 | `'full'` 会把所有权限强制打开（包括剪贴板！），`'view'` 全部关闭（包括隧道）（`connection.rs:2696-2711`） |
| 其他建议 | `enable-terminal='N'`、`enable-camera='N'`、`enable-remote-restart='N'`、`enable-lan-discovery='N'` | 被控 | 收窄权限 |
| 隧道复用 | `enable-port-forward-mux`：默认开，**千万别设 `'N'`** | 主控（local） | `src/port_forward.rs:579-587`；设 N 会变成"每个 TCP 连接各自登录" |
| 独立窗口 | `enable-open-new-connections-in-tabs = 'N'` | 主控（local） | `flutter/lib/utils/multi_window_manager.dart:259-260` |
| 关窗不确认 | `enable-confirm-closing-tabs = 'N'` | 主控（local） | `flutter/lib/desktop/pages/remote_tab_page.dart:393-418` |
| 不检查更新 | `enable-check-update = 'N'` | 两端（local） | keys.rs:32 |

**会挡住或藏掉隧道的东西**：`enable-tunnel='N'`；`access-mode='view'`；Pro 服务器下发的 control_permissions（`connection.rs:2713-2745`，自建 OSS 服务器不涉及）；主控端 `enable-port-forward-mux='N'`（不是挡住，而是每个 TCP 连接都要点一次）；隧道目标必须与登录时声明的目标完全一致（`src/server/port_forward_mux.rs:124-136`）。

---

## 4. Q3 被控端程序怎么拿到自己的 ID

- **推荐：** `"%LOCALAPPDATA%\rustdesk\rustdesk.exe" --get-id`，把 stdout 读出来，取最后一行 [实测：约 250 ms 返回 `297823200`]。
  - 实现：`src/core_main.rs:464-466` → `src/ipc.rs:1974-1993`：先通过 IPC 问正在运行的实例；IPC 连不上（不同会话、exe 路径不同等，`src/ipc/windows.rs:112-134`）就退回读本地配置。所以 RustDesk 没在跑时也能拿到（会顺便生成 ID）。
  - 直接调用外壳 exe 也行，但 stdout 前面会多出一百多行 "skip …" 解压日志 [实测]。
- **读 RustDesk.toml：** ID 存在 `enc_id`，是加密的：`"00" + base64(0x01 + 24 字节 nonce + secretbox)`，密钥是本机 MachineGuid（`hbb_common/src/password_security.rs:117-131, 212-261`；`hbb_common/src/lib.rs:318+`）。能用 libsodium 解，但没必要。
- **注册完成的信号：** RustDesk.toml 里出现 `key_confirmed = true` 和 `[keys_confirmed] "129.225.174.172:21116" = true`（`src/rendezvous_mediator.rs:543-553`）。[实测：首次启动约 2 秒；换新密钥后 5.4 秒（含解压和启动）。] 主界面底部状态显示「就绪」。
- ID 怎么来的：取网卡 MAC 后 4 字节 `& 0x1FFFFFFF`（`hbb_common/src/config.rs:1185-1205`），同一台机器每次都一样。服务器若回复 UUID_MISMATCH（别的机器已占用这个 ID），会**改成随机 10 位 ID**（`config.rs:1415-1422`，`rendezvous_mediator.rs:1322-1335`）。所以每次都应读回 ID，不要自己算。
- 也可以预写明文 `id = '…'`（`config.rs:748-790` 接受没加密的 id），但同样可能被 UUID_MISMATCH 改掉，不推荐。

---

## 5. Q4（关键）click 模式下端口转发要不要第二次点击？

**要，而且是"每条映射一次"。**

### 5.1 源码依据
- 端口转发是独立连接：登录请求 `login_request::Union::PortForward`，服务端检查 `enable-tunnel`（`connection.rs:2967-2975`）。之后进入同一个审批分支：
  ```rust
  if (password::approve_mode() == ApproveMode::Click && !allow_logon_screen_password) || … {
      self.try_start_cm(lr.my_id, lr.my_name, false);   // 弹窗，等 Authorize
      …send_login_error(LOGIN_MSG_NO_PASSWORD_ACCESS)…
      return true;
  } else if self.is_recent_session(false) { … }          // 只有非 click 模式才会走到
  ```
  （`src/server/connection.rs:3043-3065`）。
- "最近会话复用" `is_recent_session`（`connection.rs:2667-2690`）只在**非 click 模式**、并且**客户端带着之前用过的临时密码**时才生效（session 里存的是 `random_password`，只在临时密码登录时写入，`connection.rs:2621-2633`）。click 模式根本不会走到这一步。
- 没有任何"同一 peer 已接受就自动放行"的逻辑。`allow-logon-screen-password` 是 builtin 选项（custom client 专用），而且只在锁屏时有效。
- 主控端 1.5.3 的复用隧道（`src/port_forward.rs:72-150, 360-410`；`src/port_forward_mux.rs:446-513`）：**每条映射一条 RustDesk 连接**，在这条映射**第一次**有本地 TCP 连入时才建立（打开窗口时并不连对方）；建立之后，后续 TCP 连接都作为通道复用，不再登录。对方不支持复用、或设了 `enable-port-forward-mux='N'` → 退回旧模式：**每个本地 TCP 连接各自登录一次**（click 模式下就是每个连接点一次）。
- 等待接受最长 180 秒（`LOGIN_GRACE`，`connection.rs:85-89`）；隧道断了（网络抖动、窗口关闭、重启）之后，下一个本地连接会新建连接 → **再弹一次**（`port_forward_mux.rs:469-475, 748-750`）。

### 5.2 实测（VM 截图）
1. 远程桌面连自己 → 弹窗「M (297823200) 请求访问你的设备」（有 接受并提权 / 接受 / 取消）→ 点接受，远程画面出现。
2. 远程会话还开着，再 `--port-forward`：窗口打开后**不弹窗**；一旦有程序连 `127.0.0.1:12222` → 接受窗口多出第二个标签「**Port Forward: 127.0.0.1:22 请求访问你的设备…**」，只有 接受/取消 两个按钮。点「取消」→ 本地 TCP 连接被关（读到 EOF）。
3. 点「接受」后：SSH banner 通过隧道到达（`SSH-2.0-OpenSSH_for_Windows_9.5`）；之后连续 3 次 + 并发 5 次连接都在约 0.1–0.5 秒内直接成功，**不再弹窗**。
4. 两条映射（12222、12223，目标都是 127.0.0.1:22）：12222 接受后，第一次连 12223 → **又弹一次**；接受后才通。

### 5.3 客户会看到什么
- 远程桌面：接受窗口带权限图标面板和「接受并提权」。
- 隧道：同一个接受窗口里的新标签，显示 `Port Forward: <host>:<port>`，按钮只有 接受/取消。
- 每次点「接受」后，接受窗口会**最小化**（`flutter/lib/desktop/pages/server_page.dart:1108-1112`）。如果两个请求同时到达，接受第一个后窗口就最小化了，第二个还挂在里面，客户可能看不到 [源码推断，未实测同时到达的情况]。新请求到达时窗口会自己弹回来 [实测]。

### 5.4 免不掉第二次点击时，最省事的办法（按推荐顺序）
1. **（推荐）只开一条映射：** 被控端程序的 HTTP 服务（B）同时反向代理 OpenCode（A，例如 `/oc/*` → `127.0.0.1:A`，要支持 WebSocket/SSE）。总共 **2 次点击**（隧道 1 + 远程桌面 1）。
   - 顺序：**先隧道，后远程桌面**。主控端先连本地隧道端口，客户接受后我们的心跳 HTTP 会通，这件事我们自己看得到；然后再 `--connect`，第二个请求到来时接受窗口会自动弹回。这样避免两个请求同时挂着。给客户的话术："会先后弹出两次『接受』"。
2. approve-mode 改成 `both`：远程桌面仍然靠点击（不带密码 → 弹窗，`connection.rs:3066-3074`），隧道用密码自动通过。但需要把密码安全地交给主控端，违背"客户只报 ID"，除非另建一条带外通道（例如在 129.225.174.172 上加一个我们自己的小 API）。有安全取舍。
3. 被控端程序用 UI 自动化替客户点隧道请求的「接受」（先核对窗口文字是 `Port Forward: 127.0.0.1:B`）。Flutter 界面、DPI、语言一变就失效，不推荐。
4. 冒充接受窗口的 IPC 管道 `\\.\pipe\RustDesk\query_cm`（服务端连它时不做身份校验，`src/server/connection.rs:6420`，`src/ipc/auth.rs:33-35`）。但在 Windows 上接受窗口进程还负责文件传输的文件读写（`connection.rs:2415`，`src/ui_cm_interface.rs:939-990`），替换它会坏掉文件传输，而且极其脆弱。不推荐。
5. 不用 RustDesk 隧道：被控端程序主动连到服务器上我们自己的中继（frp/WebSocket）。这样只需远程桌面 1 次点击，代价是多一个服务端组件。
- 另外注意：**文件传输窗口**（`--file-transfer`）也是独立连接，每次打开再弹一次（`connection.rs:2924-2935`）。

---

## 6. Q5 主控端自动化

### 6.1 命令行（flutter 版）
- 解析：`src/core_main.rs:65-80, 760-833`；`flutter/lib/common.dart:2290-2390`。
- `rustdesk.exe --connect <ID>`、`--file-transfer <ID>`、`--port-forward <ID>`、`--rdp <ID>`、`--view-camera`、`--terminal`；可加参数：`--password <pw>`、`--relay`（强制中继）、`--request-approval`（不用已存密码，直接请求对方接受）。
- 如果已经有 RustDesk 主窗口（类名 `FLUTTER_RUNNER_WIN32_WINDOW`，标题 `RustDesk`），命令会转成 `rustdesk://port-forward/<ID>` 用 `WM_COPYDATA` 发给它（`src/platform/windows.rs:2821-2854`），然后命令进程自己退出。没有的话就启动 GUI，主窗口保持隐藏，只开会话窗口（`flutter/lib/main.dart:153-165`）。[实测：主窗口隐藏时 `--port-forward` 也能送达。]
- **`--port-forward` 不接受规则参数**（flutter 版只取 ID）。`--port-forward id 本地端口 主机 端口` 的写法只存在于旧 Sciter 版（`src/ui_session_interface.rs:2049-2066`）。

### 6.2 预定义规则（实测可用的格式）
`%APPDATA%\RustDesk\config\peers\<ID>.toml`（UTF-8 无 BOM）：
```toml
port_forwards = [[47001, '127.0.0.1', 47100]]

[options]
alias = 'AS-123456789'
hide-toolbar = 'Y'

[info]
username = ''
hostname = ''
platform = 'Windows'
```
- `port_forwards` 是 `Vec<(i32 本地端口, String 远端主机, i32 远端端口)>`（`hbb_common/src/config.rs:324-325`）。
- 打开窗口就自动启动全部规则（`src/ui_session_interface.rs:1999-2005`）[实测：窗口打开 8 秒内 `127.0.0.1:12222` 进入 LISTEN，没有任何人工操作；窗口里显示这条规则和"正在等待隧道连接…"]。
- **必须有 `[info] platform`：** RustDesk 加载最近会话列表时，会删掉 `info.platform` 为空的 peer 文件（`hbb_common/src/config.rs:2028-2034`）。[实测：没写 platform 的文件在 RustDesk 启动后被删，规则没生效；加上 `platform='Windows'` 后文件保留，两条规则都监听。]
- 在打开该 ID 的会话**之前**写好。会话结束时 RustDesk 会用内存里的副本覆盖这个文件。

### 6.3 监听地址与窗口隐藏
- 只绑 **127.0.0.1**（`src/port_forward.rs:84`）[实测]。用了 `SO_REUSEADDR`（`hbb_common/src/tcp.rs:100-116`）：端口被别的程序占用时可能也"绑定成功"，流量被分走。我们的程序要自己挑空闲端口。
- 窗口可以 `ShowWindow(SW_HIDE)`，隧道照常 [实测：隐藏 20 秒后新连接仍能拿到 SSH banner]。窗口出现后会有一瞬间可见，可用 `SetWinEventHook(EVENT_OBJECT_SHOW)` 尽快隐藏。
- 规则编号（端口）要按客户区分，因为 `port_forwards` 是按对端 ID 存的。

---

## 7. Q6 嵌入窗口相关

| 窗口 | 进程 | 类名 | 标题（实测） |
|---|---|---|---|
| 主窗口 | 主进程 | `FLUTTER_RUNNER_WIN32_WINDOW` | `RustDesk` |
| 接受窗口（被控端） | `rustdesk.exe --cm` | `FLUTTER_RUNNER_WIN32_WINDOW` | `<主控端ID>[@主机名] - RustDesk`，默认在右上角 300×490 |
| 远程桌面 | 主进程 | `RustdeskMultiWindow` | `<标签> - Remote Desktop - RustDesk` |
| 端口转发 | 主进程 | `RustdeskMultiWindow` | `<标签> - Port Forward - RustDesk` |
| 文件传输 | 主进程 | `RustdeskMultiWindow` | `<标签> - File Transfer - RustDesk` |

- 依据：`src/platform/windows.rs:121`、`flutter/windows/runner/win32_window.cpp:14`、多窗口插件 `windows/flutter_window.cc:101`（`RustdeskMultiWindow`）、`flutter/lib/common.dart:3063-3084, 3340-3355`。
- `<标签>` = peer 的 `alias`（没有就用 ID），拿到对方主机名后再加 `@主机名`（除非 alias 已包含主机名）。实测：`297823200 - Remote Desktop - RustDesk` → `297823200@aftersale-vm - Port Forward - RustDesk`；设了 alias 后是 `AS-297823200 - Port Forward - RustDesk`。**建议 alias 用唯一标记**（如 `AS-<ID>`），再结合类名和进程 PID 来找窗口。
- 多个连接：默认所有远程桌面放进同一个窗口的不同标签；`enable-open-new-connections-in-tabs='N'` 时每个远程桌面一个窗口。端口转发、文件传输**永远**是"每种类型一个窗口、按对端分标签"（`multi_window_manager.dart:259-260`）。
- 工具栏：peer `[options] hide-toolbar = 'Y'` 可以完全隐藏悬浮工具栏 [实测]（`remote_toolbar.dart:280-289, 694-696`）；`collapse_toolbar='Y'` 是收起。窗口顶部 28 逻辑像素的**标签栏去不掉**（只有全屏时隐藏，`flutter/lib/consts.dart:12`，`state_model.dart:79-82`）。嵌入时可以把子窗口 y 设成负的标签栏高度，或用 `SetWindowRgn` 裁掉（UNVERIFIED）。
- RustDesk 会恢复上次的窗口位置和大小（`common.dart:2026+`）。首次打开时，在 800×600 屏幕上是最大化状态 [实测]。我们的程序要在窗口出现后再定位。
- **关闭单个会话：** 没有命令行方式。对会话窗口 `PostMessage(WM_CLOSE)` 会关闭这个窗口里的**全部标签**并把窗口隐藏（窗口被复用，不会销毁）（`tabbar_widget.dart:441-518`）。
  - [实测] 对已被我们隐藏的端口转发窗口发 WM_CLOSE：监听立即消失，被控端接受窗口进程退出；但空窗口重新显示出来了，再发一次 WM_CLOSE 才隐藏。
  - 端口转发窗口关闭不会弹确认（`port_forward_tab_page.dart:107-110`）。远程桌面窗口有多个标签时会弹确认，设 `enable-confirm-closing-tabs='N'` 可去掉。
  - 想一次清干净：直接结束 RustDesk 进程。
- 进程退出规则：Flutter 认为"没有活动窗口"时整个进程退出（`common.dart:2869-2888`）。用 Win32 隐藏的窗口在 Flutter 看来仍是活动的，进程不会退出 [实测]。
- 跨进程挂到 Electron 窗口下（SetParent）还是浮在上面跟随：都是同一用户、同一完整性级别，技术上可行；焦点、DPI、输入方面的问题 UNVERIFIED。

---

## 8. Q7（高优先）同一台 Win11 VM 同时当主控端和被控端

### 8.1 能否连自己的 ID —— 能 [实测]
- 源码里找不到"不能连自己"的检查：客户端 `Client::_start`（`src/client.rs:419-560`）、flutter `connect()`（`common.dart:2602+`）、服务端登录（`connection.rs:2994` 只要求 `username == 自己的 ID`，连自己正好满足）都没有。服务器不知道请求方的 ID，也拦不了。
- 实测：一个 RustDesk 进程（ID 297823200）执行 `--connect 297823200` → 服务器发现两端公网 IP 相同，走局域网直连（`10.0.2.15:52561 ↔ 52560`）→ 弹出接受窗口 → 点接受 → 远程桌面显示"镜中镜"画面。工具栏被 `hide-toolbar` 隐藏。`--port-forward` + `--relay` 时两端都连到 `129.225.174.172:21117`，隧道正常。
- 副作用：
  1. 第一次连接会弹 Windows 防火墙对话框，点「取消」不影响使用。
  2. 镜中镜让 VM 的 CPU 跑到 100%（还会拖慢其他 agent），远程桌面测试要短，测完马上关；只测隧道时不要开远程桌面。
  3. 两种角色共用同一套配置和同一个进程。

### 8.2 各方案排名
| 排名 | 方案 | 结论 |
|---|---|---|
| 1 | **同一用户、一个 RustDesk、连自己的 ID** | ✅ [实测] 可完整测试：接受弹窗、远程画面、端口转发、隐藏窗口、WM_CLOSE |
| 2 | 同一用户，开直连 IP：`direct-server='Y'`，然后 `--connect 127.0.0.1`（端口 21118） | 源码可行（`client.rs:439-452`，`common.rs:3079-3081`），不经过 ID 服务器；UNVERIFIED |
| 3 | 同一用户跑两个不同 ID 的实例（复制 exe、改名） | ❌ 原版做不到：配置目录固定为 `%APPDATA%\RustDesk`（改不了 APP_NAME）；外壳总是解压到同一个 `%LOCALAPPDATA%\rustdesk`；IPC 管道名全机唯一 `\\.\pipe\RustDesk\query`（`config.rs:981-990`）；命令行转发靠 `FindWindowW(类名, "RustDesk")`，会送到第一个实例（`main.cpp:97`，`windows.rs:2821`）；ID 由 MAC 算出，两个实例一样 |
| 4 | 第二个 Windows 用户（runas 或 CreateProcessWithLogonW），同一桌面会话 | ❌ 很可能失败 [源码，未实测；为了不在共用 VM 上建账号而没做]：主管道已被第一个用户占用，管道权限只允许所有者和 SYSTEM 再创建实例（`src/ipc/windows.rs:45-70`），第二个用户报 "Local hosting unavailable"，不能当被控端（`server.rs:678-685`）；两个用户的 MAC 派生 ID 相同，会在服务器上互相抢 ID；同一桌面上的 `FindWindowW` 会把一方的 `--connect` 送进另一方的进程，结果又变成"连自己"。截屏和键鼠注入在同一桌面上理论可行，但前面的问题已经堵死了 |
| 5 | Mac 当主控端 + VM 当被控端 | 推荐的跨机测试，见 8.4 |

### 8.3 同一台 VM 的具体步骤（全部实测过）
1. 被控端配置：写 `%APPDATA%\RustDesk\config\RustDesk2.toml`（第 11.1 节的完整内容）。
2. 启动（必须在交互桌面里，不能在 SSH 的会话 0 里）：`rustdesk-1.5.3-aarch64.exe`（或改名版）。等 `RustDesk.toml` 出现 `key_confirmed = true`，然后 `"%LOCALAPPDATA%\rustdesk\rustdesk.exe" --get-id` 读出 ID。
   - 从 SSH 操作时，我是用计划任务把程序放进交互会话：`Register-ScheduledTask … -LogonType Interactive -RunLevel Limited` 后 `Start-Scheduled­Task`。脚本留在 VM 的 `C:\research\rustdesk\runi.ps1` 和 `ui.ps1`（截图、列窗口、点击、关闭/隐藏窗口）。
3. 主控端配置：写 `peers\<ID>.toml`（带 port_forwards、alias、hide-toolbar、`[info] platform`）；`RustDesk_local.toml` 设 `enable-open-new-connections-in-tabs='N'`、`enable-confirm-closing-tabs='N'`。
4. 隧道：`rustdesk.exe --port-forward <ID>`（可加 `--relay`）→ 用程序连 `127.0.0.1:<本地端口>` → 在接受窗口点「接受」→ 数据流通。
5. 远程画面：`rustdesk.exe --connect <ID>` → 点「接受」→ 出现镜中镜。测完 `WM_CLOSE` 或结束进程。
6. 结束清理：结束 `rustdesk.exe`；删除防火墙自动生成的 `TCP/UDP Query User{…}…rustdesk.exe` Block 规则。

### 8.4 Mac（RustDesk 1.5.3）当主控端
- [源码] macOS 版同样有远程桌面和端口转发页面（共用 flutter 代码）。配置在 `~/Library/Preferences/com.carriez.RustDesk/`（`config.rs` 的 `patch()` 会把 "Application Support" 换成 "Preferences"，ORG=`com.carriez`）：`RustDesk2.toml`（服务器和 key）、`peers/<ID>.toml`（规则同上）。
- 命令：`/Applications/RustDesk.app/Contents/MacOS/RustDesk --port-forward <ID>`，或 `open 'rustdesk://port-forward/<ID>'`（`core_main.rs:829-836`）。Mac 当控制端不需要"屏幕录制"权限。**全部 UNVERIFIED。**
- 注意：Mac 和 VM 出公网时 IP 相同，服务器会让它们走"局域网直连"，但 VM 地址 10.0.2.15 在 UTM NAT 后面，Mac 连不到。预计先失败再回落到中继（可能要等十几秒）。**Mac 测试时建议加 `--relay`**（UNVERIFIED）。

---

## 9. Q8 发布包、哈希、许可证

| 文件 | 大小（字节） | SHA256 | 签名 |
|---|---|---|---|
| `rustdesk-1.5.3-x86_64.exe` | 26,233,712 | `523ba0efbf62a21739961b62c7daaffb44d3da86139c546b364fd4e1333ed249` | 同一 CI 签名流程（未在 Windows 上校验） |
| `rustdesk-1.5.3-aarch64.exe` | 24,277,360 | `4152a661be3ddb0e4d241ba3f3a99051f22ce33d348e7a1ccfaca052c832410e` | Authenticode Valid，`CN=PURSLANE`（Purslane Tech Pte. Ltd.）[实测] |

- 两个哈希都与官方签名清单 `rustdesk-update.json`（signature_key_id `2026-ed25519-main`）一致。下载文件在 `…/0157b358…/scratchpad/dl/`。
- 结构：单文件便携自解压包（`libs/portable`，CI 在 `.github/workflows/flutter-build.yml:471-476` 打包）。
  - 运行时把 flutter 版完整目录解压到 `%LOCALAPPDATA%\rustdesk\`，靠 md5 跳过未变的文件，版本变了才清空重写（`meta.toml` 里的 timestamp）。
  - 还会把 `C:\Windows\System32\RuntimeBroker.exe` 复制成 `RuntimeBroker_rustdesk.exe`（隐私模式要用）。
  - 无参数首次运行时显示解压小窗。解压完以 `CREATE_NO_WINDOW` 启动内层 `rustdesk.exe`，**外壳不等待就退出**，所以 PID 要另外去找（按路径或窗口）。
  - 全程不需要管理员 [实测]。也可以第一次之后直接运行内层 exe [实测]。
- **AGPL-3.0**（仓库 `LICENCE`）。原样再分发二进制的义务（不是法律意见）：
  1. 附上许可证全文和版权声明（Flutter 等第三方许可在 `data\flutter_assets\NOTICES.Z`，usbmmidd 驱动另有 `License.txt`）。
  2. 提供对应源码：GPLv3 §6(d) 允许在下载处附上清楚的说明，指向 GitHub tag `1.5.3`（含 hbb_common 子模块那个 commit），并保证一直可以获取；也可以自己镜像一份。
  3. 没有修改 RustDesk，§13（网络交互条款）不触发。
  4. 我们的 Electron/Tauri 程序只通过命令行、配置文件、套接字和 Win32 窗口操作与它交互，属于"聚合"，一般不会被认定为衍生作品。
  5. 保留 RustDesk 原名和标识，不要暗示官方背书。

---

## 10. 风险清单
1. **点击次数**：至少 2 次（只开一条映射）；两条映射是 3 次；隧道断线重连还要再点；打开文件传输窗口也要再点。
2. **预写 peer 文件少了 `[info] platform` 会被删**（已有对策）。
3. **客户关掉 RustDesk 主窗口 → 服务停止**（对策：我们用 Win32 把它隐藏；被控端程序监控进程，退出就重启）。
4. **客户机上已有 RustDesk（服务或进程）** 会劫持我们的实例：显示别人的 ID 或服务器设置。启动前要检测。
5. 防火墙弹框（首次连接）；「接受并提权」按钮藏不掉；UAC 和提权窗口无法远程操作。
6. 本地端口用 `SO_REUSEADDR`，冲突不报错 → 要自己检查端口是否空闲。
7. 两个请求同时到达时，接受第一个后接受窗口会最小化，第二个可能被客户漏掉 → 先隧道后远程桌面。
8. 窗口标题会随 alias 和主机名变化 → 用唯一 alias + 类名 + PID 查找；远程窗口顶部标签栏去不掉。
9. 被控端还会连 `129.225.174.172:21114`（Pro 版 API 端口，自建 OSS 服务器没有）→ 一直 SynSent，无害 [实测]。
10. 嵌入方案（SetParent 或浮在上面跟随）、跨公网时防火墙会不会弹、Mac 当主控端：UNVERIFIED。

---

## 11. 推荐集成配方

### 11.1 被控端（Tauri 程序，非管理员）
1. 随程序带上官方 `rustdesk-1.5.3-<arch>.exe`，启动前用 SHA256 校验。
2. 检测已有 `rustdesk.exe` 进程或 `RustDesk` 服务。有的话提示客户先退出；有服务的话我们无法覆盖。
3. 写 `%APPDATA%\RustDesk\config\RustDesk2.toml`（UTF-8 无 BOM；已有文件时只合并 `[options]`）：
   ```toml
   [options]
   custom-rendezvous-server = '129.225.174.172'
   relay-server = '129.225.174.172'
   key = 'jB+0HRv2NXRRANpuc9Pg9LEfAKSgsoxqlirUiuIknwU='
   approve-mode = 'click'
   access-mode = 'custom'
   enable-keyboard = 'Y'
   enable-clipboard = 'N'
   enable-file-transfer = 'Y'
   enable-tunnel = 'Y'
   enable-record-session = 'N'
   allow-auto-record-incoming = 'N'
   enable-terminal = 'N'
   enable-camera = 'N'
   enable-remote-restart = 'N'
   ```
   `RustDesk_local.toml`：`[options] enable-check-update = 'N'`。
4. 启动 exe（可再改名成 `rustdesk-host=…,key=…,.exe` 双保险）。轮询 `RustDesk.toml` 直到 `key_confirmed = true`，再执行 `%LOCALAPPDATA%\rustdesk\rustdesk.exe --get-id`，读出 ID 显示给客户（三位一组）。
5. 找到主窗口（类 `FLUTTER_RUNNER_WIN32_WINDOW`，标题 `RustDesk`，属于 `%LOCALAPPDATA%\rustdesk\rustdesk.exe`），用 `ShowWindow(SW_HIDE)` 藏起来。接受窗口（`--cm` 进程）照样会弹出。
6. 程序退出或会话结束：结束所有 `%LOCALAPPDATA%\rustdesk\rustdesk.exe` 进程。可选：把 `--cm` 进程是否存在当作"有连接或请求挂着"的辅助信号。

### 11.2 主控端（Electron）
1. 主控端的 `RustDesk2.toml` 写同样的服务器和 key。`RustDesk_local.toml`：
   ```toml
   [options]
   enable-open-new-connections-in-tabs = 'N'
   enable-confirm-closing-tabs = 'N'
   enable-check-update = 'N'
   ```
   （`enable-port-forward-mux` 保持默认，不要写 N。）
2. 员工输入 ID 后，挑一个空闲本地端口 P，写 `peers\<ID>.toml`：`port_forwards = [[P, '127.0.0.1', B]]`，`[options] alias='AS-<ID>'`、`hide-toolbar='Y'`，`[info] platform='Windows'`。被控端 B 服务代理 OpenCode，所以只需一条映射。
3. 执行 `rustdesk.exe --port-forward <ID>`；等类名 `RustdeskMultiWindow`、标题以 `AS-<ID>` 开头且含 ` - Port Forward - ` 的窗口出现，立即隐藏。
4. 连 `127.0.0.1:P`（发心跳）→ 客户点第一次「接受」→ 心跳通了就说明隧道可用。
5. 执行 `rustdesk.exe --connect <ID> --request-approval` → 客户点第二次「接受」→ 找到标题含 ` - Remote Desktop - ` 的窗口，嵌进 Electron 右半边（处理 28 px 标签栏）；"放大"就把它恢复成独立窗口。
6. 结束：对远程窗口和端口转发窗口发 `WM_CLOSE`（之后对空窗口再隐藏一次），或直接结束 RustDesk 进程（会关掉全部会话）。
7. 心跳失败 = 隧道断了 → 提示员工"客户需要再点一次接受"，然后重新连 P 触发新请求。

---

## 12. VM 状态
所有 RustDesk 进程已结束；`RDResearch_*` 计划任务已删除；测试中生成的两条防火墙 Block 规则已删除；`%APPDATA%\RustDesk` 和 `%LOCALAPPDATA%\rustdesk` 已删除（测试前本来就没有）。`C:\research\rustdesk\` 里保留了 exe（原名和改名版）以及测试脚本 `runi.ps1`、`ui.ps1`、`tcpprobe.ps1`、`setup*.ps1`、`test*.ps1`，方便以后复用。Mac 端的 http.server（端口 8765）已停止。
