# Изоляция проектов и агентов Codex для PowerShell-стороны (panel\agent-config.ps1 подключает
# этот файл точкой): запреты Claude Code на папки чужих проектов и план песочницы Codex.
# Тот же расчёт на Node — console-core\isolation.mjs.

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
        # в console-core\isolation.mjs.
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
