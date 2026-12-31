# Проверка решения «кого будить» исполнением, а не чтением.
#
# Тест написан вокруг инцидента 08–11.08.2026: панель разбудила разлогиненные сессии
# 32 653 раза за трое суток. Каждый случай ниже обязан краснеть по существу — если
# вернуть прежнее поведение (сброс счётчика по времени записи или пробуждение при
# разлогине), падает именно тот тест, который это описывает.
. (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'panel\agent-wake.ps1')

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

function New-Row([string]$Dir, [string]$Stall, [string]$Kind) {
    return [pscustomobject]@{ Dir = $Dir; Бот = $Dir; ApiStall = $Stall; StallKind = $Kind; ProcessId = 1234 }
}

$t0 = Get-Date '2026-08-11T00:00:00'
$later = { param([int]$Minutes) $t0.AddMinutes($Minutes) }

Write-Host 'Разлогин после нового входа — будить (вход восстановлен):' -ForegroundColor Cyan
$state = @{}
$authRow = New-Row 'bot-relogin' '2026-08-11T00:05:00.000Z' 'auth'
$plan = Resolve-AgentWakePlan -Rows @($authRow) -State $state -Now $t0 -LoginAt ([datetime]::SpecifyKind((Get-Date '2026-08-11T00:04:00'), 'Utc'))
Assert-True 'вход раньше ошибки -> не будим' ($plan.Wake.Count -eq 0)
$plan = Resolve-AgentWakePlan -Rows @($authRow) -State $state -Now $t0 -LoginAt ([datetime]::SpecifyKind((Get-Date '2026-08-11T00:30:00'), 'Utc'))
Assert-True 'вход после ошибки -> будим' ($plan.Wake.Count -eq 1)
Set-WakeAttempted -State $state -Dir 'bot-relogin' -Now $t0 | Out-Null
$plan = Resolve-AgentWakePlan -Rows @($authRow) -State $state -Now $t0.AddSeconds(30) -LoginAt ([datetime]::SpecifyKind((Get-Date '2026-08-11T00:30:00'), 'Utc'))
Assert-True 'после входа — та же пауза' (@($plan.Skipped | Where-Object Reason -eq 'cooldown').Count -eq 1)
$plan = Resolve-AgentWakePlan -Rows @(New-Row 'bot-relogin' '2026-08-11T00:40:00.000Z' 'auth') -State $state -Now $t0.AddMinutes(10) -LoginAt ([datetime]::SpecifyKind((Get-Date '2026-08-11T00:30:00'), 'Utc'))
Assert-True 'новая ошибка входа позже файла -> снова не будим' ($plan.Wake.Count -eq 0)
Assert-True 'непонятная метка ошибки -> не восстановлен' (-not (Test-LoginRenewedAfter 'unknown' (Get-Date)))

Write-Host 'Разлогин — будить нельзя:' -ForegroundColor Cyan
$state = @{}
$plan = Resolve-AgentWakePlan -Rows @(New-Row 'bot-auth' '2026-08-11T00:05:00.000Z' 'auth') -State $state -Now $t0
Assert-True 'разлогиненного не будим' ($plan.Wake.Count -eq 0) ("к пробуждению: {0}" -f $plan.Wake.Count)
Assert-True 'причина названа явно' (@($plan.Skipped | Where-Object Reason -eq 'auth').Count -eq 1)
Assert-True 'счётчик попыток не заводится' ($state.Count -eq 0) 'разлогин — не попытка, а стоп-состояние'

Write-Host 'Лимит подписки — до срока не будить, после — как обычный обрыв:' -ForegroundColor Cyan
$state = @{}
$limitRow = New-Row 'bot-limit' '2026-08-11T00:05:00.000Z' 'limit'
$limitRow | Add-Member -NotePropertyName LimitActive -NotePropertyValue $true
$plan = Resolve-AgentWakePlan -Rows @($limitRow) -State $state -Now $t0
Assert-True 'лимит до срока -> не будим' ($plan.Wake.Count -eq 0)
Assert-True 'причина — limit' (@($plan.Skipped | Where-Object Reason -eq 'limit').Count -eq 1)
Assert-True 'попытки не тратятся' ($state.Count -eq 0)
$limitRow.LimitActive = $false
$plan = Resolve-AgentWakePlan -Rows @($limitRow) -State $state -Now $t0
Assert-True 'срок прошёл -> будим, агент продолжит' ($plan.Wake.Count -eq 1)

# Ключевой сценарий инцидента: время ошибки меняется на каждой итерации.
Write-Host 'Повторная ошибка НЕ обнуляет счётчик (корень инцидента):' -ForegroundColor Cyan
$state = @{}
$stamps = @('2026-08-11T00:05:00.000Z', '2026-08-11T00:06:00.000Z', '2026-08-11T00:07:00.000Z',
            '2026-08-11T00:08:00.000Z', '2026-08-11T00:09:00.000Z', '2026-08-11T00:10:00.000Z')
$woken = 0
$minute = 0
foreach ($stamp in $stamps) {
    $now = & $later ($minute += 5)   # кулдаун 90 с заведомо выдержан
    $plan = Resolve-AgentWakePlan -Rows @(New-Row 'bot-flaky' $stamp 'transient') -State $state -Now $now
    foreach ($row in $plan.Wake) {
        Set-WakeAttempted -State $state -Dir $row.Dir -Now $now | Out-Null
        $woken++
    }
}
Assert-True 'шесть разных ошибок подряд -> ровно 3 пробуждения' ($woken -eq 3) ("разбудили раз: {0}" -f $woken)
Assert-True 'дальше молчим по исчерпанию' (@($plan.Skipped | Where-Object Reason -eq 'exhausted').Count -eq 1)

Write-Host 'Кулдаун:' -ForegroundColor Cyan
$state = @{}
$row = New-Row 'bot-cool' '2026-08-11T00:05:00.000Z' 'transient'
$plan = Resolve-AgentWakePlan -Rows @($row) -State $state -Now $t0
Set-WakeAttempted -State $state -Dir 'bot-cool' -Now $t0 | Out-Null
$plan = Resolve-AgentWakePlan -Rows @($row) -State $state -Now $t0.AddSeconds(30)
Assert-True 'через 30 секунд не будим' ($plan.Wake.Count -eq 0)
Assert-True 'причина — кулдаун' (@($plan.Skipped | Where-Object Reason -eq 'cooldown').Count -eq 1)
$plan = Resolve-AgentWakePlan -Rows @($row) -State $state -Now $t0.AddSeconds(120)
Assert-True 'через 120 секунд будим' ($plan.Wake.Count -eq 1)

Write-Host 'Оживший агент:' -ForegroundColor Cyan
$state = @{}
$stalled = New-Row 'bot-back' '2026-08-11T00:05:00.000Z' 'transient'
$plan = Resolve-AgentWakePlan -Rows @($stalled) -State $state -Now $t0
Set-WakeAttempted -State $state -Dir 'bot-back' -Now $t0 | Out-Null
Set-WakeAttempted -State $state -Dir 'bot-back' -Now $t0 | Out-Null
Set-WakeAttempted -State $state -Dir 'bot-back' -Now $t0 | Out-Null
Assert-True 'до оживления попытки исчерпаны' ($state['bot-back'].Attempts -eq 3)
$alive = [pscustomobject]@{ Dir = 'bot-back'; Бот = 'bot-back'; ApiStall = $null; StallKind = $null; ProcessId = 1234 }
$plan = Resolve-AgentWakePlan -Rows @($alive) -State $state -Now $t0.AddMinutes(10)
Assert-True 'ожил -> состояние очищено' (-not $state.ContainsKey('bot-back'))
# И следующий, уже НОВЫЙ обрыв снова получает свои три попытки.
$plan = Resolve-AgentWakePlan -Rows @(New-Row 'bot-back' '2026-08-11T01:00:00.000Z' 'transient') -State $state -Now $t0.AddMinutes(20)
Assert-True 'новый обрыв после работы -> снова будим' ($plan.Wake.Count -eq 1)

Write-Host 'Смешанный флот:' -ForegroundColor Cyan
$state = @{}
$rows = @(
    New-Row 'bot-auth'      '2026-08-11T00:05:00.000Z' 'auth'
    New-Row 'bot-transient' '2026-08-11T00:05:00.000Z' 'transient'
    [pscustomobject]@{ Dir = 'bot-idle'; Бот = 'bot-idle'; ApiStall = $null; StallKind = $null; ProcessId = 1 }
)
$plan = Resolve-AgentWakePlan -Rows $rows -State $state -Now $t0
Assert-True 'будим только того, кому это поможет' (
    $plan.Wake.Count -eq 1 -and [string]$plan.Wake[0].Dir -eq 'bot-transient')

Write-Host ''
if ($failed -gt 0) {
    Write-Host ("ПРОВАЛЕНО: {0}, пройдено: {1}" -f $failed, $passed) -ForegroundColor Red
    exit 1
}
Write-Host ("Все проверки пройдены: {0}" -f $passed) -ForegroundColor Green
exit 0
