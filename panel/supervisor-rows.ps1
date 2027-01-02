# Строки статуса: Get-AgentStatusRows (строка на агента для экрана и веб-панели), подпись
# состояния для цикла, подписки на выход процессов и на PID-файлы.
# Модуль супервизора Windows: подключается точкой из panel\launch-all.ps1 и держит только
# функции — состояние ($script:… и настройки) заводит launch-all.ps1 до первого вызова.

# Строка агента, чей каталог не определить (негодный проект в реестре): путей нет, процесса
# нет, состояние «закрыт» (как у службы Linux и macOS); Problem — причина, ею отвечают команды.
# Сон, расписание и таймеры такую строку не видят (Get-ActiveRows). Такая же — у агента, чью строку
# не собрать, когда прошлой нет (Get-GuardedStatusRow).
function New-BrokenAgentRow([int]$Index, [string]$Engine, [string]$Name, [string]$Role, [bool]$Enabled, [string]$Project, [string]$Problem) {
    return [pscustomobject]@{
        Индекс = $Index; Kind = $Engine; Key = ('{0}:{1}' -f $Engine, $Name); StateCode = 'closed'; LastActivity = $null; Chats = $null
        Провайдер = $(if ($Engine -eq 'secretary') { 'Секретарь' } else { [string](Get-EngineInfo $Engine).label }); Бот = $Name; Роль = $Role; Модель = ''; Статус = (Get-AgentStateLabel 'closed')
        PID = '-'; Действие = ''; Dir = $null; Title = $Name; Launcher = $null; Arguments = @(); Disabled = (-not $Enabled); Project = $Project
        ProcessId = 0; ProcessIds = @(); ПамятьМб = 0; ModelId = ''; ВнеВкладки = $false; ApiStall = $null; LimitUntil = $null; ChannelUp = $false; Problem = $Problem
    }
}

# Ячейка «Модель»: у движка со шкалой рассуждения (engines.json, efforts) — и ступень агента,
# у любого такого движка, а не по его имени.
function Format-AgentModelCell([string]$Engine, [string]$ModelLabel, [string]$Effort) {
    $efforts = @(if (Test-EngineKnown $Engine) { @((Get-EngineInfo $Engine).efforts) })
    if (-not $Effort -or $efforts -notcontains $Effort) { return $ModelLabel }
    return ('{0} · {1}' -f $ModelLabel, $Effort)
}

# Что с агентом сейчас — одна форма для своей лестницы (Get-…OwnLook) и для ответа решателя
# (supervisor-node-rows.ps1). Process — главный процесс из снимка или $null, Args — числа подписи состояния.
function New-AgentLook([hashtable]$Seen) {
    $look = [ordered]@{
        State = 'closed'; Args = @(); Process = $null; ProcessIds = @(); Channel = $false; InTab = $true; Router = $false; Chats = $null
        LastActivity = $null; Helpers = $false; Stall = $null; StallKind = $null; LimitUntil = $null; FromNode = $false
    }
    foreach ($name in $Seen.Keys) { $look[$name] = $Seen[$name] }
    if ($look.State -ne 'limit') { $look.LimitUntil = $null }
    return [pscustomobject]$look
}

# Агент Claude по своей лестнице.
function Get-ClaudeOwnLook($Bot) {
    $dir = $bot.StateDir
    $info = Get-ClaudeAgentInfo $dir
    $process = $(if ($info.Primary) { $info.Primary.Process } else { $null })

    # Порядок важен: сначала аномалии, которые оператор должен увидеть и
    # устранить, и только потом обычная пара «работает / простаивает».
    # Состояние — КОД из console-core/agent-states.json; подпись берётся
    # оттуда же (Get-AgentStateLabel), её же показывает веб-панель.
    $state = 'closed'
    $stateArgs = @()
    $apiStall = $null
    $stallKind = $null
    $limit = $null
    $helpers = $false
    if ($process) { $script:launchRequestedAt.Remove($dir) } else { $script:channelLostAt.Remove($dir) }
    if ($info.Duplicates -gt 0) { $state = 'duplicate'; $stateArgs = @($info.Duplicates + 1) }
    # Выключенный в реестре — не «спит»: сам он не поднимется ни на сообщение,
    # ни к сроку задания, и путать эти состояния нельзя.
    elseif (-not $process -and -not $bot.Enabled) { $state = 'disabled' }
    elseif (-not $process -and $script:accessBlocked[('claude:{0}' -f $bot.Dir)]) { $state = 'access-blocked' }
    elseif (-not $process) { $state = (Get-SleepStatusCode $dir) }
    # Канал пропал на миг (плагин переподключается, сессия только встала) — не тревога.
    elseif (Test-ChannelLossConfirmed $script:channelLostAt $dir ([bool]$info.ChannelAlive) (Get-Date)) { $state = $(if (Test-ClaudeTrustPromptLikely $bot.Dir) { 'trust-prompt' } else { 'no-channel' }) }
    elseif ($info.RouterStatus) {
        # Режим «сессия на чат»: состояние агента — худшее из состояний его чатов.
        $chatStates = @($info.RouterStatus.chats | ForEach-Object { [string]$_.state })
        if ($chatStates -contains 'isolation-blocked') { $state = 'isolation-blocked' }
        elseif ($chatStates -contains 'loop-paused') { $state = 'loop-paused' }
        elseif ($chatStates -contains 'permission-wait') { $state = 'permission-wait' }
        # Лимит подписки общий для всех чатов агента: упёрся один — упрётся любой.
        elseif ($chatStates -contains 'limit') {
            $state = 'limit'
            $untils = @($info.RouterStatus.chats | Where-Object { [string]$_.state -eq 'limit' -and $_.limitUntil } | ForEach-Object { [string]$_.limitUntil } | Sort-Object)
            $limit = [pscustomobject]@{ at = $null; until = $(if ($untils.Count) { $untils[-1] } else { $null }) }
        }
        elseif ($chatStates -contains 'working') { $state = 'working' }
        elseif ($chatStates -contains 'queued') { $state = 'queued' }
        else { $state = 'idle' }
    }
    # Роутер без свежего status.json (поднялся или завис) — не «простаивает»: как activityOf службы Linux и macOS.
    elseif ($info.Primary.Router) { $state = 'starting' }
    else {
        $activity = Get-ClaudeAgentActivity $dir (Get-ProcessCreation $process)
        $apiStall = $activity.Stall
        $stallKind = $activity.StallKind
        $helpers = [bool]$activity.Helpers
        if ($activity.Busy) { $state = 'working' }
        elseif ($apiStall -and $stallKind -eq 'limit' -and (Test-UsageLimitActive $activity.Limit)) {
            # Лимит подписки: до срока будить бесполезно. Срок прошёл — ветка ниже, обычный
            # обрыв: будильник поднимет агента, и он продолжит прерванное.
            $state = 'limit'
            $limit = $activity.Limit
        }
        elseif ($apiStall -and $stallKind -eq 'auth' -and -not (Test-LoginRenewedAfter ([string]$apiStall) (Get-ClaudeLoginAt))) {
            # Разлогин: пока вход не восстановлен, пробуждение не поможет — сессия упрётся
            # в ту же стену. Оператор входит сам; после входа это обычный обрыв, его будят.
            $state = 'need-login'
        }
        elseif ($apiStall) {
            # Стоит по своей воле или его обронило ошибкой API — разные вещи.
            $state = 'api-stall'
            $attempts = Get-WakeAttempts $dir
            if ($attempts -gt 0) { $stateArgs = @($attempts, $wakeMaxAttempts) }
        }
        else { $state = 'idle' }
    }
    return New-AgentLook @{
        State = $state; Args = $stateArgs; Process = $process; ProcessIds = @($info.Sessions | ForEach-Object { [int]$_.Process.ProcessId })
        Channel = [bool]$info.ChannelAlive; InTab = [bool]$info.InTab; Router = [bool]($info.Primary -and $info.Primary.Router)
        Chats = $(if ($info.RouterStatus) { @($info.RouterStatus.chats) } else { $null })
        LastActivity = $(if ($info.RouterStatus) { Get-ChatRouterLastActivity $info.RouterStatus } else { Get-ClaudeLastActivity $dir $claudeProjectsRoot })
        Helpers = $helpers; Stall = $apiStall; StallKind = $stallKind; LimitUntil = (Get-UsageLimitUntil $limit)
    }
}

# Строка агента Claude.
function Get-ClaudeStatusRow($Bot, [int]$AgentIndex, $MemorySnapshot, $ChildIndex) {
    $dir = $bot.StateDir
    $look = Get-NodeLook ('claude:{0}' -f $bot.Dir) 'claude' $dir
    if (-not $look) { $look = Get-ClaudeOwnLook $Bot }
    $process = $look.Process
    $state = $look.State
    $modelId = Get-ClaudeConfiguredModel $dir $bot.DefaultModel
    $modelLabel = Get-ClaudeModelLabel $modelId
    $status = Get-AgentStateLabel $state $look.Args

    return [pscustomobject]@{
        Индекс     = $agentIndex
        FromNode   = $look.FromNode
        Kind       = 'claude'
        Key        = ('claude:{0}' -f $bot.Dir)
        StateCode  = $state
        # Слышит ли агент Telegram прямо сейчас — без выдержки, с которой канал входит в состояние.
        ChannelUp  = $look.Channel
        Helpers    = $look.Helpers   # своего хода нет, работают помощники (Test-RowTakesInput)
        LastActivity = $look.LastActivity
        Chats        = $look.Chats
        ChatRouter   = $look.Router
        Провайдер  = 'Claude'
        Бот        = $bot.Dir
        Роль       = $bot.Role
        Модель     = (Format-AgentModelCell $bot.Engine $modelLabel ([string]$bot.Effort))
        Статус     = $status
        PID        = $(if ($process) { [string]$process.ProcessId } else { '-' })
        Действие   = (Get-RowActionText ([bool]$process) ([bool]$bot.Enabled))
        Dir        = $dir
        Title      = (Get-ClaudeTabTitle $bot $dir)
        Launcher   = (Get-ClaudeLauncher $bot.Dir)
        Arguments  = @('-AgentId', [string]$bot.Dir)
        Disabled   = (-not $bot.Enabled)
        Project    = $bot.Project
        ProcessId  = $(if ($process) { [int]$process.ProcessId } else { 0 })
        ProcessIds = @($look.ProcessIds)
        ПамятьМб   = (Get-AgentTreeMemoryMb $memorySnapshot.ById $childIndex ($rootIds = Get-AgentRootProcessIds $memorySnapshot.ById @($look.ProcessIds) (Get-ClaudeLauncher $bot.Dir) $consoleHostStart)); RootIds = @($rootIds)
        ModelId    = $modelId
        ВнеВкладки = ($process -and -not $look.InTab)
        ApiStall   = $look.Stall
        StallKind  = $look.StallKind
        LimitActive = ($state -eq 'limit')
        LimitUntil = $look.LimitUntil
    }
}

# Агент на мосте Codex по своей лестнице.
function Get-CodexOwnLook($Bot, [string]$BotEngine) {
    $process = Get-CodexBotProcess $bot.Dir
    $hasToken = Test-Path -LiteralPath (Join-Path $bot.Dir 'token.dpapi')

    # У моста Codex есть точный признак занятости: activeTurnId в state.json
    # заполнен ровно пока идёт turn. Гадать по CPU здесь не нужно.
    $state = 'closed'
    # «Сессия на чат» у моста Codex: чаты и их состояния — в state\router\status.json моста,
    # формат роутера чатов Claude; принимается, только если его записал этот мост и недавно.
    $codexRouter = $(if ($process) { Read-ChatRouterStatus $bot.Dir ([int]$process.ProcessId) (Get-EngineInfo $botEngine) } else { $null })
    $codexLimit = $null
    if ($process) { $script:launchRequestedAt.Remove($bot.Dir) }
    if (-not $process -and -not $bot.Enabled) { $state = 'disabled' }
    elseif (-not $process -and $script:accessBlocked[$bot.GuardKey]) { $state = 'access-blocked' }
    elseif (-not $process -and ($bot.IsolationProblem -or (Test-CodexIsolationFailed $bot.Dir))) { $state = 'isolation-blocked' }
    elseif (-not $process) { $state = $(if ($hasToken) { Get-SleepStatusCode $bot.Dir } else { 'need-token' }) }
    elseif (Test-CodexAuthFailure $bot.Dir) { $state = 'need-login' }
    elseif ($codexRouter) {
        $chatsState = Get-CodexChatsState $codexRouter $bot.Dir
        $state = $chatsState.State
        $codexLimit = $chatsState.Limit
    }
    elseif (Test-CodexAgentBusy $bot.Dir) { $state = 'working' }
    elseif ($codexLimit = Get-CodexUsageLimit $bot.Dir) { $state = 'limit' }
    # Ход закончен, а помощники работают (codex-bridge/helper-threads.mjs). Лимит важнее: новый ход не пойдёт.
    elseif ((Get-CodexAgentState $bot.Dir).helpersActive) { $state = 'working' }
    else { $state = 'idle' }
    return New-AgentLook @{
        State = $state; Process = $process; ProcessIds = @(if ($process) { [int]$process.ProcessId })
        Channel = [bool]$process   # канал держит сам мост
        Chats = $(if ($codexRouter) { @($codexRouter.chats) } else { $null })
        LastActivity = $(if ($codexRouter) { Get-ChatRouterLastActivity $codexRouter } else { Get-NewestFileTime @((Join-Path $bot.Dir 'state\state.json')) })
        LimitUntil = (Get-UsageLimitUntil $codexLimit)
    }
}

# Строка агента на мосте Codex.
function Get-CodexStatusRow($Bot, [int]$AgentIndex, $MemorySnapshot, $ChildIndex) {
    # Бот старой схемы (без реестра) — Codex.
    $botEngine = [string]$bot.Engine
    if (-not $botEngine) { $botEngine = 'codex' }
    $key = '{0}:{1}' -f $botEngine, (Split-Path $bot.Dir -Leaf)
    $look = Get-NodeLook $key $botEngine $bot.Dir
    if (-not $look) { $look = Get-CodexOwnLook $Bot $botEngine }
    $process = $look.Process
    $state = $look.State
    $status = Get-AgentStateLabel $state $look.Args

    return [pscustomobject]@{
        Индекс     = $agentIndex
        FromNode   = $look.FromNode
        # Движок строки: codex или local (агент на локальной модели — тот же мост Codex).
        Kind       = $botEngine
        Key        = $key
        StateCode  = $state
        ChannelUp  = $look.Channel
        LastActivity = $look.LastActivity
        Chats        = $look.Chats
        Провайдер  = [string](Get-EngineInfo $botEngine).label
        Бот        = $bot.Name
        Роль       = $bot.Role
        Модель     = $(if (-not $bot.Effort) { [string]$bot.ModelLabel } else { Format-AgentModelCell $botEngine $(if ($bot.ModelLabel) { [string]$bot.ModelLabel } else { 'GPT' }) ([string]$bot.Effort) })
        Статус     = $status
        PID        = $(if ($process) { [string]$process.ProcessId } else { '-' })
        Действие   = (Get-RowActionText ([bool]$process) ([bool]$bot.Enabled))
        Dir        = $bot.Dir
        Title      = $bot.Title
        Launcher   = $bot.Launcher
        Arguments  = @($bot.Arguments)
        Disabled   = (-not $bot.Enabled)
        Project    = $bot.Project
        IsolationProblem = [string]$bot.IsolationProblem
        ProcessId  = $(if ($process) { [int]$process.ProcessId } else { 0 })
        ProcessIds = @($look.ProcessIds)
        ПамятьМб   = (Get-AgentTreeMemoryMb $memorySnapshot.ById $childIndex ($rootIds = Get-AgentRootProcessIds $memorySnapshot.ById @($look.ProcessIds) $bot.Launcher $consoleHostStart)); RootIds = @($rootIds)
        ModelId    = ''
        ВнеВкладки = $false
        ApiStall   = $null
        LimitUntil = $look.LimitUntil
    }
}

# Секретарь по своей лестнице; $NoToken — в его secretary.json нет токена.
function Get-SecretaryOwnLook($Bot, [bool]$NoToken, [bool]$OperatorStopped) {
    $process = Get-SecretaryProcess $bot.Dir
    # Все копии службы на этот каталог: две — дубль, а «Остановить» снимает обе.
    $copies = @(Find-SecretaryBridgeProcesses (Get-ProcessSnapshot).ById $bot.Dir)
    if ($process -and $copies.ProcessId -notcontains $process.ProcessId) { $copies = @($process) + $copies }
    # У службы нет «работает / простаивает»: она либо слышит сообщения, либо
    # нет. Статус «на связи» намеренно не входит в список усыпляемых —
    # уснувший секретарь не услышит собеседника, а стоит он мало.
    if ($process) { $script:launchRequestedAt.Remove($bot.Dir) }
    # В резерве (operator-stop.json) остаётся и без токена: запускать его никто не собирается — как rowState в
    # ядре. Неживой секретарь без этой отметки — упал: он не спит
    # никогда. Такого поднимает сторож (Invoke-SecretaryWatch), а сдавшийся (дальше он пробует редко)
    # даёт «ПАДАЕТ». «Закрыт» у секретаря не бывает: упавший не должен выглядеть штатным.
    $state = $(if ($copies.Count -gt 1) { 'duplicate' }
        elseif ($process) { 'online' }
        elseif ($script:accessBlocked[('secretary:{0}' -f (Split-Path $bot.Dir -Leaf))]) { 'access-blocked' }
        elseif ($operatorStopped) { 'reserve' }
        elseif ($noToken) { 'need-token' }   # служба без токена не встанет: поднимать нечего
        elseif (Test-AgentRising $bot.Dir) { 'starting' }
        elseif (Test-RaiseGaveUp $script:secretaryWatch $bot.Dir) { 'crash-loop' }
        else { 'crashed' })
    return New-AgentLook @{
        State = $state; Args = @(if ($state -eq 'duplicate') { $copies.Count }); Process = $process; Channel = [bool]$process
        ProcessIds = @($copies | ForEach-Object { [int]$_.ProcessId }); LastActivity = (Get-SecretaryLastActivity $bot.Dir)
    }
}

# Строка секретаря.
function Get-SecretaryStatusRow($Bot, [int]$AgentIndex) {
    $key = 'secretary:{0}' -f (Split-Path $bot.Dir -Leaf)
    $operatorStopped = Test-AgentOperatorStop $bot.Dir
    $settings = $null
    $settingsPath = Join-Path $bot.Dir 'secretary.json'
    try { $settings = Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json }
    catch { $settings = $null }   # занят или пишется прямо сейчас — это не «токена нет», как hasToken в ядре
    $noToken = $(if ($settings) { -not ([string]$settings.token).Trim() } else { -not (Test-Path -LiteralPath $settingsPath) })
    $look = Get-NodeLook $key 'secretary' $bot.Dir
    if (-not $look) { $look = Get-SecretaryOwnLook $Bot $noToken $operatorStopped }
    $process = $look.Process
    $state = $look.State
    $status = Get-AgentStateLabel $state $look.Args
    $draft = -not ($settings -and $settings.draftMode -eq $false)
    $secretaryProject = ''
    if ($settings) {
        try { $secretaryProject = Get-OutsideAgentProject $script:agentConfig $settings 'knowledgeDir' }
        catch { $secretaryProject = '' }   # негодный путь в настройках: секретарь — в «Без проекта»
    }

    return [pscustomobject]@{
        Индекс     = $agentIndex
        FromNode   = $look.FromNode
        Kind       = 'secretary'
        Key        = $key
        Project    = $secretaryProject
        StateCode  = $state
        ChannelUp  = $look.Channel
        LastActivity = $look.LastActivity
        Провайдер  = 'Секретарь'
        Бот        = $bot.Name
        Роль       = $(if ($bot.Role) { $bot.Role } else { Get-PanelText 'ps.secretary.role' })
        # Режим виден в таблице: спутать «показывает черновики» с «отвечает
        # сам от вашего имени» — самая дорогая ошибка чтения этой строки.
        Модель     = $(if ($draft) { Get-PanelText 'ps.secretary.mode.drafts' } else { Get-PanelText 'ps.secretary.mode.auto' })
        Статус     = $status
        PID        = $(if ($process) { [string]$process.ProcessId } else { '-' })
        Действие   = (Get-RowActionText ([bool]$process) $true)
        Dir        = $bot.Dir
        Title      = $bot.Title
        Launcher   = $secretaryLauncher
        Arguments  = @('-AgentDir', [string]$bot.Dir)
        OperatorStopped = $operatorStopped
        ProcessId  = $(if ($process) { [int]$process.ProcessId } else { 0 })
        ProcessIds = @($look.ProcessIds)
        ModelId    = ''
        ВнеВкладки = $false
        ApiStall   = $null
    }
}

# Одна строка: готовый ответ $Make с признаком замка и временем запуска процесса. Сбой её сборки (папка агента
# закрыта, файл занят) — дело одного агента: остальные строки, а с ними и супервизор, его не замечают. Остаётся
# строка прошлого прохода с пометкой Stale — по ней работают действия, но не сон (Update-AgentSleep). Её нет или
# её процесс уже другой — строка без процесса с причиной (Problem). В журнал — один раз, пока не починится.
function Get-GuardedStatusRow([string]$Engine, [string]$Name, $Bot, [int]$AgentIndex, $ById, [scriptblock]$Make) {
    $key = '{0}:{1}' -f $Engine, $Name
    try {
        if ($Bot.Problem) { $row = New-BrokenAgentRow $AgentIndex $Engine $Name $Bot.Role $Bot.Enabled $Bot.Project $Bot.Problem }
        else { $row = & $Make }
        Set-RowLockState $row
        # Когда запущен процесс: простой после перезапуска панели — не раньше него (panel/state-since.ps1).
        $row | Add-Member -NotePropertyName ProcessStartedAt -NotePropertyValue (Get-SnapshotProcessStart $ById ([int]$row.ProcessId)) -Force
        Clear-SupervisorProblem "row:$key"
        return $row
    }
    catch {
        $reason = $_.Exception.Message
        [void](Write-SupervisorProblem "row:$key" 'ps.log.agent_row_failed' @{ agent = $key; error = $reason })
    }
    $known = @($script:latestRows | Where-Object { $_ -and [string]$_.Key -eq $key })[0]
    if ($known -and ([int]$known.ProcessId -le 0 -or ((Get-SnapshotProcessStart $ById ([int]$known.ProcessId)) -eq $known.ProcessStartedAt -and $ById.ContainsKey([int]$known.ProcessId)))) {
        $row = $known.PSObject.Copy()
        $row.Индекс = $AgentIndex
        $row | Add-Member -NotePropertyName Stale -NotePropertyValue $true -Force
        $row | Add-Member -NotePropertyName FromNode -NotePropertyValue $false -Force
        return $row
    }
    $row = New-BrokenAgentRow $AgentIndex $Engine $Name $Bot.Role ($Bot.Enabled -ne $false) $Bot.Project $reason
    Set-RowLockState $row
    $row | Add-Member -NotePropertyName ProcessStartedAt -NotePropertyValue $null -Force
    return $row
}

function Get-AgentStatusRows {
    $statusRows = @()
    # Один индекс «родитель -> дети» на весь обход строк: снимок процессов уже
    # собран ради статуса, память берётся из него же и нового опроса системы не
    # требует.
    $memorySnapshot = Get-ProcessSnapshot
    $script:statusRowsSnapshot = $memorySnapshot   # решатель считает по нему же (supervisor-shadow.ps1)
    $script:processSnapshotHoldUntil = (Get-Date).AddSeconds(30)
    $childIndex = Get-ProcessChildIndex $memorySnapshot.ById
    # Секретарей заводят на ходу (веб-панель, установщик): список — на каждый проход, как у
    # службы Linux и macOS, а не раз при старте; упавшего нового поднимет сторож секретарей.
    if (-not $Once) { Update-BotsFromRegistry; $script:secretaryBots = @(Get-SecretaryBots) }
    foreach ($bot in $script:claudeBots) {
        $statusRows += Get-GuardedStatusRow 'claude' $bot.Dir $bot $statusRows.Count $memorySnapshot.ById { Get-ClaudeStatusRow $bot $statusRows.Count $memorySnapshot $childIndex }
    }
    foreach ($bot in $script:codexBots) {
        # Бот старой схемы (без реестра) — Codex. Каталога у негодного нет: его ключ — по имени.
        $engine = $(if ([string]$bot.Engine) { [string]$bot.Engine } else { 'codex' })
        $name = $(if ($bot.Dir) { Split-Path $bot.Dir -Leaf } else { [string]$bot.Name })
        $statusRows += Get-GuardedStatusRow $engine $name $bot $statusRows.Count $memorySnapshot.ById { Get-CodexStatusRow $bot $statusRows.Count $memorySnapshot $childIndex }
    }
    foreach ($bot in $script:secretaryBots) {
        $statusRows += Get-GuardedStatusRow 'secretary' (Split-Path $bot.Dir -Leaf) $bot $statusRows.Count $memorySnapshot.ById { Get-SecretaryStatusRow $bot $statusRows.Count }
    }
    $script:processSnapshotHoldUntil = [DateTime]::MinValue
    return $statusRows
}

# Выключенный в реестре агент не участвует в автоматике: сон не будит его на
# сообщение, расписание не поднимает к сроку, будильник не трогает.
function Get-ActiveRows([object[]]$Rows) { return @($Rows | Where-Object { -not $_.Disabled -and -not $_.Problem }) }

# Подпись состояния решает, нужна ли перерисовка. Память в неё НАМЕРЕННО не
# входит: она меняется непрерывно, и её включение заставило бы панель
# перерисовываться постоянно — то есть тратить процессор ровно там, где задача
# была его экономить. Цифра памяти обновляется на ближайшей перерисовке по любой
# другой причине (событие, нажатие клавиши, R).
function Get-StatusSignature([object[]]$Rows) {
    return (($Rows | ForEach-Object {
        '{0}|{1}|{2}|{3}|{4}' -f $_.Статус, $_.PID, $_.Действие, $_.Модель, $_.ВнеВкладки
    }) -join ';')
}

# Процесс агента не найден — а замок его экземпляра (Get-AgentLockState)? LockHeld — занят прямо сейчас,
# LockHolderId — номер лаунчера (0 — не узнать), LockStuck — его уборка зависла: агента нет, состояние
# строки прежнее, и поднимают её как обычно. Запущен вручную — строка живая, но процесса агента у неё
# нет (ProcessId 0): лаунчер — не агент, в его консоль не печатают и память его не считают.
function Set-RowLockState($Row) {
    $lock = $(if ($Row.Problem) { $null } elseif ([int]$Row.ProcessId -gt 0) { $script:lockHeldSince.Remove([string]$Row.Dir); $script:agentSeenAt[[string]$Row.Dir] = Get-Date; $null } else { Get-AgentLockState ([string]$Row.Dir) })
    $Row | Add-Member -NotePropertyName LockHeld -NotePropertyValue ([bool]($lock -and $lock.Held)) -Force
    $Row | Add-Member -NotePropertyName LockHolderId -NotePropertyValue $(if ($lock) { [int]$lock.HolderId } else { 0 }) -Force
    $Row | Add-Member -NotePropertyName LockStuck -NotePropertyValue ([bool]($lock -and $lock.Stuck)) -Force
    if (-not $lock -or -not $lock.Manual) { return }
    $state = 'manual'
    $Row.StateCode = $state
    $Row.Статус = Get-AgentStateLabel $state
    $Row.Действие = Get-RowActionText $true (-not $Row.Disabled)
}

# Живой = агент работает, независимо от того, занят он или простаивает: есть его процесс или
# подтверждено, что он запущен вручную.
function Test-RowAlive($Row) { return ([int]$Row.ProcessId -gt 0 -or $Row.StateCode -eq 'manual') }

# Не остановлен: живой или замок занят прямо сейчас — лаунчер ещё поднимается, прибирает или запущен
# вручную. По этому «Остановить» решает, кого останавливать.
function Test-RowOccupied($Row) { return ((Test-RowAlive $Row) -or [bool]$Row.LockHeld) }

# Без конвейера: проверка идёт на каждом тике цикла, а Where-Object со скриптблоком
# в Windows PowerShell 5.1 стоит заметно дороже простого перебора.
function Test-AnyRowOccupied([object[]]$Rows) {
    foreach ($row in $Rows) { if ([int]$row.ProcessId -gt 0 -or $row.StateCode -eq 'manual' -or $row.LockHeld) { return $true } }
    return $false
}

function Remove-AgentProcessSubscriptions {
    Get-EventSubscriber -ErrorAction SilentlyContinue | Where-Object {
        $_.SourceIdentifier -like "$($script:eventPrefix)Process-*"
    } | Unregister-Event -ErrorAction SilentlyContinue
}

function Set-AgentProcessSubscriptions([object[]]$Rows) {
    Remove-AgentProcessSubscriptions
    foreach ($row in @($Rows | Where-Object { $_.ProcessId -gt 0 })) {
        try {
            $processObject = [Diagnostics.Process]::GetProcessById([int]$row.ProcessId)
            $processObject.EnableRaisingEvents = $true
            $sourceId = "$($script:eventPrefix)Process-$($row.Индекс)-$($row.ProcessId)"
            Register-ObjectEvent -InputObject $processObject -EventName Exited -SourceIdentifier $sourceId | Out-Null
        }
        catch {
            # Процесс мог завершиться между снимком и подпиской. Событие PID-файла
            # или ручная проверка сразу приведёт таблицу в актуальное состояние.
        }
    }
}

function New-PidFileWatcher([string]$Path, [string]$Filter, [string]$Name) {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $watcher = New-Object IO.FileSystemWatcher $Path, $Filter
    $watcher.IncludeSubdirectories = $true
    $watcher.NotifyFilter = [IO.NotifyFilters]'FileName, LastWrite, CreationTime'
    $watcher.EnableRaisingEvents = $true
    foreach ($eventName in @('Created', 'Changed', 'Deleted', 'Renamed')) {
        Register-ObjectEvent -InputObject $watcher -EventName $eventName -SourceIdentifier "$($script:eventPrefix)Pid-$Name-$eventName" | Out-Null
    }
    return $watcher
}
