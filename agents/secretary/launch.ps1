param(
    [Parameter(Mandatory = $true)]
    [string]$AgentDir,
    # Только для проверки: пройти все проверки и сказать, что было бы, не запуская мост.
    [switch]$DryRun,
    # Без окна (так поднимает панель): никаких «Enter — закрыть», ход переписки — в
    # bridge.log каталога вместо окна. Без окна Read-Host повис бы навсегда.
    [switch]$Background
)

# Запуск агента-секретаря: отвечает в личной переписке ОТ ИМЕНИ оператора.
#
# Агент другого типа, чем остальные во флоте: это не сессия Claude Code в
# консоли, а служба на node. Одна служба обслуживает всех собеседников сразу —
# пятьдесят разговоров это пятьдесят папок с историей, а не пятьдесят программ.
#
# Настройки и история живут ВНЕ репозитория (в профиле пользователя): там токен.

$ErrorActionPreference = 'Stop'
# В окне — дать прочитать причину; без окна — записать её в launch.log и выйти.
function Wait-Close {
    if ($Background) { return }
    Wait-LauncherExit
}
$AgentDir = [IO.Path]::GetFullPath($AgentDir)
$repoRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
# Корень репозитория: agents\secretary -> agents -> agent-console.
. (Join-Path $repoRoot 'panel\agent-config.ps1')
. (Join-Path $repoRoot 'panel\agent-instance.ps1')
Clear-ForeignAgentEnv   # токен и настройки другого агента (panel\agent-env.ps1)
$bridge = Join-Path $repoRoot 'secretary-bridge\bridge.mjs'
if (-not (Test-Path -LiteralPath $bridge)) {
    Write-Host (Get-PanelText 'ps.launcher.no_bridge' @{ path = $bridge }) -ForegroundColor Red
    Wait-Close
    return
}

if (-not (Test-Path -LiteralPath $AgentDir)) { New-Item -ItemType Directory -Force -Path $AgentDir | Out-Null }
$configFile = Join-Path $AgentDir 'secretary.json'
if (-not (Test-Path -LiteralPath $configFile)) {
    Write-Host (Get-PanelText 'ps.launcher.secretary.no_settings') -ForegroundColor Yellow
    Write-Host (Get-PanelText 'ps.launcher.secretary.create_config' @{ path = $configFile }) -ForegroundColor Yellow
    Write-Host (Get-PanelText 'ps.launcher.secretary.business_bot') -ForegroundColor Yellow
    Wait-Close
    return
}

# Текст для человека — ключом словаря (locales/*/panel.json, ps.launcher.*).
function Exit-AlreadyRunning([string]$Key, [hashtable]$Params = @{}) {
    Write-Host (Get-PanelText $Key $Params) -ForegroundColor Yellow
    if (-not $DryRun) { Start-Sleep -Seconds ([Math]::Min(8, (Get-AgentInstanceWaitSeconds))) }
    exit 0
}

$token = ''
try { $token = [string](Read-Utf8Text $configFile | ConvertFrom-Json).token } catch { $token = '' }

# Один экземпляр на каталог и на токен (panel\agent-instance.ps1). Замок держит
# этот процесс, пока работает мост; копия без замка (поднятая прежним лаунчером)
# находится по самому мосту — node.exe bridge.mjs с этим каталогом.
$instanceLock = Enter-AgentInstanceLock $AgentDir $token
if (-not $instanceLock.Acquired) {
    if ($instanceLock.Holder) { Exit-AlreadyRunning 'ps.launcher.secretary.already_running_holder' @{ pid = $instanceLock.Holder.pid } }
    Exit-AlreadyRunning 'ps.launcher.secretary.already_running'
}
$existing = Find-SecretaryBridgeProcess (Get-AgentProcessSnapshotTable) $AgentDir
if ($existing) {
    Exit-AgentInstanceLock $instanceLock
    Exit-AlreadyRunning 'ps.launcher.secretary.unlocked_copy' @{ pid = $existing.ProcessId }
}
# Метка и задание секретаря: всё, что он поднимет, уберётся вместе с ним (panel\agent-job.ps1).
if (-not $DryRun) { Join-AgentJob $instanceLock ('secretary:' + (Split-Path $AgentDir -Leaf)) (Join-Path $AgentDir 'launch.log') }

# Кто управляет секретарём (operatorChatId) и чей аккаунт он обслуживает
# (businessOwnerUsername) — сверяется с одобренным владельцем (console-core\guard.mjs).
$accessGate = Invoke-AgentAccessGate -Kind secretary -Dir $AgentDir -DryRun:$DryRun
if (-not $accessGate.Start) {
    Exit-AgentInstanceLock $instanceLock
    Write-Host (Get-PanelText 'ps.launcher.access' @{ message = $accessGate.Message }) -ForegroundColor Red
    if (-not $DryRun) { Wait-Close }
    exit 1
}
if ($accessGate.State -ne 'approved' -and $accessGate.State -ne 'off') { Write-Host (Get-PanelText 'ps.launcher.access' @{ message = $accessGate.Message }) -ForegroundColor Yellow }

if ($DryRun) {
    Exit-AgentInstanceLock $instanceLock
    [pscustomobject]@{ Started = $false; Access = $accessGate }
    return
}

Set-AgentApprovedAccess 'TELEGRAM_APPROVED_ACCESS' $accessGate

# Журнал запусков (launch.log), как у агентов Claude и Codex. До 02.11.2026 его не
# было, и о падении 01.11.2026 служба не оставила ничего: ход моста выводится в его
# окно и умирает вместе с окном. Теперь здесь остаются три факта: когда поднят, с
# каким кодом завершился мост и stderr моста (туда node пишет причину аварии). Нет
# строки «завершился» после «запуск» — значит окно убили целиком вместе с лаунчером.
# stdout не перенаправлен: в нём ход переписки, ему место в окне, а не в файле.
$log = Join-Path $AgentDir 'launch.log'
if ((Test-Path -LiteralPath $log) -and (Get-Item -LiteralPath $log).Length -gt 1MB) { Remove-Item -LiteralPath $log -Force -ErrorAction SilentlyContinue }
"[$(Get-Date -Format s)] запуск: лаунчер pid $PID" | Out-File -Encoding utf8 -Append $log

# Номер процесса (bridge.pid) пишет сам мост: панель отличает «поднят» от
# «закрыт» по живому node.exe, а не по окну лаунчера.
$pidFile = Join-Path $AgentDir 'bridge.pid'
try {
    Set-Location (Split-Path $bridge -Parent)
    # Две ловушки Windows PowerShell 5.1 (как в agents\claude\launch.ps1): при 'Stop'
    # первая строка stderr оборвала бы лаунчер, а `2>>` без кодировки по умолчанию
    # писал бы UTF-16 в файл UTF-8.
    $ErrorActionPreference = 'Continue'
    $PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'
    if ($Background) {
        $out = Join-Path $AgentDir 'bridge.log'
        if ((Test-Path -LiteralPath $out) -and (Get-Item -LiteralPath $out).Length -gt 5MB) { Move-Item -LiteralPath $out -Destination "$out.old" -Force -ErrorAction SilentlyContinue }
        node $bridge $AgentDir 1>> $out 2>> $log
    }
    else { node $bridge $AgentDir 2>> $log }
    "[$(Get-Date -Format s)] мост завершился с кодом $LASTEXITCODE" | Out-File -Encoding utf8 -Append $log
}
finally {
    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
    Exit-AgentInstanceLock $instanceLock
}
