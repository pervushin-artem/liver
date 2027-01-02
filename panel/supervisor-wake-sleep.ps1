# Будильник после обрыва, сторож секретарей, сон агентов и журнал супервизора
# (Write-SupervisorLog, Write-SupervisorProblem). Решения — в agent-wake.ps1, agent-sleep.ps1,
# secretary-watch.ps1; здесь исполнение.
# Модуль супервизора Windows: подключается точкой из panel\launch-all.ps1 и держит только
# функции — состояние ($script:… и настройки) заводит launch-all.ps1 до первого вызова.

# Эпизод сбоя — это непрерывная полоса, а не конкретная запись: время последней
# ошибки меняется на каждой новой попытке, поэтому сверять по нему нельзя (см.
# Invoke-AgentAutoWake). Состояние живёт, пока агент не ожил, и удаляется там же.
function Get-WakeAttempts([string]$Dir) {
    $state = $script:wakeState[$Dir]
    if ($state) { return [int]$state.Attempts }
    return 0
}

# Единственный настоящий вход у живой сессии — буфер ввода её консоли: Telegram-
# плагин сам опрашивает getUpdates, подделать входящее сообщение через Bot API
# нельзя. Инъекцию делает отдельный процесс: чтобы присоединиться к чужой
# консоли, нужно сперва отсоединиться от своей, а панель потеряла бы экран.
function Send-AgentWake($Row) {
    if (-not (Test-Path -LiteralPath $wakeScript)) { throw (Get-PanelText 'ps.wake.no_script' @{ path = $wakeScript }) }
    # Текст — на языке панели (ps.wake.message); файл — свой на каждое пробуждение
    # (Start-ConsoleInput): упавших будят всех разом.
    Start-ConsoleInput (Get-PanelRuntimeDir) ([int]$Row.ProcessId) (Get-PanelText 'ps.wake.message')
}

# Возвращает текст для строки уведомления или пустую строку.
# Решение «кого будить» живёт в agent-wake.ps1 и покрыто тестами; здесь — исполнение.
function Invoke-AgentAutoWake([object[]]$Rows) {
    $messages = @()
    $now = Get-Date
    $candidates = @($Rows | Where-Object { (Get-RowEngine $_).wake -and $_.StateCode -ne 'manual' -and ((-not $_.ApiStall) -or (Test-RowAlive $_)) })
    $plan = Resolve-AgentWakePlan -Rows $candidates -State $script:wakeState -Now $now `
        -MaxAttempts $wakeMaxAttempts -CooldownSeconds $wakeCooldownSeconds -LoginAt (Get-ClaudeLoginAt)

    foreach ($row in @($plan.Wake)) {
        try {
            Send-AgentWake $row
            $attempts = Set-WakeAttempted -State $script:wakeState -Dir ([string]$row.Dir) -Now $now
            $sentArgs = @{ bot = $row.Бот; attempt = $attempts; max = $wakeMaxAttempts }
            if ([string]$row.StallKind -eq 'auth') { $messages += (Get-PanelText 'ps.notice.wake.login' $sentArgs) }
            else { $messages += (Get-PanelText 'ps.notice.wake.sent' $sentArgs) }
        }
        catch {
            Set-WakeAttempted -State $script:wakeState -Dir ([string]$row.Dir) -Now $now | Out-Null
            $messages += (Get-PanelText 'ps.notice.wake.failed' @{ bot = $row.Бот; error = $_.Exception.Message })
        }
    }
    return ($messages -join ' ')
}

# Журнал супервизора: события, которые оператор должен увидеть задним числом
# («секретарь упал и поднят в 03:24»). Строка уведомления живёт секунды, а утром
# важно именно то, что было ночью.
function Write-SupervisorLog([string]$Text) {
    try {
        $dir = Get-PanelRuntimeDir
        if (-not [IO.Directory]::Exists($dir)) { [void][IO.Directory]::CreateDirectory($dir) }
        $path = Join-Path $dir 'supervisor.log'
        Add-LogText $path ('{0} {1}{2}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $Text, [Environment]::NewLine)
    }
    catch { }   # журнал вспомогательный: его сбой не должен ронять пульт
}

function Write-SupervisorProblem([string]$Topic, [string]$Key, [hashtable]$Params = @{}) {
    if ($script:supervisorProblems[$Topic] -eq $Key) { return $false }
    $script:supervisorProblems[$Topic] = $Key
    Write-SupervisorLog (Get-PanelText $Key $Params -Lang 'ru')
    return $true
}

function Clear-SupervisorProblem([string]$Topic) { $script:supervisorProblems.Remove($Topic) }

function Invoke-SecretaryWatch([object[]]$Rows) {
    $secretaries = @($Rows | Where-Object { $_.Kind -eq 'secretary' })
    if ($secretaries.Count -eq 0) { return '' }
    $now = Get-Date
    $plan = Resolve-RaisePlan -Rows $secretaries -State $script:secretaryWatch -Now $now
    $max = [int](Get-SupervisorPolicy).restart.maxRestarts
    # Событие — ключ и подстановки: строка уведомлений — на языке панели, журнал —
    # по-русски, как все журналы.
    $events = @()
    foreach ($item in $plan.Recovered) {
        $events += @{ Key = 'ps.notice.secretary.recovered'; Params = @{ bot = $item.Row.Бот; down = $item.DownSince.ToString('HH:mm'); up = $item.UpAt.ToString('HH:mm') } }
    }
    foreach ($row in $plan.GaveUp) {
        $events += @{ Key = 'ps.notice.secretary.gave_up'; Params = @{ bot = $row.Бот; count = $max } }
    }
    foreach ($row in $plan.Revive) {
        # Строка могла устареть: живая копия или держатель замка — не поднимать второй. Зависшую уборку
        # снимет сам запуск.
        $script:processSnapshot = $null
        if (Get-SecretaryProcess ([string]$row.Dir)) { continue }
        $lock = Get-AgentLockState ([string]$row.Dir)
        if ($lock.Held -and -not $lock.Stuck) { continue }
        $attempt = Set-RaiseAttempted -State $script:secretaryWatch -Dir ([string]$row.Dir) -Now $now
        Add-ShadowDone 'restart' ([string]$row.Key) $now
        $rare = Test-RaiseGaveUp $script:secretaryWatch ([string]$row.Dir)
        $event = @{ Key = 'ps.notice.secretary.reviving'; Params = @{ bot = $row.Бот; attempt = $attempt; max = $max } }
        try { Start-AgentFromRow $row -Unattended }
        catch { $event.Key = 'ps.notice.secretary.revive_failed'; $event.Params.error = $_.Exception.Message }
        if ($rare) { Write-RareRaise $row $event.Params.error } else { $events += $event }
    }
    foreach ($event in $events) { Write-SupervisorLog (Get-PanelText $event.Key $event.Params -Lang 'ru') }
    return (@($events | ForEach-Object { Get-PanelText $_.Key $_.Params }) -join ' ')
}

# Редкая попытка поднять сдавшегося (restart-policy.ps1): о «ПАДАЕТ» человеку уже сказано — только в журнал.
function Write-RareRaise($Row, [string]$Failure = '') {
    Write-SupervisorLog ('{0}: «ПАДАЕТ», редкая попытка подъёма{1}' -f $Row.Бот, $(if ($Failure) { " не удалась: $Failure" }))
}

# Возвращает '' или причину, по которой выбор не записан на диск: он действует до
# перезапуска панели, и человеку это говорится, а в журнал — строка (одна на серию сбоев).
function Set-SleepEnabled([bool]$Enabled) {
    $script:sleepEnabled = $Enabled
    $notSaved = ''
    try {
        $dir = Split-Path $sleepSettingFile -Parent
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir -ErrorAction Stop | Out-Null }
        Set-Content -LiteralPath $sleepSettingFile -Value $(if ($Enabled) { '1' } else { '0' }) -Encoding Ascii -NoNewline -ErrorAction Stop
        Clear-SupervisorProblem 'sleep-setting'
    }
    catch {
        $notSaved = $_.Exception.Message
        [void](Write-SupervisorProblem 'sleep-setting' 'ps.log.sleep_setting_failed' @{ path = $sleepSettingFile; error = $notSaved })
    }
    if (-not $Enabled) {
        # Пробы в воздухе больше не нужны, а отметки простоя устарели: при
        # обратном включении отсчёт должен начаться заново, а не «задним числом».
        $script:sleepState = New-SleepState
        $script:probeFailed = @{}
    }
    return $notSaved
}

# -Fresh — проход строк: он идёт раз в несколько секунд, и заведённый токен виден сразу.
function Get-AgentToken([string]$Dir, [switch]$Fresh) {
    if ($script:agentTokens.ContainsKey($Dir) -and $script:agentTokens[$Dir]) { return $script:agentTokens[$Dir] }
    $missAt = $script:agentTokenMissAt[$Dir]
    if ($missAt -and -not $Fresh -and ((Get-Date) - $missAt).TotalSeconds -lt 60) { return '' }
    $token = Read-AgentBotToken $Dir
    $script:agentTokens[$Dir] = $token
    if ($token) { $script:agentTokenMissAt.Remove($Dir) } else { $script:agentTokenMissAt[$Dir] = Get-Date }
    return $token
}

# Что показывать вместо «закрыт» у неподнятого агента (код состояния).
function Get-SleepStatusCode([string]$Dir) {
    # Только что запущен — ещё не «спит» и не «закрыт»: окно открыто, сессия
    # поднимается. Без этого после «Запустить» карточка минуту врала бы «закрыт».
    if (Test-AgentRising $Dir) { return 'starting' }
    # Без токена не поднимется и не проснётся: это видно и при выключенном сне (как rowState в ядре).
    if (-not (Get-AgentToken $Dir -Fresh)) { return 'need-token' }
    # Поднимали ради работы или нового дела, а он снова лежит (Invoke-PendingWorkWake): это не сон.
    $fallen = $(if ($script:pendingWake) { Get-RaiseStateCode $script:pendingWake.Tried $Dir })
    if ($fallen) { return $fallen }
    if (-not $script:sleepEnabled) { return 'closed' }
    # Сбой пробы прячется от оператора только вместе с самим сном: спящий агент,
    # которого не удаётся спросить, выглядел бы обычным спящим и не проснулся бы
    # никогда. Это ровно тот случай, когда одинаковый вид на разных исходах вреден.
    if ($script:probeFailed[$Dir]) { return 'sleep-probe-failed' }
    return 'sleeping'
}

function Test-ClaudeTrustPromptLikely([string]$AgentId) {
    $cached = $script:trustProbe[$AgentId]
    if ($cached -and ((Get-Date) - $cached.At).TotalSeconds -lt 30) { return $cached.Untrusted }
    $answer = Invoke-Node @((Join-Path $repoRoot 'console-core\workspace-trust.mjs'), 'check', '--agent', $AgentId)
    $untrusted = ((@($answer.Lines) -join '') -eq 'false')   # и при коде ошибки: «не доверена» — тоже ответ
    $script:trustProbe[$AgentId] = @{ At = (Get-Date); Untrusted = $untrusted }
    return $untrusted
}

# Работа агентов на диске: сообщение в очереди чата, письмо таймера во входящих, срок расписания Codex. Решает
# ядро — то же, что у службы Linux и macOS (console-core\service\pending-work.mjs). $Question: 'sleep' — можно ли
# усыпить ('true' — нельзя, работа есть); 'wake' — поднимать ли лежащего ('work', 'due', 'none', 'unknown').
# Ответ на каждую строку, по порядку; ядро не ответило — ничего.
function Get-AgentsPendingWork([string]$Question, [object[]]$Rows) {
    $agents = @(foreach ($row in $Rows) { [string](Get-RowEngine $row).id; [string]$row.Бот; [string]$row.Dir })
    $answers = @(Invoke-NodeLines (@((Join-Path $repoRoot 'console-core\service\pending-work.mjs'), $Question) + $agents))
    $known = $(if ($Question -eq 'sleep') { @('true', 'false') } else { @('work', 'due', 'none', 'unknown') })
    if ($answers.Count -ne @($Rows).Count -or @($answers | Where-Object { $known -cnotcontains $_ }).Count) { return }
    return $answers
}

# Кандидат на сон, перед самой остановкой. Ядро не ответило — «есть»: усыплённого с такой работой Telegram
# уже не разбудит.
function Test-AgentPendingWork($Row) {
    if (-not (Get-RowEngine $Row)) { return $true }
    $answer = @(Get-AgentsPendingWork 'sleep' @($Row))
    if ($answer.Count -eq 1) { return ($answer[0] -eq 'true') }
    Write-SupervisorLog "сон: ядро не ответило о принятой работе агента $($Row.Бот), агент не усыплён"
    return $true
}

# Лежащий, которого ждёт работа на диске, сам не проснётся: Telegram о ней уже не скажет. Раз в минуту таких
# поднимает супервизор — и при выключенном сне, как служба Linux и macOS (rowState): с принятым до сна
# сообщением, письмом таймера, подошедшим сроком расписания Codex (задание мост возьмёт сам). Первый
# подъём — сразу, дальше — правила упавших (restart-policy.ps1): лёг, не взяв работу, — «упал», три раза за
# час — «ПАДАЕТ», и пробуют редко. Разом — не больше, чем проба Telegram спрашивает за раз, остальных —
# через её шаг. Кого поднимало новое дело (Start-AgentForMessage), а принятой работы нет, — только засчитывается
# падение. Работа не читается — такого не поднимают; ядро не ответило — следующий вопрос через 5 минут:
# каждый безответный держит цикл до своего срока.
# Возвращает { Raised — поднят ли кто-то; Notice — строка уведомления }.
function Invoke-PendingWorkWake([object[]]$Rows, [datetime]$Now = (Get-Date)) {
    $memory = $script:pendingWake
    $done = [pscustomobject]@{ Raised = $false; Notice = '' }
    if ($Now -lt $memory.NextAt) { return $done }
    $memory.NextAt = $Now.AddSeconds(60)
    $lying = @('sleeping', 'sleep-probe-failed', 'closed', 'crashed', 'crash-loop')
    $down = @($Rows | Where-Object { [string]$_.StateCode -in $lying -and -not $_.Stale -and -not (Test-RowOccupied $_) -and (Get-RowEngine $_) -and -not (Test-AgentRising ([string]$_.Dir) $Now) })
    $why = @{}   # каталог -> 'work' или 'due'
    $gaveUp = @()
    $working = @(for ($i = 0; $i -lt $down.Count; $i += 50) {   # по частям: у командной строки Windows есть предел
        $part = @($down[$i..([Math]::Min($i + 50, $down.Count) - 1)])
        $answers = @(Get-AgentsPendingWork 'wake' $part)
        if ($answers.Count -ne $part.Count) { [void](Write-SupervisorProblem 'pending-work' 'ps.log.pending_work_unknown'); $memory.NextAt = $Now.AddMinutes(5); break }
        Clear-SupervisorProblem 'pending-work'
        for ($n = 0; $n -lt $part.Count; $n++) {
            $row = $part[$n]
            $topic = 'work:' + [string]$row.Key
            $unread = $answers[$n] -eq 'unknown'
            if ($unread) { [void](Write-SupervisorProblem $topic 'ps.log.agent_work_unread' @{ bot = $row.Бот }) } else { Clear-SupervisorProblem $topic }
            if ($unread -or $answers[$n] -eq 'none') {
                $entry = $memory.Tried[[string]$row.Dir]
                if ($entry -and $entry.Message) { if (Update-RaiseFall $memory.Tried ([string]$row.Dir) $Now) { $gaveUp += $row } }
                elseif (-not $unread) { Reset-RaiseMemory $memory.Tried ([string]$row.Dir) }
                continue
            }
            $why[[string]$row.Dir] = $answers[$n]
            $row
        }
    })
    # Поднятый работает — правила помнят, что он ожил.
    $risen = @($Rows | Where-Object { [int]$_.ProcessId -gt 0 -and $memory.Tried.ContainsKey([string]$_.Dir) })
    if ($working.Count + $risen.Count + $gaveUp.Count -eq 0) { return $done }
    $plan = Resolve-RaisePlan -Rows ($risen + $working) -State $memory.Tried -Now $Now -FirstAtOnce
    $max = [int](Get-SupervisorPolicy).restart.maxRestarts
    $said = @($gaveUp + @($plan.GaveUp) | ForEach-Object { @{ Key = 'registry.service.notice.gave_up'; Params = @{ name = $_.Бот; count = $max } } })
    # «ПАДАЕТ» было сказано — говорится и что прошло. Обычный подъём ради работы — не новость.
    $said += @($plan.Recovered | Where-Object { $_.GaveUp } | ForEach-Object { @{ Key = 'registry.service.notice.recovered'; Params = @{ name = $_.Row.Бот; down = $_.DownSince.ToString('HH:mm'); up = $_.UpAt.ToString('HH:mm') } } })
    $raised = 0
    foreach ($row in $plan.Revive) {
        $dir = [string]$row.Dir
        if ($raised -ge [int]$script:sleepConfig.MaxProbes) { $memory.NextAt = $Now.AddSeconds([int]$script:sleepConfig.ProbeSeconds); break }
        try { Start-AgentFromRow $row -Unattended }
        catch {
            if (Test-AgentLockedError $_) { continue }   # лаунчер ещё поднимается или убирает: попытка не тратится
            [void](Write-SupervisorProblem "pending-wake:$dir" 'ps.log.pending_wake_failed' @{ bot = $row.Бот; error = $_.Exception.Message })
            [void](Set-RaiseAttempted $memory.Tried $dir $Now)
            Add-ShadowDone 'restart' ([string]$row.Key) $Now
            continue
        }
        Clear-SupervisorProblem "pending-wake:$dir"
        $attempt = Set-RaiseAttempted $memory.Tried $dir $Now
        Add-ShadowDone 'restart' ([string]$row.Key) $Now
        $script:sleepState.LastLaunchAt[$dir] = $Now   # выдержка пробы Telegram: второй раз не поднимет
        if (Test-RaiseGaveUp $memory.Tried $dir) { Write-RareRaise $row }
        elseif ($attempt -gt 1) { $said += @{ Key = 'registry.service.notice.reviving'; Params = @{ name = $row.Бот; attempt = $attempt; max = $max } } }
        elseif ($why[$dir] -eq 'due') { $said += @{ Key = 'ps.notice.schedule.codex_wake'; Params = @{ bot = $row.Бот } } }
        else { Write-SupervisorLog "сон: у агента $($row.Бот) есть принятая работа — поднимаю" }
        $raised++
    }
    foreach ($event in $said) { Write-SupervisorLog (Get-PanelText $event.Key $event.Params -Lang 'ru') }
    $done.Raised = $raised -gt 0
    $done.Notice = @($said | ForEach-Object { Get-PanelText $_.Key $_.Params }) -join ' '
    return $done
}

function Update-AgentCodeChangedAt {
    if ((Get-Date) -lt $script:codeCheckNext) { return }
    $script:codeCheckNext = (Get-Date).AddMinutes(1)
    $answer = @(Invoke-NodeLines @((Join-Path $repoRoot 'console-core\agent-code.mjs'), 'changed-at')) -join ''
    $at = [DateTimeOffset]::MinValue
    if ([DateTimeOffset]::TryParse($answer, [ref]$at)) { $script:codeChangedAt = $at.UtcDateTime }
}

function Set-RowOutdated([object[]]$Rows) {
    foreach ($row in $Rows) {
        $outdated = [bool]($script:codeChangedAt -and $row.ProcessStartedAt -and ([datetime]$row.ProcessStartedAt).ToUniversalTime() -lt $script:codeChangedAt)
        $row | Add-Member -NotePropertyName Outdated -NotePropertyValue $outdated -Force
    }
}

# Настройка автомата сна (Update-SleepState): числа — console-core\supervisor-policy.json, общие
# со службой Linux и macOS. Выдержка после подъёма и срок памяти о таймерах — только Windows:
# здесь агента будит проба Telegram, а не процесс службы.
function Get-SupervisorSleepConfig {
    $policy = (Get-SupervisorPolicy).sleep
    return @{
        IdleMinutes         = [int]$policy.idleMinutes
        OutdatedIdleMinutes = [int]$policy.outdatedIdleMinutes
        ProbeSeconds        = [int]$policy.probeSeconds
        MaxProbes           = [int]$policy.maxProbes
        FloodBackoffSeconds = [int]$policy.floodBackoffSeconds
        FailGraceSeconds    = [int]$policy.failGraceSeconds
        Cooldown            = 90   # выдержка после подъёма: не поднять второй экземпляр
        TimersTtlMinutes    = 5
    }
}

# Побочные действия автомата сна: запрос к Telegram, запуск и остановка агента, вопросы о
# процессах и таймерах. Функцией, а не таблицей в launch-all.ps1: набор равенства служб
# (tests/Test-SupervisorParity.ps1) берёт те же действия и подменяет только внешние.
function New-SupervisorSleepActions {
    return @{
        IsAlive   = { param($row) Test-RowAlive $row }
        GetToken  = { param($dir) Get-AgentToken $dir }
        # Запущенный мимо панели мог остаться с отметкой прежней остановки: уснувшего она держать не должна.
        StopAgent = { param($row) Stop-AgentFromRow $row -Drain; Clear-AgentOperatorStop ([string]$row.Dir); Reset-AgentRaises $row; Add-ShadowDone 'sleep' ([string]$row.Key) (Get-Date) }
        StartAgent = { param($row) Start-AgentForMessage $row }
        HasBackgroundWork = {
            param($row)
            $pidValue = [int]$row.ProcessId
            if ($pidValue -le 0) { return $false }
            return (@(Get-BackgroundWorkProcesses $pidValue (Get-AgentProcessSnapshotTable)).Count -gt 0)
        }
        HasPendingWork = { param($row) Test-AgentPendingWork $row }
        GetTimers = {
            param($row)
            if ((Get-RowEngine $row).harness -eq 'codex') { return Get-CodexTimerCount ([string]$row.Dir) }
            if ($row.ChatRouter) { return Get-ChatRouterTimerCount }
            # Задания Claude живут в процессе, поэтому считаем только заведённые
            # ПОСЛЕ его старта: более ранние умерли вместе с прошлым процессом.
            $since = $null
            $running = Get-Process -Id ([int]$row.ProcessId) -ErrorAction SilentlyContinue
            if ($running) { $since = $running.StartTime.ToUniversalTime() }
            return Get-ClaudeTimerCount (Get-AgentTranscriptPath ([string]$row.Dir)) $since
        }
        StartProbe = { param($token) Start-TelegramProbe $script:sleepHttp $token }
        PollProbe  = { param($handle) Read-TelegramProbe $handle }
    }
}

# Поднять ради нового дела — сообщения или срока задания. Кого уже поднимали, а он упал, — по выдержке правил
# упавших (restart-policy.ps1), и попытка идёт в тот же счёт. $false — рано или замок занят (лаунчер ещё поднимается
# или убирает): повторит вызывающий. 'quiet' — поднят, но говорить не о чем: о «ПАДАЕТ» уже сказано. Отказ до
# запуска лаунчера — исключение, но не попытка.
function Start-AgentForMessage($Row, [datetime]$Now = (Get-Date)) {
    $dir = [string]$Row.Dir
    $raises = $(if ($script:pendingWake) { $script:pendingWake.Tried } else { @{} })
    $refusal = Get-StartRefusal $Row
    if ($refusal) { throw $refusal }
    if (-not (Test-RaiseForMessage $raises[$dir] $Now)) { return $false }
    $failure = $null
    try { $null = Start-AgentFromRow $Row -Unattended } catch { if (Test-AgentLockedError $_) { return $false }; $failure = $_ }
    if (-not $raises[$dir]) { $raises[$dir] = New-RaiseEntry $Now }
    $raises[$dir].Message = $true
    [void](Set-RaiseAttempted $raises $dir $Now)
    Add-ShadowDone 'message' ([string]$Row.Key) $Now
    if ($failure) { throw $failure }
    if (-not (Test-RaiseGaveUp $raises $dir)) { return $true }
    Write-RareRaise $Row
    return 'quiet'
}

function Update-AgentSleep([object[]]$Rows) {
    if (-not $script:sleepEnabled) { return '' }
    Update-AgentCodeChangedAt
    $Rows = @($Rows | Where-Object { -not $_.Stale })   # строку не собрать — чем занят агент, неизвестно: сон его не трогает
    Set-RowOutdated $Rows
    $notice = Update-SleepState $script:sleepState $Rows (Get-Date) $script:sleepConfig $script:sleepActions
    # Статус «спит·сбой» читает эту же отметку, поэтому она живёт в состоянии
    # автомата, а не отдельной копией рядом.
    $script:probeFailed = $script:sleepState.Failed
    return $notice
}
