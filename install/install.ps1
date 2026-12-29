# Ставит программу Liver (install\install-desktop.mjs) и её ярлык «Liver» на рабочем столе.
# Панель открывается только в программе; сервер панели и супервизор агентов она поднимает
# сама. Прежний ярлык «Запустить агентов» (открывал браузер) установщик убирает.
# Консольная таблица осталась запасным входом для отладки: install\Консольная панель (отладка).cmd.
#
# -Autostart — вдобавок автозапуск при входе в Windows: задача Планировщика заданий «вход в
# систему» (install\elevation.mjs autostart on; с правами администратора, если они включены, —
# тогда Windows один раз спросит разрешение). Программа Liver открывается только значком в
# трее и поднимает сервер панели и супервизор. Задача не встала — прежний ярлык в
# автозагрузке (без прав администратора). -NoAutostart убирает и то, и другое.
param([switch]$Autostart, [switch]$NoAutostart)
#
# Ярлык (.lnk), а не .cmd: путь к репозиторию содержит кириллицу, а cmd.exe
# читает свои файлы в OEM-кодировке и на таком пути спотыкается. В ярлыке путь
# хранится в Unicode, поэтому проблема исчезает как класс.
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path $PSScriptRoot -Parent
$panel = Join-Path $repoRoot 'panel\launch-all.ps1'
$starter = Join-Path $PSScriptRoot 'start-panel.ps1'
$desktop = [Environment]::GetFolderPath('Desktop')
$shortcut = Join-Path $desktop 'Запустить агентов.lnk'
$legacyCmd = Join-Path $desktop 'Запустить агентов.cmd'
# Сообщения — на языке панели (settings.json), пока язык не выбран — по-английски.
. (Join-Path $repoRoot 'panel\i18n.ps1')

foreach ($required in @($panel, $starter)) {
    if (-not (Test-Path -LiteralPath $required)) { throw (Get-PanelText 'ps.install.missing_file' @{ path = $required }) }
}

$shell = New-Object -ComObject WScript.Shell
function New-PanelShortcut([string]$Path, [string]$ExtraArguments) {
    $link = $shell.CreateShortcut($Path)
    # powershell со скрытым окном, а не .cmd: окно cmd мелькало бы и висело в
    # панели задач, а пульт теперь — страница в браузере.
    $link.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $link.Arguments = ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"{1}' -f $starter, $ExtraArguments)
    $link.WindowStyle = 7   # свёрнуто: окно не успевает показаться до -WindowStyle Hidden
    $link.WorkingDirectory = $repoRoot
    $link.Description = Get-PanelText 'ps.install.autostart_description'
    $link.IconLocation = "$env:SystemRoot\System32\shell32.dll,25"
    $link.Save()
}

# Программа Liver и её ярлык. Не поставилась — останавливаемся: без неё панель не открыть.
& node (Join-Path $PSScriptRoot 'install-desktop.mjs')
if ($LASTEXITCODE -ne 0) { throw (Get-PanelText 'ps.install.app_failed') }

# Прежний ярлык «Запустить агентов» открывал браузер. Убираем только свой — тот, что
# запускает start-panel.ps1 этого установщика.
if (Test-Path -LiteralPath $shortcut) {
    $old = $shell.CreateShortcut($shortcut)
    if ($old.Arguments -match [regex]::Escape('start-panel.ps1')) {
        Remove-Item -LiteralPath $shortcut -Force
        Write-Host (Get-PanelText 'ps.install.old_shortcut_removed' @{ path = $shortcut }) -ForegroundColor Yellow
    }
}

$startupLink = Join-Path ([Environment]::GetFolderPath('Startup')) 'Агенты (фон).lnk'
$elevationCli = Join-Path $PSScriptRoot 'elevation.mjs'
if ($Autostart) {
    & node $elevationCli autostart on
    if ($LASTEXITCODE -eq 0) {
        if (Test-Path -LiteralPath $startupLink) { Remove-Item -LiteralPath $startupLink -Force }
    }
    else {
        New-PanelShortcut $startupLink ' -NoBrowser'
        Write-Host (Get-PanelText 'ps.install.autostart_on' @{ path = $startupLink }) -ForegroundColor Green
    }
}
elseif ($NoAutostart) {
    & node $elevationCli autostart off
    if (Test-Path -LiteralPath $startupLink) {
        Remove-Item -LiteralPath $startupLink -Force
        Write-Host (Get-PanelText 'ps.install.autostart_off' @{ path = $startupLink }) -ForegroundColor Yellow
    }
}

# Старая запускалка указывала внутрь %USERPROFILE%\.claude\channels, откуда код
# уехал в репозиторий. Оставить её — значит оставить на рабочем столе кнопку,
# которая молча ничего не делает.
if (Test-Path -LiteralPath $legacyCmd) {
    $body = Get-Content -LiteralPath $legacyCmd -Raw
    if ($body -match [regex]::Escape('.claude\channels\launch-all.ps1')) {
        Remove-Item -LiteralPath $legacyCmd -Force
        Write-Host (Get-PanelText 'ps.install.legacy_removed' @{ path = $legacyCmd }) -ForegroundColor Yellow
    }
    else {
        Write-Host (Get-PanelText 'ps.install.legacy_kept' @{ path = $legacyCmd }) -ForegroundColor DarkGray
    }
}

# Библиотеки консолей агентов внутри Liver (console-host\runtime.mjs). Без них агенты
# открываются вкладками Windows Terminal, поэтому сбой — предупреждение, а не отказ.
& node (Join-Path $repoRoot 'console-host\runtime.mjs') install | Out-Null
if ($LASTEXITCODE -eq 0) { Write-Host (Get-PanelText 'ps.install.consoles_ok') -ForegroundColor Green }
else { Write-Host (Get-PanelText 'ps.install.consoles_failed') -ForegroundColor Yellow }

# Каталоги состояния не создаём и не заполняем: токены заводит оператор (в
# веб-панели или руками). Здесь — только проверка по реестру агентов.
. (Join-Path $repoRoot 'panel\agent-config.ps1')
$config = Read-AgentConsoleConfig
if (-not $config) {
    Write-Host (Get-PanelText 'ps.install.no_registry' @{ path = (Get-AgentConsoleConfigPath) }) -ForegroundColor Yellow
    Write-Host (Get-PanelText 'ps.install.migrate_hint') -ForegroundColor DarkGray
    return
}
$missing = @()
$missingCodex = @()
# Где токен — по таблице движков (console-core\engines.json, tokenStore): .env у Claude, token.dpapi
# у Codex (без него лаунчер спросит его один раз в окне агента). Агент, чей каталог не определить
# (негодный проект в реестре), назван с причиной; проверка остальных идёт дальше.
foreach ($agent in @($config.Agents | Where-Object { (Test-EngineKnown $_.Engine) -and $_.Enabled })) {
    $store = [string](Get-EngineInfo $agent.Engine).tokenStore
    if ($store -notin @('env-file', 'codex-token')) { continue }
    $found = Get-AgentStateDirOrProblem ([string](Get-EngineInfo $agent.Engine).id) $agent.Id $agent.Project
    if ($found.Problem) { Write-Host $found.Problem -ForegroundColor Yellow; continue }
    if ($store -eq 'env-file' -and -not (Test-Path -LiteralPath (Join-Path $found.StateDir '.env'))) { $missing += $agent.Id }
    if ($store -eq 'codex-token' -and -not (Test-Path -LiteralPath (Join-Path $found.StateDir 'token.dpapi'))) { $missingCodex += $agent.Id }
}
if ($missingCodex.Count -gt 0) {
    Write-Host (Get-PanelText 'ps.install.codex_no_token' @{ ids = ($missingCodex -join ', ') }) -ForegroundColor Yellow
}
if ($missing.Count -gt 0) {
    Write-Host (Get-PanelText 'ps.install.claude_no_token' @{ ids = ($missing -join ', ') }) -ForegroundColor Yellow
    Write-Host (Get-PanelText 'ps.install.token_hint' @{ dir = (Get-ClaudeChannelsRoot) }) -ForegroundColor DarkGray
}
else {
    Write-Host (Get-PanelText 'ps.install.tokens_ok') -ForegroundColor Green
}
