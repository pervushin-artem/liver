# Запуск Telegram-агента Codex по реестру: agents\codex\launch.ps1 -AgentId <id>.
#
# Двойник agents\claude\launch.ps1 для движка codex. Всё, что у агента старой
# схемы жило в agent.json его каталога (модель, ступень, песочница, рабочая папка,
# роль, допущенный), теперь берётся из реестра %USERPROFILE%\.agent-console\
# config.json (docs/КОНФИГУРАЦИЯ.md): рабочая папка — проекта, роль — prompt.md,
# кто может писать — access.json каталога состояния (правит веб-панель).
# Каталог состояния прежний — %USERPROFILE%\.codex\channels\<id>: token.dpapi,
# state\ моста (thread, расписание, квитанции) подхватываются как были.
#
# Изоляция проектов — песочницей Codex (console-core\launch-plan.mjs, пояснения в
# panel\agent-isolation.ps1): если изолировать есть от кого, а нечем, агент НЕ
# поднимается — как и агент Claude без собранных запретов. Осознанный отказ —
# allowNoIsolation в реестре.
#
# Мост — codex-bridge\ ЭТОГО репозитория; второй экземпляр того же агента не
# стартует: замок на каталог и на токен (panel\agent-instance.ps1), а список
# доступа сверяется с одобренным владельцем (console-core\guard.mjs) до подъёма моста.
param(
    [Parameter(Mandatory = $true)][string]$AgentId,
    # Только для проверки: собрать всё и вернуть итог, не запуская мост и не
    # спрашивая токен.
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
. (Join-Path $repoRoot 'panel\agent-config.ps1')
. (Join-Path $repoRoot 'panel\agent-instance.ps1')
# Каталоги модулей PowerShell 7 из PSModulePath — прочь до первого ConvertTo-SecureString (panel\desktop-modules.ps1).
. (Join-Path $repoRoot 'panel\desktop-modules.ps1')
Clear-ForeignAgentEnv   # токен и настройки другого агента (panel\agent-env.ps1)

# Текст для человека — ключом словаря (locales/*/panel.json, ps.launcher.*): в окно —
# на языке панели, в launch.log — по-русски, как прочие строки журнала.
function Stop-WithMessage([string]$Key, [hashtable]$Params = @{}) {
    Write-Host (Get-PanelText $Key $Params) -ForegroundColor Red
    if ($script:launchLog) { "[$(Get-Date -Format s)] launcher refused: $(Get-PanelText $Key $Params -Lang ru)" | Out-File -Encoding utf8 -Append $script:launchLog }
    if (-not $DryRun) { Wait-LauncherExit }
    exit 1
}

# Второй экземпляр — не ошибка оператора, а нормальная гонка (две панели, ручной
# запуск рядом с панелью). Окно закрывается само, но успевает сказать почему.
function Exit-AlreadyRunning([string]$Key, [hashtable]$Params = @{}) {
    Write-Host (Get-PanelText $Key $Params) -ForegroundColor Yellow
    if ($script:launchLog) { "[$(Get-Date -Format s)] второй экземпляр не поднят: $(Get-PanelText $Key $Params -Lang ru)" | Out-File -Encoding utf8 -Append $script:launchLog }
    Start-Sleep -Seconds ([Math]::Min(8, (Get-AgentInstanceWaitSeconds)))
    exit 0
}

if (-not (Test-AgentId $AgentId)) { Stop-WithMessage 'ps.launcher.bad_id' @{ id = $AgentId } }
$config = Read-AgentConsoleConfig
if (-not $config) { Stop-WithMessage 'ps.launcher.no_registry' @{ path = (Get-AgentConsoleConfigPath) } }
$agent = @($config.Agents | Where-Object { $_.Id -eq $AgentId })[0]
if (-not $agent) { Stop-WithMessage 'ps.launcher.no_agent' @{ id = $AgentId } }
# Лаунчер ведущего Codex: и агент Codex, и агент на локальной модели (движок local, тот же мост).
if (-not (Test-EngineKnown $agent.Engine) -or (Get-EngineInfo $agent.Engine).harness -ne 'codex') { Stop-WithMessage 'ps.launcher.wrong_engine' @{ id = $AgentId; expected = 'Codex'; engine = $agent.Engine } }
if (-not $agent.Enabled) { Stop-WithMessage 'ps.launcher.disabled' @{ id = $AgentId } }
$project = @($config.Projects | Where-Object { $_.Id -eq $agent.Project })[0]
if (-not $project -or -not $project.WorkDir) { Stop-WithMessage 'ps.launcher.no_project' @{ id = $AgentId } }
if (-not (Test-Path -LiteralPath $project.WorkDir)) { Stop-WithMessage 'ps.launcher.no_workdir' @{ path = $project.WorkDir } }
$promptFile = Resolve-AgentConsolePath $agent.PromptFile
if (-not (Test-Path -LiteralPath $promptFile)) { Stop-WithMessage 'ps.launcher.no_role_file' @{ path = $promptFile } }
if (-not (Read-Utf8Text $promptFile).Trim()) { Stop-WithMessage 'ps.launcher.empty_role_file' @{ path = $promptFile } }

$agentDir = Get-CodexAgentStateDir $AgentId
$stateDir = Join-Path $agentDir 'state'
[IO.Directory]::CreateDirectory($stateDir) | Out-Null
$script:launchLog = Join-Path $agentDir 'launch.log'
$accessFile = Join-Path $agentDir 'access.json'

try { $plan = Get-AgentIsolationLaunchPlan $AgentId ([string](Get-EngineInfo $agent.Engine).id) }
catch { Stop-WithMessage 'ps.launcher.isolation_failed' @{ error = $_.Exception.Message } }
# Причины — ключами словаря (problemKeys/warningKeys плана, console-core\isolation.mjs):
# по-русски для launch.log, на языке панели для окна. Нет ключей — сам текст.
function Get-IsolationIssueText($Keys, $Texts, [string]$Lang = '') {
    $keys = @($Keys | Where-Object { $_ })
    if ($keys.Count -eq 0) { return (@($Texts) -join '; ') }
    $out = foreach ($key in $keys) { if ($Lang) { Get-PanelText $key -Lang $Lang } else { Get-PanelText $key } }
    return (@($out) -join '; ')
}
if (@($plan.Problems).Count -gt 0) {
    if (-not $agent.AllowNoIsolation) {
        Stop-WithMessage 'ps.launcher.isolation_impossible' @{ problems = (Get-IsolationIssueText $plan.problemKeys $plan.Problems) }
    }
    Write-Host (Get-PanelText 'ps.launcher.isolation_allowed_off' @{ problems = (Get-IsolationIssueText $plan.problemKeys $plan.Problems) }) -ForegroundColor Yellow
}
foreach ($warning in @(if (@($plan.warningKeys).Count) { @($plan.warningKeys | ForEach-Object { Get-PanelText $_ }) } else { @($plan.Warnings) })) {
    Write-Host (Get-PanelText 'ps.launcher.isolation_warning' @{ warning = $warning }) -ForegroundColor Yellow
}

$bridgeDir = Join-Path $repoRoot 'codex-bridge'
$bridge = Join-Path $bridgeDir 'bridge.mjs'
if (-not (Test-Path -LiteralPath $bridge)) { Stop-WithMessage 'ps.launcher.no_codex_bridge' @{ path = $bridge } }
$bundledCodex = Join-Path $bridgeDir 'node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe'
if (-not $DryRun -and -not (Test-Path -LiteralPath $bundledCodex)) { Stop-WithMessage 'ps.launcher.no_bundled_codex' @{ path = $bundledCodex; dir = $bridgeDir } }

# Токен: token.dpapi (DPAPI учётной записи), один раз спрашивается в окне. Нужен
# до замка: второй замок берётся на сам токен (два каталога с одним ботом тоже
# дерутся за getUpdates).
$token = ''
if (-not $DryRun) {
    $tokenFile = Join-Path $agentDir 'token.dpapi'
    if (-not (Test-Path -LiteralPath $tokenFile)) {
        Write-Host (Get-PanelText 'ps.launcher.first_run' @{ id = $AgentId }) -ForegroundColor Cyan
        Write-Host (Get-PanelText 'ps.launcher.paste_token') -ForegroundColor Cyan
        $secure = Read-Host -AsSecureString
        $secure | ConvertFrom-SecureString | Set-Content -LiteralPath $tokenFile -Encoding Ascii
    }
    $secure = (Get-Content -LiteralPath $tokenFile -Raw).Trim() | ConvertTo-SecureString
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
}

# Один экземпляр на каталог и на токен — проверяет сам лаунчер (panel\agent-instance.ps1);
# копию без замка (её поднял лаунчер старой версии) находит по живому мосту.
$instanceLock = $null
if (-not $DryRun) {
    $instanceLock = Enter-AgentInstanceLock $agentDir $token
    if (-not $instanceLock.Acquired) {
        $byToken = $instanceLock.Reason -eq 'token'
        $lockKey = $(if ($instanceLock.Holder) { $(if ($byToken) { 'ps.launcher.already_running.token_holder' } else { 'ps.launcher.already_running.agent_holder' }) }
            elseif ($byToken) { 'ps.launcher.already_running.token' } else { 'ps.launcher.already_running.agent' })
        Exit-AlreadyRunning $lockKey @{ id = $AgentId; pid = $(if ($instanceLock.Holder) { $instanceLock.Holder.pid } else { '' }) }
    }
    $existing = Find-CodexBridgeProcess (Get-AgentProcessSnapshotTable) $agentDir
    if ($existing) {
        Exit-AgentInstanceLock $instanceLock
        Exit-AlreadyRunning 'ps.launcher.unlocked_copy' @{ id = $AgentId; process = 'node'; pid = $existing.ProcessId }
    }
    # Метка и задание агента: всё, что он поднимет, уберётся вместе с ним (panel\agent-job.ps1).
    Join-AgentJob $instanceLock $AgentId $script:launchLog
}

# Кто может командовать агентом: access.json сверяется с одобренным владельцем
# (console-core\guard.mjs, вид codex-registry). Расширенный в обход панели список
# откатывается, неодобренный — агент не поднимается.
$accessGate = Invoke-AgentAccessGate -Kind codex-registry -Id $AgentId -Token $token -DryRun:$DryRun
if (-not $accessGate.Start) { Exit-AgentInstanceLock $instanceLock; Stop-WithMessage 'ps.launcher.access' @{ message = $accessGate.Message } }
if ($accessGate.State -ne 'approved' -and $accessGate.State -ne 'off') {
    Write-Host (Get-PanelText 'ps.launcher.access' @{ message = $accessGate.Message }) -ForegroundColor Yellow
    foreach ($line in $accessGate.Changes) { Write-Host "  $line" -ForegroundColor Yellow }
    "[$(Get-Date -Format s)] доступ: $($accessGate.Message)" | Out-File -Encoding utf8 -Append $script:launchLog
}

# «Сессия на чат» (docs/CODEX.md): кому из чатов расширен профиль инструментов (chats.json) —
# под 2FA, как у агента Claude: расширение в обход панели откатывается, неодобренное не поднимает
# агента. Мост читает сверенный снимок (TELEGRAM_APPROVED_CHATS) один раз при старте.
$perChat = [bool]((Get-EngineInfo $agent.Engine).perChat -and $agent.ChatRouting -and [string]$agent.ChatRouting.mode -eq 'per-chat')
$chatsGate = $null
if ($perChat) {
    $chatsGate = Invoke-AgentAccessGate -Kind claude-chats -Id $AgentId -Token $token -DryRun:$DryRun
    if (-not $chatsGate.Start) { Exit-AgentInstanceLock $instanceLock; Stop-WithMessage 'ps.launcher.chat_profiles' @{ message = $chatsGate.Message } }
    if ($chatsGate.State -ne 'approved' -and $chatsGate.State -ne 'off') {
        Write-Host (Get-PanelText 'ps.launcher.chat_profiles' @{ message = $chatsGate.Message }) -ForegroundColor Yellow
        "[$(Get-Date -Format s)] профили чатов: $($chatsGate.Message)" | Out-File -Encoding utf8 -Append $script:launchLog
    }
}

# Кто может писать — ПОСЛЕ сверки: она могла вернуть файл к одобренному. Личка пуста,
# а группы есть — агент только для групп (как агент Claude с тем же access.json), мост
# поднимается без TELEGRAM_ALLOWED_USER_ID. Ни лички, ни групп — мост не слышал бы никого,
# это ошибка сразу. То же — allowedUsers в console-core\launch-codex.mjs.
$allowFrom = @()
$groupIds = @()
if (Test-Path -LiteralPath $accessFile) {
    try {
        $accessJson = Read-Utf8Text $accessFile | ConvertFrom-Json
        $allowFrom = @($accessJson.allowFrom | Where-Object { "$_" -match '^\d{1,20}$' } | ForEach-Object { "$_" })
        if ($accessJson.groups -is [pscustomobject]) { $groupIds = @($accessJson.groups.PSObject.Properties.Name | Where-Object { "$_" -match '^-\d{1,20}$' }) }
    }
    catch { Exit-AgentInstanceLock $instanceLock; Stop-WithMessage 'ps.launcher.access_unreadable' @{ error = $_.Exception.Message } }
}
if ($allowFrom.Count -eq 0 -and $groupIds.Count -eq 0) { Exit-AgentInstanceLock $instanceLock; Stop-WithMessage 'ps.launcher.no_allowed' @{ id = $AgentId } }

# Окружение моста. Имена — те же CODEX_TELEGRAM_*, что у лаунчера старой схемы:
# мост один на обе схемы.
$bridgeEnv = [ordered]@{
    CODEX_TELEGRAM_STATE_DIR         = $stateDir
    # Движок под мостом: codex или local (модель на этой машине, сервер моделей).
    CODEX_TELEGRAM_ENGINE            = [string](Get-EngineInfo $agent.Engine).id
    CODEX_TELEGRAM_MODEL             = $agent.DefaultModel
    CODEX_TELEGRAM_EFFORT            = $agent.Effort
    CODEX_TELEGRAM_WORKSPACE         = $project.WorkDir
    CODEX_TELEGRAM_ROLE_FILE         = $promptFile
    CODEX_TELEGRAM_AGENT_NAME        = $agent.Purpose
    CODEX_TELEGRAM_SANDBOX           = $agent.Sandbox
    CODEX_TELEGRAM_APPROVAL_POLICY   = $agent.ApprovalPolicy
    CODEX_TELEGRAM_NETWORK_ACCESS    = $(if ($agent.NetworkAccess) { 'true' } else { 'false' })
    CODEX_TELEGRAM_ACCESS_FILE       = $accessFile
    # При включённой 2FA мост читает список один раз — уже сверенный (как плагин Claude, static).
    CODEX_TELEGRAM_ACCESS_STATIC     = $(if ($accessGate.Enforced) { '1' } else { '' })
    # Пусто у агента только для групп: пустую переменную мост не получает.
    TELEGRAM_ALLOWED_USER_ID         = $(if ($allowFrom.Count) { $allowFrom[0] } else { '' })
    CODEX_TELEGRAM_LOG_FILE          = $script:launchLog
    CODEX_AGENT_OWNER                = $AgentId
    AGENT_CONSOLE_AGENT_ID           = $AgentId
    # Движок сессии: по нему команды владельца отказывают слабой модели (console-core\caller.mjs).
    AGENT_CONSOLE_ENGINE             = [string](Get-EngineInfo $agent.Engine).id
    AGENT_CONSOLE_PROJECT_ID         = $project.Id
    AGENT_PROJECT_DIR                = $project.WorkDir
    AGENT_PROJECT_DATA_DIR           = $(if ($project.DataDir) { $project.DataDir } else { '' })
    # Памятка агенту (console-core\agent-guide.md) — отдельно от роли.
    # Команда расхода смотрит в копию снимка в своём state\usage: каталог консоли
    # песочница закрывает целиком, а копию перед каждым ходом кладёт мост
    # (codex-bridge\usage-mirror.mjs, источник — CODEX_TELEGRAM_USAGE_SOURCE).
    AGENT_CONSOLE_EXTRA_INSTRUCTIONS = (Get-AgentGuide -Engine codex -AgentId $AgentId -ProjectId $project.Id -ProjectDir $project.WorkDir -DataDir $project.DataDir -ConsoleHome (Join-Path $stateDir 'usage'))
    CODEX_TELEGRAM_USAGE_SOURCE      = (Join-Path (Get-AgentConsoleHome) 'usage.json')
    CODEX_TELEGRAM_PERMISSIONS       = ''
    CODEX_TELEGRAM_WRITABLE_ROOTS    = ''
    # Группы: адресат, «первый откликнувшийся», сторож петли (docs/ЧАТЫ.md). Строку собирает
    # ядро (план запуска): ConvertTo-Json в PowerShell 5.1 искажает вложенные объекты.
    CODEX_TELEGRAM_CHAT_ROUTING      = ''
}
$bridgeEnv.CODEX_TELEGRAM_PERMISSIONS = [string]$plan.permissionsJson
$bridgeEnv.CODEX_TELEGRAM_WRITABLE_ROOTS = [string]$plan.writableRootsJson
$bridgeEnv.CODEX_TELEGRAM_CHAT_ROUTING = [string]$plan.chatRoutingJson

if ($DryRun) {
    [pscustomobject]@{
        AgentDir  = $agentDir
        BridgeDir = $bridgeDir
        Env       = $bridgeEnv
        Plan      = $plan
        Access    = $accessGate
        ChatProfiles = $chatsGate
    }
    return
}

$exitCode = 0
try {
    "[$(Get-Date -Format s)] launcher start" | Out-File -Encoding utf8 -Append $script:launchLog
    $host.UI.RawUI.WindowTitle = "$($agent.Purpose) - $((Get-EngineInfo $agent.Engine).label) $($agent.DefaultModel)"
    $env:TELEGRAM_BOT_TOKEN = $token
    Set-AgentApprovedAccess 'TELEGRAM_APPROVED_ACCESS' $accessGate
    if ($chatsGate) { Set-AgentApprovedAccess 'TELEGRAM_APPROVED_CHATS' $chatsGate }
    else { [Environment]::SetEnvironmentVariable('TELEGRAM_APPROVED_CHATS', $null) }
    foreach ($name in $bridgeEnv.Keys) {
        if ($bridgeEnv[$name]) { [Environment]::SetEnvironmentVariable($name, [string]$bridgeEnv[$name]) }
        else { [Environment]::SetEnvironmentVariable($name, $null) }
    }

    Set-Location -LiteralPath $bridgeDir
    $ErrorActionPreference = 'Continue'
    node $bridge
    $exitCode = $LASTEXITCODE
    "[$(Get-Date -Format s)] bridge exited with code $exitCode" | Out-File -Encoding utf8 -Append $script:launchLog
    Write-Host ("`n" + (Get-PanelText 'ps.launcher.bridge_stopped_code' @{ code = $exitCode })) -ForegroundColor Yellow
    if ($exitCode -ne 0) { Write-Host (Get-PanelText 'ps.launcher.reason_in_log' @{ path = $script:launchLog }) -ForegroundColor Red }
}
finally {
    Exit-AgentInstanceLock $instanceLock
}
# Пауза — после снятия замка: пока окно ждёт, агента уже можно поднять снова.
if ($exitCode -ne 0) { Wait-LauncherExit }
