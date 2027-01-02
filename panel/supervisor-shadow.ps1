# Сверка с решателем на Node (console-core\service\windows-part.mjs): он считает строки и решения по тому
# же снимку процессов и тем же файлам, что супервизор, и ничего не исполняет. Здесь — его процесс, обмен
# (строка JSON на проход), сравнение ответа со своими строками и решениями, счётчики расхождений
# (runtime\shadow.json, раздел «Диагностика» настроек) и журнал. Как устроено — docs\АРХИТЕКТУРА.md,
# «Решатель Windows».
#
# Супервизор решателя не ждёт никогда: запрос уходит в фоне, ответ берётся на том тике, где он готов,
# молчащий дольше срока снимается и поднимается снова с нарастающей паузой.
#
# Модуль супервизора Windows: подключается точкой из panel\launch-all.ps1 и держит только
# функции — состояние ($script:shadow; $null — сверка выключена) заводит Start-SupervisorShadow.

# --- вход из живого кода -------------------------------------------------------

# Всё, что зовёт живой код, работает внутри этой обёртки: исключение сверки сорвало бы обход расписания
# или сон, посреди которых она вызвана. Сбой — в счёт сбоев, решатель снимается; не учесть и его —
# сверка выключается. Параметры таких функций — без типов: иначе привязка бросила бы ещё до обёртки.
function Invoke-ShadowSafely([string]$ShadowPlace, [scriptblock]$ShadowBody, [switch]$Starting) {
    if (-not $script:shadow -and -not $Starting) { return }
    try { $null = & $ShadowBody }
    catch {
        $failure = '{0} {1}' -f $ShadowPlace, $_.Exception.GetBaseException().GetType().Name
        try { Stop-ShadowPart $failure (Get-Date) }
        catch {
            $script:shadow = $null
            Write-SupervisorLog "сверка с решателем на Node выключена до перезапуска супервизора: $failure"
        }
    }
}

function Start-SupervisorShadow($Enabled) {
    Invoke-ShadowSafely 'start' -Starting {
        $script:shadow = New-SupervisorShadow
        $script:shadow.Enabled = [bool]$Enabled
        Save-ShadowReport (Get-Date) -Force   # выключена — тоже ответ: веб не ждёт решателя, которого не будет
        if (-not $Enabled) { $script:shadow = $null }
    }
}

function Stop-SupervisorShadow {
    Invoke-ShadowSafely 'stop' { Stop-ShadowPart '' (Get-Date); Save-ShadowReport (Get-Date) -Force }
}

# Супервизор усыпил ('sleep'), поднял упавшего или лежащего с работой ('restart'), поднял ради нового дела
# ('message'); счёт подъёмов начат заново ('reset') — решил человек или агента погасила сама панель.
function Add-ShadowDone($What, $Key, $At) {
    Invoke-ShadowSafely 'done' {
        if (-not $script:shadow.Process) { return }
        $script:shadow.Done += [ordered]@{ do = [string]$What; key = [string]$Key; at = (ConvertTo-ShadowMs $At) }
    }
}

# Обход расписания: что подошло к сроку на момент $Now — по агентам ($ByDir — их строки по каталогу).
function Set-ShadowSchedule($Now, $Agents, $ByDir) {
    Invoke-ShadowSafely 'schedule' {
        if (-not $script:shadow.Process) { return }
        $due = @{}
        $unread = @{}   # расписание агента супервизор в этот раз не прочитал — сравнивать не с чем
        foreach ($agent in @($Agents)) {
            $row = $ByDir[[string]$agent.dir]
            if (-not $row) { continue }
            if ($agent.known -and -not $agent.error) { $due[[string]$row.Key] = @($agent.firable | Where-Object { $_ } | ForEach-Object { [string]$_.id }) }
            else { $unread[[string]$row.Key] = $true }
        }
        $script:shadow.Schedule = @{ At = [datetime]$Now; Due = $due; Unread = $unread; Facts = (Get-ShadowRowFacts @($ByDir.Values)) }
    }
}

# Обмен с демоном таймеров: его ответ и что по нему решено. Текстов событий решателю не передают.
function Set-ShadowTimers($Sync, $Actions, $Rows) {
    Invoke-ShadowSafely 'timers' {
        if (-not $script:shadow.Process) { return }
        $planned = @{}
        foreach ($action in @($Actions | Where-Object { $_ })) { $planned[[string]$action.Agent] = @($planned[[string]$action.Agent] | Where-Object { $_ }) + [string]$action.Kind }
        $script:shadow.Timers = @{
            Requests = @($Sync.startRequests | Where-Object { $_ } | ForEach-Object { [string]$_.agent })
            Stale = @($Sync.stale | Where-Object { $_ } | ForEach-Object { [ordered]@{ agent = [string]$_.agent; typed = (@($_.typed | Where-Object { $_ }).Count -gt 0); waiting = (@($_.eventIds | Where-Object { $_ }).Count -gt 0) } })
            Actions = $planned; Facts = (Get-ShadowRowFacts @($Rows))
        }
    }
}

# Проход строк посчитан — спросить решателя о том же. Прошлый ответ ещё не пришёл — этот проход без сверки.
# Строки построены по ответу (Request-ShadowRows) — спрашивать не о чем: сверяются решения самого супервизора.
function Send-ShadowPass($Rows) {
    Invoke-ShadowSafely 'request' {
        $answer = $script:shadow.Answer
        $script:shadow.Answer = $null
        if (-not $answer -or -not [object]::ReferenceEquals($answer.Snapshot, $script:statusRowsSnapshot)) { Send-ShadowRequest @($Rows) (Get-Date); return }
        $script:shadow.Rows = @($Rows)
        Compare-ShadowRows $answer.Rows (Get-Date)
    }
}

# Спросить решателя до строк (supervisor-node-rows.ps1): снимок процессов — новый, и до строк он не сменится
# (Get-AgentStatusRows срок снимает). $Rows — строки прошлого прохода. Занят или лежит — вопроса нет.
function Request-ShadowRows($Rows) {
    Invoke-ShadowSafely 'ask' {
        $shadow = $script:shadow
        $now = Get-Date
        if ($shadow.WaitingSince -or $shadow.EndedAt -or -not (Start-ShadowPart $now)) { return }
        $script:processSnapshot = $null
        $script:statusRowsSnapshot = Get-ProcessSnapshot
        Send-ShadowRequest @($Rows) $now -Ahead
        $shadow.Ahead = $script:statusRowsSnapshot
        $script:processSnapshotHoldUntil = (Get-Date).AddSeconds($shadow.AheadSeconds + 1)
    }
}

# На каждом тике цикла: готов ответ — сверить, срок вышел или процесс пропал — снять. Не ждёт.
function Receive-ShadowAnswer {
    Invoke-ShadowSafely 'answer' { Read-ShadowAnswer (Get-Date) }
}

# --- состояние -----------------------------------------------------------------

function New-SupervisorShadow {
    $shadow = @{
        Script = (Join-Path $repoRoot 'console-core\service\windows-part.mjs')
        Path = (Join-Path (Get-PanelRuntimeDir) 'shadow.json')
        Enabled = $true
        Protocol = 1              # версия обмена — та же, что SHADOW_PROTOCOL в windows-part.mjs
        DeadlineSeconds = 20      # первый проход — запуск Node и хвосты всех транскриптов, дальше — миллисекунды
        Process = $null; Writer = $null; Write = $null; Read = $null; Errors = $null
        Guarded = $true           # Node только читает файлы (--permission); версия без этого ключа — без него
        Id = [long]0; WaitingSince = $null; EndedAt = $null; Failures = 0; NextStart = [DateTime]::MinValue; Steady = 0; Starts = 0
        Sent = @{}                # номер процесса -> когда запущен: решателю уходит разница снимков
        Rows = @(); At = $null    # проход, на который ждём ответ
        Ahead = $null             # снимок, о котором спросили до строк; $null — строки свои, ответ — для сверки
        AheadSeconds = 2          # столько проход ждёт ответа, дальше строки считает супервизор
        Answer = $null            # готовый ответ на такой вопрос: Snapshot и Rows (ключ агента -> строка)
        Done = @(); Schedule = $null; Timers = $null; AskedSchedule = $null; AskedTimers = $null
        Open = @{}                # «вид|агент» -> расхождение, которое пока не сошлось; переживает перезапуск решателя
        Seen = @{}                # ключ агента -> факты его строки у решателя (Get-ShadowRowFacts) в прошлом проходе
        Faults = @{}              # причина сбоя решателя или сверки -> счёт
        Logged = @{}              # тема журнала -> когда записана
        Counts = @{}; Since = (Get-Date); Passes = [long]0; Missed = [long]0; Load = $null; SavedAt = [DateTime]::MinValue
    }
    # Счёт продолжается через перезапуски супервизора.
    try {
        $saved = [IO.File]::ReadAllText($shadow.Path, [Text.Encoding]::UTF8) | ConvertFrom-Json
        $shadow.Since = ([datetime]$saved.since).ToLocalTime()
        $shadow.Passes = [long]$saved.passes
        $shadow.Missed = [long]$saved.missed
        foreach ($item in @($saved.faults | Where-Object { $_ -and $_.reason })) { $shadow.Faults[[string]$item.reason] = @{ Count = [long]$item.count; LastAt = [string]$item.lastAt } }
        foreach ($item in @($saved.differences | Where-Object { $_ -and $_.kind })) {
            $shadow.Counts[[string]$item.kind] = @{ Count = [long]$item.count; LastAt = [string]$item.lastAt; Agent = [string]$item.agent; Mine = [string]$item.supervisor; Theirs = [string]$item.part }
        }
    }
    catch { $shadow.Counts = @{}; $shadow.Faults = @{}; $shadow.Passes = [long]0; $shadow.Missed = [long]0; $shadow.Since = Get-Date }   # файла ещё нет или он негоден — счёт с начала
    return $shadow
}

function ConvertTo-ShadowMs($Time) {
    if (-not $Time) { return $null }
    return [long][Math]::Floor((([datetime]$Time).ToUniversalTime().Ticks - 621355968000000000L) / 10000)
}

# --- процесс решателя --------------------------------------------------------

function Start-ShadowPart([datetime]$Now) {
    $shadow = $script:shadow
    if ($shadow.Process) { return $true }
    if ($Now -lt $shadow.NextStart) { return $false }
    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $node) { Stop-ShadowPart 'no-node' $Now; return $false }
    $guard = $(if ($shadow.Guarded) { '--permission --allow-fs-read=* ' } else { '' })
    try {
        $shadow.Process = Start-ScrubbedProcess $node.Source ('--no-warnings {0}{1}' -f $guard, (ConvertTo-CommandLineArgument $shadow.Script)) -NoWindow -Piped
        # Свой писатель: у готового кодировка консоли, и строка в канале больше его ёмкости держала бы тик.
        $shadow.Writer = New-Object IO.StreamWriter $shadow.Process.StandardInput.BaseStream, (New-Object Text.UTF8Encoding $false), 65536
        $shadow.Writer.AutoFlush = $true
        $shadow.Read = $shadow.Process.StandardOutput.ReadLineAsync()
        $shadow.Errors = $shadow.Process.StandardError.ReadToEndAsync()   # не читать — решатель встал бы на полном канале
    }
    catch { Stop-ShadowPart 'start' $Now; return $false }
    $shadow.Starts++
    $shadow.Steady = 0
    $shadow.Sent = @{}
    return $true
}

# Класс ошибки из stderr решателя: код или имя. Текст мог бы нести путь — в отчёт и журнал он не идёт.
function Get-ShadowErrorClass([string]$Text) {
    if ($Text -match 'heap out of memory') { return 'heap' }
    if ($Text -cmatch "(?m)^\s*code: '(\w+)'") { return $matches[1] }
    if ($Text -cmatch '(?m)^(?:Uncaught )?(\w*Error)(?: \[(\w+)\])?(?:: (E[A-Z]{2,})\b)?') { return @($matches[3], $matches[2], $matches[1] | Where-Object { $_ })[0] }
    return ''
}

# Снять решателя. $Reason — почему ('' — выход супервизора): следующий подъём — после паузы 5 с … 10 мин.
# Каждый сбой — в счёт по причине, проход без ответа — в пропущенные: оба переживают перезапуск супервизора.
function Stop-ShadowPart([string]$Reason, [datetime]$Now) {
    $shadow = $script:shadow
    $process = $shadow.Process
    if ($process) {
        try { if (-not $process.HasExited) { $process.Kill() } } catch { }   # уже вышел
        $process.Dispose()
    }
    if ($Reason) {
        if ($shadow.WaitingSince) { $shadow.Missed++ }
        $count = $(if ($shadow.Faults[$Reason]) { $shadow.Faults[$Reason].Count } else { 0 }) + 1
        $shadow.Faults[$Reason] = @{ Count = $count; LastAt = (ConvertTo-IsoTime $Now) }
    }
    foreach ($name in @('Process', 'Writer', 'Write', 'Read', 'Errors', 'WaitingSince', 'EndedAt', 'AskedSchedule', 'AskedTimers', 'Ahead', 'Answer')) { $shadow[$name] = $null }
    $shadow.Done = @(); $shadow.Schedule = $null; $shadow.Timers = $null; $shadow.Seen = @{}
    if (-not $Reason) { return }
    $shadow.NextStart = $Now.AddSeconds([Math]::Min(600, 5 * [Math]::Pow(2, [Math]::Min(10, $shadow.Failures))))
    $shadow.Failures++
    [void](Write-SupervisorProblem "shadow-part:$Reason" 'ps.log.shadow_part_failed' @{ reason = $Reason })
    Save-ShadowReport $Now -Force
}

# --- запрос -------------------------------------------------------------------

# Снимок процессов — разницей с прошлым запросом: командные строки сотен процессов на каждом проходе
# стоили бы дороже самого решения.
function Get-ShadowProcesses([hashtable]$ById) {
    $sent = $script:shadow.Sent
    $first = $sent.Count -eq 0
    $next = @{}
    $add = New-Object Collections.ArrayList
    foreach ($entry in $ById.GetEnumerator()) {
        $process = $entry.Value
        $created = $process.CreationDate
        $id = [int]$entry.Key
        $next[$id] = $created
        if ($sent.ContainsKey($id) -and $sent[$id] -eq $created) { continue }
        [void]$add.Add(@($id, [int]$process.ParentProcessId, (ConvertTo-ShadowMs (Get-ProcessCreation $process)), [string]$process.Name, [string]$process.CommandLine))
    }
    $gone = @(foreach ($id in $sent.Keys) { if (-not $next.ContainsKey($id)) { $id } })
    $script:shadow.Sent = $next
    if ($first) { return [ordered]@{ all = $add } }
    return [ordered]@{ add = $add; gone = $gone }
}

# Что об агентах знает только супервизор: замок, свой недавний запуск, пауза, итог проб Telegram.
# -Ahead — $Rows от прошлого прохода: живой тогда мог уже лечь, факты нужны о каждом. И токен моста Codex:
# расшифровать его может только супервизор (DPAPI), решателю программы запускать нельзя.
function Get-ShadowFacts([object[]]$Rows, [datetime]$Now, [switch]$Ahead) {
    $facts = [ordered]@{}
    $pause = Get-FleetPause
    $paused = [bool]($pause -and [string]$pause.state -ne 'off')
    foreach ($row in $Rows) {
        if (([int]$row.ProcessId -gt 0 -and -not $Ahead) -or $row.Problem) { continue }
        $fact = [ordered]@{}
        if (Test-AgentRising ([string]$row.Dir) $Now) { $fact.launching = $true }
        if ($script:probeFailed[[string]$row.Dir]) { $fact.probeFailed = $true }
        if ([string]$row.StateCode -eq 'manual') { $fact.manual = $true }
        if ($paused -and (Test-PauseHoldsAgent ([string]$row.Key))) { $fact.paused = $true }
        if ($Ahead -and $row.Kind -ne 'secretary' -and (Get-RowEngine $row).harness -eq 'codex' -and -not (Get-AgentToken ([string]$row.Dir) -Fresh)) { $fact.noToken = $true }
        if ($fact.Count) { $facts[[string]$row.Key] = $fact }
    }
    return $facts
}

# Память подъёмов агента: у секретаря — сторожа, у остальных — подъёма ради принятой работы.
function Get-ShadowRaises($Row) {
    if ($Row.Kind -eq 'secretary') { return $script:secretaryWatch[[string]$Row.Dir] }
    return $(if ($script:pendingWake) { $script:pendingWake.Tried[[string]$Row.Dir] })
}

# Память отсчётов — новому решателю: иначе после его перезапуска сроки разошлись бы сами собой.
function Get-ShadowMemory([object[]]$Rows) {
    $memory = [ordered]@{}
    foreach ($row in $Rows) {
        $dir = [string]$row.Dir
        if (-not $dir) { continue }
        $known = [ordered]@{}
        if ($script:sleepState.IdleSince[$dir]) { $known.idleSince = ConvertTo-ShadowMs $script:sleepState.IdleSince[$dir]; $known.startedAt = ConvertTo-ShadowMs $row.ProcessStartedAt }
        if ($script:channelLostAt[$dir]) { $known.lostSince = ConvertTo-ShadowMs $script:channelLostAt[$dir] }
        $entry = Get-ShadowRaises $row
        if ($entry) {
            $known.restart = [ordered]@{ downSince = (ConvertTo-ShadowMs $entry.DownSince); attempts = @($entry.Restarts | ForEach-Object { ConvertTo-ShadowMs $_ }); awaitingUp = [bool]$entry.AwaitingUp
                upSince = (ConvertTo-ShadowMs $entry.UpSince); gaveUpAt = (ConvertTo-ShadowMs $entry.GaveUpAt); retries = [int]$entry.Retries; message = [bool]$entry.Message }
        }
        if ($known.Count) { $memory[[string]$row.Key] = $known }
    }
    return $memory
}

function Send-ShadowRequest([object[]]$Rows, [datetime]$Now, [switch]$Ahead) {
    $shadow = $script:shadow
    if ($shadow.WaitingSince -or $shadow.EndedAt -or -not (Start-ShadowPart $Now)) { $shadow.Missed++; return }
    $shadow.WaitingSince = $Now
    $shadow.Ahead = $null
    $shadow.Answer = $null
    $snapshot = $script:statusRowsSnapshot
    $request = [ordered]@{ v = $shadow.Protocol; id = ++$shadow.Id; at = (ConvertTo-ShadowMs $snapshot.CapturedAt); sleepEnabled = [bool]$script:sleepEnabled }
    if ($shadow.Sent.Count -eq 0) { $request.memory = Get-ShadowMemory $Rows }
    $request.processes = Get-ShadowProcesses $snapshot.ById
    $request.agents = Get-ShadowFacts $Rows $Now -Ahead:$Ahead
    if ($Ahead) { $request.forRows = $true }
    if ($shadow.Done.Count) { $request.done = @($shadow.Done) }
    if ($shadow.Schedule) {
        $request.schedule = [ordered]@{ at = (ConvertTo-ShadowMs $shadow.Schedule.At) }
        if ($script:scheduleTimeZone) { $request.schedule.timeZone = $script:scheduleTimeZone }
    }
    if ($shadow.Timers) { $request.timers = [ordered]@{ requests = $shadow.Timers.Requests; stale = $shadow.Timers.Stale } }
    $shadow.AskedSchedule = $shadow.Schedule; $shadow.AskedTimers = $shadow.Timers
    $shadow.Done = @(); $shadow.Schedule = $null; $shadow.Timers = $null
    $shadow.Rows = $Rows; $shadow.At = $snapshot.CapturedAt
    $shadow.Write = $shadow.Writer.WriteLineAsync((ConvertTo-Json -InputObject $request -Depth 6 -Compress))
}

# --- ответ --------------------------------------------------------------------

function Read-ShadowAnswer([datetime]$Now) {
    $shadow = $script:shadow
    Save-ShadowReport $Now   # раз в минуту, и когда сверять нечего: идёт ли сверка, веб судит по свежести файла
    if (-not $shadow.Process) { return }
    if (-not $shadow.Read.IsCompleted) {
        if ($shadow.WaitingSince -and ($Now - $shadow.WaitingSince).TotalSeconds -ge $shadow.DeadlineSeconds) { Stop-ShadowPart 'timeout' $Now }
        return
    }
    $line = $(if ($shadow.Read.IsFaulted) { $null } else { $shadow.Read.Result })
    if ($null -eq $line) {
        # Код выхода и stderr приходят на миг позже конца вывода.
        if (-not $shadow.EndedAt) { $shadow.EndedAt = $Now }
        $gone = $shadow.Process.HasExited
        if (-not ($gone -and $shadow.Errors.IsCompleted) -and ($Now - $shadow.EndedAt).TotalSeconds -lt 5) { return }
        $code = $(if ($gone) { $shadow.Process.ExitCode } else { '?' })
        $class = $(if ($shadow.Errors.Status -eq 'RanToCompletion') { Get-ShadowErrorClass $shadow.Errors.Result } else { '' })
        # 9 — неизвестный ключ запуска: Node старше --permission. Дальше — без него.
        if ("$code" -eq '9' -and $shadow.Guarded -and $shadow.Steady -eq 0) { $shadow.Guarded = $false }
        Stop-ShadowPart ('exit {0} {1}' -f $code, $class).Trim() $Now
        return
    }
    $shadow.Read = $shadow.Process.StandardOutput.ReadLineAsync()
    $answer = $line | ConvertFrom-Json
    if ([int]$answer.v -ne $shadow.Protocol -or [long]$answer.id -ne $shadow.Id) { Stop-ShadowPart 'protocol' $Now; return }
    if ($answer.error) { Stop-ShadowPart ([string]$answer.error) $Now; return }
    if ($shadow.Ahead) {
        # Строк ещё нет: их построят по этому ответу. Разовые решения сверяются сразу.
        Compare-ShadowEvents $answer $Now
        $theirs = @{}
        foreach ($row in @($answer.rows)) { $theirs[[string]$row.key] = $row }
        $shadow.Answer = [pscustomobject]@{ Snapshot = $shadow.Ahead; Rows = $theirs }
    }
    else { Compare-ShadowPass $answer $Now }
    $shadow.WaitingSince = $null
    $shadow.Load = $answer.ms
    $shadow.Passes++
    if (++$shadow.Steady -ge 30) {
        $shadow.Failures = 0
        foreach ($topic in @($script:supervisorProblems.Keys | Where-Object { $_ -like 'shadow-part:*' })) { Clear-SupervisorProblem $topic }
    }
}

# --- сверка -------------------------------------------------------------------

# Чем решения о строке объясняются: состояние и процесс. Одни и те же у обеих сторон — разный ответ уже не
# переход между двумя чтениями, а расхождение.
function Get-ShadowRowFacts([object[]]$Rows) {
    $facts = @{}
    foreach ($row in $Rows) { if ($row) { $facts[[string]$row.Key] = '{0} {1}' -f $row.StateCode, [int]$row.ProcessId } }
    return $facts
}

# Два значения одного вида. Расхождением считается то, что повторилось: в следующем проходе (или обходе)
# и не раньше чем через $HoldSeconds — столько супервизор держит в памяти прежний ответ. Одно догнало
# другое — переход: файл сменился между двумя чтениями. $Slack — для времени, мс.
function Test-ShadowPair([string]$Kind, [string]$Key, $Mine, $Theirs, [datetime]$Now, [double]$HoldSeconds = 0, [double]$Slack = -1) {
    $shadow = $script:shadow
    $id = "$Kind|$Key"
    if ("$Mine" -ceq "$Theirs") { $shadow.Open.Remove($id); return }   # почти всегда: дешевле общего сравнения
    $same = { param($A, $B) if ($Slack -ge 0 -and $A -is [ValueType] -and $B -is [ValueType]) { return ([Math]::Abs([double]$A - [double]$B) -le $Slack) }; return ("$A" -ceq "$B") }
    if (& $same $Mine $Theirs) { $shadow.Open.Remove($id); return }
    $open = $shadow.Open[$id]
    $repeated = $open -and -not (& $same $Mine $open.Theirs) -and -not (& $same $Theirs $open.Mine) -and ($Slack -ge 0 -or ("$Mine" -ceq "$($open.Mine)" -and "$Theirs" -ceq "$($open.Theirs)"))
    if (-not $repeated) { $shadow.Open[$id] = @{ Mine = $Mine; Theirs = $Theirs; At = $Now; Counted = $false }; return }
    $open.Mine = $Mine; $open.Theirs = $Theirs
    if ($open.Counted -or ($Now - $open.At).TotalSeconds -lt $HoldSeconds) { return }
    $open.Counted = $true
    Add-ShadowDifference $Kind $Key $Mine $Theirs $Now
}

# Время в отчёте — ISO, прочее — код состояния, число или слово из этого файла: текстов сообщений здесь нет.
function Format-ShadowValue($Value) {
    if ($null -eq $Value) { return '-' }
    if ($Value -is [ValueType] -and $Value -isnot [bool] -and [double]$Value -gt 1e11) { return ConvertTo-IsoTime ([DateTime]::new(621355968000000000L + [long]$Value * 10000L, [DateTimeKind]::Utc)) }
    return [string]$Value
}

function Add-ShadowDifference([string]$Kind, [string]$Key, $Mine, $Theirs, [datetime]$Now) {
    $shadow = $script:shadow
    $count = $(if ($shadow.Counts[$Kind]) { $shadow.Counts[$Kind].Count } else { 0 }) + 1
    $values = @{ supervisor = (Format-ShadowValue $Mine); part = (Format-ShadowValue $Theirs) }
    $shadow.Counts[$Kind] = @{ Count = $count; LastAt = (ConvertTo-IsoTime $Now); Agent = $Key; Mine = $values.supervisor; Theirs = $values.part }
    $shadow.SavedAt = [DateTime]::MinValue
    # Мигающее расхождение — строка журнала раз в час на агента и вид, счёт — полный.
    $topic = "shadow:$Kind|$Key"
    if ($shadow.Logged[$topic] -and ($Now - $shadow.Logged[$topic]).TotalHours -lt 1) { return }
    $shadow.Logged[$topic] = $Now
    Clear-SupervisorProblem $topic
    [void](Write-SupervisorProblem $topic 'ps.log.shadow_difference' @{ kind = $Kind; agent = $Key; supervisor = $values.supervisor; part = $values.part })
}

# Сколько супервизор может отвечать по памяти: доступ сверяет раз в 2 мин, доверие папке — раз в 30 с.
function Get-ShadowHold([string]$Mine, [string]$Theirs) {
    $pair = @($Mine, $Theirs)
    if ($pair -contains 'access-blocked') { return 150 }
    if ($pair -contains 'trust-prompt' -or $pair -contains 'no-channel') { return 45 }
    if ($pair -contains 'crashed' -or $pair -contains 'crash-loop') { return 90 }   # о лежащих с работой спрашивает раз в минуту
    return 0
}

# Когда супервизор усыпит агента (мс): 'held' — срок прошёл, а он держит (таймеры сессии неизвестны); нет отсчёта — $null.
function Get-ShadowSleepAt($Row, [datetime]$Now) {
    $since = $script:sleepState.IdleSince[[string]$Row.Dir]
    if (-not $since -or [string]$Row.StateCode -ne 'idle') { return $null }
    $minutes = [int]$script:sleepConfig.IdleMinutes
    if ($script:codeChangedAt -and $Row.ProcessStartedAt -and ([datetime]$Row.ProcessStartedAt).ToUniversalTime() -lt $script:codeChangedAt) { $minutes = [Math]::Min($minutes, [int]$script:sleepConfig.OutdatedIdleMinutes) }
    $at = ([datetime]$since).AddMinutes($minutes)
    if (($Now - $at).TotalSeconds -gt 20) { return 'held' }
    return ConvertTo-ShadowMs $at
}

# Когда супервизор поднимет упавшего (мс) — и сдавшегося, к редкой попытке; подъёмов не было — $null.
function Get-ShadowRestartAt($Row) { return ConvertTo-ShadowMs (Get-RaiseDueAt (Get-ShadowRaises $Row)) }

function Compare-ShadowPass($Answer, [datetime]$Now) {
    $theirs = @{}
    foreach ($row in @($Answer.rows)) { $theirs[[string]$row.key] = $row }
    Compare-ShadowRows $theirs $Now
    Compare-ShadowEvents $Answer $Now
}

# Строки прохода с ответом ($theirs — по ключу агента). Взятая из ответа (FromNode) с ним же не сверяется —
# только то, что супервизор решает сам: сон, подъём лежащего и упавшего.
function Compare-ShadowRows([hashtable]$Theirs, [datetime]$Now) {
    $shadow = $script:shadow
    $mine = @{}
    $pause = Get-FleetPause
    $sleeps = $script:sleepEnabled -and -not ($pause -and [string]$pause.state -ne 'off')
    foreach ($row in $shadow.Rows) {
        $key = [string]$row.Key
        $mine[$key] = $true
        $their = $theirs[$key]
        if (-not $their) { Test-ShadowPair 'state' $key ([string]$row.StateCode) 'absent' $Now; continue }
        if ($their.error) { Test-ShadowPair 'error' $key 'ok' ([string]$their.error) $Now; continue }
        $shadow.Open.Remove("error|$key")
        if ($row.FromNode) { foreach ($kind in 'state', 'pid', 'activity', 'copies', 'channel', 'tab', 'limit') { $shadow.Open.Remove("$kind|$key") } }
        else {
            Test-ShadowPair 'state' $key ([string]$row.StateCode) ([string]$their.state) $Now (Get-ShadowHold ([string]$row.StateCode) ([string]$their.state))
            Test-ShadowPair 'pid' $key ([int]$row.ProcessId) ([int]$their.pid) $Now
            Test-ShadowPair 'activity' $key (ConvertTo-ShadowMs $row.LastActivity) $their.lastActivity $Now 0 5000
        }
        $alive = [int]$row.ProcessId -gt 0
        if (-not $alive) {
            # Работа ждёт на диске, а агент лежит: супервизор поднимает такого раз в минуту (Invoke-PendingWorkWake).
            Test-ShadowPair 'wake' $key ([string]$row.StateCode) $(if ($their.wake) { [string]$their.wake } else { [string]$row.StateCode }) $Now 90
            $slow = $(if ($row.Kind -eq 'secretary') { 0 } else { 90 })   # падение лежащего с работой супервизор замечает раз в минуту
            if ([string]$row.StateCode -in @('crashed', 'crash-loop') -and [string]$their.state -ceq [string]$row.StateCode) { Test-ShadowPair 'restart' $key (Get-ShadowRestartAt $row) $their.restartAt $Now $slow $(if ($slow) { 90000 } else { 15000 }) }
            else { $shadow.Open.Remove("restart|$key") }
            $shadow.Open.Remove("sleep|$key")
            continue
        }
        $shadow.Open.Remove("wake|$key")
        if (-not $row.FromNode) {
            Test-ShadowPair 'copies' $key @($row.ProcessIds).Count ([int]$their.copies) $Now
            Test-ShadowPair 'channel' $key ([bool]$row.ChannelUp) ([bool]$their.channel) $Now
            Test-ShadowPair 'tab' $key ([bool]$row.ВнеВкладки) (-not [bool]$their.tab) $Now
            if ([string]$row.StateCode -eq 'limit' -and [string]$their.state -eq 'limit') { Test-ShadowPair 'limit' $key (ConvertTo-ShadowMs $row.LimitUntil) $their.limitUntil $Now 0 1000 }
        }
        if ($row.Kind -eq 'secretary' -or $row.Disabled -or -not $sleeps) { continue }
        $due = $their.sleepAt
        if ($due -and ((ConvertTo-ShadowMs $Now) - [long]$due) -gt 20000) { $due = 'due' }
        Test-ShadowPair 'sleep' $key (Get-ShadowSleepAt $row $Now) $due $Now 75 15000
    }
    foreach ($key in $theirs.Keys) { if (-not $mine.ContainsKey($key)) { Test-ShadowPair 'state' $key 'absent' ([string]$theirs[$key].state) $Now } }
    foreach ($id in @($shadow.Open.Keys)) {
        $key = $id.Substring($id.IndexOf('|') + 1)
        if (-not $mine.ContainsKey($key) -and -not $theirs.ContainsKey($key) -and $id -notlike 'timers|*') { $shadow.Open.Remove($id) }
    }
}

# Разовые решения — по строкам прошлого прохода (Seen) и с первого раза: второго такого может не быть.
function Compare-ShadowEvents($Answer, [datetime]$Now) {
    $shadow = $script:shadow
    foreach ($item in @($Answer.slept | Where-Object { $_ -and $_.work })) { Add-ShadowDifference 'sleep-busy' ([string]$item.key) 'asleep' ([string]$item.work) $Now }
    if ($shadow.AskedSchedule -and $null -ne $Answer.schedule) {
        $asked = $shadow.AskedSchedule
        $due = @{}; $ran = @{}
        foreach ($item in @($Answer.schedule | Where-Object { $_ -and -not $asked.Unread[[string]$_.key] })) { $due[[string]$item.key] = @($item.due); $ran[[string]$item.key] = @($item.ran) }
        Compare-ShadowItems 'schedule' $asked.Due $due $ran $asked.Facts $Now
    }
    if ($shadow.AskedTimers -and $null -ne $Answer.timers) {
        $planned = @{}
        foreach ($item in @($Answer.timers | Where-Object { $_ })) { $planned[[string]$item.agent] = @($planned[[string]$item.agent] | Where-Object { $_ }) + [string]$item.do }
        Compare-ShadowItems 'timers' $shadow.AskedTimers.Actions $planned @{} $shadow.AskedTimers.Facts $Now
    }
    $shadow.Seen = @{}
    foreach ($row in @($Answer.rows)) { if ($row) { $shadow.Seen[[string]$row.key] = '{0} {1}' -f $row.state, [int]$row.pid } }
}

# Разовые решения обхода: задания к сроку, действия таймеров — по агентам. Считаются сразу, одно на агента,
# пока не сошлось. Супервизор выполняет, решатель не видит — расхождение всегда, кроме уже отправленного
# ($Ran). Наоборот — только при одних фактах о строке ($Facts — у супервизора на момент обхода): строка
# успела смениться — это переход, а держится он — его посчитают виды строк.
function Compare-ShadowItems([string]$Kind, [hashtable]$Mine, [hashtable]$Theirs, [hashtable]$Ran, [hashtable]$Facts, [datetime]$Now) {
    $shadow = $script:shadow
    $known = @{}
    foreach ($key in $Facts.Keys) {
        $name = $(if ($Kind -ceq 'timers') { $key.Substring($key.IndexOf(':') + 1) } else { $key })
        if ($Facts[$key] -ceq $shadow.Seen[$key] -and $key -notlike 'secretary:*') { $known[$name] = $true }
    }
    $opened = @(foreach ($id in $shadow.Open.Keys) { if ($id.StartsWith("$Kind|")) { $id.Substring($Kind.Length + 1) } })
    foreach ($key in @(@($Mine.Keys) + @($Theirs.Keys) + $opened | Select-Object -Unique)) {
        $own = @($Mine[$key] | Where-Object { $_ })
        $their = @($Theirs[$key] | Where-Object { $_ })
        $sent = @($Ran[$key] | Where-Object { $_ })
        $only = @($own | Where-Object { $their -notcontains $_ -and $sent -notcontains $_ })
        $extra = @($(if ($known[$key]) { $their | Where-Object { $own -notcontains $_ } }))
        $open = $shadow.Open["$Kind|$key"]
        if (-not $only.Count -and -not $extra.Count) { $shadow.Open.Remove("$Kind|$key"); continue }
        $items = @($only | ForEach-Object { "supervisor $_" }) + @($extra | ForEach-Object { "part $_" })
        $new = @($items | Where-Object { -not $open -or $open.Items -notcontains $_ })
        $names = $(if ($Kind -ceq 'timers') { @{ Mine = ($own -join '+'); Theirs = ($their -join '+') } } else { @{ Mine = "only $($only.Count)"; Theirs = "only $($extra.Count)" } })
        $shadow.Open["$Kind|$key"] = @{ Mine = $names.Mine; Theirs = $names.Theirs; At = $Now; Counted = $true; Items = $items }
        if ($new.Count) { Add-ShadowDifference $Kind $key $names.Mine $names.Theirs $Now }
    }
}

# --- отчёт --------------------------------------------------------------------

function Save-ShadowReport([datetime]$Now, [switch]$Force) {
    $shadow = $script:shadow
    if (-not $Force -and ($Now - $shadow.SavedAt).TotalSeconds -lt 60) { return }
    $shadow.SavedAt = $Now
    $open = @($shadow.Open.GetEnumerator() | Where-Object { $_.Value.Counted } | ForEach-Object { ($_.Key -split '\|')[0] })
    $memory = $null
    if ($shadow.Process) { try { $shadow.Process.Refresh(); $memory = [int]($shadow.Process.PrivateMemorySize64 / 1MB) } catch { $memory = $null } }   # вышел только что
    $report = [ordered]@{
        version = 1; since = (ConvertTo-IsoTime $shadow.Since); writtenAt = (ConvertTo-IsoTime $Now); enabled = $shadow.Enabled; passes = $shadow.Passes; missed = $shadow.Missed
        part = [ordered]@{ running = [bool]$shadow.Process; starts = $shadow.Starts; passMs = $shadow.Load; memoryMb = $memory }
        faults = @(foreach ($reason in @($shadow.Faults.Keys | Sort-Object)) { [ordered]@{ reason = $reason; count = $shadow.Faults[$reason].Count; lastAt = $shadow.Faults[$reason].LastAt } })
        differences = @(foreach ($kind in @($shadow.Counts.Keys | Sort-Object)) {
            $item = $shadow.Counts[$kind]
            [ordered]@{ kind = $kind; count = $item.Count; open = @($open | Where-Object { $_ -ceq $kind }).Count; lastAt = $item.LastAt; agent = $item.Agent; supervisor = $item.Mine; part = $item.Theirs }
        })
    }
    try { Write-Utf8NoBomAtomic $shadow.Path (ConvertTo-Json -InputObject $report -Depth 4 -Compress); Clear-SupervisorProblem 'shadow-report' }
    catch { [void](Write-SupervisorProblem 'shadow-report' 'ps.log.shadow_report_failed' @{ error = $_.Exception.Message }) }
}
