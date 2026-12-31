# Таймеры панели на стороне консольной панели: решение «поднять / ввести в консоль /
# снять просьбу», разбор ввода оператора и обмен с ядром через файлы (кириллица в
# тексте задания обязана дойти до ядра и обратно без искажений — Windows PowerShell
# 5.1 калечит её в аргументах и выводе внешней программы).
# Все пути — во временной папке: живое состояние оператора не трогается.

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')   # код супервизора: launch-all.ps1 и его модули
. (Join-Path $repoRoot 'panel\agent-panel-timers.ps1')
# Тексты проверяются по-русски: язык панели закреплён, а не взят из settings.json машины.
Set-PanelLanguageOverride 'ru'

$failed = 0
$passed = 0
function Assert-Equal([string]$Name, $Actual, $Expected) {
    if ("$Actual" -ceq "$Expected") { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}: ждали '{1}', получили '{2}'" -f $Name, $Expected, $Actual) -ForegroundColor Red }
}
function Assert-True([string]$Name, [bool]$Actual) { Assert-Equal $Name $Actual $true }

$root = New-TestTempDir 'ac-ptimers'
$saved = @{}
foreach ($name in @('AGENT_CONSOLE_HOME', 'AGENT_CONSOLE_CLAUDE_CHANNELS', 'AGENT_CONSOLE_CODEX_CHANNELS', 'AGENT_CONSOLE_AGENT_ID')) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
$env:AGENT_CONSOLE_HOME = Join-Path $root 'home'
$env:AGENT_CONSOLE_CLAUDE_CHANNELS = Join-Path $root 'channels'
$env:AGENT_CONSOLE_CODEX_CHANNELS = Join-Path $root 'codex'
$utf8 = New-Object Text.UTF8Encoding $false

try {
    Write-Host 'Решение по ответу планировщика:' -ForegroundColor Cyan
    $alive = [pscustomobject]@{ Провайдер = 'Claude'; Бот = 'Почта'; Dir = 'C:\x\channels\mail'; Статус = 'простаивает'; StateCode = 'idle'; ProcessId = 10 }
    $busy = [pscustomobject]@{ Провайдер = 'Claude'; Бот = 'Работает'; Dir = 'C:\x\channels\busy'; Статус = 'работает'; StateCode = 'working'; ProcessId = 11 }
    $down = [pscustomobject]@{ Провайдер = 'Claude'; Бот = 'Спит'; Dir = 'C:\x\channels\sleepy'; Статус = 'спит'; StateCode = 'sleeping'; ProcessId = 0 }
    $off = [pscustomobject]@{ Провайдер = 'Claude'; Бот = 'Выкл'; Dir = 'C:\x\channels\off'; Статус = 'выключен'; StateCode = 'disabled'; ProcessId = 0; Disabled = $true }
    $sync = [pscustomobject]@{
        startRequests = @([pscustomobject]@{ agent = 'sleepy' }, [pscustomobject]@{ agent = 'mail' }, [pscustomobject]@{ agent = 'off' }, [pscustomobject]@{ agent = 'ghost' })
        stale = @([pscustomobject]@{ agent = 'mail'; prompt = 'Проверь почту'; eventIds = @('e1') }, [pscustomobject]@{ agent = 'busy'; prompt = 'x'; eventIds = @('e2') },
            [pscustomobject]@{ agent = 'sleepy'; prompt = 'y'; eventIds = @('e3') })
    }
    $isAlive = { param($row) [int]$row.ProcessId -gt 0 }
    $actions = @(Resolve-PanelTimerActions $sync @($alive, $busy, $down, $off) $isAlive)
    $summary = ($actions | ForEach-Object { '{0}:{1}' -f $_.Kind, $_.Agent }) -join ','
    Assert-Equal 'поднять спящего; снять просьбу у живого, выключенного и неизвестного; ввести только простаивающему' $summary 'start:sleepy,clear:mail,clear:off,clear:ghost,inject:mail'
    Assert-Equal 'в консоль уходит текст события' (@($actions | Where-Object Kind -eq 'inject')[0].Prompt) 'Проверь почту'
    # Набранные прежде события (квитанция в событии) — только отметка, и у занятого агента тоже;
    # без свободных событий ввода нет.
    $typedSync = [pscustomobject]@{ startRequests = @(); stale = @([pscustomobject]@{ agent = 'busy'; prompt = ''; eventIds = @(); typed = @('e7') }, [pscustomobject]@{ agent = 'mail'; prompt = ''; eventIds = @(); typed = @('e8') }) }
    $typedActions = @(Resolve-PanelTimerActions $typedSync @($alive, $busy) $isAlive)
    Assert-Equal 'набранное — отметка без ввода' (($typedActions | ForEach-Object { '{0}:{1}:{2}' -f $_.Kind, $_.Agent, (@($_.Events) -join ',') }) -join ' ') 'mark:busy:e7 mark:mail:e8'

    Write-Host 'Подъём к сроку — только через действие «Запустить» супервизора:' -ForegroundColor Cyan
    # Настоящая функция супервизора (launch-all.ps1 при загрузке поднимает пульт,
    # поэтому берём её разбором), вокруг — подставные Invoke-PanelActionSafely и CLI.
    $parseErrors = $null
    $ast = Get-SupervisorAst (Split-Path $PSScriptRoot -Parent) ([ref]$parseErrors)
    $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Invoke-PanelTimersSync' }, $true)
    $script:calls = New-Object Collections.Generic.List[string]
    $script:cliInputs = @{}
    $script:actionResult = [pscustomobject]@{ Ok = $false; Message = 'Ошибка: список доступа не одобрен' }
    $sleepyRow = [pscustomobject]@{ Провайдер = 'Claude'; Бот = 'Спит'; Dir = 'C:\x\channels\sleepy'; Key = 'claude:sleepy'; Статус = 'спит'; StateCode = 'sleeping'; ProcessId = 0 }
    function Invoke-TimersCli([string[]]$Arguments, $InputObject = $null) {
        $script:calls.Add('cli:' + ($Arguments -join ' '))
        if ($InputObject) { $script:cliInputs[$Arguments[0]] = $InputObject }
        if ($Arguments[0] -eq 'panel-sync') { return [pscustomobject]@{ startRequests = @([pscustomobject]@{ agent = 'sleepy' }); stale = @(); timers = @() } }
        return [pscustomobject]@{ ok = $true }
    }
    function Invoke-PanelActionSafely([string]$Action, $Row, [string]$Value, [object[]]$Rows, [switch]$Unattended) { $script:calls.Add("action:${Action}:$($Row.Key)"); return $script:actionResult }
    function Start-AgentFromRow($Row) { $script:calls.Add('BYPASS:Start-AgentFromRow') }
    function Start-AgentTabs { $script:calls.Add('BYPASS:Start-AgentTabs') }
    function Get-AgentStatusRows { $script:calls.Add('fresh-rows'); return @($sleepyRow) }
    function Get-ActiveRows([object[]]$Rows) { return @($Rows) }
    # Пауза агентов (agent-pause.ps1): во время паузы таймеры никого не поднимают.
    $script:fleetPaused = $false
    $script:portionStarting = $false
    function Test-PauseHoldsAgent([string]$Key, [switch]$OrStarting) { return ($script:fleetPaused -or ($OrStarting -and $script:portionStarting)) }
    function Find-RowByKey([object[]]$Rows, [string]$Key) { return @($Rows | Where-Object { $_.Key -eq $Key })[0] }
    function Test-RowAlive($Row) { return ([int]$Row.ProcessId -gt 0) }
    . ([scriptblock]::Create($fn.Extent.Text))
    # Учёт ввода событий в консоль (console-input.ps1) — настоящий, здесь он пуст.
    $repair = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Repair-TimerConsoleInputs' }, $true)
    . ([scriptblock]::Create($repair.Extent.Text))
    $script:timerInputs = @{}
    $notice = Invoke-PanelTimersSync @($sleepyRow)
    $trace = $script:calls -join ' | '
    Assert-True 'спящий передан планировщику как спящий' ((@($script:cliInputs['panel-sync'].sleeping) -join ',') -eq 'sleepy')
    Assert-True 'строки перечитаны перед запуском (устаревшая подняла бы дубль)' ($trace.Contains('fresh-rows | action:start:claude:sleepy'))
    Assert-True 'запуск — действием «start» пульта (замок, доступ, изоляция, токен)' ($trace.Contains('action:start:claude:sleepy'))
    Assert-True 'в обход — ни Start-AgentFromRow, ни вкладки' (-not $trace.Contains('BYPASS'))
    Assert-True 'отказ записан сбоем срабатывания с причиной' ($trace.Contains('cli:start-failed --agent sleepy') -and $script:cliInputs['start-failed'].reason -eq 'не поднят: список доступа не одобрен')
    Assert-True 'отказ виден в строке уведомлений' ($notice -like '*не поднят*список доступа не одобрен*')
    $script:calls.Clear(); $script:actionResult = [pscustomobject]@{ Ok = $true; Message = 'Запускаю Claude/Спит…' }
    $null = Invoke-PanelTimersSync @($sleepyRow)
    Assert-True 'удачный подъём сбоем не помечается, просьба снята' ((-not ($script:calls -join '|').Contains('start-failed')) -and ($script:calls -join '|').Contains('cli:clear-start --agent sleepy'))
    $script:calls.Clear(); $script:actionResult = [pscustomobject]@{ Ok = $false; Message = 'замок занят'; Locked = $true }
    $notice = Invoke-PanelTimersSync @($sleepyRow)
    Assert-True 'прежний лаунчер ещё убирает — просьба остаётся, сбоя нет' (($script:calls -join '|').Contains('action:start') -and ($script:calls -join '|') -notmatch 'start-failed|clear-start' -and -not $notice) ($script:calls -join '|')
    $script:calls.Clear(); $script:portionStarting = $true
    $null = Invoke-PanelTimersSync @($sleepyRow)
    Assert-True 'агента уже поднимает подъём после паузы — просьба ждёт, сбоя нет' (($script:calls -join '|') -notmatch 'action:start|start-failed|clear-start') ($script:calls -join '|')
    $script:portionStarting = $false
    Assert-Equal 'сводка по таймерам агента' (Get-AgentTimersSummaryText @([pscustomobject]@{ enabled = $true; title = 'Почта'; nextFireAt = '2026-10-31T12:00:00Z'; lastResult = $null })) ('таймеров 1, активных 1; ближайший «Почта» в {0}.' -f ([DateTime]::Parse('2026-10-31T12:00:00Z').ToLocalTime().ToString('dd.MM HH:mm')))
    Assert-Equal 'сводка без таймеров' (Get-AgentTimersSummaryText @()) 'таймеров нет.'
    Remove-Item function:Invoke-TimersCli, function:Invoke-PanelActionSafely, function:Start-AgentFromRow, function:Start-AgentTabs, function:Get-AgentStatusRows, function:Get-ActiveRows, function:Test-PauseHoldsAgent, function:Find-RowByKey, function:Test-RowAlive, function:Invoke-PanelTimersSync, function:Repair-TimerConsoleInputs
    . (Join-Path $repoRoot 'panel\agent-panel-timers.ps1')

    Write-Host 'Ввод оператора:' -ForegroundColor Cyan
    Assert-Equal 'интервал' ((ConvertTo-TimerScheduleInput '1h').every) '1h'
    Assert-Equal 'cron — пять полей' ((ConvertTo-TimerScheduleInput '0 9 * * 1-5').cron) '0 9 * * 1-5'
    Assert-Equal 'окончание пусто — не трогать' ($null -eq (ConvertTo-TimerUntil '')) $true
    Assert-Equal 'окончание «-» — снять' (ConvertTo-TimerUntil '-') ''
    Assert-Equal 'окончание датой' (([DateTime]::Parse((ConvertTo-TimerUntil '31.12.2026 18:00'))).ToLocalTime().ToString('yyyy-MM-dd HH:mm')) '2026-12-31 18:00'
    $bad = $false; try { ConvertTo-TimerUntil 'завтра' | Out-Null } catch { $bad = $true }
    Assert-True 'непонятная дата — ошибка, а не молчание' $bad
    Assert-Equal 'расписание для правки: часы' (Get-TimerScheduleInputText ([pscustomobject]@{ kind = 'interval'; everyMinutes = 120 })) '2h'
    Assert-Equal 'расписание словами' (Format-TimerScheduleText ([pscustomobject]@{ kind = 'interval'; everyMinutes = 60 })) 'каждый час'

    Write-Host 'Обмен с ядром (настоящий node):' -ForegroundColor Cyan
    New-Item -ItemType Directory -Force -Path $env:AGENT_CONSOLE_HOME, (Join-Path $env:AGENT_CONSOLE_CLAUDE_CHANNELS 'mail') | Out-Null
    $config = '{"version":1,"projects":[{"id":"alpha","name":"A","workDir":"' + ((Join-Path $root 'w') -replace '\\', '\\') + '"}],"agents":[{"id":"mail","engine":"claude","project":"alpha","purpose":"Почта"}]}'
    [IO.File]::WriteAllText((Join-Path $env:AGENT_CONSOLE_HOME 'config.json'), $config, $utf8)
    # Агентская переменная, унаследованная панелью, не должна сузить её права.
    $env:AGENT_CONSOLE_AGENT_ID = 'someone-else'
    $text = 'Проверь почту «срочно» и доложи — с кавычками "x"'
    $created = (Invoke-TimersCli @('add') @{ agent = 'mail'; title = 'Почта'; every = '1h'; prompt = $text; whenOffline = 'start' }).timer
    Assert-Equal 'кириллица дошла до ядра без искажений' $created.prompt $text
    Assert-Equal 'интервал из файла ввода' $created.schedule.everyMinutes 60
    Assert-Equal 'политика «поднять»' $created.whenOffline 'start'
    $listed = @((Invoke-TimersCli @('list', '--agent', 'mail')).timers)
    Assert-Equal 'и вернулась обратно без искажений' $listed[0].title 'Почта'
    $edited = (Invoke-TimersCli @('edit', [string]$created.id) @{ cron = '0 9 * * *' }).timer
    Assert-Equal 'смена расписания на cron' "$($edited.schedule.kind)|$($edited.schedule.expression)" 'cron|0 9 * * *'
    $paused = (Invoke-TimersCli @('pause', [string]$created.id)).timer
    Assert-Equal 'пауза' $paused.enabled $false
    $sync = Invoke-TimersCli @('panel-sync') @{ sleeping = @() }
    Assert-True 'panel-sync поднял планировщик' ([bool]$sync.daemon.alive -or [bool]$sync.daemonStarted)
    Assert-True 'сводка под таблицей называет таймеры' ((Get-PanelTimersLine $sync) -like 'Таймеры панели: 1, активных 0*')
    $errorSeen = $false
    try { $null = Invoke-TimersCli @('delete', 't-nope') } catch { $errorSeen = $_.Exception.Message -like '*нет таймера*' }
    Assert-True 'ошибка ядра доходит текстом' $errorSeen
    $null = Invoke-TimersCli @('delete', [string]$created.id)
    Assert-Equal 'удалён' (@((Invoke-TimersCli @('list')).timers).Count) 0

    Write-Host 'Одно событие — один доставщик (захват ввода в консоль, настоящий node):' -ForegroundColor Cyan
    $first = (Invoke-TimersCli @('add') @{ agent = 'mail'; title = 'Почта'; every = '1h'; prompt = 'Проверь почту'; whenOffline = 'start' }).timer
    $second = (Invoke-TimersCli @('add') @{ agent = 'mail'; title = 'Сводка'; every = '1h'; prompt = 'Сводка дня'; whenOffline = 'start' }).timer
    $null = Invoke-TimersCli @('fire', [string]$first.id)
    $firstEvent = [string]((Invoke-TimersCli @('list', '--agent', 'mail')).timers | Where-Object { $_.id -eq $first.id }).lastResult.eventId
    # Путь квитанции с кириллицей — файлом, а не аргументом: 5.1 калечит её в аргументах.
    $receipt = Join-Path $root 'квитанция.txt.sent'
    $claim = Invoke-TimersCli @('console-claim', '--agent', 'mail', '--events', $firstEvent) @{ receipt = $receipt }
    Assert-True 'захват: события взяты, срок печати выдан' ([bool]$claim.claimed -and [bool]$claim.typeBefore)
    Assert-True 'второй захват того же события не удаётся' (-not [bool](Invoke-TimersCli @('console-claim', '--agent', 'mail', '--events', $firstEvent) @{ receipt = $receipt }).claimed)
    [IO.File]::WriteAllText($receipt, 'ok', $utf8)   # будильник нажал Enter; панель перезапустилась до отметки
    $null = Invoke-TimersCli @('fire', [string]$second.id)
    $secondEvent = [string]((Invoke-TimersCli @('list', '--agent', 'mail')).timers | Where-Object { $_.id -eq $second.id }).lastResult.eventId
    $stale = @((Invoke-TimersCli @('panel-sync') @{ sleeping = @(); staleAfterMs = 0 }).stale | Where-Object { $_.agent -eq 'mail' })[0]
    Assert-Equal 'набранное по квитанции — только отметить' (@($stale.typed) -join ',') $firstEvent
    Assert-Equal 'в новом наборе — только новое событие' (@($stale.eventIds) -join ',') $secondEvent
    Assert-True 'и строка ввода — без набранного' ($stale.prompt -like '*Сводка дня*' -and $stale.prompt -notlike '*Проверь почту*')
    Assert-True 'захват нового события' ([bool](Invoke-TimersCli @('console-claim', '--agent', 'mail', '--events', $secondEvent) @{ receipt = (Join-Path $root 'другая.sent') }).claimed)
    $null = Invoke-TimersCli @('console-release', '--agent', 'mail', '--events', $secondEvent)
    $stale = @((Invoke-TimersCli @('panel-sync') @{ sleeping = @(); staleAfterMs = 0 }).stale | Where-Object { $_.agent -eq 'mail' })[0]
    Assert-Equal 'неудача ввода сняла захват — событие снова свободно' (@($stale.eventIds) -join ',') $secondEvent
    $null = Invoke-TimersCli @('delivered', '--agent', 'mail', '--events', "$firstEvent,$secondEvent", '--via', 'console')
    Assert-Equal 'отмечены — ящик пуст' @((Invoke-TimersCli @('panel-sync') @{ sleeping = @() }).stale | Where-Object { $_.agent -eq 'mail' }).Count 0
}
finally {
    # Демон, поднятый panel-sync, — во временной папке; гасим его вместе с ней.
    $daemon = Join-Path $root 'home\timers\daemon.json'
    if (Test-Path -LiteralPath $daemon) {
        try { Stop-Process -Id ([int]((Get-Content -LiteralPath $daemon -Raw | ConvertFrom-Json).pid)) -Force -ErrorAction SilentlyContinue } catch { }
    }
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
    Start-Sleep -Milliseconds 300
    if (-not (Remove-TestTempDir $root)) { $script:failed++ }
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed) -ForegroundColor $(if ($failed) { 'Red' } else { 'Green' })
if ($failed) { exit 1 }
