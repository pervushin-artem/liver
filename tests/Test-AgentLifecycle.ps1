# Жизненный цикл агента на стороне супервизора Windows (panel\launch-all.ps1), то, что
# должно совпадать со службой Linux и macOS (console-core/service):
# - сон гасит роутер чатов Claude («сессия на чат») мягко — просьбой router\stop.request,
#   как мост Codex, а не убийством дерева посреди хода;
# - задание по расписанию, к которому агент не поднимается, не повторяет запуск каждый тик
#   цикла и говорит об отказе один раз;
# - цикл супервизора не держит процессор: тик без экрана — 250 мс, проверки тика без
#   конвейеров, отсутствие токена не читается с диска на каждом тике.
# Весь набор идёт с включённой сверкой (supervisor-shadow.ps1) и живым решателем на Node: её входы стоят
# внутри сна, расписания и таймеров и не должны менять их поведения.
# Функции — настоящие (tests\helpers\SupervisorSource.ps1), вокруг — подмены.
. (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\ChildText.ps1')   # Wait-ChildText: ответ дочернего процесса
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
Set-PanelLanguageOverride 'ru'

$failed = 0
$passed = 0
function Assert-True([string]$Name, [bool]$Condition, [string]$Details = '') {
    if ($Condition) { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}{1}" -f $Name, $(if ($Details) { ": $Details" } else { '' })) -ForegroundColor Red }
}

function Test-PauseHoldsAgent([string]$Key, [switch]$OrStarting) { return $false }   # паузы агентов здесь нет
$script:supervisorProblems = @{}
$script:consoleInputs = New-ConsoleInputQueue

$root = New-TestTempDir 'ac-lifecycle'
$savedShadowHome = $env:AGENT_CONSOLE_HOME
$env:AGENT_CONSOLE_HOME = Join-Path $root 'shadow-home'
Start-SupervisorShadow $true
$null = Start-ShadowPart (Get-Date)
try {
    Write-Host 'Сон гасит роутер чатов мягко:' -ForegroundColor Cyan
    $script:killed = @()
    function global:Stop-AgentTrees([object[]]$Targets, [scriptblock]$OnWait) { $script:killed += @($Targets | ForEach-Object { $_.Root }); return @{} }
    $live = $PID   # живой процесс вместо роутера: снятие подменено, трогать его некому
    $dir = Join-Path $root 'chat-bot'
    New-Item -ItemType Directory -Force -Path (Join-Path $dir 'router') | Out-Null
    $row = [pscustomobject]@{ Провайдер = 'Claude'; Бот = 'chat-bot'; Dir = $dir; ProcessId = $live; ProcessIds = @($live); ChatRouter = $true }
    Stop-AgentFromRow $row -Drain
    $request = Join-Path $dir 'router\stop.request'
    Assert-True 'роутеру — просьба router\stop.request (drain)' ((Test-Path -LiteralPath $request) -and ([IO.File]::ReadAllText($request) -like 'drain *'))
    Assert-True 'дерево роутера не убито: начатые ходы доводятся' ($script:killed.Count -eq 0) ($script:killed -join ',')
    Remove-Item -LiteralPath $request -Force
    Stop-AgentFromRow $row
    Assert-True 'кнопка «Остановить» (без -Drain) гасит сразу' (($script:killed -join ',') -eq "$live" -and -not (Test-Path -LiteralPath $request))
    $script:killed = @()
    $shared = [pscustomobject]@{ Провайдер = 'Claude'; Бот = 'shared'; Dir = $dir; ProcessId = $live; ProcessIds = @($live); ChatRouter = $false }
    Stop-AgentFromRow $shared -Drain
    Assert-True 'общий режим Windows: сон гасит сессию, как раньше (решение «простаивает» принято панелью)' (($script:killed -join ',') -eq "$live" -and -not (Test-Path -LiteralPath $request))

    Write-Host 'Задание по расписанию, к которому агент не поднимается:' -ForegroundColor Cyan
    $scheduleGiveUpMinutes = 15
    $scheduleRelaunchSeconds = 90
    $scheduleLockRetrySeconds = 10
    $script:starts = 0
    function global:Start-AgentFromRow($Row, [switch]$Unattended) { $script:starts++; throw 'доступ не одобрен' }
    function global:Start-WakeProcess([string]$File, [string]$Receipt, [int]$ProcessId) { throw 'не должен вызываться' }
    $down = [pscustomobject]@{ Бот = 'sched'; Dir = 'C:\x\sched'; ProcessId = 0; Статус = 'спит' }
    $script:schedulePending = @{ 'C:\x\sched|job' = @{ Dir = 'C:\x\sched'; Job = @{ Text = 'x'; Key = 'job' }; Since = (Get-Date); LaunchedAt = $null; StartFailed = $false } }
    $first = Invoke-ScheduleDelivery @($down)
    $second = Invoke-ScheduleDelivery @($down)
    Assert-True 'отказ не повторяется каждый тик' ($script:starts -eq 1) "запусков: $($script:starts)"
    Assert-True 'попытка отмечена и при отказе' ($null -ne $script:schedulePending['C:\x\sched|job'].LaunchedAt)
    Assert-True 'отказ сказан с причиной' ($first -like '*sched*доступ не одобрен*') $first
    Assert-True 'второй тик молчит' (-not $second) $second
    $script:schedulePending['C:\x\sched|job'].LaunchedAt = (Get-Date).AddSeconds(-100)
    $third = Invoke-ScheduleDelivery @($down)
    Assert-True 'через 90 с — новая попытка' ($script:starts -eq 2)
    Assert-True 'тот же отказ второй раз не объявляется' (-not $third) $third

    # Лежащего задание ждёт: срок — на ввод живому, предел ожидания — конец хранения задания.
    $item = $script:schedulePending['C:\x\sched|job']
    $item.Since = (Get-Date).AddHours(-3); $item.LaunchedAt = Get-Date
    Assert-True 'три часа не поднимается — задание ждёт' (-not (Invoke-ScheduleDelivery @($down)) -and $script:schedulePending.Count -eq 1)
    $item.Job.ExpiresAt = (Get-Date).AddMinutes(1).ToUniversalTime().ToString('o')
    $null = Invoke-ScheduleDelivery @($down)
    Assert-True 'до конца хранения — тоже' ($script:schedulePending.Count -eq 1)
    $item.Job.ExpiresAt = (Get-Date).AddMinutes(-1).ToUniversalTime().ToString('o')
    $said = Invoke-ScheduleDelivery @($down)
    Assert-True 'срок хранения вышел — снято вслух' ($script:schedulePending.Count -eq 0 -and $said -eq (Get-PanelText 'ps.notice.schedule.expired' @{ bot = 'sched' })) $said

    Write-Host 'Упавшего к заданию поднимают с выдержкой правил перезапуска:' -ForegroundColor Cyan
    function global:Start-AgentFromRow($Row, [switch]$Unattended) { $script:starts++ }
    $script:starts = 0
    $entry = New-RaiseEntry (Get-Date).AddMinutes(-3); $entry.Restarts = @((Get-Date).AddMinutes(-4))
    $script:pendingWake = @{ NextAt = [DateTime]::MinValue; Tried = @{ 'C:\x\sched' = $entry } }
    $script:schedulePending = @{ 'C:\x\sched|job' = @{ Dir = 'C:\x\sched'; Job = @{ Text = 'x'; Key = 'job' }; Since = (Get-Date); LaunchedAt = $null; StartFailed = $false } }
    $said = Invoke-ScheduleDelivery @($down)
    Assert-True 'рано — не поднят, не отказ' ($script:starts -eq 0 -and -not $said) $said
    $entry.DownSince = (Get-Date).AddMinutes(-6); $script:schedulePending['C:\x\sched|job'].LaunchedAt = $null
    $said = Invoke-ScheduleDelivery @($down)
    Assert-True 'выдержка вышла — поднят, попытка в общем счёте' ($script:starts -eq 1 -and @($entry.Restarts).Count -eq 2 -and $said -eq (Get-PanelText 'ps.notice.schedule.starting' @{ bot = 'sched' })) $said
    $script:pendingWake = $null

    Write-Host 'Замок занят — прежний лаунчер ещё убирает:' -ForegroundColor Cyan
    $script:unattended = $false
    function global:Start-AgentFromRow($Row, [switch]$Unattended) { $script:starts++; $script:unattended = [bool]$Unattended; throw (New-AgentLockedError 'замок занят') }
    $script:starts = 0
    $script:schedulePending = @{ 'C:\x\sched|job' = @{ Dir = 'C:\x\sched'; Job = @{ Text = 'x'; Key = 'job' }; Since = (Get-Date); LaunchedAt = $null; StartFailed = $false } }
    $said = @(1..2 | ForEach-Object { Invoke-ScheduleDelivery @($down) }) -join ''
    $item = $script:schedulePending['C:\x\sched|job']
    Assert-True 'не отказ: молчит, не каждый тик, замка не ждёт' (-not $said -and $script:starts -eq 1 -and $script:unattended -and -not $item.StartFailed) $said
    $item.LaunchedAt = $item.LaunchedAt.AddSeconds(-11)
    $null = Invoke-ScheduleDelivery @($down)
    Assert-True 'через 10 с — новая попытка, а не через 90' ($script:starts -eq 2)

    Write-Host 'Отметка о выполнении не сохранилась:' -ForegroundColor Cyan
    $script:sent = 0
    $script:runWrites = 0
    $script:runWriteOk = $false
    $script:logged = @()
    # Будильник-заглушка: «напечатал» — сразу квитанция, процесс уже вышел.
    function global:Start-WakeProcess([string]$File, [string]$Receipt, [int]$ProcessId) {
        $script:sent++
        [IO.File]::WriteAllText($Receipt, 'ok')
        return [pscustomobject]@{ HasExited = $true }
    }
    function global:Test-ConsoleInputReady($Row, $Now) { return $true }
    function global:Set-ScheduleJobRun([string]$Dir, [string]$JobKey, $Now) { $script:runWrites++; return $script:runWriteOk }
    function global:Get-ScheduleStorePath([string]$Dir) { return (Join-Path $Dir 'panel-schedule.json') }
    function global:Write-SupervisorLog([string]$Text) { $script:logged += $Text }
    $script:supervisorProblems = @{}
    $script:scheduleUnmarked = @{}
    $schedDir = Join-Path $root 'sched'
    $idleRow = [pscustomobject]@{ Бот = 'sched'; Dir = $schedDir; ProcessId = 7; StateCode = 'idle' }
    $script:schedulePending = @{ "$schedDir|job" = @{ Dir = $schedDir; Job = @{ Text = 'x'; Key = 'job' }; Since = (Get-Date); LaunchedAt = $null; StartFailed = $false } }
    [void](Invoke-ScheduleDelivery @($idleRow))
    [void](Invoke-ScheduleDelivery @($idleRow))
    [void](Invoke-ScheduleDelivery @())
    Assert-True 'задание введено один раз, хотя отметка не записалась' ($script:sent -eq 1) "вводов: $($script:sent)"
    Assert-True 'введённое помнится отдельно — пропажа строки агента его не сбрасывает' ($script:scheduleUnmarked.ContainsKey("$schedDir|job") -and $script:schedulePending.Count -eq 0)
    Assert-True 'тики доставки запись не повторяют' ($script:runWrites -eq 1) "записей: $($script:runWrites)"
    Repair-ScheduleRunMarks
    Assert-True 'запись отметки повторяет обход' ($script:runWrites -eq 2) "записей: $($script:runWrites)"
    Assert-True 'сбой записи — в журнале один раз' ($script:logged.Count -eq 1 -and $script:logged[0] -like '*sched*') ($script:logged -join ' | ')
    $script:runWriteOk = $true
    Repair-ScheduleRunMarks
    Assert-True 'записалась — отметка снята, повторного ввода нет' ($script:scheduleUnmarked.Count -eq 0 -and $script:sent -eq 1 -and -not $script:supervisorProblems.ContainsKey("schedule-run:$schedDir|job"))

    Write-Host 'Будильник не дождался замка консоли — строка не теряется и уходит ровно один раз:' -ForegroundColor Cyan
    # Было: супервизор считал задание выполненным, как только запускал будильник. Будильник
    # ждал замок консоли до 30 с, не дождался — «nothing sent», а задание уже отмечено.
    $script:attempts = @()
    $script:wakeOutcome = 'busy'
    $script:wakeRunning = $false
    function global:Start-WakeProcess([string]$File, [string]$Receipt, [int]$ProcessId, [string]$NotAfter = '') {
        $script:attempts += [IO.File]::ReadAllText($File, [Text.Encoding]::UTF8)
        $script:wakeNotAfter = $NotAfter
        if ($script:wakeOutcome -eq 'ok') { [IO.File]::WriteAllText($Receipt, 'ok') }
        return [pscustomobject]@{ HasExited = (-not $script:wakeRunning) }
    }
    $script:runWrites = 0; $script:runWriteOk = $true
    $script:scheduleUnmarked = @{}; $script:supervisorProblems = @{}; $script:logged = @()
    $script:consoleInputs = New-ConsoleInputQueue
    $lostDir = Join-Path $root 'lost'
    $lostRow = [pscustomobject]@{ Бот = 'lost'; Dir = $lostDir; ProcessId = 8; StateCode = 'idle' }
    $lostKey = "$lostDir|job"
    $script:schedulePending = @{ $lostKey = @{ Dir = $lostDir; Job = @{ Text = 'сводка очереди'; Key = 'job' }; Since = (Get-Date); LaunchedAt = $null; StartFailed = $false } }
    $script:wakeRunning = $true
    [void](Invoke-ScheduleDelivery @($lostRow))
    [void](Invoke-ScheduleDelivery @($lostRow))
    Assert-True 'пока будильник ждёт замка, второй не запускается' ($script:attempts.Count -eq 1) "попыток: $($script:attempts.Count)"
    $script:consoleInputs[('schedule|' + $lostKey)].Process = [pscustomobject]@{ HasExited = $true }
    $busy = Invoke-ScheduleDelivery @($lostRow)
    Assert-True 'не дождался — задание не отмечено выполненным и ждёт' ($script:runWrites -eq 0 -and $script:schedulePending.ContainsKey($lostKey) -and -not $busy) "отметок: $($script:runWrites); $busy"
    Assert-True 'неудача — в журнале супервизора' (($script:logged -join ' ') -like '*lost*') ($script:logged -join ' | ')
    [void](Invoke-ScheduleDelivery @($lostRow))
    Assert-True 'повтор — не сразу, а после паузы' ($script:attempts.Count -eq 1) "попыток: $($script:attempts.Count)"
    $script:consoleInputs[('schedule|' + $lostKey)].RetryAt = (Get-Date).AddSeconds(-1)
    $script:wakeOutcome = 'ok'; $script:wakeRunning = $false
    [void](Invoke-ScheduleDelivery @($lostRow))
    $sent = Invoke-ScheduleDelivery @($lostRow)
    Assert-True 'повтор печатает тот же текст' ($script:attempts.Count -eq 2 -and $script:attempts[1] -eq 'сводка очереди') ($script:attempts -join ' | ')
    Assert-True 'квитанция — задание отмечено один раз и снято' ($script:runWrites -eq 1 -and -not $script:schedulePending.ContainsKey($lostKey) -and $sent -like '*lost*') "отметок: $($script:runWrites); $sent"
    Assert-True 'файлы ввода и квитанция убраны' (@(Get-ChildItem -LiteralPath $lostDir -File).Count -eq 0) (@(Get-ChildItem -LiteralPath $lostDir -File | ForEach-Object Name) -join ',')

    # Панель перезапустилась, пока будильник печатал: квитанция прежней попытки — на диске.
    $script:attempts = @(); $script:runWrites = 0
    $script:consoleInputs = New-ConsoleInputQueue
    $script:schedulePending = @{ $lostKey = @{ Dir = $lostDir; Job = @{ Text = 'сводка очереди'; Key = 'job' }; Since = (Get-Date); LaunchedAt = $null; StartFailed = $false } }
    [IO.File]::WriteAllText((Get-ConsoleInputPaths $lostDir ('schedule|' + $lostKey)).Receipt, 'ok')
    $again = Invoke-ScheduleDelivery @($lostRow)
    Assert-True 'квитанция прежней панели — второй раз не печатается, отметка ставится' ($script:attempts.Count -eq 0 -and $script:runWrites -eq 1 -and $again -like '*lost*') "попыток: $($script:attempts.Count); отметок: $($script:runWrites)"

    # Квитанция от прошлого срабатывания того же задания (старше 2 ч) — не ответ этому.
    $script:attempts = @(); $script:runWrites = 0
    $script:consoleInputs = New-ConsoleInputQueue
    $script:schedulePending = @{ $lostKey = @{ Dir = $lostDir; Job = @{ Text = 'сводка очереди'; Key = 'job' }; Since = (Get-Date); LaunchedAt = $null; StartFailed = $false } }
    $oldReceipt = (Get-ConsoleInputPaths $lostDir ('schedule|' + $lostKey)).Receipt
    [IO.File]::WriteAllText($oldReceipt, 'ok')
    [IO.File]::SetLastWriteTime($oldReceipt, (Get-Date).AddHours(-3))
    $script:wakeOutcome = 'busy'
    [void](Invoke-ScheduleDelivery @($lostRow))
    Assert-True 'старая квитанция не выдаёт новое срабатывание за напечатанное' ($script:attempts.Count -eq 1 -and $script:runWrites -eq 0 -and -not (Test-Path -LiteralPath $oldReceipt)) "попыток: $($script:attempts.Count); отметок: $($script:runWrites)"

    # Сдались, пока будильник ещё работал: его квитанция потом не выдаёт следующее срабатывание
    # за напечатанное, а файлы убираются, когда он выйдет.
    $script:consoleInputs = New-ConsoleInputQueue
    $script:attempts = @(); $script:runWrites = 0; $script:wakeRunning = $true; $script:wakeOutcome = 'ok'
    $script:schedulePending = @{ $lostKey = @{ Dir = $lostDir; Job = @{ Text = 'сводка очереди'; Key = 'job' }; Since = (Get-Date); LaunchedAt = $null; StartFailed = $false } }
    [void](Invoke-ScheduleDelivery @($lostRow))
    $script:schedulePending[$lostKey].Since = (Get-Date).AddMinutes(-20)
    [void](Invoke-ScheduleDelivery @($lostRow))
    $abandoned = $script:consoleInputs[('schedule|' + $lostKey)]
    Assert-True 'сдались с будильником в воздухе — ввод помечен брошенным, не забыт' ($abandoned -and $abandoned.Abandoned -and -not $script:schedulePending.ContainsKey($lostKey))
    $script:schedulePending = @{ $lostKey = @{ Dir = $lostDir; Job = @{ Text = 'сводка очереди'; Key = 'job' }; Since = (Get-Date); LaunchedAt = $null; StartFailed = $false } }
    [void](Invoke-ScheduleDelivery @($lostRow))
    Assert-True 'следующее срабатывание ждёт выхода брошенного будильника' ($script:attempts.Count -eq 1 -and $script:runWrites -eq 0)
    $abandoned.Process = [pscustomobject]@{ HasExited = $true }
    Clear-AbandonedConsoleInputs $script:consoleInputs (Get-Date)
    Assert-True 'брошенный вышел — его квитанция и файл убраны' (-not $script:consoleInputs.ContainsKey(('schedule|' + $lostKey)) -and -not (Test-Path -LiteralPath $oldReceipt))
    $script:wakeRunning = $false
    [void](Invoke-ScheduleDelivery @($lostRow))
    [void](Invoke-ScheduleDelivery @($lostRow))
    Assert-True 'следующее срабатывание печатается заново и отмечается один раз' ($script:attempts.Count -eq 2 -and $script:runWrites -eq 1) "попыток: $($script:attempts.Count); отметок: $($script:runWrites)"

    # Отметка не записалась — квитанция остаётся: перезапущенная панель не напечатает второй раз.
    $script:consoleInputs = New-ConsoleInputQueue
    $script:attempts = @(); $script:runWrites = 0; $script:runWriteOk = $false; $script:scheduleUnmarked = @{}
    $script:schedulePending = @{ $lostKey = @{ Dir = $lostDir; Job = @{ Text = 'сводка очереди'; Key = 'job' }; Since = (Get-Date); LaunchedAt = $null; StartFailed = $false } }
    [void](Invoke-ScheduleDelivery @($lostRow))
    [void](Invoke-ScheduleDelivery @($lostRow))
    Assert-True 'отметка не записалась — квитанция на месте' ((Test-Path -LiteralPath $oldReceipt) -and $script:scheduleUnmarked.ContainsKey($lostKey))
    $script:runWriteOk = $true
    Repair-ScheduleRunMarks
    Assert-True 'отметка записалась — квитанция снята' (-not (Test-Path -LiteralPath $oldReceipt) -and $script:scheduleUnmarked.Count -eq 0)

    # Только что поднятой сессии строку не набираем (экран claude ещё встаёт).
    $script:attempts = @()
    function global:Test-ConsoleInputReady($Row, $Now) { return $false }
    $script:schedulePending = @{ $lostKey = @{ Dir = $lostDir; Job = @{ Text = 'x'; Key = 'job' }; Since = (Get-Date); LaunchedAt = $null; StartFailed = $false } }
    [void](Invoke-ScheduleDelivery @($lostRow))
    Assert-True 'экран ещё не встал — не печатаем' ($script:attempts.Count -eq 0)
    function global:Test-ConsoleInputReady($Row, $Now) { return $true }
    $script:schedulePending = @{}
    $script:consoleInputs = New-ConsoleInputQueue

    # Код выхода настоящего процесса: 0 (Enter нажат) — тоже квитанция, 1 — неудача.
    $exitDir = Join-Path $root 'exit-code'
    $queue = New-ConsoleInputQueue
    foreach ($code in 0, 1) {
        [void](Start-ConsoleInputAttempt $queue "exit|$code" $exitDir 1 'x' {
            param($File, $Receipt, $TargetPid)
            $p = Microsoft.PowerShell.Management\Start-Process powershell.exe -WindowStyle Hidden -PassThru -ArgumentList ('-NoProfile -NonInteractive -Command exit {0}' -f $code)
            $null = $p.Handle
            return $p
        } (Get-Date))
        [void]$queue["exit|$code"].Process.WaitForExit(30000)
    }
    $byCode = @((Update-ConsoleInput $queue 'exit|0' (Get-Date)), (Update-ConsoleInput $queue 'exit|1' (Get-Date)))
    Assert-True 'будильник вышел с кодом 0 — доставлено и без файла квитанции; с кодом 1 — неудача' (($byCode -join ',') -eq 'sent,failed') ($byCode -join ',')

    Write-Host 'В агента печатают от имени другой службы — ждём:' -ForegroundColor Cyan
    $otherDir = Join-Path $root 'other-service'
    [void][IO.Directory]::CreateDirectory($otherDir)
    $otherRow = [pscustomobject]@{ Бот = 'other'; Dir = $otherDir; ProcessId = $PID; StateCode = 'idle' }
    $foreign = Get-ConsoleInputPaths $otherDir 'schedule|чужой'
    $savedReady = $consoleReadySeconds
    $consoleReadySeconds = 0
    . (Get-RealFunction 'Test-ConsoleInputReady')
    try {
        Assert-True 'файлов нет — печатать можно' (Test-ConsoleInputReady $otherRow (Get-Date))
        [IO.File]::WriteAllText($foreign.File, 'x')
        Assert-True 'свежий файл ввода не из учёта — нельзя' (-not (Test-ConsoleInputReady $otherRow (Get-Date)))
        [IO.File]::WriteAllText($foreign.Receipt, 'x')
        Assert-True 'с квитанцией — напечатано, можно' (Test-ConsoleInputReady $otherRow (Get-Date))
        [IO.File]::Delete($foreign.Receipt)
        $script:consoleInputs['schedule|чужой'] = @{ File = $foreign.File; Receipt = $foreign.Receipt; Process = $null; Abandoned = $false }
        Assert-True 'свой, из учёта, — не помеха' (Test-ConsoleInputReady $otherRow (Get-Date))
        $script:consoleInputs = New-ConsoleInputQueue
        [IO.File]::SetLastWriteTime($foreign.File, (Get-Date).AddSeconds(-$script:consoleInputInFlightSeconds - 5))
        Assert-True 'старый — столько ввод не идёт, можно' (Test-ConsoleInputReady $otherRow (Get-Date))
    }
    finally {
        $consoleReadySeconds = $savedReady
        function global:Test-ConsoleInputReady($Row, $Now) { return $true }
    }
    # Прежняя служба не узнала, нажат ли Enter: тот же ввод не печатается, а новое срабатывание — да.
    [IO.File]::Delete($foreign.File)
    [IO.File]::WriteAllText($foreign.Unclear, 'x')
    $launched = @{ Runs = 0 }
    $launch = { param($File, $Receipt, $TargetPid) $launched.Runs++; return [pscustomobject]@{ HasExited = $false } }
    $state = Start-ConsoleInputAttempt $script:consoleInputs 'schedule|чужой' $otherDir 1 'x' $launch (Get-Date)
    Assert-True 'исход прежнего ввода неясен — не печатается' ($state -eq 'pending' -and $launched.Runs -eq 0 -and $script:consoleInputs.Count -eq 0) $state
    Confirm-ConsoleInputDone $otherDir 'schedule|чужой'
    $state = Start-ConsoleInputAttempt $script:consoleInputs 'schedule|чужой' $otherDir 1 'x' $launch (Get-Date)
    Assert-True 'источник сдался — следующее срабатывание печатается' ($state -eq 'pending' -and $launched.Runs -eq 1)
    $script:consoleInputs = New-ConsoleInputQueue

    Write-Host 'События таймера в консоль — доставлены только по квитанции:' -ForegroundColor Cyan
    $script:timerInputs = @{}
    $script:timerMarkRetries = @{}
    $script:marked = @()
    # Ядро таймеров (timers.mjs claimConsole) — заглушкой: захват всегда удаётся, если не сказано иначе.
    $script:claims = @(); $script:releases = @(); $script:claimOk = $true
    function global:Invoke-TimersCli([string[]]$Arguments, $InputObject = $null) {
        switch ($Arguments[0]) {
            'console-claim' { if ($script:claimThrows) { throw 'хранилище занято' }; $script:claims += [pscustomobject]@{ Events = $Arguments[4]; Receipt = [string]$InputObject.receipt; Attempts = $script:attempts.Count }; return [pscustomobject]@{ claimed = $script:claimOk; typeBefore = '2026-12-31T00:00:00.000Z' } }
            'console-release' { $script:releases += $Arguments[4]; return [pscustomobject]@{ ok = $true } }
            default { $script:marked += ($Arguments -join ' ') }
        }
    }
    $timerRow = [pscustomobject]@{ Бот = 'tm'; Dir = (Join-Path $root 'tm'); ProcessId = 9; StateCode = 'idle' }
    $inject = [pscustomobject]@{ Kind = 'inject'; Agent = 'tm'; Row = $timerRow; Prompt = '[Таймер панели агентов] Почта'; Events = @('e1') }
    $script:attempts = @(); $script:wakeOutcome = 'busy'; $script:wakeRunning = $false
    [void](Start-TimerConsoleInput $inject (Get-Date))
    [void](Update-TimerConsoleInputs (Get-Date))
    Assert-True 'будильник не напечатал — событие не отмечено доставленным' ($script:attempts.Count -eq 1 -and $script:marked.Count -eq 0) ($script:marked -join ' | ')
    # Одно событие — один доставщик: захват — до будильника, с квитанцией этого ввода; неудача снимает захват.
    $expectedReceipt = (Get-ConsoleInputPaths $timerRow.Dir (Get-TimerInputKey 'tm' @('e1'))).Receipt
    Assert-True 'события захвачены до запуска будильника, с путём его квитанции' ($script:claims.Count -eq 1 -and $script:claims[0].Attempts -eq 0 -and $script:claims[0].Events -eq 'e1' -and $script:claims[0].Receipt -eq $expectedReceipt) ($script:claims | ConvertTo-Json -Compress)
    Assert-True 'будильнику передан срок захвата' ($script:wakeNotAfter -eq '2026-12-31T00:00:00.000Z') $script:wakeNotAfter
    Assert-True 'неудачная попытка сняла захват — событие может взять слушатель' (($script:releases -join ',') -eq 'e1') ($script:releases -join ',')
    [void](Start-TimerConsoleInput $inject (Get-Date))
    Assert-True 'следующий обмен до конца паузы не печатает снова' ($script:attempts.Count -eq 1)
    $script:consoleInputs[(Get-TimerInputKey 'tm' @('e1'))].RetryAt = (Get-Date).AddSeconds(-1)
    $script:wakeOutcome = 'ok'
    [void](Start-TimerConsoleInput $inject (Get-Date))
    $done = Update-TimerConsoleInputs (Get-Date)
    Assert-True 'напечатал — отмечено доставленным один раз' ($script:attempts.Count -eq 2 -and $script:marked.Count -eq 1 -and $script:marked[0] -like 'delivered --agent tm --events e1 --via console' -and $done -like '*tm*') ($script:marked -join ' | ')
    [void](Update-TimerConsoleInputs (Get-Date))
    Assert-True 'и больше не печатается' ($script:attempts.Count -eq 2 -and $script:marked.Count -eq 1 -and $script:timerInputs.Count -eq 0)
    # Пока прежний набор у будильника, новый набор того же агента (старое событие и новое) ждёт.
    $script:wakeRunning = $true; $script:wakeOutcome = 'ok'
    [void](Start-TimerConsoleInput $inject (Get-Date))
    $more = [pscustomobject]@{ Kind = 'inject'; Agent = 'tm'; Row = $timerRow; Prompt = 'два события'; Events = @('e1', 'e2') }
    [void](Start-TimerConsoleInput $more (Get-Date))
    Assert-True 'набор с прежним событием не печатается, пока прежний в работе' ($script:attempts.Count -eq 3) "попыток: $($script:attempts.Count)"
    $script:consoleInputs[(Get-TimerInputKey 'tm' @('e1'))].Process = [pscustomobject]@{ HasExited = $true }
    [void](Update-TimerConsoleInputs (Get-Date))
    Repair-TimerConsoleInputs @{} (Get-Date)
    Assert-True 'учёт пуст после доставки и обмена' ($script:timerInputs.Count -eq 0 -and $script:consoleInputs.Count -eq 0) ("{0} / {1}" -f $script:timerInputs.Count, $script:consoleInputs.Count)
    # Слушатель ожил и забрал событие раньше захвата — будильник не запускается, ввод снят с учёта.
    $script:attempts = @(); $script:claimOk = $false; $script:wakeRunning = $false
    $late = [pscustomobject]@{ Kind = 'inject'; Agent = 'tm'; Row = $timerRow; Prompt = 'поздно'; Events = @('e3') }
    [void](Start-TimerConsoleInput $late (Get-Date))
    Assert-True 'событие уже у слушателя — в консоль не печатается' ($script:attempts.Count -eq 0 -and $script:timerInputs.Count -eq 0 -and $script:consoleInputs.Count -eq 0) "попыток: $($script:attempts.Count)"
    $script:claimOk = $true
    # Ядро не ответило на захват — набор не выброшен, будильник не запущен.
    $script:claimThrows = $true
    [void](Start-TimerConsoleInput $late (Get-Date))
    Assert-True 'сбой захвата — без ввода, набор ждёт повтора' ($script:attempts.Count -eq 0 -and $script:timerInputs.ContainsKey((Get-TimerInputKey 'tm' @('e3')))) "попыток: $($script:attempts.Count)"
    $script:claimThrows = $false
    $script:timerInputs = @{}
    # Будильник вышел с кодом 0, а файл квитанции не записал — панель пишет его сама: по нему ядро
    # считает события набранными и после перезапуска.
    $zero = [pscustomobject]@{ Kind = 'inject'; Agent = 'tm'; Row = $timerRow; Prompt = 'код 0'; Events = @('e4') }
    $script:wakeOutcome = 'busy'; $script:wakeRunning = $true
    [void](Start-TimerConsoleInput $zero (Get-Date))
    $zeroKey = Get-TimerInputKey 'tm' @('e4')
    $script:consoleInputs[$zeroKey].Process = [pscustomobject]@{ HasExited = $true; ExitCode = 0 }
    $script:marked = @()
    function global:Invoke-TimersCli([string[]]$Arguments, $InputObject = $null) {
        if ($Arguments[0] -eq 'delivered') { $script:sawReceipt = [IO.File]::Exists((Get-ConsoleInputPaths $timerRow.Dir $zeroKey).Receipt); throw 'диск занят' }
    }
    $script:sawReceipt = $false
    [void](Update-TimerConsoleInputs (Get-Date))
    Assert-True 'код 0 без квитанции — квитанция записана до отметки' ($script:sawReceipt -and $script:timerInputs[$zeroKey].Typed)
    $script:timerInputs = @{}; $script:consoleInputs = New-ConsoleInputQueue; $script:wakeRunning = $false; $script:attempts = @()
    Get-ChildItem -LiteralPath $timerRow.Dir -File | Remove-Item -Force
    function global:Invoke-TimersCli([string[]]$Arguments, $InputObject = $null) { $script:marked += ($Arguments -join ' ') }
    # Панель перезапустилась между вводом и отметкой, а пришло новое событие: ядро отдаёт
    # набранное отдельно (stale.typed) — только отметка, без ввода, и у занятого агента тоже.
    $script:marked = @()
    Save-TimerTypedMark ([pscustomobject]@{ Kind = 'mark'; Agent = 'tm'; Row = $null; Events = @('e1') })
    Assert-True 'набранное прежде — только отметка доставки' (($script:marked -join ' | ') -eq 'delivered --agent tm --events e1 --via console' -and $script:attempts.Count -eq 0) ($script:marked -join ' | ')

    Write-Host 'Отметка не записалась — одна строка журнала на набор и растущая пауза (как у службы):' -ForegroundColor Cyan
    # Набрано, отметка не записалась; после перезапуска обмена ядро отдаёт тот же набор
    # действием mark, а учёт ввода повторяет отметку сам. Обе дороги — одна тема и одна пауза.
    $script:markCalls = 0; $script:markOk = $false
    function global:Invoke-TimersCli([string[]]$Arguments, $InputObject = $null) {
        if ($Arguments[0] -eq 'delivered') { $script:markCalls++; if (-not $script:markOk) { throw 'диск занят' } }
    }
    $script:logged = @(); $script:supervisorProblems = @{}; $script:timerMarkRetries = @{}
    $markKey = Get-TimerInputKey 'tm' @('e5')
    $script:timerInputs = @{ $markKey = @{ Agent = 'tm'; Events = @('e5'); Row = $timerRow; Typed = $true } }
    $t0 = Get-Date
    [void](Complete-TimerConsoleInput $markKey $t0)
    $markAction = [pscustomobject]@{ Kind = 'mark'; Agent = 'tm'; Row = $timerRow; Events = @('e5') }
    Save-TimerTypedMark $markAction $t0.AddSeconds(1)
    Assert-True 'до конца паузы отметка не повторяется ни одной дорогой' ($script:markCalls -eq 1) "попыток: $($script:markCalls)"
    Save-TimerTypedMark $markAction $t0.AddSeconds(11)
    [void](Complete-TimerConsoleInput $markKey $t0.AddSeconds(12))
    Assert-True 'после первой паузы (10 с) — повтор, вторая пауза — 20 с' ($script:markCalls -eq 2) "попыток: $($script:markCalls)"
    Assert-True 'одна неудача отметки — одна строка журнала' (@($script:logged | Where-Object { $_ -like '*отметка о доставке*' }).Count -eq 1) ($script:logged -join ' | ')
    Assert-True 'тема журнала — ключ набора, одна на обе дороги' ((@($script:supervisorProblems.Keys | Where-Object { $_ -like 'timer-mark:*' }) -join ',') -eq "timer-mark:$markKey") (@($script:supervisorProblems.Keys) -join ',')
    $script:markOk = $true
    $done = Complete-TimerConsoleInput $markKey $t0.AddSeconds(32)
    Assert-True 'после второй паузы отметка записалась, учёт и тема сняты' ($done -and $script:markCalls -eq 3 -and $script:timerInputs.Count -eq 0 -and $script:timerMarkRetries.Count -eq 0 -and -not $script:supervisorProblems.ContainsKey("timer-mark:$markKey")) "попыток: $($script:markCalls)"
    $script:timerInputs = @{}
    . (Get-RealFunction 'Invoke-TimersCli')

    Write-Host 'Обход расписания Codex не касается:' -ForegroundColor Cyan
    function global:Invoke-DurableScheduleCli([string]$Command, $InputObject) { throw 'без агентов Claude ядро не зовётся' }
    Assert-True 'его к сроку поднимает Invoke-PendingWorkWake, задание выполняет мост' (-not (Invoke-ScheduleSweep @([pscustomobject]@{ Kind = 'codex'; Бот = 'cx'; Dir = 'C:\x\cx'; ProcessId = 0 })))

    Write-Host 'Ввод в консоль — свой файл на каждый раз:' -ForegroundColor Cyan
    . (Get-RealFunction 'Start-WakeProcess')
    $promptDir = Join-Path $root 'prompt-agent'
    New-Item -ItemType Directory -Force -Path $promptDir | Out-Null
    $script:wakeArgs = @()
    function global:Start-Process { param($FilePath, $WindowStyle, $ArgumentList, [switch]$PassThru) $script:wakeArgs += [string]$ArgumentList; return [pscustomobject]@{ HasExited = $false } }
    $wakeScript = Join-Path $repoRoot 'panel\wake-agent.ps1'
    $wakeLog = Join-Path $root 'wake.log'
    $promptRow = [pscustomobject]@{ Бот = 'prompt'; Dir = $promptDir; ProcessId = 999999 }
    # Задание расписания и событие таймера в одном тике — у каждого свой ключ, свой файл и квитанция.
    $script:consoleInputs = New-ConsoleInputQueue
    [void](Start-TrackedConsoleInput 'schedule|a' $promptRow 'задание расписания' (Get-Date))
    [void](Start-TrackedConsoleInput 'timer|a|e1' $promptRow 'событие таймера' (Get-Date))
    $files = @(Get-ChildItem -LiteralPath $promptDir -File)
    $texts = @($files | ForEach-Object { [IO.File]::ReadAllText($_.FullName, [Text.Encoding]::UTF8) } | Sort-Object)
    Assert-True 'два ввода в одном тике — два файла, ни один не подменён' ($files.Count -eq 2 -and ($texts -join '|') -eq 'задание расписания|событие таймера') ($texts -join '|')
    Assert-True 'будильнику передан свой файл и своя квитанция' ($script:wakeArgs.Count -eq 2 -and $script:wakeArgs[0] -ne $script:wakeArgs[1] -and $script:wakeArgs[0] -like ('*' + $files[0].Directory.FullName + '*') -and $script:wakeArgs[0] -like '*-ReceiptPath*.sent*') ($script:wakeArgs -join ' | ')
    Assert-True 'тот же ввод, пока будильник работает, — без второго будильника' ((Start-TrackedConsoleInput 'schedule|a' $promptRow 'задание расписания' (Get-Date)) -eq 'pending' -and $script:wakeArgs.Count -eq 2)
    function global:Start-Process { throw 'нет powershell' }
    $threw = $false
    try { Start-ConsoleInput $promptDir 999999 'не уйдёт' } catch { $threw = $true }
    Assert-True 'будильник не стартовал — ошибка наружу, файл убран' ($threw -and @(Get-ChildItem -LiteralPath $promptDir -File).Count -eq 2)
    $script:logged = @()
    $state = Start-TrackedConsoleInput 'schedule|b' $promptRow 'не уйдёт' (Get-Date)
    Assert-True 'ввод с учётом: будильник не стартовал — попытка засчитана, файл убран, причина в журнале' ($state -eq 'failed' -and $script:consoleInputs['schedule|b'].Failures -eq 1 -and @(Get-ChildItem -LiteralPath $promptDir -File).Count -eq 2 -and $script:logged.Count -eq 1) ($script:logged -join ' | ')
    $script:consoleInputs = New-ConsoleInputQueue
    Get-ChildItem -LiteralPath $promptDir -File | Remove-Item -Force
    # Пробуждение упавших — всех разом: каждому свой файл (прочитавший первым удалил бы общий).
    $wakeRuntime = Join-Path $root 'wake-runtime'
    function global:Get-PanelRuntimeDir { return $wakeRuntime }
    $script:wakeArgs = @()
    function global:Start-Process { param($FilePath, $WindowStyle, $ArgumentList) $script:wakeArgs += [string]$ArgumentList }
    Send-AgentWake ([pscustomobject]@{ ProcessId = 11 })
    Send-AgentWake ([pscustomobject]@{ ProcessId = 12 })
    $wakeFiles = @(Get-ChildItem -LiteralPath $wakeRuntime -File)
    Assert-True 'два пробуждения в одном тике — два файла, без квитанции' ($wakeFiles.Count -eq 2 -and $script:wakeArgs.Count -eq 2 -and $script:wakeArgs[0] -ne $script:wakeArgs[1] -and $script:wakeArgs[0] -notlike '*-ReceiptPath*') ($script:wakeArgs -join ' | ')
    $refused = $false
    try { Send-AgentWake ([pscustomobject]@{ ProcessId = 0 }) } catch { $refused = $true }
    Assert-True 'процесса агента нет — будильник не запущен, файла не осталось' ($refused -and $script:wakeArgs.Count -eq 2 -and @(Get-ChildItem -LiteralPath $wakeRuntime -File).Count -eq 2)
    Remove-Item -Path function:global:Start-Process
    . (Get-RealFunction 'Get-PanelRuntimeDir')
    # Настоящий будильник на несуществующем процессе: ввод не удался — файл убран, квитанции нет.
    $realFile = Join-Path $promptDir 'real.txt'
    $realReceipt = "$realFile.sent"
    [IO.File]::WriteAllText($realFile, 'задание', (New-Object Text.UTF8Encoding $false))
    $null | & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $wakeScript -ProcessId 999999 -MessagePath $realFile -LogPath $wakeLog -ReceiptPath $realReceipt 2>&1 | Out-Null
    Assert-True 'будильник после попытки удаляет файл, а квитанции без Enter нет' ($LASTEXITCODE -ne 0 -and -not (Test-Path -LiteralPath $realFile) -and -not (Test-Path -LiteralPath $realReceipt))
    Assert-True 'неудачный ввод записан в журнал будильника' ((Test-Path -LiteralPath $wakeLog) -and ((Read-SharedText $wakeLog) -match 'FAIL'))
    # Квитанция уже есть (этот ввод напечатал другой будильник) — второй раз не печатается.
    [IO.File]::WriteAllText($realFile, 'задание', (New-Object Text.UTF8Encoding $false))
    [IO.File]::WriteAllText($realReceipt, 'ok')
    $alreadyLog = Join-Path $root 'wake-already.log'
    $null | & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $wakeScript -ProcessId 999999 -MessagePath $realFile -LogPath $alreadyLog -ReceiptPath $realReceipt 2>&1 | Out-Null
    $alreadyText = $(if (Test-Path -LiteralPath $alreadyLog) { Read-SharedText $alreadyLog } else { '' })
    Assert-True 'квитанция есть — будильник не печатает, файл убран, исход «успех»' ($LASTEXITCODE -eq 0 -and $alreadyText -match 'already typed' -and $alreadyText -notmatch 'AttachConsole' -and -not (Test-Path -LiteralPath $realFile)) $alreadyText
    Remove-Item -LiteralPath $realReceipt -Force
    # Срок захвата событий прошёл (-NotAfter) — будильник не печатает: событие уже может взять слушатель.
    [IO.File]::WriteAllText($realFile, 'задание', (New-Object Text.UTF8Encoding $false))
    $lateLog = Join-Path $root 'wake-late.log'
    $past = (Get-Date).ToUniversalTime().AddMinutes(-1).ToString('o')
    $null | & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $wakeScript -ProcessId 999999 -MessagePath $realFile -LogPath $lateLog -ReceiptPath $realReceipt -NotAfter $past 2>&1 | Out-Null
    $lateText = $(if (Test-Path -LiteralPath $lateLog) { Read-SharedText $lateLog } else { '' })
    Assert-True 'срок захвата прошёл — будильник не печатает, квитанции нет, исход «неудача»' ($LASTEXITCODE -ne 0 -and $lateText -match 'too late' -and $lateText -notmatch 'AttachConsole' -and -not (Test-Path -LiteralPath $realReceipt) -and -not (Test-Path -LiteralPath $realFile)) $lateText

    Write-Host 'Один ввод в консоль за раз (замок будильника на консоль агента):' -ForegroundColor Cyan
    # Замок держит этот процесс — как держал бы другой будильник, который ещё печатает.
    $lockPid = 999998
    $held = New-Object Threading.Mutex($false, ('Local\AgentConsole-Console-Input-{0}' -f $lockPid))
    [void]$held.WaitOne()
    $heldNow = $true
    $waiter = $null
    try {
        $busyFile = Join-Path $promptDir 'busy.txt'
        [IO.File]::WriteAllText($busyFile, 'второй ввод', (New-Object Text.UTF8Encoding $false))
        $busyLog = Join-Path $root 'wake-busy.log'
        $null | & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $wakeScript -ProcessId $lockPid -MessagePath $busyFile -LogPath $busyLog -ReceiptPath "$busyFile.sent" -LockWaitSeconds 1 2>&1 | Out-Null
        $busyText = $(if (Test-Path -LiteralPath $busyLog) { Read-SharedText $busyLog } else { '' })
        Assert-True 'консоль занята другим вводом — второй не печатает, причина в журнале, исход «неудача»' ($LASTEXITCODE -ne 0 -and $busyText -match 'console busy' -and $busyText -notmatch 'AttachConsole') $busyText
        Assert-True 'файл ввода не тронут и квитанции нет — супервизор повторит, строка не потеряна' ((Test-Path -LiteralPath $busyFile) -and -not (Test-Path -LiteralPath "$busyFile.sent"))

        # Первый допечатал (замок свободен), пока второй ждал, — второй печатает своё.
        $waitFile = Join-Path $promptDir 'wait.txt'
        [IO.File]::WriteAllText($waitFile, 'ввод после первого', (New-Object Text.UTF8Encoding $false))
        $waitLog = Join-Path $root 'wake-wait.log'
        # Полным именем: выше в наборе Start-Process подменён заглушками.
        $waiter = Microsoft.PowerShell.Management\Start-Process powershell.exe -WindowStyle Hidden -PassThru -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "{0}" -ProcessId {1} -MessagePath "{2}" -LogPath "{3}" -LockWaitSeconds 30' -f $wakeScript, $lockPid, $waitFile, $waitLog)
        # Будильник пишет «wait:» в журнал, прежде чем ждать замок.
        $deadline = (Get-Date).AddSeconds(30)
        while (-not ((Test-Path -LiteralPath $waitLog) -and ((Read-SharedText $waitLog) -match 'wait:')) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 50 }
        Start-Sleep -Milliseconds 1500
        $held.ReleaseMutex(); $heldNow = $false
        [void]$waiter.WaitForExit(30000)
        $waitText = $(if (Test-Path -LiteralPath $waitLog) { Read-SharedText $waitLog } else { '' })
        $waitedMs = $(if ($waitText -match 'waited for the console (\d+) ms') { [int]$Matches[1] } else { -1 })
        Assert-True 'замок освободился — второй ввод дождался и пошёл в консоль' ($waiter.HasExited -and $waitText -match 'AttachConsole' -and $waitText -notmatch 'console busy' -and $waitedMs -ge 1000) $waitText
    }
    finally {
        if ($heldNow) { $held.ReleaseMutex() }
        $held.Dispose()
        if ($waiter -and -not $waiter.HasExited) { $waiter.Kill() }
    }

    Write-Host 'Сбой записи снимка и ответа веб-панели не глотается:' -ForegroundColor Cyan
    $script:logged = @()
    $script:supervisorProblems = @{}
    $script:snapshotFails = $true
    $script:stateTracker = @{}; $script:historyStates = @{}; $script:publishedNotice = ''; $script:headless = $true
    $script:supervisorStartedAt = Get-Date; $script:sleepEnabled = $true
    $script:statusPath = Join-Path $root 'runtime\status.json'
    $script:resultsDir = Join-Path $root 'runtime\results'
    $statusHeartbeatSeconds = 15
    function global:Update-AgentStateTracker { }
    function global:ConvertTo-AgentStatusSnapshot { return @{} }
    function global:Update-AgentHistoryStates { }
    function global:Write-AgentStatusSnapshot([string]$Path, $Snapshot) { if ($script:snapshotFails) { throw ('диск занят ' + [guid]::NewGuid()) } }
    $script:lastPublishAt = [DateTime]::MinValue
    Publish-PanelStatus @()
    Publish-PanelStatus @()
    $wait = ($script:lastPublishAt.AddSeconds($statusHeartbeatSeconds) - (Get-Date)).TotalSeconds
    Assert-True 'сбой снимка — в журнале один раз, хотя текст ошибки разный' ($script:logged.Count -eq 1 -and $script:logged[0] -like '*status.json*диск занят*') ($script:logged -join ' | ')
    Assert-True 'повтор снимка — через 2 с, а не через пульс' ($wait -gt 0 -and $wait -le 2.5) "через $wait с"
    $script:snapshotFails = $false
    Publish-PanelStatus @()
    Assert-True 'записался — пульс как обычно' ((($script:lastPublishAt.AddSeconds($statusHeartbeatSeconds) - (Get-Date)).TotalSeconds) -gt 14)
    $script:snapshotFails = $true
    Publish-PanelStatus @()
    Assert-True 'после починки новый сбой записан снова' ($script:logged.Count -eq 2) ($script:logged -join ' | ')
    function global:Write-PanelCommandResult { throw 'нет места' }
    Send-PanelCommandResult 'abcdefgh1' $true 'ok'
    Send-PanelCommandResult 'abcdefgh2' $true 'ok'
    Assert-True 'ответ на команду не записался — в журнале один раз' ($script:logged.Count -eq 3 -and $script:logged[2] -like '*нет места*') ($script:logged -join ' | ')

    Write-Host 'Испорченный реестр не переснимает процессы на каждой проверке:' -ForegroundColor Cyan
    $savedHome = $env:AGENT_CONSOLE_HOME
    try {
        $env:AGENT_CONSOLE_HOME = Join-Path $root 'home'
        New-Item -ItemType Directory -Force -Path $env:AGENT_CONSOLE_HOME | Out-Null
        function global:Get-ClaudeBotsFromConfig($Config) { return @($Config.Agents | ForEach-Object { $_.Id }) }
        function global:Get-CodexBotsFromConfig($Config) { return @() }
        $configFile = Join-Path $env:AGENT_CONSOLE_HOME 'config.json'
        [IO.File]::WriteAllText($configFile, '{"agents": [', (New-Object Text.UTF8Encoding $false))
        $script:registryStamp = [DateTime]::MinValue
        $script:claudeBots = @('old')
        $script:logged = @(); $script:supervisorProblems = @{}; $script:publishedNotice = ''; $script:registryNotice = ''
        Update-BotsFromRegistry
        Assert-True 'после неудачного чтения реестр не считается изменённым' (-not (Test-RegistryChanged))
        Assert-True 'прежний список агентов остаётся' (($script:claudeBots -join ',') -eq 'old')
        Assert-True 'причина — в журнал, в строку панели — коротко, без пути' ($script:logged.Count -eq 1 -and $script:logged[0] -like '*config.json*' -and $script:publishedNotice -eq (Get-PanelText 'ps.notice.registry_unreadable') -and -not $script:publishedNotice.Contains($env:AGENT_CONSOLE_HOME)) ("$($script:logged -join ' | ') / $($script:publishedNotice)")
        [IO.File]::WriteAllText($configFile, '{"agents": [{', (New-Object Text.UTF8Encoding $false))
        [IO.File]::SetLastWriteTimeUtc($configFile, (Get-Date).ToUniversalTime().AddSeconds(5))
        Update-BotsFromRegistry
        Assert-True 'новая порча того же вида — журнал не повторяет' ($script:logged.Count -eq 1)
        [IO.File]::WriteAllText($configFile, '{"agents": [{"id": "fresh"}]}', (New-Object Text.UTF8Encoding $false))
        [IO.File]::SetLastWriteTimeUtc($configFile, (Get-Date).ToUniversalTime().AddSeconds(10))
        Update-BotsFromRegistry
        Assert-True 'исправленный реестр читается' (($script:claudeBots -join ',') -eq 'fresh') ($script:claudeBots -join ',')
        Assert-True 'тема снята — следующая порча будет записана' (-not $script:supervisorProblems.ContainsKey('registry'))
        Assert-True 'строка о нечитаемом реестре снята с панели' (-not $script:publishedNotice)
        # Удалённый реестр: дата отсутствующего файла у .NET — 1601 год; проверка не должна
        # считать его изменённым на каждом опросе команд (300 мс) и переснимать процессы.
        Remove-Item -LiteralPath $configFile -Force
        Update-BotsFromRegistry
        Assert-True 'удалённый реестр не считается изменённым после первой проверки' (-not (Test-RegistryChanged))
        Assert-True 'удалённый реестр — список агентов прежний' (($script:claudeBots -join ',') -eq 'fresh') ($script:claudeBots -join ',')
        # Испорченный уже к запуску: первый проход строк читает его тем же путём — причина в журнал.
        [IO.File]::WriteAllText($configFile, '{"agents": [', (New-Object Text.UTF8Encoding $false))
        $script:registryStamp = [DateTime]::MaxValue
        $script:logged = @(); $script:supervisorProblems = @{}; $script:publishedNotice = ''
        Assert-True 'испорченный к запуску реестр проверяется первым проходом' (Test-RegistryChanged)
        Update-BotsFromRegistry
        Assert-True 'испорченный к запуску реестр — причина в журнал и в строку панели' ($script:logged.Count -eq 1 -and $script:publishedNotice -eq (Get-PanelText 'ps.notice.registry_unreadable')) ($script:logged -join ' | ')
        Assert-True 'и дальше реестр не считается изменённым' (-not (Test-RegistryChanged))
    }
    finally { $env:AGENT_CONSOLE_HOME = $savedHome }

    Write-Host 'Сбой WMI — не «процессов нет»:' -ForegroundColor Cyan
    $script:wmiDown = $false
    function global:Get-CimInstance {
        [CmdletBinding()] param([Parameter(Position = 0)]$ClassName, $OperationTimeoutSec)
        if ($script:wmiDown) { Write-Error 'WMI не отвечает'; return }
        [pscustomobject]@{ ProcessId = 4242; ParentProcessId = 1; Name = 'claude.exe' }
    }
    $script:processSnapshot = $null; $script:lastGoodProcesses = $null; $script:processSnapshotHoldUntil = [DateTime]::MinValue
    $script:logged = @(); $script:supervisorProblems = @{}
    $good = Get-ProcessSnapshot
    $script:wmiDown = $true
    $script:processSnapshot = $null
    $bad = Get-ProcessSnapshot
    Assert-True 'удачный опрос — процессы есть' ($good.ById.ContainsKey(4242))
    Assert-True 'сбой WMI — прежний список процессов, а не пустой' ($bad.ById.ContainsKey(4242))
    Assert-True 'сбой WMI — в журнал с причиной' ($script:logged.Count -eq 1 -and $script:logged[0] -like '*WMI не отвечает*') ($script:logged -join ' | ')
    Remove-Item -Path function:global:Get-CimInstance

    Write-Host 'Запасной запуск через cmd: данные — не команды:' -ForegroundColor Cyan
    # Тот же разбор строки настоящим cmd.exe, что у запуска в своём окне, но с start /b — без
    # нового окна. Имя каталога — как у папки Codex старой схемы, где «&» — допустимый знак.
    $probeDir = Join-Path $root 'cmd-probe'
    New-Item -ItemType Directory -Force -Path $probeDir | Out-Null
    $report = Join-Path $probeDir 'args.json'
    $probe = Join-Path $probeDir 'probe.ps1'
    [IO.File]::WriteAllText($probe, "param([string]`$AgentDir, [string]`$Report)`r`n[IO.File]::WriteAllText(`$Report, (ConvertTo-Json -InputObject `$AgentDir -Compress), (New-Object Text.UTF8Encoding `$false))`r`n", (New-Object Text.UTF8Encoding $true))
    # Запуск строкой cmd; ответ — то, что пришло программе как -AgentDir.
    function Invoke-CmdProbe([string]$CmdArguments) {
        Remove-Item -LiteralPath $report -Force -ErrorAction SilentlyContinue
        $cmd = Start-ScrubbedProcess $env:ComSpec $CmdArguments -NoWindow
        [void]$cmd.WaitForExit(15000)
        $answer = Wait-ChildText $report
        if ($answer) { return ($answer | ConvertFrom-Json) }
        return '<нет ответа>'
    }
    function Get-ProbeArguments([string]$AgentDir) {
        return ((@('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $probe, '-AgentDir', $AgentDir, '-Report', $report) | ForEach-Object { ConvertTo-CommandLineArgument ([string]$_) }) -join ' ')
    }
    $title = "Агент & заголовок %PATH% `"x`"`r`nвторая строка"
    # Имя без пробелов и кавычек идёт в строку как есть: «&» в нём — разделитель команд cmd.
    $plainInjected = Join-Path $probeDir 'plain.txt'
    $plain = 'C:\x&echo.>' + $plainInjected
    # Имя со всеми знаками cmd, кавычками и «\"» (переключает режим кавычек cmd).
    $richInjected = Join-Path $probeDir 'rich.txt'
    $rich = 'C:\x&type nul>"' + $richInjected + '"&echo %PATH% !USERNAME! ^ (a) | b < c \"q\" end\'
    $line = Get-ConsoleStartArguments 'powershell.exe' (Get-ProbeArguments $rich) $title -SameConsole
    Assert-True 'cmd без AutoRun и отложенного раскрытия' ($line.StartsWith('/d /v:off /c '))
    $received = Invoke-CmdProbe $line
    Assert-True 'имя со всеми знаками cmd дошло до программы ровно' ($received -ceq $rich) "получено: $received"
    $received = Invoke-CmdProbe (Get-ConsoleStartArguments 'powershell.exe' (Get-ProbeArguments $plain) $title -SameConsole)
    Assert-True 'имя с «&» без пробелов дошло ровно' ($received -ceq $plain) "получено: $received"
    Assert-True 'знаки cmd в именах не выполнились командой' (-not (Test-Path -LiteralPath $plainInjected) -and -not (Test-Path -LiteralPath $richInjected))
    # Негатив-контроль: прежняя строка (без экранирования) на том же имени выполняет вставку.
    if ($plainInjected -notmatch '\s') {
        [void](Invoke-CmdProbe ('/c start "t" /b powershell.exe ' + (Get-ProbeArguments $plain)))
        Assert-True 'негатив-контроль: без экранирования cmd выполняет вставку (проверка различает)' (Test-Path -LiteralPath $plainInjected)
    }

    Write-Host 'Лежащий с принятой работой поднимается:' -ForegroundColor Cyan
    $script:sleepConfig = Get-SupervisorSleepConfig
    $script:sleepState = New-SleepState
    $script:launchRequestedAt = @{}
    $launchGraceSeconds = 120
    $script:supervisorProblems = @{}
    $script:logged = @()
    function global:Write-SupervisorLog([string]$Text) { $script:logged += $Text }
    # Ядро отвечает за каждого спрошенного: работа есть у тех, чьё имя — в $workFor, у прочих — $otherWork.
    $script:asked = @()
    $script:workFor = @()
    $script:workWord = 'work'; $script:otherWork = 'none'
    function global:Get-AgentsPendingWork([string]$Question, [object[]]$Rows) {
        $script:asked += @($Rows).Count
        if ($script:coreSilent -or $Question -ne 'wake') { return }
        foreach ($row in $Rows) { if ($script:workFor -contains $row.Бот) { $script:workWord } else { $script:otherWork } }
    }
    $script:raised = @()
    $script:startError = ''
    function global:Start-AgentFromRow($Row, [switch]$Unattended) {
        $script:raised += $Row.Бот
        if ($script:startError -eq 'locked') { throw (New-AgentLockedError 'замок занят') }
        if ($script:startError) { throw $script:startError }
    }
    function New-DownRow([string]$Name, [string]$State = 'sleeping') { return [pscustomobject]@{ Kind = 'claude'; Key = "claude:$Name"; Бот = $Name; Dir = "C:\x\$Name"; StateCode = $State; ProcessId = 0 } }
    # Взгляд: новая память, спрошено сейчас. Возвращает поднятых.
    function Invoke-WakeLook([object[]]$Rows, [datetime]$At) { $script:raised = @(); $script:pendingWake.NextAt = $At; $script:wakeSaid = (Invoke-PendingWorkWake $Rows $At).Notice; return ($script:raised -join ',') }
    $t0 = Get-Date
    $script:pendingWake = @{ NextAt = [DateTime]::MinValue; Tried = @{} }
    $script:workFor = @('a', 'b', 'c', 'off', 'alive', 'login')
    $rows = @((New-DownRow 'a'), (New-DownRow 'quiet'), (New-DownRow 'b' 'closed'), (New-DownRow 'c' 'sleep-probe-failed'), (New-DownRow 'off' 'access-blocked'), (New-DownRow 'login' 'need-token'), ([pscustomobject]@{ Kind = 'claude'; Бот = 'alive'; Dir = 'C:\x\alive'; StateCode = 'idle'; ProcessId = 7 }))
    Assert-True 'спит, сбой пробы и «закрыт» при выключенном сне; работающих и тех, кого не запустить, не трогают' ((Invoke-WakeLook $rows $t0) -eq 'a,b,c') ($script:raised -join ',')
    Assert-True 'проба Telegram поднятого второй раз не поднимет' ($script:sleepState.LastLaunchAt['C:\x\a'] -eq $t0)
    $script:asked = @()
    Assert-True 'следующий вопрос — через минуту, а не на каждом тике' (-not (Invoke-PendingWorkWake $rows $t0.AddSeconds(59)).Raised -and $script:asked.Count -eq 0)
    # Лёг, не взяв работу: минута за минутой — когда поднимают? Первый раз — сразу ($t0), дальше — как упавшего.
    $raisedAt = @(); $gaveUpAt = @(); $codes = @()
    foreach ($minute in 1..180) {
        if ((Invoke-WakeLook @(New-DownRow 'a') $t0.AddMinutes($minute)) -eq 'a') { $raisedAt += $minute }
        if ($script:wakeSaid -eq (Get-PanelText 'registry.service.notice.gave_up' @{ name = 'a'; count = 3 })) { $gaveUpAt += $minute }
        $codes += Get-RaiseStateCode $script:pendingWake.Tried 'C:\x\a'
    }
    Assert-True 'подъёмы — через 5 и 15 минут после падения, всего три за час, дальше — через час и два' (($raisedAt -join ',') -eq '6,22,83') ($raisedAt -join ',')
    Assert-True 'сдались — сказано один раз' (($gaveUpAt -join ',') -eq '23') ($gaveUpAt -join ',')
    Assert-True 'видно человеку: сначала «упал», потом «ПАДАЕТ» — и через час тоже' ((@($codes | Select-Object -Unique) -join ',') -eq 'crashed,crash-loop') (@($codes | Select-Object -Unique) -join ',')
    $script:agentTokens = @{}; $script:agentTokenMissAt = @{}
    function global:Read-AgentBotToken([string]$Dir) { return '1:a' }
    Assert-True 'и в строке — «ПАДАЕТ», а не «спит»' ((Get-SleepStatusCode 'C:\x\a') -eq 'crash-loop') (Get-SleepStatusCode 'C:\x\a')
    $alive = New-DownRow 'a' 'idle'; $alive.ProcessId = 7
    # Сбой кончился к третьему часу: следующая редкая попытка удаётся, и агент берёт задание.
    $raisedAt = @()
    foreach ($minute in 181..230) { if (-not $raisedAt.Count -and (Invoke-WakeLook @(New-DownRow 'a') $t0.AddMinutes($minute)) -eq 'a') { $raisedAt += $minute; $quiet = -not $script:wakeSaid } }
    Assert-True 'поднялся сам, без уведомления о попытке' (($raisedAt -join ',') -eq '204' -and $quiet) ($raisedAt -join ',')
    $upAt = $t0.AddMinutes(205)
    $null = Invoke-WakeLook @($alive) $upAt
    Assert-True 'ожил — ещё не починился' ((Get-RaiseStateCode $script:pendingWake.Tried 'C:\x\a') -eq 'crash-loop')
    $null = Invoke-WakeLook @($alive) $upAt.AddMinutes(15)
    Assert-True 'проработал 15 минут — больше не «ПАДАЕТ», и это сказано' ((Get-RaiseStateCode $script:pendingWake.Tried 'C:\x\a') -eq '' -and $script:wakeSaid -eq (Get-PanelText 'registry.service.notice.recovered' @{ name = 'a'; down = $t0.AddMinutes(23).ToString('HH:mm'); up = $upAt.ToString('HH:mm') })) $script:wakeSaid
    $script:workFor = @()
    $null = Invoke-WakeLook @(New-DownRow 'a' 'crashed') $t0.AddHours(5)
    Assert-True 'работы больше нет — счёт забыт' (-not $script:pendingWake.Tried.ContainsKey('C:\x\a'))
    # Новое сообщение: кого не поднимали — сразу, сдавшегося — с выдержкой и в тот же счёт.
    $script:raised = @(); $script:pendingWake.Tried = @{}
    Assert-True 'счёта нет — сразу, и счёт начат' ((Start-AgentForMessage (New-DownRow 'a') $t0) -eq $true -and $script:raised.Count -eq 1 -and @($script:pendingWake.Tried['C:\x\a'].Restarts).Count -eq 1)
    # Падает на каждом сообщении, а принятой работы нет: сообщение ждёт в Telegram, проба — раз в минуту.
    $raisedAt = @(0); $gaveUpAt = @(); $byWork = 0
    foreach ($minute in 1..60) {
        if (Invoke-WakeLook @(New-DownRow 'a') $t0.AddMinutes($minute)) { $byWork++ }
        if ($script:wakeSaid -eq (Get-PanelText 'registry.service.notice.gave_up' @{ name = 'a'; count = 3 })) { $gaveUpAt += $minute }
        if (Start-AgentForMessage (New-DownRow 'a') $t0.AddMinutes($minute)) { $raisedAt += $minute }
    }
    Assert-True 'те же выдержки и предел, что у принятой работы; дальше — раз в 15 минут' (($raisedAt -join ',') -eq '0,6,22,38,54') ($raisedAt -join ',')
    Assert-True 'сдались — сказано один раз; без сообщения не поднимает никто' (($gaveUpAt -join ',') -eq '23' -and $byWork -eq 0) ($gaveUpAt -join ',')
    $script:pendingWake.Tried = @{}
    $null = Start-AgentForMessage (New-DownRow 'a') $t0
    $null = Invoke-WakeLook @(New-DownRow 'a') $t0.AddMinutes(1)
    $crashed = Get-RaiseStateCode $script:pendingWake.Tried 'C:\x\a'
    $null = Invoke-WakeLook @(New-DownRow 'a') $t0.AddMinutes(61)
    Assert-True 'упал один раз: «упал», через час без подъёмов забыто' ($crashed -eq 'crashed' -and $script:pendingWake.Tried.Count -eq 0) $crashed
    $null = Start-AgentForMessage (New-DownRow 'a') $t0
    foreach ($minute in 1, 15) { $null = Invoke-WakeLook @($alive) $t0.AddMinutes($minute) }
    Assert-True 'проработал меньше положенного — счёт помнится' $script:pendingWake.Tried.ContainsKey('C:\x\a')
    $null = Invoke-WakeLook @($alive) $t0.AddMinutes(16)
    Assert-True 'проработал 15 минут — забыт: его остановка позже не «упал»' ($script:pendingWake.Tried.Count -eq 0)
    $null = Start-AgentForMessage (New-DownRow 'a') $t0
    Reset-AgentRaises (New-DownRow 'a')
    $null = Invoke-WakeLook @(New-DownRow 'a') $t0.AddMinutes(5)
    Assert-True 'погашенный панелью (сон, пауза) — спит, а не упал' ($script:pendingWake.Tried.Count -eq 0)
    $refused = New-DownRow 'a' 'access-blocked'; $failure = ''
    try { $null = Start-AgentForMessage $refused $t0 } catch { $failure = $_.Exception.Message }
    Assert-True 'отказ до запуска — с причиной и не попытка' ($failure -eq (Get-PanelText 'ps.start.access_blocked' @{ bot = 'a' }) -and $script:pendingWake.Tried.Count -eq 0) $failure
    $script:raised = @()
    $entry = New-RaiseEntry $t0
    $entry.GaveUpAt = $t0; $script:pendingWake.Tried['C:\x\a'] = $entry; $script:raised = @()
    Assert-True 'сдавшийся: рано — не поднят, попытка не потрачена' ((Start-AgentForMessage (New-DownRow 'a') $t0.AddMinutes(14)) -eq $false -and $script:raised.Count -eq 0 -and $entry.Retries -eq 0)
    Assert-True 'выдержка вышла — поднят молча, попытка в счёте' ([string](Start-AgentForMessage (New-DownRow 'a') $t0.AddMinutes(15)) -eq 'quiet' -and $script:raised.Count -eq 1 -and $entry.Retries -eq 1)
    Assert-True 'падение не замечено (работа не читается) — та же выдержка от подъёма, а не навсегда' ((Start-AgentForMessage (New-DownRow 'a') $t0.AddMinutes(29)) -eq $false -and $script:raised.Count -eq 1 -and [string](Start-AgentForMessage (New-DownRow 'a') $t0.AddMinutes(30)) -eq 'quiet')
    $script:pendingWake.Tried = @{}
    $script:otherWork = 'unknown'; $script:supervisorProblems = @{}
    Assert-True 'работа не читается — не поднимают, причина в журнале об этом агенте' ((Invoke-WakeLook @(New-DownRow 'a') $t0) -eq '' -and $script:supervisorProblems.ContainsKey('work:claude:a'))
    $script:otherWork = 'none'; $script:workWord = 'due'; $script:workFor = @('a'); $script:pendingWake.Tried = @{}
    Assert-True 'срок расписания Codex — поднят и сказано, что к сроку' ((Invoke-WakeLook @(New-DownRow 'a') $t0) -eq 'a' -and $script:wakeSaid -eq (Get-PanelText 'ps.notice.schedule.codex_wake' @{ bot = 'a' }) -and -not $script:supervisorProblems.ContainsKey('work:claude:a')) $script:wakeSaid
    $script:workWord = 'work'; $script:pendingWake.Tried = @{}; $script:supervisorProblems = @{}
    $script:launchRequestedAt['C:\x\a'] = $t0
    $script:workFor = @('a')
    Assert-True 'запущен только что — не второй раз' ((Invoke-WakeLook @(New-DownRow 'a') $t0.AddSeconds(30)) -eq '')
    $script:launchRequestedAt.Remove('C:\x\a')
    $script:startError = 'locked'
    $null = Invoke-WakeLook @(New-DownRow 'a') $t0
    Assert-True 'замок занят — не отказ: без журнала, повтор — на следующем взгляде' (@($script:pendingWake.Tried['C:\x\a'].Restarts).Count -eq 0 -and $script:supervisorProblems.Count -eq 0 -and (Invoke-WakeLook @(New-DownRow 'a') $t0.AddMinutes(1)) -eq 'a')
    $script:startError = 'нет лаунчера'
    foreach ($minute in 0, 1, 6) { $null = Invoke-WakeLook @(New-DownRow 'a') $t0.AddMinutes($minute) }
    Assert-True 'не запускается — попытка засчитана' (@($script:pendingWake.Tried['C:\x\a'].Restarts).Count -eq 2)
    Assert-True 'и в журнале один раз' ($script:supervisorProblems.Count -eq 1 -and @($script:logged | Where-Object { $_ -like '*нет лаунчера*' }).Count -eq 1) ($script:logged -join '; ')
    $script:startError = ''
    $script:pendingWake.Tried = @{}
    $many = @(1..120 | ForEach-Object { New-DownRow "m$_" })
    $script:workFor = @($many.Бот)
    $script:asked = @()
    $count = @((Invoke-WakeLook $many $t0) -split ',').Count
    Assert-True 'сотня сразу — порциями, вопрос — частями, остальные — через шаг пробы' ($count -eq $script:sleepConfig.MaxProbes -and ($script:asked -join ',') -eq '50,50,20' -and $script:pendingWake.NextAt -eq $t0.AddSeconds($script:sleepConfig.ProbeSeconds)) "$count; $($script:asked -join ',')"
    $script:coreSilent = $true
    Assert-True 'ядро не ответило — не поднимается никто, в журнале — причина' ((Invoke-WakeLook $rows $t0.AddHours(1)) -eq '' -and $script:supervisorProblems.ContainsKey('pending-work'))
    Assert-True 'и следующий вопрос — через 5 минут: безответный держит цикл до своего срока' ($script:pendingWake.NextAt -eq $t0.AddHours(1).AddMinutes(5))

    Write-Host 'Вопрос ядру — с пределом времени:' -ForegroundColor Cyan
    $slowScript = Join-Path $root 'slow.mjs'
    [IO.File]::WriteAllText($slowScript, "if (process.argv[2] === 'hang') setInterval(() => {}, 1000); else if (process.argv[2] === 'fail') { console.log('x'); process.exit(3); } else console.log(process.argv.slice(2).join('\n'));")
    Assert-True 'ответил — строки вывода, аргументы дошли ровно' ((@(Invoke-NodeLines @($slowScript, 'один два', 'a"b')) -join '|') -eq 'один два|a"b')
    Assert-True 'вышел с ошибкой — ответа нет' (@(Invoke-NodeLines @($slowScript, 'fail')).Count -eq 0)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $hung = @(Invoke-NodeLines @($slowScript, 'hang') 2)
    Assert-True 'завис — снят по сроку, цикл идёт дальше' ($hung.Count -eq 0 -and $clock.Elapsed.TotalSeconds -ge 2 -and $clock.Elapsed.TotalSeconds -lt 20) "$($clock.Elapsed.TotalSeconds) с"

    $clock.Restart()
    $answer = Invoke-Node @($slowScript, 'hang') 2
    Assert-True 'код выхода: завис — его нет, ошибка — с выводом' ($null -eq $answer.Code -and $clock.Elapsed.TotalSeconds -lt 20 -and (Invoke-Node @($slowScript, 'fail')).Code -eq 3 -and @((Invoke-Node @($slowScript, 'fail')).Lines)[0] -eq 'x')
    # Лаунчеры агентов: тот же срок, а окружение — своё, с токеном агента.
    $clock.Restart()
    $answer = Invoke-LauncherNode @($slowScript, 'hang') 2
    Assert-True 'лаунчер: завис — снят по сроку' ($null -eq $answer.Code -and $clock.Elapsed.TotalSeconds -lt 20)
    $savedToken = $env:TELEGRAM_BOT_TOKEN
    try { $env:TELEGRAM_BOT_TOKEN = '1:own'; $answer = Invoke-LauncherNode @('-e', "console.log(process.env.TELEGRAM_BOT_TOKEN); console.error('в stderr')") }
    finally { $env:TELEGRAM_BOT_TOKEN = $savedToken }
    Assert-True 'лаунчер: ответ, stderr и своё окружение' ($answer.Code -eq 0 -and $answer.Lines[0] -eq '1:own' -and $answer.Errors[0] -eq 'в stderr') ($answer | ConvertTo-Json -Compress)
    $jsonScript = Join-Path $root 'json.mjs'
    [IO.File]::WriteAllText($jsonScript, "import { readFileSync, writeFileSync } from 'node:fs'; const arg = (name) => process.argv[process.argv.indexOf(name) + 1]; if (process.argv[2] === 'hang') setInterval(() => {}, 1000); else if (process.argv[2] === 'echo') writeFileSync(arg('--json-out'), JSON.stringify({ got: JSON.parse(readFileSync(arg('--input'), 'utf8')).text, error: 'e' })), process.exitCode = 1;", (New-Object Text.UTF8Encoding $false))
    $text = 'Кириллица "в кавычках" & | %PATH%'
    $answer = Invoke-NodeJson @($jsonScript, 'echo') @{ text = $text }
    Assert-True 'ответ файлом — и при коде ошибки, текст дошёл ровно' ($answer.got -ceq $text -and $answer.error -eq 'e') ($answer | ConvertTo-Json -Compress)
    Assert-True 'ответа нет или завис — пусто' ($null -eq (Invoke-NodeJson @($jsonScript, 'silent')) -and $null -eq (Invoke-NodeJson @($jsonScript, 'hang') $null 2))
    $trees = @(Get-SupervisorAst $repoRoot) + @(Get-ChildItem -LiteralPath (Join-Path $repoRoot 'panel'), (Join-Path $repoRoot 'agents') -Recurse -Filter '*.ps1' | ForEach-Object { [System.Management.Automation.Language.Parser]::ParseFile($_.FullName, [ref]$null, [ref]$null) })
    $bare = @($trees | ForEach-Object { $_.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] -and $n.GetCommandName() -in @('node', 'node.exe') }, $true) } | ForEach-Object { $_.Extent.Text } | Where-Object { $_ -notlike 'node $bridge *' })   # мост — сам агент: работает, пока его не остановят
    Assert-True 'ни цикл, ни лаунчеры не зовут node без срока' ($bare.Count -eq 0) ($bare -join '; ')

    Write-Host 'Дела тика — по строкам последнего прохода:' -ForegroundColor Cyan
    $script:duties = @()
    function Add-Duty([string]$Name, [object[]]$Rows) { $script:duties += ('{0}:{1}' -f $Name, (@($Rows | ForEach-Object { $_.Бот }) -join '+')) }
    function New-LatestRows([string]$Name) { return @([pscustomobject]@{ Бот = $Name; Disabled = $false; Problem = $null }, [pscustomobject]@{ Бот = 'выключен'; Disabled = $true; Problem = $null }) }
    # Тик: $Due — подошли ли сроки тех, кто ходит не на каждом. Возвращает, кто позван и с какими строками.
    function Invoke-DutyTick([switch]$Due, [switch]$Paused) {
        $scheduleSweepSeconds = 60; $panelTimersSyncSeconds = 30; $modelServerEnsureSeconds = 30
        if ($Due) { $script:scheduleNextSweep = $script:panelTimersNextSync = $script:modelServerNextEnsure = [DateTime]::MinValue }
        $script:duties = @(); $script:dutyPaused = [bool]$Paused
        function Test-FleetPaused { return $script:dutyPaused }
        function Select-RowsNotHeldByPause([object[]]$Rows) { return $Rows }
        function Update-AgentSleep([object[]]$Rows) { Add-Duty 'сон' $Rows; if ($script:sleepBreaks) { throw 'сон сломан' } }
        function Invoke-PendingWorkWake([object[]]$Rows) { Add-Duty 'работа' $Rows; return [pscustomobject]@{ Raised = $script:dutyRaised; Notice = '' } }
        function Invoke-ScheduleSweep([object[]]$Rows) { Add-Duty 'расписание' $Rows }
        function Invoke-PanelTimersSync([object[]]$Rows) { Add-Duty 'таймеры' $Rows }
        function Invoke-ModelServerEnsure { Add-Duty 'модели' @() }
        function Invoke-ScheduleDelivery([object[]]$Rows) { Add-Duty 'доставка' $Rows }
        $script:dutyAnswer = Invoke-SupervisorDuties
        return ($script:duties -join ' ')
    }
    $script:sleepBreaks = $false; $script:dutyRaised = $false
    $script:consoleInputs = New-ConsoleInputQueue; $script:timerInputs = @{}
    $script:latestRows = New-LatestRows 'первый'
    $called = Invoke-DutyTick -Due
    Assert-True 'все дела — с включёнными строками прохода' ($called -eq 'сон:первый работа:первый расписание:первый таймеры:первый модели: доставка:первый') $called
    $script:latestRows = New-LatestRows 'второй'
    $called = Invoke-DutyTick
    Assert-True 'новый проход — новые строки у каждого; до срока не зовутся обход, таймеры и модели' ($called -eq 'сон:второй работа:второй доставка:второй') $called
    Assert-True 'сказать и пересчитывать нечего' (-not $script:dutyAnswer.Notice -and -not $script:dutyAnswer.Refresh)
    $called = Invoke-DutyTick -Due -Paused
    Assert-True 'на паузе — только таймеры: подъёмы они задерживают сами' ($called -eq 'таймеры:второй') $called
    $script:sleepBreaks = $true; $script:dutyRaised = $true
    $called = Invoke-DutyTick
    Assert-True 'сбой одного дела другим не мешает и назван; отложенное паузой — сразу после неё' ($called -eq 'сон:второй работа:второй расписание:второй модели: доставка:второй' -and $script:dutyAnswer.Notice -like '*сон сломан*' -and $script:dutyAnswer.Refresh) "$called / $($script:dutyAnswer.Notice)"
    $script:latestRows = @()

    Write-Host 'Цикл супервизора не держит процессор:' -ForegroundColor Cyan
    Assert-True 'без экрана тик 250 мс' ((Get-SupervisorTickMilliseconds $true) -eq 250)
    Assert-True 'с экраном 100 мс: клавиши не запаздывают' ((Get-SupervisorTickMilliseconds $false) -eq 100)
    $source = Get-SupervisorText $repoRoot
    Assert-True 'цикл спит столько, сколько велит Get-SupervisorTickMilliseconds' ($source -match 'Start-Sleep -Milliseconds \$tickMilliseconds' -and $source -notmatch 'Start-Sleep -Milliseconds 50\s')
    Assert-True 'живой агент есть' (Test-AnyRowOccupied @([pscustomobject]@{ ProcessId = 0 }, [pscustomobject]@{ ProcessId = 7 }))
    Assert-True 'лаунчер ещё держит замок — пересчёт нужен' (Test-AnyRowOccupied @([pscustomobject]@{ ProcessId = 0; LockHeld = $true }))
    Assert-True 'живых нет' (-not (Test-AnyRowOccupied @([pscustomobject]@{ ProcessId = 0 })))
    Assert-True 'пустой список' (-not (Test-AnyRowOccupied @()))

    $script:agentTokens = @{}
    $script:agentTokenMissAt = @{}
    $script:tokenReads = 0
    $script:tokenOnDisk = ''
    function global:Read-AgentBotToken([string]$Dir) { $script:tokenReads++; return $script:tokenOnDisk }
    $null = Get-AgentToken 'C:\x\no-token'
    $null = Get-AgentToken 'C:\x\no-token'
    $null = Get-AgentToken 'C:\x\no-token'
    Assert-True 'нет токена — файл не перечитывается на каждом тике' ($script:tokenReads -eq 1) "чтений: $($script:tokenReads)"
    $script:tokenOnDisk = '123:ABC'
    $script:agentTokenMissAt['C:\x\no-token'] = (Get-Date).AddSeconds(-61)
    Assert-True 'через минуту — перечитывается и находит токен' ((Get-AgentToken 'C:\x\no-token') -eq '123:ABC' -and $script:tokenReads -eq 2)
    $null = Get-AgentToken 'C:\x\no-token'
    Assert-True 'найденный токен — из памяти' ($script:tokenReads -eq 2)

    Write-Host 'Сверка набору не помешала, и он ей — тоже:' -ForegroundColor Cyan
    Receive-ShadowAnswer
    Assert-True 'решатель жив, сбоев сверки нет' ($script:shadow.Process -and -not $script:shadow.Process.HasExited -and $script:shadow.Faults.Count -eq 0) (@($script:shadow.Faults.Keys) -join ', ')
}
finally {
    Stop-SupervisorShadow
    $env:AGENT_CONSOLE_HOME = $savedShadowHome
    if (-not (Remove-TestTempDir $root)) { $script:failed++ }
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed) -ForegroundColor $(if ($failed) { 'Red' } else { 'Green' })
if ($failed) { exit 1 }
