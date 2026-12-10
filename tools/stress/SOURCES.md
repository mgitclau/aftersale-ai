# Third-party tools in the AfterSale stress-test bundle

The bundle (`aftersale-stress-<version>-x64.zip` / `-arm64.zip`, GitHub release `stress-v<version>` of
https://github.com/mgitclau/aftersale-ai) contains our two PowerShell scripts plus the unmodified upstream
binaries below. Every file is downloaded from the official release and checked against the SHA256 shown here
(see `build.sh` in `tools/stress/` of the repository). License texts are in `licenses/`.

| File in `bin/` | Upstream | Version | License | Architecture |
|---|---|---|---|---|
| `7zr.exe` | 7-Zip / LZMA SDK by Igor Pavlov | 26.06 | Public domain (`licenses/7-Zip-LZMA-SDK.txt`) | native x64 in the x64 zip, native ARM64 in the arm64 zip |
| `MemoryChecker.exe` | MemoryChecker by LoRd_MuldeR | 1.2.3 | CC0 1.0 (`licenses/MemoryChecker-CC0-1.0.txt`) | x64 (runs emulated on ARM64) |
| `memtest_vulkan.exe` | memtest_vulkan by GpuZelenograd | 0.5.0 | zlib (`licenses/memtest_vulkan-Zlib.txt`) | x64 (runs emulated on ARM64) |
| `fio.exe` | fio (Flexible I/O Tester) by Jens Axboe | 3.43 | GPL-2.0 (`licenses/fio-GPL-2.0.txt`, `licenses/fio-MORAL_LICENSE.txt`) | x64 (runs emulated on ARM64) |
| `smartctl.exe` | smartmontools | 7.5 (r5714) | GPL-2.0 (`licenses/smartmontools-GPL-2.0.txt`) | x64 (runs emulated on ARM64) |

## Downloads (exact files used)

| Download | SHA256 | Taken from it |
|---|---|---|
| https://github.com/ip7z/7zip/releases/download/26.06/lzma2606.7z | `1d9da340870b12712e9068be178a4436fbad785486b62aed6e2aa88ea1e3bb65` | `bin/x64/7zr.exe` (`fe66e92b…8a4e`), `bin/arm64/7zr.exe` (`876e5d1b…9c50`), `DOC/lzma-sdk.txt` |
| https://github.com/lordmulder/MemoryChecker/releases/download/1.2.3/MemoryChecker.2021-12-11.zip | `4341ee1b1dec31d9b4c6e532ef0605fee9ba92d8e4a188aeb574d3913b7654f5` | `MemoryChecker.exe` (`58a0ae7b…74d`), `LICENSE.txt` |
| https://github.com/GpuZelenograd/memtest_vulkan/releases/download/v0.5.0/memtest_vulkan-v0.5.0.exe | `09e67704210762ae8d8ad70fe6d71275eefbe815cc2c0658cd5afc8e231d0df6` | renamed to `memtest_vulkan.exe` |
| https://raw.githubusercontent.com/GpuZelenograd/memtest_vulkan/cdd418a7035417e1461f143aa476f6ca35934e47/LICENSE (tag v0.5.0) | `13c873c24398c37396ee79577ebc82ed8ebc6ace1ed0133f7c90971616f5401e` | license text |
| https://github.com/axboe/fio/releases/download/fio-3.43/fio-3.43-x64.msi | `8299e6e6fbc024d3b74aa1ce62fb94ef6960b45629fbfa678b720834b6eb34aa` | `fio.exe` (`4415b4b6…fc21`), `COPYING`, `MORAL_LICENSE`, extracted with 7-Zip (no DLLs needed) |
| https://github.com/smartmontools/smartmontools/releases/download/RELEASE_7_5/smartmontools-7.5.win32-setup.exe | `896337fcc253220614cf8cdbd5cf2321c5aa326a37a04160a672a281e6104c70` | `bin/smartctl.exe` (64-bit build, `b5db94e5…a27d`), `doc/COPYING.txt`, extracted with 7-Zip (no DLLs needed) |

## Source code

- 7-Zip / LZMA SDK 26.06: https://github.com/ip7z/7zip/releases/tag/26.06 (the `lzma2606.7z` above is the SDK source with its binaries)
- MemoryChecker 1.2.3: https://github.com/lordmulder/MemoryChecker/tree/1.2.3
- memtest_vulkan 0.5.0: https://github.com/GpuZelenograd/memtest_vulkan/tree/v0.5.0
- fio 3.43 (GPL-2.0): https://brick.kernel.dk/snaps/fio-3.43.tar.gz (SHA256 `6f57893c7a73d9ed72e9e2b6e15f136a99c137bd6a7645fdeeb4a40b3e9da78d`), git tag https://github.com/axboe/fio/tree/fio-3.43
- smartmontools 7.5 (GPL-2.0): https://github.com/smartmontools/smartmontools/releases/download/RELEASE_7_5/smartmontools-7.5.tar.gz (SHA256 `690b83ca331378da9ea0d9d61008c4b22dde391387b9bbad7f29387f2595f76e`)

The two GPL source archives are also attached, unchanged, to every `stress-v*` release next to the zips,
so the complete corresponding source is available from the same place as the binaries.

## Not included

HWiNFO is commercial software and is **not** part of this bundle. The staff sends the official portable
HWiNFO and their own Pro key from the AfterSale controller when sensors are wanted.
