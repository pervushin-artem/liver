# Агенты из реестра: списки Claude и Codex из config.json, перечитывание при его смене,
# заголовок вкладки и строка консоли о запуске.
# Модуль супервизора Windows: подключается точкой из panel\launch-all.ps1 и держит только
# функции — состояние ($script:… и настройки) заводит launch-all.ps1 до первого вызова.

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
            Engine       = [string](Get-EngineInfo $agent.Engine).id
            Effort       = $agent.Effort
            Project      = $agent.Project
            Enabled      = [bool]$agent.Enabled
        }
    }
    return $bots
}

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

# Агенты-секретари: каталог состояния с настройками (в них токен, поэтому вне репозитория),
# по одному на аккаунт. Каталог без secretary.json — не секретарь.
function Get-SecretaryBots {
    $bots = @()
    if (-not (Test-Path -LiteralPath $secretaryRoot)) { return $bots }
    foreach ($dir in @(Get-ChildItem -LiteralPath $secretaryRoot -Directory)) {
        if (-not (Test-Path -LiteralPath (Join-Path $dir.FullName 'secretary.json'))) { continue }
        $bots += [pscustomobject]@{
            Dir   = $dir.FullName
            Name  = $dir.Name
            Role  = ''   # подпись — на языке панели, в строке таблицы
            Title = "Секретарь — $($dir.Name)"
        }
    }
    return $bots
}

function Get-ClaudeConfiguredModel([string]$Dir, [string]$DefaultModel) {
    # Как лаунчер (panel\agent-runtime.ps1): модель реестра главнее model.txt.
    # Прошлая модель — тоже своя (Test-ClaudeModelKnown): модель агента панель сама не меняет.
    if (Test-ClaudeModelKnown ([string]$DefaultModel).ToLowerInvariant()) { return ([string]$DefaultModel).ToLowerInvariant() }
    $modelFile = Join-Path $Dir 'model.txt'
    $model = $DefaultModel
    if (Test-Path -LiteralPath $modelFile) {
        $candidate = (Get-Content -LiteralPath $modelFile -Raw).Trim().ToLowerInvariant()
        if (Test-ClaudeModelKnown $candidate) { $model = $candidate }
    }
    return $model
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
