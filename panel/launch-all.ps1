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
. (Join-Path $PSScriptRoot 'agent-status.ps1')
$script:headless = [bool]$Headless
. (Join-Path $PSScriptRoot 'agent-instance.ps1')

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

# Панель обязана быть ровно одна (инцидент 03.10.2026). Второй экземпляр — не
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
# каталог агента -> с какого момента у живой сессии нет канала (Test-ChannelLossConfirmed)
$script:channelLostAt = @{}
$claudeModelChoices = @(
    [pscustomobject]@{ Id = 'claude-fable-5-1';  Label = 'Fable 5.1' }
    [pscustomobject]@{ Id = 'claude-opus-5-5';   Label = 'Opus 5.5' }
    [pscustomobject]@{ Id = 'claude-sonnet-5-5'; Label = 'Sonnet 5.5' }
)
# Подпись модели нужна на каждом проходе статуса по два раза на агента. Конвейер
# Where-Object | Select-Object в долгоживущем супервизоре дорожал со временем и к
# суткам работы съедал больше половины прохода (замер 10.12.2026) — поэтому словарь.
$claudeModelLabels = @{}
foreach ($choice in $claudeModelChoices) { $claudeModelLabels[$choice.Id] = [string]$choice.Label }

# Агенты Claude берутся из реестра, а не из списка в коде: репозиторий панели
# общий, а набор агентов у каждого свой. Codex по-прежнему находится по agent.json
# (ниже), секретарь — по secretary.json.
#
# Дефолтный каталог `telegram` по-прежнему не занимает никто: его молча берёт
# ЛЮБАЯ сессия Claude Code без TELEGRAM_STATE_DIR (панель в VSCode, сессия из
# соседнего проекта), и бот, живущий там, терял бы токен. Наблюдалось трижды
# (2026-08-01, 08-05, 08-07). Поэтому id агента — всегда своё имя каталога.
function Get-ClaudeBotsFromConfig($Config) {
    $bots = @()
    if (-not $Config) { return $bots }
    # Строки — по ведущему движка (console-core\engines.json); неизвестный движок супервизор не поднимает.
    foreach ($agent in @($Config.Agents | Where-Object { (Test-EngineKnown $_.Engine) -and (Get-EngineInfo $_.Engine).harness -eq 'claude' -and (Test-AgentId $_.Id) })) {
        # Каталог не определить (негодный проект в реестре) — сломан только этот агент: путей у
        # него нет, строка «закрыт», команды отвечают причиной (stateDirOrProblem в ядре).
        $found = Get-AgentStateDirOrProblem ([string](Get-EngineInfo $agent.Engine).id) $agent.Id $agent.Project
        $bots += [pscustomobject]@{
            Dir          = $agent.Id
            StateDir     = $found.StateDir
            Problem      = $found.Problem
            Purpose      = $agent.Purpose
            Role         = $(if ($agent.Role) { $agent.Role } else { $agent.Purpose })
            DefaultModel = $agent.DefaultModel
            Project      = $agent.Project
            Enabled      = [bool]$agent.Enabled
        }
    }
    return $bots
}
$claudeBots = @(Get-ClaudeBotsFromConfig $script:agentConfig)

# Реестр правит веб-панель, а пульт теперь работает неделями без перезапуска.
# Поэтому список агентов Claude и Codex перечитывается, когда config.json изменился:
# включённый в вебе агент становится запускаемым сразу, а не после рестарта.
# Проверка — одна дата файла раз в обход строк. Нечитаемый реестр (испорчен руками или
# пойман на полуслове) оставляет прежний список, но его дата запоминается: иначе каждая
# проверка команд (300 мс) считала бы реестр изменённым и переснимала все процессы машины.
# Причина — в журнал и строку панели один раз; следующая запись файла читается заново.
# Удалённый файл — тоже одна дата (MinValue), а не «изменился» на каждой проверке: дата
# отсутствующего файла у .NET — 1601 год, и с ней проверка снимала бы процессы трижды в секунду.
# Реестр, испорченный уже к запуску, читается первым проходом строк тем же путём: причина —
# в журнал, в строку панели — коротко.
function Get-RegistryStamp {
    $path = Get-AgentConsoleConfigPath
    try { if ([IO.File]::Exists($path)) { return [IO.File]::GetLastWriteTimeUtc($path) } }
    catch { }   # дата не читается — как нет файла: список агентов прежний
    return [DateTime]::MinValue
}
$script:registryNotice = ''
$script:registryStamp = $(if ($script:configNotice -and -not $script:agentConfig) { [DateTime]::MaxValue } else { Get-RegistryStamp })
function Test-RegistryChanged {
    return ((Get-RegistryStamp) -ne $script:registryStamp)
}
function Update-BotsFromRegistry {
    $path = Get-AgentConsoleConfigPath
    $stamp = Get-RegistryStamp
    if ($stamp -eq $script:registryStamp) { return }
    $script:registryStamp = $stamp
    # Файла нет — список прежний (как у нечитаемого): удалённый на ходу реестр не гасит флот.
    if ($stamp -eq [DateTime]::MinValue) { return }
    try { $config = Read-AgentConsoleConfig $path }
    catch {
        if (Write-SupervisorProblem 'registry' 'ps.log.registry_unreadable' @{ error = $_.Exception.Message }) {
            # В строке панели — коротко, без путей; причина целиком — в журнале.
            $script:registryNotice = Get-PanelText 'ps.notice.registry_unreadable'
            $script:publishedNotice = $script:registryNotice
        }
        return
    }
    Clear-SupervisorProblem 'registry'
    if ($script:registryNotice -and $script:publishedNotice -eq $script:registryNotice) { $script:publishedNotice = '' }
    $script:registryNotice = ''
    $script:agentConfig = $config
    $script:claudeBots = @(Get-ClaudeBotsFromConfig $config)
    $script:codexBots = @(Get-CodexBotsFromConfig $config)
}

$agentTabs = @()
$processSnapshot = $null

# Статус агента — это не «окно открыто», а что он делает прямо сейчас.
# Claude: занятость читаем из транскрипта сессии (.jsonl) — см. подробный разбор
# у Get-ClaudeAgentActivity. CPU для этого не годится: замер 2026-08-05 показал у
# простаивающих сессий фон до 0.22 ядра (перерисовка TUI) — по нему «работает»
# было бы у всех. Codex: у моста есть точный признак — activeTurnId в state.json.
$script:transcriptCache = @{}

# Проход статуса держит один снимок процессов от начала до конца: опрос системы
# стоит 0,1–0,3 с, и с полусекундным сроком долгий проход переснимал её по разу
# на агента — чем дольше проход, тем больше опросов. Срок удержания ограничен,
# чтобы оборванный ошибкой проход не заморозил снимок.
$script:processSnapshotHoldUntil = [DateTime]::MinValue
$script:lastGoodProcesses = $null   # последний удачный опрос: на случай сбоя WMI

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

function Get-ClaudeConfiguredModel([string]$Dir, [string]$DefaultModel) {
    # Как лаунчер (panel\agent-runtime.ps1): модель реестра главнее model.txt.
    if ($claudeModelChoices.Id -contains ([string]$DefaultModel).ToLowerInvariant()) { return ([string]$DefaultModel).ToLowerInvariant() }
    $modelFile = Join-Path $Dir 'model.txt'
    $model = $DefaultModel
    if (Test-Path -LiteralPath $modelFile) {
        $candidate = (Get-Content -LiteralPath $modelFile -Raw).Trim().ToLowerInvariant()
        if ($claudeModelChoices.Id -contains $candidate) { $model = $candidate }
    }
    return $model
}

function Get-ClaudeModelLabel([string]$Model) {
    $label = $claudeModelLabels[[string]$Model]
    if ($label) { return $label }
    return $Model
}

function Get-ClaudeTabTitle($Bot, [string]$Dir) {
    $model = Get-ClaudeConfiguredModel $Dir $Bot.DefaultModel
    return ("{0} — Claude {1}" -f $Bot.Purpose, (Get-ClaudeModelLabel $model))
}

# Строка консоли о запуске агента: «[запускаю] Claude / mail — роль».
function Get-StartupLine([string]$Tag, [string]$Provider, [string]$Name, [string]$Role = '') {
    $params = @{ tag = (Get-PanelText "ps.startup.tag.$Tag").PadRight(16); provider = $Provider; name = $Name; role = $Role }
    if ($Role) { return (Get-PanelText 'ps.startup.line' $params) }
    return (Get-PanelText 'ps.startup.line_short' $params)
}

function Add-AgentTab([string]$Title, [string]$Launcher, [string[]]$LauncherArguments = @()) {
    $script:agentTabs += [pscustomobject]@{
        Title             = $Title
        Launcher          = $Launcher
        LauncherArguments = @($LauncherArguments)
    }
}

# Агент обязан стартовать в ЧИСТОМ окружении, без переменных той сессии Claude,
# из которой запустили панель. Унаследованные CLAUDE_*/ANTHROPIC_* делают агента
# «дочерней сессией»: у него не сохраняется транскрипт и — что хуже — вообще не
# поднимается Telegram-канал, причём молча, без ошибки в логах MCP.
# Поймано исполнением: агент не поднимал канал четыре запуска подряд, а тот же
# launcher с вычищенным окружением поднял его сразу.
# Чистим здесь, в точке запуска: так это не зависит от того, кто запустил панель.
function Start-ScrubbedProcess([string]$FileName, [string]$Arguments, [switch]$NoWindow) {
    $startInfo = New-Object Diagnostics.ProcessStartInfo
    $startInfo.FileName = $FileName
    $startInfo.Arguments = $Arguments
    $startInfo.UseShellExecute = $false   # обязательно: иначе EnvironmentVariables игнорируется
    $startInfo.CreateNoWindow = [bool]$NoWindow
    foreach ($name in @($startInfo.EnvironmentVariables.Keys | Where-Object {
        $_ -like 'CLAUDE*' -or $_ -like 'ANTHROPIC*' -or $_ -eq 'MCP_TIMEOUT'
    })) {
        $startInfo.EnvironmentVariables.Remove($name) | Out-Null
    }
    return [Diagnostics.Process]::Start($startInfo)
}

# Аргумент для командной строки Windows (правила CommandLineToArgvW): в кавычках обратные
# косые перед кавычкой и в конце удваиваются — иначе `"C:\x y\"` съел бы закрывающую кавычку
# и склеился со следующим аргументом.
function ConvertTo-CommandLineArgument([string]$Value) {
    if ($Value -notmatch '[\s";]') { return $Value }
    $escaped = [regex]::Replace($Value, '(\\*)"', { param($m) $m.Groups[1].Value * 2 + '\"' })
    $escaped = [regex]::Replace($escaped, '(\\+)$', { param($m) $m.Groups[1].Value * 2 })
    return '"' + $escaped + '"'
}

# Запуск консольного процесса в ОТДЕЛЬНОМ окне.
#
# ProcessStartInfo не умеет CREATE_NEW_CONSOLE, а дочерний консольный процесс при
# UseShellExecute=$false НАСЛЕДУЕТ консоль родителя. Для панели это разрушительно:
# агент рисует свой полноэкранный интерфейс поверх пульта, а строки пульта лезут в
# диалог агента (инцидент 03.10.2026 — оператор увидел ровно это, открыл вторую
# панель и получил вдобавок конфликт служб секретаря).
#
# `cmd /c start` создаёт новое окно, и очистка окружения при этом сохраняется: cmd
# получает её от ProcessStartInfo и передаёт потомку по наследству.
# Заголовок окна обязателен: без него `start` примет за заголовок первый кавычный
# токен, то есть путь к powershell, и не запустит ничего.
#
# Строку разбирает cmd.exe, а в ней данные: имя каталога агента (у Codex старой схемы —
# любое имя папки), заголовок из свободного текста реестра. Поэтому КАЖДЫЙ знак, который
# cmd толкует сам (& | < > ^ ( ) " % !), экранируется «^» — в том числе кавычки: cmd не
# знает правил CommandLineToArgvW, и «\"» внутри аргумента переключил бы его режим кавычек,
# открыв «&» снаружи. Знак % после «^» не раскрывается (имени «PATH^» нет), «!» молчит при
# /v:off; /d — без команд AutoRun из реестра. Переводы строк — пробел: cmd оборвал бы на
# них строку.
function ConvertTo-CmdEscapedLine([string]$Line) {
    $flat = [regex]::Replace([string]$Line, '[\r\n]+', ' ')
    return [regex]::Replace($flat, '[()%!^"<>&|]', '^$0')
}

# Аргументы cmd.exe для запуска в своём окне. -SameConsole (/b) — только для проверки:
# тот же разбор строки, но без нового окна.
function Get-ConsoleStartArguments([string]$FileName, [string]$Arguments, [string]$Title, [switch]$SameConsole) {
    $safeTitle = ([string]$Title) -replace '"', "'"
    $inner = ('start "{0}"{1} {2} {3}' -f $safeTitle, $(if ($SameConsole) { ' /b' } else { '' }), (ConvertTo-CommandLineArgument $FileName), $Arguments)
    return ('/d /v:off /c ' + (ConvertTo-CmdEscapedLine $inner))
}

function Start-ScrubbedConsoleProcess([string]$FileName, [string]$Arguments, [string]$Title) {
    # cmd.exe — из System32 полным путём, а не по ComSpec: переменную окружения задаёт кто угодно.
    return Start-ScrubbedProcess (Join-Path ([Environment]::SystemDirectory) 'cmd.exe') (Get-ConsoleStartArguments $FileName $Arguments $Title)
}

# Секретарь — служба без интерфейса, поэтому идёт без окна. Раньше он открывался
# вкладкой терминала, и сторож секретарей (secretary-watch.ps1) поднимал его снова
# каждый раз, когда человек закрывал окно: окно «вылезало» само, даже при закрытой
# панели (07.11.2026). Ход переписки пишет лаунчер в bridge.log каталога.
function Start-SecretaryHidden([string]$Dir) {
    $startInfo = New-Object Diagnostics.ProcessStartInfo
    $startInfo.FileName = 'powershell.exe'
    $startInfo.Arguments = (@('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', $secretaryLauncher, '-AgentDir', $Dir, '-Background') |
        ForEach-Object { ConvertTo-CommandLineArgument ([string]$_) }) -join ' '
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    foreach ($name in @($startInfo.EnvironmentVariables.Keys | Where-Object {
        $_ -like 'CLAUDE*' -or $_ -like 'ANTHROPIC*' -or $_ -eq 'MCP_TIMEOUT'
    })) {
        $startInfo.EnvironmentVariables.Remove($name) | Out-Null
    }
    return [Diagnostics.Process]::Start($startInfo)
}

# --- Консоли внутри Liver ---------------------------------------------------------
# Режим консолей — поле consoles в settings.json панели: 'liver' — агент в консоли внутри
# окна Liver (держатель console-host\start.mjs), иначе — вкладка Windows Terminal, как раньше.
$consoleHostStart = Join-Path $repoRoot 'console-host\start.mjs'

function Get-ConsolesMode {
    $path = Join-Path (Get-AgentConsoleHome) 'settings.json'
    try {
        if (Test-Path -LiteralPath $path) {
            $mode = [string]((Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json).consoles)
            if ($mode -eq 'liver') { return 'liver' }
        }
    } catch { }
    return 'terminal'
}

# Вид агента для держателя — по лаунчеру вкладки; команду держатель строит сам.
function Get-ConsoleHolderTarget($Tab) {
    $arguments = @($Tab.LauncherArguments)
    if ($arguments.Count -ne 2) { return $null }
    $kind = switch ([string]$Tab.Launcher) {
        $claudeLauncher { 'claude' }
        $codexLauncher { 'codex' }
        $codexLegacyLauncher { 'codex-legacy' }
        default { $null }
    }
    if (-not $kind) { return $null }
    $expected = if ($kind -eq 'codex-legacy') { '-AgentDir' } else { '-AgentId' }
    if ([string]$arguments[0] -ne $expected) { return $null }
    return [pscustomobject]@{ Kind = $kind; Agent = [string]$arguments[1] }
}

# Каталог держателя — как consoleDir в console-host\start.mjs.
function Get-ConsoleHolderDir([string]$Kind, [string]$Agent) {
    $name = $Agent
    if ($Kind -eq 'codex-legacy') {
        $sha = [Security.Cryptography.SHA256]::Create()
        try {
            # Как path.resolve в Node: без косой черты в конце (кроме корня диска).
            $full = [IO.Path]::GetFullPath($Agent)
            if ($full.Length -gt 3) { $full = $full.TrimEnd('\') }
            $bytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($full.ToLowerInvariant()))
        } finally { $sha.Dispose() }
        $name = (-join ($bytes | ForEach-Object { $_.ToString('x2') })).Substring(0, 16)
    }
    return Join-Path (Get-AgentConsoleHome) ('runtime\consoles\{0}-{1}' -f $Kind, $name)
}

function Test-ConsoleHolderCommandLine([string]$CommandLine) {
    return $CommandLine.ToLowerInvariant().Contains($consoleHostStart.ToLowerInvariant())
}

# Запуск в держателе. 'started' — держатель работает (или уже работал); 'failed' — точно НЕ
# запущен (нет node или библиотек, неверные аргументы), можно открыть вкладку; 'unknown' —
# ответа не дождались: вкладку НЕ открываем, иначе вышла бы вторая копия (ДУБЛЬ).
function Start-ConsoleHolder($Tab, [int]$TimeoutSeconds = 20) {
    $target = Get-ConsoleHolderTarget $Tab
    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $target -or -not $node -or -not (Test-Path -LiteralPath $consoleHostStart)) { return 'failed' }
    $statusFile = Join-Path (Get-ConsoleHolderDir $target.Kind $target.Agent) 'holder.json'
    $arguments = @($consoleHostStart, '--kind', $target.Kind, '--agent', $target.Agent, '--title', [string]$Tab.Title)
    $commandLine = (@($arguments | ForEach-Object { ConvertTo-CommandLineArgument ([string]$_) }) -join ' ')
    try { $process = Start-ScrubbedProcess $node.Source $commandLine -NoWindow }
    catch { return 'failed' }
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        # Запущен — когда файл состояния написал ИМЕННО этот процесс: файл от прежнего,
        # убитого держателя лежит и раньше и ничего не значит.
        if (Test-Path -LiteralPath $statusFile) {
            $holderPid = $null
            try { $holderPid = (Get-Content -LiteralPath $statusFile -Raw -Encoding UTF8 | ConvertFrom-Json).pid } catch { }
            if ($holderPid -eq $process.Id) { return 'started' }
        }
        if ($process.HasExited) {
            # 2 — аргументы, 3 — библиотеки, 5 — канал или псевдоконсоль: до запуска агента.
            # 4 — держатель уже работает. Прочее — агент запускался и вышел сам (отказ
            # лаунчера): вкладка его не спасёт.
            if ($process.ExitCode -in @(2, 3, 5)) { return 'failed' }
            return 'started'
        }
        Start-Sleep -Milliseconds 200
    }
    return 'unknown'
}

function Start-AgentTabs([object[]]$Tabs) {
    if ($Tabs.Count -eq 0) { return }

    # Пока в глобальном кэше CLI висит вердикт «нужна авторизация», плагин-канал
    # не стартует ни у одного агента — даже с валидным токеном (см.
    # channel-plugin.ps1). Снимаем вето ПЕРЕД запуском: после старта сессии
    # поздно, повторную попытку CLI не делает.
    $veto = Clear-ChannelPluginAuthVeto -CachePath $mcpAuthCachePath
    switch ($veto.Status) {
        'cleared' { Write-Host (Get-PanelText 'ps.channel.veto_cleared' @{ servers = ($veto.Removed -join ', ') }) -ForegroundColor DarkGray }
        'reset'   { Write-Host (Get-PanelText 'ps.channel.cache_reset') -ForegroundColor DarkGray }
        'failed'  { Write-Host (Get-PanelText 'ps.channel.veto_failed' @{ error = $veto.Error }) -ForegroundColor Yellow }
    }

    # В режиме «В окне Liver» окно на экране владельца само не открывается никогда: держатель
    # не поднялся — агент не запущен, причина — в строке пульта. Вкладку Windows Terminal
    # владелец выбирает сам в «Настройках» (tests/Test-ConsoleHolder.ps1).
    if ((Get-ConsolesMode) -eq 'liver') {
        foreach ($tab in $Tabs) {
            $result = Start-ConsoleHolder $tab
            if ($result -eq 'failed') {
                Write-Host (Get-PanelText 'ps.console.holder_failed' @{ title = [string]$tab.Title }) -ForegroundColor Yellow
            }
        }
        return
    }

    $terminal = Get-Command wt.exe -ErrorAction SilentlyContinue
    if ($terminal) {
        # Постоянное имя окна гарантирует, что запуск из панели управления
        # добавляет вкладку к остальным агентам, а не в последнее активное окно.
        # Если такого окна ещё нет, Windows Terminal создаст его автоматически.
        $terminalArgs = @('-w', $agentWindowName)
        $firstTab = $true

        foreach ($tab in $Tabs) {
            if (-not $firstTab) { $terminalArgs += ';' }
            $firstTab = $false
            $terminalArgs += @(
                'new-tab',
                '--title', [string]$tab.Title,
                '--suppressApplicationTitle',
                'powershell.exe',
                '-NoProfile',
                '-ExecutionPolicy', 'Bypass',
                '-File', [string]$tab.Launcher
            )
            $terminalArgs += @($tab.LauncherArguments)
        }

        $commandLine = (@($terminalArgs | ForEach-Object { ConvertTo-CommandLineArgument ([string]$_) }) -join ' ')
        try {
            $process = Start-ScrubbedProcess $terminal.Source $commandLine
            # Булев результат WaitForExit читается ОБЯЗАТЕЛЬНО: обращение к ExitCode
            # живого процесса бросает, а бросок здесь уводил в запасной путь и
            # поднимал агента ВТОРЫМ экземпляром — те самые «ДУБЛЬ xN», дерущиеся
            # за один токен.
            $exited = $process.WaitForExit(15000)
            if (-not $exited) {
                # wt ещё жив — значит окно создано и передача принята. Запасной путь
                # тут запрещён: он добавил бы второй экземпляр того же агента.
                Write-Host (Get-PanelText 'ps.wt.timeout') -ForegroundColor DarkGray
                return
            }
            if ($process.ExitCode -eq 0) { return }
            Write-Host (Get-PanelText 'ps.wt.exit_code' @{ code = $process.ExitCode }) -ForegroundColor Yellow
        }
        catch {
            Write-Host (Get-PanelText 'ps.wt.failed' @{ error = $_.Exception.Message }) -ForegroundColor Yellow
        }
        Write-Host (Get-PanelText 'ps.wt.fallback') -ForegroundColor Yellow
    }

    foreach ($tab in $Tabs) {
        $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', [string]$tab.Launcher)
        $arguments += @($tab.LauncherArguments)
        $commandLine = (@($arguments | ForEach-Object { ConvertTo-CommandLineArgument ([string]$_) }) -join ' ')
        Start-ScrubbedConsoleProcess 'powershell.exe' $commandLine ([string]$tab.Title) | Out-Null
    }
}

# Сессии агента ищем по launcher'у в командной строке окна, а НЕ по bot.pid.
# bot.pid принадлежит Telegram-плагину и переписывается новым запуском: когда для
# одного каталога открыты две сессии, вторая отбирает у первой плагин, и по
# bot.pid видна только одна — вторая остаётся жить невидимой, дерётся за токен и
# пишет в тот же транскрипт. Так и случалось на деле.
function Get-ClaudeLauncher([string]$Name) { return $claudeLauncher }

# Лаунчер у всех агентов Claude один, поэтому сессия узнаётся по паре «лаунчер +
# -AgentId <id>». id сравнивается целым словом: иначе telegram-x совпал бы с
# telegram-x-seo, и панель приписала бы одному агенту сессию другого.
function Test-ClaudeLauncherCommandLine([string]$CommandLine, [string]$Name, [string[]]$LegacyLaunchers) {
    $line = $CommandLine.ToLowerInvariant()
    if ($line.Contains($claudeLauncher.ToLowerInvariant()) -and
        $line -match ('-agentid\s+"?{0}"?(\s|$)' -f [regex]::Escape($Name.ToLowerInvariant()))) { return $true }
    foreach ($legacy in $LegacyLaunchers) { if ($line.Contains($legacy)) { return $true } }
    return $false
}

function Get-ClaudeAgentInfo([string]$Dir) {
    $snapshot = Get-ProcessSnapshot
    $name = Split-Path $Dir -Leaf
    # Сессии, поднятые старыми launcher'ами (по файлу на бота — в репозитории
    # или, ещё раньше, в каталоге состояния), продолжают жить после переезда на
    # реестр. Без этих вариантов панель сочла бы их закрытыми и подняла бы вторую
    # копию поверх живой — два потребителя одного токена.
    $legacyLaunchers = @(
        (Join-Path $repoRoot "agents\claude\$name\launch.ps1").ToLowerInvariant(),
        (Join-Path $Dir 'launch.ps1').ToLowerInvariant()
    )

    $sessions = @()
    foreach ($process in $snapshot.ById.Values) {
        # Режим «сессия на чат»: под лаунчером живёт не claude, а роутер чатов, и уже он
        # держит сессии чатов дочерними процессами (docs/ЧАТЫ.md).
        $isRouter = ($process.Name -eq 'node.exe' -and [string]$process.CommandLine -match 'claude-router[\\/]router\.mjs')
        if ($process.Name -ne 'claude.exe' -and -not $isRouter) { continue }
        $window = $snapshot.ById[[int]$process.ParentProcessId]
        if (-not $window -or $window.Name -ne 'powershell.exe' -or -not $window.CommandLine) { continue }
        if (-not (Test-ClaudeLauncherCommandLine $window.CommandLine $name $legacyLaunchers)) { continue }

        # Заголовок вкладки задаёт Windows Terminal (--title --suppressApplicationTitle).
        # Сессия вне терминала показывает своё имя сама — так и появляется «Claude Code».
        # Консоль внутри Liver — тоже «во вкладке»: её держатель (node console-host\start.mjs)
        # узнаётся по командной строке, а не по pid из файла (pid переиспользуются).
        $inTab = $false
        $inLiver = $false
        $cursor = $window
        for ($depth = 0; $depth -lt 4 -and $cursor; $depth++) {
            $up = $snapshot.ById[[int]$cursor.ParentProcessId]
            if (-not $up) { break }
            if ($up.Name -eq 'WindowsTerminal.exe') { $inTab = $true; break }
            if ($up.Name -eq 'node.exe' -and (Test-ConsoleHolderCommandLine ([string]$up.CommandLine))) { $inTab = $true; $inLiver = $true; break }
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
        $pidFile = Join-Path $Dir 'bot.pid'
        $ownerPid = 0
        if (Test-Path -LiteralPath $pidFile) {
            $rawPid = (Get-Content -LiteralPath $pidFile -Raw).Trim()
            if ($rawPid -match '^\d+$') {
                $plugin = $snapshot.ById[[int]$rawPid]
                if ($plugin -and $plugin.Name -eq 'bun.exe') {
                    $cursor = $plugin
                    for ($depth = 0; $depth -lt 6 -and $cursor; $depth++) {
                        $up = $snapshot.ById[[int]$cursor.ParentProcessId]
                        if (-not $up) { break }
                        if ($up.Name -eq 'claude.exe') { $ownerPid = [int]$up.ProcessId; break }
                        $cursor = $up
                    }
                }
            }
        }
        $primary = $sessions | Where-Object { [int]$_.Process.ProcessId -eq $ownerPid } | Select-Object -First 1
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
# реже раза в 10 с). Принимается, только если его записал ЭТОТ процесс и недавно: статус
# мёртвого или зависшего роутера выдавал бы чаты за живые.
function Read-ChatRouterStatus([string]$Dir, [int]$ProcessId, $Engine = $null) {
    $path = Get-EngineRouterStatusPath $Dir $Engine
    if (-not [IO.File]::Exists($path)) { return $null }
    try { $status = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) | ConvertFrom-Json } catch { return $null }
    if ([int]$status.pid -ne $ProcessId) { return $null }
    $updated = [datetime]::MinValue
    if (-not [datetime]::TryParse([string]$status.updatedAt, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind, [ref]$updated)) { return $null }
    if (((Get-Date).ToUniversalTime() - $updated.ToUniversalTime()).TotalSeconds -gt 60) { return $null }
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

# «Простаивает» бывает двух разных природ, и оператору важно их различать:
# агент закончил работу — или его оборвало ошибкой API посреди задачи. Во втором
# случае в транскрипт дописана запись assistant с isApiErrorMessage=true, и после
# неё нет ничего содержательного: сессия жива, но стоит и ждёт человека.
. (Join-Path $PSScriptRoot 'agent-activity.ps1')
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
$script:activityCache = @{}
$script:wakeState = @{}
$wakeMaxAttempts = 3
$wakeCooldownSeconds = 90

function Get-ClaudeAgentActivity([string]$Dir) {
    $transcript = Get-AgentTranscriptPath $Dir
    if (-not $transcript) { return [pscustomobject]@{ Busy = $false; Stall = $null } }
    $item = Get-Item -LiteralPath $transcript -ErrorAction SilentlyContinue
    if (-not $item) { return [pscustomobject]@{ Busy = $false; Stall = $null } }

    # Разбор JSON стоит дорого, а между тиками файл обычно не меняется.
    $key = '{0}|{1}' -f $item.Length, $item.LastWriteTimeUtc.Ticks
    $cached = $script:activityCache[$Dir]
    if ($cached -and $cached.Key -eq $key) { return $cached.Activity }

    $activity = Get-TranscriptActivity $transcript
    # Обрыв ошибкой API может быть исчерпанным лимитом подписки. Это и его срок разбирает
    # node (console-core/transcript-activity.mjs limit) — один разбор на обе панели. Вызов
    # редкий: только при новой записи транскрипта, которая к тому же обрыв.
    if ($activity.Stall -and [string]$activity.StallKind -eq 'transient') {
        $limit = Get-ClaudeTranscriptLimit $transcript
        if ($limit) { $activity = [pscustomobject]@{ Busy = $false; Stall = $activity.Stall; StallKind = 'limit'; Limit = $limit } }
    }
    $script:activityCache[$Dir] = [pscustomobject]@{ Key = $key; Activity = $activity }
    return $activity
}

# Лимит подписки Claude по хвосту транскрипта: {at, until} или $null.
function Get-ClaudeTranscriptLimit([string]$Transcript) {
    $script = Join-Path $repoRoot 'console-core\transcript-activity.mjs'
    try { $answer = [string](@(& node $script limit $Transcript 2>$null) -join '').Trim() }
    catch { return $null }
    if (-not $answer -or $answer -eq 'null') { return $null }
    try { return ($answer | ConvertFrom-Json) } catch { return $null }
}

# Действует ли лимит подписки {at, until}: до срока; срок неизвестен — 6 часов после отказа
# (UNKNOWN_LIMIT_MS в console-core/usage-limit.mjs). Срок прошёл — это уже обычный обрыв.
function Test-UsageLimitActive($Limit, [datetime]$Now = (Get-Date)) {
    if (-not $Limit) { return $false }
    $until = ConvertTo-UtcStamp $Limit.until
    if ($until) { return ($until -gt $Now.ToUniversalTime()) }
    $at = ConvertTo-UtcStamp $Limit.at
    if ($at) { return (($Now.ToUniversalTime() - $at).TotalHours -lt 6) }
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
    $candidates = @($Rows | Where-Object { (Get-RowEngine $_).wake -and ((-not $_.ApiStall) -or (Test-RowAlive $_)) })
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
        if ([IO.File]::Exists($path) -and (New-Object IO.FileInfo $path).Length -gt 1MB) { Move-Item -LiteralPath $path -Destination "$path.1" -Force }
        [IO.File]::AppendAllText($path, ('{0} {1}{2}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $Text, [Environment]::NewLine), (New-Object Text.UTF8Encoding $false))
    }
    catch { }   # журнал вспомогательный: его сбой не должен ронять пульт
}

# Повторяющаяся неполадка (не пишется снимок, не сохраняется расписание, не читается
# реестр) — в журнал один раз на тему и вид сбоя (ключ словаря), а не на каждом тике: текст
# ошибки сравнивать нельзя, в нём бывают имена временных файлов. Тема снимается
# Clear-SupervisorProblem, когда снова работает: следующий сбой будет записан заново.
# Журнал — по-русски, как все журналы; ключ словаря — тот же, что видит панель.
$script:supervisorProblems = @{}
function Write-SupervisorProblem([string]$Topic, [string]$Key, [hashtable]$Params = @{}) {
    if ($script:supervisorProblems[$Topic] -eq $Key) { return $false }
    $script:supervisorProblems[$Topic] = $Key
    Write-SupervisorLog (Get-PanelText $Key $Params -Lang 'ru')
    return $true
}
function Clear-SupervisorProblem([string]$Topic) { $script:supervisorProblems.Remove($Topic) }

# Сторож секретарей (решение — secretary-watch.ps1, покрыто Test-SecretaryWatch.ps1).
# Подъём — тем же путём, что «Запустить»: Start-AgentFromRow (замок, доступ, вкладка).
$script:secretaryWatch = @{}
$secretaryReviveMax = 3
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
        # Строка могла устареть: живая копия или держатель замка — не поднимать второй.
        $script:processSnapshot = $null
        if ((Get-SecretaryProcess ([string]$row.Dir)) -or (Test-AgentInstanceLockHeld ([string]$row.Dir))) { continue }
        $attempt = Set-SecretaryRevived -State $script:secretaryWatch -Dir ([string]$row.Dir) -Now $now
        try {
            Start-AgentFromRow $row
            $events += @{ Key = 'ps.notice.secretary.reviving'; Params = @{ bot = $row.Бот; attempt = $attempt; max = $secretaryReviveMax } }
        }
        catch { $events += @{ Key = 'ps.notice.secretary.revive_failed'; Params = @{ bot = $row.Бот; attempt = $attempt; max = $secretaryReviveMax; error = $_.Exception.Message } } }
    }
    foreach ($event in $events) { Write-SupervisorLog (Get-PanelText $event.Key $event.Params -Lang 'ru') }
    return (@($events | ForEach-Object { Get-PanelText $_.Key $_.Params }) -join ' ')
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

# Неодобренные изменения доступа и выключенная 2FA — строкой в панели. Сверка —
# console-core\guard-cli.mjs status (node, ~0.1 с), поэтому раз в две минуты.
$script:accessGuardLine = ''
$script:accessGuardAlarm = $false
# Агенты, которых лаунчер не поднимет из-за списка доступа: «вид:id» -> состояние.
# Строка таблицы показывает их как access-blocked, а запуск отказывает сразу.
$script:accessBlocked = @{}
$script:accessGuardNext = [datetime]::MinValue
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
# Сразу, до первой таблицы: строки неодобренных агентов — «ДОСТУП НЕ ОДОБРЕН», а не «закрыт».
try { Update-AccessGuardLine -Force } catch { }

# Codex-агенты не перечисляются здесь вручную. Любая включённая папка первого
# уровня с agent.json автоматически становится участником общего запуска.
# Агенты-секретари: каталог состояния с настройками (в них токен, поэтому вне
# репозитория). Их может быть несколько — по одному на аккаунт.
$secretaryBots = @()
if (Test-Path -LiteralPath $secretaryRoot) {
    Get-ChildItem -LiteralPath $secretaryRoot -Directory | ForEach-Object {
        if (-not (Test-Path -LiteralPath (Join-Path $_.FullName 'secretary.json'))) { return }
        $secretaryBots += [pscustomobject]@{
            Dir   = $_.FullName
            Name  = $_.Name
            Role  = ''   # подпись — на языке панели, в строке таблицы
            Title = "Секретарь — $($_.Name)"
        }
    }
}

# Список агентов Codex — функцией, а не разовым обходом при старте: реестр правит
# веб-панель, а супервизор работает неделями. Новый, включённый и выключенный в
# вебе агент Codex обязан появиться и исчезнуть в пульте так же сразу, как агент
# Claude (Update-BotsFromRegistry вызывает её при смене config.json).
function Get-CodexBotsFromConfig($Config) {
    # Агенты Codex реестра: модель, ступень и проект — из реестра, каталог состояния —
    # %USERPROFILE%\.codex\channels\<id>, лаунчер — общий, по id.
    $bots = @()
    # Копия: ниже $config (agent.json старой схемы) — та же переменная, PowerShell регистр не различает.
    $registry = $Config
    $registeredCodexIds = @{}
    if ($Config) {
        foreach ($agent in @($Config.Agents | Where-Object { (Test-EngineKnown $_.Engine) -and (Get-EngineInfo $_.Engine).harness -eq 'codex' -and (Test-AgentId $_.Id) })) {
            $registeredCodexIds[$agent.Id] = $true
            $found = Get-AgentStateDirOrProblem ([string](Get-EngineInfo $agent.Engine).id) $agent.Id $agent.Project
            # То же решение, что примет лаунчер (Get-CodexIsolationPlan): изолировать
            # есть от кого, а нечем — агент не поднимется, и строка обязана это сказать.
            $isolationProblem = ''
            if (-not $found.Problem) { try {
                $isolationPlan = Get-CodexIsolationPlan $Config $agent.Id
                if ($isolationPlan.Problems.Count -gt 0 -and -not $agent.AllowNoIsolation) { $isolationProblem = ($isolationPlan.Problems -join '; ') }
            }
            catch { $isolationProblem = $_.Exception.Message } }
            $bots += [pscustomobject]@{
                Dir        = $found.StateDir
                Problem    = $found.Problem
                Name       = $agent.Id
                Role       = $(if ($agent.Role) { $agent.Role } else { $agent.Purpose })
                Engine     = [string](Get-EngineInfo $agent.Engine).id
                Title      = ('{0} — {1} {2}' -f $agent.Purpose, (Get-EngineDisplayLabel (Get-EngineInfo $agent.Engine)), $agent.DefaultModel)
                ModelLabel = $agent.DefaultModel
                Effort     = $agent.Effort
                Enabled    = [bool]$agent.Enabled
                Project    = $agent.Project
                Launcher   = $codexLauncher
                Arguments  = @('-AgentId', [string]$agent.Id)
                Registry   = $true
                GuardKey   = ('codex-registry:{0}' -f $agent.Id)
                IsolationProblem = $isolationProblem
            }
        }
    }
    # Старая схема: любая включённая папка первого уровня с agent.json, которой ещё нет
    # в реестре. Перенесённого агента по прежнему agent.json больше не показываем —
    # иначе одна папка была бы двумя строками и двумя потребителями токена.
    if (Test-Path -LiteralPath $codexRoot) {
        Get-ChildItem -LiteralPath $codexRoot -Directory | ForEach-Object {
            if ($registeredCodexIds[$_.Name]) { return }
            $configFile = Join-Path $_.FullName 'agent.json'
            if (Test-Path -LiteralPath $configFile) {
                try {
                    $config = Get-Content -LiteralPath $configFile -Raw -Encoding UTF8 | ConvertFrom-Json
                    if ($config.enabled -ne $false) {
                        $purpose = if ($config.tabTitle) { [string]$config.tabTitle } elseif ($config.name) { [string]$config.name } else { $_.Name }
                        $modelLabel = if ($config.modelLabel) { [string]$config.modelLabel } elseif ($config.model) { [string]$config.model } else { 'Codex' }
                        # Ступень рассуждения видна в таблице: иначе ответ на вопрос
                        # «на каком усилии сейчас работает Codex» приходится искать в
                        # agent.json руками.
                        $effortLabel = if ($config.effort) { [string]$config.effort } else { 'high' }
                        $bots += [pscustomobject]@{
                            Dir  = $_.FullName
                            Name = $(if ($config.name) { [string]$config.name } else { $_.Name })
                            Role = $(if ($config.role) { [string]$config.role } else { Get-PanelText 'ps.codex.default_role' })
                            Title = "$purpose — Codex $modelLabel"
                            ModelLabel = $modelLabel
                            Effort = $effortLabel
                            Enabled = $true
                            Project = (Get-OutsideAgentProject $registry $config 'workspace')
                            Launcher = $codexLegacyLauncher
                            Arguments = @('-AgentDir', [string]$_.FullName)
                            Registry = $false
                            GuardKey = ('codex:{0}' -f $_.Name)
                        }
                    }
                }
                catch {
                    Write-Host (Get-PanelText 'ps.startup.agent_json_error' @{ name = $_.Name; error = $_.Exception.Message }) -ForegroundColor Red
                }
            }
        }
    }
    return $bots
}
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
$startupSecretaries = @($(if (-not $Once) { $secretaryBots | Where-Object { -not (Test-SecretaryOperatorStop $_.Dir) } }))
$startupCandidates = @()
foreach ($bot in $startupClaude) {
    $dir = $bot.StateDir
    if (-not (Test-Path -LiteralPath (Get-ClaudeLauncher $bot.Dir))) { continue }
    if ((Get-ClaudeBotProcess $dir) -or (Test-AgentInstanceLockHeld $dir)) { continue }
    $startupCandidates += [pscustomobject]@{ Kind = 'Claude'; Bot = $bot }
}
foreach ($bot in $startupCodex) {
    if (-not (Test-Path -LiteralPath $bot.Launcher)) { continue }
    if ((Get-CodexBotProcess $bot.Dir) -or (Test-AgentInstanceLockHeld $bot.Dir)) { continue }
    $startupCandidates += [pscustomobject]@{ Kind = 'Codex'; Bot = $bot }
}
foreach ($bot in $startupSecretaries) {
    if (-not (Test-Path -LiteralPath $secretaryLauncher)) { continue }
    if ((Get-SecretaryProcess $bot.Dir) -or (Test-AgentInstanceLockHeld $bot.Dir)) { continue }
    $startupCandidates += [pscustomobject]@{ Kind = 'Секретарь'; Bot = $bot; AlwaysOn = $true }
}
$startupChosen = @(Select-StartupLaunchSet $startupCandidates $script:sleepEnabled $startupLaunchLimit)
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
# Простаивающий агент стоит столько же памяти, сколько работающий (~640 МБ,
# замер 02.09.2026), поэтому держать его поднятым «про запас» дорого. В режиме
# сна агент выключен полностью, а панель следит за его ботом через
# getWebhookInfo и поднимает агента, когда оператору есть что ему сказать.
#
# Почему именно getWebhookInfo, а не getUpdates, — разобрано в agent-sleep.ps1:
# опрос через getUpdates отобрал бы канал у работающего агента и съел бы то
# самое сообщение, ради которого агента будят.

$sleepIdleMinutes = 30      # столько простоя до засыпания
$sleepProbeSeconds = 10     # как часто спрашивать Telegram про спящего
$sleepWakeCooldown = 90     # выдержка после подъёма, чтобы не поднять второй экземпляр
$sleepMaxProbes = 8         # сколько запросов держим в воздухе одновременно
$script:agentTokens = @{}
$script:probeFailed = @{}

# HttpClient, а не Invoke-RestMethod: запрос обязан быть асинхронным. Панель —
# однопоточный цикл с тиком в доли секунды, и синхронный запрос к Telegram (60-270 мс, а при
# обрыве связи до 15 с) заморозил бы клавиши ровно настолько же.
$script:sleepHttp = [System.Net.Http.HttpClient]::new()
$script:sleepHttp.Timeout = [TimeSpan]::FromSeconds(15)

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

# Токен читается с диска один раз: файл не меняется, пока оператор не заведёт
# бота заново. Пустой перечитывается каждый раз — иначе только что заведённый
# токен не подхватился бы до перезапуска панели.
# Токена нет — файл перечитывается не чаще раза в минуту: спрашивают о нём на каждом
# тике цикла, и без этого агент без токена стоил бы чтения с диска несколько раз в секунду.
$script:agentTokenMissAt = @{}
function Get-AgentToken([string]$Dir) {
    if ($script:agentTokens.ContainsKey($Dir) -and $script:agentTokens[$Dir]) { return $script:agentTokens[$Dir] }
    $missAt = $script:agentTokenMissAt[$Dir]
    if ($missAt -and ((Get-Date) - $missAt).TotalSeconds -lt 60) { return '' }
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
    if (-not $script:sleepEnabled) { return 'closed' }
    if (-not (Get-AgentToken $Dir)) { return 'closed' }
    # Сбой пробы прячется от оператора только вместе с самим сном: спящий агент,
    # которого не удаётся спросить, выглядел бы обычным спящим и не проснулся бы
    # никогда. Это ровно тот случай, когда одинаковый вид на разных исходах вреден.
    if ($script:probeFailed[$Dir]) { return 'sleep-probe-failed' }
    return 'sleeping'
}

# Сессия Claude жива, а канал не поднялся: это «без канала» — или сессия стоит в
# диалоге доверия к папке (MCP-серверы, и с ними Telegram-плагин, Claude Code
# поднимает только после ответа). Экран чужой консоли не прочитать, поэтому
# признак — факт из .claude.json: рабочая папка проекта не отмечена доверенной.
# Лаунчер отмечает её перед каждым запуском, так что признак горит лишь тогда,
# когда отметка не легла. Узел спрашиваем не чаще раза в 30 секунд на агента:
# цикл панели тикает несколько раз в секунду. Не узнали (нет node, файла) — «без канала», как прежде.
$script:trustProbe = @{}
function Test-ClaudeTrustPromptLikely([string]$AgentId) {
    $cached = $script:trustProbe[$AgentId]
    if ($cached -and ((Get-Date) - $cached.At).TotalSeconds -lt 30) { return $cached.Untrusted }
    $answer = ''
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { $answer = [string](@(& node (Join-Path $PSScriptRoot '..\console-core\workspace-trust.mjs') check --agent $AgentId 2>$null) -join '').Trim() }
    catch { $answer = '' }
    finally { $ErrorActionPreference = $savedPreference }
    $untrusted = ($answer -eq 'false')
    $script:trustProbe[$AgentId] = @{ At = (Get-Date); Untrusted = $untrusted }
    return $untrusted
}

# Переходник к автомату из agent-sleep.ps1. Здесь остаются только настоящие
# побочные действия — запрос к Telegram, запуск и остановка агента; сам порядок
# решений живёт в модуле, потому что его надо проверять исполнением.
$script:sleepState = New-SleepState
$script:sleepConfig = @{
    IdleMinutes  = $sleepIdleMinutes
    OutdatedIdleMinutes = 5   # console-core\agent-code.mjs, OUTDATED_IDLE_MINUTES
    ProbeSeconds = $sleepProbeSeconds
    Cooldown     = $sleepWakeCooldown
    MaxProbes    = $sleepMaxProbes
    TimersTtlMinutes = 5
}
$script:sleepActions = @{
    IsAlive   = { param($row) Test-RowAlive $row }
    GetToken  = { param($dir) Get-AgentToken $dir }
    StopAgent = { param($row) Stop-AgentFromRow $row -Drain }
    StartAgent = { param($row) Start-AgentFromRow $row }
    HasBackgroundWork = {
        param($row)
        $pidValue = [int]$row.ProcessId
        if ($pidValue -le 0) { return $false }
        return (@(Get-BackgroundWorkProcesses $pidValue (Get-AgentProcessSnapshotTable)).Count -gt 0)
    }
    GetTimers = {
        param($row)
        if ((Get-RowEngine $row).harness -eq 'codex') { return Get-CodexTimerCount ([string]$row.Dir) }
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

# Когда сменился код агентов (console-core\agent-code.mjs) — раз в минуту: агент, поднятый
# раньше, устарел и засыпает после короткого простоя, чтобы проснуться с новым кодом.
$script:codeChangedAt = $null
$script:codeCheckNext = [datetime]::MinValue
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
    $snapshot = Get-ProcessSnapshot
    foreach ($row in $Rows) {
        $outdated = $false
        if ($script:codeChangedAt -and [int]$row.ProcessId -gt 0) {
            $process = $snapshot.ById[[int]$row.ProcessId]
            if ($process -and $process.CreationDate) { $outdated = ($process.CreationDate.ToUniversalTime() -lt $script:codeChangedAt) }
        }
        $row | Add-Member -NotePropertyName Outdated -NotePropertyValue $outdated -Force
    }
}

function Update-AgentSleep([object[]]$Rows) {
    if (-not $script:sleepEnabled) { return '' }
    Update-AgentCodeChangedAt
    Set-RowOutdated $Rows
    $notice = Update-SleepState $script:sleepState $Rows (Get-Date) $script:sleepConfig $script:sleepActions
    # Статус «спит·сбой» читает эту же отметку, поэтому она живёт в состоянии
    # автомата, а не отдельной копией рядом.
    $script:probeFailed = $script:sleepState.Failed
    return $notice
}

# --- Долговечное расписание ---------------------------------------------------
#
# Задания Claude живут только в памяти сессии и гибнут при каждом перезапуске
# агента. Панель ведёт их копию на диске, восстанавливает из транскрипта и сама
# поднимает агента к сроку. Решения живут в agent-schedule.ps1 и покрыты
# тестами; здесь — исполнение.

$scheduleSweepSeconds = 60          # как часто пересматривать расписания
$scheduleGiveUpMinutes = 15         # сколько пытаться доставить одно задание
$scheduleRelaunchSeconds = 90       # выдержка между попытками поднять агента
$codexWakeLeadMinutes = 2           # насколько раньше срока поднимать мост Codex
$script:codexWokeAt = @{}           # каталог -> когда его последний раз поднимали
$scheduleDueScript = Join-Path $PSScriptRoot 'schedule-due.mjs'
$script:scheduleNextSweep = [DateTime]::MinValue
$script:schedulePending = @{}       # «каталог|задание» -> что ждёт доставки
$script:scheduleUnmarked = @{}      # «каталог|задание» -> введено, но отметка о выполнении не записалась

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

# Ввод с учётом (задание расписания, событие таймера) — console-input.ps1: строка держится,
# пока будильник не положит квитанцию, и источник отмечает доставку только по ней.
$script:consoleInputs = New-ConsoleInputQueue
# Только что поднятой сессии строку не набираем: экран claude ещё встаёт (и диалог доверия к
# папке принял бы Enter за ответ). Столько же ждёт служба Linux и macOS —
# console-core\durable-schedule.mjs, CONSOLE_READY_MS.
$consoleReadySeconds = 60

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

function Invoke-PanelTimersSync([object[]]$Rows) {
    $sleeping = @($Rows | Where-Object { [string]$_.StateCode -in @('sleeping', 'sleep-probe-failed') } | ForEach-Object { Get-RowAgentId $_ } | Where-Object { $_ })
    $sync = Invoke-TimersCli @('panel-sync') @{ sleeping = @($sleeping) }
    $script:panelTimersSync = $sync
    $notice = ''
    $actions = @(Resolve-PanelTimerActions $sync $Rows { param($row) Test-RowAlive $row })
    $now = Get-Date
    $seen = @{}
    $marked = @{}
    if (@($actions | Where-Object Kind -eq 'start').Count -gt 0) {
        # Строка могла устареть на секунды: запуск по ней поднял бы второй экземпляр.
        $script:processSnapshot = $null
        $fresh = @(Get-ActiveRows @(Get-AgentStatusRows))
    }
    foreach ($action in $actions) {
        switch ($action.Kind) {
            'start' {
                $row = $(if ($action.Row.Key) { Find-RowByKey $fresh ([string]$action.Row.Key) } else { $null })
                if (-not $row) { $row = $action.Row }
                $result = Invoke-PanelActionSafely 'start' $row '' $fresh
                $null = Invoke-TimersCli @('clear-start', '--agent', $action.Agent)
                if ($result.Ok) { $notice = Get-PanelText 'ps.notice.timers.starting' @{ bot = $row.Бот } }
                else {
                    $reason = Remove-PanelErrorPrefix ([string]$result.Message)
                    $null = Invoke-TimersCli @('start-failed', '--agent', $action.Agent) @{ reason = (Get-PanelText 'ps.timers.not_started' @{ reason = $reason }) }
                    $notice = Get-PanelText 'ps.notice.timers.start_failed' @{ bot = $row.Бот; reason = $reason }
                }
            }
            'clear' { $null = Invoke-TimersCli @('clear-start', '--agent', $action.Agent) }
            'mark' {
                $marked[(Get-TimerInputKey $action.Agent @($action.Events))] = $true
                Save-TimerTypedMark $action $now
            }
            'inject' {
                $seen[(Get-TimerInputKey $action.Agent @($action.Events))] = $true
                $injected = Start-TimerConsoleInput $action $now
                if ($injected) { $notice = $injected }
            }
        }
    }
    Repair-TimerConsoleInputs $seen $now
    # Пауза отметки набора, которого обмен больше не просит и который не ждёт отметки, — забыть.
    foreach ($key in @($(if ($script:timerMarkRetries) { $script:timerMarkRetries.Keys }))) {
        if (-not $marked.ContainsKey($key) -and -not $script:timerInputs.ContainsKey($key)) { $script:timerMarkRetries.Remove($key) }
    }
    # Темы журнала отметки такого набора — тоже: иначе набор, отметка которого так и не записалась,
    # а события ушли из ящика, оставлял бы свою тему навсегда.
    foreach ($topic in @($script:supervisorProblems.Keys | Where-Object { $_ -like 'timer-mark:timer|*' -or $_ -like 'timer-receipt:timer|*' })) {
        $key = $topic.Substring($topic.IndexOf(':') + 1)
        if (-not $marked.ContainsKey($key) -and -not $script:timerInputs.ContainsKey($key)) { Clear-SupervisorProblem $topic }
    }
    return $notice
}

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

function Get-TimerInputKey([string]$Agent, [string[]]$Events) {
    return ('timer|{0}|{1}' -f $Agent, ((@($Events) | Sort-Object) -join ','))
}

# Ввод по действию inject (Resolve-PanelTimerActions): агент жив и простаивает.
function Start-TimerConsoleInput($Action, $Now) {
    $key = Get-TimerInputKey $Action.Agent @($Action.Events)
    foreach ($other in @($script:timerInputs.Keys)) {
        $known = $script:timerInputs[$other]
        if ($known.Agent -ne $Action.Agent -or $other -eq $key) { continue }
        # Прежний набор ещё у будильника или напечатан, но не отмечен — новый подождёт.
        $attempt = $script:consoleInputs[$other]
        if ($known.Typed -or ($attempt -and $attempt.Process)) { return '' }
        # Прежний набор не напечатан, а событий стало больше: его заменяет полный.
        Remove-ConsoleInput $script:consoleInputs $other
        $script:timerInputs.Remove($other)
    }
    if (-not $script:timerInputs.ContainsKey($key)) {
        $script:timerInputs[$key] = @{ Agent = [string]$Action.Agent; Events = @($Action.Events); Row = $Action.Row; Typed = $false }
    }
    $entry = $script:timerInputs[$key]
    $entry.Row = $Action.Row
    if ($entry.Typed) { return '' }
    $state = Update-ConsoleInput $script:consoleInputs $key $Now
    if ($state -eq 'failed') { Write-ConsoleInputFailure $key $Action.Row; Undo-TimerConsoleClaim $key }
    if ($state -eq 'none' -or $state -eq 'ready') {
        if (-not (Test-ConsoleInputReady $Action.Row $Now)) { return '' }
        $claim = Request-TimerConsoleClaim $key
        if ($claim.failed) {
            # Ядро не ответило: набор остаётся, повтор — с прежней растущей паузой.
            $attempt = $script:consoleInputs[$key]
            if ($attempt) { Set-ConsoleInputRetry $attempt $Now }
            return ''
        }
        if (-not $claim.claimed) {
            # События забрал слушатель (или они ушли из ящика): этот набор больше не нужен.
            Remove-ConsoleInput $script:consoleInputs $key
            $script:timerInputs.Remove($key)
            return ''
        }
        $state = Start-TrackedConsoleInput $key $Action.Row ([string]$Action.Prompt) $Now ([string]$claim.typeBefore)
        if ($state -eq 'failed') { Undo-TimerConsoleClaim $key }
    }
    if ($state -eq 'sent') { return (Complete-TimerConsoleInput $key) }
    return ''
}

# Захват событий набора до будильника (timers.mjs claimConsole). Путь квитанции — файлом: в нём
# бывает кириллица профиля. Возвращает ответ ядра (claimed, typeBefore); ядро не ответило —
# claimed = $false и failed = $true.
function Request-TimerConsoleClaim([string]$Key) {
    $entry = $script:timerInputs[$Key]
    $receipt = (Get-ConsoleInputPaths ([string]$entry.Row.Dir) $Key).Receipt
    try { $result = Invoke-TimersCli @('console-claim', '--agent', $entry.Agent, '--events', (@($entry.Events) -join ',')) @{ receipt = $receipt } }
    catch {
        [void](Write-SupervisorProblem "timer-claim:$Key" 'ps.log.timer_claim_failed' @{ bot = $entry.Row.Бот; error = $_.Exception.Message })
        return [pscustomobject]@{ claimed = $false; failed = $true }
    }
    Clear-SupervisorProblem "timer-claim:$Key"
    if ($result -and $result.claimed) { return $result }
    return [pscustomobject]@{ claimed = $false; failed = $false }
}

# Попытка не удалась: события снова свободны — их возьмёт слушатель или следующая попытка.
# Не снялся захват — протухнет сам (timers.mjs CONSOLE_CLAIM_MS).
function Undo-TimerConsoleClaim([string]$Key) {
    $entry = $script:timerInputs[$Key]
    try { $null = Invoke-TimersCli @('console-release', '--agent', $entry.Agent, '--events', (@($entry.Events) -join ',')) }
    catch { [void](Write-SupervisorProblem "timer-release:$Key" 'ps.log.timer_release_failed' @{ bot = $entry.Row.Бот; error = $_.Exception.Message }); return }
    Clear-SupervisorProblem "timer-release:$Key"
}

# Отметка «доставлено» набранного набора. Тема журнала и пауза — по ключу набора
# (Get-TimerInputKey), одни и те же у действия mark и у завершения ввода: одна неудача — одна
# строка журнала. Не записалась — повтор с растущей паузой (Set-ConsoleInputRetry), как у
# захвата и ввода; так же у службы Linux и macOS. Повтор отметки историю не дублирует.
$script:timerMarkRetries = @{}
function Save-TimerDeliveredMark([string]$Key, [string]$Agent, [string[]]$Events, [string]$Bot, $Now) {
    if (-not $script:timerMarkRetries) { $script:timerMarkRetries = @{} }
    $retry = $script:timerMarkRetries[$Key]
    if ($retry -and $Now -lt $retry.RetryAt) { return $false }
    try { $null = Invoke-TimersCli @('delivered', '--agent', $Agent, '--events', (@($Events) -join ','), '--via', 'console') }
    catch {
        [void](Write-SupervisorProblem "timer-mark:$Key" 'ps.log.timer_mark_failed' @{ bot = $Bot; error = $_.Exception.Message })
        if (-not $retry) { $retry = @{ Failures = 0; RetryAt = [DateTime]::MinValue }; $script:timerMarkRetries[$Key] = $retry }
        Set-ConsoleInputRetry $retry $Now
        return $false
    }
    $script:timerMarkRetries.Remove($Key)
    Clear-SupervisorProblem "timer-mark:$Key"
    return $true
}

# Действие mark: события набраны (квитанция в событии), а отметка не записана — например,
# панель перезапустилась между вводом и отметкой.
function Save-TimerTypedMark($Action, $Now = (Get-Date)) {
    $bot = $(if ($Action.Row) { [string]$Action.Row.Бот } else { [string]$Action.Agent })
    $key = Get-TimerInputKey $Action.Agent @($Action.Events)
    [void](Save-TimerDeliveredMark $key ([string]$Action.Agent) @($Action.Events) $bot $Now)
}

# Каждый тик, пока есть ввод событий: будильник закончил — итог. Возвращает строку уведомления.
function Update-TimerConsoleInputs($Now) {
    $notice = ''
    foreach ($key in @($script:timerInputs.Keys)) {
        $entry = $script:timerInputs[$key]
        if ($entry.Typed) { continue }   # отметку повторяет обмен с таймерами (Repair-TimerConsoleInputs)
        $state = Update-ConsoleInput $script:consoleInputs $key $Now
        if ($state -eq 'sent') { $done = Complete-TimerConsoleInput $key; if ($done) { $notice = $done } }
        elseif ($state -eq 'failed') { Write-ConsoleInputFailure $key $entry.Row; Undo-TimerConsoleClaim $key }
        elseif ($state -eq 'none') { $script:timerInputs.Remove($key) }
    }
    return $notice
}

# Квитанция есть: события напечатаны — отметить доставленными. Не записалось — помнятся
# напечатанными (второй раз не набираются), запись повторяет следующий обмен с таймерами.
function Complete-TimerConsoleInput([string]$Key, $Now = (Get-Date)) {
    $entry = $script:timerInputs[$Key]
    if (-not $entry.Typed) {
        # Будильник вышел с кодом 0, а файл квитанции не записал: пишем его сами — по нему ядро
        # считает события набранными (захват с этим путём), и после перезапуска тоже.
        $receipt = (Get-ConsoleInputPaths ([string]$entry.Row.Dir) $Key).Receipt
        try { if (-not [IO.File]::Exists($receipt)) { [IO.File]::WriteAllText($receipt, 'ok') } }
        catch { [void](Write-SupervisorProblem "timer-receipt:$Key" 'ps.log.console_receipt_write' @{ path = $receipt; error = $_.Exception.Message }) }
    }
    $entry.Typed = $true
    if (-not (Save-TimerDeliveredMark $Key $entry.Agent @($entry.Events) ([string]$entry.Row.Бот) $Now)) { return '' }
    Clear-SupervisorProblem "console-input:$Key"
    Confirm-ConsoleInputDone ([string]$entry.Row.Dir) $Key
    $script:timerInputs.Remove($Key)
    return (Get-PanelText 'ps.notice.timers.injected' @{ bot = $entry.Row.Бот })
}

# После обмена с таймерами: повторить несохранённые отметки и снять с учёта ввод, которого
# этот обмен больше не просит (события забрал слушатель, агент пропал), если будильника нет.
function Repair-TimerConsoleInputs([hashtable]$Seen, $Now) {
    foreach ($key in @($script:timerInputs.Keys)) {
        $entry = $script:timerInputs[$key]
        if ($entry.Typed) { [void](Complete-TimerConsoleInput $key $Now); continue }
        if ($Seen.ContainsKey($key)) { continue }
        $attempt = $script:consoleInputs[$key]
        if ($attempt -and $attempt.Process) { continue }
        Remove-ConsoleInput $script:consoleInputs $key
        $script:timerInputs.Remove($key)
    }
}

# Строка агента, чей каталог не определить (негодный проект в реестре): путей нет, процесса
# нет, состояние «закрыт» (как у службы Linux и macOS); Problem — причина, ею отвечают команды.
# Сон, расписание и таймеры такую строку не видят (Get-ActiveRows).
function New-BrokenAgentRow([int]$Index, [string]$Engine, [string]$Name, [string]$Role, [bool]$Enabled, [string]$Project, [string]$Problem) {
    return [pscustomobject]@{
        Индекс = $Index; Kind = $Engine; Key = ('{0}:{1}' -f $Engine, $Name); StateCode = 'closed'; LastActivity = $null; Chats = $null
        Провайдер = [string](Get-EngineInfo $Engine).label; Бот = $Name; Роль = $Role; Модель = ''; Статус = (Get-AgentStateLabel 'closed')
        PID = '-'; Действие = ''; Dir = $null; Title = $Name; Launcher = $null; Arguments = @(); Disabled = (-not $Enabled); Project = $Project
        ProcessId = 0; ProcessIds = @(); ПамятьМб = 0; ModelId = ''; ВнеВкладки = $false; ApiStall = $null; LimitUntil = $null; Problem = $Problem
    }
}

function Get-AgentStatusRows {
    $statusRows = @()
    $agentIndex = 0
    # Один индекс «родитель -> дети» на весь обход строк: снимок процессов уже
    # собран ради статуса, память берётся из него же и нового опроса системы не
    # требует.
    $memorySnapshot = Get-ProcessSnapshot
    $script:processSnapshotHoldUntil = (Get-Date).AddSeconds(30)
    $childIndex = Get-ProcessChildIndex $memorySnapshot.ById
    if (-not $Once) { Update-BotsFromRegistry }
    foreach ($bot in $script:claudeBots) {
        if ($bot.Problem) { $statusRows += New-BrokenAgentRow $agentIndex 'claude' $bot.Dir $bot.Role $bot.Enabled $bot.Project $bot.Problem; $agentIndex++; continue }
        $dir = $bot.StateDir
        $info = Get-ClaudeAgentInfo $dir
        $process = $(if ($info.Primary) { $info.Primary.Process } else { $null })
        $modelId = Get-ClaudeConfiguredModel $dir $bot.DefaultModel
        $modelLabel = Get-ClaudeModelLabel $modelId

        # Порядок важен: сначала аномалии, которые оператор должен увидеть и
        # устранить, и только потом обычная пара «работает / простаивает».
        # Состояние — КОД из console-core/agent-states.json; подпись берётся
        # оттуда же (Get-AgentStateLabel), её же показывает веб-панель.
        $state = 'closed'
        $stateArgs = @()
        $apiStall = $null
        $stallKind = $null
        $limit = $null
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
        else {
            $activity = Get-ClaudeAgentActivity $dir
            $apiStall = $activity.Stall
            $stallKind = $activity.StallKind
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
        $status = Get-AgentStateLabel $state $stateArgs

        $statusRows += [pscustomobject]@{
            Индекс     = $agentIndex
            Kind       = 'claude'
            Key        = ('claude:{0}' -f $bot.Dir)
            StateCode  = $state
            LastActivity = $(if ($info.RouterStatus) { Get-ChatRouterLastActivity $info.RouterStatus } else { Get-ClaudeLastActivity $dir $claudeProjectsRoot (Get-Date) })
            Chats        = $(if ($info.RouterStatus) { @($info.RouterStatus.chats) } else { $null })
            ChatRouter   = [bool]($info.Primary -and $info.Primary.Router)
            Провайдер  = 'Claude'
            Бот        = $bot.Dir
            Роль       = $bot.Role
            Модель     = $modelLabel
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
            ProcessIds = @($info.Sessions | ForEach-Object { [int]$_.Process.ProcessId })
            ПамятьМб   = (Get-AgentTreeMemoryMb $memorySnapshot.ById $childIndex ($rootIds = Get-AgentRootProcessIds $memorySnapshot.ById @($info.Sessions | ForEach-Object { [int]$_.Process.ProcessId }) (Get-ClaudeLauncher $bot.Dir) $consoleHostStart)); RootIds = @($rootIds)
            ModelId    = $modelId
            ВнеВкладки = ($process -and -not $info.InTab)
            ApiStall   = $apiStall
            StallKind  = $stallKind
            LimitActive = ($state -eq 'limit')
            LimitUntil = $(if ($state -eq 'limit') { Get-UsageLimitUntil $limit } else { $null })
        }
        $agentIndex++
    }
    foreach ($bot in $script:codexBots) {
        if ($bot.Problem) { $statusRows += New-BrokenAgentRow $agentIndex ([string]$bot.Engine) $bot.Name $bot.Role $bot.Enabled $bot.Project $bot.Problem; $agentIndex++; continue }
        $process = Get-CodexBotProcess $bot.Dir
        $hasToken = Test-Path -LiteralPath (Join-Path $bot.Dir 'token.dpapi')

        # У моста Codex есть точный признак занятости: activeTurnId в state.json
        # заполнен ровно пока идёт turn. Гадать по CPU здесь не нужно.
        $state = 'closed'
        # Бот старой схемы (без реестра) — Codex.
        $botEngine = [string]$bot.Engine
        if (-not $botEngine) { $botEngine = 'codex' }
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
        else { $state = 'idle' }
        $status = Get-AgentStateLabel $state

        $statusRows += [pscustomobject]@{
            Индекс     = $agentIndex
            # Движок строки: codex или local (агент на локальной модели — тот же мост Codex).
            Kind       = $botEngine
            Key        = ('{0}:{1}' -f $botEngine, (Split-Path $bot.Dir -Leaf))
            StateCode  = $state
            LastActivity = $(if ($codexRouter) { Get-ChatRouterLastActivity $codexRouter } else { Get-NewestFileTime @((Join-Path $bot.Dir 'state\state.json')) })
            Chats        = $(if ($codexRouter) { @($codexRouter.chats) } else { $null })
            Провайдер  = [string](Get-EngineInfo $botEngine).label
            Бот        = $bot.Name
            Роль       = $bot.Role
            Модель     = $(if (-not $bot.Effort) { [string]$bot.ModelLabel } else { ('{0} · {1}' -f $(if ($bot.ModelLabel) { $bot.ModelLabel } else { 'GPT' }), $bot.Effort) })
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
            ProcessIds = @($(if ($process) { [int]$process.ProcessId } else { }))
            ПамятьМб   = (Get-AgentTreeMemoryMb $memorySnapshot.ById $childIndex ($rootIds = Get-AgentRootProcessIds $memorySnapshot.ById @($(if ($process) { [int]$process.ProcessId } else { })) $bot.Launcher $consoleHostStart)); RootIds = @($rootIds)
            ModelId    = ''
            ВнеВкладки = $false
            ApiStall   = $null
            LimitUntil = $(if ($state -eq 'limit') { Get-UsageLimitUntil $codexLimit } else { $null })
        }
        $agentIndex++
    }
    foreach ($bot in $secretaryBots) {
        $process = Get-SecretaryProcess $bot.Dir
        # Все копии службы на этот каталог: две — дубль, а «Остановить» снимает обе.
        $copies = @(Find-SecretaryBridgeProcesses (Get-ProcessSnapshot).ById $bot.Dir)
        if ($process -and $copies.ProcessId -notcontains $process.ProcessId) { $copies = @($process) + $copies }
        # У службы нет «работает / простаивает»: она либо слышит сообщения, либо
        # нет. Статус «на связи» намеренно не входит в список усыпляемых —
        # уснувший секретарь не услышит собеседника, а стоит он мало.
        if ($process) { $script:launchRequestedAt.Remove($bot.Dir) }
        $launched = $script:launchRequestedAt[$bot.Dir]
        $operatorStopped = Test-SecretaryOperatorStop $bot.Dir
        $stateArgs = @()
        # Неживой секретарь без отметки «остановлен оператором» — упал: он не спит
        # никогда. Такого поднимает сторож (Invoke-SecretaryWatch), а сдавшийся сторож
        # даёт «ПАДАЕТ». «Закрыт» у секретаря не бывает: так выглядел инцидент 01.11.2026.
        $state = $(if ($copies.Count -gt 1) { 'duplicate' }
            elseif ($process) { 'online' }
            elseif ($script:accessBlocked[('secretary:{0}' -f (Split-Path $bot.Dir -Leaf))]) { 'access-blocked' }
            elseif ($launched -and ((Get-Date) - $launched).TotalSeconds -lt $launchGraceSeconds) { 'starting' }
            elseif ($operatorStopped) { 'stopped' }
            elseif (Test-SecretaryWatchGaveUp $script:secretaryWatch $bot.Dir) { 'crash-loop' }
            else { 'crashed' })
        if ($state -eq 'duplicate') { $stateArgs = @($copies.Count) }
        $status = Get-AgentStateLabel $state $stateArgs
        $draft = $true
        $secretaryProject = ''
        try {
            $settings = Get-Content -LiteralPath (Join-Path $bot.Dir 'secretary.json') -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($settings.draftMode -eq $false) { $draft = $false }
            $secretaryProject = Get-OutsideAgentProject $script:agentConfig $settings 'knowledgeDir'
        }
        catch { }

        $statusRows += [pscustomobject]@{
            Индекс     = $agentIndex
            Kind       = 'secretary'
            Key        = ('secretary:{0}' -f (Split-Path $bot.Dir -Leaf))
            Project    = $secretaryProject
            StateCode  = $state
            LastActivity = (Get-NewestFileTime @((Join-Path $bot.Dir 'bridge.pid')))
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
            ProcessIds = @($(if ($copies.Count) { $copies | ForEach-Object { [int]$_.ProcessId } } elseif ($process) { [int]$process.ProcessId } else { }))
            ModelId    = ''
            ВнеВкладки = $false
            ApiStall   = $null
        }
        $agentIndex++
    }
    $script:processSnapshotHoldUntil = [DateTime]::MinValue
    return $statusRows
}

# Выключенный в реестре агент не участвует в автоматике: сон не будит его на
# сообщение, расписание не поднимает к сроку, будильник не трогает.
function Get-ActiveRows([object[]]$Rows) { return @($Rows | Where-Object { -not $_.Disabled -and -not $_.Problem }) }

function Start-AgentFromRow($Row) {
    if ($Row.Problem) { throw ([string]$Row.Problem) }
    if ($Row.Disabled) { throw (Get-PanelText 'ps.start.disabled' @{ bot = $Row.Бот }) }
    # Лаунчер такого не поднимет (console-core\guard.mjs) — не открываем вкладку,
    # которая только покажет отказ. Касается и сна, и расписания, и веб-команд.
    if ($Row.StateCode -eq 'access-blocked') { throw (Get-PanelText 'ps.start.access_blocked' @{ bot = $Row.Бот }) }
    # Агент Codex, которого лаунчер не поднимет без изоляции. Провал самопроверки
    # моста запуск НЕ запрещает: повторить старт после починки — и есть разбор.
    if ($Row.IsolationProblem) { throw (Get-PanelText 'ps.start.isolation' @{ bot = $Row.Бот; reason = $Row.IsolationProblem }) }
    if (-not (Test-Path -LiteralPath $Row.Launcher)) {
        throw (Get-PanelText 'ps.start.no_launcher' @{ path = $Row.Launcher })
    }
    # Замок держит лаунчер живого экземпляра — кто бы его ни поднял. Лаунчер и
    # сам откажется от второго, но вкладка-пустышка оператору ни к чему.
    # При перезапуске прежний лаунчер доживает доли секунды — даём ему уйти.
    if ($Row.Dir) {
        $deadline = (Get-Date).AddSeconds(6)
        while ((Test-AgentInstanceLockHeld ([string]$Row.Dir)) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }
        if (Test-AgentInstanceLockHeld ([string]$Row.Dir)) {
            throw (Get-PanelText 'ps.start.locked' @{ bot = $Row.Бот })
        }
    }
    $script:launchRequestedAt[[string]$Row.Dir] = Get-Date
    if ($Row.Kind -eq 'secretary') { Start-SecretaryHidden ([string]$Row.Dir); return }
    Start-AgentTabs -Tabs @([pscustomobject]@{
        Title             = [string]$Row.Title
        Launcher          = [string]$Row.Launcher
        LauncherArguments = @($Row.Arguments)
    })
}

# -Drain — для тех, кто решил «агент простаивает» СНАРУЖИ (сон): между проверкой
# простоя и остановкой мост мог принять новое сообщение, и прервать этот ход
# значило бы молча потерять просьбу оператора. Мост Codex и роутер чатов Claude
# («сессия на чат») в этом режиме доделывают принятые ходы и уходят сами; добивать
# их по таймауту нельзя. Так же служба Linux и macOS (console-core/service). Остановка
# оператором (клавиша) — без -Drain: ход прерывается, история сохраняется, вкладка закрывается.
# -NoWait — только попросить: агенту Codex отдаётся stop.request, а ждёт его и снимает
# вызывающий (Stop-AgentRowsBounded, ответ 'pending'). -Kill — без вежливой просьбы:
# дерево процессов сразу (Codex, не вышедший за отведённое время).
function Stop-AgentFromRow($Row, [switch]$Drain, [switch]$NoWait, [switch]$Kill) {
    if (-not $Row.ProcessId) { return }

    # У каталога может оказаться несколько сессий (см. Get-ClaudeAgentInfo).
    # «Остановить» обязано убрать их все, иначе невидимый дубль продолжит
    # держать токен и писать в тот же транскрипт.
    $targets = @($Row.ProcessIds | Where-Object { $_ -gt 0 })
    if ($targets.Count -eq 0) { $targets = @([int]$Row.ProcessId) }
    # Дубль, чьё дерево не удалось снять наверняка (Stop-AgentTree без WMI), не мешает
    # остановить основной процесс, но отказ всплывает в конце: остановка не «удалась».
    $extraFailure = $null
    if ($targets.Count -gt 1) {
        foreach ($extraPid in @($targets | Where-Object { $_ -ne [int]$Row.ProcessId })) {
            try { Stop-AgentTree $extraPid } catch { if (-not $extraFailure) { $extraFailure = $_ } }
        }
    }
    try {
        $snapshot = Get-ProcessSnapshot
        $target = $snapshot.ById[[int]$Row.ProcessId]
        # WMI не ответил (снимок пуст) — жив ли агент, скажет Get-Process: остановка не должна
        # молча пропустить живого (Stop-AgentTree снимет тогда его дерево через taskkill /T).
        if (-not $target -and $snapshot.ById.Count -eq 0) { $target = Get-Process -Id ([int]$Row.ProcessId) -ErrorAction SilentlyContinue }
        if (-not $target) { return }

        # Роутер чатов по router\stop.request перестаёт брать новые сообщения, доводит начатые
        # ходы сессий чатов и выходит сам (claude-router/router.mjs); вкладка закрывается за ним.
        if ($Drain -and $Row.ChatRouter) {
            Write-Utf8NoBomAtomic (Join-Path ([string]$Row.Dir) 'router\stop.request') ('drain {0}' -f [DateTimeOffset]::Now.ToString('O'))
            return
        }

        # Codex app-server пишет историю инструментов потоково. Принудительное
        # завершение node.exe посередине tool-call оставляет вызов без результата и
        # после resume даёт "Custom tool call output is missing". Просим мост
        # прервать активный turn, сохранить историю и закрыть вкладку штатно.
        if ((Get-RowEngine $Row).harness -eq 'codex' -and $Kill) {
            Remove-Item -LiteralPath (Join-Path ([string]$Row.Dir) 'state\stop.request') -Force -ErrorAction SilentlyContinue
        }
        elseif ((Get-RowEngine $Row).harness -eq 'codex') {
            $stopRequest = Join-Path ([string]$Row.Dir) 'state\stop.request'
            # Атомарно (временный файл + переименование): мост читает режим по событию
            # появления файла и не должен увидеть его пустым.
            $mode = $(if ($Drain) { 'drain' } else { 'interrupt' })
            Write-Utf8NoBomAtomic $stopRequest ('{0} {1}' -f $mode, [DateTimeOffset]::Now.ToString('O'))
            if ($Drain) { return }
            if ($NoWait) { return 'pending' }
            $deadline = (Get-Date).AddSeconds(25)
            do {
                Start-Sleep -Milliseconds 100
                $stillRunning = Get-Process -Id ([int]$Row.ProcessId) -ErrorAction SilentlyContinue
            } while ($stillRunning -and (Get-Date) -lt $deadline)
            if (-not $stillRunning) { return }
            Remove-Item -LiteralPath $stopRequest -Force -ErrorAction SilentlyContinue
        }

        # Завершаем только дерево выбранного агента. Launcher теперь работает без
        # -NoExit: после завершения агента он штатно заканчивает работу, и Windows
        # Terminal автоматически закрывает соответствующую вкладку.
        Stop-AgentTree ([int]$Row.ProcessId)
    }
    finally { if ($extraFailure) { throw $extraFailure } }
}

# Дерево процессов без WMI: taskkill /T находит детей сам, без Win32_Process. Windows не
# снимает детей вместе с родителем — снять один корневой лаунчер значило бы оставить
# claude.exe, node, app-server Codex и детей MCP писать в папки агента, а переезд считал бы
# агента остановленным. Код taskkill не 0 (кого-то не снял) или он не уложился в предел —
# снятие не подтверждено: исключение с меткой LiverAgentTreeUnconfirmed, и
# Stop-AgentRowsBounded не засчитывает агента остановленным, даже когда корень вышел.
function Stop-ProcessTreeWithoutWmi([int]$RootProcessId, [int]$TimeoutMs = 15000) {
    $reason = ''
    try {
        $info = New-Object System.Diagnostics.ProcessStartInfo
        $info.FileName = Join-Path ([Environment]::GetFolderPath('System')) 'taskkill.exe'
        $info.Arguments = ('/PID {0} /T /F' -f $RootProcessId)
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardOutput = $true
        $info.RedirectStandardError = $true
        $kill = [System.Diagnostics.Process]::Start($info)
        try {
            $null = $kill.StandardOutput.ReadToEndAsync()
            $null = $kill.StandardError.ReadToEndAsync()
            if (-not $kill.WaitForExit($TimeoutMs)) {
                try { $kill.Kill() } catch { }
                $reason = 'taskkill: timeout'
            }
            elseif ($kill.ExitCode -ne 0) { $reason = ('taskkill: {0}' -f $kill.ExitCode) }
        }
        finally { $kill.Dispose() }
    }
    catch { $reason = $_.Exception.Message }
    if ($reason) { throw (New-AgentTreeUnconfirmedError $RootProcessId $reason) }
}

function New-AgentTreeUnconfirmedError([int]$RootProcessId, [string]$Reason) {
    $failure = New-Object System.InvalidOperationException (Get-PanelText 'ps.quit.tree_unconfirmed' @{ pid = $RootProcessId; reason = $Reason })
    $failure.Data['LiverAgentTreeUnconfirmed'] = $true
    return $failure
}

function Stop-AgentTree([int]$RootProcessId) {
    $snapshot = Get-ProcessSnapshot
    if (-not $snapshot.ById[$RootProcessId]) {
        # Снимок пуст (WMI завис или отказал): детей по снимку не узнать — дерево снимает
        # taskkill /T (Stop-ProcessTreeWithoutWmi), не подтвердил — исключение.
        if ($snapshot.ById.Count -eq 0 -and (Get-Process -Id $RootProcessId -ErrorAction SilentlyContinue)) {
            Stop-ProcessTreeWithoutWmi $RootProcessId
        }
        return
    }

    $descendants = @()
    $frontier = @($RootProcessId)
    while ($frontier.Count -gt 0) {
        $parentIds = @($frontier)
        $frontier = @($snapshot.ById.Values | Where-Object {
            $parentIds -contains [int]$_.ParentProcessId
        } | ForEach-Object { [int]$_.ProcessId })
        $descendants += $frontier
    }

    foreach ($processId in @($descendants | Sort-Object -Descending -Unique)) {
        Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
    }
    Stop-Process -Id $RootProcessId -Force -ErrorAction SilentlyContinue
}

# Свободная ОЗУ машины. Кэш на 2 секунды: дашборд перерисовывается на КАЖДОЕ
# нажатие стрелки, и без кэша удержание стрелки давало бы шквал запросов к WMI.
function Get-MachineMemoryGb {
    $now = Get-Date
    if ($script:machineMemory -and (($now - $script:machineMemory.CapturedAt).TotalSeconds -lt 2)) {
        return $script:machineMemory
    }
    $os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
    $script:machineMemory = [pscustomobject]@{
        CapturedAt = $now
        FreeGb     = $(if ($os) { $os.FreePhysicalMemory / 1MB } else { 0 })
        TotalGb    = $(if ($os) { $os.TotalVisibleMemorySize / 1MB } else { 0 })
    }
    return $script:machineMemory
}

function Get-FleetMemoryLine([object[]]$Rows) {
    $totalMb = (@($Rows | ForEach-Object { [int]$_.ПамятьМб }) | Measure-Object -Sum).Sum
    $up = @($Rows | Where-Object { [int]$_.ПамятьМб -gt 0 }).Count
    $machine = Get-MachineMemoryGb
    return (Get-FleetMemoryText ([int]$totalMb) ([double]$machine.FreeGb) ([double]$machine.TotalGb) ([int]$up))
}

# Цвет по остатку ОЗУ, а не по числу агентов: тяжесть машине создаёт нехватка
# памяти, а не количество вкладок.
function Get-FleetMemoryColor([object[]]$Rows) {
    $free = (Get-MachineMemoryGb).FreeGb
    if ($free -lt 4) { return [ConsoleColor]::Red }
    if ($free -lt 8) { return [ConsoleColor]::Yellow }
    return [ConsoleColor]::DarkGray
}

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

# Живой = процесс агента существует, независимо от того, занят он или простаивает.
function Test-RowAlive($Row) { return ([int]$Row.ProcessId -gt 0) }

# Без конвейера: проверка идёт на каждом тике цикла, а Where-Object со скриптблоком
# в Windows PowerShell 5.1 стоит заметно дороже простого перебора.
function Test-AnyRowAlive([object[]]$Rows) {
    foreach ($row in $Rows) { if ([int]$row.ProcessId -gt 0) { return $true } }
    return $false
}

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

function Get-RowStatusColor($Row) {
    # Секретарь отделён цветом намеренно (просьба оператора 03.09.2026): он
    # единственный, кто пишет ОТ ИМЕНИ человека, и спутать его строку с обычным
    # агентом дороже, чем строку любых двух обычных между собой.
    if ([string]$Row.Kind -eq 'secretary' -and (Test-RowAlive $Row)) { return [ConsoleColor]::Cyan }
    # Остальное — из каталога состояний (consoleColor): разлогин красным, сбой API
    # пурпурным, работа зелёным; тот же каталог даёт тон карточке веб-панели.
    return (Get-AgentStateConsoleColor ([string]$Row.StateCode))
}

function Show-AgentDashboardOnce([object[]]$Rows = @()) {
    if ($Rows.Count -eq 0) { $Rows = @(Get-AgentStatusRows) }
    $down = @($Rows | Where-Object { -not (Test-RowAlive $_) })
    $busy = @($Rows | Where-Object { [string]$_.StateCode -eq 'working' }).Count
    $idle = @($Rows | Where-Object { [string]$_.StateCode -eq 'idle' }).Count
    $stalled = @($Rows | Where-Object { [string]$_.StateCode -eq 'api-stall' }).Count

    Clear-Host
    Write-Host (Get-PanelText 'ps.console.once_title' @{ title = $panelTitle }).ToUpperInvariant() -ForegroundColor Cyan
    Write-Host ((Get-PanelText 'ps.console.once_legend') + "`n") -ForegroundColor DarkGray
    $Rows | Format-Table @{ Name = (Get-PanelText 'ps.col.provider'); Expression = { Get-RowProviderLabel $_ } },
        @{ Name = (Get-PanelText 'ps.col.bot'); Expression = { $_.Бот } },
        @{ Name = (Get-PanelText 'ps.col.role'); Expression = { $_.Роль } },
        @{ Name = (Get-PanelText 'ps.col.model'); Expression = { $_.Модель } },
        @{ Name = (Get-PanelText 'ps.col.status'); Expression = { Get-RowStatusLabel $_ } },
        @{ Name = (Get-PanelText 'ps.col.pid'); Expression = { $_.PID } },
        @{ Name = (Get-PanelText 'ps.col.memory'); Expression = { Format-AgentMemory $_ } },
        @{ Name = (Get-PanelText 'ps.col.action'); Expression = { $_.Действие } } -AutoSize
    Write-Host (Get-FleetMemoryLine $Rows) -ForegroundColor (Get-FleetMemoryColor $Rows)
    $usageLine = Get-SubscriptionUsageLine
    if ($usageLine) { Write-Host $usageLine -ForegroundColor DarkCyan }
    if ($script:configNotice) { Write-Host $script:configNotice -ForegroundColor Yellow }
    Update-AccessGuardLine
    if ($script:accessGuardLine) { Write-Host $script:accessGuardLine -ForegroundColor $(if ($script:accessGuardAlarm) { 'Red' } else { 'DarkYellow' }) }

    if ($down.Count -gt 0) {
        Write-Host (Get-PanelText 'ps.console.closed' @{ agents = (($down | ForEach-Object { '{0}/{1}' -f (Get-RowProviderLabel $_), $_.Бот }) -join ', ') }) -ForegroundColor Red
    }
    else {
        Write-Host (Get-PanelText 'ps.console.all_up_once' @{ count = $Rows.Count; busy = $busy; idle = $idle; stalled = $stalled }) -ForegroundColor Green
    }
}

# Ширина, в которую панель реально может писать. Set-UiLine режет по ней же —
# именно этот обрез и превратил «Действие» в «[Остановить…», когда строка
# переросла окно.
function Get-UiConsoleWidth {
    return [Math]::Max(20, $host.UI.RawUI.WindowSize.Width - 1)
}

function Limit-UiText([string]$Text, [int]$Width) {
    if ($Width -le 0) { return '' }
    if ($Text.Length -le $Width) { return $Text.PadRight($Width) }
    if ($Width -eq 1) { return '…' }
    return ($Text.Substring(0, $Width - 1) + '…')
}

# Кэш отрисованных строк действителен, только пока картинка на экране стоит на
# том же месте. Стоит консоли прокрутиться или окну сменить размер — строки
# уезжают, а кэш продолжает считать старое нарисованным и молча пропускает
# запись. На экране остаётся половина прежней таблицы поверх новой: оператор
# увидел 03.09.2026 две шапки и задвоенный ряд.
#
# Поэтому геометрия проверяется перед каждой отрисовкой, и при её смене кэш
# сбрасывается вместе с экраном — перерисовать целиком дешевле, чем оставить
# человека с двумя таблицами.
function Reset-UiIfMoved {
    $raw = $host.UI.RawUI
    $shape = '{0}x{1}@{2}' -f $raw.WindowSize.Width, $raw.WindowSize.Height, $raw.WindowPosition.Y
    if ($script:uiShape -eq $shape) { return }
    $script:uiShape = $shape
    $script:uiCache = @{}
    $script:uiLineCount = 0
    Clear-Host
}

function Set-UiLine([int]$Line, [string]$Text, [ConsoleColor]$Foreground, [ConsoleColor]$Background) {
    $visible = Limit-UiText $Text (Get-UiConsoleWidth)
    $signature = '{0}|{1}|{2}' -f $Foreground, $Background, $visible
    if ($script:uiCache[$Line] -eq $signature) { return }

    $host.UI.RawUI.CursorPosition = New-Object Management.Automation.Host.Coordinates 0, $Line
    Write-Host $visible -NoNewline -ForegroundColor $Foreground -BackgroundColor $Background
    $script:uiCache[$Line] = $signature
}

function Show-InteractiveDashboard([object[]]$Rows, [int]$SelectedIndex, [string]$Notice = '') {
    if ($script:headless) { return }   # без экрана: статус уходит в runtime\status.json
    Reset-UiIfMoved
    $down = @($Rows | Where-Object { -not (Test-RowAlive $_) })
    $busy = @($Rows | Where-Object { [string]$_.StateCode -eq 'working' }).Count
    $idle = @($Rows | Where-Object { [string]$_.StateCode -eq 'idle' }).Count
    $stalled = @($Rows | Where-Object { [string]$_.StateCode -eq 'api-stall' })
    $outside = @($Rows | Where-Object { $_.ВнеВкладки })
    $line = 0
    $w = Get-DashboardColumnWidths (Get-UiConsoleWidth)

    Set-UiLine $line (Get-PanelText 'ps.console.title' @{ title = $panelTitle }).ToUpperInvariant() Cyan Black; $line++
    Set-UiLine $line (Get-PanelText 'ps.console.legend') DarkGray Black; $line++
    Set-UiLine $line '' Gray Black; $line++
    Set-UiLine $line ('  {0} {1} {2} {3} {4} {5} {6} {7}' -f
        (Limit-UiText (Get-PanelText 'ps.col.provider') $w.Провайдер), (Limit-UiText (Get-PanelText 'ps.col.bot') $w.Бот), (Limit-UiText (Get-PanelText 'ps.col.role') $w.Роль),
        (Limit-UiText (Get-PanelText 'ps.col.model') $w.Модель), (Limit-UiText (Get-PanelText 'ps.col.status') $w.Статус), (Limit-UiText (Get-PanelText 'ps.col.pid') $w.PID),
        (Limit-UiText (Get-PanelText 'ps.col.memory') $w.Память), (Limit-UiText (Get-PanelText 'ps.col.action') $w.Действие)) White Black; $line++
    Set-UiLine $line ('  {0} {1} {2} {3} {4} {5} {6} {7}' -f
        ('-' * $w.Провайдер), ('-' * $w.Бот), ('-' * $w.Роль), ('-' * $w.Модель),
        ('-' * $w.Статус), ('-' * $w.PID), ('-' * $w.Память), ('-' * $w.Действие)) DarkGray Black; $line++

    for ($index = 0; $index -lt $Rows.Count; $index++) {
        $row = $Rows[$index]
        $pointer = $(if ($index -eq $SelectedIndex) { '>' } else { ' ' })
        # Звёздочка = сессия живёт не во вкладке терминала, поэтому её заголовок
        # задаёт сама программа («Claude Code»), а не наш --title.
        $statusText = (Get-RowStatusLabel $row) + $(if ($row.ВнеВкладки) { '*' } else { '' })
        $text = '{0} {1} {2} {3} {4} {5} {6} {7} {8}' -f $pointer,
            (Limit-UiText (Get-RowProviderLabel $row) $w.Провайдер),
            (Limit-UiText ([string]$row.Бот) $w.Бот),
            (Limit-UiText ([string]$row.Роль) $w.Роль),
            (Limit-UiText ([string]$row.Модель) $w.Модель),
            (Limit-UiText $statusText $w.Статус),
            (Limit-UiText ([string]$row.PID) $w.PID),
            (Limit-UiText (Format-AgentMemory $row) $w.Память),
            (Limit-UiText ([string]$row.Действие) $w.Действие)

        if ($index -eq $SelectedIndex) {
            Set-UiLine $line $text Black Cyan
        }
        else {
            Set-UiLine $line $text (Get-RowStatusColor $row) Black
        }
        $line++
    }

    Set-UiLine $line '' Gray Black; $line++
    # Спящий агент — НЕ «закрытый». Пока сна не было, всякий неподнятый агент
    # означал неполадку, и красная строка была уместна. Теперь сон — штатное
    # состояние большинства, и та же строка ежеминутно красным перечисляет
    # исправный флот как аварию. Оператор так и прочитал её — «какие-то красные
    # строчки, разберись».
    $asleep = @($down | Where-Object { [string]$_.StateCode -in @('sleeping', 'sleep-probe-failed') })
    $broken = @($down | Where-Object { [string]$_.StateCode -notin @('sleeping', 'sleep-probe-failed') })

    if ($down.Count -eq 0) {
        Set-UiLine $line (Get-PanelText 'ps.console.all_up' @{ count = $Rows.Count; busy = $busy; idle = $idle; stalled = $stalled.Count }) Green Black; $line++
    }
    else {
        Set-UiLine $line (Get-PanelText 'ps.console.partly_up' @{ up = ($Rows.Count - $down.Count); total = $Rows.Count; busy = $busy; idle = $idle; asleep = $asleep.Count }) Green Black; $line++
        # Красным — только то, что действительно требует человека.
        if ($broken.Count -gt 0) {
            Set-UiLine $line (Get-PanelText 'ps.console.not_up' @{ agents = (($broken | ForEach-Object { Get-PanelText 'ps.console.not_up_item' @{ provider = (Get-RowProviderLabel $_); bot = $_.Бот; status = (Get-RowStatusLabel $_) } }) -join ', ') }) Red Black; $line++
        }
    }
    Set-UiLine $line (Get-FleetMemoryLine $Rows) (Get-FleetMemoryColor $Rows) Black; $line++
    $usageLine = Get-SubscriptionUsageLine
    if ($usageLine) { Set-UiLine $line $usageLine DarkCyan Black; $line++ }
    if ($script:schedulePending.Count -gt 0) {
        Set-UiLine $line (Get-PanelText 'ps.console.schedule_pending' @{ count = $script:schedulePending.Count }) DarkCyan Black; $line++
    }
    $timersLine = Get-PanelTimersLine $script:panelTimersSync
    if ($timersLine) { Set-UiLine $line $timersLine DarkCyan Black; $line++ }
    $keptAwake = @($Rows | Where-Object { [int]$script:sleepState.Timers[[string]$_.Dir].Value.Volatile -gt 0 })
    if ($script:sleepEnabled -and $keptAwake.Count -gt 0) {
        Set-UiLine $line (Get-PanelText 'ps.console.kept_awake' @{ agents = (($keptAwake | ForEach-Object { [string]$_.Бот }) -join ', ') }) DarkCyan Black; $line++
    }
    $exhausted = @($stalled | Where-Object { (Get-WakeAttempts $_.Dir) -ge $wakeMaxAttempts })
    if ($exhausted.Count -gt 0) {
        Set-UiLine $line (Get-PanelText 'ps.console.wake_exhausted' @{ count = $wakeMaxAttempts; agents = (($exhausted | ForEach-Object { [string]$_.Бот }) -join ', ') }) Magenta Black
        $line++
    }
    if ($outside.Count -gt 0) {
        Set-UiLine $line (Get-PanelText 'ps.console.outside_tab' @{ agents = (($outside | ForEach-Object { [string]$_.Бот }) -join ', ') }) Yellow Black
        $line++
    }
    if ($script:accessGuardLine) {
        Set-UiLine $line $script:accessGuardLine $(if ($script:accessGuardAlarm) { [ConsoleColor]::Red } else { [ConsoleColor]::DarkYellow }) Black; $line++
    }
    Set-UiLine $line (Get-PanelText 'ps.console.keys' @{ sleep = $(if ($script:sleepEnabled) { Get-PanelText 'ps.common.on' } else { Get-PanelText 'ps.common.off' }) }) Yellow Black; $line++
    Set-UiLine $line $Notice $(if (Test-PanelErrorText $Notice) { [ConsoleColor]::Red } else { [ConsoleColor]::DarkGray }) Black; $line++

    # Очищаем только хвост от более длинного предыдущего представления.
    while ($line -lt $script:uiLineCount) {
        Set-UiLine $line '' Gray Black
        $line++
    }
    $script:uiLineCount = $line
    $host.UI.RawUI.CursorPosition = New-Object Management.Automation.Host.Coordinates 0, $line
}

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

function Restart-AgentFromRow($Row) {
    if (Test-RowAlive $Row) {
        $oldPid = [int]$Row.ProcessId
        Stop-AgentFromRow $Row
        if (-not (Wait-AgentProcessExit $oldPid)) { throw (Get-PanelText 'ps.restart.timeout' @{ pid = $oldPid }) }
    }
    $script:processSnapshot = $null
    $fresh = Find-RowByKey @(Get-AgentStatusRows) ([string]$Row.Key)
    Start-AgentFromRow $(if ($fresh) { $fresh } else { $Row })
}

# Остановка секретаря кнопкой — решение оператора, а не падение: отметка на диске
# не даёт сторожу и старту супервизора поднять его снова. Запуск отметку снимает и
# обнуляет счёт подъёмов сторожа. У Claude и Codex отметки нет: их держит сон.
function Set-SecretaryOperatorIntent($Row, [bool]$Stopped) {
    if (-not $Row -or $Row.Kind -ne 'secretary' -or -not $Row.Dir) { return }
    if ($Stopped) { Set-SecretaryOperatorStop ([string]$Row.Dir) }
    else { Clear-SecretaryOperatorStop ([string]$Row.Dir) }
    Reset-SecretaryWatch $script:secretaryWatch ([string]$Row.Dir)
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

function Invoke-PanelAction([string]$Action, $Row, [string]$Value, [object[]]$Rows) {
    $needsRow = @($script:panelActions.Actions | Where-Object { $_.id -eq $Action -and $_.scope -in @('agent', 'chat') }).Count -gt 0
    if ($needsRow -and -not $Row) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.no_agent')) }
    # Агент без каталога (негодный проект в реестре): действие с ним — отказ с причиной. Действия
    # флота (выход, сон, «остановить всех») выбранная строка не касается.
    if ($needsRow -and $Row.Problem) { return (New-PanelActionResult $false ([string]$Row.Problem)) }
    $name = $(if ($Row) { '{0}/{1}' -f (Get-RowProviderLabel $Row), $Row.Бот } else { '' })
    switch ($Action) {
        'start' {
            if (Test-RowAlive $Row) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.already_running' @{ name = $name })) }
            if ($Row.StateCode -eq 'need-token') { return (New-PanelActionResult $false (Get-PanelText 'ps.action.no_token' @{ name = $name })) }
            Start-AgentFromRow $Row
            Set-SecretaryOperatorIntent $Row $false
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
            if (-not (Test-RowAlive $Row)) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.not_running' @{ name = $name })) }
            Set-SecretaryOperatorIntent $Row $true
            Stop-AgentFromRow $Row
            return (New-PanelActionResult $true (Get-PanelText 'ps.action.stopping' @{ name = $name }))
        }
        'restart' {
            Restart-AgentFromRow $Row
            Set-SecretaryOperatorIntent $Row $false
            return (New-PanelActionResult $true (Get-PanelText 'ps.action.restarting' @{ name = $name }) 1500)
        }
        'wake' {
            if (-not (Get-RowEngine $Row).wake) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.wake_claude_only')) }
            if (-not (Test-RowAlive $Row)) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.wake_no_window' @{ name = $name })) }
            Send-AgentWake $Row
            # Ручная побудка не тратит автоматические попытки, но сбрасывает паузу —
            # иначе авто сработает сразу следом.
            $wake = $script:wakeState[$Row.Dir]
            if ($wake) { $wake.LastAttempt = Get-Date }
            return (New-PanelActionResult $true (Get-PanelText 'ps.action.wake_sent' @{ name = $name }) 3000)
        }
        'model' {
            if (-not (Get-RowEngine $Row).liveModelSwitch) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.model_codex')) }
            $choice = $claudeModelChoices | Where-Object { $_.Id -eq $Value } | Select-Object -First 1
            if (-not $choice) { return (New-PanelActionResult $false (Get-PanelText 'ps.action.model_unknown' @{ model = $Value })) }
            if ($choice.Id -eq $Row.ModelId) { return (New-PanelActionResult $true (Get-PanelText 'ps.action.model_same' @{ model = $choice.Label })) }
            $wasRunning = Test-RowAlive $Row
            # Модель живёт в реестре (её читает лаунчер); model.txt — копия. Агент вне реестра
            # (старая схема) — только model.txt.
            $agentId = Split-Path -Leaf $Row.Dir
            & node (Join-Path $repoRoot 'console-core\model-cli.mjs') set $agentId $choice.Id 2>&1 | Out-Null
            if ($LASTEXITCODE -ne 0) { Set-Content -LiteralPath (Join-Path $Row.Dir 'model.txt') -Value $choice.Id -Encoding Ascii -NoNewline }
            if ($wasRunning) {
                Restart-AgentFromRow $Row
                return (New-PanelActionResult $true (Get-PanelText 'ps.action.model_resume' @{ bot = $Row.Бот; model = $choice.Label }) 1500)
            }
            return (New-PanelActionResult $true (Get-PanelText 'ps.action.model_set' @{ bot = $Row.Бот; model = $choice.Label }))
        }
        'stop-all' {
            $alive = @($Rows | Where-Object { Test-RowAlive $_ })
            if ($alive.Count -eq 0) { return (New-PanelActionResult $true (Get-PanelText 'ps.action.stop_all_none')) }
            # Все сразу и с общим пределом (panel/agent-quit.ps1): занятый агент не держит ни
            # остальных, ни ответ на команду. Пока ждём, пульс идёт — служба не «зависла».
            $result = Stop-AgentRowsBounded $alive -OnProgress {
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
                $stopped = Invoke-PanelAction 'stop-all' $Row '' $Rows
                $message = (Get-PanelText 'ps.action.quit_all') + ' ' + [string]$stopped.Message
                return (New-PanelActionResult ([bool]$stopped.Ok) $message 0 $true)
            }
            return (New-PanelActionResult $true (Get-PanelText 'ps.action.quit') 0 $true)
        }
    }
    return (New-PanelActionResult $false (Get-PanelText 'ps.action.unknown' @{ action = $Action }))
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

function Invoke-PanelActionSafely([string]$Action, $Row, [string]$Value, [object[]]$Rows) {
    try {
        $result = Invoke-PanelAction $Action $Row $Value $Rows
        if (-not $result.Ok -and -not (Test-PanelErrorText $result.Message)) { $result.Message = Format-PanelError $result.Message }
        return $result
    }
    catch { return (New-PanelActionResult $false (Format-PanelError $_.Exception.Message)) }
}

function Read-ClaudeModelChoice([object[]]$Rows, [int]$SelectedIndex) {
    Show-InteractiveDashboard $Rows $SelectedIndex (Get-PanelText 'ps.console.model_prompt')
    while ($true) {
        $choiceKey = [Console]::ReadKey($true).Key
        switch ($choiceKey) {
            { $_ -in @('D1', 'NumPad1') } { return 'claude-fable-5-1' }
            { $_ -in @('D2', 'NumPad2') } { return 'claude-opus-5-5' }
            { $_ -in @('D3', 'NumPad3') } { return 'claude-sonnet-5-5' }
            'Escape' { return $null }
        }
    }
}

function Wait-AgentProcessExit([int]$ProcessId, [int]$TimeoutMilliseconds = 5000) {
    $deadline = (Get-Date).AddMilliseconds($TimeoutMilliseconds)
    while ((Get-Date) -lt $deadline) {
        if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) { return $true }
        Start-Sleep -Milliseconds 100
    }
    return $false
}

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
$eventPrefix = "AgentConsole-$PID-"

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
    $tickMilliseconds = Get-SupervisorTickMilliseconds $script:headless
    while ($true) {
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
            # Реестр поменяли в вебе — пересчитать сразу, даже когда флот стоит
            # без живых агентов и периодического пересчёта нет.
            if (-not $refreshAfter -and (Test-RegistryChanged)) { $refreshAfter = Get-Date }
            if ((Get-Date) -ge $script:nextResultsCleanup) {
                $script:nextResultsCleanup = (Get-Date).AddMinutes(1)
                Remove-StalePanelResults $script:resultsDir (Get-Date)
            }
        }

        if ($refreshAfter -and (Get-Date) -ge $refreshAfter) {
            $script:processSnapshot = $null
            $newRows = @(Get-AgentStatusRows)

            # Оборванного агента панель поднимает сама: оператор может отойти от
            # компьютера, а сессия будет стоять ровно до его возвращения.
            $wakeNotice = Invoke-AgentAutoWake (Get-ActiveRows $newRows)
            if ($wakeNotice) {
                $newRows = @(Get-AgentStatusRows)  # в статусе появился счётчик попыток
                $notice = $wakeNotice
            }
            # Упавшего секретаря тоже поднимает панель: сообщением его не разбудить.
            $reviveNotice = ''
            try { $reviveNotice = Invoke-SecretaryWatch $newRows }
            catch { $reviveNotice = Get-PanelText 'ps.notice.secretary_watch_failed' @{ error = $_.Exception.Message } }
            if ($reviveNotice) {
                $script:processSnapshot = $null
                $newRows = @(Get-AgentStatusRows)
                $notice = $reviveNotice
            }
            $newSignature = Get-StatusSignature $newRows
            $script:latestRows = $newRows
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
        # закрывать пульт: 03.09.2026 пустое исключение внутри пробы уронило всю
        # панель, и оператор остался без управления флотом из-за одного
        # неудачного сетевого запроса.
        # Включённые строки — один раз на тик: ими пользуются все подсистемы ниже.
        $activeRows = Get-ActiveRows $rows
        $sleepNotice = ''
        try { $sleepNotice = Update-AgentSleep $activeRows }
        catch { $sleepNotice = Get-PanelText 'ps.notice.sleep_failed' @{ error = $_.Exception.Message } }
        if ($sleepNotice) {
            $notice = $sleepNotice
            $refreshAfter = (Get-Date).AddMilliseconds(700)
        }

        # Расписание. Пересмотр раз в минуту — он читает транскрипты и зовёт node,
        # это дорого для тика цикла. Доставка проверяется на каждом тике: она
        # состоит из сравнений по памяти, пока доставлять нечего.
        if ((Get-Date) -ge $script:scheduleNextSweep) {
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
        if ((Get-Date) -ge $script:modelServerNextEnsure) {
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
        try { $deliveryNotice = Invoke-ScheduleDelivery $activeRows }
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
        if (-not $refreshAfter -and ((Test-AnyRowAlive $rows) -or
                $script:sleepEnabled -or $script:schedulePending.Count -gt 0 -or $secretaryBots.Count -gt 0)) {
            $refreshAfter = (Get-Date).AddSeconds(4)
        }

        # Пульс снимка: веб отличает живой супервизор от упавшего по свежести.
        if (((Get-Date) - $script:lastPublishAt).TotalSeconds -ge $statusHeartbeatSeconds) {
            Publish-PanelStatus $script:latestRows
        }

        Start-Sleep -Milliseconds $tickMilliseconds
    }
}
finally {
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
