# Долговечное расписание и ввод в консоль сессии с учётом (до квитанции будильника).
# Решения — в agent-schedule.ps1 и console-input.ps1; здесь исполнение.
# Модуль супервизора Windows: подключается точкой из panel\launch-all.ps1 и держит только
# функции — состояние ($script:… и настройки) заводит launch-all.ps1 до первого вызова.

# Расчёт сроков отдан node: рабочий разбор cron-выражений уже есть в
# console-core/cron-schedule.mjs и покрыт тестами. Второй разбор на PowerShell
# разошёлся бы с первым молча — расхождение всплыло бы через сутки не
# сработавшим заданием.
function Get-ScheduleDueMap($Requests) {
    $result = @{}
    if (@($Requests).Count -eq 0) { return $result }
    if (-not (Test-Path -LiteralPath $scheduleDueScript)) { return $result }

    $payload = [pscustomobject]@{
        now  = ([DateTime]::UtcNow.ToString('o'))
        jobs = @($Requests)
    }
    # Через файл, а не через конвейер: в Windows PowerShell 5.1 текст в конвейере
    # проходит через кодировку консоли, и кириллица в задании превращается в мусор.
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("panel-schedule-{0}.json" -f [guid]::NewGuid())
    try {
        [IO.File]::WriteAllText($tmp, ($payload | ConvertTo-Json -Depth 6 -Compress), (New-Object Text.UTF8Encoding $false))
        $raw = & node $scheduleDueScript $tmp 2>$null
        if (-not $raw) { return $result }
        $parsed = ($raw -join '') | ConvertFrom-Json
        if (-not $parsed.ok) { return $result }
        foreach ($item in @($parsed.results)) {
            $result[[string]$item.id] = @{ Due = [bool]$item.due; Error = [string]$item.error }
        }
    }
    catch { return @{} }
    finally { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
    return $result
}

# Будильник (wake-agent.ps1) — отдельным процессом без окна. -ReceiptPath — у ввода с учётом
# (console-input.ps1): квитанция значит «напечатано и Enter нажат». -NotAfter — позже этого
# момента (UTC, ISO) будильник не печатает: у события таймера кончается захват (timers.mjs
# claimConsole), и событие снова может взять слушатель.
function Start-WakeProcess([string]$File, [string]$Receipt, [int]$ProcessId, [string]$NotAfter = '') {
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
    return $ready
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
    Start-AgentFromRow $Row
    return (Get-PanelText 'ps.notice.schedule.codex_wake' @{ bot = $Row.Бот })
}

function Invoke-ScheduleSweep([object[]]$Rows) {
    $now = (Get-Date).ToUniversalTime()
    $requests = @()
    $agents = @{}
    # Одна строка уведомлений на весь обход: подъём Codex к сроку (ниже) не стирается
    # заданиями Claude, найденными позже.
    $notice = ''
    Repair-ScheduleRunMarks

    foreach ($row in $Rows) {
        # У Codex расписание уже на диске с готовыми сроками, и выполняет его
        # собственный мост. Панели остаётся поднять агента к сроку — задание
        # мост подхватит сам, он догоняет пропущенное.
        if ((Get-RowEngine $row).harness -eq 'codex') {
            $codexNotice = Invoke-CodexScheduleWake $row $now
            if ($codexNotice) { $notice = $codexNotice }
            continue
        }
        if ((Get-RowEngine $row).harness -ne 'claude') { continue }
        $dir = [string]$row.Dir
        if (-not $dir) { continue }

        # Читаем только дописанное с прошлого раза: полный разбор стоит 1,2 с на
        # транскрипте в 244 МБ, а обход идёт по всем агентам раз в минуту.
        $found = Read-TranscriptCronJobs (Get-AgentTranscriptPath $dir) (Read-ScheduleScanOffset $dir)
        if (-not $found.Known) { continue }

        $jobs = @(Merge-DurableSchedule (Read-ScheduleStore $dir) $found.Jobs $now 0 $found.Deletes (Read-ScheduleOrigins $dir))
        # Не сохранилось — задания и так в памяти этого обхода; следующий обход перечитает то
        # же приращение транскрипта. Молчать нельзя: копия расписания на диске стареет.
        if (Write-ScheduleStore $dir $jobs $found.Offset) { Clear-SupervisorProblem "schedule-store:$dir" }
        else { [void](Write-SupervisorProblem "schedule-store:$dir" 'ps.log.schedule_store_failed' @{ bot = $row.Бот; path = (Get-ScheduleStorePath $dir) }) }
        if ($jobs.Count -eq 0) { continue }

        $start = $null
        if (Test-RowAlive $row) {
            $running = Get-Process -Id ([int]$row.ProcessId) -ErrorAction SilentlyContinue
            if ($running) { $start = $running.StartTime.ToUniversalTime() }
        }
        $agents[$dir] = @{ Row = $row; Jobs = $jobs; Start = $start }

        foreach ($job in $jobs) {
            # У отложенного пробуждения срок абсолютный и лежит в самом задании —
            # разбор cron-выражения ему не нужен, и гонять ради него node незачем.
            if ([string]$job.DueAt) { continue }
            $requests += @{ id = ('{0}|{1}' -f $dir, $job.Id); cron = [string]$job.Cron; after = (Get-JobAfterMoment $job) }
        }
    }

    # Отложенные пробуждения считаются на месте, поэтому обход продолжается даже
    # когда крон-заданий нет вовсе.
    $dueMap = $(if ($requests.Count -gt 0) { Get-ScheduleDueMap $requests } else { @{} })

    foreach ($dir in @($agents.Keys)) {
        $agent = $agents[$dir]
        $perJob = @{}
        foreach ($job in $agent.Jobs) {
            $verdict = $dueMap[('{0}|{1}' -f $dir, $job.Id)]
            if ($verdict) { $perJob[[string]$job.Id] = $verdict }
        }
        foreach ($job in @(Select-FirableJobs $agent.Jobs $perJob $agent.Start $now)) {
            $key = '{0}|{1}' -f $dir, $job.Id
            if ($script:schedulePending.ContainsKey($key) -or $script:scheduleUnmarked.ContainsKey($key)) { continue }
            $script:schedulePending[$key] = @{ Dir = $dir; Job = $job; Since = (Get-Date); LaunchedAt = $null; StartFailed = $false }
            $notice = Get-PanelText 'ps.notice.schedule.due' @{ bot = $agent.Row.Бот }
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
            $script:schedulePending.Remove($key)
            $notice = Get-PanelText 'ps.notice.schedule.gave_up' @{ bot = $row.Бот; minutes = $scheduleGiveUpMinutes }
            continue
        }
        if ($inputState -eq 'pending') { continue }

        if (-not (Test-RowAlive $row)) {
            if (-not $item.LaunchedAt -or ((($now - $item.LaunchedAt).TotalSeconds) -ge $scheduleRelaunchSeconds)) {
                # Попытка отмечается и при отказе (замок, доступ, изоляция): иначе её повторял бы
                # каждый тик цикла — по 6 с ожидания замка — все 15 минут. Отказ сказан один раз.
                $item.LaunchedAt = $now
                try {
                    Start-AgentFromRow $row
                    $notice = Get-PanelText 'ps.notice.schedule.starting' @{ bot = $row.Бот }
                }
                catch {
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

        $inputState = Start-TrackedConsoleInput $inputKey $row (Get-ScheduleJobPrompt $item.Job) $now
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
    if (Set-ScheduleJobRun ([string]$Item.Dir) (Get-JobKey $Item.Job) $Now) { Confirm-ConsoleInputDone ([string]$Item.Dir) "schedule|$Key" }
    else {
        # Отправлено, но отметка о выполнении не сохранилась: задание помнится отправленным
        # (обход не поставит его снова, даже если строка агента пропадёт и вернётся), а запись
        # отметки повторяет обход — раз в минуту, а не каждый тик.
        $script:scheduleUnmarked[$Key] = @{ Dir = [string]$Item.Dir; JobKey = (Get-JobKey $Item.Job); At = $Now }
        [void](Write-SupervisorProblem "schedule-run:$Key" 'ps.log.schedule_run_failed' @{ bot = $Row.Бот; path = (Get-ScheduleStorePath ([string]$Item.Dir)) })
    }
    return (Get-PanelText 'ps.notice.schedule.sent' @{ bot = $Row.Бот })
}

# Повтор несохранённых отметок о выполнении (Invoke-ScheduleDelivery) — из обхода расписания.
function Repair-ScheduleRunMarks {
    foreach ($key in @($script:scheduleUnmarked.Keys)) {
        $mark = $script:scheduleUnmarked[$key]
        if (Set-ScheduleJobRun $mark.Dir $mark.JobKey $mark.At) {
            Confirm-ConsoleInputDone $mark.Dir "schedule|$key"
            $script:scheduleUnmarked.Remove($key)
            Clear-SupervisorProblem "schedule-run:$key"
        }
    }
}
