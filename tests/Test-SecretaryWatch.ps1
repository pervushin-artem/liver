# Сторож секретарей — исполнением, а не чтением.
#
# Окно Windows Terminal закрывается вместе со службой секретаря, поэтому супервизор поднимает
# секретарей не только при своём старте. Здесь каждое правило сторожа проверяется отдельно, и
# каждое краснеет по существу: упавший поднимается, остановленный оператором — нет, неодобренный —
# нет, выдержка растёт 1-5-15 минут, после трёх подъёмов за час сторож говорит «падает» и дальше пробует редко.
#
# Вторая половина — связка с настоящим кодом панели: Invoke-SecretaryWatch и действия
# «Остановить»/«Запустить» — настоящие (tests\helpers\SupervisorSource.ps1), с подменённым запуском.
. (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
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

function New-Row([string]$Dir, [int]$ProcId = 0, [string]$State = 'crashed', [bool]$Stopped = $false) {
    return [pscustomobject]@{ Kind = 'secretary'; Dir = $Dir; Бот = (Split-Path $Dir -Leaf); ProcessId = $ProcId; StateCode = $State; OperatorStopped = $Stopped; Disabled = $false }
}

$t0 = Get-Date '2026-11-01T03:23:16'
function At([double]$Minutes) { return $t0.AddMinutes($Minutes) }
function Plan($Row, $State, [double]$Minutes) { return (Resolve-RaisePlan -Rows @($Row) -State $State -Now (At $Minutes)) }

Write-Host 'Упавший секретарь поднимается:' -ForegroundColor Cyan
$state = @{}
$plan = Plan (New-Row 'sec') $state 0
Assert-True 'в момент обнаружения — ещё не поднимаем (выдержка 1 мин)' ($plan.Revive.Count -eq 0)
Assert-True 'причина — выдержка, первая попытка' (@($plan.Skipped | Where-Object { $_.Reason -eq 'backoff' -and $_.Attempt -eq 1 }).Count -eq 1)
$plan = Plan (New-Row 'sec') $state 1
Assert-True 'через минуту — поднимаем' ($plan.Revive.Count -eq 1)
Assert-True 'попытка засчитана' ((Set-RaiseAttempted -State $state -Dir 'sec' -Now (At 1)) -eq 1)
$plan = Plan (New-Row 'sec' 4242 'online') $state 2
Assert-True 'ожил — сторож сообщает «поднят»' ($plan.Recovered.Count -eq 1 -and $plan.Recovered[0].DownSince -eq (At 0))
$plan = Plan (New-Row 'sec' 4242 'online') $state 3
Assert-True '«поднят» сообщается один раз' ($plan.Recovered.Count -eq 0)
$plan = Plan (New-Row 'sec' 0 'starting') $state 3
Assert-True 'вкладка уже открыта («запускается») — второй не поднимаем' ($plan.Revive.Count -eq 0 -and $plan.Skipped[0].Reason -eq 'starting')

Write-Host 'Секретарь без токена не поднимается:' -ForegroundColor Cyan
$state = @{}
foreach ($minute in 0, 1, 5, 30, 120) {
    $plan = Plan (New-Row 'sec' 0 'need-token') $state $minute
    if ($plan.Revive.Count) { break }
}
Assert-True 'за два часа ни одного подъёма, причина названа' ($plan.Revive.Count -eq 0 -and $plan.Skipped[0].Reason -eq 'token')
$null = Plan (New-Row 'sec') $state 121
Assert-True 'токен появился — поднимается через обычную минуту, а не «ПАДАЕТ»' ((Plan (New-Row 'sec') $state 122).Revive.Count -eq 1)

Write-Host 'Секретарь в резерве (отметка оператора) не поднимается:' -ForegroundColor Cyan
$state = @{}
foreach ($minute in 0, 1, 5, 30, 120) {
    $plan = Plan (New-Row 'sec' 0 'reserve' $true) $state $minute
    if ($plan.Revive.Count) { break }
}
Assert-True 'за два часа ни одного подъёма' ($plan.Revive.Count -eq 0)
Assert-True 'причина названа' ($plan.Skipped[0].Reason -eq 'operator-stop')
Assert-True 'и сторож его не помнит' ($state.Count -eq 0)

Write-Host 'Отметка оператора живёт на диске:' -ForegroundColor Cyan
$dir = Join-Path ([IO.Path]::GetTempPath()) ("sec-watch-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $dir | Out-Null
try {
    Assert-True 'без отметки — не остановлен' (-not (Test-AgentOperatorStop $dir))
    Set-AgentOperatorStop $dir $t0
    Assert-True '«Остановить» — отметка есть' (Test-AgentOperatorStop $dir)
    $body = [IO.File]::ReadAllBytes((Get-AgentStopMarkPath $dir))
    Assert-True 'отметка без BOM и читается JSON' ($body[0] -eq [byte][char]'{' -and ((Get-Content -LiteralPath (Get-AgentStopMarkPath $dir) -Raw | ConvertFrom-Json).by -eq 'operator'))
    Clear-AgentOperatorStop $dir
    Assert-True '«Запустить» — отметки нет' (-not (Test-AgentOperatorStop $dir))
    Clear-AgentOperatorStop $dir
    Assert-True 'снять отсутствующую — не ошибка' (-not (Test-AgentOperatorStop $dir))

    # Последнее сообщение — по переписке, а не по запуску службы (bridge.pid).
    Assert-True 'переписки нет — времени нет' ($null -eq (Get-SecretaryLastActivity $dir))
    [IO.File]::WriteAllText((Join-Path $dir 'bridge.pid'), '1')
    Assert-True 'bridge.pid — не сообщение' ($null -eq (Get-SecretaryLastActivity $dir))
    New-Item -ItemType Directory -Path (Join-Path $dir 'conversations') | Out-Null
    $chat = Join-Path $dir 'conversations\42.json'
    [IO.File]::WriteAllText($chat, '{}')
    [IO.File]::SetLastWriteTime($chat, $t0)
    $dialogue = Join-Path $dir 'operator-dialogue.json'
    [IO.File]::WriteAllText($dialogue, '{}')
    [IO.File]::SetLastWriteTime($dialogue, $t0.AddHours(-5))
    Assert-True 'самая свежая запись переписки' ((Get-SecretaryLastActivity $dir) -eq $t0) ("{0}" -f (Get-SecretaryLastActivity $dir))
    [IO.File]::SetLastWriteTime($dialogue, $t0.AddHours(2))
    Assert-True 'разговор с оператором — тоже сообщение' ((Get-SecretaryLastActivity $dir) -eq $t0.AddHours(2))
}
finally { if (-not (Remove-TestTempDir $dir)) { $script:failed++ } }

Write-Host 'Неодобренный доступ — не поднимаем:' -ForegroundColor Cyan
$state = @{}
foreach ($minute in 0, 1, 5, 20) { $plan = Plan (New-Row 'sec' 0 'access-blocked') $state $minute }
Assert-True 'ни одного подъёма' ($plan.Revive.Count -eq 0)
Assert-True 'причина — доступ' ($plan.Skipped[0].Reason -eq 'access')
Assert-True 'попытки не тратятся' (-not $state['sec'] -or @($state['sec'].Restarts).Count -eq 0)

Write-Host 'Выключенный — не поднимаем:' -ForegroundColor Cyan
$state = @{}
$row = New-Row 'sec'; $row.Disabled = $true
$plan = Plan $row $state 30
Assert-True 'выключенный не поднимается' ($plan.Revive.Count -eq 0 -and $plan.Skipped[0].Reason -eq 'disabled')

Write-Host 'Выдержка 1-5-15, после трёх подъёмов за час — «ПАДАЕТ» и редкие попытки:' -ForegroundColor Cyan
# Служба падает сразу после каждого подъёма. Минута за минутой — когда сторож поднимает?
$state = @{}
$revivedAt = @()
$gaveUpAt = @()
$alive = $false
for ($minute = 0; $minute -le 59; $minute++) {
    # Поднятая служба живёт одну минуту и падает снова.
    $row = $(if ($alive) { New-Row 'sec' 4242 'online' } else { New-Row 'sec' })
    $alive = $false
    $plan = Plan $row $state $minute
    foreach ($r in $plan.Revive) { Set-RaiseAttempted -State $state -Dir 'sec' -Now (At $minute) | Out-Null; $revivedAt += $minute; $alive = $true }
    if ($plan.GaveUp.Count) { $gaveUpAt += $minute }
}
# Служба живёт минуту, смерть замечается на следующей: 0 → 1; 3 → 8; 10 → 25.
Assert-True 'подъёмы на 1-й, 8-й и 25-й минуте (1, 5, 15 после каждой смерти)' (($revivedAt -join ',') -eq '1,8,25') ("подъёмы: {0}" -f ($revivedAt -join ','))
Assert-True 'сдался ровно один раз — на следующей смерти' (($gaveUpAt -join ',') -eq '27') ("сдался: {0}" -f ($gaveUpAt -join ','))
Assert-True 'сдавшийся виден как «ПАДАЕТ»' (Test-RaiseGaveUp $state 'sec')
$plan = Plan (New-Row 'sec') $state 59
Assert-True 'до конца часа больше не поднимаем' ($plan.Revive.Count -eq 0 -and $plan.Skipped[0].Reason -eq 'exhausted')
# Дальше служба не поднимается вовсе: смерть замечена на 27-й минуте, а после попытки — через минуту.
$rareAt = @(); $gaveUpAgain = 0
for ($minute = 60; $minute -le 1700; $minute++) {
    $plan = Plan (New-Row 'sec') $state $minute
    $gaveUpAgain += $plan.GaveUp.Count
    foreach ($r in $plan.Revive) { Set-RaiseAttempted -State $state -Dir 'sec' -Now (At $minute) | Out-Null; $rareAt += $minute }
}
Assert-True 'редкие попытки — через 1, 2, 4, 6 и 6 часов, как у службы Linux и macOS' (($rareAt -join ',') -eq '87,208,449,810,1171,1532') ("попытки: {0}" -f ($rareAt -join ','))
Assert-True 'всё это время «ПАДАЕТ», второй раз не сказано' ($gaveUpAgain -eq 0 -and (Test-RaiseGaveUp $state 'sec'))
Assert-True 'новое сообщение — через 15 минут после падения, не раньше' (-not (Test-RaiseForMessage $state['sec'] (At (1533 + 14))) -and (Test-RaiseForMessage $state['sec'] (At (1533 + 15))))
$plan = Plan (New-Row 'sec' 4242 'online') $state 1701
Assert-True 'ожил — ещё не починился' ($plan.Recovered.Count -eq 0 -and (Test-RaiseGaveUp $state 'sec'))
Plan (New-Row 'sec') $state 1710 | Out-Null
Plan (New-Row 'sec' 4242 'online') $state 1711 | Out-Null
$plan = Plan (New-Row 'sec' 4242 'online') $state 1725
Assert-True 'упал раньше срока — отсчёт работы заново' ($plan.Recovered.Count -eq 0 -and (Test-RaiseGaveUp $state 'sec'))
$plan = Plan (New-Row 'sec' 4242 'online') $state 1726
Assert-True 'проработал 15 минут — счёт с начала, сказано, когда упал и когда поднят' (-not (Test-RaiseGaveUp $state 'sec') -and $plan.Recovered.Count -eq 1 -and $plan.Recovered[0].DownSince -eq (At 27) -and $plan.Recovered[0].UpAt -eq (At 1711))

Write-Host 'Подъём, после которого служба не ожила, — тоже падение:' -ForegroundColor Cyan
$state = @{}
$plan = Plan (New-Row 'sec') $state 0
$plan = Plan (New-Row 'sec') $state 1
Set-RaiseAttempted -State $state -Dir 'sec' -Now (At 1) | Out-Null
$plan = Plan (New-Row 'sec' 0 'starting') $state 2
$plan = Plan (New-Row 'sec') $state 3.5   # вкладка закрылась, служба так и не встала
Assert-True 'вторая попытка не сразу, а через 5 мин' ($plan.Revive.Count -eq 0 -and $plan.Skipped[0].Reason -eq 'backoff' -and $plan.Skipped[0].Attempt -eq 2)
$plan = Plan (New-Row 'sec') $state 8.5
Assert-True 'через 5 мин — вторая' ($plan.Revive.Count -eq 1)

Write-Host 'Числа сторожа — из console-core\supervisor-policy.json (restart), как у службы Linux и macOS:' -ForegroundColor Cyan
$savedPolicy = Get-SupervisorPolicy
$script:supervisorPolicy = ($savedPolicy | ConvertTo-Json -Depth 5 | ConvertFrom-Json)
$script:supervisorPolicy.restart.backoffMinutes = @(2)
$script:supervisorPolicy.restart.maxRestarts = 1
try {
    $state = @{}
    Plan (New-Row 'sec') $state 0 | Out-Null
    Assert-True 'выдержка из таблицы: через 1 мин ещё рано' ((Plan (New-Row 'sec') $state 1).Revive.Count -eq 0)
    Assert-True 'через 2 мин — подъём' ((Plan (New-Row 'sec') $state 2).Revive.Count -eq 1)
    Set-RaiseAttempted -State $state -Dir 'sec' -Now (At 2) | Out-Null
    Plan (New-Row 'sec' 4242 'online') $state 3 | Out-Null
    Assert-True 'предел из таблицы: после одного подъёма за окно — сдаётся' ((Plan (New-Row 'sec') $state 4).GaveUp.Count -eq 1)
}
finally { $script:supervisorPolicy = $savedPolicy }
$real = (Get-SupervisorPolicy).restart
Assert-True 'настоящая таблица: 1-5-15, три подъёма за 60 минут, дальше 1-2-4-6 часов, сброс — 15 минут работы' (((@($real.backoffMinutes) -join '-') -eq '1-5-15') -and [int]$real.maxRestarts -eq 3 -and [int]$real.windowMinutes -eq 60 -and ((@($real.retryHours) -join '-') -eq '1-2-4-6') -and [int]$real.steadyMinutes -eq 15)

Write-Host 'Редкие падения не копятся:' -ForegroundColor Cyan
$state = @{}
$count = 0
foreach ($hour in 0..5) {
    $base = $hour * 90
    Plan (New-Row 'sec') $state $base | Out-Null
    $plan = Plan (New-Row 'sec') $state ($base + 1)
    if ($plan.Revive.Count) { Set-RaiseAttempted -State $state -Dir 'sec' -Now (At ($base + 1)) | Out-Null; $count++ }
    Plan (New-Row 'sec' 4242 'online') $state ($base + 2) | Out-Null
}
Assert-True 'шесть падений раз в полтора часа — шесть подъёмов' ($count -eq 6) ("подъёмов: {0}" -f $count)

# --- Связка с настоящим кодом панели --------------------------------------------
Write-Host 'Панель: Invoke-SecretaryWatch и действия пульта:' -ForegroundColor Cyan
$script:supervisorProblems = @{}
. (Get-RealFunction 'Write-SupervisorLog')   # журнал — настоящий файл в $runtime
$runtime = Join-Path ([IO.Path]::GetTempPath()) ("sec-watch-rt-" + [guid]::NewGuid())
$secDir = Join-Path $runtime 'sec-main'
New-Item -ItemType Directory -Path $secDir -Force | Out-Null
function Get-PanelRuntimeDir { return $runtime }
$script:started = @()
$script:stopped = @()
$script:liveCopy = $false
$script:lockHeld = $false
$script:startFails = $false
$script:lockedStart = $false
function Start-AgentFromRow($Row, [switch]$Unattended) { if ($script:lockedStart) { throw (New-AgentLockedError 'замок занят') }; if ($script:startFails) { throw 'вкладка не открылась' }; $script:started += [string]$Row.Dir }
function Stop-AgentFromRow($Row, [switch]$Drain, [switch]$NoWait, [switch]$Kill) { $script:stopped += [string]$Row.Dir }
function Test-AgentProcessGone($Handle) { return $true }
function Get-SecretaryProcess([string]$AgentDir) { if ($script:liveCopy) { return [pscustomobject]@{ ProcessId = 999 } } }
function Test-AgentInstanceLockHeld([string]$StateDir) { return $script:lockHeld }
$script:lockStuck = $false
function Get-AgentLockState([string]$Dir) { return [pscustomobject]@{ Held = $script:lockHeld; Manual = $false; Stuck = $script:lockStuck; HolderId = 0 } }
$script:panelActions = [pscustomobject]@{ Actions = @(
    [pscustomobject]@{ id = 'start'; scope = 'agent' }, [pscustomobject]@{ id = 'stop'; scope = 'agent' }, [pscustomobject]@{ id = 'reserve'; scope = 'agent' },
    [pscustomobject]@{ id = 'stop-all'; scope = 'fleet' }) }
$script:sleepEnabled = $false
$script:pauseLifted = @()
function Stop-PauseResumeOf([object[]]$Rows, [switch]$Collective) { return $script:pauseLifted }   # подъём после паузы (agent-pause.ps1)
$script:secretaryWatch = @{}
$script:launchRequestedAt = @{}
$launchGraceSeconds = 120

function New-PanelRow([int]$ProcId = 0, [string]$State = 'crashed') {
    $row = New-Row $secDir $ProcId $State (Test-AgentOperatorStop $secDir)
    $row | Add-Member -NotePropertyName Провайдер -NotePropertyValue 'Секретарь'
    $row | Add-Member -NotePropertyName Key -NotePropertyValue 'secretary:sec-main'
    return $row
}
function Invoke-WatchAt([object]$Row, [double]$Minutes) {
    # Сторож берёт время из Get-Date: подменяем его на время сценария.
    $script:fakeNow = At $Minutes
    return (Invoke-SecretaryWatch @($Row))
}
function Get-Date { param([Parameter(ValueFromRemainingArguments = $true)]$Rest) if ($script:fakeNow -and -not $Rest) { return $script:fakeNow }; Microsoft.PowerShell.Utility\Get-Date @Rest }

try {
    # Упал — поднят.
    $script:fakeNow = $null
    Invoke-WatchAt (New-PanelRow) 0 | Out-Null
    $notice = Invoke-WatchAt (New-PanelRow) 1
    Assert-True 'упавший поднят настоящим путём «Запустить»' (($script:started -join ',') -eq $secDir)
    Assert-True 'в уведомлении — попытка 1/3' ($notice -like '*поднимаю (попытка 1/3)*') $notice
    $notice = Invoke-WatchAt (New-PanelRow 4242 'online') 2
    Assert-True 'ожил — «упал в 03:23 и поднят в 03:25»' ($notice -like '*упал в 03:23 и поднят в 03:25*') $notice
    $log = Read-SharedText (Join-Path $runtime 'supervisor.log')
    Assert-True 'оба события — в журнале супервизора' ($log -like '*поднимаю (попытка 1/3)*' -and $log -like '*поднят в 03:25*') $log

    # Живая копия или держатель замка — второй экземпляр не поднимаем.
    $script:started = @(); $script:secretaryWatch = @{}
    $script:liveCopy = $true
    Invoke-WatchAt (New-PanelRow) 10 | Out-Null
    Invoke-WatchAt (New-PanelRow) 12 | Out-Null
    $script:liveCopy = $false; $script:lockHeld = $true
    Invoke-WatchAt (New-PanelRow) 14 | Out-Null
    Assert-True 'при живой копии или замке не поднимает' ($script:started.Count -eq 0)
    Assert-True 'и попытки на это не тратит' (@($script:secretaryWatch[$secDir].Restarts).Count -eq 0)
    $script:lockStuck = $true
    Invoke-WatchAt (New-PanelRow) 14 | Out-Null
    Assert-True 'уборка прежнего лаунчера зависла — поднимает: снимет её сам запуск' ($script:started.Count -eq 1)
    $script:lockHeld = $false; $script:lockStuck = $false; $script:secretaryWatch = @{}
    Invoke-WatchAt (New-PanelRow) 14 | Out-Null
    $manual = New-PanelRow 0 'manual'
    Invoke-WatchAt $manual 40 | Out-Null
    Assert-True 'запущенный вручную — жив: сторож его не считает упавшим' ($script:started.Count -eq 1 -and -not $script:secretaryWatch[$secDir].DownSince)
    $script:secretaryWatch = @{}
    Invoke-WatchAt (New-PanelRow) 14 | Out-Null

    # Отказ запуска — попытка засчитана, отказ назван.
    $script:startFails = $true
    $notice = Invoke-WatchAt (New-PanelRow) 15
    Assert-True 'отказ запуска назван и засчитан' ($notice -like '*поднять не удалось (попытка 1/3): вкладка не открылась*') $notice
    $script:startFails = $false

    # Сдавшийся: «падает» — один раз, редкая попытка — только в журнал, даже когда запуск отказал.
    $entry = New-RaiseEntry (At 30)
    $entry.Restarts = @((At 1), (At 8), (At 29)); $entry.GaveUpAt = At 30
    $script:secretaryWatch = @{ $secDir = $entry }; $script:started = @(); $script:startFails = $true
    $notice = Invoke-WatchAt (New-PanelRow 0 'crash-loop') 90
    Assert-True 'редкая попытка отказала — не уведомление, а строка журнала с причиной' (-not $notice -and $entry.Retries -eq 1 -and (Read-SharedText (Join-Path $runtime 'supervisor.log')) -match 'редкая попытка подъёма не удалась: вкладка не открылась') $notice
    $script:startFails = $false
    Invoke-WatchAt (New-PanelRow 0 'crash-loop') 91 | Out-Null
    $notice = Invoke-WatchAt (New-PanelRow 0 'crash-loop') 211
    Assert-True 'следующая — через два часа, тоже молча' (-not $notice -and $script:started.Count -eq 1) $notice
    Invoke-WatchAt (New-PanelRow 4242 'online') 212 | Out-Null
    $notice = Invoke-WatchAt (New-PanelRow 4242 'online') 227
    Assert-True 'проработал положенное — сказано, что поднят' ($notice -eq (Get-PanelText 'ps.notice.secretary.recovered' @{ bot = 'sec-main'; down = (At 30).ToString('HH:mm'); up = (At 212).ToString('HH:mm') })) $notice

    # «Остановить» оператора: отметка на диске, сторож молчит.
    $script:secretaryWatch = @{}; $script:started = @()
    $result = Invoke-PanelAction 'stop' (New-PanelRow 4242 'online') '' @()
    Assert-True '«Остановить» пишет отметку и гасит службу' ($result.Ok -and (Test-AgentOperatorStop $secDir) -and ($script:stopped -contains $secDir))
    foreach ($minute in 20, 21, 30, 60) { Invoke-WatchAt (New-PanelRow 0 'reserve') $minute | Out-Null }
    Assert-True 'остановленного (в резерве) сторож не поднимает' ($script:started.Count -eq 0)
    $result = Invoke-PanelAction 'start' (New-PanelRow 0 'reserve') '' @()
    Assert-True '«Запустить» снимает отметку' ($result.Ok -and -not (Test-AgentOperatorStop $secDir) -and $script:started.Count -eq 1)
    $result = Invoke-PanelAction 'stop-all' $null '' @((New-PanelRow 4242 'online'))
    Assert-True '«Остановить всех» — тоже решение оператора' ($result.Ok -and (Test-AgentOperatorStop $secDir))
    Clear-AgentOperatorStop $secDir

    # «В резерв»: живого гасит, упавшего только отмечает; сторож и старт его не поднимают.
    $script:secretaryWatch = @{}; $script:started = @(); $script:stopped = @()
    $result = Invoke-PanelAction 'reserve' (New-PanelRow 4242 'online') '' @()
    Assert-True '«В резерв» живого: отметка и остановка' ($result.Ok -and (Test-AgentOperatorStop $secDir) -and ($script:stopped -contains $secDir))
    Assert-True '«В резерв» отвечает словами резерва' ($result.Message -eq (Get-PanelText 'ps.action.reserve_done' @{ name = ((Get-PanelText 'ps.provider.secretary') + '/sec-main') })) $result.Message
    foreach ($minute in 70, 71, 80, 120) { Invoke-WatchAt (New-PanelRow 0 'reserve') $minute | Out-Null }
    Assert-True 'секретаря в резерве сторож не поднимает' ($script:started.Count -eq 0)
    $result = Invoke-PanelAction 'reserve' (New-PanelRow 0 'reserve') '' @()
    Assert-True 'второй «В резерв» — «уже в резерве», без остановки' (-not $result.Ok -and $result.Message -eq (Get-PanelText 'ps.action.reserve_already' @{ name = ((Get-PanelText 'ps.provider.secretary') + '/sec-main') }) -and $script:stopped.Count -eq 1) $result.Message
    $script:pauseLifted = @('sec-main')
    $result = Invoke-PanelAction 'reserve' (New-PanelRow 0 'reserve') '' @()
    Assert-True 'ждал подъёма после паузы: отметка паузы — ещё не резерв, «В резерв» исполнен' ($result.Ok -and (Test-AgentOperatorStop $secDir)) $result.Message
    $result = Invoke-PanelAction 'stop' (New-PanelRow 0 'reserve') '' @()
    Assert-True '«Остановить» ждущего — подъём отменён, а не «не запущен»' ($result.Ok -and $result.Message -like '*отменён*') $result.Message
    $script:pauseLifted = @()
    $result = Invoke-PanelAction 'start' (New-PanelRow 0 'reserve') '' @()
    Assert-True '«Вернуть из резерва» — запуск снимает отметку' ($result.Ok -and -not (Test-AgentOperatorStop $secDir) -and $script:started.Count -eq 1)
    $script:stopped = @()
    $script:secretaryWatch = @{ $secDir = [pscustomobject]@{ DownSince = (At 0); Restarts = @((At 1)); AwaitingUp = $false; GaveUpAt = $null } }
    $result = Invoke-PanelAction 'reserve' (New-PanelRow 0 'crashed') '' @()
    Assert-True '«В резерв» упавшего: отметка без остановки, счёт сторожа сброшен' ($result.Ok -and (Test-AgentOperatorStop $secDir) -and $script:stopped.Count -eq 0 -and -not $script:secretaryWatch.ContainsKey($secDir))
    Clear-AgentOperatorStop $secDir

    # Сдавшийся сторож и «Запустить» после починки: счёт обнуляется.
    $script:secretaryWatch = @{ $secDir = [pscustomobject]@{ DownSince = (At 0); Restarts = @((At 1), (At 2), (At 3)); AwaitingUp = $false; GaveUpAt = (At 4) } }
    $result = Invoke-PanelAction 'start' (New-PanelRow 0 'crash-loop') '' @()
    Assert-True '«Запустить» на «ПАДАЕТ» обнуляет счёт сторожа' ($result.Ok -and -not $script:secretaryWatch.ContainsKey($secDir))

    # Claude и Codex: «Остановить» держит и их — принятая раньше работа не поднимет (что решает ядро — test-service-sleep.mjs).
    $script:launchRequestedAt = @{}
    $claude = [pscustomobject]@{ Kind = 'claude'; Key = 'claude:x'; Провайдер = 'Claude'; Бот = 'x'; Dir = (Join-Path $runtime 'x'); ProcessId = 7; StateCode = 'idle' }
    $raises = { @{ $claude.Dir = [pscustomobject]@{ DownSince = (At 0); Restarts = @((At 1)); AwaitingUp = $false; GaveUpAt = (At 2) } } }
    $script:pendingWake = @{ NextAt = At 0; Tried = (& $raises) }
    $result = Invoke-PanelAction 'stop' $claude '' @()
    Assert-True '«Остановить» работающего: отметка на диске, счёт подъёмов — заново' ($result.Ok -and (Test-AgentOperatorStop $claude.Dir) -and $script:pendingWake.Tried.Count -eq 0)
    $result = Invoke-PanelAction 'start' ([pscustomobject]@{ Kind = 'claude'; Key = 'claude:x'; Провайдер = 'Claude'; Бот = 'x'; Dir = $claude.Dir; ProcessId = 0; StateCode = 'sleeping' }) '' @()
    Assert-True '«Запустить» снимает' ($result.Ok -and -not (Test-AgentOperatorStop $claude.Dir)) $result.Message
    $claude.ProcessId = 0; $claude.StateCode = 'sleeping'
    $result = Invoke-PanelAction 'stop' $claude '' @()
    Assert-True 'спящего: гасить нечего, но удержан' (-not $result.Ok -and (Test-AgentOperatorStop $claude.Dir))
    Clear-AgentOperatorStop $claude.Dir
    $claude.StateCode = 'crash-loop'; $script:pendingWake.Tried = (& $raises)
    $result = Invoke-PanelAction 'stop' $claude '' @()
    Assert-True 'упавшего: остановлен — поднимать перестали' ($result.Ok -and (Test-AgentOperatorStop $claude.Dir) -and $script:pendingWake.Tried.Count -eq 0)
    Clear-AgentOperatorStop $claude.Dir
    $null = Invoke-PanelAction 'stop-all' $null '' @($claude)
    Assert-True '«Остановить всех» удерживает и лежащего' (Test-AgentOperatorStop $claude.Dir)
    Clear-AgentOperatorStop $claude.Dir
    $claude.ProcessId = 7; $claude.StateCode = 'idle'; $script:stopped = @()
    $null = Stop-AllAgents @($claude, (New-PanelRow 4242 'online')) -Collective
    Assert-True '«Всё» гасит, но агента не отмечает: следующий старт поднимет его по своим правилам; секретарь — в резерве' ($script:stopped.Count -eq 2 -and -not (Test-AgentOperatorStop $claude.Dir) -and (Test-AgentOperatorStop $secDir)) ($script:stopped -join ',')
    Clear-AgentOperatorStop $secDir
    $claude.ProcessId = 0; $claude.StateCode = 'starting'
    # Ещё поднимается: гасить нечего, но решение принято, и вставшего остановит Stop-LateStarts.
    foreach ($case in @(@('stop', $claude), @('stop-all', $claude), @('stop', (New-PanelRow 0 'starting')), @('reserve', (New-PanelRow 0 'starting')))) {
        $action, $target = $case
        $script:lateStops = @{}
        $script:launchRequestedAt[[string]$target.Dir] = Get-Date
        $result = Invoke-PanelAction $action $(if ($action -ne 'stop-all') { $target }) '' @($target)
        Assert-True ('«{0}» поднимающегося ({1}): удержан и будет остановлен' -f $action, $target.Kind) ($result.Ok -and (Test-AgentOperatorStop $target.Dir) -and $script:lateStops.ContainsKey([string]$target.Key) -and $result.Message -ne (Get-PanelText 'ps.action.stop_all_none')) $result.Message
        Clear-AgentOperatorStop $target.Dir
    }
    # «Запустить» сразу после этого: лаунчер успел встать или ещё держит замок — остановка отменена.
    foreach ($case in 'встал', 'держит замок') {
        $script:lateStops = @{}
        Set-AgentOperatorStop $claude.Dir
        Add-LateStop $claude
        $claude.ProcessId = $(if ($case -eq 'встал') { 7 } else { 0 })
        $script:lockedStart = ($case -ne 'встал')
        try { $result = Invoke-PanelAction 'start' $claude '' @() } catch { $result = [pscustomobject]@{ Ok = $false; Message = $_.Exception.Message } }
        $script:lockedStart = $false
        Assert-True "«Запустить» после «Остановить» ($case): второй копии нет, отметка и поздняя остановка сняты" (-not $result.Ok -and -not (Test-AgentOperatorStop $claude.Dir) -and $script:lateStops.Count -eq 0) $result.Message
    }
    Set-AgentOperatorStop $claude.Dir; $script:lateStops = @{}; Add-LateStop $claude
    $claude.ProcessId = 7
    $null = Invoke-PanelAction 'start' $claude '' @() -Unattended
    Assert-True 'таймер решения человека не отменяет' ((Test-AgentOperatorStop $claude.Dir) -and $script:lateStops.Count -eq 1)
    Clear-AgentOperatorStop $claude.Dir
    $claude.ProcessId = 0

    # «Модель»: «сменена» говорится, только когда ядро подтвердило или агента нет в реестре.
    $modelRow = [pscustomobject]@{ Kind = 'claude'; Key = 'claude:x'; Провайдер = 'Claude'; Бот = 'x'; Dir = $claude.Dir; ProcessId = 0; StateCode = 'sleeping'; ModelId = '' }
    New-Item -ItemType Directory -Force -Path $claude.Dir | Out-Null
    $repoRoot = $script:supervisorRoot
    $modelFile = Join-Path $claude.Dir 'model.txt'
    $model = [string]@(Get-ClaudeModelChoices)[0].id
    function Invoke-Node([string[]]$Arguments, [int]$TimeoutSeconds) { return [pscustomobject]@{ Code = $script:modelCode; Lines = @(); Errors = @() } }
    function Read-AgentConsoleConfig { return [pscustomobject]@{ Agents = @($script:registryIds | ForEach-Object { [pscustomobject]@{ Id = $_ } }) } }
    foreach ($case in @(@('не ответило в срок', $null, @(), $false, $false), @('отказало, агент в реестре', 1, @('x'), $false, $false), @('агента в реестре нет', 1, @(), $true, $true), @('сменило', 0, @('x'), $true, $false))) {
        $name, $script:modelCode, $script:registryIds, $ok, $written = $case
        Remove-Item -LiteralPath $modelFile -Force -ErrorAction SilentlyContinue
        $result = Invoke-PanelAction 'model' $modelRow $model @()
        $said = $result.Message -eq (Get-PanelText 'ps.action.model_unconfirmed' @{ bot = 'x' })
        Assert-True "модель, ядро: $name" ($result.Ok -eq $ok -and $said -ne $ok -and (Test-Path -LiteralPath $modelFile) -eq $written) $result.Message
    }
    . (Get-RealFunction 'Invoke-Node', 'Read-AgentConsoleConfig')
    $script:lateStops = @{}
    $claude.StateCode = 'sleeping'
    Set-AgentOperatorStop $claude.Dir
    $sleepActions = New-SupervisorSleepActions
    & $sleepActions.StopAgent $claude
    Assert-True 'сон отметку не ставит и прежней не оставляет' (-not (Test-AgentOperatorStop $claude.Dir))
    $result = Invoke-PanelAction 'reserve' $claude '' @()
    Assert-True '«В резерв» — только секретарю' (-not $result.Ok -and $result.Message -eq (Get-PanelText 'ps.action.reserve_secretary_only') -and -not (Test-AgentOperatorStop $secDir)) $result.Message
}
finally {
    Remove-Item Function:\Get-Date -ErrorAction SilentlyContinue
    if (-not (Remove-TestTempDir $runtime)) { $script:failed++ }
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed) -ForegroundColor $(if ($failed) { 'Red' } else { 'Green' })
if ($failed) { exit 1 }
