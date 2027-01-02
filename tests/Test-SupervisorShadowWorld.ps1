# Сквозной случай сверки: супервизор и настоящий решатель на Node живут в одном мире и на одном проходе решают
# расписание, таймеры и сон. Решения супервизора — его же функциями (Invoke-ScheduleSweep с ядром на Node,
# Invoke-PanelTimersSync, Update-AgentSleep с New-SupervisorSleepActions); подменено только внешнее: снимок
# процессов, остановка и запуск агента, демон таймеров. Сначала обе стороны согласны; потом супервизор трижды
# решает неверно — и каждый раз это видно с первого прохода.
. (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')
. (Join-Path $PSScriptRoot 'helpers\ShadowAnswer.ps1')
$repoRoot = Split-Path $PSScriptRoot -Parent

$passed = 0
$failed = 0
function Assert-Equal([string]$Name, $Actual, $Expected) {
    if ("$Actual" -ceq "$Expected") { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}: ждали '{1}', получили '{2}'" -f $Name, $Expected, $Actual) -ForegroundColor Red }
}

$utf8 = New-Object Text.UTF8Encoding $false
$now = Get-Date
$script:processes = @{}
# Держится, пока идёт проход, — как у супервизора: ответ решателя узнают по самому снимку.
function Get-ProcessSnapshot {
    if (-not $script:processSnapshot -or (Get-Date) -ge $script:processSnapshotHoldUntil) { $script:processSnapshot = [pscustomobject]@{ CapturedAt = (Get-Date); ById = $script:processes } }
    return $script:processSnapshot
}
function Get-AgentProcessSnapshotTable { return $script:processes }
function Test-AgentInstanceLockHeld([string]$StateDir) { return $false }
function Add-Process([int]$Id, [int]$Parent, [string]$Name, [string]$CommandLine) {
    $script:processes[$Id] = [pscustomobject]@{ ProcessId = $Id; ParentProcessId = $Parent; Name = $Name; CommandLine = $CommandLine; CreationDate = $now.AddMinutes(-600); WorkingSetSize = [long]0; PrivatePageCount = [long]0 }
}
function Write-WorldFile([string]$Path, [string]$Text) {
    $null = New-Item -ItemType Directory -Force -Path (Split-Path $Path -Parent)
    [IO.File]::WriteAllText($Path, $Text, $utf8)
}
function New-Record([string]$Type, [int]$MinutesAgo, [object[]]$Content) {
    return (ConvertTo-Json -Compress -Depth 8 -InputObject ([ordered]@{ type = $Type; timestamp = (ConvertTo-IsoTime $now.AddMinutes(-$MinutesAgo)); message = @{ content = @($Content) } })) + "`n"
}

# Что супервизор сделал бы снаружи.
function Stop-AgentFromRow($Row, [switch]$Drain) {
    $script:stopped += [string]$Row.Key
    foreach ($id in -1, 0, 1) { $script:processes.Remove([int]$Row.ProcessId + $id) }
}
function Invoke-PanelActionSafely { param($Action, $Row) $script:acted += "$Action $($Row.Key)"; return [pscustomobject]@{ Ok = $true; Message = ''; Quit = $false; Locked = $false } }
function Invoke-TimersCli([string[]]$Arguments, $InputObject = $null) {
    if ($Arguments[0] -ne 'panel-sync') { return [pscustomobject]@{ ok = $true } }
    return [pscustomobject]@{ startRequests = @([pscustomobject]@{ agent = 'down' }, [pscustomobject]@{ agent = 'cron' }); stale = @() }
}

# Состояние, которое заводит launch-all.ps1.
$claudeLauncher = Join-Path $repoRoot 'agents\claude\launch.ps1'
$codexLauncher = Join-Path $repoRoot 'agents\codex\launch.ps1'
$codexLegacyLauncher = Join-Path $repoRoot 'agents\codex\launch-telegram-agent.ps1'
$secretaryLauncher = Join-Path $repoRoot 'agents\secretary\launch.ps1'
$consoleHostStart = Join-Path $repoRoot 'console-host\start.mjs'
$durableScheduleCli = Join-Path $repoRoot 'console-core\durable-schedule.mjs'
$launchGraceSeconds = 120
$wakeMaxAttempts = 3
$Once = $false

# Мир: cron — задание подошло; free — простаивает дольше срока; job — то же, но с фоновым процессом;
# letter — то же, но письмо таймера ждёт; down — лежит, демон таймеров просит поднять.
# -NodeRows — строки по ответу решателя (переключатель $script:nodeDecides.Rows включён).
function Invoke-World([scriptblock]$Broken, [switch]$NodeRows) {
    $root = New-TestTempDir 'ac-shadow-world'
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
        $script:processes = @{}
        $script:stopped = @(); $script:acted = @()
        Add-Process 900 4 'WindowsTerminal.exe' 'WindowsTerminal.exe'
        $entries = @()
        $number = 0
        foreach ($id in 'cron', 'free', 'job', 'letter', 'down') {
            $number++
            $entries += [ordered]@{ id = $id; engine = 'claude'; project = 'p'; purpose = 'world' }
            $dir = Join-Path $claudeRoot $id
            $session = '00000000-0000-4000-8000-{0:d12}' -f $number
            Write-WorldFile (Join-Path $dir '.env') "TELEGRAM_BOT_TOKEN=123456:world`n"
            Write-WorldFile (Join-Path $dir 'session.id') $session
            $text = ''
            if ($id -eq 'cron') {
                $text += New-Record 'assistant' 700 @(@{ type = 'tool_use'; id = 'toolu_C'; name = 'CronCreate'; input = @{ cron = '* * * * *'; prompt = 'check'; recurring = $true } })
                $text += New-Record 'user' 700 @(@{ type = 'tool_result'; tool_use_id = 'toolu_C'; content = 'Scheduled recurring task 9f01ab22 (* * * * *).' })
            }
            $text += New-Record 'assistant' $(if ($id -eq 'cron') { 10 } else { 45 }) @(@{ type = 'text'; text = 'ok' })
            Write-WorldFile (Join-Path $claudeProjectsRoot "p\$session.jsonl") $text
            if ($id -eq 'down') { continue }
            $first = 2000 + 10 * $number
            Add-Process $first 900 'powershell.exe' ('"powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "{0}" -AgentId {1}' -f $claudeLauncher, $id)
            Add-Process ($first + 1) $first 'claude.exe' '"claude.exe"'
            Add-Process ($first + 2) ($first + 1) 'bun.exe' '"bun.exe" run'
            if ($id -eq 'job') { Add-Process ($first + 3) ($first + 1) 'python.exe' 'python job.py' }
            Write-WorldFile (Join-Path $dir 'bot.pid') ([string]($first + 2))
        }
        Write-WorldFile (Join-Path $env:AGENT_CONSOLE_HOME 'timers\inbox\letter\1.json') '{"id":"e1","agent":"letter","prompt":"x"}'
        Write-WorldFile (Join-Path $env:AGENT_CONSOLE_HOME 'config.json') (ConvertTo-Json -Depth 5 -InputObject ([ordered]@{ version = 1; projects = @([ordered]@{ id = 'p'; workDir = $root }); agents = $entries }))

        foreach ($name in 'probeFailed', 'agentTokens', 'agentTokenMissAt', 'launchRequestedAt', 'channelLostAt', 'trustProbe', 'transcriptCache', 'activityCache', 'wakeState', 'secretaryWatch', 'supervisorProblems', 'accessBlocked', 'lockHeldSince', 'agentSeenAt', 'schedulePending', 'scheduleUnmarked', 'timerInputs') { Set-Variable -Scope Script -Name $name -Value @{} }
        $script:sleepEnabled = $true
        $script:sleepState = New-SleepState
        $script:sleepConfig = Get-SupervisorSleepConfig
        $script:sleepActions = New-SupervisorSleepActions
        $script:sleepActions.StartProbe = { param($token) $null }   # сети в наборе нет
        $script:codeChangedAt = $null
        $script:codeCheckNext = [DateTime]::MaxValue
        $script:scheduleTimeZone = 'UTC'
        $script:registryNotice = ''
        $script:publishedNotice = ''
        $script:processSnapshotHoldUntil = [DateTime]::MinValue
        $script:agentConfig = Read-AgentConsoleConfig
        $script:registryStamp = Get-RegistryStamp
        $script:claudeBots = @(Get-ClaudeBotsFromConfig $script:agentConfig)
        $script:codexBots = @(Get-CodexBotsFromConfig $script:agentConfig)
        $script:secretaryBots = @(Get-SecretaryBots)

        Start-SupervisorShadow $true
        if ($Broken) { . $Broken }
        $script:nodeDecides = @{ Rows = [bool]$NodeRows }
        $script:latestRows = @()
        $pass = { if ($NodeRows) { Get-AheadRows } else { Get-AgentStatusRows } }
        $rows = @(& $pass)
        $script:latestRows = $rows
        Send-ShadowPass $rows
        Wait-ShadowAnswer
        # Один тик цикла launch-all.ps1: сон, расписание, таймеры.
        $null = Update-AgentSleep $rows
        $null = Invoke-ScheduleSweep $rows
        $null = Invoke-PanelTimersSync $rows
        $asked = @{ Schedule = $script:shadow.Schedule; Timers = $script:shadow.Timers; Done = @($script:shadow.Done) }
        $rows = @(& $pass)
        Send-ShadowPass $rows
        Wait-ShadowAnswer
        return [pscustomobject]@{
            FromNode = @($rows | Where-Object { $_.FromNode }).Count
            Passes = $script:shadow.Passes; Faults = (@($script:shadow.Faults.Keys) -join ' '); Asked = $asked; Stopped = ($script:stopped -join ' '); Acted = ($script:acted -join ' ')
            Kinds = (@($script:shadow.Counts.GetEnumerator() | ForEach-Object { '{0} x{1}' -f $_.Key, $_.Value.Count } | Sort-Object) -join '; ')
            Busy = $(if ($script:shadow.Counts['sleep-busy']) { '{0} {1}' -f $script:shadow.Counts['sleep-busy'].Agent, $script:shadow.Counts['sleep-busy'].Theirs })
            Counts = (@($script:shadow.Counts.GetEnumerator() | ForEach-Object { '{0} x{1} {2}: {3} / {4}' -f $_.Key, $_.Value.Count, $_.Value.Agent, $_.Value.Mine, $_.Value.Theirs } | Sort-Object) -join '; ')
        }
    }
    finally {
        Stop-SupervisorShadow
        $script:shadow = $null
        $script:nodeDecides = $null
        if (-not (Remove-TestTempDir $root)) { $script:failed++ }
    }
}

$saved = @{}
foreach ($name in 'AGENT_CONSOLE_HOME', 'AGENT_CONSOLE_CLAUDE_CHANNELS', 'AGENT_CONSOLE_CODEX_CHANNELS', 'AGENT_CONSOLE_SECRETARY_HOME', 'USERPROFILE') { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
try {
    Write-Host 'Обе стороны решают одно и то же:' -ForegroundColor Cyan
    $same = Invoke-World
    Assert-Equal 'усыплён только свободный' $same.Stopped 'claude:free'
    Assert-Equal 'к сроку — задание' (@($same.Asked.Schedule.Due['claude:cron']) -join ' ') 'toolu_C'
    Assert-Equal 'лежащего поднять, у живого просьбу снять' ('{0} {1}; {2}' -f ($same.Asked.Timers.Actions['down'] -join '+'), ($same.Asked.Timers.Actions['cron'] -join '+'), $same.Acted) 'start clear; start claude:down'
    Assert-Equal 'решатель спрошен обо всём' ('{0} {1}' -f $same.Passes, ((@($same.Asked.Done) | ForEach-Object { $_.do }) -join ',')) '2 reset,sleep'
    Assert-Equal 'сбоев нет' $same.Faults ''
    Assert-Equal 'расхождений нет' $same.Counts ''
    Assert-Equal 'строки — свои' $same.FromNode 0

    Write-Host 'Строки — по ответу решателя, решения те же:' -ForegroundColor Cyan
    $node = Invoke-World -NodeRows
    Assert-Equal 'все строки второго прохода' $node.FromNode 5
    Assert-Equal 'усыплён тот же, подняты те же' ('{0}; {1}' -f $node.Stopped, $node.Acted) ('{0}; {1}' -f $same.Stopped, $same.Acted)
    Assert-Equal 'два вопроса на два прохода, сбоев и расхождений нет' ('{0} {1} {2}' -f $node.Passes, $node.Faults, $node.Counts) '2  '

    Write-Host 'Супервизор решает неверно — видно с первого раза:' -ForegroundColor Cyan
    $blind = {
        function Test-AgentPendingWork($Row) { return $false }                       # не видит письма — усыпит занятого
        function Resolve-PanelTimerActions($Sync, $Rows, $IsAlive) { return @() }   # не видит просьбы поднять
        function Invoke-DurableScheduleCli([string]$Command, $InputObject) {        # не видит задания
            return [pscustomobject]@{ ok = $true; agents = @($InputObject.agents | ForEach-Object { [pscustomobject]@{ dir = $_.dir; known = $true; error = ''; firable = @() } }) }
        }
    }
    foreach ($byNode in $false, $true) {
        $wrong = Invoke-World $blind -NodeRows:$byNode
        $whose = $(if ($byNode) { 'строки решателя' } else { 'свои строки' })
        Assert-Equal "${whose}: сбоев нет" $wrong.Faults ''
        Assert-Equal "${whose}: задание, сон занятого и две просьбы таймеров" $wrong.Kinds 'schedule x1; sleep-busy x1; timers x2'
        Assert-Equal "${whose}: кто усыплён и чем он был занят" $wrong.Busy 'claude:letter pending'
    }
}
catch {
    $script:failed++
    Write-Host ('  ПРОВАЛ набора: {0} ({1})' -f $_.Exception.Message, $_.InvocationInfo.PositionMessage) -ForegroundColor Red
}
finally { foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) } }

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed) -ForegroundColor $(if ($failed) { 'Red' } else { 'Green' })
if ($failed) { exit 1 }
