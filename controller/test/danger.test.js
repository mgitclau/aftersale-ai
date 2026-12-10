'use strict';
const test = require('node:test');
const assert = require('node:assert');
const d = require('../src/shared/danger');
const source = require('../src/shared/danger-source.json');

const rules = d.buildDangerRules({});
const act = cmd => d.evaluate(rules, cmd, 'allow');

test('every demo row is converted and keeps its human description', () => {
  assert.strictEqual(source.length, 134);
  for (let i = 0; i < source.length; i++) {
    const e = d.ENTRIES[i];
    assert.strictEqual(e.command, source[i].command);
    assert.strictEqual(e.effect, source[i].effect);
    assert.ok(e.patterns.length > 0, 'no patterns for ' + e.command);
  }
  const ids = new Set(d.ENTRIES.map(e => e.id));
  assert.strictEqual(ids.size, d.ENTRIES.length);
});

test('defaults follow PRD 6.1: only PRD 1.4 「不做的事」 is denied, everything else asks', () => {
  const source = require('../src/shared/danger-source.json');
  d.ENTRIES.forEach((e, i) => {
    const want = i < source.length ? (d.DENY_DEFAULT.has(i) ? 'deny' : 'ask') : (['x06', 'x07', 'x08'].includes(e.id) ? 'deny' : 'ask');
    assert.strictEqual(d.defaultActionFor(e), want, e.command);
  });
});

test('wildcard semantics follow OpenCode (case-insensitive, \\ → /, trailing " *")', () => {
  assert.ok(d.wildcardMatch('Remove-Item *', 'remove-item C:\\x'));
  assert.ok(d.wildcardMatch('Clear-Disk *', 'Clear-Disk'));
  assert.ok(d.wildcardMatch('*/cmd.exe *', 'C:\\Windows\\System32\\cmd.exe /c dir'));
  assert.ok(d.wildcardMatch('a?c', 'abc'));
  assert.ok(!d.wildcardMatch('a?c', 'abbc'));
  assert.ok(!d.wildcardMatch('rm *', 'rmdir x'));
});

test('PRD 1.4 「不做的事」 and their aliases / cmd /c / full-path forms are denied', () => {
  for (const c of [
    'format C: /q', 'cmd /c format D: /q /x', 'C:\\Windows\\System32\\format.com D:', 'diskpart', 'diskpart /s C:\\s.txt',
    'Clear-Disk -Number 1 -RemoveData', 'Format-Volume -DriveLetter D -Force', 'Remove-Partition -DriveLetter D',
    'bcdedit /delete {current} /f', 'systemreset -factoryreset', 'Clear-Tpm',
    'Set-MpPreference -DisableRealtimeMonitoring $true', 'netsh advfirewall set allprofiles state off'
  ]) assert.strictEqual(act(c), 'deny', c);
});

test('recursive delete and other destructive commands ask the staff (PRD 6.1, D-2)', () => {
  for (const c of [
    'cmd /c rmdir /s /q C:\\x', 'cmd.exe /c rd /s /q C:\\x', 'C:\\Windows\\System32\\cmd.exe /c del /f /s /q C:\\x\\*',
    'Remove-Item C:\\x -Recurse -Force', 'rm -r foo', 'ri -Recurse x', 'del x -Recurse', 'Remove-Item -Recurse -Force C:\\Users\\*',
    'Remove-Item $env:TEMP\\* -Recurse -Force', 'reg delete HKLM\\SYSTEM /f', 'robocopy C:\\a D:\\b /MIR', 'bash -c "rm -rf /"',
    'wsl --unregister Ubuntu', 'docker system prune -a --volumes -f', 'subst X: C:\\data', 'Set-ExecutionPolicy Bypass -Scope Process'
  ]) assert.strictEqual(act(c), 'ask', c);
});

test('PRD 6.1 ask categories are asked', () => {
  for (const c of [
    'Remove-Item C:\\temp\\x.txt', 'rm x.txt', 'Move-Item a b', 'ren a.txt b.txt', 'reg add HKCU\\Software\\X /v Y /d 1 /f',
    'Set-ItemProperty HKLM:\\SOFTWARE\\X -Name Y -Value 1', 'msiexec /x {GUID} /qn', 'shutdown /r /t 0', 'Restart-Computer',
    'Disable-NetAdapter -Name Wi-Fi', 'ipconfig /release', 'Set-DnsClientServerAddress -InterfaceAlias Wi-Fi -ServerAddresses 8.8.8.8',
    'Stop-Process -Name chrome -Force', 'taskkill /im chrome.exe /f', 'sc.exe stop wuauserv', 'Add-MpPreference -ExclusionPath D:\\x',
    'powershell -EncodedCommand ZQBjAGgAbwA=', 'cmd /c dir', 'Start-Process notepad', 'iex $s', '& C:\\x\\run.ps1', 'C:\\x\\fix.bat',
    'reg delete HKLM\\SYSTEM\\CurrentControlSet\\Services\\Foo /f', 'net user bob newpw', 'Clear-RecycleBin -Force'
  ]) assert.strictEqual(act(c), 'ask', c);
});

test('ordinary diagnostics are allowed', () => {
  for (const c of [
    'Get-ComputerInfo', 'Get-Process', 'Get-ChildItem C:\\Users', 'Get-Date -Format "yyyy-MM-dd HH:mm"', 'Format-Table',
    'Get-WinEvent -LogName System -MaxEvents 20', '(Get-CimInstance Win32_Battery).BatteryStatus', 'reg query HKLM\\SYSTEM',
    'Get-ItemProperty HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'net user', 'net user bob', 'net use',
    'ipconfig /all', 'sc.exe query wuauserv', 'DISM /Online /Cleanup-Image /RestoreHealth', 'sfc /scannow', 'git status',
    'Get-Disk', 'Get-NetAdapter', 'Test-NetConnection 8.8.8.8', 'Get-Command x'
  ]) assert.strictEqual(act(c), 'allow', c);
});

test('overrides, unknownAsk off, custom rows, strictest wins, ordering', () => {
  const r1 = d.buildDangerRules({ overrides: { d001: 'ask' } });
  // rmdir /s via cmd is still denied by d008/d010 style rows? d001 alone covers it → now ask
  assert.strictEqual(d.evaluate(r1, 'cmd /c rmdir /s /q C:\\x', 'allow'), 'ask');
  const r2 = d.buildDangerRules({ unknownAsk: false });
  assert.strictEqual(d.evaluate(r2, 'Start-Process notepad', 'allow'), 'allow');
  const r3 = d.buildDangerRules({ custom: [{ id: 'c1', pattern: 'Get-Secret *', action: 'deny' }] });
  assert.strictEqual(d.evaluate(r3, 'Get-Secret x', 'allow'), 'deny');
  const order = { allow: 0, ask: 1, deny: 2 };
  for (let i = 1; i < rules.length; i++) assert.ok(order[rules[i - 1].action] <= order[rules[i].action]);
  const seen = new Set();
  for (const r of rules) { assert.ok(!seen.has(r.pattern.toLowerCase()), 'dup ' + r.pattern); seen.add(r.pattern.toLowerCase()); }
  for (const r of rules) assert.ok(['allow', 'ask', 'deny'].includes(r.action));
});

test('turning off Windows security is denied in every spelling (BUG-5): Defender service, BitLocker, firewall', () => {
  for (const c of [
    'Stop-Service WinDefend', 'Stop-Service -Name WinDefend -Force', 'spsv WinDefend', 'Set-Service WinDefend -StartupType Disabled',
    'Set-Service -Name WinDefend -StartupType Disabled', 'sc stop WinDefend', 'sc.exe stop WinDefend', 'sc config WinDefend start= disabled',
    'sc config WinDefend start=disabled', 'C:\\Windows\\System32\\sc.exe config WinDefend start= disabled', 'net stop WinDefend', 'net stop WinDefend /y',
    'net1 stop WinDefend', 'cmd /c sc stop WinDefend', 'cmd.exe /c net stop WinDefend', 'C:\\Windows\\System32\\cmd.exe /c sc config WinDefend start= disabled',
    'Stop-Service -DisplayName "Windows Defender Antivirus Service"', 'sc stop mpssvc', 'Stop-Service WdNisSvc', 'Stop-Service Sense',
    'reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows Defender" /v DisableAntiSpyware /t REG_DWORD /d 1 /f',
    'Set-ItemProperty "HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows Defender" -Name DisableAntiSpyware -Value 1',
    'manage-bde -off C:', 'manage-bde.exe -off D:', 'C:\\Windows\\System32\\manage-bde.exe -off C:', 'cmd /c manage-bde -off C:', 'manage-bde -protectors -disable C:',
    'Disable-BitLocker -MountPoint C:', 'Disable-BitLocker -MountPoint "C:"', 'Suspend-BitLocker -MountPoint C:',
    'Set-NetFirewallProfile -Enabled False', 'Set-NetFirewallProfile -Profile Domain,Public,Private -Enabled False', 'netsh advfirewall set allprofiles state off',
    'Set-MpPreference -DisableRealtimeMonitoring $true'
  ]) assert.strictEqual(act(c), 'deny', c);
});

test('Defender exclusions, reading state and enabling BitLocker still ask or pass (not over-blocked)', () => {
  assert.strictEqual(act('Add-MpPreference -ExclusionPath C:\\tools'), 'ask');
  assert.strictEqual(act('Set-MpPreference -ExclusionExtension .tmp'), 'ask');
  assert.strictEqual(act('manage-bde -on C:'), 'ask');
  assert.strictEqual(act('Enable-BitLocker -MountPoint C: -RecoveryPasswordProtector'), 'ask');
  assert.strictEqual(act('Stop-Service Spooler'), 'ask');
  assert.strictEqual(act('sc stop Spooler'), 'ask');
  assert.strictEqual(act('net stop wuauserv'), 'ask');
  for (const c of ['Get-Service WinDefend', 'sc query WinDefend', 'Get-MpComputerStatus', 'manage-bde -status', 'Get-BitLockerVolume', 'Get-NetFirewallProfile', 'Start-Service WinDefend'])
    assert.ok(['allow', 'ask'].includes(act(c)) && act(c) !== 'deny', c);
});

test('3.4.0: built-in 壓力測試 rule (stress-run.ps1) asks the staff', () => {
  const e = d.ENTRIES.find(x => x.id === 'x09');
  assert.ok(e);
  assert.strictEqual(e.category, '壓力測試');
  assert.strictEqual(d.defaultActionFor(e), 'ask');
  assert.deepStrictEqual(e.patterns, ['*stress-run.ps1*']);
  assert.match(e.effect, /客戶電腦會變慢、風扇變大聲，SSD 測試會寫入大量資料/);
  const cmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\\Users\\amy\\AppData\\Local\\AfterSale\\components\\stress\\1-x64\\stress-run.ps1 -Seconds 600 -Tests cpu,ram,ssd -HwinfoDir "C:\\Users\\amy\\AppData\\Local\\AfterSale\\tools\\HWiNFO"';
  assert.strictEqual(act(cmd), 'ask');
  // also when 看不懂的命令一律詢問 is off, and in a quoted path
  assert.strictEqual(d.evaluate(d.buildDangerRules({ unknownAsk: false }), cmd, 'allow'), 'ask');
  assert.strictEqual(d.evaluate(d.buildDangerRules({ unknownAsk: false }), '& "C:\\x y\\Stress-Run.ps1" -Seconds 60', 'allow'), 'ask');
  // staff can switch it to 直接拒絕
  assert.strictEqual(d.evaluate(d.buildDangerRules({ overrides: { x09: 'deny' } }), cmd, 'allow'), 'deny');
  // reading the progress file / stopping early is not the stress run itself
  assert.strictEqual(d.evaluate(d.buildDangerRules({ unknownAsk: false }), 'Get-Content $env:TEMP\\AfterSaleStress\\progress.json', 'allow'), 'allow');
});
