# Таймеры панели: сверка с демоном таймеров (Invoke-PanelTimersSync) и набор событий в консоль
# сессии без слушателя — захват, ввод, отметка «доставлено». Решение — agent-panel-timers.ps1.
# Модуль супервизора Windows: подключается точкой из panel\launch-all.ps1 и держит только
# функции — состояние ($script:… и настройки) заводит launch-all.ps1 до первого вызова.

function Invoke-PanelTimersSync([object[]]$Rows) {
    # По отметке о коде обмен узнаёт демона прежней версии (ensureDaemon): она нужна и без сна, и без живых агентов.
    Update-AgentCodeChangedAt
    $sleeping = @($Rows | Where-Object { [string]$_.StateCode -in @('sleeping', 'sleep-probe-failed') } | ForEach-Object { Get-RowAgentId $_ } | Where-Object { $_ })
    $sync = Invoke-TimersCli @('panel-sync') @{ sleeping = @($sleeping) }
    $script:panelTimersSync = $sync
    $notice = ''
    $actions = @(Resolve-PanelTimerActions $sync $Rows { param($row) Test-RowAlive $row })
    Set-ShadowTimers $sync $actions $Rows
    $now = Get-Date
    $seen = @{}
    $marked = @{}
    if (@($actions | Where-Object Kind -eq 'start').Count -gt 0) {
        # Строка могла устареть на секунды: запуск по ней поднял бы второй экземпляр.
        $script:processSnapshot = $null
        $fresh = @(Get-ActiveRows @(Get-AgentStatusRows))
    }
    foreach ($action in @($actions | Where-Object { $_.Kind -ne 'start' -or -not (Test-PauseHoldsAgent ([string]$_.Row.Key) -OrStarting) })) {
        switch ($action.Kind) {
            'start' {
                $row = $(if ($action.Row.Key) { Find-RowByKey $fresh ([string]$action.Row.Key) } else { $null })
                if (-not $row) { $row = $action.Row }
                $result = Invoke-PanelActionSafely 'start' $row '' $fresh -Unattended
                if ($result.Locked) { continue }   # прежний лаунчер ещё убирает: просьба остаётся, следующий обмен повторит
                $null = Invoke-TimersCli @('clear-start', '--agent', $action.Agent)
                if ($result.Ok) { $notice = Get-PanelText 'ps.notice.timers.starting' @{ bot = $row.Бот } }
                else {
                    $reason = Remove-PanelErrorPrefix ([string]$result.Message)
                    $null = Invoke-TimersCli @('start-failed', '--agent', $action.Agent) @{ reason = (Get-PanelText 'ps.timers.not_started' @{ reason = $reason }) }
                    $notice = Get-PanelText 'ps.notice.timers.start_failed' @{ bot = $row.Бот; reason = $reason }
                }
            }
            'clear' { $null = Invoke-TimersCli @('clear-start', '--agent', $action.Agent) }
            'mark' {
                $marked[(Get-TimerInputKey $action.Agent @($action.Events))] = $true
                Save-TimerTypedMark $action $now
            }
            'inject' {
                $seen[(Get-TimerInputKey $action.Agent @($action.Events))] = $true
                $injected = Start-TimerConsoleInput $action $now
                if ($injected) { $notice = $injected }
            }
        }
    }
    Repair-TimerConsoleInputs $seen $now
    # Пауза отметки набора, которого обмен больше не просит и который не ждёт отметки, — забыть.
    foreach ($key in @($(if ($script:timerMarkRetries) { $script:timerMarkRetries.Keys }))) {
        if (-not $marked.ContainsKey($key) -and -not $script:timerInputs.ContainsKey($key)) { $script:timerMarkRetries.Remove($key) }
    }
    # Темы журнала отметки такого набора — тоже: иначе набор, отметка которого так и не записалась,
    # а события ушли из ящика, оставлял бы свою тему навсегда.
    foreach ($topic in @($script:supervisorProblems.Keys | Where-Object { $_ -like 'timer-mark:timer|*' -or $_ -like 'timer-receipt:timer|*' })) {
        $key = $topic.Substring($topic.IndexOf(':') + 1)
        if (-not $marked.ContainsKey($key) -and -not $script:timerInputs.ContainsKey($key)) { Clear-SupervisorProblem $topic }
    }
    return $notice
}

function Get-TimerInputKey([string]$Agent, [string[]]$Events) {
    return ('timer|{0}|{1}' -f $Agent, ((@($Events) | Sort-Object) -join ','))
}

# Ввод по действию inject (Resolve-PanelTimerActions): агент жив и простаивает.
function Start-TimerConsoleInput($Action, $Now) {
    $key = Get-TimerInputKey $Action.Agent @($Action.Events)
    foreach ($other in @($script:timerInputs.Keys)) {
        $known = $script:timerInputs[$other]
        if ($known.Agent -ne $Action.Agent -or $other -eq $key) { continue }
        # Прежний набор ещё у будильника или напечатан, но не отмечен — новый подождёт.
        $attempt = $script:consoleInputs[$other]
        if ($known.Typed -or ($attempt -and $attempt.Process)) { return '' }
        # Прежний набор не напечатан, а событий стало больше: его заменяет полный.
        Remove-ConsoleInput $script:consoleInputs $other
        $script:timerInputs.Remove($other)
    }
    if (-not $script:timerInputs.ContainsKey($key)) {
        $script:timerInputs[$key] = @{ Agent = [string]$Action.Agent; Events = @($Action.Events); Row = $Action.Row; Typed = $false }
    }
    $entry = $script:timerInputs[$key]
    $entry.Row = $Action.Row
    if ($entry.Typed) { return '' }
    $state = Update-ConsoleInput $script:consoleInputs $key $Now
    if ($state -eq 'failed') { Write-ConsoleInputFailure $key $Action.Row; Undo-TimerConsoleClaim $key }
    if ($state -eq 'none' -or $state -eq 'ready') {
        if (-not (Test-ConsoleInputReady $Action.Row $Now)) { return '' }
        $claim = Request-TimerConsoleClaim $key
        if ($claim.failed) {
            # Ядро не ответило: набор остаётся, повтор — с прежней растущей паузой.
            $attempt = $script:consoleInputs[$key]
            if ($attempt) { Set-ConsoleInputRetry $attempt $Now }
            return ''
        }
        if (-not $claim.claimed) {
            # События забрал слушатель (или они ушли из ящика): этот набор больше не нужен.
            Remove-ConsoleInput $script:consoleInputs $key
            $script:timerInputs.Remove($key)
            return ''
        }
        $state = Start-TrackedConsoleInput $key $Action.Row ([string]$Action.Prompt) $Now ([string]$claim.typeBefore)
        if ($state -eq 'failed') { Undo-TimerConsoleClaim $key }
    }
    if ($state -eq 'sent') { return (Complete-TimerConsoleInput $key) }
    return ''
}

# Захват событий набора до будильника (timers.mjs claimConsole). Путь квитанции — файлом: в нём
# бывает кириллица профиля. Возвращает ответ ядра (claimed, typeBefore); ядро не ответило —
# claimed = $false и failed = $true.
function Request-TimerConsoleClaim([string]$Key) {
    $entry = $script:timerInputs[$Key]
    $receipt = (Get-ConsoleInputPaths ([string]$entry.Row.Dir) $Key).Receipt
    try { $result = Invoke-TimersCli @('console-claim', '--agent', $entry.Agent, '--events', (@($entry.Events) -join ',')) @{ receipt = $receipt } }
    catch {
        [void](Write-SupervisorProblem "timer-claim:$Key" 'ps.log.timer_claim_failed' @{ bot = $entry.Row.Бот; error = $_.Exception.Message })
        return [pscustomobject]@{ claimed = $false; failed = $true }
    }
    Clear-SupervisorProblem "timer-claim:$Key"
    if ($result -and $result.claimed) { return $result }
    return [pscustomobject]@{ claimed = $false; failed = $false }
}

# Попытка не удалась: события снова свободны — их возьмёт слушатель или следующая попытка.
# Не снялся захват — протухнет сам (timers.mjs CONSOLE_CLAIM_MS).
function Undo-TimerConsoleClaim([string]$Key) {
    $entry = $script:timerInputs[$Key]
    try { $null = Invoke-TimersCli @('console-release', '--agent', $entry.Agent, '--events', (@($entry.Events) -join ',')) }
    catch { [void](Write-SupervisorProblem "timer-release:$Key" 'ps.log.timer_release_failed' @{ bot = $entry.Row.Бот; error = $_.Exception.Message }); return }
    Clear-SupervisorProblem "timer-release:$Key"
}

function Save-TimerDeliveredMark([string]$Key, [string]$Agent, [string[]]$Events, [string]$Bot, $Now) {
    if (-not $script:timerMarkRetries) { $script:timerMarkRetries = @{} }
    $retry = $script:timerMarkRetries[$Key]
    if ($retry -and $Now -lt $retry.RetryAt) { return $false }
    try { $null = Invoke-TimersCli @('delivered', '--agent', $Agent, '--events', (@($Events) -join ','), '--via', 'console') }
    catch {
        [void](Write-SupervisorProblem "timer-mark:$Key" 'ps.log.timer_mark_failed' @{ bot = $Bot; error = $_.Exception.Message })
        if (-not $retry) { $retry = @{ Failures = 0; RetryAt = [DateTime]::MinValue }; $script:timerMarkRetries[$Key] = $retry }
        Set-ConsoleInputRetry $retry $Now
        return $false
    }
    $script:timerMarkRetries.Remove($Key)
    Clear-SupervisorProblem "timer-mark:$Key"
    return $true
}

# Действие mark: события набраны (квитанция в событии), а отметка не записана — например,
# панель перезапустилась между вводом и отметкой.
function Save-TimerTypedMark($Action, $Now = (Get-Date)) {
    $bot = $(if ($Action.Row) { [string]$Action.Row.Бот } else { [string]$Action.Agent })
    $key = Get-TimerInputKey $Action.Agent @($Action.Events)
    [void](Save-TimerDeliveredMark $key ([string]$Action.Agent) @($Action.Events) $bot $Now)
}

# Каждый тик, пока есть ввод событий: будильник закончил — итог. Возвращает строку уведомления.
function Update-TimerConsoleInputs($Now) {
    $notice = ''
    foreach ($key in @($script:timerInputs.Keys)) {
        $entry = $script:timerInputs[$key]
        if ($entry.Typed) { continue }   # отметку повторяет обмен с таймерами (Repair-TimerConsoleInputs)
        $state = Update-ConsoleInput $script:consoleInputs $key $Now
        if ($state -eq 'sent') { $done = Complete-TimerConsoleInput $key; if ($done) { $notice = $done } }
        elseif ($state -eq 'failed') { Write-ConsoleInputFailure $key $entry.Row; Undo-TimerConsoleClaim $key }
        elseif ($state -eq 'none') { $script:timerInputs.Remove($key) }
    }
    return $notice
}

# Квитанция есть: события напечатаны — отметить доставленными. Не записалось — помнятся
# напечатанными (второй раз не набираются), запись повторяет следующий обмен с таймерами.
function Complete-TimerConsoleInput([string]$Key, $Now = (Get-Date)) {
    $entry = $script:timerInputs[$Key]
    if (-not $entry.Typed) {
        # Будильник вышел с кодом 0, а файл квитанции не записал: пишем его сами — по нему ядро
        # считает события набранными (захват с этим путём), и после перезапуска тоже.
        $receipt = (Get-ConsoleInputPaths ([string]$entry.Row.Dir) $Key).Receipt
        try { if (-not [IO.File]::Exists($receipt)) { [IO.File]::WriteAllText($receipt, 'ok') } }
        catch { [void](Write-SupervisorProblem "timer-receipt:$Key" 'ps.log.console_receipt_write' @{ path = $receipt; error = $_.Exception.Message }) }
    }
    $entry.Typed = $true
    if (-not (Save-TimerDeliveredMark $Key $entry.Agent @($entry.Events) ([string]$entry.Row.Бот) $Now)) { return '' }
    Clear-SupervisorProblem "console-input:$Key"
    Confirm-ConsoleInputDone ([string]$entry.Row.Dir) $Key
    $script:timerInputs.Remove($Key)
    return (Get-PanelText 'ps.notice.timers.injected' @{ bot = $entry.Row.Бот })
}

# После обмена с таймерами: повторить несохранённые отметки и снять с учёта ввод, которого
# этот обмен больше не просит (события забрал слушатель, агент пропал), если будильника нет.
function Repair-TimerConsoleInputs([hashtable]$Seen, $Now) {
    foreach ($key in @($script:timerInputs.Keys)) {
        $entry = $script:timerInputs[$key]
        if ($entry.Typed) { [void](Complete-TimerConsoleInput $key $Now); continue }
        if ($Seen.ContainsKey($key)) { continue }
        $attempt = $script:consoleInputs[$key]
        if ($attempt -and $attempt.Process) { continue }
        Remove-ConsoleInput $script:consoleInputs $key
        $script:timerInputs.Remove($key)
    }
}
