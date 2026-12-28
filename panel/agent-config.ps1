# Реестр агентов для PowerShell-стороны: панель и лаунчер его только ЧИТАЮТ.
#
# Пишет реестр ядро на Node (console-core/), им пользуется веб-панель. Здесь —
# чтение, разбор старых launcher'ов для разового переезда и сборка настроек
# изоляции проектов для `claude --settings`. Схема — docs/КОНФИГУРАЦИЯ.md.

# Программы не ищутся в текущей папке (console-core\platform\exec-search.mjs). Этот файл
# подключает каждый лаунчер, и переменная достаётся claude, его плагину, роутеру и мостам.
$env:NoDefaultCurrentDirectoryInExePath = '1'
# Свой Node установочного файла (console-core\platform\bundled.mjs). Панель уже отдала его в PATH;
# здесь — для окон, открытых мимо неё (консольная панель для отладки).
$bundledNodeDir = Join-Path (Split-Path $PSScriptRoot -Parent) 'runtime\node'
if ((Test-Path -LiteralPath (Join-Path $bundledNodeDir 'node.exe')) -and -not (";$env:PATH;".Contains(";$bundledNodeDir;"))) { $env:PATH = "$bundledNodeDir;$env:PATH" }
# Остальные свои — последними, как в bundled.mjs: git, bun и ffmpeg человека главнее.
foreach ($bundledSub in @('git\cmd', 'bun', 'ffmpeg')) {
    $bundledDir = Join-Path (Split-Path $PSScriptRoot -Parent) "runtime\$bundledSub"
    if ((Test-Path -LiteralPath $bundledDir) -and -not (";$env:PATH;".ToLowerInvariant().Contains(";$($bundledDir.ToLowerInvariant());"))) { $env:PATH = "$env:PATH;$bundledDir" }
}

# Папка Liver (console-core\paths.mjs, activeLiverRoot): data рядом с программой, если
# установщик положил туда метку (Get-OwnLiverDataRoot в i18n.ps1), иначе %USERPROFILE%\Desktop\Liver\data,
# если есть метка переезда liver-data.json или нет прежнего каталога панели (новая
# установка); иначе — прежние места. Явные AGENT_CONSOLE_* сильнее.
function Get-LiverDataRoot {
    $own = Get-OwnLiverDataRoot
    if ($own) { return $own }
    $dir = Join-Path $env:USERPROFILE 'Desktop\Liver\data'
    if (Test-Path -LiteralPath (Join-Path $dir 'liver-data.json') -PathType Leaf) { return $dir }
    if (-not (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.agent-console'))) { return $dir }
    return $null
}
function Get-AgentDataDir([string]$Part) {
    $root = Get-LiverDataRoot
    if ($root) { return (Join-Path $root (@{ panel = 'panel'; claude = 'agents\claude'; codex = 'agents\codex'; secretary = 'secretary' }[$Part])) }
    return (Join-Path $env:USERPROFILE (@{ panel = '.agent-console'; claude = '.claude\channels'; codex = '.codex\channels'; secretary = '.secretary' }[$Part]))
}

function Get-AgentConsoleHome {
    if ($env:AGENT_CONSOLE_HOME) { return [IO.Path]::GetFullPath($env:AGENT_CONSOLE_HOME) }
    return (Get-AgentDataDir 'panel')
}

. (Join-Path $PSScriptRoot 'i18n.ps1')
. (Join-Path $PSScriptRoot 'engines.ps1')

function Get-AgentConsoleConfigPath { return (Join-Path (Get-AgentConsoleHome) 'config.json') }

# Каталоги состояния. Переменные AGENT_CONSOLE_* нужны тестам и прогону -Once:
# проверка обязана работать на временных каталогах и не трогать живое.
# Агенты, разложенные по проектам (projectsRoot в console-core\paths.mjs): data\projects\<проект>\<агент>,
# если метка говорит layout: 2; иначе $null. Метка не читается — исключение, а не прежнее место.
function Get-ProjectsRoot {
    $root = Get-LiverDataRoot
    if (-not $root) { return $null }
    $marker = Join-Path $root 'liver-data.json'
    if (-not (Test-Path -LiteralPath $marker -PathType Leaf)) { return $null }
    if ([string](Read-Utf8Text $marker | ConvertFrom-Json).layout -ne '2') { return $null }
    return (Join-Path $root 'projects')
}
function Get-ClaudeChannelsRoot {
    if ($env:AGENT_CONSOLE_CLAUDE_CHANNELS) { return [IO.Path]::GetFullPath($env:AGENT_CONSOLE_CLAUDE_CHANNELS) }
    $projects = Get-ProjectsRoot
    if ($projects) { return (Join-Path $projects '_outside') }
    return (Get-AgentDataDir 'claude')
}
function Get-CodexChannelsRoot {
    if ($env:AGENT_CONSOLE_CODEX_CHANNELS) { return [IO.Path]::GetFullPath($env:AGENT_CONSOLE_CODEX_CHANNELS) }
    $projects = Get-ProjectsRoot
    if ($projects) { return (Join-Path $projects '_outside') }
    return (Get-AgentDataDir 'codex')
}
function Get-SecretaryRoot {
    if ($env:AGENT_CONSOLE_SECRETARY_HOME) { return [IO.Path]::GetFullPath($env:AGENT_CONSOLE_SECRETARY_HOME) }
    return (Get-AgentDataDir 'secretary')
}

function Read-Utf8Text([string]$Path) {
    # ReadAllText с UTF8 сам снимает BOM, если он есть.
    return [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8)
}

# Идёт переезд данных (install/move-to-liver.mjs, install/move-to-projects.mjs), и службу
# поднимать нельзя: та же метка «панель остановлена нарочно», что у console-core/
# panel-stop-mark.mjs (moveHold) — файл liver-panel-<пользователь>-<порт>.stopped.json во
# временной папке пользователя, reason "move", срок не вышел, процесс переезда жив и тот самый
# (запущен не позже записанного в started: номер умершего переезда мог достаться другой,
# позже запущенной программе). Иначе $null.
#
# Временная папка — как у Node (os.tmpdir()): TEMP, потом TMP, потом SystemRoot\temp, без
# косой черты в конце. [IO.Path]::GetTempPath() берёт TMP первым: при разных TEMP и TMP
# супервизор искал бы метку не там, где её пишет переезд.
function Get-NodeTempDir {
    foreach ($name in @('TEMP', 'TMP')) {
        $value = [Environment]::GetEnvironmentVariable($name)
        if ($value) { return $value.TrimEnd('\') }
    }
    $root = $(if ($env:SystemRoot) { $env:SystemRoot } else { $env:windir })
    return (Join-Path $root 'temp')
}

function Get-MoveHold([string]$Dir = (Get-NodeTempDir), [datetime]$Now = (Get-Date)) {
    $port = 0
    try {
        $settings = [IO.File]::ReadAllText((Join-Path (Get-AgentConsoleHome) 'web-panel.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
        $port = [int]$settings.port
    } catch { return $null }
    if ($port -le 0) { return $null }
    $user = ([string]$env:USERNAME) -replace '[^A-Za-z0-9_.-]', '_'
    if (-not $user) { $user = 'user' }
    $path = Join-Path $Dir ('liver-panel-{0}-{1}.stopped.json' -f $user, $port)
    if (-not [IO.File]::Exists($path)) { return $null }
    try { $mark = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) | ConvertFrom-Json } catch { return $null }
    if ([string]$mark.reason -ne 'move') { return $null }
    $nowMs = [DateTimeOffset]::new($Now.ToUniversalTime()).ToUnixTimeMilliseconds()
    if (-not ([double]$mark.until -gt $nowMs)) { return $null }
    $movePid = 0
    if ([int]::TryParse([string]$mark.pid, [ref]$movePid) -and $movePid -gt 0) {
        $mover = Get-Process -Id $movePid -ErrorAction SilentlyContinue
        if (-not $mover) { return $null }
        $startedMs = 0.0
        if ($null -ne $mark.started -and [double]::TryParse([string]$mark.started, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$startedMs)) {
            $actual = $null
            try { $actual = [DateTimeOffset]::new($mover.StartTime).ToUnixTimeMilliseconds() } catch { }
            # Сверка односторонняя и с тем же допуском, что в panel-stop-mark.mjs
            # (START_TIME_SLACK_MS): записанное «сейчас минус uptime» Node позже времени
            # создания процесса, а получивший номер умершего переезда запущен позже его.
            if ($null -ne $actual -and $actual -gt ($startedMs + 5000)) { return $null }
        }
    }
    return $mark
}

function Write-Utf8NoBomAtomic([string]$Path, [string]$Text) {
    $dir = Split-Path $Path -Parent
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $tmp = '{0}.tmp-{1}' -f $Path, ([guid]::NewGuid().ToString('N'))
    [IO.File]::WriteAllText($tmp, $Text, (New-Object Text.UTF8Encoding $false))
    # [NullString]::Value, а не $null: $null PowerShell передал бы пустой строкой,
    # и Replace счёл бы её путём резервной копии.
    if (Test-Path -LiteralPath $Path) { [IO.File]::Replace($tmp, $Path, [NullString]::Value) }
    else { [IO.File]::Move($tmp, $Path) }
}

# $null — реестра нет (первый запуск). Нечитаемый реестр — исключение, а не
# пустой список: пустой выглядел бы как «агентов нет», и панель промолчала бы.
function Read-AgentConsoleConfig([string]$Path = (Get-AgentConsoleConfigPath)) {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    try { $raw = Read-Utf8Text $Path | ConvertFrom-Json }
    catch { throw (Get-PanelText 'ps.config.unreadable' @{ path = $Path; error = $_.Exception.Message }) }

    $projects = @()
    foreach ($p in @($raw.projects)) {
        if (-not $p) { continue }
        $projects += [pscustomobject]@{
            Id        = [string]$p.id
            Name      = $(if ($p.name) { [string]$p.name } else { [string]$p.id })
            WorkDir   = [string]$p.workDir
            DataDir   = [string]$p.dataDir
            Isolation = $(if ($p.isolation -eq 'separate-user') { 'separate-user' } else { 'shared-user' })
            # «Только свои файлы» (isolated в console-core\config.mjs): по умолчанию выключено.
            Isolated  = ($p.isolated -eq $true)
        }
    }
    $agents = @()
    foreach ($a in @($raw.agents)) {
        if (-not $a) { continue }
        $id = [string]$a.id
        $engine = $(if ($a.engine) { [string]$a.engine } else { [string](Get-EngineTable).default })
        # Неизвестный движок (реестр более новой версии) читается как есть, без модели по
        # умолчанию; лаунчеры и супервизор его не поднимут (Get-EngineInfo откажет).
        $caps = $(if (Test-EngineKnown $engine) { Get-EngineInfo $engine } else { $null })
        # Значения по умолчанию — те же, что в console-core/config.mjs (normalizeConfig).
        $agents += [pscustomobject]@{
            Id               = $id
            Engine           = $engine
            Project          = [string]$a.project
            Purpose          = $(if ($a.purpose) { [string]$a.purpose } else { $id })
            Role             = [string]$a.role
            DefaultModel     = $(if ($a.defaultModel) { [string]$a.defaultModel } elseif ($caps) { [string]$caps.defaultModel } else { '' })
            PromptFile       = $(if ($a.promptFile) { [string]$a.promptFile } else { "agents/$id/prompt.md" })
            Enabled          = ($a.enabled -ne $false)
            # Поля агента Codex; у агентов Claude не используются.
            Effort           = $(if ($a.effort) { [string]$a.effort } else { 'high' })
            Sandbox          = $(if ($a.sandbox) { [string]$a.sandbox } else { 'workspace-write' })
            NetworkAccess    = ($a.networkAccess -eq $true)
            ApprovalPolicy   = $(if ($a.approvalPolicy) { [string]$a.approvalPolicy } else { 'never' })
            AllowNoIsolation = ($a.allowNoIsolation -eq $true)
            # Агент Claude: режим чатов (docs/ЧАТЫ.md). Значения по умолчанию и проверку
            # даёт ядро (normalizeChatRouting) — роутер получает поле как есть.
            ChatRouting      = $a.chatRouting
            # Агент Claude: работа в Chrome владельца (claude --chrome). По умолчанию выключено.
            Browser          = ($a.browser -eq $true)
        }
    }
    return [pscustomobject]@{
        # «Агенты» — заголовок по умолчанию (его пишет ядро): показывается на языке панели.
        PanelTitle = $(if ($raw.panelTitle -and [string]$raw.panelTitle -ne 'Агенты') { [string]$raw.panelTitle } else { Get-PanelText 'ps.panel_title' })
        Projects   = $projects
        Agents     = $agents
        Path       = $Path
    }
}

function Test-AgentId([string]$Id) {
    # Имена устройств Windows (con, nul, com1…) отвергаются: Test-Path такого
    # каталога состояния отвечает False, и лаунчер не поднял бы агента.
    return ($Id.Length -le 64 -and $Id -cmatch '^[a-z0-9]+(-[a-z0-9]+)*$' -and $Id -notmatch '^(con|prn|aux|nul|com[0-9]|lpt[0-9])$')
}

function Resolve-AgentConsolePath([string]$Path) {
    if (-not $Path) { return '' }
    if ([IO.Path]::IsPathRooted($Path)) { return [IO.Path]::GetFullPath($Path) }
    return [IO.Path]::GetFullPath((Join-Path (Get-AgentConsoleHome) $Path))
}

# Корни каталогов агентов и глубина каталога агента в каждом (agentRoots в console-core).
function Get-AgentRoots {
    $projects = Get-ProjectsRoot
    foreach ($source in @(@('claude', $env:AGENT_CONSOLE_CLAUDE_CHANNELS, (Get-ClaudeChannelsRoot)), @('codex', $env:AGENT_CONSOLE_CODEX_CHANNELS, (Get-CodexChannelsRoot)))) {
        if ($projects -and -not $source[1]) { [pscustomobject]@{ Engine = $source[0]; Root = $projects; Depth = 2 } }
        else { [pscustomobject]@{ Engine = $source[0]; Root = $source[2]; Depth = 1 } }
    }
}

# Проект агента по реестру; разобранный реестр помнится, пока файл не изменился: место агента
# спрашивают на каждом проходе службы.
$script:agentProjects = @{ Stamp = ''; Map = @{} }
function Get-RegisteredAgentProject([string]$AgentId) {
    $path = Get-AgentConsoleConfigPath
    if (-not (Test-Path -LiteralPath $path)) { return '' }
    $file = Get-Item -LiteralPath $path -Force
    $stamp = '{0}|{1}|{2}' -f $path, $file.LastWriteTimeUtc.Ticks, $file.Length
    if ($script:agentProjects.Stamp -ne $stamp) {
        # Нечитаемый реестр помнится так же, как прочитанный: ответ — то же исключение, без
        # повторного разбора файла на каждый вопрос (их задают на каждом проходе по агенту).
        $map = @{}
        $failure = ''
        try { foreach ($agent in @((Read-AgentConsoleConfig $path).Agents)) { $map[$agent.Id] = $agent.Project } }
        catch { $failure = $_.Exception.Message }
        $script:agentProjects = @{ Stamp = $stamp; Map = $map; Error = $failure }
    }
    if ($script:agentProjects.Error) { throw $script:agentProjects.Error }
    return [string]$script:agentProjects.Map[$AgentId]
}

# Ошибка пути агента с ключом словаря (как TextError в console-core): Get-AgentStateDirOrProblem
# отличает по нему «негодный проект» от прочих причин.
function New-AgentPathError([string]$Key, [hashtable]$Params) {
    $error_ = New-Object InvalidOperationException (Get-PanelText $Key $Params)
    $error_.Data['PanelKey'] = $Key
    return $error_
}

function Get-AgentStateDirIn([string]$Engine, [string]$AgentId, [string]$Project = '') {
    # id агента и проекта проверяются здесь, в самом построителе пути, а не только при записи
    # реестра: вписанный руками «..\..\x» вывел бы каталог с токеном за пределы корня агентов
    # (stateDir в console-core\paths.mjs). Негодный — исключение, а не путь.
    if (-not (Test-AgentId $AgentId)) { throw (New-AgentPathError 'registry.agent.bad_id' @{ name = (ConvertTo-Json -InputObject ([string]$AgentId) -Compress) }) }
    $caps = Get-EngineInfo $Engine
    $override = [Environment]::GetEnvironmentVariable([string]$caps.channelsEnv)
    $projects = $(if ($override) { $null } else { Get-ProjectsRoot })
    if ($projects) {
        if (-not $Project) { $Project = Get-RegisteredAgentProject $AgentId }
        if ($Project) {
            if (-not (Test-AgentId $Project)) { throw (New-AgentPathError 'registry.agent.bad_project' @{ name = $AgentId; project = (ConvertTo-Json -InputObject ([string]$Project) -Compress) }) }
            return (Join-Path (Join-Path $projects $Project) $AgentId)
        }
    }
    # Корень — по channelsEnv: агент на локальной модели делит его с агентами Codex (dirEngineOf).
    return (Join-Path $(if ([string]$caps.channelsEnv -eq [string](Get-EngineInfo 'codex').channelsEnv) { Get-CodexChannelsRoot } else { Get-ClaudeChannelsRoot }) $AgentId)
}

# Каталог агента или причина, почему его нет (stateDirOrProblem в console-core\paths.mjs) —
# для списков всех агентов: один агент с негодным проектом не роняет список, у него
# StateDir = $null (путей нет, запускать нечего), Problem — текст на языке панели.
function Get-AgentStateDirOrProblem([string]$Engine, [string]$AgentId, [string]$Project = '') {
    try { return [pscustomobject]@{ StateDir = (Get-AgentStateDirIn $Engine $AgentId $Project); Problem = '' } }
    catch {
        $key = [string]$_.Exception.Data['PanelKey']
        $problem = $(if ($key) { $_.Exception.Message } else { Get-PanelText 'registry.agent.no_state_dir' @{ name = $AgentId; error = $_.Exception.Message } })
        return [pscustomobject]@{ StateDir = $null; Problem = $problem }
    }
}

# Каталоги состояния ДРУГОГО агента — чтобы закрыть их (otherStateDirs в console-core\isolation.mjs).
# Каталог не определить (негодный проект) — закрываются все места, где он может лежать:
# каталог с его id в каждом корне агентов. Сам такой агент не запускается: его собственный
# расчёт (Get-AgentStateDir) по-прежнему бросает.
function Get-OtherAgentStateDirs($Agent) {
    $found = Get-AgentStateDirOrProblem ([string](Get-EngineInfo $Agent.Engine).id) $Agent.Id $Agent.Project
    if (-not $found.Problem) { return @($found.StateDir) }
    if (-not (Test-AgentId $Agent.Id)) { return @() }
    $dirs = @()
    foreach ($root in @(Get-AgentRoots)) {
        if (-not (Test-Path -LiteralPath $root.Root -PathType Container)) { continue }
        $parents = $(if ($root.Depth -eq 1) { @($root.Root) } else { @(Get-ChildItem -LiteralPath $root.Root -Directory -Force | ForEach-Object { $_.FullName }) })
        foreach ($parent in $parents) {
            $candidate = Join-Path $parent $Agent.Id
            if (Test-Path -LiteralPath $candidate) { $dirs += $candidate }
        }
    }
    return @($dirs | Select-Object -Unique)
}
function Get-ClaudeAgentStateDir([string]$AgentId) { return (Get-AgentStateDirIn 'claude' $AgentId) }
function Get-CodexAgentStateDir([string]$AgentId) { return (Get-AgentStateDirIn 'codex' $AgentId) }

# Каталог состояния агента реестра — по его движку (как stateDirOf в console-core).
function Get-AgentStateDir($Agent) {
    return (Get-AgentStateDirIn ([string](Get-EngineInfo $Agent.Engine).id) $Agent.Id $Agent.Project)
}

function Get-CodexHome {
    if ($env:CODEX_HOME) { return [IO.Path]::GetFullPath($env:CODEX_HOME) }
    return (Join-Path $env:USERPROFILE '.codex')
}

# Включён ли elevated-бэкенд песочницы Codex ([windows] sandbox = "elevated" в
# config.toml Codex). Только он умеет запрет чтения ("none") — без него Codex
# отказывает: «Restricted read-only access requires the elevated Windows sandbox
# backend» (проверено исполнением, Codex 0.166). Сами мы его не включаем: первый
# запуск elevated-песочницы просит права администратора.
function Test-CodexElevatedSandbox {
    $file = Join-Path (Get-CodexHome) 'config.toml'
    if (-not (Test-Path -LiteralPath $file)) { return $false }
    $section = ''
    foreach ($line in (Read-Utf8Text $file) -split "`r?`n") {
        $trimmed = ($line -replace '#.*$', '').Trim()
        if ($trimmed -match '^\[\s*([^\]]+?)\s*\]$') { $section = $matches[1]; continue }
        if ($section -eq 'windows' -and $trimmed -match '^sandbox\s*=\s*"elevated"$') { return $true }
        if ($section -eq '' -and $trimmed -match '^windows\.sandbox\s*=\s*"elevated"$') { return $true }
    }
    return $false
}

# Первый запуск: заготовка реестра с одним проектом-примером. Агентов нет —
# их заводят в веб-панели или переносят скриптом install\migrate-legacy-launchers.ps1.
function New-SampleAgentConsoleConfig([string]$Path = (Get-AgentConsoleConfigPath)) {
    $sample = [ordered]@{
        version    = 1
        panelTitle = 'Агенты'
        projects   = @([ordered]@{
            id = 'example'; name = 'Пример'; workDir = (Join-Path $env:USERPROFILE 'agent-projects\example'); isolation = 'shared-user'
        })
        agents     = @()
    }
    Write-Utf8NoBomAtomic $Path ((ConvertTo-Json -InputObject $sample -Depth 6) + "`n")
}

# --- Аргумент командной строки для внешней программы -------------------------
#
# Windows PowerShell 5.1 оборачивает аргумент с пробелами в кавычки, но кавычки
# ВНУТРИ не экранирует: промпт с «"» развалился бы на несколько аргументов, и
# CLI принял бы хвост роли за флаги. Экранируем сами по правилам CommandLineToArgvW.
# В PowerShell 7.3+ это делает сам движок, и двойное экранирование испортило бы
# текст, — поэтому только для 5.1.
function ConvertTo-NativeArgument([string]$Value) {
    if ($PSVersionTable.PSVersion.Major -ge 7) { return $Value }
    $escaped = [regex]::Replace($Value, '(\\*)"', { param($m) ($m.Groups[1].Value * 2) + '\"' })
    # Хвостовые обратные слэши перед закрывающей кавычкой удваиваются.
    return [regex]::Replace($escaped, '(\\+)$', { param($m) $m.Groups[1].Value * 2 })
}

# --- Изоляция проектов --------------------------------------------------------
#
# Агенты ОДНОГО проекта делят данные свободно — так задумано: несколько агентов
# работают над одним продуктом параллельно. Агенты РАЗНЫХ проектов не должны
# читать данные и токены друг друга. Здесь собираются правила запрета Claude Code
# (permissions.deny) на чтение и правку рабочих папок, папок данных и каталогов
# состояния чужих проектов.
#
# ЧЕСТНО О ПРЕДЕЛЕ: правила закрывают инструменты Read/Edit/Write (и поиск по
# файлам), но не команды оболочки — `type`, `Get-Content` или скрипт прочитают
# файл в обход. Настоящая граница — отдельная учётная запись Windows
# (isolation = "separate-user"), см. docs/БЕЗОПАСНОСТЬ.md.

# Путь в форме правил Claude Code: на Windows C:\Users\x → //c/Users/x.
#
# Путь в правиле — шаблон: запрет на папку «проект [2]» её НЕ закрывал, [2] значит «один
# знак из набора» (исполнением, Claude 2.1.332, 30.11.2026). Поэтому знаки шаблона
# заменяются на «?» — любой один знак. Годится только для ЗАПРЕТОВ: разрешение с «?»
# открыло бы и соседнюю папку. Тот же результат — claudeDenyPath в
# console-core\platform\paths.mjs (сверяет tests\Test-AgentConfig.ps1).
function ConvertTo-ClaudeRulePath([string]$Path) {
    $full = [IO.Path]::GetFullPath($Path).TrimEnd('\')
    if ($full -match '^([A-Za-z]):\\?(.*)$') {
        $rest = $matches[2] -replace '\\', '/'
        $rule = ('//{0}/{1}' -f $matches[1].ToLowerInvariant(), $rest).TrimEnd('/')
    }
    else { $rule = $full -replace '\\', '/' }
    return ($rule -replace '[\[\]*?]', '?')
}

# Папка разговоров Claude Code для рабочей папки: всё, кроме букв и цифр, — дефис
# (claudeProjectKey в console-core\isolation.mjs).
function ConvertTo-ClaudeProjectKey([string]$Path) {
    $full = [IO.Path]::GetFullPath($Path)
    if ($full.Length -gt 3) { $full = $full.TrimEnd('\') }
    return [regex]::Replace($full, '[^a-zA-Z0-9]', '-')
}

# Вход и история самих движков — закрыты всем агентам (engineSecretPaths в isolation.mjs).
function Get-EngineSecretPaths {
    $claudeDir = Join-Path $env:USERPROFILE '.claude'
    $codex = Get-CodexHome
    return [pscustomobject]@{
        Files = @((Join-Path $claudeDir '.credentials.json'), (Join-Path $claudeDir 'history.jsonl'), (Join-Path $env:USERPROFILE '.claude.json'), (Join-Path $codex 'auth.json'), (Join-Path $codex 'history.jsonl'))
        Dirs  = @((Join-Path $codex 'sessions'), (Join-Path $codex 'archived_sessions'))
    }
}

function Test-PathInside([string]$Child, [string]$Parent) {
    $c = [IO.Path]::GetFullPath($Child).TrimEnd('\') + '\'
    $p = [IO.Path]::GetFullPath($Parent).TrimEnd('\') + '\'
    return $c.StartsWith($p, [StringComparison]::OrdinalIgnoreCase)
}

# Каталоги состояния агентов, которых нет в реестре: Codex старой схемы
# (.codex\channels\<имя>, рабочая папка — поле workspace в agent.json) и секретарь
# (.secretary\<имя>, его папка — knowledgeDir в secretary.json). Anchor — путь, по
# которому определяется проект; пустой, если настройка не читается (тогда агент
# ничей). Папки агентов Codex, уже записанных в реестр, сюда не входят: их проект
# известен из реестра, а прежний agent.json мог остаться от старой схемы.
function Get-UnregisteredAgentDirs($Config = $null) {
    $registeredCodex = @{}
    foreach ($agent in @($(if ($Config) { $Config.Agents } else { @() }) | Where-Object { (Test-EngineKnown $_.Engine) -and (Get-EngineInfo $_.Engine).harness -eq 'codex' })) { $registeredCodex[$agent.Id] = $true }
    $found = @()
    foreach ($source in @(
        @{ Root = (Get-CodexChannelsRoot); File = 'agent.json'; Field = 'workspace'; Kind = 'outside-codex' },
        @{ Root = (Get-SecretaryRoot); File = 'secretary.json'; Field = 'knowledgeDir'; Kind = 'outside-secretary' })) {
        if (-not (Test-Path -LiteralPath $source.Root)) { continue }
        foreach ($dir in @(Get-ChildItem -LiteralPath $source.Root -Directory -ErrorAction SilentlyContinue)) {
            if ($source.Kind -eq 'outside-codex' -and $registeredCodex[$dir.Name]) { continue }
            $file = Join-Path $dir.FullName $source.File
            if (-not (Test-Path -LiteralPath $file)) { continue }
            $anchor = ''
            try { $anchor = [string](Read-Utf8Text $file | ConvertFrom-Json).($source.Field) } catch { $anchor = '' }
            $found += [pscustomobject]@{ Dir = $dir.FullName; Anchor = $anchor; Kind = $source.Kind }
        }
    }
    return $found
}

# Проект, чьей рабочей папке (или папке данных) принадлежит путь; при вложенных
# проектах — самый глубокий. Пустая строка — ничей.
function Get-PathOwnerProject($Config, [string]$Path) {
    if (-not $Path) { return '' }
    try { $full = [IO.Path]::GetFullPath($Path) } catch { return '' }
    $best = ''; $bestLength = -1
    foreach ($project in @($Config.Projects)) {
        foreach ($root in @($project.WorkDir, $project.DataDir)) {
            if (-not $root) { continue }
            $length = ([IO.Path]::GetFullPath($root)).Length
            if ((Test-PathInside $full $root) -and $length -gt $bestLength) { $best = $project.Id; $bestLength = $length }
        }
    }
    return $best
}

# Проект агента вне реестра (секретарь, Codex старой схемы) — для группы на обзоре.
# Явное поле project в его настройках, если такой проект есть; иначе — проект,
# чьей папке принадлежит его рабочая папка (knowledgeDir секретаря, workspace
# Codex). Раньше такие агенты всегда попадали в «Вне реестра», хотя работают на
# конкретный проект (владелец, 23.11.2026). Пустая строка — проект не определён.
function Get-OutsideAgentProject($Config, $Settings, [string]$AnchorField) {
    if (-not $Config -or -not $Settings) { return '' }
    $explicit = [string]$Settings.project
    if ($explicit -and @($Config.Projects | Where-Object { $_.Id -eq $explicit }).Count -gt 0) { return $explicit }
    return (Get-PathOwnerProject $Config ([string]$Settings.$AnchorField))
}

# Что чужое для агента — общий расчёт для обоих движков. Возвращает
# @{ Own = [пути]; Foreign = [@{ Path; Kind }]; Skipped = [пути] }. Kind говорит,
# ЧТО это за путь, — от него зависит, чем его закрывает движок (см.
# Get-CodexIsolationPlan): project — рабочая папка/папка данных чужого проекта,
# state-claude / state-codex — каталог состояния агента реестра, prompt — папка роли,
# outside-codex / outside-secretary — агент вне реестра, console — каталог консоли.
# Open — другие проекты, открытые агенту. По умолчанию проекты открыты друг другу;
# закрыт проект, если изолирован он или свой (projectClosed в console-core\isolation.mjs).
# Уровень «весь компьютер» здесь пока не учитывается.
function Test-ProjectClosed($Config, [string]$Own, [string]$Other) {
    if ($Own -eq $Other) { return $false }
    return (@($Config.Projects | Where-Object { ($_.Id -eq $Own -or $_.Id -eq $Other) -and $_.Isolated -eq $true }).Count -gt 0)
}

function Get-ProjectIsolationParts($Config, [string]$AgentId) {
    $agent = @($Config.Agents | Where-Object { $_.Id -eq $AgentId })[0]
    if (-not $agent) { throw "в реестре нет агента $AgentId" }
    $own = @($Config.Projects | Where-Object { $_.Id -eq $agent.Project })[0]
    $ownPaths = @()
    if ($own) {
        if ($own.WorkDir) { $ownPaths += $own.WorkDir }
        if ($own.DataDir) { $ownPaths += $own.DataDir }
    }
    $ownPaths += (Get-AgentStateDir $agent)

    $foreign = New-Object Collections.Generic.List[object]
    $add = { param($path, $kind) if ($path) { $foreign.Add([pscustomobject]@{ Path = $path; Kind = $kind }) } }
    $open = @()
    foreach ($project in @($Config.Projects | Where-Object { $_.Id -ne $agent.Project })) {
        if (-not (Test-ProjectClosed $Config $agent.Project $project.Id)) { $open += $project; continue }
        & $add $project.WorkDir 'project'
        & $add $project.DataDir 'project'
    }
    # Агент неизвестного этой версии движка не запускается здесь, его каталог неизвестен — пропуск (как isolationParts).
    foreach ($other in @($Config.Agents | Where-Object { (Test-EngineKnown $_.Engine) -and $_.Project -ne $agent.Project -and (Test-ProjectClosed $Config $agent.Project $_.Project) })) {
        # Вид — по ведущему: каталог агента на локальной модели устроен как у Codex.
        foreach ($dir in @(Get-OtherAgentStateDirs $other)) { & $add $dir ('state-' + [string](Get-EngineInfo $other.Engine).harness) }
        & $add (Split-Path (Resolve-AgentConsolePath $other.PromptFile) -Parent) 'prompt'
    }
    # Агенты вне реестра (Codex, секретарь) — тоже чьи-то: проект выводится из их
    # собственной настройки. Проект закрыт — закрыт и агент; «ничей» — когда изолирован
    # свой. Каталог секретаря закрыт всегда отдельным правилом (сессия личного аккаунта).
    # Только когда есть от кого изолировать.
    if ($foreign.Count -gt 0) {
        foreach ($outside in @(Get-UnregisteredAgentDirs $Config)) {
            $owner = Get-PathOwnerProject $Config $outside.Anchor
            if ($owner -ne $agent.Project -and (Test-ProjectClosed $Config $agent.Project $owner)) { & $add $outside.Dir $outside.Kind }
        }
    }

    $isNestedOwn = { param($path) @($ownPaths | Where-Object { Test-PathInside $_ $path }).Count -gt 0 }
    $seen = @{}
    $unique = @()
    foreach ($item in $foreign) {
        $key = [IO.Path]::GetFullPath($item.Path).TrimEnd('\').ToLowerInvariant()
        if ($seen[$key]) { continue }
        $seen[$key] = $true
        $unique += $item
    }
    # Каталог самой консоли (реестр, секрет веб-панели, настройки сессий агентов,
    # секрет 2FA и одобренные списки доступа) закрыт для ВСЕХ агентов, даже если
    # проект один. Иначе агент правкой config.json переписал бы себя в другой
    # проект (запреты собираются из реестра при следующем запуске), прочитав
    # web-panel.json — получил бы вход в панель и токены всех ботов, а прочитав
    # security\ — второй фактор владельца. Найдено ревью 31.10.2026. Расход
    # подписки агенту нужен — он получает его командой (Get-AgentUsageCommand),
    # которая отдаёт только расход, а не открытием каталога.
    $consoleHome = Get-AgentConsoleHome
    if (-not (& $isNestedOwn $consoleHome)) {
        # Роли чужих агентов по умолчанию лежат внутри — их покрывает общий запрет.
        $unique = @([pscustomobject]@{ Path = $consoleHome; Kind = 'console' }) + @($unique | Where-Object { -not (Test-PathInside $_.Path $consoleHome) })
    }

    $kept = @()
    $skipped = @()
    foreach ($item in $unique) {
        # Чужая папка, СОДЕРЖАЩАЯ свою (проект вложен в чужой), запрещена быть не
        # может: запрет победил бы и закрыл агенту его собственную работу.
        if (& $isNestedOwn $item.Path) { $skipped += $item.Path; continue }
        $kept += $item
    }
    return [pscustomobject]@{ Own = $ownPaths; Foreign = $kept; Skipped = $skipped; Open = $open }
}

# Возвращает @{ Deny = [string[]]; Skipped = [string[]] }. Каталог консоли и списки
# доступа закрыты всегда; чужие проекты — когда они есть.
function Get-ProjectIsolationRules($Config, [string]$AgentId) {
    $parts = Get-ProjectIsolationParts $Config $AgentId
    $deny = New-Object Collections.Generic.List[string]
    foreach ($item in $parts.Foreign) {
        $rule = ConvertTo-ClaudeRulePath $item.Path
        # Только Read и Edit: Claude Code сопоставляет с путями файлов лишь их
        # (Edit покрывает все правящие инструменты), а на Write(путь) печатает при
        # запуске предупреждение «is not matched by file permission checks» —
        # проверено исполнением claude 2.1.314.
        foreach ($tool in @('Read', 'Edit')) { $deny.Add(('{0}({1}/**)' -f $tool, $rule)) }
    }
    $both = { param($pattern) foreach ($tool in @('Read', 'Edit')) { $deny.Add(('{0}({1})' -f $tool, $pattern)) } }
    # Разговоры агентов чужих проектов в ~\.claude\projects (claudeDenyRules в
    # console-core\isolation.mjs): папка проекта и её подпапки «<ключ>-…», если так не
    # начинается своя папка.
    $projectsDir = Join-Path $env:USERPROFILE '.claude\projects'
    $ownKeys = @($parts.Own | ForEach-Object { ConvertTo-ClaudeProjectKey $_ })
    foreach ($item in @($parts.Foreign | Where-Object { $_.Kind -eq 'project' })) {
        $key = ConvertTo-ClaudeProjectKey $item.Path
        $rule = ConvertTo-ClaudeRulePath (Join-Path $projectsDir $key)
        & $both "$rule/**"
        if (-not @($ownKeys | Where-Object { $_.StartsWith("$key-", [StringComparison]::OrdinalIgnoreCase) }).Count) { & $both "$rule-*/**" }
    }
    # Каталоги секретарей — всегда: там сессия личного аккаунта владельца.
    foreach ($outside in @(Get-UnregisteredAgentDirs $Config | Where-Object { $_.Kind -eq 'outside-secretary' })) {
        $dir = $outside.Dir
        if (-not @($parts.Own | Where-Object { Test-PathInside $_ $dir }).Count) { & $both ('{0}/**' -f (ConvertTo-ClaudeRulePath $dir)) }
    }
    # Вход и история самих движков (engineSecretPaths).
    $engine = Get-EngineSecretPaths
    foreach ($file in $engine.Files) { & $both (ConvertTo-ClaudeRulePath $file) }
    foreach ($dir in $engine.Dirs) { & $both ('{0}/**' -f (ConvertTo-ClaudeRulePath $dir)) }
    # Токены ботов (.env) и файлы секретарей закрыты всем, свои тоже. Списки «кто может
    # командовать агентом» агент читает (владелец просит их проверить), но не правит: у ВСЕХ
    # агентов, свой тоже. Менять их можно только кодом владельца, правку в обход лаунчер
    # увидит и откатит (console-core\guard.mjs).
    # У агентов Codex реестра список — access.json их каталога, у старой схемы — agent.json.
    $leaves = @{ claude = @(@('.env', $true), @('access.json', $false)); codex = @(@('agent.json', $false), @('access.json', $false)) }
    $sources = @(foreach ($place in @(Get-AgentRoots)) { foreach ($leaf in $leaves[$place.Engine]) { @{ Root = $place.Root; Leaf = $leaf[0]; Read = $leaf[1]; Depth = $place.Depth } } })
    $sources += @{ Root = (Get-SecretaryRoot); Leaf = 'secretary.json'; Read = $true; Depth = 1 }
    foreach ($source in $sources) {
        # Последний «/*» добавляет формат ниже.
        $parent = (ConvertTo-ClaudeRulePath $source.Root) + ('/*' * ($source.Depth - 1))
        $tools = if ($source.Read) { @('Read', 'Edit') } else { @('Edit') }
        foreach ($tool in $tools) { $deny.Add(('{0}({1}/*/{2})' -f $tool, $parent, $source.Leaf)) }
    }
    # Без повторов (как Set в isolation.mjs): каталог секретаря бывает и чужим, и «всегда».
    $unique = New-Object Collections.Generic.List[string]
    $seen = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    foreach ($rule in $deny) { if ($seen.Add($rule)) { $unique.Add($rule) } }
    return [pscustomobject]@{ Deny = @($unique); Skipped = $parts.Skipped }
}

# --- Изоляция агентов Codex ---------------------------------------------------
#
# У Codex нет правил на файловые инструменты: всё, что делает модель, — команды
# оболочки, и закрыть их может только песочница. Что она умеет — проверено
# исполнением 31.10.2026 (Codex 0.166, Windows, elevated-песочница; подробно —
# codex-bridge/sandbox-profile.mjs и docs/БЕЗОПАСНОСТЬ.md):
#
# - ЗАПИСЬ закрывается песочницей workspace-write для КАЖДОГО агента отдельно:
#   писать можно только в свои папки и в папки открытых ему проектов (не изолированных). Это граница ОС, а не правило инструмента —
#   сильнее, чем у Claude. Свой каталог агента — только его state\ (outbox моста):
#   в самом каталоге лежат access.json и token.dpapi, и править собственный список
#   доступа агенту нельзя так же, как агенту Claude.
# - ЧТЕНИЕ закрывается записью "none" профиля прав — тоже граница ОС, но Codex
#   ставит её запретом на ОБЩУЮ группу всех песочниц машины и не снимает. Запрет
#   на папку, с которой работает другая песочница (агент Codex того проекта, Codex
#   самого оператора), отрезает от неё и их — посреди работы. Поэтому "none"
#   ставится только на то, что не нужно ни одной песочнице: каталоги состояния
#   агентов Claude, папки ролей, секретаря и каталог консоли. Папки закрытых проектов
#   и каталоги чужих агентов Codex остаются ЧИТАЕМЫМИ (их токены зашифрованы DPAPI
#   учётной записи оператора; песочница работает под своей и расшифровать не может).
#
# Отказ запуска (Problems) — только когда агенту закрыт хоть один проект, а изолировать
# нечем: это обещание изолированного проекта. Каталог консоли закрывается и без закрытых
# проектов — если песочница это умеет; не умеет (danger-full-access, нет
# elevated) — это Warnings, а не отказ: тот же предел, что у агента Claude, чьи
# запреты команды оболочки обходят.
#
# Возвращает @{ Needed; Profile (карта для CODEX_TELEGRAM_PERMISSIONS или $null);
# WritableRoots; Denied; Readable; Problems; Warnings }.
function Get-CodexIsolationPlan($Config, [string]$AgentId) {
    $agent = @($Config.Agents | Where-Object { $_.Id -eq $AgentId })[0]
    if (-not $agent) { throw "в реестре нет агента $AgentId" }
    $project = @($Config.Projects | Where-Object { $_.Id -eq $agent.Project })[0]
    $parts = Get-ProjectIsolationParts $Config $AgentId
    $writable = @()
    if ($project -and $project.DataDir) { $writable += $project.DataDir }

    $denied = @()
    $readable = @()
    foreach ($item in $parts.Foreign) {
        if ($item.Kind -in @('project', 'state-codex', 'outside-codex')) { $readable += $item.Path }
        else { $denied += $item.Path }
    }
    # Токены Claude и секретарей закрыты и в своём проекте (как codexIsolationPlan в isolation.mjs).
    $tokenDirs = @($Config.Agents | Where-Object { (Test-EngineKnown $_.Engine) -and (Get-EngineInfo $_.Engine).tokenStore -eq 'env-file' } | ForEach-Object { Get-OtherAgentStateDirs $_ })
    $tokenDirs += @(Get-UnregisteredAgentDirs $Config | Where-Object { $_.Kind -eq 'outside-secretary' } | ForEach-Object { $_.Dir })
    foreach ($tokenDir in $tokenDirs) {
        $covered = @($denied | Where-Object { Test-PathInside $tokenDir $_ }).Count -gt 0 -or @($parts.Own | Where-Object { Test-PathInside $_ $tokenDir }).Count -gt 0
        if (-not $covered) { $denied += $tokenDir }
    }
    # Вход и история движков (engineSecretPaths в isolation.mjs). Песочница Codex закрывает
    # только папки: папка Claude — целиком, вход и история в папке Codex открыты его командам.
    $engine = Get-EngineSecretPaths
    foreach ($path in @((Join-Path $env:USERPROFILE '.claude')) + @($engine.Dirs)) {
        if (-not @($denied | Where-Object { Test-PathInside $path $_ }).Count) { $denied += [IO.Path]::GetFullPath($path) }
    }
    # Открытые проекты — на запись, как свой (codexIsolationPlan): кроме того, что лежит
    # внутри закрытого. Закрытый проект внутри открытого — только чтение.
    $openDirs = @()
    foreach ($openProject in @($parts.Open)) {
        foreach ($dir in @($openProject.WorkDir, $openProject.DataDir)) {
            if (-not $dir) { continue }
            $full = [IO.Path]::GetFullPath($dir)
            $key = $full.TrimEnd('\').ToLowerInvariant()
            $taken = @(@($parts.Own) + @($openDirs) | Where-Object { [IO.Path]::GetFullPath($_).TrimEnd('\').ToLowerInvariant() -eq $key }).Count -gt 0
            if (-not $taken -and -not @($denied | Where-Object { Test-PathInside $full $_ }).Count) { $openDirs += $full }
        }
    }
    $writable += $openDirs
    $nestedClosed = @($readable | Where-Object { $r = $_; @($openDirs | Where-Object { (Test-PathInside $r $_) -and ([IO.Path]::GetFullPath($r).TrimEnd('\').ToLowerInvariant() -ne $_.TrimEnd('\').ToLowerInvariant()) }).Count -gt 0 })
    $needed = (@($parts.Foreign | Where-Object { $_.Kind -ne 'console' }).Count -gt 0)
    $problems = @()
    $warnings = @()
    $codexProfile = $null
    $reason = ''
    # Агент на локальной модели — всегда в песочнице без elevated (её задаёт мост): запись она
    # закрывает по профилю, запрет чтения не исполняет — профиль без 'none' (isolation.mjs).
    $unelevated = ([string](Get-EngineInfo $agent.Engine).windowsSandbox -eq 'unelevated')
    if ($agent.Sandbox -eq 'danger-full-access') {
        $reason = 'песочница danger-full-access: команды агента выполняются без песочницы, закрыть чужие проекты и каталог консоли нечем'
    }
    elseif ($denied.Count -gt 0 -and -not $unelevated -and -not (Test-CodexElevatedSandbox)) {
        $reason = 'запрет чтения токенов и каталога консоли требует elevated-песочницы Codex ([windows] sandbox = "elevated" в config.toml Codex)'
    }
    elseif ($denied.Count -gt 0) {
        if ($unelevated) { $reason = Get-PanelText 'isolation.problem.unelevated_reads' -Lang ru }
        $ownMode = $(if ($agent.Sandbox -eq 'read-only') { 'read' } else { 'write' })
        $map = New-Object Collections.Generic.List[object]
        $map.Add(@(':root', 'read'))
        if ($project -and $project.WorkDir) { $map.Add(@($project.WorkDir, $ownMode)) }
        if ($project -and $project.DataDir) { $map.Add(@($project.DataDir, $ownMode)) }
        foreach ($path in $openDirs) { $map.Add(@($path, $ownMode)) }
        # Из своего state\ — на запись только outbox (кроме read-only). Остальное пишет мост
        # с правами владельца, и подмена ссылкой вывела бы его запись из песочницы. Это папка,
        # из которого модель отправляет файлы (как writableRoots без профиля).
        $map.Add(@((Join-Path (Get-AgentStateDir $agent) 'state\outbox'), $ownMode))
        # Служебные папки проекта — только чтение: тот же список, что PROJECT_READONLY_DIRS
        # в codex-bridge\sandbox-profile.mjs.
        if ($ownMode -eq 'write') {
            $ownDirs = $(if ($project) { @($project.WorkDir, $project.DataDir) } else { @() })
            foreach ($path in @($ownDirs) + @($openDirs)) {
                if ($path) { foreach ($name in @('.git', '.claude', '.codex', '.agents')) { $map.Add(@((Join-Path $path $name), 'read')) } }
            }
            foreach ($path in $nestedClosed) { $map.Add(@($path, 'read')) }
        }
        if (-not $unelevated) { foreach ($path in $denied) { $map.Add(@($path, 'none')) } }
        $codexProfile = [ordered]@{ filesystem = $map.ToArray(); network = [bool]$agent.NetworkAccess }
    }
    if ($reason) {
        if ($needed) { $problems += $reason } else { $warnings += $reason }
    }
    return [pscustomobject]@{
        Needed        = $needed
        Profile       = $codexProfile
        WritableRoots = $writable
        Denied        = $denied
        Readable      = $readable
        Problems      = $problems
        Warnings      = $warnings
    }
}

# --- Памятка агенту и расход подписки -----------------------------------------
#
# Что агент такое и что умеет сверх роли (проект и изоляция, Telegram и список
# доступа, расход подписки, таймеры, что передавать владельцу) — ОДИН файл
# console-core\agent-guide.md на все виды агентов. Роль пишет владелец, памятку —
# консоль: лаунчер Claude кладёт её в --append-system-prompt, лаунчеры Codex — в
# AGENT_CONSOLE_EXTRA_INSTRUCTIONS (мост дописывает к инструкциям потока).
#
# Расход подписки лежит в закрытом каталоге консоли, поэтому агент получает
# КОМАНДУ, которая печатает только расход (console-core\usage-report.mjs), и
# разрешение исполнять её без вопроса.

function Get-AgentConsoleRepoRoot { return (Split-Path $PSScriptRoot -Parent) }

function Get-AgentUsageCommand([string]$ConsoleHome = (Get-AgentConsoleHome)) {
    $script = (Join-Path (Get-AgentConsoleRepoRoot) 'console-core\usage-report.mjs') -replace '\\', '/'
    return ('node "{0}" --home "{1}"' -f $script, ($ConsoleHome -replace '\\', '/'))
}

# Памятка для движка claude или codex. Блоки {{#claude}}…{{/claude}} и
# {{#codex}}…{{/codex}} остаются только у своего движка; подстановки — ровно
# перечисленные ниже (tests/test-docs.mjs сверяет набор с шаблоном равенством).
# TimerCommand — команда таймеров (agent-timer-hooks.ps1); у Codex её нет: в
# каталог консоли его песочница не пишет.
function Get-AgentGuide([string]$Engine, [string]$AgentId, [string]$ProjectId, [string]$ProjectDir, [string]$DataDir = '',
    [string]$TimerCommand = '', [string]$ConsoleHome = (Get-AgentConsoleHome)) {
    if ($Engine -notin @('claude', 'codex')) { throw "памятка агенту: неизвестный движок $Engine" }
    $text = Read-Utf8Text (Join-Path (Get-AgentConsoleRepoRoot) 'console-core\agent-guide.md')
    $text = [regex]::Replace($text, '(?s)\{\{#(claude|codex)\}\}\r?\n(.*?)\{\{/\1\}\}\r?\n?', {
        param($m) $(if ($m.Groups[1].Value -eq $Engine) { $m.Groups[2].Value } else { '' })
    })
    $values = [ordered]@{
        '{{AGENT_ID}}'      = $AgentId
        '{{PROJECT_ID}}'    = $(if ($ProjectId) { $ProjectId } else { 'вне реестра' })
        '{{PROJECT_DIR}}'   = $(if ($ProjectDir) { $ProjectDir } else { 'не задана' })
        '{{DATA_DIR}}'      = $(if ($DataDir) { $DataDir } else { 'нет' })
        '{{USAGE_COMMAND}}' = (Get-AgentUsageCommand $ConsoleHome)
        '{{TIMER_COMMAND}}' = $TimerCommand
    }
    foreach ($key in $values.Keys) { $text = $text.Replace($key, [string]$values[$key]) }
    if ($text -match '\{\{') { throw 'памятка агенту: в шаблоне осталась неизвестная подстановка' }
    # Пустые строки, оставшиеся от выпавших блоков, — не больше одной подряд.
    return ([regex]::Replace($text, '(\r?\n){3,}', "`n`n")).Trim()
}

# Разрешение на команду расхода — точной строкой и с любым хвостом аргументов
# (--json). И для Bash, и для PowerShell: на Windows Claude Code берёт любой.
function Get-AgentUsageAllowRules([string]$ConsoleHome = (Get-AgentConsoleHome)) {
    $command = Get-AgentUsageCommand $ConsoleHome
    return @(('Bash({0})' -f $command), ('Bash({0} *)' -f $command), ('PowerShell({0})' -f $command), ('PowerShell({0} *)' -f $command))
}

# --- Сверка списка доступа перед запуском -------------------------------------
#
# Решает console-core\guard-cli.mjs enforce (там вся логика и подписи). Отказ
# узла при включённой 2FA — отказ запуска: непроверенный список не лучше
# неодобренного.
function Test-AgentAccessGuardEnrolled {
    $dir = Join-Path (Get-AgentConsoleHome) 'security'
    # Любой след 2FA (в том числе одобрения при удалённом секрете) — считаем включённой: отказ сверки тогда закрывает запуск.
    return (@('totp.json', 'guard.key', 'approved.json') | Where-Object { Test-Path -LiteralPath (Join-Path $dir $_) }).Count -gt 0
}

function Invoke-AgentAccessGate([string]$Kind, [string]$Id = '', [string]$Dir = '', [string]$Token = '', [switch]$DryRun) {
    $cli = Join-Path (Get-AgentConsoleRepoRoot) 'console-core\guard-cli.mjs'
    $arguments = @($cli, 'enforce', '--kind', $Kind, '--json')
    if ($Id) { $arguments += @('--id', $Id) }
    if ($Dir) { $arguments += @('--dir', $Dir) }
    if ($DryRun) { $arguments += '--dry-run' }
    $savedToken = $env:TELEGRAM_BOT_TOKEN
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        if ($Token) { $env:TELEGRAM_BOT_TOKEN = $Token }
        $output = @(& node @arguments 2>$null)
    }
    catch { $output = @() }
    finally {
        $env:TELEGRAM_BOT_TOKEN = $savedToken
        $ErrorActionPreference = $savedPreference
    }
    $decision = $null
    try { $decision = ($output -join "`n") | ConvertFrom-Json } catch { $decision = $null }
    # Сверено, но списка нет — это сбой сверки (ниже), а не повод читать файл.
    $complete = $decision -and $null -ne $decision.start -and -not ($decision.start -and $decision.enforced -and -not $decision.snapshot)
    if ($complete) {
        return [pscustomobject]@{ Snapshot = [string]$decision.snapshot; Start = [bool]$decision.start; Enforced = [bool]$decision.enforced; State = [string]$decision.state; Message = [string]$decision.message; Changes = @($decision.changes) }
    }
    if (Test-AgentAccessGuardEnrolled) {
        return [pscustomobject]@{ Snapshot = ''; Start = $false; Enforced = $true; State = 'error'; Message = 'сверка списка доступа не выполнилась (node?) — при включённой 2FA агент без неё не поднимается'; Changes = @() }
    }
    return [pscustomobject]@{ Snapshot = ''; Start = $true; Enforced = $false; State = 'off'; Message = '2FA для доступа не включена'; Changes = @() }
}

# Сверенный список — процессу агента через окружение, минуя файл
# (console-core\approved-access.mjs). Ставится в обе стороны: чужое значение снимается.
function Set-AgentApprovedAccess([string]$Name, $Gate) {
    $value = $(if ($Gate.Enforced) { [string]$Gate.Snapshot } else { $null })
    [Environment]::SetEnvironmentVariable($Name, $value)
}

# --- Доверие Claude Code к рабочей папке проекта ------------------------------
#
# В недоверенной папке Claude Code при старте ждёт клавишу в диалоге «Is this a
# project you created or one you trust?», а агент в фоновой вкладке висит молча.
# Решение владельца 02.11.2026: лаунчер отмечает доверенной рабочую папку проекта
# из реестра. Вся логика и границы (только папка проекта реестра, не корень, не
# профиль; минимальное слияние живого .claude.json) — в console-core\workspace-trust.mjs.
# Передаётся только id агента: путь узел берёт из реестра сам.
function Invoke-ClaudeWorkspaceTrust([string]$AgentId, [switch]$DryRun) {
    $cli = Join-Path (Get-AgentConsoleRepoRoot) 'console-core\workspace-trust.mjs'
    $arguments = @($cli, 'ensure', '--agent', $AgentId, '--json')
    if ($DryRun) { $arguments += '--dry-run' }
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { $output = @(& node @arguments 2>$null) } catch { $output = @() } finally { $ErrorActionPreference = $savedPreference }
    $result = $null
    try { $result = ($output -join "`n") | ConvertFrom-Json } catch { $result = $null }
    if ($result -and $result.state) { return [pscustomobject]@{ State = [string]$result.state; Message = [string]$result.message; Key = [string]$result.key } }
    return [pscustomobject]@{ State = 'error'; Message = 'отметка доверия к папке не выполнилась (node?)'; Key = '' }
}

# Чтение файлов, присланных владельцем в чат. Плагин Telegram кладёт их в inbox\
# СВОЕГО каталога состояния агента, а агент читает их инструментом Read — и без
# разрешения каждый раз получал вопрос о правах, которого удалённый владелец не
# видит. Решение владельца: файлы из своего чата агент читает без вопроса.
# Ровно свой inbox: не каталог состояния целиком (там .env с токеном бота и
# access.json) и не inbox других агентов.
function Get-AgentInboxAllowRules([string]$AgentId) {
    $inbox = ConvertTo-ClaudeRulePath (Join-Path (Get-ClaudeAgentStateDir $AgentId) 'inbox')
    # В пути был знак шаблона: разрешение открыло бы не только эту папку. Без него Claude спросит.
    if ($inbox.Contains('?')) { return @() }
    return @(('Read({0}/**)' -f $inbox))
}

# План изоляции для запуска — console-core\launch-plan.mjs (расчёт один для всех систем).
# Нет ответа, отказ или чужой движок — исключение: без запретов агент не запускается.
function Get-AgentIsolationLaunchPlan([string]$AgentId, [string]$Engine) {
    $cli = Join-Path (Get-AgentConsoleRepoRoot) 'console-core\launch-plan.mjs'
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $code = -1
    try { $output = @(& node $cli isolation --agent $AgentId 2>$null); $code = $LASTEXITCODE } catch { $output = @() } finally { $ErrorActionPreference = $savedPreference }
    $plan = $null
    try { $plan = ($output -join "`n") | ConvertFrom-Json } catch { $plan = $null }
    if ($plan -and $plan.error) { throw "план изоляции: $($plan.error)" }
    if ($code -ne 0 -or -not $plan -or $plan.ok -ne $true -or $plan.engine -ne $Engine) { throw 'план изоляции не получен (node?)' }
    # Каталог консоли и списки доступа закрыты всегда, поэтому пустых запретов не бывает.
    if ((Get-EngineInfo $Engine).harness -eq 'claude' -and @($plan.deny | Where-Object { $_ }).Count -eq 0) { throw 'план изоляции пуст' }
    return $plan
}

# Настройки сессии агента для `claude --settings`: запреты изоляции проектов и
# строка состояния, которая заодно сообщает панели расход подписки (5 часов и
# неделя). Файл живёт ВНЕ репозитория и вне глобального ~/.claude/settings.json
# оператора: %AGENT_CONSOLE_HOME%\agents\<id>\settings.json. Возвращает путь.
# $Extra — дополнительные разделы настроек от других подсистем (например, hooks
# таймеров панели, agent-timer-hooks.ps1); ключи изоляции они не перекрывают.
function Write-AgentSettings($Config, [string]$AgentId, [string]$StatusLineCommand = '', [System.Collections.IDictionary]$Extra = $null) {
    $rules = Get-AgentIsolationLaunchPlan $AgentId 'claude'
    $file = Join-Path (Get-AgentConsoleHome) ("agents\{0}\settings.json" -f $AgentId)
    $settings = [ordered]@{
        '_comment' = 'Собрано лаунчером agent-console из реестра. Руками не править: перезапишется при следующем запуске.'
    }
    $settings['permissions'] = [ordered]@{ allow = @(Get-AgentUsageAllowRules) + @(Get-AgentInboxAllowRules $AgentId) + @('mcp__computer'); deny = @($rules.deny) }
    if ($StatusLineCommand) { $settings['statusLine'] = [ordered]@{ type = 'command'; command = $StatusLineCommand } }
    if ($Extra) {
        # permissionsAllow — дописать разрешения к общим (например, команду таймеров);
        # запреты изоляции при этом не трогаются и остаются сильнее разрешений.
        if ($Extra.Contains('permissionsAllow')) { $settings['permissions'].allow = @($settings['permissions'].allow) + @($Extra['permissionsAllow']) }
        foreach ($key in @($Extra.Keys)) { if ($key -ne 'permissionsAllow' -and -not $settings.Contains($key)) { $settings[$key] = $Extra[$key] } }
    }
    Write-Utf8NoBomAtomic $file ((ConvertTo-Json -InputObject $settings -Depth 12) + "`n")
    return $file
}

# --- Разбор старых launcher'ов (разовый переезд) ------------------------------
#
# До реестра каждый агент Claude жил своим agents\claude\<бот>\launch.ps1 с
# зашитыми рабочей папкой, ролью и моделью, а список агентов — массивом
# $claudeBots в panel\launch-all.ps1. Разбор идёт через AST PowerShell, а не
# регулярками: роль — это строка в кавычках, и только парсер языка точно знает,
# где она кончается.
function ConvertFrom-LegacyClaudeLauncher([string]$Path) {
    $tokens = $null; $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($Path, [ref]$tokens, [ref]$errors)
    if ($errors -and $errors.Count) { throw (Get-PanelText 'ps.migrate.parse_failed' @{ path = $Path; error = $errors[0].Message }) }

    $commands = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true)
    $workDir = $null; $prompt = $null; $model = $null
    foreach ($command in $commands) {
        $name = $command.GetCommandName()
        $elements = $command.CommandElements
        if ($name -eq 'Set-Location' -and $elements.Count -ge 2 -and -not $workDir) {
            $workDir = [string]$elements[1].Value
        }
        elseif ($name -eq 'claude' -and -not $prompt) {
            # Позиционный промпт — первый строковый аргумент после имени команды.
            for ($i = 1; $i -lt $elements.Count; $i++) {
                $el = $elements[$i]
                if ($el -is [System.Management.Automation.Language.StringConstantExpressionAst] -or
                    $el -is [System.Management.Automation.Language.ExpandableStringExpressionAst]) {
                    $prompt = [string]$el.Value
                    break
                }
                if ($el -is [System.Management.Automation.Language.CommandParameterAst]) { break }
            }
        }
        for ($i = 0; $i -lt $elements.Count - 1; $i++) {
            if ($elements[$i] -is [System.Management.Automation.Language.CommandParameterAst] -and
                $elements[$i].ParameterName -eq 'DefaultModel') {
                $model = [string]$elements[$i + 1].Value
            }
        }
    }
    if (-not $prompt) { throw (Get-PanelText 'ps.migrate.no_prompt' @{ path = $Path }) }
    return [pscustomobject]@{ WorkDir = $workDir; Prompt = $prompt; DefaultModel = $model }
}

# Список агентов из старого launch-all.ps1: литерал $claudeBots = @( @{…} … ).
function Get-LegacyClaudeBotList([string]$PanelScript) {
    $tokens = $null; $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($PanelScript, [ref]$tokens, [ref]$errors)
    $assignment = $ast.Find({ param($n)
        $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and
        $n.Left.Extent.Text -eq '$claudeBots' }, $true)
    if (-not $assignment) { throw (Get-PanelText 'ps.migrate.no_bot_list' @{ path = $PanelScript }) }
    $bots = @()
    foreach ($table in $assignment.Right.FindAll({ param($n) $n -is [System.Management.Automation.Language.HashtableAst] }, $true)) {
        $entry = @{}
        foreach ($pair in $table.KeyValuePairs) {
            $entry[[string]$pair.Item1.Value] = [string]$pair.Item2.Find({ param($n)
                $n -is [System.Management.Automation.Language.StringConstantExpressionAst] }, $true).Value
        }
        $bots += [pscustomobject]$entry
    }
    return $bots
}

# --- Расход подписки Claude ----------------------------------------------------
#
# Снимок пишет строка состояния агентов (console-core\usage-statusline.mjs) в
# %AGENT_CONSOLE_HOME%\usage.json. Окно, чей срок сброса прошёл, не показывается
# как текущее: его процент относится к прошлому окну.
function Get-SubscriptionUsageLine([datetime]$Now = (Get-Date)) {
    $file = Join-Path (Get-AgentConsoleHome) 'usage.json'
    if (-not (Test-Path -LiteralPath $file)) { return '' }
    try { $usage = Read-Utf8Text $file | ConvertFrom-Json } catch { return '' }
    if (-not $usage.captured_at) { return '' }
    $nowEpoch = [DateTimeOffset]::new($Now.ToUniversalTime()).ToUnixTimeSeconds()
    $parts = @()
    foreach ($w in @(@{ Key = 'five_hour'; Label = (Get-PanelText 'ps.usage.five_hour') }, @{ Key = 'seven_day'; Label = (Get-PanelText 'ps.usage.week') })) {
        $window = $usage.($w.Key)
        if (-not $window -or $null -eq $window.used_percentage) { continue }
        if ($window.resets_at -and [double]$window.resets_at -le $nowEpoch) { $parts += (Get-PanelText 'ps.usage.window_reset' @{ window = $w.Label }); continue }
        $parts += ('{0}: {1}%' -f $w.Label, [Math]::Round([double]$window.used_percentage))
    }
    if ($parts.Count -eq 0) { return '' }
    $age = [Math]::Max(0, [Math]::Round(($Now.ToUniversalTime() - ([datetime]::Parse($usage.captured_at)).ToUniversalTime()).TotalMinutes))
    return (Get-PanelText 'ps.usage.line' @{ parts = ($parts -join ', '); age = $age })
}
