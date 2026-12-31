# Запуск Telegram-агента Claude Code по реестру: agents\claude\launch.ps1 -AgentId <id>.
#
# Всё, что раньше было зашито в отдельный launch.ps1 каждого бота (рабочая
# папка, роль, модель по умолчанию), теперь берётся из реестра
# %USERPROFILE%\.agent-console\config.json (docs/КОНФИГУРАЦИЯ.md).
# Каталог состояния прежний — %USERPROFILE%\.claude\channels\<id>: там токен,
# session.id и model.txt, и Telegram-плагин ищет их именно там.
#
# Двойной запуск безопасен: server.ts сам добьёт осиротевший процесс по bot.pid,
# но живую вторую сессию к тому же боту поднимать нельзя (409 Conflict).
# НЮАНС: позиционный промпт обязан идти ПЕРЕД --channels, иначе CLI съест его
# как ещё одну запись канала («--channels entries must be tagged»).
param(
    [Parameter(Mandatory = $true)][string]$AgentId,
    # Только для проверки: собрать всё и показать команду, не запуская claude.
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
. (Join-Path $repoRoot 'panel\agent-config.ps1')
. (Join-Path $repoRoot 'panel\agent-instance.ps1')
. (Join-Path $repoRoot 'panel\agent-timer-hooks.ps1')
Clear-ForeignAgentEnv   # токен и настройки другого агента (panel\agent-env.ps1)

# Текст для человека — ключом словаря (locales/*/panel.json, ps.launcher.*): окно
# агента говорит на языке панели.
function Stop-WithMessage([string]$Key, [hashtable]$Params = @{}) {
    Write-Host (Get-PanelText $Key $Params) -ForegroundColor Red
    if (-not $DryRun) { Wait-LauncherExit }
    exit 1
}

# Второй экземпляр — не ошибка оператора, а нормальная гонка (две панели, ручной
# запуск рядом с панелью). Окно закрывается само, но успевает сказать почему.
# В окно — на языке панели, в launch.log — по-русски, как прочие строки журнала.
function Exit-AlreadyRunning([string]$Key, [hashtable]$Params = @{}) {
    Write-Host (Get-PanelText $Key $Params) -ForegroundColor Yellow
    "[$(Get-Date -Format s)] второй экземпляр не поднят: $(Get-PanelText $Key $Params -Lang ru)" | Out-File -Encoding utf8 -Append $log
    Start-Sleep -Seconds ([Math]::Min(8, (Get-AgentInstanceWaitSeconds)))
    exit 0
}

if (-not (Test-AgentId $AgentId)) { Stop-WithMessage 'ps.launcher.bad_id' @{ id = $AgentId } }
$config = Read-AgentConsoleConfig
if (-not $config) { Stop-WithMessage 'ps.launcher.no_registry' @{ path = (Get-AgentConsoleConfigPath) } }
$agent = @($config.Agents | Where-Object { $_.Id -eq $AgentId })[0]
if (-not $agent) { Stop-WithMessage 'ps.launcher.no_agent' @{ id = $AgentId } }
if ($agent.Engine -ne 'claude') { Stop-WithMessage 'ps.launcher.wrong_engine' @{ id = $AgentId; expected = 'Claude'; engine = $agent.Engine } }
if (-not $agent.Enabled) { Stop-WithMessage 'ps.launcher.disabled' @{ id = $AgentId } }
$project = @($config.Projects | Where-Object { $_.Id -eq $agent.Project })[0]
if (-not $project -or -not $project.WorkDir) { Stop-WithMessage 'ps.launcher.no_project' @{ id = $AgentId } }
if (-not (Test-Path -LiteralPath $project.WorkDir)) { Stop-WithMessage 'ps.launcher.no_workdir' @{ path = $project.WorkDir } }
$promptFile = Resolve-AgentConsolePath $agent.PromptFile
if (-not (Test-Path -LiteralPath $promptFile)) { Stop-WithMessage 'ps.launcher.no_role_file' @{ path = $promptFile } }
$prompt = (Read-Utf8Text $promptFile).Trim()
if (-not $prompt) { Stop-WithMessage 'ps.launcher.empty_role_file' @{ path = $promptFile } }

$stateDir = Get-ClaudeAgentStateDir $AgentId
if (-not (Test-Path -LiteralPath $stateDir)) { New-Item -ItemType Directory -Force -Path $stateDir | Out-Null }
$log = Join-Path $stateDir 'launch.log'
# Дописываем, а не перезаписываем: лаунчер, отказавшийся поднимать второй
# экземпляр, иначе стёр бы журнал работающего. Размер держим вручную — и только
# взяв замок (ниже), чтобы отказавшийся лаунчер не тронул журнал живого.
"[$(Get-Date -Format s)] launcher start" | Out-File -Encoding utf8 -Append $log
$env:TELEGRAM_STATE_DIR = $stateDir
# Проект — переменными окружения: агенту и его скриптам незачем знать о реестре.
$env:AGENT_CONSOLE_AGENT_ID = $AgentId
# Движок сессии: по нему команды владельца отказывают слабой модели (console-core\caller.mjs).
$env:AGENT_CONSOLE_ENGINE = [string]$agent.Engine
$env:AGENT_CONSOLE_PROJECT_ID = $project.Id
$env:AGENT_PROJECT_DIR = $project.WorkDir
if ($project.DataDir) { $env:AGENT_PROJECT_DATA_DIR = $project.DataDir }

# Настройки сессии: запреты чужих проектов + строка состояния со сбором расхода
# подписки. Без них агент видел бы чужие проекты, а при одном проекте — каталог консоли
# (2FA, секрет панели), поэтому сбой сборки всегда останавливает запуск.
$statusScript = Join-Path $repoRoot 'console-core\usage-statusline.mjs'
# Прямые слэши: команду строки состояния Claude Code может исполнить и bash, где
# обратный слэш в кавычках местами значим. node принимает оба вида.
$statusCommand = 'node "{0}" --agent {1} --home "{2}"' -f ($statusScript -replace '\\', '/'), $AgentId, ((Get-AgentConsoleHome) -replace '\\', '/')
$settingsArgs = @()
# Таймеры панели: хук-слушатель в сессии и разрешение на команду таймеров
# (agent-timer-hooks.ps1); инструкция агенту — в системный промпт ниже. Сбой здесь
# не останавливает запуск: без таймеров агент работает как прежде, а событие для
# сессии без слушателя доставит панель.
$timerExtra = $null
try {
    $timerExtra = [ordered]@{
        hooks            = (Get-AgentTimerHooks $AgentId $repoRoot (Get-AgentConsoleHome))
        permissionsAllow = @(Get-AgentTimerAllowRules $repoRoot (Get-AgentConsoleHome))
        autoMode         = (Get-AgentAutoModeRules $repoRoot (Get-AgentConsoleHome))
    }
}
catch { Write-Host (Get-PanelText 'ps.launcher.timers_failed' @{ error = $_.Exception.Message }) -ForegroundColor Yellow }
try {
    $settingsFile = Write-AgentSettings $config $AgentId $statusCommand $timerExtra
    $settingsArgs = @('--settings', $settingsFile)
}
catch {
    Stop-WithMessage 'ps.launcher.settings_failed' @{ error = $_.Exception.Message }
}

# Один экземпляр на каталог и на токен — проверяет сам лаунчер, а не только
# панель (panel\agent-instance.ps1). Копия без замка (её поднял старый лаунчер)
# находится по плагину из bot.pid или по окну лаунчера с этим агентом.
$instanceLock = $null
if (-not $DryRun) {
    $instanceLock = Enter-AgentInstanceLock $stateDir (Get-ClaudeStateDirToken $stateDir)
    if (-not $instanceLock.Acquired) {
        $byToken = $instanceLock.Reason -eq 'token'
        $lockKey = $(if ($instanceLock.Holder) { $(if ($byToken) { 'ps.launcher.already_running.token_holder' } else { 'ps.launcher.already_running.agent_holder' }) }
            elseif ($byToken) { 'ps.launcher.already_running.token' } else { 'ps.launcher.already_running.agent' })
        Exit-AlreadyRunning $lockKey @{ id = $AgentId; pid = $(if ($instanceLock.Holder) { $instanceLock.Holder.pid } else { '' }) }
    }
    if ((Test-Path -LiteralPath $log) -and (Get-Item -LiteralPath $log).Length -gt 1MB) { Remove-Item -LiteralPath $log -Force -ErrorAction SilentlyContinue }
    $launcherLower = (Join-Path $repoRoot 'agents\claude\launch.ps1').ToLowerInvariant()
    $legacy = @((Join-Path $repoRoot "agents\claude\$AgentId\launch.ps1").ToLowerInvariant(), (Join-Path $stateDir 'launch.ps1').ToLowerInvariant())
    $matchLauncher = {
        param($line)
        $lower = $line.ToLowerInvariant()
        ($lower.Contains($launcherLower) -and $lower -match ('-agentid\s+"?{0}"?(\s|$)' -f [regex]::Escape($AgentId))) -or
            @($legacy | Where-Object { $lower.Contains($_) }).Count -gt 0
    }.GetNewClosure()
    $existing = Find-ClaudeAgentProcess (Get-AgentProcessSnapshotTable) $stateDir $matchLauncher
    if ($existing -and $existing.Process) {
        Exit-AlreadyRunning 'ps.launcher.unlocked_copy' @{ id = $AgentId; process = 'claude'; pid = $existing.Process.ProcessId }
    }
    if ($existing -and $existing.Orphan) {
        # Сирота держит getUpdates, и новый плагин получал бы 409. Плагин сам
        # добивает такого по bot.pid, но его проверка (`ps`) на Windows не работает.
        "[$(Get-Date -Format s)] снимаю осиротевший плагин pid $($existing.Orphan.ProcessId)" | Out-File -Encoding utf8 -Append $log
        Stop-Process -Id ([int]$existing.Orphan.ProcessId) -Force -ErrorAction SilentlyContinue
    }
    # Метка и задание агента: всё, что он поднимет, уберётся вместе с ним (panel\agent-job.ps1).
    Join-AgentJob $instanceLock $AgentId $log
}

# Кто может командовать агентом: список сверяется с одобренным владельцем
# (console-core\guard.mjs). При включённой 2FA плагин читает список один раз при
# старте (static): правка посреди сессии не действует до следующей сверки.
$accessGate = Invoke-AgentAccessGate -Kind claude -Id $AgentId -DryRun:$DryRun
if (-not $accessGate.Start) { Exit-AgentInstanceLock $instanceLock; Stop-WithMessage 'ps.launcher.access' @{ message = $accessGate.Message } }
if ($accessGate.State -ne 'approved' -and $accessGate.State -ne 'off') {
    Write-Host (Get-PanelText 'ps.launcher.access' @{ message = $accessGate.Message }) -ForegroundColor Yellow
    foreach ($line in $accessGate.Changes) { Write-Host "  $line" -ForegroundColor Yellow }
    "[$(Get-Date -Format s)] доступ: $($accessGate.Message)" | Out-File -Encoding utf8 -Append $log
}
# Значение ставится явно в обе стороны, как CODEX_TELEGRAM_ACCESS_STATIC у Codex:
# лаунчер, поднятый из сессии другого агента (с 2FA), иначе унаследовал бы его static.
if ($accessGate.Enforced) { $env:TELEGRAM_ACCESS_MODE = 'static' }
else { Remove-Item Env:TELEGRAM_ACCESS_MODE -ErrorAction SilentlyContinue }
Set-AgentApprovedAccess 'TELEGRAM_APPROVED_ACCESS' $accessGate

# Доверие к рабочей папке проекта — здесь, непосредственно перед claude, а не
# только при заведении проекта: папку в реестре могут поменять руками, запись в
# .claude.json может пропасть, а на каждом запуске отметка ставится заново и
# ровно для той папки, где сейчас стартует сессия. Иначе Claude Code ждёт клавишу
# в диалоге доверия, а фоновый агент висит молча (console-core\workspace-trust.mjs).
# Сбой отметки запуск не останавливает: агент без неё работает как прежде, а
# зависание в диалоге панель покажет состоянием «ЖДЁТ ДОВЕРИЯ».
$trust = Invoke-ClaudeWorkspaceTrust $AgentId -DryRun:$DryRun
if ($trust.State -ne 'already') {
    "[$(Get-Date -Format s)] доверие к папке проекта: $($trust.State) — $($trust.Message)" | Out-File -Encoding utf8 -Append $log
    $trustColor = $(if ($trust.State -in @('trusted', 'would-trust')) { 'DarkGray' } else { 'Yellow' })
    Write-Host (Get-PanelText 'ps.launcher.trust' @{ message = $trust.Message }) -ForegroundColor $trustColor
}

# Режим чатов (docs/ЧАТЫ.md). per-chat: каждый чат бота — своя сессия, их поднимает
# роутер claude-router\router.mjs, общей сессии нет. Её id при переключении не теряется:
# уходит в session.shared.id и возвращается, когда агента переключат обратно.
$perChat = [bool]($agent.ChatRouting -and [string]$agent.ChatRouting.mode -eq 'per-chat')
$sessionFile = Join-Path $stateDir 'session.id'
$sharedSessionFile = Join-Path $stateDir 'session.shared.id'
if (-not $DryRun) {
    if ($perChat -and (Test-Path -LiteralPath $sessionFile)) {
        Move-Item -LiteralPath $sessionFile -Destination $sharedSessionFile -Force
        "[$(Get-Date -Format s)] режим per-chat: общая сессия отложена в session.shared.id" | Out-File -Encoding utf8 -Append $log
    }
    elseif (-not $perChat -and -not (Test-Path -LiteralPath $sessionFile) -and (Test-Path -LiteralPath $sharedSessionFile)) {
        Move-Item -LiteralPath $sharedSessionFile -Destination $sessionFile
        "[$(Get-Date -Format s)] режим shared: возвращена общая сессия из session.shared.id" | Out-File -Encoding utf8 -Append $log
    }
}

$runtime = & (Join-Path $repoRoot 'panel\agent-runtime.ps1') -AgentDir $stateDir -DefaultModel $agent.DefaultModel -ModelOnly:$perChat -NoWrite:$DryRun
$model = $runtime.Model
$sessionArgs = @($runtime.SessionArgs)
Set-Location -LiteralPath $project.WorkDir
$host.UI.RawUI.WindowTitle = $agent.Purpose
$promptArgument = ConvertTo-NativeArgument $prompt
# Памятка агенту — отдельно от роли, в системный промпт: роль пишет оператор, а
# это знает консоль: кто агент и что ему закрыто, как говорить с людьми, расход
# подписки, таймеры панели, что передавать владельцу (console-core\agent-guide.md).
# Одним --append-system-prompt — так текст не зависит от того, как CLI сводит
# несколько таких флагов.
$appendSystemPrompt = Get-AgentGuide -Engine claude -AgentId $AgentId -ProjectId $project.Id -ProjectDir $project.WorkDir `
    -DataDir $project.DataDir -TimerCommand (Get-AgentTimerCommand $repoRoot (Get-AgentConsoleHome))
# Без снимка промпта продолженный разговор получает нынешние памятку и описания инструментов,
# а не те, с которыми он когда-то начался (docs/ЧАТЫ.md, A15 и A19).
$appendArgs = @('--append-system-prompt', (ConvertTo-NativeArgument $appendSystemPrompt), '--system-prompt-snapshot', 'off')
# Браузер (галочка в панели): агент работает в Chrome владельца через расширение «Claude».
# Без расширения флаг безвреден — инструментов браузера просто не будет.
$browserArgs = @(if ($agent.Browser) { '--chrome' } else { '--no-chrome' })
# Ступень рассуждения (claude --effort): только из шкалы движка; не задана — флага нет, и
# Claude Code думает со своим умолчанием (то же решает claudeEffortArgs в console-core\claude-models.mjs).
$effortArgs = @(if ($agent.Effort -and (@((Get-EngineInfo $agent.Engine).efforts) -contains [string]$agent.Effort)) { '--effort', [string]$agent.Effort })

if ($perChat) {
    # Профили чатов (chats.json): кому из чатов расширен доступ до full. Под 2FA — как
    # список доступа: расширение в обход панели откатывается, неодобренное не поднимает
    # агента. Роутер читает файл один раз при старте, уже сверенный здесь.
    $chatsGate = Invoke-AgentAccessGate -Kind claude-chats -Id $AgentId -DryRun:$DryRun
    if (-not $chatsGate.Start) { Exit-AgentInstanceLock $instanceLock; Stop-WithMessage 'ps.launcher.chat_profiles' @{ message = $chatsGate.Message } }
    if ($chatsGate.State -ne 'approved' -and $chatsGate.State -ne 'off') {
        Write-Host (Get-PanelText 'ps.launcher.chat_profiles' @{ message = $chatsGate.Message }) -ForegroundColor Yellow
        "[$(Get-Date -Format s)] профили чатов: $($chatsGate.Message)" | Out-File -Encoding utf8 -Append $log
    }
    Set-AgentApprovedAccess 'TELEGRAM_APPROVED_CHATS' $chatsGate
    # Всё, что роутеру нужно знать об агенте, — одним файлом вне досягаемости сессий
    # (%AGENT_CONSOLE_HOME%\agents\<id>\): роль, памятка, запреты изоляции, режим чатов.
    # Токен роутер читает сам из .env; владельца — из 2FA, а не из этого файла.
    $baseSettings = $null
    if ($settingsArgs.Count -eq 2 -and (Test-Path -LiteralPath $settingsArgs[1])) { $baseSettings = (Read-Utf8Text $settingsArgs[1]) | ConvertFrom-Json }
    $sessionEnv = [ordered]@{ AGENT_CONSOLE_AGENT_ID = $AgentId; AGENT_CONSOLE_ENGINE = [string]$agent.Engine; AGENT_CONSOLE_PROJECT_ID = $project.Id; AGENT_PROJECT_DIR = $project.WorkDir }
    if ($project.DataDir) { $sessionEnv['AGENT_PROJECT_DATA_DIR'] = $project.DataDir }
    $routerSpec = [ordered]@{
        version      = 1
        agentId      = $AgentId
        displayName  = [string]$agent.Purpose
        projectId    = $project.Id
        workDir      = $project.WorkDir
        dataDir      = [string]$project.DataDir
        stateDir     = $stateDir
        consoleHome  = (Get-AgentConsoleHome)
        model        = $model
        effort       = [string]$agent.Effort
        rolePrompt   = $prompt
        guide        = $appendSystemPrompt
        baseSettings = $baseSettings
        accessStatic = [bool]$accessGate.Enforced
        chatRouting  = $agent.ChatRouting
        sessionEnv   = $sessionEnv
    }
    $specFile = Join-Path (Get-AgentConsoleHome) ("agents\{0}\router-spec.json" -f $AgentId)
    $routerScript = Join-Path $repoRoot 'claude-router\router.mjs'
    if ($DryRun) {
        [pscustomobject]@{
            Mode       = 'per-chat'
            WorkDir    = (Get-Location).Path
            Model      = $model
            Session    = @()
            StateDir   = $stateDir
            RouterSpec = $routerSpec
            SpecFile   = $specFile
            Command    = @('node', $routerScript, '--spec', $specFile)
            Access     = $accessGate
            ChatProfiles = $chatsGate
            AccessMode = [string]$env:TELEGRAM_ACCESS_MODE
            Trust      = $trust
        }
        return
    }
    Write-Utf8NoBomAtomic $specFile ((ConvertTo-Json -InputObject $routerSpec -Depth 20) + "`n")
    $ErrorActionPreference = 'Continue'
    $PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'
    Write-Host (Get-PanelText 'ps.launcher.router_mode' @{ id = $AgentId; log = (Join-Path $stateDir 'router\router.log') }) -ForegroundColor DarkGray
    node $routerScript --spec $specFile 2>> $log
    $exitCode = $LASTEXITCODE
    "[$(Get-Date -Format s)] роутер чатов завершился с кодом $exitCode" | Out-File -Encoding utf8 -Append $log
    Exit-AgentInstanceLock $instanceLock
    return
}

# Управление компьютером в общем режиме (docs/ЧАТЫ.md): сессия одна на всех, поэтому
# инструменты получает только агент, которому может писать один владелец — одобренный
# список доступа из ровно его id, без групп (console-core\computer-access.mjs). Плагину
# Telegram — файл, где он считает сообщения владельца: новое снимает остановку Ctrl+Esc.
$computerArgs = @()
$computer = $null
Remove-Item Env:AGENT_CONSOLE_COMPUTER_SEQ, Env:AGENT_CONSOLE_COMPUTER_OWNER -ErrorAction SilentlyContinue
try { $computer = (& node (Join-Path $repoRoot 'console-core\computer-access.mjs') | Out-String) | ConvertFrom-Json } catch { $computer = $null }
if ($computer -and $computer.enabled) {
    $computerDir = Join-Path $stateDir 'computer'
    $mcpFile = Join-Path (Split-Path $settingsFile -Parent) 'computer-mcp.json'
    $nodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
    if (-not $nodeExe) { $nodeExe = 'node' }
    $mcpConfig = [ordered]@{ mcpServers = [ordered]@{ computer = [ordered]@{
        type = 'stdio'; command = $nodeExe; args = @((Join-Path $repoRoot 'claude-router\computer-mcp.mjs'))
        env = [ordered]@{ COMPUTER_STATE_DIR = $stateDir; AGENT_CONSOLE_COMPUTER_OWNER = [string]$computer.ownerId } } } }
    if (-not $DryRun) {
        New-Item -ItemType Directory -Force -Path $computerDir | Out-Null
        Write-Utf8NoBomAtomic $mcpFile ($mcpConfig | ConvertTo-Json -Depth 6)
    }
    $env:AGENT_CONSOLE_COMPUTER_SEQ = Join-Path $computerDir 'owner-seq'
    $env:AGENT_CONSOLE_COMPUTER_OWNER = [string]$computer.ownerId
    $computerArgs = @('--mcp-config', $mcpFile)
}

if ($DryRun) {
    [pscustomobject]@{
        Mode         = 'shared'
        Computer     = $computer
        ComputerArgs = $computerArgs
        WorkDir      = (Get-Location).Path
        Prompt       = $prompt
        Model        = $model
        Session      = $sessionArgs
        Settings     = $settingsArgs
        Browser      = $browserArgs
        Effort       = $effortArgs
        StateDir     = $stateDir
        AppendPrompt = $appendSystemPrompt
        Access       = $accessGate
        AccessMode   = [string]$env:TELEGRAM_ACCESS_MODE
        Trust        = $trust
    }
    return
}

# stderr claude — в launch.log, как было у прежнего launcher'а аудитора: только
# там остаётся причина, если сессия падает на старте. Перенаправлен ТОЛЬКО
# stderr: stdout и stdin остаются консолью, TUI не страдает.
# Две ловушки Windows PowerShell 5.1, обе проверены исполнением:
# - при $ErrorActionPreference = 'Stop' первая же строка stderr внешней
#   программы стала бы исключением и оборвала лаунчер — отсюда 'Continue';
# - `2>>` пишет через Out-File в UTF-16, и launch.log (UTF-8) стал бы смесью
#   кодировок — отсюда кодировка по умолчанию для Out-File.
$ErrorActionPreference = 'Continue'
$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'
# Плагин не передаёт агенту, на какое сообщение ответил человек; панель дописывает это в
# его server.ts (console-core/plugin-reply-patch.mjs). Не вышло — агент работает как раньше.
& node (Join-Path $repoRoot 'console-core\plugin-reply-patch.mjs') 2>&1 | ForEach-Object { "[$(Get-Date -Format s)] reply-patch: $_" } | Out-File -Encoding utf8 -Append $log
# Голосовые плагин расшифровывает тем же скриптом, что роутер и мост Codex (вставка voice).
$env:AGENT_CONSOLE_VOICE_SCRIPT = Join-Path $repoRoot 'codex-bridge\transcribe_voice.py'   # для вставки v3 и раньше
$env:AGENT_CONSOLE_VOICE_NODE_SCRIPT = Join-Path $repoRoot 'codex-bridge\transcribe-voice.mjs'
# Ролики (кружок, видео, GIF): лист кадров и путь к файлу — тем же кодом, что у роутера (вставка motion).
$env:AGENT_CONSOLE_MOTION_SCRIPT = Join-Path $repoRoot 'console-core\motion-note.mjs'
$env:AGENT_CONSOLE_VIDEO_NOTE_SCRIPT = Join-Path $repoRoot 'console-core\video-note.mjs'
$env:AGENT_CONSOLE_CHAT_LOG_MODULE = Join-Path $repoRoot 'console-core\chat-log.mjs'
# Кто писал, кроме владельца: плагин ведёт журнал, таймеры и письма коллегам получают пометку
# (console-core\foreign-log.mjs).
$env:AGENT_CONSOLE_FOREIGN_LOG_MODULE = Join-Path $repoRoot 'console-core\foreign-log.mjs'
# Группы, где бот есть, но не разрешены: плагин отмечает их для карточки доступа (console-core\seen-groups.mjs).
$env:AGENT_CONSOLE_SEEN_GROUPS_MODULE = Join-Path $repoRoot 'console-core\seen-groups.mjs'
# Агент занят долгим делом, а человек ждёт ответа: плагин один раз пишет за него (console-core\busy-notice.mjs).
$env:AGENT_CONSOLE_BUSY_NOTICE_MODULE = Join-Path $repoRoot 'console-core\busy-notice.mjs'
# Команды владельца в меню бота (/restart, /model, /effort): исполняет панель (console-core\telegram-commands.mjs).
$env:AGENT_CONSOLE_COMMANDS_MODULE = Join-Path $repoRoot 'console-core\telegram-commands.mjs'
# И прежняя переменная: плагин, где осталась вставка restart v1, грузит по ней /restart.
$env:AGENT_CONSOLE_RESTART_MODULE = Join-Path $repoRoot 'console-core\telegram-restart.mjs'
# Вопрос о разрешении плагин пишет на языке панели (вставка permission).
$env:AGENT_CONSOLE_LANG = Get-PanelLanguage
$logFrom = $(if (Test-Path -LiteralPath $log) { (Get-Item -LiteralPath $log).Length } else { 0 })
$claudeStarted = Get-Date
claude $promptArgument @sessionArgs @settingsArgs @appendArgs @browserArgs @computerArgs --model $model @effortArgs --channels plugin:telegram@claude-plugins-official 2>> $log
$exitCode = $LASTEXITCODE
"[$(Get-Date -Format s)] claude exited with code $exitCode" | Out-File -Encoding utf8 -Append $log
# Новая версия Claude Code отвергла ступень рассуждения: без флага, чтобы бот не молчал
# (Test-ClaudeEffortRejected в panel\agent-config.ps1; то же — у лаунчера Linux и macOS).
if (Test-ClaudeEffortRejected $effortArgs $exitCode $claudeStarted $log $logFrom) {
    "[$(Get-Date -Format s)] claude отверг --effort $($agent.Effort): запускаю без ступени рассуждения" | Out-File -Encoding utf8 -Append $log
    claude $promptArgument @sessionArgs @settingsArgs @appendArgs @browserArgs @computerArgs --model $model --channels plugin:telegram@claude-plugins-official 2>> $log
    $exitCode = $LASTEXITCODE
    "[$(Get-Date -Format s)] claude exited with code $exitCode" | Out-File -Encoding utf8 -Append $log
}
Exit-AgentInstanceLock $instanceLock
