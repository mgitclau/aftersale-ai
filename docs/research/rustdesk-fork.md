# AfterSaleRD：改名版 RustDesk 1.5.3（被控端专用；3.3.0 起为无界面引擎）

> 2026-12-07。基线：`rustdesk/rustdesk` tag `1.5.3`（`95cca3f661f635b3cc85c04935fe8d96d8f432ef`）+ `rustdesk/hbb_common@fae47e024dd83cef6aaecde0aa7d11731df11649`。
> 配合阅读：[`rustdesk.md`](rustdesk.md)（官方 1.5.3 的集成调研，配置格式、窗口、命令行都适用，只是名字换成下表）。

## 0a. 3.3.0 起：无界面引擎（`1.5.3-as2`）
被控端改用同一个 fork 编出的**无界面引擎**：编译时不带 Flutter（cargo feature `aftersale-headless`），只有一个 `AfterSaleRD.exe`，不再需要便携外壳解压。被控端以 `AfterSaleRD.exe --server` 启动它，通过「控制管道」沟通。从启动到连线结束，客户电脑上不会出现任何 RustDesk 窗口（主窗口、连接提示窗口、解压时的转圈窗口都没有了）。

| 改动（fork 提交 `aftersale-1.5.3` 分支，带 `AfterSale fork` 注释） | 作用 |
|---|---|
| `Cargo.toml` 新 feature `aftersale-headless`；`build.rs` 对它也嵌入 `res/manifest.xml` + 图标 | 没有 Flutter runner 后，exe 自己要带 Windows 10 兼容声明和 Per-Monitor DPI（屏幕坐标、截图） |
| `src/aftersale.rs`（新）+ `src/core_main.rs` 一行钩子 | `--server` 进程里同时跑：①无界面的连接管理（实现 `InvokeUiCM`，服务 `_cm` 管道，所以上游不会再起 `--cm` 进程；文件传输等仍由 RustDesk 原有的 Rust 逻辑处理）；②控制管道 `\\.\pipe\AfterSaleRD\query_aftersale`（只有设了 `AFTERSALE_API_TOKEN` 才开） |
| `src/main.rs` | 非 Flutter 版本的界面入口：`--cm` 改跑无界面连接管理（后备），其他一律直接退出（不带 sciter.dll） |
| `src/ipc.rs` | `_aftersale` 管道套用 portable service 那套 ACL：只有当前 Windows 用户和 SYSTEM 能连 |
| `.github/workflows/aftersale-windows.yml` | 改成只编无界面引擎：`cargo build --release --features aftersale-headless,hwcodec[,vram] --bin rustdesk`，改名 `AfterSaleRD.exe`，并在云端跑冒烟测试（启动 `--server`、查 status、错误 token 被拒、disconnect_all） |

控制管道协议见 `../contract.md` §5a（源码 `src/aftersale.rs`，被控端解析在 `controlled/core/src/rdapi.rs`）。

无界面后的取舍：
- 客服那边发来的聊天、语音通话没人接（记日志后忽略）。
- 引擎以管理员身份运行时（被控端提权成功），有远程连接进来就自动启动 SYSTEM「portable service」（原来要客户在连接窗口按「提权」），客服可以操作 UAC 弹窗；没有管理员权限时不自动做，客服仍可在自己的 RustDesk 里请求提权（会在客户屏幕弹 UAC）。
- 客户按「斷開」或 24 小时换密码：通过管道改密码 + 断开所有连接，引擎不重启，ID 一直在线。
- `1.5.3-as1`（Flutter 版）的 Release 保留，3.2.4 仍引用它。

## 0. 一句话
被控端程序带的 RustDesk 换成我们自己编译的改名版 **AfterSaleRD**：配置目录、IPC 管道、窗口标题、解压目录、设备 ID 都和官方 RustDesk 分开。客户电脑上原有的 RustDesk（哪怕它的配置里写着 `stop-service = 'Y'`）不再影响我们，两个可以同时运行，各自用各自的 ID。

起因：真实客户电脑的 `%APPDATA%\RustDesk\config\RustDesk2.toml` 里留着他自己 RustDesk 的 `stop-service = 'Y'`；官方 exe 读的是同一个文件，所以我们嵌入的实例一直不注册。

## 1. 下载与源码

| 项目 | 值 |
|---|---|
| 源码仓库 | https://github.com/mgitclau/rustdesk （public fork，默认分支 `aftersale-1.5.3`） |
| hbb_common | https://github.com/mgitclau/hbb_common 分支 `aftersale-1.5.3`，提交 `4a038e37278ec6e1dd24d866a2e56fa6e8deee60` |
| Release tag | `1.5.3-as1` → 提交 `4cb68ce15b702e0b31e11a92400eba021d407b60`（子模块指针就是上面的 hbb_common 提交） |
| x64 | `https://github.com/mgitclau/rustdesk/releases/download/1.5.3-as1/AfterSaleRD-1.5.3-as1-x86_64.exe` |
| ARM64 | `https://github.com/mgitclau/rustdesk/releases/download/1.5.3-as1/AfterSaleRD-1.5.3-as1-aarch64.exe` |
| 校验 | `https://github.com/mgitclau/rustdesk/releases/download/1.5.3-as1/SHA256SUMS.txt` |

| 文件 | 字节 | SHA256 |
|---|---|---|
| `AfterSaleRD-1.5.3-as1-x86_64.exe` | 26,116,096 | `3fcfb8aaa5157eff3aeb54ce23fb81cce9896d67847219f884a1865de4f86b0c` |
| `AfterSaleRD-1.5.3-as1-aarch64.exe` | 24,108,032 | `16a8083ed7128c18080b3cc641f9d337ed4dee0d8e4969b7234d5894ac98d2a5` |

- 由 tag 推送触发的 Actions run 47736833681 编译并发布：https://github.com/mgitclau/rustdesk/actions/runs/47736833681 （正式 Release，不是 pre-release）。

- 两个 exe 都**没有代码签名**（官方的有 Purslane 签名）。
- 许可证 AGPL-3.0：tag 就是编译用的源码（CI 日志第一步打印了提交号和子模块提交）；仓库根目录 `AFTERSALE.md` 是修改说明（AGPL §5(a)）。

## 2. 改了什么（全部带 `AfterSale fork` 注释）

| 文件:行 | 改动 | 为什么 |
|---|---|---|
| hbb_common `src/config.rs:71-73` | `APP_NAME` 默认值 `"RustDesk"` → `"AfterSaleRD"` | 配置目录、文件名、日志、IPC 管道、窗口标题、进程名查找全由它派生（第 3 节） |
| hbb_common `src/config.rs:111-113`、`1208-1217` | `get_auto_id()`：MAC 后 4 字节先 XOR 常量 `0x15F3A7C9`，再 `& 0x1FFFFFFF`；结果 < 1 亿时 `\|= 0x10000000` | 官方 ID 也由 MAC 算出，不改的话同一台电脑上两个实例 ID 相同，在同一服务器上互抢。改后：每台机器仍固定；一定 9 位、非 0；数学上一定 ≠ 官方 ID（常量 & 掩码既不是 0 也不是 `0x10000000`） |
| rustdesk `src/privacy_mode/win_topmost_window.rs:33-36` | 隐私模式辅助进程 `RuntimeBroker_rustdesk.exe` → `RuntimeBroker_aftersalerd.exe` | 官方**每次启动服务**都执行 `taskkill /F /IM RuntimeBroker_rustdesk.exe`（`src/server.rs:737` → `src/platform/windows.rs:4163`），同名就会互相杀对方的隐私模式窗口 |
| rustdesk `libs/portable/src/main.rs:324-325, 368` | 便携外壳里同一个名字（复制 + taskkill）同步改 | 同上；外壳首次解压时也会 taskkill |
| rustdesk `.gitmodules` + `libs/hbb_common` 指针 | 子模块改指 `https://github.com/mgitclau/hbb_common` 的补丁提交 | tag 的源码 = 编译的源码 |
| rustdesk `.github/workflows/aftersale-windows.yml`（新） | 只编 Windows x64/arm64；打包前把 `rustdesk.exe` 改名为 `AfterSaleRD.exe`，再 `generate.py -e AfterSaleRD.exe` | 程序按 `<APP_NAME 小写>.exe` 找自己的进程（portable service、`--cm` 等）；外壳按内层 exe 名决定解压目录 `%LOCALAPPDATA%\aftersalerd` |
| rustdesk `.github/workflows/` | 删掉上游所有带自动触发的 workflow（ci、flutter-ci/nightly/tag、fdroid、playground、clear-cache、update-webpki-roots）；保留被调用的 `bridge.yml`、`third-party-RustDeskTempTopMostWindow.yml` 和参考用的 `flutter-build.yml` | fork 里不跑上游 CI |
| rustdesk `AFTERSALE.md`（新） | 修改说明 | AGPL §5(a) |

`librustdesk.dll` 保持原名（runner 按名字加载）。其他源码一行没动。

## 3. 名字对照（被控端程序按右列找）

| 项目 | 官方 | AfterSaleRD（实测） |
|---|---|---|
| 解压后主程序 | `%LOCALAPPDATA%\rustdesk\rustdesk.exe` | `%LOCALAPPDATA%\aftersalerd\AfterSaleRD.exe` |
| 配置目录 | `%APPDATA%\RustDesk\config` | `%APPDATA%\AfterSaleRD\config` |
| 主配置（id、key_pair、password、salt、key_confirmed、keys_confirmed） | `RustDesk.toml` | `AfterSaleRD.toml` |
| 选项 `[options]` | `RustDesk2.toml` | `AfterSaleRD2.toml` |
| 本地选项 | `RustDesk_local.toml` | `AfterSaleRD_local.toml`（另有 `AfterSaleRD_hwcodec.toml`） |
| 日志 | `%APPDATA%\RustDesk\log\rustdesk_r*.log` | `%APPDATA%\AfterSaleRD\log\AfterSaleRD_r*.log` |
| IPC 管道 | `\\.\pipe\RustDesk\query*` | `\\.\pipe\AfterSaleRD\query`、`…\query_portable_service`（实测）；`…\query_cm`（源码推得） |
| 主窗口 | 类 `FLUTTER_RUNNER_WIN32_WINDOW`，标题 `RustDesk` | 同类，标题 `AfterSaleRD` |
| 接受窗口（`--cm`） | `<对方ID> - RustDesk` | `<对方ID> - AfterSaleRD` |
| 命令行转发 FindWindow | 类 + `RustDesk` | 类 + `AfterSaleRD` |
| URI 前缀 | `rustdesk://` | `aftersalerd://`（只在进程间转发用，我们不注册协议） |
| 提权时的 portable service | `C:\ProgramData\RustDesk\portable_service_shmem` | `C:\ProgramData\AfterSaleRD\portable_service_shmem` |
| 托盘互斥量 | `Local\RustDesk_tray` | `Local\AfterSaleRD_tray` |
| 隐私模式辅助进程 | `RuntimeBroker_rustdesk.exe` | `RuntimeBroker_aftersalerd.exe` |
| 设备 ID | MAC 派生 | MAC 派生再 XOR 常量（同机必不同，见上） |

`keys_confirmed` 在文件里的实际写法是 `"129.225.174.172:21116" = true`（双引号键），解析时两种引号都要接受。

## 4. 检查过、没改的（不冲突，或影响可以忽略）
- **改了 APP_NAME 就被当成"定制客户端"**（`is_custom_client()` = 名字 ≠ "RustDesk"）。实际影响：不检查更新（我们本来就要关）；主界面左上多一行"由 RustDesk 提供支持"；设置页里一些选项的"默认值显示"不同（只影响界面，不影响行为）。没有别的行为差异。
- **隐私模式窗口类名** `RustDeskPrivacyWindowClass` / `RustDeskPrivacyWindow`：写死在预编译的 `WindowInjection.dll`（rustdesk-org/RustDeskTempTopMostWindow）里，改不了。只有两边**同时**开隐私模式才会互相看到对方的遮罩窗口。我们不用隐私模式。
- **剪贴板"自己人"标记** `dyn.com.rustdesk.owner`：两边同时有会话并且都开剪贴板同步时，可能互相跳过对方写入的剪贴板。我们设 `enable-clipboard = 'N'`，无关。
- `%TEMP%\rustdesk-*.exe/.msi`、`rustdesk_install_*.bat`（超过 1 小时）清理：两边都会清，都是升级残留，无害。
- 终端功能管道 `\\.\pipe\rustdesk_term_*_<uuid>`：每次 UUID 不同，不冲突。
- 安装相关（Windows 服务名、卸载注册表、开始菜单、虚拟显示器/打印机驱动、`C:\ProgramData\RustDesk\RustDeskCustomClientStaging`）：我们从不安装；而且 `is_installed()` 看的是 `C:\Program Files\AfterSaleRD\AfterSaleRD.exe`，客户装了官方 RustDesk 也不会让我们以为"已安装"。
- 窗口类名 `FLUTTER_RUNNER_WIN32_WINDOW`、`RustdeskMultiWindow` 两边相同，但查找都带标题，不会串。
- exe 的版本信息（`Runner.rc`）仍是 "RustDesk Remote Desktop"：任务管理器描述、防火墙弹框里显示这个名字（发布者未知，因为没签名）。

## 5. 构建
- Workflow：`.github/workflows/aftersale-windows.yml`，由上游 `flutter-build.yml` 的 `build-for-windows-flutter` 精简而来（同样的 Flutter：x64 3.24.5 + rustdesk 定制引擎、arm64 3.44.9；同样的 vcpkg 提交、LLVM、Rust 1.75、`--hwcodec`（x64 另加 `--vram`）、usbmmidd、打印机驱动、WindowInjection.dll）。去掉签名、MSI、其他平台。
- 触发：推 `*-as*` 形式的 tag → 编译并发布同名 Release（正式版）；或手动 `workflow_dispatch`，填 `release-tag` 就在所编提交上建该 tag 并发布（默认标为 pre-release），不填只编不发。发布前会检查 tag 指向的就是本次编译的提交。
- 产物：`AfterSaleRD-<tag>-x86_64.exe`、`AfterSaleRD-<tag>-aarch64.exe`、`SHA256SUMS.txt`。
- 耗时（首次、无缓存）：第一次（手动触发、冷缓存）run 47729274033 共 60 分钟：bridge 7 分钟，x64 42 分钟，arm64 52 分钟。第二次（推 tag、缓存已热）run 47736833681 共 34 分钟：x64 29 分钟，arm64 31.5 分钟。
- Release 资产下载很快，Actions artifact 下载很慢（见记忆 ci-artifact-download-workaround），所以只用 Release。

## 6. 以后升级到新版 RustDesk（例：1.5.4）
1. **hbb_common**：查新 tag 锁定的子模块提交 `git ls-tree <新tag> libs/hbb_common`；在 `mgitclau/hbb_common` 从这个提交开分支 `aftersale-1.5.4`，`git cherry-pick 4a038e3`（两处：APP_NAME、get_auto_id；冲突就照第 2 节手改），推上去。
2. **rustdesk**：`git fetch https://github.com/rustdesk/rustdesk refs/tags/1.5.4`，从新 tag 开分支 `aftersale-1.5.4`，`git cherry-pick 4cb68ce`；子模块指针改到第 1 步的提交（`git update-index --cacheinfo 160000,<sha>,libs/hbb_common`）。
3. 对照新版 `flutter-build.yml` 的 `build-for-windows-flutter` 更新 `aftersale-windows.yml` 里的版本号（`VERSION`、`FLUTTER_*`、`VCPKG_COMMIT_ID`、`LLVM_VERSION`、各 action 的 SHA、arm64 补丁脚本名）。再删掉新版里带自动触发的 workflow。
4. 重新查一遍有没有新的写死名字（应该只剩第 4 节那些）：
   ```
   grep -rn '"RustDesk\|"rustdesk\|RuntimeBroker_\|\\pipe\\\|CreateMutex\|Global\\\|Local\\' \
     src libs/portable libs/hbb_common/src flutter/windows/runner | grep -v 'src/lang/\|test'
   grep -rn 'is_custom_client()\|is_rustdesk()' src flutter/lib
   ```
5. 把仓库默认分支切到新分支（`gh api -X PATCH repos/mgitclau/rustdesk -f default_branch=aftersale-1.5.4`），推 tag `1.5.4-as1`，等 Actions 跑完（约 1 小时），Release 自动生成。
6. 在 VM 里按第 7 节复测，然后更新被控端里的下载地址和 SHA256。

## 7. VM 实测（Windows 11 ARM64，2026-12-07）
先用同一提交的测试包（`1.5.3-as1-test1`，已删除）做完整测试，再用正式包 `1.5.3-as1` 从干净状态复测关键项。VM 的 MAC 是 `5A:F5:91:C0:6B:E0`。

| # | 检查项 | 结果 | 证据 |
|---|---|---|---|
| 1 | 解压目录与 exe 名 | 通过 | 启动后 0.4 秒出现 `%LOCALAPPDATA%\aftersalerd\AfterSaleRD.exe`；同目录有 `RuntimeBroker_aftersalerd.exe`、`librustdesk.dll`；进程命令行 `…\aftersalerd\.\AfterSaleRD.exe` |
| 2 | 配置目录与文件名 | 通过 | `%APPDATA%\AfterSaleRD\config\` 下 `AfterSaleRD.toml`、`AfterSaleRD2.toml`、`AfterSaleRD_local.toml`、`AfterSaleRD_hwcodec.toml`；日志在 `%APPDATA%\AfterSaleRD\log\`。预写的三项选项被保留（程序补上了 `rendezvous_server`、`local-ip-addr` 等） |
| 3 | 注册 | 通过 | 只预写 `AfterSaleRD2.toml`，`key_confirmed = true` 且 `"129.225.174.172:21116" = true`：arm64 测试包 2.0 秒、正式包 1.75 秒；x64（仿真）2.7 / 2.2 秒 |
| 4 | `--get-id` | 通过 | `"%LOCALAPPDATA%\aftersalerd\AfterSaleRD.exe" --get-id` 输出 `338938921`，46 ms。从 SSH（会话 0）调用时日志有一条 WARN "Rejected unauthorized connection on ipc channel"，随后改读配置文件，结果正确（官方也是这样） |
| 5 | 窗口 | 通过 | 主窗口类 `FLUTTER_RUNNER_WIN32_WINDOW`、标题 `AfterSaleRD`；截图显示 ID 338 938 921、状态"就绪"、粉色提示里写的是 AfterSaleRD；接受窗口标题 `297823200 - AfterSaleRD` |
| 6 | ID 与官方不同 | 通过 | 官方 1.5.3（同一台 VM）`--get-id` = `297823200`；我们 = `338938921`，与公式预测一致（这台机器正好走了"补成 9 位"的分支） |
| 7 | 同时运行 | 通过 | 官方配置加 `stop-service = 'Y'` 后启动：官方界面显示"服务未运行"，我们仍"就绪"；两个进程都在，管道 `\\.\pipe\RustDesk\query` 和 `\\.\pipe\AfterSaleRD\query` 并存；先启动谁都一样（x64 是在官方已运行时启动的） |
| 8 | 官方客户端连我们的 ID | 通过 | 在我们的 `AfterSaleRD.toml` 写入永久密码后，官方执行 `rustdesk.exe --connect 338938921 --password …`：官方日志 "TCP Hole Punched 338938921"，两进程间直连 `10.0.2.15:49785↔49786`；我们日志 "Connection opened"，起了 `AfterSaleRD.exe --cm`；官方出现 `338938921@aftersale-vm - Remote Desktop - RustDesk` 窗口。约 30 秒后关闭。正式包复测同样通过 |
| 9 | 提权运行（RunLevel Highest） | 通过 | 自动起 SYSTEM 进程 `AfterSaleRD.exe --run-as-system --portable-service-shmem-name=_portable_service_<pid>_<随机>`；管道 `\\.\pipe\AfterSaleRD\query_portable_service`；共享内存在 `C:\ProgramData\AfterSaleRD\portable_service_shmem`；仍注册在线；官方客户端连进来正常（日志 "Got portable service ipc connection"）；官方进程不受影响 |
| 10 | x64 包（ARM 上仿真运行） | 通过 | 同上 1–7 项，ID 相同 |

顺带发现：
- **toml 写坏，整份配置会被重置。** 我第一次给官方加 `stop-service` 时引号丢了（`stop-service = Y`，不是合法 TOML）；官方启动后把整个 `RustDesk2.toml` 当空文件，重写成默认值（服务器变成 `rs-ny.rustdesk.com`）。我们的 `AfterSaleRD2.toml` 同理：被控端写配置时必须保证是合法 TOML（值用引号），写坏了不会报错，而是服务器设置全丢。
- 在 VM 里，显示器休眠时创建的 Flutter 窗口截图是一片白（官方和我们一样），最小化再还原就正常。环境问题，不是编译问题。
- 测试中 Windows 为 `aftersalerd.exe` 自动加了两条"Query User"阻止规则（专用网络）；连接照样成功（同机直连 / 中继）。防火墙弹框里显示的名字是 "RustDesk Remote Desktop"，发布者未知（没签名）。
- 永久密码可以直接在 `AfterSaleRD.toml` 写明文 `password = '…'`（1.5.3 按旧格式接受，不会自动加密）。只用于测试，产品里不要这样做。

清理：所有进程已结束；`%APPDATA%\AfterSaleRD`、`%LOCALAPPDATA%\aftersalerd`、`C:\ProgramData\AfterSaleRD` 已删；`aftersalerd.exe` 防火墙规则已删；`ASRD_*` 计划任务已删；测试目录 `C:\research\afterrd` 已删；VM 已关机。VM 里本来就有的官方 RustDesk 数据（`%APPDATA%\RustDesk`，别的测试留下的，ID 297823200）测试前整份备份、测试后还原，183 个文件哈希逐一相同；`%LOCALAPPDATA%\rustdesk`、`C:\ProgramData\RustDesk` 和两条 `rustdesk.exe` 防火墙规则保持原样。
