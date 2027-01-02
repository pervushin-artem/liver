# Дела одного тика цикла супервизора: сон и пробуждение, работа на диске, расписание, таймеры панели, сервер
# моделей, ввод в консоль. Каждое — своя подсистема; сбой одной — строка уведомления, а не упавший пульт.
# Модуль супервизора Windows: подключается точкой из panel\launch-all.ps1 и держит только
# функции — состояние ($script:… и настройки) заводит launch-all.ps1 до первого вызова.

# Строки — последнего прохода ($script:latestRows), включённые, одни на все дела. Ответ: Notice — что сказать
# ('' — нечего), Refresh — кого-то подняли, усыпили или набрали ему задание: строки пересчитать скоро.
function Invoke-SupervisorDuties {
    $rows = @(Get-ActiveRows $script:latestRows)
    $paused = [bool](Test-FleetPaused)
    $done = [pscustomobject]@{ Notice = ''; Refresh = $false }

    # Сон. Запросы к Telegram уходят асинхронно: здесь только снятие готовых ответов и постановка новых.
    if (-not $paused) {
        try { $said = Update-AgentSleep (Select-RowsNotHeldByPause $rows) }
        catch { $said = Get-PanelText 'ps.notice.sleep_failed' @{ error = $_.Exception.Message } }
        if ($said) { $done.Notice = $said; $done.Refresh = $true }

        # Лежащий, которого ждёт работа на диске: Telegram о ней уже не скажет.
        try {
            $wake = Invoke-PendingWorkWake (Select-RowsNotHeldByPause $rows)
            if ($wake.Notice) { $done.Notice = $wake.Notice }
            if ($wake.Raised -or $wake.Notice) { $done.Refresh = $true }
        }
        catch { $done.Notice = Get-PanelText 'ps.notice.sleep_failed' @{ error = $_.Exception.Message } }
    }

    # Расписание. Пересмотр раз в минуту — он читает транскрипты и зовёт node, это дорого для тика.
    # Доставка проверяется на каждом тике: пока доставлять нечего, это сравнения по памяти.
    if (-not $paused -and (Get-Date) -ge $script:scheduleNextSweep) {
        $script:scheduleNextSweep = (Get-Date).AddSeconds($scheduleSweepSeconds)
        try { $said = Invoke-ScheduleSweep $rows }
        catch { $said = Get-PanelText 'ps.notice.schedule_sweep_failed' @{ error = $_.Exception.Message } }
        if ($said) { $done.Notice = $said }
    }

    # Таймеры панели: раз в 30 с — сообщить, кто спит, поднять к сроку, доставить сессиям без слушателя и
    # заодно убедиться, что планировщик жив. И на паузе: просьбы поднять она задерживает сама.
    if ((Get-Date) -ge $script:panelTimersNextSync) {
        $script:panelTimersNextSync = (Get-Date).AddSeconds($panelTimersSyncSeconds)
        try { $said = Invoke-PanelTimersSync $rows }
        catch { $said = Get-PanelText 'ps.notice.timers_failed' @{ error = $_.Exception.Message } }
        if ($said) { $done.Notice = $said; $done.Refresh = $true }
    }

    if (-not $paused -and (Get-Date) -ge $script:modelServerNextEnsure) {
        $script:modelServerNextEnsure = (Get-Date).AddSeconds($modelServerEnsureSeconds)
        try { $null = Invoke-ModelServerEnsure; $script:modelServerLastError = '' }
        catch {
            # Сбой сервера моделей пульт не закрывает и в каждой строке не повторяется.
            $text = [string]$_.Exception.Message
            if ($text -ne $script:modelServerLastError) { Write-SupervisorLog "model server: $text" }
            $script:modelServerLastError = $text
        }
    }

    $said = ''
    if (-not $paused) {
        try { $said = Invoke-ScheduleDelivery $rows }
        catch { $said = Get-PanelText 'ps.notice.schedule_delivery_failed' @{ error = $_.Exception.Message } }
    }
    if ($script:consoleInputs.Count -gt 0) { Clear-AbandonedConsoleInputs $script:consoleInputs (Get-Date) }
    if ($script:timerInputs.Count -gt 0) {
        try { $typed = Update-TimerConsoleInputs (Get-Date); if ($typed) { $said = $typed } }
        catch { $said = Get-PanelText 'ps.notice.timers_failed' @{ error = $_.Exception.Message } }
    }
    if ($said) { $done.Notice = $said; $done.Refresh = $true }
    return $done
}
