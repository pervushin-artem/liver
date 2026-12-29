# Пауза агентов в супервизоре Windows (panel/agent-pause.ps1) — исполнением, с настоящим ядром
# (console-core/pause-cli.mjs) на временном каталоге консоли и подменённым пультом: кто
# остановлен, что на паузе никто не поднимается, что после снятия поднимаются занятые и
# секретарь — порциями, а простаивавший спит. Плюс код супервизора (launch-all.ps1 и его модули): каждая подсистема, которая
# поднимает агентов, спрошена о паузе.
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
$panelDir = Join-Path (Split-Path $PSScriptRoot -Parent) 'panel'
$root = New-TestTempDir 'ac-pause'
$savedHome = $env:AGENT_CONSOLE_HOME
$env:AGENT_CONSOLE_HOME = Join-Path $root 'home'
New-Item -ItemType Directory -Force -Path $env:AGENT_CONSOLE_HOME | Out-Null
. (Join-Path $panelDir 'agent-config.ps1')
Set-PanelLanguageOverride 'ru'
function Get-PanelRuntimeDir { return (Join-Path (Get-AgentConsoleHome) 'runtime') }
. (Join-Path $panelDir 'agent-pause.ps1')

$failed = 0
$passed = 0
function Assert-True([string]$Name, [bool]$Condition, [string]$Details = '') {
    if ($Condition) { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}{1}" -f $Name, $(if ($Details) { ": $Details" } else { '' })) -ForegroundColor Red }
}

# Подмены пульта: живые — по таблице $script:alive; остановка и запуск — в журнал вызовов.
$script:alive = @{}
$script:stopped = @()
$script:started = @()
$script:intents = @()
$script:lastPublishAt = Get-Date
$script:latestRows = @()
function Write-SupervisorLog([string]$Text) { }
function New-PanelActionResult([bool]$Ok, [string]$Message, [int]$RefreshMs = 700) { return [pscustomobject]@{ Ok = $Ok; Message = $Message } }
function Find-RowByKey([object[]]$Rows, [string]$Key) { return ($Rows | Where-Object { [string]$_.Key -eq $Key } | Select-Object -First 1) }
function Test-RowAlive($Row) { return [bool]$script:alive[[string]$Row.Key] }
function Get-RowAgentId($Row) { return ([string]$Row.Key).Split(':')[1] }
function Get-AgentProcessSnapshotTable { return @{} }
function Get-BackgroundWorkProcesses([int]$ProcessId, [hashtable]$Table) {
    if ($ProcessId -eq 202) { return @([pscustomobject]@{ Name = 'python.exe'; CommandLine = 'python render.py' }) }
    return @()
}
function Stop-AgentRowsBounded([object[]]$Rows, [scriptblock]$OnProgress) {
    foreach ($row in $Rows) { $script:stopped += [string]$row.Key; $script:alive.Remove([string]$row.Key) }
    return [pscustomobject]@{ Stopped = @($Rows | ForEach-Object { $_.Бот }); Failed = @() }
}
function Start-AgentFromRow($Row) { $script:started += [string]$Row.Key }
function Set-SecretaryOperatorIntent($Row, [bool]$Stopped) { if ($Row.Kind -eq 'secretary') { $script:intents += ('{0}:{1}' -f $Row.Key, $Stopped) } }
function Publish-PanelStatus { }
function Get-AgentStatusRows { return $script:allRows }

function New-Row([string]$Key, [string]$State, [int]$ProcessId) {
    $script:alive[$Key] = $true
    [pscustomobject]@{ Key = $Key; Kind = $Key.Split(':')[0]; Бот = $Key.Split(':')[1]; StateCode = $State; ProcessId = $ProcessId; Chats = $null; Problem = $null }
}

try {
    Write-Host 'Пауза: остановка, тишина, снятие порциями:' -ForegroundColor Cyan
    $rows = @(
        (New-Row 'claude:busy' 'working' 201),
        (New-Row 'codex:bg' 'idle' 202),
        (New-Row 'claude:quiet' 'idle' 203),
        (New-Row 'secretary:sec' 'online' 204)
    )
    $sleeping = [pscustomobject]@{ Key = 'claude:asleep'; Kind = 'claude'; Бот = 'asleep'; StateCode = 'sleeping'; ProcessId = 0; Chats = $null; Problem = $null }
    $all = @($rows) + @($sleeping)
    $script:allRows = $all
    Assert-True 'до паузы — не на паузе' (-not (Test-FleetPaused))
    $result = Invoke-AgentPause 'on' $all
    Assert-True 'пауза включена' ($result.Ok) $result.Message
    Assert-True 'ответ — по-русски, сколько остановлено' ($result.Message -match 'остановлено 4') $result.Message
    Assert-True 'остановлены все живые, спящий не тронут' ((@($script:stopped | Sort-Object) -join ',') -eq 'claude:busy,claude:quiet,codex:bg,secretary:sec') ($script:stopped -join ',')
    Assert-True 'Test-FleetPaused видит паузу' (Test-FleetPaused)
    $state = [IO.File]::ReadAllText((Join-Path $env:AGENT_CONSOLE_HOME 'runtime\pause.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
    $bg = $state.agents | Where-Object key -eq 'codex:bg'
    Assert-True 'фоновая работа запомнена с командой' ($bg.was -eq 'background' -and @($bg.background)[0] -eq 'python render.py') ($bg | ConvertTo-Json -Compress)
    Assert-True 'второе включение — отказ' (-not (Invoke-AgentPause 'on' $all).Ok)

    $script:pauseNextTick = [DateTime]::MinValue
    Assert-True 'на паузе тик никого не поднимает' ((Invoke-AgentPauseTick $all) -eq '' -and $script:started.Count -eq 0)

    $off = Invoke-AgentPause 'off' $all
    Assert-True 'снята' ($off.Ok -and $off.Message -match 'Поднимаются занятые до паузы: 3') $off.Message
    $script:pauseNextTick = [DateTime]::MinValue
    $notice = Invoke-AgentPauseTick $all
    Assert-True 'поднимаются занятый, фоновый и секретарь; простаивавший спит' ((@($script:started | Sort-Object) -join ',') -eq 'claude:busy,codex:bg,secretary:sec') ($script:started -join ',')
    Assert-True 'секретарю снята отметка «остановлен оператором»' ($script:intents -contains 'secretary:sec:False') ($script:intents -join ',')
    Assert-True 'уведомление называет поднятых' ($notice -match 'busy') $notice
    foreach ($key in $script:started) { $script:alive[$key] = $true }
    $script:pauseNextTick = [DateTime]::MinValue
    $null = Invoke-AgentPauseTick $all
    Assert-True 'все поднялись — пауза закончена' (-not (Test-FleetPaused) -and ((Get-FleetPause).state -eq 'off'))
    Assert-True 'снимать нечего — отказ' (-not (Invoke-AgentPause 'off' $all).Ok)
    Assert-True 'клавиша консоли без значения — включить' ((Invoke-AgentPause '' @()).Ok -and (Test-FleetPaused))
    Assert-True 'та же клавиша снова — снять' ((Invoke-AgentPause '' @()).Ok -and -not (Test-FleetPaused))

    Write-Host 'Супервизор: на паузе не будит ни одна подсистема:' -ForegroundColor Cyan
    $text = Get-SupervisorText (Split-Path $panelDir -Parent)
    foreach ($guard in @(
            @('сон', 'if (-not (Test-FleetPaused)) { $sleepNotice = Update-AgentSleep'),
            @('будильник сбоя API', "if (Test-FleetPaused) { '' } else { Invoke-AgentAutoWake"),
            @('сторож секретарей', "if (Test-FleetPaused) { '' } else { Invoke-SecretaryWatch"),
            @('просьбы таймеров', "Where-Object { `$_.Kind -ne 'start' -or -not (Test-FleetPaused) }"),
            @('сбор расписания', '$script:scheduleNextSweep -and -not (Test-FleetPaused)'),
            @('доставка расписания', 'if (-not (Test-FleetPaused)) { $deliveryNotice = Invoke-ScheduleDelivery'),
            @('сервер моделей', '$script:modelServerNextEnsure -and -not (Test-FleetPaused)'),
            @('старт супервизора', 'if (-not (Test-FleetPaused)) { Select-StartupLaunchSet'),
            @('команда pause', "'pause' { return (Invoke-AgentPause `$Value `$Rows) }"),
            @('тик паузы', 'Invoke-AgentPauseTick $rows'))) {
        Assert-True ('спрошена пауза: {0}' -f $guard[0]) ($text.Contains($guard[1]))
    }
}
finally {
    $env:AGENT_CONSOLE_HOME = $savedHome
    if (-not (Remove-TestTempDir $root)) { $script:failed++ }
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed)
if ($failed -gt 0) { exit 1 }
