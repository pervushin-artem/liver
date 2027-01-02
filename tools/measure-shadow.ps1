# Цена сверки супервизора Windows с решателем на Node (panel\supervisor-shadow.ps1): проход строк PowerShell
# без неё, прибавка к нему (отправка запроса и сравнение ответа — на потоке супервизора), время и процессор
# решателя на проход и его память. Рядом — голый node: разница с решателем и есть то, чего стоил бы тот же
# код внутри уже работающего процесса. Шаг checks.yml «Measure shadow»; только отчёт — валит лишь
# неверный ответ: расхождение, сбой решателя (код 1).
#
#   powershell -File tools\measure-shadow.ps1 [-Agents 20,60] [-Passes <число>] [-Others <посторонних процессов>]
#
# Мир — временный, с включённой 2FA и одобренным доступом каждого; два проекта закрыты друг от друга. Из
# каждых десяти агентов: пять Claude работают (окно, claude.exe, плагин), два спят, один — роутер «сессия на
# чат» с чатами, два Codex лежат и требуют изоляции; на весь флот — один секретарь. На каждом проходе один
# транскрипт растёт и сменяется один посторонний процесс. Снимок процессов подставной.
param([int[]]$Agents = @(20, 60), [int]$Passes = 40, [int]$Others = 250)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent
. (Join-Path $repoRoot 'tests\helpers\SupervisorSource.ps1')
. (Join-Path $repoRoot 'tests\helpers\ShadowAnswer.ps1')
$utf8 = New-Object Text.UTF8Encoding $false
$culture = [Globalization.CultureInfo]::InvariantCulture

$script:processes = @{}
# Держится, пока идёт проход, — как у супервизора: ответ решателя узнают по самому снимку.
function Get-ProcessSnapshot {
    if (-not $script:processSnapshot -or (Get-Date) -ge $script:processSnapshotHoldUntil) { $script:processSnapshot = [pscustomobject]@{ CapturedAt = (Get-Date); ById = $script:processes } }
    return $script:processSnapshot
}
function Test-AgentInstanceLockHeld([string]$StateDir) { return $false }
function Add-Process([int]$Id, [int]$Parent, [string]$Name, [string]$CommandLine) {
    $script:processes[$Id] = [pscustomobject]@{ ProcessId = $Id; ParentProcessId = $Parent; Name = $Name; CommandLine = $CommandLine; CreationDate = (Get-Date).AddMinutes(-5); WorkingSetSize = [long]0; PrivatePageCount = [long]0 }
}
function Get-Median([double[]]$Values) { $sorted = @($Values | Sort-Object); return $sorted[[int][Math]::Floor($sorted.Count / 2)] }
function Add-Turn([string]$Path) {
    [IO.File]::AppendAllText($Path, ('{{"type":"assistant","timestamp":"{0}","message":{{"content":[{{"type":"tool_use","name":"Bash"}}]}}}}' -f (ConvertTo-IsoTime (Get-Date))) + "`n", $utf8)
}

# Состояние, которое заводит launch-all.ps1.
$claudeLauncher = Join-Path $repoRoot 'agents\claude\launch.ps1'
$codexLauncher = Join-Path $repoRoot 'agents\codex\launch.ps1'
$codexLegacyLauncher = Join-Path $repoRoot 'agents\codex\launch-telegram-agent.ps1'
$secretaryLauncher = Join-Path $repoRoot 'agents\secretary\launch.ps1'
$consoleHostStart = Join-Path $repoRoot 'console-host\start.mjs'
$launchGraceSeconds = 120
$wakeMaxAttempts = 3
$Once = $false

function Measure-Fleet([int]$Count) {
    $root = Join-Path ([IO.Path]::GetTempPath()) ('liver-shadow-{0}' -f [guid]::NewGuid().ToString('N'))
    try {
        foreach ($name in 'home', 'claude', 'codex', 'secretary') { $null = New-Item -ItemType Directory -Force -Path (Join-Path $root $name) }
        $env:AGENT_CONSOLE_HOME = Join-Path $root 'home'
        $env:AGENT_CONSOLE_CLAUDE_CHANNELS = Join-Path $root 'claude'
        $env:AGENT_CONSOLE_CODEX_CHANNELS = Join-Path $root 'codex'
        $env:AGENT_CONSOLE_SECRETARY_HOME = Join-Path $root 'secretary'
        $env:USERPROFILE = $root
        $claudeRoot = Get-ClaudeChannelsRoot
        $codexRoot = Get-CodexChannelsRoot
        $secretaryRoot = Get-SecretaryRoot
        $claudeProjectsRoot = Join-Path $root '.claude\projects'
        $null = New-Item -ItemType Directory -Force -Path (Join-Path $claudeProjectsRoot 'p')
        $script:processes = @{}
        for ($i = 0; $i -lt $Others; $i++) { Add-Process (100000 + $i) 4 'svchost.exe' ('C:\Windows\system32\svchost.exe -k netsvcs -p -s Service{0}' -f $i) }
        Add-Process 900 4 'WindowsTerminal.exe' 'WindowsTerminal.exe'
        $entries = @()
        $transcripts = @()
        $routers = @()
        $codexToken = ConvertTo-SecureString '123456:measure' -AsPlainText -Force | ConvertFrom-SecureString   # супервизор его расшифровывает
        $shell = '"powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "{0}" {1}'
        foreach ($project in 'p', 'q') { $null = New-Item -ItemType Directory -Force -Path (Join-Path $root "work\$project") }
        $null = New-Item -ItemType Directory -Force -Path (Join-Path $root '.codex')
        [IO.File]::WriteAllText((Join-Path $root '.codex\config.toml'), "[windows]`nsandbox = `"elevated`"`n", $utf8)
        for ($i = 0; $i -lt $Count; $i++) {
            $id = 'agent{0}' -f $i
            $role = @('works', 'works', 'works', 'works', 'works', 'sleeps', 'sleeps', 'router', 'codex', 'codex')[$i % 10]
            $entry = [ordered]@{ id = $id; engine = $(if ($role -eq 'codex') { 'codex' } else { 'claude' }); project = @('p', 'q')[$i % 2]; purpose = 'measure' }
            if ($role -eq 'router') { $entry.chatRouting = [ordered]@{ mode = 'per-chat' } }
            $entries += $entry
            $dir = $(if ($role -eq 'codex') { Get-CodexAgentStateDir $id } else { Join-Path $env:AGENT_CONSOLE_CLAUDE_CHANNELS $id })
            $null = New-Item -ItemType Directory -Force -Path $dir
            [IO.File]::WriteAllText((Join-Path $dir 'access.json'), '{"dmPolicy":"allowlist","allowFrom":["42"],"groups":{}}', $utf8)
            if ($role -eq 'codex') { [IO.File]::WriteAllText((Join-Path $dir 'token.dpapi'), $codexToken, $utf8); continue }
            [IO.File]::WriteAllText((Join-Path $dir '.env'), "TELEGRAM_BOT_TOKEN=123456:measure`n", $utf8)
            $first = 2000 + 10 * $i
            if ($role -eq 'router') {
                Add-Process $first 900 'powershell.exe' ($shell -f $claudeLauncher, "-AgentId $id")
                Add-Process ($first + 1) $first 'node.exe' ('"node.exe" "{0}"' -f (Join-Path $repoRoot 'claude-router\router.mjs'))
                $null = New-Item -ItemType Directory -Force -Path (Join-Path $dir 'router')
                $routers += @{ Path = (Join-Path $dir 'router\status.json'); Pid = $first + 1 }
                continue
            }
            $session = '00000000-0000-4000-8000-{0:d12}' -f $i
            $transcript = Join-Path $claudeProjectsRoot "p\$session.jsonl"
            [IO.File]::WriteAllText((Join-Path $dir 'session.id'), $session, $utf8)
            Add-Turn $transcript
            if ($role -eq 'sleeps') { continue }
            $transcripts += $transcript
            Add-Process $first 900 'powershell.exe' ($shell -f $claudeLauncher, "-AgentId $id")
            Add-Process ($first + 1) $first 'claude.exe' '"claude.exe"'
            Add-Process ($first + 2) ($first + 1) 'bun.exe' '"bun.exe" run'
            [IO.File]::WriteAllText((Join-Path $dir 'bot.pid'), [string]($first + 2), $utf8)
        }
        $secretary = Join-Path $env:AGENT_CONSOLE_SECRETARY_HOME 'sec'
        $null = New-Item -ItemType Directory -Force -Path $secretary
        [IO.File]::WriteAllText((Join-Path $secretary 'secretary.json'), '{"token":"123456:measure","draftMode":true}', $utf8)
        [IO.File]::WriteAllText((Join-Path $secretary 'bridge.pid'), '90001', $utf8)
        Add-Process 90000 900 'powershell.exe' ($shell -f $secretaryLauncher, ('-AgentDir "{0}"' -f $secretary))
        Add-Process 90001 90000 'node.exe' ('"node.exe" "{0}" "{1}"' -f (Join-Path $repoRoot 'secretary-bridge\bridge.mjs'), $secretary)
        $projects = @(foreach ($project in 'p', 'q') { [ordered]@{ id = $project; workDir = (Join-Path $root "work\$project"); isolated = $true } })
        [IO.File]::WriteAllText((Join-Path $env:AGENT_CONSOLE_HOME 'config.json'), (ConvertTo-Json -Depth 5 -InputObject ([ordered]@{ version = 1; projects = $projects; agents = $entries })), $utf8)
        $approved = & node (Join-Path $repoRoot 'tools\measure-shadow-guard.mjs')
        if ($LASTEXITCODE) { throw "guard: $approved" }

        foreach ($name in 'probeFailed', 'agentTokens', 'agentTokenMissAt', 'launchRequestedAt', 'channelLostAt', 'trustProbe', 'transcriptCache', 'activityCache', 'wakeState', 'secretaryWatch', 'supervisorProblems', 'accessBlocked', 'lockHeldSince', 'agentSeenAt') { Set-Variable -Scope Script -Name $name -Value @{} }
        $script:sleepEnabled = $true
        $script:sleepState = New-SleepState
        $script:sleepConfig = Get-SupervisorSleepConfig
        $script:codeChangedAt = $null
        $script:registryNotice = ''
        $script:publishedNotice = ''
        $script:processSnapshotHoldUntil = [DateTime]::MinValue
        $script:agentConfig = Read-AgentConsoleConfig
        $script:registryStamp = Get-RegistryStamp
        $script:claudeBots = @(Get-ClaudeBotsFromConfig $script:agentConfig)
        $script:codexBots = @(Get-CodexBotsFromConfig $script:agentConfig)
        $script:secretaryBots = @(Get-SecretaryBots)

        $script:shadow = New-SupervisorShadow
        $rowsMs = @(); $sendMs = @(); $compareMs = @(); $partMs = @()
        $cpuAt = $null
        # Что меняется в мире к каждому проходу.
        $move = {
            param([int]$Pass)
            Add-Turn $transcripts[$Pass % $transcripts.Count]
            foreach ($router in $routers) { [IO.File]::WriteAllText($router.Path, ('{{"pid":{0},"updatedAt":"{1}","chats":[{{"key":"dm-1","state":"working","lastActivity":"{1}"}},{{"key":"dm-2","state":"idle","lastActivity":"2026-12-01T10:00:00.000Z"}}]}}' -f $router.Pid, (ConvertTo-IsoTime (Get-Date))), $utf8) }
            $script:processes.Remove(200000 + $Pass - 1)
            Add-Process (200000 + $Pass) 4 'other.exe' 'C:\Program Files\Other\other.exe --background'
        }
        for ($pass = 0; $pass -le $Passes; $pass++) {
            & $move $pass
            $clock = [Diagnostics.Stopwatch]::StartNew()
            $rows = @(Get-AgentStatusRows)
            $rowsAt = $clock.Elapsed.TotalMilliseconds
            Send-ShadowPass $rows
            $sentAt = $clock.Elapsed.TotalMilliseconds
            $asked = $script:shadow.Passes
            while ($script:shadow.Process -and -not $script:shadow.Read.IsCompleted) { Start-Sleep -Milliseconds 1 }
            $clock.Restart()
            Receive-ShadowAnswer
            if ($script:shadow.Passes -ne $asked + 1) { throw "pass ${pass}: no answer" }
            if ($pass -eq 0) { $first = '{0:0} ms start and send, {1:0} ms answer' -f ($sentAt - $rowsAt), $script:shadow.Load; $cpuAt = $script:shadow.Process.TotalProcessorTime; continue }
            $rowsMs += $rowsAt; $sendMs += $sentAt - $rowsAt; $compareMs += $clock.Elapsed.TotalMilliseconds; $partMs += [double]$script:shadow.Load
        }
        if ($rows.Count -ne $Count + 1) { throw "rows: $($rows.Count), expected $($Count + 1)" }
        $states = (@($rows | Group-Object StateCode | Sort-Object Name | ForEach-Object { '{0} {1}' -f $_.Name, $_.Count }) -join ', ')
        if (@($rows | Where-Object { $_.StateCode -notin @('working', 'idle', 'sleeping', 'online') }).Count) { throw "states: $states" }
        $wrong = @($script:shadow.Counts.GetEnumerator() | ForEach-Object { '{0} x{1} ({2}: {3} / {4})' -f $_.Key, $_.Value.Count, $_.Value.Agent, $_.Value.Mine, $_.Value.Theirs })
        if ($wrong.Count) { throw ('differences: ' + ($wrong -join '; ')) }
        # Те же проходы со строками по ответу решателя ($script:nodeDecides.Rows): время — только потока супервизора.
        $aheadMs = @()
        $script:nodeDecides = @{ Rows = $true }
        $script:latestRows = $rows
        $script:shadow.AheadSeconds = 20
        for ($pass = $Passes + 1; $pass -le 2 * $Passes; $pass++) {
            & $move $pass
            $clock.Restart()
            $due = Get-Date
            if (-not (Test-NodeRowsAwaited $due)) { throw "pass ${pass}: not asked" }
            $askMs = $clock.Elapsed.TotalMilliseconds
            while ($script:shadow.Process -and -not $script:shadow.Read.IsCompleted) { Start-Sleep -Milliseconds 1 }
            $clock.Restart()
            $null = Test-NodeRowsAwaited $due
            $rows = @(Get-AgentStatusRows)
            Send-ShadowPass $rows
            $aheadMs += $askMs + $clock.Elapsed.TotalMilliseconds
            $script:latestRows = $rows
            if (@($rows | Where-Object { -not $_.FromNode }).Count) { throw "pass ${pass}: rows not by the answer" }
        }
        $part = $script:shadow.Process
        $part.Refresh()
        $cpu = ($part.TotalProcessorTime - $cpuAt).TotalMilliseconds / (2 * $Passes)
        return [string]::Format($culture, 'shadow: {0} agents ({11}), {1} processes: PowerShell pass {2:0.0} ms, shadow adds {3:0.0} ms (send {4:0.0}, compare {5:0.0}); decider answers in {6:0.0} ms, {7:0.0} ms CPU per pass, working set {8:0} MB, own (private) memory {9:0} MB; PowerShell pass with rows by the decider {12:0.0} ms (ask, answer, rows, compare); first pass: {10}',
            $Count, $script:processes.Count, (Get-Median $rowsMs), ((Get-Median $sendMs) + (Get-Median $compareMs)), (Get-Median $sendMs), (Get-Median $compareMs), (Get-Median $partMs), $cpu, ($part.WorkingSet64 / 1MB), ($part.PrivateMemorySize64 / 1MB), $first, $states, (Get-Median $aheadMs))
    }
    finally {
        Stop-SupervisorShadow
        $script:nodeDecides = $null
        Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$saved = @{}
foreach ($name in 'AGENT_CONSOLE_HOME', 'AGENT_CONSOLE_CLAUDE_CHANNELS', 'AGENT_CONSOLE_CODEX_CHANNELS', 'AGENT_CONSOLE_SECRETARY_HOME', 'USERPROFILE') { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
try {
    $lines = @(foreach ($count in $Agents) { Measure-Fleet $count })
    $bare = Start-ScrubbedProcess (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source '-e "process.stdin.resume()"' -NoWindow -Piped
    try {
        Start-Sleep -Seconds 2
        $bare.Refresh()
        $lines += [string]::Format($culture, 'shadow: bare node: working set {0:0} MB, own (private) memory {1:0} MB', ($bare.WorkingSet64 / 1MB), ($bare.PrivateMemorySize64 / 1MB))
    }
    finally { $bare.Kill() }
    $lines | ForEach-Object { Write-Output $_ }
    if ($env:GITHUB_STEP_SUMMARY) { [IO.File]::AppendAllText($env:GITHUB_STEP_SUMMARY, "`n" + (($lines | ForEach-Object { "- $_" }) -join "`n") + "`n", $utf8) }
}
catch { Write-Output "shadow measure failed: $($_.Exception.Message) $($_.InvocationInfo.PositionMessage)"; exit 1 }
finally { foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) } }
