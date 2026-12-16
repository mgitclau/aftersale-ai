# AfterSale 3.5.1 — spec (controlled end only)

Decided by M on 2026-12-16. Only the controlled program changes (3.5.1); the controller stays 3.5.0 (no change needed, the contract is unchanged). No VM test round for this version (M: "just do the official release"); the CI builds both exes and self-tests the DSH edition on a Windows x64 runner.

## 1. DSH edition (`AfterSaleAssistant-x64-dsh.exe`)
- **Added**, the 19 MB exe stays. **x64 only.** Only DSH is inside; OpenCode / Windows-MCP are still downloaded when staff choose OpenCode.
- Portable like the normal exe: download, double-click, runs. It still writes to `%LOCALAPPDATA%\AfterSale` (as every version does).
- Built by CI: normal exe + DSH zip (manifest default, x64, same SHA256 as release `dsh-v0.3.0-rc.2-as1`) + 64-byte footer (`docs/contract.md`, "DSH edition"). ~195 MB.
- At start (3 s after, background): no DSH installed → check SHA256 → unpack into `components\dsh\<version>-x64` (same folder, marker and cleanup as a download). Usually done before the customer has read ID and password to the staff; a session that starts meanwhile shows the unpack progress on the controller and then uses it. Never downloaded again while it is installed.
- A newer DSH downloaded earlier (controller asked for another version) is kept; the inside one is only used when none is installed.

## 2. 就緒檢查 (was 權限檢查)
- Title 就緒檢查, subtitle 「確認客服遠端協助和 AI 需要的條件都已就緒。」. Still only when the customer presses 開始檢查.
- New item **DSH**: 已就緒 / 準備中（live %）/ 不完整 / 準備失敗 / 未下載 (normal exe: not a problem, it downloads when staff connect). Buttons 重新解壓 (DSH edition) / 重新下載 (normal exe), not while connected.
- New item **DSH 權限** (Computer Use needs): 畫面擷取服務 (CaptureService) disabled → 未就緒 + **開啟畫面擷取服務** (M approved a button the customer presses; still never automatic; admin only, else 以管理員身分重新啟動); .NET Framework 4.8; Windows 10 → warn, older than 2004 → bad; ARM → warn (untested). Not elevated → one sentence, no separate problem (管理員權限 already covers it).
- Wording matches the controller's status-card warnings (3.5.0).

## 3. Not tested
Everything Windows-side is only compiled and unit-tested (core) plus the CI self-test of the DSH edition (find → SHA256 → full unpack → `node.exe --version`). Not run: the settings page itself, 開啟畫面擷取服務 on a real disabled service (whether it needs a new sign-in), 重新解壓 / 重新下載, a session starting during the unpack.
