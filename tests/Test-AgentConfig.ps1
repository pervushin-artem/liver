# Реестр агентов на стороне PowerShell: чтение, разбор старых launcher'ов,
# изоляция проектов, аргумент для claude и лаунчер целиком (-DryRun).
# Все пути — во временной папке: живое состояние оператора не трогается.

. (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
. (Join-Path $repoRoot 'panel\agent-timer-hooks.ps1')
# Тексты проверяются по-русски: язык панели закреплён, а не взят из settings.json машины.
Set-PanelLanguageOverride 'ru'

$failed = 0
$passed = 0
function Assert-Equal([string]$Name, $Actual, $Expected) {
    if ("$Actual" -ceq "$Expected") { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}: ждали '{1}', получили '{2}'" -f $Name, $Expected, $Actual) -ForegroundColor Red }
}
function Assert-True([string]$Name, [bool]$Actual) { Assert-Equal $Name $Actual $true }

$root = New-TestTempDir 'ac-config'
$saved = @{}
foreach ($name in @('AGENT_CONSOLE_HOME', 'AGENT_CONSOLE_CLAUDE_CHANNELS', 'AGENT_CONSOLE_CODEX_CHANNELS', 'AGENT_CONSOLE_SECRETARY_HOME', 'AGENT_CONSOLE_CLAUDE_JSON')) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
$env:AGENT_CONSOLE_HOME = Join-Path $root 'home'
$env:AGENT_CONSOLE_CLAUDE_CHANNELS = Join-Path $root 'channels'
# Каталоги Codex и секретаря тоже временные: правила изоляции их читают, и
# живые агенты оператора иначе попали бы в проверку равенством.
$env:AGENT_CONSOLE_CODEX_CHANNELS = Join-Path $root 'codex'
$env:AGENT_CONSOLE_SECRETARY_HOME = Join-Path $root 'secretary'
# Доверие к папке проекта лаунчер пишет в .claude.json — здесь в поддельный.
$env:AGENT_CONSOLE_CLAUDE_JSON = Join-Path $root 'claude.json'
# Лаунчер правит Telegram-плагин в профиле (plugin-reply-patch.mjs): в тесте — пустой
# профиль, иначе настоящий плагин владельца получал бы правку из непроверенной ветки.
$env:AGENT_CONSOLE_PLUGIN_HOME = Join-Path $root 'plugin-home'
[IO.File]::WriteAllText($env:AGENT_CONSOLE_CLAUDE_JSON, "{`n  ""numStartups"": 1,`n  ""projects"": {}`n}", (New-Object Text.UTF8Encoding $false))
$utf8 = New-Object Text.UTF8Encoding $false

try {
    Write-Host 'id агента:' -ForegroundColor Cyan
    foreach ($ok in @('seo', 'telegram-x-seo', 'a1')) { Assert-True "годится: $ok" (Test-AgentId $ok) }
    foreach ($bad in @('', 'SEO', 'a_b', '-a', 'a--b', '..', 'агент', 'a b', 'con', 'nul', 'com1', 'lpt9')) { Assert-Equal "отвергается: '$bad'" (Test-AgentId $bad) $false }

    Write-Host 'Разбор старого launcher''а:' -ForegroundColor Cyan
    $legacy = Join-Path $root 'legacy'
    $legacyBot = Join-Path $legacy 'agents\claude\demo-mail'
    New-Item -ItemType Directory -Force -Path $legacyBot, (Join-Path $legacy 'panel') | Out-Null
    $sampleWork = Join-Path $root 'Рабочая папка'
    New-Item -ItemType Directory -Force -Path $sampleWork | Out-Null
    $legacyText = @"
`$runtime = & (Join-Path `$repoRoot 'panel\agent-runtime.ps1') -AgentDir `$stateDir -DefaultModel 'claude-opus-5-5'
Set-Location "$sampleWork"
claude "Роль: «почта». Читай runbooks/X.md; отвечай через reply." @sessionArgs --model `$model --channels plugin:telegram@claude-plugins-official
"@
    [IO.File]::WriteAllText((Join-Path $legacyBot 'launch.ps1'), $legacyText, (New-Object Text.UTF8Encoding $true))
    $parsed = ConvertFrom-LegacyClaudeLauncher (Join-Path $legacyBot 'launch.ps1')
    Assert-Equal 'рабочая папка из Set-Location' $parsed.WorkDir $sampleWork
    Assert-Equal 'промпт — позиционный аргумент claude' $parsed.Prompt 'Роль: «почта». Читай runbooks/X.md; отвечай через reply.'
    Assert-Equal 'модель из -DefaultModel' $parsed.DefaultModel 'claude-opus-5-5'

    $panelText = @'
$claudeBots = @(
    @{ Dir = 'demo-mail'; Purpose = 'Почта'; Role = 'почта'; DefaultModel = 'claude-opus-5-5' }
)
'@
    [IO.File]::WriteAllText((Join-Path $legacy 'panel\launch-all.ps1'), $panelText, (New-Object Text.UTF8Encoding $true))
    $bots = @(Get-LegacyClaudeBotList (Join-Path $legacy 'panel\launch-all.ps1'))
    Assert-Equal 'список агентов вычитан из $claudeBots' ($bots | ForEach-Object { "$($_.Dir)/$($_.Purpose)" }) 'demo-mail/Почта'

    Write-Host 'Переезд скриптом:' -ForegroundColor Cyan
    $migrated = Join-Path $root 'migrated'
    & (Join-Path $repoRoot 'install\migrate-legacy-launchers.ps1') -LegacyRepo $legacy -OutHome $migrated -ProjectId 'demo' -ProjectName 'Демо' | Out-Null
    $prompt = [IO.File]::ReadAllBytes((Join-Path $migrated 'agents\demo-mail\prompt.md'))
    Assert-True 'prompt.md без BOM' ($prompt[0] -ne 0xEF)
    Assert-Equal 'prompt.md — текст роли дословно' ($utf8.GetString($prompt)) ("Роль: «почта». Читай runbooks/X.md; отвечай через reply.`n")
    $env:AGENT_CONSOLE_HOME = $migrated
    $config = Read-AgentConsoleConfig
    Assert-Equal 'проект с рабочей папкой старых launcher''ов' "$($config.Projects[0].Id)|$($config.Projects[0].WorkDir)" "demo|$sampleWork"
    Assert-Equal 'агент перенесён с ролью и моделью' "$($config.Agents[0].Id)|$($config.Agents[0].Purpose)|$($config.Agents[0].DefaultModel)|$($config.Agents[0].Enabled)" 'demo-mail|Почта|claude-opus-5-5|True'
    $refused = $false
    try { & (Join-Path $repoRoot 'install\migrate-legacy-launchers.ps1') -LegacyRepo $legacy -OutHome $migrated | Out-Null } catch { $refused = $true }
    Assert-True 'существующий реестр без -Force не перезаписывается' $refused
    # Заготовка первого запуска: нет реестра — появляется, завела его веб-панель раньше — её файл цел.
    $sampleHome = Join-Path $root 'sample-home'
    $sampleConfig = Join-Path $sampleHome 'config.json'
    New-SampleAgentConsoleConfig $sampleConfig
    Assert-Equal 'заготовка реестра читается' (Read-AgentConsoleConfig $sampleConfig).Projects[0].Id 'example'
    [IO.File]::WriteAllText($sampleConfig, '{"version":1,"projects":[],"agents":[]}', $utf8)
    New-SampleAgentConsoleConfig $sampleConfig
    Assert-Equal 'готовый реестр заготовка не заменяет' ([IO.File]::ReadAllText($sampleConfig, $utf8)) '{"version":1,"projects":[],"agents":[]}'
    Assert-Equal 'черновик заготовки убран' (@(Get-ChildItem -LiteralPath $sampleHome).Name -join ',') 'config.json'
    # Отказ — ключом словаря на языке панели (settings.json дома), а не фразой в коде.
    $migratedConfig = Join-Path ([IO.Path]::GetFullPath($migrated)) 'config.json'
    foreach ($lang in @('ru', 'en')) {
        [IO.File]::WriteAllText((Join-Path $migrated 'settings.json'), ('{"language":"' + $lang + '"}'), $utf8)
        $refusal = ''
        try { & (Join-Path $repoRoot 'install\migrate-legacy-launchers.ps1') -LegacyRepo $legacy -OutHome $migrated | Out-Null } catch { $refusal = $_.Exception.Message }
        Assert-Equal "отказ переезда — на языке панели ($lang)" $refusal (Get-PanelText 'ps.migrate.registry_exists' @{ path = $migratedConfig } -Lang $lang)
    }
    Remove-Item -LiteralPath (Join-Path $migrated 'settings.json') -Force
    $noList = Join-Path $root 'no-list.ps1'
    [IO.File]::WriteAllText($noList, "`$other = @()`r`n", $utf8)
    $listError = ''
    try { $null = Get-LegacyClaudeBotList $noList } catch { $listError = $_.Exception.Message }
    Assert-Equal 'нет списка $claudeBots — текст словаря' $listError (Get-PanelText 'ps.migrate.no_bot_list' @{ path = $noList })

    # Источник — коммит истории git: файлы достаются байт в байт (BOM и кириллица целы), без
    # строки для cmd из имён файлов истории.
    $history = Join-Path $root 'history-repo'
    New-Item -ItemType Directory -Force -Path $history | Out-Null
    Copy-Item -LiteralPath (Join-Path $legacy 'panel') -Destination $history -Recurse
    Copy-Item -LiteralPath (Join-Path $legacy 'agents') -Destination $history -Recurse
    # stderr git (подсказки init, предупреждения о концах строк) в PowerShell 5.1 при
    # ErrorActionPreference=Stop стал бы исключением.
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $gitSettings = @('-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', '-c', 'user.name=test', '-c', 'user.email=test@example.invalid')
        $null = & git @gitSettings -C $history init -q 2>&1
        $null = & git @gitSettings -C $history add -A 2>&1
        $null = & git @gitSettings -C $history commit -q -m legacy 2>&1
    }
    finally { $ErrorActionPreference = $savedPreference }
    $fromGit = Join-Path $root 'migrated-git'
    & (Join-Path $repoRoot 'install\migrate-legacy-launchers.ps1') -GitRef HEAD -Repo $history -OutHome $fromGit -ProjectId 'demo' | Out-Null
    $env:AGENT_CONSOLE_HOME = $fromGit
    $gitConfig = Read-AgentConsoleConfig
    Assert-Equal 'переезд из истории git: агент и рабочая папка' "$($gitConfig.Agents[0].Id)|$($gitConfig.Projects[0].WorkDir)" "demo-mail|$sampleWork"
    Assert-Equal 'переезд из истории git: роль дословно' ([IO.File]::ReadAllText((Join-Path $fromGit 'agents\demo-mail\prompt.md'), $utf8)) ("Роль: «почта». Читай runbooks/X.md; отвечай через reply.`n")

    Write-Host 'Изоляция проектов:' -ForegroundColor Cyan
    $env:AGENT_CONSOLE_HOME = Join-Path $root 'home'
    $workA = Join-Path $root 'work\alpha'; $workB = Join-Path $root 'work\home'
    New-Item -ItemType Directory -Force -Path $workA, $workB | Out-Null
    $two = [ordered]@{
        panelTitle = 'Мои агенты'
        projects = @(
            [ordered]@{ id = 'alpha'; name = 'Альфа'; workDir = $workA },
            [ordered]@{ id = 'home'; name = 'Дом'; workDir = $workB; dataDir = (Join-Path $root 'data\home'); isolation = 'separate-user'; isolated = $true }
        )
        agents = @(
            [ordered]@{ id = 'alpha-dev'; project = 'alpha'; purpose = 'Разработка'; defaultModel = 'claude-opus-5-5' },
            [ordered]@{ id = 'alpha-seo'; project = 'alpha'; purpose = 'SEO' },
            [ordered]@{ id = 'home-bot'; project = 'home'; purpose = 'Дом'; enabled = $false }
        )
    }
    Write-Utf8NoBomAtomic (Get-AgentConsoleConfigPath) (ConvertTo-Json -InputObject $two -Depth 6)
    # Агенты вне реестра: проект — по их собственной настройке.
    $outside = [ordered]@{
        'codex\cx-alpha\agent.json'    = (ConvertTo-Json @{ workspace = (Join-Path $workA 'sub') })
        'codex\cx-home\agent.json'     = (ConvertTo-Json @{ workspace = $workB })
        'codex\cx-none\agent.json'     = (ConvertTo-Json @{ workspace = (Join-Path $root 'elsewhere') })
        'codex\cx-broken\agent.json'   = '{broken'
        'codex\no-config\readme.txt'   = 'не агент'
        'secretary\sec\secretary.json' = (ConvertTo-Json @{ knowledgeDir = (Join-Path $workA 'kb') })
    }
    foreach ($rel in $outside.Keys) { Write-Utf8NoBomAtomic (Join-Path $root $rel) $outside[$rel] }
    $config = Read-AgentConsoleConfig
    Assert-Equal 'заголовок панели из реестра' $config.PanelTitle 'Мои агенты'
    Assert-Equal 'enabled=false прочитан' ($config.Agents | Where-Object Id -eq 'home-bot').Enabled $false
    Assert-Equal 'режим изоляции проекта прочитан' ($config.Projects | Where-Object Id -eq 'home').Isolation 'separate-user'
    Assert-Equal '«только свои файлы» прочитано' "$(($config.Projects | Where-Object Id -eq 'home').Isolated)|$(($config.Projects | Where-Object Id -eq 'alpha').Isolated)" 'True|False'

    # Группа на обзоре для агента вне реестра (секретарь стоял в «Вне реестра», 23.11.2026).
    Assert-Equal 'секретарь — в проекте своей папки' (Get-OutsideAgentProject $config ([pscustomobject]@{ knowledgeDir = (Join-Path $workA 'kb') }) 'knowledgeDir') 'alpha'
    Assert-Equal 'Codex старой схемы — по workspace' (Get-OutsideAgentProject $config ([pscustomobject]@{ workspace = $workB }) 'workspace') 'home'
    Assert-Equal 'явный project сильнее папки' (Get-OutsideAgentProject $config ([pscustomobject]@{ project = 'home'; knowledgeDir = (Join-Path $workA 'kb') }) 'knowledgeDir') 'home'
    Assert-Equal 'несуществующий project не берётся' (Get-OutsideAgentProject $config ([pscustomobject]@{ project = 'nope'; knowledgeDir = (Join-Path $workA 'kb') }) 'knowledgeDir') 'alpha'
    Assert-Equal 'папка вне проектов — без проекта' (Get-OutsideAgentProject $config ([pscustomobject]@{ knowledgeDir = (Join-Path $root 'elsewhere') }) 'knowledgeDir') ''

    $rules = Get-ProjectIsolationRules $config 'alpha-dev'
    $homeRule = ConvertTo-ClaudeRulePath $workB
    $siblingState = ConvertTo-ClaudeRulePath (Get-ClaudeAgentStateDir 'alpha-seo')
    $foreignState = ConvertTo-ClaudeRulePath (Get-ClaudeAgentStateDir 'home-bot')
    Assert-True 'путь в форме правил: //буква/…' ($homeRule -cmatch '^//[a-z]/')
    Assert-True 'чужая рабочая папка закрыта на чтение' ($rules.Deny -contains "Read($homeRule/**)")
    Assert-True 'чужая рабочая папка закрыта на правку' ($rules.Deny -contains "Edit($homeRule/**)")
    Assert-True 'чужая папка данных закрыта' ($rules.Deny -contains ('Read({0}/**)' -f (ConvertTo-ClaudeRulePath (Join-Path $root 'data\home'))))
    Assert-True 'токен агента чужого проекта закрыт' ($rules.Deny -contains "Read($foreignState/**)")
    Assert-True 'агент своего проекта НЕ закрыт' (-not @($rules.Deny | Where-Object { $_ -like "*$siblingState*" }))
    Assert-True 'своя рабочая папка НЕ закрыта' (-not @($rules.Deny | Where-Object { $_ -like ('*{0}/*' -f (ConvertTo-ClaudeRulePath $workA)) }))
    # Ровное множество: лишний запрет закрыл бы агенту его работу, недостающий —
    # оставил бы чужое открытым.
    $expected = @()
    # Каталог консоли закрыт целиком: реестр и секрет веб-панели — ключи ко всем
    # проектам сразу. Роль чужого агента лежит внутри него и отдельно не нужна.
    # Codex и секретарь: закрыты те, чей проект закрыт; ничьи (в том числе с нечитаемой
    # настройкой) — только агенту изолированного проекта (home-bot, сверка с Node ниже);
    # свои Codex (рабочая папка внутри своего проекта) открыты, секретарь закрыт всегда.
    foreach ($p in @($workB, (Join-Path $root 'data\home'), (Get-ClaudeAgentStateDir 'home-bot'), (Get-AgentConsoleHome),
            (Join-Path $root 'codex\cx-home'))) {
        foreach ($t in @('Read', 'Edit')) { $expected += ('{0}({1}/**)' -f $t, (ConvertTo-ClaudeRulePath $p)) }
    }
    # Токены и файлы секретарей закрыты всем; списки «кто может командовать агентом» всем
    # агентам открыты на чтение и закрыты на правку, свой тоже: агент не впишет никого ни
    # себе, ни соседу (console-core\guard.mjs).
    $accessRules = @()
    foreach ($pair in @(@('channels', '.env', $true), @('channels', 'access.json', $false), @('codex', 'agent.json', $false), @('codex', 'access.json', $false), @('secretary', 'secretary.json', $true))) {
        $tools = if ($pair[2]) { @('Read', 'Edit') } else { @('Edit') }
        foreach ($t in $tools) { $accessRules += ('{0}({1}/*/{2})' -f $t, (ConvertTo-ClaudeRulePath (Join-Path $root $pair[0])), $pair[1]) }
    }
    $expected += $accessRules
    # Вход и история движков — всем агентам (engineSecretPaths).
    $engineRules = @()
    $engine = Get-EngineSecretPaths
    foreach ($t in @('Read', 'Edit')) {
        foreach ($f in $engine.Files) { $engineRules += ('{0}({1})' -f $t, (ConvertTo-ClaudeRulePath $f)) }
        foreach ($d in $engine.Dirs) { $engineRules += ('{0}({1}/**)' -f $t, (ConvertTo-ClaudeRulePath $d)) }
    }
    $expected += $engineRules
    # Каталог секретаря — всегда, и свой: там сессия личного аккаунта.
    $secretaryRules = @('Read', 'Edit' | ForEach-Object { '{0}({1}/**)' -f $_, (ConvertTo-ClaudeRulePath (Join-Path $root 'secretary\sec')) })
    $expected += $secretaryRules
    # Разговоры Claude чужих проектов: папка и подпапки «<ключ>-…».
    foreach ($p in @($workB, (Join-Path $root 'data\home'))) {
        $conv = ConvertTo-ClaudeRulePath (Join-Path $env:USERPROFILE ('.claude\projects\' + (ConvertTo-ClaudeProjectKey $p)))
        foreach ($t in @('Read', 'Edit')) { $expected += ('{0}({1}/**)' -f $t, $conv); $expected += ('{0}({1}-*/**)' -f $t, $conv) }
    }
    Assert-Equal 'набор запретов задан равенством' (($rules.Deny | Sort-Object) -join ';') (($expected | Sort-Object) -join ';')
    # То же считает console-core\isolation.mjs: расхождение открыло бы чужое на одной из систем.
    $isolationDump = Join-Path $repoRoot 'tests\fixtures\isolation-dump.mjs'
    foreach ($id in @('alpha-dev', 'alpha-seo', 'home-bot')) {
        $fromNode = (& node $isolationDump claude $id) | ConvertFrom-Json
        $fromPs = Get-ProjectIsolationRules $config $id
        Assert-Equal "запреты ${id}: Node и PowerShell совпадают" ((@($fromNode.deny) | Sort-Object) -join ';') ((@($fromPs.Deny) | Sort-Object) -join ';')
    }
    # По умолчанию проекты открыты друг другу: чужое не закрыто, закрытое всегда — на месте.
    $two.projects[1].isolated = $false
    Write-Utf8NoBomAtomic (Get-AgentConsoleConfigPath) (ConvertTo-Json -InputObject $two -Depth 6)
    $openConfig = Read-AgentConsoleConfig
    foreach ($id in @('alpha-dev', 'home-bot')) {
        $fromNode = (& node $isolationDump claude $id) | ConvertFrom-Json
        $fromPs = Get-ProjectIsolationRules $openConfig $id
        Assert-Equal "открытые проекты, ${id}: Node и PowerShell совпадают" ((@($fromNode.deny) | Sort-Object) -join ';') ((@($fromPs.Deny) | Sort-Object) -join ';')
    }
    $openRules = Get-ProjectIsolationRules $openConfig 'alpha-dev'
    Assert-True 'открытый проект не закрыт' (-not @($openRules.Deny | Where-Object { $_ -like "*$homeRule/*" }))
    Assert-True 'каталог консоли и списки доступа закрыты и так' (($openRules.Deny -contains ('Read({0}/**)' -f (ConvertTo-ClaudeRulePath (Get-AgentConsoleHome)))) -and -not @($accessRules | Where-Object { $openRules.Deny -notcontains $_ }).Count)
    $two.projects[1].isolated = $true
    Write-Utf8NoBomAtomic (Get-AgentConsoleConfigPath) (ConvertTo-Json -InputObject $two -Depth 6)
    $homeRules = Get-ProjectIsolationRules $config 'home-bot'
    Assert-True 'секретарь чужого проекта закрыт' ($homeRules.Deny -contains ('Read({0}/**)' -f (ConvertTo-ClaudeRulePath (Join-Path $root 'secretary\sec'))))
    Assert-True 'свой агент Codex открыт' (-not @($homeRules.Deny | Where-Object { $_ -like ('*{0}/*' -f (ConvertTo-ClaudeRulePath (Join-Path $root 'codex\cx-home'))) }))

    # Знаки шаблона в имени папки (исполнением: «[x]» в запрете папку не закрывал).
    $bracketDir = Join-Path $root 'work\копия [2] (a) {b} !c'
    Assert-Equal 'скобки [ ] в запрете заменены на ?, прочие знаки на месте' (ConvertTo-ClaudeRulePath $bracketDir) `
        ((ConvertTo-ClaudeRulePath (Join-Path $root 'work')) + '/копия ?2? (a) {b} !c')
    $bracketConfig = [pscustomobject]@{
        Projects = @([pscustomobject]@{ Id = 'a'; WorkDir = $workA; DataDir = '' }, [pscustomobject]@{ Id = 'b'; WorkDir = $bracketDir; DataDir = ''; Isolated = $true })
        Agents   = @([pscustomobject]@{ Id = 'a-bot'; Project = 'a'; Engine = 'claude'; PromptFile = 'agents/a-bot/prompt.md' })
    }
    $bracketRules = Get-ProjectIsolationRules $bracketConfig 'a-bot'
    Assert-True 'чужой проект со скобками закрыт правилом с ?' (@($bracketRules.Deny | Where-Object { $_.EndsWith('/копия ?2? (a) {b} !c/**)') }).Count -eq 2)
    Assert-True 'ни в одном запрете нет [ ]' (@($bracketRules.Deny | Where-Object { $_ -match '[\[\]]' }).Count -eq 0)
    $savedChannels = $env:AGENT_CONSOLE_CLAUDE_CHANNELS
    try {
        $env:AGENT_CONSOLE_CLAUDE_CHANNELS = Join-Path $root 'ch [1]'
        Assert-Equal 'разрешения на папку со скобками нет: оно открыло бы соседнюю' @(Get-AgentInboxAllowRules 'a-bot').Count 0
    }
    finally { $env:AGENT_CONSOLE_CLAUDE_CHANNELS = $savedChannels }
    # Запреты строят и PowerShell, и роутер чатов на Node: результат обязан совпадать.
    $samples = @($bracketDir, $workA, 'C:\', 'D:\a\', 'c:\Данные\Я\..\b', '\\server\share\x[1]')
    $samplesFile = Join-Path $root 'rule-samples.json'
    Write-Utf8NoBomAtomic $samplesFile (ConvertTo-Json -InputObject $samples)
    $parity = Join-Path $root 'rule-parity.mjs'
    $pathsUrl = ([Uri](Join-Path $repoRoot 'console-core\platform\paths.mjs')).AbsoluteUri
    # Вывод — только ASCII, как в проверке аргумента ниже.
    Write-Utf8NoBomAtomic $parity ('import { readFileSync } from "node:fs"; import { claudeDenyPath } from "' + $pathsUrl + '"; process.stdout.write(JSON.stringify(JSON.parse(readFileSync(process.argv[2], "utf8")).map((p) => claudeDenyPath(p))).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")))')
    $fromNode = (& node $parity $samplesFile) | ConvertFrom-Json
    Assert-Equal 'PowerShell и Node строят одинаковые пути запретов' (($samples | ForEach-Object { ConvertTo-ClaudeRulePath $_ }) -join '|') (@($fromNode) -join '|')

    $nested = [ordered]@{
        projects = @([ordered]@{ id = 'outer'; workDir = $workA; isolated = $true }, [ordered]@{ id = 'inner'; workDir = (Join-Path $workA 'sub') })
        agents = @([ordered]@{ id = 'in-bot'; project = 'inner' }, [ordered]@{ id = 'out-bot'; project = 'outer' })
    }
    Write-Utf8NoBomAtomic (Get-AgentConsoleConfigPath) (ConvertTo-Json -InputObject $nested -Depth 6)
    $nestedRules = Get-ProjectIsolationRules (Read-AgentConsoleConfig) 'in-bot'
    Assert-True 'папка, содержащая свою, не запрещается (иначе агент закрыт сам от себя)' ($nestedRules.Skipped -contains $workA)
    $nestedNode = (& node $isolationDump claude 'in-bot') | ConvertFrom-Json
    Assert-Equal 'вложенный проект: Node и PowerShell совпадают' ((@($nestedNode.deny) | Sort-Object) -join ';') ((@($nestedRules.Deny) | Sort-Object) -join ';')
    Assert-Equal 'вложенный проект: пропущенное совпадает' (@($nestedNode.skipped) -join ';') (@($nestedRules.Skipped) -join ';')

    Write-Utf8NoBomAtomic (Get-AgentConsoleConfigPath) (ConvertTo-Json -InputObject $two -Depth 6)
    $config = Read-AgentConsoleConfig
    $settingsFile = Write-AgentSettings $config 'alpha-dev' 'node "x.mjs" --agent alpha-dev'
    $settings = Read-Utf8Text $settingsFile | ConvertFrom-Json
    Assert-Equal 'настройки — рядом с реестром, не в репозитории' $settingsFile (Join-Path (Get-AgentConsoleHome) 'agents\alpha-dev\settings.json')
    Assert-True 'настройки без BOM' ([IO.File]::ReadAllBytes($settingsFile)[0] -ne 0xEF)
    Assert-Equal 'строка состояния подключена' "$($settings.statusLine.type)|$($settings.statusLine.command)" 'command|node "x.mjs" --agent alpha-dev'
    # Настройки строит Node: к путям реестра он добавляет настоящие (в CI папка TEMP — короткое имя 8.3).
    Assert-Equal 'все запреты попали в настройки' @($rules.Deny | Where-Object { @($settings.permissions.deny) -notcontains $_ }).Count 0
    $planFailed = $false
    try { Get-AgentIsolationLaunchPlan 'alpha-dev' 'codex' | Out-Null } catch { $planFailed = $true }
    Assert-True 'план чужого движка не принимается' $planFailed
    $planFailed = $false
    try { Write-AgentSettings $config 'no-such-agent' | Out-Null } catch { $planFailed = $true }
    Assert-True 'без плана настройки не собираются' $planFailed
    Assert-True 'и файла настроек без запретов не остаётся' (-not (Test-Path -LiteralPath (Join-Path (Get-AgentConsoleHome) 'agents\no-such-agent\settings.json')))
    $savedPath = $env:PATH
    try {
        $env:PATH = Join-Path $env:SystemRoot 'System32'
        $global:expectedMissingCommands = @('node')
        $planFailed = $false
        try { Write-AgentSettings $config 'alpha-dev' | Out-Null } catch { $planFailed = $true }
    }
    finally { $env:PATH = $savedPath; $global:expectedMissingCommands = @() }
    Assert-True 'нет node — отказ, а не запуск без запретов' $planFailed
    # Расход подписки: агенту разрешена ровно команда отчёта, а не каталог консоли.
    $usageCommand = Get-AgentUsageCommand
    $inboxRule = 'Read({0}/inbox/**)' -f (ConvertTo-ClaudeRulePath (Get-ClaudeAgentStateDir 'alpha-dev'))
    Assert-Equal 'разрешены ровно команда расхода, чтение своего inbox и инструменты компьютера' ((@($settings.permissions.allow) | Sort-Object) -join ';') ((@("Bash($usageCommand)", "Bash($usageCommand *)", "PowerShell($usageCommand)", "PowerShell($usageCommand *)", $inboxRule, 'mcp__computer') | Sort-Object) -join ';')
    # Файлы, присланные владельцем в чат: Read своего inbox без вопроса о правах —
    # и ничего сверх него. Проверка — сопоставлением glob-правила с путями
    # (`**` — любая глубина, `*` — внутри одной папки, как у Claude Code).
    $ruleToRegex = {
        param($rule)
        $body = [regex]::Match($rule, '^[A-Za-z]+\((.*)\)$').Groups[1].Value
        $pattern = [regex]::Escape($body).Replace('/\*\*', '/.+').Replace('\*', '[^/]*')
        return ('^{0}$' -f $pattern)
    }
    $inboxRules = @($settings.permissions.allow | Where-Object { $_ -like 'Read(*' })
    Assert-Equal 'inbox: ровно одно правило Read' $inboxRules.Count 1
    $inboxRegex = & $ruleToRegex $inboxRules[0]
    $stateDirA = Get-ClaudeAgentStateDir 'alpha-dev'
    Assert-True 'inbox: свой присланный файл читается' ((ConvertTo-ClaudeRulePath (Join-Path $stateDirA 'inbox\photo.jpg')) -match $inboxRegex)
    Assert-True 'inbox: вложенная папка своего inbox тоже' ((ConvertTo-ClaudeRulePath (Join-Path $stateDirA 'inbox\2026\doc.pdf')) -match $inboxRegex)
    foreach ($outside in @(
            (Join-Path $stateDirA '.env'), (Join-Path $stateDirA 'access.json'), (Join-Path $stateDirA 'session.id'),
            (Join-Path (Get-ClaudeAgentStateDir 'home-bot') 'inbox\photo.jpg'), (Join-Path (Get-ClaudeAgentStateDir 'alpha-dev2') 'inbox\x.jpg'),
            (Join-Path $stateDirA 'inbox-other\x.jpg'))) {
        Assert-True ("inbox: не покрывает {0}" -f $outside.Substring($env:AGENT_CONSOLE_CLAUDE_CHANNELS.Length)) (-not ((ConvertTo-ClaudeRulePath $outside) -match $inboxRegex))
    }
    # Запрет сильнее разрешения: ни одно правило deny не должно задевать свой inbox.
    foreach ($denyRule in @($settings.permissions.deny | Where-Object { $_ -like 'Read(*' })) {
        Assert-True ("inbox: не закрыт запретом {0}" -f $denyRule) (-not ((ConvertTo-ClaudeRulePath (Join-Path $stateDirA 'inbox\photo.jpg')) -match (& $ruleToRegex $denyRule)))
    }
    # Сопоставление само по себе проверено: запрет токенов ловит свой .env.
    $tokenDeny = @($settings.permissions.deny | Where-Object { $_ -like 'Read(*/.env)' -and $_ -like '*channels*' })[0]
    Assert-True 'inbox: сопоставление правил работает (негатив-контроль)' ((ConvertTo-ClaudeRulePath (Join-Path $stateDirA '.env')) -match (& $ruleToRegex $tokenDeny))
    # Список доступа агент читает, но не правит.
    Assert-True 'список доступа: чтение открыто' (-not @($settings.permissions.deny | Where-Object { $_ -like 'Read(*/access.json)' }))
    $accessDeny = @($settings.permissions.deny | Where-Object { $_ -like 'Edit(*/access.json)' -and $_ -like '*channels*' })[0]
    Assert-True 'список доступа: правка закрыта' ((ConvertTo-ClaudeRulePath (Join-Path $stateDirA 'access.json')) -match (& $ruleToRegex $accessDeny))
    # Памятка агенту (console-core\agent-guide.md): та же команда, все подстановки сделаны,
    # блоки чужого движка выпали.
    $guideClaude = Get-AgentGuide -Engine claude -AgentId 'alpha-dev' -ProjectId 'alpha' -ProjectDir $workA -TimerCommand 'node "t.mjs"'
    $guideCodex = Get-AgentGuide -Engine codex -AgentId 'alpha-cx' -ProjectId 'alpha' -ProjectDir $workA
    Assert-True 'памятка называет ту же команду расхода' ($guideClaude.Contains($usageCommand) -and $guideCodex.Contains($usageCommand))
    Assert-True 'памятка заполнена целиком' (-not ($guideClaude + $guideCodex).Contains('{{'))
    Assert-True 'памятка называет агента, проект и рабочую папку' ($guideClaude.Contains('`alpha-dev`') -and $guideClaude.Contains('`alpha`') -and $guideClaude.Contains($workA))
    Assert-True 'памятка Claude: reply и таймеры панели, без частей Codex' ($guideClaude.Contains('reply') -and $guideClaude.Contains('node "t.mjs" add --every 1h') -and -not $guideClaude.Contains('TelegramFileReply'))
    Assert-True 'памятка Codex: TelegramFileReply, без команды таймеров и частей Claude' ($guideCodex.Contains('TelegramFileReply') -and -not $guideCodex.Contains(' add --every') -and -not $guideCodex.Contains('download_attachment'))
    # Длина пути к временной папке зависит от машины: меряется сам текст памятки.
    $guideSize = { param($text) [Text.Encoding]::UTF8.GetByteCount($text.Replace($workA, 'W')) }
    Assert-True 'памятка короткая для системного промпта (< 6800 байт UTF-8, как в test-agent-session.mjs)' ((& $guideSize $guideClaude) -lt 6800 -and (& $guideSize $guideCodex) -lt 6800)
    $badEngine = $false
    try { Get-AgentGuide -Engine 'other' -AgentId 'x' -ProjectId 'p' -ProjectDir $workA | Out-Null } catch { $badEngine = $true }
    Assert-True 'памятка: неизвестный движок — ошибка, а не текст без разделов' $badEngine

    # Один проект: изолировать проекты не от кого, но каталог консоли (2FA, реестр,
    # секрет панели) и списки доступа закрыты всё равно.
    $single = [ordered]@{ projects = @([ordered]@{ id = 'solo'; workDir = $workA }); agents = @([ordered]@{ id = 'solo-bot'; project = 'solo' }) }
    Write-Utf8NoBomAtomic (Get-AgentConsoleConfigPath) (ConvertTo-Json -InputObject $single -Depth 6)
    $soloRules = Get-ProjectIsolationRules (Read-AgentConsoleConfig) 'solo-bot'
    $soloExpected = @($accessRules) + @($engineRules) + @($secretaryRules) + @('Read', 'Edit' | ForEach-Object { '{0}({1}/**)' -f $_, (ConvertTo-ClaudeRulePath (Get-AgentConsoleHome)) })
    Assert-Equal 'один проект: закрыты каталог консоли и списки доступа — ровно они' (($soloRules.Deny | Sort-Object) -join ';') (($soloExpected | Sort-Object) -join ';')
    Write-Utf8NoBomAtomic (Get-AgentConsoleConfigPath) (ConvertTo-Json -InputObject $two -Depth 6)

    Write-Host 'Аргумент для claude:' -ForegroundColor Cyan
    # Проверка исполнением: строка проходит настоящую передачу аргумента внешней
    # программе и обязана вернуться той же самой.
    $tricky = "Роль с ""кавычками"", путём C:\dir\ и переводом`nстроки\"
    $echo = Join-Path $root 'echo.mjs'
    # Вывод — только ASCII (\uXXXX): иначе PowerShell декодирует stdout node
    # кодовой страницей консоли, и без консоли (запуск из bash, планировщика)
    # кириллица приходила искажённой — красный тест при верном аргументе.
    [IO.File]::WriteAllText($echo, 'process.stdout.write(JSON.stringify(process.argv.slice(2)).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")))', $utf8)
    $received = (& node $echo (ConvertTo-NativeArgument $tricky) '--next') | ConvertFrom-Json
    Assert-Equal 'промпт дошёл одним аргументом' @($received).Count 2
    Assert-Equal 'промпт дошёл без искажений' $received[0] $tricky
    $raw = (& node $echo $tricky '--next') | ConvertFrom-Json
    Assert-True 'негатив-контроль: без экранирования 5.1 текст ломается' ((@($raw).Count -ne 2) -or ($raw[0] -cne $tricky))

    Write-Host 'Лаунчер целиком (-DryRun):' -ForegroundColor Cyan
    [IO.File]::WriteAllText((Join-Path (Get-AgentConsoleHome) 'agents\alpha-dev\prompt.md'), "Ты агент «альфа».`n", $utf8)
    # Лаунчер, поднятый из сессии агента с 2FA, наследует TELEGRAM_ACCESS_MODE=static:
    # без 2FA он обязан снять его сам, а не зависеть от окружения машины.
    $savedAccessMode = $env:TELEGRAM_ACCESS_MODE
    $env:TELEGRAM_ACCESS_MODE = 'static'
    try { $dry = & (Join-Path $repoRoot 'agents\claude\launch.ps1') -AgentId 'alpha-dev' -DryRun }
    finally { if ($null -eq $savedAccessMode) { Remove-Item Env:TELEGRAM_ACCESS_MODE -ErrorAction SilentlyContinue } else { $env:TELEGRAM_ACCESS_MODE = $savedAccessMode } }
    Assert-Equal 'рабочая папка проекта' $dry.WorkDir $workA
    Assert-Equal 'промпт из prompt.md' $dry.Prompt 'Ты агент «альфа».'
    Assert-Equal 'модель по умолчанию из реестра' $dry.Model 'claude-opus-5-5'
    Assert-Equal 'каталог состояния прежнего вида' $dry.StateDir (Join-Path $env:AGENT_CONSOLE_CLAUDE_CHANNELS 'alpha-dev')
    Assert-Equal 'настройки переданы флагом --settings' $dry.Settings[0] '--settings'
    Assert-Equal 'браузер по умолчанию выключен явно' (@($dry.Browser) -join ' ') '--no-chrome'
    Assert-True 'model.txt заведён в каталоге состояния' (Test-Path -LiteralPath (Join-Path $dry.StateDir 'model.txt'))
    # Пробный прогон не заводит сессию: иначе следующий настоящий запуск не вернул бы
    # агенту отложенную общую сессию (случай 06.11.2026).
    Assert-True '-DryRun не заводит session.id' (-not (Test-Path -LiteralPath (Join-Path $dry.StateDir 'session.id')))
    Assert-True 'агент получает памятку с командой расхода подписки' ($dry.AppendPrompt.Contains((Get-AgentUsageCommand)))
    Assert-Equal 'системный промпт — ровно памятка Claude этого агента' $dry.AppendPrompt (Get-AgentGuide -Engine claude -AgentId 'alpha-dev' -ProjectId 'alpha' -ProjectDir $workA -TimerCommand (Get-AgentTimerCommand $repoRoot (Get-AgentConsoleHome)))
    Assert-Equal 'без 2FA список не сверяется и плагин читает его как прежде' "$($dry.Access.State)|$($dry.AccessMode)" 'off|'
    # Доверие к папке проекта: -DryRun только сообщает, файл Claude Code не трогает.
    $trustedKey = ($workA -replace '\\', '/')
    $trustedKey = $trustedKey.Substring(0, 1).ToUpperInvariant() + $trustedKey.Substring(1)
    $claudeJsonBefore = [IO.File]::ReadAllText($env:AGENT_CONSOLE_CLAUDE_JSON)
    Assert-Equal 'доверие: -DryRun сообщает, что папка была бы отмечена' "$($dry.Trust.State)|$($dry.Trust.Key)" "would-trust|$trustedKey"
    Assert-Equal 'доверие: -DryRun файл не тронул' ([IO.File]::ReadAllText($env:AGENT_CONSOLE_CLAUDE_JSON)) $claudeJsonBefore

    # Таймеры панели: слушатель-хук, разрешение РОВНО на команду таймеров (каталог
    # консоли с timers.json, очередью и ключами остаётся закрыт) и инструкция агенту
    # в том же --append-system-prompt, что и инструкция о расходе.
    $sessionSettings = Get-Content -LiteralPath $dry.Settings[1] -Raw -Encoding UTF8 | ConvertFrom-Json
    # Флаги Node слушателя — из того же файла, что у лаунчера на Node (console-core\timer-listener.json).
    $listenerFlags = @(([IO.File]::ReadAllText((Join-Path $repoRoot 'console-core\timer-listener.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json).nodeFlags)
    Assert-True 'таймеры: у слушателя есть флаги Node' ($listenerFlags.Count -gt 0)
    foreach ($eventName in @('SessionStart', 'Stop')) {
        $hook = @($sessionSettings.hooks.$eventName)[0].hooks[0]
        Assert-True "таймеры: хук $eventName с asyncRewake" ([bool]$hook.asyncRewake)
        Assert-True "таймеры: хук $eventName зовёт слушателя своего агента" ($hook.command -like '*timer-listener.mjs" --agent alpha-dev --home *')
        Assert-Equal "таймеры: хук $eventName — node с флагами слушателя перед скриптом" ([regex]::Match($hook.command, '^node (.*?)"').Groups[1].Value) (($listenerFlags | ForEach-Object { "$_ " }) -join '')
        Assert-True "таймеры: потолок хука меньше 2^31 мс" (([double]$hook.timeout * 1000) -lt [Math]::Pow(2, 31))
    }
    # Второй хук Stop — напоминание ответить в Telegram, тот же у лаунчера на Node.
    $replyCheck = @($sessionSettings.hooks.Stop)[0].hooks[1]
    Assert-True 'ответ: второй хук Stop — reply-check без asyncRewake' (($replyCheck.command -like '*reply-check.mjs" --home *') -and -not $replyCheck.asyncRewake)
    $replyScript = [regex]::Match($replyCheck.command, '^node "([^"]+)"').Groups[1].Value
    Assert-True 'ответ: скрипт напоминания существует' (Test-Path -LiteralPath $replyScript)
    $timerCommand = Get-AgentTimerCommand $repoRoot (Get-AgentConsoleHome)
    # Путь в команде и в хуке — настоящий файл: разрешение и инструкция на
    # несуществующий скрипт выглядели бы рабочими, а агент получал бы «нет файла»
    # (так и было: управляющий символ вместо «\t» в пути, поймано живым прогоном).
    foreach ($commandText in @($timerCommand, $hook.command)) {
        $scriptPath = [regex]::Match($commandText, '^node (?:--\S+ )*"([^"]+)"').Groups[1].Value
        Assert-True "таймеры: команда указывает на существующий файл ($(($scriptPath -split '/')[-1]))" ($scriptPath -and ($scriptPath -notmatch '[\x00-\x1f]') -and (Test-Path -LiteralPath $scriptPath))
    }
    $expectedAllow = @("Bash($usageCommand)", "Bash($usageCommand *)", "PowerShell($usageCommand)", "PowerShell($usageCommand *)",
        "Bash($timerCommand *)", "PowerShell($timerCommand *)", $inboxRule, 'mcp__computer')
    Assert-Equal 'таймеры: разрешены ровно команды расхода и таймеров, свой inbox и компьютер' ((@($sessionSettings.permissions.allow) | Sort-Object) -join ';') (($expectedAllow | Sort-Object) -join ';')
    # То же собирает console-core\agent-session.mjs для лаунчера на Node.
    $nodeSession = (& node (Join-Path $repoRoot 'tests\fixtures\session-dump.mjs') 'alpha-dev') | ConvertFrom-Json
    Assert-Equal 'памятка: Node и лаунчер совпадают' ($nodeSession.guide -replace "`r", '') ($dry.AppendPrompt -replace "`r", '')
    foreach ($part in @('allow', 'deny')) {
        Assert-Equal "настройки, ${part}: Node и лаунчер совпадают" ((@($nodeSession.settings.permissions.$part) | Sort-Object) -join ';') ((@($sessionSettings.permissions.$part) | Sort-Object) -join ';')
    }
    Assert-Equal 'строка состояния: Node и лаунчер совпадают' "$($nodeSession.settings.statusLine.type)|$($nodeSession.settings.statusLine.command)" "$($sessionSettings.statusLine.type)|$($sessionSettings.statusLine.command)"
    $hookText = { param($settings) (@('SessionStart', 'Stop') | ForEach-Object { $h = @($settings.hooks.$_)[0].hooks[0]; "$($_)|$($h.type)|$($h.command)|$($h.asyncRewake)|$($h.timeout)|$($h.rewakeMessage)|$($h.rewakeSummary)" }) -join ';' }
    Assert-Equal 'хуки таймеров: Node и лаунчер совпадают' (& $hookText $nodeSession.settings) (& $hookText $sessionSettings)
    Assert-Equal 'автоматический режим (переписка с коллегами): Node и лаунчер совпадают' ($nodeSession.settings.autoMode | ConvertTo-Json -Depth 5 -Compress) ($sessionSettings.autoMode | ConvertTo-Json -Depth 5 -Compress)
    Assert-True 'автоматический режим: разрешена ровно команда таймеров' ((@($sessionSettings.autoMode.allow) -join ' ').Contains("``$timerCommand``"))
    Assert-Equal 'разделы настроек: Node и лаунчер совпадают' ((@($nodeSession.settings.PSObject.Properties.Name) | Sort-Object) -join ';') ((@($sessionSettings.PSObject.Properties.Name) | Sort-Object) -join ';')
    $homeRule = ConvertTo-ClaudeRulePath (Get-AgentConsoleHome)
    foreach ($tool in @('Read', 'Edit')) {
        Assert-True "таймеры: каталог консоли (timers.json, очередь, ключи) закрыт для $tool" (@($sessionSettings.permissions.deny) -contains ('{0}({1}/**)' -f $tool, $homeRule))
    }
    Assert-True 'таймеры: очередь и ключи — внутри закрытого каталога консоли' (Test-PathInside (Join-Path (Get-AgentConsoleHome) 'timers\keys') (Get-AgentConsoleHome))
    Assert-True 'таймеры: инструкция о таймерах — в той же памятке, что и о расходе' ($dry.AppendPrompt.Contains((Get-AgentUsageCommand)) -and $dry.AppendPrompt.Contains("$timerCommand add --every 1h") -and $dry.AppendPrompt.Contains('не CronCreate'))
    Assert-True 'таймеры: отдельного флага с файлом инструкции нет' (-not ($dry.PSObject.Properties.Name -contains 'Timers'))

    # Настоящий запуск с заглушкой claude: stderr уходит в launch.log, лаунчер не
    # обрывается на первой строке stderr и пишет код выхода, лог остаётся UTF-8.
    $stubDir = Join-Path $root 'stub'
    New-Item -ItemType Directory -Force -Path $stubDir | Out-Null
    [IO.File]::WriteAllText((Join-Path $stubDir 'claude.cmd'), "@echo stub-stderr-line-1 1>&2`r`n@echo stub-stderr-line-2 1>&2`r`n@echo stub-lang=%AGENT_CONSOLE_LANG% 1>&2`r`n@exit /b 7`r`n", (New-Object Text.ASCIIEncoding))
    $savedPath = $env:PATH
    $savedPreference = $ErrorActionPreference
    try {
        $env:PATH = "$stubDir;$env:PATH"
        # Continue: stderr сломанного лаунчера должен стать провалом проверки ниже,
        # а не исключением, обрывающим весь тест.
        $ErrorActionPreference = 'Continue'
        $null = $null | & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repoRoot 'agents\claude\launch.ps1') -AgentId 'alpha-dev' 2>&1
    }
    finally { $env:PATH = $savedPath; $ErrorActionPreference = $savedPreference }
    $logBytes = [IO.File]::ReadAllBytes((Join-Path $dry.StateDir 'launch.log'))
    $logText = $utf8.GetString($logBytes)
    Assert-True 'stderr claude попал в launch.log' ($logText.Contains('stub-stderr-line-1') -and $logText.Contains('stub-stderr-line-2'))
    Assert-True 'лаунчер дожил до записи кода выхода' ($logText -match 'claude exited with code 7')
    # Язык вопросов о разрешении в Telegram-плагине — язык панели (вставка permission). В
    # профиле теста язык не выбран (переопределение выше — только для этого процесса), и
    # панель по умолчанию английская.
    Assert-True 'плагину передан язык панели' ($logText.Contains('stub-lang=en'))
    # Настоящий запуск отметил папку проекта доверенной — до claude и с записью в журнал.
    $claudeJsonAfter = & node -e "const j=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));process.stdout.write(String(j.projects[process.argv[2]]?.hasTrustDialogAccepted===true)+'|'+j.numStartups)" $env:AGENT_CONSOLE_CLAUDE_JSON $trustedKey
    Assert-Equal 'доверие: папка проекта отмечена, остальное цело' $claudeJsonAfter 'true|1'
    $trustLine = $logText.IndexOf('доверие к папке проекта: trusted')
    Assert-True 'доверие: отметка записана в launch.log раньше выхода claude' ($trustLine -ge 0 -and $trustLine -lt $logText.IndexOf('claude exited'))
    Assert-True 'launch.log без UTF-16 (нет нулевых байтов)' (@($logBytes | Where-Object { $_ -eq 0 }).Count -eq 0)
    $disabledFailed = $false
    $null = $null | & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repoRoot 'agents\claude\launch.ps1') -AgentId 'home-bot' -DryRun
    if ($LASTEXITCODE -ne 0) { $disabledFailed = $true }
    Assert-True 'выключенный агент не запускается' $disabledFailed

    # Claude Code отверг --effort (новая шкала у CLI): лаунчер сразу запускает claude без флага.
    Write-Host 'Отказ claude в ступени рассуждения:' -ForegroundColor Cyan
    $effortLog = Join-Path $root 'effort.log'
    [IO.File]::WriteAllText($effortLog, "старое: --effort`n", $utf8)
    $from = (Get-Item -LiteralPath $effortLog).Length
    Assert-True 'старый текст журнала — не отказ' (-not (Test-ClaudeEffortRejected @('--effort', 'max') 1 (Get-Date) $effortLog $from))
    [IO.File]::AppendAllText($effortLog, "error: option '--effort <level>' argument 'max' is invalid`n", $utf8)
    Assert-True 'отказ: код не 0, первая минута, флаг в stderr' (Test-ClaudeEffortRejected @('--effort', 'max') 1 (Get-Date) $effortLog $from)
    Assert-True 'без флага — не отказ в нём' (-not (Test-ClaudeEffortRejected @() 1 (Get-Date) $effortLog $from))
    Assert-True 'код 0 — не отказ' (-not (Test-ClaudeEffortRejected @('--effort', 'max') 0 (Get-Date) $effortLog $from))
    Assert-True 'вышел позже минуты — не отказ в флаге' (-not (Test-ClaudeEffortRejected @('--effort', 'max') 1 (Get-Date).AddMinutes(-2) $effortLog $from))
    $registryText = [IO.File]::ReadAllText((Get-AgentConsoleConfigPath))
    $effortReg = $registryText | ConvertFrom-Json
    @($effortReg.agents | Where-Object { $_.id -eq 'alpha-dev' })[0] | Add-Member -NotePropertyName effort -NotePropertyValue 'max' -Force
    [IO.File]::WriteAllText((Get-AgentConsoleConfigPath), (ConvertTo-Json -InputObject $effortReg -Depth 20), $utf8)
    $effortStub = Join-Path $root 'stub-effort'
    New-Item -ItemType Directory -Force -Path $effortStub | Out-Null
    [IO.File]::WriteAllText((Join-Path $effortStub 'claude.ps1'), "if (`$args -contains '--effort') { Write-Error `"error: option '--effort <level>' argument 'max' is invalid`"; exit 1 }`r`nWrite-Error 'stub-no-effort'`r`nexit 0`r`n", $utf8)
    $savedPath = $env:PATH
    $savedPreference = $ErrorActionPreference
    try {
        $env:PATH = "$effortStub;$env:PATH"
        $ErrorActionPreference = 'Continue'
        $null = $null | & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repoRoot 'agents\claude\launch.ps1') -AgentId 'alpha-dev' 2>&1
    }
    finally { $env:PATH = $savedPath; $ErrorActionPreference = $savedPreference; [IO.File]::WriteAllText((Get-AgentConsoleConfigPath), $registryText, $utf8) }
    $effortText = $utf8.GetString([IO.File]::ReadAllBytes((Join-Path $dry.StateDir 'launch.log')))
    $rejectedAt = $effortText.LastIndexOf('claude отверг --effort max')
    Assert-True 'отказ записан в launch.log' ($rejectedAt -ge 0)
    Assert-True 'второй запуск — без флага, и claude поднялся' ($effortText.IndexOf('stub-no-effort', [Math]::Max(0, $rejectedAt)) -gt $rejectedAt -and $effortText -match 'claude exited with code 0')

    Write-Host 'Режим «сессия на чат» (docs/ЧАТЫ.md):' -ForegroundColor Cyan
    $registryPath = Get-AgentConsoleConfigPath
    $registryBefore = [IO.File]::ReadAllText($registryPath)
    function Set-AlphaChatRouting([string]$Mode) {
        $reg = [IO.File]::ReadAllText($registryPath) | ConvertFrom-Json
        $alpha = @($reg.agents | Where-Object { $_.id -eq 'alpha-dev' })[0]
        $alpha | Add-Member -NotePropertyName chatRouting -NotePropertyValue ([pscustomobject]@{ mode = $Mode }) -Force
        [IO.File]::WriteAllText($registryPath, (ConvertTo-Json -InputObject $reg -Depth 20), $utf8)
    }
    function Set-AlphaEffort([string]$Effort) {
        $reg = [IO.File]::ReadAllText($registryPath) | ConvertFrom-Json
        $alpha = @($reg.agents | Where-Object { $_.id -eq 'alpha-dev' })[0]
        $alpha | Add-Member -NotePropertyName effort -NotePropertyValue $Effort -Force
        [IO.File]::WriteAllText($registryPath, (ConvertTo-Json -InputObject $reg -Depth 20), $utf8)
    }
    try {
        $shared = & (Join-Path $repoRoot 'agents\claude\launch.ps1') -AgentId 'alpha-dev' -DryRun
        Assert-Equal 'по умолчанию — общий режим, как раньше' $shared.Mode 'shared'
        Assert-Equal 'общий режим без 2FA владельца: компьютер не подключается' @($shared.ComputerArgs).Count 0
        Assert-Equal 'ступень рассуждения не задана — флага --effort нет' @($shared.Effort).Count 0
        Set-AlphaEffort 'ultra'
        Assert-Equal 'ступень не из шкалы Claude — флага нет' @((& (Join-Path $repoRoot 'agents\claude\launch.ps1') -AgentId 'alpha-dev' -DryRun).Effort).Count 0
        Set-AlphaEffort 'max'
        Assert-Equal 'ступень из реестра — claude --effort' (@((& (Join-Path $repoRoot 'agents\claude\launch.ps1') -AgentId 'alpha-dev' -DryRun).Effort) -join ' ') '--effort max'
        Set-AlphaChatRouting 'per-chat'
        $perChatDry = & (Join-Path $repoRoot 'agents\claude\launch.ps1') -AgentId 'alpha-dev' -DryRun
        Assert-Equal 'per-chat: лаунчер выбирает роутер' $perChatDry.Mode 'per-chat'
        Assert-True 'per-chat: команда — node claude-router\router.mjs --spec' (($perChatDry.Command[1] -like '*claude-router\router.mjs') -and $perChatDry.Command[2] -eq '--spec')
        Assert-Equal 'per-chat: роутер получает ту же роль' $perChatDry.RouterSpec.rolePrompt 'Ты агент «альфа».'
        Assert-Equal 'per-chat: и ту же памятку' $perChatDry.RouterSpec.guide $dry.AppendPrompt
        Assert-Equal 'per-chat: и те же запреты изоляции проектов' ((@($perChatDry.RouterSpec.baseSettings.permissions.deny) | Sort-Object) -join ';') ((@($sessionSettings.permissions.deny) | Sort-Object) -join ';')
        Assert-Equal 'per-chat: рабочая папка проекта' $perChatDry.RouterSpec.workDir $workA
        Assert-Equal 'per-chat: роутер получает ступень рассуждения' $perChatDry.RouterSpec.effort 'max'
        # Ту же спецификацию собирает лаунчер для Linux и macOS (console-core\launch-claude-chats.mjs).
        $nodeSpec = (& node (Join-Path $repoRoot 'tests\fixtures\router-spec-dump.mjs') 'alpha-dev' $perChatDry.Model) | ConvertFrom-Json
        $psSpec = (ConvertTo-Json -InputObject $perChatDry.RouterSpec -Depth 20) | ConvertFrom-Json
        Assert-Equal 'per-chat: поля спецификации Node и лаунчера' ((@($nodeSpec.PSObject.Properties.Name) | Sort-Object) -join ';') ((@($psSpec.PSObject.Properties.Name) | Sort-Object) -join ';')
        # chatRouting лаунчер PowerShell передаёт как в реестре, Node — уже дополненным
        # умолчаниями; роутер дополняет его теми же умолчаниями сам.
        $specDiffers = @($psSpec.PSObject.Properties.Name | Where-Object { $_ -notin @('baseSettings', 'chatRouting', 'sessionEnv') } |
            Where-Object { (([string]$nodeSpec.$_) -replace "`r", '') -cne (([string]$psSpec.$_) -replace "`r", '') })
        Assert-Equal 'per-chat: значения спецификации совпадают' ($specDiffers -join ';') ''
        Assert-Equal 'per-chat: режим совпадает' $nodeSpec.chatRouting.mode $psSpec.chatRouting.mode
        $envText = { param($e) (@($e.PSObject.Properties | ForEach-Object { '{0}={1}' -f $_.Name, $_.Value }) | Sort-Object) -join ';' }
        Assert-Equal 'per-chat: окружение сессий совпадает' (& $envText $nodeSpec.sessionEnv) (& $envText $psSpec.sessionEnv)
        foreach ($part in @('allow', 'deny')) {
            Assert-Equal "per-chat: настройки сессий, ${part}: совпадают" ((@($nodeSpec.baseSettings.permissions.$part) | Sort-Object) -join ';') ((@($psSpec.baseSettings.permissions.$part) | Sort-Object) -join ';')
        }
        Assert-True 'per-chat: спецификация лежит в каталоге консоли, вне досягаемости сессий' (Test-PathInside $perChatDry.SpecFile (Get-AgentConsoleHome))
        Assert-True 'per-chat: в спецификации нет владельца — его роутер берёт из 2FA' (-not ($perChatDry.RouterSpec.Keys -contains 'ownerUserId'))
        Assert-Equal 'per-chat: общая сессия в -DryRun не создаётся и не двигается' (@($perChatDry.Session).Count) 0
        Assert-Equal 'per-chat: профили чатов сверяются тем же сторожем (без 2FA — off)' $perChatDry.ChatProfiles.State 'off'

        # Настоящий запуск: у агента нет токена, роутер обязан отказаться, а не молчать.
        $sessionIdFile = Join-Path $dry.StateDir 'session.id'
        $sharedIdFile = Join-Path $dry.StateDir 'session.shared.id'
        [IO.File]::WriteAllText($sessionIdFile, '11111111-2222-3333-4444-555555555555')
        $savedPreference = $ErrorActionPreference
        try { $ErrorActionPreference = 'Continue'; $null = $null | & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repoRoot 'agents\claude\launch.ps1') -AgentId 'alpha-dev' 2>&1 }
        finally { $ErrorActionPreference = $savedPreference }
        $logText = $utf8.GetString([IO.File]::ReadAllBytes((Join-Path $dry.StateDir 'launch.log')))
        Assert-True 'per-chat: без токена роутер не поднимается и это видно в launch.log' ($logText -match 'роутер чатов завершился с кодом 1')
        Assert-True 'per-chat: общая сессия отложена в session.shared.id' ((-not (Test-Path -LiteralPath $sessionIdFile)) -and ([IO.File]::ReadAllText($sharedIdFile).Trim() -eq '11111111-2222-3333-4444-555555555555'))
        Assert-True 'per-chat: спецификация записана при настоящем запуске' (Test-Path -LiteralPath $perChatDry.SpecFile)

        # Обратно в общий режим: прежняя общая сессия возвращается (заглушка claude из PATH).
        Set-AlphaChatRouting 'shared'
        try { $env:PATH = "$stubDir;$savedPath"; $ErrorActionPreference = 'Continue'; $null = $null | & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repoRoot 'agents\claude\launch.ps1') -AgentId 'alpha-dev' 2>&1 }
        finally { $env:PATH = $savedPath; $ErrorActionPreference = $savedPreference }
        Assert-True 'shared: общая сессия вернулась из session.shared.id' ((Test-Path -LiteralPath $sessionIdFile) -and -not (Test-Path -LiteralPath $sharedIdFile))
    }
    finally { [IO.File]::WriteAllText($registryPath, $registryBefore, $utf8) }

    Write-Host 'Сессия в командной строке окна:' -ForegroundColor Cyan
    $claudeLauncher = 'C:\repo\agents\claude\launch.ps1'
    $line = 'powershell.exe -NoProfile -File C:\repo\agents\claude\launch.ps1 -AgentId telegram-x-seo'
    Assert-True 'своя сессия узнаётся' (Test-ClaudeLauncherCommandLine $line 'telegram-x-seo' @() $claudeLauncher)
    Assert-Equal 'префикс id не совпадает с чужой сессией' (Test-ClaudeLauncherCommandLine $line 'telegram-x' @() $claudeLauncher) $false
    Assert-True 'сессия старого launcher''а узнаётся' (Test-ClaudeLauncherCommandLine 'powershell -File c:\repo\agents\claude\telegram-x\launch.ps1' 'telegram-x' @('c:\repo\agents\claude\telegram-x\launch.ps1') $claudeLauncher)

    Write-Host 'Расход подписки:' -ForegroundColor Cyan
    $future = [DateTimeOffset]::UtcNow.AddHours(2).ToUnixTimeSeconds()
    $usage = '{"five_hour":{"used_percentage":34.4,"resets_at":' + $future + '},"seven_day":{"used_percentage":12,"resets_at":1},"captured_at":"' + [DateTime]::UtcNow.AddMinutes(-3).ToString('o') + '","agent_id":"a"}'
    [IO.File]::WriteAllText((Join-Path (Get-AgentConsoleHome) 'usage.json'), $usage, $utf8)
    Assert-Equal 'строка расхода: истёкшее окно не выдаётся за текущее' (Get-SubscriptionUsageLine) 'Подписка Claude — 5 часов: 34%, неделя: окно сброшено (снимок 3 мин назад)'

    Write-Host 'Папка Liver:' -ForegroundColor Cyan
    $liverSaved = @{}
    foreach ($n in @('USERPROFILE', 'AGENT_CONSOLE_HOME', 'AGENT_CONSOLE_CLAUDE_CHANNELS', 'AGENT_CONSOLE_CODEX_CHANNELS', 'AGENT_CONSOLE_SECRETARY_HOME')) { $liverSaved[$n] = [Environment]::GetEnvironmentVariable($n); [Environment]::SetEnvironmentVariable($n, $null) }
    $env:USERPROFILE = Join-Path $root 'liver-profile'
    try {
        Assert-Equal 'новая установка — сразу Liver' (Get-AgentConsoleHome) (Join-Path $env:USERPROFILE 'Desktop\Liver\data\panel')
        $liverPathsUrl = ([Uri](Join-Path $repoRoot 'console-core\paths.mjs')).AbsoluteUri
        Assert-Equal 'Node и PowerShell согласны о новой установке' ((& node --input-type=module -e "import { consoleHome } from '$liverPathsUrl'; process.stdout.write(consoleHome())") | Out-String).Trim() (Get-AgentConsoleHome)
        New-Item -ItemType Directory -Force -Path (Join-Path $env:USERPROFILE '.agent-console') | Out-Null
        Assert-Equal 'без метки, с прежним каталогом — прежнее место панели' (Get-AgentConsoleHome) (Join-Path $env:USERPROFILE '.agent-console')
        New-Item -ItemType Directory -Force -Path (Join-Path $env:USERPROFILE 'Desktop\Liver\data') | Out-Null
        # Оборванный переезд: супервизор и Node судят одинаково (console-core\move-pending.mjs).
        $pendingUrl = ([Uri](Join-Path $repoRoot 'console-core\move-pending.mjs')).AbsoluteUri
        $nodeUnfinished = { ((& node --input-type=module -e "import { unfinishedMove } from '$pendingUrl'; process.stdout.write(unfinishedMove() ?? '')") | Out-String).Trim() }
        $liverPending = Join-Path $env:USERPROFILE 'Desktop\Liver\data\liver-move.pending.json'
        $projectsPending = Join-Path $env:USERPROFILE 'Desktop\Liver\data\projects-move.pending.json'
        Assert-Equal 'переезда нет — супервизор встаёт' ([string](Get-UnfinishedMove)) ''
        [IO.File]::WriteAllText($liverPending, '{}', $utf8)
        Assert-Equal 'переезд данных оборван — супервизор не встаёт' ([string](Get-UnfinishedMove)) $liverPending
        Assert-Equal 'Node и PowerShell согласны об оборванном переезде данных' (& $nodeUnfinished) $liverPending
        $supervisor = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + (Join-Path $repoRoot 'panel\launch-all.ps1') + '"'), '-Headless') -WindowStyle Hidden -PassThru
        $left = $supervisor.WaitForExit(60000)
        if (-not $left) { $supervisor.Kill() }
        Assert-Equal 'launch-all.ps1 вышел сам' $left $true
        Assert-Equal 'launch-all.ps1 ничего не создал' (Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.agent-console\config.json')) $false
        [IO.File]::WriteAllText((Join-Path $env:USERPROFILE 'Desktop\Liver\data\liver-data.json'), '{}', $utf8)
        Assert-Equal 'метка уже стоит — переезд данных состоялся' ([string](Get-UnfinishedMove)) ''
        [IO.File]::WriteAllText($projectsPending, '{"layout":2}', $utf8)
        Assert-Equal 'раскладка оборвана — супервизор не встаёт' ([string](Get-UnfinishedMove)) $projectsPending
        Assert-Equal 'Node и PowerShell согласны об оборванной раскладке' (& $nodeUnfinished) $projectsPending
        [IO.File]::WriteAllText($projectsPending, '{"layout":0}', $utf8)
        Assert-Equal 'раскладка уже в метке — не мешает' ([string](Get-UnfinishedMove)) ''
        Assert-Equal 'Node согласен' (& $nodeUnfinished) ''
        Remove-Item -LiteralPath $liverPending, $projectsPending -Force
        Assert-Equal 'с меткой — панель в Liver' (Get-AgentConsoleHome) (Join-Path $env:USERPROFILE 'Desktop\Liver\data\panel')
        Assert-Equal 'с меткой — агенты Claude в Liver' (Get-ClaudeChannelsRoot) (Join-Path $env:USERPROFILE 'Desktop\Liver\data\agents\claude')
        Assert-Equal 'с меткой — агенты Codex в Liver' (Get-CodexChannelsRoot) (Join-Path $env:USERPROFILE 'Desktop\Liver\data\agents\codex')
        Assert-Equal 'с меткой — секретари в Liver' (Get-SecretaryRoot) (Join-Path $env:USERPROFILE 'Desktop\Liver\data\secretary')
        $liverPathsUrl = ([Uri](Join-Path $repoRoot 'console-core\paths.mjs')).AbsoluteUri
        Assert-Equal 'Node и PowerShell согласны о папке панели' ((& node --input-type=module -e "import { consoleHome } from '$liverPathsUrl'; process.stdout.write(consoleHome())") | Out-String).Trim() (Get-AgentConsoleHome)
    }
    finally { foreach ($n in $liverSaved.Keys) { [Environment]::SetEnvironmentVariable($n, $liverSaved[$n]) } }
}
finally {
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
    if (-not (Remove-TestTempDir $root)) { $script:failed++ }
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed) -ForegroundColor $(if ($failed) { 'Red' } else { 'Green' })
if ($failed) { exit 1 }
