# Проверка СВЯЗКИ панели с модулем решения — исполнением настоящего кода панели.
#
# Тесты Test-AgentWake.ps1 проверяют решение изолированно; здесь проверяется, что
# Invoke-AgentAutoWake супервизора (panel\supervisor-wake-sleep.ps1) действительно им пользуется и не будит
# разлогиненных. Целиком launch-all.ps1 подключить нельзя — он при загрузке ПОДНИМАЕТ
# агентов, поэтому нужную функцию достаём из кода супервизора разбором AST и выполняем в песочнице
# с подменённым Send-AgentWake. Это код панели, а не его копия: любая правка тела
# функции немедленно отражается здесь.
$panelDir = Join-Path (Split-Path $PSScriptRoot -Parent) 'panel'
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
. (Join-Path $panelDir 'agent-wake.ps1')
. (Join-Path $panelDir 'i18n.ps1')   # тексты уведомлений супервизора
# Тексты проверяются по-русски: язык панели закреплён, а не взят из settings.json машины.
Set-PanelLanguageOverride 'ru'

$failed = 0
$passed = 0

function Assert-True([string]$Name, [bool]$Condition, [string]$Details = '') {
    if ($Condition) {
        $script:passed++
        Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green
    }
    else {
        $script:failed++
        Write-Host ("  ПРОВАЛ {0}{1}" -f $Name, $(if ($Details) { ": $Details" } else { '' })) -ForegroundColor Red
    }
}

# Таблица движков: функции панели решают по ней (Get-RowEngine), а не по имени движка.
. (Join-Path $panelDir 'engines.ps1')

# Достаём ровно две функции панели, не исполняя остальной файл.
$ast = Get-SupervisorAst (Split-Path $PSScriptRoot -Parent)
foreach ($name in @('Invoke-AgentAutoWake', 'Test-RowAlive')) {
    $fn = $ast.Find({ param($node)
        $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
    }, $true)
    if (-not $fn) { throw "в коде супервизора не найдена функция $name — тест устарел вместе с панелью" }
    . ([scriptblock]::Create($fn.Extent.Text))
}

# Окружение, которое функция ждёт от панели.
$script:wakeState = @{}
$wakeMaxAttempts = 3
$wakeCooldownSeconds = 90
$script:sentTo = @()
function Send-AgentWake($Row) { $script:sentTo += [string]$Row.Dir }
# Время файла входа Claude — подменяется: без входа (как у разлогиненного) по умолчанию.
$script:loginAt = $null
function Get-ClaudeLoginAt { return $script:loginAt }

# ВНИМАНИЕ: имя $Pid занято самим PowerShell (read-only) — параметр так называть нельзя.
function New-Row([string]$Dir, [string]$Stall, [string]$Kind, [int]$ProcId = 4242) {
    return [pscustomobject]@{
        Провайдер = 'Claude'; Dir = $Dir; Бот = $Dir
        ApiStall = $Stall; StallKind = $Kind; ProcessId = $ProcId
    }
}

Write-Host 'Панель через модуль решения:' -ForegroundColor Cyan

# Главный сценарий инцидента: разлогиненная сессия под будильником трое суток.
$script:wakeState = @{}
$script:sentTo = @()
foreach ($i in 1..20) {
    $stamp = '2026-08-11T00:{0:d2}:00.000Z' -f $i
    Invoke-AgentAutoWake @(New-Row 'bot-auth' $stamp 'auth') | Out-Null
}
Assert-True 'разлогин: 20 тиков подряд -> ни одного пробуждения' ($script:sentTo.Count -eq 0) (
    "разбудили раз: {0}" -f $script:sentTo.Count)

# Вход восстановлен (файл входа позже ошибки): разлогиненного будим, уведомление — про вход.
$script:wakeState = @{}
$script:sentTo = @()
$script:loginAt = [datetime]::SpecifyKind((Get-Date '2026-08-11T05:00:00'), 'Utc')
$notice = Invoke-AgentAutoWake @(New-Row 'bot-relogin' '2026-08-11T04:00:00.000Z' 'auth')
Assert-True 'после нового входа разлогиненного будим' ($script:sentTo.Count -eq 1) ("разбудили раз: {0}" -f $script:sentTo.Count)
Assert-True 'уведомление говорит, что вход восстановлен' ($notice -match 'вход восстановлен') "получено: '$notice'"
$script:loginAt = $null

# Обычный обрыв: будим, но ровно три раза, даже если время ошибки каждый раз новое.
$script:wakeState = @{}
$script:sentTo = @()
foreach ($i in 1..20) {
    $stamp = '2026-08-11T01:{0:d2}:00.000Z' -f $i
    # LastAttempt сдвигаем в прошлое, чтобы кулдаун не маскировал проверку лимита.
    if ($script:wakeState['bot-flaky']) { $script:wakeState['bot-flaky'].LastAttempt = (Get-Date).AddHours(-1) }
    Invoke-AgentAutoWake @(New-Row 'bot-flaky' $stamp 'transient') | Out-Null
}
Assert-True 'обрыв: 20 тиков -> ровно 3 пробуждения' ($script:sentTo.Count -eq 3) (
    "разбудили раз: {0}" -f $script:sentTo.Count)

# Закрытое окно будить нечем: процесса нет.
$script:wakeState = @{}
$script:sentTo = @()
Invoke-AgentAutoWake @(New-Row 'bot-dead' '2026-08-11T02:00:00.000Z' 'transient' 0) | Out-Null
Assert-True 'закрытую сессию не будим' ($script:sentTo.Count -eq 0)

# Текст уведомления оператору должен называть агента и номер попытки.
$script:wakeState = @{}
$script:sentTo = @()
$notice = Invoke-AgentAutoWake @(New-Row 'bot-note' '2026-08-11T03:00:00.000Z' 'transient')
Assert-True 'уведомление называет агента и попытку' (
    $notice -match 'bot-note' -and $notice -match '1/3') "получено: '$notice'"

Write-Host ''
if ($failed -gt 0) {
    Write-Host ("ПРОВАЛЕНО: {0}, пройдено: {1}" -f $failed, $passed) -ForegroundColor Red
    exit 1
}
Write-Host ("Все проверки пройдены: {0}" -f $passed) -ForegroundColor Green
exit 0
