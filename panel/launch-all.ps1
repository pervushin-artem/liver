# Поднять все Telegram-сессии Claude Code и Codex разом — по одному окну на бота.
# Уже работающие процессы не перезапускаются: один Telegram-токен допускает
# только одного активного getUpdates-потребителя.
#
# Список агентов Claude и их проекты — в реестре вне репозитория:
# %USERPROFILE%\.agent-console\config.json (docs/КОНФИГУРАЦИЯ.md). Панель его
# только читает; заводят и правят агентов в веб-панели.
#
# -Once — показать таблицу один раз и выйти: ничего не запускает, мьютекс панели
# не берёт и реестр не создаёт.
#
# -Headless — супервизор без экрана: то же самое (подъём, сон, будильник,
# расписание), но управление и статус — через веб-панель (runtime\status.json и
# runtime\commands, см. agent-status.ps1). Так панель запускает ярлык; окно с
# таблицей осталось запасным входом для отладки.
param(
    [switch]$Once,
    [switch]$Headless
)

. (Join-Path $PSScriptRoot 'agent-config.ps1')
. (Join-Path $PSScriptRoot 'claude-models.ps1')
. (Join-Path $PSScriptRoot 'agent-status.ps1')
$script:headless = [bool]$Headless
. (Join-Path $PSScriptRoot 'agent-instance.ps1')

# Прошлый переезд данных оборвался, и папки ещё не на местах: вернёт их запуск Liver (open.mjs),
# а супервизор, поднятый сейчас, работал бы на копиях.
if (-not $Once -and (Get-UnfinishedMove)) {
    if (-not $script:headless) {
        Write-Host ''
        Write-Host ('  ' + (Get-PanelText 'ps.move.unfinished')) -ForegroundColor Yellow
        try { [void][Console]::ReadLine() } catch { Start-Sleep -Seconds 20 }
    }
    exit 0
}

# Реестр читается ДО всего остального: от него зависит даже заголовок окна.
$script:configNotice = ''
$script:agentConfig = $null
try { $script:agentConfig = Read-AgentConsoleConfig }
catch { $script:configNotice = Format-PanelError $_.Exception.Message }
if (-not $script:agentConfig -and -not $script:configNotice) {
    $configPath = Get-AgentConsoleConfigPath
    if ($Once) {
        $script:configNotice = Get-PanelText 'ps.config.missing' @{ path = $configPath }
    }
    else {
        New-SampleAgentConsoleConfig $configPath
        $script:agentConfig = Read-AgentConsoleConfig
        $script:configNotice = Get-PanelText 'ps.config.created' @{ path = $configPath }
    }
}
$panelTitle = $(if ($script:agentConfig) { $script:agentConfig.PanelTitle } else { Get-PanelText 'ps.panel_title' })

try { $host.UI.RawUI.WindowTitle = Get-PanelText 'ps.window_title' @{ title = $panelTitle } } catch { }

# Панель обязана быть ровно одна. Второй экземпляр — не
# «ещё один монитор»: он поднимает ВТОРУЮ службу секретаря на том же токене, и
# два getUpdates дерутся бесконечным «Conflict: terminated by other getUpdates
# request» — секретарь перестаёт получать сообщения совсем. Он же держит второй
# сторож сна и может поднять того же агента вторым экземпляром.
# Мьютекс, а не файл с pid: ядро снимает его само, даже если панель убили.
# Прежнее имя мьютекса проверяется тоже: панель старой версии, ещё открытая во
# время переезда, иначе не увидела бы новую, и служб секретаря стало бы две.
# -Once ничего не запускает и в очереди не участвует — мьютекс ему не нужен.
#
# Окно с таблицей и супервизор без окна (-Headless) — один и тот же пульт и
# делят один мьютекс: вторым не встанет ни тот, ни другой.
# Имя выводится из каталога реестра (Get-PanelMutexName): у реестра по
# умолчанию это прежнее имя, а временный реестр проверки получает своё и не
# упирается в живую панель оператора.
$panelMutexOwned = $true
if (-not $Once) {
    $script:panelMutex = New-Object Threading.Mutex($false, (Get-PanelMutexName))
    $panelMutexOwned = $false
    try { $panelMutexOwned = $script:panelMutex.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $panelMutexOwned = $true }
}
# Переезд каталогов агентов остановил службу нарочно и поднимет её сам: супервизор, которого
# запустили посреди переезда (ярлык, окно Liver), выходит, ничего не поднимая.
if ($panelMutexOwned -and $script:headless -and (Get-MoveHold)) {
    try { $script:panelMutex.ReleaseMutex() } catch { }
    exit 0
}
# Второй супервизор без окна выходит молча: ярлык, нажатый повторно, должен
# просто открыть браузер, а не повиснуть невидимым окном с вопросом.
if (-not $panelMutexOwned -and $script:headless) { exit 0 }
if (-not $panelMutexOwned) {
    Write-Host ''
    Write-Host ('  ' + (Get-PanelText 'ps.already_running.title')) -ForegroundColor Yellow
    Write-Host ('  ' + (Get-PanelText 'ps.already_running.why1')) -ForegroundColor DarkGray
    Write-Host ('  ' + (Get-PanelText 'ps.already_running.why2')) -ForegroundColor DarkGray
    Write-Host ''
    Write-Host ('  ' + (Get-PanelText 'ps.already_running.close')) -ForegroundColor DarkGray
    try { [void][Console]::ReadLine() } catch { Start-Sleep -Seconds 20 }
    exit 0
}

# Код панели и launcher'ов живёт в репозитории agent-console, состояние агентов
# (токены, session.id, model.txt, bot.pid) — в профиле пользователя и в git не
# попадает. Отсюда две разные «корневые» переменные, смешивать их нельзя.
$repoRoot = Split-Path $PSScriptRoot -Parent
$claudeRoot = Get-ClaudeChannelsRoot
$mcpAuthCachePath = "$env:USERPROFILE\.claude\mcp-needs-auth-cache.json"
$codexRoot = Get-CodexChannelsRoot
# Два лаунчера Codex: общий по id для агентов реестра и прежний по каталогу —
# для агентов старой схемы, ещё не перенесённых (install\import-codex-agents.mjs).
$codexLauncher = Join-Path $repoRoot 'agents\codex\launch.ps1'
$codexLegacyLauncher = Join-Path $repoRoot 'agents\codex\launch-telegram-agent.ps1'
# Агент-секретарь — третий тип: не сессия в консоли, а служба, отвечающая в
# личной переписке ОТ ИМЕНИ оператора. Состояние и токен живут вне репозитория.
$secretaryRoot = Get-SecretaryRoot
$secretaryLauncher = Join-Path $repoRoot 'agents\secretary\launch.ps1'
$claudeLauncher = Join-Path $repoRoot 'agents\claude\launch.ps1'
$wakeScript = Join-Path $PSScriptRoot 'wake-agent.ps1'
$projectsRoot = Get-ProjectsRoot
$wakeLog = Join-Path $(if ($projectsRoot) { Get-AgentConsoleHome } else { $claudeRoot }) 'wake.log'
$agentWindowName = 'AgentConsole'
$claudeProjectsRoot = Join-Path $env:USERPROFILE '.claude\projects'
# Сколько после запуска агент считается «запускается», а не «закрыт»/«спит».
$launchGraceSeconds = 120
$script:launchRequestedAt = @{}
# каталог агента -> с какого момента его замок занят, а процесс не найден, и когда процесс видели в
# последний раз: по ним Get-AgentLockState решает, поднимается лаунчер, завис или запущен вручную
$script:lockHeldSince = @{}
$script:agentSeenAt = @{}
# каталог агента -> с какого момента у живой сессии нет канала (Test-ChannelLossConfirmed)
$script:channelLostAt = @{}
# Модели Claude и их подписи — таблица console-core\claude-models.json (panel\claude-models.ps1).

# Функции супервизора — по темам, в panel\supervisor-*.ps1; здесь — состояние, подъём при
# старте и цикл. Подключаются до первого вызова при загрузке (Get-ClaudeBotsFromConfig ниже).
. (Join-Path $PSScriptRoot 'supervisor-registry.ps1')      # агенты из реестра
. (Join-Path $PSScriptRoot 'supervisor-agent-state.ps1')   # процессы, занятость, лимиты, доступ
. (Join-Path $PSScriptRoot 'supervisor-launch.ps1')        # запуск и остановка агентов
. (Join-Path $PSScriptRoot 'supervisor-wake-sleep.ps1')    # будильник, сторож секретарей, сон, журнал
. (Join-Path $PSScriptRoot 'supervisor-schedule.ps1')      # расписание и ввод в консоль
. (Join-Path $PSScriptRoot 'supervisor-timers.ps1')        # таймеры панели
. (Join-Path $PSScriptRoot 'supervisor-rows.ps1')          # строки статуса
. (Join-Path $PSScriptRoot 'supervisor-dashboard.ps1')     # экран пульта
. (Join-Path $PSScriptRoot 'supervisor-actions.ps1')       # действия пульта и веб-панели
. (Join-Path $PSScriptRoot 'supervisor-shadow.ps1')        # сверка с решателем на Node
. (Join-Path $PSScriptRoot 'supervisor-node-rows.ps1')     # строки по ответу решателя

$claudeBots = @(Get-ClaudeBotsFromConfig $script:agentConfig)

# Дата реестра: список агентов перечитывается, когда config.json изменился (Test-RegistryChanged).
$script:registryNotice = ''
$script:registryStamp = $(if ($script:configNotice -and -not $script:agentConfig) { [DateTime]::MaxValue } else { Get-RegistryStamp })
$agentTabs = @()
$processSnapshot = $null

# Статус агента — это не «окно открыто», а что он делает прямо сейчас.
# Claude: занятость читаем из транскрипта сессии (.jsonl) — см. подробный разбор
# у Get-ClaudeAgentActivity. CPU для этого не годится: замер показал у
# простаивающих сессий фон до 0.22 ядра (перерисовка TUI) — по нему «работает»
# было бы у всех. Codex: у моста есть точный признак — activeTurnId в state.json.

# Проход статуса держит один снимок процессов от начала до конца: опрос системы
# стоит 0,1–0,3 с, и с полусекундным сроком долгий проход переснимал её по разу
# на агента — чем дольше проход, тем больше опросов. Срок удержания ограничен,
# чтобы оборванный ошибкой проход не заморозил снимок.
$script:processSnapshotHoldUntil = [DateTime]::MinValue
$script:lastGoodProcesses = $null   # последний удачный опрос: на случай сбоя WMI

# --- Консоли внутри Liver ---------------------------------------------------------
# Режим консолей — поле consoles в settings.json панели: 'liver' — агент в консоли внутри
# окна Liver (держатель console-host\start.mjs), иначе — вкладка Windows Terminal, как раньше.
$consoleHostStart = Join-Path $repoRoot 'console-host\start.mjs'

# «Простаивает» бывает двух разных природ, и оператору важно их различать:
# агент закончил работу — или его оборвало ошибкой API посреди задачи. Во втором
# случае в транскрипт дописана запись assistant с isApiErrorMessage=true, и после
# неё нет ничего содержательного: сессия жива, но стоит и ждёт человека.
. (Join-Path $PSScriptRoot 'agent-activity.ps1')
. (Join-Path $PSScriptRoot 'session-helpers.ps1')
. (Join-Path $PSScriptRoot 'agent-sleep.ps1')
. (Join-Path $PSScriptRoot 'agent-timers.ps1')
. (Join-Path $PSScriptRoot 'agent-schedule.ps1')
. (Join-Path $PSScriptRoot 'agent-wake.ps1')
. (Join-Path $PSScriptRoot 'channel-plugin.ps1')
. (Join-Path $PSScriptRoot 'agent-panel-timers.ps1')
. (Join-Path $PSScriptRoot 'console-input.ps1')
. (Join-Path $PSScriptRoot 'agent-model-server.ps1')
. (Join-Path $PSScriptRoot 'secretary-watch.ps1')
. (Join-Path $PSScriptRoot 'agent-quit.ps1')
. (Join-Path $PSScriptRoot 'agent-pause.ps1')
$script:activityCache = @{}
$script:wakeState = @{}
$wakeMaxAttempts = 3
$wakeCooldownSeconds = 90

# Повторяющаяся неполадка (не пишется снимок, не сохраняется расписание, не читается
# реестр) — в журнал один раз на тему и вид сбоя (ключ словаря), а не на каждом тике: текст
# ошибки сравнивать нельзя, в нём бывают имена временных файлов. Тема снимается
# Clear-SupervisorProblem, когда снова работает: следующий сбой будет записан заново.
# Журнал — по-русски, как все журналы; ключ словаря — тот же, что видит панель.
$script:supervisorProblems = @{}
# Сторож секретарей (решение — secretary-watch.ps1, покрыто Test-SecretaryWatch.ps1).
# Подъём — тем же путём, что «Запустить»: Start-AgentFromRow (замок, доступ, вкладка).
$script:secretaryWatch = @{}
$secretaryReviveMax = [int](Get-SupervisorPolicy).restart.maxRestarts   # Invoke-SecretaryWatch; supervisor-policy.json (restart)

# Неодобренные изменения доступа и выключенная 2FA — строкой в панели. Сверка —
# console-core\guard-cli.mjs status (node, ~0.1 с), поэтому раз в две минуты.
$script:accessGuardLine = ''
$script:accessGuardAlarm = $false
# Агенты, которых лаунчер не поднимет из-за списка доступа: «вид:id» -> состояние.
# Строка таблицы показывает их как access-blocked, а запуск отказывает сразу.
$script:accessBlocked = @{}
$script:accessGuardNext = [datetime]::MinValue
# Сразу, до первой таблицы: строки неодобренных агентов — «ДОСТУП НЕ ОДОБРЕН», а не «закрыт».
try { Update-AccessGuardLine -Force } catch { }

# Codex-агенты не перечисляются здесь вручную. Любая включённая папка первого
# уровня с agent.json автоматически становится участником общего запуска.
# Агенты-секретари: каталог состояния с настройками (в них токен, поэтому вне
# репозитория). Их может быть несколько — по одному на аккаунт; список перечитывает
# каждый проход строк (Get-AgentStatusRows).
$script:secretaryBots = @(Get-SecretaryBots)

$codexBots = @(Get-CodexBotsFromConfig $script:agentConfig)

Write-Host ((Get-PanelText 'ps.startup.title' @{ claude = $claudeBots.Count; codex = $codexBots.Count }) + "`n") -ForegroundColor Cyan

# Настройка сна нужна ДО подъёма агентов: именно она решает, поднимать ли их
# вообще. Читается здесь, а не рядом с остальным движком сна ниже, потому что
# порядок исполнения важнее близости кода.
$sleepSettingFile = Join-Path $env:LOCALAPPDATA 'agent-console\sleep.enabled'
$script:sleepEnabled = $true
foreach ($candidate in @($sleepSettingFile)) {
    if (Test-Path -LiteralPath $candidate) {
        $script:sleepEnabled = ((Get-Content -LiteralPath $candidate -Raw).Trim() -ne '0')
        break
    }
}
$startupLaunchLimit = 12

# Кого поднимать при запуске. При включённом сне — никого: агенты встанут сами по
# сообщению или к сроку задания. Поднимать всех разом нельзя: 150 агентов — это
# порядка 90 ГБ, и машина кончится раньше, чем через полчаса сработает засыпание.
# -Once только показывает таблицу и не поднимает никого; выключенные в реестре
# агенты не поднимаются ни при каких условиях.
$startupClaude = @($(if (-not $Once) { $claudeBots | Where-Object { $_.Enabled -and -not $_.Problem } }))
$startupCodex = @($(if (-not $Once) { $codexBots | Where-Object { $_.Enabled -and -not $_.Problem } }))
# Секретаря, остановленного оператором («Остановить»), не поднимает и старт супервизора.
$startupSecretaries = @($(if (-not $Once) { $script:secretaryBots | Where-Object { -not (Test-SecretaryOperatorStop $_.Dir) } }))
$startupCandidates = @()
foreach ($bot in $startupClaude) {
    $dir = $bot.StateDir
    if (-not (Test-Path -LiteralPath (Get-ClaudeLauncher $bot.Dir))) { continue }
    if ((Get-ClaudeBotProcess $dir) -or (Test-AgentInstanceLockHeld $dir)) { continue }
    $startupCandidates += [pscustomobject]@{ Kind = 'Claude'; Key = ('claude:{0}' -f $bot.Dir); Bot = $bot }
}
foreach ($bot in $startupCodex) {
    if (-not (Test-Path -LiteralPath $bot.Launcher)) { continue }
    if ((Get-CodexBotProcess $bot.Dir) -or (Test-AgentInstanceLockHeld $bot.Dir)) { continue }
    $startupCandidates += [pscustomobject]@{ Kind = 'Codex'; Key = ('{0}:{1}' -f $bot.Engine, (Split-Path $bot.Dir -Leaf)); Bot = $bot }
}
foreach ($bot in $startupSecretaries) {
    if (-not (Test-Path -LiteralPath $secretaryLauncher)) { continue }
    if ((Get-SecretaryProcess $bot.Dir) -or (Test-AgentInstanceLockHeld $bot.Dir)) { continue }
    $startupCandidates += [pscustomobject]@{ Kind = 'Секретарь'; Key = ('secretary:{0}' -f (Split-Path $bot.Dir -Leaf)); Bot = $bot; AlwaysOn = $true }
}
# Кого держит пауза — стоящая или чей подъём ещё не дошёл до него, — поднимет она сама.
$startupFree = @($startupCandidates | Where-Object { -not (Test-PauseHoldsAgent $_.Key) })
$startupChosen = @(Select-StartupLaunchSet $startupFree $script:sleepEnabled $startupLaunchLimit)
$startupChosenKeys = @{}
foreach ($item in $startupChosen) {
    $key = '{0}|{1}' -f $item.Kind, $(if ($item.Kind -eq 'Claude') { $item.Bot.Dir } else { $item.Bot.Name })
    $startupChosenKeys[$key] = $true
}
foreach ($bot in $startupSecretaries) {
    if (-not $startupChosenKeys[('Секретарь|{0}' -f $bot.Name)]) { continue }
    if ((Get-SecretaryProcess $bot.Dir) -or (Test-AgentInstanceLockHeld $bot.Dir)) { continue }
    Start-SecretaryHidden ([string]$bot.Dir)
    $script:launchRequestedAt[[string]$bot.Dir] = Get-Date
    Write-Host (Get-StartupLine 'launching' (Get-PanelText 'ps.provider.secretary') $bot.Name) -ForegroundColor Cyan
}
$startupNotice = Get-StartupLaunchNotice $startupCandidates.Count $startupChosen.Count $script:sleepEnabled $startupLaunchLimit
if ($startupNotice -and -not $Once) { Write-Host $startupNotice -ForegroundColor Yellow }

$launchedClaude = @()
foreach ($bot in $startupClaude) {
    $dir = $bot.StateDir
    $launcher = Get-ClaudeLauncher $bot.Dir
    if (-not (Test-Path -LiteralPath $launcher)) {
        Write-Host (Get-StartupLine 'no_launcher' 'Claude' $bot.Dir $bot.Role) -ForegroundColor Red
        continue
    }
    if ((Get-ClaudeBotProcess $dir) -or (Test-AgentInstanceLockHeld $dir)) {
        Write-Host (Get-StartupLine 'running' 'Claude' $bot.Dir $bot.Role) -ForegroundColor DarkGray
        continue
    }
    if (-not $startupChosenKeys[('Claude|{0}' -f $bot.Dir)]) {
        Write-Host (Get-StartupLine 'sleeping' 'Claude' $bot.Dir $bot.Role) -ForegroundColor DarkGray
        continue
    }
    Add-AgentTab -Title (Get-ClaudeTabTitle $bot $dir) -Launcher $launcher -LauncherArguments @('-AgentId', [string]$bot.Dir)
    $script:launchRequestedAt[$dir] = Get-Date
    Write-Host (Get-StartupLine 'launching' 'Claude' $bot.Dir $bot.Role) -ForegroundColor Cyan
    $launchedClaude += $bot
}

$launchedCodex = @()
foreach ($bot in $startupCodex) {
    if (-not (Test-Path -LiteralPath $bot.Launcher)) {
        Write-Host (Get-StartupLine 'no_launcher' 'Codex' $bot.Name $bot.Role) -ForegroundColor Red
        continue
    }
    if ((Get-CodexBotProcess $bot.Dir) -or (Test-AgentInstanceLockHeld $bot.Dir)) {
        Write-Host (Get-StartupLine 'running' 'Codex' $bot.Name $bot.Role) -ForegroundColor DarkGray
        continue
    }
    if (-not $startupChosenKeys[('Codex|{0}' -f $bot.Name)]) {
        Write-Host (Get-StartupLine 'sleeping' 'Codex' $bot.Name $bot.Role) -ForegroundColor DarkGray
        continue
    }
    Add-AgentTab -Title $bot.Title -Launcher $bot.Launcher -LauncherArguments @($bot.Arguments)
    $script:launchRequestedAt[[string]$bot.Dir] = Get-Date
    Write-Host (Get-StartupLine 'launching' 'Codex' $bot.Name $bot.Role) -ForegroundColor Cyan
    $launchedCodex += $bot
}

Start-AgentTabs -Tabs $agentTabs

$launchedCount = $launchedClaude.Count + $launchedCodex.Count
# Без экрана ждать некому: подъём виден в веб-панели как «запускается», а цикл
# супервизора (сон, команды) не должен стоять две минуты ради строки в консоли.
if ($Once -or $script:headless) { }
elseif ($launchedCount -eq 0) {
    Write-Host ("`n" + (Get-PanelText 'ps.startup.all_up' @{ count = ($claudeBots.Count + $codexBots.Count) })) -ForegroundColor Green
}
else {
    Write-Host ("`n" + (Get-PanelText 'ps.startup.waiting'))
    $deadline = (Get-Date).AddSeconds(120)
    do {
        $pendingClaude = @($launchedClaude | Where-Object {
            -not (Get-ClaudeBotProcess $_.StateDir)
        })
        $pendingCodex = @($launchedCodex | Where-Object {
            -not (Get-CodexBotProcess $_.Dir)
        })
        if (($pendingClaude.Count + $pendingCodex.Count) -gt 0) { Start-Sleep -Seconds 2 }
    } while (($pendingClaude.Count + $pendingCodex.Count) -gt 0 -and (Get-Date) -lt $deadline)
}

# --- Сон агентов --------------------------------------------------------------
#
# Простаивающий агент стоит столько же памяти, сколько работающий (~640 МБ
# на замере), поэтому держать его поднятым «про запас» дорого. В режиме
# сна агент выключен полностью, а панель следит за его ботом через
# getWebhookInfo и поднимает агента, когда оператору есть что ему сказать.
#
# Почему именно getWebhookInfo, а не getUpdates, — разобрано в agent-sleep.ps1:
# опрос через getUpdates отобрал бы канал у работающего агента и съел бы то
# самое сообщение, ради которого агента будят.

# Числа сна — console-core\supervisor-policy.json (Get-SupervisorSleepConfig).
$script:sleepConfig = Get-SupervisorSleepConfig
$sleepIdleMinutes = $script:sleepConfig.IdleMinutes   # столько простоя до засыпания (строка ответа «сон включён»)
$script:agentTokens = @{}
$script:probeFailed = @{}

# HttpClient, а не Invoke-RestMethod: запрос обязан быть асинхронным. Панель —
# однопоточный цикл с тиком в доли секунды, и синхронный запрос к Telegram (60-270 мс, а при
# обрыве связи до 15 с) заморозил бы клавиши ровно настолько же.
$script:sleepHttp = [System.Net.Http.HttpClient]::new()
$script:sleepHttp.Timeout = [TimeSpan]::FromSeconds((Get-SupervisorPolicy).sleep.probeTimeoutSeconds)

# Токен читается с диска один раз: файл не меняется, пока оператор не заведёт
# бота заново. Пустой перечитывается каждый раз — иначе только что заведённый
# токен не подхватился бы до перезапуска панели.
# Токена нет — файл перечитывается не чаще раза в минуту: спрашивают о нём на каждом
# тике цикла, и без этого агент без токена стоил бы чтения с диска несколько раз в секунду.
$script:agentTokenMissAt = @{}   # Get-AgentToken

# Сессия Claude жива, а канал не поднялся: это «без канала» — или сессия стоит в
# диалоге доверия к папке (MCP-серверы, и с ними Telegram-плагин, Claude Code
# поднимает только после ответа). Экран чужой консоли не прочитать, поэтому
# признак — факт из .claude.json: рабочая папка проекта не отмечена доверенной.
# Лаунчер отмечает её перед каждым запуском, так что признак горит лишь тогда,
# когда отметка не легла. Узел спрашиваем не чаще раза в 30 секунд на агента:
# цикл панели тикает несколько раз в секунду. Не узнали (нет node, файла) — «без канала», как прежде.
$script:trustProbe = @{}   # Test-ClaudeTrustPromptLikely

# Переходник к автомату из agent-sleep.ps1 (New-SupervisorSleepActions): настоящие побочные
# действия — запрос к Telegram, запуск и остановка агента; сам порядок решений живёт в модуле,
# потому что его надо проверять исполнением.
$script:sleepState = New-SleepState
$script:sleepActions = New-SupervisorSleepActions
$script:pendingWake = @{ NextAt = [DateTime]::MinValue; Tried = @{} }   # Invoke-PendingWorkWake

# Когда сменился код агентов (console-core\agent-code.mjs) — раз в минуту: агент, поднятый
# раньше, устарел и засыпает после короткого простоя, чтобы проснуться с новым кодом.
$script:codeChangedAt = $null
$script:codeCheckNext = [datetime]::MinValue   # Update-AgentCodeChangedAt

# --- Долговечное расписание ---------------------------------------------------
#
# Задания Claude живут только в памяти сессии и гибнут при каждом перезапуске
# агента. Панель ведёт их копию на диске, восстанавливает из транскрипта и сама
# поднимает агента к сроку. Решения живут в ядре (console-core\durable-schedule.mjs) и покрыты
# тестами; здесь — исполнение.

# Числа — console-core\supervisor-policy.json (schedule), их же читает служба Linux и macOS.
$schedulePolicy = (Get-SupervisorPolicy).schedule
$scheduleSweepSeconds = [int]$schedulePolicy.sweepSeconds         # как часто пересматривать расписания
$scheduleGiveUpMinutes = [int]$schedulePolicy.giveUpMinutes       # сколько пытаться доставить одно задание
$scheduleRelaunchSeconds = [int]$schedulePolicy.relaunchSeconds   # выдержка между попытками поднять агента
$scheduleLockRetrySeconds = 10                                    # то же, когда прежний лаунчер агента ещё убирает
$codexWakeLeadMinutes = [int]$schedulePolicy.codexLeadMinutes     # насколько раньше срока поднимать мост Codex
$script:codexWokeAt = @{}           # каталог -> когда его последний раз поднимали
# Решения расписания — команда ядра (Invoke-DurableScheduleCli); пояс — местный (пусто).
$durableScheduleCli = Join-Path $repoRoot 'console-core\durable-schedule.mjs'
$script:scheduleTimeZone = ''
$script:scheduleNextSweep = [DateTime]::MinValue
$script:schedulePending = @{}       # «каталог|задание» -> что ждёт доставки
$script:scheduleUnmarked = @{}      # «каталог|задание» -> введено, но отметка о выполнении не записалась

# Ввод с учётом (задание расписания, событие таймера) — console-input.ps1: строка держится,
# пока будильник не положит квитанцию, и источник отмечает доставку только по ней.
$script:consoleInputs = New-ConsoleInputQueue
# Только что поднятой сессии строку не набираем: экран claude ещё встаёт (и диалог доверия к
# папке принял бы Enter за ответ). Столько же ждёт служба Linux и macOS —
# console-core\durable-schedule.mjs, CONSOLE_READY_MS (supervisor-policy.json).
$consoleReadySeconds = [int]$schedulePolicy.consoleReadySeconds

# --- Таймеры панели -------------------------------------------------------------
#
# Расписанием владеет console-core\timers.mjs и его демон (супервизор лишь следит,
# что он жив, — одна проверка раз в 30 с; второй демон не встаёт). Здесь — то, что
# умеет только супервизор: поднять агента к сроку и доставить событие сессии без
# слушателя. Решение — Resolve-PanelTimerActions (agent-panel-timers.ps1, покрыто
# тестом), здесь исполнение.
#
# Подъём к сроку идёт ТЕМ ЖЕ путём, что кнопка «Запустить»: Invoke-PanelAction
# 'start' -> Start-AgentFromRow — замок экземпляра, сверка доступа, «нет изоляции»,
# «нет токена». Обходной запуск мимо них поднял бы агента, которого сам пульт
# запускать отказывается. Отказ не молчит: ждущее срабатывание помечается сбоем с
# причиной, и это видно в панелях.
$panelTimersSyncSeconds = 30
$script:panelTimersNextSync = [DateTime]::MinValue
$script:panelTimersSync = $null
# Сервер моделей (console-core\model-server): та же проверка «жив ли» раз в 30 с. Без файла
# настройки локальных моделей — ни одного вызова node (agent-model-server.ps1).
$modelServerEnsureSeconds = 30
$script:modelServerNextEnsure = [DateTime]::MinValue
$script:modelServerLastError = ''

# События таймеров, которые панель набирает в консоль сессии без слушателя. Доставленными
# (timers.mjs delivered) они отмечаются только по квитанции будильника (console-input.ps1):
# не дождался он замка консоли — события остаются в ящике и набираются снова. Ключ ввода —
# агент и набор событий; у агента одновременно один ввод.
#
# Одно событие — один доставщик (timers.mjs claimConsole, так же у службы Linux и macOS): до
# запуска будильника события захватываются под замком хранилища таймеров, с путём квитанции.
# Слушатель, оживший посреди ввода, захваченное не берёт. Квитанция будильника на диске делает
# событие набранным само по себе: панель, перезапущенная до отметки, получит его в stale.typed
# и только отметит (действие mark), в каком бы новом наборе оно ни оказалось. Неудачная попытка
# снимает захват (console-release); брошенный перезапуском захват протухает сам через 5 мин, а
# будильник не печатает позже срока захвата (-NotAfter).
$script:timerInputs = @{}

# Отметка «доставлено» набранного набора. Тема журнала и пауза — по ключу набора
# (Get-TimerInputKey), одни и те же у действия mark и у завершения ввода: одна неудача — одна
# строка журнала. Не записалась — повтор с растущей паузой (Set-ConsoleInputRetry), как у
# захвата и ввода; так же у службы Linux и macOS. Повтор отметки историю не дублирует.
$script:timerMarkRetries = @{}   # Save-TimerDeliveredMark

# Пауза между тиками цикла супервизора. Тик — это проверка событий, сна, расписания
# и доставки; без экрана реагировать на клавиши не нужно, и 250 мс хватает с запасом
# (команды веба и так опрашиваются раз в 300 мс, событие процесса ждёт 350 мс).
# Прежние 50 мс давали 20 тиков в секунду и держали под нагрузкой ядро процессора
# постоянно, даже когда флот ничего не делал. С экраном — 100 мс: стрелки и клавиши
# действий не должны запаздывать.
function Get-SupervisorTickMilliseconds([bool]$Headless) {
    if ($Headless) { return 250 }
    return 100
}

# Снимок для веб-панели. Пишется при смене состояния и раз в 15 секунд как
# пульс: по его свежести веб отличает живой супервизор от упавшего.
$script:stateTracker = New-AgentStateTracker
$script:historyStates = @{}   # id агента -> последний класс состояния в его истории
$script:runtimeDir = Get-PanelRuntimeDir
$script:statusPath = Join-Path $script:runtimeDir 'status.json'
$script:commandsDir = Join-Path $script:runtimeDir 'commands'
$script:resultsDir = Join-Path $script:runtimeDir 'results'
$script:supervisorStartedAt = Get-Date
$script:lastPublishAt = [DateTime]::MinValue
$script:publishedNotice = ''
$statusHeartbeatSeconds = 15

if ($Once) {
    Show-AgentDashboardOnce
    return
}

$script:uiCache = @{}
$script:uiLineCount = 0
$script:uiShape = ''
$selectedIndex = 0
# Первый запуск и нечитаемый реестр сообщаются в строке уведомлений: окно
# панели открыто, и сказать об этом важнее, чем промолчать пустой таблицей.
$notice = $script:configNotice
$rows = @(Get-AgentStatusRows)
$lastSignature = Get-StatusSignature $rows
$script:latestRows = $rows
$script:nextCommandCheck = [DateTime]::MinValue
$script:nextResultsCleanup = [DateTime]::MinValue
# Испорченный к запуску реестр: веб-панели — короткая строка без пути (её поставил первый проход
# строк, Update-BotsFromRegistry), окну — полная причина.
Publish-PanelStatus $rows $(if ($script:registryNotice) { $script:registryNotice } else { $notice })
# Решатель на Node считает рядом то же самое и ничего не исполняет; выключается здесь одним словом $false.
$shadowEnabled = $true
# Что решатель решает вместо супервизора. Rows — состояние строк; без сверки ($shadowEnabled) не действует.
$script:nodeDecides = @{ Rows = $false }
Start-SupervisorShadow $shadowEnabled
$eventPrefix = "AgentConsole-$PID-"

$script:eventPrefix = $eventPrefix
$claudePidWatcher = $null
$codexPidWatcher = $null

Clear-Host
try {
    $claudePidWatcher = New-PidFileWatcher $(if ($projectsRoot) { $projectsRoot } else { $claudeRoot }) 'bot.pid' 'Claude'
    $codexPidWatcher = New-PidFileWatcher $(if ($projectsRoot) { $projectsRoot } else { $codexRoot }) 'bridge.pid' 'Codex'
    Set-AgentProcessSubscriptions $rows
    Show-InteractiveDashboard $rows $selectedIndex $notice

    $refreshAfter = $null
    $passFailedAt = $null   # последний сбой прохода: о том же снова — после пяти минут без него
    $tickMilliseconds = Get-SupervisorTickMilliseconds $script:headless
    while ($true) {
        # Сбой прохода, который не поймала его часть, супервизор всех агентов не роняет: причина — в журнал, проход
        # повторяется. Снимок для веба при этом стареет сам, и панель честно говорит, что супервизор не отвечает.
        try {
            $eventsReceived = $false
            foreach ($agentEvent in @(Get-Event -ErrorAction SilentlyContinue | Where-Object {
                $_.SourceIdentifier -like "$eventPrefix*"
            })) {
                Remove-Event -EventIdentifier $agentEvent.EventIdentifier -ErrorAction SilentlyContinue
                $eventsReceived = $true
            }
            if ($eventsReceived) {
                # Небольшая задержка нужна, чтобы bridge.pid/bot.pid успел появиться
                # после файлового события старта. Это не периодический опрос.
                $refreshAfter = (Get-Date).AddMilliseconds(350)
            }

            # Клавиши консоли. Здесь — только навигация; всё остальное — действие из
            # каталога пульта (console-core/panel-actions.json), и исполняет его тот же
            # Invoke-PanelAction, что и команды веб-панели.
            if (-not $script:headless -and [Console]::KeyAvailable) {
                $key = [Console]::ReadKey($true)
                switch ([string]$key.Key) {
                    'UpArrow' {
                        if ($rows.Count -gt 0) { $selectedIndex = ($selectedIndex - 1 + $rows.Count) % $rows.Count }
                        Show-InteractiveDashboard $rows $selectedIndex $notice
                    }
                    'DownArrow' {
                        if ($rows.Count -gt 0) { $selectedIndex = ($selectedIndex + 1) % $rows.Count }
                        Show-InteractiveDashboard $rows $selectedIndex $notice
                    }
                    default {
                        $selected = $(if ($rows.Count -gt 0) { $rows[$selectedIndex] } else { $null })
                        $action = Resolve-ConsoleKeyAction ([string]$key.Key) ([bool]($selected -and (Test-RowAlive $selected)))
                        $value = ''
                        if ($action -eq 'model' -and $selected -and (Get-RowEngine $selected).liveModelSwitch) {
                            $value = Read-ClaudeModelChoice $rows $selectedIndex
                            if (-not $value) {
                                $action = $null
                                $notice = Get-PanelText 'ps.console.model_cancelled'
                                Show-InteractiveDashboard $rows $selectedIndex $notice
                            }
                        }
                        # Экран таймеров — только с клавиатуры: команда извне его не откроет.
                        if ($action -eq 'timers') { $value = 'screen' }
                        if ($action) {
                            if ($action -in @('start', 'restart', 'model')) {
                                # Строка могла устареть на секунды: запуск по ней поднял бы второй экземпляр.
                                $script:processSnapshot = $null
                                $rows = @(Get-AgentStatusRows)
                                $selected = $(if ($rows.Count -gt 0) { $rows[[Math]::Min($selectedIndex, $rows.Count - 1)] } else { $null })
                            }
                            $result = Invoke-PanelActionSafely $action $selected $value $rows
                            if ($result.Quit) { return }
                            $notice = $result.Message
                            Show-InteractiveDashboard $rows $selectedIndex $notice
                            $refreshAfter = (Get-Date).AddMilliseconds($result.RefreshMs)
                        }
                    }
                }
            }

            # Команды веб-панели. Опрос каталога раз в 300 мс — один системный вызов,
            # пока команд нет.
            if ((Get-Date) -ge $script:nextCommandCheck) {
                $script:nextCommandCheck = (Get-Date).AddMilliseconds(300)
                $quitRequested = $false
                foreach ($command in @(Read-PanelCommands $script:commandsDir $script:panelActions.Ids (Get-Date))) {
                    if ($command.Error) {
                        Send-PanelCommandResult $command.Id $false $command.Error
                        continue
                    }
                    if ($command.Action -in @('start', 'restart', 'model')) {
                        $script:processSnapshot = $null
                        $rows = @(Get-AgentStatusRows)
                    }
                    $target = $(if ($command.Target) { Find-RowByKey $rows $command.Target } else { $null })
                    $result = Invoke-PanelActionSafely $command.Action $target $command.Value $rows
                    Send-PanelCommandResult $command.Id $result.Ok $result.Message
                    if ($result.Quit) { $quitRequested = $true }
                    $notice = $result.Message
                    $refreshAfter = (Get-Date).AddMilliseconds($result.RefreshMs)
                }
                if ($quitRequested) { return }
                try { $pauseNotice = Invoke-AgentPauseTick $rows; if ($pauseNotice) { $notice = $pauseNotice; $refreshAfter = (Get-Date).AddMilliseconds(700) } } catch { Write-SupervisorLog "pause: $($_.Exception.Message)" }
                # Реестр поменяли в вебе — пересчитать сразу, даже когда флот стоит
                # без живых агентов и периодического пересчёта нет.
                if (-not $refreshAfter -and (Test-RegistryChanged)) { $refreshAfter = Get-Date }
                if ((Get-Date) -ge $script:nextResultsCleanup) {
                    $script:nextResultsCleanup = (Get-Date).AddMinutes(1)
                    Remove-StalePanelResults $script:resultsDir (Get-Date)
                }
            }

            if ($refreshAfter -and (Get-Date) -ge $refreshAfter -and -not (Test-NodeRowsAwaited $refreshAfter)) {
                if (-not (Get-NodeRows)) { $script:processSnapshot = $null }
                $newRows = @(Get-AgentStatusRows)
                # Агент вышел, а его лаунчер завис на уборке: снять, иначе замок не даст поднять агента.
                try { if ((Stop-StuckLaunchers $newRows { Send-SupervisorPulse }) -gt 0) { $newRows = @(Get-AgentStatusRows) } }
                catch { Write-SupervisorLog "stuck launchers: $($_.Exception.Message)" }

                # Оборванного агента панель поднимает сама: оператор может отойти от
                # компьютера, а сессия будет стоять ровно до его возвращения.
                $wakeNotice = $(if (Test-FleetPaused) { '' } else { Invoke-AgentAutoWake (Get-ActiveRows $newRows) })
                if ($wakeNotice) {
                    $newRows = @(Get-AgentStatusRows)  # в статусе появился счётчик попыток
                    $notice = $wakeNotice
                }
                # Упавшего секретаря тоже поднимает панель: сообщением его не разбудить.
                $reviveNotice = ''
                try { $reviveNotice = $(if (Test-FleetPaused) { '' } else { Invoke-SecretaryWatch (Select-RowsNotHeldByPause $newRows) }) }
                catch { $reviveNotice = Get-PanelText 'ps.notice.secretary_watch_failed' @{ error = $_.Exception.Message } }
                if ($reviveNotice) {
                    $script:processSnapshot = $null
                    $newRows = @(Get-AgentStatusRows)
                    $notice = $reviveNotice
                }
                $newSignature = Get-StatusSignature $newRows
                $script:latestRows = $newRows
                Send-ShadowPass $newRows
                if ($newSignature -ne $lastSignature) { Publish-PanelStatus $newRows $notice }
                if ($newSignature -ne $lastSignature -or $notice) {
                    $rows = $newRows
                    $lastSignature = $newSignature
                    $notice = ''
                    # Список агентов может измениться (Codex-папки читаются с диска):
                    # без этого выбор уезжает за границу массива и Enter падает.
                    if ($rows.Count -eq 0) { $selectedIndex = 0 }
                    elseif ($selectedIndex -ge $rows.Count) { $selectedIndex = $rows.Count - 1 }
                    Set-AgentProcessSubscriptions $rows
                    Show-InteractiveDashboard $rows $selectedIndex
                }
                $refreshAfter = $null
            }

            # Сверка списков доступа с одобренными — раз в две минуты (зовёт node).
            if ((Get-Date) -ge $script:accessGuardNext) {
                $guardBefore = $script:accessGuardLine
                try { Update-AccessGuardLine } catch { $script:accessGuardLine = Get-PanelText 'ps.access.check_error' @{ error = $_.Exception.Message } }
                if ($script:accessGuardLine -ne $guardBefore) { Show-InteractiveDashboard $rows $selectedIndex $notice }
            }

            # Сон и пробуждение. Запросы к Telegram уходят асинхронно, поэтому вызов
            # на каждом тике стоит доли миллисекунды: здесь только снятие готовых
            # ответов и постановка новых.
            # Сон и расписание — вспомогательные подсистемы. Их сбой не должен
            # закрывать пульт: иначе пустое исключение внутри пробы роняет всю
            # панель, и оператор остаётся без управления флотом из-за одного
            # неудачного сетевого запроса.
            # Включённые строки — один раз на тик: ими пользуются все подсистемы ниже.
            $activeRows = Get-ActiveRows $rows
            $sleepNotice = ''
            try { if (-not (Test-FleetPaused)) { $sleepNotice = Update-AgentSleep (Select-RowsNotHeldByPause $activeRows) } }
            catch { $sleepNotice = Get-PanelText 'ps.notice.sleep_failed' @{ error = $_.Exception.Message } }
            if ($sleepNotice) {
                $notice = $sleepNotice
                $refreshAfter = (Get-Date).AddMilliseconds(700)
            }

            # Лежащий с принятой работой: Telegram о ней уже не скажет. Строки — последнего прохода, а не экрана
            # ($rows): те меняются только вместе с подписью, и замок, давно отпущенный, остался бы в них занятым.
            try { if (-not (Test-FleetPaused) -and (Invoke-PendingWorkWake (Select-RowsNotHeldByPause (Get-ActiveRows $script:latestRows)))) { $refreshAfter = (Get-Date).AddMilliseconds(700) } }
            catch { $notice = Get-PanelText 'ps.notice.sleep_failed' @{ error = $_.Exception.Message } }

            # Расписание. Пересмотр раз в минуту — он читает транскрипты и зовёт node,
            # это дорого для тика цикла. Доставка проверяется на каждом тике: она
            # состоит из сравнений по памяти, пока доставлять нечего.
            if ((Get-Date) -ge $script:scheduleNextSweep -and -not (Test-FleetPaused)) {
                $script:scheduleNextSweep = (Get-Date).AddSeconds($scheduleSweepSeconds)
                $sweepNotice = ''
                try { $sweepNotice = Invoke-ScheduleSweep $activeRows }
                catch { $sweepNotice = Get-PanelText 'ps.notice.schedule_sweep_failed' @{ error = $_.Exception.Message } }
                if ($sweepNotice) { $notice = $sweepNotice }
            }
            # Таймеры панели: раз в 30 с — сообщить, кто спит, поднять к сроку, доставить
            # сессиям без слушателя и заодно убедиться, что планировщик жив.
            if ((Get-Date) -ge $script:panelTimersNextSync) {
                $script:panelTimersNextSync = (Get-Date).AddSeconds($panelTimersSyncSeconds)
                $timersNotice = ''
                try { $timersNotice = Invoke-PanelTimersSync $activeRows }
                catch { $timersNotice = Get-PanelText 'ps.notice.timers_failed' @{ error = $_.Exception.Message } }
                if ($timersNotice) { $notice = $timersNotice; $refreshAfter = (Get-Date).AddMilliseconds(700) }
            }
            if ((Get-Date) -ge $script:modelServerNextEnsure -and -not (Test-FleetPaused)) {
                $script:modelServerNextEnsure = (Get-Date).AddSeconds($modelServerEnsureSeconds)
                try { $null = Invoke-ModelServerEnsure; $script:modelServerLastError = '' }
                catch {
                    # Сбой сервера моделей пульт не закрывает и в каждой строке не повторяется.
                    $text = [string]$_.Exception.Message
                    if ($text -ne $script:modelServerLastError) { Write-SupervisorLog "model server: $text" }
                    $script:modelServerLastError = $text
                }
            }
            $deliveryNotice = ''
            try { if (-not (Test-FleetPaused)) { $deliveryNotice = Invoke-ScheduleDelivery $activeRows } }
            catch { $deliveryNotice = Get-PanelText 'ps.notice.schedule_delivery_failed' @{ error = $_.Exception.Message } }
            if ($script:consoleInputs.Count -gt 0) { Clear-AbandonedConsoleInputs $script:consoleInputs (Get-Date) }
            if ($script:timerInputs.Count -gt 0) {
                try { $injectNotice = Update-TimerConsoleInputs (Get-Date); if ($injectNotice) { $deliveryNotice = $injectNotice } }
                catch { $deliveryNotice = Get-PanelText 'ps.notice.timers_failed' @{ error = $_.Exception.Message } }
            }
            if ($deliveryNotice) {
                $notice = $deliveryNotice
                $refreshAfter = (Get-Date).AddMilliseconds(700)
            }

            # Событий процессов недостаточно: переход «работает → простаивает» не
            # порождает ни одного события Windows — агент просто перестаёт считать.
            # Поэтому пока хоть кто-то жив, состояние пересчитывается раз в 4 секунды.
            #
            # При включённом сне пересчёт нужен и когда живых нет вовсе: иначе спящий
            # флот замер бы на старой картинке, а разбуженный агент не появился бы в
            # таблице до первого нажатия клавиши.
            # Секретари — тоже: упавшего замечает только пересчёт, и он нужен даже когда
            # живых нет вовсе, а сон выключен.
            if (-not $refreshAfter -and ((Test-AnyRowOccupied $rows) -or
                    $script:sleepEnabled -or $script:schedulePending.Count -gt 0 -or $script:secretaryBots.Count -gt 0)) {
                $refreshAfter = (Get-Date).AddSeconds(4)
            }

            Receive-ShadowAnswer   # не ждёт: ответ берётся, когда готов

            # Пульс снимка: веб отличает живой супервизор от упавшего по свежести.
            if (((Get-Date) - $script:lastPublishAt).TotalSeconds -ge $statusHeartbeatSeconds) {
                Publish-PanelStatus $script:latestRows
            }
            if ($passFailedAt -and ((Get-Date) - $passFailedAt).TotalMinutes -ge 5) { Clear-SupervisorProblem 'pass'; $passFailedAt = $null }
        }
        catch {
            [void](Write-SupervisorProblem 'pass' 'ps.log.pass_failed' @{ error = "$($_.Exception.Message) $($_.InvocationInfo.PositionMessage)" })
            $passFailedAt = Get-Date
            $refreshAfter = (Get-Date).AddSeconds(4)
        }

        Start-Sleep -Milliseconds $tickMilliseconds
    }
}
finally {
    Stop-SupervisorShadow
    # Снимок без супервизора — ложь «всё как было»: убираем, веб покажет, что
    # супервизор не запущен.
    try { if ([IO.File]::Exists($script:statusPath)) { [IO.File]::Delete($script:statusPath) } } catch { }
    Get-EventSubscriber -ErrorAction SilentlyContinue | Where-Object {
        $_.SourceIdentifier -like "$eventPrefix*"
    } | Unregister-Event -ErrorAction SilentlyContinue
    Get-Event -ErrorAction SilentlyContinue | Where-Object {
        $_.SourceIdentifier -like "$eventPrefix*"
    } | Remove-Event -ErrorAction SilentlyContinue
    if ($claudePidWatcher) { $claudePidWatcher.Dispose() }
    if ($codexPidWatcher) { $codexPidWatcher.Dispose() }
}
