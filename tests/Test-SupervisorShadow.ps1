# Сверка супервизора Windows с решателем на Node (panel\supervisor-shadow.ps1): что считается расхождением,
# а что — переходом, срок ответа и снятие зависшего, пауза перед новым подъёмом, выход вместе с
# супервизором, счётчики runtime\shadow.json и выключатель. Решатель здесь — подставной скрипт Node
# (зависший, упавший, отвечающий пустым); настоящий на золотых наборах — tests\Test-SupervisorParity.ps1.
. (Join-Path $PSScriptRoot 'helpers\StrictCommands.ps1')
. (Join-Path $PSScriptRoot 'helpers\ChildText.ps1')   # Wait-ChildText: ответ дочернего процесса
. (Join-Path $PSScriptRoot 'helpers\TestTemp.ps1')
. (Join-Path $PSScriptRoot 'helpers\SupervisorSource.ps1')
. (Join-Path $PSScriptRoot 'helpers\ShadowAnswer.ps1')
$repoRoot = Split-Path $PSScriptRoot -Parent

$passed = 0
$failed = 0
function Assert-Equal([string]$Name, $Actual, $Expected) {
    if ("$Actual" -ceq "$Expected") { $script:passed++; Write-Host ("  OK   {0}" -f $Name) -ForegroundColor Green }
    else { $script:failed++; Write-Host ("  ПРОВАЛ {0}: ждали '{1}', получили '{2}'" -f $Name, $Expected, $Actual) -ForegroundColor Red }
}

$root = New-TestTempDir 'ac-shadow'
$savedHome = $env:AGENT_CONSOLE_HOME
$env:AGENT_CONSOLE_HOME = Join-Path $root 'home'
$utf8 = New-Object Text.UTF8Encoding $false
$reportPath = Join-Path (Get-PanelRuntimeDir) 'shadow.json'

# Состояние, которое заводит launch-all.ps1.
$launchGraceSeconds = 120
$script:launchRequestedAt = @{}
$script:probeFailed = @{}
$script:channelLostAt = @{}
$script:secretaryWatch = @{}
$script:supervisorProblems = @{}
$script:sleepEnabled = $true
$script:sleepState = New-SleepState
$script:sleepConfig = Get-SupervisorSleepConfig
$script:codeChangedAt = $null

$start = Get-Date '2026-12-30T12:00:00'
function New-ShadowRow([hashtable]$Fields = @{}) {
    $row = [ordered]@{ Key = 'claude:a'; Kind = 'claude'; StateCode = 'working'; ProcessId = 101; ProcessIds = @(101); ChannelUp = $true; ВнеВкладки = $false; LastActivity = $null; LimitUntil = $null; ProcessStartedAt = $null; Dir = 'C:\x\a'; Disabled = $false; Problem = '' }
    foreach ($name in $Fields.Keys) { $row[$name] = $Fields[$name] }
    return [pscustomobject]$row
}
# Ответ решателя о той же строке; $Fields — чем он отличается.
function New-ShadowAnswerRow([hashtable]$Fields = @{}) {
    $row = [ordered]@{ key = 'claude:a'; state = 'working'; pid = 101; copies = 1; channel = $true; tab = $true; lastActivity = $null; limitUntil = $null }
    foreach ($name in $Fields.Keys) { $row[$name] = $Fields[$name] }
    return [pscustomobject]$row
}
function Invoke-Compare([double]$Seconds, $Mine, $Theirs, [hashtable]$Answer = @{}) {
    $script:shadow.Rows = @($Mine)
    $full = @{ rows = @($Theirs); slept = @(); schedule = $null; timers = $null }
    foreach ($name in $Answer.Keys) { $full[$name] = $Answer[$name] }
    Compare-ShadowPass ([pscustomobject]$full) $start.AddSeconds($Seconds)
}
function Get-ShadowCount([string]$Kind) { $item = $script:shadow.Counts[$Kind]; if ($item) { return $item.Count }; return 0 }
function Reset-Shadow { Remove-Item -LiteralPath $reportPath -Force -ErrorAction SilentlyContinue; $script:supervisorProblems = @{}; $script:supervisorLogLines.Clear(); $script:shadow = New-SupervisorShadow }

# Подставной решатель; строка снимка больше ёмкости канала — чтобы запись в него тоже могла встать.
function Set-StubPart([string]$Code) {
    $path = Join-Path $root 'part.mjs'
    [IO.File]::WriteAllText($path, $Code, $utf8)
    $script:shadow.Script = $path
}
$script:statusRowsSnapshot = [pscustomobject]@{ CapturedAt = (Get-Date); ById = @{ 101 = [pscustomobject]@{ ProcessId = 101; ParentProcessId = 1; Name = 'claude.exe'; CommandLine = ('x' * 200000); CreationDate = (Get-Date) } } }
$echo = 'import { createInterface } from "node:readline"; createInterface({ input: process.stdin }).on("line", (line) => console.log(JSON.stringify({ v: 1, id: JSON.parse(line.replace(/^\uFEFF/, "")).id, rows: [], slept: [], ms: 1 }))).on("close", () => process.exit(0));'

# Снимок процессов супервизора: держится, пока его не сбросили.
function Get-ProcessSnapshot {
    if (-not $script:processSnapshot) { $script:processSnapshot = [pscustomobject]@{ CapturedAt = (Get-Date); ById = $script:statusRowsSnapshot.ById } }
    return $script:processSnapshot
}

try {
    Write-Host 'Расхождение — то, что повторилось:' -ForegroundColor Cyan
    Reset-Shadow
    Invoke-Compare 0 (New-ShadowRow) (New-ShadowAnswerRow)
    Assert-Equal 'одинаковые строки — открытых расхождений нет' $script:shadow.Open.Count 0
    Invoke-Compare 4 (New-ShadowRow) (New-ShadowAnswerRow @{ state = 'idle' })
    Assert-Equal 'разошлись один раз — не считается' (Get-ShadowCount 'state') 0
    Invoke-Compare 8 (New-ShadowRow @{ StateCode = 'idle' }) (New-ShadowAnswerRow @{ state = 'api-stall' })
    Assert-Equal 'супервизор догнал прежний ответ решателя — переход' (Get-ShadowCount 'state') 0
    Invoke-Compare 12 (New-ShadowRow) (New-ShadowAnswerRow)
    foreach ($at in 16, 20, 24) { Invoke-Compare $at (New-ShadowRow) (New-ShadowAnswerRow @{ state = 'idle' }) }
    Assert-Equal 'повторилось — одно расхождение, а не по одному на проход' (Get-ShadowCount 'state') 1
    Invoke-Compare 28 (New-ShadowRow) (New-ShadowAnswerRow)
    foreach ($at in 32, 36) { Invoke-Compare $at (New-ShadowRow) (New-ShadowAnswerRow @{ state = 'idle' }) }
    Assert-Equal 'сошлось и разошлось снова — второе' (Get-ShadowCount 'state') 2
    Assert-Equal 'в журнале о нём — одна строка' @($script:supervisorLogLines | Where-Object { $_ -match 'claude:a' }).Count 1

    Write-Host 'Время — с допуском, память супервизора — с выдержкой:' -ForegroundColor Cyan
    Reset-Shadow
    $ms = ConvertTo-ShadowMs $start
    foreach ($at in 0, 4) { Invoke-Compare $at (New-ShadowRow @{ LastActivity = $start }) (New-ShadowAnswerRow @{ lastActivity = $ms + 3000 }) }
    Assert-Equal 'три секунды в последнем сообщении — не расхождение' (Get-ShadowCount 'activity') 0
    foreach ($at in 8, 12) { Invoke-Compare $at (New-ShadowRow @{ LastActivity = $start }) (New-ShadowAnswerRow @{ lastActivity = $ms + 60000 }) }
    Assert-Equal 'минута — расхождение' (Get-ShadowCount 'activity') 1
    $blocked = New-ShadowRow @{ StateCode = 'access-blocked'; ProcessId = 0; ProcessIds = @(); ChannelUp = $false }
    $sleeping = New-ShadowAnswerRow @{ state = 'sleeping'; pid = 0; copies = 0; channel = $false }
    foreach ($at in 16, 20, 140) { Invoke-Compare $at $blocked $sleeping }
    Assert-Equal 'доступ супервизор сверяет раз в две минуты — ждём' (Get-ShadowCount 'state') 0
    Invoke-Compare 170 $blocked $sleeping
    Assert-Equal 'держится дольше — расхождение' (Get-ShadowCount 'state') 1

    Write-Host 'Сон, пробуждение, подъём:' -ForegroundColor Cyan
    Reset-Shadow
    $idle = New-ShadowRow @{ StateCode = 'idle' }
    $script:sleepState.IdleSince['C:\x\a'] = $start
    $sleepAt = ConvertTo-ShadowMs $start.AddMinutes($script:sleepConfig.IdleMinutes)
    foreach ($at in 0, 80, 84) { Invoke-Compare $at $idle (New-ShadowAnswerRow @{ state = 'idle'; sleepAt = $sleepAt + 5000 }) }
    Assert-Equal 'срок сна тот же' (Get-ShadowCount 'sleep') 0
    foreach ($at in 88, 92, 170) { Invoke-Compare $at $idle (New-ShadowAnswerRow @{ state = 'idle'; sleepAt = $sleepAt + 600000 }) }
    Assert-Equal 'срок сна на десять минут позже — расхождение' (Get-ShadowCount 'sleep') 1
    $down = New-ShadowRow @{ StateCode = 'sleeping'; ProcessId = 0; ProcessIds = @(); ChannelUp = $false }
    foreach ($at in 200, 204, 280, 300) { Invoke-Compare $at $down (New-ShadowAnswerRow @{ state = 'sleeping'; pid = 0; copies = 0; channel = $false; wake = 'work' }) }
    Assert-Equal 'решатель будит, а агент лежит полторы минуты — расхождение' (Get-ShadowCount 'wake') 1
    $script:secretaryWatch['C:\x\s'] = New-RaiseEntry $start
    $crashed = New-ShadowRow @{ Key = 'secretary:s'; Kind = 'secretary'; StateCode = 'crashed'; ProcessId = 0; ProcessIds = @(); ChannelUp = $false; Dir = 'C:\x\s' }
    $restartAt = ConvertTo-ShadowMs $start.AddMinutes(@((Get-SupervisorPolicy).restart.backoffMinutes)[0])
    foreach ($at in 0, 4) { Invoke-Compare $at $crashed (New-ShadowAnswerRow @{ key = 'secretary:s'; state = 'crashed'; pid = 0; copies = 0; channel = $false; restartAt = $restartAt }) }
    Assert-Equal 'срок подъёма секретаря тот же' (Get-ShadowCount 'restart') 0
    foreach ($at in 8, 12) { Invoke-Compare $at $crashed (New-ShadowAnswerRow @{ key = 'secretary:s'; state = 'crashed'; pid = 0; copies = 0; channel = $false; restartAt = $restartAt + 300000 }) }
    Assert-Equal 'другой срок — расхождение' (Get-ShadowCount 'restart') 1

    # Лежащий агент с работой: падение супервизор замечает раз в минуту, решатель — на проходе.
    Reset-Shadow
    $script:pendingWake = @{ Tried = @{ 'C:\x\a' = [pscustomobject]@{ DownSince = $start; Restarts = @($start); AwaitingUp = $false; GaveUpAt = $null; Retries = 0 } } }
    $fallen = New-ShadowRow @{ StateCode = 'crashed'; ProcessId = 0; ProcessIds = @(); ChannelUp = $false }
    $dueAt = ConvertTo-ShadowMs $start.AddMinutes(@((Get-SupervisorPolicy).restart.backoffMinutes)[1])
    foreach ($at in 0, 100) { Invoke-Compare $at $fallen (New-ShadowAnswerRow @{ state = 'crashed'; pid = 0; copies = 0; channel = $false; restartAt = $dueAt - 50000 }) }
    Assert-Equal 'срок второго подъёма агента — из той же памяти, расхождение до минуты допустимо' (Get-ShadowCount 'restart') 0
    foreach ($at in 200, 300) { Invoke-Compare $at $fallen (New-ShadowAnswerRow @{ state = 'crashed'; pid = 0; copies = 0; channel = $false; restartAt = $dueAt + 600000 }) }
    Assert-Equal 'другой срок — расхождение' (Get-ShadowCount 'restart') 1
    $script:pendingWake.Tried['C:\x\a'].GaveUpAt = $start
    Assert-Equal 'сдавшийся — срок редкой попытки' (Get-ShadowRestartAt $fallen) (ConvertTo-ShadowMs $start.AddHours(@((Get-SupervisorPolicy).restart.retryHours)[0]))
    $script:pendingWake = $null

    Write-Host 'Строка взята из ответа — сверяются только решения супервизора:' -ForegroundColor Cyan
    Reset-Shadow
    Invoke-Compare 0 (New-ShadowRow) (New-ShadowAnswerRow @{ state = 'working'; channel = $false; lastActivity = $ms })
    $node = New-ShadowRow @{ StateCode = 'idle'; FromNode = $true }
    foreach ($at in 4, 8, 90) { Invoke-Compare $at $node (New-ShadowAnswerRow @{ state = 'working'; channel = $false; lastActivity = $ms; sleepAt = $sleepAt + 600000 }) }
    Assert-Equal 'состояние, канал и время — нет, срок сна — да' (@($script:shadow.Counts.Keys) -join ' ') 'sleep'
    Assert-Equal 'прежние незакрытые сняты' (@($script:shadow.Open.Keys) -join ' ') 'sleep|claude:a'

    Write-Host 'Разовые решения — с первого раза:' -ForegroundColor Cyan
    Reset-Shadow
    $row = New-ShadowRow
    $asleep = @([pscustomobject]@{ key = 'claude:a'; work = 'pending' }, [pscustomobject]@{ key = 'claude:b'; work = $null })
    Invoke-Compare 0 $row (New-ShadowAnswerRow) @{ slept = $asleep }
    Assert-Equal 'усыплён занятым — сразу; усыплённый вовремя — нет' ('{0} {1}' -f (Get-ShadowCount 'sleep-busy'), $script:shadow.Counts['sleep-busy'].Theirs) '1 pending'

    $asked = { param($Ids, $Unread = @{}) @{ At = $start; Due = $(if ($Unread.Count) { @{} } else { @{ 'claude:a' = @($Ids) } }); Unread = $Unread; Facts = (Get-ShadowRowFacts @($row)) } }
    $answered = { param($Ids, $Ran = @()) @{ schedule = @([pscustomobject]@{ key = 'claude:a'; due = @($Ids); ran = @($Ran) }) } }
    $script:shadow.AskedSchedule = & $asked @('t1', 't2')
    Invoke-Compare 4 $row (New-ShadowAnswerRow) (& $answered @('t1') @('t2'))
    Assert-Equal 'уже отправленное задание — не расхождение' (Get-ShadowCount 'schedule') 0
    Invoke-Compare 30 $row (New-ShadowAnswerRow) @{ schedule = @() }
    Assert-Equal 'супервизор выполняет, решатель не видит — сразу' (Get-ShadowCount 'schedule') 1
    Invoke-Compare 60 $row (New-ShadowAnswerRow) @{ schedule = @() }
    Assert-Equal 'то же на следующем обходе — то же расхождение' (Get-ShadowCount 'schedule') 1
    Invoke-Compare 90 $row (New-ShadowAnswerRow) (& $answered @('t1', 't2'))
    Assert-Equal 'сошлось' $script:shadow.Open.Count 0
    $script:shadow.AskedSchedule = & $asked @()
    Invoke-Compare 120 $row (New-ShadowAnswerRow) (& $answered @('t3'))
    Assert-Equal 'решатель видит, супервизор пропустил, строка у обоих та же — сразу' (Get-ShadowCount 'schedule') 2
    Invoke-Compare 150 $row (New-ShadowAnswerRow @{ state = 'idle' }) @{ schedule = @() }
    Invoke-Compare 180 $row (New-ShadowAnswerRow) (& $answered @('t4'))
    Assert-Equal 'строка успела смениться — переход, не расхождение' (Get-ShadowCount 'schedule') 2
    $script:shadow.AskedSchedule = & $asked @() @{ 'claude:a' = $true }
    Invoke-Compare 210 $row (New-ShadowAnswerRow) (& $answered @('t5'))
    Assert-Equal 'супервизор расписания не прочитал — сравнивать не с чем' (Get-ShadowCount 'schedule') 2
    $script:shadow.AskedSchedule = $null

    $timers = { param($Mine) @{ Actions = $Mine; Facts = (Get-ShadowRowFacts @($row)) } }
    $script:shadow.AskedTimers = & $timers @{ a = @('start') }
    Invoke-Compare 240 $row (New-ShadowAnswerRow) @{ timers = @([pscustomobject]@{ agent = 'a'; do = 'start' }) }
    Assert-Equal 'то же действие таймера' (Get-ShadowCount 'timers') 0
    Invoke-Compare 270 $row (New-ShadowAnswerRow) @{ timers = @([pscustomobject]@{ agent = 'a'; do = 'clear' }) }
    Assert-Equal 'другое — сразу и одно, а не по одному на действие' ('{0} {1} {2}' -f (Get-ShadowCount 'timers'), $script:shadow.Counts['timers'].Mine, $script:shadow.Counts['timers'].Theirs) '1 start clear'
    $script:shadow.AskedTimers = & $timers @{}
    Invoke-Compare 300 $row (New-ShadowAnswerRow) @{ timers = @() }
    Invoke-Compare 330 $row (New-ShadowAnswerRow) @{ timers = @([pscustomobject]@{ agent = 'a'; do = 'inject' }) }
    Assert-Equal 'решатель набрал бы, супервизор — нет' (Get-ShadowCount 'timers') 2

    Write-Host 'Решателя не ждут, зависшего снимают:' -ForegroundColor Cyan
    Reset-Shadow
    Set-StubPart 'setInterval(() => {}, 1000);'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    Send-ShadowPass @()
    $sendMs = $clock.ElapsedMilliseconds
    $hung = $script:shadow.Process
    Assert-Equal 'процесс запущен' ([bool]$hung) $true
    $clock.Restart()
    Receive-ShadowAnswer
    Send-ShadowPass @()
    Assert-Equal 'приём и новый проход не ждут ответа' ($clock.ElapsedMilliseconds -lt 500) $true
    Write-Host ("       запуск с отправкой: {0} мс" -f $sendMs)
    Assert-Equal 'второй запрос не послан, пока первый без ответа' $script:shadow.Id 1
    Assert-Equal 'срок не вышел — жив' ([bool]$script:shadow.Process) $true
    $hungId = $hung.Id
    $script:shadow.WaitingSince = (Get-Date).AddSeconds(-$script:shadow.DeadlineSeconds)
    Receive-ShadowAnswer
    Assert-Equal 'срок вышел — снят' ([bool]$script:shadow.Process) $false
    Assert-Equal 'сбой посчитан, проходы без ответа — пропущены' ('{0} {1}' -f $script:shadow.Faults['timeout'].Count, $script:shadow.Missed) '1 2'
    for ($i = 0; $i -lt 100 -and (Get-Process -Id $hungId -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 50 }
    Assert-Equal 'и процесса больше нет' ([bool](Get-Process -Id $hungId -ErrorAction SilentlyContinue)) $false
    Send-ShadowPass @()
    Assert-Equal 'сразу не поднимается, и этот проход — пропущен' ('{0} {1}' -f [bool]$script:shadow.Process, $script:shadow.Missed) 'False 3'
    $pauses = foreach ($failures in 0, 1, 3, 30) { $script:shadow.Failures = $failures; Stop-ShadowPart 'test' $start; ($script:shadow.NextStart - $start).TotalSeconds }
    Assert-Equal 'пауза растёт до десяти минут' ($pauses -join ' ') '5 10 40 600'

    Write-Host 'Строки по ответу решателя (supervisor-node-rows.ps1):' -ForegroundColor Cyan
    Reset-Shadow
    $script:processSnapshot = $null
    $script:latestRows = @(New-ShadowRow)
    Set-StubPart $echo.Replace('rows: []', 'rows: [{ key: "claude:a", state: "idle", pid: 101, pids: [101], copies: 1, channel: true, tab: true, router: false, helpers: false, lastActivity: 1780000000000, limitUntil: null }]')
    $script:nodeDecides = @{ Rows = $false }
    Assert-Equal 'выключено — решателя не спрашивают и не ждут' ('{0} {1} {2}' -f (Test-NodeRowsAwaited (Get-Date)), $script:shadow.Id, $script:shadow.Starts) 'False 0 0'
    $script:nodeDecides.Rows = $true
    $script:shadow.AheadSeconds = 60
    $waitRows = { param($Due) while (Test-NodeRowsAwaited $Due) { Start-Sleep -Milliseconds 20 } }
    $due = Get-Date
    Assert-Equal 'включено — спрошен, проход ждёт' ('{0} {1}' -f (Test-NodeRowsAwaited $due), $script:shadow.Id) 'True 1'
    & $waitRows $due
    $look = Get-NodeLook 'claude:a' 'claude' 'C:\x\a'
    Assert-Equal 'ответ пришёл — состояние и процесс из него' ('{0} {1} {2} {3}' -f $look.State, $look.Process.ProcessId, $look.Channel, (ConvertTo-ShadowMs $look.LastActivity)) 'idle 101 True 1780000000000'
    Assert-Equal 'агента в ответе нет — считать самому' ([bool](Get-NodeLook 'claude:b' 'claude' 'C:\x\b')) $false
    $their = $script:shadow.Answer.Rows['claude:a']
    $refused = foreach ($change in @(@('state', 'manual'), @('state', 'нет такого'), @('pid', 999), @('error', 'EACCES'))) {
        $was = $their.($change[0])
        $their | Add-Member -Force -NotePropertyName $change[0] -NotePropertyValue $change[1]
        [bool](Get-NodeLook 'claude:a' 'claude' 'C:\x\a')
        $their.($change[0]) = $was
    }
    Assert-Equal 'замок, незнакомое состояние, чужой процесс, сбой — тоже' ($refused -join ' ') 'False False False False'
    $script:processSnapshot = $null
    Assert-Equal 'снимок сброшен — ответ не о нём' ([bool](Get-NodeRows)) $false
    Start-Sleep -Milliseconds 30
    $later = Get-Date
    Assert-Equal 'с вопроса что-то случилось — спрошен заново' ('{0} {1}' -f (Test-NodeRowsAwaited $later), $script:shadow.Id) 'True 2'
    & $waitRows $later
    Send-ShadowPass @(New-ShadowRow @{ FromNode = $true })
    Assert-Equal 'строки по ответу — второго вопроса о них нет' ('{0} {1}' -f $script:shadow.Id, $script:shadow.Missed) '2 0'
    Stop-ShadowPart '' (Get-Date)
    Set-StubPart 'setInterval(() => {}, 1000);'
    $script:shadow.AheadSeconds = 0.3
    $due = Get-Date
    $clock.Restart()
    & $waitRows $due
    Assert-Equal 'решатель молчит — проход ждёт не дольше срока' ('{0} {1}' -f ($clock.ElapsedMilliseconds -lt 5000), [bool](Get-NodeRows)) 'True False'
    Assert-Equal 'и на следующем проходе не ждёт вовсе' (Test-NodeRowsAwaited (Get-Date)) $false
    Stop-ShadowPart 'test' (Get-Date)
    $script:shadow.NextStart = [DateTime]::MaxValue
    $held = Get-ProcessSnapshot
    Assert-Equal 'решатель лежит — не ждёт и снимок не трогает' ('{0} {1}' -f (Test-NodeRowsAwaited (Get-Date)), [object]::ReferenceEquals($held, $script:processSnapshot)) 'False True'

    $script:agentTokens = @{}; $script:agentTokenMissAt = @{}
    $script:launchRequestedAt['C:\x\a'] = Get-Date
    $bridge = New-ShadowRow @{ Key = 'codex:c'; Kind = 'codex'; StateCode = 'sleeping'; ProcessId = 0; ProcessIds = @(); Dir = (Join-Path $root 'codex-c') }
    $told = { param($Facts) (@($Facts.Keys | ForEach-Object { '{0} {1}' -f $_, (@($Facts[$_].Keys) -join '+') }) -join '; ') }
    Assert-Equal 'вопрос до строк: перезапущенный, хотя прежде был жив, и мост без токена' (& $told (Get-ShadowFacts @((New-ShadowRow), $bridge) (Get-Date) -Ahead)) 'claude:a launching; codex:c noToken'
    Assert-Equal 'сверка этого не передаёт' (& $told (Get-ShadowFacts @((New-ShadowRow), $bridge) (Get-Date))) ''
    $script:launchRequestedAt = @{}
    $script:nodeDecides = $null

    Write-Host 'Сбои — по причинам, с классом ошибки и без её текста:' -ForegroundColor Cyan
    Reset-Shadow
    $crash = {
        param([string]$Code)
        Set-StubPart $Code
        $script:shadow.NextStart = [DateTime]::MinValue
        Send-ShadowPass @()
        Wait-ShadowAnswer
    }
    & $crash 'throw new TypeError("личный текст");'
    & $crash 'throw new TypeError("личный текст");'
    & $crash 'await import("./нет-такого-файла.mjs");'
    & $crash 'import { readFileSync } from "node:fs"; readFileSync("./личный-файл");'
    & $crash $echo.Replace('rows: []', 'error: "EACCES"')
    & $crash $echo.Replace('v: 1', 'v: 2')
    $faults = (@($script:shadow.Faults.GetEnumerator() | ForEach-Object { '{0} x{1}' -f $_.Key, $_.Value.Count } | Sort-Object) -join '; ')
    Assert-Equal 'причина — код выхода и класс ошибки, вид сбоя прохода, чужая версия обмена' $faults 'EACCES x1; exit 1 ENOENT x1; exit 1 ERR_MODULE_NOT_FOUND x1; exit 1 TypeError x2; protocol x1'
    Assert-Equal 'другая причина — своя строка журнала, та же — одна' @($script:supervisorLogLines).Count 5
    Assert-Equal 'проход без сверки не посчитан сверенным' ('{0} {1}' -f $script:shadow.Passes, $script:shadow.Missed) '0 6'
    Assert-Equal 'текста ошибки нет ни в журнале, ни в отчёте' (((@($script:supervisorLogLines) -join ' ') + [IO.File]::ReadAllText($reportPath, [Text.Encoding]::UTF8)) -match 'личн') $false
    $script:shadow = New-SupervisorShadow
    Assert-Equal 'счёт переживает перезапуск супервизора' ('{0} {1}' -f $script:shadow.Faults['exit 1 TypeError'].Count, $script:shadow.Missed) '2 6'
    Assert-Equal 'нехватка памяти — словом' (Get-ShadowErrorClass 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory') 'heap'

    Write-Host 'Расхождение переживает перезапуск решателя:' -ForegroundColor Cyan
    Reset-Shadow
    foreach ($at in 0, 4) { Invoke-Compare $at (New-ShadowRow) (New-ShadowAnswerRow @{ state = 'idle' }) }
    Stop-ShadowPart 'test' $start
    Assert-Equal 'в отчёте оно по-прежнему не сошлось' (@(([IO.File]::ReadAllText($reportPath, [Text.Encoding]::UTF8) | ConvertFrom-Json).differences)[0].open) 1
    foreach ($at in 8, 12) { Invoke-Compare $at (New-ShadowRow) (New-ShadowAnswerRow @{ state = 'idle' }) }
    Assert-Equal 'и вторым не считается' (Get-ShadowCount 'state') 1

    Write-Host 'Упавший поднимается снова; Node без --permission — без запрета:' -ForegroundColor Cyan
    Reset-Shadow
    Set-StubPart ('if (process.execArgv.includes("--permission")) process.exit(9);' + $echo.Replace('import { createInterface } from "node:readline";', 'const { createInterface } = await import("node:readline");'))
    Send-ShadowPass @()
    Wait-ShadowAnswer
    Assert-Equal 'код 9 — снят, ключ больше не ставится' ('{0} {1}' -f [bool]$script:shadow.Process, $script:shadow.Guarded) 'False False'
    $script:shadow.NextStart = [DateTime]::MinValue
    Send-ShadowPass @()
    Wait-ShadowAnswer
    Assert-Equal 'второй подъём ответил' ('{0} {1}' -f $script:shadow.Passes, $script:shadow.Starts) '1 2'
    Send-ShadowPass @()
    Wait-ShadowAnswer
    Assert-Equal 'тот же процесс отвечает дальше' ('{0} {1}' -f $script:shadow.Passes, $script:shadow.Starts) '2 2'
    $partId = $script:shadow.Process.Id
    Stop-SupervisorShadow
    for ($i = 0; $i -lt 100 -and (Get-Process -Id $partId -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 50 }
    Assert-Equal 'выход супервизора — решателя нет' ([bool](Get-Process -Id $partId -ErrorAction SilentlyContinue)) $false

    Write-Host 'Супервизор убит — решатель выходит сам:' -ForegroundColor Cyan
    $pidFile = Join-Path $root 'part.pid'
    $parentScript = Join-Path $root 'parent.ps1'
    $parentCode = @'
param([string]$Helpers, [string]$PidFile)
. (Join-Path $Helpers 'SupervisorSource.ps1')
$repoRoot = Split-Path (Split-Path $Helpers -Parent) -Parent
$script:supervisorProblems = @{}
$script:shadow = New-SupervisorShadow
if (Start-ShadowPart (Get-Date)) { [IO.File]::WriteAllText($PidFile, [string]$script:shadow.Process.Id) }
Start-Sleep -Seconds 120
'@
    [IO.File]::WriteAllText($parentScript, $parentCode, (New-Object Text.UTF8Encoding $true))
    $parent = Start-ScrubbedProcess 'powershell.exe' ('-NoProfile -ExecutionPolicy Bypass -File {0} {1} {2}' -f @($parentScript, (Join-Path $PSScriptRoot 'helpers'), $pidFile | ForEach-Object { ConvertTo-CommandLineArgument $_ })) -NoWindow
    try {
        $orphanId = [int](Wait-ChildText $pidFile 60)
        Start-Sleep -Milliseconds 1000
        Assert-Equal 'настоящий решатель работает' ([bool](Get-Process -Id $orphanId -ErrorAction SilentlyContinue)) $true
    }
    finally { $parent.Kill(); $parent.WaitForExit() }
    for ($i = 0; $i -lt 200 -and (Get-Process -Id $orphanId -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 50 }
    Assert-Equal 'сиротой не остался' ([bool](Get-Process -Id $orphanId -ErrorAction SilentlyContinue)) $false

    Write-Host 'Счётчики — runtime\shadow.json, без текстов:' -ForegroundColor Cyan
    Reset-Shadow
    foreach ($at in 0, 4) { Invoke-Compare $at (New-ShadowRow) (New-ShadowAnswerRow @{ state = 'idle' }) }
    Save-ShadowReport $start.AddSeconds(5)
    $report = [IO.File]::ReadAllText($reportPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
    $item = @($report.differences)[0]
    Assert-Equal 'вид, счёт, незакрытых, стороны' ('{0} {1} {2} {3} {4} {5}' -f $item.kind, $item.count, $item.open, $item.agent, $item.supervisor, $item.part) 'state 1 1 claude:a working idle'
    $script:shadow = New-SupervisorShadow
    Assert-Equal 'после перезапуска счёт продолжается' (Get-ShadowCount 'state') 1
    [IO.File]::WriteAllText($reportPath, '{обрыв', $utf8)
    $script:shadow = New-SupervisorShadow
    Assert-Equal 'негодный файл — счёт с начала' $script:shadow.Counts.Count 0
    $script:shadow.Process = $true
    Set-ShadowTimers ([pscustomobject]@{ startRequests = @([pscustomobject]@{ agent = 'a' }); stale = @([pscustomobject]@{ agent = 'a'; prompt = 'личный текст'; eventIds = @('e1'); typed = @() }) }) @([pscustomobject]@{ Kind = 'inject'; Agent = 'a'; Prompt = 'личный текст' }) @(New-ShadowRow)
    $sent = $script:shadow.Timers | ConvertTo-Json -Depth 5 -Compress
    Assert-Equal 'текст события решателю не передаётся' ($sent -match 'личный' -or $sent -notmatch 'inject') $false
    $script:shadow.Process = $null

    Write-Host 'Отчёт свежий, пока супервизор жив, даже когда сверять нечего:' -ForegroundColor Cyan
    Reset-Shadow
    $script:shadow.NextStart = [DateTime]::MaxValue
    Receive-ShadowAnswer
    $report = [IO.File]::ReadAllText($reportPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
    Assert-Equal 'записан без единого ответа' ('{0} {1} {2}' -f $report.enabled, $report.part.running, (((Get-Date) - ([datetime]$report.writtenAt).ToLocalTime()).TotalSeconds -lt 60)) 'True False True'

    Write-Host 'Сбой сверки не выходит в живой код:' -ForegroundColor Cyan
    # Вход → чем он сломан. Список сверяется с тем, что зовут launch-all.ps1 и его модули.
    $sync = [pscustomobject]@{ startRequests = @(); stale = @() }
    $entries = [ordered]@{
        'Start-SupervisorShadow' = @{ Broken = 'New-SupervisorShadow'; Call = { Start-SupervisorShadow $true } }
        'Send-ShadowPass' = @{ Broken = 'Send-ShadowRequest'; Call = { Send-ShadowPass @() } }
        'Request-ShadowRows' = @{ Broken = 'Start-ShadowPart'; Call = { Request-ShadowRows @() } }
        'Receive-ShadowAnswer' = @{ Broken = 'Read-ShadowAnswer'; Call = { Receive-ShadowAnswer } }
        'Add-ShadowDone' = @{ Broken = 'ConvertTo-ShadowMs'; Call = { Add-ShadowDone 'sleep' 'claude:a' 'не время' } }
        'Set-ShadowSchedule' = @{ Broken = 'Get-ShadowRowFacts'; Call = { Set-ShadowSchedule 'не время' 'не обход' $null } }
        'Set-ShadowTimers' = @{ Broken = 'Get-ShadowRowFacts'; Call = { Set-ShadowTimers $sync @() 'не строки' } }
        'Stop-SupervisorShadow' = @{ Broken = 'Save-ShadowReport'; Call = { Stop-SupervisorShadow } }
    }
    foreach ($entry in $entries.Keys) {
        Reset-Shadow
        $script:shadow.Process = [pscustomobject]@{ HasExited = $true } | Add-Member -PassThru -MemberType ScriptMethod -Name Dispose -Value { }
        $broken = $entries[$entry].Broken
        $real = (Get-Item -LiteralPath "function:$broken").ScriptBlock
        $outcome = 'молча'
        try {
            Set-Item -LiteralPath "function:script:$broken" -Value { throw (New-Object InvalidOperationException 'личный текст') }
            $output = @(& $entries[$entry].Call)
            if ($output.Count) { $outcome = 'вывод: ' + ($output -join ' ') }
        }
        catch { $outcome = 'исключение: ' + $_.Exception.Message }
        finally { Set-Item -LiteralPath "function:script:$broken" -Value $real }
        $noted = $(if ($script:shadow) { @($script:shadow.Faults.Keys) -join ' ' } else { @($script:supervisorLogLines) -join ' ' })
        Assert-Equal "${entry}: исключения и вывода нет, сбой учтён классом" ('{0} {1}' -f $outcome, [bool]($noted -cmatch '[a-z]+ \w+Exception' -and $noted -notmatch 'личный')) 'молча True'
    }
    $shadowFile = Join-Path $repoRoot 'panel\supervisor-shadow.ps1'
    $isFunction = { param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }
    $own = @([System.Management.Automation.Language.Parser]::ParseFile($shadowFile, [ref]$null, [ref]$null).FindAll($isFunction, $false))
    $called = @(foreach ($file in @(Get-SupervisorFiles $repoRoot | Where-Object { $_ -ne $shadowFile })) {
            [System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$null, [ref]$null).FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true) |
                ForEach-Object { $_.GetCommandName() } | Where-Object { @($own.Name) -contains $_ }
        })
    Assert-Equal 'живой код зовёт только проверенные входы' (@($called | Sort-Object -Unique) -join ' ') (@($entries.Keys | Sort-Object) -join ' ')
    $open = @($own | Where-Object { $called -contains $_.Name } | Where-Object { $_.Body.EndBlock.Statements.Count -ne 1 -or $_.Body.EndBlock.Statements[0].Extent.Text -notlike 'Invoke-ShadowSafely *' } | ForEach-Object Name)
    Assert-Equal 'и каждый целиком внутри Invoke-ShadowSafely' ($open -join ' ') ''

    Write-Host 'Выключатель:' -ForegroundColor Cyan
    Start-SupervisorShadow $false
    Assert-Equal 'выключена — так и сказано вебу' ([bool]([IO.File]::ReadAllText($reportPath, [Text.Encoding]::UTF8) | ConvertFrom-Json).enabled) $false
    Send-ShadowPass @(New-ShadowRow)
    Receive-ShadowAnswer
    Add-ShadowDone 'sleep' 'claude:a' $start
    Set-ShadowSchedule $start @() @{}
    Set-ShadowTimers $null @() @()
    Stop-SupervisorShadow
    Assert-Equal 'без сверки функции ничего не делают' ($null -eq $script:shadow) $true
    $launchAll = [IO.File]::ReadAllText((Join-Path $repoRoot 'panel\launch-all.ps1'), [Text.Encoding]::UTF8)
    Assert-Equal 'в launch-all.ps1 он один' ('{0} {1}' -f [regex]::Matches($launchAll, '(?m)^\$shadowEnabled = \$(true|false)').Count, [regex]::Matches($launchAll, 'Start-SupervisorShadow \$shadowEnabled').Count) '1 1'
    Assert-Equal 'строки по ответу решателя — выключены' ([regex]::Matches($launchAll, '(?m)^\$script:nodeDecides = @\{ Rows = \$false \}\r?$').Count) 1
}
catch {
    $script:failed++
    Write-Host ('  ПРОВАЛ набора: {0} ({1})' -f $_.Exception.Message, $_.InvocationInfo.PositionMessage) -ForegroundColor Red
}
finally {
    Stop-SupervisorShadow
    $env:AGENT_CONSOLE_HOME = $savedHome
    if (-not (Remove-TestTempDir $root)) { $script:failed++ }
}

Write-Host ''
Write-Host ("Пройдено: {0}, провалено: {1}" -f $passed, $failed) -ForegroundColor $(if ($failed) { 'Red' } else { 'Green' })
if ($failed) { exit 1 }
