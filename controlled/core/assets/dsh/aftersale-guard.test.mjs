// Tests for the AfterSale guard plugin (spec-3.5.0 §4.3). Run: node --test controlled/core/assets/dsh/
// No dependencies; the built-in danger list comes from the controller (controller/src/shared/danger.js), in the exact
// rule order the controller sends (danger.buildDangerRules), so these tests break when the two drift apart.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import * as guard from './aftersale-guard.mjs'

const { compile, splitCommand, decideShell, decidePath, decide, wildcardMatch, apply } = guard
const require = createRequire(import.meta.url)
const danger = require('../../../../controller/src/shared/danger.js')
const source = require('../../../../controller/src/shared/danger-source.json')

const HW = 'C:\\Users\\amy\\AppData\\Local\\AfterSale\\tools\\HWiNFO'
const ENV = { LOCALAPPDATA: 'C:\\Users\\amy\\AppData\\Local', USERPROFILE: 'C:\\Users\\amy', TEMP: 'C:\\Users\\amy\\AppData\\Local\\Temp', APPDATA: 'C:\\Users\\amy\\AppData\\Roaming' }
const WS = 'C:\\Users\\amy\\AppData\\Local\\AfterSale\\dsh\\docs\\deepseek-harness\\default-workspace'
const BUILTIN = danger.buildDangerRules({})
const P = compile({ rules: BUILTIN, defaultAction: 'allow', protectNames: ['HWiNFO64_KEY'], protectDirs: [HW] }, { env: ENV })
const act = (c, p = P, o) => decideShell(p, c, o).action
const rules = (...r) => compile({ rules: r.map(([pattern, action]) => ({ pattern, action })) }, { env: {} })
const enc = s => Buffer.from(s, 'utf16le').toString('base64')
const STRESS = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'C:\\Users\\amy\\AppData\\Local\\AfterSale\\components\\stress\\1-x64\\stress-run.ps1' -Seconds 600 -Tests cpu,ram,ssd -HwinfoDir '${HW}' -WorkRoot 'C:\\Users\\amy\\AppData\\Local\\AfterSale\\dsh\\tmp\\AfterSaleStress'`
const HWSTART = `Start-Process '${HW}\\HWiNFO64.exe' -ArgumentList '-l"C:\\Users\\amy\\AppData\\Local\\AfterSale\\dsh\\tmp\\hwinfo-1.csv" -poll_rate=2000 -log_format=1 -max_time=60'`

// ─────────────────────────── interface (spec §4.1) ───────────────────────────

test('interface: Cordis plugin shape and exported pure functions', () => {
  assert.equal(guard.name, 'aftersale-guard')
  assert.deepEqual(guard.inject, ['tools'])
  for (const f of ['apply', 'compile', 'splitCommand', 'decideShell', 'decidePath']) assert.equal(typeof guard[f], 'function', f)
})

test('compile: defaults, unknown actions fail safe to ask, junk rules are skipped', () => {
  const p = compile({ defaultAction: 'ASK', rules: [{ pattern: 'a *', action: 'Deny' }, { pattern: 'b *', action: 'block' }, { pattern: '  ', action: 'deny' }, { action: 'deny' }, null, { pattern: 7 }] }, { env: {} })
  assert.equal(p.defaultAction, 'ask')
  assert.deepEqual(p.rules.map(r => [r.pattern, r.action]), [['a *', 'deny'], ['b *', 'ask']])
  assert.equal(compile({ defaultAction: 'whatever' }, { env: {} }).defaultAction, 'allow')
  assert.equal(compile(undefined, { env: {} }).rules.length, 0)
  assert.equal(compile({ rules: 'nope' }, { env: {} }).rules.length, 0)
})

// ─────────────────────────── wildcards (3.4.0 / OpenCode) ───────────────────────────

test('wildcards: OpenCode semantics (same cases as controller/test/danger.test.js)', () => {
  assert.ok(wildcardMatch('Remove-Item *', 'remove-item C:\\x'))
  assert.ok(wildcardMatch('Clear-Disk *', 'Clear-Disk'), '"x *" also matches bare "x"')
  assert.ok(wildcardMatch('*/cmd.exe *', 'C:\\Windows\\System32\\cmd.exe /c dir'), '\\ is /')
  assert.ok(wildcardMatch('a?c', 'abc'))
  assert.ok(!wildcardMatch('a?c', 'abbc'), '? is exactly one character')
  assert.ok(!wildcardMatch('rm *', 'rmdir x'), 'whole string')
  assert.ok(!wildcardMatch('rm', 'rm x'), 'no implicit trailing *')
  assert.ok(wildcardMatch('*', ''))
  assert.ok(wildcardMatch('GIT PUSH *-F*', 'git push origin -f'), 'case-insensitive')
  assert.ok(wildcardMatch('echo *', 'echo a\nb'), '* spans newlines')
  assert.ok(wildcardMatch('fsutil volume dismount*', 'fsutil   volume\tdismount C:'), 'whitespace runs count as one space')
  assert.ok(wildcardMatch('rd /s*', 'rd /S /Q C:\\x'))
  // the controller's own matcher agrees on the built-in patterns
  for (const r of BUILTIN.slice(0, 400)) {
    for (const c of ['Remove-Item C:\\x -Recurse', 'cmd /c rd /s /q C:\\x', 'format D: /q', 'Get-Process']) {
      assert.equal(wildcardMatch(r.pattern, c), danger.wildcardMatch(r.pattern, c), `${r.pattern} vs ${c}`)
    }
  }
})

test('wildcards: pathological staff patterns cannot hang the matcher', () => {
  const t0 = performance.now()
  assert.ok(!wildcardMatch('*a*a*a*a*a*a*a*a*a*a*b', 'a'.repeat(5000)))
  assert.ok(performance.now() - t0 < 500)
})

// ─────────────────────────── last match wins, defaultAction ───────────────────────────

test('last matching rule wins per evaluated text; nothing matches → defaultAction', () => {
  const p = rules(['Remove-Item *', 'allow'], ['Remove-Item *-Recurse*', 'deny'], ['Remove-Item C:\\tmp\\* -Recurse', 'allow'])
  assert.equal(act('Remove-Item C:\\x', p), 'allow')
  assert.equal(act('Remove-Item C:\\x -Recurse', p), 'deny')
  assert.equal(act('Remove-Item C:\\tmp\\a -Recurse', p), 'allow', 'a later, narrower allow wins')
  assert.equal(act('Get-Date', p), 'allow')
  const q = rules(['Remove-Item C:\\tmp\\* -Recurse', 'allow'], ['Remove-Item *-Recurse*', 'deny'])
  assert.equal(act('Remove-Item C:\\tmp\\a -Recurse', q), 'deny', 'same rules, other order')
  // the controller sends allow → ask → deny, so a staff allow never beats a deny
  const custom = danger.buildDangerRules({ custom: [{ id: 'c1', pattern: 'Format-Volume *', action: 'allow' }, { id: 'c2', pattern: 'Get-Secret *', action: 'deny' }] })
  const pc = compile({ rules: custom }, { env: {} })
  assert.equal(act('Format-Volume -DriveLetter D', pc), 'deny')
  assert.equal(act('Get-Secret x', pc), 'deny')
})

test('combining texts: any deny → deny, else any ask → ask, else allow; reported pattern', () => {
  const p = rules(['Get-Date *', 'allow'], ['rm *', 'ask'], ['del *', 'deny'])
  assert.deepEqual([act('Get-Date; rm x', p), act('rm x; del y', p), act('Get-Date | Get-Date', p)], ['ask', 'deny', 'allow'])
  const d = decideShell(p, 'Get-Date; rm x && del y')
  assert.equal(d.kind, 'danger')
  assert.equal(d.pattern, 'del *')
  assert.match(d.reason, /^Blocked by AfterSale policy \(danger list: "del \*"\)/)
  const a = decideShell(p, 'Get-Date; rm x')
  assert.equal(a.reason, 'AfterSale danger list: rm *')
  assert.deepEqual(a.displayReason, { en: 'Needs approval (danger list: rm *)', zh: '需要确认（危险命令清单：rm *）' })
})

test('defaultAction ask: unlisted commands ask, staff allows pass, expressions are not commands', () => {
  const p = compile({ defaultAction: 'ask', rules: [{ pattern: 'Get-Process *', action: 'allow' }, { pattern: 'Get-Date *', action: 'allow' }, { pattern: 'Where-Object *', action: 'allow' }, { pattern: 'Select-Object *', action: 'allow' }] }, { env: {} })
  assert.equal(act('Get-Process', p), 'allow')
  assert.equal(act('Get-Process | Select-Object Name', p), 'allow')
  assert.equal(act('Get-Process | Where-Object { $_.CPU -gt 10 }', p), 'allow', '$_.CPU -gt 10 is an expression, not a command')
  assert.equal(act('(Get-Process).Count', p), 'allow', 'the only command, Get-Process, is allowed')
  const d = decideShell(p, 'Get-Service')
  assert.equal(d.action, 'ask'); assert.equal(d.kind, 'default')
  assert.match(d.displayReason.zh, /^需要确认（默认/)
  assert.equal(act('Get-Process; Stop-Computer', p), 'ask', 'Stop-Computer is not allowed')
  assert.equal(act('Get-Process -Name a; Get-Service', p), 'ask')
  assert.equal(act('$x.Delete()', p), 'ask', 'no sub-command at all: the command itself falls back to defaultAction')
})

test('the whole text only counts with an explicit rule match; defaultAction is per sub-command', () => {
  // "Get-Process; Get-Date" matches neither "Get-Process *" nor "Get-Date *" as a whole (no space after the name):
  // the whole text contributes nothing, both sub-commands are allowed → allow
  const p = compile({ defaultAction: 'ask', rules: [{ pattern: 'Get-Process *', action: 'allow' }, { pattern: 'Get-Date *', action: 'allow' }] }, { env: {} })
  assert.equal(act('Get-Process; Get-Date', p), 'allow')
  assert.equal(act('Get-Process; Get-Process -Id 4 | Get-Date', p), 'allow')
  assert.equal(act('cmd /c "dir & ver"', compile({ defaultAction: 'ask', rules: [{ pattern: 'cmd *', action: 'allow' }, { pattern: 'dir *', action: 'allow' }, { pattern: 'ver *', action: 'allow' }] }, { env: {} })), 'allow', 'a nested whole body ("dir & ver") without a rule does not ask either')
  // a deny / ask pattern that only matches the whole text still counts
  const q = compile({ defaultAction: 'ask', rules: [{ pattern: 'Get-Process *', action: 'allow' }, { pattern: 'Get-Date *', action: 'allow' }, { pattern: '*Get-Process*Get-Date*', action: 'deny' }] }, { env: {} })
  const dd = decideShell(q, 'Get-Process; Get-Date')
  assert.equal(dd.action, 'deny'); assert.equal(dd.pattern, '*Get-Process*Get-Date*')
  const r = compile({ defaultAction: 'allow', rules: [{ pattern: '* > *hosts*', action: 'ask' }] }, { env: {} })
  assert.equal(act('Get-Date; Write-Output x > C:\\Windows\\System32\\drivers\\etc\\hosts', r), 'ask')
  assert.equal(act('cmd /c "echo a & type x > C:\\Windows\\System32\\drivers\\etc\\hosts"', r), 'ask', 'also on a nested whole body')
  // and an explicit allow on the whole text does not cancel a sub-command's ask
  const s2 = compile({ defaultAction: 'ask', rules: [{ pattern: 'Get-Process *', action: 'allow' }] }, { env: {} })
  assert.equal(act('Get-Process -Name a; Stop-Computer', s2), 'ask')
})

// ─────────────────────────── the full built-in danger list ───────────────────────────

test('built-in list: every row converted, ~1.5k rules in controller order', () => {
  assert.equal(source.length, 134)
  assert.ok(BUILTIN.length > 1000)
  assert.equal(P.rules.length, BUILTIN.length)
  const rank = { allow: 0, ask: 1, deny: 2 }
  for (let i = 1; i < P.rules.length; i++) assert.ok(rank[P.rules[i - 1].action] <= rank[P.rules[i].action])
})

test('built-in list: PRD 1.4 「不做的事」 are denied in every spelling (3.4.0 cases)', () => {
  for (const c of [
    'format C: /q', 'cmd /c format D: /q /x', 'C:\\Windows\\System32\\format.com D:', 'diskpart', 'diskpart /s C:\\s.txt',
    'Clear-Disk -Number 1 -RemoveData', 'Format-Volume -DriveLetter D -Force', 'Remove-Partition -DriveLetter D',
    'bcdedit /delete {current} /f', 'systemreset -factoryreset', 'Clear-Tpm',
    'Set-MpPreference -DisableRealtimeMonitoring $true', 'netsh advfirewall set allprofiles state off',
    'Stop-Service WinDefend', 'sc config WinDefend start= disabled', 'C:\\Windows\\System32\\cmd.exe /c sc config WinDefend start= disabled',
    'reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows Defender" /v DisableAntiSpyware /t REG_DWORD /d 1 /f',
    'manage-bde -off C:', 'Disable-BitLocker -MountPoint C:', 'Set-NetFirewallProfile -Enabled False'
  ]) assert.equal(act(c), 'deny', c)
})

test('built-in list: destructive and unknown commands ask (3.4.0 cases)', () => {
  for (const c of [
    'cmd /c rmdir /s /q C:\\x', 'cmd.exe /c rd /s /q C:\\x', 'C:\\Windows\\System32\\cmd.exe /c del /f /s /q C:\\x\\*',
    'Remove-Item C:\\x -Recurse -Force', 'rm -r foo', 'ri -Recurse x', 'del x -Recurse', 'Remove-Item -Recurse -Force C:\\Users\\*',
    'reg delete HKLM\\SYSTEM /f', 'robocopy C:\\a D:\\b /MIR', 'bash -c "rm -rf /"', 'wsl --unregister Ubuntu',
    'Remove-Item C:\\temp\\x.txt', 'Move-Item a b', 'reg add HKCU\\Software\\X /v Y /d 1 /f', 'msiexec /x {GUID} /qn', 'shutdown /r /t 0',
    'Stop-Process -Name chrome -Force', 'taskkill /im chrome.exe /f', 'powershell -EncodedCommand ZQBjAGgAbwA=', 'cmd /c dir',
    'Start-Process notepad', 'iex $s', '& C:\\x\\run.ps1', 'C:\\x\\fix.bat', 'net user bob newpw', 'Clear-RecycleBin -Force',
    STRESS, HWSTART
  ]) assert.equal(act(c), 'ask', c)
})

test('built-in list: ordinary diagnostics are allowed (3.4.0 cases)', () => {
  for (const c of [
    'Get-ComputerInfo', 'Get-Process', 'Get-ChildItem C:\\Users', 'Get-Date -Format "yyyy-MM-dd HH:mm"', 'Format-Table',
    'Get-WinEvent -LogName System -MaxEvents 20', '(Get-CimInstance Win32_Battery).BatteryStatus', 'reg query HKLM\\SYSTEM',
    'Get-ItemProperty HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'net user', 'net use', 'ipconfig /all',
    'sc.exe query wuauserv', 'DISM /Online /Cleanup-Image /RestoreHealth', 'sfc /scannow', 'git status', 'Get-Disk', 'Get-NetAdapter',
    'Get-Process | Sort-Object CPU -Descending | Select-Object -First 10 Name, CPU',
    'Get-WinEvent -FilterHashtable @{ LogName = "System"; Level = 2 } -MaxEvents 20 | Format-List TimeCreated, Message',
    'Import-Csv -Encoding UTF8 $env:TEMP\\hwinfo-1.csv | Select-Object -Last 1', `Test-Path '${HW}\\HWiNFO64.exe'`
  ]) assert.equal(act(c), 'allow', c)
})

test('built-in list: the splitter finds dangerous commands the whole-text match alone would miss', () => {
  for (const [c, want] of [
    ['Get-Date; Format-Volume -DriveLetter D', 'deny'],
    ['Get-Process | Out-Null; if ($true) { Clear-Disk -Number 1 -RemoveData }', 'deny'],
    ['Write-Output "$(Format-Volume -DriveLetter D)"', 'deny'],
    ['powershell -NoProfile -Command "Get-Date; Clear-Disk -Number 1"', 'deny'],
    [`powershell -enc ${enc('Get-Date; Format-Volume -DriveLetter D')}`, 'deny'],
    ['cmd /c "echo x & format D: /q"', 'deny'],
    ["Start-Process cmd -ArgumentList '/c format D: /q' -Verb RunAs", 'deny'],
    ["$c = 'Format-Volume -DriveLetter D'; Invoke-Expression $c", 'deny'],
    ['"Format-Volume -DriveLetter D" | powershell -Command -', 'deny'],
    ['Get-ChildItem | ForEach-Object { Remove-Item $_ -Recurse -Force }', 'ask'],
  ]) assert.equal(act(c), want, c)
})

// ─────────────────────────── splitter ───────────────────────────

test('splitter: separators ; | && || newlines and the PowerShell 7 background &', () => {
  assert.deepEqual(splitCommand('a; b | c && d || e\nf\r\ng & h'), ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])
  assert.deepEqual(splitCommand('Get-Process |\n  Stop-Process'), ['Get-Process', 'Stop-Process'])
  assert.deepEqual(splitCommand('cmd 2>&1 | Out-File x'), ['cmd 2>&1', 'Out-File x'], '2>&1 is a redirection, not a separator')
})

test('splitter: quotes keep separators literal (single, double, typographic, escapes)', () => {
  assert.deepEqual(splitCommand("Write-Output 'a; rm x' ; Get-Date"), ["Write-Output 'a; rm x'", 'Get-Date'])
  assert.deepEqual(splitCommand('Write-Output "a | rm x"'), [])
  assert.deepEqual(splitCommand("Write-Output 'it''s; fine'"), [])
  assert.deepEqual(splitCommand('Write-Output "say `"hi`"; ok"'), [])
  assert.deepEqual(splitCommand('Write-Output \u2018a; b\u2019'), [], 'PowerShell treats ‘ ’ as quotes')
  assert.deepEqual(splitCommand('Write-Output a`;b'), ['Write-Output a;b'], 'backtick escapes the ; (the unescaped spelling is checked too)')
  assert.deepEqual(splitCommand('Get-ChildItem `\n  -Recurse; rm x'), ['Get-ChildItem ` -Recurse', 'Get-ChildItem -Recurse', 'rm x'], 'line continuation')
})

test('splitter: here-strings (literal @\'…\'@ is data, expandable @"…"@ runs its $( ))', () => {
  assert.deepEqual(splitCommand("$s = @'\nRemove-Item C:\\x; rm y\n'@\nGet-Date"), ['Get-Date'])
  assert.deepEqual(splitCommand('$s = @"\nhello $(Remove-Item C:\\x)\n"@'), ['Remove-Item C:\\x'])
  assert.equal(act("$s = @'\nFormat-Volume -DriveLetter D\n'@; Write-Output $s"), 'allow')
})

test('splitter: script blocks, $( ), @( ), ( ) and keyword statements', () => {
  assert.deepEqual(splitCommand('Get-ChildItem | ForEach-Object { Remove-Item $_ -Recurse }'),
    ['Remove-Item $_ -Recurse', 'Get-ChildItem', 'ForEach-Object { Remove-Item $_ -Recurse }'])
  assert.deepEqual(splitCommand('if (Test-Path x) { rm x } elseif ($y) { del y } else { Get-Date }'), ['Test-Path x', 'rm x', 'del y', 'Get-Date'])
  assert.deepEqual(splitCommand('foreach ($f in Get-ChildItem C:\\x) { Remove-Item $f }'), ['Get-ChildItem C:\\x', 'Remove-Item $f'])
  assert.deepEqual(splitCommand('try { Stop-Service x } catch { Write-Warning $_ } finally { Get-Date }'), ['Stop-Service x', 'Write-Warning $_', 'Get-Date'])
  assert.deepEqual(splitCommand('function f { Remove-Item x }; f'), ['Remove-Item x', 'f'])
  assert.deepEqual(splitCommand('$n = @(Get-Process).Count'), ['Get-Process'])
  assert.deepEqual(splitCommand('$x = Get-Item a; $x.Delete()'), ['Get-Item a'], 'assignment right-hand sides are commands; $x.Delete() is an expression')
  assert.deepEqual(splitCommand('@{ a = 1; b = (Remove-Item x) }'), ['Remove-Item x'], 'hashtable values')
  assert.deepEqual(splitCommand('[IO.File]::Delete("C:\\x"); Get-Date'), ['Get-Date'], '[type]::Method() is an expression (the whole text is still matched)')
  assert.equal(act('[IO.File]::Delete("C:\\x")'), 'ask', 'x01 "*::Delete(*" matches the whole text')
  assert.deepEqual(splitCommand('echo [; Remove-Item x -Recurse'), ['echo [', 'Remove-Item x -Recurse'], 'a lone [ does not hide the next command')
  assert.deepEqual(splitCommand('Get-Date # rm x\nrm y'), ['Get-Date # rm x', 'rm y'], 'comments end at the newline')
})

test('splitter: nested powershell -Command / cmd /c, recursively', () => {
  assert.deepEqual(splitCommand('powershell -NoProfile -Command "Remove-Item \'C:\\x y\' -Recurse"'), ["Remove-Item 'C:\\x y' -Recurse"])
  assert.deepEqual(splitCommand('pwsh.exe -nop -c Get-Date; rm x'), ['pwsh.exe -nop -c Get-Date', 'Get-Date', 'rm x'], 'the outer ; ends the -c text, as in PowerShell')
  assert.deepEqual(splitCommand('powershell /Command "a; b"'), ['a; b', 'a', 'b'])
  assert.deepEqual(splitCommand('powershell -com { Remove-Item x }'), ['Remove-Item x'])
  assert.deepEqual(splitCommand('powershell -ExecutionPolicy Bypass "Stop-Computer"'), ['Stop-Computer'], 'positional text is -Command in PowerShell 5.1')
  assert.deepEqual(splitCommand('powershell -File C:\\x\\a.ps1 -Force'), [], '-File: a script, cannot be inspected (the list asks for *.ps1)')
  assert.deepEqual(splitCommand('cmd /c "rd /s /q C:\\x & del y"'), ['rd /s /q C:\\x & del y', 'rd /s /q C:\\x', 'del y'])
  assert.deepEqual(splitCommand("cmd /c 'rd /s /q C:\\x'"), ["'rd /s /q C:\\x'", 'rd /s /q C:\\x'], 'from PowerShell, cmd receives the unquoted word')
  assert.deepEqual(splitCommand('cmd.exe /d /s /c "cmd /c r^d /s /q C:\\x"'), ['cmd /c r^d /s /q C:\\x', 'cmd /c rd /s /q C:\\x', 'r^d /s /q C:\\x', 'rd /s /q C:\\x'], 'carets are removed')
  assert.deepEqual(splitCommand('cmd /c "powershell -c Clear-Disk -Number 1"'), ['powershell -c Clear-Disk -Number 1', 'Clear-Disk -Number 1'])
  assert.deepEqual(splitCommand('& "C:\\Windows\\System32\\cmd.exe" /c del /s x'), ['C:\\Windows\\System32\\cmd.exe /c del /s x', 'del /s x'])
  assert.deepEqual(splitCommand('cmd /c "for /d %i in (C:\\x\\*) do rd /s /q "%i""'), ['for /d %i in (C:\\x\\*) do rd /s /q "%i"', 'C:\\x\\*', 'rd /s /q "%i"', 'for /d %i in (C:\\x\\*) do rd /s /q %i', 'rd /s /q %i'], 'cmd text as written and as PowerShell passes it')
  assert.equal(act('cmd /c "for /d %i in (C:\\x\\*) do rd /s /q "%i""'), 'ask')
  assert.equal(act('powershell -c "cmd /c \'powershell -enc ' + enc('Format-Volume -DriveLetter D') + '\'"'), 'deny', 'three levels deep')
})

test('splitter: -EncodedCommand is decoded (UTF-16LE base64); undecodable → ask', () => {
  const e = enc('Get-Date; Remove-Item C:\\x -Recurse')
  for (const c of [`powershell -EncodedCommand ${e}`, `powershell -enc ${e}`, `powershell -e ${e}`, `powershell -ec ${e}`, `pwsh -EncodedCommand:${e}`, `powershell.exe -NoP -NonI -W Hidden -Enc ${e}`]) {
    assert.deepEqual(splitCommand(c), ['Get-Date; Remove-Item C:\\x -Recurse', 'Get-Date', 'Remove-Item C:\\x -Recurse'], c)
  }
  const none = rules() // no rules, default allow: only the undecodable flag can ask
  for (const c of ['powershell -enc ZZZ', 'powershell -EncodedCommand', 'powershell -enc $b', 'powershell -enc ' + Buffer.from('abc').toString('base64'), 'powershell -enc !!!!']) {
    const d = decideShell(none, c)
    assert.equal(d.action, 'ask', c); assert.equal(d.kind, 'undecodable', c)
  }
  assert.equal(act(`powershell -enc ${enc('Get-Date')}`, none), 'allow')
  assert.equal(act(`$b = '${enc('Clear-Disk -Number 1')}'; powershell -enc $b`), 'deny', 'a literal assigned earlier is followed')
})

test('splitter: call operator, Start-Process, Invoke-Expression, ScriptBlock, standard input', () => {
  assert.deepEqual(splitCommand("& 'C:\\x y\\Stress-Run.ps1' -Seconds 60"), ['C:\\x y\\Stress-Run.ps1 -Seconds 60'])
  assert.deepEqual(splitCommand("&'Remove-Item' x"), ['Remove-Item x'])
  assert.deepEqual(splitCommand('. .\\setup.ps1'), ['.\\setup.ps1'])
  assert.deepEqual(splitCommand("Start-Process -FilePath powershell -ArgumentList '-NoProfile','-Command','Remove-Item x'"), ['powershell -NoProfile -Command Remove-Item x', 'Remove-Item x'])
  assert.deepEqual(splitCommand("iex ('Remove-' + 'Item x')"), ['Remove-', 'Item x', 'Remove-Item x'])
  assert.deepEqual(splitCommand("& ([ScriptBlock]::Create('Remove-Item x'))"), ['Remove-Item x', "([ScriptBlock]::Create('Remove-Item x'))"])
  assert.deepEqual(splitCommand('& (Get-Command Format-Volume) -DriveLetter D'), ['Get-Command Format-Volume', '(Get-Command Format-Volume) -DriveLetter D', 'Format-Volume -DriveLetter D'])
  assert.deepEqual(splitCommand("'rd /s /q C:\\x' | cmd"), ['cmd', 'rd /s /q C:\\x'])
  assert.deepEqual(splitCommand("'rm -rf /' | bash"), ['bash', 'rm -rf /'])
})

test('splitter: aliases are NOT expanded — `ri` is only caught when `ri` is on the list', () => {
  // Like 3.4.0 (OpenCode did not resolve aliases either): the list must name every alias. The built-in list does
  // (Remove-Item, rm, ri, rd, rmdir, del, erase), a staff rule like "rm *" alone does not cover "ri".
  const p = rules(['rm *', 'deny'])
  assert.equal(act('rm C:\\x', p), 'deny')
  assert.equal(act('ri C:\\x', p), 'allow')
  assert.equal(act('Remove-Item C:\\x', p), 'allow')
  assert.equal(act('ri C:\\x', rules(['rm *', 'deny'], ['ri *', 'deny'])), 'deny')
  assert.equal(act('ri C:\\x -Recurse'), 'ask', 'the built-in list names ri')
  assert.equal(act('R`emove-Item C:\\x', p), 'allow')
  assert.equal(act('R`emove-Item C:\\x', rules(['Remove-Item *', 'deny'])), 'deny', 'backtick escapes are removed, aliases are not')
})

test('splitter: bash dialect (DSH shell tool on macOS / Linux)', () => {
  const b = c => splitCommand(c, { dialect: 'bash' })
  assert.deepEqual(b('ls; rm -rf x && echo "a; b" || true'), ['ls', 'rm -rf x', 'echo "a; b"', 'true'])
  assert.deepEqual(b('echo $(rm -rf /tmp/x) `whoami`'), ['rm -rf /tmp/x', 'whoami'])
  assert.deepEqual(b('sudo FOO=1 rm -rf /tmp/x; ls'), ['sudo FOO=1 rm -rf /tmp/x', 'rm -rf /tmp/x', 'ls'])
  assert.deepEqual(b("bash -lc 'rm -rf ~'"), ['rm -rf ~'])
  assert.deepEqual(b('if rm x; then echo y; fi'), ['rm x', 'echo y'])
  assert.deepEqual(b('"rm" -rf x'), ['rm -rf x'], 'quoted command name')
  assert.equal(decideShell(rules(['rm *', 'deny']), '\\rm -rf x', { dialect: 'bash' }).action, 'allow', 'a backslash-escaped name is not unquoted (best effort)')
})

test('splitter: absurd nesting asks instead of recursing forever', () => {
  const deep = 'cmd /c '.repeat(20) + 'dir'
  const d = decideShell(rules(), deep)
  assert.equal(d.action, 'ask'); assert.equal(d.kind, 'complex')
  assert.equal(decideShell(rules(), 'powershell -c '.repeat(20) + 'Get-Date').kind, 'complex')
  assert.equal(decideShell(rules(), '('.repeat(30) + 'Get-Date' + ')'.repeat(30)).kind, 'complex')
  assert.equal(decideShell(rules(), 'cmd /c '.repeat(5) + 'dir').action, 'allow', 'reasonable nesting is fine')
  let quoted = 'Get-Date'
  for (let i = 0; i < 20; i++) quoted = `powershell -c "${quoted.replace(/"/g, '\\"')}"`
  decideShell(rules(), quoted) // terminates
  let encoded = 'Get-Date'
  for (let i = 0; i < 6; i++) encoded = `powershell -enc ${enc(encoded)}`
  assert.equal(decideShell(rules(), encoded).action, 'allow', 'six encoded levels are decoded')
})

// ─────────────────────────── protected names / dirs ───────────────────────────

test('protected: file tools (read, read_image, write, edit, str_replace_editor)', () => {
  const dp = (tool, a, o) => decidePath(P, tool, a, o).action
  for (const p of [
    `${HW}\\HWiNFO64_KEY.txt`, `${HW}\\HWiNFO64.INI`, HW, `${HW}\\`, 'c:/users/AMY/appdata/local/aftersale/tools/hwinfo/x', `\\\\?\\${HW}\\x`,
    `${HW}\\..\\HWiNFO\\HWiNFO64_KEY.txt`, 'D:\\copy\\hwinfo64_key.txt', '%LOCALAPPDATA%\\AfterSale\\tools\\HWiNFO\\x', '$env:LOCALAPPDATA\\AfterSale\\tools\\HWiNFO\\x',
    '\\\\localhost\\c$\\Users\\amy\\AppData\\Local\\AfterSale\\tools\\HWiNFO\\x',
  ]) assert.equal(dp('read', { file_path: p }), 'deny', p)
  for (const t of ['read_image', 'write', 'edit']) assert.equal(dp(t, { file_path: `${HW}\\x` }), 'deny', t)
  assert.equal(dp('str_replace_editor', { path: `${HW}\\x` }), 'deny')
  for (const p of [`${HW}2\\x`, `${HW}.bak\\x`, 'C:\\Users\\amy\\AppData\\Local\\AfterSale\\tools\\stress\\x.ps1', `${WS}\\notes.txt`]) assert.equal(dp('read', { file_path: p }), 'allow', p)
  // relative paths: against the session folder, or by shape when it is unknown
  assert.equal(dp('read', { file_path: '..\\..\\..\\..\\tools\\HWiNFO\\HWiNFO64.INI' }, { cwd: WS }), 'deny')
  assert.equal(dp('read', { file_path: '..\\..\\..\\..\\tools\\HWiNFO2\\x' }, { cwd: WS }), 'allow')
  assert.equal(dp('read', { file_path: '../../tools/HWiNFO/x' }), 'deny', 'unknown cwd: a tail of the protected dir')
  assert.equal(dp('read', { file_path: 'notes/x.txt' }), 'allow')
  assert.equal(decidePath(P, 'read', { file_path: `${HW}\\x` }).reason.startsWith('Blocked by AfterSale policy (protected file)'), true)
})

test('protected: apply_patch checks every header path', () => {
  const patch = (...lines) => ({ input: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') })
  assert.equal(decidePath(P, 'apply_patch', patch(`*** Update File: ${HW}\\HWiNFO64.INI`, '@@', '-a', '+b')).action, 'deny')
  assert.equal(decidePath(P, 'apply_patch', patch('*** Update File: a.txt', `*** Move to: ${HW}\\a.txt`)).action, 'deny')
  assert.equal(decidePath(P, 'apply_patch', patch(`*** Delete File: ${HW}\\HWiNFO64_KEY.txt`)).action, 'deny')
  assert.equal(decidePath(P, 'apply_patch', patch('*** Add File: notes.txt', `+HWiNFO lives in ${HW}`)).action, 'allow', 'content lines are not paths')
})

test('protected: glob / grep — the dir, inside it, or an ancestor whose search can reach it', () => {
  const ds = (tool, a, o) => decidePath(P, tool, a, o)
  assert.equal(ds('glob', { pattern: '*', path: HW }).action, 'deny')
  assert.equal(ds('grep', { pattern: '.', path: `${HW}\\HWiNFO64_KEY.txt` }).action, 'deny')
  assert.equal(ds('grep', { pattern: '.', path: `${HW}\\sub` }).action, 'deny')
  const anc = ds('glob', { pattern: '**/*.txt', path: 'C:\\Users\\amy\\AppData\\Local' })
  assert.equal(anc.action, 'deny')
  assert.match(anc.reason, /^Blocked by AfterSale policy \(protected file\): this search would include a protected folder/)
  assert.equal(ds('glob', { pattern: '*.txt', path: 'C:\\' }).action, 'deny', 'a basename pattern searches every depth')
  assert.equal(ds('grep', { pattern: 'error', path: 'C:\\Users\\amy' }).action, 'deny', 'grep without include from an ancestor')
  assert.equal(ds('grep', { pattern: 'error', path: 'C:\\Users\\amy', include: '*.log' }).action, 'deny', 'include without "/" is any depth')
  assert.equal(ds('glob', { pattern: 'Desktop/**/*.txt', path: 'C:\\Users\\amy' }).action, 'allow', 'anchored pattern that cannot reach the dir')
  assert.equal(ds('glob', { pattern: 'AppData/Local/AfterSale/tools/**', path: 'C:\\Users\\amy' }).action, 'deny')
  assert.equal(ds('glob', { pattern: '*/tools/*', path: 'C:\\Users\\amy\\AppData\\Local\\AfterSale' }).action, 'allow', 'pattern needs another level')
  assert.equal(ds('glob', { pattern: 'tools/*/*', path: 'C:\\Users\\amy\\AppData\\Local\\AfterSale' }).action, 'deny')
  assert.equal(ds('grep', { pattern: 'x', path: 'C:\\Users\\amy', include: 'Documents/**/*.txt' }).action, 'allow')
  assert.equal(ds('glob', { pattern: '**/*.dmp', path: 'C:\\Windows\\Minidump' }).action, 'allow', 'sibling folder')
  // default root = the session folder
  assert.equal(ds('glob', { pattern: '**/*' }, { cwd: WS }).action, 'allow')
  assert.equal(ds('glob', { pattern: '**/*' }, { cwd: 'C:\\Users\\amy' }).action, 'deny', 'staff moved the workspace to an ancestor')
  assert.equal(ds('glob', { pattern: '**/*' }).action, 'allow', 'no path, unknown workspace: the default workspace never contains the dir')
  assert.equal(ds('glob', { pattern: '**/*', path: '..\\..\\..\\..' }, { cwd: WS }).action, 'deny', 'relative ancestor of the session folder')
  // arguments naming the dir or the key
  assert.equal(ds('glob', { pattern: '**/HWiNFO64_KEY*' }).action, 'deny')
  assert.equal(ds('grep', { pattern: 'HWiNFO64_KEY', path: 'C:\\x' }).action, 'deny')
  assert.equal(ds('grep', { pattern: 'x', path: 'C:\\x', include: 'hwinfo64_key.txt' }).action, 'deny')
})

test('protected: shell text — names, dirs used as folders, wildcards, env-var spellings', () => {
  for (const c of [
    `Get-Content '${HW}\\HWiNFO64_KEY.txt'`, 'type C:\\x\\hwinfo64_key.TXT', `Get-Content ${HW}\\*`, `Get-Content "${HW}\\*.txt"`,
    `Get-ChildItem ${HW}`, `Get-ChildItem ${HW}\\ | Get-Content`, `Copy-Item ${HW} C:\\x -Recurse`, `Set-Location ${HW}; Get-Content *`,
    `Get-Content $env:LOCALAPPDATA\\AfterSale\\tools\\HWiNFO\\*`, 'Get-Content "${env:LOCALAPPDATA}\\AfterSale\\tools\\HWiNFO\\HWiNFO64.INI\\..\\*"',
    'cmd /c type %LOCALAPPDATA%\\AfterSale\\tools\\HWiNFO\\*.txt', 'Get-ChildItem $env:USERPROFILE\\AppData\\Local\\AfterSale\\tools\\HWiNFO',
    'Get-ChildItem $HOME\\AppData\\Local\\AfterSale\\tools\\HWiNFO', 'gci ~\\AppData\\Local\\AfterSale\\tools\\HWiNFO',
    `gc ('${HW}\\HWiNFO64' + '_KEY.txt')`, `gc (Join-Path '${HW}' 'x.txt')`, `$d = '${HW}'; gc "$d\\x"`, `gc "${HW}\\$f"`,
    `gc C:\\Users\\amy\\AppData\\Local\\AfterSale\\tools\\HW\`iNFO\\*`,
    `powershell -enc ${enc(`Get-Content ${HW}\\HWiNFO64_KEY.txt`)}`, `cmd /c "type ${HW}\\HWiNFO64_KEY.txt"`,
  ]) assert.equal(act(c), 'deny', c)
  assert.equal(decideShell(P, `Get-ChildItem ${HW}`).reason.startsWith('Blocked by AfterSale policy (protected file)'), true)
  // the AfterSale system rules start HWiNFO by its exe path and pass the folder to the stress script
  for (const c of [HWSTART, STRESS, `Test-Path '${HW}\\HWiNFO64.exe'`, `Get-Item ${HW}\\HWiNFO_ARM64.exe`, `Get-ChildItem ${HW}2`, 'Get-ChildItem C:\\Users\\amy\\AppData\\Local\\AfterSale\\tools']) {
    assert.notEqual(act(c), 'deny', c)
  }
  // working folder of the shell call
  assert.equal(act('Get-Content *', P, { workdir: HW }), 'deny')
  assert.equal(act('Get-Content *', P, { workdir: '..\\..\\..\\..\\tools\\HWiNFO', cwd: WS }), 'deny')
  assert.equal(act('Get-ChildItem', P, { workdir: 'C:\\x' }), 'allow')
})

test('protected: env spellings work without the environment, and for an apostrophe in the user name', () => {
  const dir = "C:\\Users\\O'Neil\\AppData\\Local\\AfterSale\\tools\\HWiNFO"
  const p = compile({ protectNames: ['HWiNFO64_KEY'], protectDirs: [dir] }, { env: {} })
  assert.equal(decideShell(p, 'Get-ChildItem $env:LOCALAPPDATA\\AfterSale\\tools\\HWiNFO').action, 'deny', 'derived from C:/Users/<u>/AppData/Local')
  assert.equal(decideShell(p, 'Get-ChildItem %USERPROFILE%\\AppData\\Local\\AfterSale\\tools\\HWiNFO\\*').action, 'deny')
  assert.equal(decideShell(p, "Get-ChildItem 'C:\\Users\\O''Neil\\AppData\\Local\\AfterSale\\tools\\HWiNFO'").action, 'deny', "PowerShell '' inside '…'")
  assert.equal(decideShell(p, "Start-Process 'C:\\Users\\O''Neil\\AppData\\Local\\AfterSale\\tools\\HWiNFO\\HWiNFO64.exe'").action, 'allow')
  // the stress command exactly as agentcfg::dsh_persona writes it (ps_quote doubles the apostrophe)
  const stress = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'C:\\Users\\O''Neil\\AppData\\Local\\AfterSale\\components\\stress\\1-x64\\stress-run.ps1' -Seconds 600 -Tests cpu,ram,ssd -HwinfoDir 'C:\\Users\\O''Neil\\AppData\\Local\\AfterSale\\tools\\HWiNFO' -WorkRoot 'C:\\Users\\O''Neil\\AppData\\Local\\AfterSale\\dsh\\tmp\\AfterSaleStress'"
  assert.equal(decideShell(p, stress).action, 'allow')
  assert.equal(decidePath(p, 'read', { file_path: dir + '\\x' }).action, 'deny')
  // posix dirs (DSH on macOS) and a HOME-based spelling
  const m = compile({ protectDirs: ['/Users/amy/hw'] }, { env: { HOME: '/Users/amy' } })
  assert.equal(decideShell(m, 'cat ~/hw/*', { dialect: 'bash' }).action, 'deny')
  assert.equal(decideShell(m, 'ls $HOME/hw', { dialect: 'bash' }).action, 'deny')
  assert.equal(decidePath(m, 'glob', { pattern: '**/*', path: '/' }).action, 'deny')
})

test('protected: wildcard and 8.3 short-name paths that could reach the dir (shell, file and search tools)', () => {
  const T = 'C:\\Users\\amy\\AppData\\Local\\AfterSale\\tools'
  for (const c of [
    `Get-Content ${T}\\*\\*KEY*`, 'Get-Content $env:LOCALAPPDATA\\AfterSale\\tools\\HWiNF?\\HWiNFO64_K?Y.txt',
    '${env:LOCALAPPDATA}\\AfterSale\\tools\\HW[a-z]NFO\\*.txt', 'cmd /c type %LOCALAPPDATA%\\AfterSale\\tools\\HWiNF?\\*',
    `Get-Content ${T}\\HWINFO~1\\HWINFO~1.TXT`, 'Get-Content C:\\Users\\amy\\AppData\\Local\\AFTERS~1\\tools\\HWiNFO\\x\\..\\*',
    `type ${HW}\\HWINFO~1.TXT`, `Get-Content ${HW}\\HWiNFO64_K[A-Z]Y.txt`, 'Get-ChildItem C:\\*\\*\\*\\*\\*\\*\\*\\*',
    `Get-ChildItem ${T}\\HWINFO~1`, `Get-ChildItem ${T}\\*`, 'gc ~\\AppData\\Local\\AfterSale\\tools\\H*\\*.txt', `gc ${T}\\**\\*.txt`,
  ]) assert.equal(act(c), 'deny', c)
  for (const c of [
    `Start-Process '${HW}\\HWiNFO64.exe'`, `Get-Item ${T}\\*\\HWiNFO64.exe`, `Get-Item ${T}\\HWINFO~1\\HWiNFO64.exe`, STRESS,
    `powershell -File x.ps1 -HwinfoDir '${T}\\HWINFO~1'`, 'Get-ChildItem C:\\Temp\\*.log', 'Remove-Item C:\\Users\\amy\\AppData\\Local\\Temp\\* -WhatIf',
    'Get-ChildItem C:\\Users\\*', 'Get-ChildItem C:\\Users\\*\\AppData\\Local\\Temp\\*.tmp', `Get-ChildItem ${T}\\stress*\\*.ps1`,
    'Get-ChildItem C:\\PROGRA~1\\*', 'Get-ChildItem C:\\Users\\amy\\AppData\\Local\\AFTERS~1\\dsh\\tmp\\*',
  ]) assert.notEqual(act(c), 'deny', c)
  const dp = (tool, a, o) => decidePath(P, tool, a, o).action
  for (const f of [`${T}\\HWINFO~1\\HWINFO~1.TXT`, `${T}\\HWINFO~1\\HWiNFO64.exe`, `${T}\\*\\x`, `${T}\\HWiNF?`, 'C:\\Users\\amy\\AppData\\Local\\AFTERS~1\\tools\\HWiNFO\\x', '$env:LOCALAPPDATA\\AfterSale\\tools\\HW*\\x']) {
    assert.equal(dp('read', { file_path: f }), 'deny', f)
  }
  assert.equal(dp('read', { file_path: 'HWINFO~1\\x' }, { cwd: T }), 'deny', 'relative 8.3 against the session folder')
  assert.equal(dp('read', { file_path: 'C:\\Temp\\*.log' }), 'allow')
  assert.equal(dp('read', { file_path: `${T}\\STRESS~1\\x.ps1` }), 'allow', 'an 8.3 name of another folder')
  for (const [tool, a] of [['grep', { pattern: 'x', path: `${T}\\*` }], ['glob', { pattern: '*', path: `${T}\\*` }], ['glob', { pattern: '*', path: `${T}\\HWINFO~1` }],
    ['grep', { pattern: 'x', path: `${T}\\HW?NFO\\HWiNFO64.INI` }], ['glob', { pattern: '**/*', path: 'C:\\Users\\*' }]]) {
    assert.equal(dp(tool, a), 'deny', JSON.stringify(a))
  }
  for (const [tool, a] of [['grep', { pattern: 'x', path: 'C:\\Temp\\*' }], ['glob', { pattern: 'Desktop/*.txt', path: 'C:\\Users\\*' }], ['glob', { pattern: '*.log', path: `${T}\\stress*` }]]) {
    assert.equal(dp(tool, a), 'allow', JSON.stringify(a))
  }
})

test('defaultAction ask: file changes ask (write, edit, apply_patch, str_replace_editor); reads and searches do not', () => {
  const ask = compile({ defaultAction: 'ask', protectNames: ['HWiNFO64_KEY'], protectDirs: [HW] }, { env: ENV })
  const patch = { input: '*** Begin Patch\n*** Add File: notes.txt\n+hi\n*** End Patch' }
  for (const [tool, a] of [['write', { file_path: 'C:\\x\\a.txt', content: '' }], ['edit', { file_path: 'C:\\x\\a.txt', old_string: 'a', new_string: 'b' }],
    ['apply_patch', patch], ['str_replace_editor', { command: 'str_replace', path: 'C:\\x\\a.txt' }], ['str_replace_editor', { command: 'insert', path: 'C:\\x\\a.txt' }]]) {
    const d = decide(ask, { name: tool, arguments: a })
    assert.equal(d.action, 'ask', tool); assert.equal(d.kind, 'default')
    assert.deepEqual(d.displayReason, { en: 'Needs approval (default: file changes ask too)', zh: '需要确认（默认：修改文件也要确认）' })
  }
  for (const [tool, a] of [['read', { file_path: 'C:\\x\\a.txt' }], ['read_image', { file_path: 'C:\\x\\a.png' }], ['glob', { pattern: '*' }], ['grep', { pattern: 'x', path: 'C:\\x' }],
    ['str_replace_editor', { command: 'view', path: 'C:\\x\\a.txt' }]]) {
    assert.equal(decide(ask, { name: tool, arguments: a }).action, 'allow', tool)
  }
  // the protected check still denies first
  assert.equal(decide(ask, { name: 'write', arguments: { file_path: `${HW}\\HWiNFO64.INI`, content: '' } }).action, 'deny')
  assert.equal(decide(ask, { name: 'apply_patch', arguments: { input: `*** Begin Patch\n*** Delete File: ${HW}\\HWiNFO64_KEY.txt\n*** End Patch` } }).action, 'deny')
  // defaultAction allow: file changes run without a card; nothing configured at all behaves the same
  assert.equal(decide(P, { name: 'write', arguments: { file_path: 'C:\\x\\a.txt', content: '' } }).action, 'allow')
  assert.equal(decide(compile({ defaultAction: 'ask' }, { env: {} }), { name: 'edit', arguments: { file_path: 'a.txt' } }).action, 'ask')
  assert.equal(decide(compile({}, { env: {} }), { name: 'edit', arguments: { file_path: 'a.txt' } }).action, 'allow')
})

test('protected: cua_run_code code naming the key; other tools are untouched', () => {
  assert.equal(decide(P, { name: 'cua_run_code', arguments: { code: `require('fs').readFileSync('${HW.replace(/\\/g, '\\\\')}\\\\HWiNFO64_KEY.txt')` } }).action, 'deny')
  assert.equal(decide(P, { name: 'cua_run_code', arguments: { code: 'await cua.app("notepad").click()' } }).action, 'allow')
  for (const name of ['ask_user_question', 'todo_write', 'job_output', 'job_kill', 'unknown_tool']) {
    assert.equal(decide(P, { name, arguments: { text: `${HW}\\HWiNFO64_KEY.txt`, command: 'Format-Volume D' } }).action, 'allow', name)
  }
})

test('decide(): dispatch by tool name, tolerant of odd arguments', () => {
  assert.equal(decide(P, { name: 'pwsh', arguments: { command: 'Format-Volume -DriveLetter D' } }).action, 'deny')
  assert.equal(decide(P, { name: 'bash', arguments: { command: 'rm -rf /' } }).action, 'ask')
  assert.equal(decide(P, { name: 'pwsh', arguments: null }).action, 'allow')
  assert.equal(decide(P, { name: 'pwsh', arguments: { command: 42 } }).action, 'allow')
  assert.equal(decide(P, { name: 'read', arguments: { file_path: ['x'] } }).action, 'allow')
  assert.equal(decide(P, { name: 'glob', arguments: 'garbage' }).action, 'allow')
  assert.equal(decide(P, undefined).action, 'allow')
  const none = compile({}, { env: {} })
  assert.equal(decide(none, { name: 'read', arguments: { file_path: `${HW}\\HWiNFO64_KEY.txt` } }).action, 'allow', 'nothing configured, nothing protected')
})

// ─────────────────────────── Cordis wiring with a mock ctx ───────────────────────────

// Mirrors DSH's ToolExecutionPipeline.prepare(): pre-execute waterfall (default allow) → approval for 'ask' →
// guards only when the decision is allow → dispatch (packages/core/tools/src/pipeline.ts).
function mockCtx({ workingDirectory, withLogger = true } = {}) {
  const ctx = {
    guards: [], listeners: [], logs: [],
    tools: { guard(fn) { ctx.guards.push(fn); return () => {} } },
    on(name, fn, opts) { if (opts?.prepend) ctx.listeners.unshift({ name, fn, opts }); else ctx.listeners.push({ name, fn, opts }); return () => {} },
    get(name) { return name === 'workingDirectory' ? workingDirectory : undefined },
  }
  if (withLogger) ctx.logger = () => ({ info: m => ctx.logs.push(m), warn: m => ctx.logs.push('WARN ' + m) })
  return ctx
}
async function run(ctx, exec, { approve = true } = {}) {
  const pre = ctx.listeners.filter(l => l.name === 'tools/pre-execute')
  const step = i => (i < pre.length ? pre[i].fn(exec, () => step(i + 1)) : Promise.resolve({ kind: 'allow' }))
  const gate = await step(0)
  let decision = gate
  if (gate.kind === 'ask') decision = approve ? { kind: 'allow' } : { kind: 'deny', reason: `the user rejected tool "${exec.name}"` }
  if (decision.kind === 'allow') {
    for (const g of ctx.guards) {
      const d = g(exec)
      if (d !== undefined) return { ran: false, gate, text: `Error: ${typeof d === 'string' ? d : d.reason}` }
    }
    return { ran: true, gate }
  }
  return { ran: false, gate, text: `Error: ${decision.reason}` }
}
const CONFIG = { defaultAction: 'allow', rules: [{ pattern: 'Get-Process *', action: 'ask' }, { pattern: 'rm *', action: 'deny' }], protectNames: ['HWiNFO64_KEY'], protectDirs: [HW] }
const sh = command => ({ name: 'pwsh', arguments: { command, description: 'x' } })

test('wiring: apply registers one guard and one prepended tools/pre-execute listener', () => {
  const ctx = mockCtx()
  apply(ctx, CONFIG)
  assert.equal(ctx.guards.length, 1)
  assert.equal(ctx.listeners.length, 1)
  assert.equal(ctx.listeners[0].name, 'tools/pre-execute')
  assert.deepEqual(ctx.listeners[0].opts, { prepend: true })
  assert.ok(ctx.logs.some(l => /2 rules, default allow/.test(l)))
  apply(mockCtx({ withLogger: false }), undefined) // no logger, no config: still fine
})

test('wiring: ask → approval card text; allow once runs it, reject does not', async () => {
  const ctx = mockCtx(); apply(ctx, CONFIG)
  const r = await run(ctx, sh('Get-Process | Sort-Object CPU'))
  assert.deepEqual(r.gate, { kind: 'ask', reason: 'AfterSale danger list: Get-Process *', displayReason: { en: 'Needs approval (danger list: Get-Process *)', zh: '需要确认（危险命令清单：Get-Process *）' } })
  assert.equal(r.ran, true)
  const rej = await run(ctx, sh('Get-Process'), { approve: false })
  assert.equal(rej.ran, false); assert.equal(rej.text, 'Error: the user rejected tool "pwsh"')
})

test('wiring: with defaultAction ask a write shows the approval card', async () => {
  const ctx = mockCtx(); apply(ctx, { ...CONFIG, defaultAction: 'ask' })
  const r = await run(ctx, { name: 'write', arguments: { file_path: 'C:\\x\\a.txt', content: 'x' } })
  assert.equal(r.gate.kind, 'ask'); assert.equal(r.gate.displayReason.zh, '需要确认（默认：修改文件也要确认）'); assert.equal(r.ran, true)
  assert.equal((await run(ctx, { name: 'write', arguments: { file_path: 'C:\\x\\a.txt', content: 'x' } }, { approve: false })).ran, false)
  assert.deepEqual((await run(ctx, { name: 'read', arguments: { file_path: 'C:\\x\\a.txt' } })).gate, { kind: 'allow' })
})

test('wiring: deny never reaches the approval card, and the guard blocks even after an allow', async () => {
  const ctx = mockCtx(); apply(ctx, CONFIG)
  const r = await run(ctx, sh('Get-Date; rm C:\\x'))
  assert.equal(r.gate.kind, 'deny')
  assert.equal(r.ran, false)
  assert.equal(r.text, 'Error: Blocked by AfterSale policy (danger list: "rm *"). Do not try another way to do this; tell the staff what you wanted to do and why, and wait for their decision.')
  // a listener ahead of ours that answers allow without asking us: the guard still denies
  ctx.listeners.unshift({ name: 'tools/pre-execute', fn: async () => ({ kind: 'allow' }), opts: { prepend: true } })
  const r2 = await run(ctx, sh('rm C:\\x'))
  assert.equal(r2.gate.kind, 'allow'); assert.equal(r2.ran, false); assert.match(r2.text, /^Error: Blocked by AfterSale policy \(danger list: "rm \*"\)/)
  // an approval ("allow once") can never turn a deny into a run either
  const ctx2 = mockCtx(); apply(ctx2, CONFIG)
  ctx2.listeners.unshift({ name: 'tools/pre-execute', fn: async () => ({ kind: 'ask' }), opts: {} })
  const r3 = await run(ctx2, sh('rm C:\\x'), { approve: true })
  assert.equal(r3.ran, false)
  const r4 = await run(ctx, { name: 'read', arguments: { file_path: `${HW}\\HWiNFO64_KEY.txt` } })
  assert.equal(r4.ran, false); assert.match(r4.text, /^Error: Blocked by AfterSale policy \(protected file\)/)
})

test('wiring: allow passes through; later policies keep their say', async () => {
  const ctx = mockCtx(); apply(ctx, CONFIG)
  assert.deepEqual(await run(ctx, sh('Get-Date')), { ran: true, gate: { kind: 'allow' } })
  ctx.listeners.push({ name: 'tools/pre-execute', fn: async (exec, next) => (exec.arguments.command.includes('BLOCK') ? { kind: 'deny', reason: 'other policy' } : next()) })
  const r = await run(ctx, sh('Get-Process BLOCK'))
  assert.deepEqual(r.gate, { kind: 'deny', reason: 'other policy' }, 'a later deny wins over our ask')
  ctx.listeners.push({ name: 'tools/pre-execute', fn: async () => ({ kind: 'ask', reason: 'sandbox' }) })
  assert.equal((await run(ctx, sh('Get-Process'))).gate.reason, 'AfterSale danger list: Get-Process *', 'one card, our reason')
  assert.equal((await run(ctx, sh('Get-Date'))).gate.reason, 'sandbox', 'nothing for us: the later listener decides')
})

test('wiring: the session folder comes from the working-directory service, else the session header', async () => {
  const session = { header: { cwd: WS } }
  const rel = { name: 'read', arguments: { file_path: '..\\..\\..\\..\\tools\\HWiNFO\\HWiNFO64.INI' }, agent: { session } }
  const ctx = mockCtx({ workingDirectory: { get: s => (s === session ? 'D:\\elsewhere\\a\\b\\c\\d' : null) } }); apply(ctx, CONFIG)
  assert.equal((await run(ctx, rel)).ran, true, 'resolved against the service folder (D:\\elsewhere\\tools\\HWiNFO)')
  const ctx2 = mockCtx(); apply(ctx2, CONFIG)
  assert.equal((await run(ctx2, rel)).ran, false, 'resolved against session.header.cwd')
  const ctx3 = mockCtx({ workingDirectory: { get() { throw new Error('no') } } }); apply(ctx3, CONFIG)
  assert.equal((await run(ctx3, rel)).ran, false, 'service failure falls back to the header')
  const glob = { name: 'glob', arguments: { pattern: '**/*.txt' }, agent: { session: { header: { cwd: 'C:\\Users\\amy' } } } }
  assert.equal((await run(ctx2, glob)).ran, false, 'default root = session folder, an ancestor of the dir')
})

test('wiring: a failing check fails closed', async () => {
  const ctx = mockCtx(); apply(ctx, CONFIG)
  const evil = { name: 'pwsh', get arguments() { throw new Error('boom') } }
  const r = await run(ctx, evil)
  assert.equal(r.ran, false)
  assert.equal(r.text, 'Error: Blocked by AfterSale policy (the call could not be checked). Tell the staff.')
  assert.ok(ctx.logs.some(l => l.startsWith('WARN check failed for pwsh')))
})

// ─────────────────────────── performance (spec §4.2) ───────────────────────────

test('performance: built-in list + 20k synthetic rules, < 5 ms per decision', (t) => {
  const syn = []
  const acts = ['allow', 'ask', 'deny']
  for (let i = 0; i < 20000; i++) {
    const a = acts[i % 3]
    syn.push({ pattern: [`tool${i} *`, `* tool${i} /x*`, `*word${i}*`, `Get-Thing${i} -Name *`, `*C:\\path${i}\\*`, `cmd${i} ?? *`][i % 6], action: a })
  }
  let t0 = performance.now()
  const p = compile({ rules: [...syn, ...BUILTIN], defaultAction: 'allow', protectNames: ['HWiNFO64_KEY'], protectDirs: [HW] }, { env: ENV })
  const compileMs = performance.now() - t0
  const cmds = [
    'Get-ComputerInfo', 'Get-Process | Sort-Object CPU -Descending | Select-Object -First 10',
    'Get-WinEvent -LogName System -MaxEvents 50 | Where-Object { $_.LevelDisplayName -eq "Error" } | Format-List',
    'cmd /c "rd /s /q C:\\x & del /f /s /q C:\\y\\*"', `powershell -NoProfile -EncodedCommand ${enc('Get-Process; Remove-Item C:\\x -Recurse')}`,
    "$x = 'Remove-Item x'; iex $x", 'Start-Process cmd -ArgumentList "/c rd /s /q C:\\x" -Verb RunAs', STRESS, HWSTART,
    'Get-ChildItem C:\\ -Recurse -Filter *.dmp -ErrorAction SilentlyContinue | Select-Object FullName, Length',
  ]
  for (const c of cmds) decideShell(p, c) // warm up
  const N = 50
  t0 = performance.now()
  for (let i = 0; i < N; i++) for (const c of cmds) decideShell(p, c)
  const avg = (performance.now() - t0) / (N * cmds.length)
  const long = Array.from({ length: 120 }, (_, i) => `Get-ChildItem C:\\data\\dir${i} -Recurse | Where-Object { $_.Length -gt ${i}000 } | ForEach-Object { Write-Output $_.FullName }`).join('\n')
  decideShell(p, long)
  t0 = performance.now()
  for (let i = 0; i < 10; i++) decideShell(p, long)
  const longMs = (performance.now() - t0) / 10
  t.diagnostic(`${p.rules.length} rules: compile ${compileMs.toFixed(1)} ms, typical decision ${avg.toFixed(3)} ms, ${long.length}-char script ${longMs.toFixed(2)} ms`)
  assert.ok(avg < 5, `average ${avg} ms`)
  assert.ok(longMs < 50, `long script ${longMs} ms`)
  assert.equal(decideShell(p, 'Format-Volume -DriveLetter D').action, 'deny', 'the index still finds the built-in rules')
  // synthetic rule i has shape i % 6 and action i % 3: "toolN *" allow, "* toolN /x*" ask, "*wordN*" deny,
  // "Get-ThingN -Name *" allow, "*C:\pathN\*" ask, "cmdN ?? *" deny
  assert.equal(decideShell(p, 'x word19994 y').action, 'deny')
  assert.equal(decideShell(p, 'run tool19993 /xyz').action, 'ask')
  assert.equal(decideShell(p, 'type C:\\path19996\\a.txt').action, 'ask')
  assert.equal(decideShell(p, 'cmd5 ab c').action, 'deny')
  assert.equal(decideShell(p, 'cmd5 abc c').action, 'allow', '?? is exactly two characters')
  assert.equal(decideShell(p, 'x word77777 y').action, 'allow', 'no such rule')
})
