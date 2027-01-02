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
    $plan = Resolve-SecretaryRevivePlan -Rows $secretaries -State $script:secretaryWatch -Now $now -MaxRestarts $secretaryReviveMax
    # Событие — ключ и подстановки: строка уведомлений — на языке панели, журнал —
    # по-русски, как все журналы.
    $events = @()
    foreach ($item in $plan.Recovered) {
        $events += @{ Key = 'ps.notice.secretary.recovered'; Params = @{ bot = $item.Row.Бот; down = $item.DownSince.ToString('HH:mm'); up = $now.ToString('HH:mm') } }
    }
    foreach ($row in $plan.GaveUp) {
        $events += @{ Key = 'ps.notice.secretary.gave_up'; Params = @{ bot = $row.Бот; count = $secretaryReviveMax } }
    }
    foreach ($row in $plan.Revive) {
        # Строка могла устареть: живая копия или держатель замка — не поднимать второй. Зависшую уборку
        # снимет сам запуск.
        $script:processSnapshot = $null
        if (Get-SecretaryProcess ([string]$row.Dir)) { continue }
        $lock = Get-AgentLockState ([string]$row.Dir)
        if ($lock.Held -and -not $lock.Stuck) { continue }
        $attempt = Set-SecretaryRevived -State $script:secretaryWatch -Dir ([string]$row.Dir) -Now $now
        Add-ShadowDone 'restart' ([string]$row.Key) $now
        try {
            Start-AgentFromRow $row -Unattended
            $events += @{ Key = 'ps.notice.secretary.reviving'; Params = @{ bot = $row.Бот; attempt = $attempt; max = $secretaryReviveMax } }
        }
        catch { $events += @{ Key = 'ps.notice.secretary.revive_failed'; Params = @{ bot = $row.Бот; attempt = $attempt; max = $secretaryReviveMax; error = $_.Exception.Message } } }
    }
    foreach ($event in $events) { Write-SupervisorLog (Get-PanelText $event.Key $event.Params -Lang 'ru') }
    return (@($events | ForEach-Object { Get-PanelText $_.Key $_.Params }) -join ' ')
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
    $launched = $script:launchRequestedAt[$Dir]
    if ($launched -and ((Get-Date) - $launched).TotalSeconds -lt $launchGraceSeconds) { return 'starting' }
    # Без токена не поднимется и не проснётся: это видно и при выключенном сне (как rowState в ядре).
    if (-not (Get-AgentToken $Dir -Fresh)) { return 'need-token' }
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
    $answer = ''
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { $answer = [string](@(& node (Join-Path $repoRoot 'console-core\workspace-trust.mjs') check --agent $AgentId 2>$null) -join '').Trim() }
    catch { $answer = '' }
    finally { $ErrorActionPreference = $savedPreference }
    $untrusted = ($answer -eq 'false')
    $script:trustProbe[$AgentId] = @{ At = (Get-Date); Untrusted = $untrusted }
    return $untrusted
}

# Есть ли у агентов принятая, но не начатая работа: сообщение в очереди чата, письмо таймера во
# входящих, срок расписания Codex. Решает ядро — pendingWork службы Linux и macOS
# (console-core\service\pending-work.mjs). $true или $false на каждую строку, по порядку; ядро не
# ответило — ничего.
function Get-AgentsPendingWork([object[]]$Rows) {
    $arguments = @(foreach ($row in $Rows) { [string](Get-RowEngine $row).id; [string]$row.Бот; [string]$row.Dir })
    $answers = @()
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { $answers = @(& node (Join-Path $repoRoot 'console-core\service\pending-work.mjs') @arguments 2>$null | ForEach-Object { ([string]$_).Trim() }) }
    catch { $answers = @() }
    finally { $ErrorActionPreference = $savedPreference }
    if ($answers.Count -ne @($Rows).Count -or @($answers -notmatch '^(true|false)$').Count) { return }
    foreach ($answer in $answers) { $answer -eq 'true' }
}

# То же об одном — у кандидата на сон, перед самой остановкой. Ядро не ответило — «есть»: усыплённого
# с такой работой Telegram уже не разбудит.
function Test-AgentPendingWork($Row) {
    if (-not (Get-RowEngine $Row)) { return $true }
    $answer = @(Get-AgentsPendingWork @($Row))
    if ($answer.Count -eq 1) { return $answer[0] }
    Write-SupervisorLog "сон: ядро не ответило о принятой работе агента $($Row.Бот), агент не усыплён"
    return $true
}

# Лежащий агент с принятой работой сам не проснётся: Telegram о ней уже не скажет. Раз в минуту таких
# поднимает супервизор — и при выключенном сне, как служба Linux и macOS (rowState). Разом — не больше,
# чем проба Telegram спрашивает за раз, остальных — через её шаг. Не поднялся или снова лёг, не взяв
# работу, — повтор с растущей паузой. Ядро не ответило — не поднимается никто. Возвращает, поднят ли кто-то.
function Invoke-PendingWorkWake([object[]]$Rows, [datetime]$Now = (Get-Date)) {
    $memory = $script:pendingWake
    if ($Now -lt $memory.NextAt) { return $false }
    $memory.NextAt = $Now.AddSeconds(60)
    $down = @(foreach ($row in $Rows) {
        if ([string]$row.StateCode -notin @('sleeping', 'sleep-probe-failed', 'closed') -or $row.Stale -or (Test-RowOccupied $row) -or -not (Get-RowEngine $row)) { continue }
        $launched = $script:launchRequestedAt[[string]$row.Dir]   # строки — с прошлого прохода: его могли поднять только что
        if (-not $launched -or ($Now - $launched).TotalSeconds -ge $launchGraceSeconds) { $row }
    })
    $working = @(for ($i = 0; $i -lt $down.Count; $i += 50) {   # по частям: у командной строки Windows есть предел
        $part = @($down[$i..([Math]::Min($i + 50, $down.Count) - 1)])
        $answers = @(Get-AgentsPendingWork $part)
        if ($answers.Count -ne $part.Count) { [void](Write-SupervisorProblem 'pending-work' 'ps.log.pending_work_unknown'); continue }
        Clear-SupervisorProblem 'pending-work'
        for ($n = 0; $n -lt $part.Count; $n++) { if ($answers[$n]) { $part[$n] } else { $memory.Tried.Remove([string]$part[$n].Dir) } }
    })
    $raised = 0
    foreach ($row in $working) {
        $dir = [string]$row.Dir
        $tried = $memory.Tried[$dir]
        if ($tried -and $Now -lt $tried.RetryAt) { continue }
        if ($raised -ge [int]$script:sleepConfig.MaxProbes) { $memory.NextAt = $Now.AddSeconds([int]$script:sleepConfig.ProbeSeconds); break }
        try { Start-AgentFromRow $row -Unattended }
        catch {
            if (Test-AgentLockedError $_) { continue }   # лаунчер ещё поднимается или убирает
            [void](Write-SupervisorProblem "pending-wake:$dir" 'ps.log.pending_wake_failed' @{ bot = $row.Бот; error = $_.Exception.Message })
            if (-not $tried) { $tried = @{ Failures = 0; RetryAt = $Now }; $memory.Tried[$dir] = $tried }
            Set-ConsoleInputRetry $tried $Now
            continue
        }
        Clear-SupervisorProblem "pending-wake:$dir"
        if (-not $tried) { $tried = @{ Failures = 0; RetryAt = $Now }; $memory.Tried[$dir] = $tried }
        Set-ConsoleInputRetry $tried $Now
        $script:sleepState.LastLaunchAt[$dir] = $Now   # выдержка пробы Telegram: второй раз не поднимет
        Write-SupervisorLog "сон: у агента $($row.Бот) есть принятая работа — поднимаю"
        $raised++
    }
    return ($raised -gt 0)
}

function Update-AgentCodeChangedAt {
    if ((Get-Date) -lt $script:codeCheckNext) { return }
    $script:codeCheckNext = (Get-Date).AddMinutes(1)
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $answer = [string](@(& node (Join-Path $repoRoot 'console-core\agent-code.mjs') changed-at 2>$null) -join '').Trim()
        if ($LASTEXITCODE -eq 0 -and $answer) { $script:codeChangedAt = [DateTimeOffset]::Parse($answer).UtcDateTime }
    }
    catch { }
    finally { $ErrorActionPreference = $savedPreference }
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
        StopAgent = { param($row) Stop-AgentFromRow $row -Drain; Add-ShadowDone 'sleep' ([string]$row.Key) (Get-Date) }
        # $false — замок занят: лаунчер ещё поднимается или убирает, попытку повторит следующая проба.
        StartAgent = {
            param($row)
            try { $null = Start-AgentFromRow $row -Unattended } catch { if (Test-AgentLockedError $_) { return $false }; throw }
            return $true
        }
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
