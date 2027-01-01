# Долговечное расписание и ввод в консоль сессии с учётом (до квитанции будильника).
# Решения — в ядре (console-core\durable-schedule.mjs), сроки Codex — в agent-schedule.ps1, учёт
# ввода — в console-input.ps1; здесь исполнение.
# Модуль супервизора Windows: подключается точкой из panel\launch-all.ps1 и держит только
# функции — состояние ($script:… и настройки) заводит launch-all.ps1 до первого вызова.

# Решения расписания — ядро (console-core\durable-schedule.mjs, команды sweep и mark): разбор
# транскрипта, слияние с копией на диске, сроки cron, отбор подошедших и отметка о выполнении —
# те же функции, что у службы Linux и macOS, второй реализации на PowerShell нет. Вход и ответ —
# файлами UTF-8: в Windows PowerShell 5.1 текст конвейера проходит через кодировку консоли, и
# кириллица в задании превратилась бы в мусор. Возвращает ответ ядра; не ответило — { ok = $false;
# error }: вызывающий выбирает безопасную сторону.
function Invoke-DurableScheduleCli([string]$Command, $InputObject) {
    $stamp = [guid]::NewGuid().ToString('N')
    $in = Join-Path ([IO.Path]::GetTempPath()) "panel-schedule-in-$stamp.json"
    $out = Join-Path ([IO.Path]::GetTempPath()) "panel-schedule-out-$stamp.json"
    $savedPreference = $ErrorActionPreference
    try {
        [IO.File]::WriteAllText($in, (ConvertTo-Json -InputObject $InputObject -Depth 8 -Compress), (New-Object Text.UTF8Encoding $false))
        $ErrorActionPreference = 'Continue'
        $null = & node $durableScheduleCli $Command --input $in --json-out $out 2>$null
        $ErrorActionPreference = $savedPreference
        if (-not [IO.File]::Exists($out)) { return [pscustomobject]@{ ok = $false; error = (Get-PanelText 'ps.timers.no_node' -Lang 'ru') } }
        $answer = [IO.File]::ReadAllText($out, [Text.Encoding]::UTF8) | ConvertFrom-Json
        if (-not $answer) { return [pscustomobject]@{ ok = $false; error = 'empty answer' } }
        return $answer
    }
    catch { return [pscustomobject]@{ ok = $false; error = $_.Exception.Message } }
    finally {
        $ErrorActionPreference = $savedPreference
        foreach ($file in @($in, $out)) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }
    }
}

# Отметка о срабатывании — в момент доставки, по сути задания ($JobKey — key из ответа sweep), а не
# по номеру вызова: пока агент поднимался, он успевал пересоздать задание. Граница разбора
# уцелеет. Ядро не ответило — «не записано»: отметку повторит обход (Repair-ScheduleRunMarks).
# $Id — только это задание: у всех отложенных пробуждений ключ один, и поздняя отметка иначе легла
# бы и на следующее звено цепочки, поставленное уже после отправки (так же у службы Linux и macOS).
function Set-ScheduleJobRun([string]$Dir, [string]$JobKey, $Now, [string]$Id = '') {
    $answer = Invoke-DurableScheduleCli 'mark' ([ordered]@{ dir = $Dir; key = $JobKey; at = (ConvertTo-IsoTime $Now); id = $Id })
    if ($answer.PSObject.Properties['corrupt']) { Write-SupervisorLog (Get-PanelText 'ps.log.schedule_store_corrupt' @{ bot = (Split-Path $Dir -Leaf); path = $answer.corrupt } -Lang 'ru') }
    return [bool]($answer.ok -and $answer.saved)
}

# С какого момента поднят живой процесс claude строки: @{ Known; At } (At — ISO или $null, агент
# не запущен). Задание, заведённое после этого момента, агент выполнит сам. Время старта не
# прочитать (процесс с повышенными правами) — Known = $false: копия обновляется, но задание
# этому агенту не выдаётся — оно могло уже жить у него в памяти и сработало бы дважды.
function Get-ScheduleProcessStart($Row) {
    if (-not (Test-RowAlive $Row)) { return @{ Known = $true; At = $null } }
    if ([int]$Row.ProcessId -le 0) { return @{ Known = $false; At = $null } }   # запущен вручную: процесса не видно
    $running = Get-Process -Id ([int]$Row.ProcessId) -ErrorAction SilentlyContinue
    if (-not $running) { return @{ Known = $true; At = $null } }
    try { $startedAt = $running.StartTime } catch { $startedAt = $null }
    if (-not $startedAt) { return @{ Known = $false; At = $null } }
    return @{ Known = $true; At = (ConvertTo-IsoTime $startedAt) }
}

# Будильник (wake-agent.ps1) — отдельным процессом без окна. -ReceiptPath — у ввода с учётом
# (console-input.ps1): квитанция значит «напечатано и Enter нажат». -NotAfter — позже этого
# момента (UTC, ISO) будильник не печатает: у события таймера кончается захват (timers.mjs
# claimConsole), и событие снова может взять слушатель.
function Start-WakeProcess([string]$File, [string]$Receipt, [int]$ProcessId, [string]$NotAfter = '') {
    if ($ProcessId -le 0) { throw 'console input: no agent process' }
    $arguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -ProcessId {1} -MessagePath "{2}" -LogPath "{3}"' -f
        $wakeScript, $ProcessId, $File, $wakeLog
    if ($Receipt) { $arguments += (' -ReceiptPath "{0}"' -f $Receipt) }
    if ($NotAfter) { $arguments += (' -NotAfter "{0}"' -f $NotAfter) }
    $process = Start-Process powershell.exe -WindowStyle Hidden -PassThru -ArgumentList $arguments
    # Ручка — сразу: без неё у процесса из Start-Process после выхода нет кода выхода.
    if ($process) { $null = $process.Handle }
    return $process
}

# Ввод без учёта — только пробуждение после сбоя: его повторяет свой счётчик попыток
# (Invoke-AgentAutoWake), а потерять строку «продолжай» не страшно. Свой файл на каждый
# ввод: пробуждение — у всех упавших разом, общий файл второй записью подменил бы первый.
# Будильник удаляет свой файл после попытки.
function Start-ConsoleInput([string]$Dir, [int]$ProcessId, [string]$Text) {
    if (-not [IO.Directory]::Exists($Dir)) { [void][IO.Directory]::CreateDirectory($Dir) }
    $file = Join-Path $Dir ('panel-prompt-{0}.txt' -f [guid]::NewGuid().ToString('N'))
    # Без BOM: будильник читает файл как UTF-8, и метка порядка байт попала бы в
    # начало отправляемой строки.
    [IO.File]::WriteAllText($file, $Text, (New-Object Text.UTF8Encoding $false))
    try { Start-WakeProcess $file '' $ProcessId | Out-Null }
    catch {
        # Будильник не стартовал — файл больше никто не прочтёт.
        Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
        throw
    }
}

function Test-ConsoleInputReady($Row, $Now) {
    if ([int]$Row.ProcessId -le 0) { return $false }
    $running = Get-Process -Id ([int]$Row.ProcessId) -ErrorAction SilentlyContinue
    if (-not $running) { return $false }
    $problem = 'console-start:' + [string]$Row.Dir
    try { $ready = ((($Now - $running.StartTime).TotalSeconds) -ge $consoleReadySeconds) }
    catch {
        # Время старта не прочитать (процесс с повышенными правами): не печатаем вслепую, но
        # причину «не доставляется» видно в журнале — один раз.
        [void](Write-SupervisorProblem $problem 'ps.log.console_input_no_start_time' @{ bot = $Row.Бот; error = $_.Exception.Message })
        return $false
    }
    Clear-SupervisorProblem $problem
    return ($ready -and -not (Test-ConsoleInputObstacle $script:consoleInputs ([string]$Row.Dir) $Now))
}

# Попытка ввода с учётом; отказ запуска будильника — в журнал (попытка засчитана, повтор после
# паузы). Возвращает итог Start-ConsoleInputAttempt или 'failed'. NotAfter — Start-WakeProcess;
# блок запуска видит его по динамической области видимости (в console-input.ps1 такого имени нет).
function Start-TrackedConsoleInput([string]$Key, $Row, [string]$Text, $Now, [string]$NotAfter = '') {
    try {
        return (Start-ConsoleInputAttempt $script:consoleInputs $Key ([string]$Row.Dir) ([int]$Row.ProcessId) $Text {
            param($File, $Receipt, $TargetPid) Start-WakeProcess $File $Receipt $TargetPid $NotAfter
        } $Now)
    }
    catch {
        Write-ConsoleInputFailure $Key $Row
        return 'failed'
    }
}

# Неудача ввода — в журнал один раз на ввод (Write-SupervisorProblem): повторы с паузой
# журнал не засыпают. Снимается доставкой (Clear-SupervisorProblem в Complete-*).
function Write-ConsoleInputFailure([string]$Key, $Row) {
    [void](Write-SupervisorProblem "console-input:$Key" 'ps.log.console_input_failed' @{ bot = $Row.Бот })
}

# Подъём спящего Codex к его сроку. Отдельно от заданий Claude, потому что здесь
# ничего отправлять не нужно: мост сам возьмёт задание из своего расписания.
function Invoke-CodexScheduleWake($Row, $Now) {
    if (Test-RowAlive $Row) { return '' }
    $dir = [string]$Row.Dir
    if (-not $dir) { return '' }

    # Выдержка нужна на случай, если мост не смог отработать задание и запись
    # осталась на месте: без неё панель поднимала бы агента каждую минуту.
    $last = $script:codexWokeAt[$dir]
    if ($last -and ((((Get-Date) - $last).TotalSeconds) -lt $scheduleRelaunchSeconds)) { return '' }

    if (-not (Test-CodexWakeDue (Get-CodexNextDue $dir $Now) $Now $codexWakeLeadMinutes)) { return '' }

    $script:codexWokeAt[$dir] = Get-Date
    try { Start-AgentFromRow $Row -Unattended }
    catch {
        # Замок занят — прежний лаунчер убирает: следующий обход повторит. Прочий отказ — вслух, и остальным
        # агентам обхода он не мешает.
        if (Test-AgentLockedError $_) { $script:codexWokeAt.Remove($dir); return '' }
        return (Get-PanelText 'ps.notice.schedule.start_failed' @{ bot = $Row.Бот; reason = $_.Exception.Message })
    }
    return (Get-PanelText 'ps.notice.schedule.codex_wake' @{ bot = $Row.Бот })
}

# Обход раз в минуту. Решения — одним вызовом ядра на весь флот (Invoke-DurableScheduleCli
# sweep): запуск процесса стоит десятки миллисекунд, и делать его на каждого агента незачем.
# $Now и $script:scheduleTimeZone задаёт только проверка (золотые наборы расписания); у супервизора
# — «сейчас» и местный пояс: задания Claude заводятся в местном времени пользователя.
function Invoke-ScheduleSweep([object[]]$Rows, $Now = $null) {
    if (-not $Now) { $Now = (Get-Date).ToUniversalTime() }
    $agents = @()
    $byDir = @{}
    # Одна строка уведомлений на весь обход: подъём Codex к сроку (ниже) не стирается
    # заданиями Claude, найденными позже.
    $notice = ''
    Repair-ScheduleRunMarks

    foreach ($row in $Rows) {
        # У Codex расписание уже на диске с готовыми сроками, и выполняет его
        # собственный мост. Панели остаётся поднять агента к сроку — задание
        # мост подхватит сам, он догоняет пропущенное.
        if ((Get-RowEngine $row).harness -eq 'codex') {
            $codexNotice = Invoke-CodexScheduleWake $row $Now
            if ($codexNotice) { $notice = $codexNotice }
            continue
        }
        if ((Get-RowEngine $row).harness -ne 'claude') { continue }
        $dir = [string]$row.Dir
        if (-not $dir) { continue }
        $start = Get-ScheduleProcessStart $row
        # Транскрипт читается с границы прошлого разбора: полный разбор стоит 1,2 с на файле в 244 МБ.
        $agents += [ordered]@{ dir = $dir; transcript = [string](Get-AgentTranscriptPath $dir); processStart = $start.At; startUnknown = (-not $start.Known) }
        $byDir[$dir] = $row
    }
    if ($agents.Count -eq 0) { return $notice }

    $request = [ordered]@{ now = (ConvertTo-IsoTime $Now); agents = @($agents) }
    if ($script:scheduleTimeZone) { $request.timeZone = $script:scheduleTimeZone }
    $answer = Invoke-DurableScheduleCli 'sweep' $request
    # Ядро не ответило — безопасная сторона: в этом обходе ничего не выполняется, копии на диске
    # не тронуты, следующий обход спросит снова. В журнал — один раз, пока не ответит.
    if (-not $answer.ok) {
        [void](Write-SupervisorProblem 'schedule-core' 'ps.log.schedule_core_failed' @{ error = [string]$answer.error })
        return $notice
    }
    Clear-SupervisorProblem 'schedule-core'
    Set-ShadowSchedule $Now @($answer.agents) $byDir

    foreach ($agent in @($answer.agents)) {
        $dir = [string]$agent.dir
        $row = $byDir[$dir]
        if (-not $row) { continue }
        if ([string]$agent.error) { [void](Write-SupervisorProblem "schedule-core:$dir" 'ps.log.schedule_agent_failed' @{ bot = $row.Бот; error = [string]$agent.error }); continue }
        Clear-SupervisorProblem "schedule-core:$dir"
        if ($agent.PSObject.Properties['corrupt']) { Write-SupervisorLog (Get-PanelText 'ps.log.schedule_store_corrupt' @{ bot = $row.Бот; path = $agent.corrupt } -Lang 'ru') }
        if (-not $agent.known) { continue }
        # Не сохранилось — задания и так в ответе этого обхода; следующий перечитает то же
        # приращение транскрипта. Молчать нельзя: копия расписания на диске стареет.
        if ($agent.saved) { Clear-SupervisorProblem "schedule-store:$dir" }
        else { [void](Write-SupervisorProblem "schedule-store:$dir" 'ps.log.schedule_store_failed' @{ bot = $row.Бот; path = (Get-ScheduleStorePath $dir) }) }

        foreach ($job in @($agent.firable)) {
            if (-not $job) { continue }
            $key = '{0}|{1}' -f $dir, [string]$job.id
            if ($script:schedulePending.ContainsKey($key) -or $script:scheduleUnmarked.ContainsKey($key)) { continue }
            $script:schedulePending[$key] = @{
                Dir = $dir; Since = (Get-Date); LaunchedAt = $null; StartFailed = $false
                Job = @{ Id = [string]$job.id; Key = [string]$job.key; Text = [string]$job.text; Recurring = [bool]$job.recurring; DueAt = [string]$job.dueAt }
            }
            $notice = Get-PanelText 'ps.notice.schedule.due' @{ bot = $row.Бот }
        }
    }
    return $notice
}

function Invoke-ScheduleDelivery([object[]]$Rows) {
    if ($script:schedulePending.Count -eq 0) { return '' }
    $now = Get-Date
    $notice = ''
    $byDir = @{}
    foreach ($row in $Rows) { $byDir[[string]$row.Dir] = $row }

    foreach ($key in @($script:schedulePending.Keys)) {
        $item = $script:schedulePending[$key]
        $row = $byDir[[string]$item.Dir]
        $inputKey = 'schedule|' + $key
        if (-not $row) { Remove-ConsoleInput $script:consoleInputs $inputKey; $script:schedulePending.Remove($key); continue }

        # Строка уже у будильника: задание выполнено, только когда он положил квитанцию.
        $inputState = Update-ConsoleInput $script:consoleInputs $inputKey $now
        if ($inputState -eq 'sent') { $notice = Complete-ScheduleDelivery $key $item $row $now; continue }
        if ($inputState -eq 'failed') { Write-ConsoleInputFailure $inputKey $row }

        if ((($now - $item.Since).TotalMinutes) -ge $scheduleGiveUpMinutes) {
            # Сдаёмся вслух: молчаливый отказ выглядел бы как штатная работа, а
            # задание при этом не выполнено.
            Remove-ConsoleInput $script:consoleInputs $inputKey
            # Не в учёте, а ждали — исход прежней службы неясен (.unclear): следующего срабатывания он не касается.
            if (-not $script:consoleInputs.ContainsKey($inputKey)) { Confirm-ConsoleInputDone ([string]$item.Dir) $inputKey }
            $script:schedulePending.Remove($key)
            $notice = Get-PanelText 'ps.notice.schedule.gave_up' @{ bot = $row.Бот; minutes = $scheduleGiveUpMinutes }
            continue
        }
        if ($inputState -eq 'pending') { continue }

        if (-not (Test-RowAlive $row)) {
            if (Test-PauseHoldsAgent ([string]$row.Key) -OrStarting) { continue }   # поднимет его подъём после паузы
            if (-not $item.LaunchedAt -or ((($now - $item.LaunchedAt).TotalSeconds) -ge $scheduleRelaunchSeconds)) {
                # Попытка отмечается и при отказе (доступ, изоляция): иначе её повторял бы каждый тик
                # цикла все 15 минут. Отказ сказан один раз. Занятый замок — не отказ: прежний лаунчер
                # ещё убирает, повтор — скоро и без уведомления.
                $item.LaunchedAt = $now
                try {
                    Start-AgentFromRow $row -Unattended
                    $notice = Get-PanelText 'ps.notice.schedule.starting' @{ bot = $row.Бот }
                }
                catch {
                    if (Test-AgentLockedError $_) { $item.LaunchedAt = $now.AddSeconds($scheduleLockRetrySeconds - $scheduleRelaunchSeconds); continue }
                    if (-not $item.StartFailed) {
                        $item.StartFailed = $true
                        $notice = Get-PanelText 'ps.notice.schedule.start_failed' @{ bot = $row.Бот; reason = $_.Exception.Message }
                    }
                }
            }
            continue
        }

        # Занятому агенту задание не суём: дождёмся, пока он закроет текущий ход. Только что
        # поднятому — дадим экрану подняться. Неудачная попытка — повтор после паузы.
        if ([string]$row.StateCode -ne 'idle') { continue }
        if ($inputState -eq 'failed' -or $inputState -eq 'waiting') { continue }
        if (-not (Test-ConsoleInputReady $row $now)) { continue }

        $inputState = Start-TrackedConsoleInput $inputKey $row ([string]$item.Job.Text) $now
        if ($inputState -eq 'sent') { $notice = Complete-ScheduleDelivery $key $item $row $now }
    }
    return $notice
}

# Будильник положил квитанцию: задание выполнено. Возвращает строку уведомления.
function Complete-ScheduleDelivery([string]$Key, $Item, $Row, $Now) {
    $script:schedulePending.Remove($Key)
    Clear-SupervisorProblem "console-input:schedule|$Key"
    # Квитанция будильника снимается только после отметки: иначе панель, перезапущенная
    # с несохранённой отметкой, напечатала бы задание второй раз.
    if (Set-ScheduleJobRun ([string]$Item.Dir) ([string]$Item.Job.Key) $Now) { Confirm-ConsoleInputDone ([string]$Item.Dir) "schedule|$Key" }
    else {
        # Отправлено, но отметка о выполнении не сохранилась: задание помнится отправленным
        # (обход не поставит его снова, даже если строка агента пропадёт и вернётся), а запись
        # отметки повторяет обход — раз в минуту, а не каждый тик.
        $script:scheduleUnmarked[$Key] = @{ Dir = [string]$Item.Dir; JobKey = [string]$Item.Job.Key; At = $Now; Id = $(if ([string]$Item.Job.DueAt) { [string]$Item.Job.Id } else { '' }) }
        [void](Write-SupervisorProblem "schedule-run:$Key" 'ps.log.schedule_run_failed' @{ bot = $Row.Бот; path = (Get-ScheduleStorePath ([string]$Item.Dir)) })
    }
    return (Get-PanelText 'ps.notice.schedule.sent' @{ bot = $Row.Бот })
}

# Повтор несохранённых отметок о выполнении (Invoke-ScheduleDelivery) — из обхода расписания.
function Repair-ScheduleRunMarks {
    foreach ($key in @($script:scheduleUnmarked.Keys)) {
        $mark = $script:scheduleUnmarked[$key]
        if (-not [IO.Directory]::Exists($mark.Dir)) { $script:scheduleUnmarked.Remove($key); continue }   # агента удалили
        if (Set-ScheduleJobRun $mark.Dir $mark.JobKey $mark.At ([string]$mark.Id)) {
            Confirm-ConsoleInputDone $mark.Dir "schedule|$key"
            $script:scheduleUnmarked.Remove($key)
            Clear-SupervisorProblem "schedule-run:$key"
        }
    }
}
