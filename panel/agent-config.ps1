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
. (Join-Path $PSScriptRoot 'agent-env.ps1')
# Изоляция проектов и агентов Codex — panel\agent-isolation.ps1.
. (Join-Path $PSScriptRoot 'agent-isolation.ps1')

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
# позже запущенной программе). Иначе $null. Имя файла, вид метки и допуск сверки — общая с Node
# таблица console-core\panel-stop-mark.json ($script:stopMarkTable задаёт только проверка).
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

function Get-StopMarkTable {
    if (-not $script:stopMarkTable) {
        $script:stopMarkTable = [IO.File]::ReadAllText((Join-Path (Get-AgentConsoleRepoRoot) 'console-core\panel-stop-mark.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
    }
    return $script:stopMarkTable
}

# Незаконченный переезд данных: файл его записи или $null. То же правило и те же имена, что у
# unfinishedMove в console-core\move-pending.mjs: папки не там, где их ждёт метка, и
# супервизор, поднятый в этот момент, работал бы на копии.
function Get-UnfinishedMove {
    $default = Get-AgentDataDir 'panel'
    if ([IO.Path]::GetFullPath((Get-AgentConsoleHome)) -ne [IO.Path]::GetFullPath($default)) { return $null }
    $target = Join-Path $env:USERPROFILE 'Desktop\Liver\data'
    $liver = Join-Path $target 'liver-move.pending.json'
    if ([IO.File]::Exists($liver) -and -not [IO.File]::Exists((Join-Path $target 'liver-data.json'))) { return $liver }
    $root = Get-LiverDataRoot
    if (-not $root) { return $null }
    $marker = Join-Path $root 'liver-data.json'
    $projects = Join-Path $root 'projects-move.pending.json'
    if (-not [IO.File]::Exists($marker) -or -not [IO.File]::Exists($projects)) { return $null }
    try {
        $now = [IO.File]::ReadAllText($marker, [Text.Encoding]::UTF8) | ConvertFrom-Json
        $planned = [IO.File]::ReadAllText($projects, [Text.Encoding]::UTF8) | ConvertFrom-Json
        if ([int]$now.layout -eq [int]$planned.layout) { return $null }
    } catch { <# не прочитать — не знаем, где папки: считать незаконченным #> }
    return $projects
}

function Get-MoveHold([string]$Dir = (Get-NodeTempDir), [datetime]$Now = (Get-Date)) {
    $port = 0
    try {
        $settings = [IO.File]::ReadAllText((Join-Path (Get-AgentConsoleHome) 'web-panel.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
        $port = [int]$settings.port
    } catch { return $null }
    if ($port -le 0) { return $null }
    $table = Get-StopMarkTable
    $user = ([string]$env:USERNAME) -replace ('[^' + [string]$table.userChars + ']'), '_'
    if (-not $user) { $user = [string]$table.userFallback }
    $path = Join-Path $Dir (([string]$table.fileName).Replace('{user}', $user).Replace('{port}', [string]$port))
    if (-not [IO.File]::Exists($path)) { return $null }
    try { $mark = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) | ConvertFrom-Json } catch { return $null }
    if ([string]$mark.reason -cne [string]$table.moveReason) { return $null }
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
            # (startSlackSeconds): записанное «сейчас минус uptime» Node позже времени
            # создания процесса, а получивший номер умершего переезда запущен позже его.
            if ($null -ne $actual -and $actual -gt ($startedMs + 1000 * [double]$table.startSlackSeconds)) { return $null }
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
            # Ступень рассуждения — по шкале движка (engines.json, efforts); не задана — умолчание
            # движка (defaultEffort), у Claude — пусто: лаунчер тогда флага не передаёт.
            Effort           = $(if ($a.effort) { [string]$a.effort } elseif ($caps -and $caps.defaultEffort) { [string]$caps.defaultEffort } else { '' })
            # Поля агента Codex; у агентов Claude не используются.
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
    # Реестр правит и веб-панель (updateRegistry в console-core\config.mjs): завела первый проект
    # раньше — её файл остаётся. Move готового не заменяет, в отличие от Write-Utf8NoBomAtomic.
    $draft = '{0}.sample-{1}' -f $Path, ([guid]::NewGuid().ToString('N'))
    Write-Utf8NoBomAtomic $draft ((ConvertTo-Json -InputObject $sample -Depth 6) + "`n")
    try { [IO.File]::Move($draft, $Path) }
    catch { if (-not (Test-Path -LiteralPath $Path)) { throw } }
    finally { if (Test-Path -LiteralPath $draft) { Remove-Item -LiteralPath $draft -Force } }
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

# Claude Code отверг ступень рассуждения (--effort): вышел с ошибкой в первую минуту, и в его
# stderr (launch.log с отметки From) — этот флаг. Новая версия CLI могла сменить шкалу;
# лаунчер тогда запускает claude без флага, чтобы владелец не остался без агента в Telegram.
# То же решает effortRejected в console-core\claude-models.mjs (граница — EFFORT_REJECT_MS).
$script:EffortRejectSeconds = 60
function Test-ClaudeEffortRejected([object[]]$EffortArgs, [int]$ExitCode, [datetime]$Started, [string]$Log, [long]$From, [datetime]$Now = (Get-Date)) {
    if (@($EffortArgs) -notcontains '--effort' -or $ExitCode -eq 0) { return $false }
    if (($Now - $Started).TotalSeconds -ge $script:EffortRejectSeconds) { return $false }
    if (-not (Test-Path -LiteralPath $Log)) { return $false }
    $bytes = [IO.File]::ReadAllBytes($Log)
    if ($From -ge $bytes.Length) { return $false }
    $text = [Text.Encoding]::UTF8.GetString($bytes, [int][Math]::Max(0, $From), $bytes.Length - [int][Math]::Max(0, $From))
    return ($text -match '--effort\b')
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
