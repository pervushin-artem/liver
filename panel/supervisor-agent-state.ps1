# Состояние агентов: снимок процессов, поиск сессий Claude, моста Codex и службы секретаря,
# занятость и лимит по транскрипту и статусу роутера, разлогин и изоляция Codex, строка
# неодобренного доступа (Update-AccessGuardLine).
# Модуль супервизора Windows: подключается точкой из panel\launch-all.ps1 и держит только
# функции — состояние ($script:… и настройки) заводит launch-all.ps1 до первого вызова.

function Get-ProcessSnapshot {
    $now = Get-Date
    if ($script:processSnapshot -and ((($now - $script:processSnapshot.CapturedAt).TotalMilliseconds -lt 500) -or
            $now -lt $script:processSnapshotHoldUntil)) {
        return $script:processSnapshot
    }

    $byId = @{}
    # С пределом: зависший WMI (бывает при нехватке памяти) иначе держал бы весь цикл
    # супервизора — и ответы на команды, и пульс.
    $cimErrors = $null
    Get-CimInstance Win32_Process -OperationTimeoutSec 20 -ErrorAction SilentlyContinue -ErrorVariable cimErrors | ForEach-Object {
        $byId[[int]$_.ProcessId] = $_
    }
    # Сбой WMI — не «процессов нет»: пустой снимок показал бы всех агентов закрытыми или
    # упавшими, записал бы ложную историю и поднял бы сторожа секретарей. Остаётся прежний
    # снимок (как «неизвестно» у службы Linux и macOS), причина — в журнал один раз. Прежний
    # хранится отдельно: $script:processSnapshot сбрасывают, чтобы заставить переснять.
    if (@($cimErrors).Count -gt 0 -or $byId.Count -eq 0) {
        $reason = $(if (@($cimErrors).Count -gt 0) { [string]@($cimErrors)[0] } else { Get-PanelText 'ps.log.process_list_empty' })
        [void](Write-SupervisorProblem 'process-list' 'ps.log.process_list_failed' @{ error = $reason })
        if ($script:lastGoodProcesses) { $byId = $script:lastGoodProcesses }
    }
    else {
        Clear-SupervisorProblem 'process-list'
        $script:lastGoodProcesses = $byId
    }
    $script:processSnapshot = [pscustomobject]@{
        CapturedAt = $now
        ById       = $byId
    }
    return $script:processSnapshot
}

# Сессии агента ищем по launcher'у в командной строке окна, а НЕ по bot.pid.
# bot.pid принадлежит Telegram-плагину и переписывается новым запуском: когда для
# одного каталога открыты две сессии, вторая отбирает у первой плагин, и по
# bot.pid видна только одна — вторая остаётся жить невидимой, дерётся за токен и
# пишет в тот же транскрипт. Так и случалось на деле.
function Get-ClaudeLauncher([string]$Name) { return $claudeLauncher }

# Сессия Claude: claude.exe или, в режиме «сессия на чат», роутер чатов — он сам держит сессии чатов
# дочерними процессами (docs/ЧАТЫ.md).
function Test-ClaudeSessionProcess($Process) {
    if ($Process.Name -eq 'claude.exe') { return $true }
    if ($Process.Name -ne 'node.exe') { return $false }
    $launch = Get-LaunchedScript $Process.CommandLine 'node'
    return [bool]($launch -and ('\' + $launch.Script) -like '*\claude-router\router.mjs')
}

# Процесс агента не найден — а замок экземпляра? Held — занят прямо сейчас. Занят дольше предела уборки
# (Get-AgentLockWaitSeconds) — решает держатель:
#   Stuck — лаунчер панели (по его командной строке): агент вышел, а уборка за ним зависла — так бывает,
#     когда сирота держит stderr лаунчера. Агента нет, такой лаунчер снимают (Stop-StuckLaunchers);
#   Manual — кто-то другой или не узнать кто: агент работает, запущенный мимо панели.
# Лаунчер, который ещё поднимает агента ($launchGraceSeconds, агента при нём не видели), — ни то ни другое:
# Rising. Ждать, пока он отпустит замок, незачем.
# HolderId — номер лаунчера, 0 — не узнать. То же у службы Node — console-core\service\lock-watch.mjs;
# зависшей уборки там нет: лаунчер Node и есть процесс агента службы, и ждёт он выхода, а не каналов.
function Get-AgentLockState([string]$Dir) {
    $free = [pscustomobject]@{ Held = $false; Manual = $false; Stuck = $false; Rising = $false; HolderId = 0 }
    $held = $false
    try { $held = [bool]($Dir -and (Test-AgentInstanceLockHeld $Dir)); Clear-SupervisorProblem 'agent-locks' }
    catch { [void](Write-SupervisorProblem 'agent-locks' 'ps.log.agent_locks_failed' @{ error = $_.Exception.Message }) }
    if (-not $held) { $script:lockHeldSince.Remove($Dir); return $free }
    $now = Get-Date
    if (-not $script:lockHeldSince[$Dir]) { $script:lockHeldSince[$Dir] = $now }
    $holder = Get-AgentHolderProcess (Get-ProcessSnapshot).ById $Dir
    $ours = [bool]($holder -and (Test-AgentLauncherProcess $holder))
    $seen = $script:agentSeenAt[$Dir]
    $rising = { param($Since) $Since -and ($now - $Since).TotalSeconds -lt $launchGraceSeconds -and -not ($seen -and $seen -ge $Since) }
    $launching = [bool]((& $rising $script:launchRequestedAt[$Dir]) -or ($ours -and (& $rising (Get-ProcessCreation $holder))))
    $settled = ($now - $script:lockHeldSince[$Dir]).TotalSeconds -ge (Get-AgentLockWaitSeconds) -and -not $launching
    return [pscustomobject]@{ Held = $true; Manual = ($settled -and -not $ours); Stuck = ($settled -and $ours); Rising = $launching; HolderId = $(if ($holder) { [int]$holder.ProcessId } else { 0 }) }
}

function Get-ClaudeAgentInfo([string]$Dir) {
    $snapshot = Get-ProcessSnapshot
    $name = Split-Path $Dir -Leaf
    $legacyLaunchers = Get-ClaudeLegacyLaunchers $repoRoot $Dir

    $found = @(foreach ($process in @($snapshot.ById.Values | Where-Object { $_.Name -in @('claude.exe', 'node.exe') -and (Test-ClaudeSessionProcess $_) } | Sort-Object ProcessId)) {
        $window = Get-ParentProcess $snapshot.ById $process
        if (-not $window -or $window.Name -ne 'powershell.exe' -or -not $window.CommandLine) { continue }
        if (Test-ClaudeLauncherCommandLine $window.CommandLine $name $legacyLaunchers $claudeLauncher) { $process }
    })
    if ($found.Count -eq 0) { $found = @(Get-HeldAgentProcesses $snapshot.ById $Dir | Where-Object { Test-ClaudeSessionProcess $_ }) }
    $sessions = @()
    foreach ($process in $found) {
        $isRouter = $process.Name -eq 'node.exe'
        $window = $snapshot.ById[[int]$process.ParentProcessId]

        # Заголовок вкладки задаёт Windows Terminal (--title --suppressApplicationTitle).
        # Сессия вне терминала показывает своё имя сама — так и появляется «Claude Code».
        # Консоль внутри Liver — тоже «во вкладке»: её держатель (console-host\start.mjs)
        # узнаётся по командной строке, а не по pid из файла (pid переиспользуются).
        $inTab = $false
        $inLiver = $false
        $cursor = $window
        for ($depth = 0; $depth -lt 4 -and $cursor; $depth++) {
            $up = Get-ParentProcess $snapshot.ById $cursor
            if (-not $up) { break }
            if ($up.Name -eq 'WindowsTerminal.exe') { $inTab = $true; break }
            if (Test-ConsoleHolderCommandLine ([string]$up.CommandLine)) { $inTab = $true; $inLiver = $true; break }
            $cursor = $up
        }
        $sessions += [pscustomobject]@{ Process = $process; InTab = $inTab; InLiver = $inLiver; Router = $isRouter }
    }

    $primary = $null
    $channelAlive = $false
    $routerStatus = $null
    $routerSession = @($sessions | Where-Object { $_.Router }) | Select-Object -First 1
    if ($routerSession) {
        # Канал держит роутер; живым он считается, только если сам пишет свой статус.
        $primary = $routerSession
        $routerStatus = Read-ChatRouterStatus $Dir ([int]$routerSession.Process.ProcessId) (Get-EngineInfo 'claude')
        $channelAlive = [bool]$routerStatus
    }
    elseif ($sessions.Count -gt 0) {
        # Канал держит та сессия, чей потомок записан в bot.pid.
        $plugin = Get-PidFileProcess $snapshot.ById (Join-Path $Dir 'bot.pid') @('bun.exe')
        $owner = $(if ($plugin) { Get-AncestorProcess $snapshot.ById $plugin 'claude.exe' })
        $primary = $sessions | Where-Object { [int]$_.Process.ProcessId -eq [int]$owner.ProcessId } | Select-Object -First 1
        if ($primary) { $channelAlive = $true } else { $primary = $sessions[0] }
    }

    return [pscustomobject]@{
        Sessions     = $sessions
        Primary      = $primary
        Duplicates   = [Math]::Max(0, $sessions.Count - 1)
        ChannelAlive = $channelAlive
        InTab        = $(if ($primary) { [bool]$primary.InTab } else { $true })
        RouterStatus = $routerStatus
    }
}

# Статус роутера чатов (claude-router/router.mjs пишет router\status.json при изменении и не
# реже раза в 10 с). Принимается, только если его записал ЭТОТ процесс и недавно — не старше
# router.freshSeconds из console-core\supervisor-policy.json, как у службы Linux и macOS: статус
# мёртвого или зависшего роутера выдавал бы чаты за живые, а роутер без свежего статуса — «запускается».
function Read-ChatRouterStatus([string]$Dir, [int]$ProcessId, $Engine = $null) {
    $path = Get-EngineRouterStatusPath $Dir $Engine
    if (-not [IO.File]::Exists($path)) { return $null }
    try { $status = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) | ConvertFrom-Json } catch { return $null }
    if ([int]$status.pid -ne $ProcessId) { return $null }
    $updated = [datetime]::MinValue
    if (-not [datetime]::TryParse([string]$status.updatedAt, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind, [ref]$updated)) { return $null }
    if (((Get-Date).ToUniversalTime() - $updated.ToUniversalTime()).TotalSeconds -ge [int](Get-SupervisorPolicy).router.freshSeconds) { return $null }
    return $status
}

function Get-ChatRouterLastActivity($RouterStatus) {
    $newest = $null
    foreach ($chat in @($RouterStatus.chats)) {
        $t = [datetime]::MinValue
        if ([datetime]::TryParse([string]$chat.lastActivity, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind, [ref]$t)) {
            # Сравнивать в одной зоне: DateTime сравнивает тики, не глядя на Kind.
            $local = $t.ToLocalTime()
            if (-not $newest -or $local -gt $newest) { $newest = $local }
        }
    }
    return $newest
}

# Совместимость с циклом ожидания запуска: нужен только факт «сессия поднялась».
function Get-ClaudeBotProcess([string]$Dir) {
    $info = Get-ClaudeAgentInfo $Dir
    if (-not $info.Primary) { return $null }
    return [pscustomobject]@{ Id = [int]$info.Primary.Process.ProcessId }
}

function Get-AgentTranscriptPath([string]$Dir) {
    $sessionFile = Join-Path $Dir 'session.id'
    if (-not (Test-Path -LiteralPath $sessionFile)) { return $null }
    $sessionId = (Get-Content -LiteralPath $sessionFile -Raw).Trim()
    if ($sessionId -notmatch '^[0-9a-fA-F-]{36}$') { return $null }

    $cached = $script:transcriptCache[$Dir]
    if ($cached -and $cached.SessionId -eq $sessionId -and (Test-Path -LiteralPath $cached.Path)) {
        return $cached.Path
    }
    $found = Get-ChildItem -LiteralPath (Join-Path $env:USERPROFILE '.claude\projects') -Recurse -File -Filter "$sessionId.jsonl" -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $found) { return $null }
    $script:transcriptCache[$Dir] = [pscustomobject]@{ SessionId = $sessionId; Path = $found.FullName }
    return $found.FullName
}

# Чем занят агент, чей процесс запущен в $StartedAt ($null — неизвестно): запомненное — по записям
# транскрипта, а процесс у той же сессии бывает уже новый.
function Get-ClaudeAgentActivity([string]$Dir, $StartedAt = $null) {
    return (Get-ActivitySince (Get-ClaudeSessionActivity $Dir) $StartedAt)
}

function Get-ClaudeSessionActivity([string]$Dir) {
    $transcript = Get-AgentTranscriptPath $Dir
    if (-not $transcript) { return [pscustomobject]@{ Busy = $false; Stall = $null } }
    $item = Get-Item -LiteralPath $transcript -ErrorAction SilentlyContinue
    if (-not $item) { return [pscustomobject]@{ Busy = $false; Stall = $null } }

    $key = '{0}|{1}' -f $item.Length, $item.LastWriteTimeUtc.Ticks
    $cached = $script:activityCache[$Dir]
    if ($cached -and $cached.Transcript -ne $transcript) { $cached = $null }   # сессия другая
    if ($cached -and $cached.Key -eq $key -and (-not $cached.LimitRetryAt -or (Get-Date) -lt $cached.LimitRetryAt)) { return $cached.Activity }

    try { $activity = Get-TranscriptActivity $transcript }
    catch {
        # Файл занят другой программой: прежний ответ, а без него — «работает» (по «простаивает»
        # агента усыпили бы посреди хода). Не запоминается: следующий проход прочтёт снова.
        if ($cached) { return $cached.Activity }
        return [pscustomobject]@{ Busy = $true; Stall = $null; StallKind = $null; At = $null }
    }
    # Обрыв ошибкой API может быть исчерпанным лимитом подписки. Это и его срок разбирает
    # node (console-core/transcript-activity.mjs limit) — один разбор на обе панели. Вызов
    # редкий: раз на обрыв. Не ответил — обрыв остаётся обычным, а вопрос повторяется через полминуты:
    # «не узнал» — не «не лимит», но и node на каждом проходе не запускается.
    $retryAt = $null
    if ($activity.Stall -and [string]$activity.StallKind -eq 'transient') {
        if ($cached -and -not $cached.LimitRetryAt -and [string]$cached.Activity.Stall -eq [string]$activity.Stall -and [string]$activity.Stall -ne 'unknown') { $activity = $cached.Activity }
        else {
            $answer = Get-ClaudeTranscriptLimit $transcript
            if (-not $answer.Known) { $retryAt = (Get-Date).AddSeconds(30) }
            elseif ($answer.Limit) { $activity = [pscustomobject]@{ Busy = $false; Stall = $activity.Stall; StallKind = 'limit'; Limit = $answer.Limit } }
        }
    }
    $script:activityCache[$Dir] = [pscustomobject]@{ Key = $key; Transcript = $transcript; Activity = $activity; LimitRetryAt = $retryAt }
    return $activity
}

# Лимит подписки Claude по транскрипту: Known — ответил ли node, Limit — {at, until} или $null (не лимит).
function Get-ClaudeTranscriptLimit([string]$Transcript) {
    $unknown = [pscustomobject]@{ Known = $false; Limit = $null }
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $answer = [string](@(& node (Join-Path $repoRoot 'console-core\transcript-activity.mjs') limit $Transcript 2>$null) -join '').Trim()
        if ($LASTEXITCODE -ne 0 -or -not $answer) { return $unknown }
        if ($answer -eq 'null') { return [pscustomobject]@{ Known = $true; Limit = $null } }
        return [pscustomobject]@{ Known = $true; Limit = ($answer | ConvertFrom-Json) }
    }
    catch { return $unknown }
    finally { $ErrorActionPreference = $savedPreference }
}

# Действует ли лимит подписки {at, until}: до срока; срок неизвестен — usageLimit.unknownHours
# после отказа (console-core\supervisor-policy.json; его же берёт UNKNOWN_LIMIT_MS в
# console-core/usage-limit.mjs). Срок прошёл — это уже обычный обрыв.
function Test-UsageLimitActive($Limit, [datetime]$Now = (Get-Date)) {
    if (-not $Limit) { return $false }
    $until = ConvertTo-UtcStamp $Limit.until
    if ($until) { return ($until -gt $Now.ToUniversalTime()) }
    $at = ConvertTo-UtcStamp $Limit.at
    if ($at) { return (($Now.ToUniversalTime() - $at).TotalHours -lt [double](Get-SupervisorPolicy).usageLimit.unknownHours) }
    return $false
}

# Метка ISO из JSON как UTC или $null. PowerShell 7 сам превращает такие строки в даты —
# тогда берётся дата, а не её строка в местном виде.
function ConvertTo-UtcStamp($Value) {
    if (-not $Value) { return $null }
    if ($Value -is [datetime]) { return $Value.ToUniversalTime() }
    $styles = [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal
    $parsed = [datetime]::MinValue
    if ([datetime]::TryParse([string]$Value, [Globalization.CultureInfo]::InvariantCulture, $styles, [ref]$parsed)) { return $parsed }
    return $null
}

# Срок лимита для снимка: ISO или $null (неизвестен).
function Get-UsageLimitUntil($Limit) {
    if (-not $Limit) { return $null }
    $until = ConvertTo-UtcStamp $Limit.until
    if (-not $until) { return $null }
    return $until.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
}

function Get-CodexAgentState([string]$AgentDir) {
    $stateFile = Join-Path $AgentDir 'state\state.json'
    if (-not (Test-Path -LiteralPath $stateFile)) { return $null }
    try { return (Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json) }
    catch { return $null }
}

function Test-CodexAgentBusy([string]$AgentDir) {
    $state = Get-CodexAgentState $AgentDir
    if (-not $state) { return $false }
    # Как activityOf в console-core\service\fleet.mjs: занят и тот, чей ход ещё начинается
    # (startingInput) или ждёт в очереди (queuedInputs) — иначе это время считалось бы простоем
    # и шло в счёт засыпания.
    if ($null -ne $state.activeTurnId -and [string]$state.activeTurnId -ne '') { return $true }
    if ($state.startingInput) { return $true }
    return (@($state.queuedInputs | Where-Object { $null -ne $_ }).Count -gt 0)
}

# Разлогин Codex: мост живой и «простаивает», но выполнить не может ничего — до входа
# оператора каждая задача упрётся в отозванный токен. Признак ставит сам мост
# (state.authFailure, см. codex-bridge/bridge.mjs); панель обязана показать это так же
# громко, как у Claude, иначе оператор узнаёт о разлогине, только написав боту —
# ровно как 12.08.2026.
# Мост сам проверяет изоляцию исполнением при старте и, не подтвердив, не
# стартует (codex-bridge/bridge.mjs, checkIsolationOrStop); итог — state.isolation.
function Test-CodexIsolationFailed([string]$AgentDir) {
    $state = Get-CodexAgentState $AgentDir
    if (-not $state -or -not $state.isolation) { return $false }
    return ($state.isolation.ok -eq $false)
}

function Test-CodexAuthFailure([string]$AgentDir) {
    $state = Get-CodexAgentState $AgentDir
    if (-not $state) { return $false }
    return [bool]$state.authFailure
}

# Состояние агента Codex в «сессии на чат» по статусу чатов моста (state\router\status.json):
# худшее из состояний чатов, как у роутера Claude. Лимит подписки общий для всех чатов
# (state.usageLimit): чат, ещё не упиравшийся в него, его не показывает, а агент всё равно
# «ЛИМИТ» — как у службы (console-core/service/fleet.mjs, activityOf). → { State, Limit }.
function Get-CodexChatsState($Router, [string]$AgentDir) {
    $chatStates = @($Router.chats | ForEach-Object { [string]$_.state })
    $state = 'idle'
    $limit = $null
    # Порядок — как chatsActivity в console-core\service\fleet.mjs.
    foreach ($worst in @('isolation-blocked', 'loop-paused', 'permission-wait', 'limit', 'working', 'queued')) { if ($chatStates -contains $worst) { $state = $worst; break } }
    if ($state -eq 'limit') {
        $untils = @($Router.chats | Where-Object { [string]$_.state -eq 'limit' -and $_.limitUntil } | ForEach-Object { [string]$_.limitUntil } | Sort-Object)
        $limit = [pscustomobject]@{ at = $null; until = $(if ($untils.Count) { $untils[-1] } else { $null }) }
    }
    elseif ($state -in @('working', 'queued', 'idle')) {
        $limit = Get-CodexUsageLimit $AgentDir
        if ($limit) { $state = 'limit' }
    }
    return [pscustomobject]@{ State = $state; Limit = $limit }
}

# Строка панели, которую задевает неодобренный список доступа (guard-cli status --json): «вид:id».
# Профили чатов (claude-chats) — того же агента, что его общий список: вид строки — rowKind
# (claude у агента Claude, codex-registry у агента под мостом Codex); прежний guard-cli без
# rowKind — claude, как было.
function Get-AccessGuardRowKey($Agent) {
    $kind = $(if ($Agent.rowKind) { [string]$Agent.rowKind } elseif ([string]$Agent.kind -eq 'claude-chats') { 'claude' } else { [string]$Agent.kind })
    return ('{0}:{1}' -f $kind, $Agent.id)
}

# Лимит подписки ChatGPT: мост отметил отказ хода «usage limit» (state.usageLimit, см.
# codex-bridge/bridge.mjs) и срок ещё не прошёл. Возвращает {at, until} или $null.
function Get-CodexUsageLimit([string]$AgentDir) {
    $state = Get-CodexAgentState $AgentDir
    if (-not $state -or -not $state.usageLimit) { return $null }
    if (-not (Test-UsageLimitActive $state.usageLimit)) { return $null }
    return $state.usageLimit
}

# У службы нет вкладки с узнаваемым заголовком, поэтому живость определяется по
# номеру процесса, который она сама записывает при старте.
#
# Совпадения номера НЕДОСТАТОЧНО. Служба может умереть, не убрав за собой файл
# (снятие, обрыв, сон машины), а Windows переиспользует номера процессов. Тогда
# панель показала бы «на связи» на постороннем процессе. Найдено 03.09.2026.
# Но и одного «номер = node.exe» мало: лаунчеры до 31.10.2026 писали в bridge.pid
# СВОЙ номер (powershell), и живую службу панель считала закрытой — так поднялся
# второй секретарь. Поэтому ищем саму службу: node.exe bridge.mjs <этот каталог>
# (panel\agent-instance.ps1, Find-SecretaryBridgeProcess).
function Get-SecretaryProcess([string]$AgentDir) {
    return (Find-SecretaryBridgeProcess (Get-ProcessSnapshot).ById $AgentDir)
}

function Get-CodexBotProcess([string]$AgentDir) {
    return (Find-CodexBridgeProcess (Get-ProcessSnapshot).ById $AgentDir)
}

function Update-AccessGuardLine([switch]$Force) {
    if (-not $Force -and (Get-Date) -lt $script:accessGuardNext) { return }
    $script:accessGuardNext = (Get-Date).AddMinutes(2)
    $cli = Join-Path $repoRoot 'console-core\guard-cli.mjs'
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { $status = (@(& node $cli status --json 2>$null) -join "`n") | ConvertFrom-Json }
    catch { $status = $null }
    finally { $ErrorActionPreference = $savedPreference }
    if (-not $status) { $script:accessGuardLine = Get-PanelText 'ps.access.check_failed'; $script:accessGuardAlarm = $true; return }
    $blocked = @{}
    # Профили чатов (claude-chats) — строка своего агента (Get-AccessGuardRowKey): неодобренные не дают поднять её.
    foreach ($agent in @($status.agents | Where-Object { $_.state -in @('unapproved', 'tampered', 'error') })) { $blocked[(Get-AccessGuardRowKey $agent)] = [string]$agent.state }
    $script:accessBlocked = $blocked
    if (-not $status.enrolled -and @($status.agents | Where-Object { $_.state -eq 'tampered' }).Count -eq 0) {
        $script:accessGuardLine = (Get-PanelText 'ps.access.no_2fa')
        $script:accessGuardAlarm = $false
        return
    }
    # Отложенное (лаунчер уже откатил файл) — тоже: решение за владельцем.
    $bad = @($status.agents | Where-Object { $_.state -in @('drift', 'unapproved', 'tampered', 'error') -or $_.pending })
    if ($bad.Count -eq 0) { $script:accessGuardLine = ''; $script:accessGuardAlarm = $false; return }
    $script:accessGuardLine = Get-PanelText 'ps.access.changed' @{ agents = (($bad | ForEach-Object { '{0}:{1}' -f $_.kind, $_.id }) -join ', ') }
    $script:accessGuardAlarm = $true
}
