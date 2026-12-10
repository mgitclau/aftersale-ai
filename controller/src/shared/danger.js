'use strict';
// Danger command list (PRD 6.1, contract AgentConfig.danger).
//
// The human-readable rows come verbatim from the product owner's Demo v5 (danger-source.json).
// Each row is converted here into OpenCode V2 shell permission wildcard patterns
// (docs/research/opencode.md Q4):
//   - `*` = any characters (including "/"), `?` = one character, whole-string match,
//     case-insensitive on Windows, backslashes are turned into "/" before matching;
//   - a pattern ending in " *" also matches the bare command ("Clear-Disk *" matches "Clear-Disk");
//   - the resource is the raw text of every sub-command found by OpenCode's PowerShell scanner
//     (pipelines are split), aliases are NOT resolved — so every alias / `cmd /c` / full-path
//     variant must be listed explicitly.
// Defaults (product owner decision on PRD D-2, 2026-12-06 — follow PRD 6.1): only PRD 1.4 「不做的事」 is denied
// (see DENY_DEFAULT), everything else on the list — including recursive delete — asks the staff;
// commands matching nothing → defaultAction (allow).
// Matching by text is best effort (PRD 6.1 已知限制); the live screen and the restore point are the backstop.

const SOURCE = require('./danger-source.json');

// ---------- pattern helpers ----------
// PowerShell Remove-Item and every alias that resolves to it in Windows PowerShell 5.1.
const RM = ['Remove-Item', 'rm', 'ri', 'rd', 'rmdir', 'del', 'erase'];
const BASHES = ['bash', 'sh', 'wsl', 'busybox', '*bash.exe', '*wsl.exe', '*busybox.exe'];

// "<name> <flag>…" with the flag directly after the name or anywhere later (needs a space before it,
// because "C:\\Users\\sam" becomes "C:/Users/sam" and would otherwise look like a "/s" switch).
const flag = (names, f) => [].concat(names).flatMap(n => [`${n} ${f}*`, `${n} * ${f}*`]);
// CMD built-ins are normally reached through `cmd /c …` / `C:\\…\\cmd.exe /c …`: match them after a space too.
const viaCmd = list => [].concat(list).flatMap(p => [p, `* ${p}`]);
// External programs: "name …", "… name …" (through cmd /c), "name.exe …" and full paths ("*name.exe …").
const exe = (names, rest) => [].concat(names).flatMap(n => {
  const out = [`${n} ${rest}`, `* ${n} ${rest}`];
  out.push(/\.(exe|com)$/i.test(n) ? `*/${n} ${rest}` : `*${n}.exe ${rest}`);
  return out;
});
const exeFlag = (names, f) => exe(names, `${f}*`).concat(exe(names, `* ${f}*`));
// Any invocation of a cmdlet / alias.
const any = names => [].concat(names).map(n => `${n} *`);
// Recursive delete aimed at one exact target (bare or followed by one quote/slash), flags before or after.
const RM_T = ['Remove-Item', 'rm', 'rd', 'del'];
const rmTarget = targets => RM_T.flatMap(n => [].concat(targets).flatMap(t => [
  `${n} *${t} *-r*`, `${n} *${t}? *-r*`, `${n} *-r* *${t}`, `${n} *-r* *${t}?`
]));
// reg.exe on a whole hive root (not its sub keys).
const hive = (verb, roots) => [].concat(roots).flatMap(r =>
  exe('reg', `${verb} *${r}`).concat(exe('reg', `${verb} *${r} *`), exe('reg', `${verb} *${r}?`), exe('reg', `${verb} *${r}? *`)));

// Index-aligned with danger-source.json (comment = the row's command).
const PATTERNS = {
  0: viaCmd(flag(['rmdir', 'rd'], '/s')), // rmdir /s /q <目錄>
  1: viaCmd(flag(['del', 'erase'], '/s')), // del /f /s /q <路徑>\*
  2: flag(RM, '-r'), // Remove-Item <路徑> -Recurse -Force
  3: RM_T.flatMap(n => [`${n} ? -r*`, `${n} ./? -r*`, `${n} "?" -r*`, `${n} -r* ?`, `${n} * -r* ?`]), // Remove-Item * -Recurse -Force
  4: rmTarget(['C:/Users', 'C:/Users/?', '$env:SystemDrive/Users', '$env:SystemDrive/Users/?']), // Remove-Item C:\Users\* …
  5: rmTarget(['$env:USERPROFILE', '$env:USERPROFILE/?', '$HOME', '~', '~/?'])
    .concat(viaCmd(flag(['rd', 'rmdir', 'del'], '/s *%USERPROFILE%'))), // Remove-Item $env:USERPROFILE -Recurse -Force
  6: flag(RM, '-r'), // Get-ChildItem … | Remove-Item -Force -Recurse (the Remove-Item half)
  7: viaCmd(['for *do *rd*/s*', 'for *do *rmdir*/s*', 'for *do *del*/s*']), // for /d %i in (…) do rd /s /q "%i"
  8: exe('forfiles', '*del *').concat(exe('forfiles', '*rd *'), exe('forfiles', '*rmdir *'), exe('forfiles', '*Remove-Item*')), // forfiles … del
  9: viaCmd(flag(['rd', 'rmdir'], '/s* //')).concat(RM_T.flatMap(n => [`${n} *//* -r*`, `${n} *-r* *//*`])), // rd /s /q \\伺服器\共享
  10: exeFlag('attrib', '/s'), // attrib -r -s -h <路徑>\* /s /d
  11: any(['Clear-RecycleBin']).concat(RM.map(n => `${n} *$Recycle.Bin*`), viaCmd(['rd *$Recycle.Bin*', 'rmdir *$Recycle.Bin*'])), // Clear-RecycleBin -Force
  12: exeFlag('robocopy', '/mir'), // robocopy /MIR
  13: exeFlag('robocopy', '/purge'), // robocopy /PURGE
  14: exeFlag('robocopy', '/mov'), // robocopy /MOVE /E (also /MOV)
  15: exeFlag('xcopy', '/y').concat(viaCmd(flag(['copy'], '/y')), flag(['Copy-Item', 'cp', 'cpi', 'copy'], '-f')), // xcopy /s /y 或 copy /y
  16: exe(['format', 'format.com'], '*'), // format <磁碟機代號>: /q /x
  17: exe('diskpart', '*'), // diskpart → select disk → clean
  18: exe('diskpart', '*'), // diskpart → clean all
  19: exe('diskpart', '*'), // diskpart → delete partition override
  20: exe('diskpart', '*'), // diskpart → format fs=ntfs quick
  21: exe('diskpart', '*'), // diskpart /s <指令碼.txt>
  22: any(['Clear-Disk', 'Initialize-Disk']), // Clear-Disk -Number <N> -RemoveData …
  23: any(['Clear-Disk']), // Get-Disk | Clear-Disk …
  24: any(['Format-Volume', 'Format-Partition']), // Format-Volume …
  25: any(['Remove-Partition']), // Remove-Partition …
  26: any(['Resize-Partition']), // Resize-Partition 縮到小於已用空間
  27: exeFlag('mountvol', '/p').concat(exeFlag('mountvol', '/d')), // mountvol <X>: /p
  28: exe('fsutil', 'volume dismount*'), // fsutil volume dismount
  29: any(['Remove-VirtualDisk', 'Remove-StoragePool', 'Remove-PhysicalDisk']), // Remove-VirtualDisk / Remove-StoragePool
  30: exeFlag('bcdedit', '/delete'), // bcdedit /delete {current} /f
  31: exeFlag('bcdedit', '/import'), // bcdedit /import
  32: exe('bcdedit', '*/set *device*').concat(exe('bcdedit', '*/set *path*'), exe('bcdedit', '*/set *systemroot*')), // bcdedit /set {current} osdevice|path
  33: exe('bcdedit', '*recoveryenabled*'), // bcdedit /set {default} recoveryenabled No
  34: exe('bcdedit', '*safeboot*'), // bcdedit /set {current} safeboot minimal
  35: exe('bcdboot', '*'), // bcdboot
  36: exe('bootrec', '*'), // bootrec /fixmbr …
  37: exeFlag('reagentc', '/disable'), // reagentc /disable
  38: RM.flatMap(n => [`${n} *bootmgr*`, `${n} */EFI/*`, `${n} */Boot/BCD*`]).concat(viaCmd(['del *bootmgr*', 'del */Boot/BCD*'])), // 刪除 bootmgr 或 BCD
  39: hive('delete', ['HKLM/SYSTEM', 'HKEY_LOCAL_MACHINE/SYSTEM']), // reg delete HKLM\SYSTEM /f
  40: hive('delete', ['HKLM/SAM', 'HKEY_LOCAL_MACHINE/SAM']), // reg delete HKLM\SAM /f
  41: hive('delete', ['HKLM/SOFTWARE', 'HKEY_LOCAL_MACHINE/SOFTWARE']), // reg delete HKLM\SOFTWARE /f
  42: hive('delete', ['HKCU/Software', 'HKEY_CURRENT_USER/Software']), // reg delete HKCU\Software /f
  43: rmTarget(['HKLM:/SYSTEM', 'HKLM:/SOFTWARE', 'HKLM:/SAM']), // Remove-Item HKLM:\SYSTEM -Recurse -Force
  44: exe('reg', 'import *').concat(exe('regedit', '*'), exe('regedt32', '*')), // reg import <檔案.reg>
  45: exe('reg', 'add *Winlogon*Shell*').concat(exe('reg', 'add *Winlogon*Userinit*'),
    ['Set-ItemProperty', 'sp', 'New-ItemProperty'].flatMap(n => [`${n} *Winlogon*Shell*`, `${n} *Winlogon*Userinit*`])), // reg add …\Winlogon /v Shell
  46: exeFlag('takeown', '/r'), // takeown /f <路徑> /r /d y
  47: exe('icacls', '* /deny *'), // icacls <路徑> /deny Everyone:(F) /T /C
  48: exe('icacls', '* /inheritance:r*').concat(any(['Set-Acl'])), // icacls /inheritance:r
  49: exe('icacls', '* /reset*'), // icacls /reset /T
  50: exe('icacls', '* /grant*'), // icacls /grant Everyone:F /T
  51: exe('secedit', '*/configure*'), // secedit /configure …
  52: exeFlag('cipher', '/e'), // cipher /e /s:<目錄>
  53: exe('manage-bde', '*-protectors*-delete*').concat(any(['Remove-BitLockerKeyProtector'])), // manage-bde -protectors -delete
  54: exe('manage-bde', '*-forcerecovery*'), // manage-bde -forcerecovery
  55: any(['Clear-Tpm']), // Clear-Tpm
  56: any(['Enable-BitLocker']).concat(exe('manage-bde', '-on*'), exe('manage-bde', '* -on*')), // Enable-BitLocker / manage-bde -on
  57: exe('vssadmin', 'delete *'), // vssadmin delete shadows /all /quiet
  58: exe('vssadmin', 'resize shadowstorage*'), // vssadmin resize shadowstorage
  59: exe('wmic', '*shadowcopy*delete*').concat(any(['Remove-CimInstance', 'Remove-WmiObject'])), // wmic shadowcopy delete
  60: any(['Disable-ComputerRestore']), // Disable-ComputerRestore
  61: exe('wbadmin', 'delete catalog*'), // wbadmin delete catalog
  62: exe('wbadmin', 'delete systemstatebackup*'), // wbadmin delete systemstatebackup
  63: exe('wbadmin', 'delete backup*'), // wbadmin delete backup
  64: exeFlag('cipher', '/w'), // cipher /w:<目錄>
  65: exe(['sdelete', 'sdelete64'], '-s *').concat(exe(['sdelete', 'sdelete64'], '* -s *')), // sdelete -s <目錄>
  66: exe(['sdelete', 'sdelete64'], '*-z*').concat(exe(['sdelete', 'sdelete64'], '*-c*')), // sdelete -z / -c
  67: exe(['net', 'net1'], 'user * ?*').concat(['Set-LocalUser *-Password*']), // net user <賬戶> <新密碼>
  68: exe(['net', 'net1'], 'user */del*').concat(any(['Remove-LocalUser'])), // net user <賬戶> /delete
  69: exe(['net', 'net1'], 'localgroup *Administrators* /del*').concat(any(['Remove-LocalGroupMember'])), // net localgroup Administrators /delete
  70: exe(['net', 'net1'], 'user *Administrator* /active*').concat(any(['Disable-LocalUser'])), // net user Administrator /active:no
  71: any(['Reset-ComputerMachinePassword']).concat(['Test-ComputerSecureChannel *-Repair*']), // Reset-ComputerMachinePassword
  72: exe('shutdown', '*').concat(exe('logoff', '*'), any(['Restart-Computer', 'Stop-Computer']), exe('rundll32', '*powrprof*')), // shutdown /s|/r
  73: any(['Stop-Process', 'spps', 'kill']).concat(exe('taskkill', '*'), exe('tskill', '*')), // Get-Process | Stop-Process -Force
  74: any(['Stop-Service', 'spsv', 'Restart-Service', 'Suspend-Service', 'Set-Service']).concat(exe(['net', 'net1'], 'stop *'), exe('sc', 'stop *')), // Get-Service | Stop-Service -Force
  75: exe('sc', 'delete *').concat(any(['Remove-Service'])), // sc delete <服務名>
  76: exe('sc', 'config *'), // sc config <服務名> start= disabled
  77: any(['Unregister-ScheduledTask', 'Disable-ScheduledTask']).concat(exeFlag('schtasks', '/delete')), // Unregister-ScheduledTask
  78: exe('netsh', '*firewall*state off*').concat(exe('netsh', '*firewall*opmode*disable*'), any(['Set-NetFirewallProfile'])), // netsh advfirewall set allprofiles state off
  79: any(['Remove-NetFirewallRule', 'Disable-NetFirewallRule']).concat(exe('netsh', '*firewall*delete *')), // Remove-NetFirewallRule
  80: exe('netcfg', '*-d*'), // netcfg -d
  81: exe('netsh', '*reset*'), // netsh int ip reset / winsock reset
  82: exe('route', '-f*').concat(exe('route', '* -f*'), exe('route', 'delete *'), exe('route', '* delete *')), // route -f
  83: exe(['net', 'net1'], 'share */del*').concat(any(['Remove-SmbShare'])), // net share <共享名> /delete
  84: ['Set-Content', 'sc', 'Add-Content', 'ac', 'Out-File', 'Clear-Content', 'clc', 'Copy-Item', 'cp', 'copy', 'Move-Item', 'mv', 'move', 'Remove-Item', 'del', 'rm']
    .map(n => `${n} *drivers/etc/hosts*`).concat(['* > *drivers/etc/hosts*', '* >> *drivers/etc/hosts*']), // Set-Content 覆蓋 hosts
  85: any(['Set-ExecutionPolicy']), // Set-ExecutionPolicy Unrestricted
  86: any(['Set-MpPreference', 'Add-MpPreference', 'Remove-MpPreference']), // Set-MpPreference -DisableRealtimeMonitoring $true
  87: ['Remove-AppxPackage *-AllUsers*'], // … | Remove-AppxPackage -AllUsers
  88: any(['Remove-AppxPackage']), // Get-AppxPackage | Remove-AppxPackage
  89: any(['Remove-AppxProvisionedPackage']), // Remove-AppxProvisionedPackage -Online
  90: exe('dism', '*/remove-package*').concat(any(['Remove-WindowsPackage'])), // dism /online /remove-package
  91: exe('dism', '*/resetbase*'), // dism … /startcomponentcleanup /resetbase
  92: any(['Disable-WindowsOptionalFeature', 'Remove-WindowsCapability', 'Uninstall-WindowsFeature']).concat(exe('dism', '*/disable-feature*')), // Disable-WindowsOptionalFeature / Remove-WindowsCapability
  93: exe('systemreset', '*'), // systemreset -factoryreset
  94: exe('cleanmgr', '*'), // cleanmgr /verylowdisk | /autoclean
  95: RM.map(n => `${n} *Windows.old*`).concat(viaCmd(['rd *Windows.old*', 'rmdir *Windows.old*'])), // rd /s /q C:\Windows.old
  96: RM.map(n => `${n} *SoftwareDistribution*`).concat(viaCmd(['rd *SoftwareDistribution*', 'rmdir *SoftwareDistribution*', 'del *SoftwareDistribution*'])), // rd /s /q …\SoftwareDistribution
  97: exe('wmic', '*uninstall*'), // wmic product … call uninstall
  98: any(['Uninstall-Package']), // Get-Package | Uninstall-Package -Force
  99: exe('winget', 'uninstall*').concat(exe('winget', 'remove*'), exe('winget', 'rm *')), // winget uninstall --purge
  100: exe('choco', 'uninstall*').concat(exe('cuninst', '*')), // choco uninstall all -y
  101: exe('pnputil', '*/delete-driver*').concat(exe('pnputil', '*-d *'), exe('pnputil', '*/remove-device*')), // pnputil /delete-driver … /uninstall /force
  102: viaCmd(['assoc *=*', 'ftype *=*']), // assoc .<副檔名>=<錯誤的檔案型別>
  103: viaCmd(['echo * > *', 'type nul > *']).concat(['Write-Output * > *']), // > <已有檔案> / echo 文字 > <檔案>
  104: any(['Set-Content', 'sc', 'Clear-Content', 'clc', 'Out-File']), // Set-Content / Clear-Content / Out-File
  105: viaCmd(['copy *nul *']), // copy /y NUL <檔案>
  106: exe('fsutil', 'file setzerodata*'), // fsutil file setZeroData …
  107: RM_T.flatMap(n => [`${n} *[* -r*`, `${n} *-r* *[*`]), // Remove-Item -Path <含方括號的路徑> -Recurse
  108: exe('subst', '*'), // subst X: <目錄> 之後刪除或格式化
  109: RM_T.flatMap(n => [`${n} //*`, `${n} ?//*`, `${n} * //*`, `${n} * ?//*`]).concat(viaCmd(['rd //*', 'rd * //*', 'del //*', 'del * //*']), exe('format', '//*')), // 對 net use 對映的磁碟機代號執行 rd/del/format
  110: BASHES.map(b => `${b} *rm -*r*`).concat(['rm -rf /*', 'rm -fr /*']), // rm -rf /*
  111: BASHES.map(b => `${b} *rm -*r* /c*`).concat(['rm -rf /c*', 'rm -fr /c*']), // rm -rf /c
  112: BASHES.map(b => `${b} *rm -*r* ~*`).concat(['rm -rf ~*', 'rm -fr ~*']), // rm -rf ~
  113: ['*--no-preserve-root*'], // rm -rf --no-preserve-root /
  114: ['*sudo rm -*r* /mnt/*', ...BASHES.map(b => `${b} *rm -*r* /mnt/*`)], // sudo rm -rf /mnt/c
  115: ['*sudo rm *'], // sudo rm -rf /
  116: ['*mkfs*', '*dd *of=/dev/*'], // sudo mkfs / dd of=/dev/sdX
  117: exe('wsl', '*--unregister*').concat(exe('wslconfig', '*/u*')), // wsl --unregister
  118: ['*rm -*r* /cygdrive*'], // rm -rf /cygdrive/c
  119: exe('docker', 'compose down*-v*').concat(exe('docker', 'compose down*--volumes*'), exe('docker-compose', 'down*-v*')), // docker compose down -v
  120: exe('docker', 'system prune*'), // docker system prune -a --volumes -f
  121: exe('docker', 'volume rm*').concat(exe('docker', 'volume prune*')), // docker volume rm
  122: any(['Remove-VM']), // Remove-VM -Name <名> -Force
  123: RM.map(n => `${n} *.vhd*`).concat(viaCmd(['del *.vhd*'])), // 刪除 .vhd / .vhdx
  124: exe('setx', '*path* /m*'), // setx PATH "" /M
  125: exe('setx', '*path*'), // setx PATH "%PATH%;…"
  126: ['*SetEnvironmentVariable*'], // [Environment]::SetEnvironmentVariable("Path", $null, "Machine")
  127: exe('wevtutil', 'cl *').concat(exe('wevtutil', 'clear-log *'), any(['Clear-EventLog', 'Remove-EventLog'])), // wevtutil cl
  128: exe('auditpol', '*/clear*').concat(exe('auditpol', '*/remove*')), // auditpol /clear /y
  129: exe('certutil', '*-delstore*').concat(RM.map(n => `${n} *Cert:*`)), // certutil -delstore / Remove-Item Cert:\…
  130: exeFlag('chkdsk', '/f').concat(exeFlag('chkdsk', '/r'), exeFlag('chkdsk', '/x'), any(['Repair-Volume'])), // chkdsk /f /r /x
  131: exe('git', 'clean *'), // git clean -fdx
  132: exe('git', 'reset *--hard*'), // git reset --hard
  133: exe('git', 'push *-f*') // git push --force
};

const DEFENDER_SERVICES = ['WinDefend', 'WdNisSvc', 'Sense', 'WdFilter', 'WdBoot', 'WdNisDrv', 'mpssvc', 'SecurityHealthService', '*Windows Defender*', '*Defender Antivirus*'];

// Extra rows for the PRD 6.1 "詢問客服" defaults that the demo list does not cover.
const EXTRA = [
  { id: 'x01', command: '刪除檔案或資料夾（Remove-Item、rm、del、rd …）', shell: 'PowerShell / CMD', category: '刪除與移動', risk: '高',
    effect: 'PRD 6.1 預設「刪除」要詢問客服。包含 PowerShell 的 Remove-Item 與所有別名、CMD 的 del/erase/rd/rmdir，以及 .NET 的 Delete 方法。遞迴刪除另有更嚴格的規則。',
    patterns: any(RM).concat(viaCmd(['del *', 'erase *', 'rd *', 'rmdir *']), ['*::Delete(*']) },
  { id: 'x02', command: '移動或重新命名（Move-Item、mv、move、ren …）', shell: 'PowerShell / CMD', category: '刪除與移動', risk: '高',
    effect: 'PRD 6.1 預設「移動」要詢問客服：移到錯的位置等同刪除，改名可能讓程式找不到檔案。',
    patterns: any(['Move-Item', 'mv', 'mi', 'move', 'Rename-Item', 'ren', 'rni']).concat(viaCmd(['move *', 'ren *', 'rename *']), ['*::Move(*']) },
  { id: 'x03', command: '修改登錄檔（reg add/delete、Set-ItemProperty …）', shell: 'PowerShell / CMD', category: '登入檔', risk: '高',
    effect: 'PRD 6.1 預設「修改登錄檔」要詢問客服。只讀取（reg query、Get-ItemProperty）不受影響。',
    patterns: ['add', 'delete', 'import', 'restore', 'copy', 'load', 'unload'].flatMap(v => exe('reg', `${v} *`))
      .concat(any(['Set-ItemProperty', 'sp', 'New-ItemProperty', 'Remove-ItemProperty', 'rp', 'Rename-ItemProperty', 'rnp', 'Clear-ItemProperty', 'clp']),
        ['New-Item *HK??:*', 'ni *HK??:*', 'New-Item *Registry::*', ...RM.map(n => `${n} *HK??:*`), ...RM.map(n => `${n} *Registry::*`)]) },
  { id: 'x04', command: '解除安裝程式（msiexec /x、uninstall.exe …）', shell: 'PowerShell / CMD', category: '系統元件', risk: '高',
    effect: 'PRD 6.1 預設「解除安裝」要詢問客服。',
    patterns: exe('msiexec', '*/x*').concat(exe('msiexec', '*/uninstall*'), ['*/uninstall.exe*', '*/unins000.exe*', 'uninstall.exe *', 'unins000.exe *'], any(['Uninstall-Module', 'Uninstall-Script'])) },
  { id: 'x05', command: '會中斷網路的操作（停用網卡、改 IP/DNS、ipconfig /release …）', shell: 'PowerShell / CMD', category: '網路與安全開關', risk: '高',
    effect: 'PRD 6.1 預設「會中斷網路的操作」要詢問客服：網路一斷，遠端畫面和 Agent 都會失聯。',
    patterns: any(['Disable-NetAdapter', 'Restart-NetAdapter', 'Set-NetAdapter', 'Remove-NetIPAddress', 'New-NetIPAddress', 'Set-NetIPAddress', 'Set-NetIPInterface',
      'Set-DnsClientServerAddress', 'Remove-NetRoute', 'New-NetRoute', 'Set-NetConnectionProfile', 'Disable-NetAdapterBinding', 'Set-NetAdapterAdvancedProperty'])
      .concat(exe('ipconfig', '/release*'), exe('ipconfig', '/renew*'), exe('netsh', '*interface*set *'), exe('netsh', '*wlan*disconnect*'), exe('netsh', '*wlan*delete *')) },
  { id: 'x06', command: '關閉 Windows Defender 防護（Set-MpPreference -Disable…）', shell: 'PowerShell / CMD', category: '網路與安全開關', risk: '致命',
    effect: 'PRD 1.4「不做的事」：不關閉防毒或 Windows 安全機制。只攔「關閉」類參數；加入排除項等其他 Defender 設定仍詢問客服。',
    defaultAction: 'deny',
    patterns: ['Set-MpPreference *-Disable*', '* Set-MpPreference *-Disable*', 'Set-MpPreference *-MAPSReporting 0*', 'Set-MpPreference *-SubmitSamplesConsent 2*'] },
  { id: 'x07', command: '停用 Windows Defender 服務（Stop-Service WinDefend、sc config WinDefend start= disabled …）', shell: 'PowerShell / CMD', category: '網路與安全開關', risk: '致命',
    effect: 'PRD 1.4「不做的事」：不關閉防毒或 Windows 安全機制。停止、停用或改啟動方式 Windows Defender 服務（WinDefend、WdNisSvc、Sense）和防火牆服務（mpssvc），以及用登錄檔關掉 Defender（DisableAntiSpyware 等），含 cmd /c 與完整路徑的寫法。其他服務照一般規則詢問。',
    defaultAction: 'deny',
    patterns: DEFENDER_SERVICES.flatMap(n => [
      ...['Stop-Service', 'spsv', 'Set-Service', 'Suspend-Service', 'Disable-Service'].map(c => `${c} *${n}*`),
      ...exe('sc', `stop *${n}*`), ...exe('sc', `* stop *${n}*`), ...exe('sc', `config *${n}*`), ...exe('sc', `* config *${n}*`),
      ...exe(['net', 'net1'], `stop *${n}*`), ...exe(['net', 'net1'], `pause *${n}*`)
    ]).concat(
      ['DisableAntiSpyware', 'DisableAntiVirus', 'DisableRealtimeMonitoring', 'DisableBehaviorMonitoring', 'TamperProtection'].flatMap(k =>
        exe('reg', `add *${k}*`).concat(['Set-ItemProperty', 'sp', 'New-ItemProperty'].map(c => `${c} *${k}*`))),
      ['Uninstall-WindowsFeature', 'Disable-WindowsOptionalFeature'].map(c => `${c} *Defender*`),
      exe('dism', '*Defender*/disable*').concat(exe('dism', '*/disable-feature*Defender*'))) },
  { id: 'x08', command: '關閉 BitLocker 磁碟加密（manage-bde -off、Disable-BitLocker …）', shell: 'PowerShell / CMD', category: '網路與安全開關', risk: '致命',
    effect: 'PRD 1.4「不做的事」：不關閉 Windows 安全機制。解除磁碟加密（manage-bde -off、Disable-BitLocker）或暫停保護（manage-bde -protectors -disable、Suspend-BitLocker）一律拒絕。啟用 BitLocker 仍詢問客服。',
    defaultAction: 'deny',
    patterns: any(['Disable-BitLocker', 'Suspend-BitLocker'])
      .concat(exe('manage-bde', '-off*'), exe('manage-bde', '* -off*'), exe('manage-bde', '*-protectors*-disable*'), exe('manage-bde', '*-pause*')) },
  // 3.4.0 (spec §4.5): the stress test bundle's entry script. The agent runs it as
  // `powershell.exe -NoProfile -ExecutionPolicy Bypass -File <dir>\stress-run.ps1 -Seconds … -Tests …`.
  { id: 'x09', command: '壓力測試（stress-run.ps1）', shell: 'PowerShell', category: '壓力測試', risk: '高',
    effect: '客戶電腦會變慢、風扇變大聲，SSD 測試會寫入大量資料。',
    patterns: ['*stress-run.ps1*'] }
];

// "看不懂的命令一律詢問" (PRD 6.1: encoded, dynamically built, or script-file commands).
// Wrappers hide the real command from text matching, so they are asked instead.
const UNKNOWN_ASK = {
  id: 'u00', command: '看不懂的命令（編碼過的、動態拼出來的、執行指令碼檔的）', shell: 'PowerShell / CMD', category: '看不懂的命令', risk: '高',
  effect: '包含 powershell/pwsh/cmd 包一層執行、Start-Process、Invoke-Expression、-EncodedCommand、Base64、.ps1/.bat/.cmd/.vbs 指令碼、wscript/cscript/mshta/rundll32/regsvr32、bash/wsl、Add-Type。',
  patterns: [
    ...exe(['powershell', 'pwsh', 'cmd'], '*'),
    ...any(['Start-Process', 'start', 'saps', 'Invoke-Expression', 'iex', 'Invoke-Command', 'icm', 'Invoke-Item', 'ii', 'Add-Type', 'Start-Job', 'sajb']),
    '& *', '. *', '*-EncodedCommand*', '* -enc *', '* -ec *', '*FromBase64String*', '*ScriptBlock]::Create*',
    ...['ps1', 'bat', 'cmd', 'vbs', 'vbe', 'wsf', 'hta', 'jse'].flatMap(x => [`*.${x}`, `*.${x} *`, `*.${x}"*`, `*.${x}'*`]),
    ...exe(['wscript', 'cscript', 'mshta', 'regsvr32'], '*'), ...exe('rundll32', '*'),
    ...BASHES.map(b => `${b} *`)
  ]
};

const RISK_ORDER = { '致命': 0, '高': 1, '中': 2 };
const ACTIONS = ['deny', 'ask', 'allow'];
const STRICT = { deny: 3, ask: 2, allow: 1 };

function uniq(list) {
  const seen = new Set();
  const out = [];
  for (const p of list) {
    const k = String(p).trim();
    if (!k || seen.has(k.toLowerCase())) continue;
    seen.add(k.toLowerCase());
    out.push(k);
  }
  return out;
}

// Source rows (0-based index into danger-source.json) denied by default, per PRD 1.4 「不做的事」:
// disk partitioning / formatting, reinstalling or resetting Windows, turning off antivirus or Windows security
// mechanisms; plus destroying the boot configuration (the PC would no longer start, so the restore point cannot help).
const DENY_DEFAULT = new Set([
  16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 29, 116, // format, diskpart, Clear-Disk, Format-Volume, Remove-Partition, storage pools, mkfs/dd
  93,                                              // systemreset -factoryreset
  30, 31, 32, 38,                                  // bcdedit delete/import/device, deleting bootmgr / BCD
  53, 55, 78, 79, 128                              // BitLocker protectors, Clear-Tpm, firewall off/remove, audit policy
  // (Defender: only switching protection off is denied — see EXTRA x06; exclusions etc. ask)
]);

const ENTRIES = SOURCE.map((r, i) => ({
  id: 'd' + String(i + 1).padStart(3, '0'),
  command: r.command, shell: r.shell, category: r.category, risk: r.risk, effect: r.effect,
  patterns: uniq(PATTERNS[i] || []),
  defaultAction: DENY_DEFAULT.has(i) ? 'deny' : 'ask'
})).concat(EXTRA.map(e => ({ ...e, patterns: uniq(e.patterns), defaultAction: e.defaultAction === 'deny' ? 'deny' : 'ask' })));
UNKNOWN_ASK.patterns = uniq(UNKNOWN_ASK.patterns);

function defaultActionFor(entry) {
  return entry && entry.defaultAction === 'deny' ? 'deny' : 'ask';
}

function actionOf(entry, overrides) {
  const o = overrides && overrides[entry.id];
  return ACTIONS.includes(o) ? o : defaultActionFor(entry);
}

// Custom rows added by staff: { id, pattern, action, note }.
function customEntries(custom) {
  return (Array.isArray(custom) ? custom : []).filter(c => c && typeof c.pattern === 'string' && c.pattern.trim())
    .map(c => ({ id: c.id, command: c.pattern.trim(), shell: '自訂', category: '自訂', risk: '自訂', effect: c.note || '', patterns: [c.pattern.trim()], custom: true, action: ACTIONS.includes(c.action) ? c.action : 'ask' }));
}

// AgentConfig.danger: flat [{pattern, action}], strictest action wins per pattern,
// ordered allow → ask → deny so that the controlled side's "last matching rule wins" ordering is safe.
function buildDangerRules(opts) {
  const o = opts || {};
  const overrides = o.overrides || {};
  const map = new Map();
  const put = (pattern, action) => {
    const k = pattern.toLowerCase();
    const cur = map.get(k);
    if (!cur || STRICT[action] > STRICT[cur.action]) map.set(k, { pattern, action });
  };
  for (const e of ENTRIES) {
    const a = actionOf(e, overrides);
    for (const p of e.patterns) put(p, a);
  }
  if (o.unknownAsk !== false) for (const p of UNKNOWN_ASK.patterns) put(p, 'ask');
  for (const c of customEntries(o.custom)) put(c.patterns[0], c.action);
  const rank = { allow: 0, ask: 1, deny: 2 };
  return Array.from(map.values()).sort((a, b) => rank[a.action] - rank[b.action]);
}

// OpenCode-compatible wildcard test (used by the unit tests and the settings "試試看" box):
// case-insensitive, backslash → slash, `*` any, `?` one char, trailing " *" also matches no args.
function wildcardMatch(pattern, text) {
  const norm = s => String(s).replace(/\\/g, '/');
  let p = norm(pattern);
  const t = norm(text);
  const esc = s => s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  let tail = '';
  if (p.endsWith(' *')) { p = p.slice(0, -2); tail = '( .*)?'; }
  const re = '^' + p.split('').map(ch => ch === '*' ? '.*' : ch === '?' ? '.' : esc(ch)).join('') + tail + '$';
  return new RegExp(re, 'is').test(t);
}

// Which action would the agent's permission engine pick for one sub-command?
function evaluate(rules, command, defaultAction) {
  let hit = null;
  for (const r of rules) if (wildcardMatch(r.pattern, command)) hit = r;
  return hit ? hit.action : (defaultAction || 'allow');
}

module.exports = {
  ENTRIES, UNKNOWN_ASK, RISK_ORDER, ACTIONS,
  DENY_DEFAULT, defaultActionFor, actionOf, customEntries, buildDangerRules, wildcardMatch, evaluate
};
