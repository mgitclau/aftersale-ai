# 被控端烤机（压力测试）工具选型 + HWiNFO Pro 命令行调研

- 调研日期：2026-12-10。实测环境：Windows 11 ARM64 虚拟机（10.0.26300，中文系统，PowerShell 5.1，4 核 / 6 GB / QEMU NVMe 35 GB，**没有 GPU 加速**），UTM 名 `AfterSale-Win11`。
- 标记：**[实测]** = 在虚拟机里跑过；**[文档]** = 官方文档、发布页或包管理器清单；**[源码]** = 读过源码；**UNVERIFIED** = 没有验证。
- 虚拟机的 UAC 被改成“管理员不提示直接提权”（`ConsentPromptBehaviorAdmin=0`），和客户电脑默认值（5）不同。凡是和 UAC 有关的结论，都临时改回默认值单独测过，测完已恢复。
- hwinfo.com（论坛、许可证页、下载页）对非浏览器客户端一律返回 403 [实测]。所以 HWiNFO 参数表来自官方论坛帖在搜索引擎里的摘录，标为 [文档]，其中关键参数都在虚拟机里实测过。
- 测试 key 只复制进了虚拟机，没有出现在本文或任何仓库里。虚拟机最后已还原到测试前的快照。
- 配套脚本（原型，已在虚拟机实测）：`stress-run.ps1`（编排）、`stress-cleanup.ps1`（断线清理），和本文放在同一目录。

---

## 0. 关键结论（会影响方案的）

1. **各项目选定的工具**（细节见 §1）：
   - CPU：**7-Zip 基准** `7zr.exe b`。LZMA SDK 版本是公有领域，原生支持 x64 和 ARM64。它会对每一轮解压结果做 CRC 校验，所以能**检出计算错误** [实测运行]/[源码]。
   - 内存：**MemoryChecker 1.2.3**。CC0 授权，只有 x64 版。它用 MD5 校验每一块内存，能**检出位错误**；不需要管理员 [实测]。
   - GPU：**memtest_vulkan 0.5.0**。zlib 授权，只有 x64 版。能检出显存错误，同时产生负载。虚拟机里没有 Vulkan 设备，没法实测 [实测：exit 64]。
   - SSD：**fio 3.43**。GPL-2.0，带 `--verify=crc32c` 数据校验。人为翻转 1 个比特能被检出 [实测]。
   - SSD 健康：**smartctl 7.5**。GPL-2.0，用 `-j` 输出 JSON；NVMe 盘不需要管理员 [实测]。
2. **HWiNFO 只认文件名 `HWiNFO64_KEY.txt`，必须放在 exe 同目录**，ARM64 版也认这个名字 [实测]。改成 `HWiNFO_ARM64_KEY.txt` 或 `HWiNFO64.KEY` 都不识别 [实测]。没有 key 时，带任何参数启动都会弹框“Command-line parameters are supported in HWiNFO64 Pro only.” [实测]。
3. **能用的命令行** [实测]：
   ```
   Start-Process HWiNFO64.exe -ArgumentList '-l"<csv>" -poll_rate=2000 -log_format=1 -max_time=<秒>'
   ```
   同目录的 `HWiNFO64.INI` 写 `SensorsOnly=1, ShowWelcomeAndProgress=0, AutoUpdate=0, AutoUpdateBetaDisable=1, MinimalizeSensors=1, OpenSystemSummary=0, Lang=English`。效果：
   - 全程没有窗口，只剩托盘图标；
   - 不联网；
   - CSV 列名是英文；
   - 到 `-max_time` 后会自己停止记录并退出。
4. **绝对不能写 `MinimalizeSensorsClose=1`**：写了以后 `-max_time` 失效，HWiNFO 会一直记录下去 [实测]。
5. **HWiNFO 必须用 ShellExecute 启动（PowerShell 的 `Start-Process`）**。exe 清单是 `requireAdministrator` + `uiAccess="true"`，所以用 CreateProcess 启动（`& .\HWiNFO64.exe`、.NET `UseShellExecute=false`）**即使父进程已经是管理员也会报 740** [实测]。另外两点：
   - 父进程没有提权时，客户机会弹 UAC 同意框（安全桌面）[实测]；
   - 在 Session 0（服务、SSH）里根本起不来，报“requires an interactive window station” [实测]。
6. **没有提权的进程停不掉 HWiNFO**：`taskkill` 报“拒绝访问” [实测]。即使提了权，发 WM_CLOSE（不带 `/F` 的 `taskkill`）它也不退出（托盘模式）[实测]。所以要提前停止只有两条路：
   - 靠 `-max_time` 让它自己退出（推荐；这时 CSV 带完整页脚）；
   - 用管理员权限强杀。强杀后 CSV 里已写入的每一行仍然完整，但会留下驱动。
7. **HWiNFO 会加载内核驱动，异常退出后会残留**：
   - 加载时释放 `%TEMP%\HWiNFO_arm64_201.sys`，并建立内核驱动服务 `HWiNFO_201` [实测]；
   - 正常退出时会删掉；被强杀，或退出时崩溃（ARM64 8.60 在实测的二十多次运行里约 40%–50% 以 `0xC0000409` 或 `0xC0000374` 退出，但数据完整）时，驱动会**一直加载着** [实测]；
   - 清理需要管理员：`sc stop`、`sc delete`，再删 .sys [实测]。
8. **OpenCode 2.4.3 的 shell 工具**：
   - 前台默认 120 s 超时，**超时后命令不会被杀，而是转入后台**，结束时通知模型 [源码]；
   - 每条命令跑在 kill-on-close 的 Job 里：命令以退出码 0 结束时 Job 解除，子进程**继续存活**；非 0 退出或被停止时，整棵进程树（**包括被提权的 HWiNFO**）都会被杀 [源码 + 实测 Job 实验]；
   - 所以推荐做法是：**一条长时间运行的编排脚本**，用 `background:true`（或者干脆让它超时自动转后台），结束时一次性输出 JSON 汇总。
9. **断线时**：OpenCode 一关，Job 里的进程都会被杀 [源码 + 实测]，但编排脚本来不及清理。会留下：
   - fio 测试文件（实测 512 MB 原样留着）；
   - HWiNFO 驱动；
   - 客户机上的 key 文件。

   所以被控程序必须在断线或会话结束时跑一次清理 [实测 `stress-cleanup.ps1`]。
10. **许可证风险，需要 M 确认**：HWiNFO Pro 只有 Engineer（按人）或 Corporate（按电脑）许可证才允许商业使用，而且 key 不能共享 [文档]。“把 key 推到客户电脑上用”是否符合 M 手上的许可证类型，需要向 REALiX 确认（UNVERIFIED）。用完至少要删掉 key 文件。

---

## 1. 压力测试工具选型（Part 1）

### 1.1 推荐清单

| 项目 | 工具 / 版本 | 授权 | 检出错误？ | x64 / ARM64 | 是否需要管理员 | 实测情况 |
|---|---|---|---|---|---|---|
| CPU（含部分内存） | 7-Zip `7zr.exe b`（LZMA SDK 26.06） | 公有领域（LZMA SDK）；或用 `7za.exe`（LGPL-2.1+） | **是**：每轮解压都做 CRC 校验，出错打印 `Decoding ERROR`，退出码 2 [源码] | 两种都有原生版 | 否 | [实测] ARM64 版单轮约 13 s，4 线程，占内存 889 MB |
| 内存 | MemoryChecker 1.2.3 | CC0-1.0（公有领域声明，不在 OSI 列表里） | **是**：按块做 MD5 校验 | 只有 x64（ARM64 机器上走仿真） | 否 [实测] | [实测] 50% 内存约 3.2 GB，每轮约 2.7 s |
| GPU（负载 + 显存） | memtest_vulkan 0.5.0 | zlib | **是**：检出显存位错误 | 只有 x64 | 否 [文档] | 虚拟机没有 Vulkan 设备：exit 64 [实测] |
| SSD 数据 | fio 3.43 | GPL-2.0 | **是**：crc32c 校验 | 只有 x64（MSI 安装包，需要解出 exe） | 测文件时不需要 [实测] | [实测] 单比特翻转能检出；限速 100 MB/s 跑 75 s，写 7.4 GB、校验 7.4 GB，PASS |
| SSD 健康 | smartctl 7.5 | GPL-2.0 | 只看健康，不做测试 | 只有 x64 | NVMe 不需要 [实测]；SATA UNVERIFIED | [实测] `-j -x /dev/sda` 拿到温度、寿命、介质错误 |
| 监控 | HWiNFO 8.60 Pro | 商业授权（M 已购买） | 看温度、频率、降频、WHEA | 一个 zip 里同时有 x64 和 ARM64 | **需要**（manifest 强制） | 见 §2 |

> 授权上的取舍：
> - `7zr.exe` 和 MemoryChecker 都是“公有领域 / CC0”，比任何 OSI 许可证都宽松，商业再分发没有法律障碍。但严格来说它们**不是 OSI 许可证**，因为 OSI 没有批准 CC0（https://opensource.org/faq#cc-zero ）。
> - 如果公司规定必须是 OSI 许可证：CPU 改用 `7za.exe`（LGPL-2.1+，基准代码相同，UNVERIFIED 实跑）。内存目前没有现成的 OSI 二进制，只能自己编译 mozilla/memtest（MPL-2.0，Rust 库加示例程序）（UNVERIFIED）。

### 1.2 下载、固定版本和 SHA256（下载哈希都在虚拟机里重新算过并核对 [实测]）

| 文件 | URL | 大小（字节） | SHA256 |
|---|---|---|---|
| 7zr.exe（x86，只用来解 .7z 包） | https://github.com/ip7z/7zip/releases/download/26.06/7zr.exe | 600,064 | `e80db2dad715a6c5adabe292d31ed54e11f4e9b99ca349827b50573b175891bc` |
| lzma2606.7z（LZMA SDK） | https://github.com/ip7z/7zip/releases/download/26.06/lzma2606.7z | 1,784,871 | `1d9da340870b12712e9068be178a4436fbad785486b62aed6e2aa88ea1e3bb65` |
| ├ bin\x64\7zr.exe（PE 0x8664） | 包内 | 931,328 | `fe66e92b57b88a80585d50e194572b33edde4a4af8a0d33e83801f9fa37e8a4e` |
| └ bin\arm64\7zr.exe（PE 0xAA64） | 包内 | 863,744 | `876e5d1bedd5ba4f2745c9c590e24d9fa4865492b2ccc4a6fe1b363617a79c50` |
| 7z2606-extra.7z（7za.exe） | https://github.com/ip7z/7zip/releases/download/26.06/7z2606-extra.7z | 1,758,340 | `396c180f12d2247c24b0b1fcd482c6fc2a2700f61211ffede1061dd971f5e104` |
| ├ x64\7za.exe | 包内 | 1,328,640 | `dd3757f31c97e33776f2590317d4fb12f2da075db3dbb1e3f94d0f2a01d84ffa` |
| └ arm64\7za.exe | 包内 | 1,200,640 | `4c7ead0105afb7abb564b30753b483e8e9f4652b0ecdec8081e073f098552552` |
| MemoryChecker.2021-12-11.zip | https://github.com/lordmulder/MemoryChecker/releases/download/1.2.3/MemoryChecker.2021-12-11.zip | 123,369 | `4341ee1b1dec31d9b4c6e532ef0605fee9ba92d8e4a188aeb574d3913b7654f5` |
| └ MemoryChecker.exe（x64） | 包内 | 224,256 | `58a0ae7bbad8e9f01b5a367c4c1b6d03a6012db529b380e56eff2f5b24deb74d` |
| memtest_vulkan-v0.5.0.exe（x64） | https://github.com/GpuZelenograd/memtest_vulkan/releases/download/v0.5.0/memtest_vulkan-v0.5.0.exe | 598,528 | `09e67704210762ae8d8ad70fe6d71275eefbe815cc2c0658cd5afc8e231d0df6` |
| fio-3.43-x64.msi | https://github.com/axboe/fio/releases/download/fio-3.43/fio-3.43-x64.msi | 2,871,296 | `8299e6e6fbc024d3b74aa1ce62fb94ef6960b45629fbfa678b720834b6eb34aa` |
| └ fio.exe（解出来的） | 包内 | 6,825,043 | `4415b4b6cb154fe1de0a12fbb93bcd5fa71ca28fc044676f75e0b447dac4fc21` |
| smartmontools-7.5.win32-setup.exe（NSIS） | https://github.com/smartmontools/smartmontools/releases/download/RELEASE_7_5/smartmontools-7.5.win32-setup.exe | 1,508,408 | `896337fcc253220614cf8cdbd5cf2321c5aa326a37a04160a672a281e6104c70` |
| └ bin\smartctl.exe（x64） | 包内 | 1,165,312 | `b5db94e5082c042be44994b7a4fa8f7b5c8e713b2ab1c9a560d8f7a7995ea27d` |
| 7z2606-arm64.exe（完整版 7z，用来解 MSI/NSIS） | https://github.com/ip7z/7zip/releases/download/26.06/7z2606-arm64.exe | 1,589,681 | `036a00d478ef81f4b4b85fb37b0f934d558341f3f51aa7d36d2a26454740e625` |

**打包建议**：
- fio 和 smartctl 只有安装包（MSI / NSIS）。PowerShell 5.1 也解不开 `.7z`。
- 最省事的做法是我们**自己把 exe 解出来，按现在 Windows-MCP 的方式自托管一个 zip**（manifest 里固定 SHA256），并在发布页附上源码链接以满足 GPL。
- [实测] 完整版 `7z.exe x` 能解出 `fio.exe`（MSI）和 `smartctl.exe`（NSIS）。`fio.exe` 没有额外 DLL，能直接运行（`fio --version` 输出 `fio-3.43`）。
- `msiexec /a` 是否能在不提权的情况下解包：UNVERIFIED（没有测，因为自托管就用不到）。

### 1.3 各工具的命令行（10 分钟示例）和判定方法

**CPU：`7zr.exe b`**
- 命令：`7zr.exe b 100000 -mmt<逻辑核数>`。它没有“按时长运行”的参数，所以给一个很大的轮数，到时间由编排脚本 `Stop-Process` [实测]。
- 判定 [源码 Bench.cpp / Main.cpp，见子调研引用 https://github.com/ip7z/7zip ]：
  - 提前退出且退出码 2，或输出里有 `Decoding ERROR` → **FAIL**；
  - 到截止时间还在跑 → **PASS**。
- 注意：
  - 被杀时 stdout 还没刷新到文件，`cpu.out` 可能是空的 [实测]，所以判定只看“有没有提前退出”；
  - 它只覆盖字典大小的工作集（几百 MB），不是整机内存测试；
  - 退出码含义：0 正常，1 警告，2 致命错误，8 内存不足 [源码 ExitCode.h]。

**内存：MemoryChecker**
- 命令：`MemoryChecker.exe --batch --continuous <内存百分比>% <线程数>`。也可以不加 `--continuous`，改设环境变量 `MEMCHCK_PASSES=N`。
- 判定：
  - 退出码 0 = 无错误，1 = 有错误；
  - 出错时输出 `Error: N hash check(s) have failed. Memory corrupted`；
  - 无错时输出 `No errors have been detected during the test` [实测正常输出]/[文档 README]。
- 注意：
  - 默认测约 95% 物理内存 [实测 `--help`]，客户机上请用 **50%–60%**，否则可能大量换页甚至卡死；
  - [实测] 不提权时也能锁住 3.07 GB 工作集；
  - 只有 x64 版，ARM64 机器上走仿真。

**GPU：memtest_vulkan**（以下全部来自子调研读源码，虚拟机里无法验证）
- 命令：`memtest_vulkan.exe 1 [maxBytes]`。第一个参数是设备序号，给了它就进入非交互 worker 模式；日志追加写到**当前目录**的 `memtest_vulkan.log`。程序不会自己停（设计上能跑好几天），需要到时间后杀掉 [源码 https://github.com/GpuZelenograd/memtest_vulkan ]。
- 判定：
  - 输出出现 `Error found` 或 `ERRORS FOUND` → FAIL；
  - 出现 `Standard 5-minute test PASSed!` 且没有错误行 → PASS（至少要跑约 6 分钟）；
  - `ERROR_DEVICE_LOST` 或初始化失败 → 驱动问题，结论不确定。
- 自行退出时的退出码 = `0x40 | 位标志`：1 = 初始化成功，2 = 发现错误，4 = 中止 [源码 close.rs]。
- 依赖显卡驱动提供 Vulkan 1.1 ICD。
- 虚拟机实测：
  - 结果 `exit=64`，即 0x40 加上无任何位，意思是“没能初始化设备” [实测]；
  - 想用 lavapipe（CPU 上跑的软件 Vulkan，x64 版）验证流程，在 ARM64 仿真下崩溃，`0xC000001D` 非法指令 [实测]；
  - 另外 Vulkan loader 在**提权进程**里会忽略 `VK_ICD_FILENAMES` [实测 loader 日志]。
- 结论：**GPU 部分在真机上完全 UNVERIFIED**。
- 只要负载、不需要检错时：可以循环跑 vkpeak（MIT）。目前没有开源的 FurMark 同类工具 [文档 子调研]。

**SSD：fio**（工作目录用临时目录，文件名用相对路径；Windows 上绝对路径里的冒号要转义 [文档 HOWTO]）
```
fio.exe --name=ssd --filename=fio-burnin.dat --size=4096m --rw=randwrite --bs=128k --ioengine=windowsaio --thread --direct=1 --iodepth=16 --verify=crc32c --verify_backlog=1024 --serialize_overlap=1 --verify_fatal=1 --rate=200m --time_based --runtime=600 --output-format=json --output=fio.json
```
- [实测] `--time_based` 加 `--verify_backlog` 时，**边写边校验**；没有 backlog 的话，校验阶段永远轮不到。
- 判定：
  - 退出码非 0，或 stderr 出现 `crc32c: verify failed at file ... offset ...  Expected CRC / Received CRC` → **FAIL**；
  - [实测] 人为翻转 1 个比特后：退出码 1，stderr 是上面这句话，JSON 里的 `jobs[0].error` 为空。所以**以退出码和 stderr 为准**。
- **磨损**：
  - 虚拟机里不限速时 30 s 就写了 37 GB [实测]；真盘 10 分钟不限速可能写到 TB 级（推算）；
  - 所以一定要 `--rate` 限速：200 MB/s × 600 s ≈ 120 GB；常见 300–600 TBW 的盘，每次大约消耗万分之二到万分之四的寿命（推算）；
  - 文件大小取 `min(4 GB, (剩余空间−2 GB)/2)`。
- **清理**：结束后删掉 `fio-burnin.dat` 和 `*.verify.state` [实测：会留下 `local-ssd-0-verify.state`]。
- 可选：只读的全盘读扫描，`--readonly --rw=read --filename=\\.\PhysicalDrive0`，需要管理员（UNVERIFIED）。

**SSD 健康：smartctl**
- 命令：先 `smartctl -j --scan-open`，再 `smartctl -j -x /dev/sda`。设备名要用 scan 出来的那个，`/dev/nvme0` 在这台机器上不通 [实测]。
- 取这些字段：`smart_status.passed`、`temperature.current`、`nvme_smart_health_information_log.{percentage_used, media_errors, critical_warning, data_units_written}`。测试前后各取一次做对比 [实测]。
- 管理员：NVMe（stornvme）不提权也能读 [实测]；SATA 的直通命令可能需要管理员（UNVERIFIED）。
- 系统自带的 `Get-StorageReliabilityCounter` 不提权会报“无法从客户端中访问 CIM 资源” [实测]，所以不适合作为替代。

### 1.4 不能内置的闭源 / 免费工具（只说明排除原因）

| 工具 | 排除原因（许可证） | 开源替代 |
|---|---|---|
| Prime95 / mprime | GIMPS EULA，不是 OSI 许可证（https://www.mersenne.org/legal/ ） | 7-Zip 基准 |
| y-cruncher | 闭源；商业使用需要联系作者（https://www.numberworld.org/y-cruncher/license.html ） | 7-Zip 基准 |
| OCCT | 个人版“NOT FOR PROFESSIONAL OR COMMERCIAL USE”（https://www.ocbase.com/eula ） | 7-Zip + MemoryChecker + memtest_vulkan |
| FurMark 1/2 | 商业使用不免费，不允许再分发（https://geeks3d.com/g3dpp/ ） | memtest_vulkan（再加 vkpeak 循环） |
| TestMem5 | 仓库没有许可证，即保留所有权利（https://github.com/CoolCmd/TestMem5 ） | MemoryChecker |
| AIDA64 | Extreme 版只限家用（https://www.aida64.com/licensing ） | — |
| HeavyLoad | 专有免费软件，只允许非营利再分发（https://www.jam-software.com/company/freeware_license.shtml ） | 7-Zip、fio |
| Linpack Xtreme / IntelBurnTest | 闭源，包装了 Intel 专有的 MKL Linpack | 7-Zip（或自行编译 FIRESTARTER，GPL-3.0） |
| HCI MemTest / Karhu / MemTest64 | 只限非商业使用，或需付费的商业许可 | MemoryChecker |
| DiskSpd 官方预编译 zip | 源码是 MIT，但 zip 里附带微软 EULA，禁止转让、发布（https://github.com/microsoft/diskspd ） | fio；或用 MIT 源码自行编译 |
| Sysinternals CPUSTRES | 微软不提供再分发许可 | 7-Zip |

（这张表来自子调研的文档核查，没有逐条再访问。）

---

## 2. HWiNFO Pro 命令行（Part 2）

### 2.1 下载与版本
- 便携版 **同一个 zip 里同时有 x64、x86 和 ARM64**：`hwi_860.zip`，v8.60-6120 [实测]。
  - 官方镜像“SAC ftp (SK)”：`https://www.sac.sk/download/utildiag/hwi_860.zip`；
  - 大小 20,469,541 字节，SHA256 `0f7726ee30f6b040cc13aa9de5a19619545a00dd7515fc17ebea9f9f2996e83c` [实测]，和 Scoop 清单一致 [文档 https://github.com/ScoopInstaller/Extras/blob/master/bucket/hwinfo.json ]。

  | 文件 | 大小 | SHA256 | 平台 |
  |---|---|---|---|
  | HWiNFO64.exe | 11,552,232 | `670a7f202ec2086b34e46e9c11d8a00643a44e2f6cff314b13016828fc9efb3f` | x64 |
  | HWiNFO_ARM64.exe | 5,713,392 | `0d8ce8580ad5c1cac03a7be4f1b52d6f981fce206b5cc1aa1a1a2c4632460da7` | ARM64 |
  | HWiNFO32.exe | 3,468,776 | `90fcd54f4d596f7dce1a1064def32abfcc9ea4b5d67da2bf2a9cdeffacf15ae9` | x86 |

  三个 exe 都有 REALiX s.r.o. 的有效签名，并且是 UPX 加壳的 [实测]。
- 安装版 `hwi_860x.exe`（x64/ARM64 共用）的 SHA256 是 `A91126CF…E791F9`，发布于 2026-11-10 [文档 winget 清单]。
- 版本检查文件 `https://www.hwinfo.com/ver.txt` 当前返回：稳定版 8.60-6120，测试版 8.61-6135，以及 `dl.dappcdn.com` 上的更新包地址 [实测]。
- **www.hwinfo.com 对 curl 和抓取工具都返回 403**，`dl.dappcdn.com/hwinfo/hwi_860.zip` 是 404 [实测]。所以**不要让程序去 hwinfo.com 自动下载**。按产品计划由员工在控制端选好 exe 和 key 推送过去即可（见记忆 hwinfo-and-x64-focus）。

### 2.2 Pro key 的识别
- 文件名必须是 `HWiNFO64_KEY.txt`，放在 **exe 同目录**；x64 和 ARM64 版都认这个名字 [实测]。工作目录不是 exe 目录时也能识别 [实测]。Scoop 清单的做法相同（`*64_KEY.txt` 复制到 exe 目录）[文档]。
- 格式：原样使用购买时拿到的 key 文本，不需要改 [实测：测试 key 原样放入即生效]。
- 确认 Pro 生效的三种方法 [实测]：
  1. 窗口标题变成 `HWiNFO® ARM64 Pro v8.60-6120`；
  2. 文本报告第一行是 `HWiNFO ARM64 Pro Version 8.60-6120`；
  3. 带 `-l` 等参数启动不再弹“Command-line parameters are supported in HWiNFO64 Pro only.”（没有 key 时一定会弹，而且这个模态框会卡住进程，CSV 也不会生成）。

### 2.3 命令行参数
- 来源：官方帖 “FEATURE – Supported Command-line parameters in HWiNFO64 Pro”（https://www.hwinfo.com/forum/threads/supported-command-line-parameters-in-hwinfo64-pro.8549/ ）在搜索引擎里的摘录 [文档]。

| 参数 | 含义 | 实测结果 |
|---|---|---|
| `-l[文件]` | 打开传感器并开始记录；不写文件名时自动生成 `HWiNFO_LOG_<n>.CSV`；文件名紧跟 `-l`，中间没有空格 | [实测] `-l"C:\st\work dir\…\hwinfo.csv"`（带空格、用双引号）通过 Start-Process 传入可以正常工作；作者提醒经 `cmd` 转一手时，带空格的路径会出问题 |
| `-poll_rate=n` | 采样周期，单位毫秒 | [实测] 1000、2000 都准 |
| `-max_time=n` | n 秒后停止自动记录 | [实测] 到点后写页脚并**退出进程**（INI 里不能有 `MinimalizeSensorsClose=1`） |
| `-log_delay=n` | 延迟 n 秒再开始记录 | UNVERIFIED |
| `-log_format=n` | 1 = 单行表头，格式为“设备\|传感器 [单位]” | [实测] 见 §2.7 |
| `-r -c -x -h -m -j -y [文件]` | 生成报告：文本、CSV、XML、HTML、MHTML、JSON（8.47 起）、YAML | [实测] `-r` 约 1 s 生成 41 KB 报告后退出，**ANSI 编码**（中文系统下是 GBK）；`-j` 在 ARM64 8.60 上两次都生成 **0 字节**（x64 UNVERIFIED） |
| `-pm_proc_ex=a.exe\|b.exe` | PresentMon 排除指定进程 | UNVERIFIED |

- “仅传感器模式”和“隐藏界面”没有对应参数，要靠 INI。
- 也没有“停止 / 退出”参数（据摘录）；除了 `-max_time`，没有找到让它干净退出的办法 [实测]。

### 2.4 推荐的 `HWiNFO64.INI`（放在 exe 同目录；ARM64 版也读这个文件名 [实测]）
```ini
[Settings]
SensorsOnly=1
OpenSystemSummary=0
ShowWelcomeAndProgress=0
AutoUpdate=0
AutoUpdateBetaDisable=1
MinimalizeSensors=1
Lang=English
```
- 这几个键名来自论坛用户贴出的 INI 和 Scoop 清单 [文档]；作用逐个实测过：
  - `MinimalizeSensors=1`：启动后没有任何可见窗口，`MainWindowHandle=0`，只在托盘溢出区有图标 [实测截图]。**目前没找到连托盘图标都隐藏的选项（UNVERIFIED）**。
  - `AutoUpdate=0` 加 `AutoUpdateBetaDisable=1`：不写的话，首次运行会弹 “HWiNFO ARM64 Pro Update — 新版本 8.61-6135 Beta” 对话框，并且查询了 `www.hwinfo.com`（DNS 缓存可见）[实测]。写上以后，99 s 的整套测试里 DNS 缓存**没有**任何 hwinfo、dappcdn 或 sac.sk 的记录 [实测]。（只查了 DNS 缓存，没抓包；按 IP 直连的情况 UNVERIFIED。）
  - `Lang=English`：界面、CSV 列名、报告全都变成英文 [实测]。`Language=English`、`Language=1033`、`LanguageId=1033` 等写法都无效 [实测]。**一定要写这一项**，否则中文系统上的列名是中文，比如 `核心频率 (avg) [MHz]`，而且“Usage”和“Utility”两组都被翻成“使用率”，无法区分 [实测]。
  - **`MinimalizeSensorsClose=1` 会让 `-max_time` 失效**：进程一直跑，一直记录 [实测，复现 3 次]。
  - `MinimalizeMainWnd=1`：对 `-max_time` 没有影响。只要有 `SensorsOnly=1` 主窗口就不会显示，所以不需要这一项。
- 首次运行：预先写好 INI，就不会出现欢迎框、更新框或系统概要窗口 [实测]。HWiNFO 退出时会往 INI 里补几项（`Theme=1`、`SensorInterval`、字体），我们写的键保持不变 [实测]。

### 2.5 管理员权限与启动方式
- exe 清单：`requireAdministrator` 加 `uiAccess="true"` [实测]。
- 用 CreateProcess 启动（PowerShell 直接调用 exe、.NET `UseShellExecute=false`、计划任务直接运行 exe）一律报 **740 ERROR_ELEVATION_REQUIRED**，**父进程已经是管理员也一样** [实测]。**必须用 `Start-Process`**（ShellExecuteEx）。
- 父进程没提权、UAC 是默认设置（`ConsentPromptBehaviorAdmin=5`，`PromptOnSecureDesktop=1`）时 [实测]：
  - 会出现 `consent.exe` 同意框（安全桌面，截图是空白的）；
  - `Start-Process` 一直阻塞到用户点击；
  - 用户取消或同意框被关掉 → `Start-Process` 报错，HWiNFO 不启动。
  - 这时远程员工需要看到安全桌面，或者请客户点“是”。
  - 标准用户（非管理员账户）会要求输入管理员密码（UNVERIFIED）。
- 从 Session 0（SSH、服务）调用 `Start-Process` 会失败：“This operation requires an interactive window station” [实测]。HWiNFO 必须在用户的交互会话里启动。我们的 agent 运行在用户会话里，属于这种情况。
- 父进程不提权时，HWiNFO 跑起来以后**停不掉也杀不掉**（拒绝访问）[实测]。所以一定要带 `-max_time`，相当于“死人开关”。

### 2.6 会留下什么、怎么清理

| 痕迹 | 位置 | 何时留下 | 清理 |
|---|---|---|---|
| 内核驱动服务 | `HKLM\SYSTEM\CurrentControlSet\Services\HWiNFO_201`（ARM64 版；Type=1，Start=3） | 运行时；被强杀或退出时崩溃后**一直加载** [实测] | 管理员执行 `sc.exe stop HWiNFO_201`、`sc.exe delete HWiNFO_201` [实测] |
| 驱动文件 | `%TEMP%\HWiNFO_arm64_201.sys`（19,128 字节） | 同上 | 删除文件 [实测] |
| 设置 | exe 目录下的 `HWiNFO64.INI` | 每次退出时写入 | 随程序目录一起删 |
| 窗口位置 | `HKCU\Software\HWiNFO64` | 首次运行 | `Remove-Item -Recurse` [实测] |
| Pro key | exe 目录下的 `HWiNFO64_KEY.txt` | 我们放进去的 | **会话结束一定要删**（许可证原因） |

- `%APPDATA%`、`%LOCALAPPDATA%`、`%ProgramData%` 下都没有其他文件 [实测]。
- x64 版的驱动叫什么名字：UNVERIFIED，所以清理时按“`PathName` 里含 `\HWiNFO`”来匹配。
- 正常退出（`-max_time` 到点，退出码 0）时，驱动和 .sys 会被**自动删除** [实测]。
- **ARM64 8.60 退出时经常崩溃**：二十多次 `-max_time` 或报告运行里，约 40%–50% 以 `0xC0000409` 或 `0xC0000374` 退出 [实测]。CSV 和页脚照样完整，但驱动会留下。下一次 HWiNFO 正常退出时会顺手把它清掉 [实测]。x64 版是否也这样：UNVERIFIED。
- **退出码不能作为成功的依据**，要看 CSV。

### 2.7 CSV 格式 [实测]
- 编码：**UTF-8 带 BOM**；换行是 LF。
- 每次采样写一行，并且**实时落盘**：运行中文件在增长，另一个进程可以用 `FileShare.ReadWrite` 读到 [实测]。
- 日期 `10.12.2026`（日.月.年），时间 `7:49:0.936`（时、分、秒都**不补零**）。
- 布尔值：英文是 `Yes`/`No`，中文是 `是`/`否`。
- **默认格式**（不加 `-log_format`）：
  - 第 1 行是表头，比如 `Date,Time,"Core Clocks (avg) [MHz]",...`；
  - 正常退出时，末尾再追加两行：完整的表头，以及每列所属的设备名，比如 `CPU [#0]: QEMU virt-10.0`。
- **`-log_format=1`**（推荐）：
  - 只有一行表头，列名是“设备\|传感器 [单位]”，比如 `CPU [#0]: QEMU virt-10.0|Core Clocks (avg) [MHz]`，可以直接区分多个 GPU、多块盘；
  - 没有页脚。
- 已知问题：启动后才出现的传感器会追加在行尾，**没有列名**（虚拟机里的 `Core 0 Clock` 就是这样，数据行比表头多一列）。默认格式下这一列的名字只会出现在页脚里。解析时只按表头里存在的列名取值，多出来的列忽略。
- **虚拟机实际出现的列**（英文，71 列）：
  - `System`：Virtual Memory / Physical Memory Load [%] 等；
  - `CPU [#0]`：Core Clocks (avg)、Core N Clock、Core N Usage、Total CPU Usage、Core Utility…；**没有温度、功耗、降频标志**；
  - `S.M.A.R.T.`：Drive Temperature [°C]、Drive Remaining Life [%]、Drive Failure/Warning [Yes/No]、Total Host Writes [GB]；
  - `Drive`：Read/Write Rate、Activity；
  - `PresentMon`：各种帧率；
  - `Network`；
  - `Windows Hardware Errors (WHEA)|Total Errors []`。
- **真机（x64）上预期会出现的列**：下面的列名来自 HWiNFO 社区的常见日志，**全部 UNVERIFIED，要用真机日志校准**。正则留宽一点。
  - Intel `CPU [#0]: <型号>: DTS`：`CPU Package [°C]`、`Core Max [°C]`、`Core N [°C]`、`Core Thermal Throttling [Yes/No]`、`Package/Ring Thermal Throttling [Yes/No]`、`Core Critical Temperature [Yes/No]`、`Core Distance to TjMAX [°C]`。
  - Intel `Enhanced`：`CPU Package Power [W]`、`IA Cores Power [W]`；以及 `Performance Limit Reasons` 组里的 `IA: PROCHOT`、`IA: Thermal Event`、`IA: Package-Level RAPL/PBM PL1`、`PL2` 等 `[Yes/No]` 列。
  - AMD：`CPU (Tctl/Tdie) [°C]`、`CPU Die (average) [°C]`、`CPU PPT [W]`、`Thermal Throttling (HTC) [Yes/No]`、`Thermal Throttling (PROCHOT CPU) [Yes/No]`、`CPU PPT Limit [%]`。
  - NVIDIA / AMD GPU：`GPU Temperature [°C]`、`GPU Hot Spot Temperature [°C]`、`GPU Memory Junction Temperature [°C]`、`GPU Clock [MHz]`、`GPU Power [W]`、`GPU Core Load [%]`、`Performance Limit - Thermal/Power [Yes/No]`。
  - 主板 Super I/O：`CPU [RPM]`、`Chassis1 [RPM]` 等风扇列。
  - `Windows Hardware Errors (WHEA)|Total Errors []`：测试期间增加 = 出现硬件错误。

---

## 3. 集成测试与 Agent 用法（Part 3）

### 3.1 实测结果（不提权的交互会话；虚拟机会静默提权，所以没有 UAC 弹框）
- 命令：
  ```
  stress-run.ps1 -Seconds 75 -Tests cpu,ram,ssd -RamPercent 30 -SsdFileMB 512 -SsdRateMBps 100 -WorkRoot 'C:\st\work dir'
  ```
- 全程没有任何可见窗口 [实测截图]。
- 7zr（ARM64，4 线程）、MemoryChecker（30%，2 线程，75 s 跑了 22 轮）、fio（512 MB 文件，限速 100 MB/s，写 7,462 MB，校验 7,424 MB）同时运行，结果都是 PASS。
- HWiNFO 每 2 s 采样，共 49 行；`Total CPU Usage` 平均 77.6%、最高 100%；`Physical Memory Load` 最高 64.6%；WHEA 新增 0。
- SMART 前后对比：`data_units_written` +16,362（约 8.4 GB），`media_errors` 0。
- 总耗时 99 s：75 s 压测，加上 HWiNFO 按 `max_time` 多记录 20 s 的降温数据。
- 结束后 fio 测试文件已删除。
- HWiNFO 这次以 `0xC0000374` 退出，驱动残留。因为脚本没有提权，只记录了“需要管理员清理”。
- 提前停止 [实测]：
  - 运行中写入 `<WorkRoot>\STOP` → 2 s 内三个工具全部被杀，fio 文件被删，判定为 `INCOMPLETE`；HWiNFO 继续记录到 `max_time` 才退出（脚本没有提权，停不了它）。
  - 温度保护：临时把阈值规则指向 `Drive Temperature`，阈值设为 40 °C（虚拟机里只有这一个温度）→ 连续 2 次采样超标后中止，`reason=abort-cpu-temp>=40C(50)`。
  - 模拟 OpenCode 被关或崩溃：把编排脚本放进 kill-on-close Job，20 s 后关闭 Job → 7zr、MemoryChecker、fio、HWiNFO 和编排脚本**全部被杀**。**留下了 512 MB 的 `fio-burnin.dat` 和 `run.lock`**。
  - 随后用不提权的 `stress-cleanup.ps1` 删掉了这两个文件；遗留的驱动只能用提权运行清理来删除 [实测]。

### 3.2 OpenCode 2.4.3 shell 工具的约束 [源码 `packages/core/src/tool/plugin/shell.ts`、`packages/process-daemon/src/service/pipe/windows.rs`，tag v2.4.3]
- 前台命令默认超时 `DEFAULT_TIMEOUT_MS = 2 min`（Code Mode 是 10 min）。**超时后命令不会被停止，而是“moved to the background”**，并告诉模型“Do not start another copy while it is running”；命令结束时以合成消息通知模型。
- `background: true`：立即返回。后台命令的 `timeout` 默认 0，即不限时；设了 timeout 的话，到时会被停止，可以当作看门狗。系统提示要求模型**不要轮询**（“DO NOT poll … you will be resumed automatically”）。
- 子进程用 `CREATE_NO_WINDOW` 启动，并在运行前加入 **kill-on-close Job**：
  - 命令退出码为 0：Job 被“解除”，留下的子进程**继续存活**；
  - 退出码非 0：`TerminateJobObject` 杀掉整棵进程树；
  - 用户停止或守护进程退出：杀掉整棵进程树。
- [实测] 在 Job 里用 `Start-Process` 拉起的**提权 HWiNFO 也在 Job 内**（静默提权的情况下；弹 UAC 框时是否同样 UNVERIFIED），Job 关闭时一起被杀。
- 由此得出两点：
  - ❌ 不要用“`Start-Process` 启动工具，然后 `exit 0`”的写法。Job 会被解除，工具变成孤儿进程，断线后没人收拾。
  - ✅ 用**一条一直跑到结束的编排命令**：在它运行期间 Job 一直有效，员工点停止或 OpenCode 退出时整棵树都会被杀；它自己负责计时、温度保护、停止工具、清理和汇总。

### 3.3 Agent 操作配方（规则文本可以直接改写成 AGENTS.md）
1. **准备**：被控程序已把工具解压到 `<工具目录>`，把 HWiNFO exe 和 key 放到 `<HWiNFO目录>`。agent 先跑一条快速检查：
   ```powershell
   [Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-PSDrive C | Select Free; (Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory; Test-Path '<HWiNFO目录>\HWiNFO64_KEY.txt'
   ```
2. **启动**：只调用一次 shell 工具，参数 `background: true`，`timeout` 设为（秒数 + 300）× 1000 作为看门狗：
   ```powershell
   [Console]::OutputEncoding=[Text.Encoding]::UTF8; powershell.exe -NoProfile -ExecutionPolicy Bypass -File '<工具目录>\stress-run.ps1' -Seconds 600 -Tests cpu,ram,ssd -RamPercent 50 -SsdFileMB 4096 -SsdRateMBps 200 -MaxCpuTempC 95
   ```
   - 必须加 `-ExecutionPolicy Bypass -File`，因为客户机默认的执行策略不允许直接运行 .ps1（opencode.md Q5）。
   - 不提权时 HWiNFO 会弹 UAC 框：先告诉员工“请让客户点‘是’”。没点的话，编排脚本照样会跑压测，只是没有温度数据（`events` 里会记一句 `hwinfo NOT started`）。
3. **等待**：启动后结束本轮回复，告诉员工“预计 N 分钟，完成后会自动汇报”。**不要轮询**。员工问进度时，只读一次：
   ```powershell
   Get-Content '<WorkRoot>\<时间戳>\progress.json'
   ```
   内容形如 `{"elapsed":38,"total":75,"cpuTempC":null,"tools":["ssd=running",...]}`。
4. **提前停止**：员工要求停止时，执行：
   ```powershell
   New-Item -ItemType File -Force "$env:TEMP\AfterSaleStress\STOP"
   ```
   编排脚本 2 s 内会自己停掉工具并清理 [实测]。不需要 `Stop-Process`，所以不提权也能用。
5. **汇总**：编排脚本结束时输出 JSON（同时写入 `summary.json`），字段有：
   - `reason`：`completed`、`stopped-by-request`、`abort-cpu-temp>=…`、`<工具>-exited-early(code n)`；
   - `verdict`：每个工具是 PASS、FAIL 或 INCOMPLETE；
   - `hwinfo`：`cpuTemp`、`cpuClock`、`cpuPower`、`gpu`、`fans`、`driveTemp` 各列的 min/avg/max；`throttleYes`（降频标志为 Yes 的样本数）；`wheaNewErrors`；
   - `smartBefore`、`smartAfter`；`events`。

   agent 按下面的规则解读：
   - 有任何 FAIL，或 `wheaNewErrors>0` → 判定硬件不稳定；
   - 有 `throttleYes`，或最高频率明显低于标称值 → 判定散热或供电导致降频；
   - `media_errors` 或 `critical_warning` 增加 → 判定 SSD 有问题。
6. **单独测 GPU**（可选）：在编排脚本里加 `-Tests gpu`，即用 `memtest_vulkan.exe 1` 跑至少 6 分钟后结束，判定方法见 §1.3。**脚本里还没有实现，真机 UNVERIFIED**。

### 3.4 温度保护阈值建议（UNVERIFIED，需要真机校准）
- CPU：任一 CPU 温度列连续 2 次采样 ≥ 95 °C 就中止。
  - Intel 的 TjMax 多数是 100 °C；AMD Ryzen 7000 的 Tctl 上限是 95 °C；笔记本满载时 95–100 °C 可能属于正常，可以把阈值放宽到 98 °C。
  - 也可以改用 Intel 的 `Core Distance to TjMAX ≤ 3 °C` 判断。
- SSD：`Drive Temperature ≥ 75 °C` 时停止 fio（多数 NVMe 在 70–80 °C 开始降速）。
- GPU：`GPU Hot Spot ≥ 105 °C` 或 `Memory Junction ≥ 105 °C` 时停止。
- 风扇：CPU 风扇 `[RPM] = 0` 而温度在上升时立即中止，可能是风扇坏了。
- 另外两条：WHEA 计数增加，或任何工具提前非 0 退出，都立即停止全部测试（脚本已经实现“工具提前退出即停止”）。

### 3.5 员工断线或会话结束时，被控程序必须做的事
1. 关闭 OpenCode（关闭 stdin，正常退出）。守护进程退出后，Job 杀掉编排脚本和全部工具 [源码 + 实测 Job 实验]。
2. 运行清理，用 `stress-cleanup.ps1` 或在 Rust 里实现同样逻辑 [实测]：
   - 写 STOP 标志，等 5 s；
   - 杀掉锁文件里记录的 PID，以及路径在工具目录下的所有进程；
   - 删除 `fio-burnin.dat`、`*.state`、`run.lock`、`STOP`；
   - 有管理员权限时：杀掉 HWiNFO，`sc stop` 和 `sc delete` 掉 `PathName` 含 `\HWiNFO` 的驱动服务并删除 .sys；
   - 删除 `HKCU\Software\HWiNFO64`；
   - **删除 `HWiNFO64_KEY.txt`**；
   - 按需删除工作目录（里面有日志，只有几十 KB）。
3. 被控程序没有管理员权限时：驱动残留只能等下一次 HWiNFO 正常退出时被它自己清掉，或者在下次有管理员权限时清理。这一点应在控制端提示员工。

---

## 4. 没有验证 / 待办
- **真机 x64**：
  - HWiNFO64.exe 的驱动名称、是否同样在退出时崩溃；
  - 真机传感器列名，特别是温度和降频标志的确切写法；
  - 7zr、MemoryChecker、fio 在真机上的吞吐和发热；
  - GPU 测试（memtest_vulkan）整条链路。
  
  虚拟机没有这些硬件，x64 驱动也加载不了。
- 被控程序**不提权**时，UAC 同意框能不能被远程员工看到和点击。这取决于 AfterSaleRD 能否采集安全桌面。
- UAC 弹框路径下，提权的 HWiNFO 是否也在 OpenCode 的 Job 里（静默提权时已确认在）。
- HWiNFO：`-j` JSON 报告在 x64 上是否正常；托盘图标能否隐藏；`-log_delay`、`-pm_proc_ex`；是否有按 IP 直连的联网行为。
- **许可证**：Engineer / Corporate 许可证是否允许把 key 推送到客户电脑上使用（需要问 REALiX）。
- `7za.exe`（LGPL）的基准是否与 `7zr` 完全一致（同一份源码，没有实跑）。
- 用 mozilla/memtest（MPL-2.0）自行编译出完全符合 OSI 的内存测试工具。
- 编排脚本（`stress-run.ps1`）还是原型：
  - 路径参数是虚拟机里的路径（`C:\st\...`）；
  - 没有 GPU 分支；
  - 只在 ARM64 虚拟机上用 75 s 跑过，**没有在 OpenCode 里通过 AI 实际调用过**（需要模型 API key）。

## 5. 参考
- HWiNFO 命令行帖：https://www.hwinfo.com/forum/threads/supported-command-line-parameters-in-hwinfo64-pro.8549/ （403，内容取自搜索引擎摘录）
- HWiNFO 许可证：https://www.hwinfo.com/licenses/ （403，取自搜索摘录：Personal / Engineer / Corporate；商业使用需要 Engineer 或 Corporate；key 不能共享）
- INI 键名：论坛贴出的 INI（https://www.hwinfo.com/forum/threads/openfanctrlmin-1-with-task-scheduler-auto-launch-issue.6772/ ）；Scoop 清单（https://github.com/ScoopInstaller/Extras/blob/master/bucket/hwinfo.json ）；winget 清单（microsoft/winget-pkgs `manifests/r/REALiX/HWiNFO/8.60`）
- OpenCode v2.4.3：`packages/core/src/tool/plugin/shell.ts:28-75, 425-520`；`packages/process-daemon/src/service/pipe/windows.rs:1-9, 350-380, 690-760`
- 7-Zip：https://github.com/ip7z/7zip/releases/tag/26.06 ；fio：https://github.com/axboe/fio/releases/tag/fio-3.43 ；MemoryChecker：https://github.com/lordmulder/MemoryChecker ；memtest_vulkan：https://github.com/GpuZelenograd/memtest_vulkan ；smartmontools：https://github.com/smartmontools/smartmontools/releases/tag/RELEASE_7_5
