# Пауза агентов в супервизоре Windows (panel/agent-pause.ps1) — исполнением, с настоящим ядром
# (console-core/pause-cli.mjs) на временном каталоге консоли и подменённым пультом: кто
# остановлен, что на паузе никто не поднимается, что после снятия поднимаются занятые и
# секретарь — порциями, а простаивавший спит, что бот агента пишет владельцу «на паузе» и «пауза
# снята» по разу (поддельный Bot API). Плюс код супервизора (launch-all.ps1 и его модули): каждая подсистема, которая
# поднимает агентов, спрошена о паузе.
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
$panelDir = Join-Path (Split-Path $PSScriptRoot -Parent) 'panel'
$root = New-TestTempDir 'ac-pause'
$savedHome = $env:AGENT_CONSOLE_HOME
$env:AGENT_CONSOLE_HOME = Join-Path $root 'home'
New-Item -ItemType Directory -Force -Path $env:AGENT_CONSOLE_HOME | Out-Null
$savedEnv = @{}
foreach ($name in 'AGENT_CONSOLE_CLAUDE_CHANNELS', 'AGENT_CONSOLE_CODEX_CHANNELS', 'AGENT_CONSOLE_SECRETARY_HOME', 'AGENT_CONSOLE_TEST', 'AGENT_CONSOLE_TELEGRAM_API') { $savedEnv[$name] = [Environment]::GetEnvironmentVariable($name) }
$env:AGENT_CONSOLE_CLAUDE_CHANNELS = Join-Path $root 'claude'
$env:AGENT_CONSOLE_CODEX_CHANNELS = Join-Path $root 'codex'
$env:AGENT_CONSOLE_SECRETARY_HOME = Join-Path $root 'secretary'
$env:AGENT_CONSOLE_TEST = '1'
$botApi = $null
. (Join-Path $panelDir 'agent-config.ps1')
Set-PanelLanguageOverride 'ru'
. (Join-Path $panelDir 'agent-status.ps1')   # потеря канала — настоящая (Test-ChannelLossConfirmed)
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
function Test-RowOccupied($Row) { return (Test-RowAlive $Row) }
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
$script:startFails = @{}
$script:locked = @{}
function Start-AgentFromRow($Row) {
    if ($script:locked[[string]$Row.Key]) {
        $failure = New-Object InvalidOperationException 'замок держит лаунчер'
        $failure.Data['LiverAgentLocked'] = $true
        throw $failure
    }
    if ($script:startFails[[string]$Row.Key]) { throw 'не запускается' }
    $script:started += [string]$Row.Key
}
# Лаунчер, державший замок, ушёл сразу после отказа: второй взгляд на замок сказал бы «свободен».
function Test-AgentInstanceLockHeld([string]$StateDir) { return $false }
function Set-SecretaryOperatorIntent($Row, [bool]$Stopped) { if ($Row.Kind -eq 'secretary') { $script:intents += ('{0}:{1}' -f $Row.Key, $Stopped) } }
function Publish-PanelStatus { }
$script:deafSince = @{}
function Get-AgentStatusRows {
    # Канал — как в настоящих строках (supervisor-rows.ps1): сразу фактом, в состояние — с выдержкой.
    foreach ($row in @($script:allRows | Where-Object { $_.Deaf })) {
        $row.ChannelUp = $false
        $row.StateCode = $(if (Test-ChannelLossConfirmed $script:deafSince ([string]$row.Key) $false (Get-Date)) { 'no-channel' } else { 'idle' })
    }
    return $script:allRows
}

function New-Row([string]$Key, [string]$State, [int]$ProcessId) {
    $script:alive[$Key] = $true
    [pscustomobject]@{ Key = $Key; Kind = $Key.Split(':')[0]; Бот = $Key.Split(':')[1]; StateCode = $State; ProcessId = $ProcessId; Chats = $null; Problem = $null; Dir = $Key; ChannelUp = $true; Deaf = $false }
}

function Write-TestFile([string]$Path, [string]$Text) {
    New-Item -ItemType Directory -Force -Path (Split-Path $Path -Parent) | Out-Null
    [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding $false))
}
# Дождаться события (до 60 с), а не паузы: $true — случилось.
function Wait-Until([scriptblock]$Condition) {
    $deadline = (Get-Date).AddSeconds(60)
    while ((Get-Date) -lt $deadline) {
        if (& $Condition) { return $true }
        Start-Sleep -Milliseconds 100
    }
    return $false
}
function Get-BotCalls {
    try { return @([IO.File]::ReadAllText((Join-Path $root 'calls.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json | ForEach-Object { $_ }) } catch { return @() }
}
# Отправка — отдельный процесс: сказано Count и замок отпущен.
function Wait-BotCalls([int]$Count) {
    # Замок снят и отметки «есть несказанное» нет — отправка закончила.
    $left = @('lock', 'due') | ForEach-Object { Join-Path $env:AGENT_CONSOLE_HOME ('runtime\pause-notices.' + $_) }
    return (Wait-Until { (Get-BotCalls).Count -ge $Count -and @($left | Where-Object { Test-Path -LiteralPath $_ }).Count -eq 0 })
}
function Read-PauseState { return ([IO.File]::ReadAllText((Join-Path $env:AGENT_CONSOLE_HOME 'runtime\pause.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json) }
function Invoke-TickNow { $script:pauseNextTick = [DateTime]::MinValue; return (Invoke-AgentPauseTick $script:allRows) }

try {
    # Два агента реестра с токеном и личкой владельца; у остальных строк бота нет.
    Write-TestFile (Join-Path $env:AGENT_CONSOLE_HOME 'settings.json') '{"language":"ru"}'
    $agents = @('busy', 'quiet')
    Write-TestFile (Join-Path $env:AGENT_CONSOLE_HOME 'config.json') (ConvertTo-Json -Depth 5 -InputObject ([ordered]@{
        version = 1; projects = @(@{ id = 'p'; name = 'P'; workDir = (Join-Path $root 'work') })
        agents = @($agents | ForEach-Object { @{ id = $_; engine = 'claude'; project = 'p'; purpose = $_ } })
    }))
    foreach ($id in $agents) {
        Write-TestFile (Join-Path $env:AGENT_CONSOLE_CLAUDE_CHANNELS "$id\access.json") '{"dmPolicy":"allowlist","allowFrom":["1001"],"groups":{}}'
        Write-TestFile (Join-Path $env:AGENT_CONSOLE_CLAUDE_CHANNELS "$id\.env") ("TELEGRAM_BOT_TOKEN=12345678:{0}`n" -f $id.PadRight(35, 'A'))
    }
    $script = Join-Path $PSScriptRoot 'helpers\fake-bot-api-process.mjs'
    $botApi = Start-Process (Get-Command node).Source -WindowStyle Hidden -PassThru -ArgumentList ('"{0}" "{1}"' -f $script, $root)
    if (-not (Wait-Until { Test-Path -LiteralPath (Join-Path $root 'url.txt') })) { throw 'поддельный Bot API не поднялся' }
    $env:AGENT_CONSOLE_TELEGRAM_API = [IO.File]::ReadAllText((Join-Path $root 'url.txt'))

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

    $state = [IO.File]::ReadAllText((Join-Path $env:AGENT_CONSOLE_HOME 'runtime\pause.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
    Assert-True 'тик отметил всех остановленных' (@($state.agents | Where-Object { -not $_.stopped }).Count -eq 0) ($state.agents | ConvertTo-Json -Compress)
    $null = Wait-BotCalls 2
    $calls = @(Get-BotCalls)
    Assert-True 'бот каждого остановленного написал владельцу «на паузе»' ($calls.Count -eq 2 -and @($calls | Where-Object { $_.method -eq 'sendMessage' -and $_.chat_id -eq '1001' -and $_.text -match '^⚙️ Панель: Агент на паузе' }).Count -eq 2) ($calls | ConvertTo-Json -Compress)
    Assert-True 'и каждый — своим ботом' (@($calls | ForEach-Object { $_.token } | Sort-Object -Unique).Count -eq 2)

    $off = Invoke-AgentPause 'off' $all
    Assert-True 'снята' ($off.Ok -and $off.Message -match 'Поднимаются занятые до паузы: 3') $off.Message
    $script:pauseNextTick = [DateTime]::MinValue
    $notice = Invoke-AgentPauseTick $all
    Assert-True 'поднимаются занятый, фоновый и секретарь; простаивавший спит' ((@($script:started | Sort-Object) -join ',') -eq 'claude:busy,codex:bg,secretary:sec') ($script:started -join ',')
    Assert-True 'секретарю снята отметка «остановлен оператором»' ($script:intents -contains 'secretary:sec:False') ($script:intents -join ',')
    Assert-True 'уведомление называет поднятых' ($notice -match 'busy') $notice
    foreach ($key in $script:started) { $script:alive[$key] = $true }
    $startedOnce = $script:started.Count
    # Поднявшимся считается проработавший 10 с — тики идут, пока пауза не закончится.
    $null = Wait-Until { $script:pauseNextTick = [DateTime]::MinValue; $null = Invoke-AgentPauseTick $all; (Get-FleetPause).state -eq 'off' }
    Assert-True 'пока проверяется, что поднялись, второй раз не запускаются' ($script:started.Count -eq $startedOnce) ($script:started -join ',')
    $null = Wait-BotCalls 4
    $calls = @(Get-BotCalls)
    $texts = @{}
    foreach ($call in @($calls | Select-Object -Skip 2)) { $texts[([string]$call.token).Split(':')[1].TrimEnd('A')] = [string]$call.text }
    Assert-True 'после снятия: занятый «продолжает работу», простаивавший «ждёт», по разу' ($calls.Count -eq 4 -and $texts['busy'] -match 'продолжает работу' -and $texts['quiet'] -match 'был свободен') ($calls | ConvertTo-Json -Compress)
    Assert-True 'все поднялись — пауза закончена' (-not (Test-FleetPaused) -and ((Get-FleetPause).state -eq 'off'))
    Assert-True 'снимать нечего — отказ' (-not (Invoke-AgentPause 'off' $all).Ok)

    Write-Host 'Кто уже запущен и кто не слышит Telegram:' -ForegroundColor Cyan
    $busy = $rows[0]
    $fails = New-Row 'codex:broken' 'working' 205
    $script:allRows = @($busy, $fails)
    $null = Invoke-AgentPause 'on' $script:allRows
    $null = Invoke-TickNow
    $null = Wait-BotCalls 5
    $null = Invoke-AgentPause 'off' $script:allRows
    Assert-True 'ждущего порции держит пауза: сон, срок и сторож его не поднимают' ((Test-PauseHoldsAgent 'claude:busy') -and @(Select-RowsNotHeldByPause $script:allRows).Count -eq 0)
    # Обоих Start-AgentFromRow не поднял: у busy замок держит уже поднятый лаунчер, у broken — никого.
    $script:startFails = @{ 'codex:broken' = $true }
    $script:locked = @{ 'claude:busy' = $true }
    $null = Invoke-TickNow
    $state = Read-PauseState
    Assert-True 'лаунчер уже поднят — это не «не запустился»' (($state.agents | Where-Object key -eq 'claude:busy').status -eq 'starting') ($state | ConvertTo-Json -Compress -Depth 5)
    Assert-True 'не поднялся вовсе — «не запустился»' (($state.agents | Where-Object key -eq 'codex:broken').status -eq 'failed')
    Assert-True 'поднятого порцией пауза больше не держит' (-not (Test-PauseHoldsAgent 'claude:busy'))
    Assert-True 'но таймер и расписание второй раз его не запускают' (Test-PauseHoldsAgent 'claude:busy' -OrStarting)

    # Процесс поднялся, а канала нет: работает дольше 10 с, но «продолжает» не говорится.
    $script:alive['claude:busy'] = $true
    $busy.Deaf = $true
    $null = Invoke-TickNow
    $state = Read-PauseState
    ($state.agents | Where-Object key -eq 'claude:busy').upSince = (Get-Date).ToUniversalTime().AddSeconds(-20).ToString('o')
    [IO.File]::WriteAllText((Join-Path $env:AGENT_CONSOLE_HOME 'runtime\pause.json'), ($state | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding $false))
    $null = Invoke-TickNow
    $state = Read-PauseState
    Assert-True 'без канала ещё не поднят' ($state.state -eq 'resuming') ($state | ConvertTo-Json -Compress -Depth 5)
    $script:deafSince['claude:busy'] = (Get-Date).AddSeconds(-31)   # выдержка потери канала вышла
    $null = Invoke-TickNow
    $state = Read-PauseState
    Assert-True 'выдержка вышла — «без канала»' ($state.state -eq 'off' -and ($state.agents | Where-Object key -eq 'claude:busy').upState -eq 'no-channel') ($state | ConvertTo-Json -Compress -Depth 5)
    $null = Wait-BotCalls 6
    $calls = @(Get-BotCalls)
    Assert-True 'владельцу сказано, что работать не может' ($calls.Count -eq 6 -and $calls[5].text -match 'работать пока не может: без канала') ($calls | ConvertTo-Json -Compress)

    # Отправка не доделала: отметка старше минуты — тик просит снова, и ядро её разбирает.
    $mark = Join-Path $env:AGENT_CONSOLE_HOME 'runtime\pause-notices.due'
    [IO.File]::WriteAllText($mark, '{"tries":0}')
    $null = Invoke-TickNow
    Assert-True 'свежую отметку тик не трогает' (Test-Path -LiteralPath $mark)
    [IO.File]::SetLastWriteTimeUtc($mark, [DateTime]::UtcNow.AddMinutes(-2))
    $null = Invoke-TickNow
    Assert-True 'говорить нечего — старая отметка снята' (-not (Test-Path -LiteralPath $mark))

    Write-Host 'Владелец остановил посреди подъёма:' -ForegroundColor Cyan
    $script:locked = @{}; $script:startFails = @{}; $busy.Deaf = $false
    $script:allRows = @($busy, (New-Row 'secretary:sec' 'online' 204))
    $script:alive['claude:busy'] = $true
    $busy.StateCode = 'working'
    $busy.ChannelUp = $true
    $null = Invoke-AgentPause 'on' $script:allRows
    $null = Invoke-TickNow
    $null = Wait-BotCalls 7
    $null = Invoke-AgentPause 'off' $script:allRows
    $script:started = @(); $script:stopped = @(); $script:intents = @()
    Assert-True 'ждущий порции: подъём отменён' ((@(Stop-PauseResumeOf @($script:allRows[1])) -join ',') -eq 'sec')
    Assert-True 'секретарь — в резерве' (($script:intents -join ',') -eq 'secretary:sec:True') ($script:intents -join ',')
    $null = Invoke-TickNow
    Assert-True 'порция поднимает только остальных' (($script:started -join ',') -eq 'claude:busy') ($script:started -join ',')
    Assert-True 'поднимаемый: подъём отменён, ждать некого' ((@(Stop-PauseResumeOf @($script:allRows)) -join ',') -eq 'busy' -and (Read-PauseState).state -eq 'off')
    $script:alive['claude:busy'] = $true   # лаунчер, открытый до остановки, всё-таки встал
    $null = Invoke-TickNow
    Assert-True 'вставший после остановки остановлен' (($script:stopped -join ',') -eq 'claude:busy') ($script:stopped -join ',')
    $script:alive['claude:busy'] = $true   # а этого запустил уже владелец
    $null = Invoke-TickNow
    Assert-True 'запущенный потом не трогается' ($script:stopped.Count -eq 1 -and $script:started.Count -eq 1)
    Assert-True 'вне подъёма отменять нечего' (@(Stop-PauseResumeOf $script:allRows).Count -eq 0)

    Assert-True 'клавиша консоли без значения — включить' ((Invoke-AgentPause '' @()).Ok -and (Test-FleetPaused))
    Assert-True 'та же клавиша снова — снять' ((Invoke-AgentPause '' @()).Ok -and -not (Test-FleetPaused))

    Write-Host 'Супервизор: на паузе не будит ни одна подсистема:' -ForegroundColor Cyan
    $text = Get-SupervisorText (Split-Path $panelDir -Parent)
    foreach ($guard in @(
            @('сон', 'if (-not (Test-FleetPaused)) { $sleepNotice = Update-AgentSleep (Select-RowsNotHeldByPause $activeRows)'),
            @('будильник сбоя API', "if (Test-FleetPaused) { '' } else { Invoke-AgentAutoWake"),
            @('сторож секретарей', "if (Test-FleetPaused) { '' } else { Invoke-SecretaryWatch (Select-RowsNotHeldByPause `$newRows)"),
            @('просьбы таймеров', "Where-Object { `$_.Kind -ne 'start' -or -not (Test-PauseHoldsAgent ([string]`$_.Row.Key) -OrStarting) }"),
            @('сбор расписания', '$script:scheduleNextSweep -and -not (Test-FleetPaused)'),
            @('доставка расписания', 'if (-not (Test-FleetPaused)) { $deliveryNotice = Invoke-ScheduleDelivery'),
            @('доставка расписания посреди подъёма', 'if (Test-PauseHoldsAgent ([string]$row.Key) -OrStarting) { continue }'),
            @('сервер моделей', '$script:modelServerNextEnsure -and -not (Test-FleetPaused)'),
            @('старт супервизора', '$startupCandidates | Where-Object { -not (Test-PauseHoldsAgent $_.Key) }'),
            @('«Остановить»', '$lifted = @(Stop-PauseResumeOf @($Row))'),
            @('«Остановить всех»', '$lifted = @(Stop-PauseResumeOf $Rows)'),
            @('команда pause', "'pause' { return (Invoke-AgentPause `$Value `$Rows) }"),
            @('тик паузы', 'Invoke-AgentPauseTick $rows'))) {
        Assert-True ('спрошена пауза: {0}' -f $guard[0]) ($text.Contains($guard[1]))
    }
}
finally {
    if ($botApi) { Stop-Process -Id $botApi.Id -Force -ErrorAction SilentlyContinue; $null = $botApi.WaitForExit(30000) }
    $env:AGENT_CONSOLE_HOME = $savedHome
    foreach ($name in $savedEnv.Keys) { [Environment]::SetEnvironmentVariable($name, $savedEnv[$name]) }
    if (-not (Remove-TestTempDir $root)) { $script:failed++ }
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed)
if ($failed -gt 0) { exit 1 }
