# Действия пульта и веб-панели: Invoke-PanelAction (команды runtime\commands и клавиши экрана),
# снимок status.json для веба (Publish-PanelStatus) и ответы на команды.
# Модуль супервизора Windows: подключается точкой из panel\launch-all.ps1 и держит только
# функции — состояние ($script:… и настройки) заводит launch-all.ps1 до первого вызова.

# --- Действия пульта ---------------------------------------------------------
#
# Одно место исполнения на оба входа: клавиши консоли и команды веб-панели
# приходят сюда же. Набор веток равен списку console-core/panel-actions.json
# (tests/test-agent-status.mjs держит равенство) — отдельной «веб-копии» запуска
# и остановки нет.
function New-PanelActionResult([bool]$Ok, [string]$Message, [int]$RefreshMs = 700, [bool]$Quit = $false) {
    return [pscustomobject]@{ Ok = $Ok; Message = $Message; RefreshMs = $RefreshMs; Quit = $Quit }
}

function Find-RowByKey([object[]]$Rows, [string]$Key) {
    return ($Rows | Where-Object { [string]$_.Key -eq $Key } | Select-Object -First 1)
}

# Решение человека об агенте: остановил (отметка на диске, operator-stop.ps1) или запустил. Счёт подъёмов в обоих
# случаях — заново. Секретаря отметка держит «в резерве»; Claude и Codex спят, и она удерживает их от
# работы, принятой до остановки.
function Set-AgentOperatorIntent($Row, [bool]$Stopped) {
    if (-not $Row -or -not $Row.Dir) { return }
    $dir = [string]$Row.Dir
    try { if ($Stopped) { Set-AgentOperatorStop $dir } else { Clear-AgentOperatorStop $dir } }
    catch {
        # Секретаря без отметки снова поднял бы сторож: сказать сразу. Остановке остальных сбой не помеха.
        if ($Row.Kind -eq 'secretary') { throw }
        Write-SupervisorLog "отметка «остановлен человеком» агента $($Row.Бот) не записана: $($_.Exception.Message)"
    }
    Reset-AgentRaises $Row
    # Остановлен, пока поднимался: новое сообщение не ждёт, пока выйдет срок прежнего запуска.
    if ($Stopped -and $script:launchRequestedAt) { $script:launchRequestedAt.Remove($dir) }
    # Запущен: остановка, не успевшая к поднимавшемуся (agent-quit.ps1), отменена.
    if (-not $Stopped -and $script:lateStops) { $script:lateStops.Remove([string]$Row.Key) }
}

# Забыть счёт подъёмов: человек решил, или агента погасила сама панель (сон, пауза, выход), — он не упал.
function Reset-AgentRaises($Row) {
    if ($Row.Kind -eq 'secretary') { Reset-RaiseMemory $script:secretaryWatch ([string]$Row.Dir) }
    elseif ($script:pendingWake) { Reset-RaiseMemory $script:pendingWake.Tried ([string]$Row.Dir) }
    Add-ShadowDone 'reset' ([string]$Row.Key) (Get-Date)
}

# Команда чату агента в режиме «сессия на чат»: файл в chats\<ключ>\control\, его забирает
# роутер (claude-router/router.mjs). Живую сессию посреди хода роутер не обрывает:
# «усыпить» и «перезапустить» исполняются по окончании хода.
function Send-ChatControl($Row, [string]$ChatKey, [string]$Action, [string]$What) {
    if (-not (Get-RowEngine $Row).perChat) { return (New-PanelActionResult $false (Get-PanelText 'ps.chat.claude_only')) }
    if ($ChatKey -notmatch '^(dm|grp)-\d{1,20}$') { return (New-PanelActionResult $false (Get-PanelText 'ps.chat.bad_key' @{ chat = $ChatKey })) }
    $chatDir = Join-Path (Get-EngineChatsDir $Row.Dir (Get-RowEngine $Row)) $ChatKey
    if (-not (Test-Path -LiteralPath $chatDir)) { return (New-PanelActionResult $false (Get-PanelText 'ps.chat.no_chat' @{ bot = $Row.Бот; chat = $ChatKey })) }
    $controlDir = Join-Path $chatDir 'control'
    New-Item -ItemType Directory -Force -Path $controlDir | Out-Null
    $name = '{0:D19}-{1}' -f [DateTime]::UtcNow.Ticks, [guid]::NewGuid().ToString('N')
    $body = ConvertTo-Json -Compress -InputObject ([ordered]@{ action = $Action; at = (Get-Date).ToUniversalTime().ToString('o') })
    $tmp = Join-Path $controlDir "$name.tmp"
    # -ErrorAction Stop: иначе неудачный перенос (ErrorActionPreference супервизора — Continue)
    # прошёл бы молча, человек увидел бы «готово», а роутер команды не получил бы.
    try {
        [IO.File]::WriteAllText($tmp, $body, (New-Object Text.UTF8Encoding $false))
        Move-Item -LiteralPath $tmp -Destination (Join-Path $controlDir "$name.json") -ErrorAction Stop
    }
    catch {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        return (New-PanelActionResult $false (Get-PanelText 'ps.chat.not_sent' @{ bot = $Row.Бот; chat = $ChatKey; error = $_.Exception.Message }))
    }
    $tail = $(if (Test-RowAlive $Row) { '' } else { ' ' + (Get-PanelText 'ps.chat.router_down') })
    return (New-PanelActionResult $true ((Get-PanelText 'ps.chat.done' @{ bot = $Row.Бот; chat = $ChatKey; what = $What }) + $tail) 1500)
}

# «Остановить» → «Всех агентов»; -Collective — «Всё»: агенты гасятся вместе с супервизором, и это не решение о
# каждом из них (Stop-AgentRowsBounded) — следующий старт поднимает их по своим правилам.
function Stop-AllAgents([object[]]$Rows, [switch]$Collective) {
    $lifted = @(Stop-PauseResumeOf $Rows -Collective:$Collective)
    $alive = @($Rows | Where-Object { Test-RowOccupied $_ })
    $rising = @()
    if (-not $Collective) {
        # Лежащих, которых подняла бы принятая работа, и ещё поднимающихся решение человека удерживает так же.
        foreach ($lying in @($Rows | Where-Object { -not $_.Disabled -and -not $_.Problem -and -not (Test-RowOccupied $_) })) {
            if (Stop-RisingAgent $lying) { $rising += [string]$lying.Бот } elseif ($lying.Kind -eq 'secretary') { continue }
            Set-AgentOperatorIntent $lying $true
        }
    }
    if ($alive.Count -eq 0 -and $lifted.Count -gt 0) { return (New-PanelActionResult $true (Get-PanelText 'pause.answer.dismissed' @{ names = ($lifted -join ', ') })) }
    if ($alive.Count -eq 0 -and $rising.Count -gt 0) { return (New-PanelActionResult $true (Get-PanelText 'ps.action.stopping' @{ name = ($rising -join ', ') })) }
    if ($alive.Count -eq 0) { return (New-PanelActionResult $true (Get-PanelText 'ps.action.stop_all_none')) }
    # Все сразу и с общим пределом (panel/agent-quit.ps1): занятый агент не держит ни
    # остальных, ни ответ на команду. Пока ждём, пульс идёт — служба не «зависла».
    $result = Stop-AgentRowsBounded $alive -Collective:$Collective -OnProgress {
        param($Done, $Total, $Waiting)
        if (((Get-Date) - $script:lastPublishAt).TotalSeconds -lt 2) { return }
        $who = $(if (@($Waiting).Count) { @($Waiting)[0] } else { '' })
        Publish-PanelStatus $script:latestRows (Get-PanelText 'ps.notice.stopping_all' @{ done = $Done; total = $Total; name = $who })
    }
    $message = Format-StopRowsResult $result
    if (@($result.Failed).Count -gt 0) { return (New-PanelActionResult $false $message) }
    $tail = $(if ($script:sleepEnabled) { ' ' + (Get-PanelText 'ps.action.stop_all_sleep_tail') } else { '' })
    return (New-PanelActionResult $true ($message + $tail) 1500)
}

# -Unattended — действие не человека, а таймера: занятый замок не ждут (Start-AgentFromRow).
function Invoke-PanelAction([string]$Action, $Row, [string]$Value, [object[]]$Rows, [switch]$Unattended) {
    $needsRow = @($script:panelActions.Actions | Where-Object { $_.id -eq $Action -and $_.scope -in @('agent', 'chat') }).Count -gt 0
    if ($needsRow -and -not $Row) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.no_agent')) }
    # Агент без каталога (негодный проект в реестре): действие с ним — отказ с причиной. Действия
    # флота (выход, сон, «остановить всех») выбранная строка не касается.
    if ($needsRow -and $Row.Problem) { return (New-PanelActionResult $false ([string]$Row.Problem)) }
    $name = $(if ($Row) { '{0}/{1}' -f (Get-RowProviderLabel $Row), $Row.Бот } else { '' })
    switch ($Action) {
        'start' {
            if (Test-RowAlive $Row) {
                if (-not $Unattended) { Set-AgentOperatorIntent $Row $false }   # мог встать сразу после «Остановить»: теперь его оставляют
                return (New-PanelActionResult $false (Get-PanelText 'ps.action.already_running' @{ name = $name }))
            }
            if ($Row.StateCode -eq 'need-token') { return (New-PanelActionResult $false (Get-PanelText 'ps.action.no_token' @{ name = $name })) }
            try { Start-AgentFromRow $Row -Unattended:$Unattended }
            catch {
                # Замок держит лаунчер, который уже поднимает агента: человек решил — пусть работает.
                if (-not $Unattended -and (Test-AgentLockedError $_)) { Set-AgentOperatorIntent $Row $false }
                throw
            }
            if (-not $Unattended) { Set-AgentOperatorIntent $Row $false }   # таймер — не человек: счёт подъёмов упавшего он не обнуляет
            # Агент на модели этой машины или DeepSeek, чья модель не включена в веб-панели,
            # поднимется и будет отвечать «работать не могу» — сказать об этом сразу.
            $rowEngine = Get-RowEngine $Row
            if ($rowEngine -and -not (Test-AgentModelOn $rowEngine ([string]$Row.Бот))) {
                if ([string]$rowEngine.modelSource -eq 'api') { return (New-PanelActionResult $true (Get-PanelText 'ps.action.starting_deepseek_off' @{ name = $name })) }
                return (New-PanelActionResult $true (Get-PanelText 'ps.action.starting_local_off' @{ name = $name }))
            }
            return (New-PanelActionResult $true (Get-PanelText 'ps.action.starting' @{ name = $name }))
        }
        'stop' {
            # Подъём после паузы отменяется и у того, кто ещё не запущен: ждать порции ему незачем.
            $lifted = @(Stop-PauseResumeOf @($Row))
            if (-not (Test-RowOccupied $Row)) {
                $rising = Stop-RisingAgent $Row
                # Гасить нечего, но решено: принятая раньше работа его больше не поднимет.
                if ($rising -or $Row.Kind -ne 'secretary') { Set-AgentOperatorIntent $Row $true }
                if ($lifted.Count -gt 0) { return (New-PanelActionResult $true (Get-PanelText 'pause.answer.dismissed' @{ names = $name })) }
                # Упавший, которого супервизор собирался поднять снова, — остановлен, как у службы Linux и macOS.
                if ($rising -or ($Row.Kind -ne 'secretary' -and $Row.StateCode -in @('crashed', 'crash-loop'))) { return (New-PanelActionResult $true (Get-PanelText 'ps.action.stopping' @{ name = $name })) }
                return (New-PanelActionResult $false (Get-PanelText 'ps.action.not_running' @{ name = $name }))
            }
            Set-AgentOperatorIntent $Row $true
            Stop-AgentFromRow $Row
            return (New-PanelActionResult $true (Get-PanelText 'ps.action.stopping' @{ name = $name }))
        }
        'reserve' { return (Invoke-SecretaryReserve $Row $name) }
        'restart' {
            Restart-AgentFromRow $Row
            Set-AgentOperatorIntent $Row $false
            return (New-PanelActionResult $true (Get-PanelText 'ps.action.restarting' @{ name = $name }) 1500)
        }
        'wake' {
            if (-not (Get-RowEngine $Row).wake) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.wake_claude_only')) }
            if (-not (Test-RowAlive $Row)) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.wake_no_window' @{ name = $name })) }
            # Процесса агента не видно, известен только лаунчер: его консоль может быть окном человека.
            if ($Row.StateCode -eq 'manual') { return (New-PanelActionResult $false (Get-PanelText 'ps.action.wake_manual' @{ name = $name })) }
            Send-AgentWake $Row
            # Ручная побудка не тратит автоматические попытки, но сбрасывает паузу —
            # иначе авто сработает сразу следом.
            $wake = $script:wakeState[$Row.Dir]
            if ($wake) { $wake.LastAttempt = Get-Date }
            return (New-PanelActionResult $true (Get-PanelText 'ps.action.wake_sent' @{ name = $name }) 3000)
        }
        'model' {
            if (-not (Get-RowEngine $Row).liveModelSwitch) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.model_codex')) }
            # Прошлая модель (claude-models.json, legacy) принимается: её выбирает только владелец.
            if (-not (Test-ClaudeModelKnown $Value)) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.model_unknown' @{ model = $Value })) }
            $choice = [pscustomobject]@{ Id = $Value; Label = (Get-ClaudeModelLabel $Value) }
            if ($choice.Id -eq $Row.ModelId) { return (New-PanelActionResult $true (Get-PanelText 'ps.action.model_same' @{ model = $choice.Label })) }
            $wasRunning = Test-RowAlive $Row
            # Модель живёт в реестре (её читает лаунчер); model.txt — копия. Агент вне реестра
            # (старая схема) — только model.txt.
            $agentId = Split-Path -Leaf $Row.Dir
            $code = (Invoke-Node @((Join-Path $repoRoot 'console-core\model-cli.mjs'), 'set', $agentId, $choice.Id) 30).Code
            if ($code -ne 0) {
                # Ядро не ответило в срок или не записало модель агента из реестра: «сменена» было бы неправдой.
                if ($null -eq $code -or @((Read-AgentConsoleConfig).Agents | Where-Object { $_.Id -eq $agentId }).Count) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.model_unconfirmed' @{ bot = $Row.Бот })) }
                Set-Content -LiteralPath (Join-Path $Row.Dir 'model.txt') -Value $choice.Id -Encoding Ascii -NoNewline
            }
            if ($wasRunning) {
                Restart-AgentFromRow $Row
                return (New-PanelActionResult $true (Get-PanelText 'ps.action.model_resume' @{ bot = $Row.Бот; model = $choice.Label }) 1500)
            }
            return (New-PanelActionResult $true (Get-PanelText 'ps.action.model_set' @{ bot = $Row.Бот; model = $choice.Label }))
        }
        'stop-all' { return (Stop-AllAgents $Rows) }
        'sleep' {
            $enable = $(if ($Value -eq 'on') { $true } elseif ($Value -eq 'off') { $false } else { -not $script:sleepEnabled })
            $notSaved = Set-SleepEnabled $enable
            $message = $(if ($script:sleepEnabled) {
                Get-PanelText 'ps.action.sleep_on' @{ minutes = $sleepIdleMinutes }
            } else { Get-PanelText 'ps.action.sleep_off' })
            if ($notSaved) { return (New-PanelActionResult $false ($message + ' ' + (Get-PanelText 'ps.action.sleep_not_saved' @{ error = $notSaved }))) }
            return (New-PanelActionResult $true $message 0)
        }
        'timers' {
            # Таймеры панели агента. С клавиатуры консоли (value = screen) — экран
            # управления; командой веб-панели (value = sync) — немедленная обработка
            # таймеров вместо ожидания очередного обхода: подъём к сроку, доставка
            # ждущего. Экран окна не открывается по команде извне: он ждал бы клавиш.
            if (-not (Test-RowSupportsTimers $Row)) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.timers_unsupported')) }
            if (-not $script:headless -and $Value -eq 'screen') {
                Show-AgentTimersScreen $Row $null
                # Экран таймеров рисовал поверх: картинку панели — заново целиком.
                Clear-Host
                $script:uiCache = @{}
                $script:uiLineCount = 0
            }
            $syncNotice = Invoke-PanelTimersSync $Rows
            $script:panelTimersNextSync = (Get-Date).AddSeconds($panelTimersSyncSeconds)
            $agentId = Get-RowAgentId $Row
            $own = @($script:panelTimersSync.timers | Where-Object { $_.agent -eq $agentId })
            $summary = Get-AgentTimersSummaryText $own
            return (New-PanelActionResult $true ('{0}: {1}{2}' -f $Row.Бот, $summary, $(if ($syncNotice) { ' ' + $syncNotice } else { '' })) 700)
        }
        'pause' { return (Invoke-AgentPause $Value $Rows) }
        'chat-stop' { return (Send-ChatControl $Row $Value 'stop' (Get-PanelText 'ps.chat.what.stop')) }
        'chat-restart' { return (Send-ChatControl $Row $Value 'restart' (Get-PanelText 'ps.chat.what.restart')) }
        'chat-reset-context' { return (Send-ChatControl $Row $Value 'reset-context' (Get-PanelText 'ps.chat.what.reset_context')) }
        'chat-resume-loop' { return (Send-ChatControl $Row $Value 'resume-loop' (Get-PanelText 'ps.chat.what.resume_loop')) }
        'refresh' {
            $script:accessGuardNext = [datetime]::MinValue
            return (New-PanelActionResult $true (Get-PanelText 'ps.action.refreshed') 0)
        }
        'quit' {
            # quit agents — «Остановить → Всё»: агенты и выход одним шагом цикла, между ними
            # сон, будильник и таймеры никого не поднимут.
            if ($Value -eq 'agents') {
                $stopped = Stop-AllAgents $Rows -Collective
                $message = (Get-PanelText 'ps.action.quit_all') + ' ' + [string]$stopped.Message
                return (New-PanelActionResult ([bool]$stopped.Ok) $message 0 $true)
            }
            return (New-PanelActionResult $true (Get-PanelText 'ps.action.quit') 0 $true)
        }
    }
    return (New-PanelActionResult $false (Get-PanelText 'ps.action.unknown' @{ action = $Action }))
}

# Пульс из долгого действия: служба не должна выглядеть зависшей, пока идёт остановка.
function Send-SupervisorPulse {
    if (((Get-Date) - $script:lastPublishAt).TotalSeconds -ge 2) { Publish-PanelStatus $script:latestRows }
}

function Publish-PanelStatus([object[]]$Rows, [string]$Notice = '') {
    if ($Notice) { $script:publishedNotice = $Notice }
    $now = Get-Date
    try {
        Update-AgentStateTracker $script:stateTracker $Rows $now
        $snapshot = ConvertTo-AgentStatusSnapshot $Rows $script:stateTracker ([pscustomobject]@{
            Pid = $PID; Mode = $(if ($script:headless) { 'headless' } else { 'console' }); StartedAt = $script:supervisorStartedAt
            Now = $now; SleepEnabled = $script:sleepEnabled; Notice = $script:publishedNotice
        })
        Write-AgentStatusSnapshot $script:statusPath $snapshot
        Clear-SupervisorProblem 'status-snapshot'
        $script:lastPublishAt = $now
    }
    catch {
        # Пульт не роняем, но и не молчим: снимок — единственное, что веб-панель знает о
        # флоте, и его тихий сбой выглядел бы как «супервизор не работает». В журнал — один
        # раз; повтор — через 2 с, а не через 15 (пульс).
        [void](Write-SupervisorProblem 'status-snapshot' 'ps.log.status_write_failed' @{ path = $script:statusPath; error = $_.Exception.Message })
        $script:lastPublishAt = $now.AddSeconds(2 - $statusHeartbeatSeconds)
        return
    }
    try {
        Update-AgentHistoryStates $script:historyStates $Rows $now
        Clear-SupervisorProblem 'history'
    }
    catch { [void](Write-SupervisorProblem 'history' 'ps.log.history_write_failed' @{ error = $_.Exception.Message }) }
}

# Ответ на команду веб-панели. Не записался — страница ждёт до своего срока, поэтому сбой
# не глотается: в журнал (один раз, пока не починится).
function Send-PanelCommandResult([string]$Id, [bool]$Ok, [string]$Message) {
    try {
        Write-PanelCommandResult $script:resultsDir $Id $Ok $Message
        Clear-SupervisorProblem 'command-result'
    }
    catch { [void](Write-SupervisorProblem 'command-result' 'ps.log.command_result_failed' @{ path = $script:resultsDir; error = $_.Exception.Message }) }
}

# Locked ответа — агента не запустили, потому что занят замок: автомат повторит попытку.
function Invoke-PanelActionSafely([string]$Action, $Row, [string]$Value, [object[]]$Rows, [switch]$Unattended) {
    try {
        $result = Invoke-PanelAction $Action $Row $Value $Rows -Unattended:$Unattended
        if (-not $result.Ok -and -not (Test-PanelErrorText $result.Message)) { $result.Message = Format-PanelError $result.Message }
        return $result
    }
    catch {
        $locked = Test-AgentLockedError $_
        return (New-PanelActionResult $false (Format-PanelError $_.Exception.Message) | Add-Member -NotePropertyName Locked -NotePropertyValue $locked -PassThru)
    }
}
