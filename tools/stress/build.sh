#!/usr/bin/env bash
# Builds aftersale-stress-<VERSION>-x64.zip and -arm64.zip (+ .sha256) from pinned upstream files.
# Usage: tools/stress/build.sh <out-dir>        Runs on Linux x64 (CI) and macOS; needs curl, tar, xz, zip.
# Every download and every extracted binary is checked against the SHA256 pinned below; any mismatch fails the build.
# The GPL source archives of fio and smartmontools are copied to <out-dir> too (attached to the release).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$1"
out="$(cd "$1" && pwd)"
version="$(tr -d ' \r\n' < "$here/VERSION")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# name | sha256 | url
pins='
lzma2606.7z|1d9da340870b12712e9068be178a4436fbad785486b62aed6e2aa88ea1e3bb65|https://github.com/ip7z/7zip/releases/download/26.06/lzma2606.7z
MemoryChecker.2021-12-11.zip|4341ee1b1dec31d9b4c6e532ef0605fee9ba92d8e4a188aeb574d3913b7654f5|https://github.com/lordmulder/MemoryChecker/releases/download/1.2.3/MemoryChecker.2021-12-11.zip
memtest_vulkan-v0.5.0.exe|09e67704210762ae8d8ad70fe6d71275eefbe815cc2c0658cd5afc8e231d0df6|https://github.com/GpuZelenograd/memtest_vulkan/releases/download/v0.5.0/memtest_vulkan-v0.5.0.exe
memtest_vulkan-LICENSE|13c873c24398c37396ee79577ebc82ed8ebc6ace1ed0133f7c90971616f5401e|https://raw.githubusercontent.com/GpuZelenograd/memtest_vulkan/cdd418a7035417e1461f143aa476f6ca35934e47/LICENSE
fio-3.43-x64.msi|8299e6e6fbc024d3b74aa1ce62fb94ef6960b45629fbfa678b720834b6eb34aa|https://github.com/axboe/fio/releases/download/fio-3.43/fio-3.43-x64.msi
smartmontools-7.5.win32-setup.exe|896337fcc253220614cf8cdbd5cf2321c5aa326a37a04160a672a281e6104c70|https://github.com/smartmontools/smartmontools/releases/download/RELEASE_7_5/smartmontools-7.5.win32-setup.exe
fio-3.43.tar.gz|6f57893c7a73d9ed72e9e2b6e15f136a99c137bd6a7645fdeeb4a40b3e9da78d|https://brick.kernel.dk/snaps/fio-3.43.tar.gz
smartmontools-7.5.tar.gz|690b83ca331378da9ea0d9d61008c4b22dde391387b9bbad7f29387f2595f76e|https://github.com/smartmontools/smartmontools/releases/download/RELEASE_7_5/smartmontools-7.5.tar.gz
7z2606-linux-x64.tar.xz|2b539cf067b2ad48e1baa5093dbaa8818b73542d1222a0ffde9dc5f2922ea62e|https://github.com/ip7z/7zip/releases/download/26.06/7z2606-linux-x64.tar.xz
7z2606-mac.tar.xz|b6f17920b4240940461dac8ef4009891881ac44d2a5ead625ede2ec8472185dd|https://github.com/ip7z/7zip/releases/download/26.06/7z2606-mac.tar.xz
'
# extracted file | sha256
extracted='
lzma/bin/x64/7zr.exe|fe66e92b57b88a80585d50e194572b33edde4a4af8a0d33e83801f9fa37e8a4e
lzma/bin/arm64/7zr.exe|876e5d1bedd5ba4f2745c9c590e24d9fa4865492b2ccc4a6fe1b363617a79c50
memchk/MemoryChecker.exe|58a0ae7bbad8e9f01b5a367c4c1b6d03a6012db529b380e56eff2f5b24deb74d
fio/fio.exe|4415b4b6cb154fe1de0a12fbb93bcd5fa71ca28fc044676f75e0b447dac4fc21
smart/bin/smartctl.exe|b5db94e5082c042be44994b7a4fa8f7b5c8e713b2ab1c9a560d8f7a7995ea27d
'
# committed license file | upstream copy it must equal
licenses='
7-Zip-LZMA-SDK.txt|lzma/DOC/lzma-sdk.txt
MemoryChecker-CC0-1.0.txt|memchk/LICENSE.txt
memtest_vulkan-Zlib.txt|dl/memtest_vulkan-LICENSE
fio-GPL-2.0.txt|fio/COPYING
fio-MORAL_LICENSE.txt|fio/MORAL_LICENSE
smartmontools-GPL-2.0.txt|smart/doc/COPYING.txt
'

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
verify() { # file expected-sha256
  local got; got="$(sha256 "$1")"
  if [ "$got" != "$2" ]; then echo "SHA256 mismatch: $1 expected $2 got $got" >&2; exit 1; fi
}
fetch() { # name
  local line sha url
  line="$(printf '%s\n' "$pins" | grep "^$1|")" || { echo "no pin for $1" >&2; exit 1; }
  sha="$(echo "$line" | cut -d'|' -f2)"; url="$(echo "$line" | cut -d'|' -f3)"
  curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors -o "$work/dl/$1" "$url"
  verify "$work/dl/$1" "$sha"
  echo "ok  $1"
}

mkdir -p "$work/dl"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) tool=7z2606-linux-x64.tar.xz ;;
  Darwin-*) tool=7z2606-mac.tar.xz ;;
  *) echo "unsupported build host $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac
for f in $tool lzma2606.7z MemoryChecker.2021-12-11.zip memtest_vulkan-v0.5.0.exe memtest_vulkan-LICENSE fio-3.43-x64.msi \
         smartmontools-7.5.win32-setup.exe fio-3.43.tar.gz smartmontools-7.5.tar.gz; do
  fetch "$f"
done

mkdir -p "$work/7z"
tar -xJf "$work/dl/$tool" -C "$work/7z"
z="$work/7z/7zz"
chmod +x "$z"
"$z" x -y -bd -o"$work/lzma" "$work/dl/lzma2606.7z" bin/x64/7zr.exe bin/arm64/7zr.exe DOC/lzma-sdk.txt >/dev/null
"$z" x -y -bd -o"$work/memchk" "$work/dl/MemoryChecker.2021-12-11.zip" MemoryChecker.exe LICENSE.txt >/dev/null
"$z" x -y -bd -o"$work/fio" "$work/dl/fio-3.43-x64.msi" fio.exe COPYING MORAL_LICENSE >/dev/null           # MSI -> Product.cab
"$z" x -y -bd -o"$work/smart" "$work/dl/smartmontools-7.5.win32-setup.exe" bin/smartctl.exe doc/COPYING.txt >/dev/null   # NSIS; bin = x64
printf '%s\n' "$extracted" | while IFS='|' read -r f sha; do
  if [ -n "$f" ]; then verify "$work/$f" "$sha"; echo "ok  $f"; fi
done
printf '%s\n' "$licenses" | while IFS='|' read -r mine up; do
  if [ -n "$mine" ] && ! cmp -s "$here/licenses/$mine" "$work/$up"; then echo "licenses/$mine differs from upstream $up" >&2; exit 1; fi
done

for s in "$here/stress-run.ps1" "$here/stress-cleanup.ps1"; do
  if LC_ALL=C grep -q '[^[:print:][:space:]]' "$s"; then echo "$s must be ASCII-only (PowerShell 5.1 reads it as ANSI)" >&2; exit 1; fi
done

for arch in x64 arm64; do
  st="$work/stage/$arch"
  mkdir -p "$st/bin" "$st/licenses"
  cp "$here/stress-run.ps1" "$here/stress-cleanup.ps1" "$here/VERSION" "$here/SOURCES.md" "$st/"
  cp "$here"/licenses/*.txt "$st/licenses/"
  cp "$work/lzma/bin/$arch/7zr.exe" "$st/bin/7zr.exe"              # native 7zr for each arch
  cp "$work/memchk/MemoryChecker.exe" "$work/fio/fio.exe" "$work/smart/bin/smartctl.exe" "$st/bin/"   # x64 only upstream
  cp "$work/dl/memtest_vulkan-v0.5.0.exe" "$st/bin/memtest_vulkan.exe"
  find "$st" -type d -exec chmod 755 {} + ; find "$st" -type f -exec chmod 644 {} +
  find "$st" -exec env TZ=UTC touch -t 202612100000.00 {} +
  name="aftersale-stress-$version-$arch.zip"
  rm -f "$out/$name"
  (cd "$st" && find . -mindepth 1 | sed 's|^\./||' | LC_ALL=C sort | TZ=UTC zip -X -9 -q "$out/$name" -@)
  (cd "$out" && echo "$(sha256 "$name")  $name" > "$name.sha256")
  echo "built $name $(wc -c < "$out/$name" | tr -d ' ') bytes $(cut -d' ' -f1 "$out/$name.sha256")"
done
cp "$work/dl/fio-3.43.tar.gz" "$work/dl/smartmontools-7.5.tar.gz" "$out/"
