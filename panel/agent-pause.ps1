# «Пауза агентов» в супервизоре Windows (docs/ЭКСПЛУАТАЦИЯ.md, «Пауза агентов»). Решения и файл
# паузы (runtime\pause.json) — в ядре: console-core\agent-pause.mjs через console-core\pause-cli.mjs;
# здесь — только процессы: остановить всех тем же путём, что «Остановить всех»
# (Stop-AgentRowsBounded, panel\agent-quit.ps1), сервер моделей — его командой, и после снятия
# поднимать занятых порциями. Сообщения людям в чаты агентов («на паузе», «пауза снята») шлёт
# тоже ядро — отдельным процессом, который запускает сама pause-cli.mjs
# (console-core\pause-notice.mjs): супервизор его не ждёт. Пока пауза стоит, цикл супервизора
# никого не будит: Test-FleetPaused — у каждой подсистемы, которая поднимает агентов (сон,
# будильник, сторож секретарей, расписание, просьбы таймеров, сервер моделей).

$script:pauseCli = Join-Path (Split-Path $PSScriptRoot -Parent) 'console-core\pause-cli.mjs'
$script:pauseModelCli = Join-Path (Split-Path $PSScriptRoot -Parent) 'console-core\model-server\cli.mjs'
$script:pauseCache = $null
$script:pauseCacheStamp = [DateTime]::MinValue
$script:pauseNextTick = [DateTime]::MinValue
$script:pauseEnforced = $false
$script:pauseGreeted = $false
# Кого владелец остановил, пока лаунчер ещё поднимался (процесса нет — остановить нечего): ключ →
# до какого времени останавливать, если всё-таки встанет. Новый запуск (Start-AgentFromRow) снимает.
$script:pauseLateStops = @{}
# Как часто проверять паузу: свой срок и программу — раз в 10 с, порцию подъёма — раз в 3 с.
$script:pauseTickSeconds = 3

# Файл паузы — по дате записи: читается заново, только когда изменился. Не прочитался (пишется
# прямо сейчас) — прежнее значение: пауза не мигает «снята» на полуслове.
function Get-FleetPause {
    $path = Join-Path (Get-PanelRuntimeDir) 'pause.json'
    if (-not [IO.File]::Exists($path)) { $script:pauseCache = $null; $script:pauseCacheStamp = [DateTime]::MinValue; return $null }
    $stamp = [IO.File]::GetLastWriteTimeUtc($path)
    if ($stamp -eq $script:pauseCacheStamp) { return $script:pauseCache }
    try { $script:pauseCache = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) | ConvertFrom-Json }
    catch {
        Write-SupervisorLog "pause.json: $($_.Exception.Message)"
        # Файл есть, но не прочитался (держит антивирус) и прежнего значения нет — считать паузу
        # стоящей: лишняя минута тишины дешевле, чем флот, поднятый посреди игры.
        if (-not $script:pauseCache) { $script:pauseCache = [pscustomobject]@{ state = 'paused'; since = '2000-01-01T00:00:00Z'; until = $null; program = $null } }
    }
    $script:pauseCacheStamp = $stamp   # не прочитался — один раз в журнал; следующая запись файла читается заново
    return $script:pauseCache
}

function Test-FleetPaused {
    $pause = Get-FleetPause
    return [bool]($pause -and [string]$pause.state -eq 'paused')
}

# Держит ли пауза агента: стоит сама или он ждёт своей порции подъёма (holdsAgent в ядре).
# Такого поднимает только Invoke-AgentPauseTick — не сон, не срок и не сторож секретарей.
# -OrStarting — и того, кого порция поднимает сейчас: тому, кто запишет отказ «уже запускается» как
# сбой (таймеры, расписание), нужно подождать, а не запускать вторым.
function Test-PauseHoldsAgent([string]$Key, [switch]$OrStarting) {
    $pause = Get-FleetPause
    if (-not $pause) { return $false }
    if ([string]$pause.state -eq 'paused') { return $true }
    if ([string]$pause.state -ne 'resuming') { return $false }
    $held = $(if ($OrStarting) { @('waiting', 'starting') } else { @('waiting') })
    return (@($pause.agents | Where-Object { $_ -and [string]$_.key -eq $Key -and $_.resume -and $held -contains [string]$_.status }).Count -gt 0)
}

# Владелец останавливает агентов посреди подъёма: ждущих порции и поднимающихся подъём больше не
# трогает (dismissFromResume в ядре). Возвращает имена тех, чей подъём отменён.
function Stop-PauseResumeOf([object[]]$Rows) {
    $pause = Get-FleetPause
    if (-not $pause -or [string]$pause.state -ne 'resuming') { return @() }
    $held = @($Rows | Where-Object { $_ -and (Test-PauseHoldsAgent ([string]$_.Key) -OrStarting) })
    if ($held.Count -eq 0) { return @() }
    try { $answer = Invoke-PauseCli 'dismiss' @{ keys = @($held | ForEach-Object { [string]$_.Key }) } }
    catch { Write-SupervisorLog "пауза агентов: подъём не отменён: $($_.Exception.Message)"; return @() }   # самой остановке это не мешает
    $starting = @($pause.agents | Where-Object { $_ -and [string]$_.status -eq 'starting' } | ForEach-Object { [string]$_.key })
    $names = @()
    foreach ($row in $held) {
        if (@($answer.dismissed) -notcontains [string]$row.Key) { continue }
        $names += [string]$row.Бот
        Set-AgentOperatorIntent $row $true   # порция отметку сняла: без неё его поднял бы сторож
        if ($starting -contains [string]$row.Key -and -not ((Test-RowOccupied $row) -and @(Get-RowStopTargets $row).Count -gt 0)) { $script:pauseLateStops[[string]$row.Key] = (Get-Date).AddMinutes(2) }
    }
    if ($names.Count -gt 0) { Write-SupervisorLog ('пауза агентов: подъём отменён владельцем: {0}' -f ($names -join ', ')) }
    return $names
}

# Лаунчер, открытый до остановки, всё-таки встал — остановить: решение владельца уже принято.
function Stop-PauseLateStarts {
    if ($script:pauseLateStops.Count -eq 0) { return }
    $script:processSnapshot = $null
    $fresh = @(Get-AgentStatusRows)
    foreach ($key in @($script:pauseLateStops.Keys)) {
        $row = Find-RowByKey $fresh $key
        if ($row -and (Test-RowOccupied $row)) {
            Write-SupervisorLog ('пауза агентов: {0} встал после остановки, останавливаю' -f $row.Бот)
            $result = Stop-AgentRowsBounded @($row)
            if (@($result.Failed).Count -gt 0 -and (Get-Date) -lt $script:pauseLateStops[$key]) { continue }
        }
        elseif ((Get-Date) -lt $script:pauseLateStops[$key]) { continue }
        $script:pauseLateStops.Remove($key)
    }
}

function Select-RowsNotHeldByPause([object[]]$Rows) {
    $pause = Get-FleetPause
    if (-not $pause -or [string]$pause.state -eq 'off') { return $Rows }   # каждый тик цикла: паузы обычно нет
    return @($Rows | Where-Object { $_ -and -not (Test-PauseHoldsAgent ([string]$_.Key)) })
}

# Отправка сообщений людям не доделала своего: отметке ядра больше минуты (noticesOverdue).
function Test-PauseNoticesOverdue {
    $mark = Join-Path (Get-PanelRuntimeDir) 'pause-notices.due'
    return ([IO.File]::Exists($mark) -and ((Get-Date).ToUniversalTime() - [IO.File]::GetLastWriteTimeUtc($mark)).TotalSeconds -gt 60)
}

function Invoke-PauseCli([string]$Command, $InputObject) {
    $out = Join-Path ([IO.Path]::GetTempPath()) ("panel-pause-out-{0}.json" -f [guid]::NewGuid().ToString('N'))
    $in = Join-Path ([IO.Path]::GetTempPath()) ("panel-pause-in-{0}.json" -f [guid]::NewGuid().ToString('N'))
    $savedPreference = $ErrorActionPreference
    try {
        [IO.File]::WriteAllText($in, (ConvertTo-Json -InputObject $InputObject -Depth 8 -Compress), (New-Object Text.UTF8Encoding $false))
        $ErrorActionPreference = 'Continue'
        $null = & node $script:pauseCli $Command --input $in --json-out $out 2>$null
        $ErrorActionPreference = $savedPreference
        if (-not (Test-Path -LiteralPath $out)) { throw (Get-PanelText 'ps.timers.no_node') }
        $result = [IO.File]::ReadAllText($out, [Text.Encoding]::UTF8) | ConvertFrom-Json
        if ($result.error) { throw [string]$result.error }
        $script:pauseCacheStamp = [DateTime]::MinValue   # файл паузы мог измениться — перечитать
        return $result
    }
    finally {
        $ErrorActionPreference = $savedPreference
        foreach ($file in @($in, $out)) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }
    }
}

# Строка флота для ядра (agent-pause.mjs rememberAgent): что агент делал до паузы. Фоновая
# работа — команды рабочих потомков (оболочки, python, ffmpeg), как их видит сон.
function ConvertTo-PauseRow($Row, [hashtable]$Table) {
    $background = @()
    if ((Test-RowAlive $Row) -and $Table) {
        $background = @(Get-BackgroundWorkProcesses ([int]$Row.ProcessId) $Table | ForEach-Object {
            $text = [string]$_.CommandLine
            if (-not $text) { $text = [string]$_.Name }
            $text
        })
    }
    return [ordered]@{
        key = [string]$Row.Key; kind = [string]$Row.Kind; id = (Get-RowAgentId $Row); name = [string]$Row.Бот
        state = [string]$Row.StateCode; alive = [bool](Test-RowAlive $Row); background = @($background)
        chats = @(@($Row.Chats) | Where-Object { $_ } | ForEach-Object { [ordered]@{ key = [string]$_.key; state = [string]$_.state } })
    }
}

# Команда pause: on, off, until:<ISO>, program:<имя>.
function Invoke-AgentPause([string]$Value, [object[]]$Rows) {
    if ($Value -eq '' -and (Test-FleetPaused)) { $Value = 'off' }   # клавиша консоли — переключить
    if ($Value -eq 'off') {
        $answer = Invoke-PauseCli 'off' @{}
        if (-not $answer.ended) { return (New-PanelActionResult $false (Get-PanelText 'pause.answer.not_paused')) }
        $script:pauseNextTick = Get-Date   # подъём — со следующего тика, не через 3 с
        Write-SupervisorLog ('пауза агентов снята владельцем; поднимаются: {0}' -f $answer.view.toResume)
        return (New-PanelActionResult $true (Get-PanelText 'pause.answer.off' @{ count = $answer.view.toResume; limit = 12 }) 1500)
    }
    if (Test-FleetPaused) { return (New-PanelActionResult $false (Get-PanelText 'pause.error.already')) }
    # Строки команды могли устареть: агент, поднятый секунду назад, иначе пережил бы паузу.
    $script:processSnapshot = $null
    $Rows = @(Get-AgentStatusRows)
    $usable = @($Rows | Where-Object { -not $_.Problem })
    $table = Get-AgentProcessSnapshotTable
    # Записано до остановки: супервизор, упавший посреди, поднимется уже на паузе.
    $state = Invoke-PauseCli 'on' @{ value = $Value; rows = @($usable | ForEach-Object { ConvertTo-PauseRow $_ $table }) }
    $alive = @($usable | Where-Object { Test-RowOccupied $_ })
    Write-SupervisorLog ('пауза агентов: останавливаю {0}' -f $alive.Count)
    $failed = @()
    if ($alive.Count -gt 0) {
        $result = Stop-AgentRowsBounded $alive -ByPause -OnProgress {
            param($Done, $Total, $Waiting)
            if (((Get-Date) - $script:lastPublishAt).TotalSeconds -lt 2) { return }
            Publish-PanelStatus $script:latestRows (Get-PanelText 'pause.notice.stopping' @{ done = $Done; total = $Total })
        }
        $failed = @($result.Failed)
    }
    $script:pauseNextTick = Get-Date   # остановленных отмечает ближайший тик
    $models = ''
    try { $models = Stop-PauseModelServer } catch { $models = ' ' + (Get-PanelText 'pause.answer.models_not_stopped'); Write-SupervisorLog "пауза агентов: сервер моделей: $($_.Exception.Message)" }
    $key = $(if ($state.view.until) { 'pause.answer.on_until' } elseif ($state.view.program) { 'pause.answer.on_program' } else { 'pause.answer.on' })
    $time = $(if ($state.view.until) { ([datetime]$state.view.until).ToLocalTime().ToString('HH:mm') } else { '' })
    $message = (Get-PanelText $key @{ count = $alive.Count; time = $time; program = [string]$state.view.program }) + $models
    if ($failed.Count -gt 0) {
        $message += ' ' + (Get-PanelText 'pause.answer.not_stopped' @{ names = (@($failed | ForEach-Object { '{0} ({1})' -f $_.Name, $_.Reason }) -join '; ') })
        return (New-PanelActionResult $false $message 1500)
    }
    return (New-PanelActionResult $true $message 1500)
}

# Сервер моделей держит модель в памяти видеокарты — на паузе его нет. Включённый, он поднимется
# сам после снятия (Invoke-ModelServerEnsure). Чужой сервер (Ollama, LM Studio) не трогается.
function Stop-PauseModelServer {
    $configPath = Join-Path (Get-AgentConsoleHome) 'model-server\config.json'
    if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { return '' }
    $out = Join-Path ([IO.Path]::GetTempPath()) ("panel-pause-models-{0}.json" -f [guid]::NewGuid().ToString('N'))
    $savedAgent = $env:AGENT_CONSOLE_AGENT_ID
    $savedPreference = $ErrorActionPreference
    try {
        $env:AGENT_CONSOLE_AGENT_ID = $null
        $ErrorActionPreference = 'Continue'
        $null = & node $script:pauseModelCli 'stop' '--json-out' $out 2>$null
        if (-not (Test-Path -LiteralPath $out)) { throw 'node: model server CLI gave no answer' }
        $result = [IO.File]::ReadAllText($out, [Text.Encoding]::UTF8) | ConvertFrom-Json
        if ($result.error) { throw [string]$result.error }
        if ($result.stopped) { return ' ' + (Get-PanelText 'pause.answer.models_stopped') }
        return ''
    }
    finally {
        $env:AGENT_CONSOLE_AGENT_ID = $savedAgent
        $ErrorActionPreference = $savedPreference
        Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue
    }
}

# Тик паузы — из цикла супервизора: свой конец паузы (срок, закрытая программа) и порции
# подъёма после снятия. Возвращает строку уведомления или ''.
function Invoke-AgentPauseTick([object[]]$Rows) {
    if ((Get-Date) -lt $script:pauseNextTick) { return '' }
    $script:pauseNextTick = (Get-Date).AddSeconds($script:pauseTickSeconds)
    Stop-PauseLateStarts
    $pause = Get-FleetPause
    if (-not $pause) { return '' }
    # Досказать людям: первый тик — то, что не успел прежний супервизор; отметка — не доделала отправка.
    $overdue = Test-PauseNoticesOverdue
    if (-not $script:pauseGreeted -or $overdue) {
        $script:pauseGreeted = $true
        try { $null = Invoke-PauseCli 'announce' @{ retry = $overdue } } catch { Write-SupervisorLog "пауза агентов: сообщения: $($_.Exception.Message)" }
    }
    if ([string]$pause.state -eq 'paused') {
        # Первую минуту паузы — добрать тех, чей подъём уже шёл (вкладка открыта до паузы, лаунчер
        # встал после остановки); после запуска супервизора — тех, кого пауза останавливала
        # (супервизор упал посреди остановки). Позже живой агент — запущенный владельцем кнопкой.
        $early = ((Get-Date) - [datetime]$pause.since).TotalSeconds -lt 60
        $first = -not $script:pauseEnforced
        $script:pauseEnforced = $true
        if ($early -or $first) {
            $listed = @($pause.agents | ForEach-Object { [string]$_.key })
            $script:processSnapshot = $null
            $Rows = @(Get-AgentStatusRows)
            $late = @($Rows | Where-Object { -not $_.Problem -and (Test-RowOccupied $_) -and ($early -or $listed -contains [string]$_.Key) })
            if ($late.Count -gt 0) {
                Write-SupervisorLog ('пауза агентов: поднялись во время остановки, останавливаю: {0}' -f (@($late | ForEach-Object { $_.Бот }) -join ', '))
                $null = Stop-AgentRowsBounded $late -ByPause
            }
        }
        # Отметить остановленных: им в чат уйдёт «на паузе». Остановленный только что ($late)
        # отметится на следующем тике.
        $up = @($Rows | Where-Object { Test-RowAlive $_ } | ForEach-Object { [string]$_.Key })
        if (@($pause.agents | Where-Object { $_ -and $_.stopped -eq $false -and $up -notcontains [string]$_.key }).Count -gt 0) {
            try { $null = Invoke-PauseCli 'stopped' @{ up = $up } } catch { Write-SupervisorLog "пауза агентов: остановленные: $($_.Exception.Message)" }
        }
        if (-not $pause.until -and -not $pause.program) { return '' }
        $script:pauseNextTick = (Get-Date).AddSeconds(10)
        $running = $null
        if ($pause.program) {
            $name = ([string]$pause.program) -replace '\.exe$', ''
            $running = [bool](Get-Process -Name $name -ErrorAction SilentlyContinue)
        }
        $auto = Invoke-PauseCli 'auto' @{ programRunning = $running }
        if (-not $auto.end) { return '' }
        $script:pauseNextTick = Get-Date
        Write-SupervisorLog ('пауза агентов кончилась сама: {0}' -f $auto.end)
        return (Get-PanelText ('pause.notice.ended_' + [string]$auto.end))
    }
    if ([string]$pause.state -ne 'resuming') { return '' }
    # Строки цикла могли устареть на секунды: живость и запуск — по свежим, иначе поднятый
    # считался бы лежащим (и запускался второй раз), а лежащий — поднятым.
    $script:processSnapshot = $null
    $Rows = @(Get-AgentStatusRows)
    $up = @($Rows | Where-Object { Test-RowAlive $_ } | ForEach-Object { [ordered]@{ key = [string]$_.Key; state = [string]$_.StateCode; channel = [bool]$_.ChannelUp } })
    $step = Invoke-PauseCli 'step' @{ up = $up }
    $started = @()
    foreach ($item in @($step.start)) {
        $row = Find-RowByKey $Rows ([string]$item.key)
        if (-not $row) { $null = Invoke-PauseCli 'failed' @{ key = [string]$item.key }; continue }
        try {
            Set-AgentOperatorIntent $row $false
            if (-not (Test-RowAlive $row)) { Start-AgentFromRow $row -Unattended }
            $started += [string]$row.Бот
        }
        catch {
            # Замок держит лаунчер: агента уже поднял кто-то другой. Это удача, а не «не поднялся»;
            # уйдёт этот лаунчер, не поднявшись, — агента через две минуты поднимет сам подъём.
            # Решает вид отказа, а не новый взгляд на замок: лаунчер мог уйти сразу после отказа.
            if (Test-AgentLockedError $_) { $started += [string]$row.Бот; continue }
            Write-SupervisorLog ('пауза агентов: {0} не поднят: {1}' -f $row.Бот, $_.Exception.Message)
            $null = Invoke-PauseCli 'failed' @{ key = [string]$item.key }
        }
    }
    if ($step.done) { Write-SupervisorLog 'пауза агентов: подъём закончен' }
    if ($started.Count -gt 0) { return (Get-PanelText 'pause.notice.resuming' @{ names = ($started -join ', ') }) }
    return ''
}
