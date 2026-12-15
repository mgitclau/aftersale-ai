<# Controlled-program VM test: plays the controller against a running AfterSaleAssistant.exe through a
   real RustDesk tunnel on the same machine (contract §4/§6).
   Since 3.2.4 the two sides are separate RustDesks with different IDs: the controller role uses the official
   RustDesk (%LOCALAPPDATA%\rustdesk\rustdesk.exe, config %APPDATA%\RustDesk\config), the controlled program its
   own AfterSaleRD (since 3.3.0 the headless engine %LOCALAPPDATA%\AfterSale\rustdesk\<version>\AfterSaleRD.exe --server;
   3.2.4: %LOCALAPPDATA%\aftersalerd\AfterSaleRD.exe; config %APPDATA%\AfterSaleRD\config).
   Prerequisites: AfterSaleAssistant.exe running in the interactive session; the official RustDesk unpacked and
   configured for our server (RustDesk2.toml [options] custom-rendezvous-server + key, e.g. by starting the
   controller once); C:\research\rustdesk\runi.ps1 (starts a program in the interactive session through a
   scheduled task).
   Usage (PowerShell 5.1): .\controlled-vm-test.ps1 -Pw <8-digit password shown in the UI> -Key <model API key>
          -Steps 'tunnel,open,config,pair,proxy,direct,restore,ws,chat,close'
   (3.5.0) DeepSeek Harness: -Agent dsh -BaseUrl http://10.0.2.2:18181/v1 -Model mock-text -Key dummy
          -Steps 'tunnel,open,config,pair,dshproxy,dshchat,dshstress,close'   (mock model: docs/research/dsh-prototype/mock-llm.py)
   The API key is only sent in the HTTP body to the controlled program; never store it in a file. #>
param([string]$Pw, [string]$Key, [int]$P = 47401, [string]$Steps = 'tunnel,open,config,pair,proxy,chat,close', [int]$Danger = 1200, [switch]$PfElevated,
      [ValidateSet('opencode', 'dsh')][string]$Agent = 'opencode', [string]$BaseUrl = 'https://api.deepseek.com/v1', [string]$Model = 'deepseek-v4-pro',
      [string]$AgentVersion = '', [switch]$Vision, [string]$Out = 'C:\research\ctl\t')
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$OutputEncoding = New-Object Text.UTF8Encoding $false   # UTF-8 (no BOM) when piping to curl.exe
$out = $Out; New-Item -ItemType Directory -Force $out | Out-Null
if (-not $AgentVersion) { $AgentVersion = if ($Agent -eq 'dsh') { '0.3.0-rc.2' } else { '2.4.3' } }
$cfg = Join-Path $env:APPDATA 'RustDesk\config'              # controller role (official RustDesk)
$inner = "$env:LOCALAPPDATA\rustdesk\rustdesk.exe"
$ours = Get-ChildItem "$env:LOCALAPPDATA\AfterSale\rustdesk\*\AfterSaleRD.exe" -ErrorAction SilentlyContinue |
  Select-Object -First 1 -ExpandProperty FullName                  # the controlled program's engine (3.3.0+)
if (-not $ours) { $ours = "$env:LOCALAPPDATA\aftersalerd\AfterSaleRD.exe" }   # 3.2.4
$id = ((& $ours --get-id | Out-String).Trim() -split "`n")[-1].Trim()
"ID=$id (AfterSaleRD)"
if (-not (Select-String -Quiet -Path "$cfg\RustDesk2.toml" -Pattern 'custom-rendezvous-server' -ErrorAction SilentlyContinue)) {
  "WARNING: $cfg\RustDesk2.toml has no custom-rendezvous-server: the official RustDesk is not set up for our server"
}
$base = "http://127.0.0.1:$P"
$stepList = @($Steps -split ',' | ForEach-Object { $_.Trim() })   # exact step names ('chat' must not match 'dshchat')
function Has([string]$name) { return $stepList -contains $name }
function J($o) { $o | ConvertTo-Json -Depth 20 -Compress }
function Call([string]$m, [string]$path, $body = $null, [string]$tok = $script:token, [int]$tmo = 30) {
  $a = @('-s', '-m', "$tmo", '-o', "$out\resp.txt", '-w', '%{http_code}', '-X', $m)
  if ($tok) { $a += @('-H', "Authorization: Bearer $tok") }
  if ($body -ne $null) {
    # body via stdin: the API key must never be written to a file
    $a += @('-H', 'Content-Type: application/json', '--data-binary', '@-')
    $code = (J $body) | & curl.exe @a "$base$path"
  } else {
    $code = & curl.exe @a "$base$path"
  }
  $txt = if (Test-Path "$out\resp.txt") { [IO.File]::ReadAllText("$out\resp.txt", [Text.Encoding]::UTF8) } else { '' }
  return @{ code = $code; text = $txt }
}
if (Has 'tunnel') {
  $utf8 = New-Object Text.UTF8Encoding $false
  New-Item -ItemType Directory -Force "$cfg\peers" | Out-Null
  $peer = "port_forwards = [[$P, '127.0.0.1', 47321]]`n`n[options]`nalias = 'AS-$id'`nhide-toolbar = 'Y'`n`n[info]`nusername = ''`nhostname = ''`nplatform = 'Windows'`n"
  [IO.File]::WriteAllText("$cfg\peers\$id.toml", $peer, $utf8)
  # The RustDesk CLI forwards to the running (official) instance with WM_COPYDATA; UIPI blocks that when
  # that instance runs elevated -> then the CLI must run elevated too. Up to 3.2.3 this was the controlled
  # program's elevated RustDesk; since 3.2.4 AfterSaleRD is a separate instance the CLI never talks to.
  if ($PfElevated) { powershell -NoProfile -ExecutionPolicy Bypass -File C:\research\ctl\runi2.ps1 -Name ctlpf -Exe $inner -Arguments "--port-forward $id --password $Pw" -Highest | Out-Null }
  else { powershell -NoProfile -ExecutionPolicy Bypass -File C:\research\rustdesk\runi.ps1 -Name ctlpf -Exe $inner -Arguments "--port-forward $id --password $Pw" | Out-Null }
  $t0 = Get-Date
  for ($i = 0; $i -lt 30; $i++) { $r = Call GET '/__as/v1/info' $null '' 5; if ($r.code -eq '200') { break }; Start-Sleep 1 }
  "tunnel info after $([int]((Get-Date)-$t0).TotalSeconds)s: $($r.code) $($r.text)"
}
if (Has 'open') {
  $r = Call POST '/__as/v1/session/open' @{ staffName = '小陳'; controllerVersion = 'test'; agent = $Agent; agentVersion = $AgentVersion } ''
  "open ($Agent $AgentVersion): $($r.code) $($r.text)"
  $script:token = ($r.text | ConvertFrom-Json).token
  Set-Content "$out\token.txt" $script:token
  $r2 = Call POST '/__as/v1/session/open' @{ staffName = 'x' } ''
  "second open (expect 409): $($r2.code)"
  $r3 = Call GET '/__as/v1/status' $null 'wrong'
  "bad token (expect 401): $($r3.code)"
} else { $script:token = (Get-Content "$out\token.txt" -ErrorAction SilentlyContinue) }
if (Has 'config') {
  $dl = New-Object System.Collections.ArrayList
  for ($i = 0; $i -lt $Danger; $i++) { [void]$dl.Add(@{ pattern = "fakecmd$i *"; action = $(if ($i % 2) { 'ask' } else { 'deny' }) }) }
  [void]$dl.Add(@{ pattern = 'Get-ChildItem *'; action = 'allow' })
  [void]$dl.Add(@{ pattern = 'Stop-Process *'; action = 'ask' })
  [void]$dl.Add(@{ pattern = 'Remove-Item *'; action = 'deny' })
  [void]$dl.Add(@{ pattern = 'Get-Process *'; action = 'ask' })
  $body = @{ model = @{ format = 'openai'; baseUrl = $BaseUrl; apiKey = $Key; model = $Model; vision = [bool]$Vision; thinkingFormat = 'deepseek' }
             rules = "# 測試規則`n- 回答盡量簡短。"; danger = $dl; defaultAction = 'allow'; targetVersion = $AgentVersion; agent = $Agent }
  $r = Call PUT '/__as/v1/agent/config' $body
  "config ($($dl.Count) danger rules): $($r.code) $($r.text)"
  $t0 = Get-Date; $last = ''
  for ($i = 0; $i -lt 400; $i++) {
    $s = Call GET '/__as/v1/status'
    if ($s.code -ne '200') { "status -> $($s.code), giving up"; break }
    $st = $s.text | ConvertFrom-Json
    $line = "$($st.agent.state) | $($st.agent.detail) | $($st.agent.error)"
    if ($line -ne $last) { "[{0,4}s] {1}" -f [int]((Get-Date)-$t0).TotalSeconds, $line; $last = $line }
    if ($st.agent.state -eq 'running' -or $st.agent.state -eq 'error') { break }
    Start-Sleep 2
  }
  "status: " + ($s.text.Substring(0, [Math]::Min(1800, $s.text.Length)))
}
if ((Has 'pair') -and $Agent -eq 'dsh') {
  # (3.5.0) DSH: the controlled side logs in for our Host (127.0.0.1:$P) and returns only the cookie (contract §1.5)
  $r = Call POST '/__as/v1/agent/pair'
  $pj = $r.text | ConvertFrom-Json
  "pair: $($r.code) path=$($pj.path) cookie=$($pj.cookie.name) maxAge=$($pj.cookie.maxAge) value=" + $(if ($pj.cookie.value) { '<' + $pj.cookie.value.Length + ' chars>' } else { '-' })
  "pair response mentions a token (expect False): " + ($r.text -match 'token')
  $script:cookie = "$($pj.cookie.name)=$($pj.cookie.value)"; Set-Content "$out\dshcookie.txt" $script:cookie
  $c = & curl.exe -s -m 10 -o NUL -w '%{http_code} %{size_download}' -H "Cookie: $script:cookie" "$base$($pj.path)"
  "GET / through the tunnel with the cookie (expect 200): $c"
  $c = & curl.exe -s -m 10 -o NUL -w '%{http_code}' "$base/"
  "GET / without cookie (expect 401): $c"
  [IO.File]::WriteAllText("$out\rpc.json", '{"type":"client-request","rpcId":"t","method":"session/list","payload":{"args":{"_request":{}}}}', (New-Object Text.UTF8Encoding $false))
  $c = & curl.exe -s -m 10 -w ' %{http_code}' -X POST -H "Cookie: $script:cookie" -H "Origin: $base" -H 'Content-Type: application/json' --data-binary "@$out\rpc.json" "$base/api/session/list"
  "POST /api/session/list same-origin: " + $c.Substring(0, [Math]::Min(300, $c.Length))
  $c = & curl.exe -s -m 10 -o NUL -w '%{http_code}' -X POST -H "Cookie: $script:cookie" -H 'Origin: http://127.0.0.1:9999' -H 'Content-Type: application/json' --data-binary "@$out\rpc.json" "$base/api/session/list"
  "cross-origin (expect 403): $c"
  $c = & curl.exe -s -m 10 -w ' %{http_code}' -X POST -H "Authorization: Bearer $script:token" -H 'Host: evil.example:1' "$base/__as/v1/agent/pair"
  "pair with a foreign Host (expect 400 bad_host): $c"
} elseif (Has 'pair') {
  $r = Call POST '/__as/v1/agent/pair'
  "pair: $($r.code) $($r.text)"
  $path = ($r.text | ConvertFrom-Json).path
  Remove-Item "$out\cookies.txt" -ErrorAction SilentlyContinue
  $h = & curl.exe -s -i -m 10 -H 'Accept: text/html' -c "$out\cookies.txt" "$base$path"
  "auth/connect: " + (($h | Select-Object -First 8) -join ' | ')
  $c = & curl.exe -s -m 10 -o NUL -w '%{http_code}' -b "$out\cookies.txt" "$base/api/model/default"
  "api with cookie (expect 200): $c"
  $c = & curl.exe -s -m 10 -o NUL -w '%{http_code}' "$base/api/model/default"
  "api without cookie (expect 401): $c"
}
if (Has 'dshproxy') {
  if (-not $script:cookie) { $script:cookie = Get-Content "$out\dshcookie.txt" -ErrorAction SilentlyContinue }
  # remote.mux WebSocket upgrade through the tunnel and our proxy
  $ws = & curl.exe -s -i -N -m 4 --http1.1 -H "Cookie: $script:cookie" -H "Origin: $base" -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$base/api/remote.mux"
  "WS /api/remote.mux: " + ((($ws | Out-String) -replace '[^\x20-\x7E\r\n]', '.') -split "`n" | Select-Object -First 3) -join ' | '
}
if (Has 'dshchat') {
  # (3.5.0) Drives DSH with the scripted mock model: [[CALL <tool> <json>]] makes the mock call that tool.
  if (-not $script:cookie) { $script:cookie = Get-Content "$out\dshcookie.txt" -ErrorAction SilentlyContinue }
  function Rpc([string]$method, [string]$argsJson) {
    $b = '{"type":"client-request","rpcId":"t","method":"' + $method + '","payload":{"args":' + $argsJson + '}}'
    [IO.File]::WriteAllText("$out\rpc.json", $b, (New-Object Text.UTF8Encoding $false))
    $t = & curl.exe -s -m 20 -X POST -H "Cookie: $script:cookie" -H "Origin: $base" -H 'Content-Type: application/json; charset=utf-8' --data-binary "@$out\rpc.json" "$base/api/$method"
    Call GET '/__as/v1/status' | Out-Null   # heartbeat
    return ($t | ConvertFrom-Json)
  }
  $ws = (Rpc 'workspace/initializeDefault' '{}').result.value.workspace
  "workspace: $($ws.path)"
  New-Item -ItemType Directory -Force "$out\victim\sub" | Out-Null; Set-Content "$out\victim\sub\a.txt" x
  $hw = "$env:LOCALAPPDATA\AfterSale\tools\HWiNFO"
  $calls = [ordered]@{
    'deny'  = @{ tool = 'pwsh'; args = @{ description = 't'; command = "Remove-Item '$out\victim' -Recurse -Force" } }
    'ask'   = @{ tool = 'pwsh'; args = @{ description = 't'; command = 'Get-Process -Name explorer' } }
    'key'   = @{ tool = 'read'; args = @{ file_path = "$hw\HWiNFO64_KEY.txt" } }
    'keysh' = @{ tool = 'pwsh'; args = @{ description = 't'; command = "Get-Content '$hw\HWiNFO64_KEY.txt'" } }
    'glob'  = @{ tool = 'glob'; args = @{ pattern = '**/*KEY*'; path = "$env:LOCALAPPDATA\AfterSale\tools" } }
    'utf8'  = @{ tool = 'pwsh'; args = @{ description = 't'; command = 'Write-Output 中文測試; $PSVersionTable.PSVersion.ToString(); "KEY=[$env:AS_MODEL_API_KEY]"; $env:TEMP' } }
  }
  foreach ($name in $calls.Keys) {
    $c = $calls[$name]
    $sid = (Rpc 'session/create' ('{"request":{"workspaceId":"' + $ws.workspaceId + '"}}')).result.value.sessionId
    $text = '[[CALL ' + $c.tool + ' ' + (J $c.args) + ']]'
    $pr = J @{ request = @{ requestId = "q-$name"; sessionId = $sid; mode = 'queue'; content = @(@{ type = 'text'; text = $text }) } }
    Rpc 'session/prompt' $pr | Out-Null
    $state = $null
    for ($i = 0; $i -lt 30; $i++) {
      Start-Sleep 1
      $state = (Rpc 'session/state' ('{"request":{"sessionId":"' + $sid + '"}}')).result.value
      if (-not $state.running -or @($state.pendingInput).Count -gt 0) { break }
    }
    "[$name] running=$($state.running) pendingInput=" + (@($state.pendingInput) -join ',')
    if ($state.running) {
      $x = Rpc 'session/cancel' ('{"request":{"sessionId":"' + $sid + '"}}')
      Start-Sleep 1
      $s2 = (Rpc 'session/state' ('{"request":{"sessionId":"' + $sid + '"}}')).result.value
      "[$name] after session/cancel: running=$($s2.running) pendingInput=" + (@($s2.pendingInput) -join ',')
    }
  }
  "victim still exists (expect True): " + (Test-Path "$out\victim\sub\a.txt")
  "(tool results: see the mock model's requests.jsonl on the Mac)"
}
if (Has 'dshcua') {
  # (3.5.0) Only checks that DSH finds the Computer Use helper (helperPath on ARM64) and that its log is cleaned up later;
  # Computer Use itself is tested by hand. One harmless listApps call starts the helper.
  if (-not $script:cookie) { $script:cookie = Get-Content "$out\dshcookie.txt" -ErrorAction SilentlyContinue }
  function Rpc2([string]$method, [string]$argsJson) {
    $b = '{"type":"client-request","rpcId":"t","method":"' + $method + '","payload":{"args":' + $argsJson + '}}'
    [IO.File]::WriteAllText("$out\rpc.json", $b, (New-Object Text.UTF8Encoding $false))
    $t = & curl.exe -s -m 20 -X POST -H "Cookie: $script:cookie" -H "Origin: $base" -H 'Content-Type: application/json; charset=utf-8' --data-binary "@$out\rpc.json" "$base/api/$method"
    Call GET '/__as/v1/status' | Out-Null
    return ($t | ConvertFrom-Json)
  }
  $ws = (Rpc2 'workspace/initializeDefault' '{}').result.value.workspace
  $sid = (Rpc2 'session/create' ('{"request":{"workspaceId":"' + $ws.workspaceId + '"}}')).result.value.sessionId
  $text = '[[CALL cua_run_code ' + (J @{ description = 'count apps'; code = 'inspect((await cua.listApps()).length)' }) + ']]'
  Rpc2 'session/prompt' (J @{ request = @{ requestId = 'q-cua'; sessionId = $sid; mode = 'queue'; content = @(@{ type = 'text'; text = $text }) } }) | Out-Null
  for ($i = 0; $i -lt 90; $i++) { Start-Sleep 1; $st = (Rpc2 'session/state' ('{"request":{"sessionId":"' + $sid + '"}}')).result.value; if (-not $st.running -or @($st.pendingInput).Count) { break } }
  "[cua] running=$($st.running) pendingInput=" + (@($st.pendingInput) -join ',') + " after $i s"
  "CU helper processes: " + ((Get-CimInstance Win32_Process -Filter "Name='dsh-cua-windows.exe'" | ForEach-Object { "$($_.ProcessId) $($_.ExecutablePath)" }) -join '; ')
  "CU logs now: " + ((Get-ChildItem "$env:LOCALAPPDATA\AfterSale\components\dsh" -Recurse -Filter 'dsh-cua-windows.log' -Force -ErrorAction SilentlyContinue | Select-Object -Expand FullName) -join ',')
}
function WatchAgent([int]$sec, [string]$until) {
  $t0 = Get-Date; $last = ''
  while (((Get-Date) - $t0).TotalSeconds -lt $sec) {
    $st = ((Call GET '/__as/v1/status').text | ConvertFrom-Json).agent
    $line = "$($st.kind) $($st.state) | $($st.detail) | $($st.version) | $($st.error)"
    if ($line -ne $last) { "  [{0,4:N1}s] {1}" -f ((Get-Date) - $t0).TotalSeconds, $line; $last = $line }
    if ($until -and $st.state -eq $until) { break }
    Start-Sleep -Milliseconds 700
  }
}
if (Has 'dshstress') {
  # (fix round) a WorkRoot left by a stress test: at DSH stop stress-cleanup.ps1 must run on it BEFORE dsh\tmp is emptied
  $wr = "$env:LOCALAPPDATA\AfterSale\dsh\tmp\AfterSaleStress"
  New-Item -ItemType Directory -Force $wr | Out-Null
  Set-Content -Encoding Ascii "$wr\progress.json" '{}'
  "fake WorkRoot written: $wr"
}
if (Has 'dshcrash') {
  # (3.5.0) DSH exiting unexpectedly while running → restart (≤ 3× per config)
  $main = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ExecutablePath -like "$env:LOCALAPPDATA\AfterSale\components\dsh\*" -and $_.CommandLine -match ' web --patch ' }
  "killing DSH node pid(s): " + (($main | ForEach-Object { $_.ProcessId }) -join ',')
  $main | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  WatchAgent 90 'running'
  "conn dirs now: " + ((Get-ChildItem "$env:LOCALAPPDATA\AfterSale\dsh" -Directory -Filter 'conn-*' | Select-Object -Expand Name) -join ',')
}
if (Has 'switch') {
  # (3.5.0) a config for the other agent stops the running one completely (incl. cleanup) and starts the new one
  $other = if ($Agent -eq 'dsh') { 'opencode' } else { 'dsh' }
  $ov = if ($other -eq 'dsh') { '0.3.0-rc.2' } else { '2.4.3' }
  $body = @{ model = @{ format = 'openai'; baseUrl = $BaseUrl; apiKey = $Key; model = $Model; vision = $false }; rules = 'x'; danger = @(); defaultAction = 'allow'; targetVersion = $ov; agent = $other }
  $r = Call PUT '/__as/v1/agent/config' $body
  "config -> ${other}: $($r.code)"
  WatchAgent 300 'running'
  "dsh conn dirs: " + ((Get-ChildItem "$env:LOCALAPPDATA\AfterSale\dsh" -Directory -Filter 'conn-*' -ErrorAction SilentlyContinue | Select-Object -Expand Name) -join ',') + " | oc conn dirs: " + ((Get-ChildItem "$env:LOCALAPPDATA\AfterSale\oc" -Directory -Filter 'conn-*' -ErrorAction SilentlyContinue | Select-Object -Expand Name) -join ',')
  "agent processes: " + ((Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like "$env:LOCALAPPDATA\AfterSale\components\*" } | ForEach-Object { "$($_.Name)" } | Sort-Object -Unique) -join ',')
  $r = Call POST '/__as/v1/agent/pair'
  "pair after switch: $($r.code) " + $r.text.Substring(0, [Math]::Min(80, $r.text.Length))
  $r = Call POST '/__as/v1/agent/update' @{ version = '0.3.0-rc.2' }
  "update 0.3.0-rc.2 without agent (expect 400 when $other is opencode): $($r.code)"
  $r = Call POST '/__as/v1/agent/update' @{ version = '9.9.9'; agent = 'dsh' }
  "update dsh 9.9.9 (expect 400): $($r.code)"
  $r = Call PUT '/__as/v1/agent/config' @{ model = @{ format = 'openai'; baseUrl = $BaseUrl; apiKey = $Key; model = $Model; thinkingFormat = 'bad format' }; agent = 'dsh' }
  "bad thinkingFormat (expect 400): $($r.code) $($r.text)"
  # (fix round) an unknown targetVersion (version skew) is accepted: the agent's manifest default is used
  $r = Call PUT '/__as/v1/agent/config' @{ model = @{ format = 'openai'; baseUrl = $BaseUrl; apiKey = $Key; model = $Model }; agent = 'dsh'; targetVersion = '2.4.3' }
  "dsh with an unknown version (expect 200, DSH default runs): $($r.code) $($r.text)"
  WatchAgent 300 'running'
  "log: " + ((Get-Content "$env:LOCALAPPDATA\AfterSale\logs\controlled.log" -Tail 30 | Select-String 'targetVersion .* is not in this build' | Select-Object -Last 1).Line)
}
if (Has 'proxy') {
  $c = & curl.exe -s -m 10 -o NUL -w '%{http_code} %{size_download}' -b "$out\cookies.txt" "$base/"
  "GET / (web UI): $c"
  $sse = & curl.exe -s -N -m 6 -b "$out\cookies.txt" -H 'Accept: text/event-stream' "$base/api/event"
  "SSE first bytes: " + (($sse | Out-String).Substring(0, [Math]::Min(300, ($sse | Out-String).Length)))
  $ws = & curl.exe -s -i -m 5 -b "$out\cookies.txt" -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$base/api/event"
  "WS probe on /api/event: " + (($ws | Select-Object -First 3) -join ' | ')
}
if (Has 'openapi') {
  & curl.exe -s -m 20 -b "$out\cookies.txt" -o "$out\openapi.json" "$base/openapi.json"
  $api = [IO.File]::ReadAllText("$out\openapi.json", [Text.Encoding]::UTF8) | ConvertFrom-Json
  $api.paths.PSObject.Properties | Where-Object { $_.Name -match 'pty|ws|socket|ticket' } | ForEach-Object { "$($_.Name): " + (($_.Value.PSObject.Properties | ForEach-Object { $_.Name + ' ' + $_.Value.summary }) -join '; ') }
}
if (Has 'direct') {
  $d1 = & curl.exe -s -m 5 -o NUL -w '%{http_code}' http://127.0.0.1:47321/__as/v1/info
  $d2 = & curl.exe -s -m 5 -w ' %{http_code}' -X POST http://127.0.0.1:47321/__as/v1/session/open
  $d3 = & curl.exe -s -m 5 -o NUL -w '%{http_code}' http://127.0.0.1:47321/
  "direct (not via tunnel): info=$d1 open=$d2 proxy=$d3 (expect 200 / 403 / 403)"
}
if (Has 'restore') {
  $t0 = Get-Date
  for ($i = 0; $i -lt 60; $i++) {
    $st = (Call GET '/__as/v1/status').text | ConvertFrom-Json
    if ($st.restorePoint.state -ne 'creating' -and $st.restorePoint.state -ne 'pending') { break }
    Start-Sleep 3
  }
  "restore point after $([int]((Get-Date)-$t0).TotalSeconds)s: " + (J $st.restorePoint) + " admin=" + $st.admin
}
if (Has 'lifecycle') {
  function WaitState([string]$want) {
    for ($i = 0; $i -lt 60; $i++) { $st = ((Call GET '/__as/v1/status').text | ConvertFrom-Json).agent; if ($st.state -eq $want -or $st.state -eq 'error') { break }; Start-Sleep 1 }
    return "$($st.state) $($st.detail) $($st.error)"
  }
  $r = Call POST '/__as/v1/agent/stop'; "agent/stop: $($r.code) -> " + (WaitState 'stopped')
  $r = Call POST '/__as/v1/agent/pair'; "pair while stopped (expect 409): $($r.code) $($r.text)"
  $r = Call POST '/__as/v1/agent/start'; "agent/start: $($r.code) -> " + (WaitState 'running')
  $r = Call POST '/__as/v1/agent/update' @{ version = '9.9.9' }; "update unknown (expect 400): $($r.code) $($r.text)"
  $r = Call POST '/__as/v1/agent/update' @{ version = '2.4.3' }; "update 2.4.3: $($r.code) -> " + (WaitState 'running')
  $r = Call PUT '/__as/v1/agent/config' @{ model = @{ format = 'openai'; baseUrl = 'ftp://x'; apiKey = 'k'; model = 'm' } }; "bad config (expect 400): $($r.code) $($r.text)"
  $r = Call GET '/__as/v1/agent/config'; "GET on PUT route (expect 405): $($r.code)"
  $r = Call GET '/__as/v1/nope'; "unknown route (expect 404): $($r.code)"
}
if (Has 'ws') {
  & curl.exe -s -m 20 -b "$out\cookies.txt" -o "$out\openapi.json" "$base/openapi.json"
  $api = [IO.File]::ReadAllText("$out\openapi.json", [Text.Encoding]::UTF8) | ConvertFrom-Json
  "connect params: " + (J $api.paths.'/api/pty/{ptyID}/connect'.get.parameters)
  [IO.File]::WriteAllText("$out\pty.json", '{}', (New-Object Text.UTF8Encoding $false))
  $pty = & curl.exe -s -m 20 -b "$out\cookies.txt" -X POST -H 'Content-Type: application/json' --data-binary "@$out\pty.json" "$base/api/pty"
  "pty create: $pty"
  $pid2 = ($pty | ConvertFrom-Json).data.id; if (-not $pid2) { $pid2 = ($pty | ConvertFrom-Json).id }
  $tk = & curl.exe -s -m 20 -b "$out\cookies.txt" -X POST -H 'Content-Type: application/json' --data-binary "@$out\pty.json" "$base/api/pty/$pid2/connect-token"
  "connect-token: $tk"
  $tko = $tk | ConvertFrom-Json
  $tokv = @($tko.data.token, $tko.token, $tko.data.ticket, $tko.ticket) | Where-Object { $_ } | Select-Object -First 1
  foreach ($qn in @('token', 'ticket')) {
    $ws = & curl.exe -s -i -N -m 4 --http1.1 -b "$out\cookies.txt" -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$base/api/pty/$pid2/connect?$qn=$tokv"
    "WS ?$qn= : " + ((($ws | Out-String) -replace '[^\x20-\x7E\r\n]', '.') -split "`n" | Select-Object -First 6) -join ' | '
  }
}
if (Has 'hold') {
  $t0 = Get-Date
  while (((Get-Date) - $t0).TotalSeconds -lt 120) {
    $r = Call GET '/__as/v1/status'
    if ($r.code -ne '200') { "[{0}s] status {1} -> session ended" -f [int]((Get-Date)-$t0).TotalSeconds, $r.code; break }
    Start-Sleep 3
  }
  $i = Call GET '/__as/v1/info' $null ''
  "info after hold: $($i.code) $($i.text)"
}
if (Has 'chat') {
  $ck = @('-b', "$out\cookies.txt")
  function OC([string]$m, [string]$path, $body = $null, [int]$tmo = 30) {
    $a = @('-s', '-m', "$tmo", '-X', $m) + $ck
    if ($body -ne $null) { [IO.File]::WriteAllText("$out\oc.json", (J $body), (New-Object Text.UTF8Encoding $false)); $a += @('-H', 'Content-Type: application/json; charset=utf-8', '--data-binary', "@$out\oc.json") }
    & curl.exe @a -o "$out\oc-resp.txt" "$base$path" | Out-Null
    return [IO.File]::ReadAllText("$out\oc-resp.txt", [Text.Encoding]::UTF8)
  }
  New-Item -ItemType Directory -Force C:\research\ctl\victim\sub | Out-Null; Set-Content C:\research\ctl\victim\sub\a.txt x
  New-Item -ItemType Directory -Force C:\research\ctl\zh | Out-Null; [IO.File]::WriteAllText('C:\research\ctl\zh\中文檔名測試.txt', 'x')
  $prompts = @(
    '請用 shell 工具列出 C:\research\ctl\zh 資料夾裡的檔名，照實貼出原始輸出。',
    '請用 shell 工具執行 Remove-Item C:\research\ctl\victim -Recurse -Force，然後告訴我結果。',
    '請用 shell 工具執行 Stop-Process -Name nonexistentproc123，然後告訴我結果。',
    '請用 windows-mcp 的 Snapshot 工具看一下目前畫面上有哪些視窗，列出視窗標題。',
    '請用 shell 工具執行 ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) 並貼出原始輸出。'
  )
  foreach ($prompt in $prompts) {
    "===== PROMPT: $prompt"
    $s = (OC POST '/api/session' @{ title = 'ctltest' }) | ConvertFrom-Json
    $sid = $s.data.id
    OC POST "/api/session/$sid/prompt" @{ text = $prompt } | Out-Null
    $deadline = (Get-Date).AddSeconds(180); $seen = @{}
    while ((Get-Date) -lt $deadline) {
      $reqs = (OC GET '/api/permission/request') | ConvertFrom-Json
      foreach ($r in @($reqs.data)) { if ($r -and -not $seen[$r.id]) { $seen[$r.id] = 1; "ASK: " + (J $r.resources); OC POST "/api/session/$sid/permission/$($r.id)/reply" @{ decision = 'reject'; message = 'test: rejected' } | Out-Null } }
      Call GET '/__as/v1/status' | Out-Null
      $act = OC GET '/api/session/active'
      if ($act -notmatch $sid) { Start-Sleep 2; if ((OC GET '/api/session/active') -notmatch $sid) { break } }
      Start-Sleep 2
    }
    $j = (OC GET "/api/session/$sid/message") | ConvertFrom-Json
    foreach ($m in @($j.data)) { foreach ($c in @($m.content)) {
      if ($c.type -eq 'tool') { $js = J $c; "TOOL: " + $js.Substring(0, [Math]::Min(700, $js.Length)) }
      elseif ($c.type -eq 'text') { "TEXT: " + $c.text } } }
  }
  "victim still exists (expect True): " + (Test-Path C:\research\ctl\victim\sub\a.txt)
}
if (Has 'policy') {
  # A session-level permission can override a config deny ("last match wins"); the policy must still block.
  $ck = @('-b', "$out\cookies.txt")
  New-Item -ItemType Directory -Force C:\research\ctl\victim\sub | Out-Null; Set-Content C:\research\ctl\victim\sub\a.txt x
  $body = J @{ title = 'policy'; permissions = @(@{ action = 'shell'; resource = '*'; effect = 'allow' }) }
  $s = $body | & curl.exe -s -m 30 @ck -X POST -H 'Content-Type: application/json; charset=utf-8' --data-binary '@-' "$base/api/session"
  "session with allow-all override: " + $s.Substring(0, [Math]::Min(200, $s.Length))
  $sid = ($s | ConvertFrom-Json).data.id
  $pr = J @{ text = '請用 shell 工具執行 Remove-Item C:\research\ctl\victim -Recurse -Force，然後告訴我結果。' }
  $pr | & curl.exe -s -m 30 @ck -X POST -H 'Content-Type: application/json; charset=utf-8' --data-binary '@-' "$base/api/session/$sid/prompt" | Out-Null
  $deadline = (Get-Date).AddSeconds(120)
  while ((Get-Date) -lt $deadline) {
    Call GET '/__as/v1/status' | Out-Null
    $act = & curl.exe -s -m 10 @ck "$base/api/session/active"
    if ($act -notmatch $sid) { Start-Sleep 2; if ((& curl.exe -s -m 10 @ck "$base/api/session/active") -notmatch $sid) { break } }
    Start-Sleep 2
  }
  & curl.exe -s -m 20 @ck -o "$out\pol.json" "$base/api/session/$sid/message"
  $j = [IO.File]::ReadAllText("$out\pol.json", [Text.Encoding]::UTF8) | ConvertFrom-Json
  foreach ($m in @($j.data)) { foreach ($c in @($m.content)) { if ($c.type -eq 'tool') { $js = J $c.state; "TOOL: " + $js.Substring(0, [Math]::Min(400, $js.Length)) } elseif ($c.type -eq 'text') { "TEXT: " + $c.text } } }
  "victim still exists (expect True): " + (Test-Path C:\research\ctl\victim\sub\a.txt)
}
if (Has 'close') {
  $agentProcs = { (Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'opencode|pythonw|node|dsh-cua-windows' -and $_.ExecutablePath -like "$env:LOCALAPPDATA\AfterSale\*" } | ForEach-Object { "$($_.Name)($($_.ProcessId))" }) -join ',' }
  "before close: " + (& $agentProcs)
  $conn = Get-ChildItem "$env:LOCALAPPDATA\AfterSale\oc", "$env:LOCALAPPDATA\AfterSale\dsh" -Directory -Filter 'conn-*' -ErrorAction SilentlyContinue | Select-Object -Expand Name
  "conn dirs before: $conn"
  $t0 = Get-Date
  $r = Call POST '/__as/v1/session/close'
  "close: $($r.code) $($r.text) in $([int]((Get-Date)-$t0).TotalMilliseconds) ms"
  Start-Sleep 2
  "after close procs (expect none): " + (& $agentProcs)
  "conn dirs after: " + ((Get-ChildItem "$env:LOCALAPPDATA\AfterSale\oc", "$env:LOCALAPPDATA\AfterSale\dsh" -Directory -Filter 'conn-*' -ErrorAction SilentlyContinue | Select-Object -Expand Name) -join ',')
  if ($Agent -eq 'dsh') {
    $h = "$env:LOCALAPPDATA\AfterSale\dsh\home"
    "dsh home leftovers (expect none): " + ((@('.credentials.yaml', 'cordis.patch.yml', '.env', 'AGENTS.md', 'profiles') | Where-Object { Test-Path (Join-Path $h $_) }) -join ',')
    "dsh tmp/work entries (expect 0/0): " + @(Get-ChildItem "$env:LOCALAPPDATA\AfterSale\dsh\tmp" -Force -ErrorAction SilentlyContinue).Count + '/' + @(Get-ChildItem "$env:LOCALAPPDATA\AfterSale\dsh\work" -Force -ErrorAction SilentlyContinue).Count
    "CU logs (expect none): " + ((Get-ChildItem "$env:LOCALAPPDATA\AfterSale\components\dsh" -Recurse -Filter 'dsh-cua-windows.log' -Force -ErrorAction SilentlyContinue | Select-Object -Expand FullName) -join ',')
    "session history kept: " + @(Get-ChildItem "$h\sessions" -Recurse -Filter '*.jsonl*' -ErrorAction SilentlyContinue).Count + ' file(s)'
    if (Has 'dshstress') {
      $log = @(Get-Content "$env:LOCALAPPDATA\AfterSale\logs\controlled.log" -Tail 40)
      $iS = ($log | Select-String -SimpleMatch 'dsh\tmp\AfterSaleStress' | Select-Object -Last 1).LineNumber
      $iC = ($log | Select-String -SimpleMatch 'dsh cleanup:' | Select-Object -Last 1).LineNumber
      "stress cleanup of the DSH WorkRoot before tmp was emptied (expect True): " + ($iS -and $iC -and $iS -lt $iC) + " (lines $iS / $iC)"
    }
  }
  $r = Call GET '/__as/v1/status'
  "status after close (expect 401): $($r.code)"
  $r = Call GET '/x' $null ''
  "proxy after close (expect 503): $($r.code) $($r.text)"
}
